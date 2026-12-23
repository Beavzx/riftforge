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
// are counted (they also score as draws) and results are broken down by matchup (net's deck vs opponent's deck), by
// the net's deck (byDeck) and per game (perGame: both decks and whether the net went first).
// eval.panel (2026-12-21; absent = everything above, unchanged): a rotating schedule over a deck pool.
//   panel = a second frozen network, ckpt/panel.pt served from slot 4 (eval.panel.net), with the same eval search as
//   the net. It only exists as an eval opponent: self-play asks the servers for slots 0 and 1 and nothing else.
//   The opponents in eval.panel.opponents (always `panel` itself) play the panel's deals instead of the fixed ones:
//   deals [from, from + n) of an endless list in which every cycle holds every pairing of the panel's decks once
//   (decks.ts panelDeals). `from` is where the newest earlier eval of the run stopped (its file's panel.next; 0 for
//   the first), or --panel-from N. Opponents not listed keep eval.decks and eval.dealSeed, deal for deal as before.
// Writes runs/<name>/eval/step-<step>.json. Every file carries `code`: the git state of the checkout this tool ran
// from (commit, branch, dirty; with uncommitted changes also a hash of the diff and the changed files), because an
// eval runs the working tree as it is when the eval starts, whatever the run was launched from.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GameState } from '../src/engine/types.ts';
import { chooseAction } from '../src/engine/index.ts';
import { SearchAI, type SearchOptions } from '../src/ai/index.ts';
import { makeRng, seedToState } from '../src/engine/rng.ts';
import { loadResolved, maxTurnsAt, type DeckConfig, type ResolvedConfig } from '../src/ai/selfplay/config.ts';
import { makeEnv, type SearchEnv } from '../src/ai/selfplay/env.ts';
import { anchorSlot, evalSlot, InferenceClient, panelSlot, SLOT_ANCHOR, SLOT_BEST, SLOT_PANEL } from '../src/ai/selfplay/client.ts';
import { HashEvaluator, UniformEvaluator, type Evaluator } from '../src/ai/selfplay/evaluator.ts';
import { DeckPicker, loadDeckFile, pairedDeals, panelCycle, panelDeals, type Deal } from '../src/ai/selfplay/decks.ts';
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

/** The git state of a checkout (default: the one this file is in), the same fields as python/riftzero/version.py:
 *  { commit, branch, dirty } and, when tracked files differ from the commit, `diff` (sha1 of `git diff HEAD`) and
 *  `changed` (the first 20 changed files). {} outside a git checkout. Reads only: git takes none of its optional
 *  locks, so the index is not refreshed on disk. */
export function codeVersion(root: string = join(fileURLToPath(import.meta.url), '..', '..')): CodeVersion {
  const git = (...a: string[]): string | null => {
    try { return execFileSync('git', ['--no-optional-locks', ...a], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000, maxBuffer: 256 << 20 }); } catch { return null; }
  };
  const commit = git('rev-parse', 'HEAD')?.trim();
  if (!commit) return {};
  const out: CodeVersion = { commit };
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD')?.trim();
  if (branch && branch !== 'HEAD') out.branch = branch;
  const status = git('status', '--porcelain', '--untracked-files=no');
  if (status === null) return out;
  const changed = status.split('\n').filter(l => l.trim()).map(l => l.slice(3));
  out.dirty = changed.length > 0;
  if (changed.length) {
    const diff = git('diff', 'HEAD');
    if (diff !== null) out.diff = createHash('sha1').update(diff, 'utf8').digest('hex');
    out.changed = changed.slice(0, 20);
  }
  return out;
}
export interface CodeVersion { commit?: string; branch?: string; dirty?: boolean; diff?: string; changed?: string[] }

/** The anchor opponent's names: `epyc2` (epyc-3's yardstick, epyc-2's final net) and the generic `anchor`. */
export const ANCHOR_OPPONENTS: readonly string[] = ['epyc2', 'anchor'];
/** The panel opponent: the second frozen net (eval.panel.net → ckpt/panel.pt, slot 4). */
export const PANEL_OPPONENT = 'panel';

