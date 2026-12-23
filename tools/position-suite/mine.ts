// POSITION SUITE: find decisions in recorded games whose answer the engine can prove.
//
//   node --import tsx tools/position-suite/mine.ts --games a.jsonl[,b.jsonl] --out cands.jsonl [--shard k/n]
//        [--screen 150] [--budget 500] [--total 2500] [--last-turns 3]
//
// Every decision of every recorded game is a candidate. A cheap test on the public numbers picks the ones where a
// proof can exist at all (the decider can still reach the victory score this turn; or the other player can: by the
// rest of their turn, or by holding at the start of their next one). For each such decision every option is taken in
// turn (the live run's env: what the net is offered) and classified with solve.ts:
//   W  yes: after this option the decider wins this turn against every reply in every world it considers possible
//      no : it has no way to win this turn for certain after this option (searched exhaustively)
//   L  yes: after this option the other player wins for certain (by the horizon, using nothing hidden)
//   S  yes: after this option the decider is certain not to have lost at the horizon
//   safeWorld: in at least one of a few sampled worlds the other player cannot force the win by the horizon
// A proof that does not finish within its step budget is 'unknown' and certifies nothing. To keep the cost down a short
// search first asks whether the decider has any certain win at all (W), or whether passing / ending the turn is a
// certain loss (L); only then is every option classified.
// Nothing is decided here about which decisions go into the suite (build.ts does that); this only writes what was proved.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { GameState, PlayerId } from '../../src/engine/types.ts';
import { RollbackError } from '../../src/ai/selfplay/env.ts';
import { FactoredEnv, type FState } from '../../src/ai/selfplay/factored-env.ts';
import type { FactorOptions } from '../../src/ai/env/factored.ts';
import { makeRng } from '../../src/engine/rng.ts';
import { cardDb } from '../sim-lib.ts';
import { deckByName, fstateAt, liveEnv, LIVE_FACTOR, readJsonl, replayMany, type FChoices, type GameRec, type PickRec } from './lib.ts';
import { newStats, prove, stopAfterHold, stopThisTurn, type SolveCtx, type SolveStats, type Verdict } from './solve.ts';

function arg(n: string, d?: string) { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; }

/** The env of anybody answering a proof: no strategy filters (the bare rune abilities stay hidden: payments already tap
 *  and recycle runes, docs/ai/selfplay-action-filters.md section 1; identical options are merged), every payment plan. */
export const FULL_FACTOR: FactorOptions = { payment: 'all' };
export function fullEnv(): FactoredEnv { return new FactoredEnv(FULL_FACTOR, { hideRuneActions: true, dedupOptions: true }); }

/** Does a decklist hold a source of points other than conquering and holding ("score 1 point")? Then the point bound
 *  of solve.ts is not used for its games. */
const EXTRA_POINTS = new Map<string, boolean>();
export function hasExtraPoints(deck: string): boolean {
  let v = EXTRA_POINTS.get(deck);
  if (v === undefined) {
    const d = deckByName(deck).deck, db = cardDb();
    v = [d.legend, d.champion, ...d.main, ...d.battlefields].some(id => /scores? \d+ points?|gains? \d+ points?/i.test(db[id]?.text ?? ''));
    EXTRA_POINTS.set(deck, v);
  }
  return v;
}

export interface Classified {
  actor: PlayerId; n: number; keys: string[]; labels: string[];
  /** the short root searches: any certain win this turn; does every option lose for certain; does some option survive for certain */
  rootW?: Verdict; rootL?: Verdict; rootS?: Verdict;
  /** per option */
  W?: Verdict[]; L?: Verdict[]; S?: Verdict[]; safeWorld?: (boolean | null)[];
  Wline?: string[][];
  /** options the engine rolls back (never moves) */
  illegal?: number[];
  steps: number; aborts: Record<string, number>;
}

export interface Cand extends Classified {
  game: string; ply: number; path: string[]; turn: number; active: PlayerId; decks: [string, string];
  kind: string; prompt: string; points: number[]; played: string; ms: number;
}

