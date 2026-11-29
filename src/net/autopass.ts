// AUTO-PASS: sessions pass for a human seat when it holds priority on the chain / focus in a showdown and has nothing it could
// do but pass (engine/autopass.ts hasMeaningfulAction; resource-only Add abilities don't count). The pass is applied after a
// random delay so its timing tells the opponent little; the player sees "Auto-passed — no legal plays". Per player:
// "Auto-pass when I have no legal plays" (default) or "Stop at every window". Never the main phase, never an in-step choice.
import type { Action, GameState, PlayerId } from '../engine/types';
import * as Eng from '../ui/engine';

/** Delay before an auto-pass is applied, uniform in [min, max] ms (docs/auto-decisions.md AP-L1: timing mitigation). */
export const AUTO_PASS_DELAY: [number, number] = [600, 1500];
export const AUTO_PASS_DISABLED = true;
export const AUTO_PASS_TEXT = 'Auto-passed — no legal plays';

/** The seat's decision is a pass window in which it has nothing meaningful to do (errors count as "has something"). */
export function autoPassDue(state: GameState, p: PlayerId): boolean {
  // DISABLED 2026-11-26 at the user's request: auto-passing tells the opponent you hold no playable response (hidden-info
  // leak). The engine's hasMeaningfulAction stays available (AI/gym); sessions never auto-pass.
  if (AUTO_PASS_DISABLED) return false;
  try { return Eng.isPassWindow(state, p) && !Eng.hasMeaningfulAction(state, p); } catch { return false; }
}

export interface AutoPasserOpts {
  /** per seat: does this (human) seat want auto-pass? */
  enabled: (p: PlayerId) => boolean;
  state: () => GameState;
  /** apply the pass (the session's own apply path); return false if it was refused */
  apply: (a: Action) => boolean;
  delay?: [number, number];
  rand?: () => number;
}

/** One per session. Call update() after every state change, before views go out. */
export class AutoPasser {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private key = '';
  private seat: PlayerId | null = null;
  /** the seat whose last decision was auto-passed and the state version right after it (for the "Auto-passed" notice) */
  last: { player: PlayerId; actionCount: number } | null = null;
  constructor(private o: AutoPasserOpts) {}

  /** Schedules (or keeps) an auto-pass for the decision now pending. Returns the seat that will be auto-passed, or null. */
  update(): PlayerId | null {
    const g = this.o.state();
    const d = g.pending;
    const key = d && g.winner === null ? `${g.actionCount}|${d.kind}|${d.player}|${d.inStep ? 1 : 0}` : '';
    if (key === this.key) return this.seat;
    this.cancel();
    this.key = key;
    if (!d || !key || !this.o.enabled(d.player) || !autoPassDue(g, d.player)) return null;
    const p = d.player;
    this.seat = p;
    const [lo, hi] = this.o.delay ?? AUTO_PASS_DELAY;
    const ms = lo + Math.floor((this.o.rand ?? Math.random)() * Math.max(0, hi - lo));
    this.timer = setTimeout(() => {
      this.timer = null;
      const now = this.o.state();
      // only if nothing happened meanwhile (the player passed by hand, conceded, the game ended)
      if (now.actionCount !== g.actionCount || now.pending?.player !== p || this.seat !== p) return;
      this.seat = null; this.key = '';
      // set first: apply() re-renders synchronously, and that view must already say "auto-passed"
      this.last = { player: p, actionCount: now.actionCount + 1 };
      if (!this.o.apply({ type: 'pass', player: p })) this.last = null;
    }, ms);
    return p;
  }
  /** Is an auto-pass scheduled for this seat right now? (its prompt is not shown meanwhile) */
  pendingFor(p: PlayerId): boolean { return this.seat === p && this.key !== '' && this.o.state().pending?.player === p; }
  /** Was this seat's last decision auto-passed, and is that still the latest state? */
  justPassed(p: PlayerId): boolean { const l = this.last; return !!l && l.player === p && l.actionCount === this.o.state().actionCount; }
  cancel() { if (this.timer) clearTimeout(this.timer); this.timer = null; this.seat = null; }
  close() { this.cancel(); this.key = ''; }
}
