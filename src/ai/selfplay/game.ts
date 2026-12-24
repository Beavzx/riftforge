// SELFPLAY: play one game with search-based agents; record training positions for self-play.
import { applyAction, createGame } from '../../engine/index.ts';
import type { Action, GameState, PlayerId } from '../../engine/types.ts';
import { startKnownTracking } from '../../engine/known.ts';
import { KNOWN_TRACKING } from '../encode/version.ts';
import { cardDb } from '../../../tools/sim-lib.ts';
import type { CapsConfig, SearchConfig } from './config.ts';
import { RollbackError, type Choices, type SearchEnv } from './env.ts';
import type { Evaluator } from './evaluator.ts';
import { Mcts } from './mcts.ts';
import { deckHasSkippedAddSource, type NamedDeck } from './decks.ts';
import { FLAG_AUX, FLAG_FIXED_OPP, FLAG_POLICY, FLAG_TIMEOUT, N_AUX, type Position } from './shards.ts';
import { hiddenCardLabels } from './hidden-labels.ts';

/** An agent's answer: an option index into the choices, or a whole engine action (engine-level bots). */
export type Pick = number | { action: Action };

/** Something that decides for one seat. */
export interface Agent<S = any> {
  name: string;
  /** may record a training position for this decision */
  choose(env: SearchEnv<S>, s: S, actor: PlayerId, ch: Choices, moveNumber: number): Promise<Pick>;
  /** the pick from the last choose() rolled back: forget any position recorded for it */
  rolledBack?(): void;
  /** how many positions are recorded so far, and: forget every position recorded since (playGame backing out of a
   *  decision made of several choices that turned out to be a dead end) */
  mark?(): number;
  rewind?(mark: number): void;
  /** an engine-level bot: its seat always auto-pays, even when the env offers payment choices (SearchEnv.payChoice) */
  autoPay?: boolean;
}

/** Network + search agent. In self-play mode (record=true) it uses playout-cap randomisation and records targets.
 *  `playoutCap` gives a non-recording agent the same randomisation (a fixed self-play opponent searching like the net
 *  does in self-play); without it a non-recording agent gives every decision `fullSims`. */
export class SearchAgent<S> implements Agent<S> {
  readonly mcts: Mcts<S>;
  positions: Position[] = [];
  sims = 0; searches = 0;
  constructor(public name: string, env: SearchEnv<S>, ev: Evaluator, private cfg: SearchConfig, caps: CapsConfig,
    private o: { record: boolean; noise: boolean; slot?: number; rng: () => number; playoutCap?: boolean;
      /** selfplay.recordHidden: each recorded position also gets the opponent's hidden cards (hidden-labels.ts), a
       *  training target for the trailer only. Read from the real state after the search; draws no random number */
      recordHidden?: boolean;
      /** selfplay.opponents.bestValueTargets: a non-recording agent (the frozen `best` in an exploiter run) still
       *  records a fraction fullProb of its full searches as value-only positions: an all-zero policy target (no policy
       *  loss: the learner must not imitate it), z from this agent's own seat. Without them every value target comes
       *  from the learner's seat, and a learner that loses most games learns "the side to move is losing" (exploit-1). */
      valueOnly?: boolean }) {
    this.mcts = new Mcts(env, ev, cfg, caps);
  }
  private lastRecorded = false;
  async choose(env: SearchEnv<S>, s: S, actor: PlayerId, ch: Choices, moveNumber: number): Promise<Pick> {
    const full = (!this.o.record && !this.o.playoutCap) || this.o.rng() < this.cfg.fullProb;
    const noise = this.o.noise && (full || this.cfg.fastNoise !== false);
    const res = await this.mcts.search(s, actor, ch, { sims: full ? this.cfg.fullSims : this.cfg.fastSims, noise, rng: this.o.rng, slot: this.o.slot, moveNumber });
    this.sims += res.sims; this.searches++;
    this.lastRecorded = (this.o.record && full) || (!this.o.record && !!this.o.valueOnly && full && this.o.rng() < this.cfg.fullProb);
    if (this.lastRecorded) {
      // turn, ply, points, v0 and logits feed the shard v2 trailer (selfplay.recordAux); a version-1 record ignores them
      const g = env.game(s);
      this.positions.push({ obs: res.obs, acts: res.acts, actor, policy: this.o.record ? res.policy : new Float32Array(res.policy.length), q: res.value,
        turn: g.turn, ply: g.actionCount, pts: g.players.map(p => p.points), v0: res.rootValue, logits: res.logits,
        ...(this.o.recordHidden ? { hid: hiddenCardLabels(g, actor) } : {}) });
    }
    return res.choice;
  }
  rolledBack() { if (this.lastRecorded) { this.positions.pop(); this.lastRecorded = false; } }
  mark() { return this.positions.length; }
  rewind(mark: number) { if (this.positions.length > mark) this.positions.length = mark; this.lastRecorded = false; }
}

