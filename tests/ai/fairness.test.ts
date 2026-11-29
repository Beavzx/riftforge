// BOT-UPGRADE: the search AI that plays on the site ("Normal" bot) decides only from getView(state, seat) + public game
// info (decklists, card definitions), never from the real state. Proof:
//  1. pairs of real states that differ ONLY in hidden information — which cards the opponent holds (objects swapped
//     between hand and deck), the order of both decks (main + rune), the seed / RNG / view key — get identical
//     decisions from ViewAI with the same AI seed, at many decision points (main phase, responses, in-step choices)
//     and along the AI's own consecutive decisions (the replay-unit path), although the raw views differ (aliases);
//  2. every message the session sends to the AI worker (init / decide / observe) carries no internal id of an object
//     hidden from the bot's seat (checkViewIds on the view + an id scan of the whole message).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createGame, applyAction, getView, getLegalActions } from '../../src/engine/index.ts';
import { chooseAction } from '../../src/engine/bot.ts';
import { seedToState } from '../../src/engine/rng.ts';
import { hiddenIdsFor, makeViewKey } from '../../src/engine/hidden-ids.ts';
import type { Action, CardDef, CardId, DeckList, GameState, PlayerId } from '../../src/engine/types.ts';
import { ViewAI } from '../../src/ai/view-ai.ts';
import { canonicalViewState } from '../../src/ai/view.ts';
import { SearchAI } from '../../src/ai/index.ts';
import { AiHost, type FromAi, type ToAi } from '../../src/ai/host.ts';
import { LocalSession } from '../../src/net/session.ts';
import { checkViewIds, idTokens } from '../fixtures/invariants.ts';

const db = JSON.parse(readFileSync(new URL('../../data/cards.json', import.meta.url), 'utf8')) as Record<CardId, CardDef>;
const deck = (f: string) => (JSON.parse(readFileSync(new URL(`../../data/meta-decks/${f}`, import.meta.url), 'utf8')) as { deck: DeckList }).deck;
const PAIRS: [string, string][] = [['06-kai-sa.json', '04-rek-sai.json'], ['01-azir.json', '02-vex.json'], ['09-irelia.json', '13-sett.json']];

const nonTrivial = (g: GameState, p: PlayerId) => getLegalActions(g, p).filter(a => a.type !== 'cancel' && a.type !== 'concede').length > 1;

/** decision points of seat `p` (rules bot vs rules bot games) */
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

/** the same game with different hidden information for seat p: opponent hand cards swapped with deck cards, both decks
 *  reordered, another seed / RNG / view key */
