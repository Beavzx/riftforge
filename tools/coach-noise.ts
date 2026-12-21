// COACH: how much do the net review's numbers move when the same decision is searched again?
//
// The review compares search values, and a search is a sample: other random numbers (other sampled worlds) give a
// slightly different cost and win chance. This tool replays a game record, analyses every decision the review would
// (src/ai/coach/analyse.ts analyseNet) with two different seeds, and writes the distribution of the differences to
// data/coach-net-noise.json, one entry per simulation budget. tools/review.ts quotes the entry nearest to its budget
// in the review header and marks costs below its 90th percentile as "within search noise".
//
//   node --import tsx tools/coach-noise.ts game.json [more.json ...] --net <checkpoint.pt | run dir> [--sims 800] [--player 0,1]
//        [--max 60] [--concurrent 4] [--device auto|gpu|cpu] [--server-port N] [--python path] [--out data/coach-net-noise.json]
//   node --import tsx tools/coach-noise.ts game.json --server [host:]port --step N --run-name epyc-2 ...
//
// Takes two searches per decision (plus the played move's own search each time): about 2.5x a review of the same games.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyAction, getLegalActions } from '../src/engine/index.ts';
import type { Action, GameState, PlayerId } from '../src/engine/types.ts';
import { isMana } from '../src/ai/core/policy.ts';
import { analyseNet, NET_DEFAULT_SIMS } from '../src/ai/coach/index.ts';
import { loadNNCalibration } from '../src/ai/coach/nn-calibration.ts';
import { NNCoach } from '../src/ai/selfplay/nn-evaluator.ts';
import { SLOT_BEST, SLOT_EVAL, SLOT_LATEST } from '../src/ai/selfplay/client.ts';
import type { GameRecord } from '../src/net/record.ts';
import { normalizeRecord, startGame } from './review.ts';
import { startServer, type Device, type Served } from './coach-server.ts';
import { ROOT } from './sim-lib.ts';

export interface NoiseEntry {
  sims: number; decisions: number; games: number;
  /** |difference between the two searches| of the cost of the move played, and of the win chance before the move (0..1) */
  cost: { median: number; p90: number; mean: number };
  winProb: { median: number; p90: number; mean: number };
  /** share of decisions where both searches made the same move the net's choice */
  sameChoice: number;
  checkpoint: { run?: string; step?: number | null; sha256?: string };
  date: string;
}

const q = (xs: number[], p: number) => { const s = xs.slice().sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : 0; };
const dist = (xs: number[]) => ({ median: q(xs, 0.5), p90: q(xs, 0.9), mean: xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length) });

export interface NoiseJob { g: GameState; a: Action; p: PlayerId; index: number }

/** The decisions of `seats` in the records that get searched twice: the positions a review of the same games analyses. */
export function noiseJobs(recs: GameRecord[], seats: PlayerId[]): NoiseJob[] {
  const jobs: NoiseJob[] = [];
  for (const rec of recs) {
    let g = startGame(rec);
    rec.actions.forEach((a, i) => {
      const d = g.pending;
      if (d && seats.includes(d.player) && a.player === d.player && g.winner === null && a.type !== 'concede' && a.type !== 'cancel' && !isMana(a) && d.kind !== 'payment'
        && getLegalActions(g, d.player).filter(x => x.type !== 'cancel' && x.type !== 'concede' && !isMana(x)).length > 1) jobs.push({ g, a, p: d.player, index: i });
      g = applyAction(g, a).state;
    });
  }
  return jobs;
}

