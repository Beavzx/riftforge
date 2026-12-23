// Engine audit 2026-12 (docs/engine-audit-2026-12.md): a short run of tools/audit-rollbacks.ts as a standing check of CLAUDE.md's
// "Rollbacks" rule. In games between decks of the training pool, every listed play, ability and hide is tried on the side and its
// decision tree walked: none may be undone at once ("immediate") or have no way to be completed ("impossible").
// A choice inside a play that undoes it while other choices complete it ("dead end") is reported by the tool but not asserted
// here: one is known and left open (Bellows Breath on two Deflect units, N1 in the audit).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '../../../..');

// Five games in which the 6,000-game run on the engine before the fixes found one, and three more. On d074c95 this test fails:
// Baron Nashor at Hunters' Circle (game 6196), Falling Star (1674) and Defiant Dance (5018) are undone at once, Void Assault
// (6791) can't be completed. (1984 is the game of the Switcheroo / Sandswept Tomb finding.)
const GAMES = [6196, 1674, 5018, 1984, 6791, 424200, 424201, 424202];

test(`pool games: no listed play, ability or hide is undone at once or impossible to complete (${GAMES.length} games)`, () => {
  const out = mkdtempSync(join(tmpdir(), 'audit-listed-'));
  try {
    execFileSync(process.execPath, ['--import', 'tsx', 'tools/audit-rollbacks.ts', '--seeds', GAMES.join(','), '--sample', '0.5', '--out', out], { cwd: ROOT, stdio: 'pipe' });
    const rep = JSON.parse(readFileSync(join(out, 'part-0.json'), 'utf8')) as {
      games: number; explored: number; errors: Record<string, number>; immediate: Record<string, unknown>; impossible: Record<string, unknown>;
    };
    assert.equal(rep.games, GAMES.length);
    assert.ok(rep.explored > 1000, `listed actions walked: ${rep.explored}`);
    assert.deepEqual(rep.errors, {}, 'no engine error');
    assert.deepEqual(Object.keys(rep.immediate), [], 'listed, then undone at once');
    assert.deepEqual(Object.keys(rep.impossible), [], 'listed, but every way to complete it is undone');
  } finally { rmSync(out, { recursive: true, force: true }); }
});
