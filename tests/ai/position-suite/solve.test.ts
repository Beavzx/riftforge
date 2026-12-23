// Position suite (docs/ai/position-suite.md): the proofs on hand-built positions whose answer is plain to read.
//  1. a certain win this turn is found, and "end the turn" is not one
//  2. a card the opponent MIGHT hold stops the proof, though the hand they really hold cannot: the search covers every
//     card of their unseen pool, not the recorded game's hand; with no runes to pay for it the win is certain again
//  3. ending the turn into the opponent's winning hold is a certain loss; attacking their battlefield is certain to survive
//  4. dominated answers: Blade Dancer's "pay [1] to ready me" with the legend ready is dominated when nobody can act
//     before "Ready me" resolves, and is not when the player holds a card to answer its own item with
//  5. the full-information route (verify.ts step 4) agrees with the certificates on 1 and 3
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyAction } from '../../../src/engine/index.ts';
import type { GameState, PlayerId } from '../../../src/engine/types.ts';
import { startKnownTracking } from '../../../src/engine/known.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { puzzle } from '../core/puzzle.ts';
import { fstateAt, liveEnv } from '../../../tools/position-suite/lib.ts';
import { classify, fullEnv, MINE_DEFAULTS, solveCtx, type Classified } from '../../../tools/position-suite/mine.ts';
import { _internals, prove, stopAfterHold, stopThisTurn } from '../../../tools/position-suite/solve.ts';
import { twins } from '../../../tools/position-suite/twins.ts';

const envMine = liveEnv(), envFull = fullEnv();
const OPTS = { ...MINE_DEFAULTS, budget: 3000, total: 100000, seed: 1, extra: false };
const idx = (c: Classified, re: RegExp) => { const i = c.labels.findIndex(l => re.test(l)); assert.ok(i >= 0, `no option ${re} among ${c.labels.join(' | ')}`); return i; };

/** Player 0 (Irelia's list) at `pts` points, to move in its main phase; battlefield 1 is held by player 1 with a 1-Might
 *  Recruit. `scored0`: player 0 holds battlefield 0 and has scored it this turn. */
function board(o: { pts: [number, number]; scored0?: boolean; attacker?: string; oppRunes?: number; oppHand?: string[]; myHand?: string[]; myRunes?: number }) {
  const z = puzzle({ me: '../../decks/pool-irelia.json', opp: '../../decks/pool-irelia.json', turn: 9, noChampion: true });
  z.points(0, o.pts[0]); z.points(1, o.pts[1]);
  if (o.scored0) { z.token(0, 'Recruit', 0, { ready: false }); z.control(0, 0); z.g.battlefields[0].scoredThisTurnBy = [0]; }
  const att = o.attacker ? z.base(0, o.attacker) : z.token(0, 'Recruit', 'base');
  const att2 = z.token(0, 'Recruit', 'base');
  z.token(1, 'Recruit', 1, { ready: false }); z.control(1, 1);
  z.runes(0, { Calm: o.myRunes ?? 0 }); z.runes(1, { Calm: o.oppRunes ?? 0 });
  if (o.myHand) z.hand(0, o.myHand);
  if (o.oppHand) z.hand(1, o.oppHand);
  startKnownTracking(z.g);
  return { g: z.g, att, att2 };
}

test('a certain win this turn: both Recruits into their battlefield wins, ending the turn does not', () => {
  // 7 points, battlefield 0 scored this turn: conquering battlefield 1 is the final point. Two 1-Might Recruits against
  // one: 2 damage kills it, its 1 damage kills one attacker, the other stays and conquers
  const { g } = board({ pts: [7, 3], scored0: true });
  const c = classify(g, [], envMine, envFull, { ...OPTS, want: { W: true } });
  const both = c.labels.findIndex(l => /^Move Recruit, Recruit to .*battlefield 1/.test(l));
  assert.ok(both >= 0, c.labels.join(' | '));
  assert.equal(c.W![both], 'yes');
  assert.equal(c.W![idx(c, /^End turn/)], 'no');
  // one Recruit alone trades with theirs: nobody is left to conquer, and the other one can still follow: also a win
  // (the order does not matter), so nothing is asserted about it beyond being settled
  assert.ok(c.W!.every(v => v !== 'unknown'), `every option settled: ${c.W!.join(',')}`);
});

