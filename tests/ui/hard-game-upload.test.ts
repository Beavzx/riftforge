// HARD-LOG (playwright): a game vs "Hard — trained net" with a trained-net bot deck is written to the site's database
// (games/<id>) when it ends; a hotseat game is not. (Hard is the only bot since 2026-11-30.) The page's db capability is faked (window.claude).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, type Browser } from 'playwright';
import { serveDist } from '../fixtures/serve';
import { SHIPPED_STEP } from '../fixtures/shipped-net.ts';

let browser: Browser; let srv: Awaited<ReturnType<typeof serveDist>>;
before(async () => { srv = await serveDist('dist'); browser = await chromium.launch(); });
after(async () => { await browser?.close(); await srv?.close(); });

const FAKE = `window.__dbw=[];window.claude={use:async n=>{await new Promise(r=>setTimeout(r,30));if(n==='db')return{doc:p=>({set:async d=>{window.__dbw.push({path:p,status:d.status,result:d.result,level:d.level,botDeck:d.botDeck,actions:d.record&&d.record.actions.length,step:d.step})}})};return null}};`;

async function play(mode: 'bot' | 'hotseat') {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(FAKE);
  await page.goto(srv.url); await page.waitForSelector('[data-testid="play-bot"]');
  await page.click(mode === 'bot' ? '[data-testid="play-bot"]' : '[data-testid="play-hotseat"]');
  await page.waitForFunction(() => { const s = (window as any).__riftforge?.session; return s && s.state && s.state.pending; }, null, { timeout: 60000 });
  await page.evaluate(() => (window as any).__riftforge.session.act({ type: 'concede', player: 0 }));
  await page.waitForTimeout(1500);
  const w = await page.evaluate(() => (window as any).__dbw);
  return { w, errors, page };
}

test('Hard + trained-net deck: the finished game is uploaded once', { timeout: 180000 }, async () => {
  const { w, errors } = await play('bot');
  assert.deepEqual(errors, []);
  assert.equal(w.length, 1, JSON.stringify(w));
  assert.match(w[0].path, /^games\/\d{8}T\d{6}-[a-z0-9]+$/);
  assert.equal(w[0].status, 'finished'); assert.equal(w[0].result, 'bot won'); assert.equal(w[0].level, 'neural');
  assert.match(String(w[0].botDeck), /^Trained-net deck/);
  assert.equal(w[0].step, SHIPPED_STEP);
});

test('hotseat (no bot): nothing is uploaded', { timeout: 180000 }, async () => {
  const { w, errors } = await play('hotseat');
  assert.deepEqual(errors, []);
  assert.equal(w.length, 0);
});
