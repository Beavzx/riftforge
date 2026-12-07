// Seen-card memory (src/engine/known.ts) in the engine and the determiniser (src/ai/determinize.ts, opts.known =
// search.knownCards / SearchOptions.knownCards / AnalyseOptions.knownCards):
//  - the record changes nothing else: a game with it is the same game (states, events, views) as one without
//  - its visibility rule is exactly hiddenIdsFor's
//  - with opts.known every card the player knows stays where they know it (exact deck positions, recycle groups, hand)
//  - a determinisation never fixes a card the player has not seen, and the other players' records are rewritten to the
//    dealt world (a search never reads another player's true private knowledge)
//  - determinism: the same rng gives the same world; without opts.known the deal is the one before the record existed
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGame, applyAction, getLegalActions, getView } from '../../src/engine/index.ts';
import { startKnownTracking, hiddenFromViewer, visibilityOf } from '../../src/engine/known.ts';
import { hiddenIdsFor } from '../../src/engine/hidden-ids.ts';
import { determinize, resampledIds } from '../../src/ai/determinize.ts';
import { makeRng } from '../../src/engine/rng.ts';
import { cardDb, loadMetaDecks } from '../../tools/sim-lib.ts';
import type { Action, GameState, PlayerId } from '../../src/engine/types.ts';
import { P0, P1 } from '../conformance/harness.ts';
import { known, rebuked, sanctumKeepBoth, tracked, castScripted, until, choose } from '../cards/_known.ts';
import { put, move } from '../conformance/harness.ts';
import { setLegend } from '../riftjudge/r11701.helpers.ts';
const canon = (x: unknown): string => JSON.stringify(x, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v));
const withoutKnown = (g: GameState): string => { const { cards: _c, ex, ...rest } = g; const { known: _k, unit, ...exr } = ex; void _c; void _k; return canon({ ...rest, ex: { ...exr, unit: unit ? { actions: unit.actions, base: withoutKnownObj(unit.base) } : null } }); };
const withoutKnownObj = (g: GameState): unknown => JSON.parse(withoutKnown(g));

/** random-policy games over the meta decks: [state, action] pairs, with and without the record */
function* games(seeds: number, steps = 400): Generator<{ seed: number; g: GameState; h: GameState; a: Action }> {
  const decks = loadMetaDecks();
  for (let seed = 1; seed <= seeds; seed++) {
    const rng = makeRng(seed * 31 + 7);
    const mk = () => createGame({ seed, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: (seed % 2) as 0 | 1, enforceBanlist: false,
      players: [{ name: 'A', deck: decks[seed % decks.length].deck }, { name: 'B', deck: decks[(seed * 7 + 3) % decks.length].deck }] });
    let g = mk(), h = mk();
    startKnownTracking(h);
    for (let step = 0; step < steps && g.winner === null && g.turn <= 40 && g.pending; step++) {
      const legal = getLegalActions(g, g.pending.player).filter(x => x.type !== 'concede');
      if (!legal.length) break;
      const np = legal.filter(x => x.type !== 'endTurn' && x.type !== 'pass');
      const pool = np.length && rng() < 0.8 ? np : legal;
      const a = pool[Math.floor(rng() * pool.length)];
      yield { seed, g, h, a };
      let r1, r2;
      try { r1 = applyAction(g, a); } catch { break; }
      r2 = applyAction(h, a);
      assert.equal(canon(r2.events), canon(r1.events), `events differ with the record (seed ${seed} step ${step})`);
      g = r1.state; h = r2.state;
    }
  }
}

test('the record changes nothing else: states (minus ex.known), events, views and legal actions are identical', () => {
  let n = 0;
  for (const { g, h } of games(6)) {
    assert.equal(g.ex.known, undefined);
    assert.ok(h.ex.known);
    assert.equal(withoutKnown(h), withoutKnown(g));
    if (n % 7 === 0) for (const v of [0, 1] as const) assert.equal(canon(getView(h, v)), canon(getView(g, v)));
    if (g.pending) assert.equal(canon(getLegalActions(h, h.pending!.player)), canon(getLegalActions(g, g.pending.player)));
    n++;
  }
  assert.ok(n > 500, `${n} states`);
});

