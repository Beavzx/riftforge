// selfplay.evalCache (src/ai/selfplay/evaluator.ts CachingEvaluator; default off): a repeated network request gets its
// remembered answer.
//  1. a self-play game played through the cache is the game played without it, position for position and target for
//     target (the stand-in network answers the same request the same way), with fewer requests reaching the network
//  2. it forgets the least recently used answer first; the model slot is part of the request
//  3. requests for the hidden-card head's output are passed through and never remembered
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import { CachingEvaluator, HashEvaluator, requestKey, type EvalRequest, type EvalResult, type Evaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH, type SearchConfig } from '../../../src/ai/selfplay/config.ts';
import { playGame, SearchAgent } from '../../../src/ai/selfplay/game.ts';
import { loadDeckFile } from '../../../src/ai/selfplay/decks.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { encodeObservation } from '../../../src/ai/encode/index.ts';
import { samplePositions } from './_util.ts';
// the live run's move filters (config/train-epyc-3.yaml env)
const LIVE = { hideRuneActions: true, autoPassOwnChain: false, legendPayment: true, autoAcceptFree: true, hideIdleAdds: true, dedupOptions: true, equipGuard: false };

const D = new URL('../../../decks/', import.meta.url).pathname;
const decks = [loadDeckFile(D + 'pool-irelia.json'), loadDeckFile(D + 'home-vex.json')] as [ReturnType<typeof loadDeckFile>, ReturnType<typeof loadDeckFile>];
const search: SearchConfig = { ...DEFAULT_SEARCH, fullSims: 24, fastSims: 8, fullProb: 0.5, knownCards: true };

async function game(ev: Evaluator) {
  const env = new FactoredEnv({}, LIVE);
  const agent = new SearchAgent('nn', new FactoredEnv({}, LIVE), ev, search, DEFAULT_CAPS, { record: true, noise: true, rng: makeRng(4242) });
  const r = await playGame({ env, agents: [agent, agent], decks, seed: 991, firstPlayer: 0, caps: { ...DEFAULT_CAPS, maxTurns: 12 }, trackKnown: true });
  return { r: { ...r, ms: 0 }, positions: agent.positions.map(p => ({ actor: p.actor, policy: Array.from(p.policy), q: p.q, v0: p.v0, turn: p.turn, ply: p.ply })), sims: agent.sims, evals: agent.mcts.evals };
}

test('a game through the cache is the same game, with fewer requests to the network', async () => {
  const plainEv = new HashEvaluator(), inner = new HashEvaluator(), cached = new CachingEvaluator(inner, 4096);
  const a = await game(plainEv), b = await game(cached);
  assert.deepEqual(b, a);
  assert.ok(a.positions.length > 20, `${a.positions.length} recorded positions`);
  assert.equal(inner.count + cached.hits, plainEv.count);
  assert.equal(cached.count, inner.count);
  assert.ok(cached.hits > 0.05 * plainEv.count, `${cached.hits} of ${plainEv.count} requests were repeats`);
  // a memory of 256 requests finds nearly all of them: a repeat follows its original closely
  const inner2 = new HashEvaluator(), small = new CachingEvaluator(inner2, 256);
  assert.deepEqual(await game(small), a);
  assert.ok(small.hits >= 0.9 * cached.hits, `${small.hits} with 256 entries, ${cached.hits} with 4096`);
});

function requests(k: number): EvalRequest[] {
  const env = new FactoredEnv({}, LIVE);
  return samplePositions(11, k, 3).map(g => { const s = env.root(g), actor = env.actor(s)!; const obs = encodeObservation(g, actor); return { obs, acts: env.choices(s, actor).encode(obs) }; });
}

