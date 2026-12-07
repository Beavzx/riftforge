// Schema v2 exactness (epyc-3 spec §3.4 level 1) and v1 isolation.
// - v1 (this process by default): the 64 frames of tests/ai/encode/fixtures/v1-main.bin, recorded on main's encoder before
//   any v2 change, are reproduced byte for byte, and the three frames of each of the 2,000 fixture positions hash as
//   recorded; python/riftnet/schema.json and card_table.f32 are what the encoder exports, byte for byte, even with the v2
//   data files present.
// - v2 (child process): the same frames with the extension columns cut are the recorded v1 frames; names extend v1's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, mkdirSync, copyFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { checkFixture, loadFixture } from '../../../tools/schema-fixture.ts';
import { schema, schemaHash, staticTable, cardIndex, encodeObservation, packObs, unpackObs, ENCODER_VERSION, GLOBAL, ENTITY, ACTION,
  GLOBAL_V2_EXT, ENTITY_V2_EXT, ACTION_V2_EXT, V2 } from '../../../src/ai/encode/index.ts';
import { ROOT } from '../../../src/ai/encode/cards.ts';
import { REAL_STATIC, runFileUnderV2 } from './_v2.ts';

const V1_SCHEMA = JSON.parse(readFileSync(join(ROOT, 'python/riftnet/schema.json'), 'utf8'));
const LIMIT = process.env.SCHEMA_FIXTURE_LIMIT ? Number(process.env.SCHEMA_FIXTURE_LIMIT) : undefined;

test(`level 1 exactness: 2,000 fixture positions x 3 frames + 64 byte frames (schema v${ENCODER_VERSION}${V2 ? ', extension cut' : ''})`, () => {
  const f = loadFixture();
  assert.equal(f.positions.length, 2000);
  const r = checkFixture(f, { limit: LIMIT });
  assert.deepEqual(r.errors.slice(0, 10), [], `${r.errors.length} mismatches`);
  if (LIMIT === undefined) { assert.equal(r.checked, 2000); assert.equal(r.binChecked, 64); }
  console.log(`# exactness v${ENCODER_VERSION}: ${r.checked} positions, ${r.binChecked} byte frames`);
});

test('fixture covers the categories of spec §3.4', () => {
  const pc: Record<string, number> = {};
  for (const p of loadFixture().positions) for (const c of p.cats) pc[c] = (pc[c] ?? 0) + 1;
  for (const [c, q] of Object.entries({ chainTgt: 200, answered: 100, token: 200, equip: 50, usedOPT: 100 })) assert.ok((pc[c] ?? 0) >= q, `${c}: ${pc[c]} < ${q}`);
});

