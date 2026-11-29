// BOT-DECKS (playwright): the vs-bot "Bot's deck" picker — tournament decks grouped and badged "AI plan", "Random
// tournament deck" by default, a starter shows the no-plan note (Normal only), the choice persists, and a game starts
// with the bot on a planned tournament deck. Every deck picker carries the tournament group.
// Run: node --import tsx --test --test-concurrency=1 tests/ui/bot-decks.test.ts
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { chromium, type Browser } from 'playwright';
import { serveDist } from '../fixtures/serve';
import { driveSeat } from '../fixtures/ui-driver';

let browser: Browser; let srv: Awaited<ReturnType<typeof serveDist>>;
before(async () => { execSync('npx tsx tools/bundle.ts', { stdio: 'inherit' }); srv = await serveDist('dist'); browser = await chromium.launch(); });
after(async () => { await browser?.close(); await srv?.close(); });

const TG = 'Tournament decks (AI-trained)';

test("Bot's deck picker: tournament group, random default, no-plan note, persists, game starts", { timeout: 240_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(srv.url);
  await page.waitForSelector('[data-testid="play-bot"]');
  const pick = page.locator('[data-testid="bot-deck"]'); const note = page.locator('[data-testid="bot-deck-note"]');

  // grouped options; every tournament deck is badged "AI plan" via the plan registry (data-plan = plan id)
  assert.equal(await pick.inputValue(), 'random-tournament', 'default: Random tournament deck');
  assert.deepEqual(await pick.locator('optgroup').evaluateAll(gs => gs.map(g => (g as HTMLOptGroupElement).label)), [TG, 'Trained-net decks']);   // starters removed 2026-11-28; NEURAL-BOT: + the net's 4 pool decks
  const tour = await pick.locator(`optgroup[label="${TG}"] option`).evaluateAll(os => os.map(o => ({ text: o.textContent!, plan: (o as HTMLOptionElement).dataset.plan ?? '' })));
  assert.equal(tour.length, 9);   // one per legend (best placing)
  assert.ok(tour.every(o => /^Bologna #\d+ — .+ \(.+\) {2}· AI plan$/.test(o.text) && o.plan), JSON.stringify(tour.slice(0, 3)));
  assert.equal(await note.getAttribute('data-noplan'), '');
  // the other pickers carry the same groups
  for (const id of ['deck-me', 'deck-p2', 'botvbot-deck-0', 'botvbot-deck-1'])
    assert.equal(await page.locator(`[data-testid="${id}"] optgroup[label="${TG}"] option`).count(), 9, id);
  assert.equal(await page.locator('[data-testid="botvbot-deck-0"]').inputValue(), 'random-tournament');
  assert.equal(await page.locator('[data-testid="botvbot-deck-1"]').inputValue(), 'random-tournament');

  // (the no-plan note needed a starter deck; starters were removed 2026-11-28 and every listed deck has a plan)
  // persists across reloads
  const specific = await pick.locator(`optgroup[label="${TG}"] option`).nth(2).getAttribute('value');
  await pick.selectOption(specific!);
  await page.reload(); await page.waitForSelector('[data-testid="play-bot"]');
  assert.equal(await pick.inputValue(), specific);
  await pick.selectOption('random-tournament');
  await page.reload(); await page.waitForSelector('[data-testid="play-bot"]');
  assert.equal(await pick.inputValue(), 'random-tournament');

  // a game starts with the bot on a planned tournament deck
  await page.click('[data-testid="play-bot"]');
  await page.waitForFunction(() => (globalThis as any).__riftforge?.board?.view);
  const info = await page.evaluate(() => { const app = (globalThis as any).__riftforge.app;
    const L = app.lastLocal; const d = app.tournaments.find((t: any) => t.deck === L.decks[1]);
    return { name: d?.name ?? null, plan: d ? app.planOf(d) : null, ai: L.ai, names: L.names }; });
  assert.ok(info.name && info.plan, `bot deck ${JSON.stringify(info)}`);
  assert.deepEqual(info.ai, ['rules', 'search']);
  const t0 = Date.now();
  while (Date.now() - t0 < 90_000) {
    const turn = await page.evaluate(() => { const v = (globalThis as any).__riftforge.board.view; return v.state.winner !== null ? 99 : v.state.turn; });
    if (turn >= 2) break;
    await driveSeat(page, { maxSteps: 4, timeoutMs: 15_000 });
  }
  const turn = await page.evaluate(() => (globalThis as any).__riftforge.board.view.state.turn);
  console.log(`bot played ${info.name} (plan ${info.plan}); reached turn ${turn}`);
  assert.ok(turn >= 2, 'the game is under way');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('deck builder: tournament decks are grouped, badged, read-only; copies keep the list', { timeout: 120_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  await page.goto(srv.url); await page.waitForSelector('[data-testid="play-bot"]');
  await page.click('text=Edit decks');
  assert.deepEqual(await page.locator('[data-testid="deck-group"]').allTextContents(), [TG]);
  assert.equal(await page.locator('[data-testid="ai-plan-badge"]').count(), 9);
  await page.locator('.deck-list-item', { hasText: 'Bologna #1 —' }).click();
  await page.waitForSelector('text=Tournament deck — edits create a copy');
  assert.match((await page.locator('[data-testid="deck-valid"]').textContent())!, /Legal deck/);
  await page.click('text=Make editable copy');
  assert.equal(await page.locator('[data-testid="deck-group"]').last().textContent(), 'My decks');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('riftforge.decks.v1') ?? '[]'));
  assert.equal(saved.length, 1);
  assert.ok(!saved[0].tournament && !saved[0].starter && saved[0].printings, 'an ordinary deck with the alt-art printings');
  assert.match(saved[0].name, /^Bologna #1 — .+ \(copy\)$/);
  await ctx.close();
});
