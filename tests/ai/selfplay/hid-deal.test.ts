// search.hidDeal (src/ai/determinize.ts opts.hid, src/ai/selfplay/hid-deal.ts, mcts.ts): the weighted deal of the
// opponent's hidden hand / facedown cards from the hidden-card head's predictions on the root observation.
//  - off (absent / λ 0) is bit-identical: the determiniser deals the golden worlds recorded on main d0e1b38 with the same
//    rng draws, and the search gives the golden results of the shipped search (edge-keys-golden.json); λ > 0 with an
//    evaluator or server without the head is identical too (it falls back to the uniform deal)
//  - the weighted deal keeps every zone's size and the pool's multiset, gives facedown objects Hidden-capable cards, puts
//    a predicted card in the hand / facedown far more often, never rules a card out, is deterministic for a seed, and
//    composes with opts.known (known cards stay put whatever the predictions say)
//  - leak safety: the predictions come from the root observation only (one head request per search), so they are the
//    same in every determinisation of the real state, and changing the opponent's true hidden cards changes nothing
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { applyAction, getLegalActions } from '../../../src/engine/index.ts';
import type { GameState, PlayerId } from '../../../src/engine/types.ts';
import { determinize, hidCopyWeight, HID_MIN_FRAC, type DeterminizeOptions, type HidDeal } from '../../../src/ai/determinize.ts';
import { encodeObservation, ENTITY } from '../../../src/ai/encode/index.ts';
import { cardIdxOf } from '../../../src/ai/encode/cards.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { EngineEnv, type SearchEnv } from '../../../src/ai/selfplay/env.ts';
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import { HashEvaluator, type EvalOptions, type EvalRequest, type EvalResult } from '../../../src/ai/selfplay/evaluator.ts';
import { Mcts } from '../../../src/ai/selfplay/mcts.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { hidDealFromObs } from '../../../src/ai/selfplay/hid-deal.ts';
import { detPositions, detRows, worldHash } from './_det-golden.ts';
import { goldenRows } from './_edge-golden.ts';
import { newGame, samplePositions } from './_util.ts';
import { rebuked } from '../../cards/_known.ts';
import { put } from '../../conformance/harness.ts';
import { P0, P1 } from '../../conformance/harness.ts';

const DET_GOLDEN = new URL('./fixtures/determinize-golden.json', import.meta.url);
const EDGE_GOLDEN = new URL('./fixtures/edge-keys-golden.json', import.meta.url);

const isHideable = (g: GameState, c: string) => !!g.cards[c]?.keywords?.some(k => k.startsWith('Hidden'));

/** HashEvaluator that also answers the hidden-card head when asked: logits from a hash of the observation and the row's
 *  card (a function of the observation only, like a net). Counts the requests that asked. */
class HidHashEvaluator extends HashEvaluator {
  hidRequests = 0;
  async evaluate(req: EvalRequest, _slot?: number, opts?: EvalOptions): Promise<EvalResult> {
    const r = await super.evaluate(req);
    if (!opts?.hid) return r;
    this.hidRequests++;
    let h = 2166136261;
    for (let i = 0; i < req.obs.global.length; i++) { h ^= Math.round(req.obs.global[i] * 4096) | 0; h = Math.imul(h, 16777619); }
    const hid = new Float32Array(req.obs.nEntities * 2);
    for (let e = 0; e < req.obs.nEntities; e++) {
      const x = Math.imul(h ^ req.obs.cardIdx[e], 2654435761) >>> 0;
      hid[2 * e] = ((x % 1000) / 1000) * 8 - 4; hid[2 * e + 1] = (((x >>> 10) % 1000) / 1000) * 8 - 4;
    }
    return { ...r, hid };
  }
}

