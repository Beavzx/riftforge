// env.legendPayment (audit 2026-11-30 finding 1): search agents may pay with an Add source the auto-payer skips while a
// rune can pay (Mordekaiser's legend Iron Revenant, Gold) when that recycles fewer runes. Payment decisions come from
// GameSetup.manualPay on the net's seats; the factored layer's 'addSaving' payment mode offers auto + those plans only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { S0, P0, put, hand, setRunes, act, pend, cid, realCard } from '../../conformance/harness.ts';
import type { GameState, ObjId, PaymentPlan, PlayerId } from '../../../src/engine/types.ts';
import { factor, isAction, addSavingPlans, type FNode } from '../../../src/ai/env/factored.ts';
import { FactoredEnv, type FState } from '../../../src/ai/selfplay/factored-env.ts';
import type { Choices, SearchEnv } from '../../../src/ai/selfplay/env.ts';
import { UniformEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { EngineBotAgent, playGame, SearchAgent, type Agent } from '../../../src/ai/selfplay/game.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { deckHasSkippedAddSource, loadDeckFile, type NamedDeck } from '../../../src/ai/selfplay/decks.ts';
import { cardDb } from '../../../tools/sim-lib.ts';
import { encodeObservation } from '../../../src/ai/encode/index.ts';
import { chooseAction } from '../../../src/engine/index.ts';
import { makeRng } from '../../../src/engine/rng.ts';

const IRON_REVENANT = 'rad-143-167';

function setLegend(g: GameState, p: PlayerId, nameOrId: string): ObjId {
  const id = cid(nameOrId);
  if (!g.cards[id]) g.cards = { ...g.cards, [id]: realCard(id) };
  const o = g.players[p].legend;
  g.objects[o].cardId = id;
  g.ex.dirty = true; g.timestamp++;
  return o;
}

/** P0 with Mordekaiser's legend, 4 ready Fury runes, a unit in trash and `card` in hand; manualPay on; the card played. */
function mordPosition(card: string, o: { trash?: boolean; legendReady?: boolean; runes?: number } = {}) {
  const g0 = S0();
  const legend = setLegend(g0, P0, IRON_REVENANT);
  setRunes(g0, P0, o.runes ?? 4, 'fury');
  const dead = o.trash === false ? null : put(g0, P0, 'V(1)', 'trash');
  if (o.legendReady === false) g0.objects[legend].exhausted = true;
  g0.ex.manualPay[P0] = true;
  const c = hand(g0, P0, card);
  const g = act(g0, { type: 'playCard', player: P0, obj: c, destination: card === 'FuryChaosDraw' ? undefined : 'base' } as never);
  return { g, legend, dead, c };
}

test('Cost3R ([3][Fury]) with the legend ready and a unit in trash: auto vs "use Iron Revenant", which keeps every rune', () => {
  const { g, legend, dead, c } = mordPosition('Cost3R');
  const d = pend(g);
  assert.equal(d.kind, 'payment');
  assert.equal((d.data!.suggested as PaymentPlan).recycle.length, 1, 'auto-pay recycles a Fury rune');
  const plans = addSavingPlans(g, d);
  assert.equal(plans.length, 1);
  assert.equal(plans[0].recycle.length, 0);
  const keys = plans[0].other!.abilities as string[];
  assert.equal(keys.length, 1);
  assert.ok(keys[0].startsWith(`${legend}:`), `the Add is the legend's: ${keys[0]}`);

  // the FactoredEnv with legendPayment offers exactly auto + that plan
  const env = new FactoredEnv({}, { hideRuneActions: true, legendPayment: true });
  const s = env.root(g);
  const ch = env.choices(s, P0) as Choices & { node: FNode };
  assert.equal(ch.n, 2);
  assert.equal(ch.node.choice.kind, 'payment');
  assert.deepEqual(ch.node.choice.options.map(o => o.id), ['auto', 'plan1']);
  assert.ok(/Iron Revenant/.test(ch.node.choice.options[1].label), ch.node.choice.options[1].label);
  // encodable with the existing features (pass-through 'choose' rows; the plan row carries pay:*)
  const obs = encodeObservation(g, P0);
  assert.equal(ch.encode(obs).n, 2);

  const viaAuto = env.game(env.step(s, 0, ch));
  const viaLegend = env.game(env.step(s, 1, ch));
  for (const x of [viaAuto, viaLegend]) assert.equal(x.objects[c].zone, 'base', 'the unit was played');
  assert.equal(viaAuto.players[P0].runesInPlay.length, 3);
  assert.equal(viaAuto.objects[legend].exhausted, false);
  assert.equal(viaAuto.objects[dead!].zone, 'trash');
  assert.equal(viaLegend.players[P0].runesInPlay.length, 4, 'no rune recycled');
  assert.equal(viaLegend.objects[legend].exhausted, true, 'the legend paid');
  assert.equal(viaLegend.objects[dead!].zone, 'banishment', 'its cost: a unit banished from trash');
  // the full payment mode lists the same plan among others; the default factor() is unchanged by the new mode
  const all = factor(g)!.choice.options;
  assert.ok(all.length >= 2 && all.some(o => /Iron Revenant/.test(o.label)));
});

test('nothing to save → only auto (a forced step): no power cost, a spell (legend power is for units/gear), legend exhausted, empty trash', () => {
  const cases: [string, Parameters<typeof mordPosition>[1]][] = [
    ['V(3)', {}],                                   // [3]: no rune recycled by auto-pay
    ['FuryChaosDraw', {}],                          // [2][C] spell: auto recycles a rune, the legend's [A] is for units/gear
    ['Cost3R', { legendReady: false }],
    ['Cost3R', { trash: false }],
  ];
  const env = new FactoredEnv({}, { hideRuneActions: true, legendPayment: true });
  for (const [card, o] of cases) {
    const { g } = mordPosition(card, o);
    assert.equal(g.pending?.kind, 'payment', `${card} ${JSON.stringify(o)}: expected a payment, got ${g.pending?.kind}`);
    if (card !== 'V(3)') assert.equal((g.pending!.data!.suggested as PaymentPlan).recycle.length, 1, 'auto-pay recycles a rune');
    assert.equal(addSavingPlans(g, g.pending!).length, 0, `${card} ${JSON.stringify(o)}`);
    const ch = env.choices(env.root(g), P0);
    assert.equal(ch.n, 1, `${card} ${JSON.stringify(o)}: only auto`);
    assert.equal(ch.keys[0], JSON.stringify({ type: 'choose', player: P0, optionIds: ['auto'] }));
  }
});

// ---------------------------------------------------------------- whole games

const D = join(import.meta.dirname, '../../../decks/');
const mord = loadDeckFile(D + 'home-mordekaiser.json');
const azir = loadDeckFile(D + 'home-azir.json');
const fast = { ...DEFAULT_SEARCH, fullSims: 4, fastSims: 2, fullProb: 0.5, maxConsidered: 4 };

class Spy implements Agent<FState> {
  name = 'spy'; offered: Choices[] = []; manualPay: boolean[][] = [];
  constructor(private inner: Agent<FState>) {}
  get autoPay() { return this.inner.autoPay; }
  async choose(env: SearchEnv<FState>, s: FState, actor: PlayerId, ch: Choices, mv: number) {
    this.offered.push(ch); this.manualPay.push([...env.game(s).ex.manualPay]);
    return this.inner.choose(env, s, actor, ch, mv);
  }
  rolledBack() { this.inner.rolledBack?.(); }
}

async function selfPlay(env: FactoredEnv, seed: number, decks: [NamedDeck, NamedDeck] = [mord, mord]) {
  const agent = new SearchAgent('nn', env, new UniformEvaluator(), fast, { ...DEFAULT_CAPS, maxTurns: 14 }, { record: true, noise: true, rng: makeRng(seed) });
  const spy = new Spy(agent);
  const r = await playGame({ env, agents: [spy, spy], decks, seed, firstPlayer: 0, caps: { ...DEFAULT_CAPS, maxTurns: 14 } });
  return { r, spy, agent };
}

test('off (default / legendPayment false): no manualPay, same games and recorded positions as before', async () => {
  for (const seed of [5, 6]) {
    const a = await selfPlay(new FactoredEnv({}, { hideRuneActions: true }), seed);
    const b = await selfPlay(new FactoredEnv({}, { hideRuneActions: true, legendPayment: false }), seed);
    assert.notEqual(a.r.status, 'error', a.r.error ?? '');
    assert.deepEqual({ ...b.r, ms: 0 }, { ...a.r, ms: 0 });
    assert.deepEqual(b.spy.offered.map(c => c.keys), a.spy.offered.map(c => c.keys));
    assert.ok(a.spy.manualPay.every(m => !m[0] && !m[1]));
    assert.equal(b.agent.positions.length, a.agent.positions.length);
    for (let i = 0; i < a.agent.positions.length; i++) {
      assert.deepEqual(b.agent.positions[i].policy, a.agent.positions[i].policy);
      assert.deepEqual(b.agent.positions[i].obs, a.agent.positions[i].obs);
    }
  }
});

test('on: Mordekaiser self-play games run with payment choices for the net, bots keep auto-pay', async () => {
  const env = new FactoredEnv({}, { hideRuneActions: true, legendPayment: true });
  let offered = 0;
  for (const seed of [5, 6, 7]) {
    const { r, spy } = await selfPlay(env, seed);
    assert.notEqual(r.status, 'error', r.error ?? '');
    assert.ok(spy.manualPay.every(m => m[0] && m[1]), 'both net seats choose how to pay');
    for (const ch of spy.offered) {
      const n = (ch as Choices & { node: FNode }).node.choice;
      if (n.kind !== 'payment') continue;
      offered++;
      assert.equal(n.options[0].id, 'auto');
      assert.ok(n.options.slice(1).every(o => isAction(o.action!) && /use /.test(o.label)), 'only Add-source plans besides auto');
    }
  }
  assert.ok(offered > 0, 'a rune-saving legend payment came up in three Mordekaiser mirrors');
  // net vs rules bot: only the net's seat gets manualPay
  const net = new Spy(new SearchAgent('nn', env, new UniformEvaluator(), fast, DEFAULT_CAPS, { record: false, noise: false, rng: makeRng(1) }));
  const bot = new EngineBotAgent('bot', (g, p) => chooseAction(g, p));
  const r = await playGame({ env, agents: [net, bot], decks: [mord, mord], seed: 9, firstPlayer: 0, caps: { ...DEFAULT_CAPS, maxTurns: 10 } });
  assert.notEqual(r.status, 'error', r.error ?? '');
  assert.ok(net.manualPay.length > 0 && net.manualPay.every(m => m[0] && !m[1]));
});

test('deckHasSkippedAddSource: only a legend / champion Add source the auto-payer skips counts', () => {
  const db = cardDb();
  const at = (n: string) => loadDeckFile(D + n + '.json').deck;
  assert.equal(deckHasSkippedAddSource(at('home-mordekaiser'), db), true, 'Iron Revenant');
  assert.equal(deckHasSkippedAddSource(at('home-vex'), db), false, 'Pyke\'s Gold (main deck / token) is not checked');
  assert.equal(deckHasSkippedAddSource(at('home-azir'), db), false);
  assert.equal(deckHasSkippedAddSource(at('home-rek-sai'), db), false);
});

test('on: a net seat whose deck has no such source gets no manualPay and plays exactly as with the switch off', async () => {
  // Azir mirror: nobody gets the payment step, so the game is the off game
  for (const seed of [5, 6]) {
    const off = await selfPlay(new FactoredEnv({}, { hideRuneActions: true }), seed, [azir, azir]);
    const on = await selfPlay(new FactoredEnv({}, { hideRuneActions: true, legendPayment: true }), seed, [azir, azir]);
    assert.notEqual(off.r.status, 'error', off.r.error ?? '');
    assert.deepEqual({ ...on.r, ms: 0 }, { ...off.r, ms: 0 });
    assert.equal(on.r.repro?.manualPay, undefined);
    assert.ok(on.spy.manualPay.every(m => !m[0] && !m[1]));
    assert.deepEqual(on.spy.offered.map(c => c.keys), off.spy.offered.map(c => c.keys));
    assert.equal(on.agent.positions.length, off.agent.positions.length);
    for (let i = 0; i < off.agent.positions.length; i++) assert.deepEqual(on.agent.positions[i].policy, off.agent.positions[i].policy);
  }
  // Azir vs Mordekaiser: only the Mordekaiser seat gets it, and the repro records it
  const { r, spy } = await selfPlay(new FactoredEnv({}, { hideRuneActions: true, legendPayment: true }), 5, [azir, mord]);
  assert.notEqual(r.status, 'error', r.error ?? '');
  assert.deepEqual(r.repro?.manualPay, [false, true]);
  assert.ok(spy.manualPay.every(m => !m[0] && m[1]));
});