/** Wraps an engine-level bot (SearchAI, rules bot): it answers each engine decision with a whole engine action,
 *  in any env (the factored env applies it directly). Falls back to option 0 if the bot has no answer. */
export class EngineBotAgent implements Agent<any> {
  readonly autoPay = true;
  constructor(public name: string, private pickAction: (g: GameState, p: PlayerId) => Action | null) {}
  async choose(env: SearchEnv<any>, s: unknown, actor: PlayerId): Promise<Pick> {
    const a = this.pickAction(env.game(s), actor);
    return a ? { action: a } : 0;
  }
}

/** One undone pick of a game (GameResult.rollbacks counts them): what was asked, of whom, and why the engine undid it.
 *  The worker writes these to workers/wNNN-rollbacks.jsonl; a listed option the engine undoes is an engine bug to find. */
export interface RollbackNote {
  turn: number; actor: PlayerId; deck: string;
  /** the engine decision the pick answered */
  kind: string; prompt: string;
  /** the card the decision or the picked action belongs to, by name */
  card?: string;
  /** the picked option's key (an engine action as JSON, or the factored layer's key), cut to 200 characters */
  key?: string;
  /** the engine's reason (events[0].reason) */
  reason?: string;
  /** true: no option was left, the harness went back to an earlier choice of the same play */
  backout?: boolean;
}

export interface GameResult {
  winner: PlayerId | null;
  status: 'ok' | 'timeout' | 'error';
  turns: number; actions: number; decisions: number; points: number[]; victoryScore: number; rollbacks?: number;
  decks: [string, string];
  error?: string;
  /** manualPay: present only when env.legendPayment gave a seat the payment step (GameSetup.manualPay) */
  repro?: { seed: number; decks: [string, string]; firstPlayer: PlayerId; manualPay?: boolean[] };
  ms: number;
  /** captureErrorState: the engine state a stuck game ended in ('no legal options … (all rolled back)', 'no pending
   *  decision'), for diagnosis. Net-played games can't be replayed from the seed (the moves came from the search). */
  errorState?: GameState;
}

export class Aborted extends Error {}

/** Watches the real game (never the search): `step` is called after every change of the engine state the game loop
 *  makes, with the state the decision was made in, the result, and the key of the option (or the engine bot's action,
 *  JSON) whose pick completed the engine action. It must only read: telemetry, never a change to the game. */
export interface GameObserver {
  step(before: GameState, after: GameState, key: string): void;
}

/** harness.botRollbackFix: an engine bot's whole action that the engine rolls back.
 *  Off (default, the behaviour before 2026-11-30): the action's option is masked and the bot is asked again with the
 *  unchanged state. The bot never learns of the rollback, so it usually repeats the action, which is then no longer in
 *  the list and option 0, an arbitrary move, gets masked instead (pipeline audit 2026-11-30: 0.7-1% of bot games, Vex
 *  with an unpayable Baron Nashor).
 *  On: the game continues from the engine's own rolled-back state, as a plain engine loop does (tools/sim-lib.ts): it
 *  carries `ex.memo.__rolledBack`, which the rules bot and SearchAI read to choose something else, plus the engine's
 *  "Action undone" log line and actionCount + 1. The undone actions are also masked from the options. If the bot still
 *  repeats an undone action (the engine bots fall back to that only when every action was undone), the harness plays
 *  for it, deterministically: endTurn, else pass, else the first remaining option. */
function rolledBackState(g: GameState, a: Action): GameState {
  const r = applyAction(g, a);
  if (r.events[0]?.type !== 'rollback') throw new Error('rolledBackState: the action did not roll back on replay');
  return r.state;
}

/** The harness's own pick when a bot keeps repeating undone actions: endTurn, else pass, else option 0. */
function fallbackPick(ch: Choices): number {
  for (const t of ['endTurn', 'pass']) { const i = ch.keys.findIndex(k => k.startsWith(`{"type":"${t}"`)); if (i >= 0) return i; }
  return 0;
}