test('a card the opponent might hold stops the proof; without the runes to pay for it the win is certain', () => {
  // attacker Pit Rookie (2 Might) against their Recruit (1): it wins the combat unless they play Discipline (+2 Might,
  // [2]) on the Recruit. Their real hand is a Scuttle Crab; their unseen pool holds Discipline
  const hot = board({ pts: [7, 3], scored0: true, attacker: 'Pit Rookie', oppRunes: 2, oppHand: ['Scuttle Crab'] });
  const c1 = classify(hot.g, [], envMine, envFull, { ...OPTS, want: { W: true } });
  const solo = (c: Classified) => c.labels.findIndex(l => /^Move Pit Rookie to .*battlefield 1/.test(l));
  assert.equal(c1.W![solo(c1)], 'no', 'two ready runes and one unseen card: not a certain win');
  const cold = board({ pts: [7, 3], scored0: true, attacker: 'Pit Rookie', oppRunes: 0, oppHand: ['Scuttle Crab'] });
  const c2 = classify(cold.g, [], envMine, envFull, { ...OPTS, want: { W: true } });
  assert.equal(c2.W![solo(c2)], 'yes', 'no runes: nothing in their pool can be paid for');
  // and in the world they really hold (a Scuttle Crab, two runes) a plain full-information search does win: the
  // difference between the two is exactly the cards the decider cannot see
  const s0 = fstateAt(hot.g, []);
  const ch = envMine.choices(s0, 0);
  const kid = envMine.step(s0, solo(c1), ch);
  const full = prove({ ...solveCtx(hot.g, 0, envMine, envFull, false, 3000), fullInfo: true }, kid, { prover: 0, goal: 'win', stop: stopThisTurn(hot.g.turn), turn0: hot.g.turn });
  assert.equal(full.verdict, 'yes');
});

test('ending the turn into their winning hold is a certain loss; attacking their battlefield is certain to survive', () => {
  const { g } = board({ pts: [3, 7], attacker: 'Pit Rookie' });
  const c = classify(g, [], envMine, envFull, { ...OPTS, want: { L: true } });
  const end = idx(c, /^End turn/), atk = c.labels.findIndex(l => /^Move Pit Rookie to .*battlefield 1/.test(l));
  assert.equal(c.L![end], 'yes');
  assert.equal(c.L![atk], 'no');
  assert.equal(c.S![atk], 'yes');
  // moving to the empty battlefield leaves their hold alone... but the other unit can still attack afterwards, so it
  // is not a loss yet; moving BOTH units to the empty battlefield is
  const bothAway = c.labels.findIndex(l => /^Move Pit Rookie, Recruit to .*battlefield 0/.test(l));
  if (bothAway >= 0) assert.equal(c.L![bothAway], 'yes');
  // the second route: a full-information search in the decider's own world agrees
  const s0 = fstateAt(g, []);
  const ch = envMine.choices(s0, 0);
  const stop = stopAfterHold(g, 0);
  const full = (i: number, prover: PlayerId, goal: 'win' | 'survive') => prove({ ...solveCtx(g, 0, envMine, envFull, false, 3000), fullInfo: true }, envMine.step(s0, i, ch), { prover, goal, stop, turn0: g.turn }).verdict;
  assert.equal(full(end, 1, 'win'), 'yes');
  assert.equal(full(atk, 0, 'survive'), 'yes');
});

/** Irelia in base conquers the empty battlefield 0 with the legend ready: the "Pay [1] to ready Blade Dancer?" prompt. */
function rearm(hand: string[], runes: number): GameState {
  const z = puzzle({ me: '../../decks/pool-irelia.json', opp: '../../decks/home-vex.json', turn: 7, noChampion: true });
  z.points(0, 3); z.points(1, 3);
  z.runes(0, { Calm: runes }); z.runes(1, { Calm: 0 });
  z.hand(0, hand);
  const ire = z.base(0, 'Irelia, Fervent');
  startKnownTracking(z.g);
  let g = applyAction(z.g, { type: 'move', player: 0, units: [ire], to: 0 }).state;
  for (let i = 0; i < 30 && g.pending && !/Pay \[1\] to ready Blade Dancer/.test(g.pending.prompt); i++) {
    const d = g.pending, ids = (d.options ?? []).map(o => o.id);
    g = applyAction(g, d.inStep ? { type: 'choose', player: d.player, optionIds: [ids.includes('no') ? 'no' : ids[0]] } : { type: 'pass', player: d.player }).state;
  }
  assert.match(g.pending?.prompt ?? '', /Pay \[1\] to ready Blade Dancer/);
  assert.equal(g.objects[g.players[0].legend].exhausted, false, 'the legend is ready');
  return g;
}

