// playGame backs out of a dead end inside one engine decision: the factored env picks targets / units one at a time, and a
// partial pick can leave only sets the engine rolls back (epyc-3, 2026-12-11: Bellows Breath with two Deflect units
// picked, neither "done" nor a third payable). Before: 'no legal options … (all rolled back)' ended the game.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { GameState, PlayerId } from '../../../src/engine/types.ts';
import { RollbackError, type Choices } from '../../../src/ai/selfplay/env.ts';
import { FactoredEnv, type FState } from '../../../src/ai/selfplay/factored-env.ts';
import { playGame, type Agent } from '../../../src/ai/selfplay/game.ts';
import { DEFAULT_CAPS } from '../../../src/ai/selfplay/config.ts';
import { loadDeckFile, type NamedDeck } from '../../../src/ai/selfplay/decks.ts';

const R = join(import.meta.dirname, '../../../decks/');
const decks: [NamedDeck, NamedDeck] = [loadDeckFile(R + 'home-vex.json'), loadDeckFile(R + 'home-rek-sai.json')];
const caps = { ...DEFAULT_CAPS, maxTurns: 18 };
const mulberry = (a: number) => () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };

/** Every standard move of two or more units is undone by the "engine". A dead end once two units are picked: the sets
 *  that contain them are all undone, so the only way on is to take back the second pick. */
class NoGroupMoves extends FactoredEnv {
  undone = 0;
  override step(s: FState, i: number, ch: Choices): FState {
    const n = super.step(s, i, ch);
    if (n.g !== s.g && s.path.length >= 2 && s.node?.choice.kind === 'moveUnits') { this.undone++; throw new RollbackError(ch.keys[i]); }
    return n;
  }
}

/** Random agent that records every choice, like a search agent records positions. */
function recorder(seed: number, greedyMoves = true) {
  const rng = mulberry(seed);
  const rec: { g: GameState; path: string[]; key: string }[] = [];
  let rewinds = 0, last = false;
  const agent: Agent<FState> = {
    name: 'recorder',
    async choose(env, s, _actor: PlayerId, ch) {
      let pick = Math.floor(rng() * ch.n);
      const c = s.node?.choice;
      if (greedyMoves && c?.kind === 'moveUnits' && s.path.length < 3) { const adds = ch.keys.map((k, i) => (k.endsWith(':done') ? -1 : i)).filter(i => i >= 0); if (adds.length) pick = adds[Math.floor(rng() * adds.length)]; }
      rec.push({ g: env.game(s), path: s.path, key: ch.keys[pick] }); last = true;
      return pick;
    },
    rolledBack() { if (last) { rec.pop(); last = false; } },
    mark: () => rec.length,
    rewind(m) { rewinds++; if (rec.length > m) rec.length = m; last = false; },
  };
  return { agent, rec, rewinds: () => rewinds };
}

test('a dead end inside a decision is backed out of, and the choices that led there are not recorded', async () => {
  let undone = 0, rewinds = 0;
  for (let seed = 1; seed <= 2; seed++) {
    const env = new NoGroupMoves({ maxFlatMoveUnits: 0 }, { hideRuneActions: true });
    const a = recorder(seed), b = recorder(seed + 100);
    const r = await playGame({ env, agents: [a.agent, b.agent], decks, seed, firstPlayer: 0, caps });
    assert.notEqual(r.status, 'error', r.error);
    undone += env.undone; rewinds += a.rewinds() + b.rewinds();
    // at most one recorded choice per point of a decision: nothing is left of an abandoned branch
    for (const { rec } of [a, b]) {
      const seen = new Set<string>(), ids = new Map<GameState, number>();
      for (const x of rec) {
        if (!ids.has(x.g)) ids.set(x.g, ids.size);
        const at = `${ids.get(x.g)}|${x.path.length}`;
        assert.ok(!seen.has(at), 'two recorded choices for the same point of a decision');
        seen.add(at);
      }
    }
  }
  assert.ok(undone > 0, 'some group move was undone');
  assert.ok(rewinds > 0, 'some dead end was backed out of');
});

test('without dead ends the game is untouched by the back-out (mark / rewind never called to rewind)', async () => {
  const run = async (withMark: boolean) => {
    const a = recorder(7, false), b = recorder(8, false);
    if (!withMark) for (const x of [a, b]) { delete x.agent.mark; delete x.agent.rewind; }
    const r = await playGame({ env: new FactoredEnv({}, { hideRuneActions: true }), agents: [a.agent, b.agent], decks, seed: 11, firstPlayer: 0, caps: { ...caps, maxTurns: 12 } });
    return { ...r, ms: 0, n: a.rec.length + b.rec.length, rew: withMark ? 0 : 0 };
  };
  assert.deepEqual(await run(true), await run(false));
});

/** Every choice made while a card is being played (the engine's inStep unit, the card pending on the chain) is undone. The dead end is then a whole play:
 *  the step that began it already changed the engine state (epyc-3, 2026-12-13: Void Assault whose only enemy target had
 *  Deflect, unpayable; both destinations for the friendly unit rolled back). Before: the game ended in an error. */
class NoPlaysInProgress extends FactoredEnv {
  undone = 0;
  override step(s: FState, i: number, ch: Choices): FState {
    if (s.g.pending?.inStep && s.g.ex.unit && s.g.chain.some(c => c.pending)) { this.undone++; throw new RollbackError(ch.keys[i]); }
    return super.step(s, i, ch);
  }
}

test('a dead end inside a play in progress is backed out of up to the choice that began the play', async () => {
  let undone = 0, rewinds = 0;
  for (let seed = 1; seed <= 2; seed++) {
    const env = new NoPlaysInProgress({}, { hideRuneActions: true });
    const a = recorder(seed, false), b = recorder(seed + 100, false);
    const r = await playGame({ env, agents: [a.agent, b.agent], decks, seed, firstPlayer: 0, caps: { ...caps, maxTurns: 12 } });
    assert.notEqual(r.status, 'error', r.error);
    undone += env.undone; rewinds += a.rewinds() + b.rewinds();
  }
  assert.ok(undone > 0, 'some play in progress was undone');
  assert.ok(rewinds > 0, 'some play was backed out of');
});
