// SITE-REVIEW (playwright, the built page with the real AI worker and network): after a game against the Hard bot the
// game-over panel offers "Review this game". The panel draws the graph from the bot's own estimates, lists the largest
// swings with your decisions and the net's numbers for them, shows what the engine proved, and its numbers arrive
// from the worker while the page stays responsive. "Copy for Claude" gives a text with no player name. "Play it again
// from here" starts a game in the reviewed position; that game is not uploaded to the game log database, and its own
// review links back to the first game's. With no usable Worker the review still comes (computed after the game).
// Needs dist/ (npm run bundle). Run: node --import tsx --test --test-concurrency=1 tests/ui/review-panel.test.ts
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, type Browser, type Page } from 'playwright';
import { serveDist } from '../fixtures/serve';

let browser: Browser; let srv: Awaited<ReturnType<typeof serveDist>>;
before(async () => { srv = await serveDist('dist'); browser = await chromium.launch(); });
after(async () => { await browser?.close(); await srv?.close(); });

const NAME = 'Zyxwv Qrstu';
const INIT = `try{localStorage.setItem('riftforge.name',${JSON.stringify(JSON.stringify(NAME))})}catch(e){}`
  + `window.__dbw=[];window.claude={use:async n=>{if(n==='db')return{doc:p=>({set:async d=>{window.__dbw.push({path:p,status:d.status,actions:d.record&&d.record.actions.length,resumed:!!(d.record&&d.record.resumed)})}})};return null}};`;

