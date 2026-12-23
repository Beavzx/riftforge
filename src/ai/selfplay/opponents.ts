// SELFPLAY: fixed opponents mixed into self-play (config `selfplay.opponents`, resolved.json `opponents`).
//
// Pure self-play (the current net on both seats) can drift into strategies that beat itself but lose to other
// opponents: on epyc-1 the net kept beating its previous checkpoints while its eval score against the rules bot fell
// 40% → 27.5% → 17.5% (AlphaStar's finding: naive self-play has high Elo but a low minimum win rate; a league fixes
// it). So a share of the training games puts the net against a fixed opponent instead:
//   best      the best checkpoint (inference slot 1), searching like the self-play net (same search config, root
//             noise and playout-cap randomisation) but recording nothing
//   bot       the engine's rules bot (src/engine/bot.ts chooseAction), as in eval
//   searchai  the hand-built SearchAI (src/ai), as in eval, with `searchAiOptions`
// In those games the net sits in one seat (chosen at random) and only its decisions are recorded, so every position's
// z (assignOutcome: from the position's actor) is from the net's side. Caps, forced moves and rollback masking are
// playGame's, exactly as in self-play.
//
// Determinism: every draw uses the worker's seeded rng. With a single weighted kind (the default, self 1.0) nothing
// extra is drawn, so the rng stream and every game are exactly what they were before opponents existed.
import type { GameState, PlayerId } from '../../engine/types.ts';
import { chooseAction } from '../../engine/index.ts';
import { SearchAI, type SearchOptions } from '../index.ts';
import { SEARCH_DEFAULTS } from '../search.ts';
import { SLOT_BEST } from './client.ts';
import { OPPONENT_KINDS, opponentWeights, type CapsConfig, type OpponentKind, type OpponentsConfig, type SearchConfig } from './config.ts';
import type { SearchEnv } from './env.ts';
import type { Evaluator } from './evaluator.ts';
import type { NamedDeck } from './decks.ts';
import type { Position } from './shards.ts';
import { assignAux, assignOutcome, EngineBotAgent, playGame, SearchAgent, type Agent, type GameObserver, type GameResult, type RollbackNote } from './game.ts';

export type { OpponentKind } from './config.ts';

/** Shard v2 `oppKind` tag (shards.ts trailer; python/riftzero/dataset.py OPP_KINDS): the net's opponent in the game.
 *  Fixed values: append new kinds, never renumber. */
export const OPP_KIND_TAG: Readonly<Record<OpponentKind, number>> = { self: 0, best: 1, bot: 2, searchai: 3 };

/** The kinds with weight > 0 (OPPONENT_KINDS order) and their cumulative probabilities. */
export interface OpponentMix { kinds: OpponentKind[]; cum: number[]; searchAiOptions: SearchOptions; bestFull: boolean; bestValueTargets: boolean }

export function opponentMix(c?: OpponentsConfig | null): OpponentMix {
  const w = opponentWeights(c);
  const kinds = OPPONENT_KINDS.filter(k => w[k] > 0);
  let acc = 0;
  const cum = kinds.map(k => (acc += w[k]));
  cum[cum.length - 1] = 1;   // no rounding gap at the top
  return { kinds, cum, searchAiOptions: (c?.searchAiOptions ?? {}) as SearchOptions, bestFull: !!c?.bestFull, bestValueTargets: !!c?.bestValueTargets };
}

/** This game's opponent and, for a fixed opponent, the net's seat. Draws nothing when only one kind is weighted, and
 *  no seat for self-play. */
export function drawOpponent(m: OpponentMix, rng: () => number): { kind: OpponentKind; netSeat: PlayerId | null } {
  let kind = m.kinds[0];
  if (m.kinds.length > 1) { const x = rng(); kind = m.kinds[m.cum.findIndex(c => x < c)] ?? m.kinds[m.kinds.length - 1]; }
  return { kind, netSeat: kind === 'self' ? null : (rng() < 0.5 ? 0 : 1) };
}

