// The order of several non-resource costs is the player's when it changes the outcome (rules-decisions #83; Jonathon,
// 2026-12-28; src/engine/payment.ts payExtras). Sacrifice ("as an additional cost, kill a friendly Mighty unit") paid for
// with Starry-Eyed Songstress's "exhaust me and three friendly units", and four ready units, one of them Mighty:
//   kill first      the three units that are left are exhausted
//   exhaust first   the Mighty unit can be one of the three exhausted, and a fourth unit stays ready
//  - the payer is asked which cost to pay first ('chooseOrder', today's first cost as the first option), and each answer
//    gives its outcome
//  - when the orders lead to the same outcomes (two costs that don't touch each other; one order only), nobody is asked
//    and the costs are paid as before
//  - the same answers give the same game; the question is one the bots and the self-play action layer answer
// The engine's rule, for any costs: nothing here is a rule for these cards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { game, setRunes, legend, put, handCard, act, zoneOf, getLegalActions, optionIds } from '../cards/B1/_util.ts';
import { chooseAction, validateAction } from '../../src/engine/index.ts';
import { costOrderProbe } from '../../src/engine/payment.ts';
import { factor, isAction } from '../../src/ai/env/factored.ts';
import { fastPolicy } from '../../src/ai/core/policy.ts';
import { dedupFilter } from '../../src/ai/selfplay/env-filters.ts';
import { encodeObservation, encodeSubChoices, encodeActions, ACTION } from '../../src/ai/encode/index.ts';
import { registerScript, unregisterPrefix } from '../../src/cards/registry.ts';
import { cost, pay, spell } from '../../src/cards/dsl.ts';
import { spell as spellDef } from '../fixtures/cards.ts';
import type { Action, GameState, ObjId } from '../../src/engine/types.ts';

const SONGSTRESS = 'rad-151-167', SACRIFICE = 'unl-173-219', LIFE_FROM_STONE = 'rad-029-167';
const ORDER = 'Choose which cost to pay first';
const KILL = 'Kill a friendly Mighty unit', EXHAUST3 = 'Exhaust me and three friendly units', EXHAUST1 = 'Exhaust a friendly unit';
const snapshot = (g: GameState) => JSON.stringify({ ...g, cards: undefined });
const play = (id: ObjId): Action => ({ type: 'playCard', player: 0, obj: id });
const pick = (...ids: string[]): Action => ({ type: 'choose', player: 0, optionIds: ids });
const undone = (g: GameState) => g.ex.lastEvents[0]?.type === 'rollback';

/** P0's main phase, no runes (the spell costs [1]: only the Songstress's [2] less pays for it), Songstress as the
 *  legend, the given units ready in base. */
function setup(spell: string, units: string[]): { g: GameState; card: ObjId; song: ObjId; us: ObjId[] } {
  const g = game();
  setRunes(g, 0, {});
  const song = legend(g, 0, SONGSTRESS);
  const us = units.map(c => put(g, 0, c, 'base'));
  return { g, card: handCard(g, 0, spell), song, us };
}
const exhausted = (g: GameState, ids: ObjId[]) => ids.map(id => g.objects[id].exhausted);

test('orders that differ: the payer is asked which cost to pay first', () => {
  const { g, card } = setup(SACRIFICE, ['t-u5', 't-u2', 't-u3', 't-u2']);
  const before = snapshot(g);
  const s = act(g, play(card));
  assert.equal(snapshot(g), before, 'comparing the orders on copies leaves the state as it was');
  const d = s.pending!;
  assert.equal(d.kind, 'chooseOrder');
  assert.equal(d.prompt, ORDER);
  assert.equal(d.player, 0);
  assert.equal(d.inStep, true);
  assert.equal(d.source, card);
  assert.deepEqual(d.options!.map(o => [o.id, o.label]), [['0', KILL], ['1', EXHAUST3]], "today's first cost is the first option");
  assert.deepEqual(getLegalActions(s, 0).filter(a => a.type === 'choose'), [pick('0'), pick('1')]);
  assert.notEqual(validateAction(s, pick('2')), null);
  assert.notEqual(validateAction(s, pick('0', '1')), null);
});

