// TRAIN: evaluation matches for a run. Started by the launcher every eval.everyCheckpoints checkpoints:
//   node --import tsx tools/train-eval.ts --run runs/<name> --step 12000 [--port 47000] [--games 20] [--opponents best,searchai,bot]
// The network side plays the checkpoint the launcher pinned for this eval (server slot 2 = ckpt/eval.pt, so the trainer
// publishing newer latest.pt files during the eval changes nothing) with the eval search (no noise). A server without
// slot 2 (older protocol) falls back to slot 0.
// Opponents: best = the same search with the best checkpoint (slot 1); searchai = the hand-built SearchAI (src/ai);
// bot = the engine's rules bot; searchai:strong = SearchAI with a wider planner and reply simulation (about +74 Elo,
// opponents.ts STRONG_SEARCHAI); --mine-sims / --mine-considered / --mine-edge-keys / --mine-edge-prior-fill / --mine-obs-keys / --mine-known-cards / --mine-hid-deal change only the net's search (paired
// budget or search-variant matches, scripts/sims-match.sh); searchai:<m>x = SearchAI with m times its engine-step budgets (turnNodes, replanNodes,
// turnBudget, maxNodes; on top of eval.searchAi), an eval-only yardstick (e.g. searchai:4x; pipeline audit 2026-11-30).
// eval.rngPerGame (default off): each game k gets its own search rng from (run seed, deal key, k) instead of one rng
// shared by every game of the process, so a game's result does not depend on sharding or concurrency.
// epyc2 (generic name: anchor) = a frozen network, ckpt/anchor.pt served from slot 3 (eval.anchor; epyc-3 spec §3.5),
// with the same eval search as the net (no noise): a yardstick that does not move with training. The run's
// launcher copies the file once; a server without slot 3 is refused rather than answering from another slot.
// Every name is checked before any game starts (isEvalOpponent; python/riftzero/config.py checks the same list).
// Games are played in pairs (src/ai/selfplay/decks.ts pairedDeals): both games of a pair
// use the same decks, seed and first player with the seats swapped, and every opponent gets the same deals. Timeouts
// are counted (they also score as draws) and results are broken down by matchup (net's deck vs opponent's deck).
// Writes runs/<name>/eval/step-<step>.json.
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GameState } from '../src/engine/types.ts';
import { chooseAction } from '../src/engine/index.ts';
import { SearchAI, type SearchOptions } from '../src/ai/index.ts';
import { makeRng, seedToState } from '../src/engine/rng.ts';
import { loadResolved, maxTurnsAt } from '../src/ai/selfplay/config.ts';
import { makeEnv, type SearchEnv } from '../src/ai/selfplay/env.ts';
import { anchorSlot, evalSlot, InferenceClient, SLOT_ANCHOR, SLOT_BEST } from '../src/ai/selfplay/client.ts';
import { HashEvaluator, UniformEvaluator, type Evaluator } from '../src/ai/selfplay/evaluator.ts';
import { DeckPicker, pairedDeals } from '../src/ai/selfplay/decks.ts';
import { EngineBotAgent, playGame, SearchAgent, type Agent } from '../src/ai/selfplay/game.ts';
import { evalSearchAiOptions } from '../src/ai/selfplay/opponents.ts';

/** Progress for the dashboard ("Next eval" tile): runs/<name>/eval/progress-<step>.jsonl gets one `start` line, one line
 *  per finished game (from every shard) and one `done` line. Best effort: never fails the eval. */
function progress(runDir: string, step: number, o: Record<string, unknown>) {
  try {
    const dir = arg('scratch') ?? join(runDir, 'eval');   // --scratch: side experiments never touch the run's eval files
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, `progress-${step}.jsonl`), JSON.stringify({ t: Date.now() / 1000, ...o }) + '\n');
  } catch { /* ignore */ }
}

/** eval.rngPerGame: game k's own search stream, from the run seed, the deal key and k only. */
function gameRngSeed(seed: number, dealKey: number, k: number): number {
  return (seedToState(seed * 31 + dealKey) ^ Math.imul(k + 1, 0x9e3779b1)) >>> 0;
}

/** The anchor opponent's names: `epyc2` (epyc-3's yardstick, epyc-2's final net) and the generic `anchor`. */
export const ANCHOR_OPPONENTS: readonly string[] = ['epyc2', 'anchor'];