async function open(init = INIT, size = { width: 1280, height: 800 }): Promise<{ page: Page; errors: string[] }> {
  const ctx = await browser.newContext({ viewport: size, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(init);
  await page.goto(srv.url);
  await page.waitForSelector('[data-testid="play-bot"]');
  return { page, errors };
}

/** Your seat plays the rules bot's move until the bot has made `n` estimates of its own (or the game ends), then concedes. */
async function shortGame(page: Page, n: number) {
  await page.waitForFunction(() => (globalThis as any).__riftforge?.session?.state?.pending, null, { timeout: 120_000 });
  await page.evaluate(() => { (globalThis as any).__riftforge.session.botDelay = 0; });
  const t0 = Date.now();
  for (;;) {
    const st = await page.evaluate(async () => {
      const S = (globalThis as any).__riftforge.session; const g = S.state;
      if (g.winner === null && g.pending?.player === 0) { const a = S.suggest(); if (a) await S.act(a); }
      return { est: S.estimates.length, base: (S.gameRecord().resumed ? S.estimates.filter((e: any) => e.at >= S.gameRecord().resumed.at).length : S.estimates.length), winner: S.state.winner, turn: S.state.turn };
    });
    if (st.winner !== null) return st;
    if (st.base >= n && st.turn >= 2) break;
    assert.ok(Date.now() - t0 < 300_000, `the bot made ${st.base} estimates in 300 s`);
    await page.waitForTimeout(40);
  }
  await page.evaluate(() => (globalThis as any).__riftforge.session.act({ type: 'concede', player: 0 }));
  await page.waitForFunction(() => (globalThis as any).__riftforge.session.state.winner !== null);
  return page.evaluate(() => { const S = (globalThis as any).__riftforge.session; return { est: S.estimates.length, base: 0, winner: S.state.winner, turn: S.state.turn }; });
}
const reviewOf = (page: Page) => page.evaluate(() => {
  const st = (globalThis as any).__riftforge.app.review?.state;
  return st ? { status: st.status as string, error: (st.error ?? null) as string | null, points: st.timeline?.points.length ?? 0, swings: st.timeline?.swings.length ?? 0,
    policy: st.timeline ? st.timeline.decisions.filter((d: any) => d.policy).length : 0, searched: st.timeline ? st.timeline.decisions.filter((d: any) => d.search).length : 0,
    inSwings: st.timeline ? st.timeline.swings.flatMap((i: number) => st.timeline.segments[i].decisions).length : 0, facts: st.facts ? { n: st.facts.facts.length, ms: st.facts.ms as number } : null,
    resumedAt: st.timeline?.resumedAt ?? null } : null;
});

test('the review after a Hard game: graph, swings, numbers from the worker, copy, play again', { timeout: 900_000 }, async () => {
  const { page, errors } = await open();
  await page.selectOption('[data-testid="bot-sims"]', '16');
  await page.click('[data-testid="play-bot"]');
  const g = await shortGame(page, 14);
  assert.ok(g.est >= 2, `the bot made ${g.est} estimates`);
  await page.waitForSelector('[data-testid="gameover"] [data-testid="open-review"]');
  await page.click('[data-testid="open-review"]');
  await page.waitForSelector('[data-testid="review-graph"] svg path.rv-line', { timeout: 60_000 });
  // the page answers at once while the worker computes the numbers
  const lags: number[] = [];
  for (let k = 0; k < 20; k++) {
    lags.push(await page.evaluate(() => new Promise<number>(r => { const t = performance.now(); setTimeout(() => r(performance.now() - t), 0); })));
    if ((await reviewOf(page))!.status !== 'running') break;
    await page.waitForTimeout(250);
  }
  await page.waitForFunction(() => (globalThis as any).__riftforge.app.review.state.status !== 'running', null, { timeout: 600_000 });
  const r = (await reviewOf(page))!;
  console.log(`review: ${JSON.stringify(r)}; main-thread lag while it ran: max ${Math.max(...lags).toFixed(0)} ms over ${lags.length} samples`);
  assert.equal(r.status, 'done', r.error ?? '');
  assert.equal(r.error, null);
  assert.equal(r.points, g.est + 1, 'one point for each estimate, and the result');
  assert.ok(r.swings >= 1 && r.swings <= 3);
  assert.equal(r.policy, r.inSwings, 'a policy number for every decision of yours in a listed swing');
  assert.ok(r.searched >= 1, 'the search from your seat ran');
  assert.ok(r.facts !== null, 'the proofs ran');
  assert.ok(Math.max(...lags) < 250, `the page stayed responsive (max lag ${Math.max(...lags).toFixed(0)} ms)`);
  assert.equal(await page.locator('[data-testid="review-swing"]').count(), r.swings);
  assert.equal(await page.locator('[data-testid="review-swing"] [data-testid="review-decision"]').count(), r.inSwings);
  assert.match(await page.locator('[data-testid="review-swing"]').first().innerText(), /your chance by the bot's estimate went from \d+% to/);
  assert.match(await page.locator('[data-testid="review-decision"]').first().innerText(), /The net's policy/);
  assert.equal(await page.locator('[data-testid="review-graph"] .rv-badge').count(), r.swings);
  // the graph's hover readout
  const box = (await page.locator('[data-testid="review-graph"] svg').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  assert.match(await page.locator('.rv-tip').innerText(), /\d+% for you|won/);
  // the text for Claude: the review, the seat's log, and no name
  const text = await page.evaluate(() => (globalThis as any).__riftforge.app.panel.text() as string);
  assert.match(text, /^RIFTFORGE GAME REVIEW/);
  assert.match(text, /LARGEST SWINGS[\s\S]*PROVEN BY THE ENGINE[\s\S]*GAME LOG/);
  assert.ok(!text.includes(NAME) && !text.includes('Zyxwv') && !text.includes('Forge Bot'), 'no player name in the export');
  assert.equal(await page.evaluate(() => (globalThis as any).__riftforge.session.state.players[0].name), NAME, '(the board does show it)');
  const uploads1 = await page.evaluate(() => (window as any).__dbw.length);
  assert.equal(uploads1, 1, 'the game itself was logged, as before');
  // no horizontal overflow on a phone
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  const fit = await page.evaluate(() => { const p = document.querySelector('.review.panel')!; const s = document.querySelector('[data-testid="review-graph"] svg')!; return { over: p.scrollWidth - p.clientWidth, svg: s.getBoundingClientRect().width, vw: innerWidth }; });
  assert.ok(fit.over <= 1 && fit.svg <= fit.vw, JSON.stringify(fit));
  await page.setViewportSize({ width: 1280, height: 800 });

  // play it again from the first listed swing
  const at = Number(await page.locator('[data-testid="review-swing"] [data-testid="review-replay"]').first().getAttribute('data-at'));
  const first = await page.evaluate(() => { const S = (globalThis as any).__riftforge.session; return { actions: S.gameRecord().actions.length, seed: S.gameRecord().setup.seed }; });
  await page.locator('[data-testid="review-swing"] [data-testid="review-replay"]').first().click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="review"]') && !!(globalThis as any).__riftforge?.session?.gameRecord?.().resumed, null, { timeout: 60_000 });
  const pos = await page.evaluate(() => { const S = (globalThis as any).__riftforge.session; const rec = S.gameRecord(); return { resumed: rec.resumed, n: rec.actions.length, seed: rec.setup.seed, pending: S.state.pending?.player, winner: S.state.winner, over: !!document.querySelector('[data-testid="gameover"]') }; });
  assert.deepEqual(pos.resumed, { at });
  assert.ok(pos.n >= at && at < first.actions);
  assert.equal(pos.seed, first.seed, 'the same deal');
  assert.equal(pos.winner, null); assert.equal(pos.over, false);
  // the first game's review is one menu entry away
  await page.click('.hud .menu-btn');
  assert.equal(await page.locator('.popover button', { hasText: 'Review of the first game' }).count(), 1);
  await page.keyboard.press('Escape'); await page.mouse.click(5, 5);
  // the bot answers in the new game from its own view; then the game ends and gets its own review
  const g2 = await shortGame(page, 3);
  assert.notEqual(g2.winner, null);
  await page.waitForSelector('[data-testid="gameover"] [data-testid="open-review"]');
  await page.click('[data-testid="open-review"]');
  await page.waitForSelector('[data-testid="review-graph"] svg, [data-testid="review-wait"]', { timeout: 60_000 });
  await page.waitForFunction(() => !!(globalThis as any).__riftforge.app.review.state.timeline, null, { timeout: 60_000 });
  assert.equal((await reviewOf(page))!.resumedAt, at);
  assert.equal(await page.locator('[data-testid="review-origin"]').count(), 1, 'a way back to the first game\'s review');
  assert.equal(await page.evaluate(() => (window as any).__dbw.length), uploads1, 'a game started from a reviewed position is not logged');
  await page.click('[data-testid="review-close"]');
  assert.equal(await page.locator('[data-testid="review"]').count(), 0);
  assert.deepEqual(errors, []);
  await page.context().close();
});

test('with no usable Worker the review is computed on the page after the game', { timeout: 600_000 }, async () => {
  const { page, errors } = await open(INIT + 'window.Worker = function () { throw new Error("Workers blocked"); };');
  await page.selectOption('[data-testid="bot-sims"]', '16');
  await page.click('[data-testid="play-bot"]');
  const g = await shortGame(page, 5);
  await page.waitForSelector('[data-testid="gameover"] [data-testid="open-review"]');
  await page.evaluate(() => { (globalThis as any).__riftforge.app.reviewOpts = {}; });
  await page.click('[data-testid="open-review"]');
  await page.waitForFunction(() => { const s = (globalThis as any).__riftforge.app.review?.state; return s && s.status !== 'running'; }, null, { timeout: 480_000 });
  const r = (await reviewOf(page))!;
  console.log(`review without a worker: ${JSON.stringify(r)}`);
  assert.equal(r.status, 'done', r.error ?? '');
  assert.equal(r.points, g.est + 1);
  assert.equal(r.policy, r.inSwings);
  assert.ok(await page.locator('[data-testid="review-graph"] svg path.rv-line').count() === 1);
  assert.deepEqual(errors, []);
  await page.context().close();
});

test('a hotseat game has no review button', { timeout: 120_000 }, async () => {
  const { page, errors } = await open();
  await page.click('[data-testid="play-hotseat"]');
  await page.waitForFunction(() => (globalThis as any).__riftforge?.session?.state?.pending, null, { timeout: 60_000 });
  await page.evaluate(() => (globalThis as any).__riftforge.session.act({ type: 'concede', player: 0 }));
  await page.waitForSelector('[data-testid="gameover"]');
  assert.equal(await page.locator('[data-testid="open-review"]').count(), 0);
  assert.deepEqual(errors, []);
  await page.context().close();
});