if (!V2) {
  test('v1: schema(), python/riftnet/schema.json and card_table.f32 are unchanged (byte for byte)', () => {
    const s = schema(); const st = staticTable();
    assert.equal(s.schemaHash, 2349895024);
    assert.equal(ENCODER_VERSION, 1);
    assert.deepEqual([GLOBAL.dim, ENTITY.dim, ACTION.dim, st.dim], [167, 108, 152, 154]);
    const text = JSON.stringify({ ...s, cards: { ...s.cards, ids: cardIndex().ids, tableFile: 'card_table.f32' } }, null, 1) + '\n';
    assert.equal(text, readFileSync(join(ROOT, 'python/riftnet/schema.json'), 'utf8'));
    assert.ok(Buffer.from(st.rows.buffer, st.rows.byteOffset, st.rows.byteLength).equals(readFileSync(join(ROOT, 'python/riftnet/card_table.f32'))));
    assert.ok(!('baseDims' in s) && !('bfSlotColumns' in s) && !('tableSha256' in s.cards));
  });

  test('v1 ignores the v2 data files: a root with card-effect-features.json + card-text-embeddings.json exports the same schema', () => {
    // a scratch RIFTFORGE_ROOT with cards.json, the card index and both v2 data files (WP2's when present, else the stubs)
    const dir = mkdtempSync(join(tmpdir(), 'rf-v1iso-'));
    try {
      mkdirSync(join(dir, 'data'));
      symlinkSync(join(ROOT, 'data/cards.json'), join(dir, 'data/cards.json'));
      copyFileSync(join(ROOT, 'data/encode-card-index.json'), join(dir, 'data/encode-card-index.json'));
      const src = REAL_STATIC ? { fx: join(ROOT, 'data/card-effect-features.json'), te: join(ROOT, 'data/card-text-embeddings.json') }
        : { fx: join(ROOT, 'tests/ai/encode/fixtures/stub-card-effect-features.json'), te: join(ROOT, 'tests/ai/encode/fixtures/stub-card-text-embeddings.json') };
      copyFileSync(src.fx, join(dir, 'data/card-effect-features.json'));
      copyFileSync(src.te, join(dir, 'data/card-text-embeddings.json'));
      const code = `import('${join(ROOT, 'src/ai/encode/index.ts')}').then(m => { const s = m.schema(); const st = m.staticTable();
        process.stdout.write(JSON.stringify({ s, sha: require('node:crypto').createHash('sha256').update(new Uint8Array(st.rows.buffer, st.rows.byteOffset, st.rows.byteLength)).digest('hex') })); })`;
      const env: NodeJS.ProcessEnv = { ...process.env, RIFTFORGE_ROOT: dir }; delete env.RIFTFORGE_SCHEMA; delete env.RIFTFORGE_CARD_EFFECTS; delete env.RIFTFORGE_CARD_TEXT_EMB;
      const r = spawnSync(process.execPath, ['--import', 'tsx', '-e', code], { cwd: ROOT, env, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      const out = JSON.parse(r.stdout);
      const { ids, tableFile, ...cards } = V1_SCHEMA.cards; void ids; void tableFile;
      assert.deepEqual(out.s, { ...V1_SCHEMA, cards });
      assert.equal(out.sha, createHash('sha256').update(readFileSync(join(ROOT, 'python/riftnet/card_table.f32'))).digest('hex'));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  runFileUnderV2('schema-v2 exactness', import.meta.url);
} else {
  test('v2: every layout is the v1 layout plus the extension columns of spec §3.2, appended', () => {
    const s = schema() as ReturnType<typeof schema> & { baseDims: Record<string, number>; cards: { tableSha256: string; staticSources: unknown } };
    assert.equal(ENCODER_VERSION, 2);
    assert.deepEqual(GLOBAL.names, [...V1_SCHEMA.global.names, ...GLOBAL_V2_EXT]);
    assert.deepEqual(ENTITY.names, [...V1_SCHEMA.entity.names, ...ENTITY_V2_EXT]);
    assert.deepEqual(ACTION.names, [...V1_SCHEMA.action.names, ...ACTION_V2_EXT]);
    assert.deepEqual([GLOBAL.dim, ENTITY.dim, ACTION.dim], [187, 136, 153]);
    assert.deepEqual(s.cards.staticNames.slice(0, 154), V1_SCHEMA.cards.staticNames);
    const st = staticTable(); const fxN = st.sources!.effects.nNames;
    assert.ok(s.cards.staticNames.slice(154, 154 + fxN).every((n: string) => n.startsWith('fx:')));
    assert.deepEqual(s.cards.staticNames.slice(154 + fxN), [...Array.from({ length: st.textDim }, (_, i) => `textEmb:${i}`), 'textEmb:none']);
    assert.deepEqual(s.baseDims, { G: 167, F: 108, A: 152, S: 154 });
    assert.equal(s.cards.nRows, V1_SCHEMA.cards.nRows);
    assert.deepEqual(s.ptrRoles, V1_SCHEMA.ptrRoles); assert.equal(s.maxPtrs, V1_SCHEMA.maxPtrs);
    assert.notEqual(schemaHash(), V1_SCHEMA.schemaHash);
    assert.match(s.cards.tableSha256, /^[0-9a-f]{64}$/);
    // pad and unknown rows stay all zeros; the v1 part of every card row equals the v1 table
    const v1t = new Float32Array(new Uint8Array(readFileSync(join(ROOT, 'python/riftnet/card_table.f32'))).buffer);
    for (let r = 0; r < st.nRows; r++) for (let j = 0; j < 154; j++) assert.equal(st.rows[r * st.dim + j], v1t[r * 154 + j]);
    for (let j = 0; j < 2 * st.dim; j++) assert.equal(st.rows[j], 0);
    // no extension column indexes a battlefield slot (the slot-swap map is the v1 one)
    for (const n of [...GLOBAL_V2_EXT, ...ENTITY_V2_EXT, ...ACTION_V2_EXT]) assert.ok(!/bf\d/.test(n), n);
  });

  test('v2: frame header carries version 2 and the v2 hash; round trip', () => {
    const f = loadFixture(); let done = false;
    checkFixture(f, { limit: 1, onPosition: (_pi, g, frames) => {
      const u32 = new Uint32Array(frames[0].buffer, frames[0].byteOffset, 11);
      assert.equal(u32[1], 2); assert.equal(u32[2], schemaHash()); assert.deepEqual([u32[7], u32[8], u32[9]], [187, 136, 153]);
      const o = encodeObservation(g, g.pending!.player); const u = unpackObs(packObs(o, { n: 0, feats: new Float32Array(0), ptrIdx: new Int32Array(0), ptrRole: new Int32Array(0), ptrVal: new Float32Array(0) }));
      assert.deepEqual(Array.from(u.global), Array.from(o.global)); done = true;
    } });
    assert.ok(done);
  });

  test('v2: python/riftnet/schema-v2.json and card_table-v2.f32 are current (when WP2\'s data files are present)', (t) => {
    if (!REAL_STATIC || process.env.RIFTFORGE_CARD_EFFECTS) { t.skip('data/card-effect-features.json or card-text-embeddings.json missing (stub run)'); return; }
    const f = join(ROOT, 'python/riftnet/schema-v2.json');
    assert.ok(existsSync(f), 'run: tsx tools/encode-schema.ts');
    const s = schema(); const st = staticTable();
    const text = JSON.stringify({ ...s, cards: { ...s.cards, ids: cardIndex().ids, tableFile: 'card_table-v2.f32' } }, null, 1) + '\n';
    assert.equal(readFileSync(f, 'utf8'), text, 'python/riftnet/schema-v2.json is stale: run tsx tools/encode-schema.ts');
    assert.ok(Buffer.from(st.rows.buffer, st.rows.byteOffset, st.rows.byteLength).equals(readFileSync(join(ROOT, 'python/riftnet/card_table-v2.f32'))), 'card_table-v2.f32 is stale');
  });
}
