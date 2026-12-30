// SEARCH LAB (job J11, review step S13; docs/ai/search-targets-2026-12.md): is the policy target self-play trains on
// signal or noise, and which search settings make it better? Three steps, each a subcommand:
//
//   capture  pick decisions from recorded games (tools/position-suite/gen.ts records: seed, decks, actions, every
//            decision with two or more options), balanced over the deciders' decks, in two strata:
//              wide   a main-phase decision with seven or more options
//              other  every other decision with two or more options
//            node --import tsx tools/search-lab.ts capture --games a.jsonl,b.jsonl --per-deck 10 --seed 1 --out pos.jsonl [--exclude other-pos.jsonl]
//   run      search every position with each arm of a plan, several times with different seeds; one JSON line a search
//            (root logits, per-option visits and Q, the training target, the choice)
//            node --import tsx tools/search-lab.ts run --run <bundle> --port P --positions pos.jsonl --games ... \
//                 --plan plan.json --out rows.jsonl [--shard i/n] [--lanes 4]
//   flat     the reference: every option of every position gets --per simulations, simulation k of each option in the
//            same dealt world (Mcts.flat); one JSON line a position with every simulation's value
//            node --import tsx tools/search-lab.ts flat --run <bundle> --port P --positions pos.jsonl --games ... --per 96 --out ref.jsonl
//
// A plan is a JSON array of arms: { "name": "base", "search": {}, "sims": 96, "noise": true, "reps": 8 }. `search` is
// merged over the bundle's `search` (noise true: the self-play search, whose target is trained on) or `evalSearch`
// (noise false: what evals and the website play). Repetition r of a position draws from the same seed in every arm, so
// two arms get the same Gumbel noise and differ only by the setting.
// The positions are rebuilt by replay with the seen-card memory on (lib.ts newGame), as in the live run. Output is
// appended, and searches already in the output file are skipped, so a stopped run resumes.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { GameState, PlayerId } from '../src/engine/types.ts';
import { makeRng } from '../src/engine/rng.ts';
import { loadResolved, maxTurnsAt, type SearchConfig } from '../src/ai/selfplay/config.ts';
import { InferenceClient } from '../src/ai/selfplay/client.ts';
import { CachingEvaluator, type Evaluator } from '../src/ai/selfplay/evaluator.ts';
import { FactoredEnv } from '../src/ai/selfplay/factored-env.ts';
import { Mcts } from '../src/ai/selfplay/mcts.ts';
import { fstateWith, LIVE_FACTOR, readJsonl, replayMany, sha, type FChoices, type GameRec } from './position-suite/lib.ts';

function arg(n: string, d?: string) { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; }

export interface LabPosition {
  id: string; game: string; ply: number; path: string[]; actor: PlayerId;
  /** the decider's deck, the engine's decision kind, options offered, the stratum, the game's turn */
  deck: string; kind: string; n: number; stratum: 'wide' | 'other'; turn: number;
  /** how many decisions of this deck and stratum the games held (the sample's weight for the natural mix) */
  pop: number;
}
export interface Arm { name: string; search?: Partial<SearchConfig>; sims: number; noise: boolean; reps: number }

const r4 = (x: number) => (Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : null);

function loadGames(files: string): Map<string, GameRec> {
  const m = new Map<string, GameRec>();
  for (const f of files.split(',')) for (const g of readJsonl<GameRec>(f)) m.set(g.id, g);
  return m;
}

/** The env states of the positions, by replay (one pass per game). */
function statesOf(games: Map<string, GameRec>, pos: LabPosition[]): Map<string, GameState> {
  const out = new Map<string, GameState>();
  const by = new Map<string, LabPosition[]>();
  for (const p of pos) { let a = by.get(p.game); if (!a) by.set(p.game, a = []); a.push(p); }
  for (const [gid, ps] of by) {
    const rec = games.get(gid); if (!rec) throw new Error(`no game ${gid}`);
    const plies = [...new Set(ps.map(p => p.ply))].sort((a, b) => a - b);
    replayMany(rec, plies, (ply, g) => { for (const p of ps) if (p.ply === ply) out.set(p.id, g); });
  }
  return out;
}

