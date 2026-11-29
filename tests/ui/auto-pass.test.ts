// AUTO-PASS (docs/auto-decisions.md): with "Auto-pass when I have no legal plays" (the default), a window in which you can only
// pass shows no prompt, passes after a short random pause and shows "Auto-passed — no legal plays"; with "Stop at every window"
// the prompt appears as before. The scenario state is found in Node with the real engine (the opponent's spell is on the chain,
// you hold priority and have no playable response) and loaded into the page's vs-bot session.
// Run: node --import tsx --test --test-concurrency=1 tests/ui/auto-pass.test.ts
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { chromium, type Browser, type Page } from 'playwright';
import { serveDist } from '../fixtures/serve';
import { createGame, applyAction, hasMeaningfulAction, isPassWindow } from '../../src/engine/index.ts';
import { chooseAction } from '../../src/engine/bot.ts';
import type { CardDef, DeckList, GameState } from '../../src/engine/types.ts';

let browser: Browser; let srv: Awaited<ReturnType<typeof serveDist>>;
let scenario: GameState;          // P0 holds priority on P1's chain item and has nothing but rune taps
let respond: GameState;           // P0 holds priority on P1's chain item and could respond

/** bot vs bot games over the meta decks until P0 has priority on P1's spell (want: no / some meaningful action) */
function findWindow(want: boolean): GameState {
  const db = JSON.parse(readFileSync('data/cards.json', 'utf8')) as Record<string, CardDef>;
  const decks = readdirSync('data/meta-decks').filter(f => /^\d+-.*\.json$/.test(f)).sort()
    .map(f => { const { sideboard: _s, ...d } = (JSON.parse(readFileSync(`data/meta-decks/${f}`, 'utf8')) as { deck: DeckList & { sideboard?: unknown } }).deck; return d as DeckList; });
  for (let seed = 1; seed < 400; seed++) {
    let g = createGame({ seed, cardDb: db, firstPlayer: 1, battlefieldSelection: 'random', skipMulligan: true, players: [{ name: 'You', deck: decks[seed % decks.length] }, { name: 'Forge Bot', deck: decks[(seed * 7 + 3) % decks.length] }] });
    for (let i = 0; i < 800 && g.winner === null; i++) {
      const d = g.pending!;
      if (d.player === 0 && isPassWindow(g, 0) && d.kind === 'chainResponse' && g.chain.at(-1)?.controller === 1 && g.chain.at(-1)?.kind === 'spell' && g.turn >= 2
        && hasMeaningfulAction(g, 0) === want) return g;
      const a = chooseAction(g, d.player, { randomness: 0.3, seed: seed * 1000 + i });
      if (!a) break;
      try { g = applyAction(g, a).state; } catch { break; }
    }
  }
  throw new Error(`no scenario (meaningful=${want}) found`);
}

before(async () => {
  execSync('npx tsx tools/bundle.ts', { stdio: 'inherit' });
  scenario = findWindow(false);
  respond = findWindow(true);
  srv = await serveDist('dist');
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await srv?.close(); });

async function open(autoPass: boolean | null): Promise<{ page: Page; errors: string[] }> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  if (autoPass !== null) await page.addInitScript(`try { localStorage.setItem('riftforge.autoPass', ${JSON.stringify(JSON.stringify(autoPass))}); } catch {}`);
  await page.goto(srv.url + '#autoplay-bot-60');
  await page.waitForFunction(() => (globalThis as any).__riftforge?.board?.view);
  return { page, errors };
}

/** Load a state into the page's vs-bot session (seat 0 human), as if the game had reached it. */
async function load(page: Page, g: GameState) {
  await page.evaluate((json) => {
    const s = (globalThis as any).__riftforge.session;
    s.state = JSON.parse(json);
    s.tick([]);
  }, JSON.stringify(g));
}
const view = (page: Page) => page.evaluate(() => { const v = (globalThis as any).__riftforge.board.view; return { n: v.state.actionCount, kind: v.pending?.kind, player: v.pending?.player, autoPass: !!v.autoPass, chain: v.state.chain.length, chainTop: v.state.chain.at(-1)?.id ?? null }; });