/** Opponent `q`'s resampled pool in `g` from `p`'s view (no pending reveal is used here: positions are main actions). */
function oppSlots(g: GameState, q: PlayerId) {
  const fd = Object.values(g.objects).filter(o => o.zone === 'facedown' && o.controller === q && o.owner === q && !g.ex.revealed.includes(o.id)).map(o => o.id);
  const hand = g.players[q].hand.filter(id => !g.ex.revealed.includes(id));
  const deck = g.players[q].mainDeck.filter(id => !g.ex.revealed.includes(id));
  return { fd, hand, deck, pool: [...hand, ...deck, ...fd] };
}
const multiset = (g: GameState, ids: string[]) => ids.map(id => g.objects[id].cardId).sort();

/** A position whose actor faces an opponent with >= 3 hidden hand cards (and no facedown card) */
function handPosition(): { g: GameState; p: PlayerId; q: PlayerId } {
  for (const seed of [5, 11, 17, 23]) for (const g of samplePositions(seed, 8)) {
    const p = g.pending!.player, q = (1 - p) as PlayerId;
    const s = oppSlots(g, q);
    if (s.hand.length >= 3 && s.fd.length === 0 && s.deck.length >= 10) return { g, p, q };
  }
  throw new Error('no position with an opposing hand');
}

/** Random play that hides whenever it can: positions where the actor faces an opposing facedown card. */
function facedownPosition(): { g: GameState; p: PlayerId; q: PlayerId } {
  for (const seed of [4, 9, 21]) {
    const rng = makeRng(seed); let g = newGame(seed);
    for (let step = 0; step < 3000 && g.winner === null; step++) {
      const p = g.pending!.player;
      const legal = getLegalActions(g, p).filter(a => a.type !== 'concede' && a.type !== 'cancel');
      const q = (1 - p) as PlayerId;
      if (g.pending!.kind === 'mainAction' && oppSlots(g, q).fd.length && oppSlots(g, q).hand.length) return { g, p, q };
      const hide = legal.filter(a => a.type === 'hide');
      const nonPass = legal.filter(a => a.type !== 'pass' && a.type !== 'endTurn');
      const pool = hide.length ? hide : nonPass.length && rng() < 0.7 ? nonPass : legal;
      g = applyAction(g, pool[Math.floor(rng() * pool.length)]).state;
    }
  }
  throw new Error('no facedown position');
}

const NO_ACTS = { n: 0, feats: new Float32Array(0), ptrIdx: new Int32Array(0), ptrRole: new Int32Array(0), ptrVal: new Float32Array(0) } as never;

const peaked = (pool: string[], target: string, hi = 0.95, lo = 0.05): Map<string, number> => new Map([...new Set(pool)].map(c => [c, c === target ? hi : lo]));

test('hidDeal off: determinize deals the golden worlds of main d0e1b38 (same cards, same rng draws)', () => {
  const rows = detRows();
  if (process.env.UPDATE_GOLDEN) writeFileSync(DET_GOLDEN, JSON.stringify(rows, null, 0).replace(/\},\{/g, '},\n{') + '\n');
  const want = JSON.parse(readFileSync(DET_GOLDEN, 'utf8'));
  assert.equal(rows.length, want.length);
  for (let i = 0; i < rows.length; i++) assert.deepEqual(rows[i], want[i], rows[i].case);
  // λ 0 with predictions present, and null, are the same deal
  const pk = (g: GameState): HidDeal => { const cs = Object.values(g.objects).map(o => o.cardId); return { lambda: 0, hand: peaked(cs, cs[0], 1, 0), facedown: peaked(cs, cs[0], 1, 0) }; };
  const zero = detRows(g => ({ hid: pk(g) }));
  for (let i = 0; i < rows.length; i++) assert.deepEqual(zero[i], want[i], `${rows[i].case} (λ 0)`);
  const nul = detRows(() => ({ hid: null }));
  for (let i = 0; i < rows.length; i++) assert.deepEqual(nul[i], want[i], `${rows[i].case} (hid null)`);
});

