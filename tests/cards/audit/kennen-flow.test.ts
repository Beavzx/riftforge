// Engine audit 2026-12 (docs/engine-audit-2026-12.md): Kennen, Storm of Shuriken's "[Flow] equal to its cost" on a spell that has
// its own, dearer [Flow].
import { test } from 'node:test';
import {
  game, exactMana, handCard, put, setBattlefield, setController, setLegend, assert, step, playCostOf, zoneOf, play, run, choose, act,
  activate, M, tokens, move, expectDecision,
} from './util.ts';
import { place } from '../../../src/engine/testkit.ts';
import type { GameState } from '../../../src/engine/types.ts';

const KENNEN = 'ven-113-166', LIGHTNING_RUSH = 'ven-156-166';
const paidFor = (ev: { type: string; [k: string]: unknown }[], obj: string) => ev.find(e => (e.type === 'play' || e.type === 'spellFinalized') && e.obj === obj)?.paid;

function kennenConquers(g: GameState): { g: GameState; lr: string } {
  const kennen = put(g, 0, KENNEN, 'base');
  const lr = place(g, 0, LIGHTNING_RUSH, 'trash');    // [1]; its own [Flow] is [2][A]
  g = move(g, 0, [kennen], 0);                        // an open battlefield: conquered once both players pass
  for (let i = 0; i < 8 && g.pending && g.pending.kind !== 'mainAction'; i++) g = g.pending.inStep ? choose(g, g.pending.options![0].id) : act(g, { type: 'pass', player: g.pending.player });
  assert.equal(g.battlefields[0].controller, 0, 'conquered');
  return { g, lr };
}

test('Kennen, Storm of Shuriken: a spell given "[Flow] equal to its cost" is played for that cost, not for its dearer printed Flow', () => {
  let g = game();
  exactMana(g, 0, 4, 'Chaos', 'Order');
  const k = kennenConquers(g);
  const r = step(k.g, { type: 'playCard', player: 0, obj: k.lr });
  assert.equal(r.rolledBack, null);
  assert.deepEqual(paidFor(r.events, k.lr), { energy: 1, power: 0 }, 'Lightning Rush for its own cost [1] (its printed Flow is [2][A])');
  g = run(r.g);
  for (let i = 0; i < 6 && g.pending?.inStep; i++) g = run(choose(g));
  assert.equal(zoneOf(g, k.lr), 'banishment', 'banished afterwards, as Flow does');
});

test('Lightning Rush from the trash without Kennen costs its printed Flow [2][A]', () => {
  let g = game();
  exactMana(g, 0, 4, 'Chaos', 'Order');
  const lr = place(g, 0, LIGHTNING_RUSH, 'trash');
  const r = step(g, { type: 'playCard', player: 0, obj: lr });
  assert.deepEqual(paidFor(r.events, lr), { energy: 2, power: 1 });
});
