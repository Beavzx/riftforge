// Several non-resource costs in one payment (src/engine/payment.ts, CR 357): they are paid one after another and can draw
// on the same objects. Fuzz 844325e6af (seed 302000): Sacrifice ("as an additional cost, kill a friendly Mighty unit") with
// Starry-Eyed Songstress's "exhaust me and three friendly units to reduce the cost by [2]" as the only way to pay for it,
// and exactly three ready units, one of them the only Mighty one. Each cost could be paid on its own, so the play was
// listed; the engine paid the kill first, the exhaust then had two units, and the play was undone.
//  - a set of costs is payable when it can be paid in SOME order, and it is then paid in such an order
//  - the listed order is kept whenever it can be completed (plays that worked before are paid as before), unless another
//    order leads somewhere the listed one cannot: the payer is then asked which cost to pay first (rules-decisions #83,
//    tests/rules/cost-order.test.ts)
//  - a set that cannot be paid in any order is not payable, although each cost alone is
//  - while another cost is owed, an answer that leaves it unpayable is not offered
// The engine's rule, for any costs: nothing here is a rule for these cards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { game, setRunes, legend, put, handCard, act, zoneOf, resolveAll, getLegalActions, optionIds, tryAct } from '../cards/B1/_util.ts';
import { validateAction } from '../../src/engine/index.ts';
import { canPayNonResource } from '../../src/engine/payment.ts';
import { pay } from '../../src/cards/dsl.ts';
import type { Action, GameState, ObjId } from '../../src/engine/types.ts';

const SONGSTRESS = 'rad-151-167', SACRIFICE = 'unl-173-219';
const snapshot = (g: GameState) => JSON.stringify({ ...g, cards: undefined });
const listed = (g: GameState, id: ObjId) => getLegalActions(g, 0).some(a => a.type === 'playCard' && a.obj === id);
const play = (id: ObjId): Action => ({ type: 'playCard', player: 0, obj: id });
/** "Choose which cost to pay first" (rules-decisions #83, asked when the orders lead to different outcomes): the listed order */
const FIRST_LISTED: Action = { type: 'choose', player: 0, optionIds: ['0'] };

/** P0's main phase, no runes (Sacrifice costs [1]: only the Songstress's [2] less pays for it), Songstress as the
 *  legend, the given units in base. `units`: [card, exhausted?]. */
function setup(units: [string, boolean?][]): { g: GameState; sac: ObjId; song: ObjId; us: ObjId[] } {
  const g = game();
  setRunes(g, 0, {});
  const song = legend(g, 0, SONGSTRESS);
  const us = units.map(([card, ex]) => { const id = put(g, 0, card, 'base'); g.objects[id].exhausted = !!ex; return id; });
  return { g, sac: handCard(g, 0, SACRIFICE), song, us };
}

test('fuzz 844325e6af: kill the Mighty unit + exhaust three units with exactly three ready units is listed AND paid (exhaust first)', () => {
  const { g, sac, song, us: [mighty, b, c] } = setup([['t-u5'], ['t-u2'], ['t-u3']]);
  const before = snapshot(g);
  assert.ok(listed(g, sac), 'the play can be paid for: exhaust the three, then kill the Mighty one');
  assert.equal(snapshot(g), before, 'trying the payment on a copy leaves the state as it was');
  const r = tryAct(g, play(sac));
  assert.ok(r.ok, 'the listed play is not undone');
  assert.equal(r.g.pending?.inStep ?? false, false, 'nothing to choose: one Mighty unit, exactly three units to exhaust');
  assert.equal(zoneOf(r.g, mighty), 'trash');
  assert.deepEqual([song, b, c].map(id => r.g.objects[id].exhausted), [true, true, true]);
  assert.equal(r.g.chain.some(i => i.source === sac), true, 'Sacrifice is on the chain');
  const handBefore = r.g.players[0].hand.length;
  assert.equal(resolveAll(r.g).players[0].hand.length, handBefore + 2, 'and resolves: draw 2');
});

test('with a fourth unit both orders work and differ: the payer is asked (rules-decisions #83); kill first pays as before', () => {
  const { g, sac, song, us: [mighty, b, c, d] } = setup([['t-u5'], ['t-u2'], ['t-u3'], ['t-u2']]);
  const q = tryAct(g, play(sac));
  assert.ok(q.ok);
  assert.equal(q.g.pending?.kind, 'chooseOrder');
  assert.deepEqual(optionIds(q.g), ['0', '1'], 'the listed order (the kill first) is the first option; tests/rules/cost-order.test.ts has the rest');
  const r = act(q.g, FIRST_LISTED);
  assert.equal(r.pending?.inStep ?? false, false);
  assert.equal(zoneOf(r, mighty), 'trash');
  // the kill came first, so the three exhausted units are the three that were left (exhaust first would have asked which)
  assert.deepEqual([song, b, c, d].map(id => r.objects[id].exhausted), [true, true, true, true]);
});