test('hidDeal off: the search gives the golden results of the shipped search; λ > 0 without the head is identical too', async () => {
  const want = JSON.parse(readFileSync(EDGE_GOLDEN, 'utf8'));
  const check = (rows: Awaited<ReturnType<typeof goldenRows>>, what: string) => {
    assert.equal(rows.length, want.length);
    for (let i = 0; i < rows.length; i++) assert.deepEqual(rows[i], want[i], `${rows[i].case} (${what})`);
  };
  let asked = 0;
  check(await goldenRows({ hidDeal: 0 }, false, () => { const e = new HidHashEvaluator(); const f = e.evaluate.bind(e); e.evaluate = async (r, s, o) => { if (o?.hid) asked++; return f(r, s, o); }; return e; }), 'hidDeal 0, head available');
  assert.equal(asked, 0, 'hidDeal 0 never asks for the head');
  check(await goldenRows({ hidDeal: 0.7 }, false, () => new HashEvaluator()), 'hidDeal 0.7, no head: uniform fallback');
  // and on with the head: the switch does something
  const on = await goldenRows({ hidDeal: 1 }, false, () => new HidHashEvaluator());
  assert.ok(on.some((r, i) => JSON.stringify(r) !== JSON.stringify(want[i])), 'hidDeal 1 with the head changes some search');
});

test('weighted deal: zone sizes and the pool multiset are kept; a predicted hand card is dealt to the hand far more often', (t) => {
  const { g, p, q } = handPosition();
  const s = oppSlots(g, q);
  const pool = multiset(g, s.pool);
  // the target: a card with few copies in the pool
  const cnt = new Map<string, number>(); for (const c of pool) cnt.set(c, (cnt.get(c) ?? 0) + 1);
  const target = [...cnt].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))[0][0];
  const hid: HidDeal = { lambda: 1, hand: peaked(pool, target), facedown: new Map() };
  const N = 300;
  let inHand0 = 0, inHand1 = 0;
  for (let seed = 1; seed <= N; seed++) {
    const w0 = determinize(g, p, makeRng(seed));
    const w1 = determinize(g, p, makeRng(seed), { hid });
    for (const w of [w0, w1]) {
      assert.deepEqual(multiset(w, s.pool), pool, 'the opponent\'s unseen multiset is unchanged');
      assert.equal(w.players[q].hand.length, g.players[q].hand.length);
      assert.equal(w.players[q].mainDeck.length, g.players[q].mainDeck.length);
      for (const id in g.objects) assert.equal(w.objects[id].zone, g.objects[id].zone);
      // nothing visible to p changes
      for (const id in g.objects) if (!s.pool.includes(id) && !(g.players[p].mainDeck.includes(id)) && g.objects[id].zone !== 'runeDeck') assert.equal(w.objects[id].cardId, g.objects[id].cardId);
    }
    if (w0.players[q].hand.some(id => w0.objects[id].cardId === target)) inHand0++;
    if (w1.players[q].hand.some(id => w1.objects[id].cardId === target)) inHand1++;
  }
  const exp = 1 - [...Array(cnt.get(target)!).keys()].reduce((a, k) => a * (1 - s.hand.length / (pool.length - k)), 1);
  assert.ok(Math.abs(inHand0 / N - exp) < 0.08, `uniform deal: ${inHand0}/${N} vs expected ${exp.toFixed(3)}`);
  assert.ok(inHand1 / N > 0.6 && inHand1 > 2.5 * inHand0, `λ 1 peaked on ${target}: ${inHand1}/${N} in hand vs ${inHand0} uniform`);
  // λ 0.5 lies in between
  let half = 0;
  for (let seed = 1; seed <= N; seed++) { const w = determinize(g, p, makeRng(seed), { hid: { ...hid, lambda: 0.5 } }); if (w.players[q].hand.some(id => w.objects[id].cardId === target)) half++; }
  assert.ok(half > inHand0 && half < inHand1, `λ 0.5: ${half} between ${inHand0} and ${inHand1}`);
  // flat predictions (every card the same) deal like the uniform deal
  let flat = 0;
  for (let seed = 1; seed <= N; seed++) { const w = determinize(g, p, makeRng(seed), { hid: { lambda: 1, hand: peaked(pool, target, 0.3, 0.3), facedown: new Map() } }); if (w.players[q].hand.some(id => w.objects[id].cardId === target)) flat++; }
  assert.ok(Math.abs(flat / N - exp) < 0.08, `flat predictions: ${flat}/${N} vs ${exp.toFixed(3)}`);
  t.diagnostic(`${target} in hand over ${N} seeds: uniform ${inHand0} (expected ${(exp * N).toFixed(0)}), λ 0.5 ${half}, λ 1 ${inHand1}, flat ${flat}`);
});

