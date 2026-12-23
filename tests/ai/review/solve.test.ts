// SITE-REVIEW: the prover copied from main's position suite gives the same answers on this branch's engine, on that
// suite's hand-built positions (tests/ai/position-suite/solve.test.ts on main), option by option.
//  1. a certain win this turn is found, and "end the turn" is not one
//  2. a card the opponent MIGHT hold stops the proof, though the hand they really hold cannot; with no runes to pay for
//     it the win is certain again
//  3. ending the turn into the opponent's winning hold is a certain loss; attacking their battlefield is certain to survive
//  4. the proofs do not depend on which cards the hidden zones happen to hold
//  5. a card only the opponent knows about is still a card they could hold
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { GameState, PlayerId } from '../../../src/engine/types.ts';
import { startKnownTracking } from '../../../src/engine/known.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { RollbackError } from '../../../src/ai/selfplay/env.ts';
import type { FState } from '../../../src/ai/selfplay/factored-env.ts';
import { puzzle } from '../core/puzzle.ts';
import { fullEnv, solveCtx } from '../../../src/ai/review/facts.ts';
import { prove, stopAfterHold, stopThisTurn, type FChoices, type Verdict } from '../../../src/ai/review/solve.ts';
import { reviewEnv } from '../../../src/ai/review/timeline.ts';

const envMine = reviewEnv(), envFull = fullEnv();
const BUDGET = 3000;

function board(o: { pts: [number, number]; scored0?: boolean; attacker?: string; oppRunes?: number; oppHand?: string[]; myHand?: string[]; myRunes?: number }) {
  const z = puzzle({ me: '../../decks/pool-irelia.json', opp: '../../decks/pool-irelia.json', turn: 9, noChampion: true });
  z.points(0, o.pts[0]); z.points(1, o.pts[1]);
  if (o.scored0) { z.token(0, 'Recruit', 0, { ready: false }); z.control(0, 0); z.g.battlefields[0].scoredThisTurnBy = [0]; }
  if (o.attacker) z.base(0, o.attacker); else z.token(0, 'Recruit', 'base');
  z.token(0, 'Recruit', 'base');
  z.token(1, 'Recruit', 1, { ready: false }); z.control(1, 1);
  z.runes(0, { Calm: o.myRunes ?? 0 }); z.runes(1, { Calm: o.oppRunes ?? 0 });
  if (o.myHand) z.hand(0, o.myHand);
  if (o.oppHand) z.hand(1, o.oppHand);
  startKnownTracking(z.g);
  return z.g;
}

/** every option of player 0's decision: its label, and the proof from the state it leads to */
function perOption(g: GameState, what: 'W' | 'L' | 'S', fullInfo = false): { labels: string[]; v: Verdict[] } {
  const s0: FState = { g, node: null, path: [] };
  const ch = envMine.choices(s0, 0) as FChoices;
  const labels = ch.map.map(k => ch.node.choice.options[k].label);
  const stop = what === 'W' ? stopThisTurn(g.turn) : stopAfterHold(g, 0);
  const P = what === 'W' ? { prover: 0 as PlayerId, goal: 'win' as const, stop, turn0: g.turn }
    : what === 'L' ? { prover: 1 as PlayerId, goal: 'win' as const, stop, turn0: g.turn } : { prover: 0 as PlayerId, goal: 'survive' as const, stop, turn0: g.turn };
  const v = labels.map((_, i): Verdict => {
    let kid: FState;
    try { kid = envMine.step(s0, i, ch); } catch (e) { if (e instanceof RollbackError) return 'unknown'; throw e; }
    return prove({ ...solveCtx(g, 0, envMine, envFull, false, BUDGET), ...(fullInfo ? { fullInfo: true } : {}) }, kid, P).verdict;
  });
  return { labels, v };
}
const find = (labels: string[], re: RegExp) => { const i = labels.findIndex(l => re.test(l)); assert.ok(i >= 0, `no option ${re} among ${labels.join(' | ')}`); return i; };
const root = (g: GameState, P: Parameters<typeof prove>[2]) => prove(solveCtx(g, 0, envMine, envFull, false, BUDGET), { g, node: null, path: [] }, P);

