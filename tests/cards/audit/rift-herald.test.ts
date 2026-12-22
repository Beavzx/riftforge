// Engine audit 2026-12 (docs/engine-audit-2026-12.md): Rift Herald's Deathknell "Play a unit from your hand to your base" names a
// card type in a private zone, so the player can't be made to do it (CR 128.6, 108.7.c): the play can be declined.
import { test } from 'node:test';
import { game, handCard, put, assert, run, slay, zoneOf, expectDecision, choose } from './util.ts';
import { act } from '../../fixtures/helpers.ts';

const RIFT_HERALD = 'unl-179-219';

test("Rift Herald's Deathknell: the unit in hand can be played to base, or the play declined", () => {
  const setup = () => {
    const g = game();
    const rh = put(g, 0, RIFT_HERALD, 'base');
    const u = handCard(g, 0, 't-u3');
    const s = slay(g, 0, rh);
    expectDecision(s, 'chooseCards', 0);
    assert.equal(zoneOf(s, rh), 'trash');
    return { g: s, u };
  };
  const a = setup();
  assert.equal(a.g.pending!.min, 0, 'a hand is private: the instruction can be ignored');
  const played = run(choose(a.g, a.u));
  assert.equal(zoneOf(played, a.u), 'base', 'played to base');
  const b = setup();
  const declined = run(act(b.g, { type: 'choose', player: 0, optionIds: [] }));
  assert.equal(zoneOf(declined, b.u), 'hand', 'declined: the unit stays in hand');
});
