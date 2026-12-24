// tools/record-search-values.ts: self-play games with coach probes, for the search-value calibration
// (tools/calibrate-nn.py import-jsonl). In-process evaluator, tiny budgets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { makeRng } from '../../../src/engine/rng.ts';
import { recordGame } from '../../../tools/record-search-values.ts';
import { NNCoach } from '../../../src/ai/selfplay/nn-evaluator.ts';
import type { EvalRequest, EvalResult, Evaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { loadDeckFile, type NamedDeck } from '../../../src/ai/selfplay/decks.ts';

const D = join(import.meta.dirname, '../../../data/meta-decks/');
const decks: NamedDeck[] = [loadDeckFile(D + '01-azir.json'), loadDeckFile(D + '02-vex.json')];
const search = { ...DEFAULT_SEARCH, fullSims: 6, fastSims: 3 };

/** Stateless stand-in for the net: the answer depends on the question only (UniformEvaluator's jitter depends on how
 *  many questions came before, so extra probe searches would change later answers and with them the game). */
class FixedEvaluator implements Evaluator {
  count = 0;
  async evaluate(req: EvalRequest): Promise<EvalResult> {
    this.count++;
    return { value: 0.1, logits: Float32Array.from({ length: req.acts.n }, (_, i) => 0.3 * Math.sin(1 + i * 12.9898 + req.acts.n)) };
  }
}

async function play(seed: number, prob: number, maxTurns: number) {
  const ev = new FixedEvaluator();
  const env = new FactoredEnv({}, { hideRuneActions: true });
  const coach = new NNCoach(ev, 0, { ...DEFAULT_SEARCH, fullProb: 1 });
  return recordGame({ env, ev, coach, search, caps: { ...DEFAULT_CAPS, maxTurns }, decks: [decks[0], decks[1]], seed, firstPlayer: 1, rng: makeRng(seed), sims: 5, prob });
}

test('recordGame: coach probes of both seats with the game result, as tools/calibrate-nn.py import-jsonl reads them', async () => {
  const { rows, r } = await play(11, 1, 5);
  assert.equal(r.status, 'timeout');                       // capped at 5 turns: a draw, z = 0 for every row
  assert.ok(rows.length >= 10, `only ${rows.length} rows`);
  assert.deepEqual([...new Set(rows.map(x => x.player))].sort(), [0, 1]);
  for (const x of rows) {
    assert.equal(x.game, '11'); assert.equal(x.sims, 5); assert.equal(x.z, 0);
    assert.ok(x.turn >= 0 && x.turn <= 6 && Number.isInteger(x.turn));
    assert.ok(Math.abs(x.v - 0.1) < 1e-6 && x.q >= -1 && x.q <= 1);
    assert.equal(x.first, x.player === 1 ? 1 : 0);
    assert.equal(x.myLegend, decks[x.player].deck.legend); assert.equal(x.oppLegend, decks[1 - x.player].deck.legend);
    assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(x))).sort(), ['first', 'game', 'myLegend', 'oppLegend', 'player', 'q', 'sims', 'turn', 'v', 'z']);
  }
  assert.ok(rows.every((x, i) => i === 0 || x.turn >= rows[i - 1].turn), 'rows are in game order');
});

test('recordGame: the probes do not change the game that is played', async () => {
  const a = await play(12, 0, 4), b = await play(12, 0.5, 4);
  assert.equal(a.rows.length, 0);
  assert.ok(b.rows.length > 0);
  assert.deepEqual([a.r.turns, a.r.actions, a.r.decisions, a.r.points], [b.r.turns, b.r.actions, b.r.decisions, b.r.points]);
});
