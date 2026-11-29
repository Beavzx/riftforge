// UI-GAPS: every legal action the engine offers has an on-screen path in the client, and following it sends exactly
// that action. Views come from real engine states (tests/ui/affordance-states.ts: plays from hand / trash / banishment /
// champion zone / face down / an opponent's trash, hide, rune / unit / gear / legend / battlefield abilities, moves,
// pass, end turn, prompts, damage assignment), injected into the #gallery board (its session records actions in
// __galleryLast; the checker swaps act() for its own recorder). The checker is tests/fixtures/ui-affordances.ts.
// Run: node --import tsx --test --test-concurrency=1 tests/ui/legal-affordances.test.ts   (slow: bundles + Chromium)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { chromium, type Browser, type Page } from 'playwright';
import { serveDist } from '../fixtures/serve';
import { checkAffordances, describeGaps } from '../fixtures/ui-affordances.ts';
import { affordanceStates } from './affordance-states.ts';
import type { PlayerView } from '../../src/engine/types.ts';

let browser: Browser; let srv: Awaited<ReturnType<typeof serveDist>>;
const states = affordanceStates();
before(async () => {
  execSync('npx tsx tools/bundle.ts', { stdio: 'inherit' });
  srv = await serveDist('dist');
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await srv?.close(); });

async function open(): Promise<{ page: Page; errors: string[]; close: () => Promise<void> }> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(srv.url + '#gallery-mainAction');
  await page.waitForFunction(() => (globalThis as any).__riftforge?.board?.view);
  return { page, errors, close: () => ctx.close() };
}
const inject = (page: Page, v: PlayerView) => page.evaluate(v => { const b = (globalThis as any).__riftforge.board; b.pendingKey = ''; b.onView(v, []); (globalThis as any).__galleryLast = undefined; }, v as unknown as Record<string, unknown>);
const last = (page: Page) => page.evaluate(() => (globalThis as any).__galleryLast);
const st = (name: string) => { const s = states.find(x => x.name.startsWith(name)); assert.ok(s, name); return s!; };

test('the engine states offer what they are meant to (setup sanity)', () => {
  for (const s of states) for (const [i, f] of s.expect.entries()) assert.ok(s.view.legal.some(a => f(a, s.g)), `${s.name}: expectation ${i + 1} not offered`);
});

test('trash: Flow spells glow in the trash viewer and play on click; the trash button glows with a count', { timeout: 240_000 }, async () => {
  const { page, errors, close } = await open();
  const s = st('trash'); await inject(page, s.view);
  const pl = s.g.players[0];
  const trash = page.locator('.mat.me [data-anchor="trash-0"]');
  assert.ok(await trash.evaluate(e => e.classList.contains('has-play')), 'trash button glows');
  assert.equal(await trash.getAttribute('data-playable'), '3');
  assert.match((await trash.getAttribute('title'))!, /3 can be played now/);
  await trash.click();
  const view = page.locator('[data-testid="zone-view"]');
  await view.waitFor();
  const dredge = pl.trash.find(id => s.g.objects[id].cardId === 'ven-049-166')!;
  const vanilla = pl.trash.find(id => s.g.objects[id].cardId === 't-u1')!;
  assert.equal(await view.locator('.card.legal').count(), 3, 'three playable cards glow');
  assert.ok(await view.locator(`[data-obj="${vanilla}"]`).evaluate(e => e.classList.contains('no-opt') && e.getAttribute('aria-disabled') === 'true'), 'the unit that cannot be played from the trash is dimmed');
  await view.locator(`[data-obj="${vanilla}"]`).click();
  assert.equal(await last(page), undefined, 'clicking a dimmed card does nothing');
  await view.locator(`[data-obj="${dredge}"]`).click();
  assert.deepEqual(await last(page), { type: 'playCard', player: 0, obj: dredge });
  assert.equal(await page.locator('.modal-back').count(), 0, 'the viewer closed');
  // keyboard: Enter on a focused glowing card plays it too
  await inject(page, s.view);
  await trash.click();
  const up = pl.trash.find(id => s.g.objects[id].cardId === 'ven-100-166')!;
  await page.locator(`[data-testid="zone-view"] [data-obj="${up}"]`).focus();
  await page.keyboard.press('Enter');
  assert.deepEqual(await last(page), { type: 'playCard', player: 0, obj: up });
  // nothing playable: no glow, nothing dimmed
  await inject(page, st('battlefield ability').view);
  assert.equal(await page.locator('.mat.me [data-anchor="trash-0"].has-play').count(), 0);
  assert.deepEqual(errors, []);
  await close();
});

