// SELFPLAY: one self-play worker process. Started by python/riftzero/run.py:
//   node --import tsx src/ai/selfplay/worker.ts --run runs/<name> --id 7 --port 47000 [--host 127.0.0.1] [--games N]
// Plays `workers.concurrentGames` games at once (so the inference server sees a steady stream of requests while
// this process computes), records positions, writes shards to runs/<name>/shards/, stats to runs/<name>/workers/.
// With `selfplay.opponents` set, a share of the games puts the net against a fixed opponent (opponents.ts); each of
// those appends one line to runs/<name>/workers/wNNN-opponents.jsonl:
//   {"t": <unix s>, "opp": "best"|"bot"|"searchai", "seat": <net's seat>, "first": <the seat that went first>, "result": "win"|"loss"|"draw"|"timeout"|"error", "turns": N, "ms": N}
// With `telemetry.behaviour` on (default off), every finished game also appends one line to
// runs/<name>/workers/wNNN-behaviour.jsonl (telemetry.ts BehaviourLine: who went first, and per seat, facedown attacks,
// Equip, runes by turn, leaving a held battlefield at 6+ points, optional prompts, standalone Adds);
// tools/behaviour-trend.py reads them.
// With `selfplay.recordAux` on (default off), shards are version 2: each record carries a trailer with gameId, ply,
// oppKind, flags and auxiliary value labels (shards.ts, game.ts assignAux); off, shards are version 1 as before.
// `selfplay.recordHidden` (needs recordAux, default off) adds the opponent's hidden cards to the trailer (version 2;
// hidden-labels.ts): a training target only, never an input.
// SIGTERM/SIGINT or a runs/<name>/STOP file: abandons in-progress games, publishes the open shard, exits 0.
import { mkdirSync, renameSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeRng, seedToState } from '../../engine/rng.ts';
import { loadResolved, maxTurnsAt } from './config.ts';
import { readFileSync } from 'node:fs';

/** The trainer's current step (runs/<name>/ckpt/step.txt, written by train.py) for cap annealing; 0 if unknown. */
let stepCache = { t: 0, step: 0 };
function trainerStep(runDir: string): number {
  if (Date.now() - stepCache.t < 30000) return stepCache.step;
  let step = 0; try { step = Number(readFileSync(join(runDir, 'ckpt', 'step.txt'), 'utf8').trim()) || 0; } catch { /* no trainer yet */ }
  stepCache = { t: Date.now(), step }; return step;
}
import { makeEnv } from './env.ts';
import { InferenceClient, LengthRouter, readServerLengths, ROUTE_HOLD_SEC } from './client.ts';
import { CachingEvaluator, UniformEvaluator, type Evaluator } from './evaluator.ts';
import { DeckPicker, filterWarnings } from './decks.ts';
import { Aborted, type RollbackNote } from './game.ts';
import { drawOpponent, netResult, opponentMix, playTrainingGame } from './opponents.ts';
import { gameIdOf, ShardWriter } from './shards.ts';
import { BehaviourObserver } from './telemetry.ts';
import { GLOBAL } from '../encode/index.ts';

const GA = GLOBAL.at as Record<string, number>;

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}

