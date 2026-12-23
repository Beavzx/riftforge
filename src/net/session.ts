// A GameSession is what the board talks to: it yields PlayerViews for the seat being shown and accepts intents.
import type { Action, GameEvent, GameSetup, GameState, PlayerId, PlayerView } from '../engine/types';
import * as Eng from '../ui/engine';
import { type MatchState, recordGame } from './match';
import { newRecord, finishRecord, type GameRecord } from './record';
import type { PrintMap } from '../ui/art';
import { AutoPasser } from './autopass';
import { AiClient, NEURAL_DEFAULT_SIMS, type AiHostLike, type AiMode } from './ai-client';
import type { SearchOptions } from '../ai/search';

export interface SessionStatus {
  mode: 'hotseat' | 'bot' | 'botvbot' | 'host' | 'guest';
  online: boolean;
  opponentConnected: boolean;
  waitingFor?: string;       // e.g. "Waiting for host…"
  banner?: string;           // persistent warning (disconnects)
  ended?: string;            // session can't continue (host left)
  match?: MatchState;        // best-of-N progress (wins already include this game once it has ended)
  stalled?: boolean;         // NET-FIX: guest waited 10 s for the game without receiving anything (offer "Request again")
  thinking?: PlayerId | null; // BOT-UPGRADE: the search-AI seat that is deciding right now (the board shows "Thinking…")
}

/** BOT-UPGRADE: bot strength per seat. 'rules' = Easy (src/engine/bot.ts), 'search' = Normal (src/ai search AI),
 *  'neural' = Hard (NEURAL-BOT: the trained network + its search, src/ai/neural). */
export type BotLevel = 'rules' | 'search' | 'neural';
export const BOT_LEVELS: readonly BotLevel[] = ['rules', 'search', 'neural'];
/** A stored level (localStorage): anything unknown is Normal. */
export const parseBotLevel = (v: unknown): BotLevel => (v === 'rules' || v === 'neural' ? v : 'search');

export interface LocalSessionOptions {
  botDelay?: number; human?: PlayerId; match?: MatchState; printings?: (PrintMap | undefined)[]; autoPass?: boolean[]; autoPassDelay?: [number, number];
  /** BOT-UPGRADE: per seat (bot seats only; default 'rules') */
  ai?: BotLevel[];
  /** worker script for the search AI ('ai-worker.js' on the page); null/absent = main thread (time-sliced) */
  aiWorkerUrl?: string | null;
  /** search budget: answer after softMs with the best line so far, give up (rules bot's move) after hardMs */
  aiSoftMs?: number; aiHardMs?: number;
  /** seed for the AI's own sampling (default: random) */
  aiSeed?: number;
  /** NEURAL-BOT: simulations per sub-choice for 'neural' seats (default NEURAL_DEFAULT_SIMS) and their time budget */
  neuralSims?: number; neuralSoftMs?: number; neuralHardMs?: number;
  /** NEURAL-BOT: add the network's win estimate to the game log after each of its decisions (default true) */
  neuralLog?: boolean;
  /** search AI options for 'search' seats (default NORMAL_BOT_OPTS, the site's Normal) */
  aiOpts?: SearchOptions;
  /** the in-page AI host for the main-thread fallback (default: the bundle's; tests and benches inject one) */
  aiMakeHost?: (() => AiHostLike) | null;
  /** SITE-REVIEW ("Play it again from here"): start from a position of an earlier game with the same setup: these
   *  actions are applied first (the engine is deterministic, so every hidden card is where it was). `estimates`: the
   *  bot's win estimates of that game up to there (their log lines are put back; the new bot never sees them). */
  resume?: { actions: Action[]; estimates?: BotEstimate[] };
}

/** SITE-REVIEW: the trained net's win estimate at one of its decisions, kept for the review after the game.
 *  `at` = the index in the game record's actions of the move the bot then made. */
export interface BotEstimate { at: number; turn: number; seat: PlayerId; winProb: number; sims: number; mode: 'search' | 'policy'; best?: string; step?: number | null }

