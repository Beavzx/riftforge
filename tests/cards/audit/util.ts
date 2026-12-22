// Helpers for the engine audit of the training-pool cards (docs/engine-audit-2026-12.md).
// Built on the batch B3 test helpers: a real-card game at player 0's main phase, mana(), play(), run() ...
import { applyAction } from '../../../src/engine/game.ts';
import { getLegalActions } from '../../../src/engine/game.ts';
import type { Action, GameEvent, GameState, ObjId, PlayerId } from '../../../src/engine/types.ts';
import { noRunes, mana, runes, RUNE } from '../B3/util.ts';
import { moveToZone } from '../../../src/engine/state.ts';
import { touch } from '../../../src/engine/testkit.ts';

export * from '../B3/util.ts';
export { playCostOf } from '../../../src/engine/testkit.ts';

/** Exactly these ready runes for p (the ones already in play are exhausted): `energy` Fury runes plus one per listed domain.
 *  Exhausted runes can still be recycled for power: for a test about power use runesOf. */
export function exactMana(g: GameState, p: PlayerId, energy: number, ...domains: (keyof typeof RUNE)[]): void {
  noRunes(g, p);
  mana(g, p, energy, ...domains);
}

/** p's runes in play become exactly these (by domain, all ready); the runes that were in play go back to the rune deck. */
export function runesOf(g: GameState, p: PlayerId, ...domains: (keyof typeof RUNE)[]): void {
  for (const r of [...g.players[p].runesInPlay]) moveToZone(g, r, 'runeDeck');
  for (const d of domains) runes(g, p, 1, RUNE[d]);
  touch(g);
}

/** Apply an action and return state + events. */
export function step(g: GameState, a: Action): { g: GameState; events: GameEvent[]; rolledBack: string | null } {
  const r = applyAction(g, a);
  return { g: r.state, events: r.events, rolledBack: r.events[0]?.type === 'rollback' ? String(r.events[0].reason) : null };
}

/** The listed playCard actions of a card (one per destination for permanents). */
export function listedPlays(g: GameState, p: PlayerId, obj: ObjId): Extract<Action, { type: 'playCard' }>[] {
  return getLegalActions(g, p).filter(a => a.type === 'playCard' && a.obj === obj) as Extract<Action, { type: 'playCard' }>[];
}

/** Ready runes of p. */
export function readyRunes(g: GameState, p: PlayerId): number {
  return g.players[p].runesInPlay.filter(r => !g.objects[r].exhausted).length;
}

/**
 * Walk every in-step answer of a listed top-level action (depth-first) and report whether some sequence completes it without the
 * engine rolling the play back, and every dead end met on the way (CLAUDE.md "Rollbacks"). Stops after `budget` applyAction calls.
 */
export function walkAction(g0: GameState, a: Action, budget = 300): { completes: boolean; immediate: string | null; deadEnds: string[]; nodes: number } {
  const out = { completes: false, immediate: null as string | null, deadEnds: [] as string[], nodes: 1 };
  const first = applyAction(g0, a);
  if (first.events[0]?.type === 'rollback') { out.immediate = String(first.events[0].reason); return out; }
  const rec = (g: GameState): void => {
    if (!g.pending?.inStep || g.winner !== null) { out.completes = true; return; }
    // a decision of the other player, or one asked after the play finalized (its chain item exists), ends the walk
    if (g.pending.player !== a.player) { out.completes = true; return; }
    for (const x of getLegalActions(g, g.pending.player)) {
      if (x.type === 'cancel') continue;
      if (out.nodes++ >= budget) return;
      const r = applyAction(g, x);
      if (r.events[0]?.type === 'rollback') { out.deadEnds.push(`${g.pending.kind} "${g.pending.prompt}" -> ${String(r.events[0].reason)}`); continue; }
      rec(r.state);
    }
  };
  rec(first.state);
  return out;
}