/** Eval opponents this tool plays: best, searchai, bot, searchai:strong, searchai:<m>x (m > 0), epyc2 / anchor, panel,
 *  and the side-experiment names raw and net:<sims>. Same list as python/riftzero/config.py check_eval_opponents. */
export function isEvalOpponent(name: string): boolean {
  if (['best', 'searchai', 'bot', 'searchai:strong', 'raw', PANEL_OPPONENT, ...ANCHOR_OPPONENTS].includes(name) || /^net:\d+$/.test(name)) return true;
  const m = /^searchai:(\d+(?:\.\d+)?)x$/.exec(name);
  return !!m && Number(m[1]) > 0;
}

/** Throws on an unknown opponent name, before any game is played (a typo would otherwise fail hours into an eval). */
export function checkEvalOpponents(names: string[]): void {
  const bad = names.filter(n => !isEvalOpponent(n));
  if (bad.length) throw new Error(`unknown eval opponent(s) ${bad.join(', ')} (use best, searchai, bot, searchai:strong, searchai:<m>x, epyc2 / anchor, panel, raw, net:<sims>)`);
}

/** resolved.json `eval.panel`: the panel's decks and the opponents that play its deals (config.py resolve). */
export interface PanelConfig { decks: DeckConfig; opponents: string[] }

/** The panel block of an eval file: which slice of the panel's deal list this eval played. `next` is where the
 *  following eval starts; `cycle` deals hold every pairing of `decks` once; `net` is ckpt/panel.json (the frozen
 *  opponent's source, sha256 and step) when the run has one. */
export interface PanelRecord { from: number; deals: number; next: number; cycle: number; decks: string[]; opponents: string[]; net?: Record<string, unknown> }

/** One opponent's games: deal k (the net sits in seat k % 2), the rng seed of game k under eval.rngPerGame, and for a
 *  panel opponent the deal's number in the panel's list. */
export interface OpponentPlan { schedule: 'fixed' | 'panel'; games: number; deals: Deal[]; rngSeed: (k: number) => number; dealNo?: (k: number) => number }
export interface EvalPlan { byOpponent: Record<string, OpponentPlan>; panel?: PanelRecord }

/** eval.rngPerGame: game k's own search stream, from the run seed, the deal key and k only. */
export function gameRngSeed(seed: number, dealKey: number, k: number): number {
  return (seedToState(seed * 31 + dealKey) ^ Math.imul(k + 1, 0x9e3779b1)) >>> 0;
}

/** Where the panel's next slice starts: `panel.next` of the newest eval file of an earlier step in `evalDir`, else 0.
 *  A rerun of a step therefore replays that step's slice, and a failed eval (no file) does not use one up. */
export function panelNext(evalDir: string, step: number): number {
  let names: string[] = [];
  try { names = readdirSync(evalDir); } catch { return 0; }
  const earlier = names.map(f => ({ f, s: Number(/^step-(\d+)\.json$/.exec(f)?.[1] ?? NaN) })).filter(x => x.s < step).sort((a, b) => b.s - a.s);
  for (const { f } of earlier) {
    try {
      const next = (JSON.parse(readFileSync(join(evalDir, f), 'utf8')) as { panel?: { next?: number } }).panel?.next;
      if (typeof next === 'number' && Number.isInteger(next) && next >= 0) return next;
    } catch { /* an unreadable file: look further back */ }
  }
  return 0;
}

/** Which deals every opponent plays.
 *  Fixed opponents: pairedDeals over eval.decks (else the training decks, never with practice weights), drawn from
 *  `rng` = makeRng(seed * 31 + dealKey), dealKey = eval.dealSeed ?? step. Without eval.panel this is the whole plan
 *  and exactly what the tool always did: one list, as long as the largest game count, shared by every opponent.
 *  Panel opponents (eval.panel.opponents ∩ opponents, plus `panel`): panelDeals [from, from + n), n = half the
 *  largest panel game count (rounded up); each plays the first of them. The panel's order does not depend on the step
 *  (seeded by eval.dealSeed ?? 0), so successive evals walk through the cycles. */
