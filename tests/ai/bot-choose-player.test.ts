// The rules bot (and SearchAI, whose turn planner answers in-step decisions with it) used to answer every
// "choose a player" decision with the first player listed: from seat 0, Bewitching Spirit made the bot discard its own card.
import { test } from 'node:test';
import { chooseAction } from '../../src/engine/bot.ts';
import { game, mana, play, pendingIs, hand, assert } from '../cards/B7/_util.ts';

for (const seat of [0, 1] as const) {
  test(`bot: Bewitching Spirit ("choose a player. They discard 1") makes the opponent discard (seat ${seat})`, () => {
    let g = game({ firstPlayer: seat }); mana(g, seat, 3, 'Chaos');
    g = play(g, seat, 'unl-121-219', { dest: 'base' }).g;
    pendingIs(g, 'chooseOpponent', seat);
    const before = JSON.stringify(g);
    const a = chooseAction(g, seat);
    assert.deepEqual(a, { type: 'choose', player: seat, optionIds: [String(1 - seat)] });
    assert.equal(JSON.stringify(g), before, 'the lookahead must not change the state it was given');
  });
}

test('bot: with the opponent\'s hand empty, choosing them is still better than discarding one of our own', () => {
  let g = game(); mana(g, 0, 3, 'Chaos');
  g.players[1].hand.forEach(id => { g.objects[id].zone = 'trash'; g.players[1].trash.push(id); });
  g.players[1].hand = [];
  assert.ok(hand(g, 0).length > 1);
  g = play(g, 0, 'unl-121-219', { dest: 'base' }).g;
  assert.deepEqual(chooseAction(g, 0), { type: 'choose', player: 0, optionIds: ['1'] });
});
