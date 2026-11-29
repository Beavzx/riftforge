// NEURAL-BOT: the trained network as an Evaluator (src/ai/selfplay/evaluator.ts), run by onnxruntime in-process —
// onnxruntime-web in the page's AI worker (single-threaded WASM), onnxruntime-node in Node tests and benches. Both
// packages share this API, so the runtime module is passed in (`OrtLike`) and nothing here imports either one.
//
// One position per run (batch 1): Mcts awaits one evaluation per simulation. Inputs are built by feeds.ts exactly as
// the Python inference server's collate_obs does; outputs: value (1,) in [-1, 1] for the player to act, logits (1, nA).
// A failure throws InferenceError, which Mcts re-throws instead of treating it as a wasted simulation.
import type { EvalRequest, EvalResult, Evaluator } from '../selfplay/evaluator.ts';
import { InferenceError } from '../selfplay/client.ts';
import { schemaHash } from '../encode/index.ts';
import { buildFeeds, INPUT_NAMES } from './feeds.ts';

/** The part of the onnxruntime API (web and node) used here. */
export interface OrtTensorLike { readonly data: unknown; readonly dims: readonly number[] }
export interface OrtSessionLike {
  readonly inputNames: readonly string[];
  run(feeds: Record<string, OrtTensorLike>): Promise<Record<string, OrtTensorLike>>;
  release?(): Promise<void>;
}
export interface OrtLike {
  Tensor: new (type: 'float32' | 'int64' | 'bool', data: Float32Array | BigInt64Array | Uint8Array, dims: readonly number[]) => OrtTensorLike;
  InferenceSession: { create(model: string | Uint8Array, opts?: Record<string, unknown>): Promise<OrtSessionLike> };
}

/** dist/ai/riftnet.json (python/riftzero/export.py writes it beside the .onnx). */
export interface ModelMeta { schemaHash: number; step: number | null; model_cfg?: Record<string, unknown>; checkpoint?: string; exporter?: string }

export class SchemaMismatch extends Error {}

/** Refuse a model exported for another encoder (the same check the inference server makes). */
export function checkMeta(meta: ModelMeta): void {
  if (Number(meta.schemaHash) !== schemaHash()) throw new SchemaMismatch(`model schemaHash ${meta.schemaHash} != encoder ${schemaHash()} — re-export the model for this build`);
}

export class OnnxEvaluator implements Evaluator {
  count = 0;
  /** total ms inside session.run */
  runMs = 0;
  constructor(private ort: OrtLike, private session: OrtSessionLike, readonly meta: ModelMeta | null = null) {
    const missing = INPUT_NAMES.filter(n => !session.inputNames.includes(n));
    // the exporter drops inputs the graph doesn't use; anything else missing means a different model
    if (missing.length > 2) throw new InferenceError(`model inputs ${session.inputNames.join(',')} lack ${missing.join(',')}`);
  }

  /** Load a model (URL / path, or the file's bytes) and check its metadata against this encoder. */
  static async create(ort: OrtLike, model: string | Uint8Array, meta: ModelMeta | null, sessionOpts: Record<string, unknown> = {}): Promise<OnnxEvaluator> {
    if (meta) checkMeta(meta);
    const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'], graphOptimizationLevel: 'all', ...sessionOpts });
    return new OnnxEvaluator(ort, session, meta);
  }

  async evaluate(req: EvalRequest): Promise<EvalResult> {
    const f = buildFeeds(req.obs, req.acts);
    const feeds: Record<string, OrtTensorLike> = {};
    for (const n of INPUT_NAMES) if (this.session.inputNames.includes(n)) feeds[n] = new this.ort.Tensor(f[n].type, f[n].data, f[n].dims);
    let out: Record<string, OrtTensorLike>;
    const t0 = performance.now();
    try { out = await this.session.run(feeds); }
    catch (e) { throw new InferenceError(`onnxruntime: ${(e as Error)?.message ?? e}`); }
    this.runMs += performance.now() - t0;
    this.count++;
    const v = out.value?.data as Float32Array | undefined, lg = out.logits?.data as Float32Array | undefined;
    if (!v || !lg || lg.length < req.acts.n) throw new InferenceError('onnxruntime: missing value/logits outputs');
    const value = v[0];
    if (!Number.isFinite(value)) throw new InferenceError('onnxruntime: non-finite value');
    return { value, logits: Float32Array.from(lg.subarray(0, req.acts.n)) };
  }

  async close() { await this.session.release?.(); }
}
