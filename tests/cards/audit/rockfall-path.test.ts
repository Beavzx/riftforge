// Engine audit 2026-12 (docs/engine-audit-2026-12.md): Rockfall Path ("Units can't be played here.") is not a choice for effects
// that let a player choose where a unit or unit token is played.
import { test } from 'node:test';
import {
  game, exactMana, handCard, put, setBattlefield, setController, setLegend, assert, step, playCostOf, zoneOf, play, run, choose, act,
  activate, M, tokens, move, expectDecision,
} from './util.ts';
import { place } from '../../../src/engine/testkit.ts';
import type { GameState } from '../../../src/engine/types.ts';

const ROCKFALL = 'sfd-216-221', HERALD_ARCANE = 'ogn-265-298', ARMORY = 'sfd-168-221', THRILL = 'unl-184-219';

test('Rockfall Path is not offered as the place for a played unit token (Herald of the Arcane, Vanguard Armory)', () => {
  let g = game();
  const legend = setLegend(g, 0, HERALD_ARCANE);      // [1], [T]: Play a 1 [S] Recruit unit token.
  setBattlefield(g, 0, ROCKFALL); setController(g, 0, 0); put(g, 0, 't-u1', 0);
  setController(g, 1, 0); put(g, 0, 't-u1', 1);       // a second battlefield of mine, where units can be played
  exactMana(g, 0, 3);
  g = run(activate(g, 0, legend));
  expectDecision(g, 'chooseDestination', 0);
  assert.deepEqual(g.pending!.options!.map(o => o.id).sort(), ['1', 'base'], 'base or the other battlefield');
  g = run(choose(g, '1'));
  assert.equal(tokens(g, 0, 'Recruit').length, 1);
  // only Rockfall Path and the base: no choice is asked, the tokens go to the base
  let h = game();
  setBattlefield(h, 0, ROCKFALL); setController(h, 0, 0); put(h, 0, 't-u1', 0);
  const armory = put(h, 0, ARMORY, 'base');
  h = run(activate(h, 0, armory));
  assert.equal(h.pending!.kind, 'mainAction');
  assert.equal(tokens(h, 0, 'Recruit').length, 3, 'three Recruits, none lost at Rockfall Path');
});

test('Thrill of the Hunt: "plays it to any battlefield" does not offer Rockfall Path (the unit stayed banished)', () => {
  let g = game();
  setBattlefield(g, 0, ROCKFALL);
  exactMana(g, 0, 3, 'Fury', 'Body');
  const u = put(g, 0, 't-u3', 'base');
  const th = handCard(g, 0, THRILL);
  g = run(play(g, 0, th));
  // one battlefield left to choose: played there without a prompt
  assert.equal(zoneOf(g, u), 'battlefield');
  assert.equal(g.objects[u].battlefieldIndex, 1);
});
