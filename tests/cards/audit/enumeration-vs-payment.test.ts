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

// ---------------------------------------------------------------- later target groups and Deflect (CR 355.16, 809)

import { runesOf, walkAction, canPlay, canActivate, activate, setLegend, getLegalActions, choose, play } from './util.ts';
import type { GameState, ObjId, PlayerId } from '../../../src/engine/types.ts';

const FALLING_STAR = 'ogn-029-298', STEEL_PAWS = 'ven-043-166', VEX = 'unl-150-219', DEFIANT_DANCE = 'sfd-196-221', VOID_ASSAULT = 'unl-202-219';
const STAR_CROSSED = 'unl-128-219', RAMPAGE = 'ven-083-166', SWITCHEROO = 'sfd-145-221', TOMB = 'ven-164-166', HEART = 'ven-155-166', VOIDREAVER = 'unl-201-219';

/** Every in-step path of the listed play of `obj` completes: no rollback anywhere. */
function assertNoDeadEnd(g: GameState, p: PlayerId, obj: ObjId): void {
  for (const a of listedPlays(g, p, obj)) {
    const w = walkAction(g, a);
    assert.equal(w.immediate, null, `listed play rolled back at once: ${w.immediate}`);
    assert.ok(w.completes, 'some sequence of choices completes the play');
    assert.deepEqual(w.deadEnds, [], 'no offered choice rolls the play back');
  }
}

test('Falling Star: a lone enemy unit with Deflect must be paid for twice — not listed with power for one Deflect only', () => {
  let g = game();
  put(g, 1, STEEL_PAWS, 'base');                      // the only unit on the board: both "Deal 3 to a unit" must choose it
  const fs = handCard(g, 0, FALLING_STAR);            // [2][F][F]
  runesOf(g, 0, 'Fury', 'Fury', 'Mind');              // [2] + [F][F] + one [A] for Deflect: the second Deflect can't be paid
  assert.equal(canPlay(g, 0, fs), false, 'no way to fill both targets at a payable total');
  runesOf(g, 0, 'Fury', 'Fury', 'Mind', 'Mind');      // now both Deflects are payable
  assert.equal(canPlay(g, 0, fs), true);
  assertNoDeadEnd(g, 0, fs);
  const r = step(g, { type: 'playCard', player: 0, obj: fs });
  assert.equal(r.rolledBack, null);
  assert.deepEqual(r.events.find(e => e.type === 'spellFinalized')!.paid, { energy: 2, power: 4 }, '[2][F][F] + [A][A] (Deflect, chosen twice)');
});

test('Falling Star: with a second unit to choose, only the affordable second target is offered', () => {
  let g = game();
  const paws = put(g, 1, STEEL_PAWS, 'base');
  const other = put(g, 1, 't-u3', 'base');
  const fs = handCard(g, 0, FALLING_STAR);
  runesOf(g, 0, 'Fury', 'Fury', 'Mind');              // one Deflect payable
  assert.equal(canPlay(g, 0, fs), true);
  assertNoDeadEnd(g, 0, fs);
  let s = step(g, { type: 'playCard', player: 0, obj: fs }).g;
  s = choose(s, paws);                                // first target: the Deflect unit ([A])
  assert.deepEqual(s.pending?.kind === 'chooseTargets' ? s.pending.options!.map(o => o.id) : [other], [other], 'the Deflect unit is not offered a second time');
});

test('Defiant Dance: two enemy units with Deflect and power for one — not listed (it needs two different units)', () => {
  let g = game();
  put(g, 1, VEX, 0); put(g, 1, STEEL_PAWS, 'base');
  const dd = handCard(g, 0, DEFIANT_DANCE);           // [1][Calm or Chaos]
  runesOf(g, 0, 'Chaos', 'Chaos');                    // [1] + [C] + one [A]
  assert.equal(canPlay(g, 0, dd), false);
  runesOf(g, 0, 'Chaos', 'Chaos', 'Chaos');
  assert.equal(canPlay(g, 0, dd), true);
  assertNoDeadEnd(g, 0, dd);
});

test('Void Assault / Star-Crossed / Rampage: the enemy unit is the second target — its Deflect counts for legality', () => {
  // (a rune pays [1] and is then recycled for power, so the Energy comes from the pool here and the runes are the power)
  for (const [card, energy, doms] of [[VOID_ASSAULT, 2, ['Chaos']], [STAR_CROSSED, 3, ['Chaos']], [RAMPAGE, 3, []]] as const) {
    let g = game();
    put(g, 0, 't-u3', 'base');
    put(g, 1, VEX, 0);                                // the only enemy unit: Deflect
    const c = handCard(g, 0, card);
    g.players[0].pool.energy = energy;
    runesOf(g, 0, ...doms);                           // exactly its own power cost: nothing left for Deflect
    assert.equal(canPlay(g, 0, c), false, `${card}: the only enemy target can't be paid for`);
    runesOf(g, 0, ...doms, 'Mind');                   // one more rune pays the [A]
    assert.equal(canPlay(g, 0, c), true, `${card}: payable with one more rune`);
    assertNoDeadEnd(g, 0, c);
  }
});