/** Eval opponents this tool plays: best, searchai, bot, searchai:strong, searchai:<m>x (m > 0), epyc2 / anchor, and the
 *  side-experiment names raw and net:<sims>. Same list as python/riftzero/config.py check_eval_opponents. */
export function isEvalOpponent(name: string): boolean {
  if (['best', 'searchai', 'bot', 'searchai:strong', 'raw', ...ANCHOR_OPPONENTS].includes(name) || /^net:\d+$/.test(name)) return true;
  const m = /^searchai:(\d+(?:\.\d+)?)x$/.exec(name);
  return !!m && Number(m[1]) > 0;
}

/** Throws on an unknown opponent name, before any game is played (a typo would otherwise fail hours into an eval). */
export function checkEvalOpponents(names: string[]): void {
  const bad = names.filter(n => !isEvalOpponent(n));
  if (bad.length) throw new Error(`unknown eval opponent(s) ${bad.join(', ')} (use best, searchai, bot, searchai:strong, searchai:<m>x, epyc2 / anchor, raw, net:<sims>)`);
}

/** The run's encoder schema (resolved.json `encoder.schema`, absent = 1) must be the one this process encodes
 *  (RIFTFORGE_SCHEMA, read once at module load by src/ai/encode; the launcher sets it for every child). */
export function checkSchemaEnv(cfg: { runName?: string; encoder?: { schema?: number } }, env: string | undefined = process.env.RIFTFORGE_SCHEMA): void {
  const want = Number(cfg.encoder?.schema ?? 1), have = Number(env || 1);
  if (want !== have) throw new Error(`run ${cfg.runName ?? ''} uses encoder schema ${want} but this process encodes schema ${have}: run it with RIFTFORGE_SCHEMA=${want} (the launcher sets it)`);
}

function arg(n: string, d?: string) { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; }

export interface MatchResult {
  opponent: string; games: number; wins: number; losses: number; draws: number; errors: number; score: number; avgTurns: number; sec: number;
  /** games that hit the turn/action cap (counted in draws too) */
  timeouts: number;
  /** the net's searches with search.hidDeal on: [asked the server for the hidden-card head, got it and dealt weighted].
   *  Absent when hidDeal is off. dealt 0 of asked > 0: the server's model has no head (the match was uniform vs uniform) */
  hidSearches?: [number, number];
  /** "<net's deck> vs <opponent's deck>" → [wins, losses, draws] from the net's side */
  byMatchup: Record<string, [number, number, number]>;
  /** every game: deal index k (the net is in seat k % 2), result from the net's side, turns */
  perGame?: { k: number; result: 'W' | 'L' | 'D' | 'E'; turns: number }[];
}

