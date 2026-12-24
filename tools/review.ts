// COACH: move-by-move game review.
//
//   node --import tsx tools/review.ts game.json [--player 0] [--budget low|medium|high] [--top 5] [--out review]
//   node --import tsx tools/review.ts --sim 42 [--decks 01-azir.json,02-vex.json] [--you bot|ai] [--opp ai|bot] ...
//
// Input: a game record (src/net/record.ts, exported from the game menu: "Export game record (for review)"). Also
// accepted: tools/fuzz repro files ({ spec, actions }) and { seed, decks, actions } objects (decks = DeckLists or
// data/meta-decks file names). --sim plays a fresh game (default: heuristic bot as "you" vs SearchAI) and reviews it.
//
// The game is replayed exactly (the engine is deterministic). At each decision of the reviewed player with more than
// one real option, src/ai/coach/analyse.ts scores the candidates (always including the move that was played); the
// cost of a move = estimated win probability of the best candidate minus that of the move played. Writes
// <out>.json (everything) and <out>.md (a summary meant to be read, or pasted into a chat with Claude).
//
// WITH THE TRAINED NET (the hand-tuned evaluation stays the default when no option below is given):
//   node --import tsx tools/review.ts game.json --evaluator net --run runs/epyc-3 --which step_307000 [--device cpu]
//   node --import tsx tools/review.ts game.json --net runs/<bundle or run> [--sims 800] [--device auto|gpu|cpu]
//   node --import tsx tools/review.ts game.json --net path/to/step_19250.pt
//   node --import tsx tools/review.ts game.json --server [host:]port [--slot best|latest|eval] [--step N] [--sims 800]
// --net starts an inference server for that checkpoint (tools/coach-server.ts: its own directory and a free port),
// reviews, and stops it again by PID. --server uses one that is already running. Then the win chances are the net's
// search value (calibrated, data/nn-calibration.json), each decision lists the net's ranking of the options and where
// your move ranked, and a decision made of several sub-choices is one move. Each listed difference also shows the
// policy head's weight on both moves before any search.
// --evaluator heuristic|net names the evaluator outright (default heuristic; --net or --server alone still mean net).
// --run <dir> --which step_N|latest|best|eval serves <dir>/ckpt/<which>.pt (default latest: what the run's own servers
// hold; the file's "model" weights are the averaged ones the run publishes). When the run's config.json names another
// encoder schema than this process has (RIFTFORGE_SCHEMA), the tool starts itself again with the run's. More options:
//   --sims N          simulations per decision (default 800 on a GPU, 64 on the CPU)
//   --procs N         analyse in N processes (default: half the cores, at most 8; 1 on the CPU)
//   --concurrent N    decisions in flight per process (default 4)
//   --line-sims N     simulations per move of the net's line for the listed mistakes (default sims / 8, 8 to 96; 0 = no line)
//   --server-port N, --gpu N, --threads N, --python path, --step N (with a run directory: ckpt/step_N.pt)
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { createGame, applyAction, getLegalActions } from '../src/engine/index.ts';
import type { Action, CardDef, DeckList, GameSetup, GameState, PlayerId } from '../src/engine/types.ts';
import { SearchAI, fastPolicy } from '../src/ai/index.ts';
import { analyse, handReads, calibration, type Analysis, type AnalyseOptions, type HandReads } from '../src/ai/coach/index.ts';
import { analyseNet, netLine, publicState, NET_DEFAULT_SIMS, type NetAnalysis, type NetStep } from '../src/ai/coach/index.ts';
import { loadNNCalibration, calibrate, matchupPrior, type NNCalibration } from '../src/ai/coach/nn-calibration.ts';
import { NNCoach } from '../src/ai/selfplay/nn-evaluator.ts';
import { SLOT_BEST, SLOT_EVAL, SLOT_LATEST } from '../src/ai/selfplay/client.ts';
import { schemaHash, KNOWN_TRACKING, SCHEMA_VERSION } from '../src/ai/encode/index.ts';
import { startKnownTracking } from '../src/engine/known.ts';
import { startServer, type Device, type Served } from './coach-server.ts';
import { isMana } from '../src/ai/core/policy.ts';
import { RECORD_FORMAT, newRecord, finishRecord, type GameRecord } from '../src/net/record.ts';
import { cardDb, ROOT } from './sim-lib.ts';

export const BUDGETS: Record<string, AnalyseOptions> = {
  low: { determinizations: 1, contNodes: 30, maxCandidates: 6, handSamples: 0, pvOpponentSteps: 4 },
  medium: { determinizations: 2, contNodes: 50, maxCandidates: 8, handSamples: 0, pvOpponentSteps: 6 },
  high: { determinizations: 4, contNodes: 120, maxCandidates: 12, handSamples: 0, pvOpponentSteps: 8 },
};
const HAND_SAMPLES: Record<string, number> = { low: 100, medium: 200, high: 400 };

