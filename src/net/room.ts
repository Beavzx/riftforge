// Thin, defensive wrapper over the page `room` capability. Only ever obtained via claude.use("room").
// NET-FIX: the room contract — emit(topic, data) takes ≤ 4 KiB (UTF-8 bytes of the data's JSON) and returns a Promise that
// rejects (e.g. invalid_argument, not_permitted) instead of throwing; emits + presence share ~40/s (burst 80) and the
// excess is dropped; delivery is best-effort (drops, no replay, nothing queued while disconnected); handlers get a Message
// { topic, data, peer, isMe, sameTab }. The Channel below turns that into "send a logical message of any size":
// compress (wire.ts) → frames {id, part, total} of ≤ FRAME_BYTES → rate-capped queue (≤ 20 emits/s) → reassembly on the
// other side → ack (multi-part) / selective NACK of missing parts on a timeout → sender resends just those parts.
import { FRAME_BYTES, EMIT_LIMIT, canCompress, deflateB64, inflateB64, splitForJson, utf8Len } from './wire';

export interface RoomLike {
  emit(topic: string, data: unknown): unknown;
  on(topic: string, fn: (...args: unknown[]) => void): unknown;
  presence?(obj: unknown): unknown;
  onPeers?(fn: (peers: unknown) => void): unknown;
  join?(name: string): Promise<RoomLike> | RoomLike;
  leave?(): unknown;
  connected?(): boolean;
  onConnection?(fn: (...args: unknown[]) => void): unknown;
}

/** The peers in an onPeers delivery: the platform's PeersChange ({ peers: Peer[] , joined, left, updated }) or a plain array. */
export function peerList(x: unknown): unknown[] {
  if (Array.isArray(x)) return x;
  if (x && typeof x === 'object') { const p = (x as { peers?: unknown }).peers; if (Array.isArray(p)) return p; return Object.values(x as object).filter(v => v && typeof v === 'object' && !Array.isArray(v)); }
  return [];
}

let roomPromise: Promise<RoomLike | null> | null = null;

/** The page-level room, or null when the capability is unavailable (solo still works). */
export function getRoom(): Promise<RoomLike | null> {
  if (!roomPromise) {
    roomPromise = (async () => {
      try {
        const c = (globalThis as unknown as { claude?: { use?: (n: string) => Promise<unknown> } }).claude;
        if (!c || typeof c.use !== 'function') return null;
        // The platform resolves use() to null by itself after ~10 s when no viewer answers; slow (mobile) connections
        // can take longer than our old 4 s cut-off, which wrongly reported "unavailable". Wait the platform's full window.
        const r = await Promise.race([c.use('room'), new Promise(res => setTimeout(() => res(null), 15000))]);
        return (r && typeof r === 'object' && typeof (r as RoomLike).emit === 'function') ? r as RoomLike : null;
      } catch { return null; }
    })();
  }
  return roomPromise;
}

export async function getDb(): Promise<{ get?: (k: string) => Promise<unknown>; set?: (k: string, v: unknown) => Promise<unknown> } | null> {
  try {
    const c = (globalThis as unknown as { claude?: { use?: (n: string) => Promise<unknown> } }).claude;
    if (!c?.use) return null;
    return (await c.use('db')) as never;
  } catch { return null; }
}

/** A failed emit, classified. bug: invalid_argument (we sent something the room refuses — never expected). */
export interface ChannelError { code: string; message: string; kind: 'bug' | 'permission' | 'terminal' | 'transient' }
export interface ChannelStats { emits: number; frames: number; messages: number; resent: number; nacks: number; acks: number; dropped: number; maxFrame: number; queued: number; errors: Record<string, number> }
export interface SendOpts {
  /** latest-wins: a queued, not yet started message with the same key is replaced */
  key?: string;
}

export interface Channel {
  send(msg: Record<string, unknown>, opts?: SendOpts): Promise<void>;
  onMessage(fn: (msg: Record<string, unknown>) => void): () => void;
  setPresence(p: Record<string, unknown>): void;
  onPeers(fn: (peers: Record<string, unknown>[]) => void): () => void;
  leave(): void;
  /** a failed emit (see ChannelError) */
  onError?(fn: (e: ChannelError) => void): () => void;
  /** a multi-part message is arriving: got/total frames */
  onProgress?(fn: (p: { got: number; total: number }) => void): () => void;
  /** the room connection dropped / came back */
  onConnection?(fn: (up: boolean) => void): () => void;
  stats?(): ChannelStats;
}

