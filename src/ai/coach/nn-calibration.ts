// COACH: calibrated win% from the trained network's value (data/nn-calibration.json, written by tools/calibrate-nn.py).
//
// The net's raw value is over-confident, and by a different amount at each stage of the game, so a coach must not show
// (v + 1) / 2 as a win chance. tools/calibrate-nn.py fits, on games the checkpoint was not trained on and per turn
// bucket (the trainer's held-out stages: turns 0-3, 4-7, 8-11, 12+),
//     winProb = sigmoid(a + b * logit(clip((v + 1) / 2, eps, 1 - eps)))
// for each value SOURCE:
//   'value'   the raw value head (NNCoach.evaluate().value, NNAnalysis.rootValue)
//   'search'  a search value (NNAnalysis.value and the candidates' q). Fitted on self-play's recorded 96-simulation
//             search values; see the file's `sources.search.description` for what that does and does not cover.
//             When the fit did not beat the raw search value on the test games the source is `identity` (b = 1).
// A value is always that of the player ABOUT TO ACT (what NNCoach returns for the decision's player), and the fit has
// an intercept: the value head is a few points optimistic for that player, which a slope cannot remove. So calibrate
// the value of the player to act and show the other seat as 100% minus it; do not calibrate a negated value.
// (`symmetric: true` in the file means the fit had no intercept and the two ways agree.)
//
// The file belongs to one encoder schema and one checkpoint. The loader REFUSES a file fitted for another schema hash
// (the net it describes cannot even be served to this build); a different checkpoint step of the same schema is the
// caller's call (`checkpointNote`), because a calibration a few hundred steps old is still far better than none.
//
// Node only (reads the file from disk); `parseNNCalibration` is pure.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { schemaHash } from '../encode/index.ts';
import { V2 } from '../encode/version.ts';

export const NN_CALIBRATION_FORMAT = 'riftforge-nn-calibration';
export const NN_CALIBRATION_VERSION = 1;
/** data/nn-calibration.json for schema v1 (epyc-2), data/nn-calibration-v2.json for schema v2 (epyc-3, RIFTFORGE_SCHEMA=2) */
export const NN_CALIBRATION_PATH = join(import.meta.dirname, V2 ? '../../../data/nn-calibration-v2.json' : '../../../data/nn-calibration.json');

export type NNValueSource = 'value' | 'search';

/** One turn bucket [lo, hi) (hi null = open-ended) and its parameters. */
export interface NNCalStage {
  lo: number; hi: number | null; a: number; b: number;
  /** 95% intervals of a and b (bootstrap over games); null when the stage had too little data and uses the all-turns fit */
  aCi?: [number, number] | null; bCi: [number, number] | null;
  pooled?: boolean; fitPositions?: number; fitGames?: number;
  /** only when the source is `identity`: what the fit found before it was judged not worth applying */
  fitted?: { a: number; b: number; bCi: [number, number] | null };
}
export interface NNCalMetrics { n: number; brier: number; logLoss: number; meanPredicted: number; meanActual: number; slope: number | null; ece?: number }
export interface NNCalBin { lo: number; hi: number; n: number; predicted: number; actual: number }
export interface NNCalTest { positions: number; games: number; base: NNCalMetrics; raw: NNCalMetrics; calibrated: NNCalMetrics; reliabilityRaw: NNCalBin[]; reliabilityCalibrated: NNCalBin[] }
export interface NNCalSource {
  /** search simulations behind the fitted values (0 = the raw value head) */
  sims: number; description: string; symmetric: boolean;
  /** true: the fitted calibration did not beat the raw value on the test games, so the value is shown as it is
   *  (every stage a = 0, b = 1) */
  identity?: boolean;
  stages: NNCalStage[];
  test?: { all: NNCalTest; byStage: Record<string, NNCalTest>; oneFitForAllTurns?: unknown };
}
/** What a predictor that knows only the two decks reaches at one stage, next to the calibrated net (test games). */
export interface NNMatchupStage {
  lo: number; hi: number | null; tag: string; positions: number;
  brierBase: number; brierMatchup: number; brierMatchupFirst: number; brierNet: number;
  /** share of the net's Brier improvement over a flat 50% that the two decks alone reach (1 = the net adds nothing) */
  skillShare: number | null; skillShareWithFirst: number | null;
  /** share of the variance of the net's raw value that lies between deck matchups */
  valueVarianceShare: number | null; corrValueMatchup: number | null;
}
export interface NNCalibration {
  format: string; version: number; schemaHash: number;
  checkpoint: { run: string; step: number; file: string; sha256: string; modelSize: string };
  date: string; model: string; eps: number;
  sources: Partial<Record<NNValueSource, NNCalSource>>;
  matchup?: {
    legends: Record<string, { name: string; deck: string }>;
    /** "<my legend card id>|<opponent's legend card id>" → win rate of my deck in the net's self-play */
    pairs: Record<string, { winRate: number; games: number }>;
    /** win rate of the player who goes first in the net's self-play */
    firstPlayer?: { winRate: number | null; games: number };
    byStage: NNMatchupStage[]; note?: string;
  } | null;
  data?: Record<string, unknown>; notes?: string[];
}

