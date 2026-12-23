// The position suite file (data/position-suite/suite-v2.json.gz, docs/ai/position-suite.md): it loads, it is
// well-formed, its positions still replay to the decisions that were verified (so an engine change that moves one of
// them fails here, before anybody trusts a score), a sample of certificates is proved again, and a mirror is rebuilt.
// The whole suite is re-verified by tools/position-suite/verify.ts (minutes, in parallel), not here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import type { PlayerId } from '../../../src/engine/types.ts';
import { encodeObservation } from '../../../src/ai/encode/index.ts';
import { CATEGORIES, fstateAt, liveEnv, loadSuite, positionPrint, replayTo, suiteStates, SUITE_FILE, type FChoices, type GameRec, type SuitePosition } from '../../../tools/position-suite/lib.ts';
import { fullEnv } from '../../../tools/position-suite/mine.ts';
import { mirrorOptions, mirrorReplay, slotSwapEqual } from '../../../tools/position-suite/mirror.ts';
import { twins } from '../../../tools/position-suite/twins.ts';
import { verifyPosition } from '../../../tools/position-suite/verify.ts';
import { carry } from '../../../tools/position-suite/carry.ts';
import { applyAction } from '../../../src/engine/index.ts';
import { newGame, type Suite } from '../../../tools/position-suite/lib.ts';

const have = existsSync(SUITE_FILE);
const suite = have ? loadSuite() : null;

test('the suite file is well-formed', { skip: !have }, () => {
  const s = suite!;
  assert.equal(s.version, 1);
  const ids = new Set<string>();
  for (const p of s.positions) {
    assert.ok(!ids.has(p.id), `duplicate id ${p.id}`); ids.add(p.id);
    assert.ok(CATEGORIES.includes(p.category), `${p.id}: category`);
    assert.ok(s.games[p.game], `${p.id}: its game is in the file`);
    assert.ok(p.ply <= s.games[p.game].actions.length, `${p.id}: the game holds the actions up to the position`);
    assert.equal(p.keys.length, p.labels.length);
    const n = p.keys.length;
    for (const i of [...p.good, ...p.bad]) assert.ok(i >= 0 && i < n, `${p.id}: option index`);
    assert.ok(!p.good.some(i => p.bad.includes(i)), `${p.id}: an option cannot both pass and fail`);
    assert.ok(p.reason.length > 40, `${p.id}: every position says why its answer is certain`);
    if (p.category === 'forced-win') {
      assert.equal(p.test, 'pick-good'); assert.equal(p.value, 1);
      assert.equal(p.good.length + p.bad.length, n, `${p.id}: every option settled`);
      assert.ok(p.good.length > 0 && p.bad.length > 0);
      assert.ok(Math.abs(p.pRandom - p.good.length / n) < 1e-9);
    } else if (p.category === 'avoid-loss' || p.category === 'dominated') {
      assert.equal(p.test, 'avoid-bad');
      assert.ok(p.good.length > 0 && p.bad.length > 0, `${p.id}: a failing option and one shown not to fail`);
      assert.ok(Math.abs(p.pRandom - (n - p.bad.length) / n) < 1e-9);
    } else {
      assert.equal(p.good.length + p.bad.length, 0, `${p.id}: a value position has no policy test`);
      assert.equal(p.value, p.category === 'value-won' ? 1 : -1);
    }
    if (p.good.length) assert.ok(p.pRandom <= 0.75 + 1e-9, `${p.id}: a random option fails it at least one time in four`);
  }
  for (const c of CATEGORIES) assert.ok(s.positions.some(p => p.category === c), `the suite has ${c} positions`);
  const fast = s.positions.filter(p => p.fast);
  assert.ok(fast.length >= 30 && fast.length <= 70, `fast subset size ${fast.length}`);
  for (const m of s.mirrors ?? []) assert.ok(s.games[m.game] && m.ply <= s.games[m.game].actions.length, `${m.id}: its game`);
});

test('the fast subset replays to the verified decisions (same options, same fingerprint)', { skip: !have }, () => {
  const s = suite!;
  const fast = s.positions.filter(p => p.fast);
  const states = suiteStates(s, fast);
  const env = liveEnv(s.env);
  for (const p of fast) {
    const g = states.get(p.id)!;
    assert.equal(g.pending?.player, p.actor, `${p.id}: the decider`);
    const ch = env.choices(fstateAt(g, p.path), p.actor) as FChoices;
    assert.deepEqual(ch.keys, p.keys, `${p.id}: the options`);
    assert.equal(positionPrint(g, p.actor, ch.keys), p.print, `${p.id}: the fingerprint`);
  }
});

