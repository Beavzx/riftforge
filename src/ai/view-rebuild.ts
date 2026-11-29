// BOT-UPGRADE / NEURAL-BOT: one seat's searchable engine state, rebuilt from that seat's view only (shared by ViewAI,
// the search AI, and NeuralAI, the trained network).
//
// Each decision rebuilds a plausible engine state from the view (stateFromView). In-step decisions (targets, modes,
// payments, ... in the middle of a play) are simulated by the engine through a replay unit (the last quiet state + the
// answers since), which a view doesn't carry. The rebuilder recreates it from its OWN history: the state it rebuilt at
// its last quiet decision + its own answers since (only when no one else acted in between — checked with the view's
// action count — and the replay reaches the same decision, signature and legal actions). Otherwise the in-step state
// has no unit (`!g.ex.unit`) and the caller must answer without lookahead.
import type { Action, GameState, PlayerId, PlayerView } from '../engine/types.ts';
import { applyAction, getLegalActions } from '../engine/index.ts';
import { makeRng } from '../engine/rng.ts';
import { stateFromView, type PublicInfo } from './view.ts';
import { decisionSig, stateSig } from './core/hash.ts';

/** The view's legal actions as a key (cancel / concede left out). */
export const legalKey = (xs: Action[]) => xs.filter(a => a.type !== 'cancel' && a.type !== 'concede').map(a => JSON.stringify(a)).sort().join('\n');
/** Is `a` one of the view's legal actions (same JSON key as legalKey; cancel / concede never count)? */
export const isListedAction = (view: PlayerView, a: Action): boolean =>
  a.type !== 'cancel' && a.type !== 'concede' && view.legal.some(x => JSON.stringify(x) === JSON.stringify(a));

export interface ViewDecision {
  view: PlayerView;
  /** the seat's own actions the engine just undid (state.ex.memo.__rolledBack filtered to this seat): not in views */
  undone?: string[];
  /** stop searching at this performance.now() time and answer with the best found so far */
  deadline?: number;
}

export class ViewRebuilder {
  private rng: () => number;
  /** the rebuilt state at our last quiet decision, its action count, and our answers since */
  private quiet: { g: GameState; count: number; own: Action[] } | null = null;
  /** diagnostics: in-step decisions answered with a rebuilt replay unit / without one */
  readonly unitStats = { replayed: 0, flat: 0 };
  constructor(readonly seat: PlayerId, readonly info: PublicInfo, seed: number) {
    this.rng = makeRng(seed * 7919 + 17);
  }

  /** Is this view a decision for our seat? */
  ours(view: PlayerView): boolean {
    const pend = view.pending;
    return view.you === this.seat && !!pend && pend.player === this.seat && view.state.winner === null;
  }

  /** Record an answer this seat gave without asking the AI (trivial decisions), so the replay history stays whole. */
  observe(view: PlayerView, action: Action): void {
    if (view.you !== this.seat || !view.pending || view.pending.player !== this.seat) return;
    if (view.pending.inStep) { this.note(view, null, action); return; }
    this.note(view, stateFromView(view, this.info, this.rng), action);
  }

  /** Record our answer `a` to the decision of `view`, given in the state `g` that `rebuild` returned for it. */
  note(view: PlayerView, g: GameState | null, a: Action): void {
    const count = view.state.actionCount;
    if (!view.pending!.inStep) { this.quiet = g ? { g, count, own: [a] } : null; return; }
    if (this.quiet && this.quiet.count + this.quiet.own.length === count) this.quiet.own.push(a);
    else this.quiet = null;
  }

  rebuild(d: ViewDecision): GameState {
    const { view } = d;
    const p = view.you;
    const flat = stateFromView(view, this.info, this.rng);
    if (d.undone?.length) (flat.ex.memo ??= {}).__rolledBack = d.undone.slice();
    if (!view.pending!.inStep) return flat;
    const q = this.quiet;
    if (q && q.count + q.own.length === view.state.actionCount) {
      try {
        let x = q.g;
        for (const a of q.own) x = applyAction(x, a).state;
        if (x.ex.unit && x.pending && x.pending.player === p && decisionSig(x.pending) === decisionSig(view.pending!) &&
            stateSig(x, p) === stateSig(flat, p) && legalKey(getLegalActions(x, p)) === legalKey(view.legal)) {
          this.unitStats.replayed++;
          if (d.undone?.length) (x.ex.memo ??= {}).__rolledBack = d.undone.slice();
          return x;
        }
      } catch { /* fall through: no unit */ }
    }
    this.unitStats.flat++;
    return flat;
  }
}
