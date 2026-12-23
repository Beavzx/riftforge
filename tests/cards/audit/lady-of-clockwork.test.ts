// Engine audit 2026-12 (docs/engine-audit-2026-12.md, B12; docs/rulings.md, Jonathon 2026-12-22: "at once"): Lady of Clockwork,
// "... It becomes a unit gear with Might equal to its Energy cost until you choose another gear with me." The gear chosen earlier
// stops being a unit when the new gear is chosen — as the trigger goes on the chain, before anyone can respond — not when the
// ability resolves (which is what the engine did).
import { test } from 'node:test';
import { assert, game, setLegend, put, endTurn, resolveAll, yes, expectPending, act } from '../B8/b8-util.ts';
import { chars } from '../../../src/engine/chars.ts';
import { moveToZone, locOf } from '../../../src/engine/state.ts';
import { touch } from '../../../src/engine/testkit.ts';
import type { GameState, ObjId } from '../../../src/engine/types.ts';

const LADY = 'rad-145-167';

/** Alice's legend is Lady of Clockwork and `first` is her unit gear; it is her next main phase and the legend's question is asked. */
function withUnitGear(): { g: GameState; first: ObjId } {
  let g = game();
  setLegend(g, 0, LADY);
  const first = put(g, 0, 'b8-gear', 'base');
  g = endTurn(g); g = endTurn(g); g = resolveAll(g);
  g = resolveAll(yes(g));
  assert.equal(chars(g, first).type, 'Unit');
  return { g, first };
}
const nextMain = (g: GameState): GameState => { g = endTurn(g); g = endTurn(g); g = resolveAll(g); expectPending(g, 'optional', /Lady of Clockwork/); return g; };

test('Lady of Clockwork: the earlier gear stops being a unit as soon as another gear is chosen, before the ability resolves', () => {
  let { g, first } = withUnitGear();
  const second = put(g, 0, 'b8-gear7', 'base');
  g = yes(nextMain(g));                          // [1] paid, the other gear chosen: the trigger is on the chain
  assert.equal(g.chain.length, 1, 'not resolved yet');
  assert.deepEqual(g.chain[0].targets, [[second]]);
  assert.equal(chars(g, first).type, 'Gear', 'at once');
  assert.equal(chars(g, second).type, 'Gear', 'the new gear becomes a unit on resolution');
  g = resolveAll(g);
  assert.equal(chars(g, second).type, 'Unit');
  assert.equal(chars(g, first).type, 'Gear');
});

test('Lady of Clockwork: the new gear is removed in response — the earlier gear is a plain gear all the same', () => {
  let { g, first } = withUnitGear();
  const second = put(g, 0, 'b8-gear7', 'base');
  g = yes(nextMain(g));
  assert.equal(g.chain.length, 1);
  moveToZone(g, second, 'trash'); touch(g);      // (as a response would: the chosen gear is gone when the ability resolves)
  g = resolveAll(g);
  assert.equal(chars(g, first).type, 'Gear', 'it stopped being a unit when the other gear was chosen');
  assert.equal(g.pending!.kind, 'mainAction');
});

test('Lady of Clockwork: an earlier unit gear at a battlefield is a plain gear at once, and is recalled before anyone can respond', () => {
  let { g, first } = withUnitGear();
  g = act(g, { type: 'move', player: 0, units: [first], to: 1 });      // as a unit it moves to an open battlefield and takes it
  g = resolveAll(g);
  assert.equal(locOf(g, first), 1);
  put(g, 0, 'b8-gear7', 'base');
  g = yes(nextMain(g));
  assert.equal(g.chain.length, 1, 'the new choice is still on the chain');
  assert.equal(chars(g, first).type, 'Gear');
  assert.equal(locOf(g, first), 'base', 'a gear that is not a unit (and has no Deploy) does not stay at a battlefield');
});
