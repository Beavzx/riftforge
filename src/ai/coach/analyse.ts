// COACH: explain a decision. For the pending decision of player p, score EVERY sensible candidate the same way the
// search AI does (src/ai/search.ts + src/ai/core/planner.ts), but keep the whole ranking instead of only the winner:
//  - each candidate is applied in K determinized worlds (src/ai/determinize.ts: hidden cards resampled from the known
//    decklist minus seen cards), settled to the next quiet point (bot answers for both sides' response windows) and,
//    when it is still p's own main phase, followed by a turn plan (planTurn) that finds the best continuation;
//  - the score is the planner's "end the turn here" evaluation (src/ai/eval.ts), averaged over the K worlds (the
//    same worlds for every candidate, so differences are not dominated by sampling noise), and mapped to a win
//    probability with the logistic calibration (src/ai/coach/winprob.ts);
//  - the expected line replays the best candidate's continuation in the first world, then lets the heuristic bot play
//    the opponent's next turn (the opponent's cards there are SAMPLED, not known);
//  - hand reads aggregate many determinizations (src/ai/coach/handreads.ts).
// analyse() never mutates its input and never touches a SearchAI instance, so it does not change how the AI plays.
//
// EVALUATOR CHOICE. analyse() above is the hand-tuned evaluation (the default, unchanged). analyseNet() asks the
// trained network instead, through NNCoach (src/ai/selfplay/nn-evaluator.ts: the same factored options and move
// filters as self-play) with a search budget, and reports calibrated win chances (nn-calibration.ts).
// analyseWith(state, p, { net }) picks between them. See the second half of this file.
import type { Action, Decision, GameState, PlayerId } from '../../engine/types.ts';
import { applyAction, getLegalActions, validateAction } from '../../engine/index.ts';
import { makeRng } from '../../engine/rng.ts';
import { determinize } from '../determinize.ts';
import { evaluate, DEFAULT_WEIGHTS, WIN, type EvalWeights } from '../eval.ts';
import { planFor } from '../plans/index.ts';
import type { DeckPlan } from '../plans/types.ts';
import { makeCtx } from '../core/ctx.ts';
import { stateSig } from '../core/hash.ts';
import { planTurn, PLANNER_DEFAULTS, type PlannerOpts } from '../core/planner.ts';
import { mainCandidates, topMain, inStepCandidates, settle, fastPolicy, isMana, keyOf, improvePayment, type Budget } from '../core/policy.ts';
import { labelAction, describeSituation } from './labels.ts';
import { handReads, type HandReads } from './handreads.ts';
import { winProb } from './winprob.ts';
import { isFState, type NNAnalysis, type NNChoice, type NNCoach } from '../selfplay/nn-evaluator.ts';
import type { FState } from '../selfplay/factored-env.ts';
import { calibrate, loadNNCalibration, matchupShare, type NNCalibration } from './nn-calibration.ts';

export interface AnalyseOptions {
  /** determinized worlds per candidate (default 2) */
  determinizations?: number;
  /** engine-step budget of the continuation turn plan per candidate per world (default 50) */
  contNodes?: number;
  /** max settle steps after a candidate (default 40) */
  settleCap?: number;
  /** candidates scored (default 8; the moves in `include` are always added) */
  maxCandidates?: number;
  /** actions that must be scored even if the candidate filter would drop them (e.g. the move actually played) */
  include?: Action[];
  /** determinizations for the hand read (default 200; 0 = skip) */
  handSamples?: number;
  /** opponent actions shown in the expected line (default 6) */
  pvOpponentSteps?: number;
  seed?: number;
  weights?: Partial<EvalWeights>;
  usePlans?: boolean;
  /** worlds and hand reads keep the cards the player knows (seen-card memory, state.ex.known; src/ai/determinize.ts).
   *  Default false */
  knownCards?: boolean;
}

export interface CandidateResult {
  action: Action;
  label: string;
  /** mean evaluation over the worlds (eval units, higher = better for p) */
  score: number;
  /** calibrated win probability for p */
  winProb: number;
  /** standard deviation of the score over the worlds */
  spread: number;
  /** per-world scores */
  worlds: number[];
  /** engine steps spent on this candidate (all worlds) */
  nodes: number;
  /** this is (one of) the action(s) passed in `include` */
  included?: boolean;
  /** the engine refused the line in every world (unpayable, undone): not a real option */
  invalid?: boolean;
}

export interface LineStep { by: 'you' | 'opponent'; label: string; turn: number }

export interface Analysis {
  player: PlayerId;
  turn: number;
  decision: { kind: string; prompt: string; inStep: boolean };
  /** readable position summary from p's point of view */
  situation: string;
  /** evaluation and win probability of the position as it stands */
  evalNow: number;
  winProbNow: number;
  /** ranked, best first */
  candidates: CandidateResult[];
  best: CandidateResult | null;
  /** best candidate's expected continuation in the first world (opponent cards there are sampled) */
  expectedLine: LineStep[];
  handReads: HandReads | null;
  /** nothing to analyse (no or one option, payment-only decision...) */
  trivial: boolean;
  nodes: number;
  ms: number;
}

const DEFAULTS = { determinizations: 2, contNodes: 50, settleCap: 40, maxCandidates: 8, handSamples: 200, pvOpponentSteps: 6, seed: 1, usePlans: true, knownCards: false };

