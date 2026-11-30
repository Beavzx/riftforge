// HARD-LOG: human vs Hard-bot games (trained-net deck) are written to the artifact database for the hourly GitHub sync.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gameDoc, uploadGame, resetDbApi, queueGame, flushQueue } from '../../src/ui/game-upload.ts';
import { buildDb } from '../../src/ui/cards.ts';
import { netDecks } from '../../src/ui/decks.ts';
import { LocalSession } from '../../src/net/session.ts';

const db = buildDb(JSON.parse(readFileSync('data/cards.json', 'utf8')));
const G = globalThis as { claude?: unknown; localStorage?: unknown };
const mem = new Map<string, string>();
G.localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); }, removeItem: (k: string) => { mem.delete(k); } };
afterEach(() => { delete G.claude; resetDbApi(); mem.clear(); });
function fakeDb(fail?: string) {
  const writes: { path: string; data: Record<string, unknown> }[] = [];
  G.claude = { use: async (n: string) => n === 'db' ? { doc: (path: string) => ({ set: async (data: Record<string, unknown>) => { if (fail) throw { code: fail, message: fail }; writes.push({ path, data }); } }) } : null };
  return writes;
}
async function playedGame() {
  const nd = netDecks();
  const sess = new LocalSession({ seed: 5, cardDb: db.byId, players: [{ name: 'Jonathon', deck: nd[0].deck }, { name: 'Forge Bot', deck: nd[1].deck }] }, 'bot', { botDelay: 0, ai: ['rules', 'rules'] });
  for (let i = 0; i < 4000 && sess.state.winner === null; i++) {
    const v = sess.view(); if (!v.pending || v.pending.player !== 0) { await new Promise(r => setTimeout(r, 0)); continue; }
    const a = v.legal.find(x => x.type !== 'concede' && x.type !== 'cancel'); if (!a) break; sess.act(a);
    await new Promise(r => setTimeout(r, 0));
  }
  return sess;
}

test('a game document: searchable fields, the replayable record, the log; under the 256 KiB limit', async () => {
  const sess = await playedGame();
  const doc = gameDoc('g1', sess.gameRecord(), sess.state, { player: 'Jonathon', playerDeck: 'A', botDeck: 'B', sims: 32, step: 9751 }, 'finished');
  assert.equal(doc.level, 'neural'); assert.equal(doc.step, 9751); assert.equal(doc.sims, 32);
  assert.ok(['player won', 'bot won', 'unfinished'].includes(doc.result as string));
  const rec = doc.record as { actions: unknown[]; setup: { seed: number } };
  assert.equal(rec.setup.seed, 5); assert.ok(rec.actions.length > 10);
  assert.ok(String(doc.log).includes('[T1]'));
  assert.ok(JSON.stringify(doc).length < 256 * 1024);
});

test('upload writes games/<id>; a refused write is final; a transient one is queued and retried', async () => {
  const sess = await playedGame();
  const doc = gameDoc('g2', sess.gameRecord(), sess.state, { player: 'J', playerDeck: 'A', botDeck: 'B', sims: 16 }, 'finished');
  let w = fakeDb();
  assert.equal(await uploadGame(doc), 'uploaded'); assert.equal(w[0].path, 'games/g2');
  resetDbApi(); fakeDb('invalid_argument');
  assert.equal(await uploadGame(doc), 'not-allowed');
  resetDbApi(); fakeDb('unavailable');
  assert.equal(await uploadGame(doc), 'queued');
  resetDbApi(); w = fakeDb();
  await flushQueue();
  assert.deepEqual(w.map(x => x.path), ['games/g2']);
  queueGame({ id: 'g3' }); resetDbApi(); w = fakeDb(); await flushQueue(); assert.deepEqual(w.map(x => x.path), ['games/g3']);
});

test('no db capability (outside the artifact): nothing is written', async () => {
  assert.equal(await uploadGame({ id: 'x' }), 'unavailable');
});
