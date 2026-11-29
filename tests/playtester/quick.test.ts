// PLAYTESTER CI-sized run: ~10 local games (vs the Easy bot and hotseat, every decision clicked through the real client)
// + 2 online games (host and guest in separate browser contexts over a lossy fake room with the real 4 KiB / 40 per s
// limits). Fails on regressions of the bug classes the playtester guards: intent ≠ outcome, engine rejecting what the
// client sent, hidden information on the page, views out of sync with the engine, page errors, stalls. Known open
// client gaps (docs/playtester-findings.md) are printed, not failed.
//   node --import tsx --test --test-concurrency=1 tests/playtester/quick.test.ts      (npm run playtest:quick)
// Needs a built dist/ (node --experimental-strip-types tools/bundle.ts). PT_GAMES / PT_SEED override the size / seed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { playtest } from '../../tools/playtester/cli.ts';

const HARD = /^(intent:|hidden:|view-mismatch|online:guest-view|online:emit-rejected|engine-rejected$|page-error|unhandled-rejection|progress:stalled|progress:no-gameover|harness:setup-mismatch|harness:replay)/;

test('playtester quick run: local + online games through the real client', { timeout: 600_000 }, async () => {
  const out = mkdtempSync(join(tmpdir(), 'playtest-'));
  const games = Number(process.env.PT_GAMES ?? 12);
  const { summary } = await playtest({ games, mode: 'both', onlineEvery: 6, seed: Number(process.env.PT_SEED ?? 7), minutes: 9, parallel: 2, out, quiet: true, turnCap: 14 });
  const s = summary as { games: number; online: number; finished: number; fallbacks: number; failures: { kind: string; msg: string; soft: boolean; count: number }[] };
  for (const f of s.failures) console.log(`${f.soft ? 'soft' : 'FIND'} ${f.kind} x${f.count}: ${f.msg.slice(0, 160)}`);
  console.log(`playtest quick: ${s.games} games (${s.online} online), ${s.finished} finished, ${s.fallbacks} fallbacks; out ${out}`);
  assert.ok(s.games >= Math.min(games, 6), `only ${s.games} games ran`);
  assert.ok(s.online >= 1, 'no online game ran');
  const hard = s.failures.filter(f => !f.soft && HARD.test(f.kind));
  assert.deepEqual(hard.map(f => `${f.kind}: ${f.msg}`), [], `regressions (details in ${out})`);
});
