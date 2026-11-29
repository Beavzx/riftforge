// Open-games list (user 2026-11-28: "instead of a room code can you just show a list of lobbies being hosted").
// The page-level room is the lobby everyone with the page open is in (each game then runs in its own joined room). A host
// advertises its open game in its presence there; everyone on the home screen lists the hosts' presences. Presence is cleared
// by the platform when a viewer leaves, so a closed tab drops off the list by itself. Presence is untrusted (anyone can set
// it): it only lists a room code to join — joining still goes through the normal lobby handshake.
import { getRoom, peerList, type RoomLike } from './room';
export { peerList };

export interface OpenGame { cid: string; name: string; code: string; deck?: string; bestOf?: number; at: number }
type Listener = (games: OpenGame[]) => void;

const clip = (v: unknown, n: number): string => (typeof v === 'string' ? v : '').replace(/[\u0000-\u001f]/g, '').slice(0, n);

function parse(p: unknown, myCid: string): OpenGame | null {
  if (!p || typeof p !== 'object') return null;
  let o = p as Record<string, unknown>;
  if (o.isMe === true) return null;
  if (!o.rfHost) for (const k of ['presence', 'state', 'data', 'meta', 'info']) { const x = o[k]; if (x && typeof x === 'object' && (x as Record<string, unknown>).rfHost) { o = x as Record<string, unknown>; break; } }
  const h = o.rfHost as Record<string, unknown> | undefined;
  if (!h || typeof h !== 'object') return null;
  const cid = clip(o.cid, 64), code = clip(h.code, 12).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!cid || cid === myCid || code.length < 4) return null;
  return { cid, name: clip(o.name, 24) || 'Player', code, deck: clip(h.deck, 60) || undefined, bestOf: h.bestOf === 3 ? 3 : 1, at: Number(h.at) || 0 };
}

const DIR = '__dir__';   // the frame "room" of directory messages (never a lobby code, so lobbies ignore them)
const ADV_EVERY = 4000, ADV_TTL = 13000;

export class Directory {
  private room: RoomLike | null = null;
  private games: OpenGame[] = [];
  private fromPresence: OpenGame[] = [];
  /** user 2026-11-29 ("we still can't see each other"): hosts also announce their room on the event topic every few
   *  seconds (and when someone arrives), so the list works even where presence doesn't reach the others */
  private heard = new Map<string, { g: OpenGame; seen: number }>();
  private advTimer: ReturnType<typeof setInterval> | null = null;
  peerCount = 0;
  private fns = new Set<Listener>();
  private mine: Record<string, unknown> | null = null;
  private started = false;
  constructor(private me: { cid: string; name: string }) {}

  async start(): Promise<boolean> {
    if (this.started) return !!this.room;
    this.started = true;
    this.room = await getRoom();
    if (!this.room) return false;
    try {
      this.room.onPeers?.((peers: unknown) => {
        // the platform hands a PeersChange { peers, joined, left, updated } (each peer: { peer, presence, ... }); the fake room an array
        const list = peerList(peers);
        this.peerCount = list.length;
        const joined = (peers && typeof peers === 'object' && Array.isArray((peers as { joined?: unknown[] }).joined)) ? (peers as { joined: unknown[] }).joined.length : 0;
        if (joined && this.mine) this.announce();
        this.onList(list);
      });
    } catch { /* optional */ }
    try {
      this.room.on('rf1', (...args: unknown[]) => {
        for (const a of args) {
          let d: unknown = a && typeof a === 'object' && 'data' in (a as object) ? (a as { data: unknown }).data : a;
          if (typeof d === 'string') { try { d = JSON.parse(d); } catch { continue; } }
          if (!d || typeof d !== 'object') continue;
          const m = d as Record<string, unknown>;
          if (m.room !== DIR || typeof m.cid !== 'string' || m.cid === this.me.cid) continue;
          if (m.t === 'unadv') { this.heard.delete(m.cid); this.emitList(); continue; }
          if (m.t === 'adv') { const g = parse({ cid: m.cid, name: m.name, rfHost: m }, this.me.cid); if (g) { this.heard.set(g.cid, { g, seen: Date.now() }); this.emitList(); } }
        }
      });
    } catch { /* optional */ }
    setInterval(() => { const n = this.heard.size; for (const [k, v] of this.heard) if (Date.now() - v.seen > ADV_TTL) this.heard.delete(k); if (this.heard.size !== n) this.emitList(); }, 3000);
    try { const now = (this.room as unknown as { peers?: () => unknown }).peers?.(); if (Array.isArray(now) && now.length) this.onList(now); } catch { /* optional */ }
    this.push();
    return true;
  }
  private onList(list: unknown[]) {
    this.fromPresence = list.map(p => parse(p, this.me.cid)).filter(Boolean) as OpenGame[];
    // a host that left drops off: forget its announcements too
    this.emitList();
  }
  private emitList() {
    const seen = new Set<string>();
    this.games = [...this.fromPresence, ...[...this.heard.values()].map(x => x.g)]
      .filter(g => !seen.has(g.code) && (seen.add(g.code), true))
      .sort((a, b) => b.at - a.at);
    for (const f of this.fns) { try { f(this.games); } catch { /* ignore */ } }
  }
  private announce() {
    const r = this.room; if (!r || !this.mine) return;
    try { const p = r.emit('rf1', { t: 'adv', room: DIR, cid: this.me.cid, name: this.me.name.slice(0, 24), ...this.mine }) as Promise<unknown> | undefined; p?.then?.(undefined, () => {}); } catch { /* best-effort */ }
  }
  list(): OpenGame[] { return this.games; }
  subscribe(fn: Listener): () => void { this.fns.add(fn); fn(this.games); return () => this.fns.delete(fn); }
  setName(name: string) { this.me.name = name; this.push(); }
  /** Advertise my open game (null: not hosting / game full or started). */
  advertise(g: { code: string; deck?: string; bestOf?: number } | null) {
    const next = g ? { code: g.code, deck: g.deck ? g.deck.slice(0, 60) : undefined, bestOf: g.bestOf, at: Date.now() } : null;
    if (JSON.stringify(next && { ...next, at: 0 }) === JSON.stringify(this.mine && { ...this.mine, at: 0 })) return;
    const had = !!this.mine;
    this.mine = next; this.push();
    if (this.advTimer) { clearInterval(this.advTimer); this.advTimer = null; }
    if (next) { this.announce(); this.advTimer = setInterval(() => this.announce(), ADV_EVERY); }
    else if (had && this.room) { try { const p = this.room.emit('rf1', { t: 'unadv', room: DIR, cid: this.me.cid }) as Promise<unknown> | undefined; p?.then?.(undefined, () => {}); } catch { /* ignore */ } }
  }
  private push() {
    const r = this.room; if (!r?.presence) return;
    try {
      const out = r.presence({ cid: this.me.cid, name: this.me.name.slice(0, 24), role: 'lobby', ...(this.mine ? { rfHost: this.mine } : { rfHost: null }) }) as Promise<unknown> | undefined;
      if (out && typeof (out as Promise<unknown>).then === 'function') (out as Promise<unknown>).then(undefined, () => {});
    } catch { /* presence is best-effort */ }
  }
}
