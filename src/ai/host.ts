// BOT-UPGRADE: the AI worker protocol. The same AiHost runs inside the Web Worker (dist/ai-worker.js, built from
// src/ai/worker-entry.ts) and, when no worker can start, on the main thread (src/net/ai-client.ts): the search AI in
// time slices, the neural bot as an async decision.
//
// Messages to the AI (structured-clone friendly, no functions):
//   init    { seat, seed, decks, cards, opts? }   one per AI seat (bot-vs-bot hosts both seats in one worker)
//           opts.kind: 'search' (default; the rest of opts are SearchOptions) or 'neural' (NEURAL-BOT: the trained
//           network, opts.sims simulations per sub-choice). The model loads once per host, on the first neural init.
//   decide  { id, seat, view, undone?, softMs?, hardMs? }
//           view = getView(state, seat) — the ONLY game state the AI receives; undone = the seat's own actions the
//           engine just rolled back (not in views). softMs: stop searching and answer with the best line so far;
//           hardMs: give up (error 'timeout', the caller plays the rules bot's move).
//   observe { seat, view, action }                 an answer the seat gave without the AI (trivial decisions)
//   reset   {}                                     forget every seat
//   review  { id, input, cards, opts? }            SITE-REVIEW: review a FINISHED game (src/ai/review): answered with a
//           stream of review { id, part: ... } replies ending in part 'done'. Not a seat's message: no AI seat ever reads it.
//   reviewCancel { id }                            stop that review after its current step
// Replies: ready { protocol } (on load) · action { id, action, ms, stats } · error { id?, message } · review { id, part, ... }
// A neural decide is async (onnxruntime): `run` handles any message to completion as a Promise; `steps` / `handle`
// stay synchronous for the search AI and answer a neural decide with an error.
import type { Action, CardDef, CardId, DeckList, PlayerId, PlayerView } from '../engine/types.ts';
import { ViewAI } from './view-ai.ts';
import type { SearchOptions } from './search.ts';
import type { Evaluator } from './selfplay/evaluator.ts';
import { NeuralAI, type NeuralStep } from './neural/neural-ai.ts';
import type { ModelMeta } from './neural/onnx-evaluator.ts';
import { runReview } from './review/index.ts';
import type { ReviewCancel, ReviewReply, ReviewRequest } from './review/types.ts';

export const AI_PROTOCOL = 2;

export interface AiInitOpts extends SearchOptions {
  /** NEURAL-BOT: which AI plays this seat (default 'search') */
  kind?: 'search' | 'neural';
  /** neural: simulations per sub-choice (0 = the network's policy alone) */
  sims?: number;
}

export type ToAi =
  | { type: 'init'; seat: PlayerId; seed: number; decks: DeckList[]; cards: Record<CardId, CardDef>; opts?: AiInitOpts }
  | { type: 'decide'; id: number; seat: PlayerId; view: PlayerView; undone?: string[]; softMs?: number; hardMs?: number }
  | { type: 'observe'; seat: PlayerId; view: PlayerView; action: Action }
  | { type: 'reset' }
  | ReviewRequest | ReviewCancel;

/** NEURAL-BOT: what the network thought (steps: one per sub-choice of the decision). */
export interface NeuralDecisionInfo { step: number | null; winProb: number | null; sims: number; evals: number; mode: 'search' | 'policy'; steps: NeuralStep[]; reason?: string; listed?: boolean }
export interface AiDecisionStats { nodes: number; searched: number; replayedUnits: number; flatUnits: number; neural?: NeuralDecisionInfo }
export type FromAi =
  | { type: 'ready'; protocol: number }
  | { type: 'action'; id: number; action: Action | null; ms: number; stats: AiDecisionStats }
  | { type: 'error'; id?: number; message: string }
  | ReviewReply;

export class AiTimeout extends Error {}

/** NEURAL-BOT: loads the network once per host (the worker: onnxruntime-web; tests and benches: onnxruntime-node). */
export type NeuralLoader = () => Promise<{ evaluator: Evaluator; meta: ModelMeta | null }>;

export class AiHost {
  private seats = new Map<PlayerId, ViewAI>();
  private nets = new Map<PlayerId, NeuralAI>();
  private model: Promise<{ evaluator: Evaluator; meta: ModelMeta | null }> | null = null;
  private modelError = '';
  constructor(private loadNet: NeuralLoader | null = null) {}

  /** the model (loaded on first use; a failed load is kept: every neural decision then answers null) */
  private net() {
    if (!this.model) {
      if (!this.loadNet) this.model = Promise.reject(new Error('this build has no network loader'));
      else this.model = this.loadNet();
      this.model.catch(e => { this.modelError = (e as Error)?.message ?? String(e); });
    }
    return this.model;
  }
  /** NEURAL-BOT: the model's metadata once loaded (null before / without one) */
  modelMeta: ModelMeta | null = null;
  /** an Evaluator that starts the model load on first init and waits for it on first use */
  private lazyEvaluator(): Evaluator {
    const load = this.net();
    load.then(m => { this.modelMeta = m.meta; }, () => { /* reported on decide */ });
    let n = 0;
    return {
      get count() { return n; },
      evaluate: async (req, slot) => { const m = await load; const r = await m.evaluator.evaluate(req, slot); n++; return r; },
    };
  }

