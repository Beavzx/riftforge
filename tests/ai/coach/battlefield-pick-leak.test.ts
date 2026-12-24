// COACH / search: a private battlefield pick stays private.
//
// With battlefieldSelection 'choose' (every website game) each player picks one of their three battlefields; the picks
// are hidden and simultaneous. The engine asks seat 0 first and keeps the answer only in the replay unit
// (state.ex.unit.actions) until everyone has chosen (src/engine/turn.ts chooseBattlefields). So when seat 1 decides,
// the state holds seat 0's pick, and a set-aside battlefield object's id says which card it is (the objects are made
// in decklist order, and decklists are open). Until 2026-12-21 determinize() copied the unit's actions as they were:
// every world a search sampled for seat 1 replayed seat 0's TRUE pick, so the review of seat 1's pick (and any search
// from that seat) knew something the player could not. Now the earlier picks are dealt like any other hidden card:
// uniformly from the three in a sampled world, the first in the coach's canonical state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGame, applyAction, getLegalActions, getView } from '../../../src/engine/index.ts';
import type { Action, GameSetup, GameState, PlayerId } from '../../../src/engine/types.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { determinize } from '../../../src/ai/determinize.ts';
import { analyseNet, publicState } from '../../../src/ai/coach/index.ts';
import { encodeObservation } from '../../../src/ai/encode/index.ts';
import { NNCoach } from '../../../src/ai/selfplay/nn-evaluator.ts';
import { HashEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import { netDecisions, normalizeRecord, withKnownTracking } from '../../../tools/review.ts';
import type { GameRecord } from '../../../src/net/record.ts';
import { cardDb } from '../../../tools/sim-lib.ts';

const deckOf = (file: string) => normalizeRecord({ seed: 1, decks: [file, file], actions: [] }).setup.players[0].deck;
const SETUP: Omit<GameSetup, 'cardDb'> = { seed: 21, battlefieldSelection: 'choose', firstPlayer: 0, enforceBanlist: false,
  players: [{ name: 'A', deck: deckOf('decks/home-azir.json') }, { name: 'B', deck: deckOf('decks/home-vex.json') }] };
const pick = (p: PlayerId, id: string): Action => ({ type: 'choose', player: p, optionIds: [id] });
const coach = () => new NNCoach(new HashEvaluator(), 1, { ...DEFAULT_SEARCH, fullProb: 1 });

/** The game at seat 1's battlefield pick, after seat 0 privately picked its k-th battlefield. */
function atSecondPick(k: number): { g: GameState; picked: string; cands: string[] } {
  const g0 = withKnownTracking(createGame({ ...SETUP, cardDb: cardDb() } as GameSetup));
  assert.equal(g0.pending?.kind, 'chooseBattlefield');
  assert.equal(g0.pending?.player, 0);
  const cands = g0.pending!.options!.map(o => o.id);
  assert.equal(cands.length, 3);
  const g = applyAction(g0, pick(0, cands[k])).state;
  assert.equal(g.pending?.kind, 'chooseBattlefield');
  assert.equal(g.pending?.player, 1);
  return { g, picked: g0.objects[cands[k]].cardId, cands: cands.map(id => g0.objects[id].cardId) };
}

/** Seat 0's battlefield (card id) once seat 1 has picked too, in the given world. */
function seat0Battlefield(world: GameState): string {
  const mine = getLegalActions(world, 1).find(a => a.type === 'choose')!;
  const after = applyAction(world, mine).state;
  const bf = after.battlefields.find(b => b.owner === 0);
  assert.ok(bf, 'seat 0 has no battlefield after both picks');
  return after.objects[bf.objId].cardId;
}

test('chosen battlefields: at seat 1\'s pick, seat 1 sees the same game whatever seat 0 picked', () => {
  const a = atSecondPick(0), b = atSecondPick(2);
  assert.notEqual(a.picked, b.picked);
  assert.deepEqual(getView(b.g, 1), getView(a.g, 1));
  assert.deepEqual(encodeObservation(b.g, 1), encodeObservation(a.g, 1));
  // underneath they differ: played on, seat 0's battlefield is the one it picked
  assert.equal(seat0Battlefield(a.g), a.picked);
  assert.equal(seat0Battlefield(b.g), b.picked);
});

test('chosen battlefields: the worlds a search samples for seat 1 do not carry seat 0\'s pick', () => {
  for (const k of [0, 1, 2]) {
    const { g, picked, cands } = atSecondPick(k);
    const seen = new Map<string, number>();
    const r = makeRng(1000 + k);
    const N = 300;
    for (let i = 0; i < N; i++) {
      const c = seat0Battlefield(determinize(g, 1, r));
      seen.set(c, (seen.get(c) ?? 0) + 1);
    }
    // each of seat 0's three battlefields, about a third of the worlds each (binomial sd at 300 is 8: 60..140 is 5 sd)
    assert.deepEqual([...seen.keys()].sort(), cands.slice().sort(), `true pick ${picked}: sampled ${JSON.stringify([...seen])}`);
    for (const [c, n] of seen) assert.ok(n >= 60 && n <= 140, `true pick ${picked}: ${c} in ${n} of ${N} worlds`);
    // with the seen-card memory kept (search.knownCards, and the coach's publicState), the same
    const withKnown = new Set<string>();
    for (let i = 0; i < 60; i++) withKnown.add(seat0Battlefield(determinize(g, 1, r, { known: true })));
    assert.equal(withKnown.size, 3);
    // the search env's own path (FactoredEnv.determinize) is the same function
    const env = new FactoredEnv({}, {});
    const viaEnv = new Set<string>();
    for (let i = 0; i < 60; i++) viaEnv.add(seat0Battlefield(env.game(env.determinize(env.root(g), 1, r))));
    assert.equal(viaEnv.size, 3);
  }
});

test('chosen battlefields: seat 0 deciding first, and every later decision, is dealt as before', () => {
  // nothing to hide at seat 0's own pick, and once both have picked the battlefields are public
  const g0 = createGame({ ...SETUP, cardDb: cardDb() } as GameSetup);
  const d0 = determinize(g0, 0, makeRng(5));
  assert.deepEqual(d0.ex.unit?.actions, g0.ex.unit?.actions);
  const { g } = atSecondPick(1);
  const both = applyAction(g, getLegalActions(g, 1).find(a => a.type === 'choose')!).state;
  assert.equal(both.battlefields.length, 2);
  for (const p of [0, 1] as PlayerId[]) {
    const d = determinize(both, p, makeRng(6));
    assert.deepEqual(d.battlefields, both.battlefields);
    assert.deepEqual(d.ex.unit?.actions ?? null, both.ex.unit?.actions ?? null);
    for (const b of both.battlefields) assert.equal(d.objects[b.objId].cardId, both.objects[b.objId].cardId);
  }
});

test('chosen battlefields: the coach reviews seat 1\'s pick the same whatever seat 0 picked', async () => {
  const a = atSecondPick(0), b = atSecondPick(2);
  // what the coach works from is one state
  const pa = publicState(a.g, 1), pb = publicState(b.g, 1);
  assert.deepEqual(pb.ex.unit?.actions, pa.ex.unit?.actions);
  const strip = (g: GameState) => { const { log: _l, cards: _c, ex, ...rest } = g; void _l; void _c; return { ...rest, ex: { ...ex, unit: null } }; };
  assert.deepEqual(strip(pb), strip(pa));
  assert.deepEqual(strip(pb.ex.unit!.base), strip(pa.ex.unit!.base));
  const mine = getLegalActions(a.g, 1).filter(x => x.type === 'choose');
  assert.equal(mine.length, 3);
  const run = (g: GameState) => analyseNet(g, 1, { nn: coach(), sims: 48, lineSims: 0 }, { include: [mine[1]], handSamples: 0, seed: 3 }).then(x => ({ ...x, ms: 0 }));
  const ra = await run(a.g), rb = await run(b.g);
  assert.equal(ra.trivial, false);
  assert.equal(ra.candidates.length, 3);
  assert.ok(ra.played?.found, 'the pick played was not found among the options');
  assert.deepEqual(rb, ra);
  assert.equal(JSON.stringify(rb), JSON.stringify(ra));
});

test('chosen battlefields: tools/review from seat 1 gives the same first decision for both of seat 0\'s picks', async () => {
  const rec = (k: number): GameRecord => {
    const { g } = atSecondPick(k);
    const g0 = createGame({ ...SETUP, cardDb: cardDb() } as GameSetup);
    const mine = getLegalActions(g, 1).filter(x => x.type === 'choose')[0];
    return { format: 'riftforge-game/1', setup: JSON.parse(JSON.stringify(SETUP)), actions: [pick(0, g0.pending!.options![k].id), mine], you: 1, source: 'sim' };
  };
  const run = async (k: number) => (await netDecisions(rec(k), 1, { nn: coach(), sims: 32, lineSims: 0, handSamples: 0 })).decisions;
  const da = await run(0), db = await run(2);
  assert.equal(da.length, 1);
  assert.equal(da[0].kind, 'chooseBattlefield');
  assert.equal(da[0].index, 1);
  assert.deepEqual(db, da);
});