test('a certain win this turn: both Recruits into their battlefield wins, ending the turn does not', () => {
  const g = board({ pts: [7, 3], scored0: true });
  const { labels, v } = perOption(g, 'W');
  assert.equal(v[find(labels, /^Move Recruit, Recruit to .*battlefield 1/)], 'yes');
  assert.equal(v[find(labels, /^End turn/)], 'no');
  assert.ok(v.every(x => x !== 'unknown'), `every option settled: ${v.join(',')}`);
  // the root proof the page runs: a certain win is available, and its line starts with a move to their battlefield
  const r = root(g, { prover: 0, goal: 'win', stop: stopThisTurn(g.turn), turn0: g.turn });
  assert.equal(r.verdict, 'yes');
  assert.match(r.line[0], /^Move Recruit.* to .*battlefield 1/);
});

test('a card the opponent might hold stops the proof; without the runes to pay for it the win is certain', () => {
  const hot = board({ pts: [7, 3], scored0: true, attacker: 'Pit Rookie', oppRunes: 2, oppHand: ['Scuttle Crab'] });
  const a = perOption(hot, 'W');
  const solo = find(a.labels, /^Move Pit Rookie to .*battlefield 1/);
  assert.equal(a.v[solo], 'no', 'two ready runes and one unseen card: not a certain win');
  const cold = board({ pts: [7, 3], scored0: true, attacker: 'Pit Rookie', oppRunes: 0, oppHand: ['Scuttle Crab'] });
  const b = perOption(cold, 'W');
  assert.equal(b.v[find(b.labels, /^Move Pit Rookie to .*battlefield 1/)], 'yes', 'no runes: nothing in their pool can be paid for');
  // in the world they really hold, a plain full-information search does win
  assert.equal(perOption(hot, 'W', true).v[solo], 'yes');
});

test('ending the turn into their winning hold is a certain loss; attacking their battlefield is certain to survive', () => {
  const g = board({ pts: [3, 7], attacker: 'Pit Rookie' });
  const L = perOption(g, 'L'), S = perOption(g, 'S');
  const end = find(L.labels, /^End turn/), atk = find(L.labels, /^Move Pit Rookie to .*battlefield 1/);
  assert.equal(L.v[end], 'yes');
  assert.equal(L.v[atk], 'no');
  assert.equal(S.v[atk], 'yes');
  // the root proofs the page runs: not everything loses here, and a move that is certain to survive is found
  assert.notEqual(root(g, { prover: 1, goal: 'win', stop: stopAfterHold(g, 0), turn0: g.turn }).verdict, 'yes');
  const s = root(g, { prover: 0, goal: 'survive', stop: stopAfterHold(g, 0), turn0: g.turn });
  assert.equal(s.verdict, 'yes');
  // (its line may start with either unit: the Pit Rookie takes the empty battlefield and the Recruit then attacks)
  assert.match(s.line[0], /^Move /);
  assert.ok(s.line.some(l => /battlefield 1/.test(l)), s.line.join(' -> '));
});

test('the proofs do not depend on which cards the hidden zones happen to hold', async () => {
  const { determinize } = await import('../../../src/ai/determinize.ts');
  const hot = board({ pts: [7, 3], scored0: true, attacker: 'Pit Rookie', oppRunes: 2, oppHand: ['Scuttle Crab'] });
  const a = perOption(hot, 'W');
  const rng = makeRng(77);
  for (let k = 0; k < 3; k++) assert.deepEqual(perOption(determinize(hot, 0, rng, { known: true }), 'W').v, a.v, `re-dealt world ${k}`);
});

test('a card only the OPPONENT knows about is still a card they could hold', () => {
  const g = board({ pts: [7, 3], scored0: true, attacker: 'Pit Rookie', oppRunes: 2, oppHand: ['Scuttle Crab'] });
  const mine: Record<string, [string, string, number]> = {};
  for (const id of g.players[1].mainDeck) if (g.cards[g.objects[id].cardId].name === 'Discipline') mine[id] = [g.objects[id].cardId, 'mainDeck:1', 0];
  assert.ok(Object.keys(mine).length > 0, 'their deck holds Discipline');
  g.ex.known = { ...g.ex.known!, 1: mine };
  const c = perOption(g, 'W');
  assert.equal(c.v[find(c.labels, /^Move Pit Rookie to .*battlefield 1/)], 'no');
});
