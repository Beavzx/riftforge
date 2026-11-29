// BOT-UPGRADE: Web Worker entry (tools/bundle.ts builds it to dist/ai-worker.js, served beside app.js). Runs the AI off
// the main thread: one AiHost, one message at a time, in arrival order. Protocol: src/ai/host.ts. NEURAL-BOT: neural
// decisions are async (onnxruntime-web), so messages go through a queue; the model files load from beside the worker.
import { AiHost, AI_PROTOCOL, type ToAi, type FromAi } from './host.ts';
import { webNeuralLoader } from './neural/web-loader.ts';

interface WorkerScope { onmessage: ((e: { data: ToAi }) => void) | null; postMessage(m: FromAi): void; location?: { href: string } }
const scope = globalThis as unknown as WorkerScope;
const host = new AiHost(webNeuralLoader(scope.location?.href ?? './'));
let queue: Promise<void> = Promise.resolve();
scope.onmessage = e => {
  const m = e.data;
  queue = queue.then(() => host.run(m)).then(r => { if (r) scope.postMessage(r); },
    err => { if (m.type === 'decide') scope.postMessage({ type: 'error', id: m.id, message: (err as Error)?.message ?? String(err) }); });
};
scope.postMessage({ type: 'ready', protocol: AI_PROTOCOL });
