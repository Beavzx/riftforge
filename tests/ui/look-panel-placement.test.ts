// PLAYTESTER finding (2026-11-28): the non-blocking "Cards seen" panel (ui/seen.ts) opened at the top RIGHT, on top of
// the chain dock — after an opponent's reveal the chain card and its "Pass — let … resolve" button were hidden under
// it (online game: the player had to find the ✕ first). It must never overlap the chain dock.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { serveDist } from '../fixtures/serve';

const srv = await serveDist('dist');
const browser = await chromium.launch();
after(async () => { await browser.close(); await srv.close(); });

for (const [w, hgt] of [[1280, 800], [1440, 900]]) test(`Cards seen panel leaves the chain dock and Pass clickable (${w}x${hgt})`, { timeout: 60_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: w, height: hgt } });
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(srv.url + '#gallery-chainResponse');
  await page.waitForFunction(() => (globalThis as any).__riftforge?.board?.view?.pending?.kind === 'chainResponse');
  await page.waitForSelector('[data-testid="pass"]');
  // the opponent reveals cards in two looks (as Mechanical Bandit did): the panel shows both
  await page.evaluate(() => {
    const b = (globalThis as any).__riftforge.board; const v = structuredClone(b.view);
    const cards = Object.values(v.state.objects).filter((o: any) => o.cardId !== 'hidden').slice(0, 3).map((o: any) => ({ cardId: o.cardId, name: v.state.cards[o.cardId]?.name ?? 'Card', outcome: 'recycled' }));
    for (const n of [901, 902]) v.state.log.push({ turn: v.state.turn, player: 1 - v.you, text: 'revealed', look: { n, player: 1 - v.you, reveal: true, asked: false, none: false, source: 'Test', cards } });
    v.state.actionCount++; b.onView(v, []);
  });
  await page.waitForSelector('[data-testid="look-panel"]');
  // (a string, so the bundler's helpers don't leak into the page)
  const r = await page.evaluate(`(() => {
    const box = s => { const r = document.querySelector(s).getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; };
    const p = box('[data-testid="look-panel"]'), c = box('.chain-dock');
    const pass = document.querySelector('[data-testid="pass"]').getBoundingClientRect();
    const hit = document.elementFromPoint(pass.left + pass.width / 2, pass.top + pass.height / 2);
    return { overlap: Math.max(0, Math.min(p.r, c.r) - Math.max(p.l, c.l)) * Math.max(0, Math.min(p.b, c.b) - Math.max(p.t, c.t)), passHit: hit && hit.closest('[data-testid]') && hit.closest('[data-testid]').getAttribute('data-testid') };
  })()`) as { overlap: number; passHit: string };
  assert.equal(r.overlap, 0, 'the Cards seen panel overlaps the chain dock');
  assert.equal(r.passHit, 'pass', 'the chain Pass button is clickable');
  assert.deepEqual(errors, []);
  await page.close();
});
