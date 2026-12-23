// engine/util.ts clone(): the state copy every applyAction and every determinisation makes. PERF 2026-12 replaced the
// key-by-key loop for record-like objects by cloners compiled per key list. These tests pin that the result is the same
// as the loop it replaced, in everything the loop defined: keys, their order, values, which objects are shared, and
// what goes to structuredClone or throws.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { applyAction, chooseAction, createGame, getLegalActions } from '../../src/engine/index.ts';
import { startKnownTracking } from '../../src/engine/known.ts';
import { clone, compiledClonerCount, setCompiledCloners } from '../../src/engine/util.ts';
import { makeRng } from '../../src/engine/rng.ts';
import type { GameState } from '../../src/engine/types.ts';
import { loadDeckFile } from '../../src/ai/selfplay/decks.ts';
import { cardDb } from '../../tools/sim-lib.ts';

// ---- the implementation before PERF 2026-12 (src/engine/util.ts at d074c95), kept here as the reference
function cloneRef<T>(x: T): T {
  if (typeof x !== 'object' || x === null) return typeof x === 'function' || typeof x === 'symbol' ? structuredClone(x) : x;
  return refInner(x, new Map()) as T;
}
function refInner(x: object, seen: Map<object, unknown>): unknown {
  const done = seen.get(x);
  if (done !== undefined) return done;
  if (Array.isArray(x)) {
    const n = x.length;
    let keys = 0;
    for (const _k in x) keys++;
    if (keys !== n) return refSlow(x, seen);
    const out: unknown[] = [];
    seen.set(x, out);
    for (let i = 0; i < n; i++) {
      const v = x[i];
      out.push(typeof v === 'object' && v !== null ? refInner(v, seen) : typeof v === 'function' || typeof v === 'symbol' ? structuredClone(v) : v);
    }
    return out;
  }
  if (Object.getPrototypeOf(x) !== Object.prototype) return refSlow(x, seen);
  const out: Record<string, unknown> = {};
  seen.set(x, out);
  for (const k of Object.keys(x)) {
    const v = (x as Record<string, unknown>)[k];
    out[k] = typeof v === 'object' && v !== null ? refInner(v, seen) : typeof v === 'function' || typeof v === 'symbol' ? structuredClone(v) : v;
  }
  return out;
}
function refSlow(x: object, seen: Map<object, unknown>): unknown { const c = structuredClone(x); seen.set(x, c); return c; }

/** null when a and b are the same structure: same types, prototypes, own keys in the same order, same primitive values
 *  (Object.is), and the same sharing (the i-th distinct object met on one side is the i-th on the other). With `src`,
 *  also: no object of `b` is an object of the source (a real copy). Otherwise a description of the first difference. */
function diff(a: unknown, b: unknown, src?: Set<object>, ma = new Map<object, number>(), mb = new Map<object, number>(), path = '$'): string | null {
  if (typeof a !== typeof b) return `${path}: type ${typeof a} vs ${typeof b}`;
  if (typeof a !== 'object' || a === null || b === null) return Object.is(a, b) ? null : `${path}: ${String(a)} vs ${String(b)}`;
  const ia = ma.get(a), ib = mb.get(b as object);
  if (ia !== undefined || ib !== undefined) return ia === ib ? null : `${path}: sharing differs (${ia} vs ${ib})`;
  ma.set(a, ma.size); mb.set(b as object, mb.size);
  if (src?.has(b as object)) return `${path}: not copied (the source's own object)`;
  // (an own "__proto__" key, e.g. from JSON.parse, makes the old loop's `out[k] = copy` set the prototype to that copy)
  const pa = Object.getPrototypeOf(a), pb = Object.getPrototypeOf(b);
  if (pa !== pb) { const r = diff(pa, pb, src, ma, mb, `${path}.[[Prototype]]`); if (r) return r; }
  if (a instanceof Map || a instanceof Set || a instanceof Date || ArrayBuffer.isView(a)) {
    try { assert.deepStrictEqual(b, a); return null; } catch { return `${path}: built-in contents`; }
  }
  if (Array.isArray(a) && (a.length !== (b as unknown[]).length)) return `${path}: length`;
  const ka = Reflect.ownKeys(a), kb = Reflect.ownKeys(b as object);
  if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) return `${path}: keys [${ka.map(String).join()}] vs [${kb.map(String).join()}]`;
  for (const k of ka) {
    if (k === 'length' && Array.isArray(a)) continue;
    const da = Object.getOwnPropertyDescriptor(a, k)!, db = Object.getOwnPropertyDescriptor(b as object, k)!;
    if (da.enumerable !== db.enumerable || da.writable !== db.writable || da.configurable !== db.configurable) return `${path}.${String(k)}: property attributes`;
    const r = diff(da.value, db.value, src, ma, mb, `${path}.${String(k)}`);
    if (r) return r;
  }
  return null;
}
function objectsOf(x: unknown, out = new Set<object>()): Set<object> {
  if (typeof x !== 'object' || x === null || out.has(x)) return out;
  out.add(x);
  if (!(x instanceof Map) && !(x instanceof Set)) for (const k of Reflect.ownKeys(x)) { const d = Object.getOwnPropertyDescriptor(x, k)!; if ('value' in d) objectsOf(d.value, out); }
  return out;
}
/** clone(x) against the reference, in both modes (compiled cloners on, off). `times`: repeat so key lists get compiled. */
function check(x: unknown, label: string, times = 3): void {
  for (const compiled of [true, false]) {
    const was = setCompiledCloners(compiled);
    try {
      for (let t = 0; t < times; t++) {
        const r = diff(cloneRef(x), clone(x), objectsOf(x));
        assert.equal(r, null, `${label} (${compiled ? 'compiled' : 'generic'}, pass ${t}): ${r}`);
      }
    } finally { setCompiledCloners(was); }
  }
}

