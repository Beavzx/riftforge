// PLAYTESTER finding (2026-11-28, after the first hand-hover fix): in a real online game (9 cards in hand, 1280x800) the
// player clicked "Hold 'Em" and the engine played "Rampage", the card next to it — hovering a card's visible strip still
// let the neighbour take the pointer. tests/ui/hand-hover-target.test.ts (gallery copies) passes; this test uses the real
// view (tests/fixtures/pt-crowded-hand-view.json, rebuilt by the playtester's replay of game g404-5).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { serveDist } from '../fixtures/serve';

const VIEW = readFileSync(new URL('../fixtures/pt-crowded-hand-view.json', import.meta.url), 'utf8');
const srv = await serveDist('dist');
const browser = await chromium.launch();
after(async () => { await browser.close(); await srv.close(); });

for (const [w, hgt] of [[1280, 800], [1440, 900]]) test(`real crowded hand (${w}x${hgt}): the card under a visible strip stays under the pointer on hover`, { timeout: 60_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: w, height: hgt }, reducedMotion: 'reduce' });
  await page.goto(srv.url + '#gallery-mainAction');
  await page.waitForFunction(() => (globalThis as any).__riftforge?.board?.view?.pending);
  await page.evaluate(`window.__riftforge.board.onView(${VIEW}, [])`);
  await page.waitForTimeout(1500);
  const pts = await page.evaluate(`new Promise(res => requestAnimationFrame(() => res([...document.querySelectorAll('.g-main .hand .card[data-obj]')].map(e => { const r = e.getBoundingClientRect();
    for (const fy of [0.5, 0.2, 0.12, 0.8, 0.35, 0.65]) for (const fx of [0.5, 0.25, 0.15, 0.75, 0.85, 0.35, 0.65]) { const x = Math.round(r.left + r.width * fx), y = Math.round(r.top + r.height * fy); if (y > innerHeight - 2 || x < 1) continue;
      const h = document.elementFromPoint(x, y); if (h && e.contains(h)) return { id: e.dataset.obj, x, y }; } return null; }).filter(Boolean))))`) as { id: string; x: number; y: number }[];
  const moved: string[] = [];
  for (const p of pts) {
    await page.mouse.move(1, 1); await page.waitForTimeout(40);
    await page.mouse.move(p.x, p.y); await page.waitForTimeout(150);
    const under = await page.evaluate(`document.elementFromPoint(${p.x}, ${p.y})?.closest('[data-obj]')?.dataset.obj`);
    if (under !== p.id) moved.push(`${p.id} at ${p.x},${p.y} -> ${under}`);
  }
  assert.deepEqual(moved, [], 'hovering a card moved another card under the pointer');
  await page.close();
});
