// harness.botRollbackFix (src/ai/selfplay/game.ts): an engine bot whose whole action rolls back must be told, not have an
// arbitrary option masked for it (pipeline audit 2026-11-30: Vex with an unpayable Baron Nashor).
// The reference is the plain engine loop (as tools/sim-lib.ts plays): ask the bot, apply its action, continue from the
// returned state, rolled back or not. With the fix on, the harness must play exactly that game.
// Engine audit 2026-12: the listed-but-unpayable plays these tests met in real games (Baron Nashor at Hunters' Circle, spells
// whose second target's Deflect can't be paid) are no longer listed, so the rollback is now made on purpose: once per game the
// bot sends its play with a payment plan that pays nothing, which the engine undoes as it undoes any action it can't complete.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { applyAction, chooseAction, createGame } from '../../../src/engine/index.ts';
import type { GameState, PlayerId } from '../../../src/engine/types.ts';
import { cardDb } from '../../../tools/sim-lib.ts';
import { EngineEnv, type SearchEnv } from '../../../src/ai/selfplay/env.ts';
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import { EngineBotAgent, playGame, type RollbackNote } from '../../../src/ai/selfplay/game.ts';
import { DEFAULT_CAPS } from '../../../src/ai/selfplay/config.ts';
import { loadDeckFile, type NamedDeck } from '../../../src/ai/selfplay/decks.ts';

const R = join(import.meta.dirname, '../../../decks/');
const deck = (n: string) => loadDeckFile(R + n + '.json');
const caps = { ...DEFAULT_CAPS, maxTurns: 40 };

const BAD_TURN = 7;
/** The rules bot, except that the first card it plays in a main phase of turn BAD_TURN is first sent with a payment plan that
 *  pays nothing ("invalid payment": the engine undoes it). A pure function of the state: once the engine has reported the undone
 *  action (`ex.memo.__rolledBack`), or a card has been played this turn, it answers as the rules bot does. */
function botOneBadPlan(g: GameState, p: PlayerId) {
  const a = chooseAction(g, p)!;
  const told = ((g.ex.memo?.__rolledBack as string[] | undefined) ?? []).length > 0;
  if (a.type === 'playCard' && !a.payment && g.turn === BAD_TURN && g.pending?.kind === 'mainAction' && !g.pending.inStep && !told && !g.ex.counts[`played:${p}`]) {
    return { ...a, payment: { exhaust: [], recycle: [] } };
  }
  return a;
}

/** The plain engine loop with that bot on both seats, under playGame's caps. */
function native(decks: [NamedDeck, NamedDeck], seed: number, firstPlayer: PlayerId) {
  let g: GameState = createGame({ seed, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer, enforceBanlist: false,
    players: [{ name: decks[0].name, deck: decks[0].deck }, { name: decks[1].name, deck: decks[1].deck }] });
  let rollbacks = 0;
  while (g.winner === null && g.turn <= caps.maxTurns && g.actionCount < caps.maxActions) {
    const r = applyAction(g, botOneBadPlan(g, g.pending!.player));
    if (r.events[0]?.type === 'rollback') rollbacks++;
    g = r.state;
  }
  return { g, rollbacks };
}

async function harness(env: SearchEnv<any>, decks: [NamedDeck, NamedDeck], seed: number, firstPlayer: PlayerId, botRollbackFix?: boolean) {
  const bot = new EngineBotAgent('bot', botOneBadPlan);
  let last: GameState | null = null;
  const r = await playGame({ env, agents: [bot, bot], decks, seed, firstPlayer, caps, botRollbackFix,
    observer: { step: (_b, a) => { last = a; } } });
  return { r, last: last! };
}

const CASES: { name: string; env: () => SearchEnv<any>; decks: [string, string]; seed: number; fp: PlayerId }[] = [
  // epyc-2's env and filters
  { name: 'factored + hideRuneActions', env: () => new FactoredEnv({}, { hideRuneActions: true }), decks: ['home-vex', 'home-rek-sai'], seed: 70, fp: 0 },
  // the raw engine env
  { name: 'engine env', env: () => new EngineEnv(), decks: ['home-azir', 'home-vex'], seed: 1, fp: 1 },
];

