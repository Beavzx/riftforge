// SELFPLAY: network evaluation. An Evaluator turns (observation, encoded options) into a value for the observing
// player (in [-1, 1]) and one logit per option. Implementations:
//   InferenceClient (client.ts) — the Python inference server over a socket (torch or mock backend)
//   UniformEvaluator           — in-process stand-in (uniform priors, value 0) for tests and dry runs
//   HashEvaluator              — in-process stand-in whose answers depend on the position only (tests)
import type { EncodedActions, Observation } from '../encode/index.ts';
import { makeRng } from '../../engine/rng.ts';

export interface EvalRequest { obs: Observation; acts: EncodedActions }
export interface EvalResult {
  value: number; logits: Float32Array;
  /** the hidden-card head's logits, (nEntities × 2) row-major: only when asked for (EvalOptions.hid) and the model has
   *  the head (search.hidDeal, hid-deal.ts); absent otherwise */
  hid?: Float32Array;
}
/** Extra outputs a caller can ask for. Evaluators without them ignore the request (the result then lacks them). */
export interface EvalOptions {
  /** also return the hidden-card head's logits (one request per search, on the root observation: mcts.ts) */
  hid?: boolean;
}

export interface Evaluator {
  evaluate(req: EvalRequest, slot?: number, opts?: EvalOptions): Promise<EvalResult>;
  /** number of evaluations served so far (stats) */
  readonly count: number;
  close?(): Promise<void> | void;
}

/** In-process evaluator with no network: uniform logits, constant value (optionally a cheap deterministic jitter). */
export class UniformEvaluator implements Evaluator {
  count = 0;
  constructor(private value = 0, private jitter = 0) {}
  async evaluate(req: EvalRequest): Promise<EvalResult> {
    this.count++;
    const logits = new Float32Array(req.acts.n);
    if (this.jitter) for (let i = 0; i < logits.length; i++) logits[i] = this.jitter * Math.sin(1 + i * 12.9898 + this.count * 78.233);
    return { value: this.value, logits };
  }
}

/** In-process evaluator whose value and logits are a pseudo-random function of the position (a hash of the observation
 *  and the encoded options), the same whenever the position recurs. Unlike UniformEvaluator, a search's result then
 *  depends on its random draws (which worlds it samples), as with a real net; for reproducibility tests
 *  (tools/train-eval.ts --backend inproc-hash). */
export class HashEvaluator implements Evaluator {
  count = 0;
  async evaluate(req: EvalRequest): Promise<EvalResult> {
    this.count++;
    let h = 2166136261;
    const mix = (a: ArrayLike<number>) => { for (let i = 0; i < a.length; i++) { h ^= Math.round(a[i] * 4096) | 0; h = Math.imul(h, 16777619); } };
    mix(req.obs.global); mix(req.obs.entities); mix(req.obs.cardIdx); mix(req.acts.feats); mix(req.acts.ptrIdx);
    const r = makeRng(h >>> 0);
    const logits = new Float32Array(req.acts.n);
    for (let i = 0; i < logits.length; i++) logits[i] = 2 * r() - 1;
    return { value: 2 * r() - 1, logits };
  }
}