test('clone: records, maps, arrays, sharing and cycles are copied as the key-by-key loop did', () => {
  const shared = { n: 1, list: ['a', 'b'] };
  const rec = { id: 'o1', cardId: 'x', owner: 0, counters: {}, modifiers: [] as unknown[], flag: undefined as unknown, nil: null, t: true, f: 0.5, neg: -0, nan: NaN };
  const cyc: Record<string, unknown> = { name: 'cycle', kids: [] as unknown[] };
  (cyc.kids as unknown[]).push({ parent: cyc, self: null as unknown });
  ((cyc.kids as unknown[])[0] as Record<string, unknown>).self = (cyc.kids as unknown[])[0];
  const cases: [string, unknown][] = [
    ['empty object', {}], ['empty array', []], ['primitives', [1, 'a', null, undefined, true, -0, NaN, 1n]],
    ['record', rec],
    ['same keys, other order', { owner: 0, id: 'o1', cardId: 'x', modifiers: [], counters: {} }],
    ['undefined-valued keys', { a: undefined, b: { c: undefined }, d: [undefined, null] }],
    ['shared object on two paths', { paid: shared, playEvent: { paid: shared }, again: [shared, shared] }],
    ['shared record on two paths', { a: rec, b: rec, c: [rec, { rec }] }],
    ['cycle', cyc],
    ['map-like keys', { o12: { by: 'o3', epoch: 1 }, 'o12#0#act:0': 2, 'hand:0': [3, 'o1.0,o2.0'], 'played:1': 4 }],
    ['integer keys keep their order', { b: 1, 2: 'two', a: 3, 1: 'one', 10: 'ten' }],
    ['player-number record', { 0: { o5: ['x', 'hand:1', 0] }, 1: {} }],
    ['keys with other characters', { 'a b': 1, 'é': 2, '': 3, a1: 4, $x: { _y: [5] }, constructor: 6, toString: 7, hasOwnProperty: 8 }],
    ['own __proto__ key', JSON.parse('{"a": 1, "__proto__": {"x": [1]}, "b": {"__proto__": 2}}')],
    ['nested arrays', [[1, [2, [3, { four: [4] }]]], [{ a: [{ b: [] }] }]]],
    ['many keys', Object.fromEntries(Array.from({ length: 90 }, (_, i) => [`k${String.fromCharCode(97 + (i % 26))}${'x'.repeat(i)}`, { i }]))],
    ['many field-name keys', Object.fromEntries(Array.from({ length: 80 }, (_, i) => ['f' + 'ab'[i % 2].repeat(i + 1), [i]]))],
    ['sparse array', [1, , 3]], ['array with an extra key', Object.assign([1, 2], { index: 0, input: 'x' })],
    ['regex match array', 'ab12'.match(/(\d)(\d)/)],
    ['Map, Set, Date, typed array', { m: new Map([[1, { a: 1 }]]), s: new Set(['x']), d: new Date(5), u: new Uint8Array([1, 2]), f: new Float32Array([0.5]) }],
    ['class instance', { e: new (class Foo { a = 1; b = { c: 2 }; })() }],
    ['null prototype', Object.assign(Object.create(null), { a: 1, b: { c: 2 } })],
    ['boxed and frozen', { n: Object.freeze({ a: [1] }), s: Object.freeze(['x']) }],
  ];
  for (const [label, x] of cases) check(x, label);
  // a getter is read once and copied as a plain value, as before
  let reads = 0;
  const g = { a: 1, get b() { reads++; return { c: 1 }; }, d: 2 };
  for (let t = 0; t < 4; t++) { const c = clone(g); assert.deepEqual(Object.getOwnPropertyDescriptor(c, 'b'), { value: { c: 1 }, writable: true, enumerable: true, configurable: true }); }
  assert.equal(reads, 4);
  // functions and symbols are refused (structuredClone throws), wherever they sit
  for (const bad of [{ f: () => 1 }, [Symbol('s')], { a: { b: [() => 1] } }, { id: 'o1', cardId: 'x', fn() { return 1; } }]) {
    for (let t = 0; t < 4; t++) assert.throws(() => clone(bad), { name: 'DataCloneError' });
    assert.throws(() => cloneRef(bad), { name: 'DataCloneError' });
  }
  for (const p of [1, 'a', null, undefined, true, 2n]) assert.equal(clone(p), p);
});

