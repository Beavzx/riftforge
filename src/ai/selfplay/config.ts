// SELFPLAY: the resolved run configuration the Python orchestrator (python/riftzero/run.py) writes to
// runs/<name>/resolved.json from config/*.yaml. Node workers, eval and tools only ever read this JSON.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface SearchConfig {
  /** 'gumbel' (Gumbel AlphaZero root, PUCT below; strong at low sim counts) or 'puct' (classic AlphaZero) */
  algorithm: 'gumbel' | 'puct';
  /** simulations for a "full" search whose result becomes a training target */
  fullSims: number;
  /** simulations for a "fast" search (playout-cap randomisation): played but not recorded */
  fastSims: number;
  /** probability that a decision gets a full (recorded) search */
  fullProb: number;
  /** exploration noise on fast (unrecorded) searches too; false = fast moves play the search's best option (KataGo).
   *  Absent = true (the behaviour before 2026-11-29) */
  fastNoise?: boolean;
  /** Gumbel: max root actions considered (sequential halving starts with this many) */
  maxConsidered: number;
  /** Gumbel sigma(q) constants (Danihelka et al. 2022) */
  cVisit: number;
  cScale: number;
  /** Gumbel: rescale the root's completed Q values to [0, 1] by their min and max before sigma (mctx
   *  qtransform_completed_by_mix_value, rescale_values=True), instead of the fixed (q + 1) / 2. Use with cScale 0.1
   *  (mctx value_scale): a balanced root with a Q spread of 0.2 then gets the same weight as before, a lopsided one
   *  (all options near -0.8, spread 0.03) about 7x more. Absent = false (the search before 2026-12-17) */
  qRescale?: boolean;
  /** PUCT exploration constant (both algorithms use PUCT below the root) */
  cPuct: number;
  /** PUCT root noise (self-play only) */
  dirichletAlpha: number;
  dirichletFrac: number;
  /** PUCT: sample moves with temperature 1 for this many of a player's decisions, then argmax */
  temperatureMoves: number;
  /** max engine steps when auto-advancing forced moves inside the search */
  forcedStepCap: number;
  /** how the tree below the root identifies options and nodes (src/ai/selfplay/edge-keys.ts). 'object' (default; absent
   *  = 'object'): the env's option keys, which name engine object ids, and one child per edge (the search before
   *  2026-11-30). 'card': hidden or new objects are keyed by card, each decision behind an edge gets its own node, and
   *  options a node has not priced yet get the network's priors from one evaluation. The root is the same in both. */
  edgeKeys?: 'object' | 'card';
  /** edgeKeys 'card' only: price options a visited node below the root has not seen with one network evaluation (which
   *  ends the simulation). false: they get the flat default prior, as in 'object'. Absent = true */
  edgePriorFill?: boolean;
  /** determinisations keep every card the deciding player knows (seen-card memory, src/engine/known.ts; only games that
   *  record it, i.e. schema v2) where they know it; only unknown cards are re-dealt (src/ai/determinize.ts). Absent =
   *  false: the deal before the record existed */
  knownCards?: boolean;
  /** key the tree below the root by the root actor's information state (src/ai/selfplay/obs-keys.ts): a node is the
   *  sequence of (root actor's view of the choice, cards it saw), so decisions after a look / reveal / draw can depend on
   *  what was seen. Takes precedence over edgeKeys. Absent / false = off (the search before 2026-12-01) */
  obsKeys?: boolean;
  /** obsKeys: how many visits of the pooled twin node an information-state node's option value is shrunk with (κ in
   *  mcts.ts selectKeyObs). Absent = 1 */
  obsBackoff?: number;
  /** Gumbel root only: within each halving phase every candidate is simulated in the same dealt worlds (simulation k of
   *  each candidate starts from the same determinisation), instead of every simulation dealing its own. The candidates'
   *  Q values are then compared on equal deals, so two options whose results differ little are not told apart by which
   *  hidden cards their simulations happened to get. A phase of `per` simulations per candidate draws `per` numbers
   *  from the search rng, whatever the number of candidates. Absent / false = off (the search before 2026-12-22) */
  sameWorlds?: boolean;
  /** Gumbel root only: κ >= 0. An option's Q counts as its N visits plus κ visits at the root's mixed value (v_mix, what
   *  an unvisited option gets): q' = (N·q + κ·v_mix) / (N + κ), used in the halving, the final choice and the training
   *  target. With 16 options at 96 simulations the first phase gives each candidate one simulation: one network value
   *  in one dealt world, which sigma multiplies by about 25 per unit of value; κ 2 divides that by 3 and leaves a Q
   *  from 22 visits almost as it is. Absent / 0 = off (the search before 2026-12-23). docs/ai/search-targets-2026-12.md */
  qShrink?: number;
  /** Gumbel root only: the last halving phase also runs the simulations the earlier phases' rounding left over (96
   *  simulations and 16 options: 88 are run today). Absent / false = off (the search before 2026-12-23) */
  spendBudget?: boolean;
  /** weighted deal λ in [0, 1] (src/ai/selfplay/hid-deal.ts, src/ai/determinize.ts opts.hid): determinisations deal the
   *  opponent's hidden hand / facedown cards weighted by the hidden-card head's predictions on the root observation
   *  (asked for once per search), blended with plain odds: w = (1 − λ)·plain + λ·predicted. Needs a server whose model
   *  has the head (model.hid); without it the deal is uniform. Absent / 0 = off (the deal before 2026-12-02) */
  hidDeal?: number;
}

