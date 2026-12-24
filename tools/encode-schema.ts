// ENCODE: export the encoder schema + static card table for the Python side, and persist the card index.
//   tsx tools/encode-schema.ts            -> data/encode-card-index.json, python/riftnet/schema.json, python/riftnet/card_table.f32
//                                            (schema v1), then python/riftnet/schema-v2.json + card_table-v2.f32 (schema v2,
//                                            in a child process with RIFTFORGE_SCHEMA=2; skipped with a warning while
//                                            data/card-effect-features.json / card-text-embeddings.json are missing)
//   tsx tools/encode-schema.ts --frames N -> also python/tests/fixtures/frames.bin (N length-prefixed RFO1 frames, v1)
//   RIFTFORGE_SCHEMA=2 tsx tools/encode-schema.ts   -> only the v2 files
//   RIFTFORGE_SCHEMA=3 tsx tools/encode-schema.ts   -> only python/riftnet/schema-v3.json (schema v3 uses the v2 card table)
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { schema, cardIndex, staticTable, encodeObservation, encodeActions, packObs, withLength, SCHEMA_VERSION } from '../src/ai/encode/index.ts';
import { ROOT, CARD_INDEX_FILE, CARD_TEXT_EMB_FILE, encodeCardDb } from '../src/ai/encode/cards.ts';
import { randomGameStates } from '../tests/ai/encode/_games.ts';

const ix = cardIndex();
writeFileSync(CARD_INDEX_FILE, JSON.stringify({ note: 'ENCODE: append-only card order for the learned embedding (index = position + 2). Never reorder or delete.', ids: ix.ids }, null, 0) + '\n');
const py = join(ROOT, 'python/riftnet'); mkdirSync(py, { recursive: true });

if (SCHEMA_VERSION === 3) {
  // schema v3 (docs/ai/schema-v3-spec.md, a prototype): the v2 static table as it is, further global / entity columns
  const s = schema(); const st = staticTable();
  if (!Buffer.from(st.rows.buffer, st.rows.byteOffset, st.rows.byteLength).equals(readFileSync(join(py, 'card_table-v2.f32')))) throw new Error('card_table-v2.f32 is stale: run RIFTFORGE_SCHEMA=2 tsx tools/encode-schema.ts first');
  writeFileSync(join(py, 'schema-v3.json'), JSON.stringify({ ...s, cards: { ...s.cards, ids: ix.ids, tableFile: 'card_table-v2.f32' } }, null, 1) + '\n');
  console.log(`schema v3 ${s.schemaHash}: global ${s.global.dim}, entity ${s.entity.dim}, action ${s.action.dim}, ptrs ${s.maxPtrs}, cards ${st.nRows} x ${st.dim} (the v2 table)`);
  process.exit(0);
}
if (SCHEMA_VERSION === 2) {
  const s = schema() as ReturnType<typeof schema> & { cards: { tableSha256: string } }; const st = staticTable();
  writeFileSync(join(py, 'schema-v2.json'), JSON.stringify({ ...s, cards: { ...s.cards, ids: ix.ids, tableFile: 'card_table-v2.f32' } }, null, 1) + '\n');
  writeFileSync(join(py, 'card_table-v2.f32'), Buffer.from(st.rows.buffer, st.rows.byteOffset, st.rows.byteLength));
  console.log(`schema v2 ${s.schemaHash}: global ${s.global.dim}, entity ${s.entity.dim}, action ${s.action.dim}, ptrs ${s.maxPtrs}, cards ${st.nRows} x ${st.dim} (table sha256 ${s.cards.tableSha256.slice(0, 12)})`);
  // cards of the index without a text vector and not listed as text-less get zeros (spec §4.4: run
  // tools/card-text-embed.py update); a running run never sees the fix, its table is pinned in the run directory
  const te = JSON.parse(readFileSync(CARD_TEXT_EMB_FILE, 'utf8')) as { vectors: Record<string, number[]>; none?: string[] };
  const none = new Set(te.none ?? []); const db = encodeCardDb();
  const noVec = ix.ids.filter(id => db[id] && !te.vectors[id] && !none.has(id));
  if (noVec.length) console.warn(`WARNING: ${noVec.length} cards have no text vector in ${st.sources!.text.file}: ${noVec.slice(0, 8).join(', ')}${noVec.length > 8 ? ', ...' : ''}`);
  process.exit(0);
}

const s = schema(); const st = staticTable();
writeFileSync(join(py, 'schema.json'), JSON.stringify({ ...s, cards: { ...s.cards, ids: ix.ids, tableFile: 'card_table.f32' } }, null, 1) + '\n');
writeFileSync(join(py, 'card_table.f32'), Buffer.from(st.rows.buffer, st.rows.byteOffset, st.rows.byteLength));
console.log(`schema ${s.schemaHash}: global ${s.global.dim}, entity ${s.entity.dim}, action ${s.action.dim}, ptrs ${s.maxPtrs}, cards ${st.nRows} x ${st.dim}`);

const fi = process.argv.indexOf('--frames');
if (fi > 0) {
  const want = Number(process.argv[fi + 1] ?? 8); const chunks: Uint8Array[] = []; const meta: unknown[] = [];
  outer: for (let seed = 1; ; seed++) for (const { g, legal, step } of randomGameStates(seed, 300)) {
    if (step % 37 !== 5) continue;
    const p = g.pending!.player; const o = encodeObservation(g, p); const a = encodeActions(g, p, legal, o);
    chunks.push(withLength(packObs(o, a, chunks.length)));
    meta.push({ tag: chunks.length - 1, nE: o.nEntities, nA: a.n, global0: o.global[0], cardIdx0: o.cardIdx[0], ptr0: a.ptrIdx[0], globalSum: o.global.reduce((x, y) => x + y, 0), entitySum: o.entities.reduce((x, y) => x + y, 0) });
    if (chunks.length >= want) break outer;
  }
  const dir = join(ROOT, 'python/tests/fixtures'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'frames.bin'), Buffer.concat(chunks));
  writeFileSync(join(dir, 'frames.json'), JSON.stringify(meta, null, 1) + '\n');
  console.log(`wrote ${chunks.length} frames`);
}

// schema v2 in its own process (the layouts are fixed per process, src/ai/encode/version.ts)
const r = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url)], { env: { ...process.env, RIFTFORGE_SCHEMA: '2' }, encoding: 'utf8' });
if (r.status === 0) { process.stdout.write(r.stdout); process.stderr.write(r.stderr); }
else if (/Error: schema v2 needs/.test(r.stderr)) console.warn(`WARNING: python/riftnet/schema-v2.json not written: ${/Error: (schema v2 needs [^\n]*)/.exec(r.stderr)![1]}`);
else { process.stderr.write(r.stdout + r.stderr); process.exit(r.status ?? 1); }
// schema v3 likewise (needs the v2 table just written)
if (r.status === 0) {
  const r3 = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url)], { env: { ...process.env, RIFTFORGE_SCHEMA: '3' }, encoding: 'utf8' });
  process.stdout.write(r3.stdout); process.stderr.write(r3.stderr); if (r3.status !== 0) process.exit(r3.status ?? 1);
}
