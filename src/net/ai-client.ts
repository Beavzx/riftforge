// BOT-UPGRADE: main-thread side of the search AI. Runs the AI (src/ai/host.ts AiHost) in a Web Worker built from
// src/ai/worker-entry.ts (dist/ai-worker.js, one of the artifact's own files) and falls back to running the same host on
// the main thread in small time slices when no worker can start (no Worker API — e.g. node tests —, the file missing,
// a CSP / sandbox refusal, or no 'ready' within readyTimeoutMs). A decision that errors or passes the hard cap resolves
// to null: the caller plays the rules bot's move instead (the worker is replaced after a timeout). Never throws.
import type { Action, CardDef, CardId, DeckList, PlayerId, PlayerView } from '../engine/types';
import type { AiDecisionStats, FromAi, ToAi } from '../ai/host';
import type { SearchOptions } from '../ai/search';
import type { ReviewInput, ReviewOptions, ReviewPart, ReviewReply, ReviewRequest } from '../ai/review/types';

/** The site's "Normal" bot: 4x the tuned node budgets (src/ai/search.ts defaults 30/130/60/340). A/B (tools/ai-bench.ts
 *  --vs ai, 200 games, seats swapped): 57.0% [50.1, 63.7] against the default budgets; ~45 ms/decision, turn plans
 *  ~0.3 s in node — inside the 1–2 s per decision the site allows (soft deadline 1.5 s, hard cap 3 s). */
export const NORMAL_BOT_OPTS: SearchOptions = { maxNodes: 120, turnNodes: 520, replanNodes: 240, turnBudget: 1360 };

export interface AiHostLike {
  steps(m: ToAi): Generator<void, FromAi | null>;
  /** NEURAL-BOT: async handling (neural decisions); `isAsync(m)` says which messages need it */
  run?(m: ToAi): Promise<FromAi | null>;
  isAsync?(m: ToAi): boolean;
  /** SITE-REVIEW: review a finished game, posting the parts (ends with part 'done') */
  review?(m: ReviewRequest, post: (r: ReviewReply) => void): Promise<void>;
  cancelReview?(id: number): void;
}

/** NEURAL-BOT: the "Hard — trained net" bot's default search (simulations per sub-choice) and time budget. */
export const NEURAL_DEFAULT_SIMS = 32;
export const NEURAL_SOFT_MS = 6000, NEURAL_HARD_MS = 20000;
/** extra time the worker gets for the first neural decision (loading ~35 MB of model + WASM) */
export const NEURAL_LOAD_MS = 60000;

export interface AiSeat {
  seat: PlayerId; seed: number;
  /** 'search' (default) or 'neural' (the trained network) */
  kind?: 'search' | 'neural';
  /** neural: simulations per sub-choice */
  sims?: number;
  /** per-seat time budget (default: the client's) */
  softMs?: number; hardMs?: number;
}

export interface AiClientOptions {
  seats: AiSeat[];
  decks: DeckList[];
  cards: Record<CardId, CardDef>;
  /** worker script URL (relative to the page); null/undefined = main thread only */
  workerUrl?: string | null;
  /** creates the in-page host for the main-thread fallback (null: no fallback, decisions resolve to null) */
  makeHost: (() => AiHostLike) | null;
  /** answer with the best line found after this long (default 1500 ms) */
  softMs?: number;
  /** give up after this long (default 3000 ms) */
  hardMs?: number;
  readyTimeoutMs?: number;
  /** search options (default NORMAL_BOT_OPTS) */
  aiOpts?: SearchOptions;
  /** main-thread slice length (default 12 ms) */
  sliceMs?: number;
}

export type AiMode = 'starting' | 'worker' | 'main' | 'off';

interface WorkerLike { postMessage(m: unknown): void; terminate(): void; onmessage: ((e: { data: FromAi }) => void) | null; onerror: ((e: unknown) => void) | null }

export class AiClient {
  mode: AiMode = 'starting';
  /** wall time of every decision the AI answered (ms, including the worker round trip) */
  readonly timings: number[] = [];
  /** why the worker isn't used (when mode is 'main') */
  fallbackReason = '';
  failures = 0;
  /** stats of the last answered decision, per seat (NEURAL-BOT: `neural` = what the network thought) */
  readonly lastStats = new Map<PlayerId, AiDecisionStats>();
  private decided = new Set<PlayerId>();
  private worker: WorkerLike | null = null;
  private host: AiHostLike | null = null;
  private ready: Promise<void> = Promise.resolve();
  private waiting = new Map<number, (r: FromAi | null) => void>();
  private reviews = new Map<number, (p: ReviewPart) => void>();
  private nextId = 1;
  private closed = false;
  private readonly softMs: number;
  private readonly hardMs: number;
  constructor(private o: AiClientOptions) {
    this.softMs = o.softMs ?? 1500;
    this.hardMs = o.hardMs ?? 3000;
    this.start();
  }