async function main() {
  const runDir = arg('run'); if (!runDir) throw new Error('--run required');
  const cfg = loadResolved(runDir);
  // --env '{"hideRuneActions":true}': override env settings for an A/B without touching the run's config
  if (arg('env')) cfg.env = { ...cfg.env, ...JSON.parse(arg('env')!) };
  const step = Number(arg('step', '0'));
  const opponents = (arg('opponents') ?? cfg.eval.opponents.join(',')).split(',').filter(Boolean);
  checkEvalOpponents(opponents);
  checkSchemaEnv(cfg as { runName?: string; encoder?: { schema?: number } });
  // games per opponent: --games (all opponents) > eval.gamesByOpponent[opp] > eval.gamesPerOpponent. Bot games are cheap,
  // so the bot can get more of them for a tighter score (epyc-1: 120 bot, 40 for the others)
  const byOpp = (cfg.eval as { gamesByOpponent?: Record<string, number> }).gamesByOpponent ?? {};
  const gamesFor = (opp: string) => Number(arg('games') ?? byOpp[opp] ?? cfg.eval.gamesPerOpponent);
  const games = Math.max(...opponents.map(gamesFor));   // deals are drawn for the largest count; each opponent plays its first gamesFor(opp)
  const conc = Number(arg('concurrent', String((cfg.eval as { concurrentGames?: number }).concurrentGames ?? 4)));
  // Lanes in one process share one CPU core (the engine and SearchAI are synchronous). By default the games are split
  // over `procs` child processes (one per concurrent game), each playing its share of the deals; this parent merges.
  const shard = arg('shard') === undefined ? null : Number(arg('shard'));
  const shards = Number(arg('shards', '1'));
  const procs = Math.max(1, Math.min(Number(arg('procs', String(conc))), Math.ceil(games / 2)));
  if (shard === null) progress(runDir, step, { start: true, games, gamesByOpponent: Object.fromEntries(opponents.map(o => [o, gamesFor(o)])), opponents, procs });
  if (shard === null && procs > 1) return runSharded(runDir, cfg, step, games, opponents, conc, procs);
  // --backend inproc: uniform priors, no server (dry runs); inproc-hash: position-hashed answers, no server (tests)
  const ev: Evaluator = arg('backend') === 'inproc' ? new UniformEvaluator() : arg('backend') === 'inproc-hash' ? new HashEvaluator() : await InferenceClient.connect({ host: cfg.servers.host, port: Number(arg('port', String(cfg.servers.ports[0]))), clientId: 9999 });
  // eval.decks set: evals keep their own decks (widening the training pool then leaves the eval series comparable)
  // evals draw uniformly: practice weights (decks.weights) are for self-play only
  const picker = new DeckPicker({ ...(cfg.eval.decks ?? cfg.decks), weights: undefined });
  // eval.dealSeed set: the same deals at every step (paired comparison between checkpoints); otherwise seeded by step
  const dealKey = cfg.eval.dealSeed ?? step;
  const sharedRng = makeRng(cfg.seed * 31 + dealKey);
  const results: MatchResult[] = [];
  // --slot best: play the best-slot weights instead of the pinned eval.pt (a side experiment that must not depend on
  // the launcher re-pinning eval.pt mid-run)
  const mineSlot = arg('slot') === 'best' ? SLOT_BEST : evalSlot(ev);
  // the frozen anchor net (slot 3); checked once, so an old server fails the eval at once instead of every game
  const anchor = opponents.some(o => ANCHOR_OPPONENTS.includes(o)) ? anchorSlot(ev) : SLOT_ANCHOR;
  // --mine-sims N: the net's simulations per decision (default evalSearch.fullSims)
  // --mine-considered M: the net's Gumbel root candidates (default evalSearch.maxConsidered); only the net changes
  // --mine-edge-keys object|card: the net's search.edgeKeys (src/ai/selfplay/edge-keys.ts; default evalSearch.edgeKeys)
  // --mine-edge-prior-fill 0|1: the net's search.edgePriorFill (card keys only; default evalSearch.edgePriorFill)
  // --mine-obs-keys 0|1: the net's search.obsKeys (src/ai/selfplay/obs-keys.ts; default evalSearch.obsKeys)
  // --mine-hid-deal λ: the net's search.hidDeal in [0, 1] (weighted deal from the hidden-card head, src/ai/selfplay/hid-deal.ts;
  //   default evalSearch.hidDeal); the opponents keep evalSearch
  // --mine-known-cards 0|1: the net's search.knownCards (determinisations keep the cards the net knows, src/ai/determinize.ts;
  //   default evalSearch.knownCards); the opponents keep evalSearch
  const mineObsKeys = arg('mine-obs-keys');
  const mineKnown = arg('mine-known-cards');
  if (mineKnown !== undefined && mineKnown !== '0' && mineKnown !== '1') throw new Error(`--mine-known-cards must be 0 or 1 (got ${mineKnown})`);
  const mineHidDeal = arg('mine-hid-deal');
  if (mineHidDeal !== undefined && !(Number(mineHidDeal) >= 0 && Number(mineHidDeal) <= 1)) throw new Error(`--mine-hid-deal must be a number in [0, 1] (got ${mineHidDeal})`);
  if (mineObsKeys !== undefined && mineObsKeys !== '0' && mineObsKeys !== '1') throw new Error(`--mine-obs-keys must be 0 or 1 (got ${mineObsKeys})`);
  const mineEdgeKeys = arg('mine-edge-keys'), minePriorFill = arg('mine-edge-prior-fill');
  if (minePriorFill !== undefined && minePriorFill !== '0' && minePriorFill !== '1') throw new Error(`--mine-edge-prior-fill must be 0 or 1 (got ${minePriorFill})`);
  if (mineEdgeKeys !== undefined && mineEdgeKeys !== 'object' && mineEdgeKeys !== 'card') throw new Error(`--mine-edge-keys must be object or card (got ${mineEdgeKeys})`);
  const mineSearch = {
    ...cfg.evalSearch,
    ...(arg('mine-sims') ? { fullSims: Number(arg('mine-sims')) } : {}),
    ...(arg('mine-considered') ? { maxConsidered: Number(arg('mine-considered')) } : {}),
    ...(mineEdgeKeys ? { edgeKeys: mineEdgeKeys as 'object' | 'card' } : {}),
    ...(minePriorFill !== undefined ? { edgePriorFill: minePriorFill === '1' } : {}),
    ...(mineObsKeys !== undefined ? { obsKeys: mineObsKeys === '1' } : {}),
    ...(mineKnown !== undefined ? { knownCards: mineKnown === '1' } : {}),
    ...(mineHidDeal !== undefined ? { hidDeal: Number(mineHidDeal) } : {}),
  };
  const caps = { ...cfg.caps, maxTurns: maxTurnsAt(cfg.caps, step) };
  // drawn before any agent uses rng, so the deals are the same for every opponent and reproducible per step
  const deals = pairedDeals(picker, sharedRng, games, 1_000_000 + dealKey * 1000);
  const botRollbackFix = !!cfg.harness?.botRollbackFix;

  for (const opp of opponents) {
    const t0 = performance.now();
    const r: MatchResult = { opponent: opp, games: 0, wins: 0, losses: 0, draws: 0, errors: 0, score: 0, avgTurns: 0, sec: 0, timeouts: 0, byMatchup: {}, perGame: [] };
    let next = 0, turns = 0;
    if ((mineSearch.hidDeal ?? 0) > 0) r.hidSearches = [0, 0];
    // a shard plays whole pairs (k, k^1): both seat orders of a deal stay together
    const todo = [...Array(gamesFor(opp)).keys()].filter(k => shard === null || Math.floor(k / 2) % shards === shard);
    const lane = async () => {
      while (next < todo.length) {
        const k = todo[next++];
        const deal = deals[k];
        const nnSeat = (k % 2) as 0 | 1;   // the pair partner (k ^ 1) has the net in the other seat
        // eval.rngPerGame: this game's own stream for every agent in it; otherwise the process-wide one (the default)
        const rng = cfg.eval.rngPerGame ? makeRng(gameRngSeed(cfg.seed, dealKey, k)) : sharedRng;
        // engine bots answer with whole engine actions, which every env accepts, so all matches use the training env
        const env: SearchEnv<any> = await makeEnv(cfg.env.kind, cfg.env);
        const mine = new SearchAgent('latest', env, ev, mineSearch, caps, { record: false, noise: false, slot: mineSlot, rng });
        let theirs: Agent<any>;
        if (opp === 'best') theirs = new SearchAgent('best', env, ev, cfg.evalSearch, caps, { record: false, noise: false, slot: SLOT_BEST, rng });
        // the anchor: the same eval search (evalSearch, both sides at its fullSims), weights from slot 3
        else if (ANCHOR_OPPONENTS.includes(opp)) theirs = new SearchAgent(opp, env, ev, cfg.evalSearch, caps, { record: false, noise: false, slot: anchor, rng });
        // net:N = the same weights with N simulations per decision; raw = net:0 (the policy's top move, no search)
        else if (opp === 'raw' || /^net:\d+$/.test(opp)) {
          const sims = opp === 'raw' ? 0 : Number(opp.slice(4));
          theirs = new SearchAgent(opp, env, ev, { ...cfg.evalSearch, fullSims: sims }, caps, { record: false, noise: false, slot: mineSlot, rng });
        } else if (opp === 'searchai') {
          const ai = new SearchAI({ seed: k + 1, ...(cfg.eval.searchAiOptions as SearchOptions) });
          theirs = new EngineBotAgent('searchai', (g: GameState, p) => ai.choose(g, p));
        } else if (evalSearchAiOptions(opp, {}) !== null) {
          const ai = new SearchAI({ seed: k + 1, ...evalSearchAiOptions(opp, (cfg.eval.searchAiOptions ?? {}) as SearchOptions)! });
          theirs = new EngineBotAgent(opp, (g: GameState, p) => ai.choose(g, p));
        } else if (opp === 'bot') theirs = new EngineBotAgent('bot', (g: GameState, p) => chooseAction(g, p));
        else throw new Error(`unknown eval opponent ${opp}`);
        const agents: [Agent<any>, Agent<any>] = nnSeat === 0 ? [mine, theirs] : [theirs, mine];
        const g = await playGame({ env, agents, decks: deal.decks, seed: deal.seed, firstPlayer: deal.firstPlayer, caps, ...(botRollbackFix ? { botRollbackFix } : {}) });
        r.games++; turns += g.turns;
        if (r.hidSearches) { r.hidSearches[0] += mine.mcts.hidAsked; r.hidSearches[1] += mine.mcts.hidDealt; }
        progress(runDir, step, { game: true, opp, k, shard: shard ?? 0, status: g.status });
        r.perGame!.push({ k, turns: g.turns, result: g.status === 'error' ? 'E' : g.winner === null ? 'D' : g.winner === nnSeat ? 'W' : 'L' });
        if (g.status === 'error') { r.errors++; continue; }
        if (g.status === 'timeout') r.timeouts++;
        const key = `${deal.decks[nnSeat].name} vs ${deal.decks[1 - nnSeat].name}`;
        const m = (r.byMatchup[key] ??= [0, 0, 0]);
        if (g.winner === null) { r.draws++; m[2]++; } else if (g.winner === nnSeat) { r.wins++; m[0]++; } else { r.losses++; m[1]++; }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, conc) }, lane));
    const played = r.wins + r.losses + r.draws;
    r.score = played ? (r.wins + 0.5 * r.draws) / played : 0;
    r.avgTurns = r.games ? turns / r.games : 0;
    r.sec = (performance.now() - t0) / 1000;
    results.push(shard === null ? r : { ...r, turnsSum: turns } as MatchResult);
    console.log(`[eval${shard === null ? '' : ` shard ${shard}/${shards}`}] step ${step} vs ${opp}: ${r.wins}-${r.losses}-${r.draws} (timeouts ${r.timeouts}, errors ${r.errors}) score ${r.score.toFixed(3)} in ${r.sec.toFixed(0)}s`
      + (r.hidSearches ? ` (hidDeal: ${r.hidSearches[1]} of ${r.hidSearches[0]} searches dealt weighted)` : ''));
    if (r.hidSearches && r.hidSearches[0] > 0 && r.hidSearches[1] === 0) console.error(`[eval] WARNING: search.hidDeal is on but the server answered no hidden-card head output: its model has no head (or the server predates OBS_FLAG_HID), so these games dealt uniformly`);
  }
  const out = arg('out') ?? join(runDir, 'eval', `step-${step}.json`);
  mkdirSync(join(runDir, 'eval'), { recursive: true });
  writeFileSync(out, JSON.stringify({ step, time: Date.now(), results }, null, 1));
  if (shard === null) progress(runDir, step, { done: true });
  await ev.close?.();
  process.exit(0);
}

