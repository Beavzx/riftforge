// BOT-UPGRADE: Web Worker entry (tools/bundle.ts builds it to dist/ai-worker.js, served beside app.js). Runs the search
// AI off the main thread: one AiHost, one message at a time. Protocol: src/ai/host.ts.
import { AiHost, AI_PROTOCOL, type ToAi, type FromAi } from './host.ts';

interface WorkerScope { onmessage: ((e: { data: ToAi }) => void) | null; postMessage(m: FromAi): void }
const scope = globalThis as unknown as WorkerScope;
const host = new AiHost();
scope.onmessage = e => { const r = host.handle(e.data); if (r) scope.postMessage(r); };
scope.postMessage({ type: 'ready', protocol: AI_PROTOCOL });
