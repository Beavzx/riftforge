// NEURAL-BOT §4.3: the trained-net bot ("Hard") decides only from getView(state, seat) + public decklists, never from the
// real state. Same proof as tests/ai/fairness.test.ts for ViewAI:
//  1. pairs of real states that differ ONLY in hidden information (opponent hand <-> deck swaps, both deck orders, seed /
//     RNG / view key) get identical NeuralAI decisions (same AI seed), although the raw views differ (aliases);
//  2. the same along the bot's own consecutive decisions (main action, then its in-step answers: the replay-unit path);
//  3. every message the session sends a neural worker carries no id of an object hidden from the bot's seat, and the
//     worker protocol (init kind 'neural' → decide → action with the network's stats) works end to end.
// Runs the real network (assets/ai/riftnet.onnx) on onnxruntime-node, few sims to keep it quick.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createGame, applyAction, getView, getLegalActions } from '../../../src/engine/index.ts';
import { chooseAction } from '../../../src/engine/bot.ts';
import { seedToState } from '../../../src/engine/rng.ts';
import { hiddenIdsFor, makeViewKey } from '../../../src/engine/hidden-ids.ts';
import type { CardDef, CardId, DeckList, GameState, PlayerId } from '../../../src/engine/types.ts';
import { canonicalViewState } from '../../../src/ai/view.ts';
import { NeuralAI } from '../../../src/ai/neural/neural-ai.ts';
import { nodeNeuralLoader } from '../../../src/ai/neural/node-loader.ts';
import { AiHost, AI_PROTOCOL, type FromAi, type ToAi } from '../../../src/ai/host.ts';
import { LocalSession } from '../../../src/net/session.ts';
import { checkViewIds, idTokens } from '../../fixtures/invariants.ts';
import { SHIPPED_STEP } from '../../fixtures/shipped-net.ts';

const db = JSON.parse(readFileSync(new URL('../../../data/cards.json', import.meta.url), 'utf8')) as Record<CardId, CardDef>;
const deckDir = new URL('../../../decks/', import.meta.url);
const POOL = readdirSync(deckDir).filter(f => /^home-.*\.json$/.test(f)).sort().map(f => (JSON.parse(readFileSync(new URL(f, deckDir), 'utf8')) as { deck: DeckList }).deck);
const PAIRS: [DeckList, DeckList][] = [[POOL[0], POOL[1]], [POOL[2], POOL[3]], [POOL[1], POOL[2]]];
const loader = nodeNeuralLoader();
let MODEL: ReturnType<typeof loader> | null = null;
const evaluator = async () => (await (MODEL ??= loader())).evaluator;

const nonTrivial = (g: GameState, p: PlayerId) => getLegalActions(g, p).filter(a => a.type !== 'cancel' && a.type !== 'concede').length > 1;

function decisionPoints(decks: DeckList[], seed: number, p: PlayerId, max: number, perKind = 3, only?: string): GameState[] {
  let g = createGame({ seed, cardDb: db, battlefieldSelection: 'random', firstPlayer: 0, players: [{ name: 'A', deck: decks[0] }, { name: 'B', deck: decks[1] }] });
  const out: GameState[] = [];
  const kinds = new Map<string, number>();
  for (let i = 0; i < 2000 && g.pending && g.winner === null && out.length < max; i++) {
    const d = g.pending;
    if (d.player === p && nonTrivial(g, p) && g.turn >= 2) {
      const k = d.kind + (d.inStep ? '*' : '');
      if ((kinds.get(k) ?? 0) < perKind && (!only || k === only)) { kinds.set(k, (kinds.get(k) ?? 0) + 1); out.push(g); }
    }
    g = applyAction(g, chooseAction(g, d.player)!).state;
  }
  return out;
}

