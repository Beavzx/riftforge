// PLAYTESTER finding (2026-11-28, game g202-48): with a crowded hand (9 cards at 1280x800) the player clicked the visible
// strip of "Ava Achiever" to discard it and the engine got "Heroic Charge", the card next to it. Hovering a hand card
// un-rotates and lifts it (styles.css `.hand .card:hover { transform: translateY(…) rotate(0deg) }`), which moves its hit
// area off the pointer, so the neighbour ends up under the pointer and takes the click. A card's visible strip must still
// be that card once the pointer is on it. (todo until the hover effect stops moving the hit area — layout, not fixed here)
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { serveDist } from '../fixtures/serve';

const srv = await serveDist('dist');
const browser = await chromium.launch();
after(async () => { await browser.close(); await srv.close(); });

test('crowded hand: hovering a card\'s visible strip keeps that card under the pointer', { timeout: 60_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  await page.goto(srv.url + '#gallery-mainAction');
  await page.waitForFunction(() => (globalThis as any).__riftforge?.board?.view?.pending);
  // 10 cards in hand
  await page.evaluate(`(() => { const b = window.__riftforge.board; const v = structuredClone(b.view); const me = v.state.players[v.you];
    const src = me.hand.map(id => v.state.objects[id]); let i = 0;
    while (me.hand.length < 10) { const o = src[i++ % src.length]; const id = 'hx' + i; v.state.objects[id] = { ...o, id }; me.hand.push(id); }
    v.state.actionCount++; b.onView(v, []); })()`);
  await page.waitForTimeout(300);
  // the visible strip of each card: a point where it is the topmost element before hovering
  const pts = await page.evaluate(`[...document.querySelectorAll('.g-main .hand .card[data-obj]')].map(e => { const r = e.getBoundingClientRect();
    for (const fy of [0.5, 0.2, 0.8]) for (const fx of [0.25, 0.15, 0.35, 0.5]) { const x = Math.round(r.left + r.width * fx), y = Math.round(r.top + r.height * fy); if (y > innerHeight - 2) continue;
      const h = document.elementFromPoint(x, y); if (h && e.contains(h)) return { id: e.dataset.obj, x, y }; } return null; }).filter(Boolean)`) as { id: string; x: number; y: number }[];
  const moved: string[] = [];
  for (const p of pts) {
    await page.mouse.move(1, 1); await page.waitForTimeout(40);
    await page.mouse.move(p.x, p.y); await page.waitForTimeout(150);
    const under = await page.evaluate(`document.elementFromPoint(${p.x}, ${p.y})?.closest('[data-obj]')?.dataset.obj`);
    if (under !== p.id) moved.push(`${p.id} -> ${under}`);
  }
  assert.deepEqual(moved, [], 'hovering a card moved another card under the pointer');
  await page.close();
});
