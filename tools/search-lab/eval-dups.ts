// SEARCH LAB (job J11): how many of a self-play game's network evaluations ask for a position that the same game has
// already had evaluated? The network sees only what the deciding player sees, so two dealt worlds, two move orders and
// two searches of neighbouring decisions can reach the same request. Each repeat is one evaluation the inference
// server (the live run's limit since 2026-12-23) would not have to do if the worker remembered the answer.
//
//   RIFTFORGE_SCHEMA=2 node --import tsx tools/search-lab/eval-dups.ts --run <bundle> --port P --from 42000 --games 6 --concurrent 6 --out dups.jsonl
//
// Plays the run's self-play search (playout cap, noise) on deals of tools/position-suite/gen.ts. It only counts: the
// evaluator's answers are passed through unchanged. Per game: requests; repeats inside the same search; repeats of an
// earlier search of the same game, and how many of those would be found in a memory of the game's last K requests.
import { appendFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import type { PlayerId } from '../../src/engine/types.ts';
import { makeRng } from '../../src/engine/rng.ts';
import { loadResolved, maxTurnsAt } from '../../src/ai/selfplay/config.ts';
import { InferenceClient } from '../../src/ai/selfplay/client.ts';
import type { EvalOptions, EvalRequest, EvalResult, Evaluator } from '../../src/ai/selfplay/evaluator.ts';
import { FactoredEnv, type FState } from '../../src/ai/selfplay/factored-env.ts';
import type { Choices, SearchEnv } from '../../src/ai/selfplay/env.ts';
import { panelDeals } from '../../src/ai/selfplay/decks.ts';
import { playGame, SearchAgent, type Agent, type Pick } from '../../src/ai/selfplay/game.ts';
import { deckByName, POOL_DECKS } from '../position-suite/lib.ts';
// the deal list of tools/position-suite/gen.ts (not imported: that file is a script)
const GEN_BASE_SEED = 300_000_000, GEN_DEAL_SEED = 20261223;

function arg(n: string, d?: string) { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; }
const bytes = (a: Float32Array | Int32Array) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
export function requestKey(req: EvalRequest, slot: number): string {
  const h = createHash('sha1');
  h.update(String(slot)); h.update(String(req.obs.player)); h.update(String(req.acts.n));
  for (const a of [req.obs.global, req.obs.entities, req.obs.cardIdx, req.acts.feats, req.acts.ptrIdx, req.acts.ptrRole, req.acts.ptrVal]) h.update(bytes(a));
  return h.digest('base64');
}

const WINDOWS = [256, 1024, 4096, 16384];
class Counting implements Evaluator {
  search = 0; total = 0; sameSearch = 0; earlier = 0; within = WINDOWS.map(() => 0); differ = 0;
  private seen = new Map<string, { search: number; at: number; value: number }>();
  constructor(private inner: Evaluator) {}
  get count() { return this.inner.count; }
  async evaluate(req: EvalRequest, slot = 0, opts?: EvalOptions): Promise<EvalResult> {
    const k = requestKey(req, slot);
    const r = await this.inner.evaluate(req, slot, opts);
    const at = this.total++;
    const old = this.seen.get(k);
    if (old) {
      if (old.search === this.search) this.sameSearch++;
      else { this.earlier++; WINDOWS.forEach((w, i) => { if (at - old.at <= w) this.within[i]++; }); }
      if (Math.abs(old.value - r.value) > 1e-3) this.differ++;
    }
    this.seen.set(k, { search: this.search, at, value: r.value });
    return r;
  }
}
class Marking implements Agent<FState> {
  name = 'nn';
  constructor(private inner: SearchAgent<FState>, private c: Counting) {}
  async choose(env: SearchEnv<FState>, s: FState, actor: PlayerId, ch: Choices, moveNumber: number): Promise<Pick> { this.c.search++; return this.inner.choose(env, s, actor, ch, moveNumber); }
  rolledBack() { this.inner.rolledBack(); }
  mark() { return this.inner.mark(); }
  rewind(m: number) { this.inner.rewind(m); }
}

async function main() {
  const cfg = loadResolved(arg('run')!);
  const out = arg('out')!; mkdirSync(dirname(out), { recursive: true });
  const from = Number(arg('from', '42000')), games = Number(arg('games', '6')), conc = Number(arg('concurrent', '6'));
  const ev = await InferenceClient.connect({ host: '127.0.0.1', port: Number(arg('port')), clientId: 9500 + (from % 100) });
  const caps = { ...cfg.caps, maxTurns: maxTurnsAt(cfg.caps, Number(arg('step', '280500'))) };
  const deals = panelDeals(POOL_DECKS.map(deckByName), GEN_DEAL_SEED, from, games, GEN_BASE_SEED);
  let next = 0;
  const lane = async () => {
    while (next < deals.length) {
      const k = next++, deal = deals[k];
      const c = new Counting(ev);
      const rng = makeRng((GEN_DEAL_SEED ^ Math.imul(from + k + 1, 0x9e3779b1)) >>> 0);
      const env = new FactoredEnv({}, cfg.env);
      const agent = new Marking(new SearchAgent<FState>('nn', new FactoredEnv({}, cfg.env), c, cfg.search, caps, { record: false, noise: true, rng, slot: 0, playoutCap: true }), c);
      const r = await playGame<FState>({ env, agents: [agent, agent], decks: deal.decks, seed: deal.seed, firstPlayer: deal.firstPlayer, caps });
      const row = { deal: from + k, decks: [deal.decks[0].name, deal.decks[1].name], status: r.status, turns: r.turns, searches: c.search, requests: c.total, sameSearch: c.sameSearch, earlier: c.earlier,
        within: Object.fromEntries(WINDOWS.map((w, i) => [w, c.within[i]])), differ: c.differ };
      appendFileSync(out, JSON.stringify(row) + '\n');
      console.log(`[dups] deal ${row.deal} ${row.decks.join(' vs ')}: ${row.requests} requests in ${row.searches} searches; repeats ${row.sameSearch} in the same search, ${row.earlier} of an earlier search (${(100 * (row.sameSearch + row.earlier) / row.requests).toFixed(1)}%)`);
    }
  };
  await Promise.all(Array.from({ length: conc }, lane));
  await ev.close?.();
  process.exit(0);
}
main().catch(e => { console.error(`[dups] fatal: ${(e as Error).stack ?? e}`); process.exit(2); });