test('kill first: the three units that are left are exhausted (what was paid before the ruling)', () => {
  const { g, card, song, us: [mighty, b, c, d] } = setup(SACRIFICE, ['t-u5', 't-u2', 't-u3', 't-u2']);
  const r = act(act(g, play(card)), pick('0'));
  assert.equal(undone(r), false);
  assert.equal(r.pending?.inStep ?? false, false, 'one Mighty unit, then exactly three units: nothing more to choose');
  assert.equal(zoneOf(r, mighty), 'trash');
  assert.deepEqual(exhausted(r, [song, b, c, d]), [true, true, true, true]);
  assert.ok(r.chain.some(i => i.source === card), 'Sacrifice is on the chain');
});

test('exhaust first: the Mighty unit is exhausted and then killed, and a unit stays ready', () => {
  const { g, card, song, us: [mighty, b, c, d] } = setup(SACRIFICE, ['t-u5', 't-u2', 't-u3', 't-u2']);
  const s = act(act(g, play(card)), pick('1'));
  assert.equal(s.pending?.kind, 'chooseCards');
  assert.match(s.pending!.prompt, /three friendly units/i);
  assert.deepEqual(optionIds(s).sort(), [mighty, b, c, d].sort());
  const r = act(s, pick(mighty, b, c));
  assert.equal(undone(r), false);
  assert.equal(r.pending?.inStep ?? false, false);
  assert.equal(zoneOf(r, mighty), 'trash');
  assert.deepEqual(exhausted(r, [song, b, c, d]), [true, true, true, false], 'the fourth unit is ready: kill first cannot do this');
  // and the other answers of this order are still there: exhaust the three others, then kill the Mighty one
  const r2 = act(s, pick(b, c, d));
  assert.equal(undone(r2), false);
  assert.equal(zoneOf(r2, mighty), 'trash');
  assert.deepEqual(exhausted(r2, [b, c, d]), [true, true, true]);
});

test('one order only: no question (exactly three ready units; fuzz 844325e6af)', () => {
  const { g, card, song, us: [mighty, b, c] } = setup(SACRIFICE, ['t-u5', 't-u2', 't-u3']);
  const r = act(g, play(card));
  assert.equal(undone(r), false);
  assert.equal(r.pending?.inStep ?? false, false);
  assert.equal(zoneOf(r, mighty), 'trash');
  assert.deepEqual(exhausted(r, [song, b, c]), [true, true, true]);
});

test('orders that lead to the same outcomes: no question, paid in the listed order as before', () => {
  // Life from Stone: "exhaust a friendly unit"; with the Songstress's three, four of the five units end exhausted
  // whichever cost is paid first, and every set of four can be reached either way
  const seen: { costs: string[]; options: number[]; whole: boolean }[] = [];
  costOrderProbe.fn = i => { if (i.fresh) seen.push({ costs: i.costs, options: i.options, whole: i.whole }); };
  try {
    const { g, card, song, us } = setup(LIFE_FROM_STONE, ['t-u5', 't-u2', 't-u3', 't-u2', 't-u3']);
    const s = act(g, play(card));
    assert.deepEqual(seen, [{ costs: [EXHAUST1, EXHAUST3], options: [], whole: true }], 'both orders were walked to the end and reach the same outcomes');
    assert.equal(s.pending?.kind, 'chooseCards', 'the first thing asked is the first cost\'s own choice');
    assert.equal(s.pending!.prompt, EXHAUST1);
    const walk = (x: GameState, depth = 0): void => {
      if (!x.pending?.inStep) { assert.equal(exhausted(x, [song, ...us]).filter(Boolean).length, 5); return; }
      assert.notEqual(x.pending.kind, 'chooseOrder');
      assert.ok(depth < 4);
      const as = getLegalActions(x, 0).filter(a => a.type === 'choose');
      assert.ok(as.length > 0);
      for (const a of as) { const r = act(x, a); assert.equal(undone(r), false); walk(r, depth + 1); }
    };
    walk(s);
  } finally { costOrderProbe.fn = null; }
});

