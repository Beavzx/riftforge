// Minimal static server for dist/ (fetch() of cards.json doesn't work over file://). Serves the page, its data and
// the card-image atlases (dist/atlas/<n>.webp) the same way the artifact host serves the artifact's own files.
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname, normalize } from 'node:path';

/** Listen on 127.0.0.1: any free port, or (RIFTFORGE_TEST_PORTS=lo-hi, for a box where only some ports may be used)
 *  the first free port of that range. */
export async function listenLocal(server: Server): Promise<number> {
  const m = /^(\d+)-(\d+)$/.exec(process.env.RIFTFORGE_TEST_PORTS ?? '');
  const ports = m ? Array.from({ length: +m[2] - +m[1] + 1 }, (_, i) => +m[1] + i) : [0];
  for (const port of ports) {
    const ok = await new Promise<boolean>(r => { server.once('error', () => r(false)); server.listen(port, '127.0.0.1', () => r(true)); });
    if (ok) return (server.address() as { port: number }).port;
  }
  throw new Error(`no free port in ${process.env.RIFTFORGE_TEST_PORTS}`);
}

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.webp': 'image/webp', '.png': 'image/png', '.wasm': 'application/wasm' };
export async function serveDist(dir: string): Promise<{ url: string; close: () => Promise<void>; server: Server }> {
  const server = createServer(async (req, res) => {
    const p = normalize(decodeURIComponent((req.url ?? '/').split('?')[0])).replace(/^(\.\.[/\\])+/, '');
    const file = join(dir, p === '/' ? 'index.html' : p);
    try { const body = await readFile(file); res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }); res.end(body); }
    catch { res.writeHead(404); res.end('not found'); }
  });
  const port = await listenLocal(server);
  return { url: `http://127.0.0.1:${port}/`, server, close: () => new Promise(r => server.close(() => r())) };
}
