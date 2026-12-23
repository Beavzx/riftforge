// PERF: a fixed self-play workload on the worker's own game path, for speed work and for the proof that a change leaves
// self-play output identical (docs/perf-2026-12.md; tools/perf-ab.sh runs two trees against each other).
//
//   node --import tsx tools/perf-selfplay.ts --run <run dir> [--games 8] [--from 0] [--lanes 4] [--seed 1]
//        [--backend server|hash|uniform] [--host 127.0.0.1] [--port 48010 | --ports 48011,48012] [--deep]
//        [--out games.jsonl] [--step 300000] [--warmup 0] [--latency 0] [--window 0] [--cpuprofile out.cpuprofile]
//        [--freeze] [--rollbacks undone.jsonl]
//
// Each game is src/ai/selfplay/opponents.ts playTrainingGame with exactly what worker.ts passes from the run's
// resolved.json: env filters, search, caps (maxTurns at trainer step --step), opponent mix, aux and hidden-card labels,
// behaviour telemetry, botRollbackFix. Schema: RIFTFORGE_SCHEMA as for the worker (2 for epyc-3).
//
// Determinism. The worker seeds its rng from the clock and shares it between its lanes; here game i has its OWN rng,
// seeded from --seed and i. Decks, engine seed, first player, opponent and every search draw of the game come from it,
// so game i is the same whatever runs beside it, provided the evaluator answers a position the same way every time:
//   hash     in-process HashEvaluator (a pseudo-random function of the position): no server needed
//   uniform  in-process UniformEvaluator(0, 0.3) as tools/perf-golden.ts (its answers depend on the evaluation count, so
//            it is only repeatable with --lanes 1)
//   server   the Python inference server (--host/--port). Repeatable when the server evaluates every request alone:
//            a CPU server with inference.maxBatch 1 (a batch's floats depend on what shares the batch).
//
// Output: one JSON line per game (stdout, or --out), then one summary line {summary: true, ...} on stdout.
// A game's hash covers: the result (winner, status, turns, actions, decisions, points, rollbacks, decks, first line of
// an error), the opponent kind and the net's seat, every recorded position as its shard record bytes (observation
// frame, z, q, policy target, trailer with aux labels, hidden-card labels) and the behaviour telemetry line. With
// --deep it also covers every step of the real game: the option key and the whole engine state after it (sorted keys).
// The summary carries wall time and this process's CPU time for the games (not the start-up), sims and evaluations.
//
// --warmup N plays N other games first (indices 900000…, never part of the output or of the times): a training worker
// lives for days, and the first minutes of a process are not what it runs at (V8 is still compiling: on this code the
// compiler threads use a third of a core for the first games, against a tenth in a worker that is hours old).
// --latency MS answers every evaluation MS milliseconds late (any backend; meant for hash): a stand-in for the round
// trip to the inference server, so that a worker's real shape can be measured without one: --lanes games in flight,
// each waiting on its evaluation while the others compute. The games are the same games (their hashes do not change).
// --window S measures a rate instead of the time for a fixed set of games: the lanes keep starting games (--from,
// --from + 1, …) for S seconds and the summary counts the evaluations answered in that time (evalsPerSec). With several
// lanes this is the figure to compare: a fixed set of games ends with one lane playing alone. Games still in flight
// when the time is up are dropped; the games that finished are in the output with their hashes as usual.
// --cpuprofile writes a V8 CPU profile of the timed games only (read it with tools/perf-cpuprofile.ts).
//
// --freeze (a check, several times slower): every state the game loop or the search gets from the environment (the real
// state after each step, every search state, every dealt world) is deep-frozen the moment it exists, so a write to a
// state after it was produced throws instead of passing unnoticed. The engine never changes a state it was given (it
// copies first), and the speed work leans on that: ex.hid and ex.known are carried from state to state by reference,
// and the replay base of a play shares the state it started from. A run with --freeze that gives the same hashes as
// one without shows that nothing on the self-play path writes to a state: a write would throw, the search would drop
// that simulation (or the game would end in an error), and the hashes would differ. `freezeErrors` in the summary
// counts the writes that were caught on their way out of the environment.
import { createHash } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector';
import type { GameState } from '../src/engine/types.ts';
import { makeRng } from '../src/engine/rng.ts';
import { loadResolved, maxTurnsAt } from '../src/ai/selfplay/config.ts';
import { makeEnv } from '../src/ai/selfplay/env.ts';
import { InferenceClient } from '../src/ai/selfplay/client.ts';
import { HashEvaluator, UniformEvaluator, type Evaluator } from '../src/ai/selfplay/evaluator.ts';
import { DeckPicker } from '../src/ai/selfplay/decks.ts';
import { drawOpponent, opponentMix, playTrainingGame } from '../src/ai/selfplay/opponents.ts';
import { encodeRecord, gameIdOf } from '../src/ai/selfplay/shards.ts';
import { BehaviourObserver } from '../src/ai/selfplay/telemetry.ts';
import type { GameObserver, RollbackNote } from '../src/ai/selfplay/game.ts';

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

