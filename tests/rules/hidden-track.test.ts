// hidden-ids.ts trackHidden (the view-alias record state.ex.hid, updated after every action). PERF 2026-12 made it
// reuse the entries of zones whose hidden members did not change, and made the state copy carry ex.hid / ex.known over
// by reference. These tests pin the record against the implementation it replaced, step by step over real games, and
// the two properties the sharing relies on: a step never edits the previous state's records, and the copied state has
// the keys of `ex` in the same order as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { applyAction, chooseAction, createGame, getLegalActions, getView } from '../../src/engine/index.ts';
import { hiddenIdsFor, zoneInstance, type HidRecord } from '../../src/engine/hidden-ids.ts';
import { startKnownTracking } from '../../src/engine/known.ts';
import { makeRng } from '../../src/engine/rng.ts';
import type { GameEvent, GameState, ObjId } from '../../src/engine/types.ts';
import { determinize } from '../../src/ai/determinize.ts';
import { loadDeckFile } from '../../src/ai/selfplay/decks.ts';
import { cardDb } from '../../tools/sim-lib.ts';

// ---- trackHidden before PERF 2026-12 (src/engine/hidden-ids.ts at d074c95), returning the record instead of storing it
function refRecord(prev: GameState | null, g: GameState, events: GameEvent[]): HidRecord {
  const membersInOrder = (ids: ObjId[]): Map<string, ObjId[]> => {
    const byZone = new Map<string, ObjId[]>();
    const add = (id: ObjId) => { const k = zoneInstance(g.objects[id]); let a = byZone.get(k); if (!a) byZone.set(k, a = []); a.push(id); };
    const set = new Set(ids);
    for (const p of g.players) for (const arr of [p.hand, p.mainDeck, p.runeDeck]) for (const id of arr) if (set.delete(id)) add(id);
    for (const id of set) add(id);
    return byZone;
  };
  const touched = new Set<ObjId>();
  const take = (x: unknown) => { if (typeof x === 'string') touched.add(x); else if (Array.isArray(x)) for (const y of x) take(y); };
  for (const e of events) { take(e.obj); take(e.objs); take(e.units); take(e.target); take(e.targets); take(e.cards); }
  const old: HidRecord = prev?.ex.hid ?? {};
  const rec: HidRecord = {};
  const masked = g.ex.cancelFor !== undefined && !!g.pending?.inStep && !!g.ex.unit;
  for (const p of g.players) {
    const v = p.id;
    const was = old[v] ?? {};
    if (masked && g.ex.cancelFor !== v) { rec[v] = was; continue; }
    const now: Record<string, [number, string]> = {};
    for (const k in was) now[k] = [was[k][0], ''];
    for (const [k, ids] of membersInOrder([...hiddenIdsFor(g, v)])) {
      const mem = ids.map(id => `${id}.${g.objects[id].epoch ?? 0}`);
      const prevRec = was[k];
      let bump = !prevRec;
      if (!bump) {
        const before = prevRec[1] ? prevRec[1].split(',') : [];
        const bset = new Set(before);
        bump = mem.some(m => !bset.has(m)) || ids.some(id => touched.has(id));
        if (!bump) {
          const nset = new Set(mem);
          const a = before.filter(m => nset.has(m));
          bump = a.some((m, i) => m !== mem[i]);
        }
      }
      now[k] = [(prevRec?.[0] ?? 0) + (bump ? 1 : 0), mem.join(',')];
    }
    rec[v] = now;
  }
  return rec;
}

const ROOT = join(import.meta.dirname, '../..');
const DECKS = ['home-azir', 'home-vex', 'home-rek-sai', 'home-mordekaiser', 'pool-viktor', 'pool-ornn', 'pool-fiora', 'pool-kennen', 'pool-evelynn', 'pool-akali'];

/** Games of the rules bot with a random legal action now and then; yields every step. */
function* steps(games: number, opts: { known?: boolean } = {}): Generator<{ before: GameState; after: GameState; events: GameEvent[]; cancel: boolean; gi: number; n: number }> {
  const decks = DECKS.map(n => loadDeckFile(join(ROOT, 'decks', n + '.json')));
  for (let gi = 0; gi < games; gi++) {
    const r = makeRng(900 + gi);
    let g: GameState = createGame({ seed: 700 + gi, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: (gi % 2) as 0 | 1, enforceBanlist: false,
      players: [{ name: 'a', deck: decks[(gi * 2) % decks.length].deck }, { name: 'b', deck: decks[(gi * 2 + 1) % decks.length].deck }], manualPay: [gi % 2 === 0, gi % 3 === 0] });
    if (opts.known ?? gi % 2 === 0) startKnownTracking(g);
    for (let n = 0; n < 500 && g.winner === null && g.pending; n++) {
      const legal = getLegalActions(g, g.pending.player).filter(a => a.type !== 'concede');
      // (cancel is kept: a cancelled play returns the record of the state before the play)
      const a = r() < 0.3 && legal.length ? legal[Math.floor(r() * legal.length)] : chooseAction(g, g.pending.player);
      if (!a) break;
      const res = applyAction(g, a);
      yield { before: g, after: res.state, events: res.events, cancel: a.type === 'cancel', gi, n };
      g = res.state;
    }
  }
}

