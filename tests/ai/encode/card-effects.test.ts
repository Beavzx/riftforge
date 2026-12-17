// epyc-3 WP2 (docs/ai/epyc-3-spec.md §4.3): card effect features from the card scripts.
// - regenerating in memory gives the committed data/card-effect-features.json byte for byte (a script change fails this test:
//   regenerate deliberately with `npx tsx tools/card-effects.ts`; a running run is pinned by its own card_static.f32)
// - hand-checked rows for representative cards; coverage >= 90%; the stub classifies every Ctx method; the extraction leaves
//   the script registry unchanged and the tool imports the engine read-only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractCardEffects, serialise, NAMES, STUB_QUERIES, OUT_FILE } from '../../../tools/card-effects.ts';
import { allScripts } from '../../../src/cards/registry.ts';
import { Ctx } from '../../../src/engine/context.ts';
import { ROOT } from '../../../src/ai/encode/cards.ts';

/** numeric / boolean / string fields of every registered ability (cost-mod deltas are written by applies() in costModDyn) */
function registryFingerprint(): string {
  const out: string[] = [];
  for (const s of allScripts()) s.abilities.forEach((a, i) => {
    const fields = Object.entries(a).filter(([, v]) => typeof v !== 'function' && typeof v !== 'object').map(([k, v]) => `${k}=${String(v)}`).sort();
    out.push(`${s.id}#${i}:${fields.join(',')}`);
  });
  return out.join('\n');
}

const before = registryFingerprint();
const fresh = extractCardEffects();
const committed = JSON.parse(readFileSync(OUT_FILE, 'utf8'));
const col = (id: string, name: string) => fresh.rows[id][NAMES.indexOf(name)];
const nonzero = (id: string) => Object.fromEntries(NAMES.map((n, i) => [n, fresh.rows[id][i]]).filter(([, v]) => v !== 0));

test('card effects: regenerated in memory equals the committed JSON', () => {
  assert.equal(serialise(fresh), readFileSync(OUT_FILE, 'utf8'));
  assert.deepEqual(committed.names, NAMES);
});

test('card effects: one row per card in cards.json, all values finite and in [-1, 1]', () => {
  const db = JSON.parse(readFileSync(join(ROOT, 'data/cards.json'), 'utf8'));
  assert.deepEqual(Object.keys(fresh.rows), Object.keys(db).sort());
  for (const [id, r] of Object.entries(fresh.rows)) {
    assert.equal(r.length, NAMES.length, id);
    for (const x of r) assert.ok(Number.isFinite(x) && x >= -1 && x <= 1, `${id}: ${x}`);
  }
  assert.equal(new Set(NAMES).size, NAMES.length);
  assert.ok(NAMES.every(n => n.startsWith('fx:')));
});

test('card effects: coverage >= 90% of effect abilities, misses listed and flagged', () => {
  assert.ok(fresh.coverage.effectAbilities > 900, `${fresh.coverage.effectAbilities} effect abilities`);
  assert.ok(fresh.coverage.fraction >= 0.9, `coverage ${fresh.coverage.fraction}`);
  for (const [id, r] of Object.entries(fresh.rows)) assert.equal(r[NAMES.indexOf('fx:extractMiss')] === 1, id in fresh.misses, id);
});

