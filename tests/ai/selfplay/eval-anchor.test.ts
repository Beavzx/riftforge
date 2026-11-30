// epyc-3 WP6 (docs/ai/epyc-3-spec.md §3.5, §6.3): the anchor eval opponent `epyc2` (slot 3), eval opponent name
// validation, the encoder-schema check, and per-opponent perGame results. Runs tools/train-eval.ts with an in-process
// evaluator (no server); the slot-3 round trip needs the epyc-3 inference server (WP3) and is skipped before it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { DEFAULT_CAPS, DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { anchorSlot, InferenceClient, SLOT_ANCHOR } from '../../../src/ai/selfplay/client.ts';
import { HashEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { ANCHOR_OPPONENTS, checkEvalOpponents, checkSchemaEnv, isEvalOpponent } from '../../../tools/train-eval.ts';
import { encodeActions, encodeObservation } from '../../../src/ai/encode/index.ts';
import { getLegalActions } from '../../../src/engine/index.ts';
import { samplePositions } from './_util.ts';

const ROOT = join(import.meta.dirname, '../../..');

test('eval opponent names: the epyc-3 line-up and the older ones pass, typos fail before any game', () => {
  for (const ok of ['epyc2', 'anchor', 'searchai:strong', 'searchai', 'bot', 'best', 'searchai:4x', 'searchai:2.5x', 'raw', 'net:96'])
    assert.ok(isEvalOpponent(ok), ok);
  for (const bad of ['epyc-2', 'searchai:0x', 'searchai:4', 'strong', 'net:', 'Best', ''])
    assert.ok(!isEvalOpponent(bad), bad);
  assert.deepEqual([...ANCHOR_OPPONENTS], ['epyc2', 'anchor']);
  checkEvalOpponents(['epyc2', 'searchai:strong', 'searchai', 'bot']);
  assert.throws(() => checkEvalOpponents(['searchai', 'epyc-2', 'bott']), /unknown eval opponent\(s\) epyc-2, bott/);
});

test('encoder schema: the run (resolved.json encoder.schema, absent = 1) must match RIFTFORGE_SCHEMA', () => {
  checkSchemaEnv({}, undefined);
  checkSchemaEnv({}, '1');
  checkSchemaEnv({ encoder: { schema: 2 } }, '2');
  assert.throws(() => checkSchemaEnv({ runName: 'epyc-3', encoder: { schema: 2 } }, undefined), /RIFTFORGE_SCHEMA=2/);
  assert.throws(() => checkSchemaEnv({}, '2'), /RIFTFORGE_SCHEMA=1/);
});

test('anchorSlot: slot 3 from a 4-slot server, refused by an older 3-slot server, in-process evaluators pass', () => {
  assert.equal(SLOT_ANCHOR, 3);
  const client = (n: number) => Object.assign(Object.create(InferenceClient.prototype) as InferenceClient, { nSlots: n });
  assert.equal(anchorSlot(client(4)), 3);
  assert.throws(() => anchorSlot(client(3)), /no anchor slot/);
  assert.equal(anchorSlot(new HashEvaluator()), 3);
});

function runDir(evalOver: Record<string, unknown>, maxTurns: number, extra: Record<string, unknown> = {}): string {
  const d = mkdtempSync(join(tmpdir(), 'eval-anchor-test-'));
  const search = { ...DEFAULT_SEARCH, fullSims: 4, fastSims: 4, fullProb: 1, maxConsidered: 4 };
  writeFileSync(join(d, 'resolved.json'), JSON.stringify({
    runName: 't', runDir: d, repoRoot: ROOT, seed: 5,
    decks: { mode: 'pool', allowMirror: true, pool: ['home-vex', 'home-azir', 'home-rek-sai', 'home-mordekaiser'].map(n => join(ROOT, 'decks', n + '.json')) },
    caps: { ...DEFAULT_CAPS, maxTurns }, search, evalSearch: search,
    workers: { count: 1, concurrentGames: 1, gamesPerShard: 1, statsEverySec: 10 }, servers: { host: '127.0.0.1', ports: [1] },
    env: { kind: 'factored', hideRuneActions: true, autoPassOwnChain: false }, target: { pointsShaping: 0 },
    eval: { gamesPerOpponent: 4, opponents: ['epyc2', 'bot'], gamesByOpponent: { epyc2: 4, bot: 2 }, concurrentGames: 2, searchAiOptions: {}, dealSeed: 1, rngPerGame: true, ...evalOver },
    ...extra,
  }));
  return d;
}

const env = () => { const e = { ...process.env }; delete e.RIFTFORGE_SCHEMA; return e; };

test('epyc2 plays as an eval opponent (eval.gamesByOpponent counts, perGame per opponent), sharded too', { timeout: 900_000 }, () => {
  const dir = runDir({}, 4);
  try {
    const run = (out: string, args: string[]) => {
      execFileSync(process.execPath, ['--import', 'tsx', join(ROOT, 'tools/train-eval.ts'), '--run', dir, '--step', '0', '--backend', 'inproc-hash', '--out', join(dir, out), ...args],
        { cwd: ROOT, stdio: 'pipe', env: env() });
      return JSON.parse(readFileSync(join(dir, out), 'utf8')) as { step: number; results: { opponent: string; games: number; errors: number; perGame: { k: number; result: string; turns: number }[] }[] };
    };
    const one = run('one.json', ['--procs', '1', '--concurrent', '2']);
    assert.deepEqual(one.results.map(r => [r.opponent, r.games, r.errors, r.perGame.length]), [['epyc2', 4, 0, 4], ['bot', 2, 0, 2]]);
    for (const r of one.results) assert.deepEqual(r.perGame.map(g => g.k).sort(), [...Array(r.games).keys()], r.opponent);
    const two = run('two.json', ['--procs', '2']);
    const games = (res: typeof one, opp: string) => [...res.results.find(r => r.opponent === opp)!.perGame].sort((a, b) => a.k - b.k);
    for (const opp of ['epyc2', 'bot']) assert.deepEqual(games(two, opp), games(one, opp), opp);   // eval.rngPerGame
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('train-eval refuses an unknown opponent and a schema mismatch before playing', () => {
  const dir = runDir({}, 4);
  const v2 = runDir({}, 4, { encoder: { schema: 2 } });
  try {
    const r = spawnSync(process.execPath, ['--import', 'tsx', join(ROOT, 'tools/train-eval.ts'), '--run', dir, '--backend', 'inproc-hash', '--opponents', 'epyc2,searchia', '--procs', '1'],
      { cwd: ROOT, encoding: 'utf8', env: env() });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /unknown eval opponent\(s\) searchia/);
    assert.ok(!existsSync(join(dir, 'eval', 'step-0.json')));
    const s = spawnSync(process.execPath, ['--import', 'tsx', join(ROOT, 'tools/train-eval.ts'), '--run', v2, '--backend', 'inproc-hash', '--procs', '1'],
      { cwd: ROOT, encoding: 'utf8', env: env() });
    assert.equal(s.status, 2);
    assert.match(s.stderr, /RIFTFORGE_SCHEMA=2/);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(v2, { recursive: true, force: true }); }
});

// ---- slot 3 on the mock inference server (WP3: the mock serves slot 3 and advertises 4 slots only when the run has
// ckpt/anchor.pt; --mock-slot-value answers value = slot × 0.1)
const VENV_PY = join(ROOT, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const PY = existsSync(VENV_PY) ? VENV_PY : process.platform === 'win32' ? 'python' : 'python3';
const hasPy = spawnSync(PY, ['-c', 'import numpy, yaml'], { encoding: 'utf8' }).status === 0;
// 4 with WP3's mock (anchor=True); a mock without anchor support fails the probe (0) and the test is skipped
const mockSlots = hasPy ? Number(spawnSync(PY, ['-c', 'from riftzero.mock_backend import MockBackend; print(MockBackend(anchor=True).n_slots)'],
  { encoding: 'utf8', env: { ...process.env, PYTHONPATH: join(ROOT, 'python') } }).stdout.trim() || 0) || 0 : 0;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer(); s.unref(); s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
}

async function mockServer(dir: string, port: number): Promise<ChildProcess> {
  const srv = spawn(PY, ['-m', 'riftzero.infer_server', '--run', dir, '--port', String(port), '--backend', 'mock', '--mock-slot-value'],
    { cwd: ROOT, env: { ...process.env, PYTHONPATH: join(ROOT, 'python') }, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start')), 20000);
    srv.stdout!.on('data', d => { if (String(d).includes('serving')) { clearTimeout(t); resolve(); } });
    srv.on('exit', c => { clearTimeout(t); reject(new Error(`server exited ${c}`)); });
  });
  return srv;
}

test('mock server: the anchor slot (3) answers with its own model; without anchor.pt the eval fails at connect', {
  skip: !hasPy ? 'python3 with numpy+pyyaml not available' : mockSlots < 4 ? `mock backend offers ${mockSlots} slots: needs WP3's anchor slot` : false,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rfrun-anchor-'));
  let srv: ChildProcess | null = null;
  try {
    const r = spawnSync(process.execPath, ['--import', 'tsx', join(ROOT, 'tools/train-schema.ts'), '--out', dir], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const cfg = spawnSync(PY, ['-c', `import json,sys; sys.path.insert(0, ${JSON.stringify(join(ROOT, 'python'))}); from riftzero.config import DEFAULTS; print(json.dumps(DEFAULTS))`], { encoding: 'utf8' });
    writeFileSync(join(dir, 'config.json'), cfg.stdout);
    // no ckpt/anchor.pt: 3 slots advertised, and the anchor opponent is refused at connect time
    const port0 = await freePort();
    srv = await mockServer(dir, port0);
    const c0 = await InferenceClient.connect({ port: port0, retries: 5 });
    assert.equal(c0.nSlots, 3);
    assert.throws(() => anchorSlot(c0), /no anchor slot/);
    await c0.close(); srv.kill();
    // with ckpt/anchor.pt (the launcher's eval.anchor copy): 4 slots, slot 3 answers
    mkdirSync(join(dir, 'ckpt'), { recursive: true });
    writeFileSync(join(dir, 'ckpt', 'anchor.pt'), 'mock anchor');
    const port = await freePort();
    srv = await mockServer(dir, port);
    const c = await InferenceClient.connect({ port, retries: 5 });
    assert.ok(c.nSlots >= 4);
    const g = samplePositions(4, 1)[0]; const p = g.pending!.player; const legal = getLegalActions(g, p);
    const obs = encodeObservation(g, p); const req = { obs, acts: encodeActions(g, p, legal, obs) };
    const [latest, anchor] = await Promise.all([c.evaluate(req, 0), c.evaluate(req, anchorSlot(c))]);
    assert.equal(latest.value, 0);
    assert.ok(Math.abs(anchor.value - 0.3) < 1e-6, String(anchor.value));
    await c.close();
  } finally { srv?.kill(); rmSync(dir, { recursive: true, force: true }); }
});
