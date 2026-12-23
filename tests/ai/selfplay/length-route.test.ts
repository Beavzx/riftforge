// inference.route: length (src/ai/selfplay/client.ts LengthRouter; default off, see client-golden.test.ts for "off").
//  1. thresholds cut a histogram of lengths into equal request counts
//  2. a routed request is the request a plain client writes (same bytes but for the request id), on the connection of
//     its length band; with no fixed bands the first requests go round and the bands then follow the lengths seen
//  3. against two real (mock) inference servers every request is answered, by the server of its band
//  4. the worker: resolved.json servers.route = length -> it connects to every server and reports where requests went
// Ports 48220-48227 (job N5's range).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InferenceClient, LengthRouter, lengthThresholds, readServerLengths, ROUTE_RECALC, ROUTE_SHARED_MAX_AGE_MS, ROUTE_WARMUP } from '../../../src/ai/selfplay/client.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { goldenRequests, recordingServer } from './_client-util.ts';
import { evalPorts } from '../../../tools/train-eval.ts';

const ROOT = join(import.meta.dirname, '../../..');
const VENV_PY = join(ROOT, '.venv', 'bin/python');
const PY = existsSync(VENV_PY) ? VENV_PY : 'python3';
const hasPy = spawnSync(PY, ['-c', 'import numpy, yaml'], { encoding: 'utf8' }).status === 0;

/** the share of the work (rows + 1 per request) each band gets under thresholds `th` */
function workShares(h: number[], th: number[]): number[] {
  const out = new Array(th.length + 1).fill(0); let tot = 0;
  h.forEach((c, n) => { const w = c * (n + 1); out[th.filter(t => n >= t).length] += w; tot += w; });
  return out.map(x => x / tot);
}

test('thresholds: equal work per band, equal lengths stay together', () => {
  const h = new Array(256).fill(0);
  for (let n = 50; n < 90; n++) h[n] = 10;                    // 400 requests, lengths 50..89
  const th = lengthThresholds(h, 4);
  assert.equal(th.length, 3);
  assert.ok(th[0] > 60 && th[0] <= 62 && th[1] > 70 && th[1] <= 73 && th[2] > 80 && th[2] <= 82, `a long request is more work, so the cuts sit above the quartiles 60/70/80: ${th}`);
  for (const sh of workShares(h, th)) assert.ok(Math.abs(sh - 0.25) < 0.02, `work shares ${workShares(h, th)}`);
  assert.deepEqual(lengthThresholds(h, 1), []);
  assert.equal(lengthThresholds(h, 2).length, 1);
  const one = new Array(256).fill(0); one[64] = 1000; one[70] = 10;   // nearly all one length: it cannot be cut
  const t1 = lengthThresholds(one, 4);
  const band = (n: number) => t1.filter(t => n >= t).length;
  assert.equal(workShares(one, t1).filter(x => x > 0.9).length, 1, 'one length, one band');
  assert.ok(band(70) >= band(64));
});

/** the RFO1 frames a recording server got on one connection (without the HELLO), tag ids zeroed */
function frames(conn: Buffer[]): Buffer[] {
  const all = Buffer.concat(conn); const out: Buffer[] = [];
  let off = 0; let first = true;
  while (off + 4 <= all.length) {
    const n = all.readUInt32LE(off); const f = Buffer.from(all.subarray(off + 4, off + 4 + n)); off += 4 + n;
    if (first) { first = false; continue; }
    f.writeUInt32LE(f.readUInt32LE(12) & 0xff000000, 12);   // header word 3 = tag: keep the slot, drop the request id
    out.push(f);
  }
  return out;
}
const settle = async (want: () => boolean) => { for (let i = 0; i < 300 && !want(); i++) await new Promise(r => setTimeout(r, 10)); };

