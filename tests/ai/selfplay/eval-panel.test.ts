// eval.panel (2026-12-21): the 20-deck eval panel. A second frozen net (`panel`, ckpt/panel.pt, slot 4) and a rotating
// schedule over a deck pool, beside the fixed deals of the older line-up. Covers:
//   - evalPlan without a panel is the plan the tool always made (same deals, same per-game rng seeds);
//   - with a panel the fixed opponents keep their deals and seeds, so epyc-3's four-deck line against frozen epyc-2
//     continues on the first deals of its series (checked against the matchup counts of a live eval file);
//   - the panel's slice follows on from the run's previous eval, a rerun replays it, sharding changes nothing;
//   - per-deck results are in the eval file (byDeck, perGame deck / vs / first / deal);
//   - slot 4 on the mock inference server, refused by a server without it;
//   - a training game never asks a server for the frozen eval nets (slots 3 and 4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { DEFAULT_CAPS, DEFAULT_SEARCH, type ResolvedConfig } from '../../../src/ai/selfplay/config.ts';
import { anchorSlot, InferenceClient, panelSlot, SLOT_ANCHOR, SLOT_BEST, SLOT_LATEST, SLOT_PANEL } from '../../../src/ai/selfplay/client.ts';
import { HashEvaluator, UniformEvaluator, type EvalRequest, type EvalResult, type Evaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { DeckPicker, loadDeckFile, pairedDeals, panelCycle, panelDeals, type Deal, type NamedDeck } from '../../../src/ai/selfplay/decks.ts';
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import { playTrainingGame, type OpponentKind } from '../../../src/ai/selfplay/opponents.ts';
import { byDeckOf, checkEvalOpponents, codeVersion, evalPlan, gameRngSeed, isEvalOpponent, PANEL_BASE_SEED, PANEL_OPPONENT, panelNext, type CodeVersion, type PanelConfig, type PerGame } from '../../../tools/train-eval.ts';
import { encodeActions, encodeObservation } from '../../../src/ai/encode/index.ts';
import { getLegalActions } from '../../../src/engine/index.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { samplePositions } from './_util.ts';

const ROOT = join(import.meta.dirname, '../../..');
const deck = (n: string) => join(ROOT, 'decks', n + '.json');
const HOME = ['home-azir', 'home-vex', 'home-rek-sai', 'home-mordekaiser'];
const POOL5 = [...HOME, 'pool-viktor'];
const show = (ds: Deal[]) => ds.map(d => `${d.decks[0].name}|${d.decks[1].name}|${d.seed}|${d.firstPlayer}`);

type PlanCfg = Parameters<typeof evalPlan>[0];
function planCfg(evalOver: Record<string, unknown> = {}, seed = 5, pool = HOME): PlanCfg {
  return { seed, decks: { mode: 'pool', allowMirror: true, pool: pool.map(deck) }, eval: { gamesPerOpponent: 4, opponents: [], ...evalOver } } as PlanCfg;
}
const panelCfg = (opponents: string[], pool = POOL5): PanelConfig => ({ decks: { mode: 'pool', allowMirror: true, pool: pool.map(deck) }, opponents });

test('opponent names: `panel` is an eval opponent', () => {
  assert.equal(PANEL_OPPONENT, 'panel');
  assert.ok(isEvalOpponent('panel'));
  checkEvalOpponents(['panel', 'epyc2', 'searchai:strong']);
  assert.throws(() => checkEvalOpponents(['panel', 'pannel']), /unknown eval opponent\(s\) pannel/);
});

test('evalPlan without eval.panel is the plan the tool always made: one list of fixed deals, the same rng seeds', () => {
  const games: Record<string, number> = { epyc2: 12, searchai: 6, bot: 4 };
  for (const [over, step] of [[{ dealSeed: 1 }, 3000], [{}, 4500], [{ dealSeed: 7, decks: { mode: 'pool', allowMirror: true, pool: [deck('pool-viktor'), deck('pool-ornn')] } }, 0]] as const) {
    const cfg = planCfg(over);
    const plan = evalPlan(cfg, step, Object.keys(games), o => games[o]);
    // the construction tools/train-eval.ts had inline before the panel existed
    const dealKey = cfg.eval.dealSeed ?? step;
    const legacy = pairedDeals(new DeckPicker({ ...(cfg.eval.decks ?? cfg.decks), weights: undefined }), makeRng(cfg.seed * 31 + dealKey), 12, 1_000_000 + dealKey * 1000);
    assert.equal(plan.panel, undefined);
    for (const opp of Object.keys(games)) {
      const p = plan.byOpponent[opp];
      assert.equal(p.schedule, 'fixed'); assert.equal(p.games, games[opp]); assert.equal(p.dealNo, undefined);
      assert.deepEqual(show(p.deals), show(legacy), `${opp}: the deals`);
      for (let k = 0; k < games[opp]; k++) assert.equal(p.rngSeed(k), gameRngSeed(cfg.seed, dealKey, k));
    }
  }
  // the shared stream (eval.rngPerGame off) is left where it always was: after the deals of the largest game count
  const a = makeRng(5 * 31 + 1), b = makeRng(5 * 31 + 1);
  evalPlan(planCfg({ dealSeed: 1 }), 0, ['epyc2', 'bot'], o => (o === 'bot' ? 4 : 12), { rng: a });
  pairedDeals(new DeckPicker({ mode: 'pool', allowMirror: true, pool: HOME.map(deck) }), b, 12, 0);
  assert.equal(a(), b());
});

test('evalPlan with a panel: fixed opponents keep their deals and seeds; panel opponents get the next slice', () => {
  const games: Record<string, number> = { panel: 12, epyc2: 6, 'searchai:strong': 4, bot: 2 };
  const opps = Object.keys(games);
  const cfg = planCfg({ dealSeed: 1, panel: panelCfg(['panel', 'searchai:strong']) });
  const plan = evalPlan(cfg, 3000, opps, o => games[o], { panelFrom: 9 });
  const plain = evalPlan(planCfg({ dealSeed: 1 }), 3000, ['epyc2', 'bot'], o => (o === 'bot' ? 2 : 40));
  for (const opp of ['epyc2', 'bot']) {
    const p = plan.byOpponent[opp];
    assert.equal(p.schedule, 'fixed');
    assert.deepEqual(show(p.deals), show(plain.byOpponent[opp].deals.slice(0, 6)), 'the first deals of the same series');
    for (let k = 0; k < p.games; k++) assert.equal(p.rngSeed(k), plain.byOpponent[opp].rngSeed(k));
  }
  const decks = POOL5.map(n => loadDeckFile(deck(n)));
  const slice = panelDeals(decks, 5 * 31 + 1, 9, 6, PANEL_BASE_SEED + 1_000_000);
  for (const opp of ['panel', 'searchai:strong']) {
    const p = plan.byOpponent[opp];
    assert.equal(p.schedule, 'panel');
    assert.deepEqual(show(p.deals), show(slice.flatMap(d => [d, d])), opp);
    assert.deepEqual([...Array(p.games).keys()].map(k => p.dealNo!(k)), [...Array(p.games).keys()].map(k => 9 + (k >> 1)));
  }
  assert.deepEqual(plan.panel, { from: 9, deals: 6, next: 15, cycle: panelCycle(5), decks: POOL5, opponents: ['panel', 'searchai:strong'] });
  // a panel game's rng seed names its deal, not its place in this eval: the same deal in another eval replays
  const later = evalPlan(cfg, 4500, opps, o => games[o], { panelFrom: 11 });
  assert.equal(later.byOpponent.panel.rngSeed(0), plan.byOpponent.panel.rngSeed(4));
  assert.equal(later.byOpponent.panel.rngSeed(1), plan.byOpponent.panel.rngSeed(5));
  assert.notEqual(plan.byOpponent.panel.rngSeed(0), plan.byOpponent.panel.rngSeed(1));
  assert.equal(new Set([...Array(12).keys()].map(k => plan.byOpponent.panel.rngSeed(k))).size, 12);
  // the panel's order does not move with the step (it would, if it were seeded like the fixed deals without dealSeed)
  const noSeed = planCfg({ panel: panelCfg(['panel']) });
  assert.deepEqual(show(evalPlan(noSeed, 100, ['panel'], () => 8, { panelFrom: 0 }).byOpponent.panel.deals),
    show(evalPlan(noSeed, 900, ['panel'], () => 8, { panelFrom: 0 }).byOpponent.panel.deals));
  // `panel` plays the panel even if eval.panel.opponents does not list it; without eval.panel it is refused
  assert.equal(evalPlan(planCfg({ panel: panelCfg([]) }), 0, ['panel', 'bot'], () => 4).byOpponent.panel.schedule, 'panel');
  assert.throws(() => evalPlan(planCfg({}), 0, ['panel'], () => 4), /needs eval\.panel/);
});

// epyc-3's eval series ("today's series": run seed 1, eval.dealSeed 1, the four original lists in config order). The
// counts are the games per "<net's deck> vs <opponent's deck>" of runs/epyc-3/eval/step-255500.json: epyc2 played
// games 0-79, searchai 0-39, searchai:strong 0-19. The new line-up plays epyc2 on games 0-39.
const LIVE_80: Record<string, number> = { 'home-vex vs home-mordekaiser': 4, 'home-rek-sai vs home-rek-sai': 4, 'home-mordekaiser vs home-vex': 4,
  'home-mordekaiser vs home-mordekaiser': 4, 'home-rek-sai vs home-mordekaiser': 4, 'home-mordekaiser vs home-rek-sai': 4, 'home-azir vs home-azir': 4,
  'home-rek-sai vs home-vex': 7, 'home-vex vs home-rek-sai': 7, 'home-vex vs home-azir': 4, 'home-azir vs home-vex': 4, 'home-azir vs home-rek-sai': 8,
  'home-rek-sai vs home-azir': 8, 'home-mordekaiser vs home-azir': 3, 'home-azir vs home-mordekaiser': 3, 'home-vex vs home-vex': 8 };
const LIVE_40: Record<string, number> = { 'home-rek-sai vs home-rek-sai': 4, 'home-vex vs home-mordekaiser': 4, 'home-mordekaiser vs home-mordekaiser': 4,
  'home-mordekaiser vs home-vex': 4, 'home-rek-sai vs home-vex': 5, 'home-vex vs home-rek-sai': 5, 'home-mordekaiser vs home-azir': 1,
  'home-rek-sai vs home-azir': 3, 'home-azir vs home-rek-sai': 3, 'home-azir vs home-mordekaiser': 1, 'home-azir vs home-vex': 1, 'home-vex vs home-azir': 1,
  'home-vex vs home-vex': 2, 'home-mordekaiser vs home-rek-sai': 1, 'home-rek-sai vs home-mordekaiser': 1 };
const LIVE_20: Record<string, number> = { 'home-rek-sai vs home-rek-sai': 4, 'home-vex vs home-mordekaiser': 2, 'home-mordekaiser vs home-vex': 2,
  'home-vex vs home-rek-sai': 4, 'home-rek-sai vs home-vex': 4, 'home-vex vs home-azir': 1, 'home-azir vs home-vex': 1, 'home-mordekaiser vs home-rek-sai': 1,
  'home-rek-sai vs home-mordekaiser': 1 };

test("epyc-3's four-deck line continues: the new line-up's 40 epyc2 games are games 0-39 of the series it has played since step 0", () => {
  const live = planCfg({ dealSeed: 1, rngPerGame: true, decks: { mode: 'pool', allowMirror: true, pool: HOME.map(deck) } }, 1,
    [...HOME, 'pool-viktor', 'pool-ornn']);
  const counts = (ds: Deal[], n: number) => { const c: Record<string, number> = {}; for (let k = 0; k < n; k++) { const key = `${ds[k].decks[k % 2].name} vs ${ds[k].decks[1 - (k % 2)].name}`; c[key] = (c[key] ?? 0) + 1; } return c; };
  const was: Record<string, number> = { epyc2: 80, searchai: 40, 'searchai:strong': 20, bot: 20 }, is: Record<string, number> = { panel: 120, epyc2: 40, 'searchai:strong': 40 };
  const old = evalPlan(live, 255500, Object.keys(was), o => was[o]).byOpponent.epyc2;
  assert.deepEqual(counts(old.deals, 80), LIVE_80);
  assert.deepEqual(counts(old.deals, 40), LIVE_40);
  assert.deepEqual(counts(old.deals, 20), LIVE_20);
  const now = evalPlan({ ...live, eval: { ...live.eval, panel: panelCfg(['panel', 'searchai:strong'], [...HOME, 'pool-viktor', 'pool-ornn']) } }, 260000,
    Object.keys(is), o => is[o], { panelFrom: 0 });
  assert.deepEqual(show(now.byOpponent.epyc2.deals), show(old.deals.slice(0, 40)));
  for (let k = 0; k < 40; k++) assert.equal(now.byOpponent.epyc2.rngSeed(k), old.rngSeed(k));
  assert.equal(now.byOpponent.epyc2.games, 40);
  // searchai:strong moves to the panel's decks (the pool), 20 deals of this eval's slice of 60
  assert.equal(now.byOpponent['searchai:strong'].schedule, 'panel');
  assert.deepEqual(show(now.byOpponent['searchai:strong'].deals.slice(0, 40)), show(now.byOpponent.panel.deals.slice(0, 40)));
  assert.deepEqual([now.panel!.from, now.panel!.deals, now.panel!.next], [0, 60, 60]);
});

test('panelNext: where the newest earlier eval of the run stopped', () => {
  const d = mkdtempSync(join(tmpdir(), 'panel-next-'));
  try {
    assert.equal(panelNext(join(d, 'missing'), 500), 0);
    assert.equal(panelNext(d, 500), 0);
    writeFileSync(join(d, 'step-1500.json'), JSON.stringify({ step: 1500, results: [] }));                 // an eval from before the panel
    writeFileSync(join(d, 'step-3000.json'), JSON.stringify({ step: 3000, panel: { from: 0, next: 60 } }));
    writeFileSync(join(d, 'step-4500.json'), JSON.stringify({ step: 4500, panel: { from: 60, next: 120 } }));
    writeFileSync(join(d, 'step-6000.json'), '{ "step": 6000, "pan');                                      // being written
    writeFileSync(join(d, 'progress-4500.jsonl'), '');
    assert.equal(panelNext(d, 1500), 0);
    assert.equal(panelNext(d, 3000), 0, 'a rerun of the first panel eval replays its slice');
    assert.equal(panelNext(d, 4500), 60);
    assert.equal(panelNext(d, 6000), 120);
    assert.equal(panelNext(d, 7500), 120, 'the unreadable file is skipped');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('byDeckOf sums the matchups by the net\'s deck', () => {
  assert.deepEqual(byDeckOf({ 'b vs a': [1, 2, 0], 'a vs b': [3, 0, 1], 'a vs a': [1, 1, 0] }), { a: [4, 1, 1], b: [1, 2, 0] });
});

// ---- the real tool, with an in-process evaluator (no server)
function runDir(evalOver: Record<string, unknown>, maxTurns: number): string {
  const d = mkdtempSync(join(tmpdir(), 'eval-panel-test-'));
  const search = { ...DEFAULT_SEARCH, fullSims: 4, fastSims: 4, fullProb: 1, maxConsidered: 4 };
  const cfg = {
    runName: 't', runDir: d, repoRoot: ROOT, seed: 5,
    decks: { mode: 'pool', allowMirror: true, pool: POOL5.map(deck) },
    caps: { ...DEFAULT_CAPS, maxTurns }, search, evalSearch: search,
    workers: { count: 1, concurrentGames: 1, gamesPerShard: 1, statsEverySec: 10 }, servers: { host: '127.0.0.1', ports: [1] },
    env: { kind: 'factored', hideRuneActions: true, autoPassOwnChain: false }, target: { pointsShaping: 0 },
    eval: { gamesPerOpponent: 4, opponents: ['panel', 'epyc2', 'bot'], gamesByOpponent: { panel: 8, epyc2: 4, bot: 4 }, concurrentGames: 2, searchAiOptions: {},
      dealSeed: 1, rngPerGame: true, decks: { mode: 'pool', allowMirror: true, pool: HOME.map(deck) }, panel: panelCfg(['panel', 'bot']), ...evalOver },
  };
  writeFileSync(join(d, 'resolved.json'), JSON.stringify(cfg));
  return d;
}
const env = () => { const e = { ...process.env }; delete e.RIFTFORGE_SCHEMA; return e; };
type EvalFile = { step: number; code?: CodeVersion; panel?: { from: number; deals: number; next: number; cycle: number; decks: string[]; opponents: string[]; net?: { step: number } };
  results: { opponent: string; games: number; errors: number; wins: number; losses: number; draws: number; schedule: string; byMatchup: Record<string, [number, number, number]>; byDeck: Record<string, [number, number, number]>; perGame: PerGame[] }[] };
function evalRun(dir: string, step: number, args: string[] = [], out?: string): EvalFile {
  execFileSync(process.execPath, ['--import', 'tsx', join(ROOT, 'tools/train-eval.ts'), '--run', dir, '--step', String(step), '--backend', 'inproc-hash', ...(out ? ['--out', join(dir, out)] : []), ...args],
    { cwd: ROOT, stdio: 'pipe', env: env() });
  const res = JSON.parse(readFileSync(out ? join(dir, out) : join(dir, 'eval', `step-${step}.json`), 'utf8')) as EvalFile;
  for (const r of res.results) { assert.equal(r.errors, 0, `${r.opponent}: errors`); r.perGame.sort((a, b) => a.k - b.k); }
  return res;
}
const of = (f: EvalFile, opp: string) => f.results.find(r => r.opponent === opp)!;

test('the tool plays the panel beside the fixed deals; per-deck results are in the file; successive evals take successive slices', { timeout: 1_200_000 }, () => {
  const dir = runDir({}, 6);
  try {
    mkdirSync(join(dir, 'ckpt'), { recursive: true });
    writeFileSync(join(dir, 'ckpt', 'panel.json'), JSON.stringify({ source: '/x/step_199500.pt', sha256: 'abc', step: 199500 }));
    const a = evalRun(dir, 1500, ['--procs', '1', '--concurrent', '2']);
    assert.deepEqual(a.results.map(r => [r.opponent, r.schedule, r.games, r.perGame.length]), [['panel', 'panel', 8, 8], ['epyc2', 'fixed', 4, 4], ['bot', 'panel', 4, 4]]);
    assert.deepEqual({ ...a.panel, net: undefined }, { from: 0, deals: 4, next: 4, cycle: 15, decks: POOL5, opponents: ['panel', 'bot'], net: undefined });
    assert.equal(a.panel!.net!.step, 199500, "the frozen net's identity (ckpt/panel.json) is in the file");
    // the code that played, in every eval file (sharded or not)
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
    assert.equal(a.code!.commit, head);
    assert.equal(typeof a.code!.dirty, 'boolean');
    // per game: both decks, who went first, and for panel games the deal's number
    const n: Record<string, number> = { panel: 8, epyc2: 4, bot: 4 };
    const plan = evalPlan(JSON.parse(readFileSync(join(dir, 'resolved.json'), 'utf8')) as ResolvedConfig as PlanCfg, 1500, Object.keys(n), o => n[o], { panelFrom: 0 });
    for (const r of a.results) {
      const p = plan.byOpponent[r.opponent];
      for (const g of r.perGame) {
        const d = p.deals[g.k], seat = g.k % 2;
        assert.equal(g.deck, d.decks[seat].name); assert.equal(g.vs, d.decks[1 - seat].name);
        assert.equal(g.first, d.firstPlayer === seat ? 1 : 0);
        assert.equal(g.deal, r.schedule === 'panel' ? g.k >> 1 : undefined);
      }
      // the net goes first in exactly one game of each pair
      for (let j = 0; j < r.games / 2; j++) assert.equal(r.perGame[2 * j].first + r.perGame[2 * j + 1].first, 1);
      // byDeck and byMatchup are the per-game results added up
      const by: Record<string, [number, number, number]> = {};
      for (const g of r.perGame) { const m = (by[g.deck] ??= [0, 0, 0]); m[g.result === 'W' ? 0 : g.result === 'L' ? 1 : 2]++; }
      assert.deepEqual(r.byDeck, byDeckOf(r.byMatchup));
      assert.deepEqual(r.byDeck, Object.fromEntries(Object.entries(by).sort(([x], [y]) => (x < y ? -1 : 1))));
    }
    assert.ok(of(a, 'epyc2').perGame.every(g => HOME.includes(g.deck) && HOME.includes(g.vs)), 'the fixed line stays on eval.decks');
    // bot plays the first deals of the panel's slice
    assert.deepEqual(of(a, 'bot').perGame.map(g => [g.deal, g.deck, g.vs, g.first]), of(a, 'panel').perGame.slice(0, 4).map(g => [g.deal, g.deck, g.vs, g.first]));
    // the next eval starts where this one stopped; its fixed line is the same deals again
    const b = evalRun(dir, 3000, ['--procs', '2']);
    assert.deepEqual([b.panel!.from, b.panel!.next], [4, 8]);
    // a sharded eval records it too (read by the parent; not compared with the first eval's: the tree may be edited
    // between two evals, which is the very thing this block is there to show)
    assert.equal(b.code!.commit, head);
    assert.equal(typeof b.code!.dirty, 'boolean');
    assert.deepEqual(of(b, 'panel').perGame.map(g => g.deal), [4, 4, 5, 5, 6, 6, 7, 7]);
    assert.deepEqual(of(b, 'epyc2').perGame.map(g => [g.k, g.deck, g.vs, g.first]), of(a, 'epyc2').perGame.map(g => [g.k, g.deck, g.vs, g.first]));
    assert.deepEqual(of(b, 'epyc2').perGame, of(a, 'epyc2').perGame, 'same deals, same rng, same (hash) net: the same games');
    // a rerun of the first step replays its slice, sharded or not, and --panel-from picks any slice
    const again = evalRun(dir, 1500, ['--procs', '2'], 'again.json');
    assert.deepEqual(again.panel, a.panel);
    for (const opp of ['panel', 'epyc2', 'bot']) assert.deepEqual(of(again, opp).perGame, of(a, opp).perGame, `${opp}: sharding changes nothing`);
    const pick = evalRun(dir, 9000, ['--procs', '1', '--concurrent', '2', '--panel-from', '4', '--opponents', 'panel'], 'pick.json');
    assert.deepEqual(of(pick, 'panel').perGame.map(g => [g.deal, g.result, g.turns, g.deck, g.vs, g.first]), of(b, 'panel').perGame.map(g => [g.deal, g.result, g.turns, g.deck, g.vs, g.first]),
      'the same deals replay the same games in another eval');
    assert.throws(() => evalRun(dir, 9000, ['--procs', '1', '--panel-from', '-1'], 'bad.json'));
    // --slot panel (the frozen net against itself, the fairness check of the panel) is accepted, sharded too; with the
    // in-process evaluator every slot answers alike, so the games are the ones above
    const self = evalRun(dir, 9000, ['--procs', '2', '--panel-from', '4', '--opponents', 'panel', '--slot', 'panel'], 'self.json');
    assert.deepEqual(of(self, 'panel').perGame, of(pick, 'panel').perGame);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- slot 4 on the mock inference server
const VENV_PY = join(ROOT, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const PY = existsSync(VENV_PY) ? VENV_PY : process.platform === 'win32' ? 'python' : 'python3';
const hasPy = spawnSync(PY, ['-c', 'import numpy, yaml'], { encoding: 'utf8' }).status === 0;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer(); s.unref(); s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
}
async function mockServer(dir: string, port: number): Promise<ChildProcess> {
  const srv = spawn(PY, ['-m', 'riftzero.infer_server', '--run', dir, '--port', String(port), '--backend', 'mock', '--mock-slot-value'],
    { cwd: ROOT, env: { ...process.env, PYTHONPATH: join(ROOT, 'python') }, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start')), 60000);
    srv.stdout!.on('data', d => { if (String(d).includes('serving')) { clearTimeout(t); resolve(); } });
    srv.on('exit', c => { clearTimeout(t); reject(new Error(`server exited ${c}`)); });
  });
  return srv;
}

test('panelSlot: slot 4 from a 5-slot server, refused by a server without it, in-process evaluators pass', () => {
  assert.deepEqual([SLOT_LATEST, SLOT_BEST, SLOT_ANCHOR, SLOT_PANEL], [0, 1, 3, 4]);
  const client = (n: number) => Object.assign(Object.create(InferenceClient.prototype) as InferenceClient, { nSlots: n });
  assert.equal(panelSlot(client(5)), 4);
  assert.throws(() => panelSlot(client(4)), /no panel slot/);
  assert.throws(() => panelSlot(client(3)), /no panel slot/);
  assert.equal(panelSlot(new HashEvaluator()), 4);
  assert.equal(anchorSlot(client(5)), 3);
});

test('mock server: the panel slot (4) answers with its own model only when the run has ckpt/panel.pt', { skip: !hasPy ? 'python3 with numpy+pyyaml not available' : false, timeout: 300_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rfrun-panel-'));
  let srv: ChildProcess | null = null;
  try {
    const r = spawnSync(process.execPath, ['--import', 'tsx', join(ROOT, 'tools/train-schema.ts'), '--out', dir], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const cfg = spawnSync(PY, ['-c', `import json,sys; sys.path.insert(0, ${JSON.stringify(join(ROOT, 'python'))}); from riftzero.config import DEFAULTS; print(json.dumps(DEFAULTS))`], { encoding: 'utf8' });
    writeFileSync(join(dir, 'config.json'), cfg.stdout);
    mkdirSync(join(dir, 'ckpt'), { recursive: true });
    writeFileSync(join(dir, 'ckpt', 'anchor.pt'), 'mock anchor');
    // an anchor and no panel net: 4 slots, the panel opponent is refused at connect time
    const port0 = await freePort();
    srv = await mockServer(dir, port0);
    const c0 = await InferenceClient.connect({ port: port0, retries: 5 });
    assert.equal(c0.nSlots, 4);
    assert.throws(() => panelSlot(c0), /no panel slot/);
    await c0.close(); srv.kill();
    // with ckpt/panel.pt (the launcher's eval.panel.net copy): 5 slots, each frozen net answers from its own slot
    writeFileSync(join(dir, 'ckpt', 'panel.pt'), 'mock panel');
    const port = await freePort();
    srv = await mockServer(dir, port);
    const c = await InferenceClient.connect({ port, retries: 5 });
    assert.equal(c.nSlots, 5);
    const g = samplePositions(4, 1)[0]; const p = g.pending!.player; const legal = getLegalActions(g, p);
    const obs = encodeObservation(g, p); const req = { obs, acts: encodeActions(g, p, legal, obs) };
    const [latest, anchor, panel] = await Promise.all([c.evaluate(req, 0), c.evaluate(req, anchorSlot(c)), c.evaluate(req, panelSlot(c))]);
    assert.equal(latest.value, 0);
    assert.ok(Math.abs(anchor.value - 0.3) < 1e-6, String(anchor.value));
    assert.ok(Math.abs(panel.value - 0.4) < 1e-6, String(panel.value));
    await c.close();
  } finally { srv?.kill(); rmSync(dir, { recursive: true, force: true }); }
});

// ---- the frozen eval nets are never training opponents
class SlotSpy implements Evaluator {
  count = 0; slots = new Set<number>();
  private inner = new UniformEvaluator();
  evaluate(req: EvalRequest, slot = 0): Promise<EvalResult> { this.count++; this.slots.add(slot); return this.inner.evaluate(req); }
}

test('a training game asks the servers for slots 0 and 1 only: the anchor and the panel net cannot be training opponents', { timeout: 600_000 }, async () => {
  const D = join(ROOT, 'data/meta-decks/');
  const decks: [NamedDeck, NamedDeck] = [loadDeckFile(D + '01-azir.json'), loadDeckFile(D + '02-vex.json')];
  const fast = { ...DEFAULT_SEARCH, fullSims: 4, fastSims: 2, fullProb: 0.5, maxConsidered: 4 };
  const seen: Record<string, number[]> = {};
  for (const kind of ['self', 'best', 'bot', 'searchai'] as OpponentKind[]) {
    const ev = new SlotSpy();
    await playTrainingGame({ env: new FactoredEnv(), ev, search: fast, caps: { ...DEFAULT_CAPS, maxTurns: 6 }, rng: makeRng(3), decks, seed: 11, firstPlayer: 0,
      kind, netSeat: kind === 'self' ? null : 0, pointsShaping: 0, searchAiOptions: { turnNodes: 40, replanNodes: 20, turnBudget: 100 } });
    seen[kind] = [...ev.slots].sort();
    assert.ok(ev.count > 0);
  }
  assert.deepEqual(seen, { self: [0], best: [0, 1], bot: [0], searchai: [0] });
  // and no opponent kind can name them: the mix only knows self, best, bot and searchai
  const src = readFileSync(join(ROOT, 'src/ai/selfplay/opponents.ts'), 'utf8') + readFileSync(join(ROOT, 'src/ai/selfplay/worker.ts'), 'utf8');
  assert.ok(!/SLOT_PANEL|SLOT_ANCHOR|panelSlot|anchorSlot/.test(src), 'self-play code does not mention the frozen eval slots');
});

// ---- the code version in every eval file
test('codeVersion: commit and branch; uncommitted changes to tracked files show as dirty with a hash of the diff', () => {
  const d = mkdtempSync(join(tmpdir(), 'code-version-'));
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: d, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    assert.deepEqual(codeVersion(d), {}, 'not a git checkout');
    git('init', '-q', '-b', 'main');
    writeFileSync(join(d, 'a.txt'), 'one\n');
    git('add', 'a.txt'); git('commit', '-q', '-m', 'first');
    const head = git('rev-parse', 'HEAD').trim();
    assert.deepEqual(codeVersion(d), { commit: head, branch: 'main', dirty: false });
    writeFileSync(join(d, 'untracked.txt'), 'x');                       // untracked files are not looked at
    assert.deepEqual(codeVersion(d), { commit: head, branch: 'main', dirty: false });
    writeFileSync(join(d, 'a.txt'), 'two\n');
    const v = codeVersion(d);
    assert.equal(v.commit, head); assert.equal(v.dirty, true); assert.deepEqual(v.changed, ['a.txt']);
    assert.match(v.diff!, /^[0-9a-f]{40}$/);
    writeFileSync(join(d, 'a.txt'), 'three\n');
    assert.notEqual(codeVersion(d).diff, v.diff, 'another edit, another hash');
    writeFileSync(join(d, 'a.txt'), 'two\n');
    assert.equal(codeVersion(d).diff, v.diff, 'the same tree, the same hash');
    assert.ok(!existsSync(join(d, '.git', 'index.lock')));
  } finally { rmSync(d, { recursive: true, force: true }); }
  // this checkout: the function's default is the repository the tool runs from
  assert.equal(codeVersion().commit, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim());
});
