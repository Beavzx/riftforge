// The declared card facts (src/engine/facts.ts) are part of what the schema-v3 columns cf:turn*, cf:memo*, tag:hit* MEAN,
// and nothing else pins them: schemaHash() (src/ai/encode/wire.ts) covers column NAMES only, so a net trained with one
// set of declarations is accepted by a process that has another (a script edit, a checkout without the declareFact
// lines such as the website branch, or two declarations swapping slots with the load order). The columns would then
// be read wrongly, or be zero, with no refusal anywhere (review R3, 2026-12-24).
// This test pins the registry. Changing a declaration is a change to the net's inputs: do it on purpose, with a
// CHANGELOG line, and decide what it means for the live net (a new fact on a card that had none is additive; changing
// the key, kind, cap or slot of an existing one changes what a trained column means).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../../../src/cards/scripts/index.ts';
import { allDeclaredFacts, FACT_SLOTS } from '../../../src/engine/facts.ts';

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
