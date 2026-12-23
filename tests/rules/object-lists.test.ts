// state.ts objectIds / objectList (PERF 2026-12): the kept list of ids the engine's object scans read instead of
// `for (const id in g.objects)`. These tests pin that the list is exactly the keys of g.objects, in order, in every
// state of real games; that objects created and removed are followed; that a key deleted by hand is skipped; that a
// stand-in object goes in and out cleanly; and (a source scan) that nothing in the engine, the cards or the AI adds or
// removes a key of `g.objects` except through newObject() / dropObject() / withProbeObject(), which the list relies on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { applyAction, chooseAction, createGame, getLegalActions } from '../../src/engine/index.ts';
import { withCharsMemo } from '../../src/engine/chars.ts';
import { makeRng } from '../../src/engine/rng.ts';
import { dropObject, newObject, objectIds, objectList, permanentsAt, boardPermanents, facedownAt, withProbeObject } from '../../src/engine/state.ts';
import type { GameState } from '../../src/engine/types.ts';
import { loadDeckFile } from '../../src/ai/selfplay/decks.ts';
import { cardDb } from '../../tools/sim-lib.ts';

const ROOT = join(import.meta.dirname, '../..');
const DECKS = ['home-azir', 'home-vex', 'home-rek-sai', 'home-mordekaiser', 'pool-viktor', 'pool-ornn', 'pool-fiora', 'pool-kennen', 'pool-evelynn', 'pool-akali'];

function newGame(gi: number): GameState {
  const decks = DECKS.map(n => loadDeckFile(join(ROOT, 'decks', n + '.json')));
  return createGame({ seed: 4100 + gi, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: (gi % 2) as 0 | 1, enforceBanlist: false,
    players: [{ name: 'a', deck: decks[(gi * 3) % decks.length].deck }, { name: 'b', deck: decks[(gi * 3 + 1) % decks.length].deck }] });
}
/** A private copy to edit (states handed to the engine are never changed; these tests play the engine's part). */
function editable(g0: GameState): GameState {
  const { cards, ...rest } = g0;
  return { ...structuredClone(rest), cards } as GameState;
}
/** Games of the rules bot with a random legal action now and then; yields every state. */
function* states(games: number): Generator<{ g: GameState; gi: number; n: number }> {
  for (let gi = 0; gi < games; gi++) {
    const r = makeRng(4300 + gi);
    let g = newGame(gi);
    yield { g, gi, n: -1 };
    for (let n = 0; n < 500 && g.winner === null && g.pending; n++) {
      const legal = getLegalActions(g, g.pending.player).filter(a => a.type !== 'concede');
      const a = r() < 0.3 && legal.length ? legal[Math.floor(r() * legal.length)] : chooseAction(g, g.pending.player);
      if (!a) break;
      g = applyAction(g, a).state;
      yield { g, gi, n };
    }
  }
}

test('objectIds / objectList: the keys and values of g.objects, in order, in every state of real games', { timeout: 600_000 }, () => {
  let n = 0, tokensGone = 0, maxObjs = 0;
  let prevCount = 0, prevNext = 0, prevGame = -1;
  for (const { g, gi, n: step } of states(8)) {
    const keys = Object.keys(g.objects), vals = Object.values(g.objects);
    const forIn: string[] = [];
    for (const id in g.objects) forIn.push(id);
    assert.deepEqual(keys, forIn);
    const first = objectIds(g);
    assert.deepEqual([...first], keys, `game ${gi} step ${step}: objectIds`);
    assert.equal(objectIds(g), first, 'the list is kept');
    const ol = objectList(g);
    assert.equal(ol.length, vals.length);
    for (let i = 0; i < vals.length; i++) assert.equal(ol[i], vals[i], `game ${gi} step ${step}: objectList[${i}]`);
    assert.notEqual(objectList(g), ol, 'objectList is a new array each time');
    // the scans that read the list give what a scan of the map gives (inside a read-only scope, as legal enumeration runs them)
    withCharsMemo(g, () => {
      for (let bf = 0; bf < g.battlefields.length; bf++) {
        const want = keys.filter(id => g.objects[id].zone === 'battlefield' && g.objects[id].battlefieldIndex === bf && id !== g.battlefields[bf]?.objId);
        assert.deepEqual(permanentsAt(g, bf), want);
        assert.equal(facedownAt(g, bf), keys.find(id => g.objects[id].zone === 'facedown' && g.objects[id].battlefieldIndex === bf) ?? null);
      }
      assert.ok(boardPermanents(g).every(id => g.objects[id].zone === 'base' || g.objects[id].zone === 'battlefield'));
    });
    if (gi === prevGame && g.nextObj - prevNext > keys.length - prevCount) tokensGone++;   // more ids handed out than keys gained: an object ceased to exist
    prevCount = keys.length; prevNext = g.nextObj; prevGame = gi;
    maxObjs = Math.max(maxObjs, keys.length);
    n++;
  }
  assert.ok(n > 700 && maxObjs >= 110 && tokensGone > 0, `covered ${n} states, up to ${maxObjs} objects, ${tokensGone} steps in which an object ceased to exist`);
});