test('hiddenFromViewer (the record\'s visibility rule) is exactly hiddenIdsFor', () => {
  let n = 0;
  for (const { h } of games(4, 300)) for (const v of [0, 1] as const) {
    const hid = hiddenIdsFor(h, v); const vis = visibilityOf(h, v);
    for (const id in h.objects) assert.equal(hiddenFromViewer(h, vis, v, id), hid.has(id), `${id} for ${v}`);
    n++;
  }
  assert.ok(n > 300);
});

test('every recorded entry is true and hidden from its observer (random games)', () => {
  let entries = 0;
  for (const { h } of games(8, 500)) for (const v of [0, 1] as const) {
    const masked = h.ex.cancelFor !== undefined && h.ex.cancelFor !== v && h.pending?.inStep;
    if (masked) continue;
    const hid = hiddenIdsFor(h, v);
    for (const [id, [c]] of Object.entries(h.ex.known![v])) {
      entries++;
      assert.ok(hid.has(id), `${id} is visible to ${v}`);
      if (c !== null) assert.equal(h.objects[id].cardId, c);
    }
  }
  assert.ok(entries > 1000, `${entries} entries`);
});

// ---------------------------------------------------------------- determiniser

const N = 24;
function worlds(g: GameState, p: PlayerId, known: boolean, seed = 5): GameState[] {
  return Array.from({ length: N }, (_, i) => determinize(g, p, makeRng(seed * 1000 + i), { known }));
}

test('determinize known: the Sanctum top cards keep their card and order; without it they are re-dealt', () => {
  const { g, first, second } = sanctumKeepBoth('V(1)', 'V(2)');
  // make the rest of the deck distinguishable so a re-deal is visible
  for (const [i, id] of g.players[0].mainDeck.entries()) if (i >= 2) g.objects[id].cardId = i % 2 ? 'cf-v5' : 'cf-v6';
  for (const w of worlds(g, P0, true)) {
    assert.equal(w.objects[first].cardId, g.objects[first].cardId);
    assert.equal(w.objects[second].cardId, g.objects[second].cardId);
  }
  const off = worlds(g, P0, false);
  assert.ok(off.some(w => w.objects[first].cardId !== g.objects[first].cardId), 'without opts.known the top is re-dealt');
  // the opponent never saw them: its worlds re-deal P0's top cards (no knowledge fixed that P1 doesn't have)
  const opp = worlds(g, P1, true);
  assert.ok(opp.some(w => w.objects[first].cardId !== g.objects[first].cardId), "P1's worlds do not fix P0's private look");
  // P0's record inside P1's worlds names the dealt cards, never the true ones
  for (const w of opp) for (const [id, [c]] of Object.entries(w.ex.known![0])) if (c !== null) assert.equal(c, w.objects[id].cardId);
  assert.ok(opp.some(w => w.ex.known![0][first]?.[0] !== g.objects[first].cardId), 'P0 "knows" whatever the world dealt');
  // resampledIds mirrors it
  assert.ok(!resampledIds(g, P0, { known: true }).has(first) && resampledIds(g, P0).has(first));
  assert.ok(resampledIds(g, P1, { known: true }).has(first));
});

test('determinize known: a card bounced to the opponent\'s hand is in that hand in every world (on a random member)', () => {
  const { g, u } = rebuked('V(4)');
  // give P1 a mixed hand and deck so the re-deal can move things
  for (let i = 0; i < 4; i++) put(g, P1, `V(${6 + i})`, 'hand');
  for (const [i, id] of g.players[1].mainDeck.entries()) g.objects[id].cardId = ['cf-v5', 'cf-v6', 'cf-v7'][i % 3];
  const cid = g.objects[u].cardId;
  let moved = 0;
  for (const w of worlds(g, P0, true)) {
    const inHand = w.players[1].hand.filter(id => w.objects[id].cardId === cid);
    assert.ok(inHand.length >= 1, 'the known card stays in the hand');
    const k = Object.entries(w.ex.known![0]).filter(([, e]) => e[1] === 'hand:1');
    assert.equal(k.length, 1); assert.equal(w.objects[k[0][0]].cardId, cid, 're-anchored onto the object that holds it');
    if (k[0][0] !== u) moved++;
  }
  assert.ok(moved > 0, 'the known card is dealt to a random member of the hand, not always the real object');
  const off = worlds(g, P0, false);
  assert.ok(off.some(w => !w.players[1].hand.some(id => w.objects[id].cardId === cid)), 'without opts.known it can leave the hand');
});

