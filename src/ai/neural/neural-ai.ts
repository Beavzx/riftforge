// NEURAL-BOT: the trained network as a fair site opponent ("Hard — trained net").
//
// Decides from ONE seat's view (getView(state, seat)) plus public game info (decklists, card definitions), never from
// the real state, its seed or deck order — exactly like ViewAI: the state is rebuilt by the shared ViewRebuilder
// (src/ai/view-rebuild.ts), including the replay unit for in-step decisions.
//
// The move is picked the way the training run's eval picks it: NNCoach (src/ai/selfplay/nn-evaluator.ts) walks the
// factored sub-choices with the self-play move filters (TRAINING_FILTERS) and runs Gumbel Mcts (eval search config,
// no noise) at each one. Without lookahead (`sims: 0`, an in-step decision whose replay unit couldn't be rebuilt, or
// after the soft deadline) a sub-choice takes the network's highest-prior option instead.
//
// Safety: the answer is returned only if it is one of the view's legal actions — or, for the decisions the engine
// lists only in part (payments, damage assignment, big moves, large multi-selects), if the engine validates it on the
// rebuilt state. Anything else — an exception, a timeout, a rolled-back action — returns null, and the session plays
// the rules bot's move.
import type { Action, GameState, PlayerId } from '../../engine/types.ts';
import { validateAction } from '../../engine/index.ts';
import { encodeObservation } from '../encode/index.ts';
import { isAction } from '../env/factored.ts';
import { FactoredEnv, type FState } from '../selfplay/factored-env.ts';
import { NNCoach, TRAINING_FILTERS } from '../selfplay/nn-evaluator.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH, type SearchConfig } from '../selfplay/config.ts';
import { InferenceError } from '../selfplay/client.ts';
import type { EvalRequest, EvalResult, Evaluator } from '../selfplay/evaluator.ts';
import type { PublicInfo } from '../view.ts';
import { ViewRebuilder, isListedAction, type ViewDecision } from '../view-rebuild.ts';

/** The eval search of the training run (runs/epyc-3/resolved.json evalSearch: Gumbel, 16 considered, no noise since every
 *  search is a full one, object-keyed edges with prior fill, determinisations keep the cards the player knows). */
export const NEURAL_SEARCH: SearchConfig = { ...DEFAULT_SEARCH, algorithm: 'gumbel', fullSims: 96, fastSims: 96, fullProb: 1, maxConsidered: 16, cVisit: 50, cScale: 1, cPuct: 1.5, forcedStepCap: 64,
  edgeKeys: 'object', edgePriorFill: true, obsKeys: false, hidDeal: 0, knownCards: true };

export interface NeuralOptions {
  /** simulations per sub-choice (0 = the network's policy alone) */
  sims?: number;
  seed?: number;
}

export interface NeuralStep { prompt: string; best: string; winProb: number; sims: number; options: number }
export interface NeuralAnswer {
  action: Action | null;
  /** one entry per sub-choice of the decision */
  steps: NeuralStep[];
  /** the network's win probability for this seat at the decision (first sub-choice) */
  winProb: number | null;
  /** 'search' (Mcts at every real sub-choice) / 'policy' (some or all without lookahead) */
  mode: 'search' | 'policy';
  /** why the answer is null, when it is */
  reason?: string;
  evals: number;
  /** false: an answer the view's legal list doesn't name (payment / damage / big move / large multi-select), checked by
   *  validateAction on the rebuilt state instead */
  listed?: boolean;
}

export interface NeuralStats { decisions: number; nulls: number; illegal: number; errors: number; timeouts: number; policyOnly: number; unlisted: number; evals: number; replayedUnits: number; flatUnits: number }

/** Decisions getLegalActions lists only in part (docs/agents/enum.md): the factored layer reaches answers beyond the list. */
function sampledDecision(g: GameState): boolean {
  const d = g.pending;
  if (!d) return false;
  if (d.kind === 'payment' || d.kind === 'assignDamage') return true;
  if (!d.inStep) return true;   // big standard moves are sampled
  return (d.max ?? 1) > 1;      // multi-selects with more than 64 combinations are sampled
}

class DeadlineEvaluator implements Evaluator {
  hard = Infinity;
  constructor(private inner: Evaluator) {}
  get count() { return this.inner.count; }
  evaluate(req: EvalRequest, slot?: number): Promise<EvalResult> {
    if (performance.now() > this.hard) return Promise.reject(new InferenceError('decision time limit reached'));
    return this.inner.evaluate(req, slot);
  }
}

const softmaxMax = (xs: ArrayLike<number>) => { let b = 0; for (let i = 1; i < xs.length; i++) if (xs[i] > xs[b]) b = i; return b; };

export class NeuralAI {
  private rb: ViewRebuilder;
  private ev: DeadlineEvaluator;
  private nn: NNCoach;
  private env = new FactoredEnv({}, TRAINING_FILTERS);
  private n = 0;
  readonly sims: number;
  readonly stats: NeuralStats = { decisions: 0, nulls: 0, illegal: 0, errors: 0, timeouts: 0, policyOnly: 0, unlisted: 0, evals: 0, replayedUnits: 0, flatUnits: 0 };
  constructor(readonly seat: PlayerId, readonly info: PublicInfo, evaluator: Evaluator, private opts: NeuralOptions = {}) {
    this.rb = new ViewRebuilder(seat, info, opts.seed ?? 1);
    this.ev = new DeadlineEvaluator(evaluator);
    this.sims = Math.max(0, Math.floor(opts.sims ?? 32));
    this.nn = new NNCoach(this.ev, 0, { ...NEURAL_SEARCH, fullSims: this.sims, fastSims: this.sims }, DEFAULT_CAPS, TRAINING_FILTERS);
  }

