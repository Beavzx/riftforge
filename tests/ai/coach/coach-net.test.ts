// COACH with the net as its evaluator, the parts added on feat/coach-net (2026-12-24):
//  - tools/review.ts --evaluator heuristic|net, --run <dir> --which step_N (evaluatorChoice, and the command itself with
//    the mock inference backend);
//  - the policy head's weight on the move played and on the net's move, in the review's rows and its text;
//  - netPosition / heuristicPosition: the two numbers tools/coach-heldout.ts compares are the ones the reviews print;
//  - the held-out tool's schedule, row rule, scores and report.
// The network is a stand-in whose output is a hash of what it is sent (no inference server), as in nn-review.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyAction } from '../../../src/engine/index.ts';
import { analyse, analyseNet } from '../../../src/ai/coach/index.ts';
import { netPosition } from '../../../src/ai/coach/analyse.ts';
import { loadNNCalibration } from '../../../src/ai/coach/nn-calibration.ts';
import { NNCoach } from '../../../src/ai/selfplay/nn-evaluator.ts';
import { HashEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { V2 } from '../../../src/ai/encode/index.ts';
import { evaluatorChoice, normalizeRecord, reviewNet, simulate, startGame, toMarkdown, type Review } from '../../../tools/review.ts';
import { GAME_KINDS, ROW_KINDS, auc, buildReport, difference, gameSpec, heuristicPosition, playAndScore, poolDecks, readRowsFiles, reportMarkdown, rowPoints, scores,
  type RowsFile, type Scored } from '../../../tools/coach-heldout.ts';
import type { GameRecord } from '../../../src/net/record.ts';
import { ROOT } from '../../../tools/sim-lib.ts';

const SEARCH = { ...DEFAULT_SEARCH, fullProb: 1 };
const coach = () => new NNCoach(new HashEvaluator(), 1, SEARCH);
const POOL: [string, string] = ['decks/home-azir.json', 'decks/home-vex.json'];
const cal = loadNNCalibration();

function recorded(seed: number, n: number): GameRecord {
  const rec = normalizeRecord(JSON.parse(JSON.stringify(simulate(seed, POOL, 'bot', 'bot'))));
  return { ...rec, actions: rec.actions.slice(0, n) };
}

// ---------------------------------------------------------------- the evaluator choice

test('evaluatorChoice: the hand-tuned evaluation is the default; a net is named by --run/--which, --net or --server', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rfcoach-'));
  try {
    const run = join(dir, 'epyc-9');
    mkdirSync(join(run, 'ckpt'), { recursive: true });
    for (const f of ['step_300.pt', 'latest.pt']) writeFileSync(join(run, 'ckpt', f), 'x');
    writeFileSync(join(run, 'config.json'), JSON.stringify({ encoder: { schema: 2 } }));
    assert.deepEqual(evaluatorChoice({}), { evaluator: 'heuristic' });
    assert.deepEqual(evaluatorChoice({ evaluator: 'heuristic' }), { evaluator: 'heuristic' });
    // the options that meant "net" before the flag existed still do
    assert.deepEqual(evaluatorChoice({ net: 'x.pt' }), { evaluator: 'net', net: 'x.pt' });
    assert.deepEqual(evaluatorChoice({ server: '47100' }), { evaluator: 'net' });
    assert.deepEqual(evaluatorChoice({ evaluator: 'net', run, which: 'step_300' }), { evaluator: 'net', net: join(run, 'ckpt/step_300.pt'), runName: 'epyc-9', schema: 2 });
    // no --which: the file the run's own servers hold
    assert.equal(evaluatorChoice({ evaluator: 'net', run }).net, join(run, 'ckpt/latest.pt'));
    assert.throws(() => evaluatorChoice({ evaluator: 'net' }), /needs the net/);
    assert.throws(() => evaluatorChoice({ evaluator: 'net', run, which: 'step_301' }), /no .*step_301\.pt/);
    assert.throws(() => evaluatorChoice({ evaluator: 'net', run, which: '../../etc/passwd' }), /--which must be/);
    assert.throws(() => evaluatorChoice({ evaluator: 'net', run, net: 'x.pt' }), /name the net once/);
    assert.throws(() => evaluatorChoice({ evaluator: 'net', which: 'step_300', net: 'x.pt' }), /--which needs --run/);
    assert.throws(() => evaluatorChoice({ evaluator: 'heuristic', net: 'x.pt' }), /give one evaluator/);
    assert.throws(() => evaluatorChoice({ run }), /add --evaluator net/);
    assert.throws(() => evaluatorChoice({ evaluator: 'best' }), /heuristic or net/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- the policy's weight on both moves

test('net review: each decision carries the policy\'s weight on the move played and on the net\'s, and a listed difference prints it', async () => {
  const rec = recorded(13, 70);
  const r: Review = await reviewNet(rec, 0, { nn: coach(), sims: 16, lineSims: 0, handSamples: 0, calibration: cal, top: 3 });
  const withPolicy = r.decisions.filter(d => d.policy);
  assert.ok(withPolicy.length >= 5, `${withPolicy.length} decisions with a policy reading`);
  for (const d of withPolicy) {
    const po = d.policy!;
    const rowsOf = [...d.candidates.map(c => ({ prior: c.prior!, choice: !!c.choice, played: !!c.played })), ...(d.unsearched ?? []).map(u => ({ prior: u.prior, choice: false, played: !!u.played }))];
    // the weights are the rows' own priors: all options together are the whole policy
    assert.ok(Math.abs(rowsOf.reduce((s, c) => s + c.prior, 0) - 1) < 1e-6, 'the priors of all options sum to 1');
    assert.equal(po.options, rowsOf.length);
    assert.equal(po.best, rowsOf.find(c => c.choice)!.prior);
    const mine = rowsOf.find(c => c.played);
    assert.equal(po.played, mine ? mine.prior : null);
    assert.equal(po.top.prior, Math.max(...rowsOf.map(c => c.prior)));
    if (d.rank === 1) assert.equal(po.played, po.best);
  }
  assert.ok(r.mistakes.length > 0, 'the stand-in net disagrees with the bot somewhere');
  const md = toMarkdown(r);
  // one line per listed difference, after "Net preferred", with both weights; the legend explains it once
  const lines = md.split('\n');
  const at = lines.map((l, i) => l.startsWith('- Policy before search') ? i : -1).filter(i => i >= 0);
  assert.equal(at.length, r.mistakes.filter(m => m.policy).length);
  for (const i of at) {
    assert.match(lines[i - 1], /^- Net preferred: \*\*/);
    assert.match(lines[i], /(\d+% on your move|your move is not among its options), \d+% on the net's/);
  }
  assert.equal(lines.filter(l => l.startsWith('- "Policy before search" is the weight')).length, 1);
  // the sections the review had before are all still there, in order
  const heads = lines.filter(l => l.startsWith('## ')).map(l => l.slice(3));
  assert.deepEqual(heads, ['Overview', 'Biggest mistakes', 'All analysed decisions', 'Talking it through']);
});

// ---------------------------------------------------------------- the two numbers the held-out tool compares

test('netPosition is analyseNet\'s win chance of the position; heuristicPosition is analyse\'s', async () => {
  const rec = recorded(21, 80);
  let g = startGame(rec);
  let searched = 0, forced = 0;
  for (let i = 0; i < rec.actions.length; i++) {
    const d = g.pending;
    if (d && d.player === 0 && g.winner === null && i % 3 === 0) {
      const nn = coach();
      const an = await analyseNet(g, 0, { nn, sims: 12, calibration: cal, lineSims: 0 }, { seed: 1000 + i, handSamples: 0 });
      const np = await netPosition(g, 0, { nn: coach(), sims: 12, calibration: cal }, { seed: 1000 + i });
      assert.ok(np, `action ${i}`);
      assert.equal(np.winProbNow, an.winProbNow, `action ${i}: winProbNow`);
      assert.equal(np.evalNow, an.evalNow);
      assert.equal(np.staticWinProb, an.staticWinProb);
      assert.equal(np.source, an.source);
      if (np.source === 'search') searched++; else forced++;
      const h = heuristicPosition(g, 0), a = analyse(g, 0, { handSamples: 0, determinizations: 1, contNodes: 10, maxCandidates: 3 });
      assert.equal(h.winProb, a.winProbNow);
      assert.equal(h.eval, a.evalNow);
    }
    g = applyAction(g, rec.actions[i]).state;
  }
  assert.ok(searched >= 5 && forced >= 1, `${searched} searched, ${forced} forced`);
  // not the player's decision: nothing to report
  const other = startGame(rec);
  assert.equal(await netPosition(other, (1 - other.pending!.player) as 0 | 1, { nn: coach(), sims: 4, calibration: cal }), null);
});

// ---------------------------------------------------------------- the held-out tool

test('coach-heldout: the schedule is a function of the game number, balanced over kinds, seats and first player', () => {
  const pool = poolDecks(join(ROOT, 'config/train-epyc-3.yaml'));
  assert.equal(pool.length, 20);
  assert.ok(pool.every(f => existsSync(join(ROOT, f))), 'a pool deck file is missing');
  assert.ok(!pool.some(f => /riven|diana/.test(f)), 'the two decks kept out of training are not in the pool');
  const specs = Array.from({ length: 240 }, (_, i) => gameSpec(i, 9100000, pool, 16));
  assert.deepEqual(specs, Array.from({ length: 240 }, (_, i) => gameSpec(i, 9100000, pool, 16)));
  const count = (f: (s: typeof specs[number]) => boolean) => specs.filter(f).length;
  assert.equal(count(s => s.kind === 'net-net'), 80);
  assert.equal(count(s => s.kind === 'net-searchai'), 80);
  assert.equal(count(s => s.kind === 'searchai-searchai'), 40);
  assert.equal(count(s => s.kind === 'net-weak'), 40);
  assert.equal(new Set(specs.map(s => s.seed)).size, 240);
  for (const kind of new Set(GAME_KINDS)) {
    const k = specs.filter(s => s.kind === kind);
    assert.equal(k.filter(s => s.firstPlayer === 0).length, k.length / 2, `${kind}: first player`);
    if (kind === 'net-searchai') { assert.equal(k.filter(s => s.seats[0] === 'net').length, k.length / 2); assert.ok(k.every(s => s.seats.includes('searchai') && s.seats.includes('net'))); }
    if (kind === 'net-weak') { assert.equal(k.filter(s => s.seatKinds[0] === 'weak').length, k.length / 2); assert.ok(k.every(s => s.seats.includes('net:16'))); }
  }
  // both seats draw from the whole pool
  for (const seat of [0, 1]) assert.ok(new Set(specs.map(s => s.decks[seat])).size >= 18);
});

test('coach-heldout: scores on rows with known answers', () => {
  const xs = (ps: number[], ys: number[]): Scored[] => ps.map((p, i) => ({ p, y: ys[i], game: i }));
  assert.equal(auc(xs([0.1, 0.2, 0.8, 0.9], [0, 0, 1, 1])), 1);
  assert.equal(auc(xs([0.9, 0.8, 0.2, 0.1], [0, 0, 1, 1])), 0);
  assert.equal(auc(xs([0.5, 0.5, 0.5, 0.5], [0, 1, 0, 1])), 0.5);          // ties count half
  assert.equal(auc(xs([0.1, 0.4, 0.4, 0.9], [0, 0, 1, 1])), 0.875);
  assert.ok(Number.isNaN(auc(xs([0.1, 0.4], [1, 1]))));
  const s = scores(xs([0.05, 0.05, 0.15, 0.95, 0.95, 0.55], [0, 1, 0, 1, 1, 0]));
  assert.equal(s.rows, 6); assert.equal(s.games, 6); assert.equal(s.base, 0.5);
  assert.ok(Math.abs(s.brier - (0.05 ** 2 + 0.95 ** 2 + 0.15 ** 2 + 0.05 ** 2 + 0.05 ** 2 + 0.55 ** 2) / 6) < 1e-12);
  assert.deepEqual(s.bins.map(b => [b.lo, b.n]), [[0, 2], [0.1, 1], [0.5, 1], [0.9, 2]]);
  // estimate at most 10%: two rows at 5%, one of them won -> too sure of the loss by 45 points
  const l10 = s.lost.find(t => t.at === 0.1)!;
  assert.equal(l10.n, 2); assert.equal(l10.observed, 0.5); assert.ok(Math.abs(l10.over - 0.45) < 1e-12);
  const l20 = s.lost.find(t => t.at === 0.2)!;
  assert.equal(l20.n, 3); assert.ok(Math.abs(l20.observed - 1 / 3) < 1e-12);
  const w10 = s.won.find(t => t.at === 0.1)!;
  assert.equal(w10.n, 2); assert.equal(w10.observed, 1); assert.ok(Math.abs(w10.over - -0.05) < 1e-12);
  // a paired difference: estimator a is right, b is 50% everywhere; whole games are resampled, the same for both
  const rows = Array.from({ length: 40 }, (_, i) => ({ game: i % 10, y: i % 2, a: i % 2 ? 0.9 : 0.1, b: 0.5 }));
  const d = difference(rows, 200, 3);
  assert.ok(Math.abs(d.brier - (0.01 - 0.25)) < 1e-12);
  assert.ok(d.brierHi < 0 && d.brierLo <= d.brier && d.brier <= d.brierHi);
  assert.equal(d.auc, 0.5);
  assert.deepEqual(difference(rows, 200, 3), d);   // seeded
});

test('coach-heldout: rows follow the heuristic calibration\'s rule (quiet decisions, a new row when turn, player or kind changes)', () => {
  const rec = recorded(4, 90);
  const { points } = rowPoints(rec);
  assert.ok(points.length > 20, `${points.length} rows`);
  let prev = '';
  for (const pt of points) {
    const d = pt.g.pending!;
    assert.ok(!d.inStep && ROW_KINDS.has(d.kind) && d.player === pt.p && pt.g.winner === null);
    const key = `${pt.turn}|${pt.p}|${pt.kind}`;
    assert.notEqual(key, prev);
    prev = key;
  }
  // as a review replays a record: with the seen-card memory in a schema-v2 process
  assert.equal(!!points[0].g.ex.known, V2);
});

test('coach-heldout: a game is played, saved as a record the review reads, scored by both coaches, and reported', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rfheld-'));
  try {
    const pool = poolDecks(join(ROOT, 'config/train-epyc-3.yaml'));
    const ev = new HashEvaluator();
    const files: RowsFile[] = [];
    // game 4 of the series: SearchAI against SearchAI; game 1: the net (the stand-in here) against SearchAI
    for (const index of [4, 1]) {
      const spec = gameSpec(index, 7700000, pool, 2);
      const f = await playAndScore(spec, { ev, cal, sims: 4, maxTurns: 40, out: dir, checkpoint: { step: 5, sha256: 'abc' } });
      assert.equal(f.status, 'ok', f.error);
      assert.notEqual(f.winner, null);
      assert.ok(f.rows.length > 30, `${f.rows.length} rows`);
      for (const r of f.rows) {
        assert.ok(r.h >= 0 && r.h <= 1 && r.n > 0 && r.n < 1 && r.nStatic > 0 && r.nStatic < 1);
        assert.equal(r.seat, spec.seatKinds[r.p as 0 | 1]);
        assert.equal(r.nSource === 'search', r.sims > 0);
        if (r.nSource === 'value') assert.equal(r.n, r.nStatic);
      }
      assert.ok(f.rows.some(r => r.nSource === 'search') && f.rows.some(r => r.nSource === 'value'));
      // the record is one tools/review.ts reads, and it replays to the result the rows are scored against
      const rec = normalizeRecord(JSON.parse(readFileSync(join(dir, `g${spec.seed}.json`), 'utf8')));
      const { final } = rowPoints(rec);
      assert.equal(final.winner, f.winner);
      files.push(f);
    }
    assert.deepEqual(readRowsFiles(dir).map(f => f.spec.seed), [7700001, 7700004]);
    const rep = buildReport(files, 20);
    assert.equal(rep.games.scored, 2);
    assert.deepEqual(rep.checkpoint, { step: 5, sha256: 'abc' });
    const all = rep.slices.find(s => s.tag === 'all')!;
    assert.equal(all.rows, files.reduce((s, f) => s + f.rows.length, 0));
    for (const tag of ['searched', 'forced']) assert.ok(rep.slices.some(s => s.tag === tag), tag);
    assert.equal(rep.slices.find(s => s.tag === 'searched')!.rows + rep.slices.find(s => s.tag === 'forced')!.rows, all.rows);
    for (const k of ['heuristic', 'net', 'netValue', 'netRaw']) assert.ok(all.scores[k].brier >= 0 && all.scores[k].brier <= 1);
    const d = all.netVsHeuristic;
    assert.ok(Math.abs(d.brier - (all.scores.net.brier - all.scores.heuristic.brier)) < 1e-12);
    const md = reportMarkdown(rep);
    assert.match(md, /Games: 2 with a winner/);
    assert.match(md, /\| all rows \| 2 \|/);
    assert.match(md, /Lost positions:/);
    // a game that already has its rows is not played again by the command (resume): the file is what marks it done
    assert.ok(existsSync(join(dir, 'g7700004.rows.json')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- the command

const VENV_PY = join(ROOT, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const PY = existsSync(VENV_PY) ? VENV_PY : process.platform === 'win32' ? 'python' : 'python3';
const hasPy = spawnSync(PY, ['-c', 'import numpy, yaml'], { encoding: 'utf8' }).status === 0;

test('tools/review.ts --evaluator net --run <dir> --which step_N: serves that checkpoint under the run\'s encoder schema; the default stays the heuristic',
  { skip: !hasPy && 'python3 with numpy+pyyaml not available' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'rfreview-'));
  try {
    const run = join(dir, 'epyc-9'), recFile = join(dir, 'game.json'), out = join(dir, 'review');
    mkdirSync(join(run, 'ckpt'), { recursive: true });
    writeFileSync(join(run, 'ckpt/step_7.pt'), 'not a checkpoint');   // the mock backend never loads it
    writeFileSync(join(run, 'config.json'), JSON.stringify({ encoder: { schema: 2 } }));
    writeFileSync(recFile, JSON.stringify(recorded(13, 50)));
    const env = { ...process.env };
    delete env.RIFTFORGE_SCHEMA; delete env.NODE_TEST_CONTEXT;
    const cmd = (extra: string[]) => spawnSync(process.execPath, ['--import', 'tsx', join(ROOT, 'tools/review.ts'), recFile, '--player', '0', '--top', '2', '--out', out, ...extra],
      { cwd: ROOT, env, encoding: 'utf8', timeout: 240000 });
    const r = cmd(['--evaluator', 'net', '--run', run, '--which', 'step_7', '--backend', 'mock', '--python', PY, '--device', 'cpu', '--sims', '8', '--procs', '1', '--line-sims', '0']);
    assert.equal(r.status, 0, r.stderr.slice(-3000));
    // started under schema 1 (the default), the run says 2: the tool starts itself again
    assert.match(r.stderr, /is an encoder schema 2 run: starting again with RIFTFORGE_SCHEMA=2/);
    assert.match(r.stderr, new RegExp(`\\[coach-server\\] starting pid \\d+ on 127\\.0\\.0\\.1:\\d+ for ${run.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/ckpt/step_7\\.pt \\(device cpu`));
    const pid = Number(/\[coach-server\] starting pid (\d+)/.exec(r.stderr)?.[1]);
    assert.match(r.stderr, new RegExp(`\\[coach-server\\] stopped pid ${pid}`));
    assert.throws(() => process.kill(pid, 0), 'the server process is still there');
    const rev = JSON.parse(readFileSync(`${out}.json`, 'utf8')) as Review;
    assert.equal(rev.settings.evaluator, 'net');
    assert.equal(rev.settings.net!.served.run, 'epyc-9');
    assert.ok(rev.settings.net!.served.checkpoint!.endsWith('/epyc-9/ckpt/step_7.pt'));
    assert.ok(rev.stats.analysed > 3);
    assert.ok(rev.decisions.some(d => d.policy));
    // a net that is not there is said before anything is started
    const bad = cmd(['--evaluator', 'net', '--run', run, '--which', 'step_8']);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /no .*step_8\.pt/);
    assert.doesNotMatch(bad.stderr, /coach-server/);
    // no option, and --evaluator heuristic: the hand-tuned review
    for (const extra of [[], ['--evaluator', 'heuristic']]) {
      const h = cmd(['--budget', 'low', ...extra]);
      assert.equal(h.status, 0, h.stderr.slice(-2000));
      const hr = JSON.parse(readFileSync(`${out}.json`, 'utf8')) as Review;
      assert.equal(hr.settings.evaluator, undefined);
      assert.equal(hr.settings.budget, 'low');
      assert.doesNotMatch(h.stderr, /coach-server/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