test('clone: a compiled record cloner is used after a key list repeats, and the copy is independent of the source', () => {
  const was = setCompiledCloners(true);
  try {
    const before = compiledClonerCount();
    const make = () => ({ qqAlpha: 1, qqBeta: { qqGamma: [1, { qqDelta: 2 }] }, qqList: ['a'], qqNone: undefined as unknown });
    for (let t = 0; t < 4; t++) clone(make());
    const made = compiledClonerCount() - before;
    // 0 only where `new Function` is not allowed; here it is: the outer record, { qqGamma } and { qqDelta }
    assert.equal(made, 3);
    const src = make(), c = clone(src);
    c.qqBeta.qqGamma.push(9); (c.qqBeta.qqGamma[1] as { qqDelta: number }).qqDelta = 7; c.qqList.push('b'); c.qqAlpha = 5;
    assert.deepEqual(src, make());
    assert.deepEqual(Object.keys(c), ['qqAlpha', 'qqBeta', 'qqList', 'qqNone']);
    assert.ok('qqNone' in c);
  } finally { setCompiledCloners(was); }
});

test('clone: every state of real games copies exactly as before (the part applyAction copies, and the whole state with its replay base)', { timeout: 600_000 }, () => {
  const ROOT = join(import.meta.dirname, '../..');
  const names = ['home-azir', 'home-vex', 'home-rek-sai', 'home-mordekaiser', 'pool-viktor', 'pool-ornn', 'pool-fiora', 'pool-kennen'];
  const decks = names.map(n => loadDeckFile(join(ROOT, 'decks', n + '.json')));
  let states = 0, inStep = 0;
  for (let gi = 0; gi < 4; gi++) {
    const r = makeRng(77 + gi);
    let g: GameState = createGame({ seed: 500 + gi, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: (gi % 2) as 0 | 1, enforceBanlist: false,
      players: [{ name: 'a', deck: decks[gi * 2].deck }, { name: 'b', deck: decks[gi * 2 + 1].deck }], manualPay: [gi % 2 === 0, gi === 3] });
    if (gi !== 1) startKnownTracking(g);
    for (let n = 0; n < 400 && g.winner === null && g.pending; n++) {
      // the rules bot, with a random legal action now and then (more unusual states)
      const legal = getLegalActions(g, g.pending.player).filter(a => a.type !== 'concede' && a.type !== 'cancel');
      const a = r() < 0.25 && legal.length ? legal[Math.floor(r() * legal.length)] : chooseAction(g, g.pending.player);
      if (!a) break;
      g = applyAction(g, a).state;
      if (n % 3 !== 0) continue;
      states++; if (g.pending?.inStep) inStep++;
      const { cards: _c, ex, log: _l, ...rest } = g;
      const { unit: _u, lastEvents: _e, ...exRest } = ex;
      const part = { ...rest, ex: exRest };
      let d = diff(cloneRef(part), clone(part), objectsOf(part));
      assert.equal(d, null, `game ${gi} action ${n} (state part): ${d}`);
      const { cards: _c2, ...whole } = g;                      // with ex.unit (the replay base and the answers so far)
      d = diff(cloneRef(whole), clone(whole), objectsOf(whole));
      assert.equal(d, null, `game ${gi} action ${n} (whole state): ${d}`);
    }
  }
  assert.ok(states > 150 && inStep > 10, `covered ${states} states, ${inStep} in a decision of a play in progress`);
  assert.ok(compiledClonerCount() > 10, 'the compiled cloners were in use');
});