/** A key that ignores the payment plan and object identity of identical copies (same card, same zone). */
export function looseKey(g: GameState, a: Action): string {
  const cid = (id: string) => { const o = g.objects[id]; return o ? `${o.cardId}@${o.zone}${o.battlefieldIndex ?? ''}` : id; };
  switch (a.type) {
    case 'playCard': return `play|${cid(a.obj)}|${a.destination ?? ''}|${a.mode ?? ''}|${a.x ?? ''}|${a.hidden ? 1 : 0}`;
    case 'activate': return `act|${cid(a.obj)}|${a.abilityIndex}|${g.objects[a.obj]?.exhausted ? 1 : 0}`;
    case 'hide': return `hide|${cid(a.obj)}|${a.battlefieldIndex}`;
    case 'move': return `move|${[...a.units].sort().join(',')}|${a.to}`;
    case 'choose': return `choose|${[...a.optionIds].sort().join(',')}`;
    case 'assignDamage': return `dmg|${JSON.stringify(Object.entries(a.assignment).filter(([, n]) => n > 0).sort())}`;
    default: return a.type;
  }
}

function candidatesFor(g: GameState, p: PlayerId, d: Decision, legal: Action[], k: number, plan: DeckPlan | null): Action[] {
  const ctx = plan ? makeCtx(g, p) : null;
  if (!d.inStep && d.kind === 'mainAction') {
    const cands = mainCandidates(g, p, legal, plan, ctx);
    const top = topMain(cands, Math.max(1, k - 1)).map(c => c.a);
    const end = legal.find(a => a.type === 'endTurn');
    return [...top, ...(end ? [end] : [])];
  }
  if (d.inStep) return inStepCandidates(g, d, legal, k, plan, ctx);
  // response windows: pass + the plays (payment improved like the search AI does), cheapest copies deduplicated
  const seen = new Set<string>();
  const out: Action[] = [];
  const pass = legal.find(a => a.type === 'pass');
  if (pass) { out.push(pass); seen.add(looseKey(g, pass)); }
  for (const a0 of legal) {
    if (a0.type === 'pass' || isMana(a0)) continue;
    const key = looseKey(g, a0);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a0.type === 'playCard' || a0.type === 'activate' ? improvePayment(g, p, a0) : a0);
    if (out.length >= k) break;
  }
  return out;
}

interface Step { sig?: string; a: Action }
interface WorldScore { v: number; nodes: number; invalid: boolean; steps: Step[] }

function scoreInWorld(det: GameState, a: Action, p: PlayerId, plan: DeckPlan | null, w: EvalWeights, po: PlannerOpts, o: typeof DEFAULTS): WorldScore {
  const d = det.pending!;
  const budget: Budget = { nodes: 1e9 };
  const start = budget.nodes;
  const sigOf = (g: GameState) => stateSig(g, p);
  // "end the turn here": the planner scores the state before ending (src/ai/core/planner.ts root node)
  if (a.type === 'endTurn' && !d.inStep && d.kind === 'mainAction') return { v: evaluate(det, p, w, { plan }), nodes: 0, invalid: false, steps: [{ a }] };
  let g: GameState;
  try {
    let r = applyAction(det, a); budget.nodes--;
    if (r.events.some(e => e.type === 'rollback') && (a.type === 'playCard' || a.type === 'hide' || a.type === 'activate') && a.payment) {
      r = applyAction(det, { ...a, payment: undefined } as Action); budget.nodes--;   // refused explicit payment: auto-pay
    }
    if (r.events.some(e => e.type === 'rollback')) return { v: -WIN, nodes: start - budget.nodes, invalid: true, steps: [] };
    g = r.state;
  } catch { return { v: -WIN, nodes: start - budget.nodes, invalid: true, steps: [] }; }
  const st = settle(g, p, { cap: o.settleCap, oppResponds: true, meResponds: true, plan }, budget, sigOf);
  if (!st.ok) return { v: -WIN, nodes: start - budget.nodes, invalid: true, steps: [] };
  const steps: Step[] = [{ a }, ...st.mine];
  const g2 = st.g;
  if (g2.winner !== null) return { v: g2.winner === p ? WIN : -WIN, nodes: start - budget.nodes, invalid: false, steps };
  const pd = g2.pending;
  if (pd && !pd.inStep && pd.kind === 'mainAction' && pd.player === p) {
    const cb: Budget = { nodes: o.contNodes };
    const tp = planTurn(g2, p, plan, w, cb, po);
    budget.nodes -= o.contNodes - cb.nodes;
    return { v: tp.score, nodes: start - budget.nodes, invalid: false, steps: [...steps, ...tp.steps] };
  }
  return { v: evaluate(g2, p, w, { plan }), nodes: start - budget.nodes, invalid: false, steps };
}

