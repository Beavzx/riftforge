// SEARCH-MATCH (job J11, docs/ai/search-targets-2026-12.md): a paired match for one search setting. The same network
// plays itself: seat A searches with the bundle's search plus an override, seat B with the bundle's search as it is.
//
//   node --import tsx tools/search-match.ts --run <bundle> --a '{"qShrink":2}' [--b '{}'] --deals 400 [--from 0] \
//        --ports 48180,48181 --out <dir> [--shard i/n] [--lanes 4] [--mode eval|selfplay] [--step 280500]
//   node --import tsx tools/search-match.ts --summary <dir>
//
// <bundle> is a run directory an inference server serves (tools/search-lab/servers.sh): its env filters, caps and deck
// pool are used unchanged. --mode eval (default): both seats search with `evalSearch` (every move at its full
// simulations, no noise), as the run's evals and the website do. --mode selfplay: both search with `search` as a
// self-play seat does (playout-cap randomisation, root noise): what an in-run arm would meet.
// Deals: decks.ts panelDeals over the bundle's pool (every pairing once per 210 deals, mirrors included), from a deal
// seed and engine seeds of this tool's own (320,000,000 + deal), so they never coincide with the run's evals, the
// position suite's games or the lab's games. Each deal is played twice, A in seat 0 and A in seat 1: the same decks in
// the same seats, the same shuffles, the same first player, so A goes first in exactly one of the two games.
// Every game has its own search rngs, fixed by the deal and the seat A sits in: a game's moves do not depend on the
// shard or lane that plays it, apart from float differences in batched inference.
// Output: <dir>/games-<shard>.jsonl, one line a finished game (appended; a stopped match resumes where it was).
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PlayerId } from '../src/engine/types.ts';
import { makeRng } from '../src/engine/rng.ts';
import { loadResolved, maxTurnsAt, type SearchConfig } from '../src/ai/selfplay/config.ts';
import { FactoredEnv, type FState } from '../src/ai/selfplay/factored-env.ts';
import { InferenceClient } from '../src/ai/selfplay/client.ts';
import { CachingEvaluator, type Evaluator } from '../src/ai/selfplay/evaluator.ts';
import { loadDeckFile, panelDeals } from '../src/ai/selfplay/decks.ts';
import { playGame, SearchAgent } from '../src/ai/selfplay/game.ts';

function arg(n: string, d?: string) { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; }

export const MATCH_DEAL_SEED = 20261224, MATCH_BASE_SEED = 320_000_000;

interface GameRow { deal: number; aSeat: 0 | 1; decks: [string, string]; first: PlayerId; winner: PlayerId | null; status: string; turns: number; points: number[];
  /** searches, simulations and network evaluations of seat A and of seat B */
  a: [number, number, number]; b: [number, number, number]; ms: number }

/** Two-sided sign test: the chance of a split at least this uneven among k + m fair coin flips. */
export function signTest(k: number, m: number): number {
  const n = k + m; if (n === 0) return 1;
  const lo = Math.min(k, m);
  let c = 1, sum = 0;
  for (let i = 0; i <= lo; i++) { sum += c; c = c * (n - i) / (i + 1); }
  return Math.min(1, 2 * sum / Math.pow(2, n));
}