/** A deck by file name in data/meta-decks, or by a path from the repo root (decks/home-vex.json). */
function loadDeckFile(name: string): DeckList {
  const j = JSON.parse(readFileSync(name.includes('/') ? join(ROOT, name) : join(ROOT, 'data/meta-decks', name), 'utf8'));
  return (j.deck ?? j) as DeckList;
}
const deckLabel = (file: string) => file.replace(/^.*\//, '').replace(/^\d+-|\.json$/g, '');

/** Accept a GameRecord, a fuzz repro, or { seed, decks, actions }. */
export function normalizeRecord(x: unknown): GameRecord {
  const o = x as Record<string, unknown>;
  if (o.format === RECORD_FORMAT) return o as unknown as GameRecord;
  const spec = (o.spec ?? o) as Record<string, unknown>;
  const actions = (o.actions ?? spec.actions) as Action[] | undefined;
  if (typeof spec.seed !== 'number' || !Array.isArray(spec.decks) || !Array.isArray(actions)) throw new Error('not a game record: need { format: "riftforge-game/1", setup, actions } or { seed, decks, actions }');
  const decks = (spec.decks as (DeckList | string)[]).map(d => typeof d === 'string' ? loadDeckFile(d.endsWith('.json') ? d : `${d}.json`) : d);
  const setup: Omit<GameSetup, 'cardDb'> = {
    seed: spec.seed, players: decks.map((deck, i) => ({ name: `P${i}`, deck })),
    battlefieldSelection: (spec.battlefieldSelection as 'random' | 'choose' | undefined) ?? 'random',
    firstPlayer: (spec.firstPlayer as PlayerId | undefined) ?? 0, enforceBanlist: false,
    ...(spec.manualPay ? { manualPay: spec.manualPay as boolean[] } : {}),
    ...(spec.validateDecks !== undefined ? { validateDecks: spec.validateDecks as boolean } : {}),
  };
  return { format: RECORD_FORMAT, setup, actions, source: 'sim' };
}

/** Play a fresh game for --sim and return its record. */
export function simulate(seed: number, decks: [string, string], you: 'bot' | 'ai', opp: 'bot' | 'ai'): GameRecord {
  const setup: GameSetup = { seed, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: 0, enforceBanlist: false,
    players: [{ name: `You (${deckLabel(decks[0])})`, deck: loadDeckFile(decks[0]) }, { name: `Opponent (${deckLabel(decks[1])})`, deck: loadDeckFile(decks[1]) }] };
  let g = createGame(setup);
  const rec = newRecord(setup, 'sim', 0);
  const pol = [you, opp].map((k, i) => k === 'ai' ? new SearchAI({ seed: seed * 2 + i + 1 }) : null);
  for (let i = 0; i < 4000 && g.winner === null && g.turn <= 40; i++) {
    const p = g.pending!.player;
    let a = pol[p] ? pol[p]!.choose(g, p) : fastPolicy(g, p);
    if (!a) { const legal = getLegalActions(g, p); a = legal.find(x => x.type === 'pass' || x.type === 'endTurn') ?? legal[0]; }
    g = applyAction(g, a!).state;
    rec.actions.push(a!);
  }
  return finishRecord(rec, g);
}

export interface ReviewedDecision {
  index: number; turn: number; kind: string; prompt: string;
  played: { label: string; winProb: number; score: number } | null;
  best: { label: string; winProb: number; score: number } | null;
  /** best.winProb - played.winProb (0 when the played move is the best) */
  cost: number;
  winProbBefore: number;
  candidates: { label: string; winProb: number; score: number; spread: number; played?: boolean; invalid?: boolean;
    /** net reviews: simulations behind the value, policy prior, rank (1 = the net's choice), and how the row came about */
    visits?: number; prior?: number; rank?: number; choice?: boolean; focused?: boolean; copies?: number }[];
  situation: string;
  expectedLine: { by: string; label: string; turn: number }[];
  handReads?: HandReads | null;
  note?: string;
  // ---- net reviews only
  /** win chance after the move played (null: it could not be scored) */
  winProbAfter?: number | null;
  /** the value head alone at this position, calibrated (no search) */
  staticWinProb?: number;
  /** where the move played ranked among `options` options (null: not in the net's option list) */
  rank?: number | null; options?: number;
  /** options the search never tried (outside its considered set) */
  unsearched?: { label: string; prior: number; rank: number; played?: boolean }[];
  /** the estimate at this turn is mostly the deck matchup (data/nn-calibration.json, matchup.byStage) */
  early?: boolean;
  /** the sub-choices of a factored decision on the way to the move played */
  steps?: NetStep[];
  /** forced: no search, value head only */
  source?: 'search' | 'value';
  sims?: number;
  /** the net's move as an engine action, and the raw search value of the position before the move ([-1, 1]) */
  bestAction?: Action; valueBefore?: number;
  /** the move played, also when it could not be scored (`played` is null then) */
  playedLabel?: string;
  /** the policy head's weight, before any search, on (the first sub-choice of) the move played, on the net's choice,
   *  and on the option it rated highest (one evaluation of the network from the reviewed seat). null: the move played
   *  is not in the net's option list */
  policy?: { played: number | null; best: number; top: { label: string; prior: number }; options: number };
}

/** What a net review was made with (Review.settings.net). */
export interface NetSettings {
  sims: number; lineSims: number;
  /** the net served: trainer step, run, device, checkpoint file and its SHA-256, as far as known */
  served: { step?: number | null; run?: string; device?: string | null; checkpoint?: string; sha256?: string; slot?: string };
  calibration: { run: string; step: number; date: string; searchFittedAtSims: number | null; searchIdentity: boolean; exactCheckpoint: boolean | null };
  /** per seat: the legend (short name), its deck in the net's training pool, and how many cards of this list are not in that deck */
  decks: { legend: string; name: string; pool: string | null; differs: number | null }[];
  matchup: { winRate: number; games: number } | null;
  firstPlayer: { seat: PlayerId; winRate: number | null } | null;
  warnings: string[];
  /** the measurements the header quotes (from data/nn-calibration.json and data/coach-net-noise.json) */
  facts: CalibrationFacts;
}

export interface CalibrationFacts {
  /** search value against results on unseen self-play games: largest gap of a 10%-band, in points */
  searchWorstBin: number | null; searchTestGames: number | null;
  /** the stage where the two decklists carry most of the net's skill */
  early: { lo: number; hi: number | null; brierDecksFirst: number; brierNet: number; share: number } | null;
  /** how much a cost moves when the same decision is searched again with another seed (points) */
  noise: { sims: number; decisions: number; costMedian: number; costP90: number; winMedian: number; winP90: number; run?: string; step?: number;
    /** share of those decisions where both searches made the same move the net's choice */
    sameChoice?: number } | null;
}

interface NoiseFile { entries: { sims: number; decisions: number; cost: { median: number; p90: number }; winProb: { median: number; p90: number }; sameChoice?: number; checkpoint?: { run?: string; step?: number } }[] }
const NOISE_PATH = join(ROOT, 'data/coach-net-noise.json');

/** The search-noise measurement nearest to `sims` (on a log scale) in data/coach-net-noise.json; null: not measured. */
export function noiseFacts(sims: number, file = NOISE_PATH): CalibrationFacts['noise'] {
  try {
    const es = (JSON.parse(readFileSync(file, 'utf8')) as NoiseFile).entries;
    const e = es.slice().sort((x, y) => Math.abs(Math.log(x.sims / sims)) - Math.abs(Math.log(y.sims / sims)))[0];
    if (e) return { sims: e.sims, decisions: e.decisions, costMedian: 100 * e.cost.median, costP90: 100 * e.cost.p90, winMedian: 100 * e.winProb.median, winP90: 100 * e.winProb.p90, run: e.checkpoint?.run, step: e.checkpoint?.step,
      ...(typeof e.sameChoice === 'number' ? { sameChoice: e.sameChoice } : {}) };
  } catch { /* not measured */ }
  return null;
}

export function calibrationFacts(cal: NNCalibration, sims: number): CalibrationFacts {
  const src = cal.sources.search;
  const t = src?.test?.all;
  const bins = (src?.identity ? t?.reliabilityRaw : t?.reliabilityCalibrated) ?? [];
  const worst = bins.filter(b => b.n >= 100).reduce((m, b) => Math.max(m, Math.abs(b.predicted - b.actual)), 0);
  const st = cal.matchup?.byStage.find(x => x.tag !== 'all' && x.skillShare !== null && x.skillShare >= 0.5) ?? null;
  // the measurement at the nearest budget; the header says which budget it is
  const noise = noiseFacts(sims);
  return {
    searchWorstBin: bins.length ? 100 * worst : null, searchTestGames: t?.games ?? null,
    early: st ? { lo: st.lo, hi: st.hi, brierDecksFirst: st.brierMatchupFirst, brierNet: st.brierNet, share: st.skillShare! } : null,
    noise,
  };
}

export interface Review {
  game: { names: string[]; legends: string[]; winner: PlayerId | null; turns: number; points: number[]; player: PlayerId; actions: number };
  settings: { budget: string; options: AnalyseOptions; calibration?: { a: number; b: number; heldOutLogLoss?: number; baselineLogLoss?: number };
    evaluator?: 'net'; net?: NetSettings };
  stats: { analysed: number; skipped: number; best: number; averageCost: number; costOver5: number; costOver10: number; ms: number;
    /** net reviews: moves that were the net's choice / in its top three; decisions whose move was not in its option list */
    top1?: number; top3?: number; unscored?: number; simulations?: number };
  decisions: ReviewedDecision[];
  mistakes: ReviewedDecision[];
  winProbByTurn: { turn: number; winProb: number; early?: boolean }[];
}

export function review(rec: GameRecord, player: PlayerId, budget = 'medium', top = 5, log: (s: string) => void = () => {}): Review {
  const t0 = performance.now();
  const opts = { ...(BUDGETS[budget] ?? BUDGETS.medium) };
  let g: GameState = createGame({ ...rec.setup, cardDb: cardDb() } as GameSetup);
  const legendOf = (p: number) => g.cards[g.objects[g.players[p].legend]?.cardId]?.name ?? '?';
  const legends = g.players.map((_, i) => legendOf(i));
  const decisions: ReviewedDecision[] = [];
  const states = new Map<number, GameState>();
  const winByTurn = new Map<number, number>();
  let skipped = 0;
  for (let i = 0; i < rec.actions.length; i++) {
    const a = rec.actions[i];
    const d = g.pending;
    if (d && d.player === player && g.winner === null && a.player === player && a.type !== 'concede' && a.type !== 'cancel' && !isMana(a) && d.kind !== 'payment') {
      const legal = getLegalActions(g, player).filter(x => x.type !== 'cancel' && x.type !== 'concede' && !isMana(x));
      if (legal.length > 1 || (legal.length === 1 && JSON.stringify(legal[0]) !== JSON.stringify(a))) {
        const an: Analysis = analyse(g, player, { ...opts, include: [a], seed: 1000 + i });
        if (!an.trivial) {
          const played = an.candidates.find(c => c.included) ?? null;
          const best = an.best;
          const cost = played && best && !played.invalid ? Math.max(0, best.winProb - played.winProb) : 0;
          if (!d.inStep && d.kind === 'mainAction' && !winByTurn.has(g.turn)) winByTurn.set(g.turn, an.winProbNow);
          decisions.push({
            index: i, turn: g.turn, kind: d.kind, prompt: d.prompt,
            played: played ? { label: played.label, winProb: played.winProb, score: played.score } : null,
            best: best ? { label: best.label, winProb: best.winProb, score: best.score } : null,
            cost, winProbBefore: an.winProbNow,
            candidates: an.candidates.map(c => ({ label: c.label, winProb: c.winProb, score: c.score, spread: c.spread, ...(c.included ? { played: true } : {}), ...(c.invalid ? { invalid: true } : {}) })),
            situation: an.situation, expectedLine: an.expectedLine,
            ...(played ? {} : { note: 'the move played could not be scored (engine refused it in the sampled worlds)' }),
          });
          states.set(i, g);
          log(`[review] action ${i}/${rec.actions.length} turn ${g.turn} ${d.kind}: cost ${(100 * cost).toFixed(1)}% (${an.ms.toFixed(0)} ms)`);
        } else skipped++;
      }
    }
    try { g = applyAction(g, a).state; } catch (e) { throw new Error(`record does not replay: action ${i} (${JSON.stringify(a)}) was refused: ${(e as Error).message}`); }
  }
  // the top mistakes get a hand read (the opponent's possible hand at that moment)
  const mistakes = decisions.filter(d => d.cost > 0.005).sort((x, y) => y.cost - x.cost).slice(0, top);
  for (const m of mistakes) { const st = states.get(m.index); if (st) m.handReads = handReads(st, player, HAND_SAMPLES[budget] ?? 200, 7 + m.index); }
  const c = calibration() as { a: number; b: number; heldOut?: { logLoss?: number; baselineLogLoss?: number } };
  const costs = decisions.map(d => d.cost);
  return {
    game: { names: rec.names ?? rec.setup.players.map(p => p.name), legends, winner: g.winner as PlayerId | null, turns: g.turn, points: g.players.map(p => p.points), player, actions: rec.actions.length },
    settings: { budget, options: opts, calibration: { a: c.a, b: c.b, heldOutLogLoss: c.heldOut?.logLoss, baselineLogLoss: c.heldOut?.baselineLogLoss } },
    stats: {
      analysed: decisions.length, skipped, best: decisions.filter(d => d.cost <= 0.005).length,
      averageCost: costs.length ? costs.reduce((s, v) => s + v, 0) / costs.length : 0,
      costOver5: costs.filter(x => x > 0.05).length, costOver10: costs.filter(x => x > 0.10).length, ms: performance.now() - t0,
    },
    decisions, mistakes,
    winProbByTurn: [...winByTurn.entries()].sort((x, y) => x[0] - y[0]).map(([turn, winProb]) => ({ turn, winProb })),
  };
}

// ---------------------------------------------------------------- review with the trained net

export interface NetReviewOptions {
  nn: NNCoach;
  /** simulations per decision (default 800) */
  sims?: number;
  calibration?: NNCalibration;
  top?: number;
  log?: (s: string) => void;
  /** decisions analysed at the same time (they share the inference server's batches; default 4) */
  concurrent?: number;
  /** simulations per move of the net's line shown with each listed mistake (default sims / 8, 8 to 96; 0 = none) */
  lineSims?: number;
  handSamples?: number;
  /** what is being served, for the header and the calibration check */
  served?: NetSettings['served'];
  /** replay from this state instead of createGame(rec.setup) (tests: the same game with other hidden cards) */
  start?: GameState;
  /** another series of search seeds (default 0): the same review again with other random numbers, to see how much
   *  of it is search noise (tools/review-last.ts --seed, --compare) */
  seed?: number;
}

/** A state with the seen-card memory started (src/engine/known.ts), where this process's encoder reads it
 *  (KNOWN_TRACKING: schema v2) and the state has none. The state given is not changed. */
export function withKnownTracking(g: GameState): GameState {
  if (!KNOWN_TRACKING || g.ex.known) return g;
  const t = { ...g, ex: { ...g.ex } };
  startKnownTracking(t);
  return t;
}

/** The first state of a recorded game for a NET review: the game as the net's own games start it. A schema-v2 net
 *  reads the seen-card memory (its kn:* inputs), which exists only if it is started here and then kept up to date by
 *  every applyAction of the replay; without it the net would be asked with those inputs at 0 all game. */
export function startGame(rec: GameRecord, db: Record<string, CardDef> = cardDb()): GameState {
  return withKnownTracking(createGame({ ...rec.setup, cardDb: db } as GameSetup));
}

/** The decisions of `player` in the record that get analysed (same rule as the heuristic review). */
function reviewable(rec: GameRecord, player: PlayerId, start?: GameState): { jobs: { index: number; g: GameState; a: Action }[]; final: GameState; first: GameState } {
  const first = start ? withKnownTracking(start) : startGame(rec);
  let g = first;
  const jobs: { index: number; g: GameState; a: Action }[] = [];
  for (let i = 0; i < rec.actions.length; i++) {
    const a = rec.actions[i];
    const d = g.pending;
    if (d && d.player === player && g.winner === null && a.player === player && a.type !== 'concede' && a.type !== 'cancel' && !isMana(a) && d.kind !== 'payment') {
      const legal = getLegalActions(g, player).filter(x => x.type !== 'cancel' && x.type !== 'concede' && !isMana(x));
      if (legal.length > 1 || (legal.length === 1 && JSON.stringify(legal[0]) !== JSON.stringify(a))) jobs.push({ index: i, g, a });
    }
    try { g = applyAction(g, a).state; } catch (e) { throw new Error(`record does not replay: action ${i} (${JSON.stringify(a)}) was refused: ${(e as Error).message}`); }
  }
  return { jobs, final: g, first };
}

/** The policy head's weights a net analysis carries: on the move played, on the net's choice, on its top-rated option. */
export function policyOf(an: NetAnalysis): ReviewedDecision['policy'] | undefined {
  if (an.candidates.length < 2) return undefined;
  const choice = an.candidates.find(c => c.choice), mine = an.candidates.find(c => c.included);
  const top = an.candidates.reduce((m, c) => c.prior > m.prior ? c : m);
  if (!choice) return undefined;
  return { played: mine ? mine.prior : null, best: choice.prior, top: { label: top.label, prior: top.prior }, options: an.candidates.length };
}

function netDecision(index: number, an: NetAnalysis): ReviewedDecision {
  const pl = an.played, best = an.best;
  const searched = an.candidates.filter(c => c.winProb !== null);
  const policy = policyOf(an);
  return {
    index, turn: an.turn, kind: an.decision.kind, prompt: an.decision.prompt,
    played: pl && pl.winProb !== null ? { label: pl.label, winProb: pl.winProb, score: pl.score ?? 0 } : null,
    best: best ? { label: best.label, winProb: best.winProb, score: best.score ?? 0 } : null,
    cost: pl ? pl.cost : 0, winProbBefore: an.winProbNow,
    candidates: searched.map(c => ({ label: c.label, winProb: c.winProb!, score: c.score!, spread: 0, ...(c.included ? { played: true } : {}),
      visits: c.visits, prior: c.prior, rank: c.rank, ...(c.choice ? { choice: true } : {}), ...(c.focused ? { focused: true } : {}), ...(c.copies ? { copies: c.copies } : {}) })),
    situation: an.situation, expectedLine: an.expectedLine,
    ...(pl?.note ? { note: pl.note } : pl ? {} : { note: 'the move played could not be analysed (the engine refuses it in this position)' }),
    winProbAfter: pl ? pl.winProb : null, staticWinProb: an.staticWinProb, rank: pl ? pl.rank : null, options: an.candidates.length,
    unsearched: an.candidates.filter(c => c.winProb === null).map(c => ({ label: c.label, prior: c.prior, rank: c.rank, ...(c.included ? { played: true } : {}) })),
    ...(an.early ? { early: true } : {}),
    ...(pl && pl.steps.length > 1 ? { steps: pl.steps } : {}),
    source: an.source, sims: an.sims, ...(best ? { bestAction: best.action } : {}), valueBefore: an.evalNow, ...(pl ? { playedLabel: pl.label } : {}),
    ...(policy ? { policy } : {}),
  };
}

/** Phase 1: analyse the decisions (those with `only(index)` when given: worker processes split the game this way). */
export async function netDecisions(rec: GameRecord, player: PlayerId, o: NetReviewOptions, only?: (index: number, ordinal: number) => boolean): Promise<{ decisions: ReviewedDecision[]; skipped: number }> {
  const log = o.log ?? (() => {});
  const cal = o.calibration ?? loadNNCalibration();
  const sims = o.sims ?? NET_DEFAULT_SIMS;
  const { jobs } = reviewable(rec, player, o.start);
  const mine = only ? jobs.filter((j, k) => only(j.index, k)) : jobs;
  const out: (ReviewedDecision | null)[] = new Array(mine.length).fill(null);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const k = next++;
      if (k >= mine.length) return;
      const { index, g, a } = mine[k];
      let an: NetAnalysis;
      try { an = await analyseNet(g, player, { nn: o.nn, sims, calibration: cal, lineSims: 0 }, { include: [a], seed: 1000 + index + 15485863 * (o.seed ?? 0), handSamples: 0 }); }
      catch (e) {
        // the server going away ends the review; one decision the search cannot handle is skipped and said so
        if (/inference/i.test((e as Error).message)) throw e;
        log(`[review] action ${index}/${rec.actions.length} turn ${g.turn}: not analysed (${(e as Error).message})`);
        continue;
      }
      if (an.trivial) continue;
      out[k] = netDecision(index, an);
      log(`[review] action ${index}/${rec.actions.length} turn ${an.turn} ${an.decision.kind}: cost ${(100 * (an.played?.cost ?? 0)).toFixed(1)}%${an.played?.rank ? `, rank ${an.played.rank}/${an.played.options}` : ''} (${an.sims} sims, ${an.ms.toFixed(0)} ms)`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(o.concurrent ?? 4, mine.length)) }, worker));
  const decisions = out.filter((d): d is ReviewedDecision => d !== null);
  return { decisions, skipped: mine.length - decisions.length };
}