/** The opponent agent for a non-self game. `seed` seeds SearchAI (unless searchAiOptions sets one). */
export function makeOpponent(kind: Exclude<OpponentKind, 'self'>, o: { env: SearchEnv<any>; ev: Evaluator; search: SearchConfig; caps: CapsConfig; rng: () => number; seed: number; searchAiOptions?: SearchOptions; bestFull?: boolean; bestValueTargets?: boolean; recordHidden?: boolean }): Agent<any> {
  // bestFull (selfplay.opponents.bestFull): every move a full search without noise, as in eval
  if (kind === 'best') return new SearchAgent('best', o.env, o.ev, o.search, o.caps, { record: false, noise: !o.bestFull, slot: SLOT_BEST, rng: o.rng, playoutCap: !o.bestFull,
    ...(o.bestValueTargets ? { valueOnly: true, ...(o.recordHidden ? { recordHidden: true } : {}) } : {}) });
  if (kind === 'bot') return new EngineBotAgent('bot', (g: GameState, p) => chooseAction(g, p));
  if (kind === 'searchai') {
    const ai = new SearchAI({ seed: o.seed, ...(o.searchAiOptions ?? {}) });
    return new EngineBotAgent('searchai', (g: GameState, p) => ai.choose(g, p));
  }
  throw new Error(`unknown self-play opponent ${kind}`);
}

export interface TrainingGame {
  kind: OpponentKind;
  /** the net's seat against a fixed opponent; null in self-play (the net plays both seats) */
  netSeat: PlayerId | null;
  r: GameResult;
  /** the net's recorded positions, z filled in from each position's actor (always the net). The caller drops them
   *  for an error game. */
  positions: Position[];
  /** search simulations of this game: the net's plus a `best` opponent's */
  sims: number;
}

/** One training game: self-play, or the net against `kind` with the net in `netSeat` (from drawOpponent). */
export async function playTrainingGame(o: {
  env: SearchEnv<any>; ev: Evaluator; search: SearchConfig; caps: CapsConfig; rng: () => number;
  decks: [NamedDeck, NamedDeck]; seed: number; firstPlayer: PlayerId;
  kind: OpponentKind; netSeat: PlayerId | null; pointsShaping: number;
  searchAiOptions?: SearchOptions; shouldStop?: () => boolean;
  /** selfplay.opponents.bestFull: a `best` opponent plays at full strength (see makeOpponent) */
  bestFull?: boolean;
  /** selfplay.opponents.bestValueTargets: a `best` opponent's full searches are also recorded, value-only (SearchAgent valueOnly) */
  bestValueTargets?: boolean;
  /** telemetry.behaviour (observes only) and harness.botRollbackFix: passed to playGame */
  observer?: GameObserver; botRollbackFix?: boolean;
  /** selfplay.recordAux: fill each position's shard v2 trailer (game.ts assignAux) with this `gameId` (shards.ts
   *  gameIdOf). Draws no random number: the game is the same with or without it. */
  recordAux?: boolean; gameId?: number;
  /** selfplay.recordHidden: the net's recorded positions also carry the opponent's hidden cards (hidden-labels.ts; a
   *  training target in the shard v2 trailer, never an input). Draws no random number. */
  recordHidden?: boolean;
  /** playGame captureErrorState: a stuck game's engine state on the result (the worker writes it to errors/) */
  captureErrorState?: boolean;
  /** playGame onRollback: every undone pick of the game (the worker writes them to workers/wNNN-rollbacks.jsonl) */
  onRollback?: (n: RollbackNote) => void;
}): Promise<TrainingGame> {
  const net = new SearchAgent('nn', o.env, o.ev, o.search, o.caps, { record: true, noise: true, rng: o.rng, ...(o.recordHidden ? { recordHidden: true } : {}) });
  let agents: [Agent<any>, Agent<any>] = [net, net];
  let opp: Agent<any> | null = null;
  if (o.kind !== 'self') {
    if (o.netSeat !== 0 && o.netSeat !== 1) throw new Error(`a game vs ${o.kind} needs the net's seat`);
    opp = makeOpponent(o.kind, o);
    agents = o.netSeat === 0 ? [net, opp] : [opp, net];
  }
  const pointsByTurn = o.recordAux ? new Map<number, number[]>() : undefined;
  const r = await playGame({ env: o.env, agents, decks: o.decks, seed: o.seed, firstPlayer: o.firstPlayer, caps: o.caps, shouldStop: o.shouldStop,
    observer: o.observer, botRollbackFix: o.botRollbackFix, ...(pointsByTurn ? { pointsByTurn } : {}), ...(o.captureErrorState ? { captureErrorState: true } : {}),
    ...(o.onRollback ? { onRollback: o.onRollback } : {}) });
  // bestValueTargets: the opponent's value-only positions join the game's (z from their own seat in assignOutcome)
  const recorded = opp instanceof SearchAgent && opp.positions.length ? [...net.positions, ...opp.positions].sort((a, b) => (a.ply ?? 0) - (b.ply ?? 0)) : net.positions;
  const positions = assignOutcome(recorded, r, o.pointsShaping, o.caps.timeoutShaping);
  if (pointsByTurn) assignAux(positions, r, pointsByTurn, { gameId: o.gameId ?? 0, oppKind: OPP_KIND_TAG[o.kind], fixedOpponent: o.kind !== 'self' });
  return { kind: o.kind, netSeat: o.kind === 'self' ? null : o.netSeat, r, positions, sims: net.sims + (opp instanceof SearchAgent ? opp.sims : 0) };
}

