// search.obsKeys (src/ai/selfplay/obs-keys.ts, mcts.ts simulateObs): off must be exactly the shipped search; on, a node
// below the root must be a function of what the root actor has seen (never of a card it cannot see), the search must stay
// deterministic, keep masking rolled-back options, and split the tree after a look by what was seen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyAction, getLegalActions } from '../../../src/engine/index.ts';
import type { GameState, PlayerId } from '../../../src/engine/types.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { clone } from '../../../src/engine/util.ts';
import { hiddenIdsFor } from '../../../src/engine/hidden-ids.ts';
import { determinize } from '../../../src/ai/determinize.ts';
import { EngineEnv, RollbackError, type Choices, type SearchEnv } from '../../../src/ai/selfplay/env.ts';
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import { HashEvaluator, UniformEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { Mcts } from '../../../src/ai/selfplay/mcts.ts';
import { SearchProbe } from '../../../src/ai/selfplay/edge-keys.ts';
import { ObsKeyer } from '../../../src/ai/selfplay/obs-keys.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { goldenRows } from './_edge-golden.ts';
import { newGame, samplePositions } from './_util.ts';
import { S0, put, move, setRunes, P0, BF_B, act, setBattlefieldCard } from '../../conformance/harness.ts';
import { setLegend } from '../../riftjudge/r11701.helpers.ts';

const GOLDEN = new URL('./fixtures/edge-keys-golden.json', import.meta.url);

test('obsKeys false: identical search results to the shipped search', async () => {
  const want = JSON.parse(readFileSync(GOLDEN, 'utf8'));
  const rows = await goldenRows({ obsKeys: false });
  assert.equal(rows.length, want.length);
  for (let i = 0; i < rows.length; i++) assert.deepEqual(rows[i], want[i], rows[i].case);
});

/** Random play that hides whenever it can (facedown cards for the other player), with draws and plays along the way. */
function randomStates(seed: number, count: number): GameState[] {
  const rng = makeRng(seed); let g = newGame(seed); const out: GameState[] = [];
  for (let step = 0; step < 3000 && g.winner === null && out.length < count; step++) {
    const p = g.pending!.player;
    const legal = getLegalActions(g, p).filter(a => a.type !== 'concede' && a.type !== 'cancel');
    if (legal.length >= 2 && g.pending!.kind !== 'mulligan' && step % 5 === 0) out.push(g);
    const hide = legal.filter(a => a.type === 'hide');
    const nonPass = legal.filter(a => a.type !== 'pass' && a.type !== 'endTurn');
    const pool = hide.length && rng() < 0.5 ? hide : nonPass.length && rng() < 0.7 ? nonPass : legal;
    g = applyAction(g, pool[Math.floor(rng() * pool.length)]).state;
  }
  return out;
}

/** A copy of x in which the cards of every object hidden from `viewer` are shuffled among the hidden objects of the same
 *  owner: a world the viewer cannot tell from x. */
function permuteHidden(x: GameState, viewer: PlayerId, r: () => number): GameState {
  const y = clone(x);
  const hid = hiddenIdsFor(x, viewer);
  for (const owner of x.players.map(p => p.id)) {
    const ids = [...hid].filter(id => x.objects[id].owner === owner).sort();
    const cards = ids.map(id => x.objects[id].cardId);
    for (let i = cards.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [cards[i], cards[j]] = [cards[j], cards[i]]; }
    ids.forEach((id, i) => { y.objects[id].cardId = cards[i]; });
  }
  return y;
}

test('no leak: what the keys see is the same in every world the root actor cannot tell apart', () => {
  let checked = 0, differentWorlds = 0;
  const env = new EngineEnv();
  for (const seed of [1, 2, 3]) {
    for (const g of randomStates(seed, 6)) {
      for (const p of [0, 1] as PlayerId[]) {
        const ok = new ObsKeyer(g, p);
        // a world of the search: determinised from p's view at the root, then a few random moves on (draws, plays, reveals)
        const r = makeRng(seed * 100 + p);
        let x = determinize(g, p, r);
        for (let k = 0; k < 12 && x.winner === null && x.pending; k++) {
          const a = x.pending.player;
          const legal = getLegalActions(x, a).filter(q => q.type !== 'concede' && q.type !== 'cancel');
          const next = applyAction(x, legal[Math.floor(r() * legal.length)]);
          if (next.events[0]?.type === 'rollback') continue;
          x = next.state;
          if (!x.pending || x.winner !== null) break;
          const y = permuteHidden(x, p, r);
          if (Object.keys(x.objects).some(id => x.objects[id].cardId !== y.objects[id].cardId)) differentWorlds++;
          const hx = ok.hidden(x, p), hy = ok.hidden(y, p);
          assert.deepEqual([...hx].sort(), [...hy].sort(), 'what is hidden does not depend on the hidden cards');
          const ax = new Set<string>(), ay = new Set<string>();
          ok.observe(x, hx, ax); ok.observe(y, hy, ay);
          assert.deepEqual([...ax].sort(), [...ay].sort(), 'observation');
          const actor = x.pending.player;
          const ch: Choices = env.choices(x, actor);
          const cy: Choices = env.choices(y, actor);
          assert.equal(ok.sig(x, actor, ch, hx), ok.sig(y, actor, cy, hy), 'next decision');
          // the root actor's view of an edge: its own options are the same options in both worlds; another player's
          // options are compared only where both worlds offer the action (their hands may differ)
          const vx = new Set(ch.keys.map(key => ok.edgeView(x, key, actor, hx)));
          const vy = new Set(cy.keys.map(key => ok.edgeView(y, key, actor, hy)));
          if (actor === p) assert.deepEqual([...vx].sort(), [...vy].sort(), 'own options');
          for (const key of ch.keys) if (cy.keys.includes(key)) assert.equal(ok.edgeView(x, key, actor, hx), ok.edgeView(y, key, actor, hy), key);
          checked++;
        }
      }
    }
  }
  assert.ok(checked > 200 && differentWorlds > 100, `checked ${checked} states, ${differentWorlds} with a different hidden world`);
});

test('obs keys: same seed, same search', async () => {
  const g = randomStates(4, 3)[2];
  for (const kind of ['engine', 'factored'] as const) {
    for (const algorithm of ['gumbel', 'puct'] as const) {
      const run = async () => {
        const env: SearchEnv<any> = kind === 'engine' ? new EngineEnv() : new FactoredEnv();
        const mcts = new Mcts(env, new HashEvaluator(), { ...DEFAULT_SEARCH, algorithm, obsKeys: true }, DEFAULT_CAPS);
        const s = env.root(g); const a = env.actor(s)!;
        return mcts.search(s, a, env.choices(s, a), { sims: 48, noise: true, rng: makeRng(9) });
      };
      const [a, b] = [await run(), await run()];
      assert.ok(a.sims > 0);
      assert.equal(a.choice, b.choice);
      assert.deepEqual(Array.from(a.visits), Array.from(b.visits));
      assert.deepEqual(Array.from(a.policy), Array.from(b.policy));
      assert.equal(a.value, b.value);
      assert.equal(a.evals, b.evals);
    }
  }
});

class RollbackEnv extends EngineEnv {
  constructor(private bad: (s: GameState, key: string) => boolean) { super(); }
  step(s: GameState, i: number, ch: Choices): GameState {
    if (this.bad(s, ch.keys[i])) throw new RollbackError(ch.keys[i]);
    return super.step(s, i, ch);
  }
}

test('obs keys: rolled-back options stay masked at the root and below it', async () => {
  const g = samplePositions(5, 1)[0];
  const env0 = new EngineEnv(); const s0 = env0.root(g); const actor = env0.actor(s0)!; const ch0 = env0.choices(s0, actor);
  for (let k = 0; k < ch0.n - 1; k++) {
    const badKey = ch0.keys[k];
    const env = new RollbackEnv((s, key) => key === badKey || (s.pending?.player !== actor && key.includes('"pass"')));
    const mcts = new Mcts(env, new UniformEvaluator(0, 0), { ...DEFAULT_SEARCH, obsKeys: true }, DEFAULT_CAPS);
    const r = await mcts.search(s0, actor, ch0, { sims: 24, noise: false, rng: makeRng(1) });
    assert.notEqual(ch0.keys[r.choice], badKey, 'rolled-back option chosen');
    assert.equal(r.policy[k], 0, 'rolled-back option kept policy mass');
  }
});

test('obs keys: after a look at the top of the deck, the tree splits by the cards seen (object keys cannot)', async () => {
  // The Candlelit Sanctum + Void Burrower on one conquer (tests/cards/B7/reksai-interactions.test.ts), with a deck whose
  // top cards differ from world to world
  let g = S0();
  setLegend(g, P0, 'Void Burrower');
  setBattlefieldCard(g, BF_B, 'ogn-291-298');
  setRunes(g, P0, 6, 'fury');
  for (const c of ['V(1)', 'V(2)', 'V(3)', 'V(1)', 'V(2)', 'V(3)']) put(g, P0, c, 'deckTop');
  g = move(g, P0, [put(g, P0, 'V(2)', 'base')], BF_B);
  for (let i = 0; i < 20 && g.pending && g.pending.kind !== 'orderTriggers'; i++) g = act(g, { type: 'pass', player: g.pending.player });
  assert.equal(g.pending?.kind, 'orderTriggers');
  const run = async (obsKeys: boolean) => {
    const env = new FactoredEnv({}, { hideRuneActions: true, autoAcceptFree: true, hideIdleAdds: true, dedupOptions: true });
    const mcts = new Mcts(env, new UniformEvaluator(0, 0.3), { ...DEFAULT_SEARCH, obsKeys }, DEFAULT_CAPS);
    const probe = new SearchProbe(); mcts.probe = probe;
    const s = env.root(g); const ch = env.choices(s, P0);
    const r = await mcts.search(s, P0, ch, { sims: 64, noise: false, rng: makeRng(2) });
    return { r, probe };
  };
  const on = await run(true);
  let maxSplit = 0;
  for (const m of on.probe.obsKids.values()) for (const n of m.values()) maxSplit = Math.max(maxSplit, n);
  assert.ok(on.r.sims > 0);
  assert.ok(maxSplit >= 3, `one edge led to ${maxSplit} information states (the cards seen differ by world)`);
  const off = await run(false);
  assert.equal(off.probe.obsKids.size, 0);
});
