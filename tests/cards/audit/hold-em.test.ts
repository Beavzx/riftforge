// Engine audit 2026-12 (docs/engine-audit-2026-12.md): Hold 'Em's "if you've played a unit or gear to a battlefield this turn".
import { test } from 'node:test';
import {
  game, exactMana, handCard, put, setBattlefield, setController, setLegend, assert, step, playCostOf, zoneOf, play, run, choose, act,
  activate, M, tokens, move, expectDecision,
} from './util.ts';
import { place } from '../../../src/engine/testkit.ts';
import type { GameState } from '../../../src/engine/types.ts';

const HOLD_EM = 'rad-070-167';

test("Hold 'Em: [2] less if you've played a unit or gear to a battlefield this turn — also after that unit moved away, and when Hold 'Em wasn't in hand yet", () => {
  let g = game();
  setController(g, 0, 0); put(g, 0, 't-u1', 0);
  exactMana(g, 0, 8, 'Body');
  const acc = handCard(g, 0, 't-accel');              // [Accelerate]: enters ready
  g = play(g, 0, acc, { destination: 0 });
  if (g.pending?.inStep) g = choose(g, 'yes');
  g = run(g);
  g = run(act(g, { type: 'move', player: 0, units: [acc], to: 'base' }));
  const h = handCard(g, 0, HOLD_EM);                  // as if drawn now
  assert.equal(playCostOf(g, 0, h)!.energy, 1, '[3] - [2]');
  // no unit or gear played to a battlefield this turn: full cost
  let n = game();
  exactMana(n, 0, 8, 'Body');
  const u = handCard(n, 0, 't-u1');
  n = run(play(n, 0, u, { destination: 'base' }));
  assert.equal(playCostOf(n, 0, handCard(n, 0, HOLD_EM))!.energy, 3);
});
