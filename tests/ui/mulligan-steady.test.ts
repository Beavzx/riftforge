// User 2026-11-30: "when selecting a card in mulligan its like the ui blinks and refreshes". A pick redraws the board; the
// redraw of the same decision must not replay the panel's fade-in or the earlier picks' badge pop.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, type Browser } from 'playwright';
import { serveDist } from '../fixtures/serve';

let browser: Browser; let srv: Awaited<ReturnType<typeof serveDist>>;
before(async () => { srv = await serveDist('dist'); browser = await chromium.launch(); });
after(async () => { await browser?.close(); await srv?.close(); });

test('mulligan picks: the prompt does not fade in again, earlier badges do not pop again', { timeout: 120000 }, async () => {
  const page = await (await browser.newContext({ viewport: { width: 1400, height: 860 } })).newPage();
  const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(srv.url); await page.waitForSelector('[data-testid="play-bot"]');
  await page.selectOption('[data-testid="bot-level"]', 'rules');
  await page.click('[data-testid="play-bot"]');
  for (let i = 0; i < 120; i++) {
    if (await page.$('[data-testid="prompt"][data-kind="mulligan"]')) break;
    const bf = await page.$('[data-testid="prompt"][data-kind="chooseBattlefield"] .card.opt'); if (bf) await bf.click().catch(() => {});   // pick a battlefield first
    await page.waitForTimeout(250);
  }
  const prompt = '[data-testid="prompt"][data-kind="mulligan"]';
  await page.waitForSelector(prompt);
  assert.notEqual(await page.$eval(prompt, e => getComputedStyle(e).animationName), 'none', 'the panel fades in when it first appears');
  const cards = page.locator(`${prompt} .p-cards .card.opt`);
  await cards.nth(0).click(); await page.waitForTimeout(100);
  assert.equal(await page.$eval(prompt, e => getComputedStyle(e).animationName), 'none', 'no fade-in on a redraw of the same decision');
  await cards.nth(1).click(); await page.waitForTimeout(100);
  const badges = await page.$$eval(`${prompt} .sel-badge`, els => els.map(e => ({ opt: e.parentElement?.dataset.opt, anim: getComputedStyle(e).animationName })));
  assert.equal(badges.length, 2);
  assert.equal(badges[0].anim, 'none', 'the first pick\'s badge does not pop again');
  assert.notEqual(badges[1].anim, 'none', 'the new pick\'s badge pops');
  assert.match(await page.textContent(`${prompt} [data-testid="confirm"]`) ?? '', /Recycle 2/);
  assert.deepEqual(errors, []);
});