function shuffled<T>(xs: T[], seed: number): T[] {
  const a = xs.slice(); let s = seed;
  for (let i = a.length - 1; i > 0; i--) { s = (s * 1103515245 + 12345) & 0x7fffffff; const j = s % (i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/** the same game with different hidden information for seat p (as tests/ai/fairness.test.ts) */
function otherHidden(g0: GameState, p: PlayerId, salt: number): GameState {
  const g = structuredClone(g0);
  const hidden = hiddenIdsFor(g, p);
  const o = g.players[1 - p];
  let swaps = 0;
  for (let i = 0; i < o.hand.length && swaps < 2; i++) {
    const h = o.hand[i];
    if (!hidden.has(h)) continue;
    const j = o.mainDeck.findIndex(d => hidden.has(d) && g.objects[d].cardId !== g.objects[h].cardId);
    if (j < 0) continue;
    const d = o.mainDeck[j];
    o.hand[i] = d; o.mainDeck[j] = h;
    g.objects[d].zone = 'hand'; g.objects[h].zone = 'mainDeck';
    swaps++;
  }
  for (const pl of g.players) for (const z of ['mainDeck', 'runeDeck'] as const) {
    const arr = pl[z];
    const idx = arr.map((id, k) => (hidden.has(id) ? k : -1)).filter(k => k >= 0);
    const ids = shuffled(idx.map(k => arr[k]), salt * 31 + pl.id);
    idx.forEach((k, n) => { arr[k] = ids[n]; });
  }
  const seed = g.seed + 7777 + salt;
  g.seed = seed; g.rng = seedToState(seed); g.ex.viewKey = makeViewKey(seed);
  return g;
}

test('neural fairness: identical decisions on states that differ only in hidden information', { timeout: 600_000 }, async () => {
  const ev = await evaluator();
  let points = 0, rawDiffer = 0;
  const kinds = new Set<string>();
  for (const [k, decks] of PAIRS.entries()) {
    for (const p of [0, 1] as PlayerId[]) {
      for (const [n, g] of decisionPoints(decks, 40 + k * 2 + p, p, 10).entries()) {
        const g2 = otherHidden(g, p, n + 1);
        const v1 = getView(g, p), v2 = getView(g2, p);
        if (JSON.stringify(v1) !== JSON.stringify(v2)) rawDiffer++;
        assert.deepEqual(canonicalViewState(v1), canonicalViewState(v2), 'canonical views are identical');
        const info = { decks, cards: g.cards };
        const d1 = await new NeuralAI(p, info, ev, { sims: 8, seed: 5 }).choose({ view: v1 });
        const d2 = await new NeuralAI(p, info, ev, { sims: 8, seed: 5 }).choose({ view: v2 });
        assert.ok(d1.action, `an answer (${d1.reason})`);
        assert.deepEqual(d2.action, d1.action, `same decision at ${g.pending!.kind} (turn ${g.turn})`);
        assert.equal(d2.winProb, d1.winProb, 'same evaluation');
        points++; kinds.add(g.pending!.kind + (g.pending!.inStep ? '*' : ''));
      }
    }
  }
  console.log(`neural fairness: ${points} decision points (${[...kinds].join(', ')}), raw views differed in ${rawDiffer}, identical NeuralAI decisions and win% in all`);
  assert.ok(points >= 30, `enough decision points (${points})`);
  assert.equal(rawDiffer, points);
});

test('neural fairness: identical decision sequences through the bot\'s own in-step choices (replay unit)', { timeout: 600_000 }, async () => {
  const ev = await evaluator();
  let seqs = 0, steps = 0, replayed = 0;
  for (const [k, decks] of PAIRS.entries()) {
    for (const g0 of [0, 1].flatMap(q => decisionPoints(decks, 90 + k * 2 + q, q as PlayerId, 6, 6, 'mainAction'))) {
      const p = g0.pending!.player;
      let g1 = g0, g2 = otherHidden(g0, p, 3);
      const info = { decks, cards: g0.cards };
      const ai1 = new NeuralAI(p, info, ev, { sims: 8, seed: 9 }), ai2 = new NeuralAI(p, info, ev, { sims: 8, seed: 9 });
      for (let i = 0; i < 12 && g1.pending?.player === p && g1.winner === null; i++) {
        const v1 = getView(g1, p), v2 = getView(g2, p);
        if (JSON.stringify(canonicalViewState(v1)) !== JSON.stringify(canonicalViewState(v2))) break;
        const x1 = await ai1.choose({ view: v1 }), x2 = await ai2.choose({ view: v2 });
        assert.deepEqual(x2.action, x1.action, `same decision (step ${i}, ${g1.pending!.kind})`);
        if (!x1.action) break;
        g1 = applyAction(g1, x1.action).state; g2 = applyAction(g2, x2.action!).state;
        steps++;
      }
      seqs++; replayed += ai1.stats.replayedUnits;
    }
  }
  console.log(`neural fairness: ${seqs} own-decision sequences, ${steps} decisions compared, ${replayed} in-step decisions searched on a rebuilt replay unit`);
  assert.ok(steps >= 20 && replayed >= 1, `steps ${steps}, replayed ${replayed}`);
});

class RecordingWorker {
  static sent: { m: ToAi; state: GameState | null }[] = [];
  static replies: FromAi[] = [];
  static session: LocalSession | null = null;
  onmessage: ((e: { data: FromAi }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  private host = new AiHost(loader);
  private q: Promise<void> = Promise.resolve();
  constructor(_url: string) { setTimeout(() => this.onmessage?.({ data: { type: 'ready', protocol: AI_PROTOCOL } }), 0); }
  postMessage(m: ToAi) {
    const copy = structuredClone(m);
    RecordingWorker.sent.push({ m: copy, state: RecordingWorker.session?.state ?? null });
    // the worker entry's queue: one message at a time, in order, neural decisions awaited
    this.q = this.q.then(() => this.host.run(copy)).then(r => { if (r) { RecordingWorker.replies.push(r); this.onmessage?.({ data: r }); } });
  }
  terminate() { /* nothing */ }
}

test('neural fairness: worker messages carry no hidden identities; protocol 2 neural seat end to end', { timeout: 900_000 }, async () => {
  const g = globalThis as { Worker?: unknown };
  const saved = g.Worker;
  g.Worker = RecordingWorker;
  try {
    const s = new LocalSession({ seed: 78, cardDb: db, battlefieldSelection: 'random', players: [{ name: 'N', deck: POOL[0] }, { name: 'E', deck: POOL[3] }] }, 'botvbot',
      { botDelay: 0, ai: ['neural', 'rules'], aiWorkerUrl: 'ai-worker.js', aiSeed: 1, neuralSims: 4 });
    RecordingWorker.session = s;
    const t0 = Date.now();
    await new Promise<void>(res => { const iv = setInterval(() => { if (s.state.winner !== null || Date.now() - t0 > 800_000) { clearInterval(iv); res(); } }, 20); });
    assert.equal(s.aiMode(), 'worker');
    assert.notEqual(s.state.winner, null, 'game finished');
    const inits = RecordingWorker.sent.filter(x => x.m.type === 'init').map(x => x.m as Extract<ToAi, { type: 'init' }>);
    assert.deepEqual(inits.map(m => [m.seat, m.opts?.kind, m.opts?.sims]), [[0, 'neural', 4]]);
    const allIds = new Set(Object.keys(s.state.objects));
    let decides = 0, observes = 0;
    for (const { m, state } of RecordingWorker.sent) {
      if (m.type === 'init') { for (const t of idTokens(m)) assert.ok(!allIds.has(t), `init names object ${t}`); continue; }
      if (m.type !== 'decide' && m.type !== 'observe') continue;
      m.type === 'decide' ? decides++ : observes++;
      assert.ok(state);
      assert.deepEqual(checkViewIds(state, m.seat, m.view), [], `view errors in a ${m.type} message`);
      const hidden = hiddenIdsFor(state, m.seat);
      for (const t of idTokens(m)) assert.ok(!hidden.has(t), `${m.type} message names hidden object ${t}`);
      for (const o of Object.values(m.view.state.objects)) if (/^h[0-9a-f]{14}$/.test(o.id)) assert.equal(o.cardId, 'hidden');
    }
    const acts = RecordingWorker.replies.filter(r => r.type === 'action') as Extract<FromAi, { type: 'action' }>[];
    assert.ok(acts.length >= 10);
    for (const r of acts) { assert.ok(r.stats.neural, 'neural stats'); assert.equal(r.stats.neural!.step, SHIPPED_STEP); assert.ok(r.stats.neural!.winProb! >= 0 && r.stats.neural!.winProb! <= 1); }
    console.log(`neural fairness: ${decides} decide + ${observes} observe messages checked, ${acts.length} answers, AI fallbacks ${s.aiFallbacks}`);
    assert.equal(s.aiFallbacks, 0);
    assert.ok(s.state.log.some(e => new RegExp(`^Trained net \\(step ${SHIPPED_STEP}\\): \\d+% to win · 4 sims`).test(e.text)), 'the network\'s estimate is in the log');
    s.close();
  } finally { g.Worker = saved; RecordingWorker.session = null; RecordingWorker.sent = []; RecordingWorker.replies = []; }
});