/** JSON with sorted object keys (insertion order is not semantics); the immutable card db is skipped at the top. */
function canon(x: unknown, top = false): string {
  if (x === null || typeof x !== 'object') return JSON.stringify(x) ?? 'null';
  if (Array.isArray(x)) return '[' + x.map(v => (v === undefined || typeof v === 'function' ? 'null' : canon(v))).join(',') + ']';
  const o = x as Record<string, unknown>;
  const keys = Object.keys(o).filter(k => o[k] !== undefined && typeof o[k] !== 'function' && !(top && k === 'cards')).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canon(o[k])).join(',') + '}';
}

const frozen = new WeakSet<object>();
function deepFreeze(x: unknown): void {
  if (typeof x !== 'object' || x === null || frozen.has(x)) return;
  frozen.add(x);
  if (ArrayBuffer.isView(x)) return;
  Object.freeze(x);
  if (Array.isArray(x)) { for (const v of x) deepFreeze(v); return; }
  for (const k of Object.keys(x)) deepFreeze((x as Record<string, unknown>)[k]);
}
/** --freeze: freeze a game state and everything it holds, except the card definitions (shared by every state). */
function freezeState(g: GameState): void {
  frozen.add(g.cards);
  deepFreeze(g);
}
const isFreezeError = (e: unknown) => e instanceof TypeError && /read only|read-only|not extensible|Cannot (add|delete|assign|define|redefine)/.test(e.message);

/** Several inference servers serving the same weights, asked in turn. */
class RoundRobin implements Evaluator {
  private k = 0;
  private constructor(private clients: InferenceClient[]) {}
  static async connect(host: string, ports: number[], clientId: number): Promise<Evaluator> {
    const clients = await Promise.all(ports.map(port => InferenceClient.connect({ host, port, clientId })));
    return clients.length === 1 ? clients[0] : new RoundRobin(clients);
  }
  get count() { return this.clients.reduce((s, c) => s + c.count, 0); }
  evaluate(req: Parameters<Evaluator['evaluate']>[0], slot?: number, opts?: Parameters<Evaluator['evaluate']>[2]) { return this.clients[this.k++ % this.clients.length].evaluate(req, slot, opts); }
  async close() { for (const c of this.clients) await c.close(); }
}

/** --latency: the same answers, each `ms` later. */
class Delayed implements Evaluator {
  constructor(private inner: Evaluator, private ms: number) {}
  get count() { return this.inner.count; }
  async evaluate(req: Parameters<Evaluator['evaluate']>[0], slot?: number, opts?: Parameters<Evaluator['evaluate']>[2]) {
    const r = await this.inner.evaluate(req, slot, opts);
    await new Promise(res => setTimeout(res, this.ms));
    return r;
  }
  async close() { await this.inner.close?.(); }
}