const POOL_DECK_DIRS = ['decks', 'data/meta-decks'];

/** A line is some 15 searches per listed mistake: an eighth of the decision budget, between 8 and 96 simulations. */
export const defaultLineSims = (sims: number) => Math.max(8, Math.min(96, Math.round(sims / 8)));

/** Phase 2: the listed mistakes get the net's line and a hand read; then the totals and what the reader must know. */
export async function assembleNetReview(rec: GameRecord, player: PlayerId, decisions: ReviewedDecision[], skipped: number, o: NetReviewOptions, t0 = performance.now()): Promise<Review> {
  const cal = o.calibration ?? loadNNCalibration();
  const sims = o.sims ?? NET_DEFAULT_SIMS, top = o.top ?? 5;
  const lineSims = o.lineSims ?? defaultLineSims(sims);
  const { jobs, final: g, first } = reviewable(rec, player, o.start);
  const stateOf = new Map(jobs.map(j => [j.index, j.g]));
  decisions.sort((x, y) => x.index - y.index);
  const mistakes = decisions.filter(d => d.cost > 0.005).sort((x, y) => y.cost - x.cost || x.index - y.index).slice(0, top);
  await Promise.all(mistakes.map(async m => {
    const st = stateOf.get(m.index);
    if (!st) return;
    const pub = publicState(st, player);   // only what the reviewed player could know
    m.handReads = handReads(pub, player, o.handSamples ?? 200, 7 + m.index);
    if (lineSims > 0 && m.bestAction) m.expectedLine = await netLine(pub, player, { nn: o.nn }, m.bestAction, { sims: lineSims, seed: 31 + m.index });
  }));
  const legendId = (p: number) => first.objects[first.players[p].legend]?.cardId ?? '?';
  const legends = first.players.map((_, i) => first.cards[legendId(i)]?.name ?? '?');
  const warnings: string[] = [];
  const decks = first.players.map((_, i) => {
    const pool = cal.matchup?.legends[legendId(i)]?.deck ?? null;
    let differs: number | null = null;
    if (pool) {
      const file = POOL_DECK_DIRS.map(d => join(ROOT, d, `${pool}.json`)).find(f => existsSync(f));
      const list = rec.setup.players[i]?.deck as DeckList | undefined;
      if (file && list?.main) {
        const trained = (JSON.parse(readFileSync(file, 'utf8')).deck ?? JSON.parse(readFileSync(file, 'utf8'))) as DeckList;
        const left = [...trained.main, trained.champion];
        differs = 0;
        for (const c of [...list.main, list.champion]) { const k = left.indexOf(c); if (k >= 0) left.splice(k, 1); else differs++; }
      }
    }
    return { legend: legends[i], name: (cal.matchup?.legends[legendId(i)]?.name ?? legends[i]).split(',')[0], pool, differs };
  });
  const who = (i: number) => i === player ? 'your' : 'the opponent\'s';
  decks.forEach((d, i) => {
    if (!d.pool) warnings.push(`${d.name === d.legend ? d.legend : `${d.name}, ${d.legend}`} (${who(i)} deck) was not in the net's training pool (${Object.values(cal.matchup?.legends ?? {}).map(l => l.name.split(',')[0]).join(', ')}): its numbers for this game are outside what was trained and measured.`);
    else if (d.differs) warnings.push(`${who(i)} ${d.name} list differs from the list the net trained with (${d.pool}) in ${d.differs} card${d.differs === 1 ? '' : 's'}: the net has seen every card only if it is in one of the pool decks.`);
  });
  const served = o.served ?? {};
  const exact = served.sha256 ? served.sha256 === cal.checkpoint.sha256 : null;
  if (exact === false || (exact === null && served.step !== undefined && served.step !== null && served.step !== cal.checkpoint.step)) {
    warnings.push(`the win% calibration was fitted on ${cal.checkpoint.run} step ${cal.checkpoint.step} (${cal.date}); the net used here is ${served.run ? `${served.run} ` : ''}${served.step !== undefined && served.step !== null ? `step ${served.step}` : 'another checkpoint'}. Refit with tools/calibrate-nn.py for exact numbers.`);
  } else if (exact === null && (served.step === undefined || served.step === null)) {
    warnings.push(`it is not known which checkpoint the server holds; the win% calibration was fitted on ${cal.checkpoint.run} step ${cal.checkpoint.step}.`);
  }
  const pair = decks.every(d => d.pool) ? matchupPrior(cal, legendId(player), legendId(1 - player)) : null;
  const fp = (rec.setup.firstPlayer ?? first.activePlayer ?? 0) as PlayerId;
  const src = cal.sources.search;
  const scored = decisions.filter(d => d.rank !== null && d.rank !== undefined);
  const winByTurn = new Map<number, { winProb: number; early?: boolean }>();
  for (const d of decisions) if (d.kind === 'mainAction' && !winByTurn.has(d.turn) && Number.isFinite(d.winProbBefore)) winByTurn.set(d.turn, { winProb: d.winProbBefore, ...(d.early ? { early: true } : {}) });
  const costs = decisions.map(d => d.cost);
  return {
    game: { names: rec.names ?? rec.setup.players.map(p => p.name), legends, winner: g.winner as PlayerId | null, turns: g.turn, points: g.players.map(p => p.points), player, actions: rec.actions.length },
    settings: { budget: `net-${sims}`, options: {}, evaluator: 'net', net: {
      sims, lineSims, served,
      calibration: { run: cal.checkpoint.run, step: cal.checkpoint.step, date: cal.date, searchFittedAtSims: src?.sims ?? null, searchIdentity: !!src?.identity, exactCheckpoint: exact },
      decks, matchup: pair, firstPlayer: { seat: fp, winRate: cal.matchup?.firstPlayer?.winRate ?? null }, warnings,
      facts: calibrationFacts(cal, sims),
    } },
    stats: {
      analysed: decisions.length, skipped, best: decisions.filter(d => d.cost <= 0.005).length,
      averageCost: costs.length ? costs.reduce((s, v) => s + v, 0) / costs.length : 0,
      costOver5: costs.filter(x => x > 0.05).length, costOver10: costs.filter(x => x > 0.10).length, ms: performance.now() - t0,
      top1: scored.filter(d => d.rank === 1).length, top3: scored.filter(d => d.rank! <= 3).length, unscored: decisions.length - scored.length,
      simulations: decisions.reduce((s, d) => s + (d.sims ?? 0), 0),
    },
    decisions, mistakes,
    winProbByTurn: [...winByTurn.entries()].sort((x, y) => x[0] - y[0]).map(([turn, w]) => ({ turn, ...w })),
  };
}

