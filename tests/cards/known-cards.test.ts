// KNOWN-CARDS (src/engine/known.ts): per-card regressions of the seen-card memory, state.ex.known. Each test drives the
// engine through applyAction with the record started, then checks what each player is recorded to know about cards
// hidden from them: which card, which zone, and (in a deck) which position or recycle group.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { put, move, setRunes, P0, P1, BF_A, BF_B, act, setBattlefieldCard, hand, control, zone } from '../conformance/harness.ts';
import { setLegend } from '../riftjudge/r11701.helpers.ts';
import { startKnownTracking } from '../../src/engine/known.ts';
import { getView } from '../../src/engine/index.ts';
import type { GameState } from '../../src/engine/types.ts';
import { castScripted, choose, deckLen, known, rebuked, sanctumKeepBoth, toMain, tracked, until } from './_known.ts';

test('Candlelit Sanctum, keep both: the owner knows the two top cards in the chosen order; the opponent knows nothing', () => {
  const { g } = sanctumKeepBoth('V(1)', 'V(2)');
  const k0 = known(g, P0).sort((a, b) => a.pos - b.pos);
  assert.deepEqual(k0.map(k => [k.card, k.pos, k.grp, k.zone]), [['V(1)', 0, 0, 'mainDeck:0'], ['V(2)', 1, 0, 'mainDeck:0']]);
  assert.deepEqual(known(g, P1), [], "the opponent didn't see the look");
  assert.equal(getView(g, P0).state.ex.known, undefined, 'never in a view');
  assert.equal(getView(g, P1).state.ex.known, undefined, 'never in a view');
});

test('Candlelit Sanctum, recycle both: the owner knows the bottom two as a group (order randomised, CR 416.4)', () => {
  let g = tracked();
  setBattlefieldCard(g, BF_B, 'ogn-291-298');
  const low = put(g, P0, 'V(1)', 'deckTop'), high = put(g, P0, 'V(2)', 'deckTop');
  g = move(g, P0, [put(g, P0, 'V(3)', 'base')], BF_B);
  g = until(g, 'chooseCards');
  g = choose(g, low, high);
  g = until(g, 'mainAction');
  const n = deckLen(g, P0);
  const k0 = known(g, P0);
  assert.equal(k0.length, 2);
  assert.ok(k0.every(k => k.grp > 0 && k.grp === k0[0].grp && k.pos >= n - 2), JSON.stringify(k0));
  assert.deepEqual(k0.map(k => k.card).sort(), ['V(1)', 'V(2)']);
  assert.deepEqual(known(g, P1), []);
});

test('Candlelit Sanctum, then the two known top cards recycled together: only known as a group (CR 416.4)', () => {
  let { g, first, second } = sanctumKeepBoth('V(1)', 'V(2)');
  g = castScripted(g, P0, 'kt-recycle2', 'Recycle Two');
  const k0 = known(g, P0).filter(k => k.id === first || k.id === second);
  assert.equal(k0.length, 2);
  assert.ok(k0.every(k => k.grp > 0 && k.grp === k0[0].grp && k.pos >= deckLen(g, P0) - 2), JSON.stringify(k0));
  assert.deepEqual(known(g, P1), []);
});

test('Candlelit Sanctum, recycle one: the other stays on top, the recycled one is the bottom card (both exact)', () => {
  let g = tracked();
  setBattlefieldCard(g, BF_B, 'ogn-291-298');
  const low = put(g, P0, 'V(1)', 'deckTop'), high = put(g, P0, 'V(2)', 'deckTop');
  g = move(g, P0, [put(g, P0, 'V(3)', 'base')], BF_B);
  g = until(g, 'chooseCards');
  g = choose(g, high);
  g = until(g, 'mainAction');
  const n = deckLen(g, P0);
  assert.deepEqual(known(g, P0).map(k => [k.id, k.pos, k.grp]).sort(), [[high, n - 1, 0], [low, 0, 0]].sort());
  assert.deepEqual(known(g, P1), []);
});

test('Void Burrower: the card revealed and recycled to the bottom is known to both players; a draw later keeps it', () => {
  let g = tracked();
  setLegend(g, P0, 'Void Burrower');
  setRunes(g, P0, 6, 'fury');
  const one = put(g, P0, 'V(1)', 'deckTop'), two = put(g, P0, 'V(2)', 'deckTop');   // top: V(2), V(1)
  g = move(g, P0, [put(g, P0, 'V(3)', 'base')], BF_B);
  g = until(g, 'optional'); g = choose(g, 'yes');
  g = until(g, 'chooseCards');
  g = choose(g, one);                              // banish V(1) and play it; V(2) is recycled
  if (g.pending?.kind === 'chooseDestination') g = choose(g, 'base');
  g = until(g, 'mainAction');
  assert.equal(zone(g, two), 'mainDeck');
  const n = deckLen(g, P0);
  for (const v of [P0, P1]) assert.deepEqual(known(g, v).map(k => [k.id, k.card, k.pos, k.grp]), [[two, 'V(2)', n - 1, 0]], `player ${v}`);
  g = castScripted(g, P0, 'kt-draw', 'Draw One');  // P0 draws the (unknown) top card: the bottom card stays known
  assert.deepEqual(known(g, P1).map(k => [k.id, k.pos]), [[two, deckLen(g, P0) - 1]]);
});

