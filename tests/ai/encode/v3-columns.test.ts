// Schema v3 columns (docs/ai/schema-v3-spec.md §4, §6): the pair tests of the alias audit, and the hidden-information
// checks. Runs under schema v3 (started under v1 or v2 it re-runs itself in a v3 child process).
//
// PAIRS. For each fact the audit found the v2 frame blind to (tools/alias-audit/audit.ts mutations(), plus four written
// here: which ability a chain item is, the mode on a chain item, the prompt's words, a timed Might modifier made
// lasting), on positions of the golden games: a twin state without / with another value of the fact. "v2-blind" = the
// two frames cut to the v2 columns are byte-identical (so the v2 net cannot tell the states apart: the alias, pinned
// here); the v3 frames must differ.
// HIDDEN. Facts keyed to an object hidden from the observer, and a declared fact private to the other player, leave
// the observer's frame byte-identical (object ids survive determinize(), so the leak test cannot see these).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyAction } from '../../../src/engine/index.ts';
import type { GameState, PlayerId } from '../../../src/engine/types.ts';
import { clone } from '../../../src/engine/util.ts';
import { hiddenIdsFor } from '../../../src/engine/hidden-ids.ts';
import { declareFact } from '../../../src/engine/facts.ts';
import { encodeObservation, packObs, ENTITY, GLOBAL, GLOBAL_V3_EXT, ENTITY_V3_EXT, V3 } from '../../../src/ai/encode/index.ts';
import { cutToBase } from '../../../tools/schema-fixture.ts';
import { loadGolden, v2Dims, type GoldenGame } from '../../../tools/schema-golden.ts';
import { newGame, registerDecks } from '../../../tools/position-suite/lib.ts';
import { frame, mutations, type Mut } from '../../../tools/alias-audit/audit.ts';
import { runFileUnderSchema } from './_v2.ts';