/** Replay a candidate's planned steps in one world and continue into the opponent's next turn with the bot. */
function expectedLine(det: GameState, p: PlayerId, steps: Step[], oppSteps: number, unseen: Set<string>): LineStep[] {
  const out: LineStep[] = [];
  let g = det;
  const queue = steps.slice();
  let oppShown = 0;
  let seenOppTurn = det.activePlayer !== p;
  for (let i = 0; i < 300 && g.winner === null; i++) {
    const d = g.pending;
    if (!d) break;
    if (g.activePlayer !== p) seenOppTurn = true;
    // stop when our next turn begins (after the opponent's turn)
    if (i > 0 && seenOppTurn && g.activePlayer === p) break;
    let a: Action | null = null;
    if (d.player === p) {
      // follow the planned line while the world matches it (state signature), else the quick bot
      while (queue.length && !a) {
        const s = queue[0];
        if (s.sig && s.sig !== stateSig(g, p)) { queue.length = 0; break; }
        queue.shift();
        if (validateAction(g, s.a) === null) a = s.a;
      }
      a ??= fastPolicy(g, p);
    } else a = fastPolicy(g, d.player);
    if (!a) break;
    const label = labelAction(g, a, d), turn = g.turn;
    try { const r = applyAction(g, a); if (r.events.some(e => e.type === 'rollback')) break; g = r.state; } catch { break; }
    if (a.type === 'pass' || isMana(a)) continue;
    if (d.player === p) {
      // a card we only have in this sampled world (drawn from our reshuffled deck) is a guess too
      const obj = a.type === 'playCard' || a.type === 'hide' || a.type === 'activate' ? a.obj : null;
      out.push({ by: 'you', label: obj && unseen.has(obj) ? `${label} (card drawn in this sample)` : label, turn });
    }
    else { out.push({ by: 'opponent', label: label + ' (sampled)', turn }); if (++oppShown >= oppSteps) break; }
  }
  return out;
}

export function analyse(state: GameState, p: PlayerId, opts: AnalyseOptions = {}): Analysis {
  const t0 = performance.now();
  const o = { ...DEFAULTS, ...opts } as typeof DEFAULTS & AnalyseOptions;
  const w: EvalWeights = { ...DEFAULT_WEIGHTS, ...(opts.weights ?? {}) };
  const d = state.pending;
  const plan = o.usePlans ? planFor(state, p) : null;
  const evalNow = evaluate(state, p, w, { plan });
  const base: Analysis = {
    player: p, turn: state.turn, decision: { kind: d?.kind ?? 'none', prompt: d?.prompt ?? '', inStep: !!d?.inStep },
    situation: describeSituation(state, p), evalNow, winProbNow: winProb(evalNow), candidates: [], best: null, expectedLine: [],
    handReads: null, trivial: true, nodes: 0, ms: 0,
  };
  if (!d || d.player !== p || state.winner !== null) return { ...base, ms: performance.now() - t0 };
  const legal = getLegalActions(state, p).filter(a => a.type !== 'cancel' && a.type !== 'concede');
  const strategic = legal.filter(a => !isMana(a));
  const include = (o.include ?? []).filter(a => a.type !== 'cancel' && a.type !== 'concede' && validateAction(state, a) === null);
  if (strategic.length + include.filter(isMana).length <= 1 || d.kind === 'payment') {
    const only = legal[0];
    const cands = only ? [{ action: only, label: labelAction(state, only, d), score: evalNow, winProb: winProb(evalNow), spread: 0, worlds: [], nodes: 0 }] : [];
    return { ...base, candidates: cands, best: cands[0] ?? null, ms: performance.now() - t0 };
  }
  // candidate set: the AI's own candidates + the included moves (matched loosely, e.g. a different but equivalent payment)
  let cands = candidatesFor(state, p, d, legal, o.maxCandidates, plan);
  const keys = new Set(cands.map(a => looseKey(state, a)));
  const inclKeys = new Set(include.map(a => looseKey(state, a)));
  for (const a of include) if (!keys.has(looseKey(state, a))) { cands.push(a); keys.add(looseKey(state, a)); }
  cands = cands.filter((a, i) => cands.findIndex(b => keyOf(b) === keyOf(a)) === i);

  const po: PlannerOpts = { ...PLANNER_DEFAULTS, oppResponds: true, replyTop: 0 };
  const rng = makeRng(o.seed);
  const worlds: GameState[] = [];
  for (let k = 0; k < o.determinizations; k++) { try { worlds.push(determinize(state, p, rng, { known: o.knownCards })); } catch { /* skip */ } }
  if (!worlds.length) worlds.push(state);
  let nodes = 0;
  const firstSteps = new Map<string, Step[]>();
  const results: CandidateResult[] = cands.map(a => {
    const ws: number[] = []; let n = 0, bad = 0;
    worlds.forEach((det, k) => {
      const r = scoreInWorld(det, a, p, plan, w, po, o);
      n += r.nodes; if (r.invalid) bad++; else ws.push(r.v);
      if (k === 0) firstSteps.set(keyOf(a), r.steps);
    });
    nodes += n;
    const mean = ws.length ? ws.reduce((s, v) => s + v, 0) / ws.length : -WIN;
    const sd = ws.length > 1 ? Math.sqrt(ws.reduce((s, v) => s + (v - mean) ** 2, 0) / (ws.length - 1)) : 0;
    const res: CandidateResult = { action: a, label: labelAction(state, a, d), score: mean, winProb: winProb(mean), spread: sd, worlds: ws, nodes: n };
    if (inclKeys.has(looseKey(state, a))) res.included = true;
    if (bad === worlds.length) res.invalid = true;
    return res;
  });
  results.sort((x, y) => (x.invalid ? 1 : 0) - (y.invalid ? 1 : 0) || y.score - x.score);
  const best = results.find(r => !r.invalid) ?? null;
  const unseen = new Set(state.players[p].mainDeck);
  const line = best ? expectedLine(worlds[0], p, firstSteps.get(keyOf(best.action)) ?? [{ a: best.action }], o.pvOpponentSteps, unseen) : [];
  const reads = o.handSamples > 0 ? handReads(state, p, o.handSamples, o.seed + 17, { known: o.knownCards }) : null;
  return { ...base, candidates: results, best, expectedLine: line, handReads: reads, trivial: false, nodes, ms: performance.now() - t0 };
}