function otherHidden(g0: GameState, p: PlayerId, salt: number): GameState {
  const g = structuredClone(g0);
  const hidden = hiddenIdsFor(g, p);
  const o = g.players[1 - p];
  // opponent hand <-> deck: swap object identities (and so the cards) between the two zones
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
  // deck orders (hidden members only; a revealed card keeps its place)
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

test('fairness: identical decisions on states that differ only in hidden information', { timeout: 300_000 }, () => {
  let points = 0, rawDiffer = 0, fullDiffer = 0;
  const kinds = new Set<string>();
  PAIRS.forEach(([a, b], k) => {
    const decks = [deck(a), deck(b)];
    for (const p of [0, 1] as PlayerId[]) {
      const states = decisionPoints(decks, 40 + k * 2 + p, p, 12);
      for (const [n, g] of states.entries()) {
        const g2 = otherHidden(g, p, n + 1);
        assert.notEqual(JSON.stringify(g2.players[1 - p].hand.map(id => g2.objects[id].cardId).sort()) + g2.seed, JSON.stringify(g.players[1 - p].hand.map(id => g.objects[id].cardId).sort()) + g.seed, 'the hidden information really differs');
        const v1 = getView(g, p), v2 = getView(g2, p);
        if (JSON.stringify(v1) !== JSON.stringify(v2)) rawDiffer++;
        assert.deepEqual(canonicalViewState(v1), canonicalViewState(v2), 'canonical views are identical');
        const info = { decks, cards: g.cards };
        const d1 = new ViewAI(p, info, { seed: 5 }).choose({ view: v1 });
        const d2 = new ViewAI(p, info, { seed: 5 }).choose({ view: v2 });
        assert.ok(d1, 'an answer');
        assert.deepEqual(d2, d1, `same decision at ${g.pending!.kind} (turn ${g.turn})`);
        // for contrast: the raw-state SearchAI determinizes from the real hidden cards (not asserted, just counted)
        if (JSON.stringify(new SearchAI({ seed: 5 }).choose(g, p)) !== JSON.stringify(new SearchAI({ seed: 5 }).choose(g2, p))) fullDiffer++;
        points++; kinds.add(g.pending!.kind + (g.pending!.inStep ? '*' : ''));
      }
    }
  });
  console.log(`fairness: ${points} decision points (${[...kinds].join(', ')}), raw views differed in ${rawDiffer}, identical ViewAI decisions in all; raw-state SearchAI decided differently in ${fullDiffer}`);
  assert.ok(points >= 30, `enough decision points (${points})`);
  assert.equal(rawDiffer, points, 'the raw views differ (aliases), so equality comes from the AI ignoring hidden ids');
});

test('fairness: identical decision sequences through the AI\'s own in-step choices (replay unit)', { timeout: 300_000 }, () => {
  let seqs = 0, steps = 0, replayed = 0;
  PAIRS.forEach(([a, b], k) => {
    const decks = [deck(a), deck(b)];
    for (const g0 of [0, 1].flatMap(q => decisionPoints(decks, 90 + k * 2 + q, q as PlayerId, 10, 10, 'mainAction'))) {
      const p = g0.pending!.player;
      let g1 = g0, g2 = otherHidden(g0, p, 3);
      const info = { decks, cards: g0.cards };
      const ai1 = new ViewAI(p, info, { seed: 9 }), ai2 = new ViewAI(p, info, { seed: 9 });
      // the AI's consecutive decisions (its main action, then the in-step answers of that play, ...)
      for (let i = 0; i < 12 && g1.pending?.player === p && g1.winner === null; i++) {
        const v1 = getView(g1, p), v2 = getView(g2, p);
        // stop where the AI legitimately learns something different (e.g. it drew a different card)
        if (JSON.stringify(canonicalViewState(v1)) !== JSON.stringify(canonicalViewState(v2))) break;
        const x1 = ai1.choose({ view: v1 }), x2 = ai2.choose({ view: v2 });
        assert.deepEqual(x2, x1, `same decision (step ${i}, ${g1.pending!.kind})`);
        g1 = applyAction(g1, x1!).state; g2 = applyAction(g2, x2!).state;
        steps++;
      }
      seqs++; replayed += ai1.unitStats.replayed;
    }
  });
  console.log(`fairness: ${seqs} own-decision sequences, ${steps} decisions compared, ${replayed} in-step answers searched on a rebuilt replay unit`);
  assert.ok(steps >= 20 && replayed >= 1);
});

// ---------------------------------------------------------------- what the worker receives

class RecordingWorker {
  static sent: { m: ToAi; state: GameState | null }[] = [];
  static session: LocalSession | null = null;
  onmessage: ((e: { data: FromAi }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  private host = new AiHost();
  constructor(_url: string) { setTimeout(() => this.onmessage?.({ data: { type: 'ready', protocol: 1 } }), 0); }
  postMessage(m: ToAi) {
    const copy = structuredClone(m);
    RecordingWorker.sent.push({ m: copy, state: RecordingWorker.session?.state ?? null });
    setTimeout(() => { const r = this.host.handle(copy); if (r) this.onmessage?.({ data: r }); }, 0);
  }
  terminate() { /* nothing */ }
}

test('fairness: worker messages carry no hidden identities', { timeout: 300_000 }, async () => {
  const g = globalThis as { Worker?: unknown };
  const saved = g.Worker;
  g.Worker = RecordingWorker;
  try {
    const decks = [deck('06-kai-sa.json'), deck('02-vex.json')];
    const s = new LocalSession({ seed: 77, cardDb: db, battlefieldSelection: 'random', players: [{ name: 'N', deck: decks[0] }, { name: 'E', deck: decks[1] }] }, 'botvbot',
      { botDelay: 0, ai: ['search', 'rules'], aiWorkerUrl: 'ai-worker.js', aiSeed: 1 });
    RecordingWorker.session = s;
    const t0 = Date.now();
    await new Promise<void>(res => { const iv = setInterval(() => { if (s.state.winner !== null || Date.now() - t0 > 200_000) { clearInterval(iv); res(); } }, 20); });
    assert.equal(s.aiMode(), 'worker');
    assert.notEqual(s.state.winner, null, 'game finished');
    const allIds = new Set(Object.keys(s.state.objects));
    let decides = 0, observes = 0;
    for (const { m, state } of RecordingWorker.sent) {
      if (m.type === 'init') { for (const t of idTokens(m)) assert.ok(!allIds.has(t), `init names object ${t}`); continue; }
      if (m.type !== 'decide' && m.type !== 'observe') continue;
      m.type === 'decide' ? decides++ : observes++;
      assert.ok(state);
      const errs = checkViewIds(state, m.seat, m.view);
      assert.deepEqual(errs, [], `view errors in a ${m.type} message`);
      const hidden = hiddenIdsFor(state, m.seat);
      for (const t of idTokens(m)) assert.ok(!hidden.has(t), `${m.type} message names hidden object ${t}`);
      // and no hidden card identity: every hidden object is 'hidden'
      for (const o of Object.values(m.view.state.objects)) if (/^h[0-9a-f]{14}$/.test(o.id)) assert.equal(o.cardId, 'hidden');
    }
    console.log(`fairness: ${decides} decide + ${observes} observe messages checked, AI fallbacks ${s.aiFallbacks}`);
    assert.ok(decides >= 10);
    assert.equal(s.aiFallbacks, 0);
    s.close();
  } finally { g.Worker = saved; RecordingWorker.session = null; RecordingWorker.sent = []; }
});

void (0 as unknown as Action);