const TOPIC = 'rf1';
/** Max emits/s we allow ourselves (the room's shared budget is ~40/s incl. presence; past it emits are dropped). */
export const SEND_RATE = 20;
const BURST = 8;
/** Compress messages longer than this (bytes of JSON). */
const Z_MIN = 700;
/** Receiver: NACK missing parts after this long without a new part; give up on a partial message after GIVE_UP_MS. */
const NACK_MS = 500;
const GIVE_UP_MS = 20_000;
/** Sender keeps multi-part messages this long for NACKs. */
const KEEP_MS = 20_000;

interface Frame { room: string; s: string; id: number; part: number; total: number; z?: 1; zc?: 1; d: string }
interface Ctrl { room: string; s: string; k: 'ack' | 'nack'; to: string; id: number; miss?: number[]; zc?: 1 }
interface Outgoing { frame: Frame | Ctrl; key?: string; msgId?: number }

const rid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

function classify(e: unknown): ChannelError {
  const o = (e && typeof e === 'object' ? e : {}) as { code?: unknown; name?: unknown; message?: unknown };
  const message = String(o.message ?? e ?? '');
  const raw = String(o.code ?? '') || (/(invalid_argument|not_permitted|rate_limited|resource_exhausted|[a-z]+_[a-z_]+)/.exec(message)?.[1] ?? String(o.name ?? 'error'));
  const code = raw.toLowerCase();
  if (code.includes('invalid_argument')) return { code, message, kind: 'bug' };
  if (code.includes('not_permitted') || code.includes('permission') || code.includes('forbidden')) return { code, message, kind: 'permission' };
  if (/rate|exhausted|busy|timeout|too_many|unavailable_temporarily/.test(code)) return { code, message, kind: 'transient' };
  if (/closed|disconnect|terminat|not_connected|left|gone|ended|revoked|expired|unauthenticated|not_found|unavailable/.test(code)) return { code, message, kind: 'terminal' };
  return { code: code || 'error', message, kind: 'transient' };
}

/** Find our frame in whatever the room handed the listener: a Message {topic, data, peer, isMe, sameTab}, or the bare data. */
function unwrapFrame(args: unknown[], room: string): { f: Record<string, unknown>; sameTab: boolean } | null {
  for (const a of args) {
    let o: unknown = a;
    let sameTab = false;
    if (o && typeof o === 'object') {
      const env = o as Record<string, unknown>;
      if (env.sameTab === true) sameTab = true;
      if (!('room' in env) && 'data' in env) o = env.data;
      else if (!('room' in env)) for (const k of ['payload', 'message', 'msg']) if (env[k] && typeof env[k] === 'object') { o = env[k]; break; }
    }
    if (typeof o === 'string' && o.length <= 2 * EMIT_LIMIT) { try { o = JSON.parse(o); } catch { continue; } }
    if (o && typeof o === 'object' && (o as Record<string, unknown>).room === room) return { f: o as Record<string, unknown>, sameTab };
  }
  return null;
}

/** Join a sub-room for a room code and expose a typed message channel. `rootRoom` overrides claude.use('room') (tests). */
export async function openChannel(code: string, rootRoom?: RoomLike): Promise<Channel | null> {
  const root = rootRoom ?? await getRoom();
  if (!root) return null;
  let sub: RoomLike = root;
  try { if (typeof root.join === 'function') sub = await root.join('riftforge-' + code.toUpperCase()); } catch { sub = root; }
  return makeChannel(sub, root, code.toUpperCase());
}

