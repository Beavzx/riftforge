// Bug 2026-11-28 (user screenshot): ordering 2 triggers (Void Burrower + The Candlelit Sanctum) got stuck at "Confirm
// order" with "choose between 1 and 1 options": the panel sent the whole order, but the engine asks one pick per
// decision ("(1 of n)", min = max = 1). The panel now sends the first pick and feeds the rest into the next steps.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { serveDist } from '../fixtures/serve';

const srv = await serveDist('dist');
const browser = await chromium.launch();
after(async () => { await browser.close(); await srv.close(); });

test('order triggers: whole order set at once is fed to the engine one pick per step', { timeout: 120_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(srv.url + '#gallery-orderTriggers');
  await page.waitForFunction(() => (globalThis as any).__riftforge?.board?.view?.pending?.kind === 'orderTriggers');
  const prompt = page.locator('[data-testid="prompt"][data-kind="orderTriggers"]');
  await prompt.waitFor();
  // the player clicks the RESOLUTION order (1 happens first): t1, t0, t2 → the engine's chain order is t2, t0, t1
  // (its first pick goes on the chain first and resolves last)
  assert.match(await prompt.locator('.p-title').innerText(), /1 happens first/);
  for (const id of ['t1', 't0', 't2']) await prompt.locator(`[data-testid="opt-${id}"]`).click();
  await prompt.locator('[data-testid="confirm"]').click();
  assert.deepEqual(await page.evaluate(() => (globalThis as any).__galleryLast), { type: 'choose', player: 0, optionIds: ['t2'] }, 'first step: the trigger to resolve LAST goes on the chain first');
  // the engine's next step: "(2 of 3)" with the two remaining triggers → the queued pick is sent automatically
  await page.evaluate(() => {
    const b = (globalThis as any).__riftforge.board; const v = structuredClone(b.view);
    v.state.actionCount += 1;
    v.pending = { ...v.pending, prompt: v.pending.prompt.replace('(1 of 3)', '(2 of 3)'), options: v.pending.options.filter((o: any) => o.id !== 't2') };
    v.legal = [{ type: 'choose', player: 0, optionIds: ['t0'] }, { type: 'choose', player: 0, optionIds: ['t1'] }];
    b.onView(v, []);
  });
  await page.waitForFunction(() => (globalThis as any).__galleryLast?.optionIds?.[0] === 't0', null, { timeout: 5000 });
  assert.deepEqual(errors, []);
  await page.close();
});
