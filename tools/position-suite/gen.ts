// POSITION SUITE: play games with a network and record them so every state can be rebuilt by replay.
//
//   RIFTFORGE_SCHEMA=2 node --import tsx tools/position-suite/gen.ts --run <bundle> --port 48020 --slot 0 \
//       --mode selfplay|raw|rawsample --from 0 --games 40 --concurrent 8 --out games.jsonl [--tag sp258]
//
// The live run's own games cannot be replayed (its shards hold observations, not states, and a net's moves are not
// reproducible from the seed), so the suite's positions come from games played here by the same nets with the run's
// env and search settings:
//   selfplay   the run's self-play search: playout-cap randomisation (full / fast simulations) and root noise
//   raw        the policy's top move, no search (cheap; sloppier endgames)
//   rawsample  a move sampled from the policy (Gumbel-max), no search
// Deals are slices of decks.ts panelDeals over the 20 pool decks (every pairing once per 210 deals), engine seeds from
// 300,000,000 so they never coincide with the run's eval or panel deals.
// Recorded per game: the engine actions that changed the state (rolled-back attempts never do) and every env decision
// with two or more options (ply, sub-choice path, key taken).
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Action, PlayerId } from '../../src/engine/types.ts';
import { makeRng } from '../../src/engine/rng.ts';
import { loadResolved, maxTurnsAt } from '../../src/ai/selfplay/config.ts';
import { InferenceClient } from '../../src/ai/selfplay/client.ts';
import { CachingEvaluator, type Evaluator } from '../../src/ai/selfplay/evaluator.ts';
import { FactoredEnv, type FState } from '../../src/ai/selfplay/factored-env.ts';
import type { Choices, SearchEnv } from '../../src/ai/selfplay/env.ts';
import { panelDeals } from '../../src/ai/selfplay/decks.ts';
import { playGame, SearchAgent, type Agent, type Pick } from '../../src/ai/selfplay/game.ts';
import { deckByName, POOL_DECKS, type GameRec, type PickRec } from './lib.ts';

function arg(n: string, d?: string) { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; }

export const GEN_BASE_SEED = 300_000_000;
export const GEN_DEAL_SEED = 20261223;

/** The env of the real game: records each engine action that goes through (a rolled-back one throws before it is recorded). */
class RecordingEnv extends FactoredEnv {
  actions: Action[] = [];
  override applyAction(s: FState, a: Action, key?: string): FState {
    const out = super.applyAction(s, a, key);
    this.actions.push(a);
    return out;
  }
}

/** Wraps the playing agent: notes every decision it is asked (the search itself runs on its own env). */
class RecAgent implements Agent<FState> {
  picks: PickRec[] = [];
  name: string;
  constructor(private inner: SearchAgent<FState>, private rec: RecordingEnv) { this.name = inner.name; }
  async choose(env: SearchEnv<FState>, s: FState, actor: PlayerId, ch: Choices, moveNumber: number): Promise<Pick> {
    const pick = await this.inner.choose(env, s, actor, ch, moveNumber);
    this.picks.push({ ply: this.rec.actions.length, path: s.path.slice(), n: ch.n, key: ch.keys[pick as number], actor });
    return pick;
  }
  rolledBack() { this.inner.rolledBack(); const p = this.picks[this.picks.length - 1]; if (p) p.dead = true; }
  mark() { return this.picks.length; }
  rewind(mark: number) { for (let i = mark; i < this.picks.length; i++) this.picks[i].dead = true; }
}

async function main() {
  const runDir = arg('run'); if (!runDir) throw new Error('--run required');
  const out = arg('out'); if (!out) throw new Error('--out required');
  const cfg = loadResolved(runDir);
  const mode = arg('mode', 'selfplay')!;
  const slot = Number(arg('slot', '0'));
  const from = Number(arg('from', '0')), games = Number(arg('games', '10')), conc = Number(arg('concurrent', '4'));
  const step = Number(arg('step', '258000'));
  const tag = arg('tag', `${mode}-s${slot}`)!;
  const net = await InferenceClient.connect({ host: '127.0.0.1', port: Number(arg('port', '48020')), clientId: 9700 + (from % 200) });
  // --cache N: as the live run's selfplay.evalCache (a repeated request gets its remembered answer; the games are the
  // same up to float noise of a batched forward pass). 0 / absent = off
  const cacheN = Number(arg('cache', '0'));
  const ev: Evaluator = cacheN > 0 ? new CachingEvaluator(net, cacheN) : net;
  const caps = { ...cfg.caps, maxTurns: maxTurnsAt(cfg.caps, step) };
  const decks = POOL_DECKS.map(deckByName);
  const deals = panelDeals(decks, GEN_DEAL_SEED, from, games, GEN_BASE_SEED);
  const search = mode === 'selfplay' ? cfg.search : { ...cfg.evalSearch, fullSims: 0, fastSims: 0 };
  mkdirSync(dirname(out), { recursive: true });
  let next = 0, done = 0;
  const t0 = performance.now();
  const lane = async () => {
    while (next < deals.length) {
      const k = next++, j = from + k, deal = deals[k];
      const rng = makeRng((GEN_DEAL_SEED ^ Math.imul(j + 1, 0x9e3779b1) ^ (slot << 20) ^ (mode === 'selfplay' ? 0 : mode === 'raw' ? 0x1111 : 0x2222)) >>> 0);
      const recEnv = new RecordingEnv({}, cfg.env), searchEnv = new FactoredEnv({}, cfg.env);
      const inner = new SearchAgent<FState>('nn', searchEnv, ev, search, caps,
        mode === 'selfplay' ? { record: false, noise: true, rng, slot, playoutCap: true } : { record: false, noise: mode === 'rawsample', rng, slot });
      const agent = new RecAgent(inner, recEnv);
      const r = await playGame<FState>({ env: recEnv, agents: [agent, agent], decks: deal.decks, seed: deal.seed, firstPlayer: deal.firstPlayer, caps });
      done++;
      const rec: GameRec = { id: `${tag}-${String(j).padStart(5, '0')}`, source: `${mode} slot ${slot}`, seed: deal.seed, decks: [deal.decks[0].name, deal.decks[1].name],
        firstPlayer: deal.firstPlayer, ...(r.repro?.manualPay ? { manualPay: r.repro.manualPay } : {}), actions: recEnv.actions, picks: agent.picks,
        result: { winner: r.winner, status: r.status, turns: r.turns, points: r.points } };
      if (r.status === 'error') console.error(`[gen] ${rec.id}: ERROR ${r.error?.split('\n')[0]}`);
      appendFileSync(out, JSON.stringify(rec) + '\n');
      console.log(`[gen] ${rec.id} ${rec.decks.join(' vs ')}: ${r.status} winner ${r.winner} ${r.points.join('-')} turns ${r.turns} actions ${recEnv.actions.length} picks ${agent.picks.length} (${done}/${deals.length}, ${((performance.now() - t0) / 1000).toFixed(0)}s)`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, conc) }, lane));
  await ev.close?.();
  process.exit(0);
}

main().catch(e => { console.error(`[gen] fatal: ${(e as Error).stack ?? e}`); process.exit(2); });
