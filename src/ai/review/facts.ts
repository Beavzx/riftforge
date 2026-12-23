// SITE-REVIEW: what the engine can prove about the last turns of a finished game (docs/ai/page-review.md, "Proven
// facts"). The proofs are the position suite's (solve.ts, copied from main): an exhaustive search over the engine's
// own moves, from your seat's knowledge only: every reply of the bot and every card it could hold are covered.
// A proof that does not finish inside its step budget says nothing, and nothing is shown for it.
//
// Three facts are looked for, each a statement about a position (never about whether a move was right):
//   win-available        at this decision you could win this turn for certain; with the proof's line, and what the game
//                        then did (you won that turn / a later decision of the turn no longer had it / the turn ended)
//   lost-from-here       the first decision from which the bot wins by the horizon whatever you play
//   safe-move-available  at your decision just before that one, a move that was certain to survive to the horizon
// Horizons (as in the suite): "this turn" for a win; for a loss, your own turn through the bot's next Beginning Phase
// (where its hold is scored), the bot's turn to its end.
import type { GameState, PlayerId } from '../../engine/types.ts';
import { FactoredEnv } from '../selfplay/factored-env.ts';
import type { FactorOptions } from '../env/factored.ts';
import { newStats, prove, stopAfterHold, stopThisTurn, type Proof, type ProofResult, type SolveCtx, type SolveStats } from './solve.ts';
import { reviewEnv, type Replay } from './timeline.ts';
import type { FactsReport, ProvenFact, ReviewOptions, Timeline } from './types.ts';
import { reviewOptions } from './types.ts';

/** The env of anybody answering a proof: no strategy filters (the bare rune abilities stay hidden: payments already tap
 *  and recycle runes; identical options are merged), every payment plan. As tools/position-suite/mine.ts on main. */
export const FULL_FACTOR: FactorOptions = { payment: 'all' };
export const LIVE_FACTOR: FactorOptions = { payment: 'addSaving' };
export function fullEnv(): FactoredEnv { return new FactoredEnv(FULL_FACTOR, { hideRuneActions: true, dedupOptions: true }); }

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

/** the proof's line in words: the action layer's own labels, with its two built-in abilities named and battlefields
 *  numbered from 1 as everywhere else in the review */
const lineText = (line: string[], max = 8) => line.slice(0, max).map(l => l.replace(' (ability 900)', ' (Equip)').replace(' (ability 901)', ' (Empower)')
  .replace(/\(battlefield (\d+)\)/g, (_m, n) => `(Battlefield ${Number(n) + 1})`)).join(' → ') + (line.length > max ? ` → … (${line.length - max} more)` : '');

