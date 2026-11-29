// NET-FIX: host + guest over a fake room that enforces the real room contract (tests/fixtures/fake-room.ts):
// 4 KiB per emit, ~40/s budget with drops past it, random drops, reordering, Promise-returning emit, Message envelopes.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildDb } from '../../src/ui/cards.ts';
import { starterDecks } from '../../src/ui/decks.ts';
import * as Eng from '../../src/ui/engine.ts';
import { Lobby, HostSession, GuestSession, NOT_PERMITTED_TEXT } from '../../src/net/online.ts';
import { openChannel } from '../../src/net/room.ts';
import { normalize, toWire, knownDefs, diff, applyPatch, splitForJson, utf8Len, FRAME_BYTES } from '../../src/net/wire.ts';
import type { PlayerView } from '../../src/engine/types.ts';
import { FakeHub } from '../fixtures/fake-room.ts';

const db = buildDb(JSON.parse(readFileSync('data/cards.json', 'utf8')));
const decks = starterDecks(db);
HostSession.autoPassDelay = [1, 5];
const hubs: FakeHub[] = [];
const lobbies: Lobby[] = [];
after(() => { for (const l of lobbies) l.leave(); for (const h of hubs) h.close(); });

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(f: () => unknown, ms = 15000, what = 'condition') {
  const t0 = Date.now();
  while (!f()) { if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what); await sleep(5); }
}
/** What the guest must see: getView(state, guest) (+ AUTO-PASS notices) with engine internals stripped. */
const expected = (h: HostSession) => { const v = h.guestView(); return normalize({ ...v, state: { ...v.state, ex: {} } }); };

async function lobbyPair(hub: FakeHub, code: string, bestOf: 1 | 3 = 1) {
  const H = (await Lobby.open(code, 'host', { cid: 'H-' + code, sid: 'h', name: 'Host' }, db.byId, hub.client('host')))!;
  const G = (await Lobby.open(code, 'guest', { cid: 'G-' + code, sid: 'g1', name: 'Guest' }, db.byId, hub.client('guest')))!;
  lobbies.push(H, G);
  H.setOptions({ bestOf });
  for (const [l, d] of [[H, decks[0]], [G, decks[1]]] as const) { l.setAutoPass(false); l.setDeck(d.deck, d.name, d.printings); l.setReady(true); }
  await until(() => H.canStart(), 20000, 'lobby ready');
  return { H, G };
}

function sizes(xs: number[]) { const s = [...xs].sort((a, b) => a - b); return { n: s.length, median: s[s.length >> 1], p90: s[Math.floor(s.length * 0.9)], max: s[s.length - 1] }; }

/** Play `n` decisions (bot picks from the full state for whichever seat decides), checking the guest's view each step. */
async function play(H: Lobby, getG: () => Lobby, n: number, log?: { sent: number[]; full: number[] }) {
  let done = 0, games = 0;
  while (done < n) {
    const hs = H.session as HostSession;
    const G = getG();
    await until(() => G.session instanceof GuestSession && G.session.gid === hs.gid && G.session.view() && G.session.ver === hs.ver, 20000, 'guest catch-up');
    const gs = G.session as GuestSession;
    assert.deepEqual(normalize(gs.view()), expected(hs), `guest view = getView(state, guest) at ver ${hs.ver}`);
    if (log) { log.sent.push(hs.lastViewSize.sent); log.full.push(hs.lastViewSize.full); }
    if (hs.state.winner !== null) {
      games++;
      const m = H.state.match!;
      if (m.wins[0] >= 2 || m.wins[1] >= 2) break;
      H.startNext(0);
      continue;
    }
    const p = Eng.getPending(hs.state)!;
    const legal = Eng.getLegalActions(hs.state, p.player).filter(a => a.type !== 'concede');
    const a = Eng.botAction(hs.state, p.player) ?? legal[0];
    const s = p.player === 0 ? hs : gs;
    let err = await s.act(a);
    if (err && legal.length) err = await s.act(legal.find(x => x.type === 'pass' || x.type === 'endTurn') ?? legal[0]);
    assert.equal(err, null, `action failed: ${err}`);
    done++;
  }
  return { done, games };
}