test('objectIds follows newObject and dropObject; a key deleted by hand is skipped by the loops', () => {
  const g = editable(newGame(0));
  const before = objectIds(g);
  const n0 = before.length;
  const o = newObject(g, g.objects[before[0]].cardId, 0, 'banishment');
  const after = objectIds(g);
  assert.notEqual(after, before);
  assert.equal(after.length, n0 + 1);
  assert.equal(after[after.length - 1], o.id);
  assert.equal(before.length, n0);                       // the list a loop is holding is not edited under it
  dropObject(g, o.id);
  assert.deepEqual([...objectIds(g)], Object.keys(g.objects));
  assert.equal(objectIds(g).length, n0);
  assert.ok(!(o.id in g.objects));
  // a state may be edited by hand between engine calls (tests do): the kept list may then still hold the id, and the
  // loops over it skip ids that are gone, as a for-in loop skips a key deleted before it gets there
  const victim = Object.keys(g.objects).find(id => g.objects[id].zone === 'mainDeck')!;
  objectIds(g);
  delete g.objects[victim];                                // (not through dropObject: behind the engine's back)
  for (const id of objectIds(g)) { const x = g.objects[id]; if (x === undefined) continue; assert.notEqual(x.id, victim); }
  assert.ok(!objectList(g).some(x => x.id === victim));
  assert.ok(!boardPermanents(g).includes(victim));
});

test('withProbeObject: a stand-in is in the list while the check runs and gone afterwards; no id is used up', () => {
  const g = editable(newGame(1));
  const keys = Object.keys(g.objects), next = g.nextObj, stamp = g.timestamp;
  const probe = { ...g.objects[keys[0]], id: '__probe', zone: 'setAside' as const };
  for (const inScope of [false, true]) {
    const run = () => {
      // a list kept from before the stand-in existed ...
      const idsBefore = objectIds(g);
      const seen = withProbeObject(g, probe, () => {
        // ... is not served while it exists: it is the last key, as it would be for a for-in loop
        assert.deepEqual([...objectIds(g)], [...keys, '__probe']);
        assert.equal(objectList(g)[keys.length], probe);
        assert.throws(() => withProbeObject(g, probe, () => 0), /exists/);
        return objectIds(g).length;
      });
      assert.equal(seen, keys.length + 1);
      // ... and afterwards the list is that of the map again, without it
      assert.ok(!('__probe' in g.objects));
      assert.deepEqual([...objectIds(g)], keys);
      assert.deepEqual([...idsBefore], keys);
      // a check that throws still removes it
      assert.throws(() => withProbeObject(g, probe, () => { objectIds(g); throw new Error('boom'); }), /boom/);
      assert.deepEqual([...objectIds(g)], keys);
    };
    if (inScope) withCharsMemo(g, run); else run();
  }
  assert.equal(g.nextObj, next);
  assert.equal(g.timestamp, stamp);
  assert.deepEqual(Object.keys(g.objects), keys);
});

test('nothing in src/engine, src/cards or src/ai adds or removes a key of g.objects except newObject / dropObject / withProbeObject', () => {
  // The kept list is checked against g.nextObj (advanced by newObject) and a counter (dropObject, withProbeObject).
  // Code that writes `x.objects[id] = …` or `delete x.objects[id]` anywhere else would leave it stale.
  // Replacing the whole map (`x.objects = …`: a view, a dealt world) is fine: lists are kept per map.
  const files: string[] = [];
  const walk = (dir: string) => { for (const f of readdirSync(dir)) { const p = join(dir, f); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.ts')) files.push(p); } };
  for (const d of ['src/engine', 'src/cards', 'src/ai']) walk(join(ROOT, d));
  const hits: string[] = [];
  const DELETE = /\bdelete\s+[\w$.\[\]!?]*\.objects\s*\[/, ASSIGN = /\.objects\s*\[[^\]]+\]\s*=(?!=)/;
  for (const f of files) {
    const rel = relative(ROOT, f);
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, '');
      if (!(DELETE.test(code) || ASSIGN.test(code))) return;
      hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
  assert.ok(files.length > 100, `scanned ${files.length} files`);
  // the three the engine has, all in state.ts: newObject (`g.objects[id] = o`), dropObject (`delete g.objects[id]`) and
  // withProbeObject (`g.objects[o.id] = o`, removed through dropObject)
  const allowed = hits.filter(h => h.startsWith('src/engine/state.ts:'));
  const others = hits.filter(h => !h.startsWith('src/engine/state.ts:'));
  assert.deepEqual(others, [], 'use newObject() / dropObject() to add or remove an object, withProbeObject() for a stand-in that exists for one check (src/engine/state.ts)');
  assert.equal(allowed.length, 3, `state.ts should hold exactly the three writes, found: ${allowed.join(' | ')}`);
});
