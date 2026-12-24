// COACH: is the net's win chance closer to what happens than the hand-tuned evaluation's, on games the net never
// trained on? (docs/ai/coach-net-heldout.md)
//
//   node --import tsx tools/coach-heldout.ts play --net <checkpoint.pt | run dir> --out <dir> [--games 240]
//        [--seed0 9100000] [--sims 96] [--weak-sims 16] [--servers 4] [--threads 4] [--procs 8] [--concurrent 3]
//        [--device cpu|auto|gpu] [--config config/train-epyc-3.yaml] [--max-turns 40]
//   node --import tsx tools/coach-heldout.ts report --out <dir> [--boot 2000] [--write report]
//
// play: new games on seeds seed0, seed0 + 1, ... (the schedule is a function of the game's number only: gameSpec), the
// decks drawn evenly from the config's pool. Each game is saved as a record tools/review.ts reads (g<seed>.json), then
// replayed the way a review replays it (startGame: the seen-card memory is on in a schema-v2 process), and at each
// quiet decision (one per turn, player and decision kind: the rule tools/coach-calibrate.ts fitted the heuristic on)
// both coaches are asked for the win chance of the position as it stands:
//   heuristic  winProb(evaluate(g, p, weights, { plan }))     = analyse().winProbNow
//   net        netPosition(g, p, { nn, sims, calibration })   = analyseNet().winProbNow / staticWinProb
// The rows go to g<seed>.rows.json. A game whose rows file exists is skipped, so the command can be run again after
// an interruption. Games are new and are not self-play shards: no checkpoint has trained on them.
// report: Brier, log-loss, AUC, reliability and the estimates in lost positions, over all rows and by kind of game,
// seat and turn bucket, with a bootstrap over games for the differences. Writes <write>.json and <write>.md.
//
// The servers this starts run on the CPU unless --device says otherwise, in their own temporary directories, and are
// stopped by PID (tools/coach-server.ts). Nothing is written into a run directory.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { applyAction } from '../src/engine/index.ts';
import type { GameState, PlayerId } from '../src/engine/types.ts';
import { makeRng } from '../src/engine/rng.ts';
import { evaluate } from '../src/ai/eval.ts';
import { planFor } from '../src/ai/plans/index.ts';
import { winProb } from '../src/ai/coach/winprob.ts';
import { netPosition } from '../src/ai/coach/analyse.ts';
import { loadNNCalibration, type NNCalibration } from '../src/ai/coach/nn-calibration.ts';
import { NNCoach } from '../src/ai/selfplay/nn-evaluator.ts';
import { InferenceClient, SLOT_LATEST } from '../src/ai/selfplay/client.ts';
import type { Evaluator } from '../src/ai/selfplay/evaluator.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH } from '../src/ai/selfplay/config.ts';
import { loadDeckFile, type NamedDeck } from '../src/ai/selfplay/decks.ts';
import { KNOWN_TRACKING, schemaHash } from '../src/ai/encode/index.ts';
import type { GameRecord } from '../src/net/record.ts';
import { playNetGame } from './net-game.ts';
import { startGame } from './review.ts';
import { startServer, type Device, type Served } from './coach-server.ts';
import { ROOT } from './sim-lib.ts';

// ---------------------------------------------------------------- the schedule

export const GAME_KINDS = ['net-net', 'net-searchai', 'net-net', 'net-searchai', 'searchai-searchai', 'net-weak'] as const;
export type GameKind = typeof GAME_KINDS[number];
export type SeatKind = 'net' | 'weak' | 'searchai';

export interface GameSpec {
  index: number; seed: number; kind: GameKind;
  /** who plays each seat, as tools/net-game.ts names them (net, net:<sims>, searchai) */
  seats: [string, string]; seatKinds: [SeatKind, SeatKind];
  decks: [string, string]; firstPlayer: PlayerId;
}

/** The pool decks of a run config (the `- decks/…json` lines of its decks.pool list), in the config's order. */
export function poolDecks(configPath: string): string[] {
  const text = readFileSync(configPath, 'utf8');
  const from = text.indexOf('\ndecks:'), to = text.indexOf('allowMirror', from);
  if (from < 0 || to < 0) throw new Error(`${configPath}: no decks.pool list found`);
  const out = [...text.slice(from, to).matchAll(/^\s*-\s*(\S+\.json)\s*$/gm)].map(m => m[1]);
  if (out.length < 2) throw new Error(`${configPath}: decks.pool has ${out.length} decks`);
  return out;
}

