// NEURAL-BOT: the Hard bot's speed in a real browser (Chromium, single-threaded WASM) per sims setting: bot vs bot (net vs rules)
// in the page, from a built dist/. Run: npm run bundle && node --import tsx tools/neural-wasm-speed.ts [decisions per setting]
import { chromium } from 'playwright';
import { serveDist } from '../tests/fixtures/serve.ts';
process.chdir(new URL('..', import.meta.url).pathname);
const srv = await serveDist('dist');
const browser = await chromium.launch();
const N = +(process.argv[2] ?? 40);
for (const sims of [16, 32, 96]) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  await page.addInitScript(`localStorage.setItem('riftforge.botvbotLevels', JSON.stringify(['neural','rules'])); localStorage.setItem('riftforge.neuralSims', '${sims}');`);
  await page.goto(srv.url);
  await page.waitForSelector('[data-testid="play-botvbot"]');
  await page.click('[data-testid="play-botvbot"]');
  await page.waitForFunction(() => (globalThis as any).__riftforge?.session?.ai);
  const t0 = Date.now();
  await page.waitForFunction((n) => { const S = (globalThis as any).__riftforge.session; return S.aiAnswered[0] + S.aiFellBack[0] >= n || S.state.winner !== null; }, N, { timeout: 1_800_000, polling: 500 });
  const r = await page.evaluate(() => { const S = (globalThis as any).__riftforge.session; return { t: S.ai.timings as number[], a: S.aiAnswered[0], f: S.aiFellBack[0], mode: S.aiMode(), step: S.ai.lastStats.get(0)?.neural?.step }; });
  const t = r.t.slice(1).sort((a, b) => a - b), q = (p: number) => t[Math.min(t.length - 1, Math.floor(p * t.length))];
  console.log(`wasm sims ${sims}: mode ${r.mode} step ${r.step}, ${r.a} answered, ${r.f} fallbacks; first (load) ${r.t[0]?.toFixed(0)} ms; ms/decision mean ${(t.reduce((a, b) => a + b, 0) / t.length).toFixed(0)} p50 ${q(0.5)?.toFixed(0)} p90 ${q(0.9)?.toFixed(0)} max ${t.at(-1)?.toFixed(0)}; ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  await ctx.close();
}
await browser.close(); await srv.close();