async function main() {
  const runDir = arg('run');
  if (!runDir) throw new Error('--run <dir> required');
  const id = Number(arg('id', '0'));
  const cfg = loadResolved(runDir);
  const maxGames = arg('games') ? Number(arg('games')) : Infinity;
  const port = Number(arg('port', String(cfg.servers.ports[id % cfg.servers.ports.length])));
  const host = arg('host', cfg.servers.host)!;
  const env = await makeEnv(cfg.env.kind, cfg.env);
  // inference.route: length (resolved.json servers.route; absent = off): one connection per server, a request goes to
  // the server of its length band (client.ts LengthRouter). Off: the one server the launcher named, as before
  const routed = cfg.servers.route === 'length' && !arg('backend');
  const net: Evaluator = arg('backend') === 'inproc' ? new UniformEvaluator()
    : routed ? await LengthRouter.connect({ host, clientId: id }, cfg.servers.ports, cfg.servers.routeBands,
      { home: Math.max(0, cfg.servers.ports.indexOf(port)), ms: 1000 * (cfg.servers.routeHoldSec ?? ROUTE_HOLD_SEC) })
    : await InferenceClient.connect({ host, port, clientId: id });
  // routed without fixed bands: every 5 s, cut the bands at the whole run's current mix of lengths (the servers' counts)
  const routeTimer = net instanceof LengthRouter && !cfg.servers.routeBands
    ? setInterval(() => (net as LengthRouter).setShared(readServerLengths(runDir, cfg.servers.ports)), 5000) : null;
  // selfplay.evalCache N: a repeated request gets its remembered answer (evaluator.ts CachingEvaluator); absent / 0 = off
  const cacheSize = cfg.selfplay?.evalCache ?? 0;
  const ev: Evaluator = cacheSize > 0 ? new CachingEvaluator(net, cacheSize) : net;
  const picker = new DeckPicker(cfg.decks);
  if (id === 0) for (const w of filterWarnings(picker.allDecks, cfg.env)) console.warn(`[worker] WARNING ${w}`);
  // selfplay.recordAux: version-2 shards with a per-record trailer (shards.ts); off = version 1, as before
  const recordAux = !!cfg.selfplay?.recordAux;
  // selfplay.recordHidden (needs recordAux): trailer version 2 with the opponent's hidden cards, a training target only
  const recordHidden = !!cfg.selfplay?.recordHidden;
  if (recordHidden && !recordAux) throw new Error('selfplay.recordHidden needs selfplay.recordAux');
  const shards = new ShardWriter(join(runDir, 'shards'), id, cfg.workers.gamesPerShard,
    recordAux ? { aux: true, ...(recordHidden ? { hidden: true } : {}) } : undefined);
  const statsDir = join(runDir, 'workers'); mkdirSync(statsDir, { recursive: true });
  const errDir = join(runDir, 'errors'); mkdirSync(errDir, { recursive: true });
  const rng = makeRng(seedToState(cfg.seed * 1000003 + id * 7919 + Date.now() % 100000));
  const mix = opponentMix(cfg.opponents);
  if (mix.kinds.length > 1 || mix.kinds[0] !== 'self') console.log(`[worker ${id}] opponents: ${mix.kinds.map((k, i) => `${k} ${(100 * (mix.cum[i] - (mix.cum[i - 1] ?? 0))).toFixed(1)}%`).join(', ')}`);

  let stopping = false;
  const stop = () => { stopping = true; };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
  // cross-platform graceful stop (Windows has no SIGTERM for child processes): the launcher creates runs/<name>/STOP
  const stopPoll = setInterval(() => { if (existsSync(join(runDir, 'STOP'))) stop(); }, 1000);

  const st = { id, pid: process.pid, started: Date.now(), games: 0, ok: 0, timeouts: 0, errors: 0, positions: 0, decisions: 0,
    sims: 0, evals: 0, turns: 0, rollbacks: 0, maxTurns: 0, inferenceErrors: 0, seat0Wins: 0, seat1Wins: 0, draws: 0, lastGameMs: 0, updated: 0,
    /** games against a fixed opponent (selfplay.opponents), included in `games`; seat wins, draws and matchups count self-play only */
    vsFixed: 0,
    /** "<deck> vs <deck>" (names sorted) → [wins of the first, wins of the second, draws], finished games only. Unlike
     *  the counters above it carries over from this worker id's previous stats file, so it covers the whole run. */
    matchups: {} as Record<string, [number, number, number]>,
    /** behaviour telemetry (review 2026-11-29): at the net's recorded decisions on its own turn, by its own turns taken
     *  (1..8), [sum of its runes in play, sum of the opponent's, count]; keyed by opponent kind (self, bot, ...).
     *  Like the counters above it covers this worker process only. */
    runesByTurn: {} as Record<string, Record<string, [number, number, number]>>,
    /** next game counter for the shard v2 gameId (gameIdOf(id, counter)); carries over from this worker id's previous
     *  stats file, +64 for games started after its last write (a crash), so ids rarely repeat across restarts. Even
     *  then (shard file, gameId) stays unique: a game is written into one file. */
    nextGame: 0 };
  const statsPath = join(statsDir, `w${String(id).padStart(3, '0')}.json`);
  const oppPath = join(statsDir, `w${String(id).padStart(3, '0')}-opponents.jsonl`);
  const logOpponent = (kind: string, seat: number, first: number, result: string, turns: number, ms: number) =>
    appendFileSync(oppPath, JSON.stringify({ t: Date.now() / 1000, opp: kind, seat, first, result, turns, ms: Math.round(ms) }) + '\n');
  const behaviourPath = join(statsDir, `w${String(id).padStart(3, '0')}-behaviour.jsonl`);
  // every game with an undone pick: one line with what was asked and why the engine undid it (game.ts RollbackNote).
  // Always on: it reads only, and a healthy engine writes nothing here
  const rollbacksPath = join(statsDir, `w${String(id).padStart(3, '0')}-rollbacks.jsonl`);
  const behaviour = !!cfg.telemetry?.behaviour;
  const botRollbackFix = !!cfg.harness?.botRollbackFix;
  try {
    const prev = JSON.parse(readFileSync(statsPath, 'utf8'));
    st.matchups = prev.matchups ?? {};
    if (Number.isFinite(prev.nextGame)) st.nextGame = prev.nextGame + 64;
  } catch { /* first start */ }
  const writeStats = () => {
    st.updated = Date.now(); st.evals = ev.count; st.positions = shards.positions;
    if (ev instanceof CachingEvaluator) (st as Record<string, unknown>).evalHits = ev.hits;   // requests answered from memory (not in evals)
    if (net instanceof LengthRouter) { (st as Record<string, unknown>).routeSent = net.sent; (st as Record<string, unknown>).routeBands = net.thresholds; (st as Record<string, unknown>).routeShared = net.shared; (st as Record<string, unknown>).routeHolding = net.holding; }
    writeFileSync(statsPath + '.tmp', JSON.stringify(st)); renameSync(statsPath + '.tmp', statsPath);
  };
  const timer = setInterval(writeStats, cfg.workers.statsEverySec * 1000);

  let started = 0;
  const loop = async (lane: number) => {
    while (!stopping && started < maxGames) {
      started++;
      const decks = picker.pick(rng);
      const seed = Math.floor(rng() * 2 ** 31);
      const caps = { ...cfg.caps, maxTurns: maxTurnsAt(cfg.caps, trainerStep(runDir)) };
      const firstPlayer = rng() < 0.5 ? 0 : 1;
      const { kind, netSeat } = drawOpponent(mix, rng);   // draws nothing in pure self-play (the default)
      const gameId = gameIdOf(id, st.nextGame++);
      const observer = behaviour ? new BehaviourObserver() : undefined;
      const undone: RollbackNote[] = [];
      try {
        const { r, positions, sims } = await playTrainingGame({ env, ev, search: cfg.search, caps, rng, decks, seed, firstPlayer, kind, netSeat,
          pointsShaping: cfg.target.pointsShaping, searchAiOptions: mix.searchAiOptions, shouldStop: () => stopping,
          ...(observer ? { observer } : {}), ...(botRollbackFix ? { botRollbackFix } : {}), ...(recordAux ? { recordAux, gameId } : {}),
          ...(recordHidden ? { recordHidden } : {}), ...(mix.bestFull ? { bestFull: true } : {}), ...(mix.bestValueTargets ? { bestValueTargets: true } : {}), captureErrorState: true,
          onRollback: n => { if (undone.length < 40) undone.push(n); } });
        st.rollbacks += r.rollbacks ?? 0; st.maxTurns = caps.maxTurns;
        if (r.rollbacks) {
          const who: [string, string] = netSeat === null ? ['nn', 'nn'] : netSeat === 0 ? ['nn', kind] : [kind, 'nn'];
          try { appendFileSync(rollbacksPath, JSON.stringify({ t: Date.now() / 1000, opp: kind, netSeat, who, first: firstPlayer, decks: r.decks, status: r.status, turns: r.turns, rollbacks: r.rollbacks, notes: undone }) + '\n'); } catch { /* best effort */ }
        }
        st.games++; st.decisions += r.decisions; st.sims += sims; st.turns += r.turns; st.lastGameMs = r.ms;
        if (netSeat !== null) { st.vsFixed++; logOpponent(kind, netSeat, firstPlayer, netResult(r, netSeat), r.turns, r.ms); }
        if (r.status === 'error') {
          st.errors++;
          if (r.error?.includes('inference server error')) st.inferenceErrors++;
          // a stuck game's engine state goes to its own file (diagnosis: the moves came from the search, so the seed alone
          // can't replay it); the jsonl line names the file
          const { errorState, ...line } = r, t = Date.now();
          let stateFile: string | undefined;
          if (errorState) { stateFile = `w${id}-state-${t}.json`; try { writeFileSync(join(errDir, stateFile), JSON.stringify(errorState)); } catch { stateFile = undefined; } }
          appendFileSync(join(errDir, `w${id}.jsonl`), JSON.stringify({ t, lane, ...(netSeat !== null ? { opp: kind, netSeat } : {}), ...line, ...(stateFile ? { stateFile } : {}) }) + '\n');
          // lost the server (it exited / is being restarted): exit 3 so the launcher restarts this worker, which
          // reconnects once the server is back — don't spin through instantly failing games
          if ((net instanceof InferenceClient || net instanceof LengthRouter) && net.isClosed) { stopping = true; process.exitCode = 3; return; }
          continue;   // positions from a broken game are not trusted
        }
        if (r.status === 'timeout') st.timeouts++; else st.ok++;
        // seat wins and deck matchups describe self-play (both sides the same net) only
        if (netSeat === null) {
          if (r.winner === 0) st.seat0Wins++; else if (r.winner === 1) st.seat1Wins++; else st.draws++;
          const flip = r.decks[0] > r.decks[1];
          const m = (st.matchups[flip ? `${r.decks[1]} vs ${r.decks[0]}` : `${r.decks[0]} vs ${r.decks[1]}`] ??= [0, 0, 0]);
          if (r.winner === null) m[2]++; else m[(r.winner === 0) !== flip ? 0 : 1]++;
        }
        for (const p of positions) {
          const gl = p.obs.global;
          if (gl[GA.myTurn] !== 1) continue;
          const t = Math.round(gl[GA['me:turnsTaken']] * 20);
          if (t < 1 || t > 8) continue;
          const row = ((st.runesByTurn[kind] ??= {})[t] ??= [0, 0, 0]);
          row[0] += gl[GA['me:runesInPlay']] * 12; row[1] += gl[GA['opp:runesInPlay']] * 12; row[2]++;
        }
        shards.addGame(positions);
        if (observer) {
          const who: [string, string] = netSeat === null ? ['nn', 'nn'] : netSeat === 0 ? ['nn', kind] : [kind, 'nn'];
          try { appendFileSync(behaviourPath, JSON.stringify(observer.line(r, { opp: kind, netSeat, who })) + '\n'); } catch { /* telemetry is best effort */ }
        }
      } catch (e) {
        if (e instanceof Aborted) return;
        st.errors++;
        if (netSeat !== null) { st.vsFixed++; logOpponent(kind, netSeat, firstPlayer, 'error', 0, 0); }
        appendFileSync(join(errDir, `w${id}.jsonl`), JSON.stringify({ t: Date.now(), lane, ...(netSeat !== null ? { opp: kind, netSeat } : {}), error: (e as Error).stack ?? String(e) }) + '\n');
        if (/inference (server|client)|connection closed|ECONNREFUSED|ECONNRESET/.test(String(e))) { stopping = true; process.exitCode = 3; }
      }
    }
  };
  await Promise.all(Array.from({ length: cfg.workers.concurrentGames }, (_, k) => loop(k)));
  clearInterval(timer); clearInterval(stopPoll); if (routeTimer) clearInterval(routeTimer);
  shards.flush();
  writeStats();
  await ev.close?.();
  process.exit(process.exitCode ?? 0);
}

main().catch(e => { console.error(`[worker] fatal: ${(e as Error).stack ?? e}`); process.exit(2); });