function capture() {
  const games = loadGames(arg('games')!);
  const perDeck = Number(arg('per-deck', '10')), seed = Number(arg('seed', '1')), minWide = Number(arg('wide', '7'));
  // --per-deck-wide N (2026-12-29): another number for the `wide` stratum (the group the pass rule is read on); `pop`
  // still re-weights every position to the games' own mix
  const perDeckWide = Number(arg('per-deck-wide', String(perDeck)));
  const env = new FactoredEnv({}, JSON.parse(arg('env', '{"hideRuneActions":true,"autoPassOwnChain":false,"legendPayment":true,"autoAcceptFree":true,"hideIdleAdds":true,"dedupOptions":true,"equipGuard":false}')!));
  // --exclude pos.jsonl[,more]: decisions already in another set are not candidates (an extension of a set)
  const taken0 = new Set<string>();
  for (const f of (arg('exclude') ?? '').split(',').filter(x => x)) for (const p of readJsonl<LabPosition>(f)) taken0.add(p.id);
  const cands: LabPosition[] = [];
  for (const rec of games.values()) {
    if (rec.result?.status === 'error') continue;
    const picks = (rec.picks ?? []).filter(p => !p.dead && p.n >= 2);
    const plies = [...new Set(picks.map(p => p.ply))].sort((a, b) => a - b);
    const at = new Map<number, GameState>();
    replayMany(rec, plies, (ply, g) => at.set(ply, g));
    picks.forEach((p, k) => {
      const g = at.get(p.ply)!;
      const kind = g.pending?.kind ?? '?';
      // the decision as the lab will pose it (no forced end of turn): it must offer what the game offered
      const ch = env.choices(fstateWith(g, p.path, LIVE_FACTOR), p.actor) as FChoices;
      if (ch.n !== p.n || !ch.keys.includes(p.key)) return;
      if (taken0.has(`${rec.id}:${k}`)) return;
      cands.push({ id: `${rec.id}:${k}`, game: rec.id, ply: p.ply, path: p.path, actor: p.actor, deck: rec.decks[p.actor as 0 | 1], kind, n: p.n,
        stratum: kind === 'mainAction' && p.n >= minWide ? 'wide' : 'other', turn: g.turn, pop: 0 });
    });
  }
  const rng = makeRng(seed);
  const out: LabPosition[] = [];
  const decks = [...new Set(cands.map(c => c.deck))].sort();
  for (const stratum of ['wide', 'other'] as const) for (const deck of decks) {
    const pool = cands.filter(c => c.deck === deck && c.stratum === stratum);
    for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
    // at most one position of a stratum from one game while other games have one to give
    const taken: LabPosition[] = [], used = new Set<string>();
    const want = stratum === 'wide' ? perDeckWide : perDeck;
    for (const c of pool) { if (taken.length >= want) break; if (!used.has(c.game)) { used.add(c.game); taken.push(c); } }
    for (const c of pool) { if (taken.length >= want) break; if (!taken.includes(c)) taken.push(c); }
    for (const c of taken) out.push({ ...c, pop: pool.length });
  }
  const file = arg('out')!;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, out.map(p => JSON.stringify(p)).join('\n') + '\n');
  const cnt = (s: string) => out.filter(p => p.stratum === s).length;
  console.log(`[capture] ${games.size} games, ${cands.length} decisions (${cands.filter(c => c.stratum === 'wide').length} wide); kept ${out.length}: ${cnt('wide')} wide, ${cnt('other')} other, ${decks.length} decks -> ${file}`);
}

function seedOf(id: string, rep: number, sims: number, salt: number): number {
  return (parseInt(sha(id, 8), 16) ^ Math.imul(rep + 1, 0x9e3779b1) ^ Math.imul(sims + 1, 0x85ebca6b) ^ Math.imul(salt + 1, 0xc2b2ae35)) >>> 0;
}