/** Game review with the trained net as the evaluator (see the header). */
export async function reviewNet(rec: GameRecord, player: PlayerId, o: NetReviewOptions): Promise<Review> {
  const t0 = performance.now();
  const { decisions, skipped } = await netDecisions(rec, player, o);
  return assembleNetReview(rec, player, decisions, skipped, o, t0);
}

const pct = (x: number) => `${(100 * x).toFixed(0)}%`;
const pct1 = (x: number) => `${(100 * x).toFixed(1)}%`;

export function toMarkdown(r: Review): string {
  if (r.settings.evaluator === 'net') return netMarkdown(r);
  const P = r.game.player, Q = 1 - P;
  const you = r.game.names[P] ?? `P${P}`, opp = r.game.names[Q] ?? `P${Q}`;
  const res = r.game.winner === null ? 'no result' : r.game.winner === P ? 'you won' : 'you lost';
  const L: string[] = [];
  L.push(`# Game review: ${you} (${r.game.legends[P]}) vs ${opp} (${r.game.legends[Q]})`);
  L.push('');
  L.push(`Result: ${res}, ${r.game.points[P]}-${r.game.points[Q]} on turn ${r.game.turns}. Reviewed from ${you}'s side, ${r.stats.analysed} decisions analysed (budget "${r.settings.budget}", ${(r.stats.ms / 1000).toFixed(0)} s).`);
  L.push('');
  L.push(`Win chances are the bot's estimate: a hand-tuned evaluation mapped to a probability by a logistic fit on bot-vs-bot games. Treat gaps under ~3% as noise and the opponent's cards in an "expected line" as guesses (sampled from their decklist).`);
  L.push('');
  L.push('## Overview');
  L.push('');
  L.push(`- Moves matching the bot's top choice: ${r.stats.best}/${r.stats.analysed}`);
  L.push(`- Average estimated cost per decision: ${pct1(r.stats.averageCost)}`);
  L.push(`- Decisions costing more than 5%: ${r.stats.costOver5}; more than 10%: ${r.stats.costOver10}`);
  if (r.winProbByTurn.length) {
    L.push('');
    L.push(`Estimated win chance at the start of your turns: ${r.winProbByTurn.map(x => `T${x.turn} ${pct(x.winProb)}`).join(', ')}`);
  }
  L.push('');
  L.push('## Biggest mistakes');
  if (!r.mistakes.length) L.push('', 'None found above 0.5%: every move matched (or nearly matched) the bot\'s choice.');
  r.mistakes.forEach((m, k) => {
    L.push('');
    L.push(`### ${k + 1}. Turn ${m.turn}, ${m.kind}${m.prompt ? `: "${m.prompt}"` : ''} (cost ${pct1(m.cost)})`);
    L.push('');
    L.push('Situation:');
    L.push('```');
    L.push(m.situation);
    L.push('```');
    L.push(`- You played: **${m.played?.label ?? '?'}** (estimated win chance ${m.played ? pct(m.played.winProb) : '?'})`);
    L.push(`- Bot preferred: **${m.best?.label ?? '?'}** (${m.best ? pct(m.best.winProb) : '?'})`);
    const others = m.candidates.filter(c => !c.invalid).slice(0, 6);
    if (others.length > 2) {
      L.push('- All options considered:');
      for (const c of others) L.push(`  - ${pct(c.winProb)} ${c.label}${c.played ? ' (played)' : ''}`);
    }
    if (m.expectedLine.length) {
      L.push('- Bot\'s expected line after its move:');
      for (const s of m.expectedLine.slice(0, 12)) L.push(`  - T${s.turn} ${s.by === 'you' ? 'you' : 'opp'}: ${s.label}`);
    }
    if (m.handReads) {
      const cats = m.handReads.categories.filter(c => c.pAtLeastOne > 0.05).map(c => `${c.category} ${pct(c.pAtLeastOne)}`).join(', ');
      const cards = m.handReads.cards.slice(0, 5).map(c => `${c.name} ${pct(c.pAtLeastOne)}`).join(', ');
      L.push(`- Opponent's ${m.handReads.handSize}-card hand (from their decklist): ${cats || 'no tracked categories'}. Most likely cards: ${cards || 'n/a'}.`);
    }
  });
  L.push('');
  L.push('## All analysed decisions');
  L.push('');
  L.push('| Turn | Decision | You played | Bot preferred | Cost |');
  L.push('|---|---|---|---|---|');
  for (const d of r.decisions) {
    const same = d.cost <= 0.005;
    L.push(`| ${d.turn} | ${d.kind} | ${(d.played?.label ?? '?').replace(/\|/g, '/')} | ${same ? '(same)' : (d.best?.label ?? '?').replace(/\|/g, '/')} | ${same ? '' : pct1(d.cost)} |`);
  }
  L.push('');
  L.push('## Talking it through');
  L.push('');
  L.push('Paste this file (or one mistake section) into a chat with Claude and ask, for example: "Why is the bot\'s move better here?", "What was I missing about their hand?", or "Is there a pattern in my mistakes?".');
  return L.join('\n') + '\n';
}

