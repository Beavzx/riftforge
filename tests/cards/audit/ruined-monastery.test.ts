// Engine audit 2026-12 (docs/engine-audit-2026-12.md): Ruined Monastery, "When you conquer here, you may discard 1 and channel 1
// rune exhausted." The discard is an instruction, not a cost ("and", not "to": CR 204.3), so with an empty hand it is negated and
// the rune is still channelled (CR 423.4, 359.3.e.14.b). The engine used to channel only after a discard and never asked with an
// empty hand.
import { test } from 'node:test';
import { assert, game, setBf, moveIn, resolveAll, yes, no, choose, expectPending } from '../B8/b8-util.ts';
import * as A from './util.ts';
import { moveToZone } from '../../../src/engine/state.ts';
import { touch } from '../../../src/engine/testkit.ts';
import type { GameState, PlayerId } from '../../../src/engine/types.ts';

const MONASTERY = 'rad-166-167';
const emptyHand = (g: GameState, p: PlayerId) => { for (const c of [...g.players[p].hand]) moveToZone(g, c, 'trash'); touch(g); };
const runesInPlay = (g: GameState, p: PlayerId) => g.players[p].runesInPlay.length;

test('Ruined Monastery with an empty hand: the conqueror may still channel 1 rune exhausted (nothing to discard)', () => {
  let g = game();
  setBf(g, 1, MONASTERY);
  emptyHand(g, 0);
  const n = runesInPlay(g, 0);
  g = moveIn(g, 0, 1).g;
  expectPending(g, 'optional', /discard 1 and channel/i);
  g = resolveAll(yes(g));
  assert.equal(g.pending!.kind, 'mainAction', 'no discard is asked with an empty hand');
  assert.equal(runesInPlay(g, 0), n + 1, 'one rune channelled');
  assert.equal(g.objects[g.players[0].runesInPlay.at(-1)!].exhausted, true, 'exhausted');
  assert.equal(g.players[0].hand.length, 0);
});

test('Ruined Monastery with cards in hand: yes discards 1 and channels; no does neither', () => {
  for (const ans of ['yes', 'no'] as const) {
    let g = game();
    setBf(g, 1, MONASTERY);
    const n = runesInPlay(g, 0), h = g.players[0].hand.length;
    assert.ok(h > 0);
    g = moveIn(g, 0, 1).g;
    expectPending(g, 'optional', /discard 1 and channel/i);
    g = ans === 'yes' ? yes(g) : no(g);
    if (ans === 'yes') { g = resolveAll(g); expectPending(g, 'chooseCards', /Discard/); g = resolveAll(choose(g, g.pending!.options![0].id)); }
    assert.equal(runesInPlay(g, 0), n + (ans === 'yes' ? 1 : 0));
    assert.equal(g.players[0].hand.length, h - (ans === 'yes' ? 1 : 0));
  }
});

test('Ruined Monastery with an empty hand and an empty rune deck: nothing to do, not asked', () => {
  let g = game();
  setBf(g, 1, MONASTERY);
  emptyHand(g, 0);
  for (const r of [...g.players[0].runeDeck]) moveToZone(g, r, 'banishment');
  touch(g);
  g = moveIn(g, 0, 1).g;
  assert.equal(g.pending!.kind, 'mainAction');
});

// The Rek'Sai list's turn in one test: conquer Ruined Monastery with an empty hand; the Monastery channels, Void Burrower reveals
// and plays a unit (to base or to the battlefield just conquered), and Rek'Sai, Breacher gives that unit Accelerate.
test("Rek'Sai list: conquering Ruined Monastery with an empty hand channels a rune, then Void Burrower's unit can Accelerate", () => {
  const BURROWER = 'sfd-187-221', REKSAI = 'sfd-029-221', HOPEFUL = 'ogn-012-298';
  let g = A.game();
  A.setLegend(g, 0, BURROWER);
  A.setBattlefield(g, 0, MONASTERY);
  const rek = A.put(g, 0, REKSAI, 'base');
  emptyHand(g, 0);
  const top = g.players[0].mainDeck[0];
  g.objects[top].cardId = HOPEFUL; touch(g);               // Noxus Hopeful on top of the deck: [4], Fury
  A.exactMana(g, 0, 6, 'Fury');
  g = A.move(g, 0, [rek], 0);
  const asked: string[] = [];
  for (let i = 0; i < 30 && g.pending && g.pending.kind !== 'mainAction'; i++) {
    const d = g.pending;
    if (!d.inStep) { g = A.pass(g); continue; }
    asked.push(`${d.kind}:${d.prompt}`);
    g = A.choose(g, d.kind === 'optional' ? 'yes' : d.kind === 'chooseDestination' ? '0' : (d.options!.find(o => o.id === top)?.id ?? d.options![0].id));
  }
  assert.ok(asked.some(a => /Discard 1 and channel/.test(a)), 'the Monastery is offered with an empty hand');
  assert.ok(asked.some(a => /Accelerate/.test(a)), 'a unit played from banishment has Accelerate with Rek\'Sai, Breacher');
  assert.ok(g.log.some(l => /channels 1 rune exhausted/.test(l.text)), 'one rune channelled (the Accelerate Power then recycles a rune)');
  assert.equal(A.zoneOf(g, top), 'battlefield');
  assert.equal(g.objects[top].battlefieldIndex, 0, 'played to the battlefield just conquered');
  assert.equal(g.objects[top].exhausted, false, 'ready (Accelerate paid)');
});
