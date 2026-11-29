// Weaponmaster cost (CR 821.1.c), revised 2026-11-28 after the user's challenge: "[A]" in "reduced by [A]" is one power of
// ANY domain, so Equip [C] (one power of the card's domain) is reduced to nothing; an Equip cost with no power at all
// (Protector's Shield: Equip [1]) "can still be paid, but will not be reduced" (821.1.c.3).
import { test } from 'node:test';
import { assert, S0, put, hand, play, fundAll, control, act, P0, BF_A, readyRunes, type GameState } from '../conformance/harness.ts';
import { attachNow } from '../../src/engine/testkit.ts';

function drive(g: GameState, pick: (g: GameState) => string[] | undefined): { g: GameState } {
  for (let i = 0; i < 40; i++) {
    const d = g.pending;
    if (!d || d.kind === 'mainAction') break;
    if (d.inStep) g = act(g, { type: 'choose', player: d.player, optionIds: pick(g) ?? (d.kind === 'optional' ? ['yes'] : [d.options![0].id]) });
    else g = act(g, { type: 'pass', player: d.player });
  }
  return { g };
}

function weaponmasterMove(gear: string) {
  const g0 = S0(); fundAll(g0, P0);
  const other = put(g0, P0, 'V(2)', BF_A); control(g0, BF_A, P0);
  const tf = put(g0, P0, gear, 'base'); attachNow(g0, tf, other);
  const lu = hand(g0, P0, 'Lucian, Merciless');
  let g = play(g0, P0, lu);
  const runes = g.players[P0].runesInPlay.length, ready = readyRunes(g, P0);
  g = drive(g, gg => { const d = gg.pending!; if (d.kind === 'chooseCards' || d.kind === 'chooseTargets') return d.options!.some(o => o.id === tf) ? [tf] : undefined; return undefined; }).g;
  assert.equal(g.objects[tf].attachedTo, lu, `${gear} moved to Lucian`);
  return { recycled: runes - g.players[P0].runesInPlay.length, exhausted: ready - readyRunes(g, P0) };
}

// Lucian's own play cost is paid inside the same drive, so compare against the [A] case (free Equip) as the baseline.
test('Weaponmaster: Equip [A] → free, Equip [C] → free, Equip [1] (no power) paid in full (CR 821.1.c.3)', () => {
  const a = weaponmasterMove('Forgefire Cape'), c = weaponmasterMove('Trinity Force'), e = weaponmasterMove("Protector's Shield");
  assert.equal(a.recycled, 0, 'Equip [A]: no power paid');
  assert.deepEqual(c, a, 'Equip [C]: exactly as free as Equip [A]');
  assert.equal(e.recycled, 0);
  assert.equal(e.exhausted, a.exhausted + 1, 'Equip [1]: the 1 Energy is still paid');
});
