// determinize() keeps a facedown card the deciding player may look at right now (the engine's `seeFacedown` rule:
// Scuttle Crab's "you can look at their facedown cards this turn"). Before 2026-12-27 shownTo() did not ask that rule,
// so a search world re-dealt a card that getView, the seen-card memory and the player's own observation all show
// (schema v3 review 2026-12-24: 9 of 4,504 observations of its golden games).
//  - the peeked card stays, on every deal path (plain, opts.known, opts.hid), and is not in resampledIds
//  - nothing else becomes visible: the peek is one way (the other player's worlds still re-deal the peeker's facedown
//    card), the rest of the opponent's hidden cards is still dealt, and when the turn ends the card is dealt again
//  - the observation of every world is the same (the leak test's invariant, in a state its random games rarely reach)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { game, setRunes, handCard, put, putFacedown, playAct, answer, isAsking, resolveAll, zoneOf, nextTurn, setController } from '../cards/B1/_util.ts';
import { determinize, resampledIds, type DeterminizeOptions } from '../../src/ai/determinize.ts';
import { encodeObservation } from '../../src/ai/encode/index.ts';
import { hiddenIdsFor } from '../../src/engine/hidden-ids.ts';
import { startKnownTracking } from '../../src/engine/known.ts';
import { ruleApplies } from '../../src/engine/rules.ts';
import { makeRng } from '../../src/engine/rng.ts';
import type { GameState, ObjId } from '../../src/engine/types.ts';

const SCUTTLE = 'unl-053-219', LACERATE = 'ven-127-166';
// Hidden-capable cards: a facedown object is dealt one of the owner's unseen Hidden-capable cards
const FD1 = 'rad-107-167', FD0 = 'rad-081-167', OTHERS = ['rad-095-167', 'rad-100-167', 'rad-102-167', 'rad-103-167', 'ven-066-166', 'ven-097-166'];
const N = 40;

/** P0's main phase after P0's Scuttle Crab died this turn: P0 may look at P1's facedown card `fd1`. P0 has a facedown
 *  card of its own (`fd0`), and both players hold other Hidden-capable cards in hand and deck. */
function peekState(track: boolean): { g: GameState; fd1: ObjId; fd0: ObjId } {
  let g = game();
  if (track) startKnownTracking(g);
  setRunes(g, 0, { Calm: 2, Order: 3 });
  // a facedown card stays only at a battlefield its controller holds: each player holds one, with a unit there
  setController(g, 0, 1); setController(g, 1, 0);
  put(g, 1, 't-u5', 0); put(g, 0, 't-u5', 1);
  const fd1 = putFacedown(g, 1, FD1, 0), fd0 = putFacedown(g, 0, FD0, 1);
  for (const p of [0, 1] as const) OTHERS.forEach((c, i) => put(g, p, c, i % 2 ? 'hand' : 'deckTop'));
  const crab = handCard(g, 0, SCUTTLE);
  g = resolveAll(playAct(g, 0, crab, 'base'));
  g = playAct(g, 0, handCard(g, 0, LACERATE));
  if (isAsking(g, 'chooseTargets')) g = answer(g, 'chooseTargets', crab);
  g = resolveAll(g);
  assert.equal(zoneOf(g, crab), 'trash', 'the crab died: its Deathknell resolved');
  assert.equal(g.pending?.player, 0);
  assert.deepEqual([zoneOf(g, fd1), zoneOf(g, fd0)], ['facedown', 'facedown']);
  return { g, fd1, fd0 };
}

const worlds = (g: GameState, p: 0 | 1, opts: DeterminizeOptions = {}) => Array.from({ length: N }, (_, i) => determinize(g, p, makeRng(1000 + i), opts));
const cardsOf = (ws: GameState[], id: ObjId) => new Set(ws.map(w => w.objects[id].cardId));

test('the premise: the engine shows the peeker the facedown card, and only the peeker', () => {
  const { g, fd1, fd0 } = peekState(false);
  assert.ok(ruleApplies(g, 'seeFacedown', 0, fd1));
  assert.ok(!hiddenIdsFor(g, 0).has(fd1), 'getView shows P0 the card');
  assert.ok(hiddenIdsFor(g, 1).has(fd0), "P0's own facedown card stays hidden from P1");
});

