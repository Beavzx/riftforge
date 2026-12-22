// Engine audit 2026-12: listed actions must be payable (CLAUDE.md "Rollbacks"). Each test pins a case where legal-action
// enumeration and payment disagreed for a card of the 20 training decks.
import { test } from 'node:test';
import { game, exactMana, handCard, put, setBattlefield, setController, assert, listedPlays, step, playCostOf, readyRunes, zoneOf } from './util.ts';

const BARON = 'unl-147-219', HUNTERS = 'rad-163-167';

test("Baron Nashor at Hunters' Circle with exactly 9 runes: listed for [9] and paid [9] (DECISIONS #12853), no rollback", () => {
  let g = game();
  setBattlefield(g, 0, HUNTERS);
  setController(g, 0, 0); put(g, 0, 't-u1', 0);
  exactMana(g, 0, 6, 'Chaos', 'Chaos', 'Chaos');
  const b = handCard(g, 0, BARON);
  assert.equal(playCostOf(g, 0, b, { dest: 0 })!.energy, 9, 'predicted: 10 - 1');
  const listed = listedPlays(g, 0, b);
  assert.deepEqual(listed.map(a => a.destination), [0], 'only playable to Hunters\' Circle with 9 runes');
  const r = step(g, listed[0]);
  assert.equal(r.rolledBack, null, 'the listed play is not rolled back');
  const paid = r.events.find(e => e.type === 'play' && e.obj === b)!.paid as { energy: number; power: number };
  assert.deepEqual(paid, { energy: 9, power: 3 });
  assert.equal(zoneOf(r.g, b), 'battlefield');
  assert.equal(r.g.objects[b].battlefieldIndex, 2, 'he still enters the Baron Pit');
});

test("Baron Nashor at Hunters' Circle with 10 runes: the [1] discount is not lost at payment", () => {
  let g = game();
  setBattlefield(g, 0, HUNTERS);
  setController(g, 0, 0); put(g, 0, 't-u1', 0);
  exactMana(g, 0, 7, 'Chaos', 'Chaos', 'Chaos');
  const b = handCard(g, 0, BARON);
  const r = step(g, { type: 'playCard', player: 0, obj: b, destination: 0 });
  assert.equal(r.rolledBack, null);
  assert.deepEqual(r.events.find(e => e.type === 'play' && e.obj === b)!.paid, { energy: 9, power: 3 });
  assert.equal(readyRunes(r.g, 0), 1, 'one rune left ready: 10 runes, 9 energy paid');
});

test("Baron Nashor played to base costs the full [10]: with 9 runes it is not listed there", () => {
  let g = game();
  setBattlefield(g, 0, HUNTERS);            // Hunters' Circle exists but player 0 doesn't control it: no destination, no discount
  exactMana(g, 0, 6, 'Chaos', 'Chaos', 'Chaos');
  const b = handCard(g, 0, BARON);
  assert.deepEqual(listedPlays(g, 0, b), []);
  exactMana(g, 0, 7, 'Chaos', 'Chaos', 'Chaos');
  const r = step(g, { type: 'playCard', player: 0, obj: b, destination: 'base' });
  assert.equal(r.rolledBack, null);
  assert.deepEqual(r.events.find(e => e.type === 'play' && e.obj === b)!.paid, { energy: 10, power: 3 });
});
