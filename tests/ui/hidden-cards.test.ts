// user 2026-11-30: "make hidden card more intuitive when played … very clunky … easy for the player to misclick",
// and "fix how tiny cards get … with the select all button"
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium, type Page } from 'playwright';
import { serveDist } from '../fixtures/serve';
const srv = await serveDist('dist'); const browser = await chromium.launch();
after(async () => { await browser.close(); await srv.close(); });
const view = (n: string) => readFileSync(new URL(`../fixtures/views/${n}.json`, import.meta.url), 'utf8');
async function load(n: string): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1800, height: 900 }, reducedMotion: 'reduce' });
  await page.goto(srv.url + '#gallery-mainAction');
  await page.waitForFunction(() => (globalThis as any).__riftforge?.board?.view?.pending);
  await page.evaluate(`window.__riftforge.board.onView(${view(n)}, [])`);
  await page.waitForTimeout(300); return page;
}

test('clicking a Hidden card in hand: grouped menu with costs, no zoom covering it', { timeout: 60000 }, async () => {
  const p = await load('hide-hand');
  const card = p.locator('.g-main .hand .card[data-obj]').first();
  await card.hover(); await card.click();
  const pop = p.locator('.popover.rich');
  await pop.waitFor();
  const txt = await pop.innerText();
  assert.match(txt, /Play now — 2 Energy/); assert.match(txt, /Hide face down — 1 Power/);
  assert.ok(await pop.locator('[data-testid="play-to-base"]').count());
  assert.ok(await pop.locator('[data-testid="hide-at-0"]').count());
  assert.equal(await p.locator('.hand-zoom, .preview').count(), 0, 'no zoom/preview over the menu');
  await p.locator('[data-testid="pop-cancel"]').click();
  assert.equal(await p.locator('.popover').count(), 0);
  await p.close();
});

test('face-down card shows "Next turn" the turn it was hidden; the units keep full size with Select all', { timeout: 60000 }, async () => {
  const p = await load('hide-sameturn');
  assert.equal(await p.locator('[data-testid="hidden-wait"]').count(), 1);
  assert.equal(await p.locator('.bf > .sel-all').count(), 1, 'Select all sits on the battlefield corner');
  const unitH = await p.$$eval('.bf[data-bf="0"] .bf-units.me .card', els => els.map(e => e.getBoundingClientRect().height));
  const rowH = await p.$eval('.bf[data-bf="0"] .bf-units.me', e => e.getBoundingClientRect().height);
  assert.ok(unitH.every(h => h >= rowH * 0.8), `units ${unitH} fill the row ${rowH}`);
  await p.close();
});

test('next turn: "▶ Free" badge and a single "Play from hiding — free" choice', { timeout: 60000 }, async () => {
  const p = await load('hide-nextturn');
  assert.equal(await p.locator('[data-testid="hidden-ready"]').count(), 1);
  const fd = p.locator('.bf-fd .card').first(); await fd.hover(); await fd.click();
  const btn = p.locator('[data-testid="play-from-hiding"]'); await btn.waitFor();
  assert.match(await btn.innerText(), /Play from hiding — free/);
  assert.equal(await p.locator('.preview').count(), 0);
  await p.close();
});
