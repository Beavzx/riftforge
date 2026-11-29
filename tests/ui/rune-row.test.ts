// PLAYTESTER finding (2026-11-28): with many channelled runes, most of them exhausted (turned 90°, 1.4x wider), the rune
// row overflowed its zone — the overlap was computed for upright runes — so runes were clipped at the zone's edge or
// completely covered by their neighbours: their exhaust / recycle / payment clicks were unreachable. Every rune must keep
// a clickable strip inside the zone.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { serveDist } from '../fixtures/serve';

const srv = await serveDist('dist');
const browser = await chromium.launch();
after(async () => { await browser.close(); await srv.close(); });

for (const [w, hgt, n, exhaustedEvery] of [[1280, 800, 12, 1], [1440, 900, 12, 1], [1280, 800, 10, 2], [1280, 800, 8, 1]]) {
  test(`rune row: ${n} runes (${exhaustedEvery === 1 ? 'all' : 'half'} exhausted) all clickable at ${w}x${hgt}`, { timeout: 60_000 }, async () => {
    const page = await browser.newPage({ viewport: { width: w, height: hgt }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(srv.url + '#gallery-mainAction');
    await page.waitForFunction(() => (globalThis as any).__riftforge?.board?.view?.pending);
    // (strings: the bundler's helpers must not leak into the page)
    const r = await page.evaluate(`(() => {
      const b = window.__riftforge.board; const v = structuredClone(b.view); const me = v.state.players[v.you];
      const a = v.state.objects[me.runesInPlay[0]]; const c = Object.values(v.state.objects).find(o => o.zone === 'runePool' && o.cardId !== a.cardId) || a;
      me.runesInPlay = [];
      for (let i = 0; i < ${n}; i++) { const id = 'rx' + i; v.state.objects[id] = { ...(i % 2 ? c : a), id, exhausted: i % ${exhaustedEvery} === 0 }; me.runesInPlay.push(id); }
      v.state.actionCount++; b.onView(v, []);
      return new Promise(res => setTimeout(() => {
        const z = document.querySelector('.mat.me .runes-zone').getBoundingClientRect();
        res(me.runesInPlay.map(id => { const e = document.querySelector('.mat.me .rune[data-obj="' + id + '"]'); const r = e.getBoundingClientRect(); let vis = 0;
          for (let x = Math.max(r.left, z.left) + 1; x < Math.min(r.right, z.right); x += 2) { const hit = document.elementFromPoint(x, r.top + r.height * 0.4); if (hit && e.contains(hit)) vis += 2; }
          return vis; }));
      }, 300));
    })()`) as number[];
    assert.ok(r.every(px => px >= 10), `every rune needs a clickable strip of 10 px or more: ${r.join(', ')}`);
    assert.deepEqual(errors, []);
    await page.close();
  });
}

// (follow-up) a READY rune right before an exhausted one keeps its strip too (the first fix overlapped it by 0.9 card)
test('rune row: ready runes followed by exhausted ones stay clickable (10 runes, 1280x800)', { timeout: 60_000 }, async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  await page.goto(srv.url + '#gallery-mainAction');
  await page.waitForFunction(() => (globalThis as any).__riftforge?.board?.view?.pending);
  const r = await page.evaluate(`(() => {
    const b = window.__riftforge.board; const v = structuredClone(b.view); const me = v.state.players[v.you];
    const a = v.state.objects[me.runesInPlay[0]]; const c = Object.values(v.state.objects).find(o => o.zone === 'runePool' && o.cardId !== a.cardId) || a;
    me.runesInPlay = [];
    for (let i = 0; i < 10; i++) { const id = 'ry' + i; v.state.objects[id] = { ...(i < 6 ? a : c), id, exhausted: i === 4 || i === 5 || i === 9 }; me.runesInPlay.push(id); }
    v.state.actionCount++; b.onView(v, []);
    return new Promise(res => setTimeout(() => res(me.runesInPlay.map(id => { const e = document.querySelector('.mat.me .rune[data-obj="' + id + '"]'); const r = e.getBoundingClientRect(); let vis = 0;
      for (let x = r.left + 1; x < r.right; x += 2) { const hit = document.elementFromPoint(x, r.top + r.height * 0.4); if (hit && e.contains(hit)) vis += 2; } return vis; })), 300));
  })()`) as number[];
  assert.ok(r.every(px => px >= 10), `every rune needs a clickable strip of 10 px or more: ${r.join(', ')}`);
  await page.close();
});
