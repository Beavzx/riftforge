// playGame captureErrorState (worker: errors/wNNN-state-<t>.json): a stuck game's engine state is attached for diagnosis;
// it only reads, so the game is unchanged, and the state survives JSON (the engine continues identically from it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { applyAction, chooseAction, getLegalActions } from '../../../src/engine/index.ts';
import type { GameState, PlayerId } from '../../../src/engine/types.ts';
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import { EngineBotAgent, playGame } from '../../../src/ai/selfplay/game.ts';
import { DEFAULT_CAPS } from '../../../src/ai/selfplay/config.ts';
import { loadDeckFile, type NamedDeck } from '../../../src/ai/selfplay/decks.ts';

const R = join(import.meta.dirname, '../../../decks/');
const decks: [NamedDeck, NamedDeck] = [loadDeckFile(R + 'home-vex.json'), loadDeckFile(R + 'home-rek-sai.json')];
const caps = { ...DEFAULT_CAPS, maxTurns: 40 };

/** A FactoredEnv that offers no option at its `stuckAt`-th decision: the "all rolled back" path. */
class StuckEnv extends FactoredEnv {
  calls = 0;
  constructor(private stuckAt: number) { super({}, { hideRuneActions: true }); }
  override choices(s: any, actor: PlayerId, opts: { forceEndTurn?: boolean } = {}) {
    const ch = super.choices(s, actor, opts);
    return ++this.calls === this.stuckAt ? { ...ch, n: 0 } : ch;
  }
}

async function run(stuckAt: number, captureErrorState?: boolean) {
  const bot = new EngineBotAgent('bot', (g: GameState, p) => chooseAction(g, p));
  return playGame({ env: new StuckEnv(stuckAt), agents: [bot, bot], decks, seed: 77, firstPlayer: 0, caps, ...(captureErrorState !== undefined ? { captureErrorState } : {}) });
}

test('a stuck game carries its engine state only with captureErrorState; the result is otherwise the same', async () => {
  const on = await run(60, true), off = await run(60, false), dflt = await run(60);
  for (const r of [on, off, dflt]) { assert.equal(r.status, 'error'); assert.match(r.error!, /all rolled back/); }
  assert.ok(on.errorState && on.errorState.pending, 'the stuck state, with its pending decision');
  assert.equal(off.errorState, undefined); assert.equal(dflt.errorState, undefined);
  const strip = ({ errorState: _e, ms: _m, ...rest }: any) => rest;
  assert.deepEqual(strip(on), strip(off));
  assert.equal(on.errorState!.actionCount, on.actions); assert.equal(on.errorState!.turn, on.turns);
  // JSON round trip: the same legal actions, and the engine continues identically from the copy
  const g = on.errorState!, c: GameState = JSON.parse(JSON.stringify(g)), p = g.pending!.player;
  assert.deepEqual(getLegalActions(c, p), getLegalActions(g, p));
  const a = chooseAction(g, p)!;
  assert.deepEqual(JSON.parse(JSON.stringify(applyAction(c, a).state)), JSON.parse(JSON.stringify(applyAction(g, a).state)));
});

test('a game that ends normally never carries a state', async () => {
  const r = await run(1e9, true);
  assert.notEqual(r.status, 'error'); assert.equal(r.errorState, undefined);
});