// ================================================================ the trained net as the evaluator
//
// analyseNet(state, p, net, opts) answers the same question as analyse() with the network's search:
//  - the position is first reduced to what p can know (publicState: every card p cannot see is put in a fixed order),
//    and everything else here reads only that. The search resamples the hidden cards itself, exactly as in self-play;
//  - the root (sub-)choice is searched with `net.sims` simulations and no exploration noise. The win chance of the
//    position is the search value, calibrated ('search' source); a forced move has no search and uses the value head
//    through its own calibration ('value' source);
//  - the net's move is its best option followed through the sub-choices of a factored decision (multi-unit moves,
//    "choose any number", damage splits) to one engine Action, so a decision is reported as ONE move;
//  - the move in opts.include[0] (the move that was played) is located in the same option tree. Where it leaves the
//    net's choice, its cost is the win chance of the net's option minus that of the played option at that sub-choice.
//    The Gumbel search gives options it drops early only a handful of simulations, so when the played option got
//    fewer than the net's choice it is searched again on its own with as many simulations as the choice had: the two
//    numbers then rest on the same amount of search;
//  - the ranking is the search's own: its choice first, then the options in the order sequential halving dropped them
//    (more simulations = survived longer), by value within a round.
// Values are for p, the player about to act; nothing here evaluates from the other seat.
// Not in this file: explanations. The labels (labels.ts) say what a move does; the net only says how good it is.

/** The net as the coach's evaluator. */
export interface NetEvaluator {
  /** NNCoach over an inference server (NNCoach.connect) or over any Evaluator */
  nn: NNCoach;
  /** simulations per (sub-)choice. Default 800: on the same weights 800 beat 96 by about 18 points against SearchAI
   *  (CHANGELOG, search-budget match). */
  sims?: number;
  /** default: data/nn-calibration.json (loadNNCalibration: refuses a file fitted for another encoder schema) */
  calibration?: NNCalibration;
  /** simulations per move of the expected line (default sims / 8, between 8 and 96); 0 = no line */
  lineSims?: number;
}
export const NET_DEFAULT_SIMS = 800;
/** a stage counts as "mostly the matchup" when the two decklists alone reach this share of the net's skill there */
export const MATCHUP_SHARE_EARLY = 0.5;

export interface NetCandidate {
  id: string; label: string;
  /** set when the option is a whole engine Action (not a step of a factored decision) */
  action?: Action;
  /** search value of the option for p in [-1, 1]; null = the search never tried it */
  score: number | null;
  /** calibrated win probability for p after this option; null with score */
  winProb: number | null;
  /** the policy head's probability of the option, before search */
  prior: number;
  /** simulations behind `score` */
  visits: number;
  /** position in the net's ranking, 1 = its choice */
  rank: number;
  /** the net's choice at this (sub-)choice */
  choice?: boolean;
  /** (the first step of) the move passed in `include` */
  included?: boolean;
  /** `score` comes from a search of this option alone (see the notes above) */
  focused?: boolean;
  /** identical copies of a card in hand merged into this row (visits and prior summed, value averaged by visits) */
  copies?: number;
}

/** One sub-choice on the way to the played move, where there was something to choose. */
export interface NetStep { prompt: string; options: number; played: string; best: string; cost: number }

export interface NetAnalysis {
  evaluator: 'net';
  player: PlayerId; turn: number;
  decision: { kind: string; prompt: string; inStep: boolean };
  situation: string;
  /** value of the position for p in [-1, 1] and its calibrated win probability (NaN when it is not p's decision) */
  evalNow: number; winProbNow: number;
  /** where evalNow comes from: the search, or the value head alone (forced move: nothing to search) */
  source: 'search' | 'value';
  /** the value head alone, calibrated: far from winProbNow = looking ahead changed the picture */
  staticWinProb: number;
  /** the root (sub-)choice, in the net's ranking */
  candidates: NetCandidate[];
  /** the net's move, followed through the sub-choices to one engine Action */
  best: { label: string; action: Action; score: number | null; winProb: number; subChoices: number } | null;
  /** the move in `include` */
  played: {
    label: string; action: Action;
    /** false: the net's option list does not offer this move (see `note`); it has no score */
    found: boolean; score: number | null; winProb: number | null;
    /** rank of (the first step of) the move among `options` root options */
    rank: number | null; options: number;
    /** win probability lost against the net's move (0 when it is the net's move) */
    cost: number;
    steps: NetStep[]; note?: string;
  } | null;
  /** set in the early turns, where the estimate is mostly the deck matchup (nn-calibration matchupShare) */
  early: { lo: number; hi: number | null; share: number } | null;
  expectedLine: LineStep[];
  handReads: HandReads | null;
  trivial: boolean;
  /** simulations run (all searches of this decision) */
  sims: number; simsPerChoice: number;
  ms: number;
}

