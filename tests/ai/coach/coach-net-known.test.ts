// COACH under schema v2: the review puts a position to the net with the inputs self-play trained it on, the seen-card
// memory (kn:* columns, src/engine/known.ts) included.
//
// known-review.test.ts holds the review against a replica of how self-play starts a game. This file uses self-play
// itself: playTrainingGame (src/ai/selfplay/opponents.ts), the function a worker calls for every training game, with
// the training env and its move filters. Each training row it records carries the observation the net was given at
// that decision. The same game is then replayed from its record the way tools/review.ts replays one (startGame, then
// applyAction for every recorded action), reduced to what the player knows (publicState, the first thing analyseNet
// does), and encoded: the two observations must be the same array for array, at every recorded decision of both
// seats. And the search the coach runs deals its worlds as the run's search does (search.knownCards).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { applyAction } from '../../../src/engine/index.ts';
import type { GameState, PlayerId } from '../../../src/engine/types.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { encodeObservation, ENTITY, GLOBAL, V2, KNOWN_TRACKING, type Observation } from '../../../src/ai/encode/index.ts';
import { publicState } from '../../../src/ai/coach/index.ts';
import { HashEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { loadDeckFile, type NamedDeck } from '../../../src/ai/selfplay/decks.ts';
import { playTrainingGame } from '../../../src/ai/selfplay/opponents.ts';
import { NNCoach, TRAINING_FILTERS } from '../../../src/ai/selfplay/nn-evaluator.ts';
import { RECORD_FORMAT, type GameRecord } from '../../../src/net/record.ts';
import { RecordingEnv } from '../../../tools/net-game.ts';
import { startGame } from '../../../tools/review.ts';
import { ROOT } from '../../../tools/sim-lib.ts';
import { runFileUnderV2 } from '../encode/_v2.ts';

if (!V2) runFileUnderV2('coach: a reviewed position gets the inputs self-play built for it', import.meta.url);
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
  const sameObs = (a: Observation, b: Observation, what: string) => {
    assert.equal(a.nEntities, b.nEntities, `${what}: entity rows`);
    assert.equal(a.player, b.player, `${what}: player`);
    assert.deepEqual(Array.from(a.global), Array.from(b.global), `${what}: global`);
    assert.deepEqual(Array.from(a.cardIdx.subarray(0, a.nEntities)), Array.from(b.cardIdx.subarray(0, b.nEntities)), `${what}: card indices`);
    const ea = a.entities.subarray(0, a.nEntities * F), eb = b.entities.subarray(0, b.nEntities * F);
    for (let i = 0; i < ea.length; i++) if (ea[i] !== eb[i]) assert.fail(`${what}: entity row ${Math.floor(i / F)} column ${ENTITY.names[i % F]}: self-play ${ea[i]}, review ${eb[i]}`);
  };

  test('schema v2: the observation of every self-play training row is the one the review encodes at that decision (kn:* included)', async () => {
    assert.equal(KNOWN_TRACKING, true);
    assert.ok(KN_E.length >= 7 && KN_G.every(i => i !== undefined), 'the kn:* columns are in this schema');
    const decks = ['decks/home-azir.json', 'decks/home-vex.json'].map(f => loadDeckFile(join(ROOT, f))) as [NamedDeck, NamedDeck];
    let rows = 0, withKnown = 0, games = 0;
    for (const seed of [41, 42]) {
      // the game: a self-play worker's own call, every decision recorded (fullProb 1), the run's search switches
      const env = new RecordingEnv({}, TRAINING_FILTERS);
      const tg = await playTrainingGame({ env, ev: new HashEvaluator(), search: { ...DEFAULT_SEARCH, fullSims: 4, fastSims: 2, fullProb: 1, knownCards: true },
        caps: { ...DEFAULT_CAPS, maxTurns: 16 }, rng: makeRng(seed), decks, seed, firstPlayer: (seed % 2) as PlayerId, kind: 'self', netSeat: null, pointsShaping: 0 });
      assert.notEqual(tg.r.status, 'error', tg.r.error);
      assert.ok(tg.positions.length >= 20, `${tg.positions.length} training rows`);
      // the review's replay of the same game, from the record alone
      const rec: GameRecord = { format: RECORD_FORMAT, source: 'sim', actions: env.actions, setup: { seed, battlefieldSelection: 'random', firstPlayer: (seed % 2) as PlayerId, enforceBanlist: false,
        players: decks.map(d => ({ name: d.name, deck: d.deck })), ...(tg.r.repro?.manualPay ? { manualPay: tg.r.repro.manualPay } : {}) } };
      const at = new Map<number, GameState>();
      let g = startGame(rec);
      for (const a of rec.actions) { at.set(g.actionCount, g); g = applyAction(g, a).state; }
      at.set(g.actionCount, g);
      for (const pos of tg.positions) {
        const st = at.get(pos.ply!);
        assert.ok(st, `no replayed state at ply ${pos.ply}`);
        const p = pos.actor as PlayerId;
        assert.equal(st.pending?.player, p);
        const what = `seed ${seed} ply ${pos.ply} turn ${pos.turn} seat ${p}`;
        sameObs(pos.obs, encodeObservation(st, p), what);                    // the replayed state itself
        sameObs(pos.obs, encodeObservation(publicState(st, p), p), what);   // what analyseNet reads
        rows++; if (knInputs(pos.obs) > 0) withKnown++;
      }
      games++;
    }
    // the check has teeth: the memory is in use in most rows (a mulligan alone fills it for the rest of the game)
    assert.equal(games, 2);
    assert.ok(rows >= 100, `${rows} training rows compared`);
    assert.ok(withKnown > rows / 3, `${withKnown} of ${rows} rows have a seen-card input that is not 0`);
  });

  test('schema v2: the coach\'s search deals worlds with the known cards in place, as the run\'s search does', () => {
    const nn = new NNCoach(new HashEvaluator(), 1, { ...DEFAULT_SEARCH, fullProb: 1 });
    assert.equal(nn.searchConfig.knownCards, true);
    assert.equal(nn.searchConfig.algorithm, 'gumbel');
    assert.equal(nn.searchConfig.maxConsidered, 16);
  });
}