export async function playGame<S>(o: {
  env: SearchEnv<S>; agents: [Agent<S>, Agent<S>]; decks: [NamedDeck, NamedDeck]; seed: number; firstPlayer: PlayerId;
  caps: CapsConfig; shouldStop?: () => boolean;
  /** behaviour telemetry (telemetry.behaviour): observes only */
  observer?: GameObserver;
  /** harness.botRollbackFix (default off): see rolledBackState above */
  botRollbackFix?: boolean;
  /** selfplay.recordAux: filled with both players' points at the first decision of each turn (turn → points), for
   *  assignAux. Only written to, never read: the game is the same with or without it. */
  pointsByTurn?: Map<number, number[]>;
  /** record seen-card memory (state.ex.known); default KNOWN_TRACKING (on in schema-v2 processes) */
  trackKnown?: boolean;
  /** attach the stuck engine state to the result (GameResult.errorState); reads only, the game is unchanged */
  captureErrorState?: boolean;
  /** called for every undone pick the result counts in `rollbacks`; reads only, the game is unchanged */
  onRollback?: (n: RollbackNote) => void;
  /** Play on from this state instead of creating a game (the coach's play-outs from a recorded deal,
   *  tools/coach-playout.ts). The state is used as it is: its seen-card memory and manualPay are the caller's.
   *  `decks`, `seed` and `firstPlayer` then only label the result. Absent = a new game, as always. */
  start?: GameState;
}): Promise<GameResult> {
  const t0 = performance.now();
  const names: [string, string] = [o.decks[0].name, o.decks[1].name];
  // env.legendPayment: search agents whose own decklist can produce an Add source the auto-payer skips (Mordekaiser's
  // legend, Gold) choose how to pay (a 'payment' decision per paid cost, forced auto unless that source saves a rune);
  // other seats and engine bots keep the auto-payer
  const mp = o.env.payChoice && !o.start ? o.agents.map((a, i) => !a.autoPay && deckHasSkippedAddSource(o.decks[i].deck, cardDb())) : undefined;
  const manualPay = mp?.some(x => x) ? mp : undefined;
  const base = { decks: names, repro: { seed: o.seed, decks: names, firstPlayer: o.firstPlayer, ...(manualPay ? { manualPay } : {}) } };
  let g: GameState;
  try {
    if (o.start) g = o.start;
    else {
      g = createGame({ seed: o.seed, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: o.firstPlayer, enforceBanlist: false,
        players: [{ name: names[0], deck: o.decks[0].deck }, { name: names[1], deck: o.decks[1].deck }], ...(manualPay ? { manualPay } : {}) });
      // seen-card memory (src/engine/known.ts): on in schema-v2 processes (its kn:* columns), off otherwise (v1 games are
      // byte-identical to before); `trackKnown` overrides
      if (o.trackKnown ?? KNOWN_TRACKING) startKnownTracking(g);
    }
  } catch (e) {
    return { ...base, winner: null, status: 'error', turns: 0, actions: 0, decisions: 0, points: [0, 0], victoryScore: 8, error: `createGame: ${(e as Error).message}`, ms: performance.now() - t0 };
  }
  let s = o.env.root(g);
  const moves = [0, 0];
  // the choices already made inside the current engine decision (the factored env makes one target / unit at a time), so
  // a dead end can be backed out of: e.g. two Deflect units picked for one spell, and no set containing both is payable
  let trail: { s: S; ch: Choices; pick: number; mark?: number }[] = [];
  let backouts = 0;   // in the current engine decision: every 8th goes back to its first choice, so this stays short
  let decisions = 0, mainThisTurn = 0, lastTurn = -1, rollbacks = 0;
  // the rollback log: reads the state, changes nothing, and an error in it never ends a game
  const note = (gg: GameState, actor: PlayerId, pd: NonNullable<GameState['pending']>, key?: string, reason?: string, backout?: boolean): void => {
    if (!o.onRollback) return;
    try {
      // the play in progress (the engine's replay unit starts with its playCard / activate), else the picked action's
      // own object, else the decision's source
      const top = (gg.ex.unit as { actions?: { obj?: string }[] } | undefined)?.actions?.[0];
      const obj = top?.obj ?? key?.match(/"obj":"(o\d+)"/)?.[1] ?? pd.source;
      const card = obj !== undefined && gg.objects[obj] ? gg.cards[gg.objects[obj].cardId]?.name : undefined;
      o.onRollback({ turn: gg.turn, actor, deck: names[actor as 0 | 1], kind: pd.kind, prompt: pd.prompt, ...(card ? { card } : {}), ...(key !== undefined ? { key: key.slice(0, 200) } : {}),
        ...(reason ? { reason } : {}), ...(backout ? { backout: true } : {}) });
    } catch { /* ignore */ }
  };
  const done = (status: GameResult['status'], error?: string, stuck = false): GameResult => {
    const gg = o.env.game(s);
    return { ...base, winner: gg.winner, status, turns: gg.turn, actions: gg.actionCount, decisions, rollbacks, points: gg.players.map(p => p.points), victoryScore: gg.victoryScore, error, ms: performance.now() - t0,
      ...(stuck && o.captureErrorState ? { errorState: gg } : {}) };
  };
  try {
    for (;;) {
      if (o.shouldStop?.()) throw new Aborted('stopping');
      const gg = o.env.game(s);
      if (gg.winner !== null) return done('ok');
      if (gg.turn > o.caps.maxTurns || gg.actionCount >= o.caps.maxActions) return done('timeout');
      const actor = o.env.actor(s);
      if (actor === null) return done('error', 'no pending decision and no winner', true);
      if (gg.turn !== lastTurn) {
        lastTurn = gg.turn; mainThisTurn = 0;
        if (o.pointsByTurn && !o.pointsByTurn.has(gg.turn)) o.pointsByTurn.set(gg.turn, gg.players.map(p => p.points));
      }
      const pd = gg.pending!;
      if (pd.kind === 'mainAction' && !pd.inStep) mainThisTurn++;
      const forceEndTurn = mainThisTurn > o.caps.maxMainPerTurn;
      let ch = o.env.choices(s, actor, { forceEndTurn });
      const agent = o.agents[actor as 0 | 1];
      // botRollbackFix: engine actions of this decision that rolled back, and whether the harness now picks for the bot
      let undone: Set<string> | null = null, fallback = false;
      // an option the engine rolls back (e.g. a target whose payment then fails) is illegal: mask it and decide again
      for (let tries = 0; ; tries++) {
        if (ch.n === 0) {
          const b = ++backouts % 8 === 0 ? trail.splice(0)[0] : trail.pop();
          if (!b) return done('error', `no legal options for ${pd.kind} (all rolled back)`, true);
          if (b.mark !== undefined) agent.rewind?.(b.mark);
          rollbacks++;
          note(gg, actor, pd, undefined, undefined, true);
          s = b.s; ch = o.env.restrict(b.ch, [...Array(b.ch.n).keys()].filter(k => k !== b.pick));
          continue;
        }
        let pick: Pick = 0;
        const mark = agent.mark?.();
        if (ch.n > 1) {
          if (fallback) pick = fallbackPick(ch);
          else { pick = await agent.choose(o.env, s, actor, ch, moves[actor]++); decisions++; }
        }
        const before = s;
        try {
          s = typeof pick === 'number' ? o.env.step(s, pick, ch) : o.env.applyAction(s, pick.action);
          // a step that leaves a play in progress (the engine's inStep unit: a rollback undoes the whole play) can still be
          // backed out of, up to the choice that began the play (e.g. Void Assault whose only enemy target has Deflect)
          const ga = o.env.game(s);
          if (typeof pick === 'number' && (ga === o.env.game(before) || (ga.pending?.inStep && ga.ex.unit))) trail.push({ s: before, ch, pick, mark });
          else { trail = []; backouts = 0; }
          if (o.observer) {
            const gb = o.env.game(before), ga = o.env.game(s);
            // telemetry never ends a game: an observer error is swallowed
            if (ga !== gb) try { o.observer.step(gb, ga, typeof pick === 'number' ? ch.keys[pick] : JSON.stringify(pick.action)); } catch { /* ignore */ }
          }
          break;
        } catch (e) {
          if (!(e instanceof RollbackError)) throw e;
          agent.rolledBack?.(); rollbacks++;
          note(gg, actor, pd, e.key, e.reason);
          if (o.botRollbackFix && typeof pick !== 'number') {
            const key = JSON.stringify(pick.action);
            undone ??= new Set();
            if (!undone.has(key)) {
              undone.add(key);
              s = o.env.root(rolledBackState(o.env.game(s), pick.action));
              ch = o.env.choices(s, actor, { forceEndTurn });
            } else fallback = true;
            const u = undone;
            ch = o.env.restrict(ch, [...Array(ch.n).keys()].filter(k => !u.has(ch.keys[k])));
            continue;
          }
          const bad = typeof pick === 'number' ? pick : ch.keys.indexOf(JSON.stringify(pick.action));
          ch = o.env.restrict(ch, [...Array(ch.n).keys()].filter(k => k !== (bad >= 0 ? bad : 0)));
        }
      }
    }
  } catch (e) {
    if (e instanceof Aborted) throw e;
    return done('error', (e as Error).stack?.slice(0, 600) ?? String(e));
  }
}

