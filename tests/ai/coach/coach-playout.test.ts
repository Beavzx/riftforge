// "Was it winnable": the net plays a seat on from a recorded deal (tools/coach-playout.ts, and playGame's `start`).
// The network is the in-process stand-in; every game is generated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { applyAction, chooseAction, createGame, getLegalActions } from '../../../src/engine/index.ts';
import type { Action, GameSetup, GameState, PlayerId } from '../../../src/engine/types.ts';
import { clone } from '../../../src/engine/util.ts';
import { HashEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { DEFAULT_CAPS } from '../../../src/ai/selfplay/config.ts';
import { loadDeckFile, type NamedDeck } from '../../../src/ai/selfplay/decks.ts';
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import { EngineBotAgent, playGame } from '../../../src/ai/selfplay/game.ts';
import { TRAINING_FILTERS } from '../../../src/ai/selfplay/nn-evaluator.ts';
import { openingOf, playOut, shortLabel } from '../../../tools/coach-playout.ts';
import { RecordingEnv } from '../../../tools/net-game.ts';
import { withKnownTracking } from '../../../tools/review.ts';
import { cardDb, ROOT } from '../../../tools/sim-lib.ts';

const DECKS = ['home-vex', 'home-azir'].map(n => loadDeckFile(join(ROOT, 'decks', `${n}.json`))) as [NamedDeck, NamedDeck];
const PLAYERS = DECKS.map(d => ({ name: d.name, deck: d.deck }));
const CAPS = { ...DEFAULT_CAPS, maxTurns: 6 };   // the stand-in net plays at random: the turn cap ends the game
const snapshot = (g: GameState) => JSON.stringify(clone({ ...g, cards: undefined, ex: { ...g.ex, unit: null } }));

/** A game with chosen battlefields and a first-player choice, bots in both seats, up to the first mulligan: the deal. */
function deal(seed: number): { start: GameState; setup: Action[] } {
  let g = withKnownTracking(createGame({ seed, cardDb: cardDb(), battlefieldSelection: 'choose', enforceBanlist: false, players: PLAYERS } as GameSetup));
  const setup: Action[] = [];
  while (g.pending!.kind !== 'mulligan') { const a = chooseAction(g, g.pending!.player)!; setup.push(a); g = applyAction(g, a).state; }
  return { start: g, setup };
}

test('playGame start: the game is played on from the state given, which is not changed', async () => {
  const { start } = deal(3);
  const before = snapshot(start);
  const env = new RecordingEnv({}, TRAINING_FILTERS);
  const bot = new EngineBotAgent('bot', (g: GameState, p) => chooseAction(g, p));
  const r = await playGame({ env, agents: [bot, bot], decks: DECKS, seed: 3, firstPlayer: 0, caps: { ...DEFAULT_CAPS, maxTurns: 40 }, start });
  assert.equal(r.status, 'ok', r.error ?? '');
  assert.equal(snapshot(start), before, 'the start state was changed');
  // the actions it applied replay from that state to the result it reports
  let g = start;
  for (const a of env.actions) g = applyAction(g, a).state;
  assert.deepEqual([g.winner, g.turn, g.players.map(p => p.points)], [r.winner, r.turns, r.points]);
  // the battlefields the players chose are the ones of the game played on
  assert.deepEqual(g.battlefields.map(b => b.objId), start.battlefields.map(b => b.objId));
  // without `start` playGame deals its own game (random battlefields), as always
  const own = await playGame({ env: new FactoredEnv({}, TRAINING_FILTERS), agents: [bot, bot], decks: DECKS, seed: 3, firstPlayer: 0, caps: { ...DEFAULT_CAPS, maxTurns: 40 } });
  assert.equal(own.status, 'ok');
  assert.deepEqual(own.repro, { seed: 3, decks: ['home-vex', 'home-azir'], firstPlayer: 0 });
});

test('play-out: the net plays both seats from the deal; the opening is read off the game; seeds give different games', async () => {
  const { start } = deal(3);
  const before = snapshot(start);
  const hand = start.players[1].hand.map(id => start.cards[start.objects[id].cardId].name);
  const run = (seed: number) => playOut({ start, ev: new HashEvaluator(), seat: 1, sims: 6, oppSims: 4, seed, players: PLAYERS, caps: CAPS });
  const a = await run(11), b = await run(12), again = await run(11);
  assert.equal(snapshot(start), before);
  for (const g of [a, b]) {
    assert.notEqual(g.status, 'error', g.error ?? '');
    assert.ok(g.actions > 10 && g.decisions > 5, `${g.actions} actions, ${g.decisions} decisions`);
    assert.ok(g.turns >= 1 && g.points.length === 2);
    // the mulligan is the reviewed seat's own, from the hand it was really dealt
    assert.ok(g.opening.mulligan, 'no mulligan in the opening');
    const m = /^put back (.+)$/.exec(g.opening.mulligan!);
    if (m) for (const name of m[1].split(' and ')) assert.ok(hand.includes(name), `${name} was not in the opening hand (${hand.join(', ')})`);
    else assert.equal(g.opening.mulligan, 'kept the opening hand');
    // its own turns only, in order, at most three
    assert.ok(g.opening.turns.length >= 1 && g.opening.turns.length <= 3);
    assert.deepEqual(g.opening.turns.map(t => t.turn), g.opening.turns.map(t => t.turn).sort((x, y) => x - y));
    const first = (start.firstPlayer ?? 0) as PlayerId;
    for (const t of g.opening.turns) assert.equal(t.turn % 2, first === 1 ? 1 : 0, `turn ${t.turn} is not one of seat 1's turns (seat ${first} goes first)`);
  }
  const { ms: _a, ...ra } = a, { ms: _g, ...rg } = again;
  void _a; void _g;
  assert.deepEqual(rg, ra, 'the same seed must give the same game');
  assert.notDeepEqual([b.actions, b.opening], [a.actions, a.opening], 'two seeds gave the same game');
});

test('play-out: a game that cannot go on is reported, not thrown', async () => {
  const { start } = deal(3);
  // an evaluator that fails: playGame returns an error result
  const bad = { count: 0, async evaluate(): Promise<never> { throw new Error('no network'); } };
  const g = await playOut({ start, ev: bad, seat: 0, sims: 4, seed: 1, players: PLAYERS, caps: CAPS });
  assert.equal(g.status, 'error');
  assert.match(g.error ?? '', /no network/);
});

test('opening: a seat\'s own first turns, by card name; a play that was taken back is not a move', () => {
  const { start } = deal(5);
  // bots play on; seat 0 starts one play and takes it back
  let g = start;
  const actions: Action[] = [];
  let cancelled: string | null = null;
  while (g.winner === null && g.turn <= 8) {
    const p = g.pending!.player;
    if (p === 0 && !cancelled && !g.pending!.inStep && g.activePlayer === 0 && g.turn >= 1) {
      for (const a of getLegalActions(g, 0)) {
        if (a.type !== 'playCard') continue;
        const r = applyAction(g, a);
        if (r.events[0]?.type === 'rollback' || !r.state.pending?.inStep || r.state.pending.player !== 0) continue;
        const back = getLegalActions(r.state, 0).find(x => x.type === 'cancel');
        if (!back) continue;
        cancelled = shortLabel(g, a);
        actions.push(a, back);
        g = applyAction(r.state, back).state;
        break;
      }
    }
    const a = chooseAction(g, p)!;
    actions.push(a);
    g = applyAction(g, a).state;
  }
  assert.ok(cancelled, 'no play that could be cancelled came up');
  for (const seat of [0, 1] as PlayerId[]) {
    const o = openingOf(start, actions, seat, 3);
    assert.ok(o.mulligan === 'kept the opening hand' || /^put back /.test(o.mulligan ?? ''), String(o.mulligan));
    assert.ok(o.turns.length >= 2);
    // what it lists is what the seat did: recount from the actions
    let s = start;
    const want = new Map<number, string[]>();
    for (let i = 0; i < actions.length; i++) {
      const a = actions[i], d = s.pending!;
      const r = applyAction(s, a);
      const undone = actions[i + 1]?.type === 'cancel' && actions[i + 1].player === a.player && !d.inStep;
      if (a.player === seat && s.activePlayer === seat && !d.inStep && s.turn > 0) {
        if (!want.has(s.turn)) want.set(s.turn, []);
        const lbl = shortLabel(s, a);
        if (lbl && !undone && r.events[0]?.type !== 'rollback') want.get(s.turn)!.push(lbl);
      }
      s = r.state;
    }
    const turns = [...want.keys()].sort((x, y) => x - y).slice(0, 3);
    assert.deepEqual(o.turns, turns.map(t => ({ turn: t, moves: want.get(t)! })));
    for (const t of o.turns) for (const m of t.moves) assert.ok(!/\bo\d+\b/.test(m), `an object id in "${m}"`);
  }
  // exactly one play was started and taken back, and the recount above left it out
  assert.equal(actions.filter((a, i) => a.type === 'playCard' && a.player === 0 && actions[i + 1]?.type === 'cancel').length, 1);
});