test('card effects: hand-checked cards', () => {
  // Falling Star: "Deal 3 to a unit. Deal 3 to a unit." — two unit target groups, harm
  assert.deepEqual(nonzero('ogn-029-298'), { 'fx:scripted': 1, 'fx:nAbilities': 0.25, 'fx:kind:spell': 0.5, 'fx:tgt:unit': 1, 'fx:tgt:harm': 1, 'fx:deal': 0.375 });
  // Called Shot (draw spell): look at the top 2, draw one, recycle the other
  assert.deepEqual(nonzero('sfd-122-221'), { 'fx:scripted': 1, 'fx:nAbilities': 0.25, 'fx:kind:spell': 0.5, 'fx:draw': 0.25, 'fx:recycle': 1, 'fx:look': 1 });
  // Scrapyard Champion (Legion unit): "[Legion] — When you play me, discard 2, then draw 2." (Legion via the helpers' custom dependency)
  assert.deepEqual(nonzero('ogn-020-298'), { 'fx:scripted': 1, 'fx:nAbilities': 0.25, 'fx:kind:triggered': 0.5, 'fx:on:play': 1, 'fx:req:legion': 1, 'fx:draw': 0.5, 'fx:discard': 1 });
  // Iron Revenant: "[Reaction][>] Banish a unit or gear from your trash, [T]: [Add] [A]."
  assert.deepEqual(nonzero('rad-143-167'), { 'fx:scripted': 1, 'fx:nAbilities': 0.25, 'fx:kind:activated': 0.5, 'fx:isAdd': 1, 'fx:act:exhaustSelf': 1, 'fx:act:extra': 1, 'fx:add': 1 });
  // Recurve Bow (Equipment): "When I attack or defend, deal 2 to an enemy unit here."
  assert.deepEqual(nonzero('sfd-016-221'), { 'fx:scripted': 1, 'fx:nAbilities': 0.25, 'fx:kind:triggered': 0.5, 'fx:on:attack': 1, 'fx:on:defend': 1, 'fx:tgt:unit': 0.5, 'fx:tgt:harm': 1, 'fx:deal': 0.25 });
  // Imperial Decree: a delayed ability, followed by key ("kill it")
  assert.deepEqual(nonzero('ogn-221-298'), { 'fx:scripted': 1, 'fx:nAbilities': 0.25, 'fx:kind:spell': 0.5, 'fx:kill': 1, 'fx:delay': 1 });
  // Altar to Unity (battlefield): "When you hold here, play a 1 [S] Recruit unit token in your base."
  assert.deepEqual(nonzero('ogn-275-298'), { 'fx:scripted': 1, 'fx:nAbilities': 0.25, 'fx:kind:triggered': 0.5, 'fx:on:hold': 1, 'fx:token': 0.333333 });
  // Fury Rune: no script, all zeros
  assert.deepEqual(nonzero('rad-r01'), {});
  // Legion Rearguard: vanilla ([Accelerate] only), no script
  assert.deepEqual(nonzero('ogn-010-298'), {});
  // Guards! (Sand Soldier's creator): token, then the reflexive "you may pay [C] to ready it" (followed with its data)
  assert.equal(col('sfd-154-221', 'fx:token'), 0.333333);
  assert.equal(col('sfd-154-221', 'fx:ready'), 1);
  assert.equal(col('sfd-154-221', 'fx:optional'), 1);
  // Noxian Guillotine: "[Legion] — Kill it now instead" read from the effect; both branches seen
  assert.deepEqual(nonzero('ogn-254-298'), { 'fx:scripted': 1, 'fx:nAbilities': 0.25, 'fx:kind:spell': 0.5, 'fx:req:legion': 1, 'fx:tgt:unit': 0.5, 'fx:tgt:harm': 1, 'fx:kill': 1, 'fx:delay': 1 });
  // Leona: "Stunned enemy units here have -8 [S]" (clipped to -6/6) and a conditional enters-ready rule
  assert.equal(col('ogn-079-298', 'fx:st:might'), -1);
  assert.equal(col('ogn-079-298', 'fx:st:others'), 1);
  assert.equal(col('ogn-079-298', 'fx:entersReady'), 1);
  // Salvage: "You may kill up to one gear. Draw 1."
  assert.deepEqual(nonzero('ogn-224-298'), { 'fx:scripted': 1, 'fx:nAbilities': 0.25, 'fx:kind:spell': 0.5, 'fx:tgt:gear': 0.5, 'fx:tgt:harm': 1, 'fx:draw': 0.25, 'fx:kill': 1 });
  // Back-Alley Bar (battlefield): "When a unit moves from here, give it +1 [S] this turn."
  assert.equal(col('ogn-277-298', 'fx:on:move'), 1);
  assert.equal(col('ogn-277-298', 'fx:mightUp'), 0.166667);
});

test('card effects: the stub answers or records every Ctx method', () => {
  const fields = new Set(['constructor', 'you', 'opponent']);
  const missing = Object.getOwnPropertyNames(Ctx.prototype).filter(k => !fields.has(k) && !STUB_QUERIES.has(k));
  assert.deepEqual(missing, [], `Ctx methods the stub does not know (classify them in tools/card-effects.ts): ${missing.join(', ')}`);
});

test('card effects: extraction leaves the script registry unchanged and imports the engine read-only', () => {
  assert.equal(registryFingerprint(), before);
  const src = readFileSync(join(ROOT, 'tools/card-effects.ts'), 'utf8');
  const imports = [...src.matchAll(/^import .*?from '([^']+)'|^import '([^']+)'/gm)].map(m => m[1] ?? m[2]).filter(p => p.startsWith('.'));
  assert.deepEqual(imports.sort(), ['../src/cards/registry.ts', '../src/engine/abilities.ts', '../src/engine/context.ts', '../src/engine/index.ts', '../src/engine/types.ts'].sort());
  // the only file written is the output JSON
  assert.deepEqual([...src.matchAll(/writeFileSync\(([^,]+),/g)].map(m => m[1]), ['OUT_FILE']);
  // registry access is read-only (getters only)
  assert.match(src, /import \{ getScript, getDelayed, getGrant \} from '\.\.\/src\/cards\/registry\.ts';/);
});
