// PLAYTESTER finding (2026-11-28, online at 1440x900): a full base (9 cards: units with attached gear, some exhausted)
// overflowed its zone — on the opponent's side (right-aligned) the first cards slid under the legend / champion slots with
// no clickable pixel left, so a "Give a unit +2 [S]" target was unreachable. A crowded base now overlaps its cards (as
// the rune row does) and right-aligns safely. Every card (and attached gear) must keep a clickable strip in its zone.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { serveDist } from '../fixtures/serve';

const srv = await serveDist('dist');
const browser = await chromium.launch();
after(async () => { await browser.close(); await srv.close(); });

for (const [w, hgt, n] of [[1280, 800, 9], [1440, 900, 9], [1280, 800, 12], [1440, 900, 7]]) {
  test(`base row: ${n} cards with gear, some exhausted, all clickable at ${w}x${hgt}`, { timeout: 60_000 }, async () => {
    const page = await browser.newPage({ viewport: { width: w, height: hgt }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(srv.url + '#gallery-mainAction');
    await page.waitForFunction(() => (globalThis as any).__riftforge?.board?.view?.pending);
    const r = await page.evaluate(`(() => {
      const b = window.__riftforge.board; const v = structuredClone(b.view);
      const unit = Object.values(v.state.objects).find(o => o.zone === 'base' && v.state.cards[o.cardId]?.type === 'Unit') || Object.values(v.state.objects).find(o => v.state.cards[o.cardId]?.type === 'Unit');
      for (const p of v.state.players) {
        for (const id of p.base) delete v.state.objects[id];
        p.base = [];
        for (let i = 0; i < ${n}; i++) {
          const id = 'b' + p.id + 'u' + i; v.state.objects[id] = { ...unit, id, zone: 'base', owner: p.id, controller: p.id, exhausted: i % 3 === 1, attachedTo: undefined, battlefieldIndex: undefined }; p.base.push(id);
          if (i % 3 === 0) { const g = 'b' + p.id + 'g' + i; v.state.objects[g] = { ...unit, id: g, zone: 'base', owner: p.id, controller: p.id, exhausted: false, attachedTo: id, battlefieldIndex: undefined }; p.base.push(g); }
        }
      }
      v.pending = null; v.legal = []; v.state.actionCount++; b.onView(v, []);
      return new Promise(res => setTimeout(() => {
        const out = [];
        for (const p of v.state.players) {
          const z = document.querySelector('[data-zone="base-' + p.id + '"]').getBoundingClientRect();
          for (const id of p.base) { const e = document.querySelector('.table [data-obj="' + id + '"]'); if (!e) { out.push(id + ':missing'); continue; } const r = e.getBoundingClientRect(); let vis = 0;
            for (let x = Math.max(r.left, z.left) + 1; x < Math.min(r.right, z.right); x += 2) for (let y = r.top + 4; y < r.bottom; y += 8) { const hit = document.elementFromPoint(x, y); if (hit && e.contains(hit)) { vis += 2; break; } }
            if (vis < 10) out.push(id + ':' + vis + 'px'); }
        }
        res(out);
      }, 300));
    })()`) as string[];
    assert.deepEqual(r, [], 'cards without a clickable strip of 10 px in their base');
    assert.deepEqual(errors, []);
    await page.close();
  });
}
