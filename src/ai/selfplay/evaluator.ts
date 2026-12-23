// SELFPLAY: network evaluation. An Evaluator turns (observation, encoded options) into a value for the observing
// player (in [-1, 1]) and one logit per option. Implementations:
//   InferenceClient (client.ts) — the Python inference server over a socket (torch or mock backend)
//   UniformEvaluator           — in-process stand-in (uniform priors, value 0) for tests and dry runs
//   HashEvaluator              — in-process stand-in whose answers depend on the position only (tests)
//   CachingEvaluator           — wraps another one and remembers its last answers (selfplay.evalCache; default off)
import { createHash } from 'node:crypto';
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

const bytesOf = (a: Float32Array | Int32Array) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
/** A key for a request: everything the network is given (the observation's arrays, the encoded options) and the model
 *  slot. Two requests with the same key get the same answer from the same weights. */
export function requestKey(req: EvalRequest, slot: number): string {
  const h = createHash('sha1');
  h.update(`${slot}|${req.obs.version}|${req.obs.player}|${req.obs.nEntities}|${req.acts.n}|`);
  for (const a of [req.obs.global, req.obs.entities, req.obs.cardIdx, req.acts.feats, req.acts.ptrIdx, req.acts.ptrRole, req.acts.ptrVal]) h.update(bytesOf(a));
  return h.digest('latin1');
}

/** selfplay.evalCache N (default 0 = off): remembers the answers to the last N distinct requests and gives a repeated
 *  request its earlier answer without asking the network again. The network sees only what the deciding player sees, so
 *  a game repeats itself: the next decision's search starts in a position the last search already had evaluated, two
 *  move orders reach the same position, and a search asks again for what the search before it asked (measured on step
 *  280,500 at the live self-play settings: 16% of requests, all of them within the game's last 256;
 *  docs/ai/search-targets-2026-12.md). The search is unchanged: it gets the answer it would have got, as long as the
 *  network gives the same answer to the same request. Two things make that not exact on the live servers: the weights
 *  behind a slot are reloaded while games run (a remembered answer can be from the weights before the reload, for at
 *  most N requests), and a batched bf16 forward pass is not bit-for-bit repeatable. Requests for extra outputs
 *  (EvalOptions.hid) are never remembered. With a deterministic evaluator a game is identical with and without it. */
export class CachingEvaluator implements Evaluator {
  hits = 0;
  private mem = new Map<string, EvalResult>();
  constructor(readonly inner: Evaluator, readonly size: number) {}
  /** evaluations the inner evaluator served (the requests that reached the network) */
  get count() { return this.inner.count; }
  async evaluate(req: EvalRequest, slot = 0, opts?: EvalOptions): Promise<EvalResult> {
    if (opts?.hid) return this.inner.evaluate(req, slot, opts);
    const k = requestKey(req, slot);
    const old = this.mem.get(k);
    if (old) { this.hits++; this.mem.delete(k); this.mem.set(k, old); return old; }   // most recently used last
    const r = await this.inner.evaluate(req, slot);
    this.mem.set(k, r);
    if (this.mem.size > this.size) this.mem.delete(this.mem.keys().next().value!);
    return r;
  }
  close() { return this.inner.close?.(); }
}
