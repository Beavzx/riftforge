// LOOK-FIX: the chooser of a "look at the top N … choose a qualifying one" card shows every looked-at card in deck order
// (the qualifying one selectable, the others dimmed with their reason on hover), and a look with nothing to choose pops
// up a non-blocking summary panel. Views come from the real engine (Trifarian Captain), injected into a board.
// Run: node --import tsx --test --test-concurrency=1 tests/ui/look-seen.test.ts   (slow: bundles + Chromium)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { chromium, type Browser } from 'playwright';
import { serveDist } from '../fixtures/serve';
import { game, mana, stack, play } from '../cards/B7/_util.ts';
import { getView } from '../../src/engine/game.ts';
import type { PlayerView } from '../../src/engine/types.ts';

let browser: Browser; let srv: Awaited<ReturnType<typeof serveDist>>;
before(async () => {
  execSync('npx tsx tools/bundle.ts', { stdio: 'inherit' });
  srv = await serveDist('dist');
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await srv?.close(); });

function captainViews(): { choose: PlayerView; none: PlayerView; gem: string } {
  let g = game(); mana(g, 0, 2, 'Order');
  const [, gem] = stack(g, 0, 't-u4', 'sfd-007-221', 'ogn-083-298', 'ogn-114-298');
  g = play(g, 0, 'rad-129-167', { dest: 'base' }).g;
  const choose = getView(g, 0);
  let h = game(); mana(h, 0, 2, 'Order');
  stack(h, 0, 't-u4', 't-u5', 'ogn-083-298', 'ogn-114-298');
  h = play(h, 0, 'rad-129-167', { dest: 'base' }).g;
  return { choose: JSON.parse(JSON.stringify(choose)), none: JSON.parse(JSON.stringify(getView(h, 0))), gem };
}

test('look chooser: 4 looked-at cards in deck order, 3 dimmed with reasons, the qualifying one selectable; nothing-qualifies panel', { timeout: 240_000 }, async () => {
  const { choose, none, gem } = captainViews();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(srv.url + '#gallery-chooseCards');
  await page.waitForFunction(() => (globalThis as any).__riftforge?.board?.view);
  await page.evaluate(v => { const b = (globalThis as any).__riftforge.board; b.onView(v, []); }, choose as unknown as Record<string, unknown>);

  const prompt = page.locator('[data-testid="prompt"][data-kind="chooseCards"]');
  await prompt.waitFor();
  assert.match(await prompt.locator('.p-title').innerText(), /Choose a unit or gear costing ≤ 3 Energy and ≤ 1 Power to draw — 1 of 4 qualifies/);
  const cards = prompt.locator('[data-testid="seen-cards"] > *');
  assert.equal(await cards.count(), 4, 'all 4 looked-at cards are shown');
  assert.deepEqual(await cards.evaluateAll(els => els.map(e => (e as HTMLElement).dataset.seen)), ['dimmed', 'selectable', 'dimmed', 'dimmed']);
  const dimmed = prompt.locator('[data-seen="dimmed"]');
  assert.equal(await dimmed.count(), 3);
  assert.match((await dimmed.first().getAttribute('title'))!, /Energy cost 4 > 3/);
  assert.match((await dimmed.nth(1).getAttribute('title'))!, /Consult the Past: A spell, not a unit or gear/);
  assert.ok(Number(await dimmed.first().evaluate(e => getComputedStyle(e).opacity)) < 0.5, 'dimmed');
  assert.equal(await dimmed.first().getAttribute('aria-disabled'), 'true');
  if (process.env.LOOK_SHOT) await page.screenshot({ path: process.env.LOOK_SHOT });

  // clicking a dimmed card does nothing; the qualifying one is picked and confirmed
  await dimmed.first().click();
  assert.equal(await prompt.locator('[data-testid="confirm-none"]').count(), 1, 'still nothing selected');
  await prompt.locator('[data-seen="selectable"]').click();
  await prompt.locator('[data-testid="confirm"]').click();
  const last = await page.evaluate(() => (globalThis as any).__galleryLast);
  assert.deepEqual(last, { type: 'choose', player: 0, optionIds: [gem] });

  // a look where nothing qualified: no prompt, but a non-blocking panel with the 4 cards
  await page.evaluate(v => { const b = (globalThis as any).__riftforge.board; b.onView(v, []); }, none as unknown as Record<string, unknown>);
  const panel = page.locator('[data-testid="look-panel"]');
  await panel.waitFor();
  assert.match(await panel.innerText(), /You looked at \(Trifarian Captain\) — none could be chosen/);
  assert.equal(await panel.locator('[data-testid="look-card"]').count(), 4);
  assert.deepEqual(await panel.locator('[data-testid="look-card"]').evaluateAll(els => els.map(e => (e as HTMLElement).dataset.outcome)), ['recycled', 'recycled', 'recycled', 'recycled']);
  assert.equal(await page.locator('[data-testid="prompt"][data-kind="chooseCards"]').count(), 0, 'no blocking prompt');
  if (process.env.LOOK_SHOT) await page.screenshot({ path: process.env.LOOK_SHOT.replace(/\.png$/, '-panel.png') });
  await panel.locator('[data-testid="look-panel-close"]').click();
  assert.equal(await panel.count(), 0);
  // the same view again: the summary is shown once
  await page.evaluate(v => { const b = (globalThis as any).__riftforge.board; b.onView(v, []); }, none as unknown as Record<string, unknown>);
  await page.waitForTimeout(200);
  assert.equal(await page.locator('[data-testid="look-panel"]').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});
