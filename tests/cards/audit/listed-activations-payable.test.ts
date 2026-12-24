// E1 (2026-12-24): a listed activation never rolls back, for every card in the pool (CLAUDE.md "Rollbacks").
//
// Fuzz seed 790212 found Bounty Hunter's "[T]: Give a unit [Ganking] this turn." listed on main while the only unit on the
// board was the opponent's Pouty Poro (Deflect) and the player had nothing to pay the [A] with: accepted, then undone
// ("cannot pay A"). It is the cause the engine audit fixed in 879c172 (play.ts canActivate and the target choice of
// activateProcess: a mandatory target must be choosable at a payable total, Deflect included; CR 355.16, 809), found
// before with Orb of Regret (seed 362263), Heart of the Tempest and Voidreaver. No card is special here, so this file
// checks the rule itself: every card with an activated ability that takes a target, on boards where enemy units have
// Deflect, with from nothing to plenty to pay with. With the audit's two changes to activations taken out, 17 cards fail it
// (Bounty Hunter and Orb of Regret among them; docs/changes/2026-12-24-e1-rollback-flaky.md).
import { test } from 'node:test';
import { game, put, setLegend, setBattlefield, setController, handCard, runesOf, getLegalActions, walkAction, real, assert, step, kw, RUNE } from './util.ts';
import { getScript } from '../../../src/cards/registry.ts';
import type { Action, GameState, ObjId } from '../../../src/engine/types.ts';

const PORO = 'ogn-013-298', VEX = 'unl-150-219', NASUS = 'ven-046-166', BOUNTY_HUNTER = 'ogn-267-298', ORB = 'ogn-090-298';   // Deflect, Deflect, Deflect 2
type Domain = keyof typeof RUNE;
type Activate = Extract<Action, { type: 'activate' }>;

/** Cards with an activated ability that chooses a target (directly or through a mode): the abilities Deflect can make dearer. */
const targeting = Object.keys(real).filter(id => (getScript(id)?.abilities ?? []).some(a =>
  a.kind === 'activated' && !a.isAdd && ((a.targets?.length ?? 0) > 0 || (a.modes ?? []).some(m => (m.targets?.length ?? 0) > 0))));

const boards: [string, (g: GameState) => void][] = [
  ['a lone enemy unit with Deflect, in its base', g => { put(g, 1, PORO, 'base'); }],
  ['enemy units with Deflect at a battlefield and in base', g => { put(g, 1, VEX, 0); put(g, 1, PORO, 'base'); }],
  ['an enemy unit with Deflect at a battlefield, a friendly unit in base', g => { put(g, 1, VEX, 0); put(g, 0, 't-u2', 'base'); }],
  ['an enemy unit with Deflect 2 and friendly units at both battlefields', g => { put(g, 1, NASUS, 0); put(g, 0, 't-u2', 0); put(g, 0, 't-u3', 1); }],
];

/** What the player can pay with: runes of the card's own domains (a rune gives [1], or is recycled for a Power) and Energy in the pool. */
function resources(id: string): [string, (g: GameState) => void][] {
  const d = (real[id].domains ?? []).filter((x): x is Domain => x in RUNE);
  const a: Domain = d[0] ?? 'Chaos', b: Domain = d[1] ?? a;
  return [
    ['nothing', g => { runesOf(g, 0); }],
    ['[9] in the pool, no rune', g => { runesOf(g, 0); g.players[0].pool.energy = 9; }],
    ['one rune', g => { runesOf(g, 0, a); }],
    ['two runes and [9]', g => { runesOf(g, 0, a, b); g.players[0].pool.energy = 9; }],
    ['four runes and [9]', g => { runesOf(g, 0, a, b, a, b); g.players[0].pool.energy = 9; }],
  ];
}

/** Where the card sits so that its abilities can be used: [name, place it and return its object]. */
function places(id: string): [string, (g: GameState) => ObjId][] {
  switch (real[id].type) {
    case 'Legend': return [['legend', g => setLegend(g, 0, id)], ['legend, Empowered', g => { const l = setLegend(g, 0, id); g.objects[l].empowered = 1; return l; }]];
    case 'Unit': return [['in base', g => put(g, 0, id, 'base')], ['at a battlefield', g => put(g, 0, id, 0)]];
    case 'Gear': return [['in base', g => put(g, 0, id, 'base')]];
    case 'Battlefield': return [['controlled battlefield', g => { const b = setBattlefield(g, 0, id); setController(g, 0, 0); put(g, 0, 't-u1', 0); return b; }]];
    default: return [];
  }
}