/** A win chance as text. A search value of exactly +1 / -1 (every line ends the game) prints as won / lost. */
const wpTxt = (winProb: number | null | undefined, value?: number | null): string =>
  winProb === null || winProb === undefined || !Number.isFinite(winProb) ? '?' : value !== undefined && value !== null && value >= 1 ? 'won' : value !== undefined && value !== null && value <= -1 ? 'lost' : pct(winProb);
const cell = (x: string) => x.replace(/\|/g, '/');

function netMarkdown(r: Review): string {
  const P = r.game.player, Q = 1 - P;
  const you = r.game.names[P] ?? `P${P}`, opp = r.game.names[Q] ?? `P${Q}`;
  const res = r.game.winner === null ? 'no result' : r.game.winner === P ? 'you won' : 'you lost';
  const n = r.settings.net!, f = n.facts;
  const sv = n.served;
  const netName = [sv.run, sv.step !== undefined && sv.step !== null ? `step ${sv.step}` : null].filter(Boolean).join(' ') || 'checkpoint not identified';
  const noisy = (cost: number) => f.noise !== null && 100 * cost < f.noise.costP90;
  const L: string[] = [];
  L.push(`# Game review: ${you} (${r.game.legends[P]}) vs ${opp} (${r.game.legends[Q]})`);
  L.push('');
  L.push(`Result: ${res}, ${r.game.points[P]}-${r.game.points[Q]} on turn ${r.game.turns}. Reviewed from ${you}'s side by the trained net (${netName}, ${n.sims} simulations per decision${sv.device ? `, on ${sv.device}` : ''}), ${r.stats.analysed} decisions analysed (${(r.stats.ms / 1000).toFixed(0)} s).`);
  L.push('');
  L.push('How to read the numbers:');
  L.push('');
  L.push(`- A win chance is the net's search value from your seat: your chance to win if both players play on the way this net plays. It uses only what you could see; the opponent's hand and both decks' order are resampled inside the search.`);
  if (f.searchWorstBin !== null && n.calibration.searchFittedAtSims !== null) {
    L.push(`- Checked against results: on ${f.searchTestGames ?? '?'} self-play games the net had not trained on, the ${n.calibration.searchFittedAtSims}-simulation search value was within ${f.searchWorstBin.toFixed(1)} points of the actual win rate in every 10% band${n.calibration.searchIdentity ? ', so it is shown uncorrected' : ' after calibration'}.`
      + (n.sims !== n.calibration.searchFittedAtSims ? ` This review searches ${n.sims} simulations per decision; that budget has not been checked against results yet.` : ''));
  }
  L.push(`- "Before" is the search's value of the position: an average over the moves the net's policy considers, so a good move usually scores a little above it and "after" can be higher than "before".`);
  L.push(`- Cost = the win chance after the net's move minus the win chance after yours, both from the same amount of search. The net's choice also follows its policy, so an option listed below it can show a slightly higher number (cost 0 for you then).`);
  if (f.noise) {
    L.push(`- Search noise: searching the same decision again with other random numbers changed a cost by ${f.noise.costMedian.toFixed(1)} points in the median and ${f.noise.costP90.toFixed(1)} at the 90th percentile, and a win chance by ${f.noise.winMedian.toFixed(1)} / ${f.noise.winP90.toFixed(1)} (${f.noise.decisions} decisions at ${f.noise.sims} simulations${f.noise.step !== undefined ? `, ${f.noise.run ?? ''} step ${f.noise.step}`.replace('  ', ' ') : ''}${f.noise.sims !== n.sims ? `; not measured at ${n.sims}` : ''}). Costs below ${f.noise.costP90.toFixed(1)} points are marked "within search noise".`);
  } else L.push(`- Search noise at ${n.sims} simulations has not been measured (tools/coach-noise.ts): treat small costs with care.`);
  if (f.early) {
    const span = f.early.hi === null ? `From turn ${f.early.lo}` : `Turns ${f.early.lo}-${f.early.hi - 1}`;
    const m = n.matchup, fp = n.firstPlayer;
    L.push(`- ${span} (marked *): there the two decklists and who goes first predict the result as well as the net does (Brier ${f.early.brierDecksFirst.toFixed(3)} against ${f.early.brierNet.toFixed(3)} on the test games), so a win chance is mostly the matchup, not the position. Costs still compare moves in the same position.`
      + (m ? ` In the net's own games ${n.decks[P].name} won ${pct(m.winRate)} against ${n.decks[Q].name} (${m.games} games)` + (fp && fp.winRate !== null ? `, and the player going first won ${pct(fp.winRate)} (here: ${fp.seat === P ? 'you' : 'the opponent'}).` : '.') : ''));
  }
  if (r.mistakes.some(m => m.policy)) L.push(`- "Policy before search" is the weight the net's policy head puts on a move from one look at the position, before any simulation (all options sum to 100%). The win chances come from the search; a move the policy rates low and the search rates high is one the net itself only finds by looking ahead.`);
  L.push(`- The opponent's cards in a "net's line" are guesses (sampled from their decklist), and so is any card you draw in it. The net says how good a move is, not why: the labels only describe what a move does.`);
  for (const w of n.warnings) L.push(`- Caution: ${w}`);
  L.push('');
  L.push('## Overview');
  L.push('');
  const scored = r.stats.analysed - (r.stats.unscored ?? 0);
  L.push(`- Moves that were the net's choice: ${r.stats.top1 ?? 0}/${scored}; in its top three: ${r.stats.top3 ?? 0}/${scored}`);
  L.push(`- Moves costing under 0.5%: ${r.stats.best}/${r.stats.analysed}`);
  L.push(`- Average estimated cost per decision: ${pct1(r.stats.averageCost)}`);
  L.push(`- Decisions costing more than 5%: ${r.stats.costOver5}; more than 10%: ${r.stats.costOver10}`);
  if (r.stats.unscored) L.push(`- Decisions where your move is not in the net's option list (not scored): ${r.stats.unscored}`);
  if (r.winProbByTurn.length) {
    L.push('');
    L.push(`Win chance at the start of your turns: ${r.winProbByTurn.map(x => `T${x.turn} ${pct(x.winProb)}${x.early ? '*' : ''}`).join(', ')}`);
  }
  L.push('');
  L.push('## Biggest mistakes');
  if (!r.mistakes.length) L.push('', 'None found above 0.5%: every move matched (or nearly matched) the net\'s choice.');
  r.mistakes.forEach((m, k) => {
    L.push('');
    L.push(`### ${k + 1}. Turn ${m.turn}, ${m.kind}${m.prompt ? `: "${m.prompt}"` : ''} (cost ${pct1(m.cost)}${noisy(m.cost) ? ', within search noise' : ''})`);
    L.push('');
    L.push('Situation:');
    L.push('```');
    L.push(m.situation);
    L.push('```');
    const gap = m.staticWinProb !== undefined && Math.abs(m.staticWinProb - m.winProbBefore) >= 0.10;
    L.push(`- Win chance before your move: ${wpTxt(m.winProbBefore, m.valueBefore)}${m.early ? '* (mostly the matchup at this stage)' : ''}${gap ? `. Without search the net's value head said ${pct(m.staticWinProb!)}: looking ahead changed the picture` : ''}`);
    L.push(`- You played: **${m.played?.label ?? m.playedLabel ?? '?'}** (win chance after: ${m.played ? wpTxt(m.played.winProb, m.played.score) : '?'}${m.rank ? `; ranked ${m.rank} of ${m.options} by the net` : ''})`);
    L.push(`- Net preferred: **${m.best?.label ?? '?'}** (${m.best ? wpTxt(m.best.winProb, m.best.score) : '?'})`);
    if (m.policy) {
      const po = m.policy, first = m.steps ? ' (the first sub-choice of each move)' : '';
      const topToo = po.top.prior > po.best + 1e-9 && (po.played === null || po.top.prior > po.played + 1e-9);
      L.push(`- Policy before search${first}: ${po.played === null ? 'your move is not among its options' : `${pct(po.played)} on your move`}, ${pct(po.best)} on the net's`
        + (topToo ? `; its highest was ${pct(po.top.prior)} on ${po.top.label}` : '') + ` (${po.options} options)`);
    }
    if (m.steps) {
      L.push(`- This decision has ${m.steps.length} sub-choices; your move left the net's at:`);
      for (const st of m.steps.filter(x => x.cost > 0)) L.push(`  - "${st.prompt}": you ${st.played}, net ${st.best} (cost ${pct1(st.cost)})`);
    }
    const shown = m.candidates.slice().sort((x, y) => (x.rank ?? 0) - (y.rank ?? 0));
    const keep = shown.filter((c, i) => i < 6 || c.played);
    if (shown.length > 1) {
      L.push('- Net\'s ranking (win chance after the move, simulations behind it):');
      for (const c of keep) L.push(`  - ${c.rank}. ${wpTxt(c.winProb, c.score)} ${c.label}${c.copies ? ` (x${c.copies} in hand)` : ''} (${c.visits} sims${c.choice ? ', net\'s choice' : ''}${c.played ? ', played' : ''})`);
      const rest = shown.length - keep.length + (m.unsearched?.length ?? 0);
      if (rest > 0) L.push(`  - ${rest} more option${rest === 1 ? '' : 's'} ranked lower${m.unsearched?.length ? ` (${m.unsearched.length} never searched${m.unsearched.some(u => u.played) ? ', yours among them' : ''})` : ''}`);
    }
    if (m.expectedLine.length) {
      L.push(`- Net's line after its move (one sampled world, ${n.lineSims} simulations per move):`);
      for (const s of m.expectedLine.slice(0, 12)) L.push(`  - T${s.turn} ${s.by === 'you' ? 'you' : 'opp'}: ${s.label}`);
    }
    if (m.handReads) {
      const cats = m.handReads.categories.filter(c => c.pAtLeastOne > 0.05).map(c => `${c.category} ${pct(c.pAtLeastOne)}`).join(', ');
      const cards = m.handReads.cards.slice(0, 5).map(c => `${c.name} ${pct(c.pAtLeastOne)}`).join(', ');
      L.push(`- Opponent's ${m.handReads.handSize}-card hand (from their decklist): ${cats || 'no tracked categories'}. Most likely cards: ${cards || 'n/a'}.`);
    }
    if (m.note) L.push(`- Note: ${m.note}`);
  });
  L.push('');
  L.push('## All analysed decisions');
  L.push('');
  L.push('| Turn | Decision | You played | Net preferred | Before | After | Rank | Cost |');
  L.push('|---|---|---|---|---|---|---|---|');
  for (const d of r.decisions) {
    const same = d.cost <= 0.005;
    const unscored = d.rank === null || d.rank === undefined;
    L.push(`| ${d.turn}${d.early ? '*' : ''} | ${d.kind} | ${cell(d.played?.label ?? (d.playedLabel ? `${d.playedLabel} (not scored)` : '?'))} | ${d.rank === 1 ? '(same)' : cell(d.best?.label ?? '?')} | ${wpTxt(d.winProbBefore, d.valueBefore)} | ${d.played ? wpTxt(d.played.winProb, d.played.score) : '?'} | ${unscored ? '-' : `${d.rank}/${d.options}`} | ${same ? '' : pct1(d.cost) + (noisy(d.cost) ? ' (noise)' : '')} |`);
  }
  L.push('');
  L.push('## Talking it through');
  L.push('');
  L.push('Paste this file (or one mistake section) into a chat with Claude and ask, for example: "Why might the net prefer its move here?", "What was I missing about their hand?", or "Is there a pattern in my mistakes?". The review gives the net\'s numbers and its line, not its reasons, so treat any explanation as a hypothesis to test against the line.');
  return L.join('\n') + '\n';
}

/** Which evaluator a command line asks for, and for a net the checkpoint to serve.
 *  --evaluator heuristic (the default when nothing names a net) | net. A net is named by --run <dir> with --which
 *  step_N | latest | best | eval (default latest: the file the run's own servers hold), by --net, or by --server.
 *  `schema`: the encoder schema the run's config.json names, when it has one. */
export function evaluatorChoice(a: { evaluator?: string; net?: string; server?: string; run?: string; which?: string }):
  { evaluator: 'heuristic' | 'net'; net?: string; runName?: string; schema?: number } {
  const named = a.net !== undefined || a.server !== undefined || a.run !== undefined;
  if (a.evaluator !== undefined && a.evaluator !== 'heuristic' && a.evaluator !== 'net') throw new Error(`--evaluator must be heuristic or net (got ${a.evaluator})`);
  const evaluator = a.evaluator ?? (a.net !== undefined || a.server !== undefined ? 'net' : 'heuristic');
  if (evaluator === 'heuristic') {
    if (a.evaluator === 'heuristic' && (a.net !== undefined || a.server !== undefined)) throw new Error('--evaluator heuristic with --net or --server: give one evaluator');
    if (a.which !== undefined || (a.run !== undefined && a.evaluator === undefined)) throw new Error('--run / --which name a net: add --evaluator net');
    return { evaluator };
  }
  if (!named) throw new Error('--evaluator net needs the net: --run <run dir> [--which step_N|latest|best|eval], --net <checkpoint | dir> or --server [host:]port');
  if (a.run === undefined) {
    if (a.which !== undefined) throw new Error('--which needs --run <run dir>');
    return { evaluator, ...(a.net !== undefined ? { net: a.net } : {}) };
  }
  if (a.net !== undefined || a.server !== undefined) throw new Error('--run with --net or --server: name the net once');
  const which = a.which ?? 'latest';
  if (!/^(step_\d+|latest|best|eval)$/.test(which)) throw new Error(`--which must be step_<N>, latest, best or eval (got ${which})`);
  const dir = resolve(a.run), file = join(dir, 'ckpt', `${which}.pt`);
  if (!existsSync(file)) throw new Error(`--run ${a.run} --which ${which}: no ${file}`);
  let schema: number | undefined;
  try { const s = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).encoder?.schema; if (s === 1 || s === 2) schema = s; } catch { /* a bundle without a config: the server checks the schema */ }
  return { evaluator, net: file, runName: dir.replace(/[/\\]+$/, '').split(/[/\\]/).pop(), ...(schema !== undefined ? { schema } : {}) };
}

