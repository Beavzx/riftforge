// Data for calibrating the COACH's search value (tools/calibrate-nn.py, source "search").
//
// data/nn-calibration.json calibrates the raw value head on unseen self-play games, and the search value only from
// what self-play recorded: 96 simulations with root noise. The coach searches deeper (about 800 simulations, no noise),
// and a deeper search value is not the same statistic. To calibrate what the coach actually shows, this tool plays
// self-play games exactly as the run does (same env, search settings, noise and playout caps) and, at a random sample
// of the decisions, ALSO asks the coach (NNCoach.analyse at --sims simulations, no noise) what it thinks, without
// letting that answer steer the game. Each sampled decision becomes one JSON line with the game's result:
//
//   {"game": "<seed>", "turn": 7, "player": 0, "first": 1, "myLegend": "<card id>", "oppLegend": "<card id>",
//    "v": <raw value head>, "q": <coach search value>, "z": 1 | -1 | 0, "sims": 800}
//
// Then (see docs/ai/nn-calibration.md):
//   tools/calibrate-nn.py import-jsonl --jsonl search-values.jsonl --run <run> --ckpt <the checkpoint served> --sims 800 --out search800.npz
//   tools/calibrate-nn.py fit --rows <value rows>.npz --search-rows search800.npz --run <run> --out data/nn-calibration.json
//
//   node --import tsx tools/record-search-values.ts --run <run or bundle dir> --port <inference server> \
//        [--games 2000] [--sims 800] [--prob 0.06] [--concurrent 16] [--slot latest|best] [--seed 1] [--out search-values.jsonl]
//
// Needs an inference server for the checkpoint (python -m riftzero.infer_server --run <dir> --port N; scripts/sims-match.sh
// shows the bundle set-up for the home PC). The games are new, so the checkpoint was never trained on them. Never point
// this at the ports of a live training run. Cost: about one extra --sims search per 1 / --prob decisions (0.06: ~6 per
// game, roughly doubling the cost of a self-play game at 800 simulations).
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { PlayerId } from '../src/engine/types.ts';
import { makeRng } from '../src/engine/rng.ts';
import { loadResolved, type CapsConfig, type SearchConfig } from '../src/ai/selfplay/config.ts';
import { makeEnv, type Choices, type SearchEnv } from '../src/ai/selfplay/env.ts';
import type { Evaluator } from '../src/ai/selfplay/evaluator.ts';
import { DeckPicker, type NamedDeck } from '../src/ai/selfplay/decks.ts';
import { InferenceClient, SLOT_BEST, SLOT_LATEST } from '../src/ai/selfplay/client.ts';
import { Aborted, playGame, SearchAgent, type Agent, type GameResult, type Pick } from '../src/ai/selfplay/game.ts';
import { NNCoach, TRAINING_FILTERS } from '../src/ai/selfplay/nn-evaluator.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH } from '../src/ai/selfplay/config.ts';
import type { FState } from '../src/ai/selfplay/factored-env.ts';

export interface SearchValueRow {
  game: string; turn: number; player: PlayerId; first: 0 | 1; myLegend: string; oppLegend: string;
  /** raw value head for `player` at this decision */ v: number;
  /** the coach's search value for `player` after `sims` simulations */ q: number;
  /** result for `player`: 1 win, -1 loss, 0 turn-cap draw */ z: number;
  sims: number;
}

/** Plays like the self-play net; at a random share of its decisions also records the coach's analysis (which does not
 *  influence the move). Uses its own random stream for the sampling, so the game is the one self-play would play. */
class RecordingAgent implements Agent<FState> {
  name = 'nn+coach-probe';
  rows: { turn: number; player: PlayerId; v: number; q: number }[] = [];
  private lastRecorded = false;
  constructor(private inner: Agent<FState>, private coach: NNCoach, private sims: number, private prob: number, private rng: () => number) {}
  async choose(env: SearchEnv<FState>, s: FState, actor: PlayerId, ch: Choices, moveNumber: number): Promise<Pick> {
    this.lastRecorded = false;
    if (this.rng() < this.prob) {
      const a = await this.coach.analyse(s, actor, { sims: this.sims, seed: 1 + Math.floor(this.rng() * 2 ** 30) });
      if (a.sims > 0) { this.rows.push({ turn: env.game(s).turn, player: actor, v: a.rootValue, q: a.value }); this.lastRecorded = true; }
    }
    return this.inner.choose(env, s, actor, ch, moveNumber);
  }
  rolledBack() {
    if (this.lastRecorded) { this.rows.pop(); this.lastRecorded = false; }
    this.inner.rolledBack?.();
  }
}

