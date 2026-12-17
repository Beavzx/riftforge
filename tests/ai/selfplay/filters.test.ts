// Self-play move filters (docs/ai/selfplay-action-filters.md): hideRuneActions / autoPassOwnChain in FactoredEnv.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { FactoredEnv, isRuneAction, type FState } from '../../../src/ai/selfplay/factored-env.ts';
import type { Choices, SearchEnv } from '../../../src/ai/selfplay/env.ts';
import { UniformEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { playGame, SearchAgent, type Agent } from '../../../src/ai/selfplay/game.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { filterWarnings, loadDeckFile, RUNE_SENSITIVE_CARDS } from '../../../src/ai/selfplay/decks.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import type { PlayerId } from '../../../src/engine/types.ts';

const D = join(import.meta.dirname, '../../../data/meta-decks/');
const decks = [loadDeckFile(D + '01-azir.json'), loadDeckFile(D + '02-vex.json')] as [ReturnType<typeof loadDeckFile>, ReturnType<typeof loadDeckFile>];
const fast = { ...DEFAULT_SEARCH, fullSims: 4, fastSims: 2, fullProb: 0.5, maxConsidered: 4 };

/** Wraps an agent and records what every decision offered (also the forced ones the game loop skips). */
class Spy implements Agent<FState> {
  name = 'spy'; offered: Choices[] = []; states: FState[] = [];
  constructor(private inner: Agent<FState>) {}
  async choose(env: SearchEnv<FState>, s: FState, actor: PlayerId, ch: Choices, mv: number) {
    this.offered.push(ch); this.states.push(s); return this.inner.choose(env, s, actor, ch, mv);
  }
  rolledBack() { this.inner.rolledBack?.(); }
}

async function play(env: FactoredEnv, seed: number) {
  const rng = makeRng(seed);
  const spy = new Spy(new SearchAgent('nn', env, new UniformEvaluator(), fast, DEFAULT_CAPS, { record: true, noise: true, rng }));
  const r = await playGame({ env, agents: [spy, spy], decks, seed, firstPlayer: 0, caps: DEFAULT_CAPS });
  return { r, spy };
}

test('unfiltered factored env offers bare rune actions (the trap the filter removes)', async () => {
  const { r, spy } = await play(new FactoredEnv(), 31);
  assert.notEqual(r.status, 'error', r.error ?? '');
  assert.ok(spy.offered.some(ch => ch.actions?.some(isRuneAction) || ch.keys.some(k => k.includes('"abilityIndex":95'))));
});

test('hideRuneActions: no decision offers a bare rune ability, games still complete and runes still get spent', async () => {
  for (const seed of [31, 32, 33]) {
    const env = new FactoredEnv({}, { hideRuneActions: true });
    const { r, spy } = await play(env, seed);
    assert.notEqual(r.status, 'error', r.error ?? '');
    for (const ch of spy.offered) {
      assert.ok(ch.n >= 1);
      assert.ok(!ch.keys.some(k => /"abilityIndex":95[01]\b/.test(k)), 'a bare rune ability was offered');
    }
    assert.ok(r.turns >= 3, `game too short: ${r.turns}`);
    assert.ok(r.points.some(p => p > 0), 'nobody scored: cards are not being paid for');
  }
});

test('hideRuneActions never empties a choice: a decision whose only options are rune abilities keeps them', () => {
  const env = new FactoredEnv({}, { hideRuneActions: true });
  const opts = [{ id: 'a', action: { type: 'activate', player: 0, obj: 1, abilityIndex: 950 } }, { id: 'b', action: { type: 'activate', player: 0, obj: 2, abilityIndex: 951 } }];
  const node = { choice: { player: 0, kind: 'pass', step: 'x', options: opts }, pick: () => null } as any;
  const s = { g: { winner: null, pending: { player: 0, kind: 'chainResponse' }, chain: [] }, node, path: [] } as any;
  assert.equal(env.choices(s, 0).n, 2);
});

test('autoPassOwnChain: with your own item on top of the chain only pass is offered', () => {
  const env = new FactoredEnv({}, { autoPassOwnChain: true });
  const opts = [{ id: 'p', action: { type: 'pass', player: 0 } }, { id: 'r', action: { type: 'playCard', player: 0, obj: 9 } }];
  const node = { choice: { player: 0, kind: 'x', step: 'x', options: opts }, pick: () => null } as any;
  const own = { g: { winner: null, pending: { player: 0, kind: 'chainResponse' }, chain: [{ controller: 0 }] }, node, path: [] } as any;
  const theirs = { ...own, g: { ...own.g, chain: [{ controller: 1 }] } };
  assert.equal(env.choices(own, 0).n, 1);
  assert.equal(env.choices(theirs, 0).n, 2);
});

test('filterWarnings flags rune-sensitive cards only while hideRuneActions is on', () => {
  const id = Object.keys(RUNE_SENSITIVE_CARDS)[0];
  const d = { name: 'x', deck: { ...decks[0].deck, main: [...decks[0].deck.main, id] } };
  assert.equal(filterWarnings([d], { hideRuneActions: true }).length, 1);
  assert.equal(filterWarnings([d], { hideRuneActions: false }).length, 0);
  assert.equal(filterWarnings(decks, { hideRuneActions: true }).length, 0);
});

test('search.fastNoise false: fast (unrecorded) searches run without noise, full ones keep it', async () => {
  const { SearchAgent } = await import('../../../src/ai/selfplay/game.ts');
  const seen: { sims: number; noise: boolean }[] = [];
  for (const fastNoise of [undefined, false]) {
    const env = new FactoredEnv();
    const agent = new SearchAgent('nn', env, new UniformEvaluator(), { ...fast, fullSims: 9, fastSims: 3, fullProb: 0.5, fastNoise }, DEFAULT_CAPS, { record: true, noise: true, rng: makeRng(3) });
    (agent.mcts as any).search = async (_s: unknown, _a: unknown, _c: unknown, o: { sims: number; noise: boolean }) => { seen.push({ sims: o.sims, noise: o.noise }); return { choice: 0, policy: new Float32Array(1), value: 0, sims: 0, obs: null, acts: null }; };
    // a minimal state: recorded positions read turn / actionCount / points from it (shard v2 trailer, epyc-3 WP4)
    const st = { g: { turn: 1, actionCount: 0, players: [{ points: 0 }, { points: 0 }] }, node: null, path: [] } as any;
    for (let i = 0; i < 40; i++) await agent.choose(env, st, 0, { n: 2, keys: ['a', 'b'], encode: () => null as any }, i);
  }
  const before = seen.slice(0, 40), after = seen.slice(40);
  assert.ok(before.every(x => x.noise), 'default: noise on every move');
  assert.ok(after.filter(x => x.sims === 3).every(x => !x.noise) && after.filter(x => x.sims === 3).length > 5);
  assert.ok(after.filter(x => x.sims === 9).every(x => x.noise) && after.filter(x => x.sims === 9).length > 5);
});