if (!V3) runFileUnderSchema('schema v3 columns: pairs and hidden rows', import.meta.url, '3');
else {
  const golden = loadGolden(); registerDecks(golden.decks);
  const base = v2Dims();
  const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
  const NO_ACTS = { n: 0, feats: new Float32Array(0), ptrIdx: new Int32Array(0), ptrRole: new Int32Array(0), ptrVal: new Float32Array(0) };
  const obsFrame = (g: GameState, p: PlayerId) => packObs(encodeObservation(g, p), NO_ACTS);
  /** the special games first (extra turns, lasting keyword grants, play permissions), then the others */
  const order = [...golden.games.slice(-5), ...golden.games.slice(0, -5)];
  function eachState(gm: GoldenGame, every: number, at: (g: GameState, ply: number) => void): void {
    let g = newGame(gm);
    for (let ply = 0; ply <= gm.actions.length; ply++) {
      if (g.pending && g.winner === null && ply % every === 0) at(g, ply);
      if (ply === gm.actions.length) break;
      g = applyAction(g, gm.actions[ply]).state;
    }
  }
  const twin = (g: GameState, mu: Mut): GameState => { const m = clone(g); mu.apply(m); if (m.ex.unit) mu.apply(m.ex.unit.base); return m; };

  /** the pair mutations that are not families of the audit */
  function extraMutations(g: GameState, me: PlayerId): Mut[] {
    const out: Mut[] = [];
    g.chain.forEach((it, i) => {
      const m = /^card:([^:]+):(\d+)$/.exec(it.abilityKey ?? '');
      if (it.kind !== 'spell' && m) out.push({ family: 'chain.abilityKey', group: 'x', apply: s => { const x = s.chain[i]; if (x?.id === it.id) x.abilityKey = `card:${m[1]}:${Number(m[2]) === 0 ? 1 : 0}`; } });
      if (it.mode !== undefined) out.push({ family: 'chain.mode', group: 'x', apply: s => { const x = s.chain[i]; if (x?.id === it.id) x.mode = `${it.mode}-other`; } });
    });
    // a play still pending on the chain (its card has not entered yet): where it is headed. (The audit's family
    // unit.open.destination also rewrote plays that had already landed, where the board shows the destination: spec §2.)
    g.chain.forEach((it, i) => {
      if (it.pending && it.kind === 'spell' && typeof it.choices?.dest === 'number') out.push({ family: 'chain.pendingDestination', group: 'x', apply: s => { const x = s.chain[i]; if (x?.id === it.id) x.choices.dest = 'base'; } });
    });
    if (g.pending?.player === me && g.pending.inStep && g.pending.prompt && !/\(\d+ of \d+\)/.test(g.pending.prompt)) {
      out.push({ family: 'pending.prompt', group: 'x', apply: s => { if (s.pending) s.pending.prompt = 'Pay [1] to do something else entirely?'; } });
    }
    for (const id in g.objects) {
      const o = g.objects[id]; if (o.zone !== 'base' && o.zone !== 'battlefield') continue;
      o.modifiers.forEach((md, i) => {
        if (md.duration === 'endOfTurn' && md.might) out.push({ family: 'obj.modifier.duration:endOfTurn|might', group: 'x', apply: s => { const x = s.objects[id]?.modifiers[i]; if (x && x.timestamp === md.timestamp) x.duration = 'permanent'; } });
      });
    }
    return out;
  }

  // family -> [v2-blind pairs, of which the v3 frames differ]
  const tally = new Map<string, [number, number]>();
  const usedG = new Set<string>(), usedE = new Set<string>();
  const NEED = 6;
  const WANT = ['ex.extraTurns', 'player.poolRestricted.only', 'ex.turnFacts:B<n>:explorer:<n>', 'ex.memo:<o>#<n>:namedTag', 'obj.modifier.duration:endOfTurn|addKeywords',
    'chain.viaFlow', 'chain.repeat', 'chain.pendingDestination', 'ex.usage:playsCompleted:<n>', 'ex.chainOpener.byTrigger', 'ex.playPermissions', 'ex.links', 'chain.abilityKey',
    'chain.mode', 'pending.prompt', 'obj.modifier.duration:endOfTurn|might', 'ex.counts:playedToBf:<n>'];
  const fam = (f: string) => (f.startsWith('player.poolRestricted.only') ? 'player.poolRestricted.only' : f);
  const done = () => WANT.every(w => (tally.get(w)?.[0] ?? 0) >= NEED);
  let timedOut = false;

  test('scan: pairs on the golden games', () => {
    const t0 = Date.now();
    for (const gm of order) {
      if (done()) break;
      if (Date.now() - t0 > 150_000) { timedOut = true; break; }
      eachState(gm, golden.games.indexOf(gm) >= golden.games.length - 5 ? 1 : 4, g => {
        const me = g.pending!.player;
        const f0 = frame(g, me);
        for (const p of [me, (1 - me) as PlayerId]) {
          const o = encodeObservation(g, p);
          GLOBAL_V3_EXT.forEach(n => { if (o.global[GLOBAL.at[n]] !== 0) usedG.add(n); });
          for (const n of ENTITY_V3_EXT) { if (usedE.has(n)) continue; const c = ENTITY.at[n]; for (let r = 0; r < o.nEntities; r++) if (o.entities[r * ENTITY.dim + c] !== 0) { usedE.add(n); break; } }
        }
        const c0 = cutToBase(f0, base);
        for (const mu of [...mutations(g, me), ...extraMutations(g, me)]) {
          const k = fam(mu.family); if (!WANT.includes(k)) continue;
          const t = tally.get(k) ?? [0, 0]; if (t[0] >= NEED * 4) continue;
          const f1 = frame(twin(g, mu), me);
          if (!same(c0, cutToBase(f1, base))) continue;          // the v2 columns already tell these two apart
          t[0]++; if (!same(f0, f1)) t[1]++; tally.set(k, t);
        }
      });
    }
    console.log('# v2-blind pairs / of which v3 tells apart: ' + WANT.map(w => `${w} ${tally.get(w)?.[0] ?? 0}/${tally.get(w)?.[1] ?? 0}`).join('; '));
  });

  // facts the engine keeps in typed fields: every v2-blind pair must differ under v3
  for (const k of ['ex.extraTurns', 'player.poolRestricted.only', 'obj.modifier.duration:endOfTurn|addKeywords', 'obj.modifier.duration:endOfTurn|might', 'chain.viaFlow',
    'chain.repeat', 'chain.pendingDestination', 'ex.usage:playsCompleted:<n>', 'ex.chainOpener.byTrigger', 'chain.abilityKey', 'chain.mode', 'pending.prompt',
    'ex.turnFacts:B<n>:explorer:<n>',
    // review R3, restart-2 tree: rad-070-167's discount reads the engine's playedToBf count (engine audit 2026-12), so the
    // pair is that count (me:tc:playedToBf, and cf:turn0 on the card's rows); the tracker's own key is no longer a fact
    'ex.counts:playedToBf:<n>']) {
    test(`pair: ${k}: a v2 alias, told apart by v3 in every pair`, () => {
      const [blind, seen] = tally.get(k) ?? [0, 0];
      assert.ok(blind > 0, `no v2-blind pair of ${k} was found on the golden games`);
      assert.equal(seen, blind, `${k}: ${blind - seen} of ${blind} v2-blind pairs are still identical under v3`);
    });
  }
  // facts shown on a row only when that row is known to the observer (a named tag on the permanent that named it, a
  // permission on the permitted card, a link on the banished card and its holder, a declared fact on the declaring
  // card's row): some pairs must differ; the others are the cases §4 lists as not shown
  for (const k of ['ex.memo:<o>#<n>:namedTag', 'ex.playPermissions', 'ex.links']) {
    test(`pair: ${k}: a v2 alias, told apart by v3 where the row is known`, () => {
      const [blind, seen] = tally.get(k) ?? [0, 0];
      assert.ok(blind > 0, `no v2-blind pair of ${k} was found on the golden games`);
      assert.ok(seen > 0, `${k}: none of ${blind} v2-blind pairs differs under v3`);
      console.log(`# ${k}: ${seen} of ${blind} v2-blind pairs differ under v3`);
    });
  }

  test('every v3 column is set somewhere on the golden games (but the ones listed)', t => {
    if (timedOut) { t.skip('the scan stopped on its time limit'); return; }
    const never = [...GLOBAL_V3_EXT.filter(n => !usedG.has(n)), ...ENTITY_V3_EXT.filter(n => !usedE.has(n))];
    // not met in the scanned positions of the pool's games: restricted resources that pay for none of the four classes,
    // a card's third or fourth printed ability on the chain, X spells, a second declared fact on one card
    const allowed = /^((me|opp):restricted:other|chain:ab2|chain:ab3\+|chain:x|cf:turn1|cf:memo1)$/;
    const bad = never.filter(n => !allowed.test(n));
    assert.deepEqual(bad, [], `never set: ${bad.join(', ')}`);
    console.log(`# v3 columns never set in the scan: ${never.join(', ') || 'none'}`);
  });

  test('a queued extra turn: me:extraTurns for its owner, opp:extraTurns for the other player; turn:extra while it is taken', () => {
    let seenQ = false, seenX = false;
    for (const gm of order.slice(0, 3)) eachState(gm, 1, g => {
      const q = g.ex.extraTurns;
      if (q.length) {
        seenQ = true; const p = q[0];
        const a = encodeObservation(g, p).global, b = encodeObservation(g, (1 - p) as PlayerId).global;
        assert.equal(a[GLOBAL.at['me:extraTurns']], 0.5); assert.equal(a[GLOBAL.at['opp:extraTurns']], 0);
        assert.equal(b[GLOBAL.at['opp:extraTurns']], 0.5); assert.equal(b[GLOBAL.at['me:extraTurns']], 0);
      }
      if (g.ex.memo.__inExtraTurn) { seenX = true; assert.equal(encodeObservation(g, 0).global[GLOBAL.at['turn:extra']], 1); }
      else assert.equal(encodeObservation(g, 0).global[GLOBAL.at['turn:extra']], 0);
    });
    assert.ok(seenQ && seenX);
  });

  test('prompt words: the decider\'s own prompt only; the other player\'s frame has none', () => {
    let n = 0;
    eachState(order[5], 1, g => {
      const d = g.pending!; if (!d.inStep || !d.prompt) return; n++;
      const mine = encodeObservation(g, d.player).global, theirs = encodeObservation(g, (1 - d.player) as PlayerId).global;
      const at = GLOBAL.at['prompt:h0']; let sm = 0, st = 0;
      for (let i = 0; i < 24; i++) { sm += mine[at + i]; st += theirs[at + i]; }
      assert.ok(Math.abs(sm - 1) < 1e-4, `prompt buckets sum to ${sm}`); assert.equal(st, 0);
    });
    assert.ok(n > 10);
  });

  test('hidden rows: a permission, a link, a timed modifier, card memory and per-turn facts keyed to a hidden object change nothing', () => {
    let checked = 0;
    for (const gm of order.slice(5, 11)) eachState(gm, 9, g => {
      for (const p of [0, 1] as PlayerId[]) {
        const hid = [...hiddenIdsFor(g, p)].filter(id => { const z = g.objects[id]?.zone; return z === 'hand' || z === 'facedown' || z === 'banishment'; }).slice(0, 4);
        if (!hid.length) continue;
        const board = Object.values(g.objects).find(o => o.zone === 'base' || o.zone === 'battlefield');
        const h = clone(g);
        for (const id of hid) {
          const o = h.objects[id]; const ep = o.epoch ?? 0;
          h.ex.playPermissions.push({ obj: id, epoch: ep, player: (1 - p) as PlayerId, until: 'endOfTurn', turn: h.turn });
          if (board) h.ex.links[id] = { by: board.id, epoch: board.epoch ?? 0 };
          o.modifiers.push({ source: null, layer: 3, duration: 'endOfTurn', might: 2, timestamp: 1 });
          h.ex.memo[`${id}#${ep}:namedTag`] = 'Yordle';
          h.ex.counts[`B7:akaliMoves:${id}#${ep}`] = 2;
        }
        // (the modifier would change `modifiers` on a known row: these rows are hidden, so nothing may change)
        assert.ok(same(obsFrame(g, p), obsFrame(h, p)), `${gm.id}: facts on objects hidden from player ${p} changed its frame`);
        checked++;
      }
    });
    assert.ok(checked > 20);
  });

  test('a declared fact private to its controller is shown to that player only', () => {
    // a test-only declaration on a legend of the pool (the registry is per process)
    const gm = order[6]; let g0: GameState | null = null;
    eachState(gm, 1, g => { if (!g0 && g.turn >= 2 && g.pending?.kind === 'mainAction') g0 = g; });
    const g = g0!; const L = g.objects[g.players[1].legend];
    declareFact(L.cardId, { store: 'turnFacts', key: 'test:private:{controller}', kind: 'count', cap: 4, vis: 'controller' });
    const h = clone(g); h.ex.turnFacts['test:private:1'] = 2;
    assert.ok(same(obsFrame(g, 0), obsFrame(h, 0)), 'player 0 sees player 1\'s private fact');
    assert.ok(!same(obsFrame(g, 1), obsFrame(h, 1)), 'player 1 does not see its own declared fact');
    const o = encodeObservation(h, 1); const r = o.entityOf.get(L.id)!;
    const col = ['cf:turn0', 'cf:turn1'].find(c => o.entities[r * ENTITY.dim + ENTITY.at[c]] === 0.5);
    assert.ok(col, 'the declared count 2 of cap 4 is 0.5 on the legend\'s row');
  });
}