/** Game number `index` of the series: in sixes, two net against net, two net against SearchAI, one SearchAI against
 *  SearchAI, one net against the same net at `weakSims` simulations. The stronger seat alternates from one six to the
 *  next, the first player every second six; both decks are drawn evenly from the pool with the game's own seed. */
export function gameSpec(index: number, seed0: number, pool: string[], weakSims = 16): GameSpec {
  const kind = GAME_KINDS[index % GAME_KINDS.length], six = Math.floor(index / GAME_KINDS.length);
  const seed = seed0 + index;
  const r = makeRng(seed);
  const decks: [string, string] = [pool[Math.floor(r() * pool.length)], pool[Math.floor(r() * pool.length)]];
  const strong = six % 2, firstPlayer = (Math.floor(six / 2) % 2) as PlayerId;
  const other: [string, SeatKind] = kind === 'net-searchai' ? ['searchai', 'searchai'] : kind === 'net-weak' ? [`net:${weakSims}`, 'weak'] : ['net', 'net'];
  const seats: [string, string] = ['net', 'net'], seatKinds: [SeatKind, SeatKind] = ['net', 'net'];
  if (kind === 'searchai-searchai') { seats[0] = seats[1] = 'searchai'; seatKinds[0] = seatKinds[1] = 'searchai'; }
  else if (kind !== 'net-net') { seats[1 - strong] = other[0]; seatKinds[1 - strong] = other[1]; }
  return { index, seed, kind, seats, seatKinds, decks, firstPlayer };
}

// ---------------------------------------------------------------- rows

/** Decision kinds that get a row, and at most one row per (turn, player, kind) in a row: tools/coach-calibrate.ts. */
export const ROW_KINDS = new Set(['mainAction', 'chainResponse', 'showdownAction']);

export interface RowPoint { index: number; g: GameState; p: PlayerId; kind: string; turn: number; mine: number }

/** The positions of a recorded game that get a row, replayed as a review replays the record (startGame). */
export function rowPoints(rec: GameRecord): { points: RowPoint[]; final: GameState } {
  let g = startGame(rec);
  const points: RowPoint[] = [];
  let lastKey = '';
  for (let i = 0; i < rec.actions.length; i++) {
    const d = g.pending;
    if (d && g.winner === null && !d.inStep && ROW_KINDS.has(d.kind)) {
      const key = `${g.turn}|${d.player}|${d.kind}`;
      if (key !== lastKey) { lastKey = key; points.push({ index: i, g, p: d.player, kind: d.kind, turn: g.turn, mine: g.activePlayer === d.player ? 1 : 0 }); }
    }
    g = applyAction(g, rec.actions[i]).state;
  }
  return { points, final: g };
}

/** The heuristic coach's number for the position as it stands: what analyse() returns as evalNow / winProbNow. */
export function heuristicPosition(g: GameState, p: PlayerId): { eval: number; winProb: number } {
  const e = evaluate(g, p, undefined, { plan: planFor(g, p) });
  return { eval: e, winProb: winProb(e) };
}

export interface Row {
  /** action index in the record, turn, player to act, decision kind, 1 = p is the turn player, who plays p's seat */
  i: number; turn: number; p: PlayerId; kind: string; mine: number; seat: SeatKind;
  /** heuristic: evaluate() and its calibrated win probability */
  hEval: number; h: number;
  /** net: winProbNow as analyseNet gives it (search value, or the value head when forced), where it came from, the raw
   *  value behind it, the value head alone (calibrated and raw), root options and simulations */
  n: number; nSource: 'search' | 'value'; nEval: number; nStatic: number; nStaticValue: number; options: number; sims: number;
}

export interface RowsFile {
  spec: GameSpec; status: 'ok' | 'timeout' | 'error'; error?: string;
  winner: PlayerId | null; turns: number; points: number[]; actions: number;
  checkpoint?: { step: number | null; sha256?: string }; sims: number; schemaHash: number;
  rows: Row[]; playMs: number; rowsMs: number;
}