test('weighted deal: no card is ever ruled out (every copy weight > 0, floored at a share of plain odds)', () => {
  for (const lambda of [0.01, 0.5, 1]) for (const base of [0.05, 0.2, 1]) for (const p of [0, 1e-30, 0.5, 1, NaN, -3, 7]) {
    const m = new Map([['x', p]]);
    const w = hidCopyWeight(m, 'x', base, lambda);
    assert.ok(w > 0 && w >= HID_MIN_FRAC * base - 1e-15, `λ ${lambda} base ${base} p ${p}: ${w}`);
    assert.ok(hidCopyWeight(new Map(), 'x', base, lambda) === Math.max(base, HID_MIN_FRAC * base), 'no prediction = plain odds');
  }
  // λ 1 with p 0 on a card: it still reaches the hand in some worlds
  const { g, p, q } = handPosition();
  const pool = multiset(g, oppSlots(g, q).pool);
  const cnt = new Map<string, number>(); for (const c of pool) cnt.set(c, (cnt.get(c) ?? 0) + 1);
  const target = [...cnt].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0];   // the most common card
  const hid: HidDeal = { lambda: 1, hand: peaked(pool, target, 0, 0.2), facedown: new Map() };
  let seen = 0;
  for (let seed = 1; seed <= 400 && !seen; seed++) { const w = determinize(g, p, makeRng(seed), { hid }); if (w.players[q].hand.some(id => w.objects[id].cardId === target)) seen++; }
  assert.ok(seen > 0, 'a card predicted at 0 still reaches the hand sometimes');
});

test('weighted deal: facedown objects get Hidden-capable cards; a predicted facedown card is dealt there far more often', (t) => {
  const { g, p, q } = facedownPosition();
  const s = oppSlots(g, q);
  const pool = multiset(g, s.pool);
  const hideable = [...new Set(pool.filter(c => isHideable(g, c)))].sort();
  assert.ok(hideable.length >= 2, `need two Hidden cards in the pool (have ${hideable})`);
  const cnt = (c: string) => pool.filter(x => x === c).length;
  const target = hideable.sort((a, b) => cnt(a) - cnt(b))[0];
  const hid: HidDeal = { lambda: 1, hand: new Map(), facedown: peaked(pool, target) };
  let fd0 = 0, fd1 = 0;
  const N = 300;
  for (let seed = 1; seed <= N; seed++) {
    const w0 = determinize(g, p, makeRng(seed)), w1 = determinize(g, p, makeRng(seed), { hid });
    for (const w of [w0, w1]) {
      assert.deepEqual(multiset(w, s.pool), pool);
      for (const id of s.fd) assert.ok(isHideable(w, w.objects[id].cardId), 'facedown objects hold Hidden cards');
    }
    if (s.fd.some(id => w0.objects[id].cardId === target)) fd0++;
    if (s.fd.some(id => w1.objects[id].cardId === target)) fd1++;
  }
  assert.ok(fd1 > 2 * fd0 && fd1 / N > 0.5, `facedown ${target}: ${fd1}/${N} weighted vs ${fd0}/${N} uniform`);
  t.diagnostic(`facedown ${target} over ${N} seeds: uniform ${fd0}, λ 1 ${fd1}`);
});