export interface GameSession {
  readonly status: SessionStatus;
  view(): PlayerView | null;
  /** Send an intent. Resolves with an error string if it was rejected locally/by host, else null. */
  act(action: Action): Promise<string | null>;
  subscribe(fn: (view: PlayerView, events: GameEvent[]) => void): () => void;
  onStatus(fn: (s: SessionStatus) => void): () => void;
  /** For hotseat: whose seat is shown. */
  seat(): PlayerId;
  canSwitchSeat?: boolean;
  switchSeat?(p: PlayerId): void;
  /** Validate a non-enumerated action without applying it (only possible with full state). */
  check?(action: Action): string | null;
  /** COACH: the replayable record of this game (setup + every action), when this side has the full state. */
  gameRecord?(): GameRecord | null;
  close(): void;
  names(): string[];
  /** Per seat: the printed code (alt art) each player imported for a card id, used to pick card images. */
  printings?(): readonly (PrintMap | undefined)[];
  /** NET-FIX (guest): ask the host to send the whole game again */
  requestResync?(): void;
}

type Sub = (view: PlayerView, events: GameEvent[]) => void;

/** NEURAL-BOT: the log line beside each of the net's moves. */
function estimateLogText(e: BotEstimate): string {
  const step = e.step ?? null;
  const how = e.mode === 'search' ? `${e.sims} sims` : e.sims ? `${e.sims} sims, some steps policy only` : 'policy only';
  return `Trained net${step !== null ? ` (step ${step})` : ''}: ${Math.round(100 * e.winProb)}% to win · ${how}`;
}

/** Local session: hotseat ("play both sides"), vs bot, or bot vs bot. Full state lives here. */
export class LocalSession implements GameSession {
  state: GameState;
  status: SessionStatus;
  private subs = new Set<Sub>();
  private statusSubs = new Set<(s: SessionStatus) => void>();
  private shown: PlayerId = 0;
  private botTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  canSwitchSeat: boolean;
  botDelay: number;
  actionsApplied = 0;
  errors: string[] = [];

