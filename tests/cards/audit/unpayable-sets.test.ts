// Engine audit 2026-12 (docs/engine-audit-2026-12.md, B14; docs/rulings.md, Jonathon 2026-12-22: "yes refuse it"): a choice of
// several targets whose total can't be paid — each enemy unit with Deflect adds [A] — is not a valid answer. It was listed and
// accepted, and the whole play was then undone ("cannot pay 1 M A A").
import { test } from 'node:test';
import {
  game, handCard, put, assert, step, play, choose, runesOf, walkAction, listedPlays, getLegalActions, zoneOf, run,
} from './util.ts';
import { applyAction, validateAction } from '../../../src/engine/game.ts';
import { factor, pickCompletable } from '../../../src/ai/env/factored.ts';
import type { Action, GameState } from '../../../src/engine/types.ts';

const BELLOWS_BREATH = 'sfd-080-221', VEX = 'unl-150-219', SWITCHEROO = 'sfd-145-221';
const pick = (g: GameState, ...ids: string[]): Action => ({ type: 'choose', player: g.pending!.player, optionIds: ids });
const listedSets = (g: GameState) => getLegalActions(g, g.pending!.player).filter(a => a.type === 'choose').map(a => [...(a as { optionIds: string[] }).optionIds].sort().join('+'));

/** Bellows Breath ([1][M]: "Deal 1 to up to three units at the same location") with two enemy Vex (Deflect) and a third unit there. */
function bellows(powerForDeflect: number): { g: GameState; v1: string; v2: string; other: string; bb: string } {
  const g0 = game();
  const v1 = put(g0, 1, VEX, 0), v2 = put(g0, 1, VEX, 0), other = put(g0, 1, 't-u3', 0);
  const bb = handCard(g0, 0, BELLOWS_BREATH);
  g0.players[0].pool.energy = 1;                                   // the [1]; the runes are the Power (a rune pays [1] and is then recycled)
  runesOf(g0, 0, 'Mind', ...new Array(powerForDeflect).fill('Calm'));
  return { g: play(g0, 0, bb), v1, v2, other, bb };
}

test('Bellows Breath, two enemy units with Deflect and Power for one: picking both is refused, the play is not undone', () => {
  const { g, v1, v2, other, bb } = bellows(1);
  assert.equal(g.pending!.kind, 'chooseTargets');
  assert.equal(g.pending!.data?.check, 'payable');
  assert.equal(g.pending!.data?.inner, 'sameLocation', 'the group\'s own rule still applies');
  const both = [v1, v2].sort().join('+');
  const snapshot = JSON.stringify({ ...g, cards: undefined });
  assert.ok(!listedSets(g).includes(both), 'not listed');
  assert.ok(listedSets(g).includes([v1, other].sort().join('+')) && listedSets(g).includes(v2), 'one Deflect unit, alone or with the other unit, is listed');
  assert.match(String(validateAction(g, pick(g, v1, v2))), /can't be completed.*cannot be paid/);
  assert.throws(() => applyAction(g, pick(g, v1, v2)), /can't be completed/, 'refused as an invalid answer');
  assert.equal(g.pending!.kind, 'chooseTargets', 'the choice is still open');
  assert.equal(JSON.stringify({ ...g, cards: undefined }), snapshot, 'listing, validating and refusing leave the state as it was');
  assert.match(String(validateAction(g, pick(g, v1, v2, other))), /can't be completed/);
  // a set that can be paid for goes through
  const r = step(g, pick(g, v1, other));
  assert.equal(r.rolledBack, null);
  assert.deepEqual(r.events.find(e => e.type === 'spellFinalized')!.paid, { energy: 1, power: 2 }, '[1][M] + [A] for one Deflect');
  void bb;
});

test('Bellows Breath: every listed answer completes the play (nothing listed is undone)', () => {
  const g0 = game();
  put(g0, 1, VEX, 0); put(g0, 1, VEX, 0); put(g0, 1, 't-u3', 0); put(g0, 0, 't-u2', 0);
  const bb = handCard(g0, 0, BELLOWS_BREATH);
  g0.players[0].pool.energy = 1;
  runesOf(g0, 0, 'Mind', 'Calm');
  for (const a of listedPlays(g0, 0, bb)) {
    const w = walkAction(g0, a, 600);
    assert.equal(w.immediate, null);
    assert.ok(w.completes);
    assert.deepEqual(w.deadEnds, [], 'no listed answer rolls the play back');
  }
});

test('Bellows Breath with Power for both Deflect units: asked as before (no answer check), both can be picked', () => {
  const { g, v1, v2 } = bellows(2);
  assert.equal(g.pending!.data?.check, 'sameLocation');
  const r = step(g, pick(g, v1, v2));
  assert.equal(r.rolledBack, null);
  assert.deepEqual(r.events.find(e => e.type === 'spellFinalized')!.paid, { energy: 1, power: 3 });
});

test('Switcheroo ("two units at the same battlefield"): the pair of two Deflect units is refused when only one Deflect can be paid', () => {
  const g0 = game();
  const v1 = put(g0, 1, VEX, 0), v2 = put(g0, 1, VEX, 0), mine = put(g0, 0, 't-u3', 0);
  const sw = handCard(g0, 0, SWITCHEROO);                          // [2][C][C], Chaos
  g0.players[0].pool.energy = 2;
  runesOf(g0, 0, 'Chaos', 'Chaos', 'Calm');                        // [C][C] and one [A]
  const g = play(g0, 0, sw);
  assert.equal(g.pending!.kind, 'chooseTargets');
  assert.equal(g.pending!.data?.check, 'payable');
  assert.deepEqual(listedSets(g).sort(), [[v1, mine].sort().join('+'), [v2, mine].sort().join('+')].sort(), 'only the pairs with one Deflect unit');
  assert.throws(() => applyAction(g, pick(g, v1, v2)), /can't be completed/);
  const done = run(choose(g, v1, mine));
  assert.equal(zoneOf(done, sw), 'trash', 'resolved');
});

test('the factored action layer (self-play) offers no pick that leads to an unpayable set', () => {
  const { g, v1, v2, other } = bellows(1);
  const d = g.pending!;
  assert.equal(pickCompletable(g, d, [v1]), true);
  assert.equal(pickCompletable(g, d, [v1, v2]), false, 'no way to complete a set with both Deflect units');
  assert.equal(pickCompletable(g, d, [v1, other]), true);
  // a choice this small is passed to the net as the engine's own list of answers: none of them has both Deflect units
  const sets = factor(g)!.choice.options.map(o => (o.action as { optionIds?: string[] } | undefined)?.optionIds ?? []);
  assert.ok(sets.length > 1);
  assert.ok(sets.some(s => s.includes(v1) && s.includes(other)));
  assert.ok(!sets.some(s => s.includes(v1) && s.includes(v2)), 'no answer with both Deflect units');
});

