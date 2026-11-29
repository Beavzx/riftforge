// BOT-UPGRADE: the "Normal" bot (search AI) inside LocalSession: full games finish without errors, the AI answers on its
// own (no rules-bot fallbacks), and a broken AI never stalls the game (the rules bot moves instead, logged once).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { CardDef, CardId, DeckList } from '../../src/engine/types.ts';
import type { FromAi, ToAi } from '../../src/ai/host.ts';
import { LocalSession, type BotLevel } from '../../src/net/session.ts';
import { checkInvariants } from '../fixtures/invariants.ts';

const db = JSON.parse(readFileSync(new URL('../../data/cards.json', import.meta.url), 'utf8')) as Record<CardId, CardDef>;
const deck = (f: string) => (JSON.parse(readFileSync(new URL(`../../data/meta-decks/${f}`, import.meta.url), 'utf8')) as { deck: DeckList }).deck;

async function play(seed: number, decks: [string, string], ai: BotLevel[], timeoutMs = 240_000) {
  const s = new LocalSession({ seed, cardDb: db, battlefieldSelection: 'random', players: [{ name: 'Normal', deck: deck(decks[0]) }, { name: 'Easy', deck: deck(decks[1]) }] }, 'botvbot', { botDelay: 0, ai, aiSeed: seed });
  const thinking: (number | null)[] = [];
  s.onStatus(st => thinking.push(st.thinking ?? null));
  const t0 = Date.now();
  let inv: string[] = [];
  await new Promise<void>(res => {
    const iv = setInterval(() => {
      if (!inv.length) inv = checkInvariants(s.state);
      if (s.state.winner !== null || Date.now() - t0 > timeoutMs) { clearInterval(iv); res(); }
    }, 10);
  });
  s.close();
  return { s, thinking, inv, secs: (Date.now() - t0) / 1000 };
}

test('full game: Normal (search AI) vs Easy (rules bot) through LocalSession', { timeout: 300_000 }, async () => {
  const { s, thinking, inv, secs } = await play(5, ['04-rek-sai.json', '09-irelia.json'], ['search', 'rules']);
  const t = s.ai!.timings.slice().sort((a, b) => a - b);
  console.log(`Normal vs Easy: winner ${s.state.winner} turn ${s.state.turn} in ${secs}s; AI ${s.aiMode()} ${t.length} decisions, median ${t[t.length >> 1]?.toFixed(1)} ms, max ${t.at(-1)?.toFixed(0)} ms`);
  assert.notEqual(s.state.winner, null, 'the game finished');
  assert.deepEqual(s.errors, []);
  assert.deepEqual(inv, []);
  assert.equal(s.aiMode(), 'main', 'node has no Worker: time-sliced main thread');
  assert.equal(s.aiFallbacks, 0, 'the search AI answered every decision itself');
  assert.ok(t.length >= 10);
  assert.ok(thinking.includes(0) && !thinking.includes(1), 'only the search-AI seat shows "Thinking…"');
  assert.equal(thinking.at(-1), null, 'not thinking at the end');
});

test('full game: Normal vs Normal (one AI host for both seats)', { timeout: 300_000 }, async () => {
  const { s, inv } = await play(8, ['01-azir.json', '02-vex.json'], ['search', 'search']);
  assert.notEqual(s.state.winner, null);
  assert.deepEqual(s.errors, []);
  assert.deepEqual(inv, []);
  assert.equal(s.aiFallbacks, 0);
});