test('Switcheroo at Sandswept Tomb: the pair that is payable (friendly unit there: [A] less; enemy Deflect: [A] more) is the one offered', () => {
  let g = game();
  setBattlefield(g, 1, TOMB);
  const k = put(g, 0, 't-u4', 0), i = put(g, 0, 't-u3', 0);      // two friendly units at the other battlefield
  const z = put(g, 0, 't-u5', 1), v = put(g, 1, VEX, 1);         // at the Tomb: a friendly unit and an enemy Vex (Deflect)
  const sw = handCard(g, 0, SWITCHEROO);                         // [2][C][C], Chaos
  runesOf(g, 0, 'Body', 'Body', 'Body', 'Body', 'Chaos');        // one Chaos rune: [C][C] is not payable without the Tomb
  assert.equal(canPlay(g, 0, sw), true, 'payable through the Tomb pair');
  assertNoDeadEnd(g, 0, sw);
  const r = step(g, { type: 'playCard', player: 0, obj: sw });
  assert.equal(r.rolledBack, null);
  // one legal answer (both units at the Tomb): chosen without a prompt
  const fin = r.events.find(e => e.type === 'spellFinalized')!;
  assert.deepEqual(fin.paid, { energy: 2, power: 2 }, '[2] + [C] (one [C] off at the Tomb) + [A] (Deflect)');
  assert.deepEqual([...r.g.chain[r.g.chain.length - 1].targets[0]].sort(), [z, v].sort());
  void k; void i;
});

test('Heart of the Tempest: an enemy unit whose Deflect can\'t be paid is not offered as the target; with nothing else to choose it isn\'t listed', () => {
  let g = game();
  const legend = setLegend(g, 0, HEART);
  g.objects[legend].empowered = 1;
  const mine = put(g, 0, 't-u2', 'base');
  const vex = put(g, 1, VEX, 0);
  runesOf(g, 0);
  assert.equal(canActivate(g, 0, legend), true);
  let s = activate(g, 0, legend);
  // the friendly unit is the only payable target: chosen without a prompt (before the audit Vex was offered and rolled back)
  assert.notEqual(s.pending?.kind, 'chooseTargets');
  assert.deepEqual(s.chain[s.chain.length - 1].targets, [[mine]]);
  // with a rune for the [A], Vex is a choice again
  runesOf(g, 0, 'Chaos');
  s = activate(g, 0, legend);
  assert.deepEqual(s.pending!.options!.map(o => o.id).sort(), [mine, vex].sort());
  // only Deflect enemies on the board and no power: not listed at all
  let h = game();
  const l2 = setLegend(h, 0, HEART);
  h.objects[l2].empowered = 1;
  put(h, 1, VEX, 0);
  runesOf(h, 0);
  assert.equal(canActivate(h, 0, l2), false);
});

test('Voidreaver "Spend 1 XP, [T]: Buff a unit": same rule for Deflect', () => {
  let g = game();
  const legend = setLegend(g, 0, VOIDREAVER);
  g.players[0].xp = 3;
  put(g, 1, VEX, 0);
  runesOf(g, 0);
  assert.equal(getLegalActions(g, 0).some(a => a.type === 'activate' && a.obj === legend && a.abilityIndex === 1), false, 'the only unit is an enemy with Deflect');
  put(g, 0, 't-u2', 'base');
  assert.equal(getLegalActions(g, 0).some(a => a.type === 'activate' && a.obj === legend && a.abilityIndex === 1), true);
});

// Found by the deploy gate's hunter (job J2, 2026-12-23; seed 4002183, Kennen against Sett): the optional additional
// cost of a card's script was offered against the play's cost without the Deflect of the targets already chosen, so
// "yes" could be an answer that undid the whole play ("cannot pay 3 A B").
test('Rampage: with Power for the enemy unit\'s Deflect only, the optional [C] is not offered; with Power for both it is', () => {
  const setup = (...doms: ('Body' | 'Mind')[]) => {
    const g = game();
    const mine = put(g, 0, 't-u3', 'base');
    const theirs = put(g, 1, VEX, 0);                 // the only enemy unit: Deflect
    const c = handCard(g, 0, RAMPAGE);
    g.players[0].pool.energy = 3;
    runesOf(g, 0, ...doms);
    return { g, mine, theirs, c };
  };
  // one Body rune: it can be recycled for the [A] of Deflect or for the [C], not for both
  const one = setup('Body');
  assert.equal(canPlay(one.g, 0, one.c), true);
  assertNoDeadEnd(one.g, 0, one.c);
  let g = play(one.g, 0, one.c);                    // one unit each side: the targets need no decision
  assert.notEqual(g.pending?.kind, 'optional', 'the [C] is not asked');
  assert.equal(g.chain.length, 1, 'and the play is on the chain, paid for');
  assert.equal(g.players[0].runesInPlay.length, 0, 'the rune went to the Deflect');
  // two Body runes: both can be paid, so it is asked
  const two = setup('Body', 'Body');
  assertNoDeadEnd(two.g, 0, two.c);
  g = play(two.g, 0, two.c);
  assert.equal(g.pending?.kind, 'optional');
  assert.match(g.pending!.prompt, /Pay \[C\] as an additional cost/);
  g = choose(g, 'yes');
  assert.equal(g.chain.length, 1);
  assert.equal(g.players[0].runesInPlay.length, 0, 'both runes recycled: the [A] and the [C]');
});