test('dominated: paying to ready a ready legend, when nobody can act before it resolves', () => {
  const g = rearm([], 3);
  const t = twins(g, [], envMine, envFull);
  const yes = t.labels.findIndex(l => /^Yes/.test(l)), no = t.labels.findIndex(l => /^No/.test(l));
  assert.deepEqual(t.dominated, [yes], JSON.stringify(t));
  assert.equal(t.by[yes].better, no);
  assert.equal(t.by[yes].energy + t.by[yes].runes, 1, 'one Energy poorer');
  assert.ok((t.forced?.[yes] ?? 0) > 0, 'the paid item left the chain by forced steps');
});

test('not dominated: the same payment while the player holds a card to answer its own item with', () => {
  // Discipline and the runes for it: pay, play Discipline on Irelia in response, use the legend's [A], and "Ready me"
  // readies it again. Whether that is good is strategy; it is not the same position as declining
  const g = rearm(['Discipline'], 6);
  const t = twins(g, [], envMine, envFull);
  assert.deepEqual(t.dominated, []);
});

test('the proofs do not depend on which cards the hidden zones happen to hold', async () => {
  const { determinize } = await import('../../../src/ai/determinize.ts');
  const hot = board({ pts: [7, 3], scored0: true, attacker: 'Pit Rookie', oppRunes: 2, oppHand: ['Scuttle Crab'] });
  const a = classify(hot.g, [], envMine, envFull, { ...OPTS, want: { W: true } });
  const rng = makeRng(77);
  for (let k = 0; k < 3; k++) {
    const b = classify(determinize(hot.g, 0, rng, { known: true }), [], envMine, envFull, { ...OPTS, want: { W: true } });
    assert.deepEqual(b.W, a.W, `re-dealt world ${k}`);
  }
});

test('a constructed world reaches the engine inside a play in progress (the replay base gets the same cards)', () => {
  // the engine answers an in-step decision by replaying the play from its base state: a world that only changed the
  // current state's cards would be undone by the next answer
  const g = rearm([], 3);
  assert.ok(g.ex.unit, 'the prompt is inside a play');
  const deck = g.players[1].mainDeck;
  const a = deck[0], b = deck.find(id => g.objects[id].cardId !== g.objects[a].cardId)!;
  const ca = g.objects[a].cardId, cb = g.objects[b].cardId;
  const w = _internals.withCards(g, new Map([[a, cb], [b, ca]]));
  assert.equal(w.objects[a].cardId, cb);
  assert.equal(g.objects[a].cardId, ca, 'the original state is untouched');
  const after = applyAction(w, { type: 'choose', player: 0, optionIds: ['no'] }).state;
  assert.equal(after.objects[a].cardId, cb, 'the exchanged card survives the engine\'s replay of the play');
  assert.equal(after.objects[b].cardId, ca);
});

test('a card only the OPPONENT knows about is still a card they could hold (their seen-card record pins nothing for the decider)', () => {
  // the opponent has looked at their deck: their record names where their Disciplines are. The decider has seen
  // nothing, so for it every Discipline can still be in their hand, and the win is not certain
  const hot = board({ pts: [7, 3], scored0: true, attacker: 'Pit Rookie', oppRunes: 2, oppHand: ['Scuttle Crab'] });
  const g = hot.g;
  const mine: Record<string, [string, string, number]> = {};
  for (const id of g.players[1].mainDeck) if (g.cards[g.objects[id].cardId].name === 'Discipline') mine[id] = [g.objects[id].cardId, 'mainDeck:1', 0];
  assert.ok(Object.keys(mine).length > 0, 'their deck holds Discipline');
  g.ex.known = { ...g.ex.known!, 1: mine };
  const c = classify(g, [], envMine, envFull, { ...OPTS, want: { W: true } });
  const solo = c.labels.findIndex(l => /^Move Pit Rookie to .*battlefield 1/.test(l));
  assert.equal(c.W![solo], 'no');
  // the decider's OWN record does pin: if it knows where every Discipline is (in their deck), none can be in their hand.
  // Their pool then holds no other card that stops the attack for two runes... which is not asserted here: only that
  // the proof now differs from the one above in the direction of more certainty or the same
  const g2 = board({ pts: [7, 3], scored0: true, attacker: 'Pit Rookie', oppRunes: 2, oppHand: ['Scuttle Crab'] }).g;
  const own: Record<string, [string, string, number]> = {};
  for (const id of g2.players[1].mainDeck) if (g2.cards[g2.objects[id].cardId].name === 'Discipline') own[id] = [g2.objects[id].cardId, 'mainDeck:1', 0];
  g2.ex.known = { ...g2.ex.known!, 0: own };
  const c2 = classify(g2, [], envMine, envFull, { ...OPTS, want: { W: true } });
  assert.notEqual(c2.W![solo], 'unknown');
});