/** Both coaches' numbers at every row position of a record. */
export async function rowsOf(rec: GameRecord, seatKinds: [SeatKind, SeatKind], nn: NNCoach, cal: NNCalibration, sims: number, concurrent = 4): Promise<Row[]> {
  const { points } = rowPoints(rec);
  const out: Row[] = new Array(points.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const k = next++;
      if (k >= points.length) return;
      const pt = points[k];
      const h = heuristicPosition(pt.g, pt.p);
      const n = await netPosition(pt.g, pt.p, { nn, sims, calibration: cal }, { seed: 1000 + pt.index });
      if (!n) throw new Error(`action ${pt.index}: no decision of player ${pt.p} to evaluate`);
      out[k] = { i: pt.index, turn: pt.turn, p: pt.p, kind: pt.kind, mine: pt.mine, seat: seatKinds[pt.p as 0 | 1], hEval: h.eval, h: h.winProb,
        n: n.winProbNow, nSource: n.source, nEval: n.evalNow, nStatic: n.staticWinProb, nStaticValue: n.staticValue, options: n.options, sims: n.sims };
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrent, points.length)) }, worker));
  return out;
}

const writeJson = (file: string, x: unknown) => { writeFileSync(`${file}.tmp`, JSON.stringify(x)); renameSync(`${file}.tmp`, file); };

/** Play game `spec`, save its record, compute its rows. */
export async function playAndScore(spec: GameSpec, o: { ev: Evaluator; cal: NNCalibration; sims: number; maxTurns: number; out: string;
  checkpoint?: RowsFile['checkpoint']; rowConcurrency?: number; log?: (s: string) => void }): Promise<RowsFile> {
  const t0 = performance.now();
  const decks = spec.decks.map(f => loadDeckFile(f.startsWith('/') ? f : join(ROOT, f))) as [NamedDeck, NamedDeck];
  const base = { spec, checkpoint: o.checkpoint, sims: o.sims, schemaHash: schemaHash() };
  const rowsPath = join(o.out, `g${spec.seed}.rows.json`);
  let rec: GameRecord, status: RowsFile['status'];
  try {
    // the net seats search as the run does: its Gumbel settings, the worlds dealt with the cards the player knows
    const r = await playNetGame({ ev: o.ev, slot: SLOT_LATEST, seats: spec.seats, decks, seed: spec.seed, firstPlayer: spec.firstPlayer, sims: o.sims,
      search: { ...DEFAULT_SEARCH, knownCards: KNOWN_TRACKING }, caps: { ...DEFAULT_CAPS, maxTurns: o.maxTurns } });
    rec = r.record; status = r.result.status === 'timeout' ? 'timeout' : 'ok';
  } catch (e) {
    const f: RowsFile = { ...base, status: 'error', error: (e as Error).message.slice(0, 400), winner: null, turns: 0, points: [0, 0], actions: 0, rows: [], playMs: performance.now() - t0, rowsMs: 0 };
    writeJson(rowsPath, f);
    return f;
  }
  writeJson(join(o.out, `g${spec.seed}.json`), rec);
  const t1 = performance.now();
  const res = rec.result!;
  // a game without a winner has no result to score an estimate against: counted, not scored
  const rows = res.winner === null ? [] : await rowsOf(rec, spec.seatKinds, new NNCoach(o.ev, SLOT_LATEST, { ...DEFAULT_SEARCH, fullProb: 1 }), o.cal, o.sims, o.rowConcurrency ?? 4);
  const f: RowsFile = { ...base, status, winner: res.winner, turns: res.turn, points: res.points, actions: rec.actions.length, rows, playMs: t1 - t0, rowsMs: performance.now() - t1 };
  writeJson(rowsPath, f);
  return f;
}

// ---------------------------------------------------------------- scores

export interface Scored { p: number; y: number; game: number }
export interface Scores {
  rows: number; games: number; base: number;
  brier: number; logLoss: number; auc: number; accuracy: number;
  /** mean |predicted − observed| over the bands, weighted by rows */
  ece: number;
  bins: { lo: number; hi: number; n: number; predicted: number; observed: number }[];
  /** rows where the estimate is at most the threshold: how many, the mean estimate, what happened, and
   *  observed − predicted (positive: too sure of the loss) */
  lost: { at: number; n: number; games: number; predicted: number; observed: number; over: number }[];
  /** the same at the winning end (estimate at least 1 − threshold); over = predicted − observed (positive: too sure of the win) */
  won: { at: number; n: number; games: number; predicted: number; observed: number; over: number }[];
}

