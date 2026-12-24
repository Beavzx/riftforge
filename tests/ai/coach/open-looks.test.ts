// determinize on an engine that keeps a look open (the website's engine, src/engine/looks.ts on branch site-next-1217).
//
// There a player who looks at cards of a deck sees every one of them until the effect ends, also the ones a decision
// does not offer, and the engine records the look in state.ex.looks. The coach reviews website games on that engine
// (tools/engine-root.mjs) with THIS checkout's determinize, which therefore has to keep those cards where the player
// sees them (the website's own determinize does the same). This checkout's engine never writes ex.looks, so the
// record is made up here, in the website engine's format.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGame } from '../../../src/engine/index.ts';
import type { GameSetup, GameState, PlayerId } from '../../../src/engine/types.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { determinize, resampledIds } from '../../../src/ai/determinize.ts';
import { normalizeRecord } from '../../../tools/review.ts';
import { cardDb } from '../../../tools/sim-lib.ts';

const setup = normalizeRecord({ seed: 12, decks: ['decks/home-azir.json', 'decks/home-vex.json'], actions: [] }).setup;
const fresh = () => createGame({ ...setup, cardDb: cardDb() } as GameSetup);

/** `g` with a look of `player` at the top `n` cards of `owner`'s deck, as the website engine records it. */
function withLook(g: GameState, player: PlayerId, owner: PlayerId, n: number): { g: GameState; ids: string[] } {
  const ids = g.players[owner].mainDeck.slice(0, n);
  const look = { n: 1, player, owner, reveal: false, source: null, objs: ids, epochs: ids.map(id => g.objects[id].epoch ?? 0), cardIds: ids.map(id => g.objects[id].cardId) };
  return { g: { ...g, ex: { ...g.ex, looks: [look] } as GameState['ex'] }, ids };
}
const cardsAt = (g: GameState, ids: string[]) => ids.map(id => g.objects[id].cardId);
/** in how many of 40 deals do the cards at `ids` differ from the real ones */
function redealt(g: GameState, p: PlayerId, ids: string[]): number {
  const r = makeRng(77);
  let n = 0;
  for (let i = 0; i < 40; i++) if (cardsAt(determinize(g, p, r), ids).join() !== cardsAt(g, ids).join()) n++;
  return n;
}

test('open looks: the cards a player is looking at stay where they are in every world dealt for that player', () => {
  const base = fresh();
  for (const owner of [0, 1] as PlayerId[]) {
    const { g, ids } = withLook(base, 0, owner, 3);
    assert.equal(redealt(g, 0, ids), 0, `seat 0's look at seat ${owner}'s deck was re-dealt`);
    for (const id of ids) assert.ok(!resampledIds(g, 0).has(id), 'resampledIds must agree with determinize');
    // the other player does not see the look: for them those cards are dealt like the rest of the deck
    assert.ok(redealt(g, 1, ids) > 30);
    assert.ok(ids.every(id => resampledIds(g, 1).has(id)));
  }
  // without a look (this checkout's engine: always) nothing changes: the same deal, card for card
  const { g, ids } = withLook(base, 0, 0, 3);
  assert.ok(redealt(base, 0, ids) > 30);
  const strip = (x: GameState) => JSON.stringify({ ...x, cards: undefined, log: undefined, ex: { ...x.ex, looks: undefined, unit: null } });
  assert.notEqual(strip(determinize(g, 0, makeRng(5))), strip(determinize(base, 0, makeRng(5))));
  assert.equal(strip(determinize({ ...base, ex: { ...base.ex, looks: [] } as GameState['ex'] }, 0, makeRng(5))), strip(determinize(base, 0, makeRng(5))));
});

test('open looks: a card that has left the deck or changed since the look is no longer "looked at"', () => {
  const base = fresh();
  const { g, ids } = withLook(base, 0, 0, 3);
  // the first card became a new object (drawn and put back, say): its epoch moved on
  const changed: GameState = { ...g, objects: { ...g.objects, [ids[0]]: { ...g.objects[ids[0]], epoch: (g.objects[ids[0]].epoch ?? 0) + 1 } } };
  assert.ok(resampledIds(changed, 0).has(ids[0]));
  assert.ok(!resampledIds(changed, 0).has(ids[1]) && !resampledIds(changed, 0).has(ids[2]));
});
