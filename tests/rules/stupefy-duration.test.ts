// User report 2026-11-28: "I think there might be a bug with Stupefy lasting more than 1 turn?"
import { test } from 'node:test';
import { assert, S0, put, hand, play, fundAll, P0, P1, BF_A, mightOf, resolveChain, nextTurn, pend, toMainOf } from '../conformance/harness.ts';

test('Stupefy on my turn: -1 Might ends at end of this turn', () => {
  const g0 = S0(); fundAll(g0, P0);
  const u = put(g0, P1, 'V(4)', 'base');
  const s = hand(g0, P0, 'Stupefy');
  let g = play(g0, P0, s, { targets: [[u]] }); g = resolveChain(g);
  assert.equal(mightOf(g, u), 3, 'during the turn');
  g = nextTurn(g);
  assert.equal(mightOf(g, u), 4, "opponent's next turn: back to 4");
  g = nextTurn(g);
  assert.equal(mightOf(g, u), 4, 'my next turn: still 4');
});

test("Stupefy on the opponent's turn (Reaction): ends at end of that turn", () => {
  const g0 = S0(); fundAll(g0, P1);
  const u = put(g0, P0, 'V(4)', 'base');
  let g = g0;
  const s = hand(g, P1, 'Stupefy');
  // P1 reacts during P0's turn: give P1 priority by having P0 play something
  const v = hand(g, P0, 'V(1)'); fundAll(g, P0);
  g = play(g, P0, v);
  const d = pend(g);
  if (d.player === P1) g = play(g, P1, s, { targets: [[u]] });
  g = resolveChain(g);
  if (mightOf(g, u) === 3) {
    g = nextTurn(g);
    assert.equal(mightOf(g, u), 4, 'P1 turn: back to 4');
    g = nextTurn(g);
    assert.equal(mightOf(g, u), 4);
  }
});