/** Area under the ROC curve, ties counted as half. */
export function auc(xs: Scored[]): number {
  const s = xs.slice().sort((a, b) => a.p - b.p);
  let pos = 0, sumRank = 0;
  for (let i = 0; i < s.length;) {
    let j = i; while (j < s.length && s[j].p === s[i].p) j++;
    const rank = (i + 1 + j) / 2;   // mean of ranks i+1 .. j
    for (let k = i; k < j; k++) if (s[k].y) { pos++; sumRank += rank; }
    i = j;
  }
  const neg = s.length - pos;
  return pos && neg ? (sumRank - pos * (pos + 1) / 2) / (pos * neg) : NaN;
}

const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;

export function scores(xs: Scored[]): Scores {
  const eps = 1e-6;
  const edges = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0001];
  const bins = edges.slice(0, -1).map((lo, k) => {
    const sel = xs.filter(x => x.p >= lo && x.p < edges[k + 1]);
    return { lo, hi: Math.min(1, edges[k + 1]), n: sel.length, predicted: mean(sel.map(x => x.p)), observed: mean(sel.map(x => x.y)) };
  }).filter(b => b.n > 0);
  const tail = (sel: Scored[], at: number, sign: 1 | -1) => {
    const predicted = mean(sel.map(x => x.p)), observed = mean(sel.map(x => x.y));
    return { at, n: sel.length, games: new Set(sel.map(x => x.game)).size, predicted, observed, over: sign * (observed - predicted) };
  };
  return {
    rows: xs.length, games: new Set(xs.map(x => x.game)).size, base: mean(xs.map(x => x.y)),
    brier: mean(xs.map(x => (x.p - x.y) ** 2)),
    logLoss: mean(xs.map(x => -Math.log(Math.max(eps, x.y ? x.p : 1 - x.p)))),
    auc: auc(xs), accuracy: mean(xs.map(x => ((x.p >= 0.5 ? 1 : 0) === x.y ? 1 : 0))),
    ece: bins.reduce((s, b) => s + b.n * Math.abs(b.predicted - b.observed), 0) / Math.max(1, xs.length),
    bins,
    lost: [0.2, 0.1].map(at => tail(xs.filter(x => x.p <= at), at, 1)),
    won: [0.2, 0.1].map(at => tail(xs.filter(x => x.p >= 1 - at), at, -1)),
  };
}

export interface Paired { game: number; y: number; a: number; b: number }
export interface Difference { brier: number; brierLo: number; brierHi: number; auc: number; aucLo: number; aucHi: number; resamples: number }

/** a − b in Brier and AUC with a 95% interval from resampling whole games (rows of a game move together). */
export function difference(rows: Paired[], resamples: number, seed = 1): Difference {
  const byGame = new Map<number, Paired[]>();
  for (const r of rows) { let l = byGame.get(r.game); if (!l) byGame.set(r.game, l = []); l.push(r); }
  const games = [...byGame.values()];
  const stat = (sel: Paired[]) => ({
    brier: mean(sel.map(r => (r.a - r.y) ** 2)) - mean(sel.map(r => (r.b - r.y) ** 2)),
    auc: auc(sel.map(r => ({ p: r.a, y: r.y, game: r.game }))) - auc(sel.map(r => ({ p: r.b, y: r.y, game: r.game }))),
  });
  const point = stat(rows);
  const rng = makeRng(seed);
  const bs: number[] = [], as: number[] = [];
  for (let k = 0; k < resamples; k++) {
    const sel: Paired[] = [];
    for (let j = 0; j < games.length; j++) for (const r of games[Math.floor(rng() * games.length)]) sel.push(r);
    const s = stat(sel);
    bs.push(s.brier); if (Number.isFinite(s.auc)) as.push(s.auc);
  }
  const q = (v: number[], f: number) => { const s = v.slice().sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.round(f * (s.length - 1))))] : NaN; };
  return { brier: point.brier, brierLo: q(bs, 0.025), brierHi: q(bs, 0.975), auc: point.auc, aucLo: q(as, 0.025), aucHi: q(as, 0.975), resamples };
}

