// BOT-UPGRADE: the search AI as a fair opponent. ViewAI decides from ONE seat's view (getView(state, seat): what that
// player may see, including their own legal actions) plus public game info (decklists, card definitions; src/ai/view.ts),
// never from the real state: no hidden hands, no deck order, no seed.
//
// Each decision rebuilds a plausible engine state from the view and runs SearchAI on it; the rebuild (including the
// replay unit for in-step decisions, from this seat's own quiet state + answers) is shared with the neural bot:
// src/ai/view-rebuild.ts. Without a unit, the in-step answer is the best-ranked candidate without lookahead
// (SearchAI, `!g.ex.unit`).
import type { Action, PlayerId, PlayerView } from '../engine/types.ts';
import { SearchAI, drain, type SearchOptions } from './search.ts';
import type { PublicInfo } from './view.ts';
import { ViewRebuilder, type ViewDecision } from './view-rebuild.ts';

export type { ViewDecision } from './view-rebuild.ts';

export class ViewAI {
  readonly ai: SearchAI;
  private rb: ViewRebuilder;
  /** diagnostics: in-step decisions answered with a rebuilt replay unit / without one */
  get unitStats() { return this.rb.unitStats; }
  constructor(readonly seat: PlayerId, readonly info: PublicInfo, opts: SearchOptions = {}) {
    this.ai = new SearchAI(opts);
    this.rb = new ViewRebuilder(seat, info, opts.seed ?? 1);
  }

  choose(d: ViewDecision): Action | null { return drain(this.chooseSteps(d)); }

  *chooseSteps(d: ViewDecision): Generator<void, Action | null> {
    const { view } = d;
    if (!this.rb.ours(view)) return null;
    const g = this.rb.rebuild(d);
    const a = yield* this.ai.chooseSteps(g, view.you, d.deadline);
    if (a) this.rb.note(view, g, a);
    return a;
  }

  /** Record an answer this seat gave without asking the AI (trivial decisions), so the replay history stays whole. */
  observe(view: PlayerView, action: Action): void { this.rb.observe(view, action); }
}
