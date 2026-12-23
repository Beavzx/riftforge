// PERF: summarise a V8 .cpuprofile (node --cpu-prof): self time and inclusive time per function, and named groups.
//
//   node --import tsx tools/perf-cpuprofile.ts <file.cpuprofile> [--top 40] [--incl 60] [--callers <function name>] [--lines 60]
//
// --lines N: the N hottest source lines (self time). Needs a profile taken under tools/ts-fast.mjs (tsx prints every
// file on one line); the transpiled lines are mapped back to the sources by transpiling each file again the same way.
// Inclusive time counts a function once per sample however often it recurs on the stack. Times are shares of the
// samples that are not idle (a worker waiting on the inference server shows as (idle)). Groups are by source file:
// engine (src/engine, src/cards), search (src/ai/selfplay), factored layer, encoder, determiniser, node internals, GC.
import { readFileSync } from 'node:fs';
import { SourceMap } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';

interface PNode { id: number; callFrame: { functionName: string; url: string; lineNumber: number }; children?: number[]; positionTicks?: { line: number; ticks: number }[]; hitCount?: number }
interface Profile { nodes: PNode[]; samples: number[]; timeDeltas: number[] }

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}
const file = process.argv[2];
if (!file) { console.error('usage: perf-cpuprofile.ts <file.cpuprofile> [--top N] [--incl N] [--callers name]'); process.exit(1); }
const prof = JSON.parse(readFileSync(file, 'utf8')) as Profile;
const byId = new Map<number, PNode>(); const parent = new Map<number, number>();
for (const n of prof.nodes) { byId.set(n.id, n); for (const c of n.children ?? []) parent.set(c, n.id); }
const short = (u: string) => u.replace(/^file:\/\//, '').replace(/^.*\/(src|tools|tests|node_modules)\//, '$1/');
const label = (n: PNode) => `${n.callFrame.functionName || '(anonymous)'} ${short(n.callFrame.url)}:${n.callFrame.lineNumber + 1}`;
const group = (n: PNode): string => {
  const u = n.callFrame.url, f = n.callFrame.functionName;
  if (f === '(garbage collector)') return 'GC';
  if (f === '(idle)') return 'idle';
  if (f === '(program)') return 'program';
  if (u.includes('/src/engine/') || u.includes('/src/cards/')) return 'engine';
  if (u.includes('/src/ai/env/')) return 'factored layer';
  if (u.includes('/src/ai/encode/')) return 'encoder';
  if (u.includes('/src/ai/determinize')) return 'determiniser';
  if (u.includes('/src/ai/selfplay/env-filters')) return 'env filters';
  if (u.includes('/src/ai/selfplay/')) return 'search + self-play';
  if (u.includes('/src/ai/')) return 'SearchAI + other ai';
  if (u.startsWith('node:') || u === '') return 'node internals / builtins';
  return 'other';
};
const self = new Map<string, number>(), incl = new Map<string, number>(), groups = new Map<string, number>();
const callers = new Map<string, number>();
const want = arg('callers');
let total = 0, idle = 0;
for (let i = 0; i < prof.samples.length; i++) {
  const dt = prof.timeDeltas[i] ?? 0;
  const leaf = byId.get(prof.samples[i])!;
  if (leaf.callFrame.functionName === '(idle)') { idle += dt; continue; }
  total += dt;
  const l = label(leaf);
  self.set(l, (self.get(l) ?? 0) + dt);
  groups.set(group(leaf), (groups.get(group(leaf)) ?? 0) + dt);
  const seen = new Set<string>();
  let prevLabel = '';
  for (let id: number | undefined = leaf.id; id !== undefined; id = parent.get(id)) {
    const n = byId.get(id)!; const k = label(n);
    if (want && prevLabel && prevLabel.startsWith(want + ' ') && !k.startsWith(want + ' ')) callers.set(k, (callers.get(k) ?? 0) + dt);
    prevLabel = k;
    if (seen.has(k)) continue;
    seen.add(k); incl.set(k, (incl.get(k) ?? 0) + dt);
  }
}
const pct = (x: number) => (100 * x / total).toFixed(1).padStart(5) + '%';
const top = (m: Map<string, number>, n: number) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n);
console.log(`${file}\nnon-idle ${(total / 1e6).toFixed(1)} s, idle ${(idle / 1e6).toFixed(1)} s`);
console.log('\n== groups (self time) ==');
for (const [k, v] of top(groups, 20)) console.log(pct(v), k);
console.log(`\n== self time, top ${arg('top', '40')} ==`);
for (const [k, v] of top(self, Number(arg('top', '40')))) console.log(pct(v), k);
console.log(`\n== inclusive time, top ${arg('incl', '60')} ==`);
for (const [k, v] of top(incl, Number(arg('incl', '60')))) console.log(pct(v), k);
const nLines = Number(arg('lines', '0'));
if (nLines > 0) {
  // generated line -> source line, per file (same esbuild options as tools/ts-fast.mjs)
  const maps = new Map<string, { sm: SourceMap; src: string[] } | null>();
  const mapOf = (url: string) => {
    if (maps.has(url)) return maps.get(url)!;
    let m: { sm: SourceMap; src: string[] } | null = null;
    try {
      const file = fileURLToPath(url); const text = readFileSync(file, 'utf8');
      const out = transformSync(text, { loader: 'ts', format: 'esm', target: `node${process.versions.node}`, sourcefile: file, sourcemap: 'external', keepNames: false });
      m = { sm: new SourceMap(JSON.parse(out.map)), src: text.split('\n') };
    } catch { /* not a source we can map */ }
    maps.set(url, m); return m;
  };
  const perTick = total / Math.max(1, prof.samples.length);
  const lines = new Map<string, number>();
  for (const n of prof.nodes) for (const pt of n.positionTicks ?? []) {
    const m = n.callFrame.url.endsWith('.ts') ? mapOf(n.callFrame.url) : null;
    let line = pt.line;
    if (m) { const e = m.sm.findEntry(pt.line - 1, 0) as { originalLine?: number }; let best = e?.originalLine; for (let c = 1; best === undefined && c < 200; c += 4) best = (m.sm.findEntry(pt.line - 1, c) as { originalLine?: number })?.originalLine; if (best !== undefined) line = best + 1; }
    const k = `${short(n.callFrame.url)}:${line}`;
    lines.set(k, (lines.get(k) ?? 0) + pt.ticks * perTick);
  }
  console.log(`\n== hottest source lines (self time), top ${nLines} ==`);
  for (const [k, v] of top(lines, nLines)) {
    const [f, l] = [k.slice(0, k.lastIndexOf(':')), Number(k.slice(k.lastIndexOf(':') + 1))];
    const m = [...maps.entries()].find(([u]) => short(u) === f)?.[1];
    console.log(pct(v), k.padEnd(34), (m?.src[l - 1] ?? '').trim().slice(0, 150));
  }
}
if (want) { console.log(`\n== callers of ${want} (inclusive time of the callee attributed to its direct caller) ==`); for (const [k, v] of top(callers, 25)) console.log(pct(v), k); }