async function main() {
  const runDir = arg('run');
  if (!runDir) throw new Error('--run <dir> required (a run directory with resolved.json)');
  const cfg = loadResolved(runDir);
  const games = Number(arg('games', '8')), from = Number(arg('from', '0')), lanes = Math.max(1, Number(arg('lanes', '4')));
  const baseSeed = Number(arg('seed', '1')), step = Number(arg('step', '300000'));
  const backend = arg('backend', 'server')!;
  const deep = flag('deep');
  const out = arg('out');
  const rollbacksFile = arg('rollbacks');
  if (backend === 'uniform' && lanes !== 1) throw new Error('--backend uniform is only repeatable with --lanes 1');
  const env = await makeEnv(cfg.env.kind, cfg.env);
  const freeze = flag('freeze');
  let freezeErrors = 0, unfrozenSteps = 0;
  if (freeze) {
    const e = env as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const m of ['root', 'step', 'applyAction', 'determinize']) {
      const f = e[m].bind(env);
      e[m] = (...a: unknown[]) => {
        let s: unknown;
        try { s = f(...a); }
        catch (err) { if (isFreezeError(err)) { if (freezeErrors++ === 0) process.stderr.write(`--freeze: a state was written to (env.${m}): ${(err as Error).stack}\n`); } throw err; }
        freezeState(env.game(s as never));
        return s;
      };
    }
  }
  // --ports a,b,c: several servers of the same weights, asked in turn (each evaluates a request alone, so which one
  // answers does not matter); --port: one server
  const ports = (arg('ports') ?? arg('port', String(cfg.servers.ports[0]))!).split(',').map(Number);
  const ev0: Evaluator = backend === 'hash' ? new HashEvaluator() : backend === 'uniform' ? new UniformEvaluator(0, 0.3)
    : await RoundRobin.connect(arg('host', cfg.servers.host)!, ports, 900 + (from % 90));
  const latency = Math.max(0, Number(arg('latency', '0')));
  const ev: Evaluator = latency > 0 ? new Delayed(ev0, latency) : ev0;
  const picker = new DeckPicker(cfg.decks);
  const recordAux = !!cfg.selfplay?.recordAux, recordHidden = !!cfg.selfplay?.recordHidden;
  const behaviour = !!cfg.telemetry?.behaviour, botRollbackFix = !!cfg.harness?.botRollbackFix;
  const mix = opponentMix(cfg.opponents);
  const caps = { ...cfg.caps, maxTurns: maxTurnsAt(cfg.caps, step) };
  if (out) writeFileSync(out, '');
  const emit = (line: unknown) => { const s = JSON.stringify(line) + '\n'; if (out) appendFileSync(out, s); else process.stdout.write(s); };

  let tot = { games: 0, ok: 0, timeouts: 0, errors: 0, sims: 0, decisions: 0, positions: 0, turns: 0, actions: 0, gameMs: 0 };
  let next = from, warming = false;
  const playOne = async (i: number) => {
    // everything random about game i comes from this rng (worker.ts draws the same things, in the same order, from its own)
    const rng = makeRng((baseSeed * 1000003 + i * 7919) >>> 0);
    const decks = picker.pick(rng);
    const seed = Math.floor(rng() * 2 ** 31);
    const firstPlayer = rng() < 0.5 ? 0 : 1;
    const { kind, netSeat } = drawOpponent(mix, rng);
    const gameId = gameIdOf(0, i);
    const h = createHash('sha256');
    const beh = behaviour ? new BehaviourObserver() : undefined;
    let steps = 0;
    const observer: GameObserver | undefined = deep
      ? { step(before: GameState, after: GameState, key: string) {
          steps++; h.update(key); h.update(canon(after, true)); beh?.step(before, after, key);
          if (freeze && !(Object.isFrozen(after) && Object.isFrozen(after.ex) && Object.isFrozen(after.players[0].hand) && Object.isFrozen(after.objects))) unfrozenSteps++;
        } }
      : beh;
    const t0 = performance.now();
    const undone: RollbackNote[] = [];
    const { r, positions, sims } = await playTrainingGame({ env, ev, search: cfg.search, caps, rng, decks, seed, firstPlayer, kind, netSeat,
      pointsShaping: cfg.target.pointsShaping, searchAiOptions: mix.searchAiOptions,
      ...(observer ? { observer } : {}), ...(botRollbackFix ? { botRollbackFix } : {}), ...(recordAux ? { recordAux, gameId } : {}),
      ...(recordHidden ? { recordHidden } : {}), ...(mix.bestFull ? { bestFull: true } : {}), ...(mix.bestValueTargets ? { bestValueTargets: true } : {}), captureErrorState: true,
      ...(rollbacksFile ? { onRollback: (n: RollbackNote) => { if (undone.length < 40) undone.push(n); } } : {}) });
    // --rollbacks: the undone picks of the game, as the worker logs them (outside the hash: the log reads only)
    if (rollbacksFile && r.rollbacks) appendFileSync(rollbacksFile, JSON.stringify({ i, decks: r.decks, kind, netSeat, status: r.status, turns: r.turns, rollbacks: r.rollbacks, notes: undone }) + '\n');
    const ms = performance.now() - t0;
    const { ms: _ms, error, errorState: _es, ...res } = r;
    h.update(canon({ ...res, error: error?.split('\n')[0], kind, netSeat }));
    for (const p of positions) h.update(encodeRecord(p, recordAux, recordHidden));
    if (beh) {
      const who: [string, string] = netSeat === null ? ['nn', 'nn'] : netSeat === 0 ? ['nn', kind] : [kind, 'nn'];
      h.update(canon(beh.line(r, { opp: kind, netSeat, who, t: 0 })));
    }
    tot.games++; tot.sims += sims; tot.decisions += r.decisions; tot.positions += positions.length; tot.turns += r.turns; tot.actions += r.actions; tot.gameMs += ms;
    if (r.status === 'error') tot.errors++; else if (r.status === 'timeout') tot.timeouts++; else tot.ok++;
    if (warming) return;
    emit({ i, hash: h.digest('hex').slice(0, 24), decks: r.decks, kind, netSeat, status: r.status, winner: r.winner, turns: r.turns, actions: r.actions,
      decisions: r.decisions, positions: positions.length, sims, ...(deep ? { steps } : {}), ms: Math.round(ms), ...(error ? { err: error.split('\n')[0] } : {}) });
  };
  const warmup = Math.max(0, Number(arg('warmup', '0')));
  let warmupMs = 0;
  if (warmup > 0) {
    const w0 = performance.now(), keep = tot;
    warming = true; next = 900000;
    await Promise.all(Array.from({ length: Math.min(lanes, warmup) }, async () => { while (next < 900000 + warmup) await playOne(next++); }));
    warming = false; next = from; tot = keep; for (const k of Object.keys(tot) as (keyof typeof tot)[]) tot[k] = 0;
    warmupMs = performance.now() - w0;
  }
  const profOut = arg('cpuprofile');
  let prof: Session | null = null;
  const post = (method: string, params?: object) => new Promise<any>((res, rej) => prof!.post(method as any, params as any, (e: Error | null, r: unknown) => (e ? rej(e) : res(r))));
  if (profOut) { prof = new Session(); prof.connect(); await post('Profiler.enable'); await post('Profiler.setSamplingInterval', { interval: 1000 }); await post('Profiler.start'); }
  const windowSec = Math.max(0, Number(arg('window', '0')));
  const cpu0 = process.cpuUsage(), t0 = performance.now(), evals0 = ev.count;
  if (windowSec > 0) {
    // a rate: the lanes play on until the time is up (the games in flight then are dropped with the process)
    for (let k = 0; k < lanes; k++) void (async () => { for (;;) await playOne(next++); })().catch(e => { console.error(e); process.exit(1); });
    await new Promise(res => setTimeout(res, windowSec * 1000));
    const wallMs = performance.now() - t0, cpu = process.cpuUsage(cpu0), cpuMs = (cpu.user + cpu.system) / 1000, evals = ev.count - evals0;
    if (prof && profOut) { const { profile } = await post('Profiler.stop'); writeFileSync(profOut, JSON.stringify(profile)); prof.disconnect(); }
    process.stdout.write(JSON.stringify({ summary: true, window: windowSec, backend, lanes, from, ...(latency ? { latency } : {}), ...(warmup ? { warmup, warmupMs: Math.round(warmupMs) } : {}),
      ...tot, started: next - from, evals, wallMs: Math.round(wallMs), cpuMs: Math.round(cpuMs), evalsPerSec: +(evals / (wallMs / 1000)).toFixed(2), evalsPerCpuSec: +(evals / (cpuMs / 1000)).toFixed(2) }) + '\n');
    process.exit(0);
  }
  await Promise.all(Array.from({ length: lanes }, async () => { while (next < from + games) await playOne(next++); }));
  const wallMs = performance.now() - t0, cpu = process.cpuUsage(cpu0), cpuMs = (cpu.user + cpu.system) / 1000;
  if (prof && profOut) { const { profile } = await post('Profiler.stop'); writeFileSync(profOut, JSON.stringify(profile)); prof.disconnect(); }
  process.stdout.write(JSON.stringify({ summary: true, backend, lanes, from, ...(latency ? { latency } : {}), ...(warmup ? { warmup, warmupMs: Math.round(warmupMs) } : {}), ...(freeze ? { freeze: true, freezeErrors, unfrozenSteps } : {}), ...tot, evals: ev.count - evals0, wallMs: Math.round(wallMs), cpuMs: Math.round(cpuMs),
    gamesPerSec: +(tot.games / (wallMs / 1000)).toFixed(5), simsPerCpuSec: +(tot.sims / (cpuMs / 1000)).toFixed(2), cpuMsPerSim: +(cpuMs / Math.max(1, tot.sims)).toFixed(3) }) + '\n');
  await ev.close?.();
  process.exit(0);
}

main().catch(e => { console.error(`[perf-selfplay] fatal: ${(e as Error).stack ?? e}`); process.exit(2); });