  // ---- SITE-REVIEW: the review of a finished game. It shares the loaded network and nothing else: the seats' AIs
  // (this.seats, this.nets) are never touched, and no review message reaches them.
  private reviewsStopped = new Set<number>();
  cancelReview(id: number): void { this.reviewsStopped.add(id); }
  /** Review one finished game, posting the parts as they are ready (always ends with part 'done'). */
  async review(m: ReviewRequest, post: (r: ReviewReply) => void): Promise<void> {
    let ev: Evaluator | null = null;
    let why = '';
    if (this.loadNet) { try { ev = (await this.net()).evaluator; } catch (e) { why = this.modelError || ((e as Error)?.message ?? String(e)); } }
    if (!ev && why) post({ type: 'review', id: m.id, part: 'error', message: 'the trained net is not available (' + why + '): the review has no policy or search numbers' });
    await runReview(m.input, m.cards, ev, p => post({ type: 'review', id: m.id, ...p }), m.opts ?? {}, () => this.reviewsStopped.has(m.id));
    this.reviewsStopped.delete(m.id);
  }

  /** Does this message need `run` (an async neural decision)? */
  isAsync(m: ToAi): boolean { return m.type === 'decide' && this.nets.has(m.seat); }

  /** Handle one message to completion (the worker: one message at a time, synchronously; search seats only). */
  handle(m: ToAi): FromAi | null {
    const it = this.steps(m);
    for (;;) { const r = it.next(); if (r.done) return r.value; }
  }

  /** Any message, to completion: neural decisions are awaited, everything else runs synchronously. */
  async run(m: ToAi): Promise<FromAi | null> {
    if (m.type === 'decide' && this.nets.has(m.seat)) return this.neuralDecide(m);
    return this.handle(m);
  }

  private async neuralDecide(m: Extract<ToAi, { type: 'decide' }>): Promise<FromAi> {
    const t0 = performance.now();
    const ai = this.nets.get(m.seat)!;
    try {
      await this.net();
      const t1 = performance.now();   // the deadlines start once the model is loaded (the first decision waits for it)
      const r = await ai.choose({ view: m.view, undone: m.undone, softAt: m.softMs ? t1 + m.softMs : undefined, hardAt: m.hardMs ? t1 + m.hardMs : undefined });
      const neural: NeuralDecisionInfo = { step: this.modelMeta?.step ?? null, winProb: r.winProb, sims: ai.sims, evals: r.evals, mode: r.mode, steps: r.steps, ...(r.reason ? { reason: r.reason } : {}), ...(r.listed !== undefined ? { listed: r.listed } : {}) };
      return { type: 'action', id: m.id, action: r.action, ms: performance.now() - t0,
        stats: { nodes: r.evals, searched: r.steps.filter(s => s.sims > 0).length, replayedUnits: ai.stats.replayedUnits, flatUnits: ai.stats.flatUnits, neural } };
    } catch (e) {
      return { type: 'error', id: m.id, message: 'neural bot: ' + (this.modelError || ((e as Error)?.message ?? String(e))) };
    }
  }

  /** Handle one message as a generator that yields between search expansions (main-thread time slicing). */
  *steps(m: ToAi): Generator<void, FromAi | null> {
    try {
      switch (m.type) {
        case 'init':
          if (m.opts?.kind === 'neural') {
            this.seats.delete(m.seat);
            this.nets.set(m.seat, new NeuralAI(m.seat, { decks: m.decks, cards: m.cards }, this.lazyEvaluator(), { sims: m.opts.sims ?? 32, seed: m.seed }));
          } else {
            this.nets.delete(m.seat);
            const { kind: _k, sims: _s, ...so } = m.opts ?? {};
            this.seats.set(m.seat, new ViewAI(m.seat, { decks: m.decks, cards: m.cards }, { ...so, seed: m.seed }));
          }
          return null;
        case 'reset': this.seats.clear(); this.nets.clear(); return null;
        case 'observe': {
          this.seats.get(m.seat)?.observe(m.view, m.action);
          this.nets.get(m.seat)?.observe(m.view, m.action);
          return null;
        }
        case 'decide': {
          if (this.nets.has(m.seat)) return { type: 'error', id: m.id, message: 'neural decisions are async: use AiHost.run' };
          const ai = this.seats.get(m.seat);
          if (!ai) return { type: 'error', id: m.id, message: `no AI for seat ${m.seat}` };
          const t0 = performance.now();
          const n0 = ai.ai.stats.nodes, s0 = ai.ai.stats.searched;
          const it = ai.chooseSteps({ view: m.view, undone: m.undone, deadline: m.softMs ? t0 + m.softMs : undefined });
          let action: Action | null;
          for (;;) {
            const r = it.next();
            if (r.done) { action = r.value; break; }
            if (m.hardMs && performance.now() - t0 > m.hardMs) throw new AiTimeout(`search exceeded ${m.hardMs} ms`);
            yield;
          }
          return { type: 'action', id: m.id, action, ms: performance.now() - t0,
            stats: { nodes: ai.ai.stats.nodes - n0, searched: ai.ai.stats.searched - s0, replayedUnits: ai.unitStats.replayed, flatUnits: ai.unitStats.flat } };
        }
      }
      return null;
    } catch (e) {
      return { type: 'error', id: m.type === 'decide' ? m.id : undefined, message: (e as Error)?.message ?? String(e) };
    }
  }
}