const SLOTS: Record<string, number> = { latest: SLOT_LATEST, best: SLOT_BEST, eval: SLOT_EVAL };
const USAGE = `usage: tools/review.ts <game.json> [--player 0|1] [--budget low|medium|high] [--top 5] [--out review]
       tools/review.ts --sim <seed> [--decks a.json,b.json] [--you bot|ai] [--opp ai|bot] [--save-record g.json]
  with the trained net (default: the hand-tuned evaluation; --evaluator heuristic|net says it outright):
       --evaluator net --run <run dir> [--which step_N|latest|best|eval] [--device auto|gpu|cpu]
       --net <checkpoint.pt | run or bundle dir> [--step N] [--device auto|gpu|cpu] [--server-port N] [--gpu N] [--threads N] [--python path]
       --server [host:]port [--slot best|latest|eval] [--step N] [--run-name name]
       [--sims 800] [--procs N] [--concurrent 4] [--line-sims N]`;

/** Run the per-decision analysis in `procs` copies of this tool (each takes every procs-th decision). */
async function netDecisionsInProcs(recFile: string, player: PlayerId, procs: number, common: string[], out: string): Promise<{ decisions: ReviewedDecision[]; skipped: number }> {
  const parts = Array.from({ length: procs }, (_, w) => `${out}.part${w}.json`);
  await Promise.all(parts.map((part, w) => new Promise<void>((ok, fail) => {
    const c = spawn(process.execPath, ['--import', 'tsx', process.argv[1], recFile, '--player', String(player), ...common, '--worker', `${w}/${procs}`, '--out', part],
      { stdio: ['ignore', 'inherit', 'inherit'] });
    c.once('error', fail);
    c.once('exit', code => code === 0 ? ok() : fail(new Error(`review worker ${w} exited with ${code}`)));
  })));
  const all = parts.map(f => JSON.parse(readFileSync(f, 'utf8')) as { decisions: ReviewedDecision[]; skipped: number });
  for (const f of parts) rmSync(f, { force: true });
  return { decisions: all.flatMap(x => x.decisions), skipped: all.reduce((s, x) => s + x.skipped, 0) };
}