export function summarise(rows: GameRow[]): string {
  const byDeal = new Map<number, GameRow[]>();
  for (const r of rows) { let a = byDeal.get(r.deal); if (!a) byDeal.set(r.deal, a = []); a.push(r); }
  let w = 0, l = 0, d = 0, err = 0, both = 0, aBoth = 0, bBoth = 0, split = 0, first = [0, 0];
  const res = (r: GameRow) => (r.winner === null ? 0.5 : r.winner === r.aSeat ? 1 : 0);
  for (const r of rows) {
    if (r.status === 'error') { err++; continue; }
    const x = res(r); if (x === 1) w++; else if (x === 0) l++; else d++;
    if (r.first === r.aSeat) { first[0] += x; first[1]++; }
  }
  for (const g of byDeal.values()) {
    if (g.length !== 2 || g.some(r => r.status === 'error')) continue;
    both++;
    const s = res(g[0]) + res(g[1]);
    if (s === 2) aBoth++; else if (s === 0) bBoth++; else split++;
  }
  const n = w + l + d, score = n ? (w + 0.5 * d) / n : NaN;
  const elo = (p: number) => -400 * Math.log10(1 / Math.min(Math.max(p, 1e-6), 1 - 1e-6) - 1);
  // the deal is the unit: its two games share decks and shuffles. Standard error from the per-deal scores (0, 0.5, 1)
  const per = [...byDeal.values()].filter(g => g.length === 2 && !g.some(r => r.status === 'error')).map(g => (res(g[0]) + res(g[1])) / 2);
  const mean = per.reduce((s, x) => s + x, 0) / Math.max(1, per.length);
  const se = per.length > 1 ? Math.sqrt(per.reduce((s, x) => s + (x - mean) ** 2, 0) / (per.length - 1) / per.length) : NaN;
  const tot = (k: 'a' | 'b', i: number) => rows.reduce((s, r) => s + r[k][i], 0);
  const lines = [
    `games ${n} (+${err} errors): A ${w} wins, ${l} losses, ${d} draws = ${(100 * score).toFixed(1)}% (${elo(score) >= 0 ? '+' : ''}${elo(score).toFixed(0)} Elo)`,
    `deals with both games: ${both}; A's score over them ${(100 * mean).toFixed(1)}% ± ${(100 * se).toFixed(1)} (one standard error, by deal) = ${elo(mean - 2 * se).toFixed(0)} to ${elo(mean + 2 * se).toFixed(0)} Elo at 2 standard errors`,
    `deals that flipped: A won both games ${aBoth}, B won both ${bBoth}, one each ${split}; sign test p = ${signTest(aBoth, bBoth).toFixed(3)}`,
    `A going first: ${first[1] ? (100 * first[0] / first[1]).toFixed(1) : '-'}% of ${first[1]}; going second: ${n - first[1] ? (100 * (w + 0.5 * d - first[0]) / (n - first[1])).toFixed(1) : '-'}% of ${n - first[1]}`,
    `network evaluations per search: A ${(tot('a', 2) / Math.max(1, tot('a', 0))).toFixed(1)}, B ${(tot('b', 2) / Math.max(1, tot('b', 0))).toFixed(1)}; simulations per search: A ${(tot('a', 1) / Math.max(1, tot('a', 0))).toFixed(1)}, B ${(tot('b', 1) / Math.max(1, tot('b', 0))).toFixed(1)}`,
  ];
  return lines.join('\n');
}

function readRows(dir: string): GameRow[] {
  const rows: GameRow[] = [];
  for (const f of readdirSync(dir).filter(x => /^games-.*\.jsonl$/.test(x)).sort()) for (const l of readFileSync(join(dir, f), 'utf8').split('\n')) { if (!l.trim()) continue; try { rows.push(JSON.parse(l)); } catch { /* a torn last line */ } }
  return rows;
}

