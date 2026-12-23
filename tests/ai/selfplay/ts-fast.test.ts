// tools/ts-fast.mjs (harness.tsLoader: fast) is tsx's esbuild transform without the keepNames wrapper. These tests pin
// what docs/perf-2026-12.md claims for it: the same games, the same function names, and errors that still point at
// the source lines.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = join(import.meta.dirname, '../../..');
const FAST = pathToFileURL(join(ROOT, 'tools/ts-fast.mjs')).href;

function run(loader: string, args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, ['--import', loader, ...args], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 64 << 20 });
}
/** tools/perf-golden.ts lines without the timing */
function golden(loader: string, mode: string, from: number, to: number, env: Record<string, string> = {}) {
  const r = run(loader, [join(ROOT, 'tools/perf-golden.ts'), mode, String(from), String(to)], env);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim().split('\n').map(l => { const { ms: _ms, ...rest } = JSON.parse(l) as Record<string, unknown>; return rest; });
}

test('ts-fast: fuzz games are the same as under tsx (state, events, legal actions and views after every action)', { timeout: 600_000 }, () => {
  const a = golden('tsx', 'engine', 0, 4), b = golden(FAST, 'engine', 0, 4);
  assert.equal(a.length, 4);
  assert.deepEqual(b, a);
});

test('ts-fast: a schema-v2 self-play game records the same positions as under tsx', { timeout: 600_000 }, () => {
  const env = { RIFTFORGE_SCHEMA: '2' };
  const a = golden('tsx', 'selfplay', 0, 1, env), b = golden(FAST, 'selfplay', 0, 1, env);
  assert.equal(a.length, 1);
  assert.ok((a[0].positions as number) > 0);
  assert.deepEqual(b, a);
});

test('ts-fast: functions and classes keep the names tsx gives them', () => {
  const code = `
    const mods = ['src/engine/chars.ts', 'src/engine/util.ts', 'src/engine/play.ts', 'src/ai/selfplay/factored-env.ts', 'src/ai/selfplay/mcts.ts', 'src/ai/selfplay/env.ts'];
    const out = [];
    for (const m of mods) {
      const x = await import(new URL(m, 'file://${ROOT}/').href);
      for (const [k, v] of Object.entries(x)) if (typeof v === 'function') out.push(m + ':' + k + '=' + v.name);
    }
    const { EngineError } = await import('file://${ROOT}/src/engine/util.ts');
    const { RollbackError } = await import('file://${ROOT}/src/ai/selfplay/env.ts');
    out.push(new EngineError('x').name, new RollbackError('k').constructor.name, (() => {}).name, (function named() {}).name);
    console.log(JSON.stringify(out));`;
  const a = run('tsx', ['--input-type=module', '-e', code]), b = run(FAST, ['--input-type=module', '-e', code]);
  assert.equal(a.status, 0, a.stderr); assert.equal(b.status, 0, b.stderr);
  const names = JSON.parse(a.stdout) as string[];
  assert.ok(names.length > 60 && names.includes('src/engine/chars.ts:chars=chars') && names.includes('src/ai/selfplay/factored-env.ts:isRuneAction=isRuneAction'));
  assert.deepEqual(JSON.parse(b.stdout), names);
});

test('ts-fast: an engine error still names its source file and line', () => {
  const code = `
    const { createGame } = await import('file://${ROOT}/src/engine/index.ts');
    try { createGame({ seed: 1, cardDb: {}, players: [{ name: 'a', deck: { legend: 'nope', champion: 'x', main: [], runes: [], battlefields: [] } }], validateDecks: false }); }
    catch (e) { console.log(String(e.stack).split('\\n').slice(0, 3).join('|')); }`;
  const b = run(FAST, ['--input-type=module', '-e', code]);
  assert.equal(b.status, 0, b.stderr);
  assert.match(b.stdout, /unknown card nope/);
  assert.match(b.stdout, /src\/engine\/game\.ts:\d+:\d+/);
  // the line is the one in the TypeScript source (the `want` helper of createGame), not a transpiled position
  const line = Number(/src\/engine\/game\.ts:(\d+):\d+/.exec(b.stdout)![1]);
  const src = readFileSync(join(ROOT, 'src/engine/game.ts'), 'utf8').split('\n')[line - 1];
  assert.match(src, /unknown card/);
});
