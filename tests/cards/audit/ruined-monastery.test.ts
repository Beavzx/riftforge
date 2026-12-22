// Engine audit 2026-12 (docs/engine-audit-2026-12.md): Ruined Monastery, "When you conquer here, you may discard 1 and channel 1
// rune exhausted." The discard is an instruction, not a cost ("and", not "to": CR 204.3), so with an empty hand it is negated and
// the rune is still channelled (CR 423.4, 359.3.e.14.b). The engine used to channel only after a discard and never asked with an
// empty hand.
import { test } from 'node:test';
import { assert, game, setBf, moveIn, resolveAll, yes, no, choose, expectPending } from '../B8/b8-util.ts';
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