export interface MineOpts {
  /** steps of the short root search (any certain win?) and of the first L proof (does passing lose for certain?) */
  screen: number;
  /** steps per proof once a decision passed its screen, and for the whole decision */
  budget: number; total: number;
  /** sampled worlds for safeWorld */
  worlds: number;
  /** decisions with more options are skipped; more than maxL options: no L / S classification */
  maxOptions: number; maxL: number;
}
export const MINE_DEFAULTS: MineOpts = { screen: 150, budget: 400, total: 3000, worlds: 2, maxOptions: 24, maxL: 8 };

/** What the public numbers allow: can `me` still reach the victory score this turn / can the other player by the horizon. */
export function prefilter(g: GameState, me: PlayerId, extra: boolean): { canWin: boolean; threat: boolean } {
  const opp = (1 - me) as PlayerId, vs = g.victoryScore, x = extra ? 1 : 0;
  const unscored = (p: PlayerId) => g.battlefields.filter(b => !b.scoredThisTurnBy.includes(p)).length;
  const canWin = g.players[me].points + unscored(me) + x >= vs;
  const threat = g.activePlayer === opp
    ? g.players[opp].points + unscored(opp) + x >= vs
    : g.players[opp].points + g.battlefields.filter(b => b.controller === opp).length + x >= vs;
  return { canWin, threat };
}

export function solveCtx(g: GameState, me: PlayerId, envMine: FactoredEnv, envFull: FactoredEnv, extra: boolean, nodes: number, stats: SolveStats = newStats()): SolveCtx {
  const minDeck = Math.min(...g.players.map(p => p.mainDeck.length));
  return { me, envMine, optsMine: LIVE_FACTOR, envFull, optsFull: FULL_FACTOR, nodes, stats, pointBound: !extra && minDeck >= 6 };
}

