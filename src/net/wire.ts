// NET-FIX: wire encoding for online play. The page `room` capability accepts at most 4 KiB (UTF-8 bytes of the JSON text)
// per emit, ~40 emits/s shared with presence (excess dropped), best-effort delivery. So:
//  - views travel without card definitions (both sides have data/cards.json; only the card ids are sent, plus the defs the
//    local db doesn't have, e.g. synthetic tokens) and as JSON deltas against a version the guest acknowledged;
//  - logical messages are compressed (CompressionStream deflate-raw when both sides have it) and cut into frames of
//    ≤ FRAME_BYTES of JSON (room.ts does the framing, queueing, acks and resends).
// Everything here is pure and synchronous except the (de)compression helpers.
import type { CardDef, CardId, GameState, PlayerView } from '../engine/types';

/** Platform limit per emit (UTF-8 bytes of JSON.stringify(data)). */
export const EMIT_LIMIT = 4096;
/** Our cap per frame, with headroom under EMIT_LIMIT. */
export const FRAME_BYTES = 3500;

export function utf8Len(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { n += 4; i++; }
    else n += 3;
  }
  return n;
}

/** UTF-8 bytes `ch` takes inside a JSON string literal (as JSON.stringify writes it). i is the index in s; returns [bytes, chars]. */
function jsonCharCost(s: string, i: number): [number, number] {
  const c = s.charCodeAt(i);
  if (c === 0x22 || c === 0x5c) return [2, 1];
  if (c < 0x20) return [c === 8 || c === 9 || c === 10 || c === 12 || c === 13 ? 2 : 6, 1];
  if (c < 0x80) return [1, 1];
  if (c < 0x800) return [2, 1];
  if (c >= 0xd800 && c <= 0xdbff) {
    if (i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) return [4, 2];
    return [6, 1];                                  // lone surrogate: JSON.stringify escapes it
  }
  if (c >= 0xdc00 && c <= 0xdfff) return [6, 1];
  return [3, 1];
}

/** Cut `s` into pieces whose JSON string literal (without the quotes) is ≤ maxBytes. Never splits a surrogate pair. */
export function splitForJson(s: string, maxBytes: number): string[] {
  const out: string[] = [];
  let start = 0, bytes = 0, i = 0;
  while (i < s.length) {
    const [b, n] = jsonCharCost(s, i);
    if (bytes + b > maxBytes && i > start) { out.push(s.slice(start, i)); start = i; bytes = 0; }
    bytes += b; i += n;
  }
  if (start < s.length || !out.length) out.push(s.slice(start));
  return out;
}

// ---------- JSON diff / patch ----------
// A patch is one of: { v: value } (replace), { o: { key: patch }, r?: [removed keys] } (object),
// { l: newLength, i?: { index: patch }, x?: [appended items] } (array). Values are JSON values (no undefined).
export type Patch = { v: unknown } | { o: Record<string, Patch>; r?: string[] } | { l: number; i?: Record<string, Patch>; x?: unknown[] };

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const isPlain = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

/** Patch turning a into b, or undefined when they are equal. Both must be JSON-normalized (see normalize). */
export function diff(a: unknown, b: unknown): Patch | undefined {
  if (a === b) return undefined;
  if (Array.isArray(a) && Array.isArray(b)) {
    const i: Record<string, Patch> = {};
    let any = false;
    const n = Math.min(a.length, b.length);
    for (let k = 0; k < n; k++) { const p = diff(a[k], b[k]); if (p) { i[k] = p; any = true; } }
    if (!any && a.length === b.length) return undefined;
    const p: Patch = { l: b.length };
    if (any) p.i = i;
    if (b.length > a.length) p.x = b.slice(a.length);
    // a shifted/reshuffled array: replacing it is smaller than patching every element
    if (any && JSON.stringify(p).length > JSON.stringify(b).length) return { v: b };
    return p;
  }
  if (isPlain(a) && isPlain(b)) {
    const o: Record<string, Patch> = {};
    const r: string[] = [];
    let any = false;
    for (const k of Object.keys(b)) {
      if (!has(a, k)) { o[k] = { v: b[k] }; any = true; continue; }
      const p = diff(a[k], b[k]); if (p) { o[k] = p; any = true; }
    }
    for (const k of Object.keys(a)) if (!has(b, k)) r.push(k);
    if (!any && !r.length) return undefined;
    return r.length ? { o, r } : { o };
  }
  return { v: b };
}