test('one certificate of each kind is proved again (recorded state, a re-dealt world, full information)', { skip: !have }, () => {
  const s = suite!;
  const envMine = liveEnv(s.env), envFull = fullEnv();
  const pickOne = (c: SuitePosition['category']) => s.positions.filter(p => p.category === c && p.fast).sort((a, b) => a.keys.length - b.keys.length || (a.id < b.id ? -1 : 1))[0];
  const sample = CATEGORIES.map(pickOne).filter(Boolean);
  assert.equal(sample.length, CATEGORIES.length);
  const states = suiteStates(s, sample);
  for (const p of sample) {
    const problems = verifyPosition(p, states.get(p.id)!, s.games[p.game].decks, envMine, envFull, { budget: 2500, carriers: 1, worlds: 2, playOn: 3 });
    assert.deepEqual(problems, [], `${p.id} (${p.category})`);
  }
});

test('a mirror position: the engine rebuilds the game with the seats exchanged; options and observation correspond', { skip: !have || !(suite!.mirrors?.length) }, () => {
  const s = suite!;
  const m0 = s.mirrors!.filter(x => x.fast)[0] ?? s.mirrors![0];
  const env = liveEnv(s.env);
  let seen = 0;
  mirrorReplay(s.games[m0.game], [m0.ply], (_ply, g, m, toM) => {
    const p = g.pending!.player as PlayerId, q = (1 - p) as PlayerId;
    assert.equal(m.pending!.player, q, 'the other seat decides in the mirror');
    const map = mirrorOptions(g, m, env.choices(fstateAt(g, []), p), env.choices(fstateAt(m, []), q), toM);
    assert.ok(map, 'every option has its counterpart');
    assert.ok(slotSwapEqual(encodeObservation(g, p), encodeObservation(m, q)), 'the observation is the original with the battlefield slots relabelled');
    seen++;
  });
  assert.equal(seen, 1);
});

test('the scorer runs without a network, is repeatable, and the tally reads its rows', { skip: !have }, async () => {
  const { UniformEvaluator } = await import('../../../src/ai/selfplay/evaluator.ts');
  const { FactoredEnv } = await import('../../../src/ai/selfplay/factored-env.ts');
  const { DEFAULT_CAPS, DEFAULT_SEARCH } = await import('../../../src/ai/selfplay/config.ts');
  const { scorePositions, tally } = await import('../../../tools/position-suite/score.ts');
  const s = suite!;
  const sample = CATEGORIES.map(c => s.positions.filter(p => p.category === c && p.fast).sort((a, b) => a.keys.length - b.keys.length || (a.id < b.id ? -1 : 1))[0]).filter(Boolean);
  const run = () => scorePositions(s, sample, { env: new FactoredEnv({}, s.env), fopts: { payment: 'addSaving' }, ev: new UniformEvaluator(), search: { ...DEFAULT_SEARCH, knownCards: true },
    caps: { ...DEFAULT_CAPS, maxTurns: 40 }, sims: [0, 8], slot: 0, seed: 1 });
  const a = await run(), b = await run();
  assert.equal(a.length, sample.length * 2);
  assert.deepEqual(a.map(r => r.choice), b.map(r => r.choice), 'the same seed gives the same choices');
  assert.ok(a.every(r => r.same), 'every position is the one the suite verified');
  const t = tally(a.filter(r => r.sims === 8), s);
  const n = Object.values(t.policy).reduce((x, c) => x + c.n, 0);
  assert.equal(n, sample.filter(p => p.good.length).length, 'one policy cell entry per policy position');
  assert.equal(t.valueRaw.won.n + t.valueRaw.lost.n, sample.filter(p => p.value !== 0).length);
});

// tools/position-suite/carry.ts takes the suite over a change of the rules (the engine audit of 2026-12 left 128 of 406
// positions unreachable by replay: docs/ai/position-suite.md section 11). On the engine the file was made for it must
// keep everything and move nothing.
const fastPart = (s: Suite): Suite => ({ ...s, positions: s.positions.filter(p => p.fast), mirrors: (s.mirrors ?? []).filter(m => m.fast) });

test('carry.ts: on this engine every position and mirror of the fast subset stands, as recorded', { skip: !have }, () => {
  const part = fastPart(suite!);
  const r = carry(part, { repair: true });
  assert.deepEqual(r.dropped, []);
  assert.deepEqual(r.moved, {}, 'no recorded answer has to be moved');
  assert.deepEqual(r.suite.positions.map(p => [p.id, p.ply]), part.positions.map(p => [p.id, p.ply]));
  assert.deepEqual((r.suite.mirrors ?? []).map(m => [m.id, m.ply]), (part.mirrors ?? []).map(m => [m.id, m.ply]));
  for (const p of r.suite.positions) assert.deepEqual(r.suite.games[p.game].actions.slice(0, p.ply), suite!.games[p.game].actions.slice(0, p.ply), `${p.id}: the same actions`);
});