test('weighted deal: deterministic for a seed (with and without opts.known)', () => {
  const { g, p, q } = handPosition();
  const pool = multiset(g, oppSlots(g, q).pool);
  const hid: HidDeal = { lambda: 0.8, hand: peaked(pool, pool[0], 0.7, 0.1), facedown: new Map() };
  for (const known of [false, true]) for (const seed of [1, 2, 3]) {
    const o: DeterminizeOptions = { known, hid };
    const a = makeRng(seed), b = makeRng(seed);
    assert.equal(worldHash(determinize(g, p, a, o)), worldHash(determinize(g, p, b, o)));
    assert.equal(a(), b(), 'the same draws');
  }
});

test('weighted deal composes with opts.known: a known card stays in the hand even when predicted absent', (t) => {
  const { g, u } = rebuked('V(4)');
  for (let i = 0; i < 4; i++) put(g, P1, `V(${6 + i})`, 'hand');
  for (const [i, id] of g.players[1].mainDeck.entries()) g.objects[id].cardId = ['cf-v5', 'cf-v6', 'cf-v7'][i % 3];
  g.objects[g.players[1].mainDeck.at(-1)!].cardId = 'cf-v8';   // one copy: rarely in the hand by plain odds
  const cid = g.objects[u].cardId;
  const s = oppSlots(g, P1);
  const pool = multiset(g, s.pool);
  // the head says the bounced card is not in hand and cf-v8 is
  const hid: HidDeal = { lambda: 1, hand: new Map([...new Set(pool)].map(c => [c, c === cid ? 0 : c === 'cf-v8' ? 0.95 : 0.02])), facedown: new Map() };
  let v5 = 0, v5u = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const w = determinize(g, P0, makeRng(seed), { known: true, hid });
    assert.deepEqual(multiset(w, s.pool), pool);
    assert.ok(w.players[1].hand.some(id => w.objects[id].cardId === cid), 'the known card stays in the hand');
    const k = Object.entries(w.ex.known![0]).filter(([, e]) => e[1] === 'hand:1');
    assert.equal(k.length, 1); assert.equal(w.objects[k[0][0]].cardId, cid, 're-anchored onto the object that holds it');
    if (w.players[1].hand.some(id => w.objects[id].cardId === 'cf-v8')) v5++;
    const wu = determinize(g, P0, makeRng(seed), { known: true });
    if (wu.players[1].hand.some(id => wu.objects[id].cardId === 'cf-v8')) v5u++;
  }
  assert.ok(v5 > 3 * v5u && v5 > 120, `the rest is weighted: cf-v8 in hand ${v5}/200 vs ${v5u}/200 uniform`);
  t.diagnostic(`known + λ 1: cf-v8 in hand ${v5}/200 (uniform ${v5u}/200); the bounced card in hand 200/200`);
});

test('leak safety: the predictions depend on the root observation only (identical across worlds; one head request per search)', async () => {
  for (const kind of ['engine', 'factored'] as const) {
    const positions = samplePositions(7, 4);
    for (const g of positions) {
      const p = g.pending!.player;
      // the same observation in every world of p, hence the same predictions
      const obs = encodeObservation(g, p);
      const ev = new HidHashEvaluator();
      const hid0 = (await ev.evaluate({ obs, acts: NO_ACTS }, 0, { hid: true })).hid!;
      const ref = hidDealFromObs(obs, hid0, 1);
      for (const seed of [1, 2]) {
        const w = determinize(g, p, makeRng(seed));
        const o2 = encodeObservation(w, p);
        const h2 = (await ev.evaluate({ obs: o2, acts: NO_ACTS }, 0, { hid: true })).hid!;
        assert.deepEqual(hidDealFromObs(o2, h2, 1), ref, `world ${seed}: same predictions`);
      }
      // through the search: the options handed to the determiniser are the same from the real state and from a world
      const seen: string[] = [];
      const base: SearchEnv<any> = kind === 'engine' ? new EngineEnv() : new FactoredEnv();
      const spy: SearchEnv<any> = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
        determinize(s: unknown, pl: PlayerId, r: () => number, o?: DeterminizeOptions) {
          seen.push(JSON.stringify(o?.hid ? { l: o.hid.lambda, h: [...o.hid.hand].sort(), f: [...o.hid.facedown].sort() } : null));
          return base.determinize(s, pl, r, o);
        },
      });
      const runs: string[][] = [];
      for (const real of [g, determinize(g, p, makeRng(5)), determinize(g, p, makeRng(6))]) {
        seen.length = 0;
        const e = new HidHashEvaluator();
        const mcts = new Mcts(spy, e, { ...DEFAULT_SEARCH, hidDeal: 0.5 }, DEFAULT_CAPS);
        const s = spy.root(real); const ch = spy.choices(s, p);
        if (ch.n < 2) continue;
        await mcts.search(s, p, ch, { sims: 8, noise: false, rng: makeRng(3) });
        assert.equal(e.hidRequests, 1, 'one head request per search (the root)');
        assert.equal(mcts.hidAsked, 1); assert.equal(mcts.hidDealt, 1);
        assert.ok(seen.length > 0 && seen.every(x => x === seen[0]) && seen[0] !== 'null');
        runs.push(seen.slice(0, 1));
      }
      for (const r of runs) assert.deepEqual(r, runs[0], 'the real state and its worlds give the same weights');
    }
  }
});