export const TURN_BUCKETS: { tag: string; label: string; lo: number; hi: number | null }[] = [
  { tag: 't0_4', label: 'turns 0-3', lo: 0, hi: 4 }, { tag: 't4_8', label: 'turns 4-7', lo: 4, hi: 8 },
  { tag: 't8_12', label: 'turns 8-11', lo: 8, hi: 12 }, { tag: 't12p', label: 'turns 12+', lo: 12, hi: null },
];

export interface FlatRow extends Row { game: number; gameKind: GameKind; y: number }
export const ESTIMATORS: { key: string; label: string; of: (r: FlatRow) => number }[] = [
  { key: 'heuristic', label: 'heuristic (analyse)', of: r => r.h },
  { key: 'net', label: 'net, as reviewed (analyseNet)', of: r => r.n },
  { key: 'netValue', label: 'net, value head alone', of: r => r.nStatic },
  { key: 'netRaw', label: 'net, value head uncalibrated', of: r => (Math.max(-1, Math.min(1, r.nStaticValue)) + 1) / 2 },
];

export interface Slice { tag: string; label: string; rows: number; games: number; scores: Record<string, Scores>;
  /** net − heuristic, and net − the value head alone (negative Brier = the first is closer to the results) */
  netVsHeuristic: Difference; netVsValue: Difference;
  /** rows the heuristic puts at 20% or less: what each said there and what happened */
  heuristicLost: { n: number; games: number; heuristic: number; net: number; observed: number } }

export interface Report {
  games: { files: number; scored: number; timeout: number; error: number; byKind: Record<string, { games: number; rows: number }> };
  checkpoint: RowsFile['checkpoint'] | null; sims: number | null; seeds: { lo: number; hi: number } | null; resamples: number;
  slices: Slice[];
}

export function flatten(files: RowsFile[]): FlatRow[] {
  const out: FlatRow[] = [];
  for (const f of files) if (f.winner !== null) for (const r of f.rows) out.push({ ...r, game: f.spec.seed, gameKind: f.spec.kind, y: r.p === f.winner ? 1 : 0 });
  return out;
}

export function buildReport(files: RowsFile[], resamples = 2000): Report {
  const all = flatten(files);
  const slice = (tag: string, label: string, rows: FlatRow[], k: number): Slice | null => {
    if (rows.length < 30) return null;
    const sc: Record<string, Scores> = {};
    for (const e of ESTIMATORS) sc[e.key] = scores(rows.map(r => ({ p: e.of(r), y: r.y, game: r.game })));
    const hl = rows.filter(r => r.h <= 0.2);
    return { tag, label, rows: rows.length, games: new Set(rows.map(r => r.game)).size, scores: sc,
      netVsHeuristic: difference(rows.map(r => ({ game: r.game, y: r.y, a: r.n, b: r.h })), resamples, 11 + k),
      netVsValue: difference(rows.map(r => ({ game: r.game, y: r.y, a: r.n, b: r.nStatic })), resamples, 101 + k),
      heuristicLost: { n: hl.length, games: new Set(hl.map(r => r.game)).size, heuristic: mean(hl.map(r => r.h)), net: mean(hl.map(r => r.n)), observed: mean(hl.map(r => r.y)) } };
  };
  const defs: [string, string, (r: FlatRow) => boolean][] = [
    ['all', 'all rows', () => true],
    ...[...new Set(GAME_KINDS)].map(k => [`kind:${k}`, `games: ${k.replace('-', ' against ').replace('weak', 'the net at fewer simulations')}`, (r: FlatRow) => r.gameKind === k] as [string, string, (r: FlatRow) => boolean]),
    ...(['net', 'weak', 'searchai'] as SeatKind[]).map(s => [`seat:${s}`, `rows of a ${s === 'weak' ? 'weak-net' : s} seat in a game of unequal seats`, (r: FlatRow) => r.seat === s && (r.gameKind === 'net-searchai' || r.gameKind === 'net-weak')] as [string, string, (r: FlatRow) => boolean]),
    ...TURN_BUCKETS.map(b => [b.tag, b.label, (r: FlatRow) => r.turn >= b.lo && (b.hi === null || r.turn < b.hi)] as [string, string, (r: FlatRow) => boolean]),
    ['kind:mainAction', 'main-action rows (the start of a turn\'s decisions)', r => r.kind === 'mainAction'],
    ['searched', 'searched rows (more than one option: what a review analyses)', r => r.nSource === 'search'],
    ['forced', 'forced rows (one option: the value head alone)', r => r.nSource === 'value'],
    ...[...new Set(GAME_KINDS)].map(k => [`searched:${k}`, `searched rows, ${k.replace('-', ' against ').replace('weak', 'the net at fewer simulations')}`, (r: FlatRow) => r.nSource === 'search' && r.gameKind === k] as [string, string, (r: FlatRow) => boolean]),
    ...TURN_BUCKETS.map(b => [`searched:${b.tag}`, `searched rows, ${b.label}`, (r: FlatRow) => r.nSource === 'search' && r.turn >= b.lo && (b.hi === null || r.turn < b.hi)] as [string, string, (r: FlatRow) => boolean]),
  ];
  const byKind: Report['games']['byKind'] = {};
  for (const f of files) if (f.winner !== null) { const b = byKind[f.spec.kind] ??= { games: 0, rows: 0 }; b.games++; b.rows += f.rows.length; }
  const seeds = files.map(f => f.spec.seed);
  return {
    games: { files: files.length, scored: files.filter(f => f.winner !== null).length, timeout: files.filter(f => f.status !== 'error' && f.winner === null).length,
      error: files.filter(f => f.status === 'error').length, byKind },
    checkpoint: files.find(f => f.checkpoint)?.checkpoint ?? null, sims: files[0]?.sims ?? null,
    seeds: seeds.length ? { lo: Math.min(...seeds), hi: Math.max(...seeds) } : null, resamples,
    slices: defs.map(([tag, label, keep], k) => slice(tag, label, all.filter(keep), k)).filter((s): s is Slice => s !== null),
  };
}

