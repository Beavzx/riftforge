// Schema v2 seen-card memory columns (src/ai/encode/obs.ts encodeKnown; the record is src/engine/known.ts):
//  - the columns on scripted states (Sanctum top cards, a Rebuke bounce) for both players
//  - no leak: encodeObservation(determinize(s, p, r, {known}), p) is identical for every r, with and without opts.known
//  - a player's columns are a function of what that player observed: in a second world that agrees with everything the
//    player knows (a determinisation), the same actions give the same kn:* columns for as long as the player's
//    observations (frame minus kn:*, view log, own looks / reveals) agree
//  - the other player's record is read only for its entries on my own hand: changing the rest changes nothing
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeObservation, ENTITY, GLOBAL, V2, type Observation } from '../../../src/ai/encode/index.ts';
import { cardIdxOf } from '../../../src/ai/encode/cards.ts';
import { determinize } from '../../../src/ai/determinize.ts';
import { createGame, applyAction, getLegalActions, validateAction, getView } from '../../../src/engine/index.ts';
import { startKnownTracking } from '../../../src/engine/known.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { cardDb, loadMetaDecks } from '../../../tools/sim-lib.ts';
import type { GameEvent, GameState, PlayerId } from '../../../src/engine/types.ts';
import { castScripted, choose, rebuked, sanctumKeepBoth, tracked, until } from '../../cards/_known.ts';
import { put, move } from '../../conformance/harness.ts';
import { setLegend } from '../../riftjudge/r11701.helpers.ts';
import { runFileUnderV2 } from './_v2.ts';