async function main() {
  const args = process.argv.slice(2);
  const arg = (k: string, d?: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
  const files = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
  if (!files.length || (!arg('net') && !arg('server'))) { console.error('usage: tools/coach-noise.ts <game.json ...> (--net <checkpoint | run dir> | --server [host:]port --step N) [--sims 800] [--player 0,1] [--max 60]'); process.exit(2); }
  const sims = Number(arg('sims', String(NET_DEFAULT_SIMS))), max = Number(arg('max', '60')), concurrent = Number(arg('concurrent', '4'));
  const seats = arg('player', '0,1')!.split(',').map(Number) as PlayerId[];
  const out = arg('out', join(ROOT, 'data/coach-net-noise.json'))!;
  const cal = loadNNCalibration();
  let served: Served | null = null, host = '127.0.0.1', port: number, slot = SLOT_LATEST;
  const ck: NoiseEntry['checkpoint'] = {};
  if (arg('net')) {
    served = await startServer({ net: arg('net')!, device: arg('device', 'auto') as Device, port: arg('server-port') !== undefined ? Number(arg('server-port')) : undefined,
      python: arg('python'), threads: arg('threads') !== undefined ? Number(arg('threads')) : undefined, step: arg('step') !== undefined ? Number(arg('step')) : undefined, log: s => console.error(s) });
    port = served.port;
    Object.assign(ck, { step: served.step, sha256: served.sha256, run: arg('run-name') ?? /([^/\\]+)[/\\]ckpt[/\\][^/\\]+$/.exec(served.checkpoint)?.[1] ?? (served.sha256 === cal.checkpoint.sha256 ? cal.checkpoint.run : undefined) });
  } else {
    const m = /^(?:(.+):)?(\d+)$/.exec(arg('server')!)!;
    host = m[1] ?? host; port = Number(m[2]);
    slot = ({ latest: SLOT_LATEST, best: SLOT_BEST, eval: SLOT_EVAL } as Record<string, number>)[arg('slot', 'best')!] ?? SLOT_BEST;
    Object.assign(ck, { step: arg('step') !== undefined ? Number(arg('step')) : null, run: arg('run-name') });
  }
  try {
    const nn = await NNCoach.connect({ host, port, slot, retries: 5 });
    const jobs = noiseJobs(files.map(f => normalizeRecord(JSON.parse(readFileSync(f, 'utf8')))), seats);
    // an even spread over the games when there are more decisions than --max
    const pick = jobs.length <= max ? jobs : Array.from({ length: max }, (_, k) => jobs[Math.floor(k * jobs.length / max)]);
    const dc: number[] = [], dw: number[] = [];
    let same = 0, done = 0, next = 0;
    const worker = async () => {
      for (;;) {
        const k = next++;
        if (k >= pick.length) return;
        const { g, a, p, index } = pick[k];
        const run = (seed: number) => analyseNet(g, p, { nn, sims, calibration: cal, lineSims: 0 }, { include: [a], seed, handSamples: 0 });
        const x = await run(1000 + index), y = await run(500000 + 7 * index);
        if (x.trivial || y.trivial || !x.played?.found || !y.played?.found) continue;
        dc.push(Math.abs(x.played.cost - y.played.cost)); dw.push(Math.abs(x.winProbNow - y.winProbNow));
        if (x.best?.label === y.best?.label) same++;
        if (++done % 5 === 0) console.error(`[noise] ${done}/${pick.length} decisions: cost median ${(100 * q(dc, 0.5)).toFixed(1)} p90 ${(100 * q(dc, 0.9)).toFixed(1)}`);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, concurrent) }, worker));
    await nn.close();
    const entry: NoiseEntry = { sims, decisions: dc.length, games: files.length, cost: dist(dc), winProb: dist(dw), sameChoice: dc.length ? same / dc.length : 0, checkpoint: ck, date: new Date().toISOString().slice(0, 10) };
    const doc = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : { format: 'riftforge-coach-noise', version: 1, entries: [] as NoiseEntry[] };
    doc.entries = [...(doc.entries as NoiseEntry[]).filter(e => e.sims !== sims), entry].sort((a, b) => a.sims - b.sims);
    writeFileSync(out, JSON.stringify(doc, null, 1) + '\n');
    console.log(`${out}: ${sims} simulations, ${entry.decisions} decisions: cost |difference| median ${(100 * entry.cost.median).toFixed(1)}, p90 ${(100 * entry.cost.p90).toFixed(1)} points; win chance median ${(100 * entry.winProb.median).toFixed(1)}, p90 ${(100 * entry.winProb.p90).toFixed(1)}; same choice ${(100 * entry.sameChoice).toFixed(0)}%`);
  } finally { if (served) await served.stop(); }
}

if (process.argv[1]?.endsWith('coach-noise.ts')) main().catch(e => { console.error((e as Error).message); process.exit(1); });