/** Parent of a sharded eval: start `procs` children (same deals, disjoint pairs), spread over the inference servers,
 *  then merge their results into the same step-<step>.json a single-process eval writes. */
async function runSharded(runDir: string, cfg: ReturnType<typeof loadResolved>, step: number, games: number, opponents: string[], conc: number, procs: number) {
  const { spawn } = await import('node:child_process');
  const { readFileSync, rmSync } = await import('node:fs');
  // one game per process leaves it mostly waiting on inference (~30% CPU on epyc-1): 3 lanes overlap those waits
  const lanes = Math.max(3, Math.ceil(conc / procs));
  const tmp = join(arg('scratch') ?? join(runDir, 'eval'), `.step-${step}.shards`);
  mkdirSync(tmp, { recursive: true });
  const ports = cfg.servers.ports;
  const t0 = performance.now();
  const codes = await Promise.all(Array.from({ length: procs }, (_, i) => new Promise<number>(resolve => {
    const a = ['--run', runDir, '--step', String(step), ...(arg('games') ? ['--games', arg('games')!] : []), '--opponents', opponents.join(','),
      '--concurrent', String(lanes), '--shard', String(i), '--shards', String(procs), '--port', String(ports[i % ports.length]),
      '--out', join(tmp, `${i}.json`), ...(arg('backend') ? ['--backend', arg('backend')!] : []),
      ...(arg('slot') ? ['--slot', arg('slot')!] : []), ...(arg('mine-sims') ? ['--mine-sims', arg('mine-sims')!] : []),
      ...(arg('mine-considered') ? ['--mine-considered', arg('mine-considered')!] : []),
      ...(arg('mine-edge-keys') ? ['--mine-edge-keys', arg('mine-edge-keys')!] : []),
      ...(arg('mine-edge-prior-fill') ? ['--mine-edge-prior-fill', arg('mine-edge-prior-fill')!] : []),
      ...(arg('mine-obs-keys') ? ['--mine-obs-keys', arg('mine-obs-keys')!] : []),
      ...(arg('mine-known-cards') ? ['--mine-known-cards', arg('mine-known-cards')!] : []),
      ...(arg('mine-hid-deal') ? ['--mine-hid-deal', arg('mine-hid-deal')!] : []),
      ...(arg('env') ? ['--env', arg('env')!] : []), ...(arg('scratch') ? ['--scratch', arg('scratch')!] : [])];
    const c = spawn(process.execPath, [...process.execArgv, process.argv[1], ...a], { stdio: 'inherit' });
    c.on('exit', code => resolve(code ?? 1));
    c.on('error', () => resolve(1));
  })));
  if (codes.some(c => c !== 0)) { console.error(`[eval] fatal: shard exit codes ${codes.join(',')}`); process.exit(2); }
  const parts = codes.map((_, i) => JSON.parse(readFileSync(join(tmp, `${i}.json`), 'utf8')) as { results: (MatchResult & { turnsSum: number })[] });
  const results: MatchResult[] = opponents.map(opp => {
    const rs = parts.map(p => p.results.find(x => x.opponent === opp)!);
    const r: MatchResult = { opponent: opp, games: 0, wins: 0, losses: 0, draws: 0, errors: 0, score: 0, avgTurns: 0, sec: 0, timeouts: 0, byMatchup: {}, perGame: [] };
    let turns = 0;
    for (const x of rs) {
      r.perGame!.push(...(x.perGame ?? []));
      if (x.hidSearches) { const h = (r.hidSearches ??= [0, 0]); h[0] += x.hidSearches[0]; h[1] += x.hidSearches[1]; }
      r.games += x.games; r.wins += x.wins; r.losses += x.losses; r.draws += x.draws; r.errors += x.errors; r.timeouts += x.timeouts;
      turns += x.turnsSum; r.sec = Math.max(r.sec, x.sec);
      for (const [k, v] of Object.entries(x.byMatchup)) { const m = (r.byMatchup[k] ??= [0, 0, 0]); m[0] += v[0]; m[1] += v[1]; m[2] += v[2]; }
    }
    r.perGame!.sort((a, b) => a.k - b.k);
    const played = r.wins + r.losses + r.draws;
    r.score = played ? (r.wins + 0.5 * r.draws) / played : 0;
    r.avgTurns = r.games ? turns / r.games : 0;
    console.log(`[eval] step ${step} vs ${opp}: ${r.wins}-${r.losses}-${r.draws} (timeouts ${r.timeouts}, errors ${r.errors}) score ${r.score.toFixed(3)} (${procs} processes)`
      + (r.hidSearches ? ` (hidDeal: ${r.hidSearches[1]} of ${r.hidSearches[0]} searches dealt weighted)` : ''));
    return r;
  });
  const out = arg('out') ?? join(runDir, 'eval', `step-${step}.json`);
  writeFileSync(out, JSON.stringify({ step, time: Date.now(), results }, null, 1));
  rmSync(tmp, { recursive: true, force: true });
  progress(runDir, step, { done: true });
  console.log(`[eval] step ${step}: ${procs} processes, ${((performance.now() - t0) / 1000).toFixed(0)}s`);
  process.exit(0);
}

// run only as a script (sharded children too), not when a test imports the helpers above
const isMain = (() => { try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) main().catch(e => { console.error(`[eval] fatal: ${(e as Error).stack ?? e}`); process.exit(2); });