test('wire: diff/patch round-trips views; frames never exceed the cap', () => {
  const s0 = Eng.createGame({ seed: 5, cardDb: db.byId, players: [{ name: 'A', deck: decks[0].deck }, { name: 'B', deck: decks[1].deck }] });
  let s = s0; const known = knownDefs(db.byId);
  let prev = toWire(Eng.getView(s, 1), known);
  for (let i = 0; i < 60 && s.winner === null; i++) {
    const p = Eng.getPending(s)!; s = Eng.applyAction(s, Eng.botAction(s, p.player) ?? Eng.getLegalActions(s, p.player)[0]).state;
    const w = toWire(Eng.getView(s, 1), known);
    assert.deepEqual(applyPatch(prev, diff(prev, w) ?? { o: {} }), w);
    prev = w;
  }
  const tricky = '"\\\n\u0001é漢😀'.repeat(900) + '\ud800';
  const parts = splitForJson(tricky, FRAME_BYTES);
  assert.equal(parts.join(''), tricky);
  for (const p of parts) assert.ok(utf8Len(JSON.stringify(p)) - 2 <= FRAME_BYTES);
});

test('net: full game start + 200 actions host↔guest over a lossy, reordering, rate-limited room; guest view exact every step', { timeout: 240_000 }, async () => {
  const hub = new FakeHub({ drop: 0.15, maxDelay: 40, seed: 7 }); hubs.push(hub);
  const { H, G } = await lobbyPair(hub, 'NETA', 3);
  H.startGame(1234);
  const log = { sent: [] as number[], full: [] as number[] };
  const r = await play(H, () => G, 200, log);
  const hst = H.ch.stats!(), gst = G.ch.stats!();
  console.log('[net] actions', r.done, 'games finished', r.games, 'view msg bytes sent', JSON.stringify(sizes(log.sent)), 'full wire view', JSON.stringify(sizes(log.full)));
  console.log('[net] host channel', JSON.stringify(hst), '\n[net] guest channel', JSON.stringify(gst), '\n[net] room', JSON.stringify(hub.stats));
  assert.equal(r.done, 200);
  assert.equal(hub.stats.rejected, 0, 'no emit over 4 KiB');
  assert.equal(hub.stats.budgetDropped, 0, 'never over the 40/s budget');
  assert.ok(hub.stats.maxBytes <= FRAME_BYTES, `largest emit ${hub.stats.maxBytes}`);
  assert.equal(H.state.debug, undefined); assert.equal(G.state.debug, undefined);
});

test('net: a 70 KB message arrives intact over a lossy room (chunked, NACK resends)', { timeout: 60_000 }, async () => {
  const hub = new FakeHub({ drop: 0.2, maxDelay: 30, seed: 3 }); hubs.push(hub);
  const a = (await openChannel('BIG', hub.client('a')))!; const b = (await openChannel('BIG', hub.client('b')))!;
  const s = Eng.createGame({ seed: 9, cardDb: db.byId, players: [{ name: 'A', deck: decks[0].deck }, { name: 'B', deck: decks[1].deck }] });
  const view = Eng.getView(s, 1);                                // with card defs: ~60 KB of JSON
  let noise = ''; let x = 1; while (noise.length < 30000) { x = (x * 48271) % 2147483647; noise += x.toString(36); }  // incompressible
  const payload = normalize({ t: 'blob', cid: 'a', view, noise });
  const bytes = JSON.stringify(payload).length;
  assert.ok(bytes > 70_000, String(bytes));
  const got: unknown[] = []; const totals: number[] = [];
  b.onMessage(m => got.push(m)); b.onProgress!(p => totals.push(p.total));
  for (let i = 0; i < 3 && !got.length; i++) { await a.send(payload); await until(() => got.length, 8000, 'big message').catch(() => {}); }
  assert.equal(got.length >= 1, true, 'delivered');
  const m = got[0] as Record<string, unknown>; delete m.room;
  assert.deepEqual(m, payload);
  console.log('[net] 70 KB message:', bytes, 'bytes JSON →', Math.max(...totals), 'frames; sender', JSON.stringify(a.stats!()), 'room', JSON.stringify(hub.stats));
  assert.equal(hub.stats.rejected, 0); assert.equal(hub.stats.budgetDropped, 0);
  a.leave(); b.leave();
});

