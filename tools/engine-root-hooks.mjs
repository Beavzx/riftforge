// The hooks tools/engine-root.mjs registers (they run on Node's loader thread; see that file).
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
let from = '', to = '', dirs = [];

// Engine helpers this checkout's AI layer imports that an older engine build does not export. The AI layer then gets a
// stand-in with the same result, built from what every engine has; an engine that exports the helper keeps its own.
// (2026-12-23: main's engine gained objectIds / objectList, a kept list of g.objects' keys, and the AI layer reads
// them; the website's engine, branch site-next-1217, is from before that. Without this the AI layer fails at load on
// it: "does not provide an export named 'objectIds'".) Add a line here when the AI layer starts to import another
// helper an engine in use lacks; anything not listed still fails at load, with the missing name.
const FALLBACKS = {
  'src/engine/state.ts': {
    objectIds: '(g) => Object.keys(g.objects)',
    objectList: '(g) => Object.values(g.objects)',
  },
};
const SHIM = 'riftforge-engine-shim:';
// Engine FILES this checkout's AI layer imports that an older engine does not have at all: the AI layer then keeps
// this checkout's own file. Only for a file that imports nothing from the engine at run time and that nothing in an
// engine without it can reach. src/engine/facts.ts (2026-12-27, schema v3): the registry of declared card facts the
// encoder reads. An engine without the file has no card that declares one, so the registry stays empty there: schema 1
// and 2 never read it, and a schema-3 process on such an engine gets a schema hash of its own (the hash covers the
// declarations) and is refused by a v3 net's server instead of feeding it zeros.
const OWN_IF_MISSING = ['src/engine/facts.ts'];

export function initialize(data) { ({ from, to, dirs } = data); }

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith(SHIM)) return { url: specifier, format: 'module', shortCircuit: true };
  const r = await nextResolve(specifier, context);
  if (from && r.url.startsWith(from)) {
    const rest = r.url.slice(from.length);
    if (dirs.some(d => rest.startsWith(d))) {
      if (OWN_IF_MISSING.includes(rest) && !existsSync(fileURLToPath(to + rest))) return r;
      // this checkout's own code asking for an engine file with stand-ins: it gets the other engine's file through them
      if (FALLBACKS[rest]) return { url: SHIM + rest, format: 'module', shortCircuit: true };
      return { ...r, url: to + rest };
    }
  }
  return r;
}

export async function load(url, context, nextLoad) {
  if (!url.startsWith(SHIM)) return nextLoad(url, context);
  const rest = url.slice(SHIM.length), real = JSON.stringify(to + rest);
  const lines = [`import * as real from ${real};`, `export * from ${real};`];
  for (const [name, fallback] of Object.entries(FALLBACKS[rest])) lines.push(`export const ${name} = real.${name} ?? (${fallback});`);
  return { format: 'module', source: lines.join('\n') + '\n', shortCircuit: true };
}
