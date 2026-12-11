// tools/train-eval.ts: eval.rngPerGame (each game its own search rng: results independent of sharding) and the
// eval-only `searchai:<m>x` opponent. Runs the real tool with an in-process evaluator (no server).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CAPS, DEFAULT_SEARCH, type ResolvedConfig } from '../../../src/ai/selfplay/config.ts';
import { evalSearchAiOptions, scaledSearchAiOptions, searchAiMult, STRONG_SEARCHAI } from '../../../src/ai/selfplay/opponents.ts';
import { SEARCH_DEFAULTS } from '../../../src/ai/search.ts';

const ROOT = join(import.meta.dirname, '../../..');

function runDir(evalOver: Partial<ResolvedConfig['eval']>, maxTurns: number): string {
  const d = mkdtempSync(join(tmpdir(), 'train-eval-test-'));
  const search = { ...DEFAULT_SEARCH, fullSims: 4, fastSims: 4, fullProb: 1, maxConsidered: 4 };
  const cfg = {
    runName: 't', runDir: d, repoRoot: ROOT, seed: 5,
    decks: { mode: 'pool', allowMirror: true, pool: ['home-vex', 'home-azir', 'home-rek-sai', 'home-mordekaiser'].map(n => join(ROOT, 'decks', n + '.json')) },
    caps: { ...DEFAULT_CAPS, maxTurns }, search, evalSearch: search,
    workers: { count: 1, concurrentGames: 1, gamesPerShard: 1, statsEverySec: 10 }, servers: { host: '127.0.0.1', ports: [1] },
    env: { kind: 'factored', hideRuneActions: true, autoPassOwnChain: false }, target: { pointsShaping: 0 },
    eval: { gamesPerOpponent: 4, opponents: ['bot'], concurrentGames: 2, searchAiOptions: {}, dealSeed: 1, ...evalOver },
  };
  writeFileSync(join(d, 'resolved.json'), JSON.stringify(cfg));
  return d;
}

type PerGame = { k: number; result: string; turns: number }[];
// inproc-hash: the in-process evaluator whose answers depend on the position, so a search's result depends on which
// worlds its rng samples (with uniform answers it would not, and the shared stream could not show)
function evalRun(dir: string, out: string, args: string[]): Record<string, PerGame> {
  execFileSync(process.execPath, ['--import', 'tsx', join(ROOT, 'tools/train-eval.ts'), '--run', dir, '--step', '3', '--backend', 'inproc-hash', '--out', join(dir, out), ...args],
    { cwd: ROOT, stdio: 'pipe' });
  const res = JSON.parse(readFileSync(join(dir, out), 'utf8')) as { results: { opponent: string; perGame: PerGame; errors: number }[] };
  for (const r of res.results) assert.equal(r.errors, 0, `${r.opponent}: errors`);
  return Object.fromEntries(res.results.map(r => [r.opponent, [...r.perGame].sort((a, b) => a.k - b.k)]));
}

test('searchai:<m>x: parses the multiplier and scales the four engine-step budgets only', () => {
  assert.equal(searchAiMult('searchai:4x'), 4);
  assert.equal(searchAiMult('searchai:2.5x'), 2.5);
  for (const bad of ['searchai', 'searchai:4', 'searchai:x', 'searchai:0x', 'bot', 'searchai:-1x']) assert.equal(searchAiMult(bad), null, bad);
  const o = scaledSearchAiOptions({ turnNodes: 100, seed: 3, respondInSettle: false }, 4);
  assert.deepEqual(o, { turnNodes: 400, replanNodes: SEARCH_DEFAULTS.replanNodes * 4, turnBudget: SEARCH_DEFAULTS.turnBudget * 4, maxNodes: SEARCH_DEFAULTS.maxNodes * 4, seed: 3, respondInSettle: false });
  assert.deepEqual([SEARCH_DEFAULTS.turnNodes, SEARCH_DEFAULTS.replanNodes, SEARCH_DEFAULTS.turnBudget, SEARCH_DEFAULTS.maxNodes], [130, 60, 340, 30]);
});