test('net: guest reload resyncs (whole snapshot), then play continues exactly', { timeout: 120_000 }, async () => {
  const hub = new FakeHub({ drop: 0.1, maxDelay: 30, seed: 11 }); hubs.push(hub);
  const { H, G } = await lobbyPair(hub, 'NETB');
  H.startGame(77);
  await play(H, () => G, 25);
  G.leave();
  await sleep(300);
  const G2 = (await Lobby.open('NETB', 'guest', { cid: 'G-NETB', sid: 'g2', name: 'Guest' }, db.byId, hub.client('guest2')))!;
  lobbies.push(G2);
  const d = decks[1]; G2.setDeck(d.deck, d.name, d.printings);
  const hs = H.session as HostSession;
  await until(() => G2.session instanceof GuestSession && G2.session.view() && G2.session.ver === hs.ver, 20000, 'reloaded guest gets the game');
  assert.deepEqual(normalize(G2.session!.view()), expected(hs));
  const r = await play(H, () => G2, 25);
  assert.equal(r.done, 25);
  assert.equal(hub.stats.rejected, 0); assert.equal(hub.stats.budgetDropped, 0);
});

test('net: a burst of messages stays under the room budget (queue paces at ≤ 20/s) and all arrive', { timeout: 30_000 }, async () => {
  const hub = new FakeHub({ seed: 5 }); hubs.push(hub);
  const a = (await openChannel('RATE', hub.client('a')))!; const b = (await openChannel('RATE', hub.client('b')))!;
  const got = new Set<number>(); b.onMessage(m => got.add(m.i as number));
  const t0 = Date.now();
  for (let i = 0; i < 60; i++) void a.send({ t: 'x', cid: 'a', i });
  await until(() => got.size === 60, 10000, 'all 60');
  const secs = (Date.now() - t0) / 1000;
  assert.equal(hub.stats.budgetDropped, 0);
  assert.ok(60 / secs <= 25, `rate ${60 / secs}/s`);
  a.leave(); b.leave();
});

test('net: not_permitted is shown to the player; invalid_argument is surfaced as a debug line', { timeout: 30_000 }, async () => {
  const hub = new FakeHub({ seed: 2 }); hubs.push(hub);
  const room = hub.client('viewer'); room.client.permitted = false;
  const L = (await Lobby.open('PERM', 'guest', { cid: 'V', sid: 'v', name: 'Viewer' }, db.byId, room))!;
  lobbies.push(L);
  await until(() => L.state.error, 5000, 'permission error');
  assert.equal(L.state.error, NOT_PERMITTED_TEXT);
  const hub2 = new FakeHub({ seed: 2, limit: 60 }); hubs.push(hub2);   // a room that refuses everything as too large
  const errs: string[] = []; const orig = console.error; console.error = (...a: unknown[]) => { errs.push(a.join(' ')); };
  try {
    const L2 = (await Lobby.open('INV', 'guest', { cid: 'W', sid: 'w', name: 'W' }, db.byId, hub2.client('w')))!;
    lobbies.push(L2);
    await until(() => L2.state.debug, 5000, 'debug line');
    assert.match(L2.state.debug!, /invalid_argument/);
  } finally { console.error = orig; }
  assert.ok(errs.some(e => /BUG/.test(e)), 'logged loudly');
});

test('net: the guest waiting screen shows progress and offers "Request again" after 10 s of nothing', { timeout: 40_000 }, async () => {
  const hub = new FakeHub({ seed: 4 }); hubs.push(hub);
  const { H, G } = await lobbyPair(hub, 'NETC');
  const progress: string[] = [];
  H.startGame(5);
  await until(() => G.session, 10000, 'guest session');
  G.session!.onStatus(s => { if (s.waitingFor) progress.push(s.waitingFor); });
  await until(() => G.session!.view(), 10000, 'view');
  const hs = H.session as HostSession;
  assert.ok(hs.lastViewSize.full > 20_000);
  // a stalled guest: the host goes silent
  const gs = G.session as GuestSession;
  H.ch.leave();
  await sleep(2500);
  (gs as unknown as { current: PlayerView | null }).current = null;
  (gs as unknown as { waitSince: number }).waitSince = Date.now() - 11_000;
  (gs as unknown as { lastFrame: number }).lastFrame = 0;
  await until(() => gs.status.stalled, 5000, 'stalled');
  assert.ok(typeof gs.requestResync === 'function');
  gs.requestResync();
  assert.equal(gs.status.stalled, false);
  console.log('[net] guest waiting texts:', JSON.stringify([...new Set(progress)].slice(0, 6)));
});
