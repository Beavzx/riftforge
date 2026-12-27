// A target (and a "[1] or [A] less" reduction) is offered on the terms the play was listed on (src/engine/play.ts payTerms).
// When a play can't be paid for before the targets are chosen, the engine kept every target that did not raise the cost,
// "in case a later choice brings a discount" (an optional additional cost offered after the targets: Starry-Eyed
// Songstress's "[2] less"). But that discount may not be the one the play needs. Parallel Convergence ([2][M]) with no
// Mind rune can only be paid for by choosing Irelia, Graceful ("your spells that choose me cost [1] or [A] less") and
// taking "[A] less"; with the Songstress as the legend every other unit was offered too, and "[1] less" as well, and
// each of them undid the play (found by the targeted fuzz of the joint-cost fix, 2026-12-27: seeds 479, 524, 778, 1126).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { game, setRunes, legend, put, handCard, act, getLegalActions, setController } from '../cards/B1/_util.ts';
import type { GameState, ObjId } from '../../src/engine/types.ts';

const SONGSTRESS = 'rad-151-167', CONVERGENCE = 'rad-051-167', IRELIA = 'sfd-141-221';

function setup(songstress: boolean): { g: GameState; spell: ObjId; irelia: ObjId; others: ObjId[] } {
  const g = game();
  setRunes(g, 0, { Fury: 6 });                     // energy for [2], nothing that pays [M]
  if (songstress) legend(g, 0, SONGSTRESS);
  setController(g, 0, 0);
  const irelia = put(g, 0, IRELIA, 0), others = [put(g, 0, 't-u3', 0), put(g, 0, 't-u2', 0)];
  return { g, spell: handCard(g, 0, CONVERGENCE), irelia, others };
}
const listed = (g: GameState, id: ObjId) => getLegalActions(g, 0).some(a => a.type === 'playCard' && a.obj === id);

/** Every listed answer of the play in progress, to the end: the prompts met, and no answer may undo the play. */
function walk(s: GameState, seen: Set<string>, depth = 0): number {
  if (!s.pending?.inStep) return 1;
  assert.ok(depth < 8);
  seen.add(`${s.pending.kind}: ${s.pending.prompt} [${(s.pending.options ?? []).map(o => o.label).join(' | ')}]`);
  const as = getLegalActions(s, s.pending.player).filter(x => x.type !== 'cancel');
  assert.ok(as.length > 0, `no legal answer at "${s.pending.prompt}"`);
  let n = 0;
  for (const a of as) { const r = act(s, a); assert.notEqual(r.ex.lastEvents[0]?.type, 'rollback', `"${s.pending.prompt}" ${JSON.stringify(a)} undid the play`); n += walk(r, seen, depth + 1); }
  return n;
}

for (const songstress of [true, false]) {
  test(`only the target and the reduction the play can be paid for with are offered (${songstress ? 'a later optional discount exists' : 'no later discount'})`, () => {
    const { g, spell, irelia } = setup(songstress);
    assert.ok(listed(g, spell), 'payable by choosing Irelia and taking [A] less');
    const s = act(g, { type: 'playCard', player: 0, obj: spell });
    assert.notEqual(s.ex.lastEvents[0]?.type, 'rollback');
    const seen = new Set<string>();
    assert.ok(walk(s, seen) >= 1);
    const prompts = [...seen].join('\n');
    assert.doesNotMatch(prompts, /Deal 5 to a unit at a battlefield/, 'the target is not asked: Irelia is the only unit the play can be paid for with');
    assert.doesNotMatch(prompts, /Which cost reduction/, 'nor the reduction: only [A] less pays');
    if (songstress) assert.match(prompts, /Starry-Eyed Songstress/, 'the optional discount is still offered');
    // one way through: Irelia is the target, and a friendly unit went back to hand as the spell's own cost
    let t = s;
    for (let i = 0; i < 6 && t.pending?.inStep; i++) t = act(t, getLegalActions(t, 0).filter(x => x.type !== 'cancel')[0]);
    const item = t.chain.find(c => c.source === spell)!;
    assert.deepEqual(item.targets, [[irelia]]);
    assert.equal(t.players[0].hand.length, g.players[0].hand.length, 'the spell left the hand and one unit came back to it');
  });
}

test('without Irelia the play is not listed at all', () => {
  const { g, spell, irelia } = setup(true);
  g.objects[irelia].cardId = 't-u3';
  assert.equal(listed(g, spell), false);
});