  private inits(): ToAi[] {
    return this.o.seats.map(s => ({ type: 'init', seat: s.seat, seed: s.seed, decks: this.o.decks, cards: this.o.cards,
      opts: s.kind === 'neural' ? { kind: 'neural' as const, sims: s.sims ?? NEURAL_DEFAULT_SIMS } : (this.o.aiOpts ?? NORMAL_BOT_OPTS) }));
  }

  private start(): void {
    const W = (globalThis as { Worker?: new (url: string) => WorkerLike }).Worker;
    if (!this.o.workerUrl || typeof W !== 'function') { this.toMain(this.o.workerUrl ? 'no Worker API' : 'no worker URL'); return; }
    let w: WorkerLike;
    try { w = new W(this.o.workerUrl); } catch (e) { this.toMain('worker refused: ' + ((e as Error)?.message ?? e)); return; }
    this.mode = 'starting';
    this.worker = w;
    this.ready = new Promise<void>(res => {
      const timer = setTimeout(() => { if (this.worker === w && this.mode === 'starting') { w.terminate(); this.worker = null; this.toMain('worker did not start'); } res(); }, this.o.readyTimeoutMs ?? 10_000);
      w.onmessage = e => {
        const m = e.data;
        if (m.type === 'ready') { if (this.worker === w) this.mode = 'worker'; clearTimeout(timer); res(); return; }
        if (m.type === 'review') { const { type: _t, id: rid, ...part } = m; void _t; const f = this.reviews.get(rid); if (part.part === 'done') this.reviews.delete(rid); f?.(part as ReviewPart); return; }
        const id = (m as { id?: number }).id;
        if (id !== undefined) { const f = this.waiting.get(id); if (f) { this.waiting.delete(id); f(m); } }
      };
      w.onerror = () => {
        if (this.worker !== w) return;
        w.terminate(); this.worker = null;
        // fail whatever was asked; before 'ready' the worker never started: run on the main thread from now on
        for (const f of this.waiting.values()) f(null);
        this.waiting.clear();
        this.failReviews('the AI worker stopped');
        if (this.mode === 'starting') { clearTimeout(timer); this.toMain('worker failed to load'); res(); }
        else { this.mode = 'starting'; this.start(); }
      };
    });
    for (const m of this.inits()) w.postMessage(m);
  }

  private toMain(reason: string): void {
    this.fallbackReason = reason;
    if (!this.o.makeHost) { this.mode = 'off'; return; }
    this.mode = 'main';
    try { this.host = this.o.makeHost(); for (const m of this.inits()) drainNow(this.host.steps(m)); }
    catch (e) { this.host = null; this.mode = 'off'; this.fallbackReason += '; host failed: ' + (e as Error)?.message; }
  }

  /** The AI's action for `seat` from its view (null = no answer: play the rules bot's move). */
  async decide(seat: PlayerId, view: PlayerView, undone?: string[]): Promise<Action | null> {
    if (this.closed) return null;
    await this.ready;
    if (this.closed) return null;
    const t0 = performance.now();
    const st = this.o.seats.find(s => s.seat === seat);
    const neural = st?.kind === 'neural';
    const softMs = st?.softMs ?? (neural ? NEURAL_SOFT_MS : this.softMs), hardMs = st?.hardMs ?? (neural ? NEURAL_HARD_MS : this.hardMs);
    const msg: ToAi = { type: 'decide', id: this.nextId++, seat, view, undone, softMs, hardMs };
    // the first neural decision also loads the model
    const waitMs = hardMs + (neural && !this.decided.has(seat) ? NEURAL_LOAD_MS : 1000);
    let r: FromAi | null = null;
    if (this.mode === 'worker' && this.worker) r = await this.viaWorker(msg as Extract<ToAi, { type: 'decide' }>, waitMs);
    else if (this.mode === 'main' && this.host) r = await this.viaMain(msg);
    this.decided.add(seat);
    if (r && r.type === 'action') {
      this.timings.push(performance.now() - t0);
      this.lastStats.set(seat, r.stats);
      if (!r.action && r.stats.neural?.reason) this.lastError = r.stats.neural.reason;
      return r.action;
    }
    this.failures++;
    if (r && r.type === 'error') this.lastError = r.message;
    return null;
  }
  lastError = '';

