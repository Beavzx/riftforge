// Engine audit 2026-12 (docs/engine-audit-2026-12.md): Quick-Draw, "When you play this, attach it to a unit you control". The
// unit is a target (CR 819.1.d, 355.10; docs/keywords.md): chosen as the trigger goes on the chain, and "chosen" for
// "When you choose me" (Irelia, Fervent). The engine picked it on resolution without choosing it.
import { test } from 'node:test';
import { game, exactMana, handCard, put, assert, run, slay, zoneOf, expectDecision, choose, play, M } from './util.ts';

const IRELIA = 'sfd-057-221', CLOTH_ARMOR = 'sfd-064-221', LONG_SWORD = 'sfd-022-221';

test('Quick-Draw: the unit is chosen as the trigger goes on the chain, and Irelia, Fervent is "chosen" (+1 this turn)', () => {
  let g = game();
  exactMana(g, 0, 3, 'Calm');
  const irelia = put(g, 0, IRELIA, 'base');
  const other = put(g, 0, 't-u3', 'base');
  const armor = handCard(g, 0, CLOTH_ARMOR);
  assert.equal(M(g, irelia), 4);
  g = play(g, 0, armor);
  assert.deepEqual(expectDecision(g, 'chooseTargets', 0).sort(), [irelia, other].sort());
  assert.equal(g.chain.filter(c => !c.pending).length, 0, 'asked before the trigger is on the chain: nobody has responded yet');
  g = run(choose(g, irelia));
  assert.equal(g.objects[armor].attachedTo, irelia);
  assert.equal(M(g, irelia), 5, '"When you choose or ready me, give me +1 [S] this turn"');
});

test('Quick-Draw: the chosen unit leaves in response: the gear is not attached to another unit', () => {
  let g = game();
  exactMana(g, 0, 3, 'Fury');
  const a = put(g, 0, 't-u2', 'base'), b = put(g, 0, 't-u3', 'base');
  const sword = handCard(g, 0, LONG_SWORD);
  g = play(g, 0, sword);
  expectDecision(g, 'chooseTargets', 0);
  g = choose(g, a);
  assert.equal(g.chain.length, 1, 'the Quick-Draw trigger is on the chain with its target');
  g = run(slay(g, 0, a));                        // a dies before the trigger resolves
  assert.equal(zoneOf(g, a), 'trash');
  assert.equal(g.objects[sword].attachedTo ?? null, null, 'no new choice on resolution');
  assert.ok(!Object.values(g.objects).some(o => o.attachedTo === b), 'nothing attached to the other unit');
  assert.equal(zoneOf(g, sword), 'base');
});

test('Quick-Draw with no unit: nothing to choose, the gear stays in base', () => {
  let g = game();
  exactMana(g, 0, 3, 'Fury');
  const sword = handCard(g, 0, LONG_SWORD);
  g = run(play(g, 0, sword));
  assert.equal(g.pending!.kind, 'mainAction');
  assert.equal(zoneOf(g, sword), 'base');
  assert.equal(g.objects[sword].attachedTo ?? null, null);
});