test('a unit played from the OPPONENT’s trash: their trash glows; destinations highlight and the popover lists them', { timeout: 240_000 }, async () => {
  const { page, errors, close } = await open();
  const s = st('opponent trash'); await inject(page, s.view);
  const id = s.g.players[1].trash[0];
  const dests = s.view.legal.filter(a => a.type === 'playCard' && a.obj === id);
  assert.ok(dests.length >= 1);
  await page.locator('.mat.opp [data-anchor="trash-1"].has-play').click();
  await page.locator(`[data-testid="zone-view"] [data-obj="${id}"].legal`).click();
  if (dests.length === 1 && (dests[0] as { destination?: unknown }).destination === 'base') assert.deepEqual(await last(page), dests[0]);
  else {
    await page.locator('.popover').waitFor();
    assert.ok(await page.locator('.mat.opp [data-anchor="trash-1"].selected').count(), 'the trash button shows the card is selected');
    await page.locator('.mat.me [data-drop="base"]').click({ position: { x: 8, y: 8 } });
    assert.deepEqual(await last(page), dests.find(a => (a as { destination?: unknown }).destination === 'base'));
  }
  assert.deepEqual(errors, []);
  await close();
});

test('Black Market: the battlefield glows and activates on click (Enter too)', { timeout: 240_000 }, async () => {
  const { page, errors, close } = await open();
  const s = st('battlefield ability'); await inject(page, s.view);
  const bm = s.g.battlefields[1].objId;
  const head = page.locator('[data-bf="1"] .bf-head');
  assert.ok(await head.evaluate(e => e.classList.contains('activatable') && e.getAttribute('role') === 'button'));
  assert.match((await head.getAttribute('title'))!, /click to use: .*Draw 1/);
  assert.equal(await page.locator('[data-bf="0"] .bf-head.activatable').count(), 0, 'only the battlefield with a usable ability glows');
  await head.click();
  assert.deepEqual(await last(page), { type: 'activate', player: 0, obj: bm, abilityIndex: 0 });
  await inject(page, s.view);
  await head.focus(); await page.keyboard.press('Enter');
  assert.deepEqual(await last(page), { type: 'activate', player: 0, obj: bm, abilityIndex: 0 });
  assert.deepEqual(errors, []);
  await close();
});

test('every legal action of every state has an on-screen path that sends exactly it', { timeout: 600_000 }, async () => {
  const { page, errors, close } = await open();
  const problems: string[] = [];
  for (const s of states) {
    const r = await checkAffordances(page, s.view);
    assert.equal(r.skipped, undefined, `${s.name}: ${r.skipped}`);
    if (r.gaps.length) problems.push(`${s.name}: ${r.gaps.length} of ${s.view.legal.length} legal actions unreachable:\n  ${describeGaps(r.gaps)}`);
    for (const x of r.reached) if (x.sent !== 1) problems.push(`${s.name}: ${x.path.join(' > ')} sent ${x.sent} actions`);
    for (const x of r.extra) problems.push(`${s.name}: ${x.path.join(' > ')} sent an action that is not legal: ${JSON.stringify(x.action)}`);
    if (process.env.AFF_VERBOSE) console.log(s.name, r.reached.map(x => `${x.action.type}: ${x.path.join(' > ')}`).join('\n  '));
  }
  assert.deepEqual(problems, [], problems.join('\n'));
  assert.deepEqual(errors, []);
  await close();
});

test('synthetic: a card playable from a zone the table does not show gets "More plays"; concede is on the menu', { timeout: 240_000 }, async () => {
  const { page, errors, close } = await open();
  const v: PlayerView = JSON.parse(JSON.stringify(st('trash').view));
  // a set-aside card the player may play (as a "you may play it" effect would allow) + concede listed as legal
  const pl = v.state.players[0];
  const id = pl.hand[0];
  pl.hand = pl.hand.filter(x => x !== id);
  v.state.objects[id].zone = 'setAside';
  v.legal = v.legal.filter(a => !('obj' in a && a.obj === id));
  v.legal.push({ type: 'playCard', player: 0, obj: id }, { type: 'concede', player: 0 });
  await inject(page, v);
  const more = page.locator('[data-testid="elsewhere-plays"]');
  assert.equal(await more.getAttribute('data-playable'), '1');
  const r = await checkAffordances(page, v);
  assert.deepEqual(r.gaps, [], describeGaps(r.gaps));
  assert.ok(r.reached.find(x => x.action.type === 'concede')?.path.some(p => /menu/.test(p)));
  await inject(page, v);
  await more.click();
  await page.locator(`[data-testid="zone-view"] [data-obj="${id}"].legal`).click();
  assert.deepEqual(await last(page), { type: 'playCard', player: 0, obj: id });
  assert.deepEqual(errors, []);
  await close();
});

test('the checker finds gaps: a legal action for an object the client cannot show is reported', { timeout: 240_000 }, async () => {
  const { page, close } = await open();
  const v: PlayerView = JSON.parse(JSON.stringify(st('battlefield ability').view));
  // an answer to a decision that isn't shown (no prompt offers option "zzz" during the main phase)
  v.legal.push({ type: 'choose', player: 0, optionIds: ['zzz'] });
  const r = await checkAffordances(page, v);
  assert.equal(r.gaps.length, 1, describeGaps(r.gaps));
  assert.deepEqual(r.gaps[0].action, { type: 'choose', player: 0, optionIds: ['zzz'] });
  await close();
});
