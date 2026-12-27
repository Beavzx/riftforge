// Schema v3 (docs/ai/schema-v3-spec.md §6, level 1): additive over v2, and v2 untouched.
// - v2 (child process): the golden of tools/schema-golden.ts, recorded on main's encoder before any v3 change (45 games
//   of the 20-deck pool, 3,882 decisions x 3 frames), hashes as recorded: the v2 path of the new code is main's.
// - v3 (child process): the same frames with the v3 columns cut are the recorded v2 frames; the v1 fixture cut to the v1
//   columns still is main's v1 encoder; every layout is the v2 layout plus the v3 columns, appended; no v3 column
//   indexes a battlefield slot; python/riftnet/schema-v3.json is current.
// Started under v1 (npm test) it runs itself under v2 and v3. SCHEMA_GOLDEN_GAMES limits the games (default: all 45).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkGolden, loadGolden } from '../../../tools/schema-golden.ts';
import { checkFixture, loadFixture } from '../../../tools/schema-fixture.ts';
import { schema, schemaHash, staticTable, cardIndex, bfSlotColumns, ENCODER_VERSION, GLOBAL, ENTITY, ACTION, GLOBAL_V3_EXT, ENTITY_V3_EXT, V2, V3 } from '../../../src/ai/encode/index.ts';
import { ROOT } from '../../../src/ai/encode/cards.ts';
import { REAL_STATIC, runFileUnderSchema } from './_v2.ts';

const LIMIT = process.env.SCHEMA_GOLDEN_GAMES ? Number(process.env.SCHEMA_GOLDEN_GAMES) : undefined;

if (!V2) {
  runFileUnderSchema('v2 golden: the v2 encoder is main\'s', import.meta.url, '2');
  runFileUnderSchema('schema v3 exactness', import.meta.url, '3');
} else if (!REAL_STATIC || process.env.RIFTFORGE_CARD_EFFECTS) {
  test('schema v3 golden', t => t.skip('data/card-effect-features.json or card-text-embeddings.json missing (stub run): the golden was recorded with the real static table'));
} else {
  test(`golden: 3 frames of every kept decision of the 20-deck games (schema v${ENCODER_VERSION}${V3 ? ', v3 columns cut' : ''})`, () => {
    const f = loadGolden();
    assert.equal(f.recorded.schemaHash, 3747784266);
    const r = checkGolden(f, { limitGames: LIMIT });
    assert.deepEqual(r.errors.slice(0, 10), [], `${r.errors.length} mismatches`);
    if (LIMIT === undefined) assert.equal(r.checked, f.positions.length);
    console.log(`# golden v${ENCODER_VERSION}: ${r.checked} positions x 3 frames`);
  });

  if (V3) {
    const V2S = JSON.parse(readFileSync(join(ROOT, 'python/riftnet/schema-v2.json'), 'utf8'));

    test('v3: every layout is the v2 layout plus the v3 columns, appended; the static table and the action layout are v2\'s', () => {
      const s = schema() as ReturnType<typeof schema> & { baseDims: Record<string, number>; prevDims: Record<string, number>; cards: { tableSha256: string } };
      assert.equal(ENCODER_VERSION, 3);
      assert.deepEqual(GLOBAL.names, [...V2S.global.names, ...GLOBAL_V3_EXT]);
      assert.deepEqual(ENTITY.names, [...V2S.entity.names, ...ENTITY_V3_EXT]);
      assert.deepEqual(ACTION.names, V2S.action.names);
      assert.deepEqual(s.cards.staticNames, V2S.cards.staticNames);
      assert.equal(s.cards.tableSha256, V2S.cards.tableSha256);
      assert.deepEqual(s.baseDims, V2S.baseDims);
      assert.deepEqual(s.prevDims, { G: V2S.global.dim, F: V2S.entity.dim, A: V2S.action.dim, S: V2S.cards.staticDim });
      assert.deepEqual(s.ptrRoles, V2S.ptrRoles); assert.equal(s.maxPtrs, V2S.maxPtrs); assert.equal(s.cards.nRows, V2S.cards.nRows);
      assert.notEqual(schemaHash(), V2S.schemaHash);
      // no v3 column indexes a battlefield slot: the slot-swap map (train.bfSwapProb) is v2's
      for (const n of [...GLOBAL_V3_EXT, ...ENTITY_V3_EXT]) assert.ok(!/bf\d/.test(n), n);
      assert.deepEqual(bfSlotColumns(), V2S.bfSlotColumns);
      assert.equal(new Set(GLOBAL.names).size, GLOBAL.dim); assert.equal(new Set(ENTITY.names).size, ENTITY.dim);
    });

    test('v3 cut to the v1 columns is still main\'s v1 encoder (the home-deck fixture of schema-v2.test.ts)', () => {
      const r = checkFixture(loadFixture(), { limit: process.env.SCHEMA_FIXTURE_LIMIT ? Number(process.env.SCHEMA_FIXTURE_LIMIT) : 400 });
      assert.deepEqual(r.errors.slice(0, 10), [], `${r.errors.length} mismatches`);
    });

    test('v3: python/riftnet/schema-v3.json is current', () => {
      const s = schema();
      const text = JSON.stringify({ ...s, cards: { ...s.cards, ids: cardIndex().ids, tableFile: 'card_table-v2.f32' } }, null, 1) + '\n';
      assert.equal(readFileSync(join(ROOT, 'python/riftnet/schema-v3.json'), 'utf8'), text, 'python/riftnet/schema-v3.json is stale: run RIFTFORGE_SCHEMA=3 tsx tools/encode-schema.ts');
      const st = staticTable();
      assert.ok(Buffer.from(st.rows.buffer, st.rows.byteOffset, st.rows.byteLength).equals(readFileSync(join(ROOT, 'python/riftnet/card_table-v2.f32'))));
    });
  }
}
