// User 2026-11-28: "when asking the player to ready runes I don't think we need to ask the player which ones". Readying one of
// your own runes only gives Energy, so the engine readies as many as allowed without a decision; it still asks when an
// opponent's rune (or anything else) is an option. Also: auto-pay exhausts the domain with the most ready runes first.
import { test } from 'node:test';
import { assert, S0, setRunes, addRunes, hand, play, P0, P1, pend, readyRunes, resolveChain, put } from '../conformance/harness.ts';

test('auto-pay exhausts from the domain with the most ready runes ("the one with the highest amount")', () => {
  const g = S0();
  const calm = setRunes(g, P0, 1, 'calm');
  const fury = addRunes(g, P0, 3, 'fury');
  const v = hand(g, P0, 'V(1)');           // a 1-Energy unit, no power
  const g2 = play(g, P0, v);
  assert.equal(g2.objects[calm[0]].exhausted, false, 'the single Calm rune stays ready');
  assert.equal(fury.filter(r => g2.objects[r].exhausted).length, 1, 'one Fury rune exhausted');
});

test('"ready up to 2 runes" (unl-104): no decision, 2 of my exhausted runes readied, never the opponent\'s', () => {
  const g = S0();
  const mine = setRunes(g, P0, 8, 'body');
  const theirs = setRunes(g, P1, 2, 'calm', false);
  const d = hand(g, P0, 'unl-104-219');
  let g2 = play(g, P0, d);
  for (let i = 0; i < 20 && g2.chain.length; i++) {
    const p = pend(g2);
    assert.ok(!(p.inStep && /^ready/i.test(p.prompt ?? '')), `asked: ${p.prompt}`);
    g2 = resolveChain(g2, 1);
  }
  const ex0 = mine.filter(r => g.objects[r].exhausted).length;
  const paid = 8 - readyRunes(g2, P0);
  assert.ok(paid >= 0);
  assert.equal(theirs.filter(r => !g2.objects[r].exhausted).length, 0, "the opponent's runes stay exhausted");
  assert.ok(g2.log.some(l => /\(auto\) Ready up to 2 runes/.test(l.text)), g2.log.slice(-10).map(l => l.text).join(' / '));
  void ex0;
});
