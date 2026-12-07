// search.edgeKeys (src/ai/selfplay/edge-keys.ts, mcts.ts): 'object' (default) must be exactly the search before card-keyed
// edges existed; 'card' must never let one edge below the root see two different cards, never key the root by a sampled
// world, stay deterministic, and keep masking rolled-back options.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { applyAction, getLegalActions } from '../../../src/engine/index.ts';
import type { GameState } from '../../../src/engine/types.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { clone } from '../../../src/engine/util.ts';
import { determinize, resampledIds } from '../../../src/ai/determinize.ts';
import { EngineEnv, RollbackError, type Choices, type SearchEnv } from '../../../src/ai/selfplay/env.ts';
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import { HashEvaluator, UniformEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { Mcts } from '../../../src/ai/selfplay/mcts.ts';
import { CardKeyer, SearchProbe } from '../../../src/ai/selfplay/edge-keys.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH, type SearchConfig } from '../../../src/ai/selfplay/config.ts';
import { goldenRows } from './_edge-golden.ts';
import { newGame, samplePositions } from './_util.ts';

const GOLDEN = new URL('./fixtures/edge-keys-golden.json', import.meta.url);

test('edgeKeys object (default): identical search results to the search before card-keyed edges', async () => {
  const rows = await goldenRows();
  if (process.env.UPDATE_GOLDEN) writeFileSync(GOLDEN, JSON.stringify(rows, null, 0).replace(/\},\{/g, '},\n{') + '\n');
  const want = JSON.parse(readFileSync(GOLDEN, 'utf8'));
  assert.equal(rows.length, want.length);
  for (let i = 0; i < rows.length; i++) assert.deepEqual(rows[i], want[i], rows[i].case);
  // explicit 'object' and an attached probe change nothing either
  const probed = await goldenRows({ edgeKeys: 'object' }, true);
  for (let i = 0; i < rows.length; i++) assert.deepEqual(probed[i], want[i], `${rows[i].case} (probe on)`);
});

/** Random play that hides whenever it can: positions where the player to act faces an opposing facedown card. */
function facedownPositions(seed: number, count: number): GameState[] {
  const rng = makeRng(seed); let g = newGame(seed); const out: GameState[] = [];
  for (let step = 0; step < 3000 && g.winner === null && out.length < count; step++) {
    const p = g.pending!.player;
    const legal = getLegalActions(g, p).filter(a => a.type !== 'concede' && a.type !== 'cancel');
    const fd = Object.values(g.objects).some(o => o.zone === 'facedown' && o.controller !== p);
    if (fd && g.pending!.kind === 'mainAction' && legal.length >= 2 && step % 3 === 0) out.push(g);
    const hide = legal.filter(a => a.type === 'hide');
    const nonPass = legal.filter(a => a.type !== 'pass' && a.type !== 'endTurn');
    const pool = hide.length ? hide : nonPass.length && rng() < 0.7 ? nonPass : legal;
    g = applyAction(g, pool[Math.floor(rng() * pool.length)]).state;
  }
  return out;
}

const hidden = [...facedownPositions(1, 3), ...samplePositions(5, 3)];

test('resampledIds is exactly the set of ids determinize may re-deal', () => {
  for (const g of [...hidden, ...samplePositions(11, 3, 5)]) {
    for (const p of [0, 1] as const) {
      const ids = resampledIds(g, p);
      const changed = new Set<string>();
      for (let k = 0; k < 30; k++) {
        const w = determinize(g, p, makeRng(k + 1));
        for (const id of Object.keys(g.objects)) if (w.objects[id].cardId !== g.objects[id].cardId) changed.add(id);
      }
      for (const id of changed) assert.ok(ids.has(id), `${id} re-dealt but not in resampledIds`);
      // everything the player can see is fixed: own hand, board, opponent's revealed cards
      for (const id of g.players[p].hand) assert.ok(!ids.has(id), `own hand card ${id} marked hidden`);
      for (const o of Object.values(g.objects)) if (o.zone === 'base' || o.zone === 'battlefield') assert.ok(!ids.has(o.id));
      assert.ok(changed.size > 0 && ids.size >= changed.size);
    }
  }
});

test('CardKeyer: visible objects keep their id, hidden ones become card tokens; the root decides what is hidden', () => {
  const g = facedownPositions(1, 1)[0];
  const p = g.pending!.player;
  const k = new CardKeyer(g, p);
  const fd = Object.values(g.objects).find(o => o.zone === 'facedown' && o.controller !== p)!;
  const own = g.players[p].hand[0];
  assert.ok(!k.fixed(fd.id) && k.fixed(own));
  const key = JSON.stringify({ type: 'playCard', player: 1 - p, obj: fd.id, hidden: false });
  assert.equal(k.canon(g, key), key.replace(fd.id, `#${fd.cardId}@facedown${fd.battlefieldIndex}/${fd.controller}`));
  const w = determinize(g, p, makeRng(4));
  assert.equal(k.canon(w, key), key.replace(fd.id, `#${w.objects[fd.id].cardId}@facedown${fd.battlefieldIndex}/${fd.controller}`));
  assert.equal(k.canon(w, `x${own}`), `x${own}`, 'ids inside other words are left alone');
  assert.equal(k.canon(w, JSON.stringify({ obj: own })), JSON.stringify({ obj: own }));
  // objects created after the root are never fixed
  assert.ok(!k.fixed('o999999'));
});

async function probed(g: GameState, kind: 'engine' | 'factored', cfg: Partial<SearchConfig>, sims: number, seed = 3) {
  const env: SearchEnv<any> = kind === 'engine' ? new EngineEnv() : new FactoredEnv({}, { hideRuneActions: true });
  const mcts = new Mcts(env, new UniformEvaluator(0, 0.3), { ...DEFAULT_SEARCH, ...cfg }, DEFAULT_CAPS);
  const probe = new SearchProbe(true); mcts.probe = probe;
  const s = env.root(g); const actor = env.actor(s)!; const ch = env.choices(s, actor);
  if (ch.n < 2) return null;   // search() wants a real choice
  const r = await mcts.search(s, actor, ch, { sims, noise: false, rng: makeRng(seed) });
  return { r, probe, ch, actor };
}

test('hidden hands and facedown cards: object keys share an edge between different cards, card keys never do', async () => {
  let objectMixed = 0, objectMixedHidden = 0, objectMixedFacedown = 0, cardEdges = 0;
  for (const g of hidden) {
    for (const kind of ['engine', 'factored'] as const) {
      const o = await probed(g, kind, { edgeKeys: 'object' }, 64);
      if (!o) continue;
      const keyer = new CardKeyer(g, o.actor);
      const facedown = new Set(Object.values(g.objects).filter(x => x.zone === 'facedown' && x.controller !== o.actor).map(x => x.id));
      for (const [edge, cards] of o.probe.edgeCards) {
        if (cards.size < 2) continue;
        objectMixed++;
        const ids = o.probe.edgeKey.get(edge)!.match(/o\d+/g) ?? [];
        if (ids.some(id => !keyer.fixed(id))) objectMixedHidden++;
        if (ids.some(id => facedown.has(id))) objectMixedFacedown++;   // e.g. the opponent playing its facedown card
      }
      const c = (await probed(g, kind, { edgeKeys: 'card' }, 64))!;
      for (const [edge, cards] of c.probe.edgeCards) {
        cardEdges++;
        assert.equal(cards.size, 1, `card mode: edge first taken as ${c.probe.edgeKey.get(edge)} saw ${[...cards].join(' | ')}`);
      }
      assert.equal(c.probe.nodeMismatch, 0, 'card mode: a node reached as another decision');
      assert.equal(c.probe.flatPrior, 0, 'card mode: an option below the root selected without a network prior');
      assert.ok(c.r.sims > 0);
    }
  }
  assert.ok(cardEdges > 100, `card mode took ${cardEdges} edges`);
  assert.ok(objectMixed > 0 && objectMixedHidden > 0 && objectMixedFacedown > 0,
    `object mode mixed ${objectMixed} edges (${objectMixedHidden} on hidden objects, ${objectMixedFacedown} on facedown cards): the test can tell`);
});

test('card keys: same seed, same search', async () => {
  for (const kind of ['engine', 'factored'] as const) {
    for (const algorithm of ['gumbel', 'puct'] as const) {
      const g = hidden[1];
      const run = async () => {
        const env: SearchEnv<any> = kind === 'engine' ? new EngineEnv() : new FactoredEnv();
        const mcts = new Mcts(env, new HashEvaluator(), { ...DEFAULT_SEARCH, algorithm, edgeKeys: 'card' }, DEFAULT_CAPS);
        const s = env.root(g); const a = env.actor(s)!;
        return mcts.search(s, a, env.choices(s, a), { sims: 40, noise: true, rng: makeRng(9) });
      };
      const [a, b] = [await run(), await run()];
      assert.equal(a.choice, b.choice);
      assert.deepEqual(Array.from(a.visits), Array.from(b.visits));
      assert.deepEqual(Array.from(a.policy), Array.from(b.policy));
      assert.equal(a.value, b.value);
    }
  }
});

/** A copy of g in which the player to act can see everything: hands, decks and facedown cards revealed, rune decks empty
 *  (their order would be re-dealt). determinize then changes nothing but the engine rng. */
function openPosition(g0: GameState): GameState {
  const g = clone(g0);
  const ids = new Set(g.ex.revealed);
  for (const pl of g.players) { for (const id of [...pl.hand, ...pl.mainDeck]) ids.add(id); pl.runeDeck = []; }
  for (const o of Object.values(g.objects)) if (o.zone === 'facedown') ids.add(o.id);
  g.ex.revealed = [...ids];
  return g;
}

test('no hidden information: card keys give the same root result as object keys', async () => {
  let compared = 0;
  for (const g0 of [...samplePositions(5, 4), ...facedownPositions(1, 2)]) {
    const g = openPosition(g0);
    const p = g.pending!.player;
    assert.equal(resampledIds(g, p).size, 0);
    for (const kind of ['engine', 'factored'] as const) {
      for (const algorithm of ['gumbel', 'puct'] as const) {
        const run = async (edgeKeys: 'object' | 'card') => {
          const env: SearchEnv<any> = kind === 'engine' ? new EngineEnv() : new FactoredEnv();
          const mcts = new Mcts(env, new HashEvaluator(), { ...DEFAULT_SEARCH, algorithm, edgeKeys }, DEFAULT_CAPS);
          const s = env.root(g); const a = env.actor(s)!; const ch = env.choices(s, a);
          return ch.n < 2 ? null : mcts.search(s, a, ch, { sims: 32, noise: false, rng: makeRng(5) });
        };
        const [o, c] = [await run('object'), await run('card')];
        if (!o || !c) continue;
        compared++;
        assert.equal(c.choice, o.choice, `${kind}/${algorithm}`);
        assert.deepEqual(Array.from(c.visits), Array.from(o.visits), `${kind}/${algorithm}`);
        assert.deepEqual(Array.from(c.policy), Array.from(o.policy), `${kind}/${algorithm}`);
      }
    }
  }
  assert.ok(compared >= 12, `compared ${compared}`);
});

/** An env whose options matching `bad` always roll back. */
class RollbackEnv extends EngineEnv {
  constructor(private bad: (s: GameState, key: string) => boolean) { super(); }
  step(s: GameState, i: number, ch: Choices): GameState {
    if (this.bad(s, ch.keys[i])) throw new RollbackError(ch.keys[i]);
    return super.step(s, i, ch);
  }
}

test('card keys: rolled-back options stay masked at the root and below it', async () => {
  const g = samplePositions(5, 1)[0];
  const env0 = new EngineEnv(); const s0 = env0.root(g); const actor = env0.actor(s0)!; const ch0 = env0.choices(s0, actor);
  for (let k = 0; k < ch0.n - 1; k++) {
    const badKey = ch0.keys[k];
    // the root option `badKey` and every pass of the opponent roll back
    const env = new RollbackEnv((s, key) => key === badKey || (s.pending?.player !== actor && key.includes('"pass"')));
    const mcts = new Mcts(env, new UniformEvaluator(0, 0), { ...DEFAULT_SEARCH, edgeKeys: 'card' }, DEFAULT_CAPS);
    const r = await mcts.search(s0, actor, ch0, { sims: 24, noise: false, rng: makeRng(1) });
    assert.notEqual(ch0.keys[r.choice], badKey, 'rolled-back option chosen');
    assert.equal(r.policy[k], 0, 'rolled-back option kept policy mass');
  }
});

test('edgePriorFill false: card keys never run a prior-fill evaluation, stay deterministic, and meet flat priors as object keys do', async () => {
  let flat = 0, fills = 0;
  for (const g of hidden) {
    for (const kind of ['engine', 'factored'] as const) {
      const on = await probed(g, kind, { edgeKeys: 'card' }, 64);
      if (!on) continue;
      fills += on.probe.newOptionEvals;
      const off = (await probed(g, kind, { edgeKeys: 'card', edgePriorFill: false }, 64))!;
      assert.equal(off.probe.newOptionEvals, 0, 'prior-fill evaluation with edgePriorFill false');
      assert.ok(off.r.evals <= off.r.sims + 1, 'at most one evaluation per simulation (expansions) plus the root');
      flat += off.probe.flatPrior;
      for (const cards of off.probe.edgeCards.values()) assert.equal(cards.size, 1, 'card keys still one card per edge');
      assert.equal(off.probe.nodeMismatch, 0);
      const again = (await probed(g, kind, { edgeKeys: 'card', edgePriorFill: false }, 64))!;
      assert.deepEqual(Array.from(again.r.visits), Array.from(off.r.visits));
      assert.equal(again.r.choice, off.r.choice);
    }
  }
  assert.ok(fills > 0 && flat > 0, `prior-fill on: ${fills} fills; off: ${flat} flat-prior selections (the switch matters)`);
});
