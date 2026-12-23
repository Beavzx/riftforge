// SITE-REVIEW: the review after a game against the trained net (docs/ai/page-review.md). Types shared by the page, the
// AI worker and the Node tools. Everything here is plain data (structured-clone and JSON friendly).
//
// The review states numbers the net computed and facts the engine proved. It never states a rule of play.
import type { Action, CardDef, CardId, PlayerId } from '../../engine/types.ts';
import type { GameRecord } from '../../net/record.ts';

/** The trained net's win estimate at one of its decisions (src/net/session.ts BotEstimate). */
export interface Estimate { at: number; turn: number; seat: PlayerId; winProb: number; sims: number; mode: 'search' | 'policy'; best?: string; step?: number | null }

export interface ReviewInput {
  record: GameRecord;
  /** the reviewed seat (the human) */
  you: PlayerId;
  /** the bot's estimates, in game order */
  estimates: Estimate[];
}

export interface ReviewOptions {
  /** simulations of the search run from your seat at each of your decisions inside a listed swing (0 = none) */
  sims?: number;
  /** at most this many of your decisions are searched per swing, the ones the policy rated lowest first (the policy is
   *  a poor screen for cost, docs/ai/page-review.md section 3, so the cap is set to cover most stretches whole) */
  searchPerSwing?: number;
  /** engine steps one proof may take, and all proofs of the game together (0 = no proofs) */
  proofSteps?: number; proofTotal?: number;
  /** time one proof may take, and all proofs of the game together (ms) */
  proofMs?: number; proofTotalMs?: number;
  /** proofs look at your decisions of this many last turns */
  proofTurns?: number;
  /** how many swings are listed */
  swings?: number;
  seed?: number;
}
export const REVIEW_DEFAULTS: Required<ReviewOptions> = { sims: 96, searchPerSwing: 10, proofSteps: 400, proofTotal: 12000, proofMs: 2500, proofTotalMs: 15000, proofTurns: 3, swings: 3, seed: 1 };
/** the options with the defaults filled in (an undefined field does not override a default) */
export function reviewOptions(o: ReviewOptions = {}): Required<ReviewOptions> {
  const out = { ...REVIEW_DEFAULTS } as Record<string, number>;
  for (const [k, v] of Object.entries(o)) if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  return out as unknown as Required<ReviewOptions>;
}

/** How far the bot's estimate moves between two of its decisions when the other seat decided nothing in between
 *  (measured: docs/ai/page-review.md section 3; 346 such stretches of the 10 study games, both ends searched at 96
 *  simulations): the 90th
 *  percentile of the absolute change, as a share of 1. A listed swing no larger than this is marked as such. */
export const OWN_MOVE = { p90: 0.061, median: 0.007, stretches: 346, games: 10 };

/** A point of the graph: your chance of winning by the bot's estimate (1 − its own), or the result. */
export interface GraphPoint {
  at: number; turn: number; you: number; kind: 'estimate' | 'result';
  /** false: an estimate the bot made without a search (the network's value alone: a decision inside a play whose replay
   *  it could not rebuild, or before the first turn). It moves about twice as far on its own (docs/ai/page-review.md
   *  section 3), so the line and the swings use the searched estimates only; these are drawn beside the line */
  searched: boolean;
}
export interface TurnMark { turn: number; at: number; active: PlayerId }

/** One of your decisions (an engine action of yours that was a real choice). */
export interface YourDecision {
  /** index of the action in the record: "Play it again from here" restarts with the first `at` actions */
  at: number; turn: number;
  /** the points when you decided: [yours, the bot's] */
  score: [number, number];
  /** what the engine asked and what you answered, in words */
  prompt: string; played: string;
  /** options the net is offered here (after the self-play move filters) */
  options: number;
  /** one network evaluation from your seat: the policy's weight on your move and on its top option */
  policy?: { played: number | null; top: string; topWeight: number; value: number; note?: string };
  /** a search from your seat (sims simulations): its choice, and the win estimates it gives that choice and your move */
  search?: { sims: number; best: string; bestWin: number | null; playedWin: number | null; same: boolean; note?: string };
}

/** What the log showed between two graph points. */
export interface Happening { at: number; turn: number; who: 'you' | 'bot' | 'game'; text: string }