export class NNCalibrationError extends Error { constructor(msg: string) { super(msg); this.name = 'NNCalibrationError'; } }

const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** Validate a parsed calibration document. Throws NNCalibrationError when it is malformed or was fitted for another
 *  encoder schema than `o.schemaHash` (default: this build's schemaHash()). */
export function parseNNCalibration(doc: unknown, o: { schemaHash?: number } = {}): NNCalibration {
  const c = doc as NNCalibration;
  if (!c || typeof c !== 'object' || c.format !== NN_CALIBRATION_FORMAT) throw new NNCalibrationError(`not a ${NN_CALIBRATION_FORMAT} file`);
  if (c.version !== NN_CALIBRATION_VERSION) throw new NNCalibrationError(`calibration file version ${c.version}, this build reads version ${NN_CALIBRATION_VERSION}`);
  const want = (o.schemaHash ?? schemaHash()) >>> 0;
  if (!isNum(c.schemaHash) || (c.schemaHash >>> 0) !== want) {
    throw new NNCalibrationError(`calibration was fitted for encoder schema ${c.schemaHash}, this build is schema ${want}: `
      + 'the net it describes is not this net. Refit with tools/calibrate-nn.py on a checkpoint of the current schema.');
  }
  if (!c.checkpoint || !isNum(c.checkpoint.step)) throw new NNCalibrationError('calibration file names no checkpoint step');
  if (typeof c.date !== 'string' || !c.date) throw new NNCalibrationError('calibration file has no date');
  if (!isNum(c.eps) || c.eps <= 0 || c.eps >= 0.5) throw new NNCalibrationError(`bad eps ${c.eps}`);
  if (!c.sources || !c.sources.value) throw new NNCalibrationError('calibration file has no "value" source');
  for (const [name, s] of Object.entries(c.sources)) {
    if (!s || !Array.isArray(s.stages) || s.stages.length === 0) throw new NNCalibrationError(`source ${name}: no stages`);
    let next = 0;
    s.stages.forEach((st, i) => {
      if (!isNum(st.a) || !isNum(st.b) || st.b <= 0) throw new NNCalibrationError(`source ${name}, stage ${i}: bad parameters a=${st.a} b=${st.b}`);
      // contiguous buckets from turn 0, the last one open-ended: every turn has exactly one stage
      if (st.lo !== next) throw new NNCalibrationError(`source ${name}, stage ${i}: starts at turn ${st.lo}, expected ${next}`);
      const last = i === s.stages.length - 1;
      if (last ? st.hi !== null : !(isNum(st.hi) && st.hi > st.lo)) throw new NNCalibrationError(`source ${name}, stage ${i}: bad upper bound ${st.hi}`);
      next = st.hi ?? 0;
    });
  }
  return c;
}

/** Read and validate a calibration file (default data/nn-calibration.json). See parseNNCalibration for what it refuses. */
export function loadNNCalibration(path: string = NN_CALIBRATION_PATH, o: { schemaHash?: number } = {}): NNCalibration {
  let doc: unknown;
  try { doc = JSON.parse(readFileSync(path, 'utf8')); } catch (e) { throw new NNCalibrationError(`cannot read calibration ${path}: ${(e as Error).message}`); }
  return parseNNCalibration(doc, o);
}

/** The source's stage for a game turn (GameState.turn). */
export function stageFor(src: NNCalSource, turn: number): NNCalStage {
  const t = Math.max(0, Math.floor(turn));
  return src.stages.find(s => t >= s.lo && (s.hi === null || t < s.hi)) ?? src.stages[src.stages.length - 1];
}

function sourceOf(cal: NNCalibration, source: NNValueSource): NNCalSource {
  const s = cal.sources[source];
  if (!s) throw new NNCalibrationError(`calibration has no "${source}" source (it has: ${Object.keys(cal.sources).join(', ')})`);
  return s;
}

export interface NNWinProb {
  /** calibrated chance to win for the player the value is for, 0..1 */
  winProb: number;
  /** the uncalibrated (v + 1) / 2, for comparison only */
  rawWinProb: number;
  source: NNValueSource; stage: { lo: number; hi: number | null };
  /** calibration slope used (below 1 = the raw number was over-confident) */
  slope: number;
  /** search simulations behind the values this source was fitted on (0 = the raw value head). A search value from a
   *  very different budget is only approximately calibrated: say so when it matters. */
  fittedAtSims: number;
}

/** Calibrated win probability of a network value in [-1, 1] at `turn` (GameState.turn), for the player the value is
 *  from: the player about to act. `source` says where the value came from: 'value' = the raw value head (also what
 *  NNCoach.analyse returns with sims 0, for a forced move), 'search' = a search value. */
export function calibrate(cal: NNCalibration, value: number, turn: number, source: NNValueSource = 'value'): NNWinProb {
  if (!Number.isFinite(value)) throw new NNCalibrationError(`value ${value} is not a number`);
  const src = sourceOf(cal, source);
  const st = stageFor(src, turn);
  const raw = (Math.max(-1, Math.min(1, value)) + 1) / 2;
  const p = Math.max(cal.eps, Math.min(1 - cal.eps, raw));
  const winProb = 1 / (1 + Math.exp(-(st.a + st.b * Math.log(p / (1 - p)))));
  return { winProb, rawWinProb: raw, source, stage: { lo: st.lo, hi: st.hi }, slope: st.b, fittedAtSims: src.sims };
}

export function calibratedWinProb(cal: NNCalibration, value: number, turn: number, source: NNValueSource = 'value'): number {
  return calibrate(cal, value, turn, source).winProb;
}

/** The win rate of `myLegend`'s deck against `oppLegend`'s in the net's own self-play (legend card ids), or null when
 *  the pair was not in the calibration games (any deck outside the training pool). Decklists are open information. */
export function matchupPrior(cal: NNCalibration, myLegend: string, oppLegend: string): { winRate: number; games: number } | null {
  return cal.matchup?.pairs[`${myLegend}|${oppLegend}`] ?? null;
}

/** How much of the net's signal at `turn` the deck matchup alone carries (see NNMatchupStage), or null if not measured. */
export function matchupShare(cal: NNCalibration, turn: number): NNMatchupStage | null {
  const t = Math.max(0, Math.floor(turn));
  return cal.matchup?.byStage.find(s => s.tag !== 'all' && t >= s.lo && (s.hi === null || t < s.hi)) ?? null;
}

/** A sentence for the review when the net being served is not the checkpoint the calibration was fitted on; null when
 *  it is. (Same schema, another step: the numbers are still usable, less exact the further the steps are apart.) */
export function checkpointNote(cal: NNCalibration, servedStep: number, run?: string): string | null {
  if (servedStep === cal.checkpoint.step && (run === undefined || run === cal.checkpoint.run)) return null;
  return `win% calibration was fitted on ${cal.checkpoint.run} step ${cal.checkpoint.step} (${cal.date}); the net in use is `
    + `${run ?? cal.checkpoint.run} step ${servedStep}. Refit with tools/calibrate-nn.py for exact numbers.`;
}