export function evalPlan(cfg: Pick<ResolvedConfig, 'seed' | 'decks'> & { eval: ResolvedConfig['eval'] & { panel?: PanelConfig } }, step: number,
  opponents: string[], gamesFor: (opp: string) => number, o: { panelFrom?: number; rng?: () => number } = {}): EvalPlan {
  const dealKey = cfg.eval.dealSeed ?? step;
  const rng = o.rng ?? makeRng(cfg.seed * 31 + dealKey);
  const pn = cfg.eval.panel;
  const onPanel = (opp: string) => !!pn && (opp === PANEL_OPPONENT || pn.opponents.includes(opp));
  if (opponents.includes(PANEL_OPPONENT) && !pn) throw new Error('the eval opponent `panel` needs eval.panel (its decks and eval.panel.net) in the run config');
  const fixed = opponents.filter(x => !onPanel(x)), panel = opponents.filter(onPanel);
  const plan: EvalPlan = { byOpponent: {} };
  if (fixed.length) {
    // evals draw uniformly: practice weights (decks.weights) are for self-play only
    const picker = new DeckPicker({ ...(cfg.eval.decks ?? cfg.decks), weights: undefined });
    const deals = pairedDeals(picker, rng, Math.max(...fixed.map(gamesFor)), 1_000_000 + dealKey * 1000);
    for (const opp of fixed) plan.byOpponent[opp] = { schedule: 'fixed', games: gamesFor(opp), deals, rngSeed: k => gameRngSeed(cfg.seed, dealKey, k) };
  }
  if (panel.length) {
    const decks = pn!.decks.pool.map(loadDeckFile);
    const from = o.panelFrom ?? 0, n = Math.ceil(Math.max(...panel.map(gamesFor)) / 2);
    const key = cfg.eval.dealSeed ?? 0;
    const list = panelDeals(decks, cfg.seed * 31 + key, from, n, PANEL_BASE_SEED + (key % 1000) * 1_000_000);
    const deals = list.flatMap(d => [d, d]);
    // a panel game's rng stream is named by its deal number, so it never repeats from one eval to the next
    for (const opp of panel) plan.byOpponent[opp] = { schedule: 'panel', games: gamesFor(opp), deals, dealNo: k => from + (k >> 1),
      rngSeed: k => gameRngSeed(cfg.seed, key ^ PANEL_RNG_KEY, 2 * (from + (k >> 1)) + (k & 1)) };
    plan.panel = { from, deals: n, next: from + n, cycle: panelCycle(decks.length), decks: decks.map(d => d.name), opponents: panel };
  }
  return plan;
}
/** Engine seeds of the panel's deals start here (the fixed deals use 1,000,000 + dealKey * 1000 + j). */
export const PANEL_BASE_SEED = 100_000_000;
const PANEL_RNG_KEY = 0x50414e45;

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
  /** the net's deck → [wins, losses, draws] over all the opponent's decks (byMatchup summed) */
  byDeck?: Record<string, [number, number, number]>;
  /** fixed: the same deals at every eval (eval.decks, eval.dealSeed); panel: this eval's slice of the rotating panel */
  schedule?: 'fixed' | 'panel';
  /** every game: deal index k (the net is in seat k % 2), result from the net's side, turns, the net's deck and the
   *  opponent's, whether the net went first, and for a panel game the deal's number in the panel's list (two evals
   *  played the same deal only if this matches) */
  perGame?: PerGame[];
}
export interface PerGame { k: number; result: 'W' | 'L' | 'D' | 'E'; turns: number; deck: string; vs: string; first: 0 | 1; deal?: number }