export interface CapsConfig {
  /** turn > maxTurns ends the game ("timeout": a draw, optionally nudged by the point difference, see timeoutShaping) */
  maxTurns: number;
  /** optional annealing: maxTurns goes linearly from maxTurns to `to` over trainer steps [startStep, endStep] */
  maxTurnsAnneal?: { to: number; startStep: number; endStep: number } | null;
  /** timeout value = timeoutShaping * clip(pointDiff / victoryScore, -1, 1) for each player (0 = plain draw). Keep it
   *  well below 1 so a timeout is never worth as much as a real win. */
  timeoutShaping: number;
  /** total engine actions > maxActions ends the game as a draw */
  maxActions: number;
  /** more main-phase actions than this in one turn forces endTurn */
  maxMainPerTurn: number;
}

export interface DeckConfig {
  /** 'pool': both seats draw a deck from `pool`; 'matchup': seat A always plays `me`, seat B one of `opponents` */
  mode: 'pool' | 'matchup';
  /** deck files (relative to repo root or data/meta-decks), resolved by the orchestrator to absolute paths */
  pool: string[];
  me?: string;
  opponents?: string[];
  allowMirror: boolean;
  /** 'pool' self-play only (2026-12-17): practice weights by deck name (file name without .json); absent decks weigh 1.
   *  They tilt the first draw only, so the extra games are spread over the whole pool as opponents: a deck with weight w
   *  in a pool of total weight W appears in a share w/W + 1/n of games (uniform: 2/n). Evals never use them
   *  (tools/train-eval.ts). Absent or empty = the uniform draw, rng use identical to before */
  weights?: Record<string, number>;
}

/** Who the net plays in a self-play game: itself (both seats), the best checkpoint (slot 1), the engine's rules bot, or
 *  the hand-built SearchAI. */
export type OpponentKind = 'self' | 'best' | 'bot' | 'searchai';
export const OPPONENT_KINDS: readonly OpponentKind[] = ['self', 'best', 'bot', 'searchai'];