test('carry.ts: a position that is no longer the recorded one is dropped with the reason', { skip: !have }, () => {
  const part = fastPart(suite!);
  const bent: Suite = { ...part, positions: part.positions.map((p, i) => (i === 0 ? { ...p, print: 'not this engine' } : i === 1 ? { ...p, keys: [...p.keys].reverse() } : p)), mirrors: [] };
  const r = carry(bent);
  assert.deepEqual(r.dropped.map(d => [d.id, d.why]).sort(), [[part.positions[0].id, 'the position differs (fingerprint)'], [part.positions[1].id, 'the options differ']].sort());
  assert.equal(r.suite.positions.length, part.positions.length - 2);
  const drop = carry(part, { leaveOut: new Map([[part.positions[2].id, 'its proof no longer holds: test']]) });
  assert.deepEqual(drop.dropped.map(d => d.id), [part.positions[2].id]);
});

// The repair: a recorded game that answers a choice later than this engine asks it. Made here from a suite game by
// putting an in-step `choose` one action later than it was played.
test('carry.ts --repair: an answer the recorded game gives later is moved up to where the engine asks, and only with --repair', { skip: !have }, () => {
  const s = suite!;
  let made: { p: SuitePosition; rec: GameRec; i: number } | null = null;
  for (const p of s.positions.filter(x => x.fast)) {
    const rec = s.games[p.game];
    let g = newGame(rec);
    for (let i = 0; i + 1 < p.ply && !made; i++) {
      const a = rec.actions[i], b = rec.actions[i + 1];
      if (a.type === 'choose' && !(b.type === 'choose' && b.player === a.player)) {
        try { applyAction(g, b); } catch (e) { if (/expected a 'choose' action/.test((e as Error).message)) made = { p, rec, i }; }
      }
      g = applyAction(g, a).state;
    }
    if (made) break;
  }
  assert.ok(made, 'a suite game with an in-step choice');
  const { p, rec, i } = made!;
  const late = rec.actions.slice(); [late[i], late[i + 1]] = [late[i + 1], late[i]];
  const one: Suite = { ...s, games: { [rec.id]: { ...rec, actions: late } }, positions: [p], mirrors: [] };
  const plain = carry(one);
  assert.equal(plain.suite.positions.length, 0);
  assert.match(plain.dropped[0].why, /is refused on replay: expected a 'choose' action/);
  const fixed = carry(one, { repair: true });
  assert.deepEqual(fixed.dropped, []);
  assert.deepEqual(fixed.moved, { [rec.id]: 1 });
  assert.equal(fixed.suite.positions[0].ply, p.ply);
  assert.deepEqual(fixed.suite.games[rec.id].actions, rec.actions.slice(0, p.ply), 'the action list as this engine replays it');
});

// A hole found when the suite was first used on a pending filter (docs/ai/position-suite.md section 4.2): five positions
// called "ready fewer runes" dominated at Targon's Peak's end-of-turn prompt, where the opponent wins at their Beginning
// Phase whatever is answered. Nothing is poorer in a finished game. The recorded game is kept as a fixture (the suite's
// decklists are registered by loadSuite above).
test("an answer after which the game is over is not compared (Targon's Peak before the opponent's winning hold)", { skip: !have }, () => {
  const fx = JSON.parse(readFileSync(new URL('./fixtures/targons-peak-game-over.json', import.meta.url), 'utf8')) as { ply: number; game: GameRec };
  const g = replayTo(fx.game, fx.ply);
  assert.equal(g.pending?.prompt, 'Ready up to 2 runes');
  const t = twins(g, [], liveEnv(suite!.env), fullEnv());
  assert.ok(t.n >= 2);
  assert.deepEqual(t.dominated, [], 'no answer is called dominated');
  assert.equal(Object.values(t.skipped).filter(x => x === 'the game is over').length, t.n, 'every answer ends the game');
});

// A finding, kept as a todo so that it is not lost (it does not fail the run): the engine's `clockwork` counter on a
// gear that Lady of Clockwork turned into a unit holds an object id (the legend's number: 1 in seat 0, 58 in seat 1),
// and src/ai/encode/obs.ts adds every counter other than buff / xp into `counter:other`. The same position therefore
// gives the network a different input depending on the seat (0.6 against 1.0 on The Ball's row here). The suite leaves
// such decisions out of its mirrors (5 of 205 candidates, all with pool-orianna). The fix belongs to the encoder (a
// schema change) or to where the engine keeps the reference; neither is touched here.
test('seat symmetry of the observation with Lady of Clockwork on the board', { skip: !have || !suite!.games['raw258-00179'], todo: 'counter:other includes the clockwork counter, which is an object id' }, () => {
  const s = suite!;
  let checked = 0;
  mirrorReplay(s.games['raw258-00179'], [55], (_ply, g, m) => {
    const p = g.pending!.player as PlayerId;
    assert.ok(Object.values(g.objects).some(o => o.counters.clockwork !== undefined && (o.zone === 'battlefield' || o.zone === 'base')), 'a clockwork gear-unit is on the board');
    assert.ok(slotSwapEqual(encodeObservation(g, p), encodeObservation(m, (1 - p) as PlayerId)), 'the mirrored observation is the slot-swapped original');
    checked++;
  });
  assert.equal(checked, 1);
});
