// applyAction's noViewRecord option and the factored search environment's `sim` states (PERF 2026-12).
// A search simulation is never shown to a player, so its steps leave out the engine's view-alias checkpoint
// (hidden-ids.ts trackHidden, which keeps state.ex.hid for getView). These tests pin that
//   - the option changes nothing but ex.hid (same events, same state otherwise, same key order),
//   - the environment marks dealt worlds and everything stepped from them, and never a state of the real game, whose
//     steps keep the record up to date exactly as before,
//   - a search gives the same result whether its simulations keep the record or not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { applyAction, chooseAction, createGame, getLegalActions, getView } from '../../../src/engine/index.ts';
import { startKnownTracking } from '../../../src/engine/known.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import type { GameState, PlayerId } from '../../../src/engine/types.ts';
import type { DeterminizeOptions } from '../../../src/ai/determinize.ts';
import { loadDeckFile } from '../../../src/ai/selfplay/decks.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { RollbackError } from '../../../src/ai/selfplay/env.ts';
import { HashEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { FactoredEnv, type FState } from '../../../src/ai/selfplay/factored-env.ts';
import { Mcts } from '../../../src/ai/selfplay/mcts.ts';
import { cardDb } from '../../../tools/sim-lib.ts';

const ROOT = join(import.meta.dirname, '../../..');
const DECKS = ['home-azir', 'home-vex', 'home-rek-sai', 'home-mordekaiser', 'pool-viktor', 'pool-ornn', 'pool-fiora', 'pool-kennen'];
const FILTERS = { hideRuneActions: true, legendPayment: true, autoAcceptFree: true, hideIdleAdds: true, dedupOptions: true };

function* states(games: number, every: number): Generator<{ g: GameState; gi: number; n: number }> {
  const decks = DECKS.map(n => loadDeckFile(join(ROOT, 'decks', n + '.json')));
  for (let gi = 0; gi < games; gi++) {
    const r = makeRng(60 + gi);
    let g: GameState = createGame({ seed: 500 + gi, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: (gi % 2) as 0 | 1, enforceBanlist: false,
      players: [{ name: 'a', deck: decks[(gi * 2) % decks.length].deck }, { name: 'b', deck: decks[(gi * 2 + 1) % decks.length].deck }], manualPay: [true, true] });
    startKnownTracking(g);
    for (let n = 0; n < 400 && g.winner === null && g.pending; n++) {
      const legal = getLegalActions(g, g.pending.player).filter(a => a.type !== 'concede');
      const a = r() < 0.25 && legal.length ? legal[Math.floor(r() * legal.length)] : chooseAction(g, g.pending.player);
      if (!a) break;
      g = applyAction(g, a).state;
      if (n % every === 1) yield { g, gi, n };
    }
  }
}
/** A state's text without the card definitions and without ex.hid (key order included). */
const textNoHid = (g: GameState) => JSON.stringify({ ...g, cards: null, ex: { ...g.ex, hid: null } });

test('applyAction noViewRecord: the same events and the same state, except that ex.hid is not brought up to date', { timeout: 600_000 }, () => {
  let n = 0, differs = 0, cancels = 0, rollbacks = 0;
  for (const { g, gi, n: step } of states(5, 3)) {
    if (!g.pending || g.winner !== null) continue;
    const legal = getLegalActions(g, g.pending.player).filter(a => a.type !== 'concede');
    const before = JSON.stringify({ ...g, cards: null });
    for (const a of legal.slice(0, 6)) {
      const want = applyAction(g, a), got = applyAction(g, a, { noViewRecord: true });
      assert.equal(JSON.stringify(got.events), JSON.stringify(want.events), `game ${gi} step ${step}: events`);
      assert.equal(textNoHid(got.state), textNoHid(want.state), `game ${gi} step ${step}: ${a.type}`);
      assert.deepEqual(Object.keys(got.state.ex), Object.keys(want.state.ex));
      // the record it carries is one that already existed: the copied state's (the state itself, or the base of the
      // play in progress it replays), never a new one
      const copied: GameState | null = a.type === 'cancel' ? null : g.pending.inStep && g.ex.unit ? g.ex.unit.base : g;
      if (copied) assert.equal(got.state.ex.hid, copied.ex.hid, `game ${gi} step ${step}: the carried record`);
      if (a.type === 'cancel') { cancels++; assert.equal(JSON.stringify(got.state.ex.hid), JSON.stringify(want.state.ex.hid)); }
      if (want.events[0]?.type === 'rollback') rollbacks++;
      if (JSON.stringify(got.state.ex.hid) !== JSON.stringify(want.state.ex.hid)) differs++;
      // with `validated` too (what the search environment passes)
      const both = applyAction(g, a, { validated: true, noViewRecord: true });
      assert.equal(textNoHid(both.state), textNoHid(want.state));
      n++;
    }
    assert.equal(JSON.stringify({ ...g, cards: null }), before, 'the input state is untouched');
  }
  assert.ok(n > 1000 && differs > 200 && cancels + rollbacks > 0, `covered ${n} actions; the record would have changed in ${differs}; ${cancels} cancels, ${rollbacks} rollbacks`);
});

test('factored env: dealt worlds and what is stepped from them are sim; states of the real game never are, and keep the record', { timeout: 600_000 }, () => {
  const env = new FactoredEnv({}, FILTERS);
  let worlds = 0, simSteps = 0, realSteps = 0, subChoices = 0, checkedRecords = 0, recordChanged = 0;
  for (const { g, gi, n: step } of states(3, 5)) {
    const root = env.root(g);
    assert.equal(root.sim, false);
    const actor = env.actor(root);
    if (actor === null) continue;
    // a real step: not sim, and the record is the one a plain applyAction gives
    {
      let s: FState = root;
      for (let d = 0; d < 12; d++) {
        const a = env.actor(s); if (a === null) break;
        const ch = env.choices(s, a); if (!ch.n) break;
        const i = (gi + step + d) % ch.n;
        let next: FState;
        try { next = env.step(s, i, ch); } catch (e) { if (e instanceof RollbackError) break; throw e; }
        assert.equal(next.sim, false, `game ${gi} step ${step}: a real state became sim`);
        if (next.g !== s.g) {
          realSteps++;
          // the checkpoint ran: a new record unless nothing changed, and (where the option is a whole engine action)
          // the very record the engine gives for that action
          if (ch.actions) {
            const want = applyAction(s.g, ch.actions[i]).state;
            assert.equal(JSON.stringify(next.g.ex.hid), JSON.stringify(want.ex.hid), `game ${gi} step ${step}: the real step's record`);
            checkedRecords++;
          }
          if (JSON.stringify(next.g.ex.hid) !== JSON.stringify(s.g.ex.hid)) recordChanged++;
          assert.ok(getView(next.g, 0).state.objects);            // a view can be made of it
          break;
        }
        subChoices++;
        s = next;
      }
    }
    // a dealt world and its descendants
    for (const p of [0, 1] as PlayerId[]) {
      const opts: DeterminizeOptions = { known: true };
      let s: FState;
      try { s = env.determinize(root, p, makeRng(gi * 1000 + step + p), opts); } catch { continue; }
      assert.equal(s.sim, true);
      assert.equal(root.sim, false);
      worlds++;
      for (let d = 0; d < 10; d++) {
        const a = env.actor(s); if (a === null) break;
        const ch = env.choices(s, a); if (!ch.n) break;
        const hidBefore = s.g.ex.hid;
        let next: FState;
        try { next = env.step(s, (gi + step + d + p) % ch.n, ch); } catch (e) { if (e instanceof RollbackError) break; throw e; }
        assert.equal(next.sim, true, `game ${gi} step ${step}: a simulation state lost sim`);
        if (next.g !== s.g) {
          simSteps++;
          // no checkpoint ran: the record is an object that existed before the step
          const base = s.g.pending?.inStep && s.g.ex.unit ? s.g.ex.unit.base.ex.hid : hidBefore;
          assert.equal(next.g.ex.hid, base, `game ${gi} step ${step}: a simulation step made a new record`);
        }
        s = next;
      }
    }
  }
  assert.ok(worlds > 100 && simSteps > 150 && realSteps > 40 && checkedRecords > 20 && recordChanged > 5,
    `covered ${worlds} worlds, ${simSteps} simulation steps, ${realSteps} real steps (${checkedRecords} records compared with the engine's, ${recordChanged} changed the record), ${subChoices} sub-choices`);
});

/** The environment as it was before: simulations keep the view record too. */
class TrackingEnv extends FactoredEnv {
  override determinize(s: FState, p: PlayerId, rng: () => number, opts?: DeterminizeOptions): FState {
    const w = super.determinize(s, p, rng, opts);
    w.sim = false;
    return w;
  }
}

test('a search gives the same result whether its simulations keep the view record or not', { timeout: 600_000 }, async () => {
  let n = 0;
  for (const { g, gi, n: step } of states(3, 23)) {
    const results = [];
    for (const Env of [FactoredEnv, TrackingEnv]) {
      const env = new Env({}, FILTERS);
      const s = env.root(g);
      const actor = env.actor(s);
      if (actor === null) { results.push(null); continue; }
      const ch = env.choices(s, actor);
      if (ch.n < 2) { results.push(null); continue; }
      const mcts = new Mcts(env, new HashEvaluator(), { ...DEFAULT_SEARCH, algorithm: 'gumbel', knownCards: true }, DEFAULT_CAPS);
      results.push(await mcts.search(s, actor, ch, { sims: 48, noise: true, rng: makeRng(11 + step) }));
    }
    const [a, b] = results;
    if (!a || !b) { assert.equal(a, b); continue; }
    assert.ok(a.sims > 0);
    assert.equal(a.choice, b.choice, `game ${gi} step ${step}`);
    assert.equal(a.sims, b.sims);
    assert.deepEqual(Array.from(a.visits), Array.from(b.visits));
    assert.deepEqual(Array.from(a.policy), Array.from(b.policy));
    assert.deepEqual(Array.from(a.q), Array.from(b.q));
    assert.equal(a.value, b.value);
    n++;
  }
  assert.ok(n >= 15, `compared ${n} searches`);
});