let CAL: NNCalibration | null = null;
const defaultCalibration = (): NNCalibration => CAL ??= loadNNCalibration();

/** `state` as `p` knows it: every group of cards p cannot tell apart is in a fixed order and the RNG is fixed
 *  (determinize, canonical). Two games that differ only in what p cannot see give the same result. Cards p has seen
 *  (schema-v2 seen-card memory, state.ex.known) stay where p knows them, so the net's kn:* inputs stay true. */
export function publicState(state: GameState, p: PlayerId): GameState {
  return determinize(state, p, () => 0, { canonical: true, known: !!state.ex.known });
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** Two options that do the same thing with identical copies of a card in hand (play or hide it the same way, or pick
 *  it in a "choose" decision): one move to a player. */
function sameCard(g: GameState, a: Action | undefined, b: Action | undefined): boolean {
  if (!a || !b || a.type !== b.type) return false;
  if (a.type === 'playCard' || a.type === 'hide') return g.objects[a.obj]?.zone === 'hand' && looseKey(g, a) === looseKey(g, b);
  if (a.type !== 'choose' || b.type !== 'choose' || a.data !== undefined || b.data !== undefined) return false;
  const key = (ids: string[]) => ids.map(id => { const o = g.objects[id]; return o && o.zone === 'hand' ? `${o.cardId}@hand${o.owner}` : `#${id}`; }).sort().join(',');
  return a.optionIds.some(id => g.objects[id]?.zone === 'hand') && key(a.optionIds) === key(b.optionIds);
}
const sameMove = (g: GameState, a: Action, b: Action) => sameJson(a, b) || (a.type === b.type && looseKey(g, a) === looseKey(g, b));

/** The option of `c` that is, or leads towards, the engine action `a` (null: this choice cannot reach it). */
function towards(g: GameState, c: NNChoice, a: Action): string | null {
  // the very action; else the same move on the same object (another payment); else an equivalent one (another copy)
  const obj = (x: Action) => x.type === 'playCard' || x.type === 'activate' || x.type === 'hide' ? x.obj : null;
  const whole = c.options.find(o => o.action && sameJson(o.action, a))
    ?? c.options.find(o => o.action && obj(o.action) === obj(a) && sameMove(g, o.action, a))
    ?? c.options.find(o => o.action && sameMove(g, o.action, a))
    // another copy of the same hand card picked in a "choose" decision: the option list keeps one copy of each
    // (the self-play dedup filter), and to the player the copies are one choice
    ?? c.options.find(o => o.action && sameCard(g, o.action, a));
  if (whole) return whole.id;
  /** a hand card of the chooser stands for any of its identical copies; anything else is itself */
  const copyKey = (id: string) => { const o = g.objects[id]; return o && o.zone === 'hand' ? `${o.cardId}@hand${o.owner}` : `#${id}`; };
  const follow = (want: string[]) => {
    const picked = c.partial.picked ?? [];
    const exact = !picked.some(x => !want.includes(x));
    if (exact) {
      const rest = want.filter(x => !picked.includes(x));
      const id = (rest.length ? c.options.find(o => !o.isDone && rest.includes(o.id)) : c.options.find(o => o.isDone))?.id;
      if (id !== undefined) return id;
    }
    // by card: what is still to pick is the wanted cards minus the cards picked so far, whichever copies those were
    const left = want.map(copyKey);
    for (const x of picked) { const k = left.indexOf(copyKey(x)); if (k < 0) return null; left.splice(k, 1); }
    return (left.length ? c.options.find(o => !o.isDone && left.includes(copyKey(o.id))) : c.options.find(o => o.isDone))?.id ?? null;
  };
  if (a.type === 'move') {
    if (c.kind === 'engine') return c.options.find(o => !o.action && o.value === a.to)?.id ?? null;
    if (c.kind === 'moveUnits' && c.partial.destination === a.to) return follow(a.units);
  }
  if (a.type === 'choose' && c.kind === 'pickCards') return follow(a.optionIds);
  if (a.type === 'assignDamage' && c.kind === 'assignDamage' && c.partial.current) {
    const v = a.assignment[c.partial.current] ?? 0;
    return c.options.find(o => o.value === v)?.id ?? null;
  }
  return null;
}

/** The sub-option ids that build `a` from the start of the decision, or null when the net's options do not offer it. */
function pathTo(nn: NNCoach, root: FState, p: PlayerId, a: Action): string[] | null {
  let s = root;
  const path: string[] = [];
  try {
    for (let k = 0; k < 64; k++) {
      const id = towards(s.g, nn.options(s, p), a);
      if (id === null) return null;
      path.push(id);
      const nx = nn.advance(s, p, id);
      if (!isFState(nx)) return sameMove(s.g, nx, a) || sameCard(s.g, nx, a) ? path : null;
      s = nx;
    }
  } catch { /* the layer refused a step: not offered */ }
  return null;
}

/** Sequential halving's own order: the choice, then by simulations (within 25% = the same round), value, prior. */
function rankCandidates(cs: (NetCandidate & { searchVisits: number })[]): void {
  const byVisits = cs.slice().sort((x, y) => y.searchVisits - x.searchVisits);
  const tier = new Map<string, number>();
  let t = 0, top = byVisits[0]?.searchVisits ?? 0;
  for (const c of byVisits) { if (c.searchVisits < 0.75 * top) { t++; top = c.searchVisits; } tier.set(c.id, t); }
  cs.sort((x, y) => (y.choice ? 1 : 0) - (x.choice ? 1 : 0) || tier.get(x.id)! - tier.get(y.id)!
    || (y.score ?? -2) - (x.score ?? -2) || y.prior - x.prior || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  cs.forEach((c, i) => { c.rank = i + 1; });
}

export async function analyseNet(state: GameState, p: PlayerId, net: NetEvaluator, opts: AnalyseOptions = {}): Promise<NetAnalysis> {
  const t0 = performance.now();
  const nn = net.nn, cal = net.calibration ?? defaultCalibration();
  const simsPer = Math.max(2, Math.floor(net.sims ?? NET_DEFAULT_SIMS));
  const seed = opts.seed ?? DEFAULTS.seed;
  const pub = publicState(state, p);   // from here on only `pub` is read
  const d = pub.pending, turn = pub.turn;
  const wp = (v: number) => calibrate(cal, v, turn, 'search').winProb;
  const share = matchupShare(cal, turn);
  const base: NetAnalysis = {
    evaluator: 'net', player: p, turn, decision: { kind: d?.kind ?? 'none', prompt: d?.prompt ?? '', inStep: !!d?.inStep },
    situation: describeSituation(pub, p), evalNow: NaN, winProbNow: NaN, source: 'value', staticWinProb: NaN, candidates: [], best: null,
    played: null, early: share && share.skillShare !== null && share.skillShare >= MATCHUP_SHARE_EARLY ? { lo: share.lo, hi: share.hi, share: share.skillShare } : null,
    expectedLine: [], handReads: null, trivial: true, sims: 0, simsPerChoice: simsPer, ms: 0,
  };
  const done = (x: Partial<NetAnalysis>): NetAnalysis => ({ ...base, ...x, ms: performance.now() - t0 });
  // a value is that of the player about to act: another player's decision is not evaluated from p's seat
  if (!d || d.player !== p || pub.winner !== null) return done({});
  const root = nn.options(pub, p);
  const forced = async (): Promise<NetAnalysis> => {
    const e = await nn.evaluate(pub, p);
    const w = calibrate(cal, e.value, turn, 'value').winProb;
    const only = root.options[0];
    const cands: NetCandidate[] = only ? [{ id: only.id, label: only.action ? labelAction(pub, only.action, d) : only.label, ...(only.action ? { action: only.action } : {}),
      score: null, winProb: null, prior: 1, visits: 0, rank: 1, choice: true }] : [];
    return done({ evalNow: e.value, winProbNow: w, staticWinProb: w, candidates: cands });
  };
  if (root.options.length === 0) return done({});
  if (root.options.length <= 1 || d.kind === 'payment') return forced();

  // one analysis per (sub-)choice visited, shared by the net's path and the played path
  const cache = new Map<string, Promise<NNAnalysis>>();
  let simsUsed = 0;
  const at = (s: FState): Promise<NNAnalysis> => {
    const k = s.path.join('>');
    let a = cache.get(k);
    if (!a) { a = nn.analyse(s, p, { sims: simsPer, seed: seed + 7919 * s.path.length }).then(x => { simsUsed += x.sims; return x; }); cache.set(k, a); }
    return a;
  };
  const a0 = await at(root.state);
  if (a0.sims === 0) return forced();

  // the net's move: its choice at every sub-choice
  let s: FState = root.state, bestAction: Action | null = null, subChoices = 0;
  for (let k = 0; k < 64 && !bestAction; k++) {
    const a = await at(s);
    if (a.candidates.length > 1) subChoices++;
    const nx = nn.advance(s, p, a.best.id);
    if (isFState(nx)) s = nx; else bestAction = nx;
  }
  if (!bestAction) throw new Error('the net\'s decision did not complete in 64 sub-choices');
  const qOf = (a: NNAnalysis, id: string) => a.candidates.find(c => c.option.id === id) ?? null;
  const bestQ = qOf(a0, a0.best.id)?.q ?? null;
  const bestWin = wp(bestQ ?? a0.value);

  // the played move
  const include = (opts.include ?? []).find(a => a.type !== 'cancel' && a.type !== 'concede' && validateAction(pub, a) === null) ?? null;
  let played: NetAnalysis['played'] = null;
  let focus: { id: string; q: number; visits: number } | null = null;   // the played root option, searched on its own
  let playedRoot: string | null = null;
  if (include) {
    const label = labelAction(pub, include, d);
    const path = pathTo(nn, root.state, p, include);
    if (!path) {
      played = { label, action: include, found: false, score: null, winProb: null, rank: null, options: root.options.length, cost: 0, steps: [],
        note: 'the move played is not in the net\'s option list (the bare rune abilities and outcome-equivalent variants are left out of it): not scored' };
    } else {
      playedRoot = path[0];
      let sp: FState = root.state, cost = 0, lastQ: number | null = null, unscored = false;
      const steps: NetStep[] = [];
      for (let k = 0; k < path.length; k++) {
        const a = await at(sp);
        const mine = qOf(a, path[k])!, top = qOf(a, a.best.id)!;
        // another copy of the card the net plays is the net's move
        const same = path[k] === a.best.id || sameCard(pub, mine.option.action, top.option.action);
        let q = same ? top.q : mine.q;
        if (!same && a.sims > 0 && (q === null || mine.visits < 0.8 * top.visits)) {
          const f = await nn.analyse(sp, p, { sims: Math.max(2, top.visits), seed: seed + 104729 + k, only: [path[k]] });
          simsUsed += f.sims;
          const fq = f.candidates[0]?.q ?? null;
          if (fq !== null && f.sims > 0) { q = fq; if (k === 0) focus = { id: path[k], q: fq, visits: f.candidates[0].visits }; }
        }
        if (a.sims > 0 && q === null) unscored = true;
        const stepCost = same || q === null || top.q === null ? 0 : Math.max(0, wp(top.q) - wp(q));
        cost += stepCost;
        if (a.sims > 0) {
          lastQ = q;
          const name = (id: string) => { const o = qOf(a, id)!.option; return o.action ? labelAction(pub, o.action, d) : o.label; };
          steps.push({ prompt: a.prompt, options: a.candidates.length, played: name(path[k]), best: name(a.best.id), cost: stepCost });
        }
        const nx = nn.advance(sp, p, path[k]);
        if (isFState(nx)) sp = nx;
      }
      cost = Math.min(1, cost);
      // one sub-choice: the played option's own value. Several: the net's move minus what the steps lost, so the
      // numbers shown add up (each step's loss is measured inside one search).
      const win = unscored ? null : steps.length <= 1 && lastQ !== null ? wp(lastQ) : Math.max(0, bestWin - cost);
      played = { label, action: include, found: true, score: unscored ? null : lastQ, winProb: win, rank: null, options: root.options.length,
        cost: unscored ? 0 : cost, steps,
        ...(unscored ? { note: 'the move played could not be scored (the engine refused it in every sampled world)' } : {}) };
    }
  }

  const cands = a0.candidates.map(c => {
    const f = focus && focus.id === c.option.id ? focus : null;
    const q = f ? f.q : c.q;
    const out: NetCandidate & { searchVisits: number } = {
      id: c.option.id, label: c.option.action ? labelAction(pub, c.option.action, d) : c.option.label, ...(c.option.action ? { action: c.option.action } : {}),
      score: q, winProb: q === null ? null : wp(q), prior: c.prior, visits: f ? f.visits : c.visits, rank: 0, searchVisits: c.visits,
    };
    if (c.option.id === a0.best.id) out.choice = true;
    if (c.option.id === playedRoot) out.included = true;
    if (f) out.focused = true;
    return out;
  });
  // identical copies of a hand card: one row
  for (let i = 0; i < cands.length; i++) for (let j = cands.length - 1; j > i; j--) {
    const x = cands[i], y = cands[j];
    if (!sameCard(pub, x.action, y.action)) continue;
    const keepY = !x.choice && (y.choice || (!x.included && y.included));
    const [k, o] = keepY ? [y, x] : [x, y];
    const n = k.visits + o.visits;
    if (!k.focused && !o.focused) k.score = n > 0 ? ((k.score ?? 0) * k.visits + (o.score ?? 0) * o.visits) / n : null;
    else if (o.focused && !k.focused && !k.choice) { k.score = o.score; k.focused = true; }
    k.winProb = k.score === null ? null : wp(k.score);
    k.visits = n; k.prior += o.prior; k.searchVisits = Math.max(k.searchVisits, o.searchVisits);
    k.copies = (k.copies ?? 1) + (o.copies ?? 1);
    if (o.choice) k.choice = true;
    if (o.included) k.included = true;
    cands[i] = k; cands.splice(j, 1);
  }
  rankCandidates(cands);
  const candidates: NetCandidate[] = cands.map(({ searchVisits: _v, ...c }) => { void _v; return c; });
  if (played) played.options = candidates.length;
  if (played?.found) played.rank = candidates.find(c => c.included)?.rank ?? null;
  const best = { label: labelAction(pub, bestAction, d), action: bestAction, score: bestQ, winProb: bestWin, subChoices };
  const lineSims = net.lineSims ?? Math.max(8, Math.min(96, Math.round(simsPer / 8)));
  const line = lineSims > 0 ? await netLine(pub, p, net, bestAction, { sims: lineSims, seed: seed + 31, oppSteps: opts.pvOpponentSteps ?? DEFAULTS.pvOpponentSteps }) : [];
  const hs = opts.handSamples ?? DEFAULTS.handSamples;
  return done({
    evalNow: a0.value, winProbNow: wp(a0.value), source: 'search', staticWinProb: calibrate(cal, a0.rootValue, turn, 'value').winProb,
    candidates, best, played, expectedLine: line, handReads: hs > 0 ? handReads(pub, p, hs, seed + 17) : null, trivial: false, sims: simsUsed,
  });
}

/** The net's number for a position as it stands, without a move to compare (tools/coach-heldout.ts). */
export interface NetPosition {
  turn: number;
  /** search: the root search value; value: the value head alone (a forced move has no search) */
  source: 'search' | 'value';
  /** value of the position for p in [-1, 1], and its calibrated win probability: analyseNet's evalNow / winProbNow */
  evalNow: number; winProbNow: number;
  /** the value head alone, raw and calibrated: analyseNet's staticWinProb */
  staticValue: number; staticWinProb: number;
  /** options of the root (sub-)choice, and simulations run */
  options: number; sims: number;
}

/**
 * What analyseNet() reports as the win chance of the position before a move (`winProbNow`, `staticWinProb`, `source`),
 * computed the same way and with the same search seed, without analysing any move: the position is reduced to what p
 * can know (publicState), a forced move or a payment uses the value head through its own calibration, anything else
 * the root search value through the search calibration. Null when it is not p's decision or the game is over.
 * tests/ai/coach/coach-net.test.ts holds the two equal.
 */
export async function netPosition(state: GameState, p: PlayerId, net: NetEvaluator, opts: { seed?: number } = {}): Promise<NetPosition | null> {
  const nn = net.nn, cal = net.calibration ?? defaultCalibration();
  const simsPer = Math.max(2, Math.floor(net.sims ?? NET_DEFAULT_SIMS));
  const pub = publicState(state, p);
  const d = pub.pending, turn = pub.turn;
  if (!d || d.player !== p || pub.winner !== null) return null;
  const root = nn.options(pub, p);
  if (root.options.length === 0) return null;
  const forced = async (): Promise<NetPosition> => {
    const e = await nn.evaluate(pub, p);
    const w = calibrate(cal, e.value, turn, 'value').winProb;
    return { turn, source: 'value', evalNow: e.value, winProbNow: w, staticValue: e.value, staticWinProb: w, options: root.options.length, sims: 0 };
  };
  if (root.options.length <= 1 || d.kind === 'payment') return forced();
  const a0 = await nn.analyse(root.state, p, { sims: simsPer, seed: opts.seed ?? DEFAULTS.seed });
  if (a0.sims === 0) return forced();
  return { turn, source: 'search', evalNow: a0.value, winProbNow: calibrate(cal, a0.value, turn, 'search').winProb,
    staticValue: a0.rootValue, staticWinProb: calibrate(cal, a0.rootValue, turn, 'value').winProb, options: root.options.length, sims: a0.sims };
}

/**
 * The net's line after `first`: p's move is applied in ONE sampled world (the opponent's hidden cards are drawn from
 * their decklist, p's own deck is reshuffled), then the net plays both seats at `sims` simulations per move, each from
 * its own seat, until p's next turn starts or `oppSteps` opponent moves are shown. An illustration, not a forecast.
 */
export async function netLine(state: GameState, p: PlayerId, net: NetEvaluator, first: Action,
  o: { sims?: number; seed?: number; oppSteps?: number; maxDecisions?: number } = {}): Promise<LineStep[]> {
  const pub = publicState(state, p);
  const sims = Math.max(2, o.sims ?? Math.max(8, Math.min(96, Math.round((net.sims ?? NET_DEFAULT_SIMS) / 8)))), seed = o.seed ?? 1;
  const unseen = new Set(pub.players[p].mainDeck);
  const out: LineStep[] = [];
  let g: GameState;
  try { g = determinize(pub, p, makeRng(seed)); } catch { return out; }
  let oppShown = 0, seenOppTurn = g.activePlayer !== p;
  for (let i = 0; i < (o.maxDecisions ?? 40) && g.winner === null; i++) {
    const d = g.pending;
    if (!d) break;
    if (g.activePlayer !== p) seenOppTurn = true;
    if (i > 0 && seenOppTurn && g.activePlayer === p) break;
    let a: Action;
    if (i === 0) a = first;
    else { try { a = (await net.nn.analyseDecision(g, d.player, { sims, seed: seed + i })).action; } catch { break; } }
    const label = labelAction(g, a, d), t = g.turn;
    try { const r = applyAction(g, a); if (r.events.some(e => e.type === 'rollback')) break; g = r.state; } catch { break; }
    if (a.type === 'pass' || isMana(a)) continue;
    if (d.player === p) {
      const obj = a.type === 'playCard' || a.type === 'hide' || a.type === 'activate' ? a.obj : null;
      out.push({ by: 'you', label: obj && unseen.has(obj) ? `${label} (card drawn in this sample)` : label, turn: t });
    } else { out.push({ by: 'opponent', label: label + ' (sampled)', turn: t }); if (++oppShown >= (o.oppSteps ?? DEFAULTS.pvOpponentSteps)) break; }
  }
  return out;
}

/** The evaluator choice: the hand-tuned evaluation (default), or the trained net when `opts.net` is given. */
export function analyseWith(state: GameState, p: PlayerId, opts: AnalyseOptions & { net: NetEvaluator }): Promise<NetAnalysis>;
export function analyseWith(state: GameState, p: PlayerId, opts?: AnalyseOptions & { net?: undefined }): Promise<Analysis>;
export function analyseWith(state: GameState, p: PlayerId, opts: AnalyseOptions & { net?: NetEvaluator } = {}): Promise<Analysis | NetAnalysis> {
  const { net, ...rest } = opts;
  return net ? analyseNet(state, p, net, rest) : Promise.resolve(analyse(state, p, rest));
}
