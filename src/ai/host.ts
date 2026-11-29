// BOT-UPGRADE: the search-AI worker protocol. The same AiHost runs inside the Web Worker (dist/ai-worker.js, built from
// src/ai/worker-entry.ts) and, when no worker can start, on the main thread in time slices (src/net/ai-client.ts).
//
// Messages to the AI (structured-clone friendly, no functions):
//   init    { seat, seed, decks, cards, opts? }   one per AI seat (bot-vs-bot hosts both seats in one worker)
//   decide  { id, seat, view, undone?, softMs?, hardMs? }
//           view = getView(state, seat) — the ONLY game state the AI receives; undone = the seat's own actions the
//           engine just rolled back (not in views). softMs: stop searching and answer with the best line so far;
//           hardMs: give up (error 'timeout', the caller plays the rules bot's move).
//   observe { seat, view, action }                 an answer the seat gave without the AI (trivial decisions)
//   reset   {}                                     forget every seat
// Replies: ready { protocol } (on load) · action { id, action, ms, stats } · error { id?, message }
import type { Action, CardDef, CardId, DeckList, PlayerId, PlayerView } from '../engine/types.ts';
import { ViewAI } from './view-ai.ts';
import type { SearchOptions } from './search.ts';

export const AI_PROTOCOL = 1;

export type ToAi =
  | { type: 'init'; seat: PlayerId; seed: number; decks: DeckList[]; cards: Record<CardId, CardDef>; opts?: SearchOptions }
  | { type: 'decide'; id: number; seat: PlayerId; view: PlayerView; undone?: string[]; softMs?: number; hardMs?: number }
  | { type: 'observe'; seat: PlayerId; view: PlayerView; action: Action }
  | { type: 'reset' };

export interface AiDecisionStats { nodes: number; searched: number; replayedUnits: number; flatUnits: number }
export type FromAi =
  | { type: 'ready'; protocol: number }
  | { type: 'action'; id: number; action: Action | null; ms: number; stats: AiDecisionStats }
  | { type: 'error'; id?: number; message: string };

export class AiTimeout extends Error {}

export class AiHost {
  private seats = new Map<PlayerId, ViewAI>();

  /** Handle one message to completion (the worker: one message at a time, synchronously). */
  handle(m: ToAi): FromAi | null {
    const it = this.steps(m);
    for (;;) { const r = it.next(); if (r.done) return r.value; }
  }

  /** Handle one message as a generator that yields between search expansions (main-thread time slicing). */
  *steps(m: ToAi): Generator<void, FromAi | null> {
    try {
      switch (m.type) {
        case 'init':
          this.seats.set(m.seat, new ViewAI(m.seat, { decks: m.decks, cards: m.cards }, { ...(m.opts ?? {}), seed: m.seed }));
          return null;
        case 'reset': this.seats.clear(); return null;
        case 'observe': this.seats.get(m.seat)?.observe(m.view, m.action); return null;
        case 'decide': {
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