export interface Segment {
  /** graph points this segment joins (indices into Timeline.points) */
  from: number; to: number;
  /** your chance before and after, and the change (after − before) */
  before: number; after: number; delta: number;
  turnFrom: number; turnTo: number;
  /** record indices of the actions between the two points: [fromAt, toAt) */
  fromAt: number; toAt: number;
  /** indices into Timeline.decisions */
  decisions: number[];
  /** cards you drew in between (names), and how many the bot drew */
  drew: string[]; botDrew: number;
  happenings: Happening[];
}

export interface Timeline {
  you: PlayerId; bot: PlayerId;
  names: { you: string; bot: string };
  decks: { you: string; bot: string };
  result: { winner: PlayerId | null; turn: number; points: number[]; victoryScore: number };
  actions: number;
  points: GraphPoint[];
  turns: TurnMark[];
  /** every stretch between consecutive searched graph points (the result counts as one) */
  segments: Segment[];
  /** every real decision of yours, in game order */
  decisions: YourDecision[];
  /** the listed swings: indices into `segments`, largest |delta| first; only stretches that hold a decision of yours */
  swings: number[];
  /** the bot's settings, from its estimates */
  sims: number; step: number | null;
  resumedAt: number | null;
  /** a decklist has a source of points other than conquering and holding (the prover's point bound is then off) */
  extraPoints: boolean;
}

/** An engine proof about one of your decisions in the last turns (src/ai/review/facts.ts).
 *  win-available: from this decision you could win this turn against every reply and every card the bot could hold.
 *  lost-from-here: from this decision the bot wins by the horizon whatever you play, using no card you cannot see.
 *  safe-move-available: at your decision before a lost-from-here one, this move was certain to survive to the horizon. */
export interface ProvenFact {
  /** index into Timeline.decisions */
  decision: number; at: number; turn: number;
  kind: 'win-available' | 'lost-from-here' | 'safe-move-available';
  /** win-available: what the game then did. 'won': you won that turn; 'gone-proved': at a later decision of the turn the
   *  engine proves no certain win this turn was left; 'gone': the game did not end that turn, and whether the win was
   *  still there at your later decisions was not settled; 'turn-ended': every later decision of the turn still had it
   *  and the turn ended without the win */
  outcome?: 'won' | 'gone-proved' | 'gone' | 'turn-ended';
  /** the sentence shown (numbers and the proof's line only) */
  text: string;
  /** the proof's line: the proving side's moves, in order */
  line: string[];
  steps: number;
}
export interface FactsReport {
  facts: ProvenFact[]; checked: number; unsettled: number; steps: number; ms: number; skipped?: string;
  /** proofs dropped because a second, plain search of the game's real deal (everything visible) did not agree: a guard
   *  against a hole in the prover (a certificate over every possible deal has to hold in the real one). 0 is expected */
  contradicted?: number;
}

/** Streamed from the worker, in this order: timeline, policy (decisions filled in), facts, search (one per decision), done. */
export type ReviewPart =
  | { part: 'timeline'; timeline: Timeline; log: string[] }
  | { part: 'policy'; decisions: { index: number; policy: NonNullable<YourDecision['policy']> }[] }
  | { part: 'facts'; report: FactsReport }
  | { part: 'search'; index: number; search: NonNullable<YourDecision['search']>; left: number }
  | { part: 'done'; ms: number }
  | { part: 'error'; message: string };

export interface ReviewRequest { type: 'review'; id: number; input: ReviewInput; cards: Record<CardId, CardDef>; opts?: ReviewOptions }
export interface ReviewCancel { type: 'reviewCancel'; id: number }
export type ReviewReply = { type: 'review'; id: number } & ReviewPart;

/** Everything the page holds about one reviewed game (the parts, merged as they arrive). */
export interface ReviewState {
  input: ReviewInput;
  timeline: Timeline | null;
  /** the game log from your seat, as the page showed it at the end (one line per entry: "[T3] text") */
  log: string[];
  facts: FactsReport | null;
  /** 'running' until the last part arrived */
  status: 'running' | 'done' | 'error' | 'stopped';
  searchLeft: number;
  error?: string;
}

export type { Action };