test('determinize known: a recycle group keeps its cards within the group positions', () => {
  // Void Burrower reveals two, plays none: both recycled together (a group known to both players)
  const g = vbNone(tracked());
  for (const [i, id] of g.players[0].mainDeck.entries()) if (!g.ex.known![0][id]) g.objects[id].cardId = ['cf-v5', 'cf-v6', 'cf-v7'][i % 3];
  const grp = Object.entries(g.ex.known![0]).filter(([, e]) => e[2] > 0).map(([id]) => id);
  assert.equal(grp.length, 2);
  const cards = grp.map(id => g.objects[id].cardId).sort();
  let swapped = 0;
  for (const v of [P0, P1]) for (const w of worlds(g, v, true)) {
    assert.deepEqual(grp.map(id => w.objects[id].cardId).sort(), cards, 'the group holds its known cards');
    if (w.objects[grp[0]].cardId !== g.objects[grp[0]].cardId) swapped++;
    for (const [id, [c]] of Object.entries(w.ex.known![v])) if (c !== null) assert.equal(w.objects[id].cardId, c);
  }
  assert.ok(swapped > 0, 'their order inside the group is re-dealt');
});

function vbNone(g: GameState): GameState {
  setLegend(g, P0, 'Void Burrower');
  put(g, P0, 'V(1)', 'deckTop'); put(g, P0, 'V(2)', 'deckTop');
  g = move(g, P0, [put(g, P0, 'V(3)', 'base')], 1);
  g = until(g, 'optional'); g = choose(g, 'yes');
  g = until(g, 'chooseCards'); g = choose(g);
  return until(g, 'mainAction');
}

test('determinize: the same rng gives the same world (with and without opts.known)', () => {
  const { g } = sanctumKeepBoth();
  for (const kn of [false, true]) for (const p of [P0, P1]) {
    const a = determinize(g, p, makeRng(77), { known: kn }), b = determinize(g, p, makeRng(77), { known: kn });
    assert.equal(canon({ ...a, cards: null }), canon({ ...b, cards: null }));
  }
});

test('determinize without opts.known deals exactly as before the record existed (same cards, same rng draws)', () => {
  let n = 0;
  for (const { g, h } of games(3, 250)) {
    if (n++ % 5) continue;
    for (const p of [0, 1] as const) {
      const a = determinize(g, p, makeRng(n)), b = determinize(h, p, makeRng(n));
      for (const id in a.objects) assert.equal(b.objects[id].cardId, a.objects[id].cardId);
      assert.equal(b.rng, a.rng);
    }
  }
});

test('a revealed top card: both players\' worlds keep it; P1 then follows it into P0\'s hand', () => {
  let g = tracked();
  const top = put(g, P0, 'V(5)', 'deckTop');
  for (const [i, id] of g.players[0].mainDeck.entries()) if (id !== top) g.objects[id].cardId = ['cf-v6', 'cf-v7'][i % 2];
  g = castScripted(g, P0, 'kt-peek', 'Peek');
  for (const v of [P0, P1]) for (const w of worlds(g, v, true)) assert.equal(w.objects[top].cardId, 'cf-v5');
  g = castScripted(g, P0, 'kt-draw', 'Draw One');
  for (let i = 0; i < 3; i++) put(g, P0, 'V(8)', 'hand');
  for (const w of worlds(g, P1, true)) assert.ok(w.players[0].hand.some(id => w.objects[id].cardId === 'cf-v5'));
  assert.deepEqual(known(g, P1).map(k => k.zone), ['hand:0']);
});