/** Fill z for recorded positions from the game result: +1 win / -1 loss; a timeout scores timeoutShaping × the
 *  clipped point difference (0 = plain draw); `shaping` optionally blends the point difference into every game. */
export function assignOutcome(positions: Position[], r: GameResult, shaping: number, timeoutShaping: number): Position[] {
  for (const p of positions) {
    const diff = Math.max(-1, Math.min(1, ((r.points[p.actor] ?? 0) - (r.points[1 - p.actor] ?? 0)) / Math.max(1, r.victoryScore)));
    const z = r.winner === null ? timeoutShaping * diff : (p.actor === r.winner ? 1 : -1);
    p.z = (1 - shaping) * z + shaping * diff;
  }
  return positions;
}

/** KL(policy || softmax(logits)) over the root options: how far search moved from the network's prior. NaN without
 *  logits. Options with policy 0 add nothing; a prior of 0 (a -Infinity logit) with policy > 0 is floored at 1e-12. */
export function priorKL(policy: Float32Array, logits: Float32Array | undefined): number {
  if (!logits || logits.length !== policy.length) return Number.NaN;
  let mx = -Infinity;
  for (const x of logits) if (x > mx) mx = x;
  if (!Number.isFinite(mx)) return Number.NaN;
  let z = 0;
  for (const x of logits) z += Math.exp(x - mx);
  let kl = 0;
  for (let i = 0; i < policy.length; i++) {
    const pi = policy[i];
    if (pi > 0) kl += pi * Math.log(pi / Math.max(Math.exp(logits[i] - mx) / z, 1e-12));
  }
  return Math.max(0, kl);
}