const f3 = (x: number) => Number.isFinite(x) ? x.toFixed(3) : '-';
const pc = (x: number) => Number.isFinite(x) ? `${(100 * x).toFixed(1)}%` : '-';
const sgn = (x: number) => Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(3)}` : '-';
const pts = (x: number) => Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${(100 * x).toFixed(1)}` : '-';

export function reportMarkdown(r: Report): string {
  const L: string[] = [];
  const ck = r.checkpoint;
  L.push(`Games: ${r.games.scored} with a winner (${Object.entries(r.games.byKind).map(([k, v]) => `${k} ${v.games}`).join(', ')}), ${r.games.timeout} without (turn cap), ${r.games.error} engine errors; seeds ${r.seeds?.lo}-${r.seeds?.hi}; `
    + `net step ${ck?.step ?? '?'}${ck?.sha256 ? ` (sha256 ${ck.sha256.slice(0, 12)})` : ''}, ${r.sims} simulations; intervals: 95%, ${r.resamples} resamples of whole games.`);
  L.push('');
  L.push('| Which rows | Games | Rows | Brier: heuristic | Brier: net | net − heuristic (95%) | AUC: heuristic | AUC: net | net − heuristic (95%) | Brier: value head alone | net − value head (95%) |');
  L.push('|---|---|---|---|---|---|---|---|---|---|---|');
  for (const s of r.slices) {
    const h = s.scores.heuristic, n = s.scores.net, v = s.scores.netValue, d = s.netVsHeuristic, dv = s.netVsValue;
    L.push(`| ${s.label} | ${s.games} | ${s.rows} | ${f3(h.brier)} | ${f3(n.brier)} | ${sgn(d.brier)} (${sgn(d.brierLo)} to ${sgn(d.brierHi)}) | ${f3(h.auc)} | ${f3(n.auc)} | ${sgn(d.auc)} (${sgn(d.aucLo)} to ${sgn(d.aucHi)}) | ${f3(v.brier)} | ${sgn(dv.brier)} (${sgn(dv.brierLo)} to ${sgn(dv.brierHi)}) |`);
  }
  for (const tag of ['all', 'searched']) {
    const sl = r.slices.find(s => s.tag === tag);
    if (!sl) continue;
    L.push('');
    L.push(`Reliability, ${sl.label} (${sl.rows} rows of ${sl.games} games): mean estimate → observed win rate (rows).`);
    L.push('');
    L.push('| Band | Heuristic | Net | Net, value head alone |');
    L.push('|---|---|---|---|');
    for (let k = 0; k < 10; k++) {
      const lo = k / 10;
      const cellOf = (sc: Scores) => { const b = sc.bins.find(x => Math.abs(x.lo - lo) < 1e-9); return b ? `${pc(b.predicted)} → ${pc(b.observed)} (${b.n})` : '-'; };
      L.push(`| ${k * 10}-${k * 10 + 10}% | ${cellOf(sl.scores.heuristic)} | ${cellOf(sl.scores.net)} | ${cellOf(sl.scores.netValue)} |`);
    }
    L.push('');
    L.push(`Other scores, ${sl.label}: log-loss ${f3(sl.scores.heuristic.logLoss)} heuristic, ${f3(sl.scores.net.logLoss)} net (0.693 = always 50%); accuracy ${pc(sl.scores.heuristic.accuracy)}, ${pc(sl.scores.net.accuracy)}; `
      + `mean band gap ${(100 * sl.scores.heuristic.ece).toFixed(1)}, ${(100 * sl.scores.net.ece).toFixed(1)} points; win rate of the rows ${pc(sl.scores.net.base)}; uncalibrated value head: Brier ${f3(sl.scores.netRaw.brier)}.`);
  }
  L.push('');
  L.push('Lost positions: rows where the estimate is at most the threshold. "Gap" = observed win rate minus mean estimate, in points (positive: too sure of the loss).');
  L.push('');
  L.push('| Which rows | Heuristic ≤ 20%: rows (games), estimate → observed, gap | Net ≤ 20% | Heuristic ≤ 10% | Net ≤ 10% | Where the heuristic says ≤ 20%: heuristic / net / observed |');
  L.push('|---|---|---|---|---|---|');
  const tailCell = (t: Scores['lost'][number]) => t.n ? `${t.n} (${t.games}), ${pc(t.predicted)} → ${pc(t.observed)}, ${pts(t.over)}` : '0';
  for (const s of r.slices) {
    const h = s.scores.heuristic.lost, n = s.scores.net.lost, hl = s.heuristicLost;
    L.push(`| ${s.label} | ${tailCell(h[0])} | ${tailCell(n[0])} | ${tailCell(h[1])} | ${tailCell(n[1])} | ${hl.n ? `${pc(hl.heuristic)} / ${pc(hl.net)} / ${pc(hl.observed)} (${hl.n} rows, ${hl.games} games)` : '-'} |`);
  }
  L.push('');
  L.push('Won positions: rows where the estimate is at least 80% / 90%. "Gap" = mean estimate minus observed win rate, in points (positive: too sure of the win).');
  L.push('');
  L.push('| Which rows | Heuristic ≥ 80% | Net ≥ 80% | Heuristic ≥ 90% | Net ≥ 90% |');
  L.push('|---|---|---|---|---|');
  for (const s of r.slices) {
    const h = s.scores.heuristic.won, n = s.scores.net.won;
    L.push(`| ${s.label} | ${tailCell(h[0])} | ${tailCell(n[0])} | ${tailCell(h[1])} | ${tailCell(n[1])} |`);
  }
  return L.join('\n') + '\n';
}