test('the same answers give the same game, and every way through ends with the play made', () => {
  const run = (answers: Action[]): GameState => {
    const { g, card } = setup(SACRIFICE, ['t-u5', 't-u2', 't-u3', 't-u2']);
    let s = act(g, play(card));
    for (const a of answers) s = act(s, a);
    return s;
  };
  // (object ids are the same in every set-up: the answers of one game are valid in the next)
  const { us: [mighty, b, c] } = setup(SACRIFICE, ['t-u5', 't-u2', 't-u3', 't-u2']);
  for (const answers of [[], [pick('0')], [pick('1')], [pick('1'), pick(mighty, b, c)]]) {
    assert.equal(snapshot(run(answers)), snapshot(run(answers)), JSON.stringify(answers));
  }
  // the question is the same whether the comparison is made afresh or remembered from the replay before
  const fresh: boolean[] = [];
  costOrderProbe.fn = i => { fresh.push(i.fresh); };
  try {
    const a = run([]), b2 = run([]);
    assert.deepEqual(a.pending, b2.pending);
    assert.ok(fresh.includes(false), 'the second game found the comparison already made');
  } finally { costOrderProbe.fn = null; }
  const ends = new Set<string>();
  const walk = (x: GameState, depth = 0): void => {
    if (!x.pending?.inStep) { ends.add(x.players[0].base.map(id => `${zoneOf(x, id)}${x.objects[id].exhausted ? '*' : ''}`).join(',')); return; }
    assert.ok(depth < 6);
    const as = getLegalActions(x, 0).filter(a => a.type === 'choose');
    assert.ok(as.length > 0, `no legal answer at "${x.pending.prompt}"`);
    for (const a of as) { const r = act(x, a); assert.equal(undone(r), false, `"${x.pending.prompt}" ${JSON.stringify(a)}`); walk(r, depth + 1); }
  };
  walk(run([]));
  assert.ok(ends.size >= 2, 'more than one outcome can be reached');
});

test('the bots and the self-play action layer answer the question', () => {
  const { g, card } = setup(SACRIFICE, ['t-u5', 't-u2', 't-u3', 't-u2']);
  const s = act(g, play(card));
  // rules bot (and SearchAI, which hands a 'chooseOrder' to it): the first option, i.e. the order paid before the ruling
  const bot = chooseAction(s, 0);
  assert.deepEqual(bot, pick('0'));
  assert.deepEqual(fastPolicy(s, 0), pick('0'));
  assert.equal(validateAction(s, bot!), null);
  // factored layer: one flat choice of the two orders, each a complete engine action
  const node = factor(s);
  assert.ok(node && !isAction(node));
  const c = node.choice;
  assert.equal(c.kind, 'engine');
  assert.equal(c.decision, 'chooseOrder');
  assert.deepEqual(c.options.map(o => o.action), [pick('0'), pick('1')]);
  // the self-play duplicate filter leaves an order question alone
  assert.deepEqual(dedupFilter(s, 0, c, [0, 1]), [0, 1]);
  // encoders: an existing decision kind and the generic 'choose' row (no new feature: the schema hash is unchanged)
  const obs = encodeObservation(s, 0);
  const sub = encodeSubChoices(s, 0, c, obs), flat = encodeActions(s, 0, [pick('0'), pick('1')], obs);
  for (const e of [sub, flat]) {
    assert.equal(e.n, 2);
    assert.ok(e.feats.every(x => Number.isFinite(x)));
    for (const r of [0, 1]) assert.equal(e.feats[r * ACTION.dim + ACTION.at['type:choose']], 1);
    assert.notDeepEqual(Array.from(e.feats.subarray(0, ACTION.dim)), Array.from(e.feats.subarray(ACTION.dim, 2 * ACTION.dim)), 'the two orders are told apart');
  }
  for (let i = 0; i < c.options.length; i++) {
    const picked: unknown = node.pick(i);
    assert.deepEqual(picked, pick(String(i)));
    assert.equal(undone(act(s, picked as Action)), false);
  }
});