test('while the exhaust is still owed, killing the unit it needs is not offered (CR 357.3)', () => {
  // two Mighty units: A ready, B exhausted; ready units A, C, D. Killing B first leaves three to exhaust; killing A does not.
  const { g, sac, us: [a, b, c, d] } = setup([['t-u5'], ['t-u5', true], ['t-u2'], ['t-u3']]);
  assert.ok(listed(g, sac));
  // (exhaust first could kill A after exhausting it: the orders differ, so the order is asked; the kill first here)
  const s = act(act(g, play(sac)), FIRST_LISTED);
  assert.equal(s.pending?.kind, 'chooseCards');
  assert.match(s.pending!.prompt, /Kill a friendly Mighty unit/);
  assert.deepEqual(optionIds(s).sort(), [a, b].sort(), 'both Mighty units are shown');
  const legal = getLegalActions(s, 0).filter(x => x.type === 'choose');
  assert.deepEqual(legal.map(x => (x as { optionIds: string[] }).optionIds), [[b]], 'only the one that leaves the play payable is legal');
  assert.notEqual(validateAction(s, { type: 'choose', player: 0, optionIds: [a] }), null, 'and the other is refused');
  const done = act(s, { type: 'choose', player: 0, optionIds: [b] });
  assert.notEqual(done.ex.lastEvents[0]?.type, 'rollback');
  assert.equal(zoneOf(done, b), 'trash');
  assert.deepEqual([a, c, d].map(id => done.objects[id].exhausted), [true, true, true]);
});

test('not payable in any order: not listed, although each cost alone could be paid', () => {
  // (two ready units: the exhaust alone cannot be paid, so the play was never listed)
  const { g, sac } = setup([['t-u5'], ['t-u2']]);
  assert.equal(listed(g, sac), false);
  // two costs that both take the only unit: each can be paid alone, together neither order works
  const one = game(); setRunes(one, 0, {});
  const src = one.players[0].legend;
  put(one, 0, 't-u2', 'base');
  const kill = pay.killFriendly(), back = pay.returnFriendlyToHand();
  const cost = (...extra: ReturnType<typeof pay.killFriendly>[]) => ({ energy: 0, power: [], extra });
  assert.ok(canPayNonResource(one, 0, src, cost(kill)) && canPayNonResource(one, 0, src, cost(back)));
  const before = snapshot(one);
  assert.equal(canPayNonResource(one, 0, src, cost(kill, back)), false);
  assert.equal(canPayNonResource(one, 0, src, cost(back, kill)), false);
  assert.equal(snapshot(one), before);
  // with a second unit the pair is payable
  put(one, 0, 't-u3', 'base');
  assert.ok(canPayNonResource(one, 0, src, cost(kill, back)));
});

test('a choice a replacement asks while a cost is paid is followed through: saving the killed unit is refused when it leaves the exhaust unpayable', () => {
  // Mordekaiser, Twice Slain (the only Mighty unit, exhausted): "if I would die, you may kill a friendly unit ... instead".
  // Three ready units for the Songstress. "Yes" is followed by the choice of the unit to kill, and each leaves two ready:
  // found by the targeted fuzz of this fix (seed 466), where the one-step 'payable' check accepted "yes" and then left
  // the next choice with no legal answer at all.
  const { g, sac, us: [morde, a, b, c] } = setup([['rad-020-167', true], ['t-u2'], ['t-u3'], ['t-u2']]);
  assert.ok(listed(g, sac));
  // (exhaust first, then "yes": an exhausted unit dies in Mordekaiser's place. The orders differ; the kill first here)
  const s = act(act(g, play(sac)), FIRST_LISTED);
  assert.equal(s.pending?.kind, 'optional');
  assert.match(s.pending!.prompt, /Mordekaiser would die/);
  const legal = getLegalActions(s, 0).filter(x => x.type === 'choose').map(x => (x as { optionIds: string[] }).optionIds[0]);
  assert.deepEqual(legal, ['no']);
  assert.notEqual(validateAction(s, { type: 'choose', player: 0, optionIds: ['yes'] }), null);
  const done = act(s, { type: 'choose', player: 0, optionIds: ['no'] });
  assert.notEqual(done.ex.lastEvents[0]?.type, 'rollback');
  assert.equal(done.pending?.inStep ?? false, false);
  assert.equal(zoneOf(done, morde), 'trash');
  assert.deepEqual([a, b, c].map(id => done.objects[id].exhausted), [true, true, true]);
});

test('every way through a play with two non-resource costs ends without the play being undone', () => {
  // the three set-ups above and one with a choice in each cost: walk every listed answer
  const walk = (s: GameState, depth = 0): number => {
    if (!s.pending?.inStep) return 1;
    assert.ok(depth < 8);
    const as = getLegalActions(s, s.pending.player).filter(x => x.type !== 'cancel');
    assert.ok(as.length > 0, `no legal answer at "${s.pending.prompt}"`);
    let n = 0;
    for (const a of as) { const r = act(s, a); assert.notEqual(r.ex.lastEvents[0]?.type, 'rollback', `"${s.pending.prompt}" ${JSON.stringify(a)}`); n += walk(r, depth + 1); }
    return n;
  };
  const sets: [string, boolean?][][] = [
    [['t-u5'], ['t-u2'], ['t-u3']],
    [['t-u5'], ['t-u5', true], ['t-u2'], ['t-u3']],
    [['rad-020-167', true], ['t-u2'], ['t-u3'], ['t-u2']],
    [['t-u5'], ['t-u5'], ['t-u2'], ['t-u3'], ['t-u2']],
    [['rad-020-167'], ['t-u5'], ['t-u2'], ['t-u3']],
  ];
  for (const units of sets) {
    const { g, sac } = setup(units);
    assert.ok(listed(g, sac), JSON.stringify(units));
    assert.ok(walk(act(g, play(sac))) >= 1);
  }
});
