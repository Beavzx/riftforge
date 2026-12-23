// PERF: run the TypeScript sources like `node --import tsx`, minus one thing: esbuild's keepNames helper.
//
//   node --import ./tools/ts-fast.mjs src/ai/selfplay/worker.ts --run runs/<name> …
//
// tsx transpiles every file with esbuild's `keepNames: true`, which wraps EVERY function, arrow function and class in
// `__name(fn, "name")` = Object.defineProperty(fn, 'name', …). The engine creates closures in its hot paths (inside
// computeChars, planWith, scanTriggers, costMods, …), so each of those creations pays a defineProperty call: 7% of a
// self-play worker's CPU time in the 2026-12 profile (docs/perf-2026-12.md), for nothing: without minification or
// bundling esbuild keeps every function where it was written, so JavaScript's own name inference already gives each
// function the same `.name`.
//
// This loader uses the same esbuild (the one tsx depends on), the same target and the same tsconfig.json compiler
// options; only keepNames is off. It handles what the self-play, eval and tool entry points need: `.ts` files imported
// with their extension, and relative imports without one (`./match` → ./match.ts or ./match/index.ts, as src/net
// writes them). It does not do the rest of tsx's resolution (`.js` specifiers that mean `.ts`, tsconfig paths,
// CommonJS `require` of TypeScript, CSS imports): code that needs those (the UI bundle and its tests) keeps using tsx.
// Stack traces are mapped back to the sources (inline source maps), as with tsx.
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let compilerOptions = {};
try { compilerOptions = JSON.parse(readFileSync(join(root, 'tsconfig.json'), 'utf8')).compilerOptions ?? {}; } catch { /* esbuild's defaults */ }
// the options esbuild's TypeScript transform reads (the others are for tsc only)
const KEEP = ['target', 'useDefineForClassFields', 'experimentalDecorators', 'verbatimModuleSyntax', 'importsNotUsedAsValues',
  'preserveValueImports', 'alwaysStrict', 'strict', 'jsx', 'jsxFactory', 'jsxFragmentFactory', 'jsxImportSource'];
const tsconfigRaw = { compilerOptions: Object.fromEntries(KEEP.filter(k => k in compilerOptions).map(k => [k, compilerOptions[k]])) };

process.setSourceMapsEnabled(true);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:') && !/\.[A-Za-z0-9]+$/.test(specifier)) {
      for (const cand of [`${specifier}.ts`, `${specifier}/index.ts`]) { try { return nextResolve(cand, context); } catch { /* try the next form */ } }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    const bare = url.split('?')[0];
    if (!url.startsWith('file:') || !/\.[cm]?ts$/.test(bare)) return nextLoad(url, context);
    const file = fileURLToPath(bare);
    const out = transformSync(readFileSync(file, 'utf8'), {
      loader: 'ts', format: 'esm', target: `node${process.versions.node}`, sourcefile: file, sourcemap: 'inline',
      tsconfigRaw, keepNames: false,
    });
    return { format: 'module', source: out.code, shortCircuit: true };
  },
});
