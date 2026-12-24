// COACH: review-last, the tool behind tools/review-last.ts (start it through that launcher: it fixes the engine, the
// encoder schema and the priority before this file loads anything).
//
// Options (after the record file):
//   --net <checkpoint.pt | run or bundle dir> [--step N] [--device auto|gpu|cpu] [--threads N] [--servers N] [--python path]
//                       start an inference server (or N of them) for that checkpoint and stop it again by PID.
//                       On a CPU (no free GPU, or --device cpu) the default is 2 servers of 4 torch threads each
//   --server [host:]port[,[host:]port...] [--slot best|latest|eval] [--step N] [--run-name name]
//                       use servers that are already running (never a training run's own, unless that was agreed)
//   --player 0|1        the seat to review (default: the record's `you`)
//   --sims N            simulations per decision (default 800)
//   --procs N           worker processes (default 8; 7 on a CPU), --concurrent N decisions in flight per process
//                       (default 4; 8 on a CPU). On a CPU that is 15 busy threads in all: give smaller numbers on a small box
//   --playouts N        "was it winnable": games the net plays from the same deal (default 10; 0 = none)
//   --playout-sims N    simulations per decision of the net in the reviewed seat (default 96, the bot's own setting)
//   --playout-opp-sims N  ... and of the net in the other seat (default: the same)
//   --run <dir>         run directory whose self-play telemetry describes the judge (default: runs/<run of the net>)
//   --trust-hours N     window of that telemetry (default 72)
//   --numbers auto|percent|ranks   auto (default): ranks and relative costs instead of win percentages when the net
//                       does badly with the deck (tools/coach-trust.ts), win percentages otherwise
//   --top N             differences written out in full (default 5)
//   --line-sims N       simulations per move of "the net's line" under each of them (default 0 = no line)
//   --out <base>        writes <base>.md and <base>.json (default: next to the record; never inside this repository)
//   --seed N            another series of search seeds (default 0): the same review with other random numbers
//   --render <review.json> [--numbers ...] [--top N] [--refresh-noise]   write the markdown again from a saved review,
//                       nothing is searched; --refresh-noise takes the search-noise figure from the noise file as it
//                       is now and rewrites the JSON with it
//   --compare <a.json> <b.json> [--write-noise <file>]   two reviews of the same game (--seed 0 and 1): how often the
//                       net made the same choice and how far the costs moved; --write-noise stores that as the search-
//                       noise entry for this budget (data/coach-net-noise.json, the file the reviews quote)
//
// What it reuses: tools/review.ts (netDecisions, assembleNetReview: the per-decision analysis of the net coach),
// tools/coach-server.ts, tools/coach-trust.ts (the trust line), tools/coach-playout.ts (the play-outs).
// What it adds: the replay check, the process layout, and a review written for the player (reviewLastMarkdown).
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyAction, createGame, validateAction } from '../src/engine/index.ts';
import type { Action, CardDef, GameSetup, GameState, PlayerId } from '../src/engine/types.ts';
import { labelAction } from '../src/ai/coach/index.ts';
import { loadNNCalibration } from '../src/ai/coach/nn-calibration.ts';
import { schemaHash, SCHEMA_VERSION } from '../src/ai/encode/index.ts';
import { NNCoach } from '../src/ai/selfplay/nn-evaluator.ts';
import { InferenceClient, SLOT_BEST, SLOT_EVAL, SLOT_LATEST } from '../src/ai/selfplay/client.ts';
import type { GameRecord } from '../src/net/record.ts';
import { assembleNetReview, netDecisions, noiseFacts, normalizeRecord, withKnownTracking, type NetReviewOptions, type NetSettings, type Review, type ReviewedDecision } from './review.ts';
import { startServer, type Device, type Served } from './coach-server.ts';
import { poolDecks, readSelfPlayRecord, trustFor, trustText, type NumberMode, type Trust } from './coach-trust.ts';
import { openingOf, playOut, type Opening, type PlayOut } from './coach-playout.ts';

const ROOT = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..'));

// ---------------------------------------------------------------- the engine in use

export interface EngineInfo {
  /** the checkout whose src/engine and src/cards are loaded, and whether that is this checkout */
  root: string; own: boolean;
  branch: string | null; commit: string | null;
  /** uncommitted changes under src/engine or src/cards there */
  dirty: boolean;
  /** when those directories last changed in git (ISO), if known */
  lastChange: string | null;
  /** the card table there is byte-identical to this checkout's (the encoder uses this checkout's) */
  cardsSame: boolean;
  cautions: string[];
}

/** Where `src/engine/index.ts` really loads from in this process (through tools/engine-root.mjs when it is active). */
export function loadedEngineRoot(): string {
  const url = import.meta.resolve('../src/engine/index.ts');
  return realpathSync(join(dirname(fileURLToPath(url)), '../..'));
}

