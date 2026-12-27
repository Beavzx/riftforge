// Small helpers shared by engine modules.
import type { GameState, PlayerId, GameObject, ObjId, LogEntry } from './types.ts';

export class EngineError extends Error {
  constructor(msg: string) { super(msg); this.name = 'EngineError'; }
}

export function obj(g: GameState, id: ObjId): GameObject {
  const o = g.objects[id];
  if (!o) throw new EngineError(`unknown object ${id}`);
  return o;
}

export function tryObj(g: GameState, id: ObjId | undefined | null): GameObject | undefined {
  return id ? g.objects[id] : undefined;
}

export function log(g: GameState, player: PlayerId | null, text: string, ref?: ObjId[]): void {
  const e: LogEntry = { turn: g.turn, player, text };
  if (ref && ref.length) e.ref = ref;
  g.log.push(e);
}

/** A log line whose text names a card only the players in `only` can see: they read `text`, everyone else reads `pub`
 *  (which must not name the card) and gets no `ref` (an object keeps its id when it becomes public later, so a
 *  reference would say afterwards which card the line was about). */
export function logFor(g: GameState, player: PlayerId | null, text: string, ref: ObjId[] | undefined, only: PlayerId[], pub: string): void {
  const e: LogEntry = { turn: g.turn, player, text };
  if (ref && ref.length) e.ref = ref;
  e.only = only; e.pub = pub;
  g.log.push(e);
}

/** The log as `viewer` reads it (getView): a line written for some players only (logFor) is its public wording for
 *  the others; no entry keeps `only` / `pub`. Entries are shared with the real state: the changed ones are copies, and
 *  a log without such a line is returned as it is. */
export function logSeenBy(lg: LogEntry[], viewer: PlayerId): LogEntry[] {
  let out: LogEntry[] | null = null;
  for (let i = 0; i < lg.length; i++) {
    const e = lg[i];
    if (e.only === undefined && e.pub === undefined) continue;
    if (out === null) out = lg.slice();
    const sees = e.only === undefined || e.only.includes(viewer);
    const c: LogEntry = { turn: e.turn, player: e.player, text: sees ? e.text : (e.pub ?? '') };
    if (sees && e.ref) c.ref = e.ref;
    out[i] = c;
  }
  return out ?? lg;
}

export function activePlayers(g: GameState): PlayerId[] {
  return g.players.filter(p => !p.conceded).map(p => p.id);
}

/** Next non-conceded player after p in turn order. */
export function nextPlayer(g: GameState, p: PlayerId): PlayerId {
  const n = g.players.length;
  for (let i = 1; i <= n; i++) {
    const q = ((p + i) % n) as PlayerId;
    if (!g.players[q].conceded) return q;
  }
  return p;
}

/** Players in turn order starting with the turn player (CR 303.2). */
export function turnOrderFrom(g: GameState, start: PlayerId = g.activePlayer): PlayerId[] {
  const out: PlayerId[] = [];
  const n = g.players.length;
  for (let i = 0; i < n; i++) {
    const q = ((start + i) % n) as PlayerId;
    if (!g.players[q].conceded) out.push(q);
  }
  return out;
}

export function opponents(g: GameState, p: PlayerId): PlayerId[] {
  if (g.mode === '2v2') return activePlayers(g).filter(q => q % 2 !== p % 2);
  return activePlayers(g).filter(q => q !== p);
}

/** p and their teammates (2v2 teams by seat parity, CR 491.2); just [p] in other modes. */
export function teamOf(g: GameState, p: PlayerId): PlayerId[] {
  if (g.mode !== '2v2') return [p];
  return g.players.map(q => q.id).filter(q => q % 2 === p % 2);
}

export function isOpponent(g: GameState, a: PlayerId, b: PlayerId): boolean {
  if (a === b) return false;
  if (g.mode === '2v2') return a % 2 !== b % 2;
  return true;
}