async function run(flat: boolean) {
  const runDir = arg('run')!; const cfg = loadResolved(runDir);
  const games = loadGames(arg('games')!);
  let pos = readJsonl<LabPosition>(arg('positions')!);
  const [si, sn] = (arg('shard', '0/1')!).split('/').map(Number);
  pos = pos.filter((_, i) => i % sn === si);
  const limit = Number(arg('limit', '0')); if (limit > 0) pos = pos.slice(0, limit);
  const plan: Arm[] = flat ? [] : JSON.parse(readFileSync(arg('plan')!, 'utf8'));
  const per = Number(arg('per', '96')), salt = Number(arg('salt', '0'));
  const out = arg('out')!; mkdirSync(dirname(out), { recursive: true });
  const done = new Set<string>();
  if (existsSync(out)) for (const l of readFileSync(out, 'utf8').split('\n')) { if (!l.trim()) continue; try { const r = JSON.parse(l); done.add(flat ? r.p : `${r.p}|${r.arm}|${r.rep}`); } catch { /* a torn last line */ } }
  const net = await InferenceClient.connect({ host: '127.0.0.1', port: Number(arg('port')), clientId: 9600 + si });
  // --cache N (2026-12-29): a repeated network request gets its remembered answer (evaluator.ts CachingEvaluator, the
  // live run's selfplay.evalCache). The searches of one position ask for the same observations again and again; `ev` in
  // a row still counts what the search asked for, not what reached the server. 0 / absent = off
  const cacheN = Number(arg('cache', '0'));
  const ev: Evaluator = cacheN > 0 ? new CachingEvaluator(net, cacheN) : net;
  const env = new FactoredEnv({}, cfg.env);
  const caps = { ...cfg.caps, maxTurns: maxTurnsAt(cfg.caps, Number(arg('step', '280500'))) };
  const states = statesOf(games, pos);
  const slot = Number(arg('slot', '0'));
  type Job = { p: LabPosition; arm?: Arm; rep: number };
  const jobs: Job[] = [];
  for (const p of pos) {
    if (flat) { if (!done.has(p.id)) jobs.push({ p, rep: 0 }); }
    else for (const arm of plan) for (let rep = 0; rep < arm.reps; rep++) if (!done.has(`${p.id}|${arm.name}|${rep}`)) jobs.push({ p, arm, rep });
  }
  console.log(`[lab] ${pos.length} positions, ${jobs.length} searches to do (${done.size} already in ${out})`);
  let next = 0, fin = 0; const t0 = performance.now();
  const lane = async () => {
    while (next < jobs.length) {
      const { p, arm, rep } = jobs[next++];
      const g = states.get(p.id)!;
      const s = fstateWith(g, p.path, LIVE_FACTOR);
      const ch = env.choices(s, p.actor) as FChoices;
      if (ch.n !== p.n) throw new Error(`${p.id}: ${ch.n} options here, ${p.n} when captured`);
      const t1 = performance.now(), c1 = process.cpuUsage();
      // this process's CPU time over the search (ms): the worker's own cost (engine, encoding, tree), without the wait
      // for the network. Only meaningful with --lanes 1, where no other search runs in between
      const cpu = () => { const c = process.cpuUsage(c1); return Math.round((c.user + c.system) / 1000); };
      if (flat) {
        const m = new Mcts(env, ev, cfg.evalSearch, caps);
        const r = await m.flat(s, p.actor, ch, { per, rng: makeRng(seedOf(p.id, 0, per, 7777 + salt)), slot });
        appendFileSync(out, JSON.stringify({ p: p.id, per, v0: r4(r.rootValue), lg: Array.from(r.logits, r4), vals: r.vals.map(a => Array.from(a, x => (Number.isFinite(x) ? Math.round(x * 1e3) / 1e3 : null))), ev: r.evals, ms: Math.round(performance.now() - t1) }) + '\n');
      } else {
        const a = arm!;
        const search = { ...(a.noise ? cfg.search : cfg.evalSearch), ...(a.search ?? {}) } as SearchConfig;
        const m = new Mcts(env, ev, search, caps);
        const r = await m.search(s, p.actor, ch, { sims: a.sims, noise: a.noise, rng: makeRng(seedOf(p.id, rep, a.sims, (a.noise ? 1 : 0) + salt)), slot, moveNumber: 30 });
        appendFileSync(out, JSON.stringify({ p: p.id, arm: a.name, rep, sims: a.sims, noise: a.noise, c: r.choice, v: r4(r.value), v0: r4(r.rootValue), lg: Array.from(r.logits, r4),
          n: Array.from(r.visits), q: Array.from(r.q, r4), pol: Array.from(r.policy, x => Math.round(x * 1e5) / 1e5), done: r.sims, ev: r.evals, ms: Math.round(performance.now() - t1), cpu: cpu() }) + '\n');
      }
      if (++fin % 200 === 0) console.log(`[lab] ${fin}/${jobs.length} (${((performance.now() - t0) / 1000).toFixed(0)}s)`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Number(arg('lanes', '4'))) }, lane));
  console.log(`[lab] done: ${fin} searches in ${((performance.now() - t0) / 1000).toFixed(0)}s${ev instanceof CachingEvaluator ? `; cache hits ${ev.hits}, sent ${ev.count}` : ''}`);
  await ev.close?.();
  process.exit(0);
}

const cmd = process.argv[2];
if (cmd === 'capture') capture();
else if (cmd === 'run') run(false).catch(e => { console.error(`[lab] fatal: ${(e as Error).stack ?? e}`); process.exit(2); });
else if (cmd === 'flat') run(true).catch(e => { console.error(`[lab] fatal: ${(e as Error).stack ?? e}`); process.exit(2); });
else { console.error('usage: search-lab.ts capture|run|flat (see the header)'); process.exit(2); }
