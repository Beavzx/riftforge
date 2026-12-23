// Engine audit 2026-12 (docs/engine-audit-2026-12.md): Patched Porobot, a Gear Unit, is a gear for Ornn's Forge, Ornn, Blacksmith
// and Aspiring Engineer (CR 178.3; RJ#11842, RJ#12166).
import { test } from 'node:test';
import {
  game, exactMana, handCard, put, setBattlefield, setController, setLegend, assert, step, playCostOf, zoneOf, play, run, choose, act,
  activate, M, tokens, move, expectDecision,
} from './util.ts';
import { place } from '../../../src/engine/testkit.ts';
import type { GameState } from '../../../src/engine/types.ts';

const POROBOT = 'ven-058-166', FORGE = 'sfd-213-221', ORNN = 'sfd-058-221', ENGINEER = 'sfd-061-221', BRUTALIZER = 'sfd-042-221';
const paidFor = (ev: { type: string; [k: string]: unknown }[], obj: string) => ev.find(e => (e.type === 'play' || e.type === 'spellFinalized') && e.obj === obj)?.paid;

test("Ornn's Forge: Patched Porobot (a Gear Unit) is the first gear played — it costs [1] less and uses the discount up", () => {
  let g = game();
  setBattlefield(g, 0, FORGE); setController(g, 0, 0); put(g, 0, 't-u1', 0);
  exactMana(g, 0, 5, 'Calm');
  const poro = handCard(g, 0, POROBOT), brut = handCard(g, 0, BRUTALIZER);
  assert.equal(playCostOf(g, 0, poro, { dest: 'base' })!.energy, 1, 'Porobot: [2] - [1]');
  assert.equal(playCostOf(g, 0, brut, { dest: 'base' })!.energy, 1, 'Brutalizer would be the first gear too');
  const r = step(g, { type: 'playCard', player: 0, obj: poro, destination: 'base' });
  assert.deepEqual(paidFor(r.events, poro), { energy: 1, power: 0 });
  g = run(r.g);
  assert.equal(playCostOf(g, 0, brut, { dest: 'base' })!.energy, 2, 'the second gear this turn pays its full cost');
});

test('Ornn, Blacksmith: "you may reveal a gear from among them and draw it" can take Patched Porobot', () => {
  let g = game();
  exactMana(g, 0, 5, 'Calm');
  const poro = place(g, 0, POROBOT, 'deckTop');
  const ornn = handCard(g, 0, ORNN);
  g = run(play(g, 0, ornn, { destination: 'base' }));
  expectDecision(g, 'chooseCards', 0);
  assert.ok(g.pending!.options!.some(o => o.id === poro), 'Porobot is offered');
  g = run(choose(g, poro));
  assert.equal(zoneOf(g, poro), 'hand');
});

test('Aspiring Engineer: "return a gear from your trash to your hand" can take Patched Porobot', () => {
  let g = game();
  exactMana(g, 0, 3, 'Mind');
  const poro = place(g, 0, POROBOT, 'trash');
  const eng = handCard(g, 0, ENGINEER);
  g = run(play(g, 0, eng, { destination: 'base' }));
  assert.equal(zoneOf(g, poro), 'hand', 'the only gear in the trash: returned');
});
