// BOT-UPGRADE: the search-AI worker protocol (src/ai/host.ts, src/ai/worker-entry.ts) and the main-thread client
// (src/net/ai-client.ts): the worker module run in-process, timeouts, worker failures, the time-sliced fallback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createGame, applyAction, getView, getLegalActions, validateAction } from '../../src/engine/index.ts';
import { chooseAction } from '../../src/engine/bot.ts';
import type { CardDef, CardId, DeckList, GameState, PlayerId } from '../../src/engine/types.ts';
import { AiHost, AI_PROTOCOL, type FromAi, type ToAi } from '../../src/ai/host.ts';
import { AiClient } from '../../src/net/ai-client.ts';
import { SHIPPED_STEP } from '../fixtures/shipped-net.ts';

const db = JSON.parse(readFileSync(new URL('../../data/cards.json', import.meta.url), 'utf8')) as Record<CardId, CardDef>;
const deck = (f: string) => (JSON.parse(readFileSync(new URL(`../../data/meta-decks/${f}`, import.meta.url), 'utf8')) as { deck: DeckList }).deck;
const decks = [deck('01-azir.json'), deck('06-kai-sa.json')];

/** a main-phase decision of seat 1 with several options (the AI plans a turn there) */
function mainState(): GameState {
  let g = createGame({ seed: 21, cardDb: db, battlefieldSelection: 'random', firstPlayer: 0, players: [{ name: 'A', deck: decks[0] }, { name: 'B', deck: decks[1] }] });
  for (let i = 0; i < 2000 && g.pending; i++) {
    const d = g.pending;
    if (d.player === 1 && !d.inStep && d.kind === 'mainAction' && g.turn >= 4 && getLegalActions(g, 1).length > 4) return g;
    g = applyAction(g, chooseAction(g, d.player)!).state;
  }
  throw new Error('no main decision found');
}
const G = mainState();
const init = (seat: PlayerId): ToAi => ({ type: 'init', seat, seed: 3, decks, cards: G.cards });
const decide = (id: number, extra: Partial<Extract<ToAi, { type: 'decide' }>> = {}): ToAi => ({ type: 'decide', id, seat: 1, view: getView(G, 1), ...extra });

test('worker module in-process: ready, init, decide, errors', async () => {
  const posted: FromAi[] = [];
  const g = globalThis as Record<string, unknown>;
  const saved = { postMessage: g.postMessage, onmessage: g.onmessage };
  g.postMessage = (m: FromAi) => posted.push(structuredClone(m));
  try {
    await import('../../src/ai/worker-entry.ts');
    assert.deepEqual(posted.shift(), { type: 'ready', protocol: AI_PROTOCOL });
    // NEURAL-BOT: the entry queues messages (neural decisions are async): replies arrive after the queue settles
    const send = async (m: ToAi) => { (g.onmessage as (e: { data: ToAi }) => void)({ data: structuredClone(m) }); await new Promise(r => setTimeout(r, 0)); };
    await send(init(1));
    assert.equal(posted.length, 0, 'init has no reply');
    await send(decide(7));
    const r = posted.shift()!;
    assert.equal(r.type, 'action');
    if (r.type !== 'action') return;
    assert.equal(r.id, 7);
    assert.ok(r.action && validateAction(G, r.action) === null, 'a legal action for the real state');
    assert.ok(r.ms >= 0 && r.stats.nodes > 0, 'searched');
    // deterministic for the same seed and view (fresh host)
    const again = new AiHost(); again.handle(init(1));
    const r2 = again.handle(decide(8));
    assert.deepEqual(r2 && r2.type === 'action' ? r2.action : null, r.action);
    await send(decide(9, { seat: 0 }));
    assert.deepEqual(posted.shift(), { type: 'error', id: 9, message: 'no AI for seat 0' });
    await send({ type: 'decide', id: 10, seat: 1, view: null as never });
    const e = posted.shift()!;
    assert.equal(e.type, 'error'); assert.equal((e as { id?: number }).id, 10, 'a broken message is answered, not thrown');
    await send({ type: 'observe', seat: 1, view: getView(G, 1), action: { type: 'endTurn', player: 1 } });
    await send({ type: 'reset' });
    assert.equal(posted.length, 0, 'observe / reset have no reply');
    await send(decide(11));
    assert.equal(posted.shift()!.type, 'error', 'reset forgets the seats');
  } finally { g.postMessage = saved.postMessage; g.onmessage = saved.onmessage; }
});