/** Deep copy with structuredClone's semantics for the plain JSON-like data the engine keeps in state: own enumerable
 *  keys in order (undefined-valued keys kept), and objects reachable by two paths stay shared in the copy (the state
 *  relies on that, e.g. a chain item's choices.paid and choices.playEvent.paid). Anything that is not a plain object or
 *  packed plain array (Map, Set, Date, class instances, typed arrays, sparse arrays, arrays with extra keys) goes to
 *  structuredClone, and so does anything uncloneable (functions, symbols: those throw, as before).
 *  Several times faster than structuredClone on game states (PERF, 2026-11-27; tools/perf-state-shape.ts).
 *
 *  PERF 2026-12 (docs/perf-2026-12.md): record-like objects are copied by a cloner compiled for their exact key list
 *  (compileCloner below) instead of key by key. The result is the same in every respect the old loop defined: the same
 *  keys in the same order with the same values, the same sharing, the same fallbacks. */
export function clone<T>(x: T): T {
  if (typeof x !== 'object' || x === null) return typeof x === 'function' || typeof x === 'symbol' ? structuredClone(x) : x;
  return cloneInner(x, new Map()) as T;
}

// ---- cloners compiled per key list
//
// The generic loop (`out[k] = copy of x[k]` for each key) pays for every property twice: a keyed load, and a keyed store
// that adds a property to `out` (a hidden-class transition looked up by name, and a properties array that is reallocated
// as it grows). A game state is about 400 objects, most of them records with a fixed key list (GameObject: 13 to 22
// keys), so a state copy was about 5,000 of those stores: 12.5% of a self-play worker's time.
// A compiled cloner is the same copy written out for one key list:
//     const out = { id: x.id, cardId: x.cardId, … };        // one allocation, every property in place, keys in order
//     seen.set(x, out);
//     v = out.counters; if (typeof v === 'object') { if (v !== null) out.counters = cloneInner(v, seen); } else …
// Which key lists get one: only keys made of letters, `_` and `$` (record fields: id, cardId, objIds, …). Objects used
// as maps (keyed by object ids, "o12#0#act:0", "hand:0", "played:1", player numbers) keep the generic loop: their key
// lists never repeat, and integer-like keys or "__proto__" do not mean the same thing in an object literal.
// A key list is compiled the second time it is seen; there is a cap, and where `new Function` is not allowed (a
// browser page with a strict Content-Security-Policy) everything stays on the generic loop. Same result either way.
type Cloner = (x: never, seen: Map<object, unknown>) => unknown;
interface CompiledSig { keys: string[]; fn: Cloner }
const MAX_SIG_KEYS = 64, MAX_CLONERS = 1024, MAX_PENDING = 4096;
const sigsByLength: (CompiledSig[] | undefined)[] = [];
const pendingSigs = new Map<string, number>();
let nCloners = 0;
let canCompile: boolean | null = null;   // null: not tried yet

