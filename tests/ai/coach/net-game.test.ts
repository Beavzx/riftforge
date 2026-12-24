// tools/net-game.ts: a game with the net in a seat, saved as a record tools/review.ts reads. The network here is the
// in-process stand-in (no inference server). Also: the environment tools/coach-server.ts gives its server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createGame, applyAction, getLegalActions } from '../../../src/engine/index.ts';
import type { GameSetup } from '../../../src/engine/types.ts';
import { UniformEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { DEFAULT_CAPS } from '../../../src/ai/selfplay/config.ts';
import { loadDeckFile, type NamedDeck } from '../../../src/ai/selfplay/decks.ts';
import { isRuneAction } from '../../../src/ai/selfplay/factored-env.ts';
import { RECORD_FORMAT } from '../../../src/net/record.ts';
import { playNetGame, RecordingEnv } from '../../../tools/net-game.ts';
import { TRAINING_FILTERS } from '../../../src/ai/selfplay/nn-evaluator.ts';
import { defaultCpuThreads, serverEnv } from '../../../tools/coach-server.ts';
import { normalizeRecord, review } from '../../../tools/review.ts';
import { cardDb, ROOT } from '../../../tools/sim-lib.ts';

const DECKS = ['decks/home-vex.json', 'decks/home-azir.json'].map(f => loadDeckFile(join(ROOT, f))) as [NamedDeck, NamedDeck];
// a short game: the stand-in net plays at random, so the turn cap ends it
const CAPS = { ...DEFAULT_CAPS, maxTurns: 6 };

test('net-game: the record holds every engine action of the game and replays to the same result', async () => {
  const ev = new UniformEvaluator(0, 1);
  const { record, result } = await playNetGame({ ev, seats: ['net:4', 'bot'], decks: DECKS, seed: 5, firstPlayer: 1, caps: CAPS });
  assert.equal(record.format, RECORD_FORMAT);
  assert.equal(record.setup.firstPlayer, 1);
  assert.deepEqual(record.names, ['net:4 (home-vex)', 'bot (home-azir)']);
  assert.ok(ev.count > 0, 'the net seat never asked the evaluator');
  assert.ok(record.actions.length > 20, `${record.actions.length} actions`);
  assert.ok(record.actions.some(a => a.player === 0) && record.actions.some(a => a.player === 1), 'one seat has no actions');
  // the net plays the training env: the bare rune abilities are hidden from it
  assert.ok(!record.actions.some(a => a.player === 0 && isRuneAction(a)), 'the net seat used a bare rune ability');
  // replay from the setup alone
  let g = createGame({ ...record.setup, cardDb: cardDb() } as GameSetup);
  for (const a of record.actions) {
    const r = applyAction(g, a);
    assert.notEqual(r.events[0]?.type, 'rollback');
    g = r.state;
  }
  assert.equal(g.actionCount, result.actions);
  assert.deepEqual(record.result, { winner: g.winner, turn: g.turn, points: g.players.map(p => p.points) });
  assert.deepEqual(record.result, { winner: result.winner, turn: result.turns, points: result.points });
  // same seed, same game
  const again = await playNetGame({ ev: new UniformEvaluator(0, 1), seats: ['net:4', 'bot'], decks: DECKS, seed: 5, firstPlayer: 1, caps: CAPS });
  assert.deepEqual(again.record.actions, record.actions);
  // the review tool reads it
  const rec = normalizeRecord(JSON.parse(JSON.stringify(record)));
  const r = review({ ...rec, actions: rec.actions.slice(0, 40) }, 0, 'low', 2);
  assert.ok(r.stats.analysed > 0);
  assert.deepEqual(r.game.names, record.names);
});

test('net-game: the recorded actions are the path to the state the game is in, also after playGame goes back to an earlier state', () => {
  const env = new RecordingEnv({}, TRAINING_FILTERS);
  const g0 = createGame({ seed: 3, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: 0, enforceBanlist: false,
    players: DECKS.map(d => ({ name: d.name, deck: d.deck })) } as GameSetup);
  const first = (g: typeof g0) => getLegalActions(g, g.pending!.player).filter(a => a.type !== 'concede' && a.type !== 'cancel');
  const s0 = env.root(g0);
  const a1 = first(s0.g)[0];
  const s1 = env.applyAction(s0, a1);
  const [a2, a3] = [first(s1.g)[0], first(s1.g).at(-1)!];
  const s2 = env.applyAction(s1, a2);
  const a4 = first(s2.g)[0];
  env.applyAction(s2, a4);
  assert.deepEqual(env.actions, [a1, a2, a4]);
  // back to s1 (playGame does this when a play it began has no legal way to finish): what followed s1 is gone
  const s3 = env.applyAction(s1, a3);
  assert.deepEqual(env.actions, [a1, a3]);
  env.applyAction(s3, first(s3.g)[0]);
  assert.equal(env.actions.length, 3);
  // and the list replays to that state
  let g = g0;
  for (const a of env.actions) g = applyAction(g, a).state;
  assert.equal(g.actionCount, 3);
});

test('net-game: a net seat without an evaluator is refused; two engine bots need none', async () => {
  await assert.rejects(playNetGame({ seats: ['net', 'bot'], decks: DECKS, seed: 1, caps: CAPS }), /needs --net or --server/);
  await assert.rejects(playNetGame({ seats: ['human', 'bot'], decks: DECKS, seed: 1, caps: CAPS }), /unknown seat/);
  const { record } = await playNetGame({ seats: ['bot', 'bot'], decks: DECKS, seed: 2, caps: CAPS });
  assert.ok(record.actions.length > 20);
});

test('coach-server: an explicit thread count wins over the shell\'s OMP_NUM_THREADS; the default is at most 4', () => {
  // the caller's shell exports OMP_NUM_THREADS=16 (a training box): --threads 2 must still give 2
  const given = serverEnv({ OMP_NUM_THREADS: '16', MKL_NUM_THREADS: '16', PATH: '/bin' }, 'cpu', 2, 256);
  assert.equal(given.OMP_NUM_THREADS, '2');
  assert.equal(given.MKL_NUM_THREADS, '2');
  assert.equal(given.CUDA_VISIBLE_DEVICES, '');
  assert.equal(given.PATH, '/bin');
  assert.match(given.PYTHONPATH!, /python$/);
  // nothing given: the shell's own setting stays, a missing one gets the default
  assert.equal(serverEnv({ OMP_NUM_THREADS: '16' }, 'cpu', undefined, 256).OMP_NUM_THREADS, '16');
  assert.equal(serverEnv({}, 'cpu', undefined, 256).OMP_NUM_THREADS, '4');
  assert.equal(serverEnv({}, 'auto', undefined, 16).OMP_NUM_THREADS, '4');
  assert.equal(serverEnv({}, 'cpu', undefined, 2).OMP_NUM_THREADS, '1');
  assert.equal(defaultCpuThreads(256), 4);
  // the GPU demanded: the GPUs stay visible and the thread count is not touched
  const gpu = serverEnv({ OMP_NUM_THREADS: '16' }, 'gpu', 2, 16);
  assert.equal(gpu.OMP_NUM_THREADS, '16');
  assert.equal(gpu.CUDA_VISIBLE_DEVICES, undefined);
  assert.equal(serverEnv({ PYTHONPATH: '/x' }, 'cpu').PYTHONPATH!.endsWith(':/x'), true);
  assert.throws(() => serverEnv({}, 'cpu', 0), /--threads/);
  assert.throws(() => serverEnv({}, 'cpu', 2.5), /--threads/);
});
