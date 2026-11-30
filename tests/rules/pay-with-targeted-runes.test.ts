// User 2026-11-29: "Battle Preparations didn't pay for itself when I showed off a gear". The runes it readies are targets
// chosen as it's played, before costs are paid (CR 355.5); auto-pay used to exhaust other runes (greedy by domain), so
// readying the chosen ones gave nothing back. Auto-pay now exhausts the play's own targeted runes first.
import { test } from 'node:test';
import { assert, S0, setRunes, addRunes, hand, put, act, P0 } from '../conformance/harness.ts';
import type { GameState, ObjId } from '../../src/engine/types.ts';

function playBP(pickRunes: (runes: ObjId[]) => ObjId[], showOff = true): { g: GameState; runes: ObjId[] } {
  let g = S0(); setRunes(g, P0, 2, 'calm'); addRunes(g, P0, 2, 'fury');
  const gold = put(g, P0, 'Gold', 'base', { token: true });
  const u = put(g, P0, 'V(2)', 'base');
  const runes = [...g.players[0].runesInPlay];
  g = act(g, { type: 'playCard', player: P0, obj: hand(g, P0, 'Battle Preparations') });
  for (let i = 0; i < 30 && g.pending && !(g.pending.kind === 'mainAction' && g.chain.length === 0); i++) {
    const d = g.pending; const o = d.options?.map(x => x.id) ?? [];
    if (!d.inStep) { g = act(g, { type: 'pass', player: d.player }); continue; }
    const ids = o.includes(gold) ? (showOff ? [gold] : []) : o.includes(u) ? [u] : /rune/i.test(d.prompt ?? '') ? pickRunes(o.filter(x => runes.includes(x))) : o.slice(0, 1);
    g = act(g, { type: 'choose', player: d.player, optionIds: ids });
  }
  return { g, runes };
}
const exhausted = (g: GameState, runes: ObjId[]) => runes.filter(r => g.objects[r].exhausted).length;

test('Battle Preparations: the runes chosen to ready are the ones paid with, so it pays for itself', () => {
  for (const pick of [(r: ObjId[]) => r.slice(-2), (r: ObjId[]) => r.slice(0, 2), (r: ObjId[]) => [r[0], r[3]]]) {
    const { g, runes } = playBP(pick);
    assert.equal(exhausted(g, runes), 0, 'both paid runes are readied again');
    assert.ok(g.log.some(l => /plays Battle Preparations/.test(l.text)));
  }
});

test('Battle Preparations: choosing one rune readies that one after paying with it (one rune stays exhausted)', () => {
  const { g, runes } = playBP(r => r.slice(-1));
  assert.equal(exhausted(g, runes), 1);
});

test('Battle Preparations without a show off: no runes readied, payment unchanged', () => {
  const { g, runes } = playBP(r => r.slice(-2), false);
  assert.equal(exhausted(g, runes), 2);
});
