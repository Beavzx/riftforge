// Hidden-card labels (epyc-3, Jonathon's ruling 2026-12-01): a training target only, recorded in the shard v2 trailer
// (selfplay.recordHidden), never an input. src/ai/selfplay/hidden-labels.ts, shards.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getLegalActions } from '../../../src/engine/index.ts';
import type { GameState, PlayerId } from '../../../src/engine/types.ts';
import { cardIdxOf, ENTITY, encodeActions, encodeObservation, packObs } from '../../../src/ai/encode/index.ts';
import { determinize } from '../../../src/ai/determinize.ts';
import { hiddenCardLabels, type HiddenLabels } from '../../../src/ai/selfplay/hidden-labels.ts';
import {
  encodeRecord, FLAG_AUX, FLAG_HIDDEN, FLAG_POLICY, hiddenBytes, ShardWriter, TRAILER_BYTES, TRAILER_VERSION,
  TRAILER_VERSION_HIDDEN, type Position,
} from '../../../src/ai/selfplay/shards.ts';
import { playTrainingGame } from '../../../src/ai/selfplay/opponents.ts';
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import { UniformEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { loadDeckFile, type NamedDeck } from '../../../src/ai/selfplay/decks.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { clone } from '../../../src/engine/util.ts';
import { samplePositions } from './_util.ts';

/** the same file hash shard-v2.test.ts pins for the version-1 format of these positions */
const V1_FILE_SHA256 = '0dcc2abcb860e58d92a53a3a3037b6b6e15c4f41bd7cee7a7703b99421310eb5';

function samplePos(): { states: GameState[]; pos: Position[] } {
  const states = samplePositions(21, 12, 3);
  const pos = states.map((g, i) => {
    const p = g.pending!.player; const legal = getLegalActions(g, p); const obs = encodeObservation(g, p); const acts = encodeActions(g, p, legal, obs);
    const pi = new Float32Array(acts.n).fill(1 / acts.n);
    return { obs, acts, actor: p, policy: pi, q: 0.25, z: i % 2 ? 1 : -1 } as Position;
  });
  return { states, pos };
}
function writeShard(pos: Position[], opts?: { aux?: boolean; hidden?: boolean }): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), 'rfs-hid-'));
  try {
    const w = opts ? new ShardWriter(dir, 1, 1, opts) : new ShardWriter(dir, 1, 1);
    w.addGame(pos);
    const f = readdirSync(dir).filter(n => n.endsWith('.rfs'));
    return new Uint8Array(readFileSync(join(dir, f[0])));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** count the opponent's hidden hand / facedown cards by hand, straight from the state */
function expected(g: GameState, actor: PlayerId): HiddenLabels {
  const by = new Map<number, [number, number, number]>(); let hand = 0, facedown = 0;
  const opp = 1 - actor;
  for (const id of g.players[opp].hand) {
    if (g.ex.revealed.includes(id)) continue;
    const k = cardIdxOf(g.objects[id].cardId); const e = by.get(k) ?? [k, 0, 0]; e[1]++; hand++; by.set(k, e);
  }
  for (const o of Object.values(g.objects)) {
    if (o.zone !== 'facedown' || o.owner !== opp || o.controller !== opp || g.ex.revealed.includes(o.id)) continue;
    const k = cardIdxOf(o.cardId); const e = by.get(k) ?? [k, 0, 0]; e[2]++; facedown++; by.set(k, e);
  }
  return { entries: [...by.values()].sort((a, b) => a[0] - b[0]), hand, facedown };
}

test('labels on a scripted state: opponent hand and facedown counts per card; revealed and own cards excluded; aligned with the unseen rows', () => {
  const { states } = samplePos();
  const g = clone(states[2]) as GameState;
  const actor = g.pending!.player, opp = 1 - actor;
  const hand = g.players[opp].hand;
  assert.ok(hand.length >= 3, 'the opponent holds cards');
  // script: the first opponent hand card goes facedown at battlefield 0, the second is revealed
  const fd = hand.shift()!;
  Object.assign(g.objects[fd], { zone: 'facedown', battlefieldIndex: 0, faceDown: true });
  g.ex.revealed = [...g.ex.revealed, hand[0]];
  g.ex.dirty = true;
  const L = hiddenCardLabels(g, actor);
  assert.deepEqual(L, expected(g, actor));
  assert.equal(L.facedown, 1); assert.equal(L.hand, hand.length - 1);
  // every label entry matches one opponent unseen row of the frame (same card index), whose copy count covers it
  const obs = encodeObservation(g, actor);
  const F = ENTITY.dim, at = ENTITY.at;
  const rows = new Map<number, number>();
  for (let r = 0; r < obs.nEntities; r++) {
    if (obs.entities[r * F + at['kind:unseen']] === 1 && obs.entities[r * F + at.ownerMe] === 0) rows.set(obs.cardIdx[r], Math.round(obs.entities[r * F + at['unseen:count']] * 3));
  }
  for (const [k, nh, nf] of L.entries) {
    assert.ok(rows.has(k), `unseen row for card index ${k}`);
    assert.ok(nh + nf <= 3 ? rows.get(k)! >= nh + nf : rows.get(k) === 3);
  }
  // the actor's own hand never appears; the other seat's label is about the actor's cards
  if (g.ex.cancelFor === undefined) {
    const mine = hiddenCardLabels(g, opp as PlayerId);
    assert.equal(mine.hand, g.players[actor].hand.filter(id => !g.ex.revealed.includes(id)).length);
  }
});

test('recordHidden off: shard bytes identical to before (fixture), whatever labels a position carries', () => {
  const { states, pos } = samplePos();
  for (const [i, p] of pos.entries()) p.hid = hiddenCardLabels(states[i], p.actor as PlayerId);
  assert.equal(sha(writeShard(pos)), V1_FILE_SHA256);
  // trailer version 1 with recordAux alone: the labels are not written, the record is as before
  for (const p of pos) {
    const withHid = encodeRecord(p, true), without = encodeRecord({ ...p, hid: undefined }, true);
    assert.deepEqual(withHid, without);
    assert.deepEqual(encodeRecord(p, true, false), without);
    assert.deepEqual(encodeRecord(p, false, true), encodeRecord(p));   // no trailer: no labels either
  }
  assert.throws(() => new ShardWriter(mkdtempSync(join(tmpdir(), 'rfs-hid-')), 1, 1, { hidden: true }), /recordAux/);
});

test('trailer version 2 = version-1 trailer + hidden-label block; flag 32 only with labels; frame untouched', () => {
  const { states, pos } = samplePos();
  for (const [i, p] of pos.entries()) {
    p.trailer = { flags: FLAG_AUX | FLAG_POLICY, gameId: 7, oppKind: 0, priorKL: 0.1, aux: new Float32Array(6) };
    if (i !== 3) p.hid = hiddenCardLabels(states[i], p.actor as PlayerId);
    const a = encodeRecord(p, true), b = encodeRecord(p, true, true);
    assert.equal(b.byteLength, a.byteLength + hiddenBytes(p.hid));
    const da = new DataView(a.buffer), db = new DataView(b.buffer);
    assert.equal(db.getUint32(0, true), da.getUint32(0, true) + hiddenBytes(p.hid));
    const k = a.byteLength - TRAILER_BYTES;
    assert.deepEqual(b.subarray(4, k), a.subarray(4, k), 'frame, z, q, pi identical');
    assert.equal(da.getUint16(k, true), TRAILER_VERSION); assert.equal(db.getUint16(k, true), TRAILER_VERSION_HIDDEN);
    assert.equal(db.getUint32(k + 4, true), FLAG_AUX | FLAG_POLICY | (p.hid ? FLAG_HIDDEN : 0));
    assert.deepEqual(b.subarray(k + 8, k + TRAILER_BYTES), a.subarray(k + 8, k + TRAILER_BYTES));
    let o = k + TRAILER_BYTES;
    const n = db.getUint16(o, true);
    assert.equal(n, p.hid?.entries.length ?? 0);
    assert.equal(db.getUint8(o + 2), p.hid?.hand ?? 0); assert.equal(db.getUint8(o + 3), p.hid?.facedown ?? 0);
    o += 4;
    for (let j = 0; j < n; j++, o += 4) assert.deepEqual([db.getUint16(o, true), db.getUint8(o + 2), db.getUint8(o + 3)], p.hid!.entries[j]);
    assert.equal(o, b.byteLength);
  }
  assert.ok(pos.some(p => (p.hid?.entries.length ?? 0) > 0));
});

test('labels never enter the observation: across determinisations the frame is identical while the labels differ', () => {
  const states = [...samplePositions(21, 12, 3), ...samplePositions(77, 12, 5)];
  let differ = 0, checked = 0;
  for (const g of states) {
    const actor = g.pending!.player;
    const real = packObs(encodeObservation(g, actor), encodeActions(g, actor, getLegalActions(g, actor), encodeObservation(g, actor)), 0);
    const labels = new Set<string>();
    const r = makeRng(5 + checked);
    for (let k = 0; k < 6; k++) {
      const d = determinize(g, actor, r);
      const o = encodeObservation(d, actor);
      const f = packObs(o, encodeActions(d, actor, getLegalActions(d, actor), o), 0);
      assert.deepEqual(f, real, 'the frame does not depend on the hidden cards');
      labels.add(JSON.stringify(hiddenCardLabels(d, actor).entries));
    }
    labels.add(JSON.stringify(hiddenCardLabels(g, actor).entries));
    if (labels.size > 1) differ++;
    checked++;
  }
  // the labels change with the hidden cards in most positions, so the identical frame cannot carry them
  assert.ok(differ >= checked / 2, `labels differed in ${differ} of ${checked} positions`);
});

const D = join(import.meta.dirname, '../../../data/meta-decks/');
const decks: [NamedDeck, NamedDeck] = [loadDeckFile(D + '01-azir.json'), loadDeckFile(D + '02-vex.json')];
const fast = { ...DEFAULT_SEARCH, fullSims: 4, fastSims: 2, fullProb: 0.5, maxConsidered: 4 };

test('recordHidden in played games: same game, same records up to the label block; labels are the real hidden cards', async () => {
  const caps = { ...DEFAULT_CAPS, maxTurns: 10 };
  const run = async (recordHidden: boolean) => playTrainingGame({ env: new FactoredEnv(), ev: new UniformEvaluator(0, 0.3), search: fast, caps,
    rng: makeRng(41), decks, seed: 41, firstPlayer: 1, kind: 'self', netSeat: null, pointsShaping: 0, recordAux: true, gameId: 9,
    ...(recordHidden ? { recordHidden } : {}) });
  const off = await run(false), on = await run(true);
  const { ms: _a, ...ra } = off.r, { ms: _b, ...rb } = on.r;
  assert.deepEqual(rb, ra, 'recording the labels changes nothing in the game');
  assert.equal(on.positions.length, off.positions.length);
  assert.ok(on.positions.length > 0);
  let withCards = 0;
  for (let i = 0; i < on.positions.length; i++) {
    const p = on.positions[i];
    assert.equal(off.positions[i].hid, undefined);
    assert.deepEqual(encodeRecord(p, true), encodeRecord(off.positions[i], true), 'trailer-1 bytes identical');
    assert.deepEqual(encodeRecord(p), encodeRecord(off.positions[i]), 'v1 bytes identical');
    assert.ok(p.hid);
    assert.equal(p.hid.entries.reduce((s, e) => s + e[1], 0), p.hid.hand);
    assert.equal(p.hid.entries.reduce((s, e) => s + e[2], 0), p.hid.facedown);
    if (p.hid.entries.length) withCards++;
  }
  assert.ok(withCards > 0);
});