  private recorded = false;
  private record: GameRecord;
  private prints: (PrintMap | undefined)[];
  /** AUTO-PASS: per seat (human seats only; bots decide for themselves) */
  autoPass: boolean[];
  private ap: AutoPasser;
  /** BOT-UPGRADE: search AI for the 'search' seats (null: rules bot only) */
  ai: AiClient | null = null;
  readonly aiLevels: BotLevel[];
  /** decisions where the search AI gave no usable answer and the rules bot moved instead */
  aiFallbacks = 0;
  /** NEURAL-BOT: per seat, decisions the AI answered itself / handed to the rules bot (null, error, timeout, illegal) */
  readonly aiAnswered = [0, 0];
  readonly aiFellBack = [0, 0];
  private neuralLog = true;
  /** SITE-REVIEW: the net's win estimate at each decision it answered (in game order), for the review after the game */
  readonly estimates: BotEstimate[] = [];
  private aiWarned = false;
  private botGen = 0;
  constructor(setup: GameSetup, public mode: 'hotseat' | 'bot' | 'botvbot', opts: LocalSessionOptions = {}) {
    this.state = Eng.createGame(setup);
    this.record = newRecord(setup, 'local', mode === 'bot' ? (opts.human ?? 0) : undefined);
    if (opts.resume) this.resumeFrom(opts.resume);
    this.aiLevels = [0, 1].map(p => { const l = opts.ai?.[p]; return this.isBot(p as PlayerId) && (l === 'search' || l === 'neural') ? l : 'rules'; });
    const aiSeats = this.aiLevels.map((l, p) => ({ l, p })).filter(x => x.l !== 'rules');
    const makeHost = opts.aiMakeHost !== undefined ? opts.aiMakeHost : Eng.makeAiHost;
    this.neuralLog = opts.neuralLog !== false;
    if (aiSeats.length && (makeHost || opts.aiWorkerUrl)) {
      const seed = opts.aiSeed ?? Math.floor(Math.random() * 2 ** 31);
      // public game info only: both decklists (open decklists) and the card definitions of this game
      this.ai = new AiClient({ seats: aiSeats.map(x => ({ seat: x.p as PlayerId, seed: seed + x.p,
          ...(x.l === 'neural' ? { kind: 'neural' as const, sims: opts.neuralSims ?? NEURAL_DEFAULT_SIMS, softMs: opts.neuralSoftMs, hardMs: opts.neuralHardMs } : {}) })),
        decks: setup.players.map(pl => pl.deck), cards: this.state.cards,
        workerUrl: opts.aiWorkerUrl ?? null, makeHost: makeHost ?? null, softMs: opts.aiSoftMs, hardMs: opts.aiHardMs, aiOpts: opts.aiOpts });
    }
    this.autoPass = opts.autoPass ?? [true, true];
    this.ap = new AutoPasser({ enabled: p => !this.isBot(p) && this.autoPass[p] !== false, state: () => this.state, apply: a => !this.closed && this.apply(a) === null, delay: opts.autoPassDelay });
    this.prints = opts.printings ?? [];
    this.status = { mode, online: false, opponentConnected: true, match: opts.match };
    this.canSwitchSeat = mode === 'hotseat';
    this.botDelay = opts.botDelay ?? 650;
    this.shown = opts.human ?? 0;
    if (mode === 'hotseat') this.followPending();
    queueMicrotask(() => this.tick([]));
  }
  /** SITE-REVIEW: replay the earlier game's actions (same setup => same states), with the net's log lines put back. */
  private resumeFrom(r: NonNullable<LocalSessionOptions['resume']>) {
    const est = new Map<number, BotEstimate>((r.estimates ?? []).map(e => [e.at, e]));
    for (let i = 0; i < r.actions.length; i++) {
      const before = this.state;
      this.state = Eng.applyAction(this.state, r.actions[i]).state;
      this.record.actions.push(r.actions[i]);
      const e = est.get(i);
      if (e && this.state !== before) { this.estimates.push(e); this.state = { ...this.state, log: [...this.state.log, { turn: this.state.turn, player: e.seat, text: estimateLogText(e) }] }; }
    }
    this.actionsApplied = r.actions.length;
    this.record.resumed = { at: r.actions.length };
  }
  /** SITE-REVIEW: the AI client, handed over when the game is over (the review keeps using its worker and loaded
   *  model after this session is closed). The session no longer owns it. */
  releaseAi(): AiClient | null { if (this.state.winner === null) return null; const ai = this.ai; this.ai = null; return ai; }
  names() { return this.state.players.map(p => p.name); }
  printings() { return this.prints; }
  seat() { return this.shown; }
  switchSeat(p: PlayerId) { this.shown = p; this.emit([]); }
  view() { return this.decorate(Eng.getView(this.state, this.shown), this.shown); }
  private decorate(v: PlayerView, p: PlayerId): PlayerView {
    if (this.ap.pendingFor(p)) v.autoPass = true;
    if (this.ap.justPassed(p)) v.autoPassed = true;
    return v;
  }
  private isBot(p: PlayerId) { return this.mode === 'botvbot' || (this.mode === 'bot' && p !== 0); }
  /** BOT-UPGRADE: how the search AI runs ('worker' | 'main' (time-sliced fallback) | 'starting' | 'off'), null without one */
  aiMode(): AiMode | null { return this.ai?.mode ?? null; }
  private setThinking(p: PlayerId | null) {
    if ((this.status.thinking ?? null) === p) return;
    this.status = { ...this.status, thinking: p };
    for (const f of this.statusSubs) f(this.status);
  }
  /** A decision the bot answers without searching: a single legal action, or a pass where it could do nothing else. */
  private trivialAction(p: PlayerId): Action | null {
    const legal = Eng.getLegalActions(this.state, p).filter(a => a.type !== 'concede' && a.type !== 'cancel');
    if (legal.length === 1) return legal[0];
    try {
      if (Eng.isPassWindow(this.state, p) && !Eng.hasMeaningfulAction(this.state, p)) return legal.find(a => a.type === 'pass') ?? null;
    } catch { /* not trivial */ }
    return null;
  }
  private warnAi(why: string) {
    this.aiFallbacks++;
    if (this.aiWarned) return;
    this.aiWarned = true;
    console.warn(`[riftforge] search AI: ${why} — the rules bot moves instead (logged once)`);
  }
  /** Apply a bot's move; an unusable search-AI answer (null / illegal) becomes the rules bot's move. */
  private applyBot(p: PlayerId, a: Action | null, fromSearch: boolean) {
    if (fromSearch) {
      if (!a) { this.warnAi(this.ai?.lastError || 'no answer'); a = null; }
      else if (Eng.validateAction(this.state, a) !== null) { this.warnAi('illegal answer ' + JSON.stringify(a).slice(0, 120)); a = null; }
      if (a) this.aiAnswered[p]++; else this.aiFellBack[p]++;
    }
    const before = this.state;
    const act = a ?? Eng.botAction(this.state, p);
    if (!act) return;
    // NEURAL-BOT: what the network thought, beside its move in the log (Jonathon talks the net's thinking through later)
    const nn = fromSearch && a && this.aiLevels[p] === 'neural' && this.neuralLog ? this.ai?.lastStats.get(p)?.neural : undefined;
    const at = this.record.actions.length;   // the index this move gets in the record
    const err = this.apply(act);
    if (!err && nn && nn.winProb !== null && this.state !== before) {
      const e: BotEstimate = { at, turn: before.turn, seat: p, winProb: nn.winProb, sims: nn.sims, mode: nn.mode, ...(nn.steps[0]?.best ? { best: nn.steps[0].best } : {}), step: nn.step };
      this.estimates.push(e);
      this.state = { ...this.state, log: [...this.state.log, { turn: this.state.turn, player: p, text: estimateLogText(e) }] };
      this.emit([]);
    }
    if (err) {
      // Bot chose something illegal: fall back to the first enumerated legal action.
      const legal = Eng.getLegalActions(this.state, p).filter(x => x.type !== 'concede');
      if (legal.length) this.apply(legal.find(x => x.type === 'pass' || x.type === 'endTurn') ?? legal[0]);
    }
  }
  private followPending() {
    const pend = Eng.getPending(this.state);
    if (pend && this.mode === 'hotseat') this.shown = pend.player;
  }
  check(action: Action) { return Eng.validateAction(this.state, action); }
  gameRecord(): GameRecord { return finishRecord(this.record, this.state); }
  /** Test/teaching hook: what the bot would do for the seat that must decide now. */
  suggest(): Action | null { const p = Eng.getPending(this.state); return p ? Eng.botAction(this.state, p.player) : null; }
  async act(action: Action): Promise<string | null> {
    if (this.closed) return 'Session closed';
    const pend = Eng.getPending(this.state);
    if (action.type !== 'concede' && (!pend || this.isBot(pend.player))) return 'Not your decision';
    return this.apply(action);
  }
  private apply(action: Action): string | null {
    try {
      const r = Eng.applyAction(this.state, action);
      this.state = r.state; this.actionsApplied++;
      this.record.actions.push(action);
      this.followPending();
      this.tick(r.events);
      return null;
    } catch (e) {
      const msg = (e as Error).message || String(e);
      this.errors.push(msg);
      return msg;
    }
  }
  private tick(events: GameEvent[]) {
    if (this.state.winner !== null && !this.recorded && this.status.match) {
      this.recorded = true;
      this.status = { ...this.status, match: recordGame(this.status.match, this.state.winner) };
      for (const f of this.statusSubs) f(this.status);
    }
    this.ap.update();
    this.emit(events);
    if (this.botTimer) clearTimeout(this.botTimer);
    const gen = ++this.botGen;
    const pend = Eng.getPending(this.state);
    if (!pend || this.closed || this.state.winner !== null) { this.setThinking(null); return; }
    if (!this.isBot(pend.player)) { this.setThinking(null); return; }
    const p = pend.player;
    const stale = () => this.closed || gen !== this.botGen;
    const ai = this.aiLevels[p] !== 'rules' ? this.ai : null;
    if (!ai || ai.mode === 'off') {
      this.setThinking(null);
      this.botTimer = setTimeout(() => {
        if (stale()) return;
        const q = Eng.getPending(this.state); if (!q || !this.isBot(q.player)) return;
        this.applyBot(q.player, null, false);
      }, this.botDelay);
      return;
    }
    // BOT-UPGRADE: the search AI decides from this seat's view only (+ its own legal actions, inside the view)
    const triv = this.trivialAction(p);
    if (triv) {
      this.setThinking(null);
      this.botTimer = setTimeout(() => { if (stale()) return; ai.observe(p, Eng.getView(this.state, p), triv); this.applyBot(p, triv, false); }, this.botDelay);
      return;
    }
    const t0 = Date.now();
    const view = Eng.getView(this.state, p);
    const undone = ((this.state.ex.memo?.__rolledBack as string[] | undefined) ?? []).filter(x => { try { return (JSON.parse(x) as Action).player === p; } catch { return false; } });
    this.setThinking(p);
    ai.decide(p, view, undone.length ? undone : undefined).then(a => {
      if (stale()) return;
      // the thinking time counts towards the usual bot pacing
      this.botTimer = setTimeout(() => { if (stale()) return; this.applyBot(p, a, true); }, Math.max(0, this.botDelay - (Date.now() - t0)));
    }, () => { if (!stale()) this.applyBot(p, null, true); });
  }
  private emit(events: GameEvent[]) { const v = this.view(); for (const f of this.subs) f(v, events); }
  subscribe(fn: Sub) { this.subs.add(fn); return () => this.subs.delete(fn); }
  onStatus(fn: (s: SessionStatus) => void) { this.statusSubs.add(fn); return () => this.statusSubs.delete(fn); }
  close() { this.closed = true; if (this.botTimer) clearTimeout(this.botTimer); this.ai?.close(); this.ap.close(); this.subs.clear(); }
}