  observe(seat: PlayerId, view: PlayerView, action: Action): void {
    const m: ToAi = { type: 'observe', seat, view, action };
    if (this.mode === 'worker' && this.worker) this.worker.postMessage(m);
    else if (this.mode === 'main' && this.host) { try { drainNow(this.host.steps(m)); } catch { /* ignore */ } }
    else if (this.mode === 'starting' && this.worker) this.worker.postMessage(m);
  }

  private failReviews(why: string): void {
    const subs = [...this.reviews.values()];
    this.reviews.clear();
    for (const f of subs) { f({ part: 'error', message: why }); f({ part: 'done', ms: 0 }); }
  }

  /** SITE-REVIEW: review a finished game in the worker (or, without one, on the main thread: the review awaits between
   *  its steps). `onPart` gets every part, the last one being 'done'. Returns a function that stops it. */
  review(input: ReviewInput, opts: ReviewOptions, onPart: (p: ReviewPart) => void): () => void {
    const id = this.nextId++;
    const msg: ReviewRequest = { type: 'review', id, input, cards: this.o.cards, opts };
    let stopped = false;
    const part = (p: ReviewPart) => { if (!stopped) onPart(p); };
    void this.ready.then(() => {
      if (stopped) return;
      if (this.closed) { part({ part: 'error', message: 'the AI was closed' }); part({ part: 'done', ms: 0 }); return; }
      if (this.mode === 'worker' && this.worker) {
        this.reviews.set(id, part);
        try { this.worker.postMessage(msg); } catch (e) { this.reviews.delete(id); part({ part: 'error', message: String(e) }); part({ part: 'done', ms: 0 }); }
      } else if (this.mode === 'main' && this.host?.review) {
        this.host.review(msg, r => { const { type: _t, id: _i, ...p } = r; void _t; void _i; part(p as ReviewPart); })
          .catch(e => { part({ part: 'error', message: (e as Error)?.message ?? String(e) }); part({ part: 'done', ms: 0 }); });
      } else { part({ part: 'error', message: 'no AI is running in this page' }); part({ part: 'done', ms: 0 }); }
    });
    return () => {
      if (stopped) return;
      stopped = true;
      this.reviews.delete(id);
      try { if (this.mode === 'worker' && this.worker) this.worker.postMessage({ type: 'reviewCancel', id }); else this.host?.cancelReview?.(id); } catch { /* ignore */ }
    };
  }

  private viaWorker(msg: Extract<ToAi, { type: 'decide' }>, waitMs = this.hardMs + 1000): Promise<FromAi | null> {
    const w = this.worker!;
    return new Promise(res => {
      const timer = setTimeout(() => {
        if (!this.waiting.has(msg.id)) return;
        this.waiting.delete(msg.id);
        this.lastError = `worker gave no answer within ${waitMs} ms`;
        // a worker stuck in a long search can't be interrupted: replace it (its turn line is lost, nothing else)
        if (this.worker === w) { w.terminate(); this.worker = null; this.failReviews('the AI worker was restarted'); this.mode = 'starting'; this.start(); }
        res(null);
      }, waitMs);
      this.waiting.set(msg.id, r => { clearTimeout(timer); res(r); });
      try { w.postMessage(msg); } catch (e) { clearTimeout(timer); this.waiting.delete(msg.id); this.lastError = String(e); res(null); }
    });
  }

  private async viaMain(msg: ToAi): Promise<FromAi | null> {
    const host = this.host!;
    if (host.isAsync?.(msg) && host.run) {
      try { return await host.run(msg); } catch (e) { return { type: 'error', message: (e as Error)?.message ?? String(e) }; }
    }
    const it = host.steps(msg);
    const slice = this.o.sliceMs ?? 12;
    for (;;) {
      const t = performance.now();
      let r: IteratorResult<void, FromAi | null>;
      try { do r = it.next(); while (!r.done && performance.now() - t < slice); }
      catch (e) { return { type: 'error', message: (e as Error)?.message ?? String(e) }; }
      if (r.done) return r.value;
      await new Promise(res => setTimeout(res, 0));
      if (this.closed) return null;
    }
  }

  close(): void {
    this.closed = true;
    for (const f of this.waiting.values()) f(null);
    this.waiting.clear();
    this.reviews.clear();
    this.worker?.terminate(); this.worker = null;
  }
}

function drainNow<T>(it: Generator<unknown, T>): T { for (;;) { const r = it.next(); if (r.done) return r.value; } }
