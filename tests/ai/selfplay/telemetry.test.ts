// Behaviour telemetry (src/ai/selfplay/telemetry.ts, config telemetry.behaviour): it observes only, and its counts
// match what an independent pass over the plain engine loop's actions finds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { applyAction, chooseAction, createGame } from '../../../src/engine/index.ts';
import type { GameState, PlayerId } from '../../../src/engine/types.ts';
import { cardDb } from '../../../tools/sim-lib.ts';
import { EngineEnv } from '../../../src/ai/selfplay/env.ts';
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import { UniformEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { EngineBotAgent, playGame } from '../../../src/ai/selfplay/game.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { loadDeckFile, type NamedDeck } from '../../../src/ai/selfplay/decks.ts';
import { encodeRecord, type Position } from '../../../src/ai/selfplay/shards.ts';
import { playTrainingGame, type OpponentKind } from '../../../src/ai/selfplay/opponents.ts';
import { BehaviourObserver } from '../../../src/ai/selfplay/telemetry.ts';
import { makeRng } from '../../../src/engine/rng.ts';

const R = join(import.meta.dirname, '../../../decks/');
const deck = (n: string) => loadDeckFile(R + n + '.json');
const fast = { ...DEFAULT_SEARCH, fullSims: 4, fastSims: 2, fullProb: 0.5, maxConsidered: 4 };
const caps = { ...DEFAULT_CAPS, maxTurns: 30 };
const hashPositions = (ps: Position[]) => { const h = createHash('sha256'); for (const p of ps) h.update(encodeRecord(p)); return h.digest('hex'); };

async function training(kind: OpponentKind, netSeat: PlayerId | null, seed: number, decks: [NamedDeck, NamedDeck], observer?: BehaviourObserver) {
  return playTrainingGame({ env: new FactoredEnv({}, { hideRuneActions: true }), ev: new UniformEvaluator(), search: fast, caps, rng: makeRng(seed * 13),
    decks, seed, firstPlayer: (seed % 2) as PlayerId, kind, netSeat, pointsShaping: 0, searchAiOptions: { turnNodes: 40, replanNodes: 20, turnBudget: 100 },
    ...(observer ? { observer } : {}) });
}

test('telemetry on changes nothing: same games, same positions (self-play and vs the rules bot)', async () => {
  const runs: [OpponentKind, PlayerId | null, number, [string, string]][] = [
    ['self', null, 41, ['home-vex', 'home-mordekaiser']], ['bot', 1, 42, ['home-azir', 'home-vex']], ['bot', 0, 43, ['home-mordekaiser', 'home-rek-sai']]];
  for (const [kind, netSeat, seed, names] of runs) {
    const decks: [NamedDeck, NamedDeck] = [deck(names[0]), deck(names[1])];
    const off = await training(kind, netSeat, seed, decks);
    const obs = new BehaviourObserver();
    const on = await training(kind, netSeat, seed, decks, obs);
    assert.notEqual(on.r.status, 'error', on.r.error ?? '');
    const { ms: _a, ...a } = off.r, { ms: _b, ...b } = on.r;
    assert.deepEqual(b, a);
    assert.ok(on.positions.length > 0);
    assert.equal(hashPositions(on.positions), hashPositions(off.positions));
    assert.equal(on.sims, off.sims);
    // and it saw the game
    const line = obs.line(on.r, { opp: kind, netSeat, who: ['nn', 'nn'] });
    assert.equal(line.seats.length, 2);
    assert.equal(line.seats[0].deck, names[0]);
    assert.equal(line.first, seed % 2, 'the line says which seat went first');
    assert.ok(line.seats.reduce((n, s) => n + s.turns, 0) >= on.r.turns - 2, 'every finished turn is counted');
    assert.equal(JSON.parse(JSON.stringify(line)).turns, on.r.turns);
  }
});

/** Independent recount over the plain engine loop (rules bot both seats): actions and the engine's own per-action events. */
function recount(decks: [NamedDeck, NamedDeck], seed: number, firstPlayer: PlayerId) {
  let g: GameState = createGame({ seed, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer, enforceBanlist: false,
    players: [{ name: decks[0].name, deck: decks[0].deck }, { name: decks[1].name, deck: decks[1].deck }] });
  const seat = () => ({ moves: 0, fd: 0, leave: 0, emptied: 0, equips: 0, may: {} as Record<string, [number, number]>, adds: {} as Record<string, number>, runes: [] as number[] });
  const S = [seat(), seat()];
  const unitsOf = (s: GameState, p: number, bf: number) => Object.values(s.objects).filter(o => o.zone === 'battlefield' && o.battlefieldIndex === bf && o.controller === p && !o.attachedTo && !['Gear', 'Battlefield'].includes(s.cards[o.cardId]?.type));
  while (g.winner === null && g.turn <= caps.maxTurns && g.actionCount < caps.maxActions) {
    const p = g.pending!.player as 0 | 1;
    const a = chooseAction(g, p)!;
    const r = applyAction(g, a);
    assert.notEqual(r.events[0]?.type, 'rollback', 'pick a seed without rollbacks');
    const s = S[p];
    if (g.pending!.kind === 'optional') {
      const src = g.pending!.source ? g.cards[g.objects[g.pending!.source].cardId].name : '?';
      const row = (s.may[src] ??= [0, 0]); row[0]++; if (a.type === 'choose' && a.optionIds.includes('yes')) row[1]++;
    }
    if (a.type === 'move') {
      const froms = new Set(a.units.map(u => g.objects[u]).filter(o => o.zone === 'battlefield' && o.battlefieldIndex !== a.to).map(o => o.battlefieldIndex!));
      if (g.players[p].points >= 6) for (const j of froms) if (g.battlefields[j].controller === p) { s.leave++; if (!unitsOf(r.state, p, j).length) s.emptied++; }
      if (typeof a.to === 'number' && g.battlefields[a.to].controller !== p) {
        s.moves++;
        if (Object.values(g.objects).some(o => o.zone === 'facedown' && o.battlefieldIndex === a.to && o.controller !== p)) s.fd++;
      }
    }
    if (a.type === 'activate' && a.abilityIndex === 900) s.equips++;
    for (const e of r.events) if (e.type === 'activated' && typeof e.index === 'number' && e.isAdd && e.index !== 950 && e.index !== 951) {
      const q = S[e.player as 0 | 1], o = r.state.objects[e.obj as string] ?? g.objects[e.obj as string];
      const n = g.cards[o.cardId].name; q.adds[n] = (q.adds[n] ?? 0) + 1;
    }
    if (r.state.turn !== g.turn && g.turn >= 1) S[g.activePlayer as 0 | 1].runes.push(g.players[g.activePlayer].runesInPlay.length);
    g = r.state;
  }
  return S;
}

test('telemetry counts match an independent recount of the same games', async () => {
  // seeds found by scanning rules-bot games: 6 and 46 have a move out of a held battlefield at 6+ points
  const cases: [number, [string, string]][] = [[6, ['home-rek-sai', 'home-mordekaiser']], [46, ['home-rek-sai', 'home-mordekaiser']], [3, ['home-mordekaiser', 'home-azir']], [4, ['home-vex', 'home-rek-sai']]];
  let leave = 0, fd = 0, equips = 0, adds = 0, may = 0;
  for (const [seed, names] of cases) {
    const decks: [NamedDeck, NamedDeck] = [deck(names[0]), deck(names[1])];
    const fp = (seed % 2) as PlayerId;
    const obs = new BehaviourObserver();
    const bot = new EngineBotAgent('bot', (g: GameState, p) => chooseAction(g, p));
    const r = await playGame({ env: new EngineEnv(), agents: [bot, bot], decks, seed, firstPlayer: fp, caps, observer: obs });
    assert.equal(r.rollbacks, 0);
    const ref = recount(decks, seed, fp);
    for (const p of [0, 1] as const) {
      const s = obs.seats[p], x = ref[p];
      const msg = `seed ${seed} seat ${p}`;
      assert.equal(s.attacks.fd[0] + s.attacks.def[0] + s.attacks.empty[0], x.moves, `${msg}: moves into a battlefield not held`);
      assert.equal(s.attacks.fd[0], x.fd, `${msg}: into an opposing facedown card`);
      for (const k of ['fd', 'def', 'empty'] as const) { const [n, c, m, cm] = s.attacks[k]; assert.ok(c <= n && m <= n && cm <= c && cm <= m, `${msg}: ${k} ${s.attacks[k]}`); }
      assert.equal(s.leaveHeld6, x.leave, msg); assert.equal(s.leaveHeld6Emptied, x.emptied, msg);
      assert.equal(s.equips, x.equips, msg);
      assert.deepEqual(s.may, x.may, msg);
      assert.deepEqual(s.adds, x.adds, msg);
      assert.deepEqual(s.runesByTurn, x.runes, msg);
      assert.equal(s.turns, x.runes.length);
      assert.ok(s.addUnspent <= s.addRes);
      leave += s.leaveHeld6; fd += s.attacks.fd[0]; equips += s.equips; may += Object.keys(s.may).length; adds += Object.keys(s.adds).length;
    }
  }
  assert.ok(leave > 0 && fd > 0 && may > 0 && adds > 0, `the cases exercise the counters (leave ${leave}, fd ${fd}, may ${may}, adds ${adds}, equips ${equips})`);
});

test('worker with telemetry.behaviour writes one line per finished game (and none when off)', { timeout: 600_000 }, async () => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const ROOT = join(import.meta.dirname, '../../..');
  for (const on of [true, false]) {
    const d = mkdtempSync(join(tmpdir(), 'worker-telemetry-'));
    try {
      const search = { ...DEFAULT_SEARCH, fullSims: 3, fastSims: 2, fullProb: 0.5, maxConsidered: 3 };
      writeFileSync(join(d, 'resolved.json'), JSON.stringify({
        runName: 't', runDir: d, repoRoot: ROOT, seed: 3,
        decks: { mode: 'pool', allowMirror: true, pool: ['home-vex', 'home-mordekaiser'].map(n => join(ROOT, 'decks', n + '.json')) },
        caps: { ...DEFAULT_CAPS, maxTurns: 8 }, search, evalSearch: search,
        workers: { count: 1, concurrentGames: 2, gamesPerShard: 2, statsEverySec: 10 }, servers: { host: '127.0.0.1', ports: [1] },
        env: { kind: 'factored', hideRuneActions: true }, target: { pointsShaping: 0 },
        eval: { gamesPerOpponent: 2, opponents: ['bot'], concurrentGames: 1 },
        opponents: { weights: { self: 0.5, bot: 0.5 }, searchAiOptions: {} },
        ...(on ? { telemetry: { behaviour: true } } : {}),
      }));
      execFileSync(process.execPath, ['--import', 'tsx', join(ROOT, 'src/ai/selfplay/worker.ts'), '--run', d, '--id', '0', '--backend', 'inproc', '--games', '3'], { cwd: ROOT, stdio: 'pipe' });
      const path = join(d, 'workers', 'w000-behaviour.jsonl');
      const stats = JSON.parse(readFileSync(join(d, 'workers', 'w000.json'), 'utf8'));
      assert.equal(stats.errors, 0);
      assert.ok(readdirSync(join(d, 'shards')).length > 0);
      if (!on) { assert.ok(!existsSync(path)); continue; }
      const lines = readFileSync(path, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      assert.equal(lines.length, stats.games);
      const oppLines: { opp: string; seat: number; first: number }[] = existsSync(join(d, 'workers', 'w000-opponents.jsonl'))
        ? readFileSync(join(d, 'workers', 'w000-opponents.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
      const vsBot = oppLines.length;
      assert.equal(lines.filter(l => l.opp === 'bot').length, vsBot);
      // who went first is in every line of both files, and the two files agree game for game (same order: no errors)
      assert.deepEqual(oppLines.map(o => [o.seat, o.first]), lines.filter(l => l.opp === 'bot').map(l => [l.netSeat, l.first]));
      for (const l of lines) {
        assert.ok(l.first === 0 || l.first === 1, `first: ${l.first}`);
        assert.equal(l.seats.length, 2);
        if (l.opp === 'self') assert.deepEqual(l.seats.map((s: { who: string }) => s.who), ['nn', 'nn']);
        else assert.equal(l.seats[l.netSeat].who, 'nn');
      }
    } finally { rmSync(d, { recursive: true, force: true }); }
  }
});

test('strategy probes: per-turn counts add up, and every optional prompt has an energy reading', async () => {
  for (const [seed, names] of [[51, ['home-rek-sai', 'home-azir']], [52, ['home-vex', 'home-rek-sai']], [53, ['home-rek-sai', 'home-mordekaiser']]] as const) {
    const decks: [NamedDeck, NamedDeck] = [deck(names[0]), deck(names[1])];
    const obs = new BehaviourObserver();
    const on = await training('bot', 0, seed, decks, obs);
    assert.notEqual(on.r.status, 'error', on.r.error ?? '');
    for (const s of obs.seats) {
      assert.equal(s.conquerTurns[0] + s.conquerTurns[1] + s.conquerTurns[2], s.turns);
      assert.equal(s.firstAct.move + s.firstAct.play + s.firstAct.none, s.turns);
      assert.ok(s.conquerTurns[1] + 2 * s.conquerTurns[2] <= s.scored.conquer, 'own-turn conquers are a subset of all conquers');
      assert.deepEqual(Object.keys(s.mayEnergy).sort(), Object.keys(s.may).sort());
      for (const [name, [n, sum, low]] of Object.entries(s.mayEnergy)) {
        assert.equal(n, s.may[name][0]);
        assert.ok(sum >= 0 && low >= 0 && low <= n);
      }
    }
    const total = obs.seats[0].scored.conquer + obs.seats[0].scored.hold + obs.seats[1].scored.conquer + obs.seats[1].scored.hold;
    assert.ok(total > 0, 'a finished game scored something');
  }
});
