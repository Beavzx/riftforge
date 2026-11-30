// SELFPLAY: training-data shards (.rfs). Workers write; python/riftzero/dataset.py reads.
//
// File:   header u32[4] = 0x31534652 "RFS1" | SHARD_VERSION | schemaHash | workerId
// Record: u32 recBytes (bytes that follow in this record)
//         u32 obsBytes | RFO1 observation frame (encode/wire.ts, obsBytes long, 4-aligned)
//         f32 z (game outcome for the observing player: +1 win, -1 loss, 0 draw, optionally points-shaped)
//         f32 q (search value of the root for the observing player)
//         u32 nA | f32 pi[nA] (search policy target over the frame's nA options)
//         [trailer, version-2 shards only (selfplay.recordAux; epyc-3 spec section 5.1), TRAILER_BYTES = 48:
//          u16 trailerVersion (1) | u16 nAux (6) | u32 flags | u32 gameId | u16 ply | u8 oppKind | u8 turn
//          | f32 v0 | f32 priorKL | f32 aux[nAux]]
//           flags   FLAG_AUX 1 aux labels valid, FLAG_POLICY 2 policy target valid (pi sums > 0), FLAG_BACKFILLED 4
//                   (labels approximated after the fact, tools/backfill-aux.py), FLAG_FIXED_OPP 8 game against a fixed
//                   opponent, FLAG_TIMEOUT 16 game ended by the caps
//           gameId  gameIdOf(workerId, the worker's game counter): unique within a shard file (a game never spans files)
//           ply     g.actionCount at the decision (clipped at 65535); turn g.turn (clipped at 255)
//           oppKind opponents.ts OPP_KIND_TAG (self 0, best 1, bot 2, searchai 3)
//           v0      raw network value of the root, actor's view; priorKL KL(pi || softmax(network logits of the root))
//           aux     AUX_NAMES, from the actor's side (game.ts assignAux)
//         A version-1 reader skips the trailer: it steps by recBytes. With recordAux off (default) files are version 1
//         and byte-identical to the format before the trailer existed.
// Shards are written as <name>.rfs.tmp and renamed to <name>.rfs when complete, so readers only see whole files.
import { closeSync, mkdirSync, openSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { packObs, schemaHash } from '../encode/index.ts';
import type { EncodedActions, Observation } from '../encode/index.ts';

export const SHARD_MAGIC = 0x31534652, SHARD_VERSION = 1, SHARD_VERSION_AUX = 2;
export const TRAILER_VERSION = 1;
export const AUX_NAMES = ['fdiff', 'pts2_me', 'pts2_opp', 'pts4_me', 'pts4_opp', 'turnsLeft'] as const;
export const N_AUX = AUX_NAMES.length;
export const TRAILER_BYTES = 24 + 4 * N_AUX;
export const FLAG_AUX = 1, FLAG_POLICY = 2, FLAG_BACKFILLED = 4, FLAG_FIXED_OPP = 8, FLAG_TIMEOUT = 16;

/** gameId = worker id × 2^20 + the worker's game counter (mod 2^20): no rng draw, so the game stream is unchanged */
export function gameIdOf(workerId: number, counter: number): number {
  return ((workerId & 0xfff) * 0x100000 + (counter & 0xfffff)) >>> 0;
}

/** Per-record trailer fields known only at game end (game.ts assignAux) */
export interface Trailer { flags: number; gameId: number; oppKind: number; priorKL: number; aux: Float32Array }

export interface Position {
  obs: Observation; acts: EncodedActions; actor: number; policy: Float32Array; q: number; z?: number;
  /** at the decision (game.ts SearchAgent): g.turn, g.actionCount, both players' points, the root's raw network value
   *  and option logits. Inputs for the v2 trailer only; never part of a version-1 record. */
  turn?: number; ply?: number; pts?: number[]; v0?: number; logits?: Float32Array;
  /** set by assignAux when selfplay.recordAux is on */
  trailer?: Trailer;
}

/** One record. `trailer` true (version-2 shards) appends the TRAILER_BYTES trailer; false gives the version-1 bytes. */
export function encodeRecord(p: Position, trailer = false): Uint8Array {
  const frame = packObs(p.obs, p.acts, 0);
  const nA = p.policy.length;
  if (nA !== p.acts.n) throw new Error(`policy length ${nA} != options ${p.acts.n}`);
  const bytes = 4 + 4 + frame.byteLength + 4 + 4 + 4 + 4 * nA + (trailer ? TRAILER_BYTES : 0);
  const out = new Uint8Array(bytes);
  const dv = new DataView(out.buffer);
  let k = 0;
  dv.setUint32(k, bytes - 4, true); k += 4;
  dv.setUint32(k, frame.byteLength, true); k += 4;
  out.set(frame, k); k += frame.byteLength;
  dv.setFloat32(k, p.z ?? 0, true); k += 4;
  dv.setFloat32(k, p.q, true); k += 4;
  dv.setUint32(k, nA, true); k += 4;
  for (let i = 0; i < nA; i++, k += 4) dv.setFloat32(k, p.policy[i], true);
  if (trailer) writeTrailer(dv, k, p);
  return out;
}

function writeTrailer(dv: DataView, k: number, p: Position) {
  const t = p.trailer;
  dv.setUint16(k, TRAILER_VERSION, true); dv.setUint16(k + 2, N_AUX, true);
  dv.setUint32(k + 4, t?.flags ?? 0, true); dv.setUint32(k + 8, t?.gameId ?? 0, true);
  dv.setUint16(k + 12, Math.max(0, Math.min(0xffff, p.ply ?? 0)), true);
  dv.setUint8(k + 14, t?.oppKind ?? 0); dv.setUint8(k + 15, Math.max(0, Math.min(0xff, p.turn ?? 0)));
  dv.setFloat32(k + 16, p.v0 ?? Number.NaN, true); dv.setFloat32(k + 20, t?.priorKL ?? Number.NaN, true);
  for (let i = 0; i < N_AUX; i++) dv.setFloat32(k + 24 + 4 * i, t?.aux[i] ?? 0, true);
}

export class ShardWriter {
  private fd: number | null = null;
  private path = '';
  private seq = 0;
  private games = 0;
  positions = 0;
  shardsWritten = 0;
  /** `opts.aux` (selfplay.recordAux): version-2 shards, every record with its trailer */
  private readonly aux: boolean;
  constructor(private dir: string, private workerId: number, private gamesPerShard: number, opts?: { aux?: boolean }) {
    mkdirSync(dir, { recursive: true });
    this.aux = !!opts?.aux;
  }

  private open() {
    this.path = join(this.dir, `w${String(this.workerId).padStart(3, '0')}-${Date.now()}-${String(this.seq++).padStart(5, '0')}.rfs`);
    this.fd = openSync(this.path + '.tmp', 'w');
    const h = new Uint32Array([SHARD_MAGIC, this.aux ? SHARD_VERSION_AUX : SHARD_VERSION, schemaHash(), this.workerId]);
    writeSync(this.fd, new Uint8Array(h.buffer));
  }

  addGame(positions: Position[]) {
    if (!positions.length) return;
    if (this.fd === null) this.open();
    for (const p of positions) writeSync(this.fd!, encodeRecord(p, this.aux));
    this.positions += positions.length;
    if (++this.games >= this.gamesPerShard) this.flush();
  }

  /** Close the current shard (if it has data) and publish it. */
  flush() {
    if (this.fd === null) return;
    closeSync(this.fd); this.fd = null;
    renameSync(this.path + '.tmp', this.path);
    this.games = 0; this.shardsWritten++;
  }
}
