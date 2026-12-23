// Engine audit 2026-12 (docs/engine-audit-2026-12.md): Frigid Jewel's "second card each turn".
import { test } from 'node:test';
import {
  game, exactMana, handCard, put, setBattlefield, setController, setLegend, assert, step, playCostOf, zoneOf, play, run, choose, act,
  activate, M, tokens, move, expectDecision,
} from './util.ts';
import { place } from '../../../src/engine/testkit.ts';
import type { GameState } from '../../../src/engine/types.ts';

const FRIGID_JEWEL = 'unl-074-219', CAPTAIN = 'rad-129-167', SCUTTLE = 'unl-053-219';

test('Frigid Jewel: "your second card each turn" counts every card drawn this turn — played after the second draw, the third does not trigger it', () => {
  let g = game();                                     // turn 1: the Draw Phase card was the first
  exactMana(g, 0, 8, 'Order', 'Mind');
  const u = put(g, 0, 't-u1', 'base');
  place(g, 0, 't-u2', 'deckTop');                     // something Trifarian Captain can reveal and draw
  const cap = handCard(g, 0, CAPTAIN), jewel = handCard(g, 0, FRIGID_JEWEL), crab = handCard(g, 0, SCUTTLE);
  g = run(play(g, 0, cap, { destination: 'base' }));
  expectDecision(g, 'chooseCards', 0);
  g = run(choose(g, g.pending!.options![0].id));      // "reveal ... and draw it": the second card drawn this turn
  assert.equal(g.ex.counts['draws:0'], 2);
  g = run(play(g, 0, jewel, { destination: 'base' }));
  g = run(play(g, 0, crab, { destination: 'base' })); // Scuttle Crab draws the third card
  assert.equal(g.ex.counts['draws:0'], 3);
  assert.equal(g.pending!.kind, 'mainAction', 'no Frigid Jewel trigger for the third card');
  assert.equal(M(g, u), 1);
});

test('Frigid Jewel: a specific-card draw ("reveal ... and draw it") is the second card when the Jewel is already there', () => {
  let g = game();
  exactMana(g, 0, 8, 'Order', 'Mind');
  const u = put(g, 0, 't-u1', 'base');
  put(g, 0, FRIGID_JEWEL, 'base');
  place(g, 0, 't-u2', 'deckTop');
  const cap = handCard(g, 0, CAPTAIN);
  g = run(play(g, 0, cap, { destination: 'base' }));
  g = run(choose(g, g.pending!.options![0].id));      // the Captain's draw: second card this turn → the Jewel triggers
  expectDecision(g, 'chooseTargets', 0);
  g = run(choose(g, u));
  assert.equal(M(g, u), 3, '+2 this turn');
});
