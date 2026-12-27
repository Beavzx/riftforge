// ENCODE: neural-net interface for Riftforge (see docs/agents/encoder.md).
import { createHash } from 'node:crypto';
import { ACTION, ACTION_TYPES, ACTION_V2_EXT, ABILITY_BUCKETS, LABEL_BUCKETS, MAX_PTRS, PTR_ROLES, SUB_KINDS } from './actions.ts';
import { cardIndex, staticTable, PAD_IDX, UNKNOWN_IDX, FIRST_CARD_IDX } from './cards.ts';
import { ENCODER_VERSION, ENTITY, ENTITY_V2_EXT, ENTITY_V3_EXT, GLOBAL, GLOBAL_V2_EXT, GLOBAL_V3_EXT, MAX_ENTITIES, MAX_BF } from './obs.ts';
import { SCHEMA_VERSION, V2, V3 } from './version.ts';
import { schemaHash, OBS_MAGIC, RES_MAGIC, OBS_HEADER_WORDS, RES_HEADER_WORDS } from './wire.ts';
import { factsSignature, FACT_SLOTS } from '../../engine/facts.ts';

export { encodeObservation, observedState, toPadded, GLOBAL, ENTITY, MAX_ENTITIES, MAX_BF, ENCODER_VERSION, GLOBAL_V2_EXT, ENTITY_V2_EXT, GLOBAL_V3_EXT, ENTITY_V3_EXT } from './obs.ts';
export { SCHEMA_VERSION, V2, V3, KNOWN_TRACKING } from './version.ts';
export type { Observation } from './obs.ts';
export { encodeActions, encodeSubChoices, ACTION, MAX_PTRS, PTR_ROLES, ACTION_TYPES, SUB_KINDS, ACTION_V2_EXT } from './actions.ts';
export type { EncodedActions, SubChoice, SubChoiceOption, SubChoicePartial } from './actions.ts';
export { cardIndex, cardIdxOf, staticTable, PAD_IDX, UNKNOWN_IDX } from './cards.ts';
export { packObs, unpackObs, packResult, unpackResult, withLength, obsFrameBytes, schemaHash, schemaHashOf, setObsFlags, OBS_FLAG_HID } from './wire.ts';

/** sha256 of the static card table bytes (float32 little-endian, row-major), spec §4.5: static values are not in
 *  schemaHash(), so a changed effect extractor or embedding shows up here instead. */
export function tableSha256(): string {
  const st = staticTable();
  return createHash('sha256').update(new Uint8Array(st.rows.buffer, st.rows.byteOffset, st.rows.byteLength)).digest('hex');
}

/** Columns that index a battlefield slot, per slot (epyc-3 spec §5.3 bfSwapProb; design B §3.3): global `bf{i}:*` and
 *  `showdown:bf{i}`, entity `loc:bf{i}`, action `dest:bf{i}`, each list in the same order for every slot. Derived from
 *  the names; no v2 extension column indexes a slot. */
export function bfSlotColumns(): { global: number[][]; entity: number[][]; action: number[][] } {
  const per = (names: string[], re: (i: number) => RegExp) => Array.from({ length: MAX_BF }, (_, i) => names.flatMap((n, k) => (re(i).test(n) ? [k] : [])));
  return {
    global: per(GLOBAL.names, i => new RegExp(`^(bf${i}:|showdown:bf${i}$)`)),
    entity: per(ENTITY.names, i => new RegExp(`^loc:bf${i}$`)),
    action: per(ACTION.names, i => new RegExp(`^dest:bf${i}$`)),
  };
}

/** Everything the Python side needs to build tensors (dims + feature names + wire constants).
 *  Under schema v1 the object is exactly what it was before v2 existed (python/riftnet/schema.json byte-identical).
 *  Under v2 it also carries `baseDims` (the v1 dims the extension columns follow), `cards.tableSha256`,
 *  `cards.staticSources` and `bfSlotColumns` (none of them hashed). */
export function schema() {
  const st = staticTable();
  const s = {
    version: ENCODER_VERSION, schemaHash: schemaHash(),
    maxEntities: MAX_ENTITIES, maxBattlefields: MAX_BF, maxPtrs: MAX_PTRS, labelBuckets: LABEL_BUCKETS,
    global: { dim: GLOBAL.dim, names: GLOBAL.names },
    entity: { dim: ENTITY.dim, names: ENTITY.names },
    action: { dim: ACTION.dim, names: ACTION.names, types: ACTION_TYPES, abilityBuckets: ABILITY_BUCKETS, subKinds: SUB_KINDS },
    ptrRoles: PTR_ROLES,
    cards: { padIdx: PAD_IDX, unknownIdx: UNKNOWN_IDX, firstCardIdx: FIRST_CARD_IDX, nRows: st.nRows, staticDim: st.dim, staticNames: st.featureNames, textDim: st.textDim, nCards: cardIndex().ids.length },
    wire: { obsMagic: OBS_MAGIC, resMagic: RES_MAGIC, obsHeaderWords: OBS_HEADER_WORDS, resHeaderWords: RES_HEADER_WORDS, endian: 'little', lengthPrefix: 'u32' },
  };
  if (!V2) return s;
  const S0 = st.dim - (st.sources!.effects.nNames + st.textDim + 1);
  const g3 = V3 ? GLOBAL_V3_EXT.length : 0, f3 = V3 ? ENTITY_V3_EXT.length : 0;
  return {
    ...s,
    schemaVersion: SCHEMA_VERSION,
    baseDims: { G: GLOBAL.dim - GLOBAL_V2_EXT.length - g3, F: ENTITY.dim - ENTITY_V2_EXT.length - f3, A: ACTION.dim - ACTION_V2_EXT.length, S: S0 },
    // schema v3: the widths of the schema it extends (v2), i.e. where the v3 columns start (docs/ai/schema-v3-spec.md §5)
    ...(V3 ? { prevDims: { G: GLOBAL.dim - g3, F: ENTITY.dim - f3, A: ACTION.dim, S: st.dim } } : {}),
    // schema v3: the declared card facts the hash covers (wire.ts schemaHashOf), listed so that two schema.json files
    // with different v3 hashes and equal column names show which declaration differs
    ...(V3 ? { facts: { slots: FACT_SLOTS, declared: factsSignature() } } : {}),
    cards: { ...s.cards, tableSha256: tableSha256(), staticSources: st.sources },
    bfSlotColumns: bfSlotColumns(),
  };
}