export function readRowsFiles(dir: string): RowsFile[] {
  return readdirSync(dir).filter(f => /^g\d+\.rows\.json$/.test(f)).sort().map(f => JSON.parse(readFileSync(join(dir, f), 'utf8')) as RowsFile);
}

// ---------------------------------------------------------------- command line

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const arg = (k: string, d?: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
  const outArg = arg('out');
  if (!outArg || (cmd !== 'play' && cmd !== 'report')) {
    console.error('usage: tools/coach-heldout.ts play --net <checkpoint | run dir> --out <dir> [--games 240] [--seed0 9100000] [--sims 96] [--weak-sims 16]\n'
      + '           [--servers 4] [--threads 4] [--procs 8] [--concurrent 3] [--device cpu|auto|gpu] [--config config/train-epyc-3.yaml] [--max-turns 40]\n'
      + '       tools/coach-heldout.ts report --out <dir> [--boot 2000] [--write <base>]');
    process.exit(2);
  }
  const out = resolve(outArg);
  const log = (s: string) => console.error(s);
  if (cmd === 'report') {
    const rep = buildReport(readRowsFiles(out), Number(arg('boot', '2000')));
    const base = arg('write', join(out, 'report'))!;
    writeFileSync(`${base}.json`, JSON.stringify(rep, null, 1));
    writeFileSync(`${base}.md`, reportMarkdown(rep));
    console.log(reportMarkdown(rep));
    return;
  }
  mkdirSync(out, { recursive: true });
  const games = Number(arg('games', '240')), seed0 = Number(arg('seed0', '9100000')), sims = Number(arg('sims', '96')), weakSims = Number(arg('weak-sims', '16'));
  const maxTurns = Number(arg('max-turns', '40'));
  const pool = poolDecks(resolve(arg('config', join(ROOT, 'config/train-epyc-3.yaml'))!));
  const specs = Array.from({ length: games }, (_, i) => gameSpec(i, seed0, pool, weakSims));
  const worker = arg('worker');
  if (worker) {
    // one of --procs: every N-th game, `concurrent` at a time, on the server it was given
    const [w, n] = worker.split('/').map(Number);
    const ev = await InferenceClient.connect({ port: Number(arg('server')), retries: 5 });
    const cal = loadNNCalibration();
    const checkpoint = { step: arg('served-step') !== undefined ? Number(arg('served-step')) : null, ...(arg('served-sha256') ? { sha256: arg('served-sha256') } : {}) };
    const mine = specs.filter(s => s.index % n === w && !existsSync(join(out, `g${s.seed}.rows.json`)));
    let next = 0;
    const run = async () => {
      for (;;) {
        const s = mine[next++];
        if (!s) return;
        const f = await playAndScore(s, { ev, cal, sims, maxTurns, out, checkpoint, log });
        log(`[heldout] game ${s.index} (${s.kind}, ${s.decks.map(d => d.replace(/^.*\/|\.json$/g, '')).join(' v ')}): ${f.status}${f.error ? ` ${f.error}` : ''}, winner ${f.winner}, turn ${f.turns}, ${f.rows.length} rows, ${(f.playMs / 1000).toFixed(0)} + ${(f.rowsMs / 1000).toFixed(0)} s`);
      }
    };
    try { await Promise.all(Array.from({ length: Math.max(1, Number(arg('concurrent', '3'))) }, run)); } finally { await ev.close?.(); }
    return;
  }
  const netArg = arg('net');
  if (!netArg) throw new Error('play needs --net <checkpoint.pt | run dir>');
  const todo = specs.filter(s => !existsSync(join(out, `g${s.seed}.rows.json`))).length;
  log(`[heldout] ${games} games in the series, ${todo} to play; schema ${schemaHash()}, ${sims} simulations`);
  if (!todo) return;
  const nServers = Math.max(1, Number(arg('servers', '4'))), procs = Math.max(1, Number(arg('procs', '8')));
  const servers: Served[] = [];
  try {
    for (let k = 0; k < nServers; k++) servers.push(await startServer({ net: netArg, step: arg('step') !== undefined ? Number(arg('step')) : undefined,
      device: arg('device', 'cpu') as Device, threads: Number(arg('threads', '4')), python: arg('python'), log }));
    await Promise.all(Array.from({ length: procs }, (_, w) => new Promise<void>((ok, fail) => {
      const sv = servers[w % servers.length];
      const c = spawn(process.execPath, ['--import', 'tsx', process.argv[1], 'play', '--out', out, '--games', String(games), '--seed0', String(seed0), '--sims', String(sims),
        '--weak-sims', String(weakSims), '--max-turns', String(maxTurns), ...(arg('config') ? ['--config', arg('config')!] : []), '--concurrent', arg('concurrent', '3')!,
        '--worker', `${w}/${procs}`, '--server', String(sv.port), ...(sv.step !== null ? ['--served-step', String(sv.step)] : []), '--served-sha256', sv.sha256],
        { stdio: ['ignore', 'inherit', 'inherit'] });
      c.once('error', fail);
      c.once('exit', code => code === 0 ? ok() : fail(new Error(`worker ${w} exited with ${code}`)));
    })));
  } finally { for (const s of servers) { await s.stop(); log(`[coach-server] stopped pid ${s.pid}`); } }
}

if (process.argv[1]?.endsWith('coach-heldout.ts')) main().catch(e => { console.error((e as Error).stack ?? (e as Error).message); process.exit(1); });