/** Apply a patch without mutating `base` (unchanged subtrees are shared). Throws on a malformed patch. */
export function applyPatch(base: unknown, p: Patch): unknown {
  if (!p || typeof p !== 'object') throw new Error('bad patch');
  if ('v' in p) return p.v;
  if ('o' in p) {
    if (!isPlain(base) || !isPlain(p.o)) throw new Error('bad object patch');
    const out: Record<string, unknown> = { ...base };
    if (p.r) { if (!Array.isArray(p.r)) throw new Error('bad patch'); for (const k of p.r) delete out[String(k)]; }
    for (const [k, sp] of Object.entries(p.o)) {
      if (k === '__proto__') throw new Error('bad patch');
      out[k] = applyPatch(has(base, k) ? base[k] : undefined, sp);
    }
    return out;
  }
  if ('l' in p) {
    if (!Array.isArray(base) || !Number.isInteger(p.l) || p.l < 0 || p.l > 100_000) throw new Error('bad array patch');
    const out = base.slice(0, Math.min(base.length, p.l));
    if (p.i) for (const [k, sp] of Object.entries(p.i)) { const j = Number(k); if (!Number.isInteger(j) || j < 0 || j >= out.length) throw new Error('bad array patch'); out[j] = applyPatch(out[j], sp); }
    if (p.x) { if (!Array.isArray(p.x)) throw new Error('bad patch'); out.push(...p.x); }
    if (out.length !== p.l) throw new Error('bad array patch length');
    return out;
  }
  throw new Error('bad patch');
}

export const normalize = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

// ---------- views on the wire ----------
/** A view as sent: state.cards emptied (card ids in `cids`; defs the receiver lacks in `cx`), engine internals stripped. */
export interface WireView extends PlayerView { cids: CardId[]; cx?: Record<CardId, CardDef> }

/**
 * Wire form of a redacted view. `known(id, def)` says whether the receiver's local db has exactly this def (the host
 * checks against its own copy of data/cards.json, which the guest also has). Result is JSON-normalized.
 */
export function toWire(view: PlayerView, known: (id: CardId, def: CardDef) => boolean): WireView {
  const cids: CardId[] = []; const cx: Record<CardId, CardDef> = {};
  for (const [id, d] of Object.entries(view.state.cards ?? {})) { cids.push(id); if (!known(id, d)) cx[id] = d; }
  const st = { ...view.state, cards: {} } as Partial<GameState>;
  delete st.ex;                                // engine-internal (may embed unredacted replay state); the guest gets {}
  const w = { ...view, state: st as GameState, cids } as WireView;
  if (Object.keys(cx).length) w.cx = cx;
  return normalize(w);
}

/** Rebuild the PlayerView from its wire form with the local card db. Returns a private deep copy. */
export function fromWire(w: WireView, db: Record<CardId, CardDef>): PlayerView {
  const v = structuredClone(w) as Partial<WireView>;
  const cards: GameState['cards'] = {};
  for (const id of w.cids ?? []) { const d = w.cx?.[id] ?? db[id]; if (d) cards[id] = structuredClone(d); }
  delete v.cids; delete v.cx;
  const view = v as PlayerView;
  view.state = { ...view.state, cards, ex: {} as GameState['ex'] };
  return view;
}

/** Cache of "is this def the same as in my db" (by JSON text; defs are immutable). */
export function knownDefs(db: Record<CardId, CardDef>): (id: CardId, def: CardDef) => boolean {
  const memo = new Map<CardId, boolean>();
  return (id, def) => {
    let r = memo.get(id);
    if (r === undefined) { const mine = db[id]; r = !!mine && (mine === def || JSON.stringify(mine) === JSON.stringify(def)); memo.set(id, r); }
    return r;
  };
}

// ---------- compression ----------
type CS = new (f: string) => TransformStream<Uint8Array, Uint8Array>;
const G = globalThis as unknown as { CompressionStream?: CS; DecompressionStream?: CS };
let zOk: boolean | null = null;
/** deflate-raw CompressionStream + DecompressionStream available (Chromium 103+, Firefox 113+, Safari 16.4+, Node 21+). */
export function canCompress(): boolean {
  if (zOk !== null) return zOk;
  try { zOk = typeof G.CompressionStream === 'function' && typeof G.DecompressionStream === 'function' && !!new G.CompressionStream('deflate-raw') && !!new G.DecompressionStream('deflate-raw'); }
  catch { zOk = false; }
  return zOk;
}
async function pipe(bytes: Uint8Array, T: TransformStream<Uint8Array, Uint8Array>): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(T);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
export function toB64(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}
export function fromB64(s: string): Uint8Array {
  const bin = atob(s); const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
/** text -> base64(deflate-raw(utf8)) */
export async function deflateB64(text: string): Promise<string> {
  return toB64(await pipe(new TextEncoder().encode(text), new G.CompressionStream!('deflate-raw')));
}
export async function inflateB64(b64: string): Promise<string> {
  return new TextDecoder().decode(await pipe(fromB64(b64), new G.DecompressionStream!('deflate-raw')));
}