/** The proofs for one finished game. `pause` is awaited between decisions (the worker stays responsive to a cancel). */
export async function provenFacts(rep: Replay, tl: Timeline, o: ReviewOptions = {},
  pause: () => Promise<void> = async () => {}, cancelled: () => boolean = () => false): Promise<FactsReport> {
  const opt = reviewOptions(o);
  const t0 = performance.now();
  const you = tl.you, bot = tl.bot;
  const report: FactsReport = { facts: [], checked: 0, unsettled: 0, steps: 0, ms: 0 };
  if (!opt.proofSteps || !opt.proofTotal) { report.skipped = 'proofs are off'; return report; }
  if (rep.final.players.length !== 2) { report.skipped = 'proofs are for two-player games'; return report; }
  const envMine = reviewEnv(), envFull = fullEnv();
  const stats = newStats();
  const left = (): number => (timeLeft() <= 0 ? 0 : Math.max(0, opt.proofTotal - stats.steps));
  const firstTurn = rep.final.turn - opt.proofTurns + 1;
  const mine = tl.decisions.map((d, i) => ({ d, i })).filter(x => x.d.turn >= firstTurn);
  const extra = tl.extraPoints;
  const tEnd = t0 + opt.proofTotalMs;
  const timeLeft = () => tEnd - performance.now();
  const mk = (g: GameState, nodes: number): SolveCtx => ({ ...solveCtx(g, you, envMine, envFull, extra, Math.min(nodes, left()), stats), deadline: Math.min(tEnd, performance.now() + opt.proofMs) });
  const run = (g: GameState, P: Proof, nodes: number): ProofResult => {
    const before = stats.steps;
    let r: ProofResult;
    try { r = prove(mk(g, nodes), { g, node: null, path: [] }, P); } catch { r = { verdict: 'unknown', line: [] }; }
    if (r.verdict === 'unknown') report.unsettled++;
    (r as ProofResult & { steps?: number }).steps = stats.steps - before;
    return r;
  };
  /** The second route (the suite's verify step 4, on the one deal we have): a plain two-player search of the real deal,
   *  with none of the hidden-card machinery, must not contradict a certificate. false: it found the opposite. */
  const agrees = (g: GameState, P: Proof, nodes: number): boolean => {
    let v: ProofResult['verdict'] = 'unknown';
    try { v = prove({ ...mk(g, nodes), fullInfo: true }, { g, node: null, path: [] }, P).verdict; } catch { /* unknown */ }
    if (v === 'no') report.contradicted = (report.contradicted ?? 0) + 1;
    return v !== 'no';
  };
  const stepsOf = (r: ProofResult) => (r as ProofResult & { steps?: number }).steps ?? 0;
  const gOf = (x: { d: { at: number } }) => rep.steps[x.d.at].before;
  /** which decision: the turn, the points (yours first) and what the engine asked */
  const where = (x: (typeof mine)[number]) => `Turn ${x.d.turn} (points ${x.d.score[0]}-${x.d.score[1]}), "${x.d.prompt}"`;

  // ---- a certain loss (only a game the bot won can hold one; looked for first: these proofs are short)
  if (rep.final.winner === bot && !cancelled()) {
    const horizon = (g: GameState) => (g.activePlayer === you ? 'the end of its next Beginning Phase, where its hold is scored' : 'the end of this turn');
    let firstLost: (typeof mine)[number] | null = null, lostLine: ProofResult | null = null;
    // from the last decision backwards: the run of decisions at the end from which everything loses
    for (let k = mine.length - 1; k >= 0 && left() > 0 && !cancelled(); k--) {
      const x = mine[k], g = gOf(x);
      if (!prefilter(g, you, extra).threat) break;
      report.checked++;
      const r = run(g, { prover: bot, goal: 'win', stop: stopAfterHold(g, you), turn0: g.turn }, 2 * opt.proofSteps);
      await pause();
      if (r.verdict !== 'yes') break;
      firstLost = x; lostLine = r;
    }
    if (firstLost && lostLine && agrees(gOf(firstLost), { prover: bot, goal: 'win', stop: stopAfterHold(gOf(firstLost), you), turn0: gOf(firstLost).turn }, 2 * opt.proofSteps)) {
      const g = gOf(firstLost);
      report.facts.push({ decision: firstLost.i, at: firstLost.d.at, turn: firstLost.d.turn, kind: 'lost-from-here', line: lostLine.line.slice(0, 12), steps: stepsOf(lostLine),
        text: `${where(firstLost)}: from this decision the engine proves the bot wins by ${horizon(g)}, whatever you play, using no card you cannot see.` });
      const k = mine.indexOf(firstLost);
      // (only when both decisions have the same horizon: then the two proofs speak about the same stretch of the game)
      if (k > 0 && left() > 0 && gOf(mine[k - 1]).turn === g.turn && gOf(mine[k - 1]).activePlayer === g.activePlayer) {
        const prev = mine[k - 1], gp = gOf(prev);
        report.checked++;
        const s = run(gp, { prover: you, goal: 'survive', stop: stopAfterHold(gp, you), turn0: gp.turn }, 2 * opt.proofSteps);
        if (s.verdict === 'yes' && s.line.length && agrees(gp, { prover: you, goal: 'survive', stop: stopAfterHold(gp, you), turn0: gp.turn }, 2 * opt.proofSteps)) {
          report.facts.push({ decision: prev.i, at: prev.d.at, turn: prev.d.turn, kind: 'safe-move-available', line: s.line.slice(0, 12), steps: stepsOf(s),
            text: `${where(prev)}, your decision before that one: a way to survive for certain to ${horizon(gp)} was available. The proof's line, your moves in order: ${lineText(s.line)}. You played "${prev.d.played}"; from your next decision every option lost for certain.` });
        }
      }
    }
  }

  // ---- a certain win this turn, turn by turn from the last
  const turns = [...new Set(mine.map(x => x.d.turn))].sort((a, b) => b - a);
  const W = new Map<number, ProofResult>();
  const PW = (g: GameState): Proof => ({ prover: you, goal: 'win', stop: stopThisTurn(g.turn), turn0: g.turn });
  const winFact = (first: (typeof mine)[number], turn: number, outcome: ProvenFact['outcome'], after: string) => {
    const r = W.get(first.i)!;
    if (!agrees(gOf(first), PW(gOf(first)), opt.proofSteps)) return;
    report.facts.push({ decision: first.i, at: first.d.at, turn, kind: 'win-available', outcome, line: r.line.slice(0, 12), steps: stepsOf(r),
      text: `${where(first)}: a certain win this turn was available at this decision (the proof covers every reply of the bot and each card it could hold). The proof's line, your moves in order: ${lineText(r.line)}. ${after}` });
  };
  for (const turn of turns) {
    const ds = mine.filter(x => x.d.turn === turn);
    const wonThisTurn = rep.final.winner === you && !tl.decisions.some(d => d.turn > turn) && rep.final.turn <= turn + 1;
    if (wonThisTurn) {
      // the turn you won in: from its last decision backwards (the proofs get longer the further from the win), to the
      // earliest decision from which the win was certain; two decisions in a row that do not settle end the walk
      let first: (typeof ds)[number] | null = null, miss = 0;
      for (let k = ds.length - 1; k >= 0 && miss < 2 && left() > 0 && !cancelled(); k--) {
        const x = ds[k], g = gOf(x);
        if (g.activePlayer !== you || !prefilter(g, you, extra).canWin) break;
        report.checked++;
        const r = run(g, PW(g), opt.proofSteps);
        W.set(x.i, r);
        if (r.verdict === 'yes') { first = x; miss = 0; } else miss++;
        await pause();
      }
      if (first) winFact(first, turn, 'won', 'You won this turn.');
      continue;
    }
    let first: (typeof ds)[number] | null = null;
    for (const x of ds) {
      if (cancelled()) break;
      const g = gOf(x);
      if (g.activePlayer !== you || !prefilter(g, you, extra).canWin || left() <= 0) continue;
      report.checked++;
      const r = run(g, PW(g), opt.proofSteps);
      W.set(x.i, r);
      if (r.verdict === 'yes' && !first) first = x;
      await pause();
    }
    if (!first) continue;
    const later = ds.filter(x => x.d.at > first!.d.at);
    // the game went on: the later decisions of the turn that did not settle get a second, longer proof
    for (const x of later) {
      if (W.get(x.i)?.verdict !== 'unknown' || left() <= 0 || cancelled()) continue;
      const g = gOf(x);
      report.unsettled--;
      W.set(x.i, run(g, PW(g), 4 * opt.proofSteps));
      await pause();
    }
    const lost = later.find(x => W.get(x.i)?.verdict !== 'yes');
    const outcome: ProvenFact['outcome'] = !lost ? 'turn-ended' : W.get(lost.i)?.verdict === 'no' ? 'gone-proved' : 'gone';
    winFact(first, turn, outcome, outcome === 'turn-ended' ? 'The turn ended without the win.'
      : outcome === 'gone-proved' ? `At a later decision of the turn ("${lost!.d.prompt}", where you played "${lost!.d.played}") the engine proves no certain win this turn was left.`
      : 'The game did not end that turn. At your later decisions of the turn a certain win was not proved again inside the budget, which says nothing either way.');
  }

  report.facts.sort((a, b) => a.at - b.at);
  report.steps = stats.steps;
  report.ms = performance.now() - t0;
  return report;
}
