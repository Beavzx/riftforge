// COACH: an inference server for the length of a review.
//
// tools/review.ts --net <checkpoint.pt | run or bundle directory> calls startServer(): it builds a private serve
// directory (encoder schema files written from THIS build, ckpt/latest.pt linked to the checkpoint, a small
// config.json), starts python/riftzero/infer_server.py on it as a child process, waits until it answers the schema
// handshake, and returns a handle whose stop() ends that child (by its PID) and removes the directory.
//
// The server never runs inside a run directory: a live training run's files are only read (the checkpoint), and the
// port is a free one picked by the OS unless given, so it cannot collide with a run's servers (47000+).
// A checkpoint trained with another encoder schema is refused by the server at load (see its log line in the error).
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { cpus, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { schema, cardIndex, staticTable } from '../src/ai/encode/index.ts';
import { InferenceClient } from '../src/ai/selfplay/client.ts';
import { ROOT } from './sim-lib.ts';

export type Device = 'auto' | 'gpu' | 'cpu';

export interface ServeOptions {
  /** a checkpoint file, or a run / bundle directory (its ckpt/step_<step>.pt, else ckpt/best.pt, else ckpt/latest.pt) */
  net: string;
  step?: number;
  /** auto: the GPU when PyTorch sees one and it is not already more than half full (a training run or another job is
   *  on it: this server must not push that out of memory), else the CPU. gpu: use it regardless, fail without CUDA.
   *  cpu: hide the GPUs from the server. */
  device?: Device;
  gpu?: number;
  /** default: a free port chosen by the OS */
  port?: number;
  /** torch threads on the CPU. Given: it wins over an OMP_NUM_THREADS in the caller's environment. Default: the
   *  caller's OMP_NUM_THREADS, else half the cores, at most 4 (see serverEnv) */
  threads?: number;
  /** default: $RIFTFORGE_PYTHON, else <repo>/.venv/bin/python, else python3 */
  python?: string;
  /** seconds to wait for the server to come up (default 240: a cold torch import and CUDA start can take a minute) */
  timeoutSec?: number;
  keepDir?: boolean;
  /** tests only: 'mock' serves python/riftzero/mock_backend.py (no torch, the checkpoint is not loaded) */
  backend?: 'torch' | 'mock';
  log?: (s: string) => void;
}

export interface Served {
  host: string; port: number; pid: number; dir: string;
  checkpoint: string; sha256: string;
  /** trainer step of the weights and the device they run on, as the server reports them (null: not reported) */
  step: number | null; device: string | null;
  stop(): Promise<void>;
}

/** The checkpoint file `net` names. */
export function resolveCheckpoint(netPath: string, step?: number): string {
  const p = resolve(netPath);
  if (!existsSync(p)) throw new Error(`--net ${netPath}: no such file or directory`);
  if (!statSync(p).isDirectory()) return p;
  const tries = step !== undefined ? [`ckpt/step_${step}.pt`] : ['ckpt/best.pt', 'ckpt/latest.pt'];
  for (const t of tries) if (existsSync(join(p, t))) return join(p, t);
  throw new Error(`--net ${netPath}: no ${tries.join(' or ')} in that directory`);
}

export function sha256File(path: string): Promise<string> {
  return new Promise((ok, fail) => {
    const h = createHash('sha256');
    createReadStream(path).on('data', d => h.update(d)).on('end', () => ok(h.digest('hex'))).on('error', fail);
  });
}

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = net.createServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => { const port = (s.address() as net.AddressInfo).port; s.close(() => ok(port)); });
  });
}

/** Memory in use on GPU `index` as a share of its total (nvidia-smi, read only); null when it cannot be asked. */
export function gpuMemoryUse(index = 0): { usedMiB: number; totalMiB: number; share: number } | null {
  try {
    const out = execFileSync('nvidia-smi', ['--query-gpu=memory.used,memory.total', '--format=csv,noheader,nounits', '-i', String(index)],
      { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] });
    const [used, total] = out.trim().split('\n')[0].split(',').map(x => Number(x.trim()));
    return Number.isFinite(used) && total > 0 ? { usedMiB: used, totalMiB: total, share: used / total } : null;
  } catch { return null; }
}

function pythonPath(given?: string): string {
  if (given) return given;
  if (process.env.RIFTFORGE_PYTHON) return process.env.RIFTFORGE_PYTHON;
  const venv = join(ROOT, '.venv/bin/python');
  return existsSync(venv) ? venv : 'python3';
}

const tail = (file: string, n = 12) => { try { return readFileSync(file, 'utf8').trim().split('\n').slice(-n).join('\n'); } catch { return '(no log)'; } };

/** Write what infer_server.py needs to serve one checkpoint into `dir`. */
export function writeServeDir(dir: string, checkpoint: string, o: { device: Device; gpu: number }): void {
  mkdirSync(join(dir, 'ckpt'), { recursive: true });
  const s = schema(), st = staticTable();
  writeFileSync(join(dir, 'schema.json'), JSON.stringify({ ...s, cardStaticFile: 'card_static.f32' }, null, 1));
  writeFileSync(join(dir, 'card_static.f32'), new Uint8Array(st.rows.buffer, st.rows.byteOffset, st.rows.byteLength));
  writeFileSync(join(dir, 'card_index.json'), JSON.stringify({ firstCardIdx: s.cards.firstCardIdx, ids: cardIndex().ids }));
  // one request at a time per decision in flight: do not wait for a batch to fill; never reload during a review
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ inference: {
    backend: 'torch', host: '127.0.0.1', gpus: [o.gpu], maxBatch: 64, batchTimeoutMs: 0.2, dtype: 'bf16', reloadEverySec: 1e9,
    memoryFraction: 0, allowCpu: o.device !== 'gpu',
  } }, null, 1));
  const link = join(dir, 'ckpt/latest.pt');
  try { symlinkSync(checkpoint, link); } catch { copyFileSync(checkpoint, link); }
}