/** Classify every option of one decision. `want` forces the W / L work whatever the screens say (verification). */
export function classify(g: GameState, path: string[], envMine: FactoredEnv, envFull: FactoredEnv,
  o: MineOpts & { seed: number; extra: boolean; want?: { W?: boolean; L?: boolean } }): Classified {
  const s0 = fstateAt(g, path);
  const me = g.pending!.player, opp = (1 - me) as PlayerId;
  const ch0 = envMine.choices(s0, me) as FChoices;
  const opts = ch0.map.map(k => ch0.node.choice.options[k]);
  const pf = prefilter(g, me, o.extra);
  const stats = newStats();
  const mk = (nodes: number): SolveCtx => solveCtx(g, me, envMine, envFull, o.extra, nodes, stats);
  const left = () => Math.max(0, o.total - stats.steps);
  const kids: (FState | null)[] = [];
  const illegal: number[] = [];
  for (let i = 0; i < ch0.n; i++) {
    try { kids.push(envMine.step(s0, i, ch0)); }
    catch (e) { if (!(e instanceof RollbackError)) throw e; kids.push(null); illegal.push(i); }
  }
  const out: Classified = { actor: me, n: ch0.n, keys: ch0.keys, labels: opts.map(x => x.label), steps: 0, aborts: stats.aborts, ...(illegal.length ? { illegal } : {}) };

  /** In at least one of a few sampled worlds, the other player cannot force the win by the horizon after this option
   *  (full-information search in that world). null: not settled within the budget. */
  const safeWorld = (k: FState, i: number, PS: Parameters<typeof prove>[2]): boolean | null => {
    let safe: boolean | null = false;
    const wr = makeRng(o.seed * 7 + i + 1);
    for (let w = 0; w < o.worlds && left() > 0; w++) {
      let world: FState;
      try { world = envFull.determinize(k, me, wr, { known: true }); } catch { safe = null; continue; }
      const v = prove({ ...mk(Math.min(o.budget, left())), fullInfo: true }, world, PS).verdict;
      if (v === 'yes') return true;
      if (v === 'unknown') safe = null;
    }
    return safe;
  };

  // ---- W: a certain win this turn
  const doW = o.want?.W ?? (pf.canWin && g.activePlayer === me);
  if (doW) {
    const P = { prover: me, goal: 'win' as const, stop: stopThisTurn(g.turn), turn0: g.turn };
    if (!o.want?.W) out.rootW = prove(mk(o.screen), s0, P).verdict;
    if (o.want?.W || out.rootW === 'yes') {
      out.W = []; out.Wline = [];
      let run = 0;   // proofs in a row that did not finish: after two the decision is given up (it is too large)
      for (const k of kids) {
        if (!k || left() <= 0 || (run >= 2 && !o.want?.W)) { out.W.push('unknown'); out.Wline.push([]); continue; }
        const r = prove(mk(Math.min(o.budget, left())), k, P);
        out.W.push(r.verdict); out.Wline.push(r.line.slice(0, 10));
        run = r.verdict === 'unknown' ? run + 1 : 0;
      }
    }
  }

  // ---- L / S: a certain loss by the horizon, and the options that avoid it
  const doL = o.want?.L ?? pf.threat;
  if (doL && o.want?.L) {
    // verification: every proof in full, whatever the screens would say
    const stop = stopAfterHold(g, me);
    const PL = { prover: opp, goal: 'win' as const, stop, turn0: g.turn }, PS = { prover: me, goal: 'survive' as const, stop, turn0: g.turn };
    out.L = kids.map(k => (k ? prove(mk(o.budget), k, PL).verdict : 'unknown'));
    out.S = kids.map((k, i) => (out.L![i] === 'yes' ? 'no' : k ? prove(mk(o.budget), k, PS).verdict : 'unknown'));
    out.safeWorld = kids.map((k, i) => (out.L![i] === 'yes' ? false : out.S![i] === 'yes' ? true : k ? safeWorld(k, i, PS) : null));
  } else if (doL) {
    const stop = stopAfterHold(g, me);
    const PL = { prover: opp, goal: 'win' as const, stop, turn0: g.turn };
    const PS = { prover: me, goal: 'survive' as const, stop, turn0: g.turn };
    // 1. passing / ending the turn: if that is not a certain loss, the decision is not looked at further
    const passive = opts.findIndex(x => x.action?.type === 'endTurn' || x.action?.type === 'pass');
    const Lp = passive >= 0 && kids[passive] ? prove(mk(o.screen), kids[passive]!, PL).verdict : null;
    if (Lp === null || Lp === 'yes') {
      // 2. does everything lose? (one short proof over all the options)
      out.rootL = prove(mk(o.screen * 2), s0, PL).verdict;
      if (out.rootL === 'yes') out.L = kids.map(() => 'yes' as Verdict);
      else if (ch0.n <= o.maxL) {
        // 3. is there an option that survives: for certain, or at least in one possible world? If none is found
        //    quickly the decision is left alone (it is lost, or too large to settle)
        out.rootS = prove(mk(o.screen * 2), s0, PS).verdict;
        let hope = out.rootS === 'yes';
        if (!hope) {
          const wr = makeRng(o.seed * 11 + 5);
          try { hope = prove({ ...mk(o.screen * 2), fullInfo: true }, envFull.determinize(s0, me, wr, { known: true }), PS).verdict === 'yes'; } catch { /* no world */ }
        }
        if (hope) {
          // 4. every option: a short proof of loss; then certain survival; then survival in some world; then a longer proof of loss
          const L: Verdict[] = kids.map((k, i) => (i === passive && Lp ? Lp : !k || left() <= 0 ? 'unknown' : prove(mk(Math.min(o.screen, left())), k, PL).verdict));
          // nothing is a quick certain loss: there is nothing to certify here
          if (L.includes('yes')) { out.L = L; out.S = []; out.safeWorld = []; }
          if (out.L) kids.forEach((k, i) => {
            if (L[i] === 'yes') { out.S!.push('no'); out.safeWorld!.push(false); return; }
            if (!k || left() <= 0) { out.S!.push('unknown'); out.safeWorld!.push(null); return; }
            const r = prove(mk(Math.min(o.budget, left())), k, PS);
            out.S!.push(r.verdict);
            if (r.verdict === 'yes') { out.safeWorld!.push(true); return; }
            const safe = safeWorld(k, i, PS);
            out.safeWorld!.push(safe);
            if (safe !== true && L[i] === 'unknown' && left() > 0) L[i] = prove(mk(Math.min(2 * o.budget, left())), k, PL).verdict;
          });
        }
      }
    }
  }
  out.steps = stats.steps;
  return out;
}

/** --refine: decisions the first pass left half settled (some option proved, others 'unknown' for lack of budget) are
 *  classified again with every proof run in full and a larger budget. Writes the refined candidates only. */
