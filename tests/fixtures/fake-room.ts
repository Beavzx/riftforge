// NET-FIX: a fake page `room` capability for node tests that enforces the real contract:
//  - emit(topic, data) returns a Promise; data over 4 KiB (UTF-8 bytes of its JSON) rejects with code invalid_argument;
//  - emits + presence share a budget of ~40/s (burst 80) per client; past it emits are silently DROPPED;
//  - best-effort delivery: random drops, random latency (so reordering), nothing queued or replayed;
//  - handlers get a Message { topic, data, peer, isMe, sameTab }; the sender gets its own echo (isMe, sameTab);
//  - presence objects ≤ 4 KiB; join(name) gives a named sub-room with the same limits; connected()/onConnection.
import type { RoomLike } from '../../src/net/room.ts';

export interface HubOpts {
  drop?: number;          // 0..1 random drop per delivery
  maxDelay?: number;      // ms; each delivery waits a random 0..maxDelay (reorders)
  rate?: number;          // emits/s budget per client (default 40)
  burst?: number;         // default 80
  seed?: number;
  limit?: number;         // bytes per emit (default 4096)
}

export interface HubStats { emits: number; delivered: number; dropped: number; rejected: number; budgetDropped: number; maxBytes: number }

const utf8 = (s: string) => new TextEncoder().encode(s).length;

function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

interface Member { id: string; handlers: Map<string, ((m: unknown) => void)[]>; peerFns: Set<(p: unknown) => void>; presence: unknown; client: FakeClient }

export class FakeClient {
  tokens: number; last = Date.now(); up = true; permitted = true; limit: number;
  connFns = new Set<(up: boolean) => void>();
  rooms: Member[] = [];
  constructor(public hub: FakeHub, public id: string) { this.tokens = hub.burst; this.limit = hub.o.limit ?? 4096; }
  take(): boolean {
    const now = Date.now();
    this.tokens = Math.min(this.hub.burst, this.tokens + (now - this.last) * this.hub.rate / 1000); this.last = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1; return true;
  }
  setUp(up: boolean) { this.up = up; for (const f of this.connFns) f(up); }
}

export class FakeHub {
  rooms = new Map<string, Set<Member>>();
  stats: HubStats = { emits: 0, delivered: 0, dropped: 0, rejected: 0, budgetDropped: 0, maxBytes: 0 };
  rand: () => number;
  rate: number; burst: number;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  constructor(public o: HubOpts = {}) { this.rand = rng(o.seed ?? 1); this.rate = o.rate ?? 40; this.burst = o.burst ?? 80; }

  /** A client's root room (what claude.use('room') resolves to for one viewer). */
  client(id: string): RoomLike & { client: FakeClient } {
    const c = new FakeClient(this, id);
    return Object.assign(this.mkRoom(c, 'root'), { client: c });
  }

  private later(fn: () => void, ms: number) {
    const t = setTimeout(() => { this.timers.delete(t); fn(); }, ms);
    this.timers.add(t);
  }
  close() { for (const t of this.timers) clearTimeout(t); this.timers.clear(); }

  private notify(name: string) {
    const set = this.rooms.get(name); if (!set) return;
    const list = [...set].filter(m => m.presence).map(m => m.presence);
    for (const m of set) for (const f of m.peerFns) f(list);
  }

  private mkRoom(c: FakeClient, name: string): RoomLike {
    const me: Member = { id: c.id + '#' + Math.random().toString(36).slice(2, 6), handlers: new Map(), peerFns: new Set(), presence: null, client: c };
    if (!this.rooms.has(name)) this.rooms.set(name, new Set());
    this.rooms.get(name)!.add(me);
    const hub = this;
    const err = (code: string, msg: string) => Object.assign(new Error(code + ': ' + msg), { code });
    return {
      emit(topic: string, data: unknown): Promise<void> {
        hub.stats.emits++;
        let text: string;
        try { text = JSON.stringify(data); } catch { return Promise.reject(err('invalid_argument', 'not JSON')); }
        const bytes = utf8(text);
        hub.stats.maxBytes = Math.max(hub.stats.maxBytes, bytes);
        if (!c.permitted) return Promise.reject(err('not_permitted', 'viewer cannot write'));
        if (bytes > c.limit) { hub.stats.rejected++; return Promise.reject(err('invalid_argument', `data is ${bytes} bytes (max ${c.limit})`)); }
        if (!c.up) { hub.stats.dropped++; return Promise.resolve(); }
        if (!c.take()) { hub.stats.budgetDropped++; return Promise.resolve(); }
        for (const m of hub.rooms.get(name) ?? []) {
          const self = m === me;
          if (!self && (!m.client.up || hub.rand() < (hub.o.drop ?? 0))) { hub.stats.dropped++; continue; }
          const delay = Math.floor(hub.rand() * (hub.o.maxDelay ?? 0));
          hub.later(() => {
            const msg = { topic, data: JSON.parse(text), peer: { id: c.id }, isMe: m.client === c, sameTab: self, at: Date.now() };
            if (!self) hub.stats.delivered++;
            for (const f of m.handlers.get(topic) ?? []) f(msg);
          }, delay);
        }
        return new Promise(res => hub.later(res, 1));
      },
      on(topic: string, fn: (m: unknown) => void) { if (!me.handlers.has(topic)) me.handlers.set(topic, []); me.handlers.get(topic)!.push(fn); return () => {}; },
      presence(p: unknown): Promise<void> {
        if (utf8(JSON.stringify(p)) > 4096) return Promise.reject(err('invalid_argument', 'presence too large'));
        if (!c.take()) { hub.stats.budgetDropped++; return Promise.resolve(); }
        me.presence = p; hub.notify(name); return Promise.resolve();
      },
      onPeers(fn: (p: unknown) => void) { me.peerFns.add(fn); },
      async join(sub: string) { return hub.mkRoom(c, name + '/' + sub); },
      leave() { hub.rooms.get(name)?.delete(me); hub.notify(name); },
      connected() { return c.up; },
      onConnection(fn: (up: boolean) => void) { c.connFns.add(fn); },
    };
  }
}
