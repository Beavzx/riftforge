// Child process of review-last-cli.test.ts: which engine does this process load, and does this checkout's AI layer
// work on it? Prints one JSON line.
import * as engine from '../../../src/engine/index.ts';
import type { GameSetup } from '../../../src/engine/types.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { determinize } from '../../../src/ai/determinize.ts';
import { encodeObservation } from '../../../src/ai/encode/index.ts';
import { loadedEngineRoot, engineCards } from '../../../tools/coach-review-last.ts';
import { normalizeRecord } from '../../../tools/review.ts';

const setup = normalizeRecord({ seed: 5, decks: ['decks/home-azir.json', 'decks/home-vex.json'], actions: [] }).setup;
const g = engine.createGame({ ...setup, cardDb: engineCards() } as GameSetup);
const w = determinize(g, 0, makeRng(3));
console.log(JSON.stringify({
  root: loadedEngineRoot(),
  mark: (engine as unknown as { __ENGINE_MARK?: string }).__ENGINE_MARK ?? null,
  // the AI layer's own imports of the engine reach the same module: a state it deals is one this engine plays on
  plays: engine.getLegalActions(w, w.pending!.player).length > 0,
  observes: encodeObservation(w, 0).nEntities > 0,
}));
