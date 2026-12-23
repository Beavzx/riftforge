// SITE-REVIEW: plays one game against the Hard bot in the built page (headless Chromium, the real AI worker and WASM
// network) and captures the review panel. The human seat is played by the rules bot through the page's own session.
//   RIFTFORGE_TEST_PORTS=48210-48219 node --import tsx tools/review-shots.ts --out <dir> [--width 1280 --height 800] [--sims 16] [--tag desktop] [--replay]
// Writes <tag>-*.png, <tag>-review.txt (the "Copy for Claude" text) and <tag>-timing.json.
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { serveDist } from '../tests/fixtures/serve.ts';

const arg = (n: string, d?: string) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : (process.argv[i + 1]?.startsWith('--') || process.argv[i + 1] === undefined ? 'true' : process.argv[i + 1]); };
const out = arg('out', 'tests/ui/shots')!, W = +(arg('width', '1280')!), H = +(arg('height', '800')!), sims = arg('sims', '16')!, tag = arg('tag', 'desktop')!;
mkdirSync(out, { recursive: true });
const srv = await serveDist('dist');
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: W, height: H }, reducedMotion: 'reduce', deviceScaleFactor: W < 600 ? 2 : 1, hasTouch: W < 600, colorScheme: arg('scheme', 'dark') as 'dark' | 'light' });
if (arg('theme')) await ctx.addInitScript(`try{localStorage.setItem('riftforge.theme',${JSON.stringify(JSON.stringify(arg('theme')))})}catch(e){}`);
await ctx.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
const page = await ctx.newPage();
const errors: string[] = [];
page.on('pageerror', e => errors.push(e.message));
page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`[${m.type()}] ${m.text()}`); });
await page.goto(srv.url);
await page.waitForSelector('[data-testid="play-bot"]');
await page.selectOption('[data-testid="bot-sims"]', sims);
await page.evaluate(() => { (globalThis as any).__riftforge_app_hook = true; });
await page.click('[data-testid="play-bot"]');
await page.waitForFunction(() => (globalThis as any).__riftforge?.session?.state?.pending, null, { timeout: 120_000 });
await page.evaluate(() => { const S = (globalThis as any).__riftforge.session; S.botDelay = 0; });

/** the human seat: the rules bot's move for every decision of seat 0, until the game ends */
async function playOut(maxMs: number, stopAtTurn = 99) {
  const t0 = Date.now();
  for (;;) {
    const st = await page.evaluate(async (stopAtTurn) => {
      const S = (globalThis as any).__riftforge.session;
      const g = S.state;
      if (g.winner !== null) return { done: true, turn: g.turn, n: S.actionsApplied };
      if (g.turn >= stopAtTurn && g.pending?.player === 0) return { done: true, turn: g.turn, n: S.actionsApplied, stopped: true };
      if (g.pending && g.pending.player === 0) { const a = S.suggest(); if (a) await S.act(a); }
      return { done: false, turn: g.turn, n: S.actionsApplied };
    }, stopAtTurn);
    if (st.done) return st;
    if (Date.now() - t0 > maxMs) throw new Error(`game did not end in ${maxMs} ms (turn ${st.turn}, ${st.n} actions)`);
    await page.waitForTimeout(40);
  }
}
const t0 = Date.now();
const end = await playOut(20 * 60_000);
const gameMs = Date.now() - t0;
await page.waitForSelector('[data-testid="gameover"] [data-testid="open-review"]');
await page.screenshot({ path: join(out, `${tag}-1-gameover.png`) });
await page.click('[data-testid="open-review"]');
await page.waitForSelector('[data-testid="review-graph"] svg', { timeout: 60_000 });
const tGraph = Date.now();
await page.waitForTimeout(300);
await page.screenshot({ path: join(out, `${tag}-2-review-start.png`) });
// the page stays usable while the numbers are computed: the panel scrolls and closes, the board is there
await page.waitForFunction(() => document.querySelector('[data-testid="review-status"]')?.getAttribute('data-status') !== 'running', null, { timeout: 15 * 60_000 });
const reviewMs = Date.now() - tGraph;
await page.waitForTimeout(200);
await page.screenshot({ path: join(out, `${tag}-3-review-done.png`) });
const info = await page.evaluate(() => {
  const app = (globalThis as any).__riftforge.app;
  const st = app.review.state;
  return { status: st.status, error: st.error ?? null, facts: st.facts, swings: st.timeline.swings.length, decisions: st.timeline.decisions.length, points: st.timeline.points.length,
    searched: st.timeline.decisions.filter((d: any) => d.search).length, policy: st.timeline.decisions.filter((d: any) => d.policy).length, text: app.panel ? app.panel.text() : '' };
});
writeFileSync(join(out, `${tag}-review.txt`), info.text);
// hover the graph
const box = await page.locator('[data-testid="review-graph"] svg').boundingBox();
if (box) { await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5); await page.waitForTimeout(100); await page.screenshot({ path: join(out, `${tag}-4-hover.png`) }); }
// the whole panel, in a tall window
await page.setViewportSize({ width: W, height: 4200 });
await page.waitForTimeout(400);
const panelBox = await page.locator('.review.panel').boundingBox();
await page.screenshot({ path: join(out, `${tag}-5-review-full.png`), clip: panelBox ? { x: 0, y: 0, width: W, height: Math.min(4200, Math.ceil(panelBox.y + panelBox.height + 24)) } : undefined });
await page.setViewportSize({ width: W, height: H });
// copy for Claude
await page.click('[data-testid="review-copy"]');
await page.waitForTimeout(300);
const clip = await page.evaluate(() => navigator.clipboard.readText().catch(() => '')).catch(() => '');
let replay: unknown = null;
if (arg('replay') === 'true') {
  // "Play it again from here" on the first swing
  const at = +(await page.locator('[data-testid="review-swing"] [data-testid="review-replay"]').first().getAttribute('data-at'))!;
  await page.locator('[data-testid="review-swing"] [data-testid="review-replay"]').first().click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="review"]') && (globalThis as any).__riftforge?.session?.gameRecord?.().resumed, null, { timeout: 60_000 });
  await page.waitForTimeout(1500);
  const r = await page.evaluate(() => { const S = (globalThis as any).__riftforge.session; const g = S.state; return { applied: S.actionsApplied, turn: g.turn, pending: g.pending?.player, resumed: S.gameRecord().resumed, estimates: S.estimates.length, winner: g.winner, log: g.log.length }; });
  await page.screenshot({ path: join(out, `${tag}-6-replay-position.png`) });
  // play two of my decisions and let the bot answer: the game goes on from there
  await page.evaluate(() => { (globalThis as any).__riftforge.session.botDelay = 0; });
  const fin = await playOut(20 * 60_000);
  await page.waitForSelector('[data-testid="gameover"] [data-testid="open-review"]');
  await page.click('[data-testid="open-review"]');
  await page.waitForSelector('[data-testid="review-graph"] svg', { timeout: 60_000 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(out, `${tag}-7-replay-review.png`) });
  const hasOrigin = await page.locator('[data-testid="review-origin"]').count();
  replay = { at, ...r, finished: fin, originButton: hasOrigin };
}
const timing = { tag, width: W, height: H, sims: +sims, game: end, gameMs, reviewMs, ...info, text: undefined, clipboardMatches: clip === info.text, clipboardLength: clip.length, replay, errors };
writeFileSync(join(out, `${tag}-timing.json`), JSON.stringify(timing, null, 1));
console.log(JSON.stringify({ ...timing, facts: info.facts ? { ...info.facts } : null }, null, 1));
await browser.close(); await srv.close();