function refine(files: string[], candFiles: string[], out: string, sk: number, sn: number, budget: number) {
  const envMine = liveEnv(), envFull = fullEnv();
  const games = new Map<string, GameRec>();
  for (const f of files) for (const r of readJsonl<GameRec>(f)) games.set(r.id, r);
  const cands = candFiles.flatMap(f => readJsonl<Cand>(f));
  const half = (c: Cand): { W?: boolean; L?: boolean } | null => {
    const w = !!c.W && c.W.includes('yes') && c.W.includes('unknown');
    const l = !!c.L && c.L.includes('yes') && c.L.some((v, i) => v !== 'yes' && !(c.S?.[i] === 'yes' || c.safeWorld?.[i] === true)) && c.n <= 6;
    return w || l ? { ...(w ? { W: true } : {}), ...(l ? { L: true } : {}) } : null;
  };
  const todo = cands.filter(c => half(c) && c.n <= 12).sort((a, b) => (a.game < b.game ? -1 : a.game > b.game ? 1 : a.ply - b.ply)).filter((_, i) => i % sn === sk);
  writeFileSync(out, '');
  const byGame = new Map<string, Cand[]>();
  for (const c of todo) { let a = byGame.get(c.game); if (!a) byGame.set(c.game, a = []); a.push(c); }
  let done = 0, better = 0;
  const t0 = performance.now();
  for (const [gid, cs] of byGame) {
    const rec = games.get(gid); if (!rec) continue;
    const extra = hasExtraPoints(rec.decks[0]) || hasExtraPoints(rec.decks[1]);
    try {
      replayMany(rec, [...new Set(cs.map(c => c.ply))].sort((a, b) => a - b), (ply, g) => {
        for (const c of cs) if (c.ply === ply) {
          const t1 = performance.now();
          let r: Classified;
          try { r = classify(g, c.path, envMine, envFull, { ...MINE_DEFAULTS, budget, total: budget * 40, worlds: 3, seed: (rec.seed ^ Math.imul(ply + 1, 2654435761) ^ c.path.length) >>> 0, extra, want: half(c)! }); }
          catch (e) { console.error(`[refine] ${gid} ply ${ply}: ${(e as Error).message.split('\n')[0]}`); continue; }
          done++;
          const unk = (v?: Verdict[]) => (v ?? []).filter(x => x === 'unknown').length;
          if (unk(r.W) < unk(c.W) || unk(r.L) + unk(r.S) < unk(c.L) + unk(c.S)) better++;
          appendFileSync(out, JSON.stringify({ ...c, ...r, W: r.W ?? c.W, Wline: r.Wline ?? c.Wline, L: r.L ?? c.L, S: r.S ?? c.S, safeWorld: r.safeWorld ?? c.safeWorld, ms: Math.round(performance.now() - t1), refined: true }) + '\n');
        }
      });
    } catch (e) { console.error(`[refine] ${gid}: ${(e as Error).message.split('\n')[0]}`); }
    if (done % 10 < cs.length) console.log(`[refine ${sk}/${sn}] ${done}/${todo.length} decisions, ${better} with fewer open options, ${((performance.now() - t0) / 1000).toFixed(0)}s`);
  }
  console.log(`[refine ${sk}/${sn}] done: ${done} decisions, ${better} with fewer open options, ${((performance.now() - t0) / 1000).toFixed(0)}s`);
}