async function main() {
  const sum = arg('summary');
  if (sum) { console.log(summarise(readRows(sum))); return; }
  const cfg = loadResolved(arg('run')!);
  const out = arg('out')!; mkdirSync(out, { recursive: true });
  const mode = arg('mode', 'eval')!;
  const base = mode === 'selfplay' ? cfg.search : cfg.evalSearch;
  const sa = { ...base, ...JSON.parse(arg('a', '{}')!) } as SearchConfig, sb = { ...base, ...JSON.parse(arg('b', '{}')!) } as SearchConfig;
  const from = Number(arg('from', '0')), count = Number(arg('deals', '400'));
  const [si, sn] = arg('shard', '0/1')!.split('/').map(Number);
  const ports = arg('ports')!.split(',').map(Number);
  const caps = { ...cfg.caps, maxTurns: maxTurnsAt(cfg.caps, Number(arg('step', '280500'))) };
  const decks = cfg.decks.pool.map(loadDeckFile);
  const deals = panelDeals(decks, MATCH_DEAL_SEED, from, count, MATCH_BASE_SEED);
  const file = join(out, `games-${si}of${sn}.jsonl`);
  const done = new Set<string>();
  if (existsSync(file)) for (const l of readFileSync(file, 'utf8').split('\n')) { if (!l.trim()) continue; try { const r = JSON.parse(l) as GameRow; done.add(`${r.deal}:${r.aSeat}`); } catch { /* torn */ } }
  const jobs: { j: number; aSeat: 0 | 1 }[] = [];
  for (let k = 0; k < deals.length; k++) if (k % sn === si) for (const aSeat of [0, 1] as const) if (!done.has(`${from + k}:${aSeat}`)) jobs.push({ j: k, aSeat });
  const net = await InferenceClient.connect({ host: '127.0.0.1', port: ports[si % ports.length], clientId: 9400 + si });
  // --cache N (2026-12-29): a repeated network request gets its remembered answer (evaluator.ts CachingEvaluator, the
  // live run's selfplay.evalCache). Both seats ask the same net, so they share the memory: neither gains from it, each
  // gets the answer the net would have given. 0 / absent = off
  const cacheN = Number(arg('cache', '0'));
  const ev: Evaluator = cacheN > 0 ? new CachingEvaluator(net, cacheN) : net;
  console.log(`[match] shard ${si}/${sn}: ${jobs.length} games to play (${done.size} done), mode ${mode}, A ${arg('a', '{}')}, B ${arg('b', '{}')}`);
  let next = 0, fin = 0; const t0 = performance.now();
  const lane = async () => {
    while (next < jobs.length) {
      const { j, aSeat } = jobs[next++]; const deal = deals[j], dn = from + j;
      const rngOf = (role: number) => makeRng((Math.imul(dn + 1, 0x9e3779b1) ^ Math.imul(aSeat + 1, 0x85ebca6b) ^ Math.imul(role + 1, 0xc2b2ae35) ^ MATCH_DEAL_SEED) >>> 0);
      const env = new FactoredEnv({}, cfg.env);
      const mk = (name: string, s: SearchConfig, role: number) => new SearchAgent<FState>(name, new FactoredEnv({}, cfg.env), ev, s, caps,
        mode === 'selfplay' ? { record: false, noise: true, rng: rngOf(role), slot: 0, playoutCap: true } : { record: false, noise: false, rng: rngOf(role), slot: 0 });
      const A = mk('A', sa, 0), B = mk('B', sb, 1);
      const eA0 = A.mcts.evals, eB0 = B.mcts.evals;
      const r = await playGame<FState>({ env, agents: aSeat === 0 ? [A, B] : [B, A], decks: deal.decks, seed: deal.seed, firstPlayer: deal.firstPlayer, caps });
      const row: GameRow = { deal: dn, aSeat, decks: [deal.decks[0].name, deal.decks[1].name], first: deal.firstPlayer, winner: r.winner, status: r.status, turns: r.turns, points: r.points,
        a: [A.searches, A.sims, A.mcts.evals - eA0], b: [B.searches, B.sims, B.mcts.evals - eB0], ms: Math.round(r.ms) };
      appendFileSync(file, JSON.stringify(row) + '\n');
      if (r.status === 'error') console.error(`[match] deal ${dn} seat ${aSeat}: ERROR ${r.error?.split('\n')[0]}`);
      if (++fin % 10 === 0) console.log(`[match] ${fin}/${jobs.length} (${((performance.now() - t0) / 60000).toFixed(0)} min)`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Number(arg('lanes', '4'))) }, lane));
  console.log(`[match] shard ${si}/${sn} done: ${fin} games in ${((performance.now() - t0) / 60000).toFixed(0)} min${ev instanceof CachingEvaluator ? `; cache hits ${ev.hits}, sent ${ev.count}` : ''}`);
  await ev.close?.();
  process.exit(0);
}

if (process.argv[1]?.endsWith('search-match.ts')) main().catch(e => { console.error(`[match] fatal: ${(e as Error).stack ?? e}`); process.exit(2); });
