// COACH under schema v2: a reviewed game carries the seen-card memory, as the net's own games do.
//
// Self-play starts the record for every schema-v2 game (src/ai/selfplay/game.ts: startKnownTracking right after
// createGame) and the encoder's kn:* columns read it. Until 2026-12-21 tools/review.ts and tools/coach-noise.ts
// replayed a record without starting it, so a schema-v2 net was reviewed with every kn:* input at 0. A mulligan alone
// makes those inputs non-zero for the rest of the game (the cards put back are known to be at the bottom of the
// deck), so nearly every decision of such a game was asked with inputs the net never had in training.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGame, applyAction } from '../../../src/engine/index.ts';
import type { GameSetup, GameState } from '../../../src/engine/types.ts';
import { startKnownTracking } from '../../../src/engine/known.ts';
import { encodeObservation, ENTITY, GLOBAL, V2, KNOWN_TRACKING, type Observation } from '../../../src/ai/encode/index.ts';
import { NNCoach } from '../../../src/ai/selfplay/nn-evaluator.ts';
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import type { EvalRequest, EvalResult, Evaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { netDecisions, normalizeRecord, simulate, startGame } from '../../../tools/review.ts';
import { noiseJobs } from '../../../tools/coach-noise.ts';
import type { GameRecord } from '../../../src/net/record.ts';
import { cardDb } from '../../../tools/sim-lib.ts';
import { runFileUnderV2 } from '../encode/_v2.ts';

if (!V2) runFileUnderV2('coach: the review carries the seen-card memory', import.meta.url);
else {
  const F = ENTITY.dim;
  const KN_E = ENTITY.names.map((n, i) => (n.startsWith('kn:') ? i : -1)).filter(i => i >= 0);
  const KN_G = ['me:deckKnownTop', 'me:deckKnown', 'opp:deckKnownTop', 'opp:deckKnown', 'opp:handKnown', 'me:handKnownByOpp'].map(n => GLOBAL.at[n]);
  /** how many seen-card inputs of an observation are not 0 */
  const knInputs = (o: Observation): number => {
    let n = KN_G.filter(i => o.global[i] !== 0).length;
    for (let r = 0; r < o.nEntities; r++) for (const f of KN_E) if (o.entities[r * F + f] !== 0) n++;
    return n;
  };
  const key = (o: Observation): string => {
    let h = 2166136261;
    const mix = (a: ArrayLike<number>, n = a.length) => { for (let i = 0; i < n; i++) { h ^= Math.round(a[i] * 4096) | 0; h = Math.imul(h, 16777619); } };
    mix(o.global); mix(o.entities, o.nEntities * F); mix(o.cardIdx, o.nEntities);
    return `${o.nEntities}:${h >>> 0}`;
  };

  /** A stand-in network that writes down every observation it is asked about. */
  class Recording implements Evaluator {
    count = 0; seen = new Set<string>(); withKnown = 0;
    async evaluate(req: EvalRequest): Promise<EvalResult> {
      this.count++;
      this.seen.add(key(req.obs));
      if (knInputs(req.obs) > 0) this.withKnown++;
      const logits = new Float32Array(req.acts.n);
      for (let i = 0; i < logits.length; i++) logits[i] = Math.sin(1 + i * 12.9898);
      return { value: 0.1, logits };
    }
  }

  // seat 0 takes a mulligan in this game (azir against vex, bots in both seats): the cards it put back are known to it
  const rec: GameRecord = (() => {
    const r = normalizeRecord(JSON.parse(JSON.stringify(simulate(4, ['decks/home-azir.json', 'decks/home-vex.json'], 'bot', 'bot'))));
    return { ...r, actions: r.actions.slice(0, 70) };
  })();

  /** The game as a schema-v2 self-play worker plays it: the state before each action, with the record started. */
  function asSelfPlay(): GameState[] {
    let g = createGame({ ...rec.setup, cardDb: cardDb() } as GameSetup);
    startKnownTracking(g);
    return rec.actions.map(a => { const before = g; g = applyAction(g, a).state; return before; });
  }

  test('schema v2: the review starts the seen-card memory, as self-play does', () => {
    assert.equal(KNOWN_TRACKING, true);
    const g = startGame(rec);
    assert.deepEqual(g.ex.known, { 0: {}, 1: {} });
    // the same game as self-play's from the first state on
    assert.deepEqual(encodeObservation(g, g.pending!.player), encodeObservation(asSelfPlay()[0], g.pending!.player));
  });

  test('schema v2: every reviewed decision is put to the net with the observation self-play had there (kn:* inputs included)', async () => {
    const before = asSelfPlay();
    const ev = new Recording();
    const { decisions } = await netDecisions(rec, 0, { nn: new NNCoach(ev, 1, { ...DEFAULT_SEARCH, fullProb: 1 }), sims: 6, lineSims: 0, handSamples: 0, concurrent: 2 });
    assert.ok(decisions.length >= 10, `${decisions.length} decisions analysed`);
    let known = 0;
    for (const d of decisions) {
      const want = encodeObservation(before[d.index], 0);
      if (knInputs(want) > 0) known++;
      assert.ok(ev.seen.has(key(want)), `action ${d.index} (turn ${d.turn}, ${d.kind}): the net was not asked about the position as self-play encodes it`
        + ` (${knInputs(want)} seen-card inputs there)`);
    }
    // the test has teeth: seat 0 knows cards at most of these decisions, and the net was asked with them
    assert.ok(known >= decisions.length - 2, `seat 0 knew cards at only ${known} of ${decisions.length} decisions`);
    assert.ok(ev.withKnown > 0, 'no observation with a seen-card input reached the net');
  });

  test('schema v2: the worlds the coach\'s search samples keep the cards the player knows (search.knownCards, as the run searches)', async () => {
    // after its mulligan seat 0 knows which card is at the bottom of its deck: no sampled world may put another there
    const before = asSelfPlay();
    const i = rec.actions.findIndex((a, k) => k > 0 && a.player === 0 && before[k].pending?.kind === 'mainAction');
    const g = before[i];
    const mine = Object.entries(g.ex.known![0]).filter(([, e]) => e[0] !== null && e[2] === 0 && e[1] === 'mainDeck:0');
    assert.ok(mine.length >= 1, 'seat 0 knows no deck position here');
    const worlds: { known: boolean | undefined; g: GameState }[] = [];
    const orig = FactoredEnv.prototype.determinize;
    FactoredEnv.prototype.determinize = function (this: FactoredEnv, s, p, rng, opts) {
      const w = orig.call(this, s, p, rng, opts);
      worlds.push({ known: opts?.known, g: w.g });
      return w;
    };
    try {
      const nn = new NNCoach(new Recording(), 1);
      assert.equal(nn.searchConfig.knownCards, true);
      assert.equal(nn.searchConfig.fullProb, 1);
      await nn.analyse(g, 0, { sims: 24, seed: 5 });
    } finally { FactoredEnv.prototype.determinize = orig; }
    assert.ok(worlds.length >= 8, `${worlds.length} worlds sampled`);
    for (const w of worlds) {
      assert.equal(w.known, true, 'a world was dealt without the seen-card memory');
      for (const [id, e] of mine) assert.equal(w.g.objects[id].cardId, e[0], `the known card at deck object ${id} was re-dealt`);
    }
    // and the deck around it is still re-dealt: the worlds are not all the same
    const top = new Set(worlds.map(w => w.g.players[0].mainDeck.slice(0, 6).map(id => w.g.objects[id].cardId).join(',')));
    assert.ok(top.size > 1, 'every world has the same deck');
  });

  test('schema v2: coach-noise searches the same tracked positions', () => {
    const jobs = noiseJobs([rec], [0, 1]);
    assert.ok(jobs.length >= 20, `${jobs.length} jobs`);
    const before = asSelfPlay();
    for (const j of jobs) {
      assert.ok(j.g.ex.known, `action ${j.index}: no seen-card record`);
      assert.deepEqual(j.g.ex.known, before[j.index].ex.known);
    }
    assert.ok(jobs.some(j => knInputs(encodeObservation(j.g, j.p)) > 0), 'no job position has a seen-card input');
  });
}
