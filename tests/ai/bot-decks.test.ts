// BOT-DECKS: a vs-bot game with the default bot's deck ("Random tournament deck") gives the Normal bot a deck whose legend
// has an AI plan, and the game runs to the end through LocalSession (human seat driven by the rules bot's suggestions).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildDb } from '../../src/ui/cards.ts';
import { tournamentDecks, starterDecks, pickBotDeck, RANDOM_TOURNAMENT } from '../../src/ui/decks.ts';
import { aiPlanFor, validateDeck } from '../../src/ui/engine.ts';
import { LocalSession } from '../../src/net/session.ts';
import { planFor } from '../../src/ai/plans/index.ts';
import { checkInvariants } from '../fixtures/invariants.ts';

const db = buildDb(JSON.parse(readFileSync(new URL('../../data/cards.json', import.meta.url), 'utf8')));

test('vs bot, "Random tournament deck": the bot plays a planned legend and the game finishes', { timeout: 300_000 }, async () => {
  const decks = [...starterDecks(db, 39), ...tournamentDecks()].filter(d => validateDeck(d.deck, db.byId).ok);
  let x = 0x2f6e2b1; const rnd = () => ((x = (x * 1103515245 + 12345) >>> 0) / 2 ** 32);
  const me = decks[0]; const bot = pickBotDeck(RANDOM_TOURNAMENT, decks, d => !!aiPlanFor(d.deck, db.byId), rnd)!;
  assert.ok(bot.tournament, bot.name);
  const s = new LocalSession({ seed: 11, cardDb: db.byId, battlefieldSelection: 'random', players: [{ name: 'Me', deck: me.deck }, { name: 'Forge Bot', deck: bot.deck }] },
    'bot', { botDelay: 0, ai: ['rules', 'search'], aiSeed: 11, printings: [me.printings, bot.printings] });
  const plan = planFor(s.state, 1);
  assert.ok(plan, `the bot's legend (${bot.name}) has an AI plan`);
  assert.equal(plan!.id, aiPlanFor(bot.deck, db.byId), 'the UI lookup agrees with the in-game lookup');
  assert.equal(planFor(s.state, 0), null, 'the starter deck has none');
  const t0 = Date.now(); let inv: string[] = []; let acting = false;
  await new Promise<void>(res => {
    const iv = setInterval(() => {
      if (!inv.length) inv = checkInvariants(s.state);
      if (s.state.winner !== null || Date.now() - t0 > 240_000) { clearInterval(iv); res(); return; }
      const v = s.view();
      if (!acting && v?.pending?.player === 0) { const a = s.suggest(); if (a) { acting = true; void s.act(a).finally(() => { acting = false; }); } }
    }, 5);
  });
  s.close();
  console.log(`bot deck ${bot.name} (plan ${plan!.id}): winner ${s.state.winner} turn ${s.state.turn} in ${(Date.now() - t0) / 1000}s; AI ${s.ai?.timings.length} decisions, fallbacks ${s.aiFallbacks}`);
  assert.notEqual(s.state.winner, null, 'the game finished');
  assert.deepEqual(s.errors, []);
  assert.deepEqual(inv, []);
  assert.equal(s.aiFallbacks, 0);
});