const git = (root: string, ...a: string[]): string | null => {
  try { return execFileSync('git', ['--no-optional-locks', '-C', root, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).trim(); } catch { return null; }
};
const sha = (file: string): string | null => { try { return createHash('sha256').update(readFileSync(file)).digest('hex'); } catch { return null; } };

/** Facts about the engine checkout, and what the reader should be told about it. Reads only (git without locks). */
export function engineInfo(rec: GameRecord, wanted = process.env.RIFTFORGE_ENGINE_ROOT): EngineInfo {
  const root = loadedEngineRoot();
  if (wanted && realpathSync(resolve(wanted)) !== root) {
    throw new Error(`the engine of ${wanted} was asked for, but src/engine loads from ${root}: start this tool through tools/review-last.ts (it registers tools/engine-root.mjs)`);
  }
  const own = root === ROOT;
  const st = git(root, 'status', '--porcelain', '--', 'src/engine', 'src/cards');
  const info: EngineInfo = {
    root, own, branch: git(root, 'rev-parse', '--abbrev-ref', 'HEAD'), commit: git(root, 'rev-parse', '--short', 'HEAD'),
    dirty: !!st, lastChange: git(root, 'log', '-1', '--format=%cI', '--', 'src/engine', 'src/cards') || null,
    cardsSame: sha(join(root, 'data/cards.json')) === sha(join(ROOT, 'data/cards.json')), cautions: [],
  };
  if (info.dirty) info.cautions.push(`the engine checkout (${root}) has uncommitted changes in src/engine or src/cards, so it may not be the engine the game was played on`);
  if (info.lastChange && rec.createdAt && Date.parse(info.lastChange) > Date.parse(rec.createdAt)) {
    info.cautions.push(`the engine there last changed on ${info.lastChange.slice(0, 10)}, after this game was played (${rec.createdAt.slice(0, 10)}): the replay matched the recorded result, but it is not proof that every position is the same`);
  }
  if (!info.cardsSame) info.cautions.push('the card data of the engine checkout differs from this checkout\'s: the game was replayed with the engine\'s cards, the net reads cards through this checkout\'s table');
  return info;
}

/** The card table the game is created with: the engine checkout's own. */
export function engineCards(root = loadedEngineRoot()): Record<string, CardDef> {
  return JSON.parse(readFileSync(join(root, 'data/cards.json'), 'utf8')) as Record<string, CardDef>;
}

// ---------------------------------------------------------------- replay, with the divergence check

/** The record does not describe a game this engine can play: nothing may be reviewed. */
export class ReplayDivergence extends Error {
  constructor(public index: number, public detail: string, total: number) {
    super(`The record does not replay on this engine: ${detail} (action ${index + 1} of ${total}). `
      + 'It was probably played on another engine build, or the file is damaged. Nothing was reviewed: a review of a game that diverged would be a review of the wrong game.');
    this.name = 'ReplayDivergence';
  }
}

export interface Replayed {
  /** the state before each action */
  states: GameState[];
  final: GameState;
  /** indexes of actions that belong to a play the engine undid (rollback) or the player took back (cancel): not decisions */
  voided: Set<number>;
  rollbacks: number; cancels: number;
  /** the first action after the setup choices the net never makes in training (battlefield picks, who goes first):
   *  the play-outs start from the state before it */
  dealIndex: number;
  /** the recorded result was there to compare with (and it matched: a mismatch throws) */
  resultChecked: boolean;
}

/** Replay `rec` from `start`, checking every step. Throws ReplayDivergence at the first sign that this is not the game
 *  that was played: an action by the wrong seat, an action the engine refuses, a game that ends early or late, a
 *  final result other than the recorded one. */
export function replayRecord(rec: GameRecord, start: GameState): Replayed {
  const n = rec.actions.length;
  const states: GameState[] = [];
  const voided = new Set<number>();
  let g = start, rollbacks = 0, cancels = 0, dealIndex = -1;
  let unitStart = 0;   // index of the top-level action that began the play in progress
  const who = (p: number) => `seat ${p}${rec.names?.[p] ? ` (${rec.names[p]})` : ''}`;
  for (let i = 0; i < n; i++) {
    const a = rec.actions[i];
    if (g.winner !== null) throw new ReplayDivergence(i, `the game is already over here (seat ${g.winner} won), but the record goes on`, n);
    const d = g.pending;
    if (!d) throw new ReplayDivergence(i, 'the engine has no decision open here, but the record has a move', n);
    if (dealIndex < 0 && d.kind !== 'chooseBattlefield' && d.kind !== 'chooseMode') dealIndex = i;
    if (a.type !== 'concede' && a.player !== d.player) throw new ReplayDivergence(i, `the record has a move by ${who(a.player)}, but the engine is waiting for ${who(d.player)} (${d.kind})`, n);
    let label: string = a.type;
    try { label = labelAction(g, a, d); } catch { /* the label is only for the message */ }
    const err = validateAction(g, a);
    if (err) throw new ReplayDivergence(i, `${who(a.player)} played "${label}", which is not legal in the replayed game (engine: ${err})`, n);
    states.push(g);
    if (!d.inStep) unitStart = i;
    let r: ReturnType<typeof applyAction>;
    try { r = applyAction(g, a); } catch (e) { throw new ReplayDivergence(i, `the engine refused "${label}" by ${who(a.player)} (${(e as Error).message})`, n); }
    if (a.type === 'cancel') { cancels++; for (let k = unitStart; k <= i; k++) voided.add(k); }
    else if (r.events[0]?.type === 'rollback') { rollbacks++; for (let k = unitStart; k <= i; k++) voided.add(k); }
    g = r.state;
  }
  if (dealIndex < 0) dealIndex = n;
  const want = rec.result;
  if (want) {
    const got = { winner: g.winner as PlayerId | null, turn: g.turn, points: g.players.map(p => p.points) };
    if (got.winner !== want.winner || got.turn !== want.turn || got.points.some((x, i) => x !== want.points[i]) || got.points.length !== want.points.length) {
      const show = (x: { winner: PlayerId | null; turn: number; points: number[] }) => `${x.winner === null ? 'no winner' : `seat ${x.winner} won`}, ${x.points.join('-')} on turn ${x.turn}`;
      throw new ReplayDivergence(n - 1, `every move was accepted, but the game ends differently: the record says ${show(want)}; the replay gives ${show(got)}`, n);
    }
  }
  return { states, final: g, voided, rollbacks, cancels, dealIndex, resultChecked: !!want };
}

// ---------------------------------------------------------------- the document

/** A decision where the player's move was not the net's choice. Whether it is LISTED depends on the search noise
 *  (listedDifferences): the document keeps all of them, so a review can be written again with another noise figure. */
export interface Difference {
  index: number; turn: number; kind: string;
  played: string; net: string;
  rank: number | null; options: number;
  /** win chance after the net's move and after the player's (the net's own count), and the gap */
  best: number; mine: number; cost: number;
  /** cost / best: the share of the net's own winning chances the move gave up */
  relative: number;
  /** the player made the net's move later in the same turn (a difference of order, not a move left out) */
  later: boolean;
  situation: string;
  line?: { by: string; label: string; turn: number }[];
  note?: string;
  /** the policy head's weight before any search on the move played (null: not among its options), on the net's move
   *  and on the option it rated highest (tools/review.ts policyOf) */
  policy?: { played: number | null; best: number; top: { label: string; prior: number }; options: number };
}

/** The same net's choice turning up at several decisions. */
export interface Pattern {
  net: string; count: number; turns: number[];
  /** turns in which the player never made that move */
  neverInTurns: number[];
  /** the largest single cost among them */
  worst: number; worstRelative: number;
}

export interface Winnable {
  games: PlayOut[];
  wins: number; losses: number; unfinished: number; errors: number;
  sims: number; oppSims: number;
  /** the state the play-outs start from: action index in the record, and what was taken from the record before it */
  fromAction: number; taken: string[];
  /** the player's own first turns in the recorded game */
  yours: Opening;
}

export interface ReviewLastDoc {
  format: 'riftforge-review-last'; version: 1; createdAt: string;
  record: { file: string; createdAt: string | null; names: string[]; you: PlayerId; actions: number; result: { winner: PlayerId | null; turn: number; points: number[] } };
  engine: EngineInfo;
  replay: { rollbacks: number; cancels: number; voided: number[]; resultChecked: boolean };
  judge: { run: string | null; step: number | null; checkpoint: string | null; sha256: string | null; device: string | null; sims: number; schema: number; schemaHash: number };
  trust: Trust;
  mode: NumberMode;
  /** win-probability points below which a cost counts as search noise, and where that figure comes from */
  noise: { points: number; source: string };
  review: Review;
  /** every decision where the player's move was not the net's choice, largest cost first (listedDifferences and
   *  patternsOf say which of them a review shows) */
  differences: Difference[];
  winnable: Winnable | null;
  timing: { decisionsSec: number; playoutsSec: number; totalSec: number; procs: number; servers: number; simulations: number };
}

/** A cost counts when it is at least the 90th percentile of what the same search moves by on a second run
 *  (data/coach-net-noise.json, nearest budget); without a measurement, one point. Never below half a point. */
export function noiseOf(n: NetSettings): { points: number; source: string } {
  const m = n.facts.noise;
  if (!m) return { points: 1, source: `not measured at ${n.sims} simulations (tools/coach-noise.ts): one point is assumed` };
  const where = [m.run, m.step !== undefined ? `step ${m.step}` : ''].filter(Boolean).join(' ');
  return { points: Math.max(0.5, m.costP90), source: `searched a second time with other random numbers, the cost of a move changed by ${m.costP90.toFixed(1)} points of win chance or less nine times in ten`
    + `${m.sameChoice !== undefined ? `, and the net's own choice was the same at ${(100 * m.sameChoice).toFixed(0)}% of the decisions` : ''} (${m.decisions} decisions at ${m.sims} simulations${where ? `, ${where}` : ''})` };
}

const sameMove = (g: GameState, a: Action, b: Action): boolean => {
  if (a.type !== b.type) return false;
  const card = (id: string) => g.objects[id]?.cardId ?? id;
  switch (a.type) {
    case 'playCard': return card(a.obj) === card((b as typeof a).obj);
    case 'hide': return card(a.obj) === card((b as typeof a).obj);
    case 'activate': return card(a.obj) === card((b as typeof a).obj) && a.abilityIndex === (b as typeof a).abilityIndex;
    case 'move': return a.to === (b as typeof a).to && a.units.slice().sort().join() === (b as typeof a).units.slice().sort().join();
    default: return false;
  }
};

/** Every decision where the player's move was not the net's choice, largest cost first. */
export function differencesOf(rec: GameRecord, player: PlayerId, rp: Replayed, r: Review): Difference[] {
  const all: Difference[] = [];
  for (const d of r.decisions) {
    if (d.rank === null || d.rank === undefined || d.rank === 1 || !d.best || !d.played || !d.bestAction) continue;
    const g = rp.states[d.index];
    let later = false;
    for (let j = d.index + 1; j < rec.actions.length && rp.states[j].turn === g.turn; j++) {
      const a = rec.actions[j];
      if (a.player === player && !rp.voided.has(j) && sameMove(rp.states[j], a, d.bestAction)) { later = true; break; }
    }
    const best = d.best.winProb, mine = d.played.winProb;
    all.push({
      index: d.index, turn: d.turn, kind: d.kind, played: d.played.label, net: d.best.label, rank: d.rank, options: d.options ?? d.candidates.length,
      best, mine, cost: d.cost, relative: best > 0 ? Math.min(1, d.cost / best) : 0, later, situation: d.situation,
      ...(d.expectedLine.length ? { line: d.expectedLine } : {}), ...(d.note ? { note: d.note } : {}), ...(d.policy ? { policy: d.policy } : {}),
    });
  }
  return all.sort((x, y) => y.cost - x.cost || x.index - y.index);
}

/** The differences a review lists: those whose cost is at least the search noise (win-probability points). */
export const listedDifferences = (ds: Difference[], noisePoints: number): Difference[] => ds.filter(d => 100 * d.cost >= noisePoints);

/** The same choice of the net at two or more decisions, at least one of them above the noise. Every difference counts
 *  towards a pattern, also the small ones: a move left out is offered again at each later window of the turn, and each
 *  of those costs little until the last. */
export function patternsOf(ds: Difference[], noisePoints: number): Pattern[] {
  const by = new Map<string, Difference[]>();
  for (const x of ds) { const k = by.get(x.net); if (k) k.push(x); else by.set(x.net, [x]); }
  const patterns: Pattern[] = [];
  for (const [net, xs] of by) {
    if (xs.length < 2 || !xs.some(x => 100 * x.cost >= noisePoints)) continue;
    const turns = [...new Set(xs.map(x => x.turn))].sort((a, b) => a - b);
    const worst = xs.reduce((m, x) => x.cost > m.cost ? x : m, xs[0]);
    patterns.push({ net, count: xs.length, turns, neverInTurns: turns.filter(t => xs.filter(x => x.turn === t).every(x => !x.later)), worst: worst.cost, worstRelative: worst.relative });
  }
  return patterns.sort((a, b) => b.count - a.count || b.worst - a.worst);
}

// ---------------------------------------------------------------- the same game reviewed twice

export interface Agreement {
  sims: number;
  /** decisions scored in both reviews */
  decisions: number;
  /** share of them where the net's move is the same in both */
  sameChoice: number;
  /** |difference| between the two reviews of the cost of the move played, and of the win chance before the move (0..1) */
  cost: { median: number; p90: number; mean: number };
  winProb: { median: number; p90: number; mean: number };
  /** decisions listed as a difference (above noise) in both, in one only, in neither */
  listed: { both: number; one: number; neither: number };
}

/** How far two reviews of the same game agree (the same record and budget, other search seeds). */
export function agreement(a: ReviewLastDoc, b: ReviewLastDoc): Agreement {
  if (a.record.actions !== b.record.actions || a.judge.sims !== b.judge.sims || a.record.you !== b.record.you) throw new Error('the two reviews are not of the same game, seat and simulation budget');
  const q = (xs: number[], p: number) => { const s = xs.slice().sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : 0; };
  const dist = (xs: number[]) => ({ median: q(xs, 0.5), p90: q(xs, 0.9), mean: xs.reduce((x, y) => x + y, 0) / Math.max(1, xs.length) });
  const other = new Map(b.review.decisions.map(d => [d.index, d]));
  const dc: number[] = [], dw: number[] = [];
  let same = 0;
  const la = new Set(listedDifferences(a.differences, a.noise.points).map(d => d.index)), lb = new Set(listedDifferences(b.differences, b.noise.points).map(d => d.index));
  const listed = { both: 0, one: 0, neither: 0 };
  for (const x of a.review.decisions) {
    const y = other.get(x.index);
    if (!y || x.rank === null || x.rank === undefined || y.rank === null || y.rank === undefined) continue;
    dc.push(Math.abs(x.cost - y.cost)); dw.push(Math.abs(x.winProbBefore - y.winProbBefore));
    if (x.best?.label === y.best?.label) same++;
    const n = (la.has(x.index) ? 1 : 0) + (lb.has(x.index) ? 1 : 0);
    if (n === 2) listed.both++; else if (n === 1) listed.one++; else listed.neither++;
  }
  return { sims: a.judge.sims, decisions: dc.length, sameChoice: dc.length ? same / dc.length : 0, cost: dist(dc), winProb: dist(dw), listed };
}

// ---------------------------------------------------------------- the review, written for the player

const pct = (x: number) => `${(100 * x).toFixed(0)}%`;
const pts = (x: number) => { const v = 100 * x; return `${v >= 9.95 ? v.toFixed(0) : v.toFixed(1)} point${Math.abs(v - 1) < 0.05 ? '' : 's'}`; };
const num = (x: number) => x.toLocaleString('en-US');
const ordinal = (k: number) => `${k}${k % 100 >= 11 && k % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][k % 10] ?? 'th'}`;
const cell = (x: string) => x.replace(/\|/g, '/');
const listOf = (xs: (string | number)[]) => xs.length <= 1 ? String(xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;

/** The size of a cost next to the largest cost of the game (a ratio, 0..1), in words. Coarse on purpose: the figure
 *  behind it is one search's estimate. */
export function sizeWords(x: number): string {
  if (x < 0.075) return 'under a tenth the size';
  if (x < 0.15) return 'about a tenth the size';
  if (x < 0.225) return 'about a fifth the size';
  if (x < 0.29) return 'about a quarter the size';
  if (x < 0.42) return 'about a third the size';
  if (x < 0.58) return 'about half the size';
  if (x < 0.71) return 'about two thirds the size';
  if (x < 0.9) return 'about three quarters the size';
  return 'about the same size';
}

const openingText = (o: Opening): string => {
  const parts = [o.mulligan ? `mulligan: ${o.mulligan}` : null, ...o.turns.map(t => `turn ${t.turn}: ${t.moves.length ? t.moves.join(', ') : 'nothing played'}`)].filter(Boolean);
  return parts.join('; ') || 'no turns of its own';
};

/** The review as the player reads it. A pure function of the document (`--render` uses it on a saved one).
 *  `mode` overrides the document's number mode; `top` is how many differences are written out in full. */
export function reviewLastMarkdown(doc: ReviewLastDoc, o: { mode?: NumberMode; top?: number } = {}): string {
  const mode = o.mode ?? doc.mode, top = o.top ?? 5;
  const r = doc.review, P = doc.record.you, Q = (1 - P) as PlayerId;
  const res = doc.record.result;
  const mineName = doc.trust.deck.name, oppName = doc.trust.matchup?.opponent ?? r.game.legends[Q] ?? 'the opponent';
  const outcome = res.winner === null ? `no result, ${res.points[P]}-${res.points[Q]} on turn ${res.turn}` : `you ${res.winner === P ? 'won' : 'lost'} ${res.points[P]}-${res.points[Q]} on turn ${res.turn}`;
  const judge = [doc.judge.run, doc.judge.step !== null ? `step ${num(doc.judge.step)}` : 'checkpoint not identified'].filter(Boolean).join(' ') + `, ${num(doc.judge.sims)} simulations a decision`;
  const L: string[] = [];
  L.push(`# Your game: ${mineName} against ${oppName} (${outcome})`);
  L.push('');
  L.push(trustText({ ...doc.trust, mode }, judge));
  L.push('');
  const eng = doc.engine;
  const engName = eng.own ? 'this checkout\'s engine' : `the engine it was played on (${[eng.branch, eng.commit].filter(Boolean).join(' at ') || eng.root})`;
  L.push(`The record was replayed on ${engName}: all ${doc.record.actions} moves were accepted${doc.replay.resultChecked ? ' and the game ends as the record says' : '; the record carries no result to compare with'}.`
    + (eng.cautions.length ? ` Caution: ${eng.cautions.join('; ')}.` : ''));

  // ---- the short version
  const scored = r.decisions.filter(d => d.rank !== null && d.rank !== undefined);
  const same = scored.filter(d => d.rank === 1).length;
  // the listed ones, biggest cost first (the net's own count of win chance lost). With win percentages the cost is
  // printed in points; without them, as a size next to the largest cost of this game
  const diffs = listedDifferences(doc.differences, doc.noise.points);
  const largest = diffs[0]?.cost ?? 0;
  const small = scored.length - same - diffs.length;
  L.push('');
  L.push('## The short version');
  L.push('');
  L.push(`- ${scored.length} of your decisions were searched. At ${same} of them you made the move the net would make.`);
  L.push(`- At ${diffs.length} the net's move looked better to it by more than its own search noise${small > 0 ? `; at the other ${small} the difference was inside that noise` : ''}.`
    + (diffs.length ? ' The largest are written out below, biggest first.' : '')
    + (diffs.length && mode === 'ranks' ? ` The biggest of them was about ${Math.max(1, Math.round(100 * largest / doc.noise.points))} times the size of that noise.` : ''));
  for (const p of patternsOf(doc.differences, doc.noise.points).slice(0, 3)) {
    const never = p.neverInTurns.length === p.turns.length ? `, and in ${p.turns.length === 1 ? 'that turn' : 'none of those turns'} did you make that move`
      : p.neverInTurns.length ? `; you made that move later in the turn except on turn${p.neverInTurns.length === 1 ? '' : 's'} ${listOf(p.neverInTurns)}` : '; each time you made that move later in the same turn';
    L.push(`- The same choice came up ${p.count} times: on turn${p.turns.length === 1 ? '' : 's'} ${listOf(p.turns)} the net's move was **${p.net}**${never}.`);
  }
  if (mode === 'percent' && r.winProbByTurn.length) L.push(`- The net's win chance for you at the start of your turns: ${r.winProbByTurn.map(x => `turn ${x.turn} ${pct(x.winProb)}`).join(', ')}.`);
  if (r.stats.unscored) L.push(`- ${r.stats.unscored} of your moves could not be scored (the net's list of options does not contain them).`);

  // ---- the biggest differences
  const size = (d: Difference) => d === diffs[0] ? 'the largest of the game' : `${sizeWords(d.cost / largest)} of the largest`;
  const costLine = (d: Difference) => mode === 'percent'
    ? `By the net's count your win chance was ${pct(d.best)} after its move and ${pct(d.mine)} after yours: a cost of ${pts(d.cost)}.`
    : d === diffs[0] ? 'By the net\'s count this was the largest difference of the game.' : `By the net's count the difference was ${sizeWords(d.cost / largest)} of the largest one.`;
  if (diffs.length) {
    L.push('');
    L.push('## The biggest differences, largest first');
    diffs.slice(0, top).forEach((d, k) => {
      L.push('');
      L.push(`### ${k + 1}. Turn ${d.turn}. You: **${d.played}**. The net: **${d.net}**`);
      L.push('');
      L.push(`- ${d.rank !== null ? `Your move was the net's ${ordinal(d.rank)} choice of ${d.options}. ` : ''}${costLine(d)}`);
      if (d.policy && mode === 'percent') {   // a share of the policy is a percentage: not in the ranks-only text
        const po = d.policy;
        L.push(`- Before any search the net's policy put ${po.played === null ? 'no weight on your move (it is not among its options)' : `${pct(po.played)} on your move`} and ${pct(po.best)} on the move it chose after searching`
          + (po.top.prior > po.best + 1e-9 && (po.played === null || po.top.prior > po.played + 1e-9) ? `; its highest was ${pct(po.top.prior)} on ${po.top.label}` : '') + ` (${po.options} options).`);
      }
      if (d.later) L.push('- You made the net\'s move later in the same turn, so this is about the order.');
      if (d.note) L.push(`- Note: ${d.note}`);
      L.push('- The position, as you saw it:');
      L.push('');
      L.push('```');
      L.push(d.situation);
      L.push('```');
      if (d.line?.length) {
        L.push('');
        L.push(`- One way the net continues after its move (the opponent's cards in it are guesses): ${d.line.slice(0, 8).map(s => `${s.by === 'you' ? 'you' : 'opponent'}: ${s.label}`).join('; ')}.`);
      }
    });
    if (diffs.length > top) {
      L.push('');
      L.push('## The other differences above noise');
      L.push('');
      L.push(mode === 'percent' ? '| Turn | Your move | The net\'s move | Your move\'s rank | After the net\'s move | After yours | Cost |' : '| Turn | Your move | The net\'s move | Your move\'s rank | Size of the difference |');
      L.push(mode === 'percent' ? '|---|---|---|---|---|---|---|' : '|---|---|---|---|---|');
      for (const d of diffs.slice(top)) {
        const rank = d.rank !== null ? `${d.rank} of ${d.options}` : '-';
        L.push(mode === 'percent'
          ? `| ${d.turn} | ${cell(d.played)} | ${cell(d.net)} | ${rank} | ${pct(d.best)} | ${pct(d.mine)} | ${pts(d.cost)} |`
          : `| ${d.turn} | ${cell(d.played)} | ${cell(d.net)} | ${rank} | ${size(d)} |`);
      }
    }
  }

  // ---- was it winnable
  const w = doc.winnable;
  if (w) {
    const done = w.wins + w.losses;
    L.push('');
    L.push('## Was it winnable? The net plays your seat from the same deal');
    L.push('');
    const base = doc.trust.matchup?.rate ?? null;
    L.push(`The net played your seat ${w.games.length} time${w.games.length === 1 ? '' : 's'} from your deal, against itself: it won ${w.wins} and lost ${w.losses}`
      + (w.unfinished ? `, and ${w.unfinished} did not finish by turn 40` : '') + (w.errors ? `, and ${w.errors} stopped on an error` : '') + '.'
      + (base !== null && doc.trust.matchup ? ` In its own games it wins ${pct(base)} with ${mineName} against ${oppName}, so ${done ? `${w.wins} of ${done}` : 'this'} is to be read against that, not against an even game.` : ''));
    L.push('');
    L.push(`- Your first turns: ${openingText(w.yours)}.`);
    const groups = new Map<string, PlayOut[]>();
    for (const g of w.games.filter(x => x.status !== 'error')) { const k = openingText(g.opening); const a = groups.get(k); if (a) a.push(g); else groups.set(k, [g]); }
    const ranked = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
    for (const [text, gs] of ranked.slice(0, 3)) {
      const wins = gs.filter(x => x.winner === P).length;
      L.push(`- The net's first turns in ${gs.length} of ${w.games.length} play-out${w.games.length === 1 ? '' : 's'} (${wins} won): ${text}.`);
    }
    if (ranked.length > 3) L.push(`- The other ${w.games.length - ranked.slice(0, 3).reduce((s, x) => s + x[1].length, 0)} play-outs opened in ${ranked.length - 3} other ways (all of them are in the JSON file).`);
    L.push('');
    L.push('What the play-outs are, and are not:');
    L.push('');
    L.push(`- They use the true deal: both decks are in the order they were really shuffled into, so the net starts with your opening hand${w.taken.length ? ` (${w.taken.join(' and ')} are taken from your game)` : ''} and draws what you would have drawn, until a mulligan, a recycle or a shuffle it does differently changes the order.`);
    L.push('- The net is never shown a hidden card. It decides from what your seat could see and searches worlds it deals itself, as in any game it plays. Only the game itself runs on the true cards, which is why this can be printed only after the game.');
    L.push(`- The opponent is this same net (${num(w.oppSims)} simulations a decision), not the opponent you played. Your seat had ${num(w.sims)}.`);
    const ci = done ? wilsonText(w.wins, done) : '';
    L.push(`- ${w.games.length} games is a small sample${ci ? `: ${w.wins} wins of ${done} is compatible with a true rate anywhere from ${ci}` : ''}. It shows how this net fares from your deal, not whether a strong player would have won.`);
  }

  // ---- limits
  const n = r.settings.net!;
  L.push('');
  L.push('## What this review can and cannot tell you');
  L.push('');
  L.push('- The net says how good it thinks a move is, never why. Nothing above is a rule about how to play: each line is a place where a strong program chose differently, to look at and decide for yourself.');
  if (mode === 'percent') {
    L.push(`- A win chance is the net's estimate from your seat if both players play on the way this net plays. `
      + (n.facts.searchWorstBin !== null && n.calibration.searchFittedAtSims !== null
        ? `Checked on ${num(n.facts.searchTestGames ?? 0)} of its self-play games it had not trained on, the ${n.calibration.searchFittedAtSims}-simulation estimate was within ${n.facts.searchWorstBin.toFixed(1)} points of the real win rate in every 10% band (${n.calibration.run} step ${num(n.calibration.step)})${n.sims !== n.calibration.searchFittedAtSims ? `; at ${num(n.sims)} simulations it has not been checked against results` : ''}.`
        : 'It has not been checked against results.'));
  } else {
    L.push('- The size of a difference is given next to the largest one of this game, by the net\'s own count of the two moves. It says nothing about how likely you were to win the game.');
  }
  L.push(`- Search noise: ${doc.noise.source}. Differences smaller than that are counted, not listed.`);
  L.push('- The search used only what you could see at the time. The opponent\'s hand and the order of both decks were dealt again inside every search, and the cards you had seen stayed where you knew them.');
  if (r.decisions.some(d => d.kind === 'chooseBattlefield' || d.kind === 'chooseMode')) {
    L.push('- The net never picks a battlefield or decides who goes first in its own games (both are set for it there). Its ranking of those two choices rests on how it reads the games that follow, not on practice at making them.');
  }
  const skipped = [doc.replay.voided.length ? `${doc.replay.rollbacks + doc.replay.cancels} play${doc.replay.rollbacks + doc.replay.cancels === 1 ? '' : 's'} that the engine undid or you took back` : '', 'forced moves', 'how a cost was paid'].filter(Boolean);
  L.push(`- Not reviewed: ${listOf(skipped)}.`);
  for (const c of n.warnings) L.push(`- Caution: ${c}`);
  L.push('');
  L.push(`Reviewed in ${Math.round(doc.timing.totalSec)} seconds (${Math.round(doc.timing.decisionsSec)} for the decisions${w ? `, ${Math.round(doc.timing.playoutsSec)} for the play-outs` : ''}; ${num(doc.timing.simulations)} simulations in ${doc.timing.procs} processes${doc.judge.device ? ` on ${doc.judge.device}` : ''}). Every decision and every number is in the JSON file next to this one.`);
  return L.join('\n') + '\n';
}

function wilsonText(wins: number, games: number): string {
  const z = 1.959964, p = wins / games, d = 1 + z * z / games;
  const c = (p + z * z / (2 * games)) / d, h = z * Math.sqrt(p * (1 - p) / games + z * z / (4 * games * games)) / d;
  return `${pct(Math.max(0, c - h))} to ${pct(Math.min(1, c + h))}`;
}

// ---------------------------------------------------------------- the command

const SLOTS: Record<string, number> = { latest: SLOT_LATEST, best: SLOT_BEST, eval: SLOT_EVAL };
const USAGE = `usage: node --import tsx tools/review-last.ts <game.json> (--net <checkpoint | run dir> | --server [host:]port[,...] --step N)
       [--player 0|1] [--sims 800] [--procs 8] [--concurrent 4] [--seed 0] [--playouts 10] [--playout-sims 96] [--playout-opp-sims N]
       [--run <run dir>] [--trust-hours 72] [--numbers auto|percent|ranks] [--top 5] [--line-sims 0] [--out <base>]
       [--engine <checkout> | --engine here] [--schema 1|2] [--device auto|gpu|cpu] [--threads N] [--servers N] [--no-nice]
       node --import tsx tools/review-last.ts --render <review.json> [--numbers percent|ranks] [--top N] [--refresh-noise] [--out <base>]
       node --import tsx tools/review-last.ts --compare <a.json> <b.json> [--write-noise data/coach-net-noise.json]`;

interface Endpoint { host: string; port: number }

function parseArgs(argv: string[]) {
  const flags = new Set(['no-nice', 'refresh-noise']);
  const opts: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const k = a.slice(2); if (flags.has(k)) opts[k] = '1'; else opts[k] = argv[++i] ?? ''; }
    else rest.push(a);
  }
  return { opts, rest };
}

function outBase(given: string | undefined, recFile: string): string {
  const base = resolve(given ?? join(dirname(recFile), basename(recFile).replace(/\.json$/i, '') + '.review'));
  const dir = existsSync(dirname(base)) ? realpathSync(dirname(base)) : dirname(base);
  if (dir === ROOT || dir.startsWith(ROOT + sep)) throw new Error(`${base} is inside this repository. Game records and reviews are never kept in the repo: give --out a path outside it.`);
  return base;
}

/** The worker processes this process started and that are still running (ended with it, whatever ends it). */
const WORKERS = new Set<ChildProcess>();
const stopWorkers = () => { for (const c of WORKERS) { try { c.kill('SIGTERM'); } catch { /* gone */ } } WORKERS.clear(); };
process.once('exit', stopWorkers);

/** Run one worker (this file again, with the same loader and engine). One worker failing ends the others. */
function runChild(args: string[]): Promise<void> {
  return new Promise((ok, fail) => {
    const c = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), ...args], { stdio: ['ignore', 'inherit', 'inherit'], env: process.env });
    WORKERS.add(c);
    c.once('error', e => { WORKERS.delete(c); stopWorkers(); fail(e); });
    c.once('exit', (code, signal) => {
      WORKERS.delete(c);
      if (code === 0) return ok();
      stopWorkers();
      fail(new Error(`a review worker ${signal ? `was stopped (${signal})` : `exited with ${code}`}`));
    });
  });
}

