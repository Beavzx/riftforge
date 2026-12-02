// Schema v2 extension columns (epyc-3 spec §3.2, §4.1): one test per column from a scripted state, and the
// hidden-information checks of §4.2. determinize() keeps object ids, ex.unit.actions, ex.usage and ex.delayed, so the leak
// test cannot see a leak keyed by object id: each such rule has its own "encoding unchanged" test here, plus positive
// controls (retargeting a visible target, Falling Star's two prompts, a Legion play) that must change the encoding.
// Runs under schema v2; started under v1 (npm test) it re-runs itself in a v2 child process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../../../src/engine/index.ts';
import { encodeObservation, encodeActions, encodeSubChoices, ENTITY, GLOBAL, ACTION, V2, GLOBAL_V2_EXT, ENTITY_V2_EXT,
  type Observation } from '../../../src/ai/encode/index.ts';
import { getLegalActions } from '../../../src/engine/index.ts';
import { attachNow, place } from '../../../src/engine/testkit.ts';
import { determinize } from '../../../src/ai/determinize.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import type { Action, GameState, ObjId, PlayerId } from '../../../src/engine/types.ts';
import { game, rich, put, cast, respond, handCard, answer, run } from '../../cards/B5/util.ts';
import { runFileUnderV2 } from './_v2.ts';

