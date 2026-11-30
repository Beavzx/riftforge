// NEURAL-BOT (playwright): "Hard — trained net". The AI worker loads the network (dist/ai/riftnet.0/1.b64.txt) with
// onnxruntime-web (single-threaded WASM, dist/ort/), the bot answers its decisions itself, and the log carries its win
// estimate. Also: the choice and the search setting persist; with no usable Worker the net runs on the main thread;
// under a CSP that forbids WebAssembly the game goes on with the rules bot's moves (no page errors).
// Run: node --import tsx --test --test-concurrency=1 tests/ui/neural-bot.test.ts
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname, normalize } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { serveDist } from '../fixtures/serve';
import { driveSeat } from '../fixtures/ui-driver';
import { SHIPPED_STEP } from '../fixtures/shipped-net.ts';

let browser: Browser; let srv: Awaited<ReturnType<typeof serveDist>>;
const servers: Server[] = [];
// the artifact-like policy of tests/ui/bot-level.test.ts, with WebAssembly allowed ('wasm-unsafe-eval') or not
const CSP_BASE = "default-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com data:; img-src 'self' data: blob:; connect-src 'self'";
const CSP_WASM = `${CSP_BASE}; script-src 'self' 'wasm-unsafe-eval'`;
const CSP_NOWASM = `${CSP_BASE}; script-src 'self'`;

async function serveWithCsp(csp: string): Promise<string> {
  const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.webp': 'image/webp', '.wasm': 'application/wasm' };
  const server = createServer(async (req, res) => {
    const p = normalize(decodeURIComponent((req.url ?? '/').split('?')[0])).replace(/^(\.\.[/\\])+/, '');
    const file = join('dist', p === '/' ? 'index.html' : p);
    try { const body = await readFile(file); res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'content-security-policy': csp }); res.end(body); }
    catch { res.writeHead(404); res.end('not found'); }
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
}

before(async () => {
  execSync('npx tsx tools/bundle.ts', { stdio: 'inherit' });
  srv = await serveDist('dist');
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await srv?.close(); for (const s of servers) await new Promise(r => s.close(() => r(null))); });

async function open(url: string, init?: string): Promise<{ page: Page; errors: string[] }> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  if (init) await page.addInitScript(init);
  await page.goto(url);
  await page.waitForSelector('[data-testid="play-bot"]');
  return { page, errors };
}

/** Play the human seat until the bot has answered `n` decisions itself (or fallen back `n` times), or a deadline. */
async function untilBotAnswers(page: Page, n: number, ms = 300_000) {
  await page.waitForFunction(() => (globalThis as any).__riftforge?.board?.view);
  const t0 = Date.now();
  for (;;) {
    const s = await page.evaluate(() => { const S = (globalThis as any).__riftforge.session; return { a: S.aiAnswered[1], f: S.aiFellBack[1], w: S.state.winner }; });
    if (s.a >= n || s.f >= n || s.w !== null || Date.now() - t0 > ms) break;
    await driveSeat(page, { maxSteps: 3, timeoutMs: 15_000 });
  }
  return page.evaluate(() => {
    const S = (globalThis as any).__riftforge.session;
    const st = S.ai?.lastStats?.get(1)?.neural ?? null;
    return { mode: S.aiMode(), reason: S.ai?.fallbackReason ?? '', lastError: S.ai?.lastError ?? '', answered: S.aiAnswered[1], fellBack: S.aiFellBack[1],
      timings: (S.ai?.timings ?? []) as number[], neural: st, log: (S.state.log as { text: string }[]).map(e => e.text).filter(t => /^Trained net/.test(t)), turn: S.state.turn };
  });
}

function report(tag: string, r: Awaited<ReturnType<typeof untilBotAnswers>>) {
  const t = [...r.timings].sort((a, b) => a - b);
  const q = (f: number) => t[Math.min(t.length - 1, Math.floor(f * t.length))]?.toFixed(0);
  console.log(`${tag}: mode ${r.mode}${r.reason ? ' (' + r.reason + ')' : ''}, turn ${r.turn}, answered ${r.answered}, fell back ${r.fellBack}${r.lastError ? ` (${r.lastError.slice(0, 120)})` : ''}; ` +
    `${t.length} decisions: first ${r.timings[0]?.toFixed(0)} ms (model load), median ${q(0.5)} ms, p90 ${q(0.9)} ms, max ${t.at(-1)?.toFixed(0)} ms; last: ${JSON.stringify(r.neural && { step: r.neural.step, winProb: r.neural.winProb, sims: r.neural.sims, mode: r.neural.mode })}`);
}