async function main() {
  const files = (arg('games') ?? '').split(',').filter(Boolean);
  const out = arg('out'); if (!files.length || !out) throw new Error('--games and --out required');
  const [sk, sn] = (arg('shard', '0/1')!).split('/').map(Number);
  if (arg('refine')) return refine(files, arg('refine')!.split(','), out, sk, sn, Number(arg('budget', '3000')));
  const opts: MineOpts = { screen: Number(arg('screen', String(MINE_DEFAULTS.screen))), budget: Number(arg('budget', String(MINE_DEFAULTS.budget))),
    total: Number(arg('total', String(MINE_DEFAULTS.total))), worlds: Number(arg('worlds', String(MINE_DEFAULTS.worlds))),
    maxOptions: Number(arg('max-options', String(MINE_DEFAULTS.maxOptions))), maxL: Number(arg('max-l', String(MINE_DEFAULTS.maxL))) };
  const lastTurns = Number(arg('last-turns', '3'));   // 0 = every decision that passes the prefilter
  mkdirSync(dirname(out), { recursive: true });
  if (!process.argv.includes('--append')) writeFileSync(out, '');
  const envMine = liveEnv(), envFull = fullEnv();
  const recs = files.flatMap(f => readJsonl<GameRec>(f)).filter(r => r.result?.status !== 'error');
  let nCand = 0, nGames = 0, nDec = 0, steps = 0;
  const t00 = performance.now();
  // --skip N: leave out the first N games of this shard (to resume a shard that was stopped; use with --append)
  let skip = Number(arg('skip', '0'));
  for (let gi = 0; gi < recs.length; gi++) {
    if (gi % sn !== sk) continue;
    if (skip-- > 0) continue;
    const rec = recs[gi];
    const extra = hasExtraPoints(rec.decks[0]) || hasExtraPoints(rec.decks[1]);
    const picks = (rec.picks ?? []).filter(p => !p.dead && p.n >= 2 && p.n <= opts.maxOptions);
    const byPly = new Map<number, PickRec[]>();
    for (const p of picks) { let a = byPly.get(p.ply); if (!a) byPly.set(p.ply, a = []); a.push(p); }
    const plies = [...byPly.keys()].sort((a, b) => a - b);
    const finalTurn = rec.result?.turns ?? 99;
    const hopeless: number[] = [-1, -1];
    nGames++;
    try {
      replayMany(rec, plies, (ply, g) => {
        if (!g.pending || g.winner !== null) return;
        if (lastTurns && g.turn < finalTurn - lastTurns) return;
        const me = g.pending.player;
        const pf = prefilter(g, me, extra);
        if (!(pf.canWin && g.activePlayer === me) && !pf.threat) return;
        // a turn in which this player was already found lost (or without a saving line): its later decisions are skipped
        if (!pf.canWin && hopeless[me] === g.turn) return;
        for (const p of byPly.get(ply)!) {
          nDec++;
          const t0 = performance.now();
          let c: Classified;
          try { c = classify(g, p.path, envMine, envFull, { ...opts, seed: (rec.seed ^ Math.imul(ply + 1, 2654435761) ^ p.path.length) >>> 0, extra }); }
          catch (e) { console.error(`[mine] ${rec.id} ply ${ply}: ${(e as Error).message.split('\n')[0]}`); continue; }
          steps += c.steps;
          if (c.rootL === 'yes' || (c.rootL !== undefined && !c.L)) hopeless[me] = g.turn;
          if (c.actor !== p.actor || c.n !== p.n || !c.keys.includes(p.key)) { console.error(`[mine] ${rec.id} ply ${ply}: the recorded decision is not found again (n ${c.n} vs ${p.n})`); continue; }
          if (!c.W && !c.L && c.rootW !== 'yes') continue;   // nothing proved: not written
          const cand: Cand = { game: rec.id, ply, path: p.path, turn: g.turn, active: g.activePlayer, decks: rec.decks, kind: g.pending!.kind, prompt: g.pending!.prompt,
            points: g.players.map(x => x.points), played: p.key, ms: Math.round(performance.now() - t0), ...c };
          appendFileSync(out, JSON.stringify(cand) + '\n');
          nCand++;
        }
      });
    } catch (e) { console.error(`[mine] ${rec.id}: ${(e as Error).message.split('\n')[0]}`); }
    if (nGames % 5 === 0) console.log(`[mine ${sk}/${sn}] ${nGames} games, ${nDec} decisions looked at, ${nCand} written, ${steps} steps, ${((performance.now() - t00) / 1000).toFixed(0)}s`);
  }
  console.log(`[mine ${sk}/${sn}] done: ${nGames} games, ${nDec} decisions looked at, ${nCand} written, ${steps} steps, ${((performance.now() - t00) / 1000).toFixed(0)}s`);
}

const isMain = process.argv[1]?.endsWith('mine.ts');
if (isMain) main().catch(e => { console.error(`[mine] fatal: ${(e as Error).stack ?? e}`); process.exit(2); });
