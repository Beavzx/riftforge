// NEURAL-BOT: the network's 9 input tensors for one position, built from an Observation + its EncodedActions exactly as
// python/riftzero/dataset.py `collate_obs` builds a batch of one from the RFO1 frame (python/riftnet/wire.py):
//   global (1,G) f32 · entities (1,nE,F) f32 · card_idx (1,nE) i64 · entity_mask (1,nE) bool
//   actions (1,nA,A) f32 · action_mask (1,nA) bool · ptr_idx (1,nA,P) i64 (-1 = no entity row) · ptr_role (1,nA,P) i64
//   ptr_val (1,nA,P) f32
// nE and nA are at least 1 (collate_obs pads an empty set to one masked row; ptr_idx of a padded row stays -1).
// Pure data: no onnxruntime import, so it runs (and is tested) anywhere.
import type { EncodedActions, Observation } from '../encode/index.ts';
import { ACTION, ENTITY, GLOBAL, MAX_PTRS } from '../encode/index.ts';

export const INPUT_NAMES = ['global', 'entities', 'card_idx', 'entity_mask', 'actions', 'action_mask', 'ptr_idx', 'ptr_role', 'ptr_val'] as const;
export type InputName = typeof INPUT_NAMES[number];

export interface Feed { type: 'float32' | 'int64' | 'bool'; data: Float32Array | BigInt64Array | Uint8Array; dims: number[] }
export type Feeds = Record<InputName, Feed>;

export function buildFeeds(obs: Observation, acts: EncodedActions): Feeds {
  const G = GLOBAL.dim, F = ENTITY.dim, A = ACTION.dim, P = MAX_PTRS;
  if (obs.global.length !== G) throw new Error(`feeds: global has ${obs.global.length} values, expected ${G}`);
  const e = obs.nEntities, a = acts.n;
  if (a < 1) throw new Error('feeds: no options');
  const nE = Math.max(1, e), nA = Math.max(1, a);
  const entities = new Float32Array(nE * F); entities.set(obs.entities.subarray(0, e * F));
  const cardIdx = new BigInt64Array(nE); for (let i = 0; i < e; i++) cardIdx[i] = BigInt(obs.cardIdx[i]);
  const emask = new Uint8Array(nE); emask.fill(1, 0, e);
  const actions = new Float32Array(nA * A); actions.set(acts.feats.subarray(0, a * A));
  const amask = new Uint8Array(nA); amask.fill(1, 0, a);
  const ptrIdx = new BigInt64Array(nA * P).fill(-1n), ptrRole = new BigInt64Array(nA * P), ptrVal = new Float32Array(nA * P);
  for (let i = 0; i < a * P; i++) {
    const pi = acts.ptrIdx[i];
    ptrIdx[i] = BigInt(pi >= e ? -1 : pi);   // collate_obs: pointers into truncated rows become "unknown"
    ptrRole[i] = BigInt(acts.ptrRole[i]);
    ptrVal[i] = acts.ptrVal[i];
  }
  return {
    global: { type: 'float32', data: Float32Array.from(obs.global), dims: [1, G] },
    entities: { type: 'float32', data: entities, dims: [1, nE, F] },
    card_idx: { type: 'int64', data: cardIdx, dims: [1, nE] },
    entity_mask: { type: 'bool', data: emask, dims: [1, nE] },
    actions: { type: 'float32', data: actions, dims: [1, nA, A] },
    action_mask: { type: 'bool', data: amask, dims: [1, nA] },
    ptr_idx: { type: 'int64', data: ptrIdx, dims: [1, nA, P] },
    ptr_role: { type: 'int64', data: ptrRole, dims: [1, nA, P] },
    ptr_val: { type: 'float32', data: ptrVal, dims: [1, nA, P] },
  };
}
