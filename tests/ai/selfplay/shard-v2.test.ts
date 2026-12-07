// Shard format v2: per-record trailer with gameId, ply, oppKind, flags and the auxiliary value labels
// (epyc-3 spec section 5.1, WP4; src/ai/selfplay/shards.ts, game.ts assignAux).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getLegalActions } from '../../../src/engine/index.ts';
import type { GameState, PlayerId } from '../../../src/engine/types.ts';
import { encodeActions, encodeObservation } from '../../../src/ai/encode/index.ts';
import {
  AUX_NAMES, encodeRecord, FLAG_AUX, FLAG_FIXED_OPP, FLAG_POLICY, FLAG_TIMEOUT, gameIdOf, N_AUX, SHARD_MAGIC, SHARD_VERSION,
  SHARD_VERSION_AUX, ShardWriter, TRAILER_BYTES, TRAILER_VERSION, type Position,
} from '../../../src/ai/selfplay/shards.ts';
import { assignAux, assignOutcome, priorKL, type GameResult } from '../../../src/ai/selfplay/game.ts';
import { OPP_KIND_TAG, playTrainingGame } from '../../../src/ai/selfplay/opponents.ts';
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import { UniformEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { loadDeckFile, type NamedDeck } from '../../../src/ai/selfplay/decks.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { samplePositions } from './_util.ts';

/** sha256 of the shard file ShardWriter wrote for samplePositions(21, 12, 3) (the _make_shard.ts positions) before
 *  shard v2 existed (recorded on the WP4 base commit b09acf8, 2026-11-30). Engine or v1-encoder changes that alter
 *  these positions' frames change it too: then re-record it from the parent commit and check the format by hand. */
const V1_FILE_SHA256 = '0dcc2abcb860e58d92a53a3a3037b6b6e15c4f41bd7cee7a7703b99421310eb5';

function samplePos(): Position[] {
  return samplePositions(21, 12, 3).map((g, i) => {
    const p = g.pending!.player; const legal = getLegalActions(g, p); const obs = encodeObservation(g, p); const acts = encodeActions(g, p, legal, obs);
    const pi = new Float32Array(acts.n).fill(1 / acts.n);
    return { obs, acts, actor: p, policy: pi, q: 0.25, z: i % 2 ? 1 : -1 };
  });
}

function writeShard(pos: Position[], opts?: { aux?: boolean }): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), 'rfs-v2-'));
  try {
    const w = opts ? new ShardWriter(dir, 1, 1, opts) : new ShardWriter(dir, 1, 1);
    w.addGame(pos);
    const f = readdirSync(dir).filter(n => n.endsWith('.rfs'));
    assert.equal(f.length, 1);
    return new Uint8Array(readFileSync(join(dir, f[0])));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

interface ParsedTrailer { tv: number; nAux: number; flags: number; gameId: number; ply: number; oppKind: number; turn: number; v0: number; priorKL: number; aux: number[] }
function parseTrailer(rec: Uint8Array): ParsedTrailer {
  const dv = new DataView(rec.buffer, rec.byteOffset, rec.byteLength);
  const k = rec.byteLength - TRAILER_BYTES;
  return { tv: dv.getUint16(k, true), nAux: dv.getUint16(k + 2, true), flags: dv.getUint32(k + 4, true), gameId: dv.getUint32(k + 8, true),
    ply: dv.getUint16(k + 12, true), oppKind: dv.getUint8(k + 14), turn: dv.getUint8(k + 15), v0: dv.getFloat32(k + 16, true),
    priorKL: dv.getFloat32(k + 20, true), aux: Array.from({ length: N_AUX }, (_, i) => dv.getFloat32(k + 24 + 4 * i, true)) };
}

test('recordAux off: the shard file is byte-identical to the format before v2 (fixture), whatever extra fields a position carries', () => {
  const pos = samplePos();
  assert.equal(sha(writeShard(pos)), V1_FILE_SHA256);
  assert.equal(sha(writeShard(pos, { aux: false })), V1_FILE_SHA256);
  // positions recorded by today's SearchAgent carry the trailer inputs; without recordAux they are never written
  for (const [i, p] of pos.entries()) Object.assign(p, { turn: i, ply: 3 * i, pts: [1, 2], v0: 0.5, logits: new Float32Array(p.acts.n) });
  assignAux(pos, result({ winner: 0, points: [8, 3], turns: 12 }), new Map([[1, [0, 0]]]), { gameId: 9, oppKind: 2 });
  assert.equal(sha(writeShard(pos)), V1_FILE_SHA256);
});

test('v2 record = v1 record + 48-byte trailer (record length covers it); header version 2', () => {
  const pos = samplePos().slice(0, 4);
  for (const [i, p] of pos.entries()) Object.assign(p, { turn: 300 + i, ply: 70000 + i, pts: [0, 0], v0: -0.25, logits: new Float32Array(p.acts.n) });
  assignAux(pos, result({ winner: 1, points: [2, 8], turns: 9 }), new Map([[0, [0, 0]], [9, [2, 8]]]), { gameId: gameIdOf(5, 77), oppKind: OPP_KIND_TAG.searchai, fixedOpponent: true });
  assert.equal(TRAILER_BYTES, 48);
  for (const p of pos) {
    const a = encodeRecord(p), b = encodeRecord(p, true);
    assert.equal(b.byteLength, a.byteLength + TRAILER_BYTES);
    const la = new DataView(a.buffer).getUint32(0, true), lb = new DataView(b.buffer).getUint32(0, true);
    assert.equal(lb, la + TRAILER_BYTES);
    assert.deepEqual(b.subarray(4, a.byteLength), a.subarray(4));
    const t = parseTrailer(b);
    assert.equal(t.tv, TRAILER_VERSION); assert.equal(t.nAux, N_AUX);
    assert.equal(t.flags, FLAG_AUX | FLAG_POLICY | FLAG_FIXED_OPP);
    assert.equal(t.gameId, 5 * 2 ** 20 + 77); assert.equal(t.oppKind, 3);
    assert.equal(t.turn, 255, 'turn clipped to u8'); assert.equal(t.ply, 65535, 'ply clipped to u16');
    assert.equal(t.v0, -0.25);
    assert.ok(Math.abs(t.priorKL) < 1e-6, 'uniform policy vs uniform prior');
  }
  // a position without trailer inputs (e.g. hand-made) still writes a trailer: flags 0, unknown fields 0 / NaN
  const bare = samplePos()[0];
  const t = parseTrailer(encodeRecord(bare, true));
  assert.equal(t.flags, 0); assert.ok(Number.isNaN(t.v0) && Number.isNaN(t.priorKL)); assert.deepEqual(t.aux, [0, 0, 0, 0, 0, 0]);
  // ShardWriter with aux: header version 2, then the v2 records
  const file = writeShard(pos, { aux: true });
  const h = new DataView(file.buffer, file.byteOffset);
  assert.equal(h.getUint32(0, true), SHARD_MAGIC); assert.equal(h.getUint32(4, true), SHARD_VERSION_AUX); assert.equal(SHARD_VERSION, 1);
  const recs = pos.map(p => encodeRecord(p, true));
  assert.equal(file.byteLength, 16 + recs.reduce((s, r) => s + r.byteLength, 0));
  assert.deepEqual(file.subarray(16, 16 + recs[0].byteLength), recs[0]);
  assert.deepEqual(gameIdOf(4095, 2 ** 20 + 3), 4095 * 2 ** 20 + 3, 'the counter wraps at 2^20');
  assert.ok(gameIdOf(4095, 2 ** 20 - 1) <= 0xffffffff);
});

function result(o: Partial<GameResult> & { winner: PlayerId | null; points: number[]; turns: number }): GameResult {
  return { status: 'ok', actions: 0, decisions: 0, victoryScore: 8, decks: ['a', 'b'], ms: 0, ...o };
}
/** a recorded position for the label tests: only actor, turn and points at the decision matter */
function pos(actor: number, turn: number, pts: number[], policy = new Float32Array([0.5, 0.5])): Position {
  return { obs: null as never, acts: { n: policy.length } as never, actor, policy, q: 0, turn, ply: 0, pts, v0: 0, logits: new Float32Array(policy.length) };
}
const close = (a: ArrayLike<number>, b: number[]) => { assert.equal(a.length, b.length); for (let i = 0; i < b.length; i++) assert.ok(Math.abs(a[i] - b[i]) < 1e-6, `[${i}] ${a[i]} != ${b[i]} (${Array.from(a)} vs ${b})`); };

test('labels from a scripted game: won game, a position whose t+2 / t+4 lie past the end, clipping', () => {
  assert.deepEqual(AUX_NAMES, ['fdiff', 'pts2_me', 'pts2_opp', 'pts4_me', 'pts4_opp', 'turnsLeft']);
  // points at the first decision of each turn (turn 8 ends with player 0 reaching 8)
  const byTurn = new Map<number, number[]>([[1, [0, 0]], [2, [0, 0]], [3, [1, 0]], [4, [1, 2]], [5, [3, 2]], [6, [3, 4]], [7, [5, 4]], [8, [6, 5]]]);
  const r = result({ winner: 0, points: [8, 5], turns: 8 });
  const ps = [pos(0, 3, [1, 0]), pos(1, 4, [1, 3]), pos(0, 7, [5, 4]), pos(1, 8, [7, 5]), pos(0, 1, [0, 0])];
  assignOutcome(ps, r, 0, 0.2);
  assignAux(ps, r, byTurn, { gameId: 1, oppKind: 0 });
  // [fdiff, pts2_me, pts2_opp, pts4_me, pts4_opp, turnsLeft]
  close(ps[0].trailer!.aux, [3 / 8, 2 / 4, 2 / 4, 4 / 8, 4 / 8, 5 / 20]);      // t+2 = 5: [3,2]; t+4 = 7: [5,4]
  close(ps[1].trailer!.aux, [-3 / 8, 1 / 4, 2 / 4, 2 / 8, 5 / 8, 4 / 20]);     // actor 1; t+2 = 6: [3,4]; t+4 = 8: [6,5]
  close(ps[2].trailer!.aux, [3 / 8, 3 / 4, 1 / 4, 3 / 8, 1 / 8, 1 / 20]);      // t+2 = 9 past the end: final [8,5]
  close(ps[3].trailer!.aux, [-3 / 8, 0, 1 / 4, 0, 1 / 8, 0]);                  // last turn: final points
  close(ps[4].trailer!.aux, [3 / 8, 1 / 4, 0, 3 / 8, 2 / 8, 7 / 20]);          // t+2 = 3: [1,0]; t+4 = 5: [3,2]
  for (const p of ps) assert.equal(p.trailer!.flags, FLAG_AUX | FLAG_POLICY);
  // a game that ends one turn after the position (before t+2): both windows run to the end; big swings clip
  const r2 = result({ winner: 1, points: [2, 8], turns: 5, victoryScore: 8 });
  const q = [pos(0, 4, [2, 1]), pos(1, 4, [2, 1])];
  assignAux(q, r2, new Map([[4, [2, 0]], [5, [2, 2]]]), { gameId: 2, oppKind: 0 });
  close(q[0].trailer!.aux, [-6 / 8, 0, 4 / 4, 0, 7 / 8, 1 / 20]);             // opp scores 7 in 2 turns: clipped at 4
  close(q[1].trailer!.aux, [6 / 8, 1, 0, 7 / 8, 0, 1 / 20]);
  // victory scores above the default and a missing turn snapshot (a turn with no decision): the next snapshot counts
  const r3 = result({ winner: 0, points: [11, 9], turns: 30, victoryScore: 11 });
  const q3 = [pos(0, 10, [3, 3])];
  assignAux(q3, r3, new Map([[10, [3, 3]], [13, [6, 4]], [14, [6, 5]]]), { gameId: 3, oppKind: 0 });
  close(q3[0].trailer!.aux, [2 / 11, 3 / 4, 1 / 4, 3 / 8, 2 / 8, 20 / 20]);   // t+2 = 12 missing -> turn 13; t+4 = 14
});

test('labels from a scripted timeout, and an error game gets none', () => {
  const byTurn = new Map<number, number[]>([[1, [0, 0]], [2, [0, 0]], [3, [0, 1]], [4, [1, 6]], [5, [1, 6]], [6, [3, 7]]]);
  const r = result({ winner: null, status: 'timeout', points: [3, 7], turns: 7 });   // maxTurns 6: turn 7 ends the game
  const ps = [pos(1, 2, [0, 0]), pos(0, 5, [1, 6], new Float32Array([0, 0]))];
  assignOutcome(ps, r, 0, 0.2);
  assignAux(ps, r, byTurn, { gameId: 4, oppKind: OPP_KIND_TAG.bot, fixedOpponent: true });
  close(ps[0].trailer!.aux, [4 / 8, 4 / 4, 1 / 4, 7 / 8, 3 / 8, 5 / 20]);      // actor 1: +6 by turn 4, clipped at 4
  close(ps[1].trailer!.aux, [-4 / 8, 2 / 4, 1 / 4, 2 / 8, 1 / 8, 2 / 20]);     // t+4 = 9 past the end: final [3,7]
  assert.equal(ps[0].trailer!.flags, FLAG_AUX | FLAG_POLICY | FLAG_FIXED_OPP | FLAG_TIMEOUT);
  assert.equal(ps[1].trailer!.flags, FLAG_AUX | FLAG_FIXED_OPP | FLAG_TIMEOUT, 'an all-zero policy is not a valid target');
  assert.equal(ps[0].trailer!.oppKind, 2);
  const e = [pos(0, 2, [0, 0])];
  assignAux(e, result({ winner: null, status: 'error', points: [0, 0], turns: 2 }), byTurn, { gameId: 5, oppKind: 0 });
  assert.equal(e[0].trailer!.flags & FLAG_AUX, 0);
});

test('priorKL is KL(search policy || softmax(network logits))', () => {
  const pi = new Float32Array([0.7, 0.2, 0.1, 0]), lg = new Float32Array([1, 0, -1, 2]);
  const z = lg.reduce((s, x) => s + Math.exp(x), 0), pr = Array.from(lg, x => Math.exp(x) / z);
  const want = [0, 1, 2].reduce((s, i) => s + pi[i] * Math.log(pi[i] / pr[i]), 0);
  assert.ok(Math.abs(priorKL(pi, lg) - want) < 1e-6);
  assert.equal(priorKL(new Float32Array([0.5, 0.5]), new Float32Array([3, 3])), 0);
  assert.ok(Number.isNaN(priorKL(pi, undefined)));
});

const D = join(import.meta.dirname, '../../../data/meta-decks/');
const decks: [NamedDeck, NamedDeck] = [loadDeckFile(D + '01-azir.json'), loadDeckFile(D + '02-vex.json')];
const fast = { ...DEFAULT_SEARCH, fullSims: 4, fastSims: 2, fullProb: 0.5, maxConsidered: 4 };

test('recordAux in played games: same game and v1 bytes as without it; labels match the points the game passed through', async () => {
  let sawTimeout = false;
  for (const [seed, kind, netSeat, maxTurns] of [[31, 'self', null, 8], [32, 'bot', 1, 40]] as const) {
    const caps = { ...DEFAULT_CAPS, maxTurns };
    const run = async (recordAux: boolean) => {
      // the observer sees every state change of the real game: the state before the first change of a turn is the
      // state at that turn's first decision (where playGame takes its snapshot)
      const firstOfTurn = new Map<number, number[]>();
      const observer = { step(b: GameState) { if (!firstOfTurn.has(b.turn)) firstOfTurn.set(b.turn, b.players.map(p => p.points)); } };
      const g = await playTrainingGame({ env: new FactoredEnv(), ev: new UniformEvaluator(0, 0.3), search: fast, caps, rng: makeRng(seed * 13), decks, seed,
        firstPlayer: 0, kind, netSeat, pointsShaping: 0, observer, ...(recordAux ? { recordAux, gameId: gameIdOf(3, seed) } : {}) });
      return { g, firstOfTurn };
    };
    const off = await run(false), on = await run(true);
    const { ms: _a, ...ra } = off.g.r, { ms: _b, ...rb } = on.g.r;
    assert.deepEqual(rb, ra, 'recording labels changes nothing in the game');
    assert.ok(on.g.positions.length > 0);
    assert.equal(on.g.positions.length, off.g.positions.length);
    for (let i = 0; i < on.g.positions.length; i++) {
      assert.deepEqual(encodeRecord(on.g.positions[i]), encodeRecord(off.g.positions[i]));
      assert.equal(off.g.positions[i].trailer, undefined);
    }
    const r = on.g.r;
    assert.notEqual(r.status, 'error', r.error);
    if (r.status === 'timeout') sawTimeout = true;
    const at = (t: number) => { for (const [k, v] of [...on.firstOfTurn].sort((a, b) => a[0] - b[0])) if (k >= t) return v; return r.points; };
    for (const p of on.g.positions) {
      const tr = p.trailer!;
      const me = p.actor, op = 1 - p.actor, now = p.pts!;
      const d = (x: number[], w: number) => [Math.min(Math.max(x[me] - now[me], 0), w) / w, Math.min(Math.max(x[op] - now[op], 0), w) / w];
      const want = [Math.max(-1, Math.min(1, (r.points[me] - r.points[op]) / r.victoryScore)), ...d(at(p.turn! + 2), 4), ...d(at(p.turn! + 4), 8),
        Math.max(0, Math.min(1, (r.turns - p.turn!) / 20))];
      close(tr.aux, want);
      assert.equal(tr.flags, FLAG_AUX | FLAG_POLICY | (kind !== 'self' ? FLAG_FIXED_OPP : 0) | (r.status === 'timeout' ? FLAG_TIMEOUT : 0));
      assert.equal(tr.gameId, 3 * 2 ** 20 + seed); assert.equal(tr.oppKind, OPP_KIND_TAG[kind]);
      if (kind !== 'self') assert.equal(p.actor, netSeat);
      const b = parseTrailer(encodeRecord(p, true));
      assert.equal(b.turn, p.turn); assert.equal(b.ply, p.ply); assert.equal(b.v0, Math.fround(p.v0!));
      assert.ok(Number.isFinite(b.priorKL) && b.priorKL >= -1e-6);
    }
    // turn and ply grow through the game
    const ts = on.g.positions.map(p => p.turn!), ys = on.g.positions.map(p => p.ply!);
    assert.ok(ts.every((t, i) => i === 0 || t >= ts[i - 1]) && ys.every((y, i) => i === 0 || y >= ys[i - 1]));
  }
  assert.ok(sawTimeout, 'the 8-turn cap ends the first game');
});
