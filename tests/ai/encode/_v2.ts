// Schema v2 test helpers (epyc-3 spec §3.1): the layouts are fixed per process (RIFTFORGE_SCHEMA, read at load), so a
// test file that needs v2 re-runs itself in a child process when it was started under v1 (the default of `npm test`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../../../src/ai/encode/cards.ts';

const FX = join(ROOT, 'tests/ai/encode/fixtures');
/** WP2's static files when present, else the stub files of the same format (spec §8: WP1 tests with a stub until then) */
export const REAL_STATIC = existsSync(join(ROOT, 'data/card-effect-features.json')) && existsSync(join(ROOT, 'data/card-text-embeddings.json'));
export function v2Env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, RIFTFORGE_SCHEMA: '2', ...extra };
  delete env.NODE_TEST_CONTEXT;   // a nested `node --test` must run its tests itself, not report to this runner
  if (!REAL_STATIC && !process.env.RIFTFORGE_CARD_EFFECTS) {
    env.RIFTFORGE_CARD_EFFECTS = join(FX, 'stub-card-effect-features.json');
    env.RIFTFORGE_CARD_TEXT_EMB = join(FX, 'stub-card-text-embeddings.json');
  }
  return env;
}

/** Run `node --test <file>` in a child process with schema v2 and assert it passes. */
export function runFileUnderV2(name: string, fileUrl: string, extra: Record<string, string> = {}): void {
  test(`${name} (schema v2, child process)`, () => {
    const file = fileURLToPath(fileUrl);
    const r = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap', file], { cwd: ROOT, env: v2Env(extra), encoding: 'utf8', maxBuffer: 64 << 20 });
    assert.equal(r.status, 0, `schema v2 run of ${file} failed:\n${r.stdout.slice(-6000)}\n${r.stderr.slice(-4000)}`);
    const m = /^# pass (\d+)/m.exec(r.stdout);
    assert.ok(m && Number(m[1]) > 0, `schema v2 run of ${file} ran no test:\n${r.stdout.slice(-2000)}`);
  });
}

/** Run `node --test <file>` in a child process under schema `version` ('2' or '3') and assert it passes. */
export function runFileUnderSchema(name: string, fileUrl: string, version: '2' | '3', extra: Record<string, string> = {}): void {
  if (version === '2') { runFileUnderV2(name, fileUrl, extra); return; }
  test(`${name} (schema v${version}, child process)`, () => {
    const file = fileURLToPath(fileUrl);
    const r = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap', file], { cwd: ROOT, env: { ...v2Env(extra), RIFTFORGE_SCHEMA: version }, encoding: 'utf8', maxBuffer: 64 << 20 });
    assert.equal(r.status, 0, `schema v${version} run of ${file} failed:\n${r.stdout.slice(-6000)}\n${r.stderr.slice(-4000)}`);
    const m = /^# pass (\d+)/m.exec(r.stdout);
    assert.ok(m && Number(m[1]) > 0, `schema v${version} run of ${file} ran no test:\n${r.stdout.slice(-2000)}`);
  });
}
