// BOT-UPGRADE (playwright): the play-vs-bot difficulty. Normal (search AI, default) runs in the Web Worker
// dist/ai-worker.js — also under a strict artifact-like CSP — and shows "Thinking…" on the bot's seat while it decides,
// then the bot acts; the choice persists. Without a usable Worker the AI runs on the main thread (time-sliced).
// Run: node --import tsx --test --test-concurrency=1 tests/ui/bot-level.test.ts
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname, normalize } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { serveDist } from '../fixtures/serve';
import { driveSeat } from '../fixtures/ui-driver';

let browser: Browser; let srv: Awaited<ReturnType<typeof serveDist>>;
let csp: { url: string; server: Server };
// roughly the artifact host's policy: own files + inline styles, Google Fonts, workers from own files / blob:
const CSP = "default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com data:; img-src 'self' data: blob:; connect-src 'self'";

before(async () => {
  execSync('npx tsx tools/bundle.ts', { stdio: 'inherit' });
  srv = await serveDist('dist');
  const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.webp': 'image/webp' };
  const server = createServer(async (req, res) => {
    const p = normalize(decodeURIComponent((req.url ?? '/').split('?')[0])).replace(/^(\.\.[/\\])+/, '');
    const file = join('dist', p === '/' ? 'index.html' : p);
    try { const body = await readFile(file); res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'content-security-policy': CSP }); res.end(body); }
    catch { res.writeHead(404); res.end('not found'); }
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  csp = { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/`, server };
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await srv?.close(); await new Promise(r => csp?.server.close(() => r(null))); });

async function open(url: string, init?: string): Promise<{ page: Page; errors: string[]; csp: string[] }> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  const errors: string[] = []; const cspErr: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (/Content Security Policy/i.test(m.text())) cspErr.push(m.text()); });
  if (init) await page.addInitScript(init);
  await page.goto(url);
  await page.waitForSelector('[data-testid="play-bot"]');
  return { page, errors, csp: cspErr };
}

/** Watch the board: every "Thinking…" with the action count / pending seat when it appeared and when it went away. */
const WATCH = `(() => { const log = []; let cur = null;
  const st = () => { const v = globalThis.__riftforge?.board?.view; return v ? { n: v.state.actionCount, p: v.pending?.player ?? null } : null; };
  new MutationObserver(() => { const on = !!document.querySelector('[data-testid="thinking"]');
    if (on && !cur) cur = { seat: document.querySelector('[data-testid="thinking"]').dataset.seat, at: st(), t: performance.now() };
    else if (!on && cur) { cur.end = st(); cur.ms = performance.now() - cur.t; log.push(cur); cur = null; } }).observe(document.body, { childList: true, subtree: true });
  globalThis.__thinkLog = log; })()`;

async function playFewTurns(page: Page, turns: number) {
  await page.waitForFunction(() => (globalThis as any).__riftforge?.board?.view);
  await page.evaluate(WATCH);
  const t0 = Date.now();
  while (Date.now() - t0 < 150_000) {
    const turn = await page.evaluate(() => { const v = (globalThis as any).__riftforge.board.view; return v.state.winner !== null ? 99 : v.state.turn; });
    if (turn >= turns) break;
    await driveSeat(page, { maxSteps: 4, timeoutMs: 15_000 });
  }
  return page.evaluate(() => ({ log: (globalThis as any).__thinkLog as { seat: string; at: { n: number; p: number }; end: { n: number; p: number } | null; ms: number }[],
    mode: (globalThis as any).__riftforge.session.aiMode(), reason: (globalThis as any).__riftforge.session.ai?.fallbackReason ?? '',
    timings: (globalThis as any).__riftforge.session.ai?.timings ?? [], fallbacks: (globalThis as any).__riftforge.session.aiFallbacks,
    turn: (globalThis as any).__riftforge.board.view.state.turn }));
}

function report(tag: string, r: Awaited<ReturnType<typeof playFewTurns>>) {
  const t = [...r.timings].sort((a: number, b: number) => a - b);
  const q = (f: number) => t[Math.min(t.length - 1, Math.floor(f * t.length))]?.toFixed(1);
  console.log(`${tag}: mode ${r.mode}${r.reason ? ' (' + r.reason + ')' : ''}, turn ${r.turn}, ${t.length} AI decisions, median ${q(0.5)} ms, p95 ${q(0.95)} ms, max ${t.at(-1)?.toFixed(0)} ms, "Thinking…" shown ${r.log.length}x, fallbacks ${r.fallbacks}`);
}

// user 2026-11-30: "remove the searchai and rules bot out of the client so people can only play against hard ai on the
// trained decks" — no difficulty choice anywhere; the bot is the trained net (its worker / CSP / main-thread paths are
// covered by tests/ui/neural-bot.test.ts).
test('Versus bot is Hard only: no difficulty select, no Easy/Normal; Thinking… then the bot acts (worker)', { timeout: 300_000 }, async () => {
  const { page, errors } = await open(srv.url);
  assert.equal(await page.locator('[data-testid="bot-level"], [data-testid^="botvbot-level"]').count(), 0, 'no difficulty select');
  const home = (await page.locator('.grid-modes').textContent()) ?? '';
  assert.doesNotMatch(home, /Easy|Normal|rules bot|search AI/);
  assert.match(home, /trained net/i);
  await page.click('[data-testid="play-bot"]');
  const r = await playFewTurns(page, 3);
  report('browser (Hard, worker)', r);
  assert.equal(r.mode, 'worker', 'the bot runs in the Web Worker');
  assert.ok(r.log.length >= 1, '"Thinking…" was shown');
  for (const x of r.log) { assert.equal(x.seat, '1'); assert.ok(x.end && x.end.n > x.at.n, 'then the bot acted'); }
  const neural = await page.evaluate(() => (globalThis as any).__riftforge.session.aiLevels ?? null);
  if (neural) assert.equal(neural[1], 'neural');
  assert.deepEqual(errors, []);
  await page.context().close();
});

test('an old stored difficulty (Easy / Normal) is ignored: the bot is still Hard', { timeout: 200_000 }, async () => {
  const { page, errors } = await open(srv.url, `localStorage.setItem('riftforge.botLevel', JSON.stringify('rules')); localStorage.setItem('riftforge.botvbotLevels', JSON.stringify(['search','rules']));`);
  await page.click('[data-testid="play-bot"]');
  const r = await playFewTurns(page, 2);
  assert.notEqual(r.mode, null, 'the AI worker runs (not the rules bot)');
  assert.ok(r.log.length >= 1);
  assert.deepEqual(errors, []);
  await page.context().close();
});