  /** Record an answer this seat gave without asking the AI (trivial decisions), so the replay history stays whole. */
  observe(view: ViewDecision['view'], action: Action): void { this.rb.observe(view, action); }

  /** The network's answer to this seat's decision. `softAt` / `hardAt`: performance.now() times — after softAt the
   *  remaining sub-choices are answered without lookahead; at hardAt the decision gives up (null). */
  async choose(d: ViewDecision & { softAt?: number; hardAt?: number }): Promise<NeuralAnswer> {
    const { view } = d;
    const none = (reason: string): NeuralAnswer => { this.stats.nulls++; return { action: null, steps: [], winProb: null, mode: 'policy', reason, evals: 0 }; };
    if (!this.rb.ours(view)) return none('not this seat’s decision');
    this.stats.decisions++;
    const ev0 = this.ev.count;
    this.ev.hard = d.hardAt ?? Infinity;
    let g: GameState;
    try { g = this.rb.rebuild(d); }
    catch (e) { this.stats.errors++; return none('rebuild failed: ' + ((e as Error)?.message ?? e)); }
    this.stats.replayedUnits = this.rb.unitStats.replayed; this.stats.flatUnits = this.rb.unitStats.flat;
    const p = view.you;
    // an in-step decision without its replay unit can't be simulated: the network's policy decides it
    const canSearch = this.sims > 0 && (!g.pending!.inStep || !!g.ex.unit);
    const undone = new Set(d.undone ?? []);
    const steps: NeuralStep[] = [];
    let mode: NeuralAnswer['mode'] = canSearch ? 'search' : 'policy';
    let action: Action | null = null;
    try {
      let s: FState = this.env.root(g);
      const seed = (this.opts.seed ?? 1) * 1000003 + ++this.n;
      for (let k = 0; k < 32 && !action; k++) {
        const ch = this.env.choices(s, p) as ReturnType<FactoredEnv['choices']>;
        if (!ch.n) throw new Error('no options');
        const node = ch.node;
        const search = canSearch && ch.n > 1 && !(d.softAt !== undefined && performance.now() > d.softAt);
        let pick: number;   // index into ch (0..n-1)
        if (search) {
          const a = await this.nn.analyse(s, p, { sims: this.sims, seed: seed + k });
          pick = ch.map.findIndex(i => node.choice.options[i].id === a.best.id);
          steps.push({ prompt: a.prompt, best: a.best.label, winProb: a.winProb, sims: a.sims, options: ch.n });
        } else {
          if (canSearch && ch.n > 1) mode = 'policy';   // a single-option sub-choice is forced, not a policy-only answer
          const obs = encodeObservation(s.g, p);
          const r = await this.ev.evaluate({ obs, acts: ch.encode(obs) });
          // never re-pick an answer the engine just rolled back
          const lg = Float32Array.from(r.logits);
          ch.map.forEach((oi, i) => { const act = node.choice.options[oi].action; if (act && undone.has(JSON.stringify(act))) lg[i] = -Infinity; });
          pick = softmaxMax(lg);
          steps.push({ prompt: node.choice.prompt, best: node.choice.options[ch.map[pick]].label, winProb: (r.value + 1) / 2, sims: 0, options: ch.n });
        }
        if (pick < 0) throw new Error('search answered an option that is not offered');
        const next = node.pick(ch.map[pick]);
        if (isAction(next)) action = next;
        else s = { g: s.g, node: next, path: [...s.path, node.choice.options[ch.map[pick]].id] };
      }
      if (!action) throw new Error('decision did not complete');
    } catch (e) {
      const timeout = e instanceof InferenceError && /time limit/.test(e.message);
      if (timeout) this.stats.timeouts++; else this.stats.errors++;
      this.stats.nulls++;
      this.stats.evals += this.ev.count - ev0;
      return { action: null, steps, winProb: steps[0]?.winProb ?? null, mode, reason: (timeout ? 'timeout: ' : 'error: ') + ((e as Error)?.message ?? e), evals: this.ev.count - ev0 };
    }
    this.stats.evals += this.ev.count - ev0;
    if (mode === 'policy') this.stats.policyOnly++;
    const evals = this.ev.count - ev0, winProb = steps[0]?.winProb ?? null;
    if (undone.has(JSON.stringify(action))) { this.stats.nulls++; return { action: null, steps, winProb, mode, reason: 'rolled back before', evals }; }
    if (!isListedAction(view, action)) {
      if (!(sampledDecision(g) && validateAction(g, action) === null)) {
        this.stats.illegal++; this.stats.nulls++;
        return { action: null, steps, winProb, mode, reason: 'not a legal action: ' + JSON.stringify(action).slice(0, 160), evals };
      }
      this.stats.unlisted++;
      this.rb.note(view, g, action);
      return { action, steps, winProb, mode, evals, listed: false };
    }
    this.rb.note(view, g, action);
    return { action, steps, winProb, mode, evals, listed: true };
  }
}