/** Eval-only stronger SearchAI, tools/train-eval.ts opponent `searchai:<m>x` (pipeline audit 2026-11-30; never a
 *  self-play opponent): searchai:<m>x → m (e.g. searchai:4x, searchai:2.5x); null for any other name. */
export function searchAiMult(opp: string): number | null {
  const m = /^searchai:(\d+(?:\.\d+)?)x$/.exec(opp);
  return m && Number(m[1]) > 0 ? Number(m[1]) : null;
}

/** SearchAI options with the engine-step budgets multiplied by `mult` (wall-clock maxMs untouched). */
export function scaledSearchAiOptions(base: SearchOptions, mult: number): SearchOptions {
  const o: SearchOptions = { ...base };
  for (const k of ['turnNodes', 'replanNodes', 'turnBudget', 'maxNodes'] as const) o[k] = Math.max(1, Math.round((base[k] ?? SEARCH_DEFAULTS[k]) * mult));
  return o;
}

/** Eval-only `searchai:strong` (2026-11-30): SearchAI with a wider turn planner that also simulates the opponent's reply
 *  for its 3 best lines. Measured with tools/ai-bench.ts (--turn 520 --replan 240 --budget 1360 --beam 8 --k0 10 --k 7
 *  --reply 3, 200 games vs default SearchAI on the meta decks): 60.5% (95% CI 53.6-67.0, about +74 Elo) at about 3.6x
 *  the time per decision. `searchai:4x` (budgets only) is NOT stronger: the planner is width-limited (CHANGELOG). */
export const STRONG_SEARCHAI: SearchOptions = {
  turnNodes: 520, replanNodes: 240, turnBudget: 1360,
  planner: { beam: 8, k0: 10, k: 7, replyTop: 3 },
};

/** SearchAI options for an eval opponent name: `searchai:strong`, `searchai:<m>x`, else null. On top of `base` (eval.searchAi). */
export function evalSearchAiOptions(opp: string, base: SearchOptions): SearchOptions | null {
  if (opp === 'searchai:strong') return { ...base, ...STRONG_SEARCHAI, planner: { ...(base.planner ?? {}), ...STRONG_SEARCHAI.planner } };
  const m = searchAiMult(opp);
  return m === null ? null : scaledSearchAiOptions(base, m);
}

export type OpponentResult = 'win' | 'loss' | 'draw' | 'timeout' | 'error';

/** The net's result in a game against a fixed opponent (a timeout is reported as such, not as a draw). */
export function netResult(r: GameResult, netSeat: PlayerId): OpponentResult {
  if (r.status === 'error') return 'error';
  if (r.status === 'timeout') return 'timeout';
  if (r.winner === null) return 'draw';
  return r.winner === netSeat ? 'win' : 'loss';
}
