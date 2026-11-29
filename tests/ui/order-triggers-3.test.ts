// PLAYTESTER finding (2026-11-28): ordering 3+ simultaneous triggers stalled after the first pick. The board queues the
// rest of the order and feeds it into the engine's next "(k of n)" steps from onView — but a LocalSession emits that
// next view synchronously from inside the previous pick's act(), while the board is still busy, and Board.act() drops
// calls made while busy. Only the first pick reached the engine; the order panel came back for "(2 of 3)".
// Here the gallery session behaves like LocalSession: act() emits the next step's view before it returns.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { serveDist } from '../fixtures/serve';

const srv = await serveDist('dist');
const browser = await chromium.launch();
after(async () => { await browser.close(); await srv.close(); });

test('order 3 triggers: every queued pick reaches the engine when the session emits from inside act()', { timeout: 60_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(srv.url + '#gallery-orderTriggers');
  await page.waitForFunction(() => (globalThis as any).__riftforge?.board?.view?.pending?.kind === 'orderTriggers');
  await page.evaluate(() => {
    const b = (globalThis as any).__riftforge.board; const sent: string[] = [];
    (globalThis as any).__sent = sent;
    if (!(b.view.pending.options.length === 3 && /\(1 of 3\)/.test(b.view.pending.prompt))) throw new Error('gallery orderTriggers changed: expected 3 options "(1 of 3)"');
    b.session.act = async (a: any) => {
      sent.push(a.optionIds[0]);
      const v = structuredClone(b.view); v.state.actionCount += 1;
      const left = v.pending.options.filter((o: any) => !sent.includes(o.id));
      if (left.length <= 1) { v.pending = null; v.legal = []; }      // the engine places the last one itself
      else { v.pending = { ...v.pending, prompt: v.pending.prompt.replace(/\(\d+ of/, `(${sent.length + 1} of`), options: left }; v.legal = left.map((o: any) => ({ type: 'choose', player: 0, optionIds: [o.id] })); }
      b.onView(v, []);                                                    // synchronous, like LocalSession.apply → emit
      return null;
    };
  });
  const prompt = page.locator('[data-testid="prompt"][data-kind="orderTriggers"]');
  // resolution order t1, t0, t2 (1 happens first) → chain order picks t2, then t0 (t1 is implied last)
  for (const id of ['t1', 't0', 't2']) await prompt.locator(`[data-testid="opt-${id}"]`).click();
  await prompt.locator('[data-testid="confirm"]').click();
  await page.waitForFunction(() => (globalThis as any).__sent.length >= 2, null, { timeout: 5000 }).catch(() => {});
  assert.deepEqual(await page.evaluate(() => (globalThis as any).__sent), ['t2', 't0']);
  assert.equal(await page.evaluate(() => (globalThis as any).__riftforge.board.orderQueue), null, 'nothing left queued');
  assert.deepEqual(errors, []);
  await page.close();
});
