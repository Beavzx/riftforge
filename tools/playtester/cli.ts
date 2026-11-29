// PLAYTESTER CLI — plays the real client in headless Chromium like a human and checks progress, intent = outcome,
// information on screen / hidden information, and online consistency.
//   npm run playtest -- --games 20 --mode both --seed 1 [--minutes 30] [--parallel 3] [--legend "Dark Child"] [--card ogn-001-298]
//   modes: local (vs Easy bot and hotseat, both seats clicked), online (host + guest contexts over a lossy fake room), both
//   --sweep        decks stacked with never-played cards (3 copies, cheapest enablers, the driver favours and keeps them)
//   --afford R     share of decisions checked for unreachable legal actions (tests/fixtures/ui-affordances.ts; default .12)
//   --turn-cap T   concede through the game menu after turn T+4 (default 22); --fresh: don't merge out/coverage.json
// Output: tools/playtester/out/<kind>-<hash>/ per distinct failure (screenshot, view.json, clicks.json, replay.json,
// finding.json), out/coverage.json + out/coverage.md, out/summary.json + out/findings.md. Rebuild dist first:
//   node --experimental-strip-types tools/bundle.ts
import { mkdirSync, writeFileSync, readdirSync, readFileSync, existsSync, mkdtempSync, copyFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { serveDist } from '../../tests/fixtures/serve.ts';
import { DeckRotation, makeRng, ROOT } from './decks.ts';
import { Coverage, loadCoverage, writeCoverage } from './coverage.ts';
import { runGame, saveFailures, type GameOpts, type GameResult, type RunCtx } from './game.ts';

export interface PlaytestOpts { games: number; mode: 'local' | 'online' | 'both'; seed: number; legend?: string; card?: string; minutes: number; parallel: number; out: string; quiet?: boolean; mergeCoverage?: boolean; onlineEvery?: number; turnCap?: number; sweep?: boolean; affordRate?: number }

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? 'true' : v;
}