/** `selfplay.opponents` (resolved.json `opponents`): the share of training games played against each kind. */
export interface OpponentsConfig {
  /** relative weights (normalised). A missing `self` takes what the others leave of 1.0; missing others are 0.
   *  Missing / empty = { self: 1 } (pure self-play). */
  weights?: Partial<Record<OpponentKind, number>> | null;
  /** SearchAI options for `searchai` games (src/ai/search.ts SearchOptions; same shape as eval.searchAiOptions) */
  searchAiOptions?: Record<string, unknown>;
  /** `best` games: the fixed checkpoint plays at full strength, as in eval (every move at fullSims, no root noise)
   *  instead of searching like the self-play net (playout-cap randomisation and noise). For exploiter runs, where the
   *  frozen net is the target and must be the one a player meets. Absent / false = as before. */
  bestFull?: boolean;
  /** exploiter runs: record the `best` opponent's full searches as value-only positions (policy target all zero, z
   *  from its seat), so the value targets come from both seats. Needs train.policyLossValidRows. */
  bestValueTargets?: boolean;
}

export interface ResolvedConfig {
  runName: string;
  runDir: string;           // absolute
  repoRoot: string;         // absolute
  seed: number;
  decks: DeckConfig;
  caps: CapsConfig;
  search: SearchConfig;
  evalSearch: SearchConfig; // search used in eval / analysis (no noise, fullProb 1)
  workers: { count: number; concurrentGames: number; gamesPerShard: number; statsEverySec: number };
  /** route 'length' (inference.route; absent = one server per worker, as before): each worker connects to every server
   *  and sends a request to the server of its length band (client.ts LengthRouter); routeBands (inference.routeBands):
   *  fixed thresholds, one fewer than servers; absent = cut at the run's current mix of lengths; routeHoldSec
   *  (inference.routeHoldSec): a worker keeps to its own server this long after it starts; absent = 600 */
  servers: { host: string; ports: number[]; route?: 'length'; routeBands?: number[]; routeHoldSec?: number };
  /** self-play move filters (docs/ai/selfplay-action-filters.md, src/ai/selfplay/factored-env.ts EnvFilters); absent = off */
  env: { kind: 'engine' | 'factored'; hideRuneActions?: boolean; autoPassOwnChain?: boolean; legendPayment?: boolean;
    autoAcceptFree?: boolean; hideIdleAdds?: boolean; dedupOptions?: boolean; equipGuard?: boolean };
  target: { pointsShaping: number };
  eval: { gamesPerOpponent: number; opponents: ('best' | 'searchai' | 'bot')[]; searchAiOptions?: Record<string, unknown>;
    /** eval.servers: a sharded eval's processes use only the first N inference servers (tools/train-eval.ts evalPorts).
     *  Absent = all of them */
    servers?: number;
    /** eval.decks: evals draw from these decks instead of `decks` (a wider training pool then leaves the eval series
     *  comparable). Absent = the training decks */
    decks?: DeckConfig;
    /** set: every eval plays the same deals (seeded by this, not by the step), so checkpoints compare deal by deal */
    dealSeed?: number;
    /** true: each eval game k gets its own search rng from (seed, deal key, k), so a game's result does not depend on
     *  sharding or concurrency (tools/train-eval.ts). Absent / false = one rng shared by all games of a process */
    rngPerGame?: boolean;
    /** eval.panel (2026-12-21): the rotating deck panel. `decks` = its decks (the training pool unless eval.panel.decks
     *  is set), `opponents` = the eval opponents that play its deals (tools/train-eval.ts evalPlan, decks.ts panelDeals);
     *  the others keep `decks` / `dealSeed`. Absent = no panel: every opponent on the fixed deals, as before */
    panel?: { decks: DeckConfig; opponents: string[] } };
  /** telemetry.behaviour: workers append per-game behaviour counts to workers/wNNN-behaviour.jsonl (telemetry.ts).
   *  Absent = off */
  telemetry?: { behaviour?: boolean };
  /** harness.botRollbackFix: an engine bot's rolled-back action is reported to the bot (game.ts). Absent = off */
  harness?: { botRollbackFix?: boolean };
  /** selfplay.recordAux: workers write version-2 shards (shards.ts trailer: gameId, ply, oppKind, flags, auxiliary
   *  value labels). Absent = off (version-1 shards, byte-identical to before) */
  selfplay?: { recordAux?: boolean;
    /** selfplay.recordHidden (needs recordAux): trailer version 2 with the opponent's hidden hand / facedown cards per
     *  record (hidden-labels.ts), a training target for the hidden-card head only. Absent = off */
    recordHidden?: boolean;
    /** selfplay.evalCache N: each worker remembers the answers to its last N distinct network requests and does not ask
     *  again for a repeat (evaluator.ts CachingEvaluator). Self-play workers only. Absent / 0 = off */
    evalCache?: number };
  /** fixed opponents mixed into self-play; absent in runs started before it existed (= pure self-play) */
  opponents?: OpponentsConfig;
}