test('a routed request is the plain request, on the connection of its band', async () => {
  const reqs = goldenRequests();
  const lens = reqs.map(r => r.obs.nEntities);
  const sorted = [...lens].sort((a, b) => a - b);
  const bands = [sorted[Math.floor(sorted.length / 3)], sorted[Math.floor(2 * sorted.length / 3)]];
  assert.ok(bands[0] < bands[1], `test positions need three length bands (${sorted})`);
  const plainSrv = await recordingServer();
  const plain = await InferenceClient.connect({ port: plainSrv.port, clientId: 7, retries: 2 });
  const srvs = [await recordingServer(), await recordingServer(), await recordingServer()];
  const router = await LengthRouter.connect({ clientId: 7, retries: 2 }, srvs.map(s => s.port), bands);
  reqs.forEach((r, i) => {
    plain.evaluate(r, i % 3, i % 8 === 5 ? { hid: true } : undefined).catch(() => {});
    router.evaluate(r, i % 3, i % 8 === 5 ? { hid: true } : undefined).catch(() => {});
  });
  await settle(() => frames(plainSrv.conns[0] ?? []).length === reqs.length && srvs.reduce((n, s) => n + frames(s.conns[0] ?? []).length, 0) === reqs.length);
  const want = frames(plainSrv.conns[0]);
  const got = srvs.map(s => frames(s.conns[0]));
  const next = [0, 0, 0];
  reqs.forEach((r, i) => {
    const b = bands.filter(t => lens[i] >= t).length;
    assert.ok(got[b][next[b]], `request ${i} (length ${lens[i]}) is missing on server ${b}`);
    assert.ok(got[b][next[b]++].equals(want[i]), `request ${i}: the routed bytes differ from the plain client's`);
  });
  assert.deepEqual(router.sent, got.map(g => g.length));
  assert.ok(router.sent.every(n => n > 0), `every band is used (${router.sent})`);
  assert.equal(router.count, reqs.length);
  assert.throws(() => new LengthRouter(router.clients, [60]), /routeBands needs 2 thresholds/);
  await plain.close(); await router.close(); await plainSrv.close(); for (const s of srvs) await s.close();
});

test('no fixed bands: the first requests go round, then the bands follow the lengths seen', () => {
  const sent: number[][] = [[], [], [], []];
  const fake = sent.map(list => ({ count: 0, nSlots: 3, inFlight: 0, isClosed: false, close: async () => {},
    evaluate(req: { obs: { nEntities: number } }) { list.push(req.obs.nEntities); return Promise.resolve({ value: 0, logits: new Float32Array(0) }); } }));
  const r = new LengthRouter(fake as unknown as InferenceClient[]);
  let x = 7; const len = () => { x = (x * 1103515245 + 12345) & 0x7fffffff; return 50 + (x >>> 8) % 40; };   // 50..89
  const req = (n: number) => ({ obs: { nEntities: n }, acts: {} }) as never;
  for (let i = 0; i < ROUTE_WARMUP - 1; i++) void r.evaluate(req(len()));
  assert.equal(r.thresholds, null);
  assert.deepEqual(sent.map(s => s.length), [256, 256, 256, 255]);          // in turn while it has no bands
  void r.evaluate(req(len()));
  assert.equal(r.thresholds!.length, 3);
  const th1 = [...r.thresholds!];
  assert.ok(Math.abs(th1[0] - 61) <= 2 && Math.abs(th1[1] - 71) <= 2 && Math.abs(th1[2] - 81) <= 2, `equal-work cuts of 50..89: ${th1}`);
  for (const s of sent) s.length = 0;
  for (let i = 0; i < 2000; i++) void r.evaluate(req(len()));
  sent.forEach((s, b) => {
    assert.ok(s.length > 380 && s.length < 620, `band ${b} got ${s.length} of 2000`);
    assert.ok(s.every(n => (b === 0 || n >= th1[b - 1]) && (b === 3 || n < th1[b])), `band ${b} holds only its lengths`);
  });
  // the pool drifts 20 rows up: the bands follow at the next recomputations
  for (let i = 0; i < 40 * ROUTE_RECALC; i++) void r.evaluate(req(len() + 20));
  assert.ok(r.thresholds![1] > th1[1] + 10, `bands moved with the lengths: ${th1} -> ${r.thresholds}`);
  assert.equal(r.sent.reduce((a, b) => a + b, 0), ROUTE_WARMUP + 2000 + 40 * ROUTE_RECALC);
  // the servers' shared counts take over, at once, and the worker's own counts no longer move the bands
  const sharedHist = new Array(256).fill(0); for (let n = 30; n < 50; n++) sharedHist[n] = 500;
  r.setShared(null); assert.equal(r.shared, false);
  r.setShared(sharedHist);
  assert.equal(r.shared, true);
  const th2 = [...r.thresholds!];
  assert.ok(th2[0] > 30 && th2[2] < 50, `cut at the shared lengths 30..49: ${th2}`);
  for (let i = 0; i < 2 * ROUTE_RECALC; i++) void r.evaluate(req(len()));
  assert.deepEqual(r.thresholds, th2);
  // fixed bands never move
  const f = new LengthRouter(fake as unknown as InferenceClient[], [60, 70, 80]);
  f.setShared(sharedHist);
  assert.deepEqual(f.thresholds, [60, 70, 80]); assert.equal(f.shared, false);
});

