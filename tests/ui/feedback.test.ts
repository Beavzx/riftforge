// UI-FEEDBACK (playtest: "when you select runes for [Annie's] legend ability there's no feedback when you click the runes";
// "things should glow when you hover over them"): every option of a pick decision glows (soft pulse in your colour),
// non-options in the same place are dimmed with a not-allowed cursor, a picked option gets a ring + ✓ badge, the prompt
// counts "Selected n / up to m" and its confirm button names the action ("Ready 2 runes"); Enter confirms. Targeting a
// spell draws a line from the spell on the chain to the hovered / selected target; an opponent's finalized targets flash.
// Run: node --import tsx --test --test-concurrency=1 tests/ui/feedback.test.ts   (slow: bundles + Chromium)
// Screenshots: tests/ui/shots/feedback-*.png
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { chromium, type Browser, type Page } from 'playwright';
import { serveDist } from '../fixtures/serve';

const SHOTS = 'tests/ui/shots';
let browser: Browser; let srv: Awaited<ReturnType<typeof serveDist>>;
before(async () => {
  execSync('npx tsx tools/bundle.ts', { stdio: 'inherit' });
  mkdirSync(SHOTS, { recursive: true });
  srv = await serveDist('dist');
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await srv?.close(); });

async function newGame(opts: { theme?: 'dark' | 'light'; reducedMotion?: 'reduce' | 'no-preference' } = {}): Promise<{ page: Page; errors: string[] }> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: opts.reducedMotion ?? 'no-preference' });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  if (opts.theme) await page.addInitScript(th => { try { localStorage.setItem('riftforge.theme', JSON.stringify(th)); } catch { /* */ } }, opts.theme);
  await page.goto(srv.url + '#autoplay-bot-10');
  await page.waitForFunction(() => (globalThis as any).__riftforge?.board?.view);
  return { page, errors };
}
/** Seat 0 follows the bot until cond(view, board) holds on one of its decisions. */
async function playUntil(page: Page, cond: string, maxTurn = 16): Promise<boolean> {
  return page.evaluate(async ([src, maxT]) => {
    const r = (globalThis as any).__riftforge;
    const cond = new Function('v', 'b', `return (${src});`) as (v: any, b: any) => boolean;
    for (let i = 0; i < 8000; i++) {
      const b = r.board; const v = b.view;
      if (v.state.winner !== null || v.state.turn > (maxT as number)) return false;
      const p = v.pending;
      if (p && p.player === v.you) {
        try { if (cond(v, b)) return true; } catch { /* continue */ }
        const a = r.session.suggest(); if (a) await b.act(a);
      }
      await new Promise(res => setTimeout(res, 5));
    }
    return false;
  }, [cond, maxTurn] as const);
}
async function scenario(cond: string, opts: Parameters<typeof newGame>[0] = {}, tries = 6) {
  for (let i = 0; i < tries; i++) {
    const g = await newGame(opts);
    if (await playUntil(g.page, cond)) return g;
    await g.page.context().close();
  }
  return null;
}
interface Opt { id: string; obj: string; mine: boolean }
const pending = (page: Page): Promise<{ kind: string; prompt: string; min: number; max: number; source: string; actionCount: number; opts: Opt[] }> => page.evaluate(() => {
  const b = (globalThis as any).__riftforge.board; const v = b.view; const p = v.pending;
  return { kind: p?.kind as string, prompt: p?.prompt as string, min: p?.min as number, max: p?.max as number, source: p?.source as string, actionCount: v.state.actionCount as number,
    opts: (p?.options ?? []).map((o: any) => ({ id: o.id as string, obj: o.objIds?.[0] as string, mine: v.state.objects[o.objIds?.[0]]?.controller === v.you })) };
});
const css = (page: Page, sel: string, prop: string) => page.locator(sel).first().evaluate((e, p) => getComputedStyle(e).getPropertyValue(p), prop);
/** screenshots without the hover zoom popup covering the board */
const shot = async (page: Page, name: string) => {
  await page.addStyleTag({ content: '.preview { display: none !important; }' });
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

const DARK_CHILD = `v.pending.kind === 'chooseTargets' && /Ready up to 2 runes/.test(v.pending.prompt) && v.pending.options.length >= 2`;

// user 2026-11-28: Dark Child's "ready up to 2 runes" no longer asks (only your exhausted runes are options). The rune-option UI
// is still used when one of your ready runes is an option (Battle Preparations / Gentle Gemdragon targets at play time).
const NO_DARK_CHILD_PROMPT = 'Dark Child no longer prompts (auto-ready, 2026-11-28): needs a scenario that still asks for runes';
test('Dark Child: rune options glow, a click marks the rune (ring + ✓) and counts "1 / up to 2", Enter readies the chosen runes', { timeout: 300_000, todo: NO_DARK_CHILD_PROMPT }, async () => {
  for (const theme of ['dark', 'light'] as const) {
    const g = await scenario(DARK_CHILD, { theme });
    assert.ok(g, 'reached Dark Child\'s end-of-turn rune choice');
    const { page, errors } = g!;
    const d = await pending(page);
    assert.equal(d.min, 0); assert.equal(d.max, 2);
    await page.waitForTimeout(400);
    // every option rune is selectable: glow (pulse), pointer cursor; nothing selected yet
    for (const o of d.opts) {
      const r = page.locator(`.table .rune[data-obj="${o.obj}"]`);
      assert.ok(await r.evaluate(e => e.classList.contains('opt') && !e.classList.contains('opt-sel')), `rune ${o.obj} is an option`);
      assert.equal(await r.evaluate(e => getComputedStyle(e).cursor), 'pointer');
      assert.equal(await r.locator('> .card').evaluate(e => getComputedStyle(e).animationName), 'opt-pulse', 'options pulse');
      assert.notEqual(await r.locator('> .card').evaluate(e => getComputedStyle(e).boxShadow), 'none');
    }
    // ready runes (not options) are dimmed and refuse the pointer
    const others = await page.locator('.table .rune:not(.opt)').count();
    if (others) {
      assert.equal(await page.locator('.table .rune.no-opt').count(), others, 'non-option runes are dimmed');
      assert.ok(Number(await css(page, '.table .rune.no-opt', 'opacity')) < 0.6);
      assert.equal(await css(page, '.table .rune.no-opt', 'cursor'), 'not-allowed');
    }
    assert.match(await page.locator('[data-testid="sel-count"]').innerText(), /Selected 0 \/ up to 2/);
    assert.equal(await page.locator('.prompt [data-testid="confirm-none"]').innerText(), 'Choose none');
    // prefer my own runes (the opponent's readied runes may get used again before we look)
    const pick = [...d.opts.filter(o => o.mine), ...d.opts.filter(o => !o.mine)].slice(0, 2);
    // hover: brighter + larger
    const r0 = page.locator(`.table .rune[data-obj="${pick[0].obj}"]`);
    await r0.hover(); await page.waitForTimeout(250);
    assert.notEqual(await r0.evaluate(e => getComputedStyle(e).transform), 'none', 'hovered option grows');
    // click: selected ring + ✓ badge, counter, confirm label from the prompt
    await r0.click(); await page.mouse.move(640, 330); await page.waitForTimeout(250);
    const sel0 = page.locator(`.table .rune[data-obj="${pick[0].obj}"]`);
    assert.ok(await sel0.evaluate(e => e.classList.contains('opt-sel')), 'clicked rune is selected');
    assert.equal(await sel0.getAttribute('aria-pressed'), 'true');
    assert.equal(await sel0.locator('.sel-badge').innerText(), '✓');
    assert.match(await page.locator('[data-testid="sel-count"]').innerText(), /Selected 1 \/ up to 2/);
    assert.equal(await page.locator('.prompt [data-testid="confirm"]').innerText(), 'Ready 1 rune');
    assert.ok(await page.locator('.tgt-links .tgt-line.sel').count() >= 1, 'a target line runs from Dark Child to the selected rune');
    await shot(page, `feedback-darkchild-1-${theme}`);
    // click again: deselects
    await sel0.click(); await page.mouse.move(640, 330); await page.waitForTimeout(150);
    assert.equal(await page.locator('.table .rune.opt-sel').count(), 0, 'second click deselects');
    assert.match(await page.locator('[data-testid="sel-count"]').innerText(), /Selected 0 \/ up to 2/);
    // pick two
    for (const o of pick) await page.locator(`.table .rune[data-obj="${o.obj}"]`).click();
    await page.mouse.move(640, 330); await page.waitForTimeout(250);
    assert.equal(await page.locator('.table .rune.opt-sel').count(), 2);
    assert.match(await page.locator('[data-testid="sel-count"]').innerText(), /Selected 2 \/ up to 2/);
    assert.equal(await page.locator('.prompt [data-testid="confirm"]').innerText(), 'Ready 2 runes');
    // a third pick is refused (max 2): the selection stays at 2
    const third = d.opts.find(o => !pick.includes(o));
    if (third) { await page.locator(`.table .rune[data-obj="${third.obj}"]`).click(); assert.equal(await page.locator('.table .rune.opt-sel').count(), 2); }
    await shot(page, `feedback-darkchild-2-${theme}`);
    // Enter confirms (focus off the runes so Enter isn't a rune toggle)
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('Enter');
    await page.waitForFunction(n => (globalThis as any).__riftforge.board.view.state.actionCount > n, d.actionCount, { timeout: 5000 });
    // the trigger resolves (seat 0 passes): the chosen runes are readied
    const readied = await page.evaluate(async (ids) => {
      const r = (globalThis as any).__riftforge;
      for (let i = 0; i < 3000; i++) {
        const v = r.board.view;
        if ((ids as string[]).every(id => v.state.objects[id] && !v.state.objects[id].exhausted)) return true;
        const p = v.pending;
        if (p && p.player === v.you) { const a = r.session.suggest(); if (a && a.type === 'pass') await r.board.act(a); else if (a && p.kind !== 'mainAction') await r.board.act(a); }
        await new Promise(res => setTimeout(res, 5));
      }
      return false;
    }, pick.map(o => o.obj));
    assert.ok(readied, 'the chosen runes were readied');
    assert.deepEqual(errors, []);
    await page.context().close();
  }
});

test('Dark Child with reduced motion: options keep a static glow (no pulse)', { timeout: 180_000, todo: NO_DARK_CHILD_PROMPT }, async () => {
  const g = await scenario(DARK_CHILD, { reducedMotion: 'reduce' });
  assert.ok(g);
  const { page } = g!;
  const d = await pending(page);
  const card = page.locator(`.table .rune[data-obj="${d.opts[0].obj}"] > .card`);
  assert.equal(await card.evaluate(e => getComputedStyle(e).animationName), 'none');
  assert.notEqual(await card.evaluate(e => getComputedStyle(e).boxShadow), 'none');
  await page.context().close();
});

const SPELL_TARGET = `v.pending.kind === 'chooseTargets' && b.card(v.state.objects[v.pending.source])?.type === 'Spell'
  && v.pending.options.length >= 1 && v.pending.options.every(o => ['base', 'battlefield'].includes(v.state.objects[o.objIds?.[0]]?.zone))`;

test('spell targeting: valid targets glow, hover brightens + draws a line from the spell, others are dimmed, selected targets keep a marker', { timeout: 300_000 }, async () => {
  const g = await scenario(SPELL_TARGET, { theme: 'dark' });
  assert.ok(g, 'reached a spell\'s target choice');
  const { page, errors } = g!;
  const d = await pending(page);
  await page.waitForTimeout(400);
  const optObjs = new Set(d.opts.map(o => o.obj));
  for (const o of d.opts) {
    const c = page.locator(`.table [data-obj="${o.obj}"]`).first();
    assert.ok(await c.evaluate(e => e.classList.contains('targetable') && e.classList.contains('opt')), `target ${o.obj} glows`);
    assert.equal(await c.evaluate(e => getComputedStyle(e).animationName), 'opt-pulse');
  }
  // other units / gear on the board are dimmed and show not-allowed
  const field = await page.evaluate(() => { const v = (globalThis as any).__riftforge.board.view; return Object.values(v.state.objects).filter((o: any) => ['base', 'battlefield'].includes(o.zone) && !v.state.battlefields.some((b: any) => b.objId === o.id)).map((o: any) => o.id as string); });
  const non = field.filter(id => !optObjs.has(id));
  for (const id of non) {
    const c = page.locator(`.table [data-obj="${id}"]`).first();
    if (!(await c.count())) continue;
    assert.ok(await c.evaluate(e => e.classList.contains('no-opt')), `non-target ${id} is dimmed`);
    assert.equal(await c.evaluate(e => getComputedStyle(e).cursor), 'not-allowed');
  }
  // hover a target: brighter + line from the spell on the chain
  const t0 = page.locator(`.table [data-obj="${d.opts[0].obj}"]`).first();
  await t0.hover(); await page.waitForTimeout(250);
  assert.match(await t0.evaluate(e => getComputedStyle(e).filter), /brightness/);
  assert.equal(await page.locator('.tgt-links .tgt-line.hover').count(), 1, 'hover line from the source');
  await shot(page, 'feedback-spell-hover');
  // selected marker (rendered from the selection the prompt keeps; a single target is submitted on click)
  await page.evaluate(id => { const b = (globalThis as any).__riftforge.board; b.pui.sel = [id]; b.render(); }, d.opts[0].id);
  await page.mouse.move(640, 330); await page.waitForTimeout(300);
  const selEl = page.locator(`.table [data-obj="${d.opts[0].obj}"]`).first();
  assert.ok(await selEl.evaluate(e => e.classList.contains('opt-sel')));
  assert.equal(await selEl.locator('.sel-badge').count(), 1, 'selected target has a ✓ badge');
  assert.equal(await page.locator('.tgt-links .tgt-line.sel').count(), 1, 'selected target keeps a line');
  assert.equal(await page.locator('.tgt-links .tgt-reticle.sel').count(), 1, 'and a reticle');
  await shot(page, 'feedback-spell-selected');
  await page.evaluate(() => { const b = (globalThis as any).__riftforge.board; b.pui.sel = []; b.render(); });
  // the real click submits the (single) target
  if (d.max === 1 && d.min === 1) {
    await page.locator(`.table [data-obj="${d.opts[0].obj}"]`).first().click();
    await page.waitForFunction(n => (globalThis as any).__riftforge.board.view.state.actionCount > n, d.actionCount, { timeout: 5000 });
    // the item on the chain now targets it: hovering the chain card shows the target
    const onChain = await page.evaluate(obj => (globalThis as any).__riftforge.board.view.state.chain.some((c: any) => c.targets.flat().includes(obj)), d.opts[0].obj);
    if (onChain && await page.locator('.chain-dock .chain-item.top').count()) {
      await page.locator('.chain-dock .chain-item.top .ci-name').hover(); await page.waitForTimeout(200);
      assert.ok(await page.locator('.tgt-links .tgt-line').count() >= 1, 'hovering a chain item shows its targets');
    }
  }
  assert.deepEqual(errors, []);
  await page.context().close();
});

test('opponent\'s targets: flashed once finalized, never while their choice is pending', { timeout: 180_000 }, async () => {
  const g = await scenario(`v.pending.kind === 'mainAction' && Object.values(v.state.objects).some(o => ['base', 'battlefield'].includes(o.zone) && o.controller === v.you && b.card(o)?.type === 'Unit')`, { theme: 'dark' });
  assert.ok(g);
  const { page, errors } = g!;
  // feed the board a view where the opponent's spell is on the chain with its target still being chosen, then finalized
  const res = await page.evaluate(async () => {
    const r = (globalThis as any).__riftforge; const b = r.board;
    const v0 = structuredClone(b.view); const s = v0.state;
    const mine = Object.values(s.objects).find((o: any) => ['base', 'battlefield'].includes(o.zone) && o.controller === v0.you && b.card(o)?.type === 'Unit') as any;
    const src = s.players[1 - v0.you].legend;
    const item = { id: 'ui-fb-test', kind: 'ability', source: src, controller: 1 - v0.you, targets: [[mine.id]], choices: {}, pending: true };
    const pend = structuredClone(v0); pend.state.chain.push(item); pend.pending = { kind: 'chooseTargets', player: 1 - v0.you, prompt: 'x' }; pend.legal = [];
    b.onView(pend, []); await new Promise(res => setTimeout(res, 400));
    const during = document.querySelectorAll('.tgt-flash, .tgt-links .tgt-line').length;
    const fin = structuredClone(pend); fin.state.chain[fin.state.chain.length - 1].pending = false;
    b.onView(fin, []); await new Promise(res => setTimeout(res, 400));
    const after = { flash: document.querySelectorAll('.table .tgt-flash').length, line: document.querySelectorAll('.tgt-links .tgt-line.flash').length, target: !!document.querySelector(`.table [data-obj="${mine.id}"].tgt-flash`) };
    return { during, after };
  });
  assert.equal(res.during, 0, 'nothing shown while the opponent is still choosing');
  assert.ok(res.after.target && res.after.line === 1, `finalized target flashed: ${JSON.stringify(res.after)}`);
  await shot(page, 'feedback-opponent-target');
  // restore the real view
  await page.evaluate(() => { const r = (globalThis as any).__riftforge; r.board.onView(r.session.view(), []); });
  assert.deepEqual(errors, []);
  await page.context().close();
});

test('mulligan and the prompt\'s card list use the same pick feedback (glow, ✓ badge, counter)', { timeout: 180_000 }, async () => {
  const g = await scenario(`v.pending.kind === 'mulligan'`, { theme: 'dark' });
  assert.ok(g, 'mulligan');
  const { page, errors } = g!;
  const d = await pending(page);
  await page.waitForTimeout(300);
  assert.equal(await page.locator('.hand .card.targetable').count(), d.opts.length, 'every hand card is selectable');
  await page.locator('.prompt .p-cards > .card').first().click();
  await page.mouse.move(640, 200); await page.waitForTimeout(200);
  assert.equal(await page.locator('.prompt .p-cards > .card.opt .sel-badge').count(), 1, 'the listed card shows a ✓');
  assert.equal(await page.locator('.hand .card.opt-sel').count(), 1, 'and so does the hand card');
  assert.match(await page.locator('[data-testid="sel-count"]').innerText(), /Selected 1 \/ up to 2/);
  await shot(page, 'feedback-mulligan');
  assert.deepEqual(errors, []);
  await page.context().close();
});
