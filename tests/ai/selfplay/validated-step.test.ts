// applyAction's `validated` option as the factored search environment uses it (PERF 2026-12, docs/perf-2026-12.md 4.9;
// review: docs/reviews/perf-2026-12-review.md).
// The environment tells the engine "this action was validated just now" only when the option list it steps from is the
// state's own (factored-env.ts step: fc.node === s.node). A search also steps a dealt world with the option list of the
// real root. There the action was validated against the root, not against the world, and the engine must check it
// against the world as before. These tests pin both halves:
//   - a world stepped with the root's options ends in the same state as the world stepped with its own options;
//   - an action that is not valid in the state it is applied to is refused by the engine's validation, with the
//     engine's message, when the options came from another state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { applyAction, chooseAction, createGame, getLegalActions } from '../../../src/engine/index.ts';
import { startKnownTracking } from '../../../src/engine/known.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import type { GameState, PlayerId } from '../../../src/engine/types.ts';
import { loadDeckFile } from '../../../src/ai/selfplay/decks.ts';
import { RollbackError } from '../../../src/ai/selfplay/env.ts';
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import { cardDb } from '../../../tools/sim-lib.ts';

const ROOT = join(import.meta.dirname, '../../..');
const DECKS = ['home-azir', 'home-vex', 'home-rek-sai', 'home-mordekaiser', 'pool-viktor', 'pool-ornn'];
const FILTERS = { hideRuneActions: true, legendPayment: true, autoAcceptFree: true, hideIdleAdds: true, dedupOptions: true };
const text = (g: GameState) => JSON.stringify({ ...g, cards: null });

function* states(games: number): Generator<{ g: GameState; gi: number; n: number }> {
  const decks = DECKS.map(n => loadDeckFile(join(ROOT, 'decks', n + '.json')));
  for (let gi = 0; gi < games; gi++) {
    const r = makeRng(9100 + gi);
    let g: GameState = createGame({ seed: 9200 + gi, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: (gi % 2) as 0 | 1, enforceBanlist: false,
      players: [{ name: 'a', deck: decks[(gi * 2) % decks.length].deck }, { name: 'b', deck: decks[(gi * 2 + 1) % decks.length].deck }], manualPay: [true, true] });
    startKnownTracking(g);
    for (let n = 0; n < 300 && g.winner === null && g.pending; n++) {
      const legal = getLegalActions(g, g.pending.player).filter(a => a.type !== 'concede');
      const a = r() < 0.25 && legal.length ? legal[Math.floor(r() * legal.length)] : chooseAction(g, g.pending.player);
      if (!a) break;
      g = applyAction(g, a).state;
      if (n % 5 === 2) yield { g, gi, n };
    }
  }
}

test("step(): another state's options are validated against the state they are applied to", { timeout: 600_000 }, () => {
  const env = new FactoredEnv({}, FILTERS);
  let same = 0, refused = 0, rollbacks = 0;
  for (const { g, gi, n } of states(4)) {
    if (!g.pending || g.winner !== null) continue;
    const root = env.root(g);
    const actor = env.actor(root);
    if (actor === null) continue;
    const ch = env.choices(root, actor);
    for (let i = 0; i < ch.n; i++) {
      if (!ch.keys[i].startsWith('{')) continue;                   // an option that ends in an engine action at once
      const at = `game ${gi} step ${n} option ${ch.keys[i].slice(0, 60)}`;
      // (1) a dealt world, stepped with the root's options and with its own: the same state
      const w1 = env.determinize(root, actor, makeRng(31 + n)), w2 = env.determinize(root, actor, makeRng(31 + n));
      assert.equal(text(w1.g), text(w2.g), `${at}: the same deal twice`);
      const own = env.choices(w2, actor);
      const j = own.keys.indexOf(ch.keys[i]);
      if (j >= 0) {
        let a: GameState | null = null, b: GameState | null = null;
        try { a = env.step(w1, i, ch).g; } catch (e) { if (!(e instanceof RollbackError)) throw e; }
        try { b = env.step(w2, j, own).g; } catch (e) { if (!(e instanceof RollbackError)) throw e; }
        if (a === null || b === null) { assert.equal(a, b, `${at}: a rollback either way`); rollbacks++; }
        else { assert.equal(text(a), text(b), `${at}: root's options against the world's own`); same++; }
      }
      // (2) the same action against a world in which it is not valid (it is the other player's decision there): the
      // engine's validation refuses it. Without that check the action would be carried out for the wrong player.
      const w3 = env.determinize(root, actor, makeRng(77 + n));
      w3.g.pending = { ...w3.g.pending!, player: (1 - actor) as PlayerId };
      assert.throws(() => env.step(w3, i, ch), /waiting for player/, `${at}: validated against the world`);
      refused++;
      if (refused % 7 === 0) break;                                // a few options per state are enough
    }
  }
  assert.ok(same >= 40, `worlds stepped both ways: ${same}`);
  assert.ok(refused >= 40, `refusals checked: ${refused}`);
  console.log(`# ${same} worlds stepped both ways (same state), ${rollbacks} rollbacks either way, ${refused} invalid actions refused by validation`);
});