test('every listed activation of a targeting ability completes: no rollback at once and none behind an offered choice (whole pool, Deflect boards)', () => {
  assert.ok(targeting.includes(BOUNTY_HUNTER) && targeting.includes(ORB), 'the two cards the fuzzer found are in the sweep');
  assert.ok(targeting.length >= 40, `the sweep covers the pool (${targeting.length} cards)`);
  const bad: string[] = [];
  const listedCards = new Set<string>();
  let states = 0, walked = 0;
  for (const id of targeting) for (const [pn, place] of places(id)) for (const [bn, board] of boards) for (const [rn, res] of resources(id)) {
    const g = game();
    board(g);
    const obj = place(g);
    res(g);
    g.players[0].xp = 5;                                  // "Spend N XP" costs
    handCard(g, 0, 't-u1'); handCard(g, 0, 't-u2');       // "Discard a card" costs
    states++;
    for (const a of getLegalActions(g, 0)) {
      if (a.type !== 'activate' || g.objects[a.obj].zone === 'runePool') continue;
      if (a.obj === obj) listedCards.add(id);
      walked++;
      const w = walkAction(g, a, 400);
      if (w.immediate !== null) bad.push(`${real[id].name} (${pn}; ${bn}; ${rn}): ability ${a.abilityIndex} of ${real[g.objects[a.obj].cardId]?.name} is listed and rolls back: ${w.immediate}`);
      else if (w.deadEnds.length) bad.push(`${real[id].name} (${pn}; ${bn}; ${rn}): ability ${a.abilityIndex} of ${real[g.objects[a.obj].cardId]?.name} offers a choice that rolls it back: ${w.deadEnds[0]}`);
    }
  }
  assert.deepEqual(bad.slice(0, 12), [], `${bad.length} listed activation(s) roll back`);
  // the sweep is not empty-handed: most of these cards get their ability listed in some state above
  assert.ok(listedCards.has(BOUNTY_HUNTER) && listedCards.has(ORB));
  assert.ok(listedCards.size >= targeting.length * 0.6, `only ${listedCards.size} of ${targeting.length} cards ever had an ability listed (${states} states, ${walked} activations walked)`);
});

// The state of fuzz seed 790212, built directly: the legend ready, the opponent's Pouty Poro the only unit, no rune in play.
test('Bounty Hunter: with only an enemy Deflect unit to choose and nothing to pay the [A], the [T] is not listed; with a rune it is, and the [A] is paid', () => {
  const g = game();
  const poro = put(g, 1, PORO, 'base');
  const legend = setLegend(g, 0, BOUNTY_HUNTER);
  runesOf(g, 0);
  const listed = (s: GameState) => getLegalActions(s, 0).filter((a): a is Activate => a.type === 'activate' && a.obj === legend);
  assert.deepEqual(listed(g), [], 'not listed: its only target cannot be paid for');
  assert.deepEqual(getLegalActions(g, 0).map(a => a.type), ['endTurn']);
  // a friendly unit is a target that costs nothing more: listed, and the Poro is not offered
  const h = game();
  put(h, 1, PORO, 'base');
  const mine = put(h, 0, 't-u2', 'base');
  const l2 = setLegend(h, 0, BOUNTY_HUNTER);
  runesOf(h, 0);
  const r2 = step(h, { type: 'activate', player: 0, obj: l2, abilityIndex: 0 });
  assert.equal(r2.rolledBack, null);
  assert.notEqual(r2.g.pending?.kind, 'chooseTargets', 'one payable target: no prompt');
  assert.deepEqual(r2.g.chain[r2.g.chain.length - 1].targets, [[mine]]);
  // one rune to recycle for the [A]: listed, paid, and the Poro gets Ganking when it resolves
  runesOf(g, 0, 'Chaos');
  assert.equal(listed(g).length, 1);
  const r = step(g, listed(g)[0]);
  assert.equal(r.rolledBack, null, 'the listed activation is not rolled back');
  assert.deepEqual(r.g.chain[r.g.chain.length - 1].targets, [[poro]]);
  assert.equal(r.g.players[0].runesInPlay.length, 0, 'the rune was recycled for the [A] of Deflect');
  assert.equal(r.g.objects[legend].exhausted, true);
  let s = r.g;
  for (let i = 0; i < 4 && s.chain.length; i++) s = step(s, { type: 'pass', player: s.pending!.player }).g;
  assert.equal(kw(s, poro, 'Ganking'), true);
});