/** Default torch threads for a CPU server: half the cores, at most 4. More is not safer: measured on the EPYC with
 *  every core busy (2026-11-30, medium model, one request at a time), 8 threads answered in 155-290 ms where 1 to 4
 *  threads took 23-43 ms, because a preempted thread stalls the other seven at every parallel region. */
export const defaultCpuThreads = (cores = cpus().length) => Math.max(1, Math.min(4, Math.floor(cores / 2)));

/** The environment the server process gets. `cpu` hides the GPUs. Unless the GPU is demanded, the torch thread count
 *  is set: an explicit `threads` always (also over an OMP_NUM_THREADS the caller's shell exports), otherwise the
 *  caller's own setting is kept and only a missing one gets the default. */
export function serverEnv(base: NodeJS.ProcessEnv, device: Device, threads?: number, cores = cpus().length): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, PYTHONPATH: join(ROOT, 'python') + (base.PYTHONPATH ? `:${base.PYTHONPATH}` : '') };
  if (device === 'cpu') env.CUDA_VISIBLE_DEVICES = '';
  if (device !== 'gpu') {
    if (threads !== undefined) {
      if (!(Number.isInteger(threads) && threads >= 1)) throw new Error(`--threads must be a whole number of at least 1 (got ${threads})`);
      env.OMP_NUM_THREADS = env.MKL_NUM_THREADS = String(threads);
    } else { const n = String(defaultCpuThreads(cores)); env.OMP_NUM_THREADS ??= n; env.MKL_NUM_THREADS ??= n; }
  }
  return env;
}

export async function startServer(o: ServeOptions): Promise<Served> {
  const log = o.log ?? (() => {});
  let device = o.device ?? 'auto';
  if (device === 'auto') {
    const m = gpuMemoryUse(o.gpu ?? 0);
    if (m && m.share > 0.5) {
      log(`[coach-server] GPU ${o.gpu ?? 0} is in use (${m.usedMiB} of ${m.totalMiB} MiB): serving on the CPU. --device gpu uses it anyway.`);
      device = 'cpu';
    }
  }
  const env = serverEnv(process.env, device, o.threads);   // before anything is created: a bad --threads leaves nothing behind
  const checkpoint = resolveCheckpoint(o.net, o.step);
  const sha256 = await sha256File(checkpoint);
  const port = o.port ?? await freePort();
  const dir = mkdtempSync(join(tmpdir(), 'riftforge-coach-'));
  writeServeDir(dir, checkpoint, { device, gpu: o.gpu ?? 0 });
  const logFile = join(dir, 'server.log');
  const fd = openSync(logFile, 'a');
  const args = ['-m', 'riftzero.infer_server', '--run', dir, '--port', String(port), '--backend', o.backend ?? 'torch', '--stats-every', '1',
    ...(o.gpu !== undefined ? ['--gpu', String(o.gpu)] : [])];
  const child: ChildProcess = spawn(pythonPath(o.python), args, { cwd: ROOT, env, stdio: ['ignore', fd, fd] });
  let exited: number | null | 'error' = null, gone = false;
  child.once('exit', code => { exited = code; gone = true; });
  child.once('error', () => { exited = 'error'; gone = true; });
  const pid = child.pid ?? -1;
  let stopped = false;
  const kill = () => { if (!gone && pid > 0) { try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ } } };
  // the process ending for any reason (also Ctrl-C) takes the server with it
  const onExit = () => { kill(); if (!o.keepDir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } } };
  const onSignal = () => process.exit(130);
  process.once('exit', onExit);
  process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal);
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    process.removeListener('exit', onExit);
    process.removeListener('SIGINT', onSignal); process.removeListener('SIGTERM', onSignal);
    kill();
    for (let i = 0; i < 50 && !gone; i++) await new Promise(r => setTimeout(r, 100));
    if (!gone && pid > 0) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    if (!o.keepDir) rmSync(dir, { recursive: true, force: true });
  };
  log(`[coach-server] starting pid ${pid} on 127.0.0.1:${port} for ${checkpoint} (device ${device}; log ${logFile})`);
  try {
    const deadline = Date.now() + 1000 * (o.timeoutSec ?? 240);
    for (;;) {
      if (gone) throw new Error(`the inference server exited (${exited}) before it was ready:\n${tail(logFile)}`);
      try {
        const c = await InferenceClient.connect({ port, retries: 0, connectTimeoutMs: 2000 });
        await c.close();
        break;
      } catch (e) {
        if ((e as Error & { fatal?: boolean }).fatal) throw e;
        if (Date.now() > deadline) throw new Error(`the inference server did not come up in ${o.timeoutSec ?? 240} s:\n${tail(logFile)}`);
        await new Promise(r => setTimeout(r, 500));
      }
    }
    // what it serves: the stats file appears within a second or two of start
    let step: number | null = null, dev: string | null = null;
    const stats = join(dir, 'servers', `s${port}.json`);
    for (let i = 0; i < 40 && step === null; i++) {
      try { const j = JSON.parse(readFileSync(stats, 'utf8')); step = Number(j.slotSteps?.['0'] ?? j.step); dev = String(j.device); } catch { await new Promise(r => setTimeout(r, 250)); }
    }
    if (device === 'gpu' && dev !== null && !dev.startsWith('cuda')) throw new Error(`--device gpu, but the server runs on ${dev}`);
    log(`[coach-server] ready: step ${step ?? '?'} on ${dev ?? '?'}`);
    return { host: '127.0.0.1', port, pid, dir, checkpoint, sha256, step, device: dev, stop };
  } catch (e) { await stop(); throw e; }
}