test('least recently used goes first; the slot is part of the request', async () => {
  const [A, B, C] = requests(3);
  assert.notEqual(requestKey(A, 0), requestKey(B, 0));
  assert.notEqual(requestKey(A, 0), requestKey(A, 1));
  const inner = new HashEvaluator(), c = new CachingEvaluator(inner, 2);
  const a1 = await c.evaluate(A, 0); await c.evaluate(B, 0);
  assert.equal(await c.evaluate(A, 0), a1); assert.equal(c.hits, 1);          // A is now the most recent
  await c.evaluate(C, 0);                                                      // B goes
  await c.evaluate(A, 0); assert.equal(c.hits, 2);
  await c.evaluate(B, 0); assert.equal(c.hits, 2); assert.equal(inner.count, 4);
  await c.evaluate(A, 1); assert.equal(c.hits, 2); assert.equal(inner.count, 5);   // another slot: another model
  assert.deepEqual(Array.from((await c.evaluate(A, 0)).logits), Array.from((await new HashEvaluator().evaluate(A)).logits));
});

test('requests for the hidden-card output are passed through', async () => {
  const [A] = requests(1);
  let asked = 0;
  const inner: Evaluator = { count: 0, async evaluate(req, _slot, opts): Promise<EvalResult> { asked++; return { value: 0.25, logits: new Float32Array(req.acts.n), ...(opts?.hid ? { hid: new Float32Array(4) } : {}) }; } };
  const c = new CachingEvaluator(inner, 8);
  assert.ok((await c.evaluate(A, 0, { hid: true })).hid);
  assert.ok((await c.evaluate(A, 0, { hid: true })).hid);
  assert.equal(asked, 2); assert.equal(c.hits, 0);
  assert.equal((await c.evaluate(A, 0)).hid, undefined);
  await c.evaluate(A, 0);
  assert.equal(asked, 3); assert.equal(c.hits, 1);
});

test('the worker: off = no trace in its stats; on = it plays, and counts the requests it did not send', { timeout: 600_000 }, async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const ROOT = join(import.meta.dirname, '../../..');
  const out: { stats: Record<string, number>; shards: string[] }[] = [];
  for (const cache of [0, 4096]) {
    const d = mkdtempSync(join(tmpdir(), 'worker-evalcache-'));
    try {
      const s = { ...DEFAULT_SEARCH, fullSims: 12, fastSims: 6, fullProb: 0.5, maxConsidered: 4 };
      writeFileSync(join(d, 'resolved.json'), JSON.stringify({
        runName: 't', runDir: d, repoRoot: ROOT, seed: 3,
        decks: { mode: 'pool', allowMirror: true, pool: ['home-vex', 'home-mordekaiser'].map(n => join(ROOT, 'decks', n + '.json')) },
        caps: { ...DEFAULT_CAPS, maxTurns: 8 }, search: s, evalSearch: s,
        workers: { count: 1, concurrentGames: 1, gamesPerShard: 1, statsEverySec: 10 }, servers: { host: '127.0.0.1', ports: [1] },
        env: { kind: 'factored', hideRuneActions: true }, target: { pointsShaping: 0 },
        eval: { gamesPerOpponent: 2, opponents: ['bot'], concurrentGames: 1 },
        ...(cache ? { selfplay: { evalCache: cache } } : {}),
      }));
      execFileSync(process.execPath, ['--import', 'tsx', join(ROOT, 'src/ai/selfplay/worker.ts'), '--run', d, '--id', '0', '--backend', 'inproc', '--games', '2'], { cwd: ROOT, stdio: 'pipe' });
      const stats = JSON.parse(readFileSync(join(d, 'workers', 'w000.json'), 'utf8'));
      out.push({ stats, shards: readdirSync(join(d, 'shards')).sort().map(f => { const b = readFileSync(join(d, 'shards', f)); return `${f} ${b.length} ${createHash('sha1').update(b).digest('hex').slice(0, 12)}`; }) });
    } finally { rmSync(d, { recursive: true, force: true }); }
  }
  const [off, on] = out;
  assert.equal(off.stats.errors, 0); assert.equal(on.stats.errors, 0);
  assert.ok(!('evalHits' in off.stats));
  // (a worker's games are not repeatable from run to run, so the shards are not compared: test 1 compares a game)
  assert.ok(off.shards.length > 0 && on.shards.length > 0);
  assert.equal(on.stats.games, off.stats.games);
  assert.ok(on.stats.evalHits > 0.03 * on.stats.evals, `evalHits ${on.stats.evalHits} of ${on.stats.evals} requests sent`);
});