/** Normalised opponent weights: { self: 1 } when unset. A missing `self` is 1 − the others (they must not exceed 1).
 *  Throws on unknown kinds, negative or non-finite weights, or a zero total. Same rules as python/riftzero/config.py. */
export function opponentWeights(c?: OpponentsConfig | null): Record<OpponentKind, number> {
  const w = c?.weights ?? {};
  for (const [k, v] of Object.entries(w)) {
    if (!OPPONENT_KINDS.includes(k as OpponentKind)) throw new Error(`selfplay.opponents.weights: unknown opponent '${k}' (use ${OPPONENT_KINDS.join(', ')})`);
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`selfplay.opponents.weights.${k} must be a number >= 0 (got ${v})`);
  }
  const out = { self: 0, best: 0, bot: 0, searchai: 0 } as Record<OpponentKind, number>;
  for (const k of OPPONENT_KINDS) out[k] = (w as Record<string, number>)[k] ?? 0;
  if (!Object.keys(w).length) out.self = 1;
  else if (w.self === undefined) {
    const others = out.best + out.bot + out.searchai;
    if (others > 1 + 1e-9) throw new Error(`selfplay.opponents.weights: best + bot + searchai = ${others} > 1 with no 'self' weight given`);
    out.self = Math.max(0, 1 - others);
  }
  const total = OPPONENT_KINDS.reduce((a, k) => a + out[k], 0);
  if (!(total > 0)) throw new Error('selfplay.opponents.weights: all weights are 0');
  for (const k of OPPONENT_KINDS) out[k] /= total;
  return out;
}

export function loadResolved(runDir: string): ResolvedConfig {
  return JSON.parse(readFileSync(join(runDir, 'resolved.json'), 'utf8')) as ResolvedConfig;
}

export const DEFAULT_SEARCH: SearchConfig = {
  algorithm: 'gumbel', fullSims: 64, fastSims: 16, fullProb: 0.25, maxConsidered: 16, cVisit: 50, cScale: 1.0,
  cPuct: 1.5, dirichletAlpha: 0.3, dirichletFrac: 0.25, temperatureMoves: 12, forcedStepCap: 64,
  edgeKeys: 'object', edgePriorFill: true, obsKeys: false, hidDeal: 0,
};
// fuzz-agent recommendation for RL: 60 turns early (anneal to 40 once play is sensible; trained play ends ~turn 26),
// 1500 actions, 40 main-phase actions per turn
export const DEFAULT_CAPS: CapsConfig = { maxTurns: 60, maxTurnsAnneal: null, timeoutShaping: 0.2, maxActions: 1500, maxMainPerTurn: 40 };

/** maxTurns in effect at a trainer step (annealing). */
export function maxTurnsAt(c: CapsConfig, step: number): number {
  const a = c.maxTurnsAnneal;
  if (!a) return c.maxTurns;
  if (step <= a.startStep) return c.maxTurns;
  if (step >= a.endStep) return a.to;
  return Math.round(c.maxTurns + (a.to - c.maxTurns) * (step - a.startStep) / Math.max(1, a.endStep - a.startStep));
}

/** Per-player value of a capped (timed-out) game. */
export function timeoutValues(points: number[], victoryScore: number, shaping: number): number[] {
  const out = [0, 0, 0, 0];
  if (!shaping || points.length < 2) return out;
  const d = Math.max(-1, Math.min(1, (points[0] - points[1]) / Math.max(1, victoryScore)));
  out[0] = shaping * d || 0; out[1] = -shaping * d || 0;
  return out;
}
