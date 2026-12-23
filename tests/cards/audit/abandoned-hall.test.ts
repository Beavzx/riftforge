// Engine audit 2026-12 (docs/engine-audit-2026-12.md, B13; docs/rulings.md, Jonathon 2026-12-22: "on the chain"): Abandoned Hall,
// "When a player plays a spell, they may give a unit they control here +1 [S] this turn." The unit is a target, chosen by the
// spell's player as the trigger goes on the chain: the opponent sees it before responding, choosing none removes the trigger,
// and if the unit is gone when the trigger resolves there is no +1 and no second choice. The engine asked on resolution.
import { test } from 'node:test';
import { game, exactMana, handCard, put, setBattlefield, setController, play, choose, pass, M, assert, act, zoneOf } from './util.ts';
import { moveToZone } from '../../../src/engine/state.ts';
import { touch } from '../../../src/engine/testkit.ts';
import type { GameState } from '../../../src/engine/types.ts';

const ABANDONED_HALL = 'unl-205-219', DISCIPLINE = 'ogn-058-298', BARON = 'unl-147-219';

/** Alice controls the Hall with two units, plays Discipline on the first; the spell has resolved and the Hall asks her. */
function hallAsks(): { g: GameState; a: string; b: string } {
  let g = game();
  setBattlefield(g, 0, ABANDONED_HALL); setController(g, 0, 0);
  const a = put(g, 0, 't-u3', 0), b = put(g, 0, 't-u2', 0);
  exactMana(g, 0, 3, 'Calm');
  g = play(g, 0, handCard(g, 0, DISCIPLINE));
  g = choose(g, a);                              // Discipline: +2 on a
  for (let i = 0; i < 6 && !g.pending!.inStep; i++) g = pass(g);
  return { g, a, b };
}

test('Abandoned Hall: the unit is chosen as the trigger goes on the chain; the +1 comes when it resolves', () => {
  let { g, a, b } = hallAsks();
  assert.equal(g.pending!.kind, 'chooseTargets');
  assert.equal(g.pending!.min, 0);
  assert.deepEqual(g.pending!.options!.map(o => o.id).sort(), [a, b].sort());
  assert.equal(g.chain.filter(c => !c.pending).length, 0, 'asked before the trigger is on the chain');
  g = choose(g, b);
  assert.equal(g.chain.length, 1);
  assert.deepEqual(g.chain[0].targets, [[b]], 'the opponent sees which unit before responding');
  assert.equal(M(g, b), 2, 'not yet');
  for (let i = 0; i < 4 && g.chain.length; i++) g = pass(g);
  assert.equal(M(g, b), 2 + 1);
});

test('Abandoned Hall: choosing no unit removes the trigger', () => {
  let { g, a, b } = hallAsks();
  g = act(g, { type: 'choose', player: 0, optionIds: [] });
  assert.equal(g.chain.length, 0, 'nothing on the chain to respond to');
  assert.equal(g.pending!.kind, 'mainAction');
  assert.equal(M(g, b), 2); assert.equal(M(g, a), 3 + 2);
});

test('Abandoned Hall: the chosen unit is gone when the trigger resolves — no +1, and no other unit is chosen instead', () => {
  let { g, a, b } = hallAsks();
  g = choose(g, b);
  assert.equal(g.chain.length, 1);
  moveToZone(g, b, 'trash'); touch(g);           // (as a response would: b has left while the Hall's trigger is on the chain)
  for (let i = 0; i < 6 && g.pending && g.pending.kind !== 'mainAction' && !g.pending.inStep; i++) g = pass(g);
  assert.equal(zoneOf(g, b), 'trash');
  assert.equal(g.pending!.kind, 'mainAction', 'no second question');
  assert.equal(M(g, a), 3 + 2, 'the other unit got nothing from the Hall');
});

test('Abandoned Hall held by the opponent: the attacker\'s own unit that "can\'t be chosen by enemy spells and abilities" still gets the +1', () => {
  let g = game();
  setBattlefield(g, 0, ABANDONED_HALL); setController(g, 0, 1);
  put(g, 1, 't-u2', 0);                          // Bob holds the Hall: he controls its trigger
  const baron = put(g, 0, BARON, 'base');        // "I can't be chosen by enemy spells and abilities."
  exactMana(g, 0, 3, 'Calm');
  const disc = handCard(g, 0, DISCIPLINE);
  g = act(g, { type: 'move', player: 0, units: [baron], to: 0 });     // Alice attacks; the showdown is open
  assert.ok(g.showdown, 'showdown at the Hall');
  for (let i = 0; i < 4 && g.pending!.player !== 0; i++) g = pass(g);
  const m0 = M(g, baron) ?? 0;
  g = play(g, 0, disc);
  if (g.pending!.inStep) g = choose(g, baron);   // Discipline: +2 on Baron
  for (let i = 0; i < 6 && !(g.pending!.inStep && g.pending!.kind === 'chooseTargets'); i++) g = pass(g);
  assert.equal(g.pending!.player, 0, 'the spell\'s player chooses');
  g = choose(g, baron);
  assert.deepEqual(g.chain[g.chain.length - 1].targets, [[baron]]);
  for (let i = 0; i < 4 && g.chain.length; i++) g = pass(g);
  assert.equal(M(g, baron), m0 + 2 + 1, 'Discipline and the Hall');
});