/** selfplay.recordAux (epyc-3 spec section 5.1): the shard v2 trailer of each recorded position, from the finished
 *  game. Auxiliary value labels, from the position's actor (`me`) against the other seat (`opp`):
 *    fdiff     clip((myFinal − oppFinal) / victoryScore, −1, 1)
 *    pts2_*    clip(points scored from this position to the first decision of turn t+2, 4) / 4
 *    pts4_*    the same to turn t+4, clip 8, / 8
 *    turnsLeft clip((finalTurn − t) / 20, 0, 1)
 *  t is the position's turn; points "at turn T" come from `pointsByTurn` (playGame's snapshot at the first decision of
 *  each turn), the first snapshot at turn ≥ T (a turn without a decision has none), else the final points (the game
 *  ended, won or by timeout, before T). Points scored are clipped at 0 from below. These are training targets only:
 *  future outcomes, never an input. An error game gets no labels (FLAG_AUX clear; its positions are dropped anyway). */
export function assignAux(positions: Position[], r: GameResult, pointsByTurn: Map<number, number[]>,
  meta: { gameId: number; oppKind: number; fixedOpponent?: boolean }): Position[] {
  const turns = [...pointsByTurn.keys()].sort((a, b) => a - b);
  const at = (t: number): number[] => { for (const k of turns) if (k >= t) return pointsByTurn.get(k)!; return r.points; };
  const vs = Math.max(1, r.victoryScore);
  const base = (meta.fixedOpponent ? FLAG_FIXED_OPP : 0) | (r.status === 'timeout' ? FLAG_TIMEOUT : 0);
  for (const p of positions) {
    const me = p.actor, op = 1 - p.actor;
    const aux = new Float32Array(N_AUX);
    let flags = base;
    if (p.policy.some(x => x > 0)) flags |= FLAG_POLICY;
    if (r.status !== 'error' && p.turn !== undefined && p.pts) {
      const now = p.pts, fin = r.points;
      const gain = (x: number[], i: number, h: number) => Math.min(Math.max((x[i] ?? 0) - (now[i] ?? 0), 0), h) / h;
      const t2 = at(p.turn + 2), t4 = at(p.turn + 4);
      aux[0] = Math.max(-1, Math.min(1, ((fin[me] ?? 0) - (fin[op] ?? 0)) / vs));
      aux[1] = gain(t2, me, 4); aux[2] = gain(t2, op, 4);
      aux[3] = gain(t4, me, 8); aux[4] = gain(t4, op, 8);
      aux[5] = Math.max(0, Math.min(1, (r.turns - p.turn) / 20));
      flags |= FLAG_AUX;
    }
    p.trailer = { flags, gameId: meta.gameId, oppKind: meta.oppKind, priorKL: priorKL(p.policy, p.logits), aux };
  }
  return positions;
}
