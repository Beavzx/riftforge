// NEURAL-BOT: loads the trained network in the browser (the AI worker, or the page's main-thread fallback) with
// onnxruntime-web: single-threaded WASM (the artifact page is not cross-origin isolated: no SharedArrayBuffer), every
// file from the page's own folder (no network access at runtime):
//   ai/riftnet.0.b64.txt + ai/riftnet.1.b64.txt (the model as base64 in two parts: the artifact host doesn't serve .onnx
//   and caps files at 20 MiB; tools/bundle.ts) + ai/riftnet.json (schemaHash, step)   ort/ort-wasm-simd-threaded.wasm   cards.json
// cards.json (the card table the encoder's static features and card index are built from — the same file the page
// loads) is fetched first and handed to the encoder's bundled file shim (tools/bundle.ts, node:fs stub).
import * as ort from 'onnxruntime-web/wasm';
import type { NeuralLoader } from '../host.ts';
import { OnnxEvaluator, checkMeta, type ModelMeta, type OrtLike } from './onnx-evaluator.ts';

export const NEURAL_FILES = { modelParts: ['ai/riftnet.0.b64.txt', 'ai/riftnet.1.b64.txt'], meta: 'ai/riftnet.json', wasmDir: 'ort/', cards: 'cards.json' };

async function get(url: URL, what: string): Promise<Response> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${what}: HTTP ${r.status} for ${url.pathname}`);
  return r;
}

/** `base`: the URL the files are relative to (the worker's own location, or the page's). */
export function webNeuralLoader(base: string): NeuralLoader {
  return async () => {
    const at = (f: string) => new URL(f, base);
    const g = globalThis as { __riftforgeCardsJson?: string };
    if (typeof g.__riftforgeCardsJson !== 'string') g.__riftforgeCardsJson = await (await get(at(NEURAL_FILES.cards), 'card data')).text();
    const meta = await (await get(at(NEURAL_FILES.meta), 'model info')).json() as ModelMeta;
    checkMeta(meta);
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    // the .wasm only: a string prefix would make onnxruntime fetch its loader .mjs too (this bundle inlines it)
    ort.env.wasm.wasmPaths = { wasm: at(NEURAL_FILES.wasmDir + 'ort-wasm-simd-threaded.wasm').href };
    const parts = await Promise.all(NEURAL_FILES.modelParts.map(async (f, i) => (await get(at(f), `model part ${i}`)).text()));
    const bytes = base64ToBytes(parts.join(''));
    const evaluator = await OnnxEvaluator.create(ort as unknown as OrtLike, bytes, meta, { executionProviders: ['wasm'] });
    return { evaluator, meta };
  };
}

/** Decodes base64 (whitespace ignored) to bytes. atob works in workers and pages; done in chunks so a ~26 MB string
 *  never builds one huge intermediate array. */
export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, '');
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((clean.length / 4) * 3 - pad);
  const CH = 1 << 20;   // multiple of 4 characters
  let o = 0;
  for (let i = 0; i < clean.length; i += CH) {
    const bin = atob(clean.slice(i, i + CH));
    for (let j = 0; j < bin.length; j++) out[o++] = bin.charCodeAt(j);
  }
  return out;
}