test('Void Burrower, nothing played: both revealed cards are recycled together, a group known to both players', () => {
  let g = tracked();
  setLegend(g, P0, 'Void Burrower');
  put(g, P0, 'V(1)', 'deckTop'); put(g, P0, 'V(2)', 'deckTop');
  g = move(g, P0, [put(g, P0, 'V(3)', 'base')], BF_B);
  g = until(g, 'optional'); g = choose(g, 'yes');
  g = until(g, 'chooseCards');
  g = choose(g);
  g = until(g, 'mainAction');
  for (const v of [P0, P1]) {
    const k = known(g, v);
    assert.deepEqual(k.map(x => x.card).sort(), ['V(1)', 'V(2)'], `player ${v}`);
    assert.ok(k.every(x => x.grp > 0 && x.grp === k[0].grp && x.pos >= deckLen(g, P0) - 2));
  }
});

test('Rebuke: the bounced unit is known to be in its owner\'s hand (not to the owner, who sees it)', () => {
  const { g, u } = rebuked();
  assert.deepEqual(known(g, P0).map(k => [k.id, k.card, k.zone]), [[u, 'V(4)', 'hand:1']]);
  assert.deepEqual(known(g, P1), []);
});

test('Rebuke: when the owner plays a copy of the known card, the knowledge goes even if it was another copy', () => {
  let { g, u } = rebuked();
  const other = hand(g, P1, 'V(4)');               // a second copy P0 never saw
  g = toMain(g, P1);
  setRunes(g, P1, 6, 'fury');
  assert.equal(known(g, P0).length, 1, 'still known after P1 draws');
  g = act(g, { type: 'playCard', player: P1, obj: other });
  if (g.pending?.kind === 'chooseDestination') g = choose(g, 'base');
  g = until(g, 'mainAction');
  assert.equal(zone(g, u), 'hand');
  assert.deepEqual(known(g, P0), [], 'P0 saw a V(4) leave the hand and cannot tell which one');
});

test('Rebuke: a card the owner hides (unseen) costs every known card in that hand one copy', () => {
  let { g } = rebuked();
  const hid = hand(g, P1, 'HidU(2)');
  g = toMain(g, P1);
  setRunes(g, P1, 2, 'fury');
  put(g, P1, 'V(1)', BF_B); control(g, BF_B, P1);
  assert.equal(known(g, P0).length, 1);
  g = act(g, { type: 'hide', player: P1, obj: hid, battlefieldIndex: BF_B });
  g = until(g, 'mainAction');
  assert.equal(zone(g, hid), 'facedown');
  assert.deepEqual(known(g, P0), [], 'the hidden card could have been the known one');
});

test('The Good Stuff: returned to hand when its controller holds there, the opponent knows it is in that hand', () => {
  let g = tracked();
  control(g, BF_A, P0);
  put(g, P0, 'V(3)', BF_A);
  const gs = put(g, P0, 'The Good Stuff', BF_A);
  g = toMain(g, P1);
  g = toMain(g, P0);                               // P0's turn: hold at BF_A
  assert.equal(zone(g, gs), 'hand');
  assert.deepEqual(known(g, P1).map(k => [k.id, k.card, k.zone]), [[gs, 'The Good Stuff', 'hand:0']]);
  assert.deepEqual(known(g, P0), []);
});

test('A revealed top card is known to both; drawn, the opponent follows it into the hand; a private look loses it', () => {
  let g = tracked();
  const top = put(g, P0, 'V(5)', 'deckTop');
  g = castScripted(g, P0, 'kt-peek', 'Peek');
  for (const v of [P0, P1]) assert.deepEqual(known(g, v).map(k => [k.id, k.pos, k.grp]), [[top, 0, 0]], `player ${v}`);
  // the opponent's look at its own top two (Sanctum) is private: P1 can no longer place the card
  let h = g;
  setBattlefieldCard(h, BF_B, 'ogn-291-298');
  h = move(h, P0, [put(h, P0, 'V(3)', 'base')], BF_B);
  h = until(h, 'chooseCards'); h = choose(h);
  h = until(h, 'chooseCards'); h = choose(h, h.pending!.options!.find(o => o.id !== top)!.id);
  h = until(h, 'mainAction');
  assert.deepEqual(known(h, P1), [], 'reordered unseen by P1');
  assert.equal(known(h, P0).length, 2, 'P0 looked at and ordered both');
  // drawn from the top in sight: P1 knows it is in P0's hand
  g = castScripted(g, P0, 'kt-draw', 'Draw One');
  assert.equal(zone(g, top), 'hand');
  assert.deepEqual(known(g, P1).map(k => [k.id, k.zone]), [[top, 'hand:0']]);
  assert.deepEqual(known(g, P0), [], 'own hand: nothing hidden');
});

test('A shuffle (burn out) invalidates what was known in that deck', () => {
  let g = tracked();
  put(g, P0, 'V(5)', 'deckTop');
  g = castScripted(g, P0, 'kt-peek', 'Peek');
  assert.equal(known(g, P0).length, 1); assert.equal(known(g, P1).length, 1);
  g = castScripted(g, P0, 'kt-burn', 'Burn Out');
  assert.deepEqual(known(g, P0), []); assert.deepEqual(known(g, P1), []);
});

test('Mulligan: the recycled cards are a group at the bottom of the owner\'s deck; the opponent knows nothing', async () => {
  const { newGame } = await import('../fixtures/helpers.ts');
  let g = newGame({ mulligan: true });
  startKnownTracking(g);
  for (let i = 0; i < 4 && g.pending?.kind === 'mulligan'; i++) {
    const d = g.pending;
    g = choose(g, ...(d.player === P0 ? g.players[P0].hand.slice(0, 2) : []));
  }
  const k0 = known(g, P0);
  assert.equal(k0.length, 2, JSON.stringify(k0));
  assert.ok(k0.every(k => k.grp > 0 && k.pos >= deckLen(g, P0) - 2));
  assert.deepEqual(known(g, P1), []);
});