test('three costs: the question is asked again for the two that are left', () => {
  // a made-up spell (no card has three): "as an additional cost, kill a friendly unit, exhaust a friendly unit and
  // discard 1". Two ready units: kill then exhaust leaves one dead and one exhausted; exhaust then kill can kill the
  // exhausted one and keep the other ready. The discard touches neither, so paying it first leaves that question open.
  const ID = 'zz-co-three';
  try {
    registerScript({ id: ID, text: '', abilities: [spell(() => {})], additionalCosts: [{ cost: cost('', pay.killFriendly(), pay.exhaustFriendly(), pay.discard(1)) }] });
    const g = game();
    setRunes(g, 0, {});
    g.cards[ID] = spellDef(ID, 0);
    for (const id of [...g.players[0].hand]) { g.players[0].hand.splice(g.players[0].hand.indexOf(id), 1); delete g.objects[id]; }
    const [a, b] = [put(g, 0, 't-u2', 'base'), put(g, 0, 't-u3', 'base')];
    const card = handCard(g, 0, ID), other = handCard(g, 0, 't-u2');
    const q1 = act(g, play(card));
    assert.equal(q1.pending?.kind, 'chooseOrder');
    assert.deepEqual(q1.pending!.options!.map(o => o.label), ['Kill a friendly unit', 'Exhaust a friendly unit', 'Discard 1']);
    // discard first: the one other card in hand, no choice; then the two costs that are left, in their listed order
    const q2 = act(q1, pick('2'));
    assert.equal(undone(q2), false);
    assert.equal(zoneOf(q2, other), 'trash');
    assert.equal(q2.pending?.kind, 'chooseOrder');
    assert.equal(q2.pending!.prompt, ORDER);
    assert.deepEqual(q2.pending!.options!.map(o => [o.id, o.label]), [['0', 'Kill a friendly unit'], ['1', 'Exhaust a friendly unit']]);
    // exhaust first, then kill the exhausted unit: the other one stays ready
    const e = act(q2, pick('1'));
    assert.equal(e.pending?.prompt, 'Exhaust a friendly unit');
    const k = act(e, pick(a));
    assert.equal(k.pending?.prompt, 'Kill a friendly unit');
    const done = act(k, pick(a));
    assert.equal(undone(done), false);
    assert.equal(done.pending?.inStep ?? false, false);
    assert.deepEqual([zoneOf(done, a), zoneOf(done, b), done.objects[b].exhausted], ['trash', 'base', false]);
    // kill first (the first option both times): one dead, the other exhausted, as without the ruling
    const k1 = act(act(q1, pick('0')), pick(a));
    assert.equal(undone(k1), false);
    assert.equal(k1.pending?.inStep ?? false, false, 'the exhaust has one unit left and the discard one card: the two costs left touch nothing in common, no second question');
    assert.deepEqual([zoneOf(k1, a), zoneOf(k1, b), k1.objects[b].exhausted, zoneOf(k1, other)], ['trash', 'base', true, 'trash']);
    // every way through ends with the play made
    const walk = (x: GameState, depth = 0): number => {
      if (!x.pending?.inStep) return 1;
      assert.ok(depth < 8);
      const as = getLegalActions(x, 0).filter(y => y.type === 'choose');
      assert.ok(as.length > 0, `no legal answer at "${x.pending.prompt}"`);
      let n = 0;
      for (const y of as) { const r = act(x, y); assert.equal(undone(r), false, `"${x.pending.prompt}" ${JSON.stringify(y)}`); n += walk(r, depth + 1); }
      return n;
    };
    assert.ok(walk(q1) >= 4);
  } finally { unregisterPrefix('zz-co-'); }
});