for (const c of CASES) {
  test(`botRollbackFix on: the harness plays the plain engine loop's game (${c.name}, seed ${c.seed})`, async () => {
    const decks: [NamedDeck, NamedDeck] = [deck(c.decks[0]), deck(c.decks[1])];
    const ref = native(decks, c.seed, c.fp);
    assert.ok(ref.rollbacks > 0, 'the reference game has a bot rollback');
    const on = await harness(c.env(), decks, c.seed, c.fp, true);
    assert.notEqual(on.r.status, 'error', on.r.error ?? '');
    assert.equal(on.r.rollbacks, ref.rollbacks, 'each rollback happens once, as in the plain loop');
    assert.equal(on.r.winner, ref.g.winner); assert.equal(on.r.turns, ref.g.turn); assert.equal(on.r.actions, ref.g.actionCount);
    assert.deepEqual(on.r.points, ref.g.players.map(p => p.points));
    assert.deepEqual(on.last.log.map(l => l.text), ref.g.log.map(l => l.text), 'move for move the same game');
    // off (the default): the bot is not told, repeats the undone action, and the harness masks options for it
    const off = await harness(c.env(), decks, c.seed, c.fp);
    assert.ok(off.r.rollbacks! > ref.rollbacks, `the old loop repeats undone actions (${off.r.rollbacks} vs ${ref.rollbacks})`);
    assert.notDeepEqual(off.last.log.map(l => l.text), ref.g.log.map(l => l.text));
  });
}

test('botRollbackFix: a bot that keeps repeating an undone action gets endTurn/pass from the harness, not a loop', async () => {
  // a "bot" that always answers with the same undone action at that decision (the play with the plan that pays nothing)
  const decks: [NamedDeck, NamedDeck] = [deck('home-vex'), deck('home-rek-sai')];
  const ref = native(decks, 70, 0);
  assert.ok(ref.rollbacks > 0);
  let stubborn: string | null = null, stubTurn = -1, asked = 0;
  const bot = new EngineBotAgent('bot', (g: GameState, p) => {
    const a = botOneBadPlan(g, p);
    if (stubborn === null && a.type === 'playCard' && a.payment) { stubborn = JSON.stringify(a); stubTurn = g.turn; }
    // same turn, same decision kind: the stored action still validates and still rolls back
    if (stubborn && g.turn === stubTurn && g.pending?.kind === 'mainAction' && !g.pending.inStep) { asked++; return JSON.parse(stubborn); }
    return a;
  });
  const r = await playGame({ env: new FactoredEnv({}, { hideRuneActions: true }), agents: [bot, bot], decks, seed: 70, firstPlayer: 0, caps, botRollbackFix: true });
  assert.ok(stubborn, 'the scenario reached the undone play');
  assert.notEqual(r.status, 'error', r.error ?? '');
  // the decision: one rollback reported to the bot, the repeat rolls back too, then the harness plays endTurn for it
  assert.equal(asked, 2);
  assert.equal(r.rollbacks, 2);
});

// The rollback log (playGame onRollback; the worker writes it to workers/wNNN-rollbacks.jsonl): one note per undone pick
// with the card, the decision and the engine's reason, and the game is the same game with or without it.
test('onRollback: every undone pick is reported with its card and the engine\'s reason, and the game does not change', async () => {
  const decks = [deck('home-vex'), deck('home-rek-sai')] as [NamedDeck, NamedDeck];
  const run = async (log?: RollbackNote[]) => {
    const bot = new EngineBotAgent('bot', botOneBadPlan);
    return playGame({ env: new FactoredEnv({}, { hideRuneActions: true }), agents: [bot, bot], decks, seed: 70, firstPlayer: 0, caps, botRollbackFix: true,
      ...(log ? { onRollback: (n: RollbackNote) => { log.push(n); } } : {}) });
  };
  const notes: RollbackNote[] = [];
  const { ms: _a, ...withLog } = await run(notes);
  const { ms: _b, ...plain } = await run();
  assert.deepEqual(withLog, plain, 'the same result, field for field');
  assert.ok((plain.rollbacks ?? 0) > 0, 'the fixture makes an undone action');
  assert.equal(notes.length, plain.rollbacks, 'one note per counted rollback');
  const n = notes[0];
  assert.equal(n.turn, BAD_TURN);
  assert.equal(n.kind, 'mainAction');
  assert.equal(n.deck, decks[n.actor as 0 | 1].name);
  assert.ok(n.card && n.card.length > 1, 'the card played, by name');
  assert.match(n.key ?? '', /"type":"playCard"/);
  assert.ok(n.reason && n.reason.length > 3, `the engine's reason (${n.reason})`);
});