test('Hard — trained net: the worker loads the model and the bot answers; win% in the log; choice + sims persist', { timeout: 420_000 }, async () => {
  const { page, errors } = await open(srv.url);
  assert.deepEqual(await page.locator('[data-testid="bot-level"] option').allTextContents(), ['Easy — rules bot', 'Normal — search AI', 'Hard — trained net']);
  assert.equal(await page.locator('[data-testid="bot-sims"]').isVisible(), false, 'the search setting shows only for Hard');
  await page.selectOption('[data-testid="bot-level"]', 'neural');
  assert.equal(await page.locator('[data-testid="bot-sims"]').isVisible(), true);
  await page.selectOption('[data-testid="bot-sims"]', '16');
  assert.match(await page.locator('[data-testid="bot-deck-note"]').textContent() ?? '', /4 decks the trained net learned with/);
  await page.reload(); await page.waitForSelector('[data-testid="play-bot"]');
  assert.equal(await page.locator('[data-testid="bot-level"]').inputValue(), 'neural', 'the level persists');
  assert.equal(await page.locator('[data-testid="bot-sims"]').inputValue(), '16', 'the sims setting persists');
  await page.click('[data-testid="play-bot"]');
  const r = await untilBotAnswers(page, 6);
  report('browser (worker, 16 sims)', r);
  assert.equal(r.mode, 'worker', 'the net runs in the Web Worker');
  assert.ok(r.answered >= 6, `the bot answered its decisions itself (${r.answered}; ${r.lastError})`);
  assert.equal(r.fellBack, 0, 'no rules-bot fallbacks');
  assert.equal(r.neural?.step, SHIPPED_STEP, `the worker loaded the step-${SHIPPED_STEP} model`);
  assert.equal(r.neural?.sims, 16);
  assert.ok(r.log.length >= 1 && new RegExp(`^Trained net \\(step ${SHIPPED_STEP}\\): \\d+% to win · 16 sims`).test(r.log[0]), `log: ${r.log[0]}`);
  assert.ok(await page.evaluate(() => { const L = (globalThis as any).__riftforge.app; return L.netDecks.some((d: any) => d.deck.legend === L.lastLocal.decks[1].legend); }), 'Random deck = a trained-net deck');
  assert.deepEqual(errors, []);
  await page.context().close();
});

test('Hard — trained net with no usable Worker: the net runs on the main thread', { timeout: 420_000 }, async () => {
  const { page, errors } = await open(srv.url, 'window.Worker = function () { throw new Error("Workers blocked"); };');
  await page.selectOption('[data-testid="bot-level"]', 'neural');
  await page.selectOption('[data-testid="bot-sims"]', '16');
  await page.click('[data-testid="play-bot"]');
  const r = await untilBotAnswers(page, 3);
  report('browser (main-thread fallback, 16 sims)', r);
  assert.equal(r.mode, 'main');
  assert.ok(r.answered >= 3, `answered ${r.answered} (${r.lastError})`);
  assert.equal(r.neural?.step, SHIPPED_STEP);
  assert.deepEqual(errors, []);
  await page.context().close();
});

test('Hard — trained net under artifact-like CSPs: works with wasm-unsafe-eval; without it the rules bot moves', { timeout: 420_000 }, async () => {
  {
    const { page, errors } = await open(await serveWithCsp(CSP_WASM));
    await page.selectOption('[data-testid="bot-level"]', 'neural');
    await page.selectOption('[data-testid="bot-sims"]', '16');
    await page.click('[data-testid="play-bot"]');
    const r = await untilBotAnswers(page, 3);
    report('browser (CSP + wasm-unsafe-eval, worker)', r);
    assert.equal(r.mode, 'worker');
    assert.ok(r.answered >= 3, `answered ${r.answered} (${r.lastError})`);
    assert.deepEqual(errors, []);
    await page.context().close();
  }
  {
    const { page, errors } = await open(await serveWithCsp(CSP_NOWASM));
    await page.selectOption('[data-testid="bot-level"]', 'neural');
    await page.click('[data-testid="play-bot"]');
    const r = await untilBotAnswers(page, 3, 120_000);
    report('browser (CSP without wasm, worker)', r);
    assert.ok(r.fellBack >= 3, 'the rules bot moved for the net');
    assert.ok(r.turn >= 1);
    assert.deepEqual(errors, []);
    await page.context().close();
  }
});