test('searchai:strong: the benchmarked wide planner with reply simulation, on top of eval.searchAi', () => {
  assert.deepEqual(STRONG_SEARCHAI, { turnNodes: 520, replanNodes: 240, turnBudget: 1360, planner: { beam: 8, k0: 10, k: 7, replyTop: 3 } });
  assert.deepEqual(evalSearchAiOptions('searchai:strong', { seed: 2, planner: { depth: 5 } }),
    { seed: 2, turnNodes: 520, replanNodes: 240, turnBudget: 1360, planner: { depth: 5, beam: 8, k0: 10, k: 7, replyTop: 3 } });
  assert.deepEqual(evalSearchAiOptions('searchai:4x', {}), scaledSearchAiOptions({}, 4));
  for (const other of ['searchai', 'bot', 'best', 'searchai:weak']) assert.equal(evalSearchAiOptions(other, {}), null, other);
});

test('eval.rngPerGame: sharded and unsharded evals give the same games, and a rerun replays them', { timeout: 900_000 }, () => {
  const dir = runDir({ rngPerGame: true }, 12);
  try {
    const opps = 'net:2,bot';
    const one = evalRun(dir, 'one.json', ['--opponents', opps, '--procs', '1', '--concurrent', '2']);
    const two = evalRun(dir, 'two.json', ['--opponents', opps, '--procs', '2']);
    const again = evalRun(dir, 'again.json', ['--opponents', opps, '--procs', '1', '--concurrent', '1']);
    for (const opp of ['net:2', 'bot']) {
      assert.equal(one[opp].length, 4, opp);
      assert.deepEqual(two[opp], one[opp], `${opp}: sharding changes nothing`);
      assert.deepEqual(again[opp], one[opp], `${opp}: one lane replays the same games`);
    }
    // the games are not all alike (so the comparison above can fail)
    assert.ok(new Set(Object.values(one).flat().map(g => `${g.result}${g.turns}`)).size > 1, JSON.stringify(one));
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // off (the default): one stream per process, so the same deals give other games once the sharding changes (the
  // defect the switch removes; also shows this test can tell the two apart)
  const off = runDir({}, 12);
  try {
    const one = evalRun(off, 'one.json', ['--opponents', 'net:2,bot', '--procs', '1', '--concurrent', '2']);
    const two = evalRun(off, 'two.json', ['--opponents', 'net:2,bot', '--procs', '2']);
    assert.notDeepEqual(two, one);
  } finally { rmSync(off, { recursive: true, force: true }); }
});

test('searchai:4x plays as an eval opponent, sharded too', { timeout: 900_000 }, () => {
  const dir = runDir({ rngPerGame: true }, 4);
  try {
    const one = evalRun(dir, 'one.json', ['--opponents', 'searchai:4x', '--procs', '1', '--concurrent', '2']);
    const two = evalRun(dir, 'two.json', ['--opponents', 'searchai:4x', '--procs', '2']);
    assert.equal(one['searchai:4x'].length, 4);
    assert.ok(one['searchai:4x'].every(g => g.turns > 0));
    assert.deepEqual(two['searchai:4x'], one['searchai:4x']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('--mine-edge-keys card: only the net\'s search changes; sharded runs replay it; a bad value is refused', { timeout: 900_000 }, () => {
  const dir = runDir({ rngPerGame: true }, 10);
  try {
    const obj = evalRun(dir, 'obj.json', ['--opponents', 'bot', '--procs', '1', '--concurrent', '2', '--mine-sims', '12']);
    const card = evalRun(dir, 'card.json', ['--opponents', 'bot', '--procs', '1', '--concurrent', '2', '--mine-sims', '12', '--mine-edge-keys', 'card']);
    const card2 = evalRun(dir, 'card2.json', ['--opponents', 'bot', '--procs', '2', '--mine-sims', '12', '--mine-edge-keys', 'card']);
    assert.equal(card.bot.length, 4);
    assert.deepEqual(card2.bot, card.bot, 'sharding passes --mine-edge-keys on');
    const explicit = evalRun(dir, 'obj2.json', ['--opponents', 'bot', '--procs', '1', '--concurrent', '2', '--mine-sims', '12', '--mine-edge-keys', 'object']);
    assert.deepEqual(explicit.bot, obj.bot, "'object' is the default");
    assert.throws(() => evalRun(dir, 'bad.json', ['--opponents', 'bot', '--procs', '1', '--mine-edge-keys', 'cards']));
    const nofill = evalRun(dir, 'k.json', ['--opponents', 'bot', '--procs', '1', '--concurrent', '2', '--mine-sims', '12', '--mine-edge-keys', 'card', '--mine-edge-prior-fill', '0']);
    const nofill2 = evalRun(dir, 'k2.json', ['--opponents', 'bot', '--procs', '2', '--mine-sims', '12', '--mine-edge-keys', 'card', '--mine-edge-prior-fill', '0']);
    assert.deepEqual(nofill2.bot, nofill.bot, 'sharding passes --mine-edge-prior-fill on');
    assert.throws(() => evalRun(dir, 'bad2.json', ['--opponents', 'bot', '--procs', '1', '--mine-edge-prior-fill', 'no']));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('--mine-hid-deal: only the net\'s search gets it, sharding passes it on; without a head the games are unchanged', { timeout: 900_000 }, () => {
  const dir = runDir({ rngPerGame: true }, 10);
  try {
    const hidOf = (out: string) => (JSON.parse(readFileSync(join(dir, out), 'utf8')) as { results: { hidSearches?: [number, number] }[] }).results[0].hidSearches;
    const off = evalRun(dir, 'off.json', ['--opponents', 'bot', '--procs', '1', '--concurrent', '2', '--mine-sims', '8']);
    assert.equal(hidOf('off.json'), undefined, 'off: no hidSearches field');
    // inproc-hash has no hidden-card head: the search asks, gets nothing and deals uniformly (the same games)
    const on = evalRun(dir, 'on.json', ['--opponents', 'bot', '--procs', '1', '--concurrent', '2', '--mine-sims', '8', '--mine-hid-deal', '0.5']);
    assert.deepEqual(on.bot, off.bot);
    const h = hidOf('on.json')!;
    assert.ok(h[0] > 0 && h[1] === 0, `asked ${h[0]}, dealt ${h[1]}`);
    const on2 = evalRun(dir, 'on2.json', ['--opponents', 'bot', '--procs', '2', '--mine-sims', '8', '--mine-hid-deal', '0.5']);
    assert.deepEqual(on2.bot, on.bot);
    assert.deepEqual(hidOf('on2.json'), h, 'sharding passes --mine-hid-deal on and merges the counts');
    assert.throws(() => evalRun(dir, 'bad.json', ['--opponents', 'bot', '--procs', '1', '--mine-hid-deal', '1.5']));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('--mine-known-cards: sharding passes it on; a bad value is refused', { timeout: 900_000 }, () => {
  const dir = runDir({ rngPerGame: true }, 10);
  try {
    const one = evalRun(dir, 'k1.json', ['--opponents', 'bot', '--procs', '1', '--concurrent', '2', '--mine-sims', '8', '--mine-known-cards', '1']);
    const two = evalRun(dir, 'k2.json', ['--opponents', 'bot', '--procs', '2', '--mine-sims', '8', '--mine-known-cards', '1']);
    assert.deepEqual(two.bot, one.bot);
    assert.throws(() => evalRun(dir, 'bad.json', ['--opponents', 'bot', '--procs', '1', '--mine-known-cards', 'yes']));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('eval.decks: evals draw from their own decks; absent, from the training decks', { timeout: 900_000 }, () => {
  const deck = (n: string) => join(ROOT, 'decks', n + '.json');
  const dir = runDir({ rngPerGame: true, decks: { mode: 'pool', allowMirror: true, pool: [deck('pool-viktor')] } }, 10);
  const plain = runDir({ rngPerGame: true }, 10);
  const names = (d: string) => Object.keys((JSON.parse(readFileSync(join(d, 'e.json'), 'utf8')) as { results: { byMatchup: Record<string, unknown> }[] }).results[0].byMatchup)
    .flatMap(k => k.split(' vs '));
  try {
    evalRun(dir, 'e.json', ['--opponents', 'bot', '--procs', '2']);
    assert.deepEqual([...new Set(names(dir))], ['pool-viktor']);
    evalRun(plain, 'e.json', ['--opponents', 'bot', '--procs', '2']);
    assert.ok(names(plain).length && names(plain).every(n => n.startsWith('home-')));
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(plain, { recursive: true, force: true }); }
});