/** Letters, `_` and `$` only (a record field name; never an array index, never "__proto__"-like by the check below). */
function isFieldName(k: string): boolean {
  const n = k.length;
  if (n === 0) return false;
  for (let i = 0; i < n; i++) {
    const c = k.charCodeAt(i);
    if (!((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c === 36)) return false;
  }
  return k !== '__proto__';
}

function compileCloner(keys: string[]): Cloner | null {
  if (canCompile === false) return null;
  const q = keys.map(k => JSON.stringify(k));
  const src = `return function cloneRecord(x, seen) {
  const out = { ${q.map(k => `${k}: x[${k}]`).join(', ')} };
  seen.set(x, out);
  let v;
${q.map(k => `  v = out[${k}]; if (typeof v === 'object') { if (v !== null) out[${k}] = inner(v, seen); } else if (typeof v === 'function' || typeof v === 'symbol') out[${k}] = sc(v);`).join('\n')}
  return out;
};`;
  try {
    const fn = new Function('inner', 'sc', src)(cloneInner, structuredClone) as Cloner;
    canCompile = true;
    return fn;
  } catch {
    if (canCompile === null) canCompile = false;   // code generation is not allowed here
    return null;
  }
}

/** The compiled cloner for this exact key list, compiling it when it is seen for the second time; null = generic loop. */
function clonerFor(ks: string[], n: number): Cloner | null {
  const list = sigsByLength[n];
  if (list !== undefined) {
    for (let i = 0; i < list.length; i++) {
      const ek = list[i].keys;
      let j = 0;
      while (j < n && ek[j] === ks[j]) j++;
      if (j === n) return list[i].fn;
    }
  }
  if (canCompile === false || nCloners >= MAX_CLONERS) return null;
  for (let i = 0; i < n; i++) if (!isFieldName(ks[i])) return null;
  const sig = ks.join(',');
  const seenBefore = pendingSigs.get(sig);
  if (seenBefore === undefined) {
    if (pendingSigs.size >= MAX_PENDING) pendingSigs.clear();
    pendingSigs.set(sig, 1);
    return null;
  }
  if (seenBefore < 0) return null;                 // could not be compiled: generic loop for good
  const fn = compileCloner(ks);
  if (fn === null) { pendingSigs.set(sig, -1); return null; }
  pendingSigs.delete(sig);
  if (list !== undefined) list.push({ keys: ks, fn }); else sigsByLength[n] = [{ keys: ks, fn }];
  nCloners++;
  return fn;
}

/** Test hook: how many key lists have a compiled cloner (0 where code generation is not allowed). */
export function compiledClonerCount(): number { return nCloners; }
/** Test hook: turn the compiled cloners off (generic loop only) or back on; returns the previous setting. */
export function setCompiledCloners(on: boolean): boolean {
  const was = canCompile !== false;
  if (!on) { canCompile = false; sigsByLength.length = 0; pendingSigs.clear(); nCloners = 0; }
  else if (canCompile === false) canCompile = null;
  return was;
}

function cloneInner(x: object, seen: Map<object, unknown>): unknown {
  const done = seen.get(x);
  if (done !== undefined) return done;
  if (Array.isArray(x)) {
    const n = x.length;
    let keys = 0;
    for (const _k in x) keys++;          // holes or extra (non-index) keys make this differ from n
    if (keys !== n) return slowClone(x, seen);
    const out: unknown[] = [];
    seen.set(x, out);
    for (let i = 0; i < n; i++) {
      const v = x[i];
      out.push(typeof v === 'object' && v !== null ? cloneInner(v, seen) : typeof v === 'function' || typeof v === 'symbol' ? structuredClone(v) : v);
    }
    return out;
  }
  if (Object.getPrototypeOf(x) !== Object.prototype) return slowClone(x, seen);
  const ks = Object.keys(x);
  const n = ks.length;
  if (n <= MAX_SIG_KEYS) {
    if (n === 0) { const empty = {}; seen.set(x, empty); return empty; }
    const fn = clonerFor(ks, n);
    if (fn !== null) return fn(x as never, seen);
  }
  // (An object used as a map is copied here, key by key, into `{}`. That is deliberate: g.objects has 110 to 200 keys,
  // and filled this way V8 switches it to a hash table at its 20th key, the form in which reads by a varying key are
  // fast. Do not copy such a map by object spread, Object.fromEntries or structuredClone, here or anywhere on the search
  // path: each leaves a record-form chain behind which every later copy follows, and the worker loses a fifth of its
  // speed. Building it in a ready-made hash table was tried too and was 4% slower. docs/perf-2026-12.md 7.1;
  // tests/ai/selfplay/objects-map-shape.test.ts asks V8 which form the map has.)
  const out: Record<string, unknown> = {};
  seen.set(x, out);
  for (let i = 0; i < n; i++) {
    const k = ks[i];
    const v = (x as Record<string, unknown>)[k];
    out[k] = typeof v === 'object' && v !== null ? cloneInner(v, seen) : typeof v === 'function' || typeof v === 'symbol' ? structuredClone(v) : v;
  }
  return out;
}

/** Rare shapes (never seen in real states): structuredClone that subtree. */
function slowClone(x: object, seen: Map<object, unknown>): unknown {
  const c = structuredClone(x);
  seen.set(x, c);
  return c;
}

export function cardName(g: GameState, id: ObjId): string {
  const o = g.objects[id];
  if (!o) return id;
  const d = g.cards[o.cardId];
  return d ? d.name : o.cardId;
}

export function combinations<T>(arr: T[], k: number): T[][] {
  const out: T[][] = [];
  const rec = (start: number, acc: T[]) => {
    if (acc.length === k) { out.push(acc.slice()); return; }
    for (let i = start; i < arr.length; i++) { acc.push(arr[i]); rec(i + 1, acc); acc.pop(); }
  };
  rec(0, []);
  return out;
}

export function binom(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return Math.round(r);
}