export async function playtest(o: PlaytestOpts): Promise<{ results: GameResult[]; ctx: RunCtx; summary: Record<string, unknown> }> {
  mkdirSync(o.out, { recursive: true });
  // serve a snapshot of dist/: the harness's engine copy is the source as loaded now, so a rebuild of dist/ during the run
  // (others working in parallel) must not change the page's engine under it
  const snap = mkdtempSync(join(tmpdir(), 'pt-dist-'));
  for (const f of readdirSync(join(ROOT, 'dist'))) { const src = join(ROOT, 'dist', f); if (f === 'atlas') symlinkSync(src, join(snap, f)); else try { copyFileSync(src, join(snap, f)); } catch { symlinkSync(src, join(snap, f)); } }
  const srv = await serveDist(snap);
  const browser = await chromium.launch();
  const cov = new Coverage();
  const covFile = join(o.out, 'coverage.json');
  if (o.mergeCoverage) { const old = loadCoverage(covFile); if (old) cov.merge(old); }
  const logLines: string[] = [];
  const ctx: RunCtx = { url: srv.url, outDir: o.out, coverage: cov, failures: new Map(), log: s => { logLines.push(s); if (!o.quiet) console.log(s); } };
  // previously saved failures of this out dir dedupe too (count only)
  if (existsSync(o.out)) for (const d of readdirSync(o.out)) { const f = join(o.out, d, 'finding.json'); if (existsSync(f)) { try { const x = JSON.parse(readFileSync(f, 'utf8')); ctx.failures.set(x.hash, { ...x, dir: join(o.out, d), count: x.count ?? 1, games: x.games ?? [] }); } catch { /* */ } } }
  const known0 = new Set(ctx.failures.keys());
  const r = makeRng(o.seed);
  const rot = new DeckRotation(makeRng(o.seed * 7 + 3));
  const t0 = Date.now();
  const deadline = t0 + o.minutes * 60_000;
  const results: GameResult[] = [];
  let next = 0;
  const plan = (i: number): GameOpts => {
    const onlineEvery = o.onlineEvery ?? 3;
    const mode = o.mode === 'online' ? 'online' : o.mode === 'local' ? (i % 3 === 2 ? 'hotseat' : 'bot') : (i % onlineEvery === onlineEvery - 1 ? 'online' : i % 2 ? 'hotseat' : 'bot');
    for (const id of Object.keys(cov.d.played)) rot.played.add(id);
    const sw = o.sweep ? [rot.sweep(), rot.sweep()] : null;
    const a = sw ? sw[0] : rot.next({ legend: o.legend, card: o.card });
    const b = sw ? sw[1] : rot.next(o.card && r() < 0.5 ? { card: o.card } : {});
    const g = makeRng(o.seed * 1000 + i);
    return {
      id: `g${o.seed}-${i}`, mode, ptSeed: o.seed * 1000 + i, decks: [a, b], manualPay: g() < 0.4, bfSel: g() < 0.3 ? 'random' : 'choose',
      drop: mode === 'online' ? 0.1 + g() * 0.1 : 0, viewport: g() < 0.75 ? { width: 1280, height: 800 } : { width: 1440, height: 900 },
      maxSteps: 1400, maxMs: (mode === 'online' ? 14 : 9) * 60_000, turnCap: o.turnCap ?? 22,
      favour: o.card ? [o.card] : sw ? [...sw[0].must, ...sw[1].must] : [], affordRate: o.affordRate,
    };
  };
  const worker = async (w: number) => {
    while (next < o.games && Date.now() < deadline) {
      const i = next++;
      let go: GameOpts;
      try { go = plan(i); } catch (e) { ctx.log(`deck generation failed: ${(e as Error).message}`); continue; }
      const res = await runGame(browser, ctx, go, makeRng(go.ptSeed));
      results.push(res);
      for (const p of [go.decks[0].deck.main, go.decks[1].deck.main]) void p;
      ctx.log(`[w${w}] ${res.id} ${res.mode.padEnd(7)} ${res.ended.padEnd(18)} winner=${res.winner} turns=${res.turns} decisions=${res.steps} actions=${res.actions} ${(res.ms / 1000).toFixed(0)}s findings=${res.findings} fallbacks=${res.fallbacks} | ${go.decks[0].name} vs ${go.decks[1].name}`);
      if (results.length % 5 === 0) { writeCoverage(cov, covFile, join(o.out, 'coverage.md')); saveFailures(ctx); }
    }
  };
  await Promise.all(Array.from({ length: o.parallel }, (_, w) => worker(w)));
  const hours = (Date.now() - t0) / 3600_000;
  const by = (m: string) => results.filter(x => (m === 'local' ? x.mode !== 'online' : x.mode === m));
  const summary = {
    date: new Date().toISOString(), seed: o.seed, minutes: +(hours * 60).toFixed(1), parallel: o.parallel,
    games: results.length, local: by('local').length, online: by('online').length, finished: results.filter(x => x.winner !== null).length,
    gamesPerHour: +(results.length / hours).toFixed(1), decisions: results.reduce((s, x) => s + x.steps, 0), actions: results.reduce((s, x) => s + x.actions, 0),
    fallbacks: results.reduce((s, x) => s + x.fallbacks, 0),
    failures: [...ctx.failures.values()].map(f => ({ kind: f.kind, msg: f.msg.slice(0, 240), soft: f.soft, count: f.count, games: f.games.length, dir: f.dir.replace(ROOT + '/', ''), new: !known0.has(f.hash) })),
    results,
  };
  writeCoverage(cov, covFile, join(o.out, 'coverage.md'), { gamesPerHour: summary.gamesPerHour, decisionsDriven: summary.decisions });
  saveFailures(ctx);
  writeFileSync(join(o.out, 'summary.json'), JSON.stringify(summary, null, 1));
  const F = summary.failures.sort((a, b) => Number(a.soft) - Number(b.soft) || b.count - a.count);
  writeFileSync(join(o.out, 'findings.md'), ['# Playtester findings (this out dir)', '', `${summary.games} games (${summary.local} local, ${summary.online} online) in ${summary.minutes} min, ${summary.gamesPerHour} games/h, ${summary.decisions} decisions driven through the UI.`, '',
    ...F.map(f => `- ${f.soft ? '(soft) ' : ''}**${f.kind}** ×${f.count}: ${f.msg} — \`${f.dir}\``)].join('\n') + '\n');
  await browser.close(); await srv.close();
  return { results, ctx, summary };
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const mode = (arg('mode', 'both') as PlaytestOpts['mode']);
  const o: PlaytestOpts = {
    games: Number(arg('games', '20')), mode, seed: Number(arg('seed', String(1 + Math.floor(Math.random() * 1e5)))),
    legend: arg('legend'), card: arg('card'), minutes: Number(arg('minutes', '600')), parallel: Number(arg('parallel', '3')),
    out: arg('out', join(ROOT, 'tools/playtester/out'))!, mergeCoverage: arg('fresh') !== 'true', turnCap: arg('turn-cap') ? Number(arg('turn-cap')) : undefined, sweep: arg('sweep') === 'true',
    affordRate: arg('afford') ? Number(arg('afford')) : undefined,
  };
  console.log(`playtest: ${o.games} games, mode ${o.mode}, seed ${o.seed}, ${o.parallel} in parallel${o.legend ? ', legend ' + o.legend : ''}${o.card ? ', card ' + o.card : ''}`);
  playtest(o).then(({ summary }) => {
    const s = summary as { games: number; gamesPerHour: number; failures: { soft: boolean; new: boolean }[] };
    console.log(`\n${s.games} games, ${s.gamesPerHour} games/h; ${s.failures.filter(f => !f.soft).length} hard / ${s.failures.filter(f => f.soft).length} soft distinct findings (${s.failures.filter(f => f.new).length} new). See ${o.out}/findings.md, coverage.md`);
    process.exit(0);
  }).catch(e => { console.error(e); process.exit(1); });
}
