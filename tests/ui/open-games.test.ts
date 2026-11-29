// user 2026-11-28: "instead of a room code can you just show a list of lobbies being hosted". A host's open room appears in
// everyone's "Open games" list (presence on the page-level room) and Join takes a guest into it; it leaves the list once full.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { serveDist } from '../fixtures/serve';

const FAKE_ROOM = readFileSync(new URL('../fixtures/fake-room.js', import.meta.url), 'utf8');
const srv = await serveDist('dist');
const browser = await chromium.launch();
after(async () => { await browser.close(); await srv.close(); });

test('open games: hosted room is listed for others, Join enters it, then it drops off the list', { timeout: 90_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  await ctx.addInitScript(FAKE_ROOM);
  const host = await ctx.newPage(), guest = await ctx.newPage(), third = await ctx.newPage();
  const errors: string[] = [];
  for (const p of [host, guest, third]) p.on('pageerror', e => errors.push(e.message));
  for (const p of [host, guest, third]) await p.goto(srv.url);
  await host.waitForSelector('[data-testid="create-room"]:not([disabled])', { timeout: 30000 });
  await host.click('[data-testid="create-room"]');
  const code = (await host.locator('[data-testid="room-code"]').textContent())!.trim();
  await guest.waitForSelector('[data-testid="open-game"]', { timeout: 15000 });
  assert.equal(await guest.locator('[data-testid="open-game"]').count(), 1);
  await guest.click('[data-testid="join-open-game"]');
  await guest.waitForFunction(() => (globalThis as any).__riftforge?.lobby?.state?.joined === true, null, { timeout: 30000 });
  assert.equal(await guest.evaluate(() => (globalThis as any).__riftforge.lobby.state.code), code);
  await host.waitForFunction(() => (globalThis as any).__riftforge.lobby.state.seats.length === 2, null, { timeout: 15000 });
  // full: gone from the third viewer's list
  await third.waitForFunction(() => document.querySelectorAll('[data-testid="open-game"]').length === 0, null, { timeout: 15000 });
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('open games still listed when presence never reaches the others (host announcements on the event topic)', { timeout: 90_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  await ctx.addInitScript(FAKE_ROOM);
  await ctx.addInitScript(() => { (window as any).__rfNoPresence = true; });
  const host = await ctx.newPage(), guest = await ctx.newPage();
  const errors: string[] = [];
  for (const p of [host, guest]) p.on('pageerror', e => errors.push(e.message));
  for (const p of [host, guest]) await p.goto(srv.url);
  await host.waitForSelector('[data-testid="create-room"]:not([disabled])', { timeout: 30000 });
  await host.click('[data-testid="create-room"]');
  await guest.waitForSelector('[data-testid="open-game"]', { timeout: 15000 });
  await guest.click('[data-testid="join-open-game"]');
  await guest.waitForFunction(() => (globalThis as any).__riftforge?.lobby?.state?.joined === true, null, { timeout: 30000 });
  assert.deepEqual(errors, []);
  await ctx.close();
});
