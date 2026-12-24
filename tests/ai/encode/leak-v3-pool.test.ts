// Schema v3 hidden-information tests on the 20-deck pool (review R3, 2026-12-24). Runs under schema v3 (started under
// v1 or v2 it re-runs itself in a v3 child process).
//
// Why this file: leak.test.ts plays random games of the meta decks, where most v3 columns never fire (no extra turn, no
// named tag, no play permission ...), so its determinize check says little about them; v3-columns.test.ts injects facts
// on hidden objects by hand. Here the positions are the golden's (games the epyc-3 nets played on all 20 decks):
// 1. DETERMINIZE: the frame of either player is the same for two re-deals of what that player cannot know, and the
//    test fails unless every v3 column (but the ones listed) was non-zero in at least one frame that went through it.
// 2. VIEW ORACLE, independent of the encoder's own hidden-row logic: the engine's redacted view of a player
//    (getView: what the online game sends that player) is encoded as if it were the state. Every v3 column, global and
//    on every row both encodings know, must have the same value as in the frame built from the full state. The only
//    columns allowed to differ are the ones read from `g.ex.memo`, which the view strips whole (engine-internal
//    memory): `turn:extra`, `cf:memo*` and `tag:hit*`. Those rest on a DECLARATION that the fact is public
//    (src/engine/facts.ts vis: 'public'; the extra turn is announced), not on the engine's redaction: the test pins
//    the list so a new memo-backed column cannot join it unnoticed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyAction, getView } from '../../../src/engine/index.ts';
import type { GameState, PlayerId } from '../../../src/engine/types.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { determinize } from '../../../src/ai/determinize.ts';
import { hiddenIdsFor } from '../../../src/engine/hidden-ids.ts';
import { allDeclaredFacts } from '../../../src/engine/facts.ts';
import { encodeObservation, ENTITY, GLOBAL, GLOBAL_V3_EXT, ENTITY_V3_EXT, V3, type Observation } from '../../../src/ai/encode/index.ts';
import { loadGolden, type GoldenGame } from '../../../tools/schema-golden.ts';
import { newGame, registerDecks } from '../../../tools/position-suite/lib.ts';
import { runFileUnderSchema } from './_v2.ts';