test('a failing AI falls back to the rules bot for that decision, logs once, never stalls', { timeout: 300_000 }, async () => {
  class BrokenWorker {
    onmessage: ((e: { data: FromAi }) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    constructor(_u: string) { setTimeout(() => this.onmessage?.({ data: { type: 'ready', protocol: 1 } }), 0); }
    postMessage(m: ToAi) { if (m.type === 'decide') setTimeout(() => this.onmessage?.({ data: { type: 'error', id: m.id, message: 'boom' } }), 0); }
    terminate() { /* */ }
  }
  const g = globalThis as { Worker?: unknown }; const saved = g.Worker; g.Worker = BrokenWorker;
  const warn = console.warn; const warned: string[] = [];
  console.warn = (...a: unknown[]) => { warned.push(a.join(' ')); };
  try {
    const s = new LocalSession({ seed: 3, cardDb: db, battlefieldSelection: 'random', players: [{ name: 'N', deck: deck('06-kai-sa.json') }, { name: 'E', deck: deck('13-sett.json') }] }, 'botvbot',
      { botDelay: 0, ai: ['search', 'rules'], aiWorkerUrl: 'ai-worker.js' });
    const t0 = Date.now();
    await new Promise<void>(res => { const iv = setInterval(() => { if (s.state.winner !== null || Date.now() - t0 > 120_000) { clearInterval(iv); res(); } }, 10); });
    s.close();
    assert.notEqual(s.state.winner, null, 'the game finished');
    assert.deepEqual(s.errors, []);
    assert.ok(s.aiFallbacks > 5, `fallbacks counted (${s.aiFallbacks})`);
    assert.equal(warned.filter(w => w.includes('search AI')).length, 1, 'logged once');
    assert.match(warned[0], /boom/);
  } finally { g.Worker = saved; console.warn = warn; }
});

// ---------------------------------------------------------------- NEURAL-BOT: "Hard — trained net"

test('full game: Hard (trained net, main-thread host) vs Easy through LocalSession', { timeout: 600_000 }, async () => {
  const { AiHost } = await import('../../src/ai/host.ts');
  const { nodeNeuralLoader } = await import('../../src/ai/neural/node-loader.ts');
  const pool = (f: string) => (JSON.parse(readFileSync(new URL(`../../decks/${f}`, import.meta.url), 'utf8')) as { deck: DeckList }).deck;
  const s = new LocalSession({ seed: 12, cardDb: db, battlefieldSelection: 'random', players: [{ name: 'Hard', deck: pool('home-vex.json') }, { name: 'Easy', deck: pool('home-azir.json') }] }, 'botvbot',
    { botDelay: 0, ai: ['neural', 'rules'], aiSeed: 12, neuralSims: 4, aiMakeHost: () => new AiHost(nodeNeuralLoader()) });
  const thinking: (number | null)[] = [];
  s.onStatus(st => thinking.push(st.thinking ?? null));
  let inv: string[] = [];
  const t0 = Date.now();
  await new Promise<void>(res => { const iv = setInterval(() => { if (!inv.length) inv = checkInvariants(s.state); if (s.state.winner !== null || Date.now() - t0 > 500_000) { clearInterval(iv); res(); } }, 10); });
  s.close();
  console.log(`Hard vs Easy: winner ${s.state.winner} turn ${s.state.turn}; net answered ${s.aiAnswered[0]}, fell back ${s.aiFellBack[0]}`);
  assert.notEqual(s.state.winner, null, 'the game finished');
  assert.deepEqual(s.errors, []);
  assert.deepEqual(inv, []);
  assert.equal(s.aiLevels[0], 'neural');
  assert.equal(s.aiMode(), 'main');
  assert.equal(s.aiFallbacks, 0, 'the net answered every decision itself');
  assert.ok(s.aiAnswered[0] >= 10);
  assert.ok(thinking.includes(0) && !thinking.includes(1), 'only the net seat shows "Thinking…"');
  assert.ok(s.state.log.some(e => /^Trained net \(step \d+\): \d+% to win/.test(e.text)), 'win estimate in the log');
});

test('stored bot levels: parseBotLevel keeps neural, maps anything unknown to Normal', async () => {
  const { parseBotLevel } = await import('../../src/net/session.ts');
  assert.deepEqual(['rules', 'search', 'neural', 'hard', undefined, 3].map(parseBotLevel), ['rules', 'search', 'neural', 'search', 'search', 'search']);
});