test('host: hard cap -> timeout error; soft budget -> an answer', () => {
  const h = new AiHost(); h.handle(init(1));
  const r = h.handle(decide(1, { hardMs: 0.0001 }));
  assert.equal(r?.type, 'error');
  assert.match((r as { message: string }).message, /exceeded/);
  const h2 = new AiHost(); h2.handle(init(1));
  const r2 = h2.handle(decide(2, { softMs: 0.0001 }));
  assert.equal(r2?.type, 'action');
  assert.ok(r2?.type === 'action' && r2.action && validateAction(G, r2.action) === null, 'best-so-far answer is legal');
});

// ---------------------------------------------------------------- client: worker lifecycle and fallback

type Behaviour = 'ok' | 'hang' | 'fail-load' | 'throw';
function fakeWorker(behaviour: Behaviour[]) {
  const made: string[] = [];
  return { made, Worker: class {
    onmessage: ((e: { data: FromAi }) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    private host = new AiHost();
    private b: Behaviour;
    constructor(_url: string) {
      this.b = behaviour[Math.min(made.length, behaviour.length - 1)];
      made.push(this.b);
      if (this.b === 'throw') throw new Error('blocked by CSP');
      setTimeout(() => { if (this.b === 'fail-load') this.onerror?.(new Error('404')); else this.onmessage?.({ data: { type: 'ready', protocol: 1 } }); }, 5);
    }
    postMessage(m: ToAi) {
      if (this.b !== 'ok' && m.type === 'decide') return;              // hangs
      const c = structuredClone(m);
      setTimeout(() => { const r = this.host.handle(c); if (r) this.onmessage?.({ data: r }); }, 0);
    }
    terminate() { this.b = 'hang'; }
  } };
}
async function withWorker<T>(W: unknown, f: () => Promise<T>): Promise<T> {
  const g = globalThis as { Worker?: unknown }; const saved = g.Worker; g.Worker = W;
  try { return await f(); } finally { g.Worker = saved; }
}
const opts = { seats: [{ seat: 1 as PlayerId, seed: 3 }], decks, cards: G.cards, workerUrl: 'ai-worker.js', makeHost: () => new AiHost() };

test('client: worker answers', async () => {
  const fw = fakeWorker(['ok']);
  await withWorker(fw.Worker, async () => {
    const c = new AiClient(opts);
    const a = await c.decide(1, getView(G, 1));
    assert.equal(c.mode, 'worker');
    assert.ok(a && validateAction(G, a) === null);
    assert.equal(c.timings.length, 1);
    c.close();
  });
});

test('client: a worker that exceeds the hard cap -> null (rules bot moves) and a fresh worker', async () => {
  const fw = fakeWorker(['hang', 'ok']);
  await withWorker(fw.Worker, async () => {
    const c = new AiClient({ ...opts, hardMs: 1500 });
    const t0 = Date.now();
    assert.equal(await c.decide(1, getView(G, 1)), null);
    assert.ok(Date.now() - t0 >= 2400 && Date.now() - t0 < 6000, 'gave up after hardMs + 1 s');
    assert.match(c.lastError, /no answer/);
    const a = await c.decide(1, getView(G, 1));
    assert.deepEqual(fw.made, ['hang', 'ok'], 'the stuck worker was replaced');
    assert.ok(a && validateAction(G, a) === null, 'the new worker answers');
    c.close();
  });
});

test('client: worker fails to load / is refused -> main-thread fallback', async () => {
  for (const b of ['fail-load', 'throw'] as Behaviour[]) {
    const fw = fakeWorker([b]);
    await withWorker(fw.Worker, async () => {
      const c = new AiClient(opts);
      const a = await c.decide(1, getView(G, 1));
      assert.equal(c.mode, 'main', b);
      assert.ok(c.fallbackReason, 'reason recorded');
      assert.ok(a && validateAction(G, a) === null);
      c.close();
    });
  }
});

test('client: no Worker API -> main thread in time slices (the event loop keeps running)', async () => {
  await withWorker(undefined, async () => {
    const c = new AiClient({ ...opts, sliceMs: 1 });
    assert.equal(c.mode, 'main');
    let ticks = 0;
    const iv = setInterval(() => ticks++, 0);
    const a = await c.decide(1, getView(G, 1));
    clearInterval(iv);
    assert.ok(a && validateAction(G, a) === null);
    assert.ok(ticks > 0, `timers ran during the search (${ticks})`);
    c.close();
  });
});

// ---------------------------------------------------------------- NEURAL-BOT: protocol 2, neural seats

test('protocol 2: a neural seat (init kind neural) answers through AiHost.run with the network\'s stats', { timeout: 120_000 }, async () => {
  const { nodeNeuralLoader } = await import('../../src/ai/neural/node-loader.ts');
  assert.equal(AI_PROTOCOL, 2);
  const h = new AiHost(nodeNeuralLoader());
  const ini: ToAi = { type: 'init', seat: 1, seed: 3, decks, cards: G.cards, opts: { kind: 'neural', sims: 8 } };
  assert.equal(h.handle(ini), null, 'init has no reply');
  assert.ok(h.isAsync(decide(1)), 'a neural decide is async');
  assert.match((h.handle(decide(2)) as { message: string }).message, /async/, 'the sync path refuses a neural decide');
  const r = await h.run(decide(3));
  assert.equal(r?.type, 'action');
  if (r?.type !== 'action') return;
  assert.ok(r.action && validateAction(G, r.action) === null, 'a legal action for the real state');
  const nn = r.stats.neural!;
  assert.equal(nn.step, SHIPPED_STEP); assert.equal(nn.sims, 8); assert.equal(nn.mode, 'search');
  assert.ok(nn.winProb! > 0 && nn.winProb! < 1 && nn.steps.length >= 1 && nn.evals >= 8);
  // deterministic for the same seed and view (fresh host)
  const h2 = new AiHost(nodeNeuralLoader()); h2.handle(ini);
  const r2 = await h2.run(decide(4));
  assert.deepEqual(r2?.type === 'action' ? r2.action : null, r.action);
  // the search seat path is unchanged on the same host
  h.handle(init(0));
  assert.equal(h.isAsync({ ...decide(5), seat: 0 } as ToAi), false);
});

test('protocol 2: neural failures answer an error (the rules bot moves): no loader, bad schema hash, hard cap', { timeout: 120_000 }, async () => {
  const { nodeNeuralLoader } = await import('../../src/ai/neural/node-loader.ts');
  const ini: ToAi = { type: 'init', seat: 1, seed: 3, decks, cards: G.cards, opts: { kind: 'neural', sims: 8 } };
  const none = new AiHost(); none.handle(ini);
  const r1 = await none.run(decide(1));
  assert.equal(r1?.type, 'error'); assert.match((r1 as { message: string }).message, /no network loader/);
  const bad = new AiHost(async () => { const { checkMeta } = await import('../../src/ai/neural/onnx-evaluator.ts'); checkMeta({ schemaHash: 1, step: 1 }); throw new Error('unreachable'); });
  bad.handle(ini);
  const r2 = await bad.run(decide(2));
  assert.equal(r2?.type, 'error'); assert.match((r2 as { message: string }).message, /schemaHash 1 != encoder/);
  const h = new AiHost(nodeNeuralLoader()); h.handle(ini);
  const r3 = await h.run(decide(3, { hardMs: 0.001 }));
  assert.equal(r3?.type, 'action');
  assert.equal(r3?.type === 'action' ? r3.action : 'x', null, 'past the hard cap: null');
  assert.match(r3?.type === 'action' ? r3.stats.neural?.reason ?? '' : '', /timeout/);
  const r4 = await h.run(decide(4, { softMs: 0.001 }));
  assert.ok(r4?.type === 'action' && r4.action && validateAction(G, r4.action) === null, 'past the soft budget: the policy answers');
  assert.equal(r4?.type === 'action' ? r4.stats.neural?.mode : '', 'policy');
});

test('client: a neural seat in the main-thread host (async) answers', { timeout: 120_000 }, async () => {
  const { nodeNeuralLoader } = await import('../../src/ai/neural/node-loader.ts');
  const c = new AiClient({ seats: [{ seat: 1 as PlayerId, seed: 3, kind: 'neural', sims: 8 }], decks, cards: G.cards, workerUrl: null, makeHost: () => new AiHost(nodeNeuralLoader()) });
  const a = await c.decide(1, getView(G, 1));
  assert.equal(c.mode, 'main');
  assert.ok(a && validateAction(G, a) === null);
  assert.equal(c.lastStats.get(1)?.neural?.step, SHIPPED_STEP);
  c.close();
});