test.skip('auto-pass on (default): no prompt, "Auto-passed" notice, the chain resolves', { timeout: 180_000 }, async () => {
  const { page, errors } = await open(null);
  assert.equal(await page.evaluate(() => (globalThis as any).__riftforge.app.autoPass), true, 'default is on');
  await load(page, scenario);
  const top = scenario.chain.at(-1)!.id;
  const v0 = await view(page);
  assert.equal(v0.kind, 'chainResponse'); assert.equal(v0.player, 0);
  assert.equal(v0.autoPass, true, 'the session will pass for you');
  // no prompt to answer: no pass button on the chain card / centre, the waiting notice instead
  assert.equal(await page.locator('[data-testid="pass"], [data-testid="pass-end"]').count(), 0, 'no Pass button');
  assert.equal(await page.locator('[data-testid="prompt-autopass"]').count(), 1, 'the "Passing — no legal plays" notice');
  await page.waitForSelector('.toast:has-text("Auto-passed")', { timeout: 4000 });
  // P0's pass was the last one needed: P1's spell resolved
  await page.waitForFunction((id) => !(globalThis as any).__riftforge.board.view.state.chain.some((c: any) => c.id === id), top, { timeout: 4000 });
  const v1 = await view(page);
  assert.ok(v1.n > v0.n, 'the game moved on');
  assert.deepEqual(errors, []);
});

test.skip('auto-pass waits a random 0.6–1.5 s (timing mitigation) and never passes a window with a legal play', { timeout: 180_000 }, async () => {
  const { page, errors } = await open(true);
  await load(page, scenario);
  const t0 = Date.now();
  await page.waitForSelector('.toast:has-text("Auto-passed")', { timeout: 4000 });
  const dt = Date.now() - t0;
  assert.ok(dt >= 550, `passed after ${dt} ms (min 600)`);
  // a window with a playable response: the prompt is shown and stays
  await load(page, respond);
  const v = await view(page);
  assert.equal(v.autoPass, false);
  await page.waitForSelector('[data-testid="pass"], [data-testid="pass-end"]', { timeout: 3000 });
  await page.waitForTimeout(1800);
  const v2 = await view(page);
  assert.equal(v2.n, v.n, 'still waiting for you');
  assert.deepEqual(errors, []);
});

test.skip('"Stop at every window": the prompt appears, nothing is passed for you', { timeout: 180_000 }, async () => {
  const { page, errors } = await open(false);
  assert.equal(await page.evaluate(() => (globalThis as any).__riftforge.app.autoPass), false);
  await load(page, scenario);
  const v = await view(page);
  assert.equal(v.autoPass, false);
  await page.waitForSelector('[data-testid="pass"], [data-testid="pass-end"]', { timeout: 3000 });
  await page.waitForTimeout(1800);
  assert.equal((await view(page)).n, v.n, 'not passed');
  assert.equal(await page.locator('.toast:has-text("Auto-passed")').count(), 0);
  // passing by hand works as before
  await page.locator('[data-testid="pass"], [data-testid="pass-end"]').first().click();
  await page.waitForFunction((n) => (globalThis as any).__riftforge.board.view.state.actionCount > n, v.n, { timeout: 4000 });
  assert.deepEqual(errors, []);
});

test.skip('the preference is on the home screen next to "Choose runes when paying"', { timeout: 60_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const home = await ctx.newPage();
  await home.goto(srv.url);
  await home.waitForSelector('[data-testid="opt-autopass"]');
  assert.equal(await home.locator('[data-testid="opt-autopass"]').inputValue(), 'auto');
  await home.selectOption('[data-testid="opt-autopass"]', 'stop');
  assert.equal(await home.evaluate(() => localStorage.getItem('riftforge.autoPass')), 'false');
  assert.equal(await home.locator('[data-testid="opt-manualpay"]').count(), 1);
});