async function main() {
  const args = process.argv.slice(2);
  const arg = (k: string, d?: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
  const budget = arg('budget', 'medium')!;
  if (!BUDGETS[budget]) throw new Error(`--budget must be one of ${Object.keys(BUDGETS).join(', ')}`);
  const top = Number(arg('top', '5'));
  // which evaluator, before anything is played or read: a wrong option stops here
  const ev = evaluatorChoice({ evaluator: arg('evaluator'), net: arg('net'), server: arg('server'), run: arg('run'), which: arg('which') });
  if (ev.schema !== undefined && ev.schema !== SCHEMA_VERSION && !arg('worker')) {
    // the encoder layout is fixed when the process starts: the same command again, with the run's schema
    console.error(`[review] ${arg('run')} is an encoder schema ${ev.schema} run: starting again with RIFTFORGE_SCHEMA=${ev.schema}`);
    const again = spawnSync(process.execPath, [...process.execArgv, ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, RIFTFORGE_SCHEMA: String(ev.schema) } });
    process.exit(again.status ?? 1);
  }
  let rec: GameRecord;
  const sim = arg('sim');
  let recFile: string | null = null;
  if (sim !== undefined) {
    const decks = (arg('decks', '01-azir.json,02-vex.json')!).split(',') as [string, string];
    rec = simulate(Number(sim), decks, (arg('you', 'bot') as 'bot' | 'ai'), (arg('opp', 'ai') as 'bot' | 'ai'));
    const save = arg('save-record');
    if (save) { writeFileSync(save, JSON.stringify(rec)); recFile = save; }
  } else {
    const file = args.find(a => !a.startsWith('--') && !args[args.indexOf(a) - 1]?.startsWith('--'));
    if (!file) { console.error(USAGE); process.exit(2); }
    rec = normalizeRecord(JSON.parse(readFileSync(file, 'utf8')));
    recFile = file;
  }
  const player = Number(arg('player', String(rec.you ?? 0))) as PlayerId;
  const out = arg('out', 'review')!;
  const netArg = ev.net, serverArg = arg('server');
  if (ev.evaluator === 'heuristic') {
    const r = review(rec, player, budget, top, s => console.error(s));
    writeFileSync(`${out}.json`, JSON.stringify(r, null, 1));
    writeFileSync(`${out}.md`, toMarkdown(r));
    console.log(`wrote ${out}.json and ${out}.md: ${r.stats.analysed} decisions, ${r.mistakes.length} mistakes listed, ${(r.stats.ms / 1000).toFixed(0)} s`);
    return;
  }

  // ---- the trained net
  const t0 = performance.now();
  const log = (s: string) => console.error(s);
  const cal = loadNNCalibration();   // refuses a calibration fitted for another encoder schema
  const worker = arg('worker');
  let served: Served | null = null;
  let host = '127.0.0.1', port: number, slot = arg('slot', 'best')!;
  const info: NetSettings['served'] = {};
  if (netArg) {
    if (serverArg) throw new Error('give --net (start a server for a checkpoint) or --server (use a running one), not both');
    served = await startServer({
      net: netArg, step: arg('step') !== undefined ? Number(arg('step')) : undefined, device: arg('device', 'auto') as Device,
      gpu: arg('gpu') !== undefined ? Number(arg('gpu')) : undefined, port: arg('server-port') !== undefined ? Number(arg('server-port')) : undefined,
      threads: arg('threads') !== undefined ? Number(arg('threads')) : undefined, python: arg('python'), log,
      backend: arg('backend') === 'mock' ? 'mock' : 'torch',   // mock: tests (no torch, the checkpoint is not loaded)
    });
    port = served.port; slot = 'latest';
    const m = /([^/\\]+)[/\\]ckpt[/\\][^/\\]+$/.exec(served.checkpoint);
    // a bare checkpoint file has no run name of its own: it is the calibrated checkpoint when the file is the same
    Object.assign(info, { step: served.step, device: served.device, checkpoint: served.checkpoint, sha256: served.sha256, slot,
      run: arg('run-name') ?? ev.runName ?? m?.[1] ?? (served.sha256 === cal.checkpoint.sha256 ? cal.checkpoint.run : undefined) });
  } else {
    const m = /^(?:(.+):)?(\d+)$/.exec(serverArg!);
    if (!m) throw new Error('--server wants [host:]port');
    host = m[1] ?? host; port = Number(m[2]);
    if (SLOTS[slot] === undefined) throw new Error(`--slot must be one of ${Object.keys(SLOTS).join(', ')}`);
    Object.assign(info, { step: arg('step') !== undefined ? Number(arg('step')) : null, run: arg('run-name'), device: arg('served-device') ?? null, slot,
      ...(arg('served-sha256') ? { sha256: arg('served-sha256') } : {}), ...(arg('served-checkpoint') ? { checkpoint: arg('served-checkpoint') } : {}) });
  }
  try {
    const onGpu = !!info.device && info.device.startsWith('cuda');
    const sims = arg('sims') !== undefined ? Number(arg('sims')) : served && !onGpu ? 64 : NET_DEFAULT_SIMS;
    if (!(sims >= 2)) throw new Error('--sims must be at least 2');
    if (served && !onGpu && arg('sims') === undefined) log(`[review] the server runs on the CPU: ${sims} simulations per decision instead of ${NET_DEFAULT_SIMS} (set --sims to change)`);
    const concurrent = Number(arg('concurrent', '4'));
    const lineSims = arg('line-sims') !== undefined ? Number(arg('line-sims')) : defaultLineSims(sims);
    const nn = await NNCoach.connect({ host, port, slot: SLOTS[slot], retries: 5 }).catch(e => { throw new Error(`no inference server answered at ${host}:${port} (${(e as Error).message})`); });
    const o: NetReviewOptions = { nn, sims, calibration: cal, top, log, concurrent, lineSims, served: info };
    try {
      if (worker) {
        // one of --procs: analyse every N-th decision and hand the rows back
        const [w, n] = worker.split('/').map(Number);
        writeFileSync(out, JSON.stringify(await netDecisions(rec, player, o, (_i, k) => k % n === w)));
        return;
      }
      const procs = Math.max(1, Number(arg('procs', String(served && !onGpu ? 1 : Math.max(1, Math.min(8, Math.floor(cpus().length / 2)))))));
      log(`[review] net ${info.run ?? ''} step ${info.step ?? '?'} on ${info.device ?? host + ':' + port}, schema ${schemaHash()}, ${sims} simulations per decision, ${procs} process${procs === 1 ? '' : 'es'} x ${concurrent} decisions`);
      let part: { decisions: ReviewedDecision[]; skipped: number };
      if (procs > 1) {
        const tmp = recFile ? null : `${out}.record.tmp.json`;
        if (tmp) writeFileSync(tmp, JSON.stringify(rec));
        const common = ['--server', `${host}:${port}`, '--slot', slot, '--sims', String(sims), '--concurrent', String(concurrent)];
        try { part = await netDecisionsInProcs(recFile ?? tmp!, player, procs, common, out); } finally { if (tmp) rmSync(tmp, { force: true }); }
      } else part = await netDecisions(rec, player, o);
      const r = await assembleNetReview(rec, player, part.decisions, part.skipped, o, t0);
      writeFileSync(`${out}.json`, JSON.stringify(r, null, 1));
      writeFileSync(`${out}.md`, toMarkdown(r));
      console.log(`wrote ${out}.json and ${out}.md: ${r.stats.analysed} decisions, ${r.mistakes.length} mistakes listed, ${(r.stats.ms / 1000).toFixed(0)} s (${r.stats.simulations} simulations)`);
    } finally { await nn.close(); }
  } finally { if (served) { await served.stop(); log(`[coach-server] stopped pid ${served.pid}`); } }
}

if (process.argv[1]?.endsWith('review.ts')) main().catch(e => { console.error((e as Error).message); process.exit(1); });