test('leak safety with the seen-card record (schema v2 frames carry kn:* columns): same predictions in every world', async () => {
  const ev = new HidHashEvaluator();
  const preds = async (s: GameState, p: PlayerId) => { const obs = encodeObservation(s, p); return hidDealFromObs(obs, (await ev.evaluate({ obs, acts: NO_ACTS }, 0, { hid: true })).hid, 1); };
  let n = 0;
  for (const g of detPositions()) {
    const p = g.pending!.player;
    const ref = await preds(g, p);
    if (!ref) continue;
    n++;
    for (const known of [false, true]) for (const seed of [1, 2]) assert.deepEqual(await preds(determinize(g, p, makeRng(seed), { known }), p), ref);
  }
  assert.ok(n >= 10, `positions checked: ${n}`);
});

test('hidDealFromObs: maps the opponent\'s unseen rows to card ids; ignores my rows, bad shapes, λ 0 and multiplayer', () => {
  const g = samplePositions(5, 1)[0];
  const p = g.pending!.player;
  const obs = encodeObservation(g, p);
  const F = ENTITY.dim, cK = ENTITY.at['kind:unseen'], cO = ENTITY.at.ownerMe;
  const hid = new Float32Array(obs.nEntities * 2);
  const opp: number[] = [], mine: number[] = [];
  for (let e = 0; e < obs.nEntities; e++) if (obs.entities[e * F + cK] > 0.5) (obs.entities[e * F + cO] > 0.5 ? mine : opp).push(e);
  assert.ok(opp.length >= 3 && mine.length >= 3);
  for (const e of opp) { hid[2 * e] = 2; hid[2 * e + 1] = -2; }
  for (const e of mine) { hid[2 * e] = 9; hid[2 * e + 1] = 9; }
  const d = hidDealFromObs(obs, hid, 0.4)!;
  assert.equal(d.lambda, 0.4);
  assert.equal(d.hand.size, opp.length);
  const q = (1 - p) as PlayerId;
  const oppCards = new Set(Object.values(g.objects).filter(o => o.owner === q).map(o => o.cardId));
  for (const [c, v] of d.hand) { assert.ok(oppCards.has(c), `${c} is an opponent card`); assert.ok(Math.abs(v - 1 / (1 + Math.exp(-2))) < 1e-6); assert.ok(opp.some(e => obs.cardIdx[e] === cardIdxOf(c))); }
  for (const v of d.facedown.values()) assert.ok(Math.abs(v - 1 / (1 + Math.exp(2))) < 1e-6);
  assert.equal(hidDealFromObs(obs, hid, 0), null);
  assert.equal(hidDealFromObs(obs, undefined, 1), null);
  assert.equal(hidDealFromObs(obs, hid.subarray(2), 1), null);
  assert.equal(hidDealFromObs(obs, hid, 1, 3), null);
});
