// Sealed decks in an online lobby: the blank battlefield and a missing Legend / Chosen Champion are allowed
// (TR 602.4.a) and must not make the host reject the guest's deck as "not legal" (bug 2026-11-29).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildDb } from '../../src/ui/cards.ts';
import { autoBuild, openPacks, BLANK_BF } from '../../src/ui/sealed.ts';
import * as Eng from '../../src/ui/engine.ts';
import { Lobby, HostSession, deckIdsKnown } from '../../src/net/online.ts';
import type { DeckList } from '../../src/engine/types.ts';
import { FakeHub } from '../fixtures/fake-room.ts';

const db = buildDb(JSON.parse(readFileSync('data/cards.json', 'utf8')));
HostSession.autoPassDelay = [1, 5];
const hubs: FakeHub[] = []; const lobbies: Lobby[] = [];
after(() => { for (const l of lobbies) l.leave(); for (const h of hubs) h.close(); });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(f: () => unknown, ms = 15000, what = 'condition') {
  const t0 = Date.now();
  while (!f()) { if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what); await sleep(5); }
}
const pool = (seed: number) => ({ id: 'p' + seed, set: 'rad', seed, packs: openPacks(db, seed), at: 0 });
function sealed(seed: number, o: { blankBf?: boolean; noLegend?: boolean; noChampion?: boolean } = {}): DeckList {
  const d = autoBuild(db, pool(seed));
  if (o.blankBf) d.battlefields = [d.battlefields[0] ?? BLANK_BF, BLANK_BF, d.battlefields[2] ?? BLANK_BF];
  if (o.noLegend) d.legend = '';
  if (o.noChampion && d.champion) { d.main = [...d.main, d.champion]; d.champion = ''; }
  return d;
}

test('sealed: placeholders are not unknown cards', () => {
  const d = sealed(11, { blankBf: true, noLegend: true, noChampion: true });
  assert.ok(Eng.validateDeck(d, db.byId).ok, JSON.stringify(Eng.validateDeck(d, db.byId)));
  assert.ok(deckIdsKnown(d, db.byId));
  assert.ok(!deckIdsKnown({ ...d, main: [...d.main, 'no-such-card'] }, db.byId));
  assert.ok(!deckIdsKnown({ ...d, format: undefined }, db.byId), 'constructed decks still need real ids');
});

test('sealed: guest with a blank battlefield and no legend/champion is accepted and the game starts', { timeout: 60_000 }, async () => {
  const hub = new FakeHub({ drop: 0, maxDelay: 5, seed: 3 }); hubs.push(hub);
  const H = (await Lobby.open('SEAL', 'host', { cid: 'H', sid: 'h', name: 'Host' }, db.byId, hub.client('host')))!;
  const G = (await Lobby.open('SEAL', 'guest', { cid: 'G', sid: 'g', name: 'Guest' }, db.byId, hub.client('guest')))!;
  lobbies.push(H, G);
  H.setAutoPass(false); G.setAutoPass(false);
  H.setDeck(sealed(21, { blankBf: true }), 'Host sealed'); H.setReady(true);
  G.setDeck(sealed(22, { blankBf: true, noLegend: true, noChampion: true }), 'Guest sealed'); G.setReady(true);
  await until(() => H.state.seats.length === 2 && H.state.seats.every(s => s.ready), 20000, 'both seats ready');
  assert.ok(H.state.seats.every(s => s.deckOk !== false), JSON.stringify(H.state.seats));
  assert.ok(H.canStart());
  const s = H.startGame(99);
  assert.ok(s, 'game started');
  await until(() => !!G.session, 20000, 'guest joined the game');
});
