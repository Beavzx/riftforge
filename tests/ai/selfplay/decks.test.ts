import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DeckPicker, pairedDeals } from '../../../src/ai/selfplay/decks.ts';
import { makeRng } from '../../../src/engine/rng.ts';

const META = join(import.meta.dirname, '../../../data/meta-decks');
const pool = ['01-azir.json', '02-vex.json', '04-rek-sai.json', '06-kai-sa.json'].map(f => join(META, f));

test('eval deals come in identical pairs (same decks, seed, first player) and pairs differ', () => {
  const picker = new DeckPicker({ mode: 'pool', pool, allowMirror: true });
  const deals = pairedDeals(picker, makeRng(7), 16, 1000);
  assert.equal(deals.length, 16);
  for (let j = 0; j < 8; j++) {
    const [a, b] = [deals[2 * j], deals[2 * j + 1]];
    assert.equal(a, b, `pair ${j} shares one deal`);
    assert.equal(a.seed, 1000 + j);
    assert.equal(a.firstPlayer, j % 2);
  }
  assert.equal(new Set(deals.map(d => d.seed)).size, 8);
  // reproducible for the same rng seed (so every eval of a step uses the same deals)
  const again = pairedDeals(new DeckPicker({ mode: 'pool', pool, allowMirror: true }), makeRng(7), 16, 1000);
  assert.deepEqual(again.map(d => d.decks.map(x => x.name)), deals.map(d => d.decks.map(x => x.name)));
});

test('an odd number of eval games leaves only the last deal unpaired', () => {
  const deals = pairedDeals(new DeckPicker({ mode: 'pool', pool, allowMirror: true }), makeRng(1), 5, 0);
  assert.equal(deals.length, 5);
  assert.equal(deals[0], deals[1]);
  assert.equal(deals[2], deals[3]);
  assert.notEqual(deals[4].seed, deals[3].seed);
});

// decks.weights (2026-12-17): practice weights tilt the first draw; the opponent stays uniform; evals ignore them
test('decks.weights: absent or empty gives the uniform draw with the same rng use; set, the first draw follows the weights', () => {
  const draws = (p: DeckPicker, seed: number, n: number) => { const r = makeRng(seed); return Array.from({ length: n }, () => p.pick(r).map(d => d.name).join('|')); };
  const plain = draws(new DeckPicker({ mode: 'pool', pool, allowMirror: true }), 3, 200);
  assert.deepEqual(draws(new DeckPicker({ mode: 'pool', pool, allowMirror: true, weights: {} }), 3, 200), plain);
  // weight 7 on one deck of four (total 10): it appears in 7/10 + 1/4 of games, each other deck in 1/10 + 1/4
  const p = new DeckPicker({ mode: 'pool', pool, allowMirror: true, weights: { '02-vex': 7 } });
  const r = makeRng(11), N = 40000, seen: Record<string, number> = {};
  for (let i = 0; i < N; i++) for (const name of new Set(p.pick(r).map(d => d.name))) seen[name] = (seen[name] ?? 0) + 1;
  const mirror = 0.7 * 0.25;
  assert.ok(Math.abs(seen['02-vex'] / N - (0.7 + 0.25 - mirror)) < 0.01, `vex share ${seen['02-vex'] / N}`);
  assert.ok(Math.abs(seen['01-azir'] / N - (0.1 + 0.25 - 0.1 * 0.25)) < 0.01, `azir share ${seen['01-azir'] / N}`);
  assert.throws(() => new DeckPicker({ mode: 'pool', pool, allowMirror: true, weights: { 'no-such-deck': 2 } }), /not in decks.pool/);
  assert.throws(() => new DeckPicker({ mode: 'pool', pool, allowMirror: true, weights: { '02-vex': 0 } }), /positive/);
});
