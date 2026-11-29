// tools/gen-bot-games.ts: bot games recorded as training positions (supervised start, docs/ai/supervised-start.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { RecordingBotAgent, makeBot } from '../../../tools/gen-bot-games.ts';
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import { assignOutcome, playGame } from '../../../src/ai/selfplay/game.ts';
import { DEFAULT_CAPS } from '../../../src/ai/selfplay/config.ts';
import { loadDeckFile } from '../../../src/ai/selfplay/decks.ts';

const D = join(import.meta.dirname, '../../../data/meta-decks/');
const decks = [loadDeckFile(D + '01-azir.json'), loadDeckFile(D + '02-vex.json')] as [ReturnType<typeof loadDeckFile>, ReturnType<typeof loadDeckFile>];

test('bot vs bot through the filtered env: most decisions recorded, one-hot targets, z from each actor\'s side', async () => {
  const env = new FactoredEnv({}, { hideRuneActions: true });
  const agents = [new RecordingBotAgent('bot', makeBot('bot', 1)), new RecordingBotAgent('bot', makeBot('bot', 2))] as [RecordingBotAgent, RecordingBotAgent];
  const r = await playGame({ env, agents, decks, seed: 5, firstPlayer: 0, caps: DEFAULT_CAPS });
  assert.equal(r.status, 'ok', r.error ?? '');
  const matched = agents[0].matched + agents[1].matched, unmatched = agents[0].unmatched + agents[1].unmatched;
  assert.ok(matched > 20 && matched / (matched + unmatched) > 0.9, `matched ${matched}, unmatched ${unmatched}`);
  const pos = assignOutcome([...agents[0].positions, ...agents[1].positions], r, 0, 0.2);
  assert.equal(pos.length, matched);
  for (const p of pos) {
    assert.equal(p.policy.length, p.acts.n);
    assert.equal(p.policy.reduce((a, b) => a + b, 0), 1);
    assert.equal(p.z, p.actor === r.winner ? 1 : -1);
  }
  assert.ok(pos.some(p => p.actor === 0) && pos.some(p => p.actor === 1));
});