/** The start of the recorded game on the engine in use, with the seen-card memory where the net reads it. */
function startOf(rec: GameRecord): GameState {
  return withKnownTracking(createGame({ ...rec.setup, cardDb: engineCards() } as GameSetup));
}

async function main() {
  const { opts, rest } = parseArgs(process.argv.slice(2));
  const log = (s: string) => console.error(s);
  const numbers = (opts.numbers ?? 'auto') as 'auto' | NumberMode;
  if (!['auto', 'percent', 'ranks'].includes(numbers)) throw new Error('--numbers must be auto, percent or ranks');
  const top = Number(opts.top ?? '5');

  if (opts.render) {
    const doc = JSON.parse(readFileSync(opts.render, 'utf8')) as ReviewLastDoc;
    if (doc.format !== 'riftforge-review-last') throw new Error(`${opts.render} is not a review-last JSON file`);
    const base = outBase(opts.out ?? opts.render.replace(/\.json$/i, numbers === 'auto' ? '' : `.${numbers}`), opts.render);
    if (opts['refresh-noise']) {
      // the search noise as data/coach-net-noise.json has it now (measured after this review was made, say)
      const n = doc.review.settings.net!;
      n.facts.noise = noiseFacts(n.sims);
      doc.noise = noiseOf(n);
      writeFileSync(`${base}.json`, JSON.stringify(doc, null, 1));
    }
    writeFileSync(`${base}.md`, reviewLastMarkdown(doc, { mode: numbers === 'auto' ? doc.mode : numbers, top }));
    console.log(`wrote ${base}.md${opts['refresh-noise'] ? ` and ${base}.json (search noise: ${doc.noise.points.toFixed(1)} points)` : ''}`);
    return;
  }

  if (opts.compare) {
    const [a, b] = [opts.compare, rest[0]].map(f => JSON.parse(readFileSync(f, 'utf8')) as ReviewLastDoc);
    const g = agreement(a, b);
    console.log(`${g.decisions} decisions at ${g.sims} simulations, searched twice: the net's move was the same at ${(100 * g.sameChoice).toFixed(0)}%; `
      + `the cost of the move played moved by ${(100 * g.cost.median).toFixed(1)} points in the median and ${(100 * g.cost.p90).toFixed(1)} at the 90th percentile, `
      + `the win chance by ${(100 * g.winProb.median).toFixed(1)} / ${(100 * g.winProb.p90).toFixed(1)}; listed as a difference in both reviews ${g.listed.both}, in one only ${g.listed.one}`);
    if (opts['write-noise']) {
      const file = resolve(opts['write-noise']);
      const doc = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { format: 'riftforge-coach-noise', version: 1, entries: [] };
      const entry = { sims: g.sims, decisions: g.decisions, games: 1, cost: g.cost, winProb: g.winProb, sameChoice: g.sameChoice,
        checkpoint: { run: a.judge.run ?? undefined, step: a.judge.step, sha256: a.judge.sha256 ?? undefined }, date: new Date().toISOString().slice(0, 10) };
      doc.entries = [...(doc.entries as { sims: number }[]).filter(e => e.sims !== g.sims), entry].sort((x, y) => x.sims - y.sims);
      writeFileSync(file, JSON.stringify(doc, null, 1) + '\n');
      console.log(`wrote the ${g.sims}-simulation entry of ${file}`);
    }
    return;
  }

  const recFile = rest[0];
  if (!recFile || (!opts.net && !opts.server)) { console.error(USAGE); process.exit(2); }
  if (opts.net && opts.server) throw new Error('give --net (start a server for a checkpoint) or --server (use running ones), not both');
  const rec = normalizeRecord(JSON.parse(readFileSync(recFile, 'utf8')));
  const player = Number(opts.player ?? String(rec.you ?? 0)) as PlayerId;
  if (player !== 0 && player !== 1) throw new Error('--player must be 0 or 1');
  const sims = Number(opts.sims ?? '800');
  if (!(sims >= 2)) throw new Error('--sims must be at least 2');

  // ---- a worker: its share of the decisions, or of the play-outs
  if (opts.worker || opts['playout-worker']) {
    const [w, n] = (opts.worker ?? opts['playout-worker']).split('/').map(Number);
    const [host, port] = opts.server.split(':');
    const start = startOf(rec);
    const rp = replayRecord(rec, start);
    if (opts.worker) {
      const nn = await NNCoach.connect({ host, port: Number(port), slot: SLOTS[opts.slot ?? 'latest'], retries: 5 });
      try {
        const o: NetReviewOptions = { nn, sims, calibration: loadNNCalibration(opts.calibration), log, concurrent: Number(opts.concurrent ?? '4'), lineSims: 0, handSamples: 0, start,
          seed: Number(opts.seed ?? '0') };
        writeFileSync(opts.out, JSON.stringify(await netDecisions(rec, player, o, (i, k) => k % n === w && !rp.voided.has(i))));
      } finally { await nn.close(); }
    } else {
      const ev = await InferenceClient.connect({ host, port: Number(port), retries: 5 });
      try {
        const total = Number(opts.playouts), deal = rp.dealIndex < rec.actions.length ? rp.states[rp.dealIndex] : rp.final;
        const mine = Array.from({ length: total }, (_, k) => k).filter(k => k % n === w);
        const games = await Promise.all(mine.map(async k => {
          const g = await playOut({ start: deal, ev, slot: SLOTS[opts.slot ?? 'latest'], seat: player, sims: Number(opts['playout-sims']), oppSims: Number(opts['playout-opp-sims']),
            seed: (rec.setup.seed ?? 0) * 31 + 1000 + k + 100000 * Number(opts.seed ?? '0'), players: rec.setup.players.map(p => ({ name: p.name, deck: p.deck })) });
          log(`[review-last] play-out ${k + 1}/${total}: ${g.status === 'ok' ? (g.winner === player ? 'won' : 'lost') : g.status} ${g.points.join('-')} on turn ${g.turns} (${(g.ms / 1000).toFixed(0)} s)`);
          return g;
        }));
        writeFileSync(opts.out, JSON.stringify(games));
      } finally { await ev.close(); }
    }
    return;
  }

  // ---- the review
  const t0 = performance.now();
  const base = outBase(opts.out, recFile);
  const engine = engineInfo(rec);
  log(`[review-last] engine: ${engine.root}${engine.own ? ' (this checkout)' : ''}${engine.branch ? `, ${engine.branch} at ${engine.commit}` : ''}; encoder schema ${SCHEMA_VERSION} (${schemaHash()})`);
  const start = startOf(rec);
  const rp = replayRecord(rec, start);   // throws ReplayDivergence: nothing is started, nothing is written
  log(`[review-last] replayed ${rec.actions.length} actions: ${rp.final.winner === null ? 'no winner' : `seat ${rp.final.winner} won`} ${rp.final.players.map(p => p.points).join('-')} on turn ${rp.final.turn}`
    + `${rp.resultChecked ? ', as recorded' : ' (the record has no result to compare with)'}${rp.voided.size ? `; ${rp.rollbacks} undone and ${rp.cancels} cancelled plays are not reviewed` : ''}`);
  const cal = loadNNCalibration(opts.calibration);   // refuses a calibration fitted for another encoder schema
  const playouts = Math.max(0, Number(opts.playouts ?? '10'));
  const playoutSims = Number(opts['playout-sims'] ?? '96'), playoutOpp = Number(opts['playout-opp-sims'] ?? String(playoutSims));
  const lineSims = Number(opts['line-sims'] ?? '0');

  const served: Served[] = [];
  const endpoints: Endpoint[] = [];
  let onCpu = false;
  let slot = opts.slot ?? 'best';
  const info: NetSettings['served'] = {};
  try {
    if (opts.net) {
      const start1 = () => startServer({ net: opts.net, step: opts.step !== undefined ? Number(opts.step) : undefined, device: (opts.device ?? 'auto') as Device,
        gpu: opts.gpu !== undefined ? Number(opts.gpu) : undefined, threads: opts.threads !== undefined ? Number(opts.threads) : undefined, python: opts.python, log,
        backend: opts.backend === 'mock' ? 'mock' : 'torch' });
      served.push(await start1());
      // On a CPU the inference server is the limit, not the workers (measured 2026-12-21: 2 servers of 4 threads with
      // 6 workers were 1.6 times as fast as 1 server with 8; a third server with 4 workers was slower again)
      onCpu = served[0].device === 'cpu';
      const nServers = Math.max(1, Number(opts.servers ?? (onCpu ? '2' : '1')));
      for (let k = 1; k < nServers; k++) served.push(await start1());
      for (const s of served) endpoints.push({ host: s.host, port: s.port });
      slot = 'latest';
      const s0 = served[0];
      const m = /([^/\\]+)[/\\]ckpt[/\\][^/\\]+$/.exec(s0.checkpoint);
      Object.assign(info, { step: s0.step, device: s0.device, checkpoint: s0.checkpoint, sha256: s0.sha256, slot,
        run: opts['run-name'] ?? (opts.run ? basename(resolve(opts.run)) : undefined) ?? m?.[1] ?? (s0.sha256 === cal.checkpoint.sha256 ? cal.checkpoint.run : undefined) });
    } else {
      for (const e of opts.server.split(',')) {
        const m = /^(?:(.+):)?(\d+)$/.exec(e.trim());
        if (!m) throw new Error('--server wants [host:]port, or several separated by commas');
        endpoints.push({ host: m[1] ?? '127.0.0.1', port: Number(m[2]) });
      }
      if (SLOTS[slot] === undefined) throw new Error(`--slot must be one of ${Object.keys(SLOTS).join(', ')}`);
      Object.assign(info, { step: opts.step !== undefined ? Number(opts.step) : null, run: opts['run-name'] ?? (opts.run ? basename(resolve(opts.run)) : undefined),
        device: opts['served-device'] ?? null, slot });
    }
    // more decisions in flight per worker where a slow server is shared: its batches fill up
    const procs = Math.max(1, Number(opts.procs ?? (onCpu ? '7' : '8'))), concurrent = Math.max(1, Number(opts.concurrent ?? (onCpu ? '8' : '4')));
    const ep = (w: number) => { const e = endpoints[w % endpoints.length]; return `${e.host}:${e.port}`; };
    log(`[review-last] net ${info.run ?? ''} step ${info.step ?? '?'} on ${info.device ?? ep(0)}: ${sims} simulations per decision, ${procs} processes x ${concurrent} decisions, ${endpoints.length} server${endpoints.length === 1 ? '' : 's'}`);
    const common = [recFile, '--player', String(player), '--slot', slot, '--sims', String(sims), '--concurrent', String(concurrent), '--seed', opts.seed ?? '0',
      ...(opts.calibration ? ['--calibration', opts.calibration] : [])];
    mkdirSync(dirname(base), { recursive: true });
    const tmp = `${base}.tmp-${process.pid}`;
    const parts = (n: number, tag: string) => Array.from({ length: n }, (_, w) => `${tmp}.${tag}${w}.json`);

    // 1. the decisions
    const tD = performance.now();
    const dParts = parts(procs, 'd');
    let decisions: ReviewedDecision[] = [], skipped = 0;
    try {
      await Promise.all(dParts.map((f, w) => runChild([...common, '--server', ep(w), '--worker', `${w}/${procs}`, '--out', f])));
      for (const f of dParts) { const p = JSON.parse(readFileSync(f, 'utf8')) as { decisions: ReviewedDecision[]; skipped: number }; decisions = decisions.concat(p.decisions); skipped += p.skipped; }
    } finally { for (const f of dParts) rmSync(f, { force: true }); }
    const decisionsSec = (performance.now() - tD) / 1000;
    log(`[review-last] ${decisions.length} decisions searched in ${decisionsSec.toFixed(0)} s`);

    // 2. the play-outs
    const tP = performance.now();
    let games: PlayOut[] = [];
    if (playouts > 0) {
      const n = Math.min(procs, playouts), pParts = parts(n, 'p');
      try {
        await Promise.all(pParts.map((f, w) => runChild([...common, '--server', ep(w), '--playout-worker', `${w}/${n}`, '--playouts', String(playouts),
          '--playout-sims', String(playoutSims), '--playout-opp-sims', String(playoutOpp), '--out', f])));
        for (const f of pParts) games = games.concat(JSON.parse(readFileSync(f, 'utf8')) as PlayOut[]);
      } finally { for (const f of pParts) rmSync(f, { force: true }); }
      games.sort((a, b) => a.seed - b.seed);
    }
    const playoutsSec = (performance.now() - tP) / 1000;

    // 3. put it together
    const nn = await NNCoach.connect({ host: endpoints[0].host, port: endpoints[0].port, slot: SLOTS[slot], retries: 5 });
    let review: Review;
    try { review = await assembleNetReview(rec, player, decisions, skipped, { nn, sims, calibration: cal, top, log, lineSims, handSamples: 0, served: info, start }, t0); }
    finally { await nn.close(); }
    const noise = noiseOf(review.settings.net!);
    const differences = differencesOf(rec, player, rp, review);

    // 4. the judge's own record
    const runName = info.run ?? cal.checkpoint.run;
    const runDir = opts.run ? resolve(opts.run) : join(ROOT, 'runs', runName);
    const sp = readSelfPlayRecord(runDir, { hours: Number(opts['trust-hours'] ?? '72') });
    if (!sp) log(`[review-last] no self-play telemetry under ${runDir}/workers: the judge's own record with the deck is not known (--run <run dir>)`);
    const legendId = (p: number) => start.objects[start.players[p].legend]?.cardId ?? '?';
    const trust = trustFor(sp, poolDecks(ROOT, sp ? Object.keys(sp.decks) : undefined), legendId(player), legendId(1 - player),
      { mine: review.settings.net!.decks[player].name, theirs: review.settings.net!.decks[1 - player].name }, numbers === 'auto' ? {} : { force: numbers });

    const winnable: Winnable | null = playouts > 0 ? {
      games, wins: games.filter(g => g.status === 'ok' && g.winner === player).length, losses: games.filter(g => g.status === 'ok' && g.winner !== null && g.winner !== player).length,
      unfinished: games.filter(g => g.status === 'timeout' || (g.status === 'ok' && g.winner === null)).length, errors: games.filter(g => g.status === 'error').length,
      sims: playoutSims, oppSims: playoutOpp, fromAction: rp.dealIndex,
      taken: [rec.actions.slice(0, rp.dealIndex).some((_, i) => rp.states[i].pending?.kind === 'chooseBattlefield') ? 'the battlefields' : '',
        rec.actions.slice(0, rp.dealIndex).some((_, i) => rp.states[i].pending?.kind === 'chooseMode') ? 'who goes first' : ''].filter(Boolean),
      yours: openingOf(rp.dealIndex < rec.actions.length ? rp.states[rp.dealIndex] : rp.final, rec.actions.slice(rp.dealIndex), player),
    } : null;

    const doc: ReviewLastDoc = {
      format: 'riftforge-review-last', version: 1, createdAt: new Date().toISOString(),
      record: { file: resolve(recFile), createdAt: rec.createdAt ?? null, names: rec.names ?? rec.setup.players.map(p => p.name), you: player, actions: rec.actions.length,
        result: { winner: rp.final.winner as PlayerId | null, turn: rp.final.turn, points: rp.final.players.map(p => p.points) } },
      engine, replay: { rollbacks: rp.rollbacks, cancels: rp.cancels, voided: [...rp.voided].sort((a, b) => a - b), resultChecked: rp.resultChecked },
      judge: { run: runName ?? null, step: info.step ?? null, checkpoint: info.checkpoint ?? null, sha256: info.sha256 ?? null, device: info.device ?? null, sims, schema: SCHEMA_VERSION, schemaHash: schemaHash() },
      trust, mode: trust.mode, noise, review, differences, winnable,
      timing: { decisionsSec, playoutsSec, totalSec: (performance.now() - t0) / 1000, procs, servers: endpoints.length, simulations: review.stats.simulations ?? 0 },
    };
    writeFileSync(`${base}.json`, JSON.stringify(doc, null, 1));
    writeFileSync(`${base}.md`, reviewLastMarkdown(doc, { top }));
    console.log(`wrote ${base}.md and ${base}.json: ${review.stats.analysed} decisions, ${listedDifferences(differences, noise.points).length} differences above noise, ${games.length} play-outs, ${doc.timing.totalSec.toFixed(0)} s`
      + ` (${trust.mode === 'ranks' ? 'ranks and relative costs' : 'win percentages'})`);
  } finally {
    for (const s of served) { await s.stop(); log(`[coach-server] stopped pid ${s.pid}`); }
  }
}

if (process.argv[1]?.endsWith('coach-review-last.ts')) {
  main().catch(e => {
    console.error((e as Error).message);
    if (e instanceof ReplayDivergence) {
      let root = '?';
      try { root = loadedEngineRoot(); } catch { /* keep the first message */ }
      console.error(`The engine used was ${root}${root === ROOT ? ' (this checkout)' : ''}. --engine <checkout> names the one the game was played on (--engine here: this checkout).`);
    }
    process.exit(e instanceof ReplayDivergence ? 3 : 1);
  });
}
