// The declared card facts (src/engine/facts.ts) are part of what the schema-v3 columns cf:turn*, cf:memo*, tag:hit* MEAN.
// Since 2026-12-27 the schema-v3 hash covers them (src/ai/encode/wire.ts schemaHashOf; review R3 2026-12-24, S3: before,
// the hash was over column NAMES only, so a net trained with one set of declarations was accepted by a process that had
// another: a script edit, a checkout without the declareFact lines such as the website branch, or two declarations
// swapping slots with the load order. The columns would then be read wrongly, or be zero, with no refusal anywhere).
// So changing a declaration is a schema change like any other: the trainer, the inference server and the page refuse
// the old net. This test pins the registry so that such a change is made on purpose, with a CHANGELOG line, and it
// checks that the v3 hash moves with every part of a declaration while the v1 and v2 hashes never read the registry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../../../src/cards/scripts/index.ts';
import { allDeclaredFacts, factsSignature, FACT_SLOTS } from '../../../src/engine/facts.ts';
import { schema, schemaHash, schemaHashOf, SCHEMA_VERSION, V3 } from '../../../src/ai/encode/index.ts';
import { runFileUnderSchema } from './_v2.ts';

const PINNED = [
  'rad-015-167|counts|B7:akaliMoves:{self}|count|cap 2|public|turn0',
  'rad-070-167|counts|playedToBf:{controller}|flag|cap -|public|turn0',   // the engine's counter (restart-2 tree: the audit made the card read it)
  'sfd-199-221|turnFacts|B8:explorer:{controller}|count|cap 4|public|turn0',
  'unl-138-219|memo|{self}:namedTag|tag|cap -|public|memo0',
];

test('declared card facts: the registry is the pinned one (card, store, key, kind, cap, visibility, slot)', () => {
  const got = allDeclaredFacts().map(d => `${d.card}|${d.store}|${d.key}|${d.kind}|cap ${d.cap ?? '-'}|${d.vis}|${d.lasting ? 'memo' : 'turn'}${d.slot}`).sort();
  assert.deepEqual(got, PINNED);
  assert.equal(FACT_SLOTS, 2);
  // a slot is given by the order the declarations of one card load in: with at most one fact per card and lifetime the
  // order cannot matter. A second one on some card makes the slot depend on the import order of the script files.
  const perCard = new Map<string, number>();
  for (const d of allDeclaredFacts()) { const k = `${d.card}|${d.lasting}`; perCard.set(k, (perCard.get(k) ?? 0) + 1); }
  for (const [k, n] of perCard) assert.equal(n, 1, `${k}: ${n} declared facts of one lifetime on one card (slot order now depends on the script load order: pin it here)`);
});

test(`schema v${SCHEMA_VERSION}: ${V3 ? 'the hash covers every part of every declared fact' : 'the hash does not read the declared facts'}`, () => {
  const sig = factsSignature();
  assert.deepEqual(sig, PINNED);
  if (!V3) {
    // v1 / v2 have no cf:* or tag:hit* column: their hashes are over the names only, as they always were
    assert.equal(schemaHash(), schemaHashOf(null));
    assert.ok(!('facts' in schema()));
    return;
  }
  assert.equal(schemaHash(), schemaHashOf(sig));
  assert.deepEqual((schema() as unknown as { facts: { slots: number; declared: string[] } }).facts, { slots: FACT_SLOTS, declared: PINNED });
  const seen = new Set([schemaHash()]);
  const differs = (lines: string[], what: string) => { const h = schemaHashOf(lines); assert.ok(!seen.has(h), `the hash did not move: ${what}`); seen.add(h); };
  differs([], 'no declarations at all (a checkout without the declareFact lines)');
  differs(sig.slice(1), 'one declaration missing');
  differs([...sig, 'xyz-001-001|turnFacts|X:{controller}|count|cap 4|public|turn0'], 'one declaration more');
  // every field of one declaration: card, store, key, kind, cap, visibility, slot
  const f = sig[2].split('|');
  for (const [i, v] of [[0, 'sfd-198-221'], [1, 'counts'], [2, 'B8:explorer:{self}'], [3, 'flag'], [4, 'cap 5'], [5, 'controller'], [6, 'turn1']] as const) {
    const g = [...f]; g[i] = v; differs([sig[0], sig[1], g.join('|'), sig[3]], `field ${i} of ${sig[2]} -> ${v}`);
  }
  assert.notEqual(schemaHashOf(null), schemaHash(), 'the names-only hash (what a v3 process computed before 2026-12-27)');
});

if (SCHEMA_VERSION === 1) {
  runFileUnderSchema('declared facts and the hash', import.meta.url, '2');
  runFileUnderSchema('declared facts and the hash', import.meta.url, '3');
}