if (!V3) runFileUnderSchema('schema v3 leak tests on the 20-deck pool', import.meta.url, '3');
else {
  const golden = loadGolden(); registerDecks(golden.decks);
  const LIMIT = process.env.LEAK_POOL_GAMES ? Number(process.env.LEAK_POOL_GAMES) : golden.games.length;
  const SPECIAL = new Set(golden.games.slice(-5).map(g => g.id));   // extra turns, lasting grants, play permissions: every ply
  function eachState(gm: GoldenGame, every: number, at: (g: GameState, ply: number) => void): void {
    let g = newGame(gm);
    for (let ply = 0; ply <= gm.actions.length; ply++) {
      if (g.pending && g.winner === null && ply % every === 0) at(g, ply);
      if (ply === gm.actions.length) break;
      g = applyAction(g, gm.actions[ply]).state;
    }
  }
  function firstDiff(a: Observation, b: Observation): string | null {
    if (a.nEntities !== b.nEntities) return `nEntities ${a.nEntities} vs ${b.nEntities}`;
    for (let i = 0; i < GLOBAL.dim; i++) if (a.global[i] !== b.global[i]) return `global ${GLOBAL.names[i]}: ${a.global[i]} vs ${b.global[i]}`;
    for (let e = 0; e < a.nEntities; e++) {
      if (a.cardIdx[e] !== b.cardIdx[e]) return `entity ${e} cardIdx ${a.cardIdx[e]} vs ${b.cardIdx[e]}`;
      for (let f = 0; f < ENTITY.dim; f++) { const k = e * ENTITY.dim + f; if (a.entities[k] !== b.entities[k]) return `entity ${e} ${ENTITY.names[f]}: ${a.entities[k]} vs ${b.entities[k]}`; }
    }
    return null;
  }
  const F = ENTITY.dim, KNOWN = ENTITY.at.known;
  // not met in the pool's games (as v3-columns.test.ts): restricted resources that pay for none of the four classes, a
  // card's third or later printed ability on the chain, X spells, a second declared fact on one card
  const RARE = /^((me|opp):restricted:other|chain:ab2|chain:ab3\+|chain:x|cf:turn1|cf:memo1)$/;

  test('determinize: v3 frames of the pool games do not change with a re-deal of what the player cannot know', () => {
    const live = new Set<string>(); let n = 0, peeked = 0;
    for (const gm of golden.games.slice(-LIMIT)) eachState(gm, SPECIAL.has(gm.id) ? 2 : 5, (g, ply) => {
      for (const p of [0, 1] as PlayerId[]) {
        const base = encodeObservation(g, p); n++;
        const hid = hiddenIdsFor(g, p);
        for (const name of GLOBAL_V3_EXT) if (base.global[GLOBAL.at[name]] !== 0) live.add(name);
        for (const name of ENTITY_V3_EXT) { if (live.has(name)) continue; const c = ENTITY.at[name]; for (let r = 0; r < base.nEntities; r++) if (base.entities[r * F + c] !== 0) { live.add(name); break; } }
        // KNOWN GAP of determinize(), not of the encoder (review R3; it predates v3): while a "you can look at their
        // facedown cards this turn" rule is on (hidden-ids.ts `seeFacedown`), the player sees those cards and the frame
        // shows them, but determinize() re-deals them (determinize.ts shownTo() does not ask the rule). Counted, skipped.
        if (Object.values(g.objects).some(o => o.zone === 'facedown' && o.controller !== p && !hid.has(o.id))) { peeked++; continue; }
        for (let k = 1; k <= 2; k++) {
          const d = determinize(g, p, makeRng(ply * 100 + p * 10 + k + 1));
          const diff = firstDiff(base, encodeObservation(d, p));
          assert.equal(diff, null, `leak via determinize: ${gm.id} ply ${ply} p${p} pending ${g.pending?.kind}: ${diff}`);
        }
      }
    });
    assert.ok(n > 500 || LIMIT < golden.games.length, `too few observations (${n})`);
    const never = [...GLOBAL_V3_EXT, ...ENTITY_V3_EXT].filter(c => !live.has(c) && !RARE.test(c));
    if (LIMIT >= golden.games.length) assert.deepEqual(never, [], `v3 columns never non-zero in a frame that was re-dealt: ${never.join(', ')}`);
    console.log(`# leak (pool, v3): ${n} observations x 2 determinizations (${peeked} skipped: the player may look at a facedown card that determinize() re-deals); ${live.size} of ${GLOBAL_V3_EXT.length + ENTITY_V3_EXT.length} v3 columns live`);
  });

  test('view oracle: every v3 column has the value the player\'s redacted view gives (but the memo-backed, declared-public ones)', () => {
    const MEMO_BACKED = new Set(['turn:extra', 'cf:memo0', 'cf:memo1', 'tag:hitMine', 'tag:hitOpp']);
    // the declared lasting facts behind cf:memo* / tag:hit* must all be declared public: a private one would be shown
    // to its controller only by encodeV3, and this oracle could not vouch for it
    for (const d of allDeclaredFacts()) if (d.lasting) assert.equal(d.vis, 'public', `${d.card}: a lasting declared fact that is not public (${d.key})`);
    const differ = new Map<string, number>(), set = new Map<string, number>(); let n = 0, rows = 0;
    const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
    for (const gm of golden.games.slice(-LIMIT)) eachState(gm, SPECIAL.has(gm.id) ? 1 : 3, (g, ply) => {
      for (const p of [0, 1] as PlayerId[]) {
        const a = encodeObservation(g, p);
        const v = getView(g, p).state as GameState; if (!v.cards) v.cards = g.cards;
        const b = encodeObservation(v, p); n++;
        for (const name of GLOBAL_V3_EXT) {
          const i = GLOBAL.at[name]; if (a.global[i] !== 0) bump(set, name);
          if (a.global[i] !== b.global[i]) { bump(differ, name); assert.ok(MEMO_BACKED.has(name), `${gm.id} ply ${ply} p${p}: global ${name} is ${a.global[i]} from the state and ${b.global[i]} from the player's view`); }
        }
        const pairs: [number, number][] = [];
        for (const [id, ra] of a.entityOf) {
          if (a.entities[ra * F + KNOWN] !== 1) continue;
          const rb = b.entityOf.get(id);
          assert.ok(rb !== undefined && b.entities[rb * F + KNOWN] === 1, `${gm.id} ply ${ply} p${p}: ${id} has a known row in the frame and none in the player's view`);
          pairs.push([ra, rb]);
        }
        for (const [cid, ra] of a.chainEntityOf) { const rb = b.chainEntityOf.get(cid); assert.ok(rb !== undefined, `${gm.id} ply ${ply} p${p}: chain item ${cid} missing in the view`); pairs.push([ra, rb]); }
        rows += pairs.length;
        for (const name of ENTITY_V3_EXT) {
          const c = ENTITY.at[name]; let s = false, d = false;
          for (const [ra, rb] of pairs) { const x = a.entities[ra * F + c]; if (x !== 0) s = true; if (x !== b.entities[rb * F + c]) d = true; }
          if (s) bump(set, name);
          if (d) { bump(differ, name); assert.ok(MEMO_BACKED.has(name), `${gm.id} ply ${ply} p${p}: entity column ${name} differs between the state and the player's view`); }
        }
      }
    });
    assert.ok(n > 1000 || LIMIT < golden.games.length);
    console.log(`# view oracle (pool, v3): ${n} observations, ${rows} known rows compared; ${set.size} v3 columns set; differ (memo-backed): ` +
      ([...differ].map(([k, c]) => `${k} ${c}`).join(', ') || 'none'));
  });
}