/** One self-play game with coach probes. Returns the rows (empty for an error game: its result is not trusted). */
export async function recordGame(o: {
  env: SearchEnv<FState>; ev: Evaluator; coach: NNCoach; search: SearchConfig; caps: CapsConfig;
  decks: [NamedDeck, NamedDeck]; seed: number; firstPlayer: PlayerId; rng: () => number; sims: number; prob: number;
  slot?: number; shouldStop?: () => boolean;
}): Promise<{ rows: SearchValueRow[]; r: GameResult }> {
  const net = new SearchAgent<FState>('nn', o.env, o.ev, o.search, o.caps, { record: false, noise: true, rng: o.rng, playoutCap: true, slot: o.slot });
  const probe = new RecordingAgent(net, o.coach, o.sims, o.prob, makeRng((o.seed ^ 0x5bd1e995) >>> 0));
  const r = await playGame({ env: o.env, agents: [probe, probe], decks: o.decks, seed: o.seed, firstPlayer: o.firstPlayer, caps: o.caps, shouldStop: o.shouldStop });
  if (r.status === 'error') return { rows: [], r };
  const legend = (p: number) => o.decks[p].deck.legend;
  const rows = probe.rows.map(x => ({
    game: String(o.seed), turn: x.turn, player: x.player, first: (x.player === o.firstPlayer ? 1 : 0) as 0 | 1,
    myLegend: legend(x.player), oppLegend: legend(1 - x.player), v: x.v, q: x.q,
    z: r.winner === null ? 0 : (r.winner === x.player ? 1 : -1), sims: o.sims,
  }));
  return { rows, r };
}

function arg(n: string, d?: string) { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; }

async function main() {
  const runDir = arg('run');
  if (!runDir) throw new Error('--run <run or bundle dir> required');
  const cfg = loadResolved(runDir);
  if (cfg.env.kind !== 'factored') throw new Error('the coach adapter needs env.kind = factored');
  const port = Number(arg('port', String(cfg.servers.ports[0])));
  const games = Number(arg('games', '2000')), sims = Number(arg('sims', '800')), prob = Number(arg('prob', '0.06'));
  const out = arg('out', 'search-values.jsonl')!;
  const slot = arg('slot', 'latest') === 'best' ? SLOT_BEST : SLOT_LATEST;
  const env = await makeEnv('factored', cfg.env) as SearchEnv<FState>;
  const ev = await InferenceClient.connect({ host: arg('host', cfg.servers.host), port, clientId: 9997 });
  // the coach exactly as NNCoach.connect builds it (default search settings, the run's move filters)
  const coach = new NNCoach(ev, slot, { ...DEFAULT_SEARCH, fullProb: 1 }, DEFAULT_CAPS, { ...TRAINING_FILTERS, ...cfg.env });
  // a bundle made on another machine carries that machine's deck paths: fall back to the same path under this checkout
  const here = join(import.meta.dirname, '..');
  const local = (f: string) => existsSync(f) || !f.startsWith(cfg.repoRoot) ? f : join(here, relative(cfg.repoRoot, f));
  const picker = new DeckPicker({ ...cfg.decks, pool: cfg.decks.pool.map(local), me: cfg.decks.me ? local(cfg.decks.me) : cfg.decks.me,
    opponents: (cfg.decks.opponents ?? []).map(local) });
  const rng = makeRng(Number(arg('seed', '1')) * 1000003 + 17);
  writeFileSync(out, '');
  let started = 0, done = 0, rowsOut = 0, errors = 0, stopping = false;
  process.on('SIGINT', () => { stopping = true; }); process.on('SIGTERM', () => { stopping = true; });
  const t0 = Date.now();
  const lane = async () => {
    while (!stopping && started < games) {
      started++;
      const decks = picker.pick(rng), seed = Math.floor(rng() * 2 ** 31), firstPlayer = (rng() < 0.5 ? 0 : 1) as PlayerId;
      try {
        const { rows, r } = await recordGame({ env, ev, coach, search: cfg.search, caps: cfg.caps, decks, seed, firstPlayer, rng, sims, prob, slot, shouldStop: () => stopping });
        if (r.status === 'error') errors++;
        if (rows.length) appendFileSync(out, rows.map(x => JSON.stringify(x)).join('\n') + '\n');
        rowsOut += rows.length; done++;
        if (done % 20 === 0) console.log(`[record] ${done}/${games} games, ${rowsOut} positions, ${errors} errors, ${((Date.now() - t0) / 60000).toFixed(1)} min`);
      } catch (e) { if (!(e instanceof Aborted)) throw e; }
    }
  };
  await Promise.all(Array.from({ length: Number(arg('concurrent', '16')) }, lane));
  console.log(`[record] wrote ${out}: ${rowsOut} positions from ${done} games (${errors} error games left out), coach search at ${sims} simulations`);
  await ev.close?.();
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e); process.exit(1); });
