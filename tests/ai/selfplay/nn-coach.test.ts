// NNCoach (src/ai/selfplay/nn-evaluator.ts): the coach adapter asks the net the questions it was trained on — the
// factored env with the self-play filters — and turns a factored decision back into a complete engine Action.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { applyAction, chooseAction, createGame } from '../../../src/engine/index.ts';
import type { GameState } from '../../../src/engine/types.ts';
import { cardDb } from '../../../tools/sim-lib.ts';
import { NNCoach, TRAINING_FILTERS } from '../../../src/ai/selfplay/nn-evaluator.ts';
import { UniformEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { FactoredEnv, isRuneAction } from '../../../src/ai/selfplay/factored-env.ts';
import { DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { loadDeckFile } from '../../../src/ai/selfplay/decks.ts';

const D = join(import.meta.dirname, '../../../data/meta-decks/');
const decks = [loadDeckFile(D + '01-azir.json'), loadDeckFile(D + '02-vex.json')];

/** Bot-played positions: every pending decision in the first `n` actions of a game. */
function positions(seed: number, n: number): GameState[] {
  let g = createGame({ seed, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: 0, enforceBanlist: false,
    players: [{ name: 'a', deck: decks[0].deck }, { name: 'b', deck: decks[1].deck }] });
  const out: GameState[] = [];
  for (let k = 0; k < n && g.winner === null && g.pending; k++) {
    out.push(g);
    const a = chooseAction(g, g.pending.player);
    if (!a) break;
    g = applyAction(g, a).state;
  }
  return out;
}

test('NNCoach offers the training option list (no bare rune abilities) and completes decisions as legal engine actions', async () => {
  const coach = new NNCoach(new UniformEvaluator(0, 0.3), 1, { ...DEFAULT_SEARCH, fullProb: 1, fullSims: 8 });
  const train = new FactoredEnv({}, TRAINING_FILTERS);   // the coach must offer exactly what self-play offers
  let checked = 0, multiStep = 0;
  for (const g of [3, 4, 5].flatMap(seed => positions(seed, 400).filter((_, i) => i % 3 === 0))) {
    const p = g.pending!.player;
    const e = await coach.evaluate(g, p);
    const ch = train.choices(train.root(g), p);
    assert.equal(e.options.length, ch.n, 'same options as self-play');
    assert.ok(!e.options.some(o => isRuneAction(o.action)), 'a bare rune ability was offered');
    assert.ok(Math.abs(e.priors.reduce((a, b) => a + b, 0) - 1) < 1e-6);
    const d = await coach.analyseDecision(g, p, { sims: 8 });
    const r = applyAction(g, d.action);
    assert.notEqual(r.events[0]?.type, 'rollback', `rolled back: ${JSON.stringify(d.action)}`);
    if (d.steps.length > 1) multiStep++;
    checked++;
  }
  assert.ok(checked >= 40, `only ${checked} positions`);
  console.log(`# coach: ${checked} positions, ${multiStep} multi-step decisions`);
});

test('analyseDecision follows factored sub-choices (every multi-unit move factored) to a legal engine action', async () => {
  const coach = new NNCoach(new UniformEvaluator(0, 0.3), 1, { ...DEFAULT_SEARCH, fullProb: 1, fullSims: 8 }, undefined, undefined, { maxFlatMoveUnits: 1 });
  let multiStep = 0;
  for (const g of [3, 4, 5, 6].flatMap(seed => positions(seed, 400))) {
    if (g.pending!.kind !== 'mainAction') continue;
    const d = await coach.analyseDecision(g, g.pending!.player, { sims: 8 });
    assert.notEqual(applyAction(g, d.action).events[0]?.type, 'rollback', `rolled back: ${JSON.stringify(d.action)}`);
    if (d.steps.length > 1) { multiStep++; assert.ok(d.steps.every(st => st.candidates.length >= 1)); }
    if (multiStep >= 5) break;
  }
  assert.ok(multiStep >= 1, 'no multi-step decision was exercised');
});
