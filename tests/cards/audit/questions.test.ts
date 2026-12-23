// Engine audit 2026-12 (docs/engine-audit-2026-12.md, "Questions for Jonathon"): each test here pins what the engine does TODAY in
// a situation where a ruling source disagrees with it and the audit did not change the engine. If the answer to the question is
// "change it", the test is rewritten with the fix.
import { test } from 'node:test';
import { assert } from '../B8/b8-util.ts';
import { game, exactMana, handCard, put, setBattlefield, setController, play, choose, pass, M } from './util.ts';

const ABANDONED_HALL = 'unl-205-219', DISCIPLINE = 'ogn-058-298';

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
