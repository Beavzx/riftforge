// BOT-DECKS (playwright), user 2026-11-30: the bot only plays the trained-net decks, and the Demacia League Bologna lists
// are gone from the client. "Bot's deck": "Random trained-net deck" (default) or one of those decks; the choice persists;
// a game starts with the bot on a trained-net deck. No picker anywhere offers a Bologna deck.
// Run: node --import tsx --test --test-concurrency=1 tests/ui/bot-decks.test.ts
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { chromium, type Browser } from 'playwright';
import { serveDist } from '../fixtures/serve';
import { driveSeat } from '../fixtures/ui-driver';
import { SHIPPED_POOL_SIZE } from '../fixtures/shipped-net.ts';

let browser: Browser; let srv: Awaited<ReturnType<typeof serveDist>>;
before(async () => { execSync('npx tsx tools/bundle.ts', { stdio: 'inherit' }); srv = await serveDist('dist'); browser = await chromium.launch(); });
after(async () => { await browser?.close(); await srv?.close(); });

const NG = 'Trained-net decks';

test("Bot's deck picker: trained-net decks only, random default, persists, game starts", { timeout: 300_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(srv.url);
  await page.waitForSelector('[data-testid="play-bot"]');
  const pick = page.locator('[data-testid="bot-deck"]');
  assert.equal(await pick.inputValue(), 'random-tournament', 'default: Random trained-net deck');
  assert.deepEqual(await pick.locator('optgroup').evaluateAll(gs => gs.map(g => (g as HTMLOptGroupElement).label)), [NG]);
  const net = await pick.locator(`optgroup[label="${NG}"] option`).allTextContents();
  assert.equal(net.length, SHIPPED_POOL_SIZE);
  assert.ok(net.every(t => /^Trained-net deck — /.test(t)), JSON.stringify(net));
  assert.match((await pick.locator('option').first().textContent())!, /Random trained-net deck/);
  // no Bologna deck anywhere
  for (const id of ['bot-deck', 'deck-me', 'deck-p2', 'botvbot-deck-0', 'botvbot-deck-1'])
    assert.equal(await page.locator(`[data-testid="${id}"] option`, { hasText: 'Bologna' }).count(), 0, id);
  assert.equal(await page.locator('[data-testid="botvbot-deck-0"] optgroup').count(), 1);
  // persists across reloads
  const specific = await pick.locator(`optgroup[label="${NG}"] option`).nth(2).getAttribute('value');
  await pick.selectOption(specific!);
  await page.reload(); await page.waitForSelector('[data-testid="play-bot"]');
  assert.equal(await pick.inputValue(), specific);
  await pick.selectOption('random-tournament');
  await page.reload(); await page.waitForSelector('[data-testid="play-bot"]');
  // a stale stored choice (an old Bologna deck) falls back to a random trained-net deck
  await page.evaluate(() => localStorage.setItem('riftforge.botDeck', JSON.stringify('tournament-bologna-01')));
  await page.reload(); await page.waitForSelector('[data-testid="play-bot"]');
  assert.equal(await pick.inputValue(), 'random-tournament');
  await page.click('[data-testid="play-bot"]');
  await page.waitForFunction(() => (globalThis as any).__riftforge?.board?.view);
  const info = await page.evaluate(() => { const app = (globalThis as any).__riftforge.app; const L = app.lastLocal;
    return { botNet: L.botNetDeck, name: L.deckNames?.[1], ai: L.ai }; });
  assert.equal(info.botNet, true, JSON.stringify(info));
  assert.match(String(info.name), /^Trained-net deck — /);
  assert.deepEqual(info.ai, ['rules', 'neural']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('deck builder: no Bologna decks; the trained-net decks are read-only, copies are ordinary decks', { timeout: 120_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  await page.goto(srv.url); await page.waitForSelector('[data-testid="play-bot"]');
  await page.click('text=Edit decks');
  assert.deepEqual(await page.locator('[data-testid="deck-group"]').allTextContents(), [NG]);
  assert.equal(await page.locator('.deck-list-item', { hasText: 'Bologna' }).count(), 0);
  assert.equal(await page.locator('[data-testid="ai-plan-badge"]').count(), 0);
  await page.locator('.deck-list-item', { hasText: 'Trained-net deck —' }).first().click();
  await page.waitForSelector('text=Trained-net deck — edits create a copy');
  assert.match((await page.locator('[data-testid="deck-valid"]').textContent())!, /Legal deck/);
  await page.click('text=Make editable copy');
  assert.equal(await page.locator('[data-testid="deck-group"]').last().textContent(), 'My decks');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('riftforge.decks.v1') ?? '[]'));
  assert.equal(saved.length, 1);
  assert.ok(!saved[0].netPool && !saved[0].starter, 'an ordinary deck');
  await ctx.close();
});
