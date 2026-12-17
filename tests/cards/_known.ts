// Shared scenarios for the seen-card memory tests (src/engine/known.ts): tests/cards/known-cards.test.ts (the record),
// tests/ai/known.test.ts (determiniser), tests/ai/encode/known.test.ts (the kn:* columns). Not a test file.
import assert from 'node:assert/strict';
import { S0, put, move, setRunes, P0, P1, BF_A, BF_B, act, setBattlefieldCard, zone } from '../conformance/harness.ts';
import { startKnownTracking } from '../../src/engine/known.ts';
import { newObject } from '../../src/engine/state.ts';
import { burnOut } from '../../src/engine/actions.ts';
import { card, spell } from '../../src/cards/dsl.ts';
import type { CardDef, GameState, ObjId, PlayerId } from '../../src/engine/types.ts';

export const passIfWindow = (g: GameState) => (g.pending && (g.pending.kind === 'chainResponse' || g.pending.kind === 'showdownAction') && !g.pending.inStep)
  ? act(g, { type: 'pass', player: g.pending.player }) : g;
export const choose = (g: GameState, ...ids: string[]) => act(g, { type: 'choose', player: g.pending!.player, optionIds: ids });
export const until = (g: GameState, kind: string) => { for (let i = 0; i < 30 && g.pending && g.pending.kind !== kind; i++) g = passIfWindow(g); return g; };
/** pass every open window until `p` has a main action */
export function toMain(g: GameState, p: PlayerId): GameState {
  for (let i = 0; i < 60 && g.pending && !(g.pending.kind === 'mainAction' && g.pending.player === p); i++) {
    const d = g.pending;
    if (d.kind === 'mainAction') g = act(g, { type: 'endTurn', player: d.player });
    else if (d.kind === 'chainResponse' || d.kind === 'showdownAction') g = act(g, { type: 'pass', player: d.player });
    else g = choose(g, ...(d.options?.length && (d.min ?? 0) > 0 ? [d.options[0].id] : []));
  }
  return g;
}

export interface K { id: ObjId; card: string | null; zone: string; grp: number; pos: number }
/** what `v` is recorded to know: card names, zone instance, group, deck index (-1 outside decks) */
export function known(g: GameState, v: PlayerId): K[] {
  return Object.entries(g.ex.known![v]).map(([id, [c, z, grp]]) => ({
    id, card: c === null ? null : g.cards[c]?.name ?? c, zone: z, grp,
    pos: z.startsWith('mainDeck:') ? g.players[Number(z.split(':')[1])].mainDeck.indexOf(id) : -1,
  }));
}
export const deckLen = (g: GameState, p: PlayerId) => g.players[p].mainDeck.length;

// test-only scripted spells (ids kt-*): reveal the top card of your deck and leave it there; draw 1; burn out; recycle
// your top two cards (unseen by anyone, together: CR 416.4 puts them at the bottom in a random order)
function addSpell(g: GameState, id: string, name: string): void {
  const d: CardDef = { id, name, type: 'Spell', supertypes: [], tags: [], domains: ['Fury'], energy: 0, power: 0, might: null, keywords: [], text: '', set: 'test', rarity: 'Common' } as CardDef;
  g.cards = { ...g.cards, [id]: d };
}
card('kt-peek', '', [spell(ctx => { ctx.revealTop(1); })]);
card('kt-draw', '', [spell(ctx => { ctx.draw(1); })]);
card('kt-burn', '', [spell(ctx => { burnOut(ctx.g, ctx.controller); })]);
card('kt-recycle2', '', [spell(ctx => { ctx.recycle(ctx.g.players[ctx.controller].mainDeck.slice(0, 2)); })]);
export function castScripted(g: GameState, p: PlayerId, id: 'kt-peek' | 'kt-draw' | 'kt-burn' | 'kt-recycle2', name: string): GameState {
  addSpell(g, id, name);
  const o = newObject(g, id, p, 'hand'); g.players[p].hand.push(o.id); g.timestamp++;
  g = act(g, { type: 'playCard', player: p, obj: o.id });
  return until(g, 'mainAction');
}

export function tracked(o: Parameters<typeof S0>[0] = {}): GameState { const g = S0(o); startKnownTracking(g); return g; }

/** P0 conquers The Candlelit Sanctum, recycles nothing and puts `first` on top of `second`. */
export function sanctumKeepBoth(first = 'V(1)', second = 'V(2)'): { g: GameState; first: ObjId; second: ObjId } {
  let g = tracked();
  setBattlefieldCard(g, BF_B, 'ogn-291-298');
  const a = put(g, P0, first, 'deckTop'), b = put(g, P0, second, 'deckTop');
  g = move(g, P0, [put(g, P0, 'V(3)', 'base')], BF_B);
  g = until(g, 'chooseCards'); assert.match(g.pending!.prompt, /Recycle/);
  g = choose(g);
  g = until(g, 'chooseCards'); assert.match(g.pending!.prompt, /on top/);
  g = choose(g, a);
  g = until(g, 'mainAction');
  assert.deepEqual(g.players[0].mainDeck.slice(0, 2), [a, b]);
  return { g, first: a, second: b };
}

/** P0 Rebukes P1's `unit` at BF_A back to P1's hand. */
export function rebuked(unit = 'V(4)'): { g: GameState; u: ObjId } {
  let g = tracked();
  setRunes(g, P0, 4, 'chaos');
  const u = put(g, P1, unit, BF_A);
  const rb = put(g, P0, 'Rebuke', 'hand');
  g = act(g, { type: 'playCard', player: P0, obj: rb });
  if (g.pending?.kind === 'chooseTargets') g = choose(g, u);   // (the only legal target is chosen automatically)
  g = until(g, 'mainAction');
  assert.equal(zone(g, u), 'hand');
  return { g, u };
}