if (!V2) runFileUnderV2('v2 column unit tests', import.meta.url);
else {
  const F = ENTITY.dim;
  const f32 = Math.fround;
  const clone = (g: GameState): GameState => { const s = structuredClone({ ...g, cards: undefined }) as unknown as GameState; s.cards = g.cards; return s; };
  const gv = (o: Observation, n: string) => { assert.ok(n in GLOBAL.at, n); return o.global[GLOBAL.at[n]]; };
  const row = (o: Observation, id: ObjId) => { const r = o.entityOf.get(id); assert.ok(r !== undefined, `no row for ${id}`); return r!; };
  const ev = (o: Observation, id: ObjId, n: string) => { assert.ok(n in ENTITY.at, n); return o.entities[row(o, id) * F + ENTITY.at[n]]; };
  const cv = (o: Observation, itemId: string, n: string) => { const r = o.chainEntityOf.get(itemId); assert.ok(r !== undefined, `no chain row ${itemId}`); return o.entities[r! * F + ENTITY.at[n]]; };
  /** every differing column: "global:<name>" / "<row>:<name>" (+ row count / card index) */
  function diff(a: Observation, b: Observation): string[] {
    const out: string[] = [];
    if (a.nEntities !== b.nEntities) return [`nEntities ${a.nEntities} vs ${b.nEntities}`];
    for (let i = 0; i < GLOBAL.dim; i++) if (a.global[i] !== b.global[i]) out.push(`global:${GLOBAL.names[i]}`);
    for (let e = 0; e < a.nEntities; e++) {
      if (a.cardIdx[e] !== b.cardIdx[e]) out.push(`${e}:cardIdx`);
      for (let f = 0; f < F; f++) if (a.entities[e * F + f] !== b.entities[e * F + f]) out.push(`${e}:${ENTITY.names[f]}`);
    }
    return out;
  }
  const extOnly = (d: string[]) => d.every(x => [...GLOBAL_V2_EXT, ...ENTITY_V2_EXT].includes(x.split(':').slice(1).join(':')));
  const hiddenOf = (g: GameState, p: PlayerId) => g.players[1 - p].hand.slice(0, 3);

  /** P0 plays Disintegrate (3 to a unit at a battlefield) at P1's t; P1 answers with Wind Wall (counter a spell). */
  function chainState() {
    const g0 = game(); rich(g0, 0); rich(g0, 1);
    const t = put(g0, 1, 't-u3', 0); const t2 = put(g0, 1, 't-u2', 0);
    const r = cast(g0, 0, 'ogn-005-298');
    const g1 = answer(r.g, t);                                 // Disintegrate on the chain, P0 to respond
    const ww = handCard(g1, 1, 'ogn-064-298');
    const g2 = respond(g1, 1, ww);                             // Wind Wall on top, targeting Disintegrate
    return { g1, g2, t, t2, dis: r.id, ww, disItem: g1.chain[0].id };
  }

  test('chain targets: tgt:* on the targeted rows, chain:tgt* on the items, chain:topTgt* (one item)', () => {
    const { g1, t, t2, dis } = chainState();
    assert.equal(g1.chain.length, 1);
    for (const p of [0, 1] as const) {
      const o = encodeObservation(g1, p);
      assert.equal(ev(o, t, 'tgt:n'), f32(1 / 4)); assert.equal(ev(o, t, 'tgt:byTop'), 1); assert.equal(ev(o, t, 'tgt:fromTop'), f32(1 / 8));
      assert.equal(ev(o, t, 'tgt:byMine'), p === 0 ? 1 : 0); assert.equal(ev(o, t, 'tgt:byOpp'), p === 1 ? 1 : 0);
      for (const n of ['tgt:n', 'tgt:byTop', 'tgt:byMine', 'tgt:byOpp', 'tgt:fromTop']) assert.equal(ev(o, t2, n), 0, n);
      // the spell's object row is the chain item's row: its target belongs to P1
      assert.equal(ev(o, dis, 'chain:tgtMine'), p === 1 ? f32(1 / 4) : 0); assert.equal(ev(o, dis, 'chain:tgtOpp'), p === 0 ? f32(1 / 4) : 0);
      assert.equal(ev(o, dis, 'chain:tgtHidden'), 0);
      assert.equal(gv(o, 'chain:topTgtMine'), p === 1 ? 1 : 0); assert.equal(gv(o, 'chain:topTgtOpp'), p === 0 ? 1 : 0);
    }
  });

  test('chain targets: a spell targeted on the chain (by chain item id), fromTop of older items', () => {
    const { g2, t, dis, ww } = chainState();
    assert.equal(g2.chain.length, 2);
    const o = encodeObservation(g2, 0);
    // Wind Wall (P1's, top) targets Disintegrate (P0's): on P0's view the spell row is targeted by the opponent's top item
    assert.equal(ev(o, dis, 'tgt:n'), f32(1 / 4)); assert.equal(ev(o, dis, 'tgt:byTop'), 1); assert.equal(ev(o, dis, 'tgt:byOpp'), 1);
    assert.equal(ev(o, dis, 'tgt:byMine'), 0); assert.equal(ev(o, dis, 'tgt:fromTop'), f32(1 / 8));
    assert.equal(ev(o, ww, 'chain:tgtMine'), f32(1 / 4));       // its target, Disintegrate, is P0's (me)
    // t is targeted by the item one below the top now
    assert.equal(ev(o, t, 'tgt:byTop'), 0); assert.equal(ev(o, t, 'tgt:fromTop'), f32(2 / 8));
    assert.equal(gv(o, 'chain:topTgtMine'), 1); assert.equal(gv(o, 'chain:topTgtOpp'), 0);
  });

  test('chain targets: an ability / trigger chain-item row gets tgt:* and chain:tgt* via its item id', () => {
    const { g1, t } = chainState();
    const g = clone(g1); const src = put(g, 0, 't-u2', 'base');
    g.chain.push({ id: 'cX', kind: 'ability', source: src, controller: 0, targets: [[t], ['cX0']], choices: {}, pending: false });
    g.chain.push({ id: 'cY', kind: 'trigger', source: src, controller: 1, targets: [['cX']], choices: {}, pending: false });
    const o = encodeObservation(g, 0);
    assert.equal(cv(o, 'cX', 'chain:tgtOpp'), f32(1 / 4)); assert.equal(cv(o, 'cX', 'chain:tgtHidden'), f32(1 / 4));   // 'cX0' has no row
    assert.equal(cv(o, 'cX', 'tgt:n'), f32(1 / 4)); assert.equal(cv(o, 'cX', 'tgt:byTop'), 1); assert.equal(cv(o, 'cX', 'tgt:byOpp'), 1);
    assert.equal(cv(o, 'cY', 'chain:tgtMine'), f32(1 / 4));
    assert.equal(ev(o, t, 'tgt:n'), f32(2 / 4)); assert.equal(ev(o, t, 'tgt:byMine'), 1); assert.equal(ev(o, t, 'tgt:fromTop'), f32(2 / 8));
  });

  test('§4.2 chain target hidden from the player: only chain:tgtHidden (and v1 chain:targets) change; no tgt:* on hidden rows', () => {
    const { g1, t, dis } = chainState();
    const [h1, h2] = hiddenOf(g1, 0);
    const base = encodeObservation(g1, 0);
    const a = clone(g1); a.chain[0].targets = [[t], [h1]];
    const oa = encodeObservation(a, 0);
    assert.deepEqual(diff(base, oa).sort(), [`${row(base, dis)}:chain:targets`, `${row(base, dis)}:chain:tgtHidden`].sort());
    assert.equal(ev(oa, dis, 'chain:tgtHidden'), f32(1 / 4));
    // which hidden object it is never shows
    const b = clone(g1); b.chain[0].targets = [[t], [h2]];
    assert.deepEqual(diff(oa, encodeObservation(b, 0)), []);
    // a facedown card of the opponent has an unknown row: still no tgt:* on it
    const c = clone(g1); const fd = place(c, 1, 't-u2', 0, { faceDownAt: 0 });
    const c2 = clone(c); c2.chain[0].targets = [[t], [fd]];
    const oc = encodeObservation(c2, 0);
    assert.equal(oc.entities[row(oc, fd) * F + ENTITY.at.known], 0);
    for (const n of ['tgt:n', 'tgt:byTop', 'tgt:byMine', 'tgt:byOpp', 'tgt:fromTop']) assert.equal(ev(oc, fd, n), 0);
    assert.equal(ev(oc, dis, 'chain:tgtHidden'), f32(1 / 4));
  });

  test('positive control: retargeting a visible target changes the v2 encoding (v1 part unchanged)', () => {
    const { g1, t, t2 } = chainState();
    const g = clone(g1); g.chain[0].targets = [[t2]];
    const d = diff(encodeObservation(g1, 0), encodeObservation(g, 0));
    assert.ok(d.length > 0 && extOnly(d), d.join(', '));
    assert.equal(ev(encodeObservation(g, 0), t2, 'tgt:n'), f32(1 / 4));
  });

  // ---------------- earlier answers (Falling Star) ----------------
  function fallingStar() {
    const g0 = game(); rich(g0, 0);
    const a = put(g0, 1, 't-u5', 'base'), b = put(g0, 1, 't-u5', 0);
    const r = cast(g0, 0, 'ogn-029-298');
    const s1 = r.g; const s2 = answer(s1, a);
    return { s1, s2, a, b };
  }

  test('Falling Star: pending:partK/partN, pending:answered, ans:picked, choose:pickedEarlier', () => {
    const { s1, s2, a, b } = fallingStar();
    assert.match(s1.pending!.prompt, /\(1 of 2\)/); assert.match(s2.pending!.prompt, /\(2 of 2\)/);
    const o1 = encodeObservation(s1, 0), o2 = encodeObservation(s2, 0);
    assert.equal(gv(o1, 'pending:partK'), f32(1 / 4)); assert.equal(gv(o1, 'pending:partN'), f32(2 / 4)); assert.equal(gv(o1, 'pending:answered'), 0);
    assert.equal(gv(o2, 'pending:partK'), f32(2 / 4)); assert.equal(gv(o2, 'pending:partN'), f32(2 / 4)); assert.equal(gv(o2, 'pending:answered'), f32(1 / 4));
    assert.equal(ev(o1, a, 'ans:picked'), 0); assert.equal(ev(o2, a, 'ans:picked'), f32(1 / 2)); assert.equal(ev(o2, b, 'ans:picked'), 0);
    // positive control: the two prompts encode identically in v1, differently in v2
    const d = diff(o1, o2); assert.ok(d.length > 0 && extOnly(d), d.join(', '));
    // the option rows: "choose a" (picked earlier) vs "choose b"
    const legal = getLegalActions(s2, 0).filter(x => x.type === 'choose') as Extract<Action, { type: 'choose' }>[];
    const ea = encodeActions(s2, 0, legal, o2);
    legal.forEach((x, r) => assert.equal(ea.feats[r * ACTION.dim + ACTION.at['choose:pickedEarlier']], x.optionIds.includes(a) ? 1 : 0, x.optionIds.join()));
    assert.ok(legal.some(x => x.optionIds.includes(a)) && legal.some(x => x.optionIds.includes(b)));
    // the factored layer's sub-choice options point at the same rows
    const sc = encodeSubChoices(s2, 0, { kind: 'engine', options: s2.pending!.options!.map(x => ({ id: x.id, label: x.label, objIds: x.objIds })) }, o2);
    s2.pending!.options!.forEach((x, r) => assert.equal(sc.feats[r * ACTION.dim + ACTION.at['choose:pickedEarlier']], x.objIds?.includes(a) ? 1 : 0));
    // first prompt: nothing picked earlier
    const e1 = encodeActions(s1, 0, getLegalActions(s1, 0), o1);
    for (let r = 0; r < e1.n; r++) assert.equal(e1.feats[r * ACTION.dim + ACTION.at['choose:pickedEarlier']], 0);
  });

  test('§4.2 earlier answers: the opponent\'s answers in my unit and the opponent\'s own prompts are never encoded', () => {
    const { s2, b } = fallingStar();
    const base = encodeObservation(s2, 0);
    const g = clone(s2); g.ex.unit!.actions.push({ type: 'choose', player: 1, optionIds: [b] });
    assert.deepEqual(diff(base, encodeObservation(g, 0)), []);
    // P1's view of P0's in-step decision: no answered / part / picked columns
    const o1 = encodeObservation(s2, 1);
    for (const n of ['pending:answered', 'pending:partK', 'pending:partN']) assert.equal(gv(o1, n), 0, n);
    for (let e = 0; e < o1.nEntities; e++) assert.equal(o1.entities[e * F + ENTITY.at['ans:picked']], 0);
  });

  test('§4.2 prompt text: only "(k of n)" is read', () => {
    const { s2 } = fallingStar();
    const g = clone(s2); g.pending!.prompt = 'Deal 3 to Some Hidden Card Name (2 of 2)';
    assert.deepEqual(diff(encodeObservation(s2, 0), encodeObservation(g, 0)), []);
    const h = clone(s2); h.pending!.prompt = 'Choose (3 of 7)';
    const oh = encodeObservation(h, 0);
    assert.equal(gv(oh, 'pending:partK'), f32(3 / 4)); assert.equal(gv(oh, 'pending:partN'), 1);
  });

  // ---------------- per-turn history ----------------
  test('plays this turn (Legion) and gear plays: globals; positive control with a real play', () => {
    const g0 = game(); rich(g0, 0);
    const o0 = encodeObservation(g0, 0);
    assert.equal(gv(o0, 'me:playsThisTurn'), 0);
    const g1 = run(cast(g0, 0, 't-u2').g);                     // a unit played and finalized
    assert.equal(g1.ex.playedThisTurn[0].length, 1);
    const o1 = encodeObservation(g1, 0), p1 = encodeObservation(g1, 1);
    assert.equal(gv(o1, 'me:playsThisTurn'), f32(1 / 6)); assert.equal(gv(p1, 'opp:playsThisTurn'), f32(1 / 6)); assert.equal(gv(p1, 'me:playsThisTurn'), 0);
    const g2 = clone(g1); g2.ex.playedThisTurn[1] = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']; g2.ex.usage['playsCompletedGear:0'] = 2; g2.ex.usage['playsCompletedGear:1'] = 5;
    const o2 = encodeObservation(g2, 0);
    assert.equal(gv(o2, 'opp:playsThisTurn'), 1); assert.equal(gv(o2, 'me:gearPlaysThisTurn'), f32(2 / 3)); assert.equal(gv(o2, 'opp:gearPlaysThisTurn'), 1);
  });

  test('usedThisTurn: usage keys "<id>#<epoch>#k", "mem:<id>#<epoch>:k", "B8:<id>#<epoch>:k" of the current epoch, known rows', () => {
    const g = game(); const u = put(g, 0, 't-u2', 'base'); const ep = g.objects[u].epoch ?? 0;
    g.ex.usage[`${u}#${ep}#tr:0`] = 1;
    assert.equal(ev(encodeObservation(g, 0), u, 'usedThisTurn'), f32(1 / 3));
    g.ex.usage[`mem:${u}#${ep}:mode`] = 1; g.ex.usage[`B8:${u}#${ep}:x`] = 1;
    assert.equal(ev(encodeObservation(g, 0), u, 'usedThisTurn'), 1);
    assert.equal(ev(encodeObservation(g, 1), u, 'usedThisTurn'), 1);   // public board unit: both players
    const h = game(); const v = put(h, 0, 't-u2', 'base');
    h.ex.usage[`${v}#${(h.objects[v].epoch ?? 0) + 1}#tr:0`] = 1; h.ex.usage[`${v}#${h.objects[v].epoch ?? 0}#tr:0`] = 0;   // old epoch / spent
    h.ex.usage['playsCompleted:0'] = 3;
    assert.equal(ev(encodeObservation(h, 0), v, 'usedThisTurn'), 0);
  });

  test('§4.2 usedThisTurn: a usage key of a hidden object (hand, facedown) leaves the encoding unchanged', () => {
    const g = game(); const fd = place(g, 1, 't-u2', 0, { faceDownAt: 0 });
    const base = encodeObservation(g, 0);
    const h = clone(g);
    for (const id of [...hiddenOf(g, 0), fd]) { const ep = g.objects[id].epoch ?? 0; h.ex.usage[`${id}#${ep}#tr:0`] = 1; h.ex.usage[`mem:${id}#${ep}:m`] = 1; h.ex.usage[`B8:${id}#${ep}:m`] = 1; }
    assert.deepEqual(diff(base, encodeObservation(h, 0)), []);
    assert.equal(ev(encodeObservation(h, 1), fd, 'usedThisTurn'), 1);   // its controller sees it
  });

  test('delayed effects: me/opp, expiry groups, delayed:source and delayed:ref', () => {
    const g = game(); const src = put(g, 0, 't-u2', 'base'); const t = put(g, 1, 't-u3', 0);
    const mk = (id: string, controller: PlayerId, source: ObjId | null, expires: 'endOfTurn' | 'endOfCombat' | 'never' | 'nextTurnEnd' | 'whileSource', data: Record<string, unknown> = {}) =>
      g.ex.delayed.push({ id, controller, source, key: 'builtin:test', data, expires, turn: g.turn });
    mk('d1', 0, src, 'endOfTurn', { obj: t }); mk('d2', 0, null, 'endOfCombat', { objs: [t, src] }); mk('d3', 1, src, 'never'); mk('d4', 1, null, 'nextTurnEnd'); mk('d5', 1, null, 'whileSource');
    const o = encodeObservation(g, 0);
    assert.equal(gv(o, 'me:delayed'), f32(2 / 4)); assert.equal(gv(o, 'opp:delayed'), f32(3 / 4));
    assert.equal(gv(o, 'delayed:endOfTurn'), f32(1 / 4)); assert.equal(gv(o, 'delayed:endOfCombat'), f32(1 / 4)); assert.equal(gv(o, 'delayed:later'), f32(3 / 4));
    assert.equal(ev(o, src, 'delayed:source'), f32(2 / 3)); assert.equal(ev(o, t, 'delayed:ref'), f32(2 / 3)); assert.equal(ev(o, src, 'delayed:ref'), f32(1 / 3));
    assert.equal(ev(o, t, 'delayed:source'), 0);
    const p1 = encodeObservation(g, 1);
    assert.equal(gv(p1, 'me:delayed'), f32(3 / 4)); assert.equal(gv(p1, 'opp:delayed'), f32(2 / 4));
  });

  test('§4.2 delayed effects: one created by a hidden card leaves the encoding unchanged', () => {
    const g = game(); const t = put(g, 0, 't-u3', 0); const fd = place(g, 1, 't-u2', 0, { faceDownAt: 0 });
    const base = encodeObservation(g, 0);
    const h = clone(g);
    for (const s of [...hiddenOf(g, 0), fd]) h.ex.delayed.push({ id: `dh${s}`, controller: 1, source: s, key: 'builtin:test', data: { obj: t }, expires: 'endOfTurn', turn: h.turn });
    assert.deepEqual(diff(base, encodeObservation(h, 0)), []);
    assert.equal(gv(encodeObservation(h, 1), 'me:delayed'), 1);    // the controller sees its own (4 -> clipped 1)
  });

  test('Equipment link: host and attached rows carry the host row code, both known', () => {
    const g = game(); const u = put(g, 0, 't-u3', 'base'); const gear = put(g, 0, 'ts-gold', 'base'); const other = put(g, 0, 't-u2', 'base');
    const before = encodeObservation(g, 0);
    for (const k of [0, 1, 2, 3]) assert.equal(ev(before, u, `link:${k}`), 0);
    attachNow(g, gear, u);
    for (const p of [0, 1] as const) {
      const o = encodeObservation(g, p); const r = row(o, u) + 1;
      const code = [Math.sin(0.37 * r), Math.cos(0.37 * r), Math.sin(1.91 * r), Math.cos(1.91 * r)].map(f32);
      assert.deepEqual([0, 1, 2, 3].map(k => ev(o, u, `link:${k}`)), code);
      assert.deepEqual([0, 1, 2, 3].map(k => ev(o, gear, `link:${k}`)), code);
      assert.deepEqual([0, 1, 2, 3].map(k => ev(o, other, `link:${k}`)), [0, 0, 0, 0]);
    }
  });

  test('tokens: one-hot identity on known rows, card index stays 1', () => {
    const g = game();
    const ids: Record<string, ObjId> = {};
    for (const [cid, col] of [['tok-mech', 'tok:mech'], ['tok-bomb', 'tok:bomb'], ['tok-sand-soldier', 'tok:sandSoldier'], ['tok-shadow-clone', 'tok:shadowClone'], ['tok-tentacle', 'tok:tentacle']]) ids[col] = place(g, 0, cid, 'base', { token: true });
    const o = encodeObservation(g, 1);
    for (const [col, id] of Object.entries(ids)) {
      assert.equal(o.cardIdx[row(o, id)], 1, col);
      for (const c of Object.keys(ids)) assert.equal(ev(o, id, c), c === col ? 1 : 0, `${col} ${c}`);
    }
    const u = put(g, 0, 't-u2', 'base');
    for (const c of Object.keys(ids)) assert.equal(ev(encodeObservation(g, 0), u, c), 0);
  });

  test('every extension column is exercised by this file', () => {
    // the columns asserted non-zero above (kept in one list so a new column without a test fails here)
    const tested = new Set(['tgt:n', 'tgt:byTop', 'tgt:byMine', 'tgt:byOpp', 'tgt:fromTop', 'chain:tgtMine', 'chain:tgtOpp', 'chain:tgtHidden',
      'ans:picked', 'usedThisTurn', 'delayed:source', 'delayed:ref', 'link:0', 'link:1', 'link:2', 'link:3', 'tok:mech', 'tok:bomb',
      'tok:sandSoldier', 'tok:shadowClone', 'tok:tentacle', 'me:playsThisTurn', 'opp:playsThisTurn', 'me:gearPlaysThisTurn',
      'opp:gearPlaysThisTurn', 'me:delayed', 'opp:delayed', 'delayed:endOfTurn', 'delayed:endOfCombat', 'delayed:later', 'pending:answered',
      'pending:partK', 'pending:partN', 'chain:topTgtMine', 'chain:topTgtOpp', 'choose:pickedEarlier',
      // seen-card memory: asserted in tests/ai/encode/known.test.ts
      'me:deckKnownTop', 'me:deckKnown', 'opp:deckKnownTop', 'opp:deckKnown', 'opp:handKnown', 'me:handKnownByOpp',
      'kn:hand', 'kn:facedown', 'kn:deckTop', 'kn:deckNext', 'kn:deckDeep', 'kn:other', 'kn:oppKnows']);
    for (const n of [...GLOBAL_V2_EXT, ...ENTITY_V2_EXT, 'choose:pickedEarlier']) assert.ok(tested.has(n), `no unit test for ${n}`);
  });

  test('§4.2 determinization: the new columns are invariant under resampling of the scripted states', () => {
    const { g2 } = chainState(); const { s2 } = fallingStar();
    for (const g of [g2, s2]) for (const p of [0, 1] as const) {
      const base = encodeObservation(g, p);
      for (let k = 1; k <= 3; k++) assert.deepEqual(diff(base, encodeObservation(determinize(g, p, makeRng(k)), p)), []);
    }
  });
}