test('the hold: a routed worker keeps to its own server for its first minutes', () => {
  const sent: number[][] = [[], [], []];
  const fake = sent.map(list => ({ count: 0, nSlots: 3, inFlight: 0, isClosed: false, close: async () => {},
    evaluate(req: { obs: { nEntities: number } }) { list.push(req.obs.nEntities); return Promise.resolve({ value: 0, logits: new Float32Array(0) }); } }));
  let clock = 1_000_000;
  const r = new LengthRouter(fake as unknown as InferenceClient[], [60, 80], { home: 1, ms: 600_000 }, () => clock);
  const req = (n: number) => ({ obs: { nEntities: n }, acts: {} }) as never;
  for (const n of [40, 70, 95, 50]) void r.evaluate(req(n));
  assert.equal(r.holding, true);
  assert.deepEqual(sent.map(s => s.length), [0, 4, 0]);                 // everything to its own server, as unrouted
  clock += 599_999; void r.evaluate(req(40)); assert.deepEqual(sent.map(s => s.length), [0, 5, 0]);
  clock += 1; assert.equal(r.holding, false);
  for (const n of [40, 70, 95]) void r.evaluate(req(n));
  assert.deepEqual(sent.map(s => s.length), [1, 6, 1]);                 // then by length
  assert.deepEqual(r.sent, [1, 6, 1]);
  // no hold given, or 0 ms: routed from the first request
  assert.equal(new LengthRouter(fake as unknown as InferenceClient[], [60, 80], { home: 1, ms: 0 }).holding, false);
  assert.equal(new LengthRouter(fake as unknown as InferenceClient[], [60, 80]).holding, false);
});

