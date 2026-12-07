// Rek'Sai list interactions Jonathon asked about (2026-12-01): both work; these tests keep them working.
// 1. Undertitan revealed by Void Burrower: its "As I'm revealed, [Add] [2]" is in the pool before the banish-and-play
//    choice, so it can pay for Undertitan itself.
// 2. The Candlelit Sanctum + Void Burrower on the same conquer: the player orders the two triggers, so Sanctum can
//    resolve first (look / recycle / reorder the top two) and Void Burrower then reveals the cards it set up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { S0, put, move, setRunes, P0, BF_B, zone, act, setBattlefieldCard } from '../../conformance/harness.ts';
import { setLegend } from '../../riftjudge/r11701.helpers.ts';
import type { GameState } from '../../../src/engine/types.ts';

const passIfWindow = (g: GameState) => (g.pending && (g.pending.kind === 'chainResponse' || g.pending.kind === 'showdownAction') && !g.pending.inStep)
  ? act(g, { type: 'pass', player: g.pending.player }) : g;
const choose = (g: GameState, ...ids: string[]) => act(g, { type: 'choose', player: g.pending!.player, optionIds: ids });
const until = (g: GameState, kind: string) => { for (let i = 0; i < 20 && g.pending && g.pending.kind !== kind; i++) g = passIfWindow(g); return g; };

test("Void Burrower reveals Undertitan: Undertitan's [Add] [2] is in the pool before the choice and pays for Undertitan", () => {
  let g = S0();
  setLegend(g, P0, 'Void Burrower');
  setRunes(g, P0, 5, 'order');                       // 5 runes alone can't pay Undertitan (6 Energy and a power)
  put(g, P0, 'V(1)', 'deckTop');
  const ut = put(g, P0, 'Undertitan', 'deckTop');
  g = move(g, P0, [put(g, P0, 'V(2)', 'base')], BF_B);
  g = until(g, 'optional'); assert.match(g.pending!.prompt, /Void Burrower/); g = choose(g, 'yes');
  g = until(g, 'chooseCards');
  assert.equal(g.players[0].pool.energy, 2, 'revealed: Undertitan adds 2 before the choice');
  assert.ok(g.pending!.options!.some(o => o.id === ut), 'Undertitan is offered');
  g = choose(g, ut);
  if (g.pending?.kind === 'chooseDestination') g = choose(g, 'base');
  assert.equal(zone(g, ut), 'base', 'Undertitan was played');
});

test('The Candlelit Sanctum + Void Burrower on one conquer: the player orders the triggers; Sanctum first sets up the reveal', () => {
  let g = S0();
  const legend = setLegend(g, P0, 'Void Burrower');
  setBattlefieldCard(g, BF_B, 'ogn-291-298');
  setRunes(g, P0, 6, 'fury');
  const low = put(g, P0, 'V(1)', 'deckTop'), high = put(g, P0, 'V(2)', 'deckTop');   // top: V(2), then V(1)
  g = move(g, P0, [put(g, P0, 'V(2)', 'base')], BF_B);
  g = until(g, 'orderTriggers');
  const opts = g.pending!.options!;
  const vb = opts.find(o => (o.objIds ?? []).includes(legend)), sanctum = opts.find(o => o !== vb);
  assert.ok(vb && sanctum, 'both triggers are offered, Void Burrower pointing at the legend');
  assert.ok((sanctum!.objIds ?? []).includes(g.battlefields[BF_B].objId), 'the Sanctum option points at the battlefield');
  g = choose(g, vb!.id);                              // Void Burrower goes on the chain first, so it resolves last
  g = until(g, 'optional'); g = choose(g, 'yes');     // its "may exhaust" is decided as it goes on the chain (CR 383.3)
  g = until(g, 'chooseCards');
  assert.match(g.pending!.prompt, /Recycle/, 'Sanctum resolves first');
  g = choose(g, high);                                // recycle V(2): V(1) stays on top
  g = until(g, 'chooseCards');
  assert.match(g.pending!.prompt, /banish one and play it/, 'then Void Burrower reveals');
  assert.ok(g.pending!.options!.some(o => o.id === low), 'it reveals the card Sanctum left on top');
  assert.ok(!g.pending!.options!.some(o => o.id === high), 'not the recycled one');
});
