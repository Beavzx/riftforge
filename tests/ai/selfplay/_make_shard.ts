// Test helper for python/tests: writes a small .rfs shard (encoded sample positions, made-up targets) + schema files.
//   node --import tsx tests/ai/selfplay/_make_shard.ts <outDir> [--v2]
// --v2: a version-2 shard (selfplay.recordAux) whose records carry made-up trailers; the JSON line lists them.
// --hidden (with --v2): trailer version 2 (selfplay.recordHidden) with each position's real hidden-card labels
//   (hidden-labels.ts; position 3 has none: flag clear, empty block); the JSON line lists them as `hidden`.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { getLegalActions } from '../../../src/engine/index.ts';
import type { PlayerId } from '../../../src/engine/types.ts';
import { encodeActions, encodeObservation } from '../../../src/ai/encode/index.ts';
import { FLAG_AUX, FLAG_FIXED_OPP, FLAG_POLICY, FLAG_TIMEOUT, gameIdOf, N_AUX, ShardWriter, type Position } from '../../../src/ai/selfplay/shards.ts';
import { samplePositions } from './_util.ts';
import { hiddenCardLabels } from '../../../src/ai/selfplay/hidden-labels.ts';

const out = process.argv[2];
mkdirSync(join(out, 'shards'), { recursive: true });
const states = samplePositions(21, 12, 3);
const pos: Position[] = states.map((g, i) => {
  const p = g.pending!.player; const legal = getLegalActions(g, p); const obs = encodeObservation(g, p); const acts = encodeActions(g, p, legal, obs);
  const pi = new Float32Array(acts.n).fill(1 / acts.n);
  return { obs, acts, actor: p, policy: pi, q: 0.25, z: i % 2 ? 1 : -1 };
});
const v2 = process.argv.includes('--v2');
const hidden = v2 && process.argv.includes('--hidden');
const hid = hidden ? pos.map((p, i) => { if (i === 3) return null; p.hid = hiddenCardLabels(states[i], p.actor as PlayerId); return p.hid; }) : undefined;
const trailers = v2 ? pos.map((p, i) => {
  p.turn = i + 1; p.ply = 37 * i; p.v0 = -0.5 + i / 16;
  const aux = Float32Array.from({ length: N_AUX }, (_, k) => (k + 1) / 8 - i / 32);
  const flags = (i % 3 === 2 ? 0 : FLAG_AUX) | FLAG_POLICY | (i % 2 ? FLAG_FIXED_OPP : 0) | (i === 5 ? FLAG_TIMEOUT : 0);
  p.trailer = { flags, gameId: gameIdOf(1, 1000 + (i >> 2)), oppKind: i % 4, priorKL: i / 10, aux };
  return { flags, gameId: p.trailer.gameId, ply: p.ply, oppKind: p.trailer.oppKind, turn: p.turn, v0: p.v0, priorKL: p.trailer.priorKL, aux: Array.from(aux) };
}) : undefined;
const w = new ShardWriter(join(out, 'shards'), 1, 1, v2 ? { aux: true, ...(hidden ? { hidden: true } : {}) } : undefined);
w.addGame(pos);
spawnSync(process.execPath, ['--import', 'tsx', join(import.meta.dirname, '../../../tools/train-schema.ts'), '--out', out], { stdio: 'inherit' });
console.log(JSON.stringify({ positions: pos.length, nA: pos.map(p => p.acts.n), nE: pos.map(p => p.obs.nEntities), ...(trailers ? { trailers } : {}), ...(hid ? { hidden: hid } : {}) }));
