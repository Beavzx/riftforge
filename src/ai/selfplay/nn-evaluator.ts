// SELFPLAY → COACH adapter: lets the coach/review tools (src/ai/coach/) use the trained network instead of the
// hand-tuned evaluation. INTEGRATION POINT (lead): wire NNCoach into the coach's analyse()/review pipeline.
//
//   const nn = await NNCoach.connect({ port: 47000 });                 // an inference server running for the run
//   const a = await nn.analyse(state, player, { sims: 256 });          // ranked options of this decision, with win%
//   const d = await nn.analyseDecision(state, player, { sims: 256 });  // a complete engine Action + each sub-step
//
// The coach (src/ai/coach/analyse.ts analyseNet, tools/review.ts) also walks a decision by hand: `options` lists a
// (sub-)choice, `advance` takes one of its options, and `analyse(..., { only })` spends a search on chosen options.
//
// The net is asked exactly the questions it was trained on: the same factored env and move filters as self-play
// (review 2026-11-29: this adapter used the raw engine env, whose option rows lack the sub:* features every training
// row carries, and it offered the bare rune abilities self-play now hides). Some decisions (multi-unit moves, several
// targets, …) are a sequence of sub-choices there, so an option is not always a whole engine Action: `analyse` ranks
// the options of one sub-choice; `analyseDecision` follows the best option through the sub-choices to the Action.
//
// Values from the network are in [-1, 1] for the player to act; winProb = (v + 1) / 2.
import type { Action, GameState, PlayerId } from '../../engine/types.ts';
import { makeRng } from '../../engine/rng.ts';
import { encodeObservation, KNOWN_TRACKING } from '../encode/index.ts';
import { isAction, type FactorOptions, type FNode, type SubKind, type SubOption, type SubPartial } from '../env/factored.ts';
import { FactoredEnv, type EnvFilters, type FState } from './factored-env.ts';
import type { Choices } from './env.ts';
import { InferenceClient, SLOT_BEST, type ClientOptions } from './client.ts';
import type { Evaluator } from './evaluator.ts';
import { Mcts } from './mcts.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH, type CapsConfig, type SearchConfig } from './config.ts';

/** One option of a decision as the net sees it: a whole engine Action, or one step of a factored decision. */
export interface NNOption {
  id: string; label: string; action?: Action;
  /** a step of a factored decision: what it stands for (a destination, a damage amount, an option id) / "submit" */
  value?: number | string; isDone?: boolean;
}
/** One (sub-)choice as the net is asked it: the options offered after the self-play filters. */
export interface NNChoice { state: FState; prompt: string; kind: SubKind | null; partial: SubPartial; options: NNOption[] }

/** Minimal evaluator interface for the coach: a position's value and a prior per option of the decision. */
export interface NNEvaluator {
  evaluate(state: GameState, player: PlayerId): Promise<{ value: number; winProb: number; prompt: string; options: NNOption[]; priors: number[] }>;
}

export interface NNCandidate { option: NNOption; prior: number; visits: number; q: number | null; winProb: number | null; improvedPolicy: number }
export interface NNAnalysis { player: PlayerId; prompt: string; value: number; winProb: number; rootValue: number; best: NNOption; candidates: NNCandidate[]; sims: number }
export interface NNDecision { action: Action; steps: NNAnalysis[] }

/** The filters self-play trains with (python/riftzero/config.py defaults). legendPayment only changes payment
 *  decisions, which a reviewed game has only if the reviewed player's GameSetup.manualPay was on; a net trained with it
 *  on still evaluates auto-paid games normally. */
// Kept equal to config/train-epyc-2.yaml env (stage 2, 2026-12-01): the coach asks the net the questions it trains on.
// legendPayment changes only payment decisions, which a reviewed game has only with manualPay on (see above).
export const TRAINING_FILTERS: EnvFilters = { hideRuneActions: true, autoPassOwnChain: false, legendPayment: true,
  autoAcceptFree: true, hideIdleAdds: true, dedupOptions: true, equipGuard: false };

/** FactoredEnv's choices also carry the sub-choice node and which of its options are offered (after the filters). */
type FChoices = Choices & { node: FNode; map: number[] };

function softmax(logits: ArrayLike<number>): number[] {
  const xs = Array.from(logits); const m = Math.max(...xs); const ex = xs.map(x => Math.exp(x - m)); const s = ex.reduce((a, b) => a + b, 0);
  return ex.map(x => x / s);
}
const toOption = (o: SubOption): NNOption => ({ id: o.id, label: o.label, ...(o.action ? { action: o.action } : {}),
  ...(o.value !== undefined ? { value: o.value } : {}), ...(o.isDone ? { isDone: true } : {}) });

export class NNCoach implements NNEvaluator {
  private env: FactoredEnv;
  constructor(private ev: Evaluator, private slot = SLOT_BEST, private search: SearchConfig = { ...DEFAULT_SEARCH, fullProb: 1 },
    private caps: CapsConfig = DEFAULT_CAPS, filters: EnvFilters = TRAINING_FILTERS, factor: FactorOptions = {}) {
    // A schema-v2 process: the games it replays carry the seen-card memory (the net's kn:* inputs), and the run's
    // search deals its worlds with the known cards in place (search.knownCards, on in epyc-3 since step 16,275;
    // config/train-epyc-3.yaml). Unless the caller says otherwise the coach deals the same way: a world that moved a
    // card the inputs call known would contradict what the net is told.
    this.search = { ...search, knownCards: search.knownCards ?? KNOWN_TRACKING };
    this.env = new FactoredEnv(factor, filters);
  }

  /** the search settings in use (read only) */
  get searchConfig(): Readonly<SearchConfig> { return this.search; }

