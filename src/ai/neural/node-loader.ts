// NEURAL-BOT: the same network in Node (tests, benches) with onnxruntime-node on one CPU thread — the page's code path
// (OnnxEvaluator + NeuralAI) with the native runtime instead of WASM.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NeuralLoader } from '../host.ts';
import { OnnxEvaluator, type ModelMeta, type OrtLike } from './onnx-evaluator.ts';

export const DEFAULT_MODEL = join(import.meta.dirname, '..', '..', '..', 'assets', 'ai', 'riftnet.onnx');

let ORT: Promise<OrtLike> | null = null;
export function nodeOrt(): Promise<OrtLike> { return ORT ??= import('onnxruntime-node').then(m => (m.default ?? m) as unknown as OrtLike); }

export function nodeNeuralLoader(model = DEFAULT_MODEL, threads = 1): NeuralLoader {
  return async () => {
    const meta = JSON.parse(readFileSync(model.replace(/\.onnx$/, '.json'), 'utf8')) as ModelMeta;
    const evaluator = await OnnxEvaluator.create(await nodeOrt(), model, meta, { executionProviders: ['cpu'], intraOpNumThreads: threads, interOpNumThreads: 1 });
    return { evaluator, meta };
  };
}