test('the servers\' shared counts: summed over the servers; missing, stale or thin = none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rfhist-'));
  try {
    mkdirSync(join(dir, 'servers'));
    const now = Date.now();
    const hist = (at: number, n: number) => { const h = new Array(256).fill(0); h[at] = n; return h; };
    const put = (port: number, lenHist: number[] | undefined, age = 0) => writeFileSync(join(dir, 'servers', `s${port}.json`), JSON.stringify({ requests: 1, updated: (now - age) / 1000, ...(lenHist ? { lenHist } : {}) }));
    assert.equal(readServerLengths(dir, [1, 2], now), null);                      // no files yet
    put(1, hist(60, 1500)); put(2, hist(80, 1500));
    const h = readServerLengths(dir, [1, 2], now)!;
    assert.equal(h[60], 1500); assert.equal(h[80], 1500); assert.equal(h.reduce((a, b) => a + b, 0), 3000);
    assert.deepEqual(lengthThresholds(h, 2), [80]);                               // two lengths, two bands: 60 below the cut, 80 at it
    put(2, hist(80, 1500), ROUTE_SHARED_MAX_AGE_MS + 1000);
    assert.equal(readServerLengths(dir, [1, 2], now), null);                      // one server's file is stale
    put(2, undefined);
    assert.equal(readServerLengths(dir, [1, 2], now), null);                      // a server that keeps no counts (route off there)
    put(1, hist(60, 200)); put(2, hist(80, 100));
    assert.equal(readServerLengths(dir, [1, 2], now), null);                      // too few requests to cut
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function makeRun(extra: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'rfroute-'));
  const r = spawnSync(process.execPath, ['--import', 'tsx', join(ROOT, 'tools/train-schema.ts'), '--out', dir], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const cfg = spawnSync(PY, ['-c', `import json,sys; sys.path.insert(0, ${JSON.stringify(join(ROOT, 'python'))}); from riftzero.config import DEFAULTS; print(json.dumps(DEFAULTS))`], { encoding: 'utf8' });
  const c = JSON.parse(cfg.stdout); Object.assign(c.inference, extra);
  writeFileSync(join(dir, 'config.json'), JSON.stringify(c));
  return dir;
}
async function startServer(dir: string, port: number): Promise<ChildProcess> {
  const p = spawn(PY, ['-m', 'riftzero.infer_server', '--run', dir, '--port', String(port), '--backend', 'mock', '--mock-slot-value', '--stats-every', '0.3'],
    { cwd: ROOT, env: { ...process.env, PYTHONPATH: join(ROOT, 'python'), CUDA_VISIBLE_DEVICES: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start')), 30000);
    p.stdout!.on('data', d => { if (String(d).includes('serving')) { clearTimeout(t); resolve(); } });
    p.on('exit', c => { clearTimeout(t); reject(new Error(`server exited ${c}`)); });
  });
  return p;
}
const serverStats = (dir: string, port: number) => JSON.parse(readFileSync(join(dir, 'servers', `s${port}.json`), 'utf8'));

test('two mock servers: every request is answered, by the server of its band', { skip: !hasPy && 'python3 with numpy+pyyaml not available' }, async () => {
  const dir = makeRun(); const ports = [48220, 48221];
  const srvs = [await startServer(dir, ports[0]), await startServer(dir, ports[1])];
  try {
    const reqs = goldenRequests();
    const lens = reqs.map(r => r.obs.nEntities);
    const mid = [...lens].sort((a, b) => a - b)[Math.floor(lens.length / 2)];
    const router = await LengthRouter.connect({ retries: 5 }, ports, [mid]);
    assert.equal(router.nSlots, 3);
    const N = 400;
    const res = await Promise.all(Array.from({ length: N }, (_, i) => router.evaluate(reqs[i % reqs.length], i % 2)));
    res.forEach((r, i) => {
      assert.equal(r.logits.length, reqs[i % reqs.length].acts.n);
      assert.ok(Math.abs(r.value - (i % 2) * 0.1) < 1e-6, `request ${i}: slot ${i % 2} answered ${r.value}`);
    });
    const low = Array.from({ length: N }, (_, i) => lens[i % reqs.length]).filter(n => n < mid).length;
    assert.deepEqual(router.sent, [low, N - low]);
    await router.close();
    await new Promise(r => setTimeout(r, 900));
    const st = ports.map(p => serverStats(dir, p));
    assert.deepEqual(st.map(s => s.requests), [low, N - low]);
    // the short band's server never pads past the threshold
    assert.ok(st[0].paddedRows <= st[0].requests * (mid - 1) && st[0].rows <= st[0].paddedRows, JSON.stringify(st[0]));
    assert.ok(st[1].rows >= st[1].requests * mid);
  } finally { for (const s of srvs) s.kill(); rmSync(dir, { recursive: true, force: true }); }
});

test('the worker: servers.route length -> one connection per server, and it says where its requests went', { skip: !hasPy && 'python3 with numpy+pyyaml not available', timeout: 600_000 }, async () => {
  const dir = makeRun(); const ports = [48222, 48223];
  const srvs = [await startServer(dir, ports[0]), await startServer(dir, ports[1])];
  try {
    const s = { ...DEFAULT_SEARCH, fullSims: 12, fastSims: 6, fullProb: 0.5, maxConsidered: 4 };
    const out: Record<string, unknown>[] = [];
    for (const route of [false, true]) {
      writeFileSync(join(dir, 'resolved.json'), JSON.stringify({
        runName: 't', runDir: dir, repoRoot: ROOT, seed: 3,
        decks: { mode: 'pool', allowMirror: true, pool: ['home-vex', 'home-mordekaiser'].map(n => join(ROOT, 'decks', n + '.json')) },
        caps: { ...DEFAULT_CAPS, maxTurns: 8 }, search: s, evalSearch: s,
        workers: { count: 1, concurrentGames: 2, gamesPerShard: 1, statsEverySec: 10 },
        servers: { host: '127.0.0.1', ports, ...(route ? { route: 'length', routeHoldSec: 0 } : {}) },
        env: { kind: 'factored', hideRuneActions: true }, target: { pointsShaping: 0 },
        eval: { gamesPerOpponent: 2, opponents: ['bot'], concurrentGames: 1 },
      }));
      const before = ports.map(p => { try { return serverStats(dir, p).requests as number; } catch { return 0; } });
      execFileSync(process.execPath, ['--import', 'tsx', join(ROOT, 'src/ai/selfplay/worker.ts'), '--run', dir, '--id', '1', '--games', '4'], { cwd: ROOT, stdio: 'pipe' });
      await new Promise(r => setTimeout(r, 900));
      const st = JSON.parse(readFileSync(join(dir, 'workers', 'w001.json'), 'utf8'));
      out.push({ st, got: ports.map((p, i) => serverStats(dir, p).requests - before[i]) });
    }
    const [off, on] = out as { st: Record<string, unknown> & { evals: number; games: number; errors: number }; got: number[] }[];
    assert.equal(off.st.errors, 0); assert.equal(on.st.errors, 0);
    assert.equal(off.st.games, 4); assert.equal(on.st.games, 4);
    assert.ok(!('routeSent' in off.st) && !('routeBands' in off.st), 'off: no trace in the stats');
    assert.deepEqual(off.got, [0, off.st.evals]);                      // worker 1 of 2 servers: the second, all of it
    assert.deepEqual(on.st.routeSent, on.got);
    assert.equal(on.got[0] + on.got[1], on.st.evals);
    assert.ok(on.got[0] > 0.2 * on.st.evals && on.got[1] > 0.2 * on.st.evals, `both servers used: ${on.got}`);
    // fewer requests than the warm-up: still going round, no bands yet
    if (on.st.evals >= ROUTE_WARMUP) assert.equal((on.st.routeBands as number[]).length, 1); else assert.equal(on.st.routeBands, null);
  } finally { for (const s of srvs) s.kill(); rmSync(dir, { recursive: true, force: true }); }
});

test('eval.servers: a sharded eval keeps to the first N servers; absent = all, as before', () => {
  const ports = [47000, 47001, 47002, 47003];
  assert.equal(evalPorts(ports), ports);
  assert.equal(evalPorts(ports, undefined), ports);
  assert.deepEqual(evalPorts(ports, 1), [47000]);
  assert.deepEqual(evalPorts(ports, 2), [47000, 47001]);
  assert.deepEqual(evalPorts(ports, 9), ports);
});
