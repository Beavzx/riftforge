// Engine audit 2026-12 (docs/engine-audit-2026-12.md, "Questions for Jonathon"): each test here pins what the engine does TODAY in
// a situation where a ruling source disagrees with it and the audit did not change the engine. If the answer to the question is
// "change it", the test is rewritten with the fix.
import { test } from 'node:test';
import { assert, game as b8game, setLegend, put as b8put, endTurn, resolveAll, yes, expectPending } from '../B8/b8-util.ts';
import { chars } from '../../../src/engine/chars.ts';
import { game, exactMana, handCard, put, setBattlefield, setController, play, choose, pass, M } from './util.ts';

const LADY = 'rad-145-167', ABANDONED_HALL = 'unl-205-219', DISCIPLINE = 'ogn-058-298', IRELIA = 'sfd-057-221', CLOTH_ARMOR = 'sfd-064-221';

test('Q1 Lady of Clockwork: the gear chosen earlier is still a unit while the new choice is on the chain (it stops on resolution)', () => {
  let g = b8game();
  setLegend(g, 0, LADY);
  const first = b8put(g, 0, 'b8-gear', 'base');
  g = endTurn(g); g = endTurn(g); g = resolveAll(g);
  g = resolveAll(yes(g));
  assert.equal(chars(g, first).type, 'Unit');
  const second = b8put(g, 0, 'b8-gear7', 'base');
  g = endTurn(g); g = endTurn(g); g = resolveAll(g);
  expectPending(g, 'optional', /Lady of Clockwork/);
  g = yes(g);                                   // [1] paid, the other gear chosen: the trigger is on the chain
  assert.equal(g.chain.length, 1);
  assert.deepEqual(g.chain[0].targets, [[second]]);
  // riftboundfaq.com (Lady of Clockwork, ruling 6): the first gear stops being a unit now, "before the new ability resolves"
  assert.equal(chars(g, first).type, 'Unit', 'engine today: still a unit in the response window');
  g = resolveAll(g);
  assert.equal(chars(g, first).type, 'Gear');
  assert.equal(chars(g, second).type, 'Unit');
});

test('Q2 Abandoned Hall: the unit that gets +1 is chosen when the trigger resolves, not when it goes on the chain', () => {
  let g = game();
  setBattlefield(g, 0, ABANDONED_HALL); setController(g, 0, 0);
  const a = put(g, 0, 't-u3', 0), b = put(g, 0, 't-u2', 0);
  exactMana(g, 0, 3, 'Calm');
  g = play(g, 0, handCard(g, 0, DISCIPLINE));
  g = choose(g, a);                              // Discipline: +2 on a
  for (let i = 0; i < 6 && g.chain[0]?.kind !== 'trigger'; i++) g = pass(g);
  assert.equal(g.chain.length, 1, 'the Hall trigger is on the chain after the spell resolved');
  // riftboundfaq.com (Abandoned Hall, ruling 2): "The ability chooses its target when it finalizes"
  assert.deepEqual(g.chain[0].targets, [], 'engine today: no unit chosen yet');
  for (let i = 0; i < 4 && !g.pending!.inStep; i++) g = pass(g);
  assert.equal(g.pending!.kind, 'chooseTargets');
  assert.deepEqual(g.pending!.options!.map(o => o.id).sort(), [a, b].sort());
  g = choose(g, b);
  assert.equal(M(g, b), 2 + 1);
});

test('Q4 Quick-Draw: the unit is picked when the trigger resolves, and picking it is not choosing it (no +1 for Irelia, Fervent)', () => {
  let g = game();
  exactMana(g, 0, 3, 'Calm');
  const irelia = put(g, 0, IRELIA, 'base');
  put(g, 0, 't-u3', 'base');
  const armor = handCard(g, 0, CLOTH_ARMOR);
  g = play(g, 0, armor);
  // CR 819.1.d / 355.10, docs/keywords.md and riftboundfaq.com (Equipment, ruling 4): the unit is a target, chosen as the
  // trigger goes on the chain. The fix is ready on branch audit/quick-draw-target; it moves this prompt in about a fifth of games.
  assert.equal(g.pending!.inStep, false, 'engine today: the trigger goes on the chain without a unit');
  assert.deepEqual(g.chain[0].targets, []);
  for (let i = 0; i < 4 && !g.pending!.inStep; i++) g = pass(g);
  assert.equal(g.pending!.kind, 'chooseCards');
  g = choose(g, irelia);
  assert.equal(g.objects[armor].attachedTo, irelia);
  assert.equal(M(g, irelia), 4, 'engine today: no "When you choose or ready me" +1');
});