if (!V2) runFileUnderV2('seen-card memory columns', import.meta.url);
else {
  const F = ENTITY.dim, EA = ENTITY.at, GA = GLOBAL.at;
  const KN_E = ENTITY.names.map((n, i) => (n.startsWith('kn:') ? i : -1)).filter(i => i >= 0);
  const KN_G = ['me:deckKnownTop', 'me:deckKnown', 'opp:deckKnownTop', 'opp:deckKnown', 'opp:handKnown', 'me:handKnownByOpp'].map(n => GA[n]);
  const ent = (o: Observation, r: number, name: string) => o.entities[r * F + EA[name]];
  const f32 = (x: number) => Math.fround(x);
  const unseenRow = (o: Observation, mine: boolean, cardId: string) => {
    for (let r = 0; r < o.nEntities; r++) if (ent(o, r, 'kind:unseen') === 1 && ent(o, r, 'ownerMe') === (mine ? 1 : 0) && o.cardIdx[r] === cardIdxOf(cardId)) return r;
    return -1;
  };
  const knZero = (o: Observation) => KN_G.every(i => o.global[i] === 0) && Array.from({ length: o.nEntities }, (_, r) => r).every(r => KN_E.every(f => o.entities[r * F + f] === 0));

  test('Sanctum top cards: the owner\'s unseen rows say "next draw" and "the one after"; the opponent sees nothing', () => {
    const { g, first, second } = sanctumKeepBoth('Rebuke', 'Bedeviling Stranger');
    const o0 = encodeObservation(g, 0);
    const r1 = unseenRow(o0, true, g.objects[first].cardId), r2 = unseenRow(o0, true, g.objects[second].cardId);
    assert.ok(r1 >= 0 && r2 >= 0);
    assert.equal(ent(o0, r1, 'kn:deckTop'), f32(1 / 3)); assert.equal(ent(o0, r1, 'kn:deckNext'), f32(1 / 8));
    assert.equal(ent(o0, r2, 'kn:deckTop'), f32(1 / 3)); assert.equal(ent(o0, r2, 'kn:deckNext'), f32(2 / 8));
    assert.equal(ent(o0, r1, 'kn:hand'), 0); assert.equal(ent(o0, r1, 'kn:deckDeep'), 0);
    assert.equal(o0.global[GA['me:deckKnownTop']], f32(2 / 4)); assert.equal(o0.global[GA['me:deckKnown']], f32(2 / 8));
    assert.ok(knZero(encodeObservation(g, 1)), 'P1 did not see the look');
  });

  test('Rebuke: the bouncer knows the card is in the opponent\'s hand; the owner sees that the opponent knows it', () => {
    const { g, u } = rebuked('Bedeviling Stranger');
    const o0 = encodeObservation(g, 0);
    const r = unseenRow(o0, false, g.objects[u].cardId);
    assert.ok(r >= 0);
    assert.equal(ent(o0, r, 'kn:hand'), f32(1 / 3));
    assert.equal(o0.global[GA['opp:handKnown']], f32(1 / 6));
    const o1 = encodeObservation(g, 1);
    const row = o1.entityOf.get(u)!;
    assert.equal(ent(o1, row, 'kn:oppKnows'), 1, 'my hand card the opponent knows');
    assert.equal(o1.global[GA['me:handKnownByOpp']], f32(1 / 6));
    assert.equal(o1.global[GA['opp:handKnown']], 0);
  });

  test('recycled together (Void Burrower, nothing played): both players know the two cards deep in the deck', () => {
    let g = tracked();
    setLegend(g, 0, 'Void Burrower');
    const a = put(g, 0, 'Rebuke', 'deckTop'), b = put(g, 0, 'Bedeviling Stranger', 'deckTop');
    g = move(g, 0, [put(g, 0, 'V(3)', 'base')], 1);
    g = until(g, 'optional'); g = choose(g, 'yes');
    g = until(g, 'chooseCards'); g = choose(g);
    g = until(g, 'mainAction');
    for (const p of [0, 1] as const) {
      const o = encodeObservation(g, p);
      for (const id of [a, b]) {
        const r = unseenRow(o, p === 0, g.objects[id].cardId);
        assert.equal(ent(o, r, 'kn:deckDeep'), f32(1 / 3)); assert.equal(ent(o, r, 'kn:deckTop'), 0); assert.equal(ent(o, r, 'kn:deckNext'), 0);
      }
      assert.equal(o.global[GA[p === 0 ? 'me:deckKnown' : 'opp:deckKnown']], f32(2 / 8));
      assert.equal(o.global[GA[p === 0 ? 'me:deckKnownTop' : 'opp:deckKnownTop']], 0, 'a group has no exact position');
    }
  });

  test('a revealed top card: the opponent\'s opp:deckKnownTop and kn:deckNext', () => {
    let g = tracked();
    const top = put(g, 0, 'Rebuke', 'deckTop');
    g = castScripted(g, 0, 'kt-peek', 'Peek');
    const o1 = encodeObservation(g, 1);
    assert.equal(o1.global[GA['opp:deckKnownTop']], f32(1 / 4)); assert.equal(o1.global[GA['opp:deckKnown']], f32(1 / 8));
    const r = unseenRow(o1, false, g.objects[top].cardId);
    assert.equal(ent(o1, r, 'kn:deckNext'), f32(1 / 8)); assert.equal(ent(o1, r, 'kn:deckTop'), f32(1 / 3));
  });

  test('facedown and set-aside entries count on the unseen row (kn:facedown, kn:other); stale entries are ignored', () => {
    const g = tracked();
    const fd = put(g, 1, 'Bedeviling Stranger', { facedown: 0 });
    const sa = put(g, 1, 'Rebuke', 'deckTop'); g.objects[sa].zone = 'setAside'; g.players[1].mainDeck.shift();
    g.ex.known![0][fd] = ['rad-107-167', `facedown:0:1`, 0];
    g.ex.known![0][sa] = ['ogn-172-298', 'setAside:1', 0];
    const o = encodeObservation(g, 0);
    assert.equal(ent(o, unseenRow(o, false, 'rad-107-167'), 'kn:facedown'), f32(1 / 3));
    assert.equal(ent(o, unseenRow(o, false, 'ogn-172-298'), 'kn:other'), f32(1 / 3));
    // an entry whose zone no longer matches (the record lags a hand-made change) is not read
    g.ex.known![0][fd] = ['rad-107-167', 'hand:1', 0];
    assert.equal(ent(encodeObservation(g, 0), unseenRow(o, false, 'rad-107-167'), 'kn:facedown'), 0);
  });

  // ---------------------------------------------------------------- random games with the record
  const META = loadMetaDecks();
  function* states(seeds: number, steps = 400): Generator<{ seed: number; step: number; g: GameState; pick: (s: GameState) => ReturnType<typeof getLegalActions>[number] }> {
    for (let seed = 1; seed <= seeds; seed++) {
      const rng = makeRng(seed * 31 + 7);
      let g = createGame({ seed, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: (seed % 2) as 0 | 1, enforceBanlist: false,
        players: [{ name: 'A', deck: META[seed % META.length].deck }, { name: 'B', deck: META[(seed * 7 + 3) % META.length].deck }] });
      startKnownTracking(g);
      const pick = (s: GameState) => {
        const legal = getLegalActions(s, s.pending!.player).filter(x => x.type !== 'concede');
        const np = legal.filter(x => x.type !== 'endTurn' && x.type !== 'pass');
        const pool = np.length && rng() < 0.8 ? np : legal;
        return pool[Math.floor(rng() * pool.length)];
      };
      for (let step = 0; step < steps && g.winner === null && g.turn <= 40 && g.pending; step++) {
        yield { seed, step, g, pick };
        try { g = applyAction(g, pick(g)).state; } catch { break; }
      }
    }
  }
  const same = (a: Observation, b: Observation) => a.nEntities === b.nEntities && a.global.every((x, i) => x === b.global[i])
    && a.entities.every((x, i) => x === b.entities[i]) && a.cardIdx.every((x, i) => x === b.cardIdx[i]);

  test('no leak: encoding is invariant under determinize, with and without opts.known (random games, record on)', () => {
    let n = 0, withKn = 0;
    for (const { seed, step, g } of states(Number(process.env.ENCODE_LEAK_SEEDS ?? 4))) {
      if (step % 2) continue;
      for (const p of [0, 1] as const) {
        const base = encodeObservation(g, p); n++;
        if (!knZero(base)) withKn++;
        for (const known of [false, true]) for (let k = 1; k <= 2; k++) {
          const d = determinize(g, p, makeRng(seed * 1000 + step * 10 + k), { known });
          assert.ok(same(base, encodeObservation(d, p)), `seed ${seed} step ${step} p${p} known ${known}`);
        }
      }
    }
    assert.ok(n > 300 && withKn > 100, `${n} observations, ${withKn} with seen-card columns`);
  });

  test("a player's kn:* columns depend only on what the player observed (counterfactual worlds)", () => {
    const split = (o: Observation) => {
      const base: number[] = [o.nEntities, ...o.cardIdx], kn: number[] = [];
      const kg = new Set(KN_G), ke = new Set(KN_E);
      o.global.forEach((x, i) => (kg.has(i) ? kn : base).push(x));
      o.entities.forEach((x, i) => (ke.has(i % F) ? kn : base).push(x));
      return { base: base.join(','), kn: kn.join(',') };
    };
    const logOf = (s: GameState, v: PlayerId) => getView(s, v).state.log.map(e => e.text).join('|');
    const seen = (events: GameEvent[], s: GameState, v: PlayerId) => events
      .filter(e => e.type === 'reveal' || e.type === 'revealedFromDeck' || (e.type === 'lookedAt' && e.player === v))
      .map(e => (e.objs as string[]).map(id => s.objects[id]?.cardId).join('+')).join('|');
    let compared = 0, worldsDiffer = 0;
    for (const { seed, step, g, pick } of states(8, 500)) {
      if (step % 5) continue;
      for (const v of [0, 1] as const) {
        let A = g, B = determinize(g, v, makeRng(seed * 7919 + step * 2 + v), { known: true });
        if (Object.keys(A.objects).some(id => A.objects[id].cardId !== B.objects[id].cardId)) worldsDiffer++;
        for (let k = 0; k < 25 && A.pending && A.winner === null && B.pending; k++) {
          const a = pick(A);
          if (!a || validateAction(B, a)) break;
          let ra, rb;
          try { ra = applyAction(A, a); rb = applyAction(B, a); } catch { break; }
          A = ra.state; B = rb.state;
          const ea = split(encodeObservation(A, v)), eb = split(encodeObservation(B, v));
          if (ea.base !== eb.base || logOf(A, v) !== logOf(B, v) || seen(ra.events, A, v) !== seen(rb.events, B, v)) break;
          compared++;
          assert.equal(ea.kn, eb.kn, `seed ${seed} step ${step} player ${v} +${k}: same observations, different seen-card columns`);
        }
      }
    }
    assert.ok(compared > 1000 && worldsDiffer > 100, `${compared} comparisons, ${worldsDiffer} differing worlds`);
  });

  test("the other player's record is read only where it describes my own hand", () => {
    let n = 0;
    for (const { step, g } of states(3, 300)) {
      if (step % 3) continue;
      for (const p of [0, 1] as const) {
        const q = 1 - p;
        const s = { ...g, ex: { ...g.ex, known: { ...g.ex.known! } } } as GameState;
        const mineInHand = new Set(g.players[p].hand);
        // drop / falsify everything q knows that is not about my hand
        s.ex.known![q] = Object.fromEntries(Object.entries(g.ex.known![q]).filter(([id]) => mineInHand.has(id)));
        s.ex.known![q]['o999999'] = ['ogn-172-298', 'mainDeck:0', 0];
        assert.ok(same(encodeObservation(g, p), encodeObservation(s, p)), `step ${step} p${p}`);
        n++;
      }
    }
    assert.ok(n > 50);
  });
}