test('trackHidden: the record after every step is the one the previous implementation computes (keys, order, counters, members)', { timeout: 600_000 }, () => {
  let n = 0, cancels = 0, rollbacks = 0, bumps = 0, shared = 0;
  for (const s of steps(8)) {
    n++;
    if (s.cancel) { cancels++; assert.equal(JSON.stringify(s.after.ex.hid), JSON.stringify(s.before.ex.unit!.base.ex.hid), `game ${s.gi} step ${s.n}: cancel`); continue; }
    if (s.events[0]?.type === 'rollback') rollbacks++;
    const want = refRecord(s.before, s.after, s.events);
    // JSON text compares key order too
    assert.equal(JSON.stringify(s.after.ex.hid), JSON.stringify(want), `game ${s.gi} step ${s.n}`);
    if (JSON.stringify(s.after.ex.hid) !== JSON.stringify(s.before.ex.hid)) bumps++;
    if (s.after.ex.hid === s.before.ex.hid) shared++;
  }
  assert.ok(n > 900 && bumps > 150 && shared > 150 && rollbacks + cancels > 0, `covered ${n} steps: ${bumps} changed the record, ${shared} kept the same object, ${rollbacks} rollbacks, ${cancels} cancels`);
});

test('trackHidden: a state copied some other way (structuredClone, JSON) continues with the same record', { timeout: 600_000 }, () => {
  let n = 0;
  for (const s of steps(3)) {
    if (s.cancel || s.n % 7) continue;
    // the same step from a deep copy of the state before it: no entry of that copy was ever seen by trackHidden
    const { cards, ...rest } = s.before;
    const copy = { ...structuredClone(rest), cards } as GameState;
    const legal = getLegalActions(s.before, s.before.pending!.player);
    const again = JSON.stringify(copy.pending) === JSON.stringify(s.before.pending) && legal.length ? applyAction(copy, legal[0]) : null;
    if (!again) continue;
    const direct = applyAction(s.before, legal[0]);
    assert.equal(JSON.stringify(again.state.ex.hid), JSON.stringify(direct.state.ex.hid), `game ${s.gi} step ${s.n}`);
    assert.equal(JSON.stringify(again.state.ex.hid), JSON.stringify(refRecord(copy, again.state, again.events)));
    n++;
  }
  assert.ok(n > 30, `covered ${n} steps`);
});

test('a step, a view and a determinisation leave the previous state as it was, and keep the key order of ex', { timeout: 600_000 }, () => {
  const canon = (x: unknown): string => JSON.stringify(x, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v));
  let n = 0;
  const r = makeRng(5);
  for (const s of steps(4, { known: true })) {
    if (s.n % 5) continue;
    n++;
    const { cards: _c, ...own } = s.before;
    const text = JSON.stringify(own);                       // (key order included)
    // the keys of ex after a step: those of the state the engine copied (the state itself, or the replay base of a play
    // in progress), with unit and lastEvents moved to the end by cloneState, as always. hid and known keep their place.
    const copied = s.before.pending?.inStep && s.before.ex.unit ? s.before.ex.unit.base : s.before;
    const transient = new Set(['unit', 'lastEvents', 'unitEvents', 'cancelFor']);
    const exKeys = Object.keys(s.after.ex).filter(k => k !== 'unitEvents' && k !== 'cancelFor');
    const expect = [...Object.keys(copied.ex).filter(k => !transient.has(k)), 'unit', 'lastEvents'];
    // (a replay base from before the record was started has no `known` key: the checkpoint then adds it at the end)
    const late = !('known' in copied.ex) && 'known' in s.after.ex;
    if (late) expect.push('known');
    assert.deepEqual(exKeys, expect, `game ${s.gi} step ${s.n}: ex keys`);
    assert.ok(exKeys.indexOf('hid') < exKeys.indexOf('unit') && (late || exKeys.indexOf('known') < exKeys.indexOf('unit')) && exKeys.includes('known'));
    for (const p of [0, 1] as const) {
      const v = getView(s.before, p);
      assert.ok(!('hid' in v.state.ex) && !('known' in v.state.ex) && !('viewKey' in v.state.ex));
      const d = determinize(s.before, p, r, { known: true });
      assert.equal(JSON.stringify(d.ex.hid), JSON.stringify(s.before.ex.hid));
      assert.deepEqual(Object.keys(d.ex), [...Object.keys(s.before.ex).filter(k => k !== 'unit' && k !== 'lastEvents'), 'lastEvents', 'unit']);
      // a step in the dealt world
      if (d.pending) { const la = getLegalActions(d, d.pending.player).filter(a => a.type !== 'concede'); if (la.length) applyAction(d, la[Math.floor(r() * la.length)]); }
    }
    assert.equal(JSON.stringify(own), text, `game ${s.gi} step ${s.n}: the state before the step changed`);
    assert.equal(canon(own), canon(JSON.parse(text)));
  }
  assert.ok(n > 80, `covered ${n} steps`);
});
