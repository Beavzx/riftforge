import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DeckPicker, loadDeckFile, pairedDeals, panelCycle, panelDeals, type Deal } from '../../../src/ai/selfplay/decks.ts';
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

// eval.panel (2026-12-21): the rotating schedule of the 20-deck eval panel
test('panelDeals: every cycle holds every pairing once; two cycles cover each deck of each pairing going first and second', () => {
  const POOL = join(import.meta.dirname, '../../../decks');
  const names = ['home-azir', 'home-vex', 'home-rek-sai', 'home-mordekaiser', 'pool-viktor', 'pool-ornn'];
  const decks = names.map(n => loadDeckFile(join(POOL, n + '.json')));
  const n = decks.length, P = panelCycle(n);
  assert.equal(P, 21);
  assert.equal(panelCycle(20), 210);
  const all = panelDeals(decks, 7, 0, 6 * P, 5000);
  assert.equal(all.length, 6 * P);
  assert.deepEqual(all.map(d => d.seed), [...Array(6 * P).keys()].map(j => 5000 + j));   // no two deals share shuffles
  const key = (d: Deal) => [d.decks[0].name, d.decks[1].name].sort().join(' + ');
  for (let c = 0; c < 6; c++) {
    const cyc = all.slice(c * P, (c + 1) * P);
    assert.equal(new Set(cyc.map(key)).size, P, `cycle ${c}: every pairing once`);
    assert.equal(cyc.filter(d => d.decks[0] === d.decks[1]).length, n, 'mirrors included');
  }
  // the order changes from cycle to cycle (a slice of 60 is not the same pairings every time round)
  assert.notDeepEqual(all.slice(0, P).map(key), all.slice(P, 2 * P).map(key));
  // a pair of cycles (2m, 2m + 1): the caller plays each deal twice, net in seat 0 then seat 1. Count, per pairing,
  // the games by (net's deck, net goes first)
  for (const m of [0, 1, 2]) {
    const seen = new Map<string, number>();
    for (const d of all.slice(2 * m * P, (2 * m + 2) * P)) for (const seat of [0, 1] as const) {
      const k = `${key(d)} | ${d.decks[seat].name} | ${d.firstPlayer === seat ? 'first' : 'second'}`;
      seen.set(k, (seen.get(k) ?? 0) + 1);
    }
    for (let a = 0; a < n; a++) for (let b = a; b < n; b++) for (const deck of new Set([names[a], names[b]])) for (const f of ['first', 'second']) {
      const k = `${[names[a], names[b]].sort().join(' + ')} | ${deck} | ${f}`;
      assert.equal(seen.get(k), a === b ? 2 : 1, k);
    }
    assert.equal(seen.size, (P - n) * 4 + n * 2);
  }
  // within one cycle a deck is not always the one that goes first (seats and first player are drawn per pairing)
  const first = all.slice(0, P).filter(d => d.decks[0] !== d.decks[1]).map(d => d.decks[d.firstPlayer === 0 ? 0 : 1].name === [d.decks[0].name, d.decks[1].name].sort()[0]);
  assert.ok(first.some(x => x) && first.some(x => !x));
});

test('panelDeals: a deal depends on (decks, seed, number) only, so slices join up and shards agree', () => {
  const POOL = join(import.meta.dirname, '../../../decks');
  const decks = ['home-azir', 'home-vex', 'home-rek-sai', 'home-mordekaiser', 'pool-viktor'].map(n => loadDeckFile(join(POOL, n + '.json')));
  const show = (ds: Deal[]) => ds.map(d => `${d.decks[0].name}|${d.decks[1].name}|${d.seed}|${d.firstPlayer}`);
  const whole = show(panelDeals(decks, 3, 0, 100, 0));
  assert.deepEqual([...show(panelDeals(decks, 3, 0, 37, 0)), ...show(panelDeals(decks, 3, 37, 40, 0)), ...show(panelDeals(decks, 3, 77, 23, 0))], whole);
  assert.deepEqual(show(panelDeals(decks, 3, 1_000_000, 5, 0)), show(panelDeals(decks, 3, 1_000_000, 5, 0)));
  assert.notDeepEqual(show(panelDeals(decks, 4, 0, 100, 0)), whole);   // another seed, another order
  assert.deepEqual(panelDeals(decks, 3, 50, 0, 0), []);
  assert.throws(() => panelDeals([], 3, 0, 1, 0), /at least one deck/);
  assert.throws(() => panelDeals(decks, 3, -1, 1, 0), /bad range/);
});