  static async connect(o: ClientOptions & { slot?: number; search?: Partial<SearchConfig>; filters?: EnvFilters }): Promise<NNCoach> {
    const c = await InferenceClient.connect({ retries: 5, ...o });
    return new NNCoach(c, o.slot ?? SLOT_BEST, { ...DEFAULT_SEARCH, fullProb: 1, ...(o.search ?? {}) }, DEFAULT_CAPS, o.filters ?? TRAINING_FILTERS);
  }

  private choicesOf(s: FState, player: PlayerId) {
    const ch = this.env.choices(s, player) as FChoices;
    if (!ch.node) return { ch, opts: [] as NNOption[], prompt: '' };
    return { ch, opts: ch.map.map(i => toOption(ch.node.choice.options[i])), prompt: ch.node.choice.prompt };
  }

  /** The (sub-)choice at `state`: a game state (the start of its pending decision) or an FState part-way through one. */
  options(state: GameState | FState, player: PlayerId): NNChoice {
    const s: FState = isFState(state) ? state : this.env.root(state);
    const { ch, opts, prompt } = this.choicesOf(s, player);
    return { state: s, prompt, kind: ch.node ? ch.node.choice.kind : null, partial: ch.node ? ch.node.choice.partial : {}, options: opts };
  }

  /** Take option `id` of the (sub-)choice at `s`: the next sub-choice of the same decision, or the finished engine
   *  Action (not applied). */
  advance(s: FState, player: PlayerId, id: string): FState | Action {
    const { ch } = this.choicesOf(s, player);
    const oi = ch.node ? ch.map.find(i => ch.node.choice.options[i].id === id) : undefined;
    if (oi === undefined) throw new Error(`no option ${id} in this choice`);
    const next = ch.node.pick(oi);
    return isAction(next) ? next : { g: s.g, node: next, path: [...s.path, id] };
  }

  async evaluate(state: GameState, player: PlayerId) {
    const { ch, opts, prompt } = this.choicesOf(this.env.root(state), player);
    const obs = encodeObservation(state, player);
    const r = await this.ev.evaluate({ obs, acts: ch.encode(obs) }, this.slot);
    return { value: r.value, winProb: (r.value + 1) / 2, prompt, options: opts, priors: softmax(r.logits) };
  }

  /** Search one (sub-)choice with the network (no exploration noise) and rank its options. `state` is a game state
   *  (its pending decision from the start) or an FState part-way through a factored decision.
   *  `o.only`: search just these options (by id), so every simulation goes to them. The coach uses it to give the
   *  move a player made as many simulations as the search gave its own choice; `value` is then the value of the
   *  position IF one of them is played. */
  async analyse(state: GameState | FState, player: PlayerId, o: { sims?: number; seed?: number; only?: string[] } = {}): Promise<NNAnalysis> {
    const s: FState = isFState(state) ? state : this.env.root(state);
    const c0 = this.choicesOf(s, player);
    const prompt = c0.prompt;
    let ch = c0.ch, opts = c0.opts;
    if (ch.n === 0) throw new Error('no legal options');
    if (o.only) {
      const keep = opts.map((op, i) => o.only!.includes(op.id) ? i : -1).filter(i => i >= 0);
      if (!keep.length) throw new Error(`none of the options ${o.only.join(', ')} is offered here`);
      ch = this.env.restrict(ch, keep) as FChoices;
      opts = keep.map(i => opts[i]);
    }
    if (ch.n === 1 && !o.only) {
      const obs = encodeObservation(s.g, player);
      const r = await this.ev.evaluate({ obs, acts: ch.encode(obs) }, this.slot);
      return { player, prompt, value: r.value, winProb: (r.value + 1) / 2, rootValue: r.value, best: opts[0], sims: 0,
        candidates: [{ option: opts[0], prior: 1, visits: 0, q: null, winProb: null, improvedPolicy: 1 }] };
    }
    // a restricted root needs the Gumbel root (it forces the first move of every simulation; PUCT would wander off)
    const mcts = new Mcts(this.env, this.ev, o.only ? { ...this.search, algorithm: 'gumbel' } : this.search, this.caps);
    const r = await mcts.search(s, player, ch, { sims: o.sims ?? 256, noise: false, rng: makeRng(o.seed ?? 1), slot: this.slot });
    const pri = softmax(r.logits);
    const candidates = opts.map((option, i) => ({
      option, prior: pri[i], visits: r.visits[i], q: Number.isNaN(r.q[i]) ? null : r.q[i],
      winProb: Number.isNaN(r.q[i]) ? null : (r.q[i] + 1) / 2, improvedPolicy: r.policy[i],
    })).sort((a, b) => b.improvedPolicy - a.improvedPolicy);
    return { player, prompt, value: r.value, winProb: (r.value + 1) / 2, rootValue: r.rootValue, best: opts[r.choice], candidates, sims: r.sims };
  }

  /** A whole engine decision: the best option at each sub-choice, until the decision completes as an engine Action. */
  async analyseDecision(state: GameState, player: PlayerId, o: { sims?: number; seed?: number; maxSteps?: number } = {}): Promise<NNDecision> {
    let s = this.env.root(state);
    const steps: NNAnalysis[] = [];
    for (let k = 0; k < (o.maxSteps ?? 32); k++) {
      const a = await this.analyse(s, player, o);
      steps.push(a);
      const next = this.advance(s, player, a.best.id);
      if (!isFState(next)) return { action: next, steps };
      s = next;
    }
    throw new Error('decision did not complete');
  }

  async close() { await this.ev.close?.(); }
}

export function isFState(x: GameState | FState | Action): x is FState {
  return typeof x === 'object' && x !== null && 'g' in x && 'path' in x && 'node' in x;
}
