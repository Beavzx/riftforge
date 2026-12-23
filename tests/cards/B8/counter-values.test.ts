// A counter holds a count, never an object number (2026-12-23, docs/ai/schema-v3-spec.md §9).
// The observation reads every counter (src/ai/encode/obs.ts `counter:other`), and an object number differs by seat:
// Lady of Clockwork's `clockwork` counter held the legend's number (1 in seat 0, 58 in seat 1), so the same Orianna
// position read 0.6 in one seat and 1.0 in the other. The reference now lives in g.ex.memo; the counter is 1.
import { test } from 'node:test';
import { assert, game, setLegend, endTurn, put, resolveAll, yes, expectPending, might } from './b8-util.ts';
import { chars } from '../../../src/engine/chars.ts';
import { encodeObservation, ENTITY } from '../../../src/ai/encode/index.ts';
import type { GameState, ObjId, PlayerId } from '../../../src/engine/types.ts';

const maxCounter = (g: GameState) => Math.max(0, ...Object.values(g.objects).flatMap(o => Object.values(o.counters)));
const other = (g: GameState, p: PlayerId, id: ObjId) => { const o = encodeObservation(g, p); return o.entities[o.entityOf.get(id)! * ENTITY.dim + ENTITY.at['counter:other']]; };

/** Lady of Clockwork for `seat`, a 2-cost gear animated at the start of that player's Main Phase */
function animated(seat: PlayerId): { g: GameState; gear: ObjId } {
  let g = game();
  setLegend(g, seat, 'rad-145-167');
  const gear = put(g, seat, 'b8-gear', 'base');
  if (seat === 1) g = endTurn(g); else { g = endTurn(g); g = endTurn(g); }
  g = resolveAll(g);
  expectPending(g, 'optional', /Lady of Clockwork/);
  g = resolveAll(yes(g));
  assert.equal(chars(g, gear).type, 'Unit'); assert.equal(might(g, gear), 2);
  return { g, gear };
}

test('Lady of Clockwork: the clockwork counter is 1 in either seat, and the observation reads the same', () => {
  const a = animated(0), b = animated(1);
  assert.equal(a.g.objects[a.gear].counters.clockwork, 1);
  assert.equal(b.g.objects[b.gear].counters.clockwork, 1);
  assert.ok(maxCounter(a.g) <= 12 && maxCounter(b.g) <= 12, 'no counter holds an object number');
  assert.equal(other(a.g, 0, a.gear), other(b.g, 1, b.gear));
  assert.equal(other(a.g, 0, a.gear), Math.fround(0.3));   // clockwork 1 + unitGearMight 2, over 10
});

test('Lady of Clockwork in seat 1: choosing another gear ends the first one (the reference survived the move out of the counter)', () => {
  let { g, gear } = animated(1);
  const g2 = put(g, 1, 'b8-gear7', 'base');
  g = endTurn(g); g = endTurn(g);
  g = resolveAll(g);
  g = resolveAll(yes(g));      // the current unit gear is not offered again: g2 is the only choice
  assert.equal(chars(g, gear).type, 'Gear', 'the previous gear stops being a unit');
  assert.equal(g.objects[gear].counters.clockwork, undefined);
  assert.equal(might(g, g2), 7); assert.equal(g.objects[g2].counters.clockwork, 1);
});

test('two Ladies of Clockwork: each ends only the gear it animated itself', () => {
  let g = game();
  setLegend(g, 0, 'rad-145-167'); setLegend(g, 1, 'rad-145-167');
  const a1 = put(g, 0, 'b8-gear', 'base'), b1 = put(g, 1, 'b8-gear', 'base');
  g = endTurn(g); g = resolveAll(g); g = resolveAll(yes(g));                       // player 1 animates b1
  g = endTurn(g); g = resolveAll(g); g = resolveAll(yes(g));                       // player 0 animates a1
  assert.equal(chars(g, a1).type, 'Unit'); assert.equal(chars(g, b1).type, 'Unit');
  const b2 = put(g, 1, 'b8-gear7', 'base');
  g = endTurn(g); g = resolveAll(g); g = resolveAll(yes(g));                       // player 1 chooses b2
  assert.equal(chars(g, b1).type, 'Gear'); assert.equal(chars(g, b2).type, 'Unit');
  assert.equal(chars(g, a1).type, 'Unit', "the other Lady's gear is untouched");
});