export function makeChannel(sub: RoomLike, root: RoomLike, room: string): Channel {
  const me = rid();
  const msgFns = new Set<(m: Record<string, unknown>) => void>();
  const peerFns = new Set<(p: Record<string, unknown>[]) => void>();
  const errFns = new Set<(e: ChannelError) => void>();
  const progFns = new Set<(p: { got: number; total: number }) => void>();
  const connFns = new Set<(up: boolean) => void>();
  const st: ChannelStats = { emits: 0, frames: 0, messages: 0, resent: 0, nacks: 0, acks: 0, dropped: 0, maxFrame: 0, queued: 0, errors: {} };
  let active = true;
  let blocked = false;                 // not_permitted: stop sending (every emit would fail)
  let nextId = 1;
  const zLocal = canCompress();
  const noZ = new Map<string, number>(); // senders seen without zc (can't inflate): don't compress while any is around

  // ---- outgoing ----
  const queue: Outgoing[] = [];
  const keep = new Map<number, { frames: Frame[]; at: number }>();   // multi-part messages, for NACKs
  let tokens = BURST, lastFill = Date.now();
  let pumpTimer: ReturnType<typeof setTimeout> | null = null;
  const isUp = () => { try { return typeof sub.connected === 'function' ? sub.connected() !== false : true; } catch { return true; } };
  const report = (e: ChannelError) => {
    st.errors[e.code] = (st.errors[e.code] ?? 0) + 1;
    if (e.kind === 'bug') console.error('[rf] BUG: the room refused a message (' + e.code + '): ' + e.message);
    else console.warn('[rf] emit failed', e.code, e.message);
    if (e.kind === 'permission') { blocked = true; queue.length = 0; }
    for (const f of errFns) { try { f(e); } catch { /* ignore */ } }
  };
  const emitNow = (o: Outgoing) => {
    const f = o.frame;
    const bytes = utf8Len(JSON.stringify(f));
    st.maxFrame = Math.max(st.maxFrame, bytes);
    if (bytes > EMIT_LIMIT) { report({ code: 'invalid_argument', message: `frame of ${bytes} bytes (limit ${EMIT_LIMIT}) not sent`, kind: 'bug' }); return; }
    st.emits++;
    let r: unknown;
    try { r = sub.emit(TOPIC, f); } catch (e) { report(classify(e)); return; }
    if (r && typeof (r as Promise<unknown>).then === 'function') {
      (r as Promise<unknown>).then(undefined, e => {
        const c = classify(e);
        if (c.kind === 'transient' && active && !blocked) { queue.unshift(o); st.resent++; schedule(400); }
        report(c);
      });
    }
  };
  const schedule = (ms: number) => { if (!pumpTimer && active) pumpTimer = setTimeout(() => { pumpTimer = null; pump(); }, ms); };
  const pump = () => {
    if (!active || blocked) return;
    if (!isUp()) { schedule(250); return; }      // nothing is queued by the room while disconnected: hold ours
    const now = Date.now();
    tokens = Math.min(BURST, tokens + (now - lastFill) * SEND_RATE / 1000); lastFill = now;
    while (queue.length && tokens >= 1) { tokens -= 1; emitNow(queue.shift()!); }
    st.queued = queue.length;
    if (queue.length) schedule(Math.ceil((1 - tokens) * 1000 / SEND_RATE) + 1);
  };
  const enqueue = (items: Outgoing[], front = false) => {
    if (front) queue.unshift(...items); else queue.push(...items);
    if (queue.length > 600) { const n = queue.length - 600; queue.splice(0, n); st.dropped += n; console.warn('[rf] send queue overflow; dropped', n); }
    pump();
  };
  const ctrl = (k: 'ack' | 'nack', to: string, id: number, miss?: number[]) => {
    const c: Ctrl = { room, s: me, k, to, id, ...(miss ? { miss } : {}), ...(zLocal ? { zc: 1 as const } : {}) };
    if (k === 'ack') st.acks++; else st.nacks++;
    enqueue([{ frame: c }], true);
  };

  // messages go out in order: compression is async, so sends are serialized
  let sendChain: Promise<void> = Promise.resolve();
  let closing = false;
  function send(msg: Record<string, unknown>, opts: SendOpts = {}): Promise<void> {
    if (!active || blocked || closing) return Promise.resolve();
    const p = sendChain.then(() => sendNow(msg, opts)).catch(e => console.warn('[rf] send failed', e));
    sendChain = p;
    return p;
  }
  async function sendNow(msg: Record<string, unknown>, opts: SendOpts): Promise<void> {
    if (!active || blocked) return;
    const text = JSON.stringify({ ...msg, room });
    let d = text; let z = false;
    const now = Date.now();
    for (const [k, t] of noZ) if (now - t > 60_000) noZ.delete(k);
    if (zLocal && !noZ.size && text.length > Z_MIN) {
      try { const c = await deflateB64(text); if (c.length < utf8Len(text)) { d = c; z = true; } } catch { /* send plain */ }
    }
    if (!active) return;
    const id = nextId++;
    const head = JSON.stringify({ room, s: me, id, part: 0, total: 0, z: 1, zc: 1, d: '' }).length + 16;
    const pieces = z ? chunkPlain(d, FRAME_BYTES - head) : splitForJson(d, FRAME_BYTES - head);
    const frames: Frame[] = pieces.map((p, i) => ({ room, s: me, id, part: i, total: pieces.length, ...(z ? { z: 1 as const } : {}), ...(zLocal ? { zc: 1 as const } : {}), d: p }));
    st.messages++; st.frames += frames.length;
    if (frames.length > 1) {
      keep.set(id, { frames, at: now });
      for (const [k, v] of keep) if (now - v.at > KEEP_MS || keep.size > 64) keep.delete(k); else break;
    }
    if (opts.key) {
      // replace a queued message with the same key that hasn't started going out
      const old = queue.filter(q => q.key === opts.key && q.msgId !== undefined);
      const ids = new Set(old.map(q => q.msgId));
      for (const oid of ids) {
        const qf = queue.filter(q => q.msgId === oid);
        const fr = qf[0]?.frame as Frame | undefined;
        if (fr && qf.length === fr.total) { for (const q of qf) queue.splice(queue.indexOf(q), 1); keep.delete(oid!); }
      }
    }
    enqueue(frames.map(f => ({ frame: f, key: opts.key, msgId: id })));
  }

  // ---- incoming ----
  const partial = new Map<string, { parts: (string | undefined)[]; got: number; z: boolean; last: number; nacks: number; timer: ReturnType<typeof setTimeout> | null; first: number }>();
  const done = new Map<string, number>();           // recently completed message keys (dedupe)
  let chain: Promise<void> = Promise.resolve();
  const markDone = (k: string) => { done.set(k, Date.now()); if (done.size > 512) { const first = done.keys().next().value; if (first !== undefined) done.delete(first); } };
  const deliver = (text: string, z: boolean) => {
    chain = chain.then(async () => {
      let t = text;
      if (z) { if (!zLocal) return; t = await inflateB64(text); }
      const m = JSON.parse(t) as Record<string, unknown>;
      if (!m || typeof m !== 'object' || m.room !== room || typeof m.t !== 'string') return;
      for (const f of msgFns) { try { f(m); } catch (e) { console.warn('[rf] handler error', e); } }
    }).catch(e => console.warn('[rf] bad message', e));
  };
  const progress = (got: number, total: number) => { for (const f of progFns) { try { f({ got, total }); } catch { /* ignore */ } } };
  const armNack = (key: string, s: string, id: number) => {
    const p = partial.get(key); if (!p || !active) return;
    if (p.timer) clearTimeout(p.timer);
    p.timer = setTimeout(() => {
      const q = partial.get(key); if (!q || !active) return;
      if (Date.now() - q.first > GIVE_UP_MS || q.nacks > 12) { partial.delete(key); return; }
      const miss: number[] = []; q.parts.forEach((x, i) => { if (x === undefined) miss.push(i); });
      q.nacks++;
      ctrl('nack', s, id, miss.slice(0, 200));
      armNack(key, s, id);
    }, NACK_MS * Math.min(4, 1 + partial.get(key)!.nacks));
  };
  const onFrame = (f: Record<string, unknown>) => {
    const s = f.s; if (typeof s !== 'string' || s === me) return;   // our own echo
    if (f.zc !== 1) noZ.set(s, Date.now()); else noZ.delete(s);
    if (f.k === 'ack' || f.k === 'nack') {
      if (f.to !== me || typeof f.id !== 'number') return;
      const kept = keep.get(f.id);
      if (f.k === 'ack') { keep.delete(f.id); return; }
      if (!kept || !Array.isArray(f.miss)) return;
      const miss = (f.miss as unknown[]).filter((i): i is number => Number.isInteger(i) && (i as number) >= 0 && (i as number) < kept.frames.length);
      const queuedParts = new Set(queue.filter(q => q.msgId === f.id).map(q => (q.frame as Frame).part));
      const again = miss.filter(i => !queuedParts.has(i)).map(i => ({ frame: kept.frames[i], msgId: f.id as number }));
      st.resent += again.length;
      if (again.length) enqueue(again, true);
      return;
    }
    const { id, part, total, d } = f as unknown as Frame;
    if (!Number.isInteger(id) || !Number.isInteger(total) || !Number.isInteger(part) || total < 1 || total > 400 || part < 0 || part >= total || typeof d !== 'string') return;
    const key = s + ':' + id;
    if (done.has(key)) { if (total > 1) ctrl('ack', s, id); return; }   // a resend after our ack was lost
    if (total === 1) { markDone(key); deliver(d, f.z === 1); return; }
    let p = partial.get(key);
    if (!p) { p = { parts: new Array(total).fill(undefined), got: 0, z: f.z === 1, last: 0, nacks: 0, timer: null, first: Date.now() }; partial.set(key, p); }
    if (p.parts.length !== total) return;
    if (p.parts[part] === undefined) { p.parts[part] = d; p.got++; }
    p.last = Date.now();
    progress(p.got, total);
    if (p.got === total) {
      if (p.timer) clearTimeout(p.timer);
      partial.delete(key); markDone(key);
      ctrl('ack', s, id);
      deliver(p.parts.join(''), p.z);
    } else armNack(key, s, id);
  };
  try {
    sub.on(TOPIC, (...args: unknown[]) => {
      if (!active) return;
      const u = unwrapFrame(args, room); if (!u || u.sameTab) return;
      const f = u.f;
      // a pre-NET-FIX peer (plain message object): accept it as a whole message
      if (typeof f.t === 'string' && typeof f.s !== 'string') { for (const fn of msgFns) { try { fn(f); } catch (e) { console.warn('[rf] handler error', e); } } return; }
      onFrame(f);
    });
  } catch (e) { console.warn('[rf] room.on failed', e); }
  try {
    sub.onPeers?.((peers: unknown) => {
      if (!active) return;
      const list = peerList(peers);   // the platform hands { peers, joined, left, updated }
      const pres = list.map(extractPresence).filter(Boolean) as Record<string, unknown>[];
      for (const f of peerFns) f(pres);
    });
  } catch { /* optional */ }
  try {
    sub.onConnection?.((...a: unknown[]) => {
      if (!active) return;
      const x = a[0] as unknown;
      const up = typeof x === 'boolean' ? x : x && typeof x === 'object' && 'connected' in (x as object) ? !!(x as { connected: unknown }).connected : isUp();
      if (up) pump();
      for (const f of connFns) { try { f(up); } catch { /* ignore */ } }
    });
  } catch { /* optional */ }
  return {
    send,
    onMessage(fn) { msgFns.add(fn); return () => msgFns.delete(fn); },
    setPresence(p) {
      try {
        const obj = { ...p, room };
        if (utf8Len(JSON.stringify(obj)) > 1024) { console.error('[rf] BUG: presence too large'); return; }
        const r = sub.presence?.(obj) as Promise<unknown> | undefined;
        if (r && typeof r.then === 'function') r.then(undefined, e => report(classify(e)));
      } catch (e) { report(classify(e)); }
    },
    onPeers(fn) { peerFns.add(fn); return () => peerFns.delete(fn); },
    onError(fn) { errFns.add(fn); return () => errFns.delete(fn); },
    onProgress(fn) { progFns.add(fn); return () => progFns.delete(fn); },
    onConnection(fn) { connFns.add(fn); return () => connFns.delete(fn); },
    stats() { return { ...st, queued: queue.length, errors: { ...st.errors } }; },
    leave() {
      if (closing) return;
      closing = true; msgFns.clear(); peerFns.clear(); progFns.clear(); connFns.clear();
      for (const p of partial.values()) if (p.timer) clearTimeout(p.timer);
      partial.clear();
      // flush what's queued (e.g. 'bye') within the room's burst, then stop
      const stop = () => {
        const rest = queue.splice(queue.length - Math.min(queue.length, BURST));
        if (isUp()) for (const o of rest) emitNow(o);
        active = false; errFns.clear();
        if (pumpTimer) clearTimeout(pumpTimer);
        keep.clear(); queue.length = 0;
        try { if (sub !== root) sub.leave?.(); } catch { /* ignore */ }
      };
      void sendChain.then(stop, stop);
    },
  };
}

function chunkPlain(s: string, n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n));
  return out.length ? out : [''];
}

function extractPresence(p: unknown): Record<string, unknown> | null {
  if (!p || typeof p !== 'object') return null;
  const o = p as Record<string, unknown>;
  if (typeof o.cid === 'string') return o;
  for (const k of ['presence', 'state', 'data', 'meta', 'info']) {
    const inner = o[k] as Record<string, unknown> | undefined;
    if (inner && typeof inner === 'object' && typeof inner.cid === 'string') return inner;
  }
  return null;
}
