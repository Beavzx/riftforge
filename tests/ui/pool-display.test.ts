// Bug 2026-11-28 (user): "not floating any energy" after Iron Revenant's (Mordekaiser legend) [Add] [A] — the engine had it
// (in poolRestricted: "only to play units or gear"), but the Floating panel only counted the unrestricted pool.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { serveDist } from '../fixtures/serve';

const srv = await serveDist('dist');
const browser = await chromium.launch();
after(async () => { await browser.close(); await srv.close(); });

test('Floating panel shows unrestricted and restricted (units/gear only) Energy and Power', { timeout: 120_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(srv.url + '#gallery-mainAction');
  await page.waitForFunction(() => (globalThis as any).__riftforge?.board?.view);
  await page.evaluate(() => {
    const b = (globalThis as any).__riftforge.board; const v = structuredClone(b.view);
    v.state.actionCount += 1;
    v.state.players[v.you].pool = { energy: 2, power: {} };
    v.state.players[v.you].poolRestricted = [{ kind: 'power', domain: 'any', amount: 1, only: 'unitOrGear', source: null }];
    b.onView(v, []);
  });
  const me = await page.evaluate(() => (globalThis as any).__riftforge.board.view.you);
  const pool = page.locator(`[data-testid="pool-${me}"]`);
  await pool.waitFor();
  const t = await pool.innerText();
  assert.match(t, /Energy\s*2/);
  assert.match(t, /Power\s*1/);
  assert.match(t, /units\/gear only/);
  await page.close();
});