test('a facedown card the player may look at this turn is never re-dealt (plain, known and weighted deals)', () => {
  for (const track of [false, true]) {
    const { g, fd1 } = peekState(track);
    const hid = { lambda: 0.5, hand: new Map<string, number>([[FD1, 0.9]]), facedown: new Map<string, number>([[OTHERS[0], 0.9]]) };
    const paths: [string, DeterminizeOptions][] = [['plain', {}], ['hid', { hid }]];
    if (track) paths.push(['known', { known: true }], ['known + hid', { known: true, hid }]);
    for (const [name, opts] of paths) {
      const ws = worlds(g, 0, opts);
      assert.deepEqual([...cardsOf(ws, fd1)], [FD1], `${name}${track ? ' (seen-card record on)' : ''}: every world keeps the card P0 is looking at`);
      assert.ok(!resampledIds(g, 0, opts).has(fd1), `${name}: not among the ids a deal may change`);
      // the rest of P1's hidden cards is still dealt: their hand differs between worlds
      const hands = new Set(ws.map(w => g.players[1].hand.map(id => w.objects[id].cardId).join(',')));
      assert.ok(hands.size > 1, `${name}: P1's hand is still re-dealt`);
      // and the multiset of P1's cards is the real one (the kept card is not also dealt somewhere else)
      const mine = (w: GameState) => Object.values(w.objects).filter(o => o.owner === 1 && (o.zone === 'hand' || o.zone === 'mainDeck' || o.zone === 'facedown')).map(o => o.cardId).sort().join(',');
      for (const w of ws) assert.equal(mine(w), mine(g), `${name}: P1's cards are the same multiset`);
    }
  }
});

test('the peek shows nothing else: it is one way, and it ends with the turn', () => {
  const { g, fd1, fd0 } = peekState(false);
  // P1 deciding: P0's facedown card is hidden from P1 and is dealt as before
  assert.ok(cardsOf(worlds(g, 1), fd0).size > 1, "P1's worlds re-deal P0's facedown card");
  assert.ok(resampledIds(g, 1).has(fd0));
  // next turn the rule is gone: the card is hidden from P0 again, and a search without the seen-card memory deals it again
  const g2 = nextTurn(g);
  assert.equal(zoneOf(g2, fd1), 'facedown');
  assert.ok(!ruleApplies(g2, 'seeFacedown', 0, fd1) && hiddenIdsFor(g2, 0).has(fd1));
  assert.ok(cardsOf(worlds(g2, 0), fd1).size > 1, 'dealt again once P0 may no longer look');
  assert.ok(resampledIds(g2, 0).has(fd1));
});

test('every world of the peek turn encodes to the same observation as the real state', () => {
  const { g, fd1 } = peekState(true);
  const real = encodeObservation(g, 0);
  const same = (w: GameState, what: string) => {
    const o = encodeObservation(w, 0);
    assert.equal(o.nEntities, real.nEntities, what);
    assert.deepEqual(Array.from(o.cardIdx), Array.from(real.cardIdx), `${what}: the cards shown`);
    assert.deepEqual(Array.from(o.entities), Array.from(real.entities), `${what}: entity features`);
    assert.deepEqual(Array.from(o.global), Array.from(real.global), `${what}: global features`);
  };
  for (const opts of [{}, { known: true }]) worlds(g, 0, opts).slice(0, 12).forEach((w, i) => same(w, `world ${i} ${JSON.stringify(opts)}`));
  // the frame does show the card: with another card in that object the observation changes
  const other = structuredClone({ ...g, cards: undefined }) as unknown as GameState; other.cards = g.cards;
  other.objects[fd1].cardId = OTHERS[0];
  assert.notDeepEqual(Array.from(encodeObservation(other, 0).cardIdx), Array.from(real.cardIdx), 'the observation shows which card is facedown');
});