/** byMatchup summed over the opponent's decks. */
export function byDeckOf(byMatchup: Record<string, [number, number, number]>): Record<string, [number, number, number]> {
  const out: Record<string, [number, number, number]> = {};
  for (const [k, v] of Object.entries(byMatchup)) { const m = (out[k.split(' vs ')[0]] ??= [0, 0, 0]); m[0] += v[0]; m[1] += v[1]; m[2] += v[2]; }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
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
  // the panel's slice: --panel-from, else where the run's newest earlier eval stopped (always read from the run's own
  // eval files, so a --scratch side experiment continues the run's sequence without moving it)
  const pn = (cfg.eval as { panel?: PanelConfig }).panel;
  const usesPanel = !!pn && opponents.some(x => x === PANEL_OPPONENT || pn.opponents.includes(x));
  if (arg('panel-from') !== undefined && !(Number.isInteger(Number(arg('panel-from'))) && Number(arg('panel-from')) >= 0)) throw new Error(`--panel-from must be a whole number >= 0 (got ${arg('panel-from')})`);
  const panelFrom = !usesPanel ? undefined : arg('panel-from') !== undefined ? Number(arg('panel-from')) : panelNext(join(runDir, 'eval'), step);
  const conc = Number(arg('concurrent', String((cfg.eval as { concurrentGames?: number }).concurrentGames ?? 4)));
  // Lanes in one process share one CPU core (the engine and SearchAI are synchronous). By default the games are split
  // over `procs` child processes (one per concurrent game), each playing its share of the deals; this parent merges.
  const shard = arg('shard') === undefined ? null : Number(arg('shard'));
  const shards = Number(arg('shards', '1'));
  const procs = Math.max(1, Math.min(Number(arg('procs', String(conc))), Math.ceil(games / 2)));
  // the code this eval runs, read once (the parent of a sharded eval; its children start from the same tree at once)
  const code = shard === null ? codeVersion() : undefined;
  if (shard === null) progress(runDir, step, { start: true, games, gamesByOpponent: Object.fromEntries(opponents.map(o => [o, gamesFor(o)])), opponents, procs });
  if (shard === null && procs > 1) return runSharded(runDir, cfg, step, games, opponents, conc, procs, panelFrom, code!);
  // --backend inproc: uniform priors, no server (dry runs); inproc-hash: position-hashed answers, no server (tests)
  const ev: Evaluator = arg('backend') === 'inproc' ? new UniformEvaluator() : arg('backend') === 'inproc-hash' ? new HashEvaluator() : await InferenceClient.connect({ host: cfg.servers.host, port: Number(arg('port', String(cfg.servers.ports[0]))), clientId: 9999 });
  // eval.decks set: evals keep their own decks (widening the training pool then leaves the eval series comparable)
  // eval.dealSeed set: the same deals at every step (paired comparison between checkpoints); otherwise seeded by step
  const dealKey = cfg.eval.dealSeed ?? step;
  const sharedRng = makeRng(cfg.seed * 31 + dealKey);
  const results: MatchResult[] = [];
  // --slot best: play the best-slot weights instead of the pinned eval.pt (a side experiment that must not depend on
  // the launcher re-pinning eval.pt mid-run). --slot panel: play the frozen panel net itself (slot 4): against the
  // opponent `panel` that is the net against itself, which must read 50% (the check that the panel is fair)
  const mineSlot = arg('slot') === 'best' ? SLOT_BEST : arg('slot') === 'panel' ? panelSlot(ev) : evalSlot(ev);
  // the frozen anchor net (slot 3); checked once, so an old server fails the eval at once instead of every game
  const anchor = opponents.some(o => ANCHOR_OPPONENTS.includes(o)) ? anchorSlot(ev) : SLOT_ANCHOR;
  // the frozen panel net (slot 4), checked the same way
  const panelNetSlot = opponents.includes(PANEL_OPPONENT) ? panelSlot(ev) : SLOT_PANEL;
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
  const plan = evalPlan(cfg as Parameters<typeof evalPlan>[0], step, opponents, gamesFor, { panelFrom, rng: sharedRng });
  const botRollbackFix = !!cfg.harness?.botRollbackFix;

  for (const opp of opponents) {
    const t0 = performance.now();
    const op = plan.byOpponent[opp];
    const r: MatchResult = { opponent: opp, games: 0, wins: 0, losses: 0, draws: 0, errors: 0, score: 0, avgTurns: 0, sec: 0, timeouts: 0, byMatchup: {}, schedule: op.schedule, perGame: [] };
    let next = 0, turns = 0;
    if ((mineSearch.hidDeal ?? 0) > 0) r.hidSearches = [0, 0];
    // a shard plays whole pairs (k, k^1): both seat orders of a deal stay together
    const todo = [...Array(gamesFor(opp)).keys()].filter(k => shard === null || Math.floor(k / 2) % shards === shard);
    const lane = async () => {
      while (next < todo.length) {
        const k = todo[next++];
        const deal = op.deals[k];
        const nnSeat = (k % 2) as 0 | 1;   // the pair partner (k ^ 1) has the net in the other seat
        // eval.rngPerGame: this game's own stream for every agent in it; otherwise the process-wide one (the default)
        const rng = cfg.eval.rngPerGame ? makeRng(op.rngSeed(k)) : sharedRng;
        // engine bots answer with whole engine actions, which every env accepts, so all matches use the training env
        const env: SearchEnv<any> = await makeEnv(cfg.env.kind, cfg.env);
        const mine = new SearchAgent('latest', env, ev, mineSearch, caps, { record: false, noise: false, slot: mineSlot, rng });
        let theirs: Agent<any>;
        if (opp === 'best') theirs = new SearchAgent('best', env, ev, cfg.evalSearch, caps, { record: false, noise: false, slot: SLOT_BEST, rng });
        // the anchor: the same eval search (evalSearch, both sides at its fullSims), weights from slot 3
        else if (ANCHOR_OPPONENTS.includes(opp)) theirs = new SearchAgent(opp, env, ev, cfg.evalSearch, caps, { record: false, noise: false, slot: anchor, rng });
        // the panel net: the second frozen network, same eval search, weights from slot 4
        else if (opp === PANEL_OPPONENT) theirs = new SearchAgent(opp, env, ev, cfg.evalSearch, caps, { record: false, noise: false, slot: panelNetSlot, rng });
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
        r.perGame!.push({ k, turns: g.turns, result: g.status === 'error' ? 'E' : g.winner === null ? 'D' : g.winner === nnSeat ? 'W' : 'L',
          deck: deal.decks[nnSeat].name, vs: deal.decks[1 - nnSeat].name, first: deal.firstPlayer === nnSeat ? 1 : 0,
          ...(op.dealNo ? { deal: op.dealNo(k) } : {}) });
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
    r.byDeck = byDeckOf(r.byMatchup);
    results.push(shard === null ? r : { ...r, turnsSum: turns } as MatchResult);
    console.log(`[eval${shard === null ? '' : ` shard ${shard}/${shards}`}] step ${step} vs ${opp}: ${r.wins}-${r.losses}-${r.draws} (timeouts ${r.timeouts}, errors ${r.errors}) score ${r.score.toFixed(3)} in ${r.sec.toFixed(0)}s`
      + (r.hidSearches ? ` (hidDeal: ${r.hidSearches[1]} of ${r.hidSearches[0]} searches dealt weighted)` : ''));
    if (r.hidSearches && r.hidSearches[0] > 0 && r.hidSearches[1] === 0) console.error(`[eval] WARNING: search.hidDeal is on but the server answered no hidden-card head output: its model has no head (or the server predates OBS_FLAG_HID), so these games dealt uniformly`);
  }
  const out = arg('out') ?? join(runDir, 'eval', `step-${step}.json`);
  mkdirSync(join(runDir, 'eval'), { recursive: true });
  writeFileSync(out, JSON.stringify({ step, time: Date.now(), ...(code ? { code } : {}), ...(plan.panel ? { panel: panelRecord(runDir, plan.panel) } : {}), results }, null, 1));
  if (shard === null) progress(runDir, step, { done: true });
  await ev.close?.();
  process.exit(0);
}

/** The eval file's panel block: the slice played, plus the frozen net's identity (ckpt/panel.json, written by the
 *  launcher when it installed eval.panel.net) when the run has one. */
function panelRecord(runDir: string, p: PanelRecord): PanelRecord {
  try { return { ...p, net: JSON.parse(readFileSync(join(runDir, 'ckpt', 'panel.json'), 'utf8')) as Record<string, unknown> }; } catch { return p; }
}

/** eval.servers N (default absent = every server, as before): a sharded eval's processes use only the first N inference
 *  servers. An eval's requests name other model slots than self-play's, and a server runs one forward pass per slot of
 *  a batch: spread over every server, each server's every batch carries those small extra passes; on one server the
 *  eval's requests share fewer, fuller passes and the other servers' batches stay whole
 *  (docs/ai/inference-throughput-2026-12.md). The games are the same: every server holds the same weights. */
export function evalPorts(ports: number[], n?: number): number[] {
  return n && n >= 1 ? ports.slice(0, Math.min(n, ports.length)) : ports;
}

/** Parent of a sharded eval: start `procs` children (same deals, disjoint pairs), spread over the inference servers,
 *  then merge their results into the same step-<step>.json a single-process eval writes. */
async function runSharded(runDir: string, cfg: ReturnType<typeof loadResolved>, step: number, games: number, opponents: string[], conc: number, procs: number, panelFrom: number | undefined, code: CodeVersion) {
  const { spawn } = await import('node:child_process');
  const { rmSync } = await import('node:fs');
  // one game per process leaves it mostly waiting on inference (~30% CPU on epyc-1): 3 lanes overlap those waits
  const lanes = Math.max(3, Math.ceil(conc / procs));
  const tmp = join(arg('scratch') ?? join(runDir, 'eval'), `.step-${step}.shards`);
  mkdirSync(tmp, { recursive: true });
  const ports = evalPorts(cfg.servers.ports, cfg.eval.servers);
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
      ...(arg('env') ? ['--env', arg('env')!] : []), ...(arg('scratch') ? ['--scratch', arg('scratch')!] : []),
      // every shard plays the same slice of the panel: the parent decides where it starts
      ...(panelFrom !== undefined ? ['--panel-from', String(panelFrom)] : [])];
    const c = spawn(process.execPath, [...process.execArgv, process.argv[1], ...a], { stdio: 'inherit' });
    c.on('exit', code => resolve(code ?? 1));
    c.on('error', () => resolve(1));
  })));
  if (codes.some(c => c !== 0)) { console.error(`[eval] fatal: shard exit codes ${codes.join(',')}`); process.exit(2); }
  const parts = codes.map((_, i) => JSON.parse(readFileSync(join(tmp, `${i}.json`), 'utf8')) as { panel?: PanelRecord; results: (MatchResult & { turnsSum: number })[] });
  const results: MatchResult[] = opponents.map(opp => {
    const rs = parts.map(p => p.results.find(x => x.opponent === opp)!);
    const r: MatchResult = { opponent: opp, games: 0, wins: 0, losses: 0, draws: 0, errors: 0, score: 0, avgTurns: 0, sec: 0, timeouts: 0, byMatchup: {}, schedule: rs[0].schedule, perGame: [] };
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
    r.byDeck = byDeckOf(r.byMatchup);
    console.log(`[eval] step ${step} vs ${opp}: ${r.wins}-${r.losses}-${r.draws} (timeouts ${r.timeouts}, errors ${r.errors}) score ${r.score.toFixed(3)} (${procs} processes)`
      + (r.hidSearches ? ` (hidDeal: ${r.hidSearches[1]} of ${r.hidSearches[0]} searches dealt weighted)` : ''));
    return r;
  });
  const out = arg('out') ?? join(runDir, 'eval', `step-${step}.json`);
  const panel = parts[0].panel;   // the same in every shard (same --panel-from)
  writeFileSync(out, JSON.stringify({ step, time: Date.now(), code, ...(panel ? { panel } : {}), results }, null, 1));
  rmSync(tmp, { recursive: true, force: true });
  progress(runDir, step, { done: true });
  console.log(`[eval] step ${step}: ${procs} processes, ${((performance.now() - t0) / 1000).toFixed(0)}s`);
  process.exit(0);
}

// run only as a script (sharded children too), not when a test imports the helpers above
const isMain = (() => { try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) main().catch(e => { console.error(`[eval] fatal: ${(e as Error).stack ?? e}`); process.exit(2); });
