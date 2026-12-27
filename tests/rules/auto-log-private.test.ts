// The "(auto) <prompt>: <label>" log line of an answer the engine gave itself (src/engine/ask.ts) names the chosen card.
// When that card is in a hidden zone the line is written for the players who see the card; every other player's view
// has "(auto) <prompt>" (fuzz 54531f2ebc, seed 253569: Altar of Memories with one card in hand named that card in the
// opponent's log). The rule is the engine's, for any auto-answer: no card has one of its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { game, mana, run, play, put, handCard, zoneOf, expectDecision, setController } from '../cards/B2/util.ts';
import { getView } from '../../src/engine/index.ts';
import { ask } from '../../src/engine/ask.ts';
import { logSeenBy } from '../../src/engine/util.ts';
import type { GameState, LogEntry, ObjId, PlayerId } from '../../src/engine/types.ts';

const PROMPT = 'Put a card from your hand on the top or bottom of your Main Deck';
const autoLines = (lg: LogEntry[]) => lg.filter(e => e.text.startsWith('(auto) '));
const nameOf = (g: GameState, id: ObjId) => g.cards[g.objects[id].cardId].name;
const plain = (lg: LogEntry[]) => lg.every(e => !('only' in e) && !('pub' in e));

/** P0's Altar of Memories has triggered with an empty hand: the one card drawn is put back, chosen by the engine. */
function altar(): { g: GameState; drawn: ObjId } {
  let g = game();
  mana(g, 0, 1);
  setController(g, 0, 0);
  put(g, 0, 'sfd-169-221', 'base');
  const u = put(g, 0, 't-u2', 0);
  g = run(play(g, 0, handCard(g, 0, 'ts-bolt')));
  assert.equal(zoneOf(g, u), 'trash');
  expectDecision(g, 'optional', 0);
  g = run(g, 'yes');
  expectDecision(g, 'chooseMode', 0);   // top or bottom: the card itself was chosen without asking (one card in hand)
  assert.equal(g.players[0].hand.length, 1);
  return { g, drawn: g.players[0].hand[0] };
}

test('an auto-chosen card in hand is named in its owner\'s log and not in the opponent\'s', () => {
  const { g, drawn } = altar();
  const name = nameOf(g, drawn);
  const mine = getView(g, 0).state.log, theirs = getView(g, 1).state.log;
  assert.equal(mine.length, g.log.length); assert.equal(theirs.length, g.log.length);
  const m = autoLines(mine).at(-1)!, t = autoLines(theirs).at(-1)!;
  assert.equal(m.text, `(auto) ${PROMPT}: ${name}`);
  assert.deepEqual(m.ref, [drawn], 'the owner keeps the reference');
  assert.equal(t.text, `(auto) ${PROMPT}`);
  assert.equal(t.ref, undefined, 'no reference: the object keeps its id when it becomes public');
  assert.ok(!theirs.some(e => e.text.includes(name)), `no line of the opponent's log names ${name}`);
  assert.ok(plain(mine) && plain(theirs), 'the engine\'s only / pub fields never reach a view');
  // the engine's own entry: written for player 0 only
  const e = autoLines(g.log).at(-1)!;
  assert.deepEqual([e.only, e.pub, e.text], [[0], `(auto) ${PROMPT}`, `(auto) ${PROMPT}: ${name}`]);
});

test('the line stays private after the card has gone into the deck, and later lines are not disturbed', () => {
  const { g: g0, drawn } = altar();
  const name = nameOf(g0, drawn);
  const g = run(g0, 'top');
  assert.equal(g.players[0].mainDeck[0], drawn);
  const theirs = getView(g, 1).state.log, mine = getView(g, 0).state.log;
  assert.ok(!theirs.some(e => e.text.includes(name)));
  assert.ok(mine.some(e => e.text === `(auto) ${PROMPT}: ${name}`));
  assert.ok(!JSON.stringify(theirs).includes(`"${drawn}"`), 'nor its object id');
  // every other line is the same text for both players
  theirs.forEach((e, i) => { if (!e.text.startsWith(`(auto) ${PROMPT}`)) assert.equal(e.text, g.log[i].text); });
});

/** ask() directly: a decision of `p` with one option standing for `id`. Returns the entry the engine wrote. */
function autoEntry(g: GameState, p: PlayerId, id: ObjId): LogEntry {
  const n = g.log.length;
  const a = ask(g, { kind: 'chooseCards', player: p, prompt: 'Choose a card', options: [{ id, label: nameOf(g, id), objIds: [id] }], min: 1, max: 1 });
  assert.deepEqual(a, { type: 'choose', player: p, optionIds: [id] });
  assert.equal(g.log.length, n + 1);
  return g.log[n];
}

test('any auto-answer: private exactly when the chosen card is hidden from another player', () => {
  const g = game();
  setController(g, 0, 0); setController(g, 1, 1);
  const unit = put(g, 0, 't-u2', 0), inHand = handCard(g, 1, 't-u5'), inDeck = g.players[0].mainDeck[0];
  const fd = put(g, 1, 't-u3', 'base'); g.objects[fd].zone = 'facedown'; g.objects[fd].faceDown = true; g.objects[fd].battlefieldIndex = 1;
  g.players[1].base = g.players[1].base.filter(x => x !== fd);
  const shown = handCard(g, 1, 't-u2'); g.ex.revealed.push(shown);
  // on the board: the line everyone has always read, and no extra field (so a state without a hidden auto-answer is
  // byte for byte what it was)
  const pub = autoEntry(g, 0, unit);
  assert.deepEqual(pub, { turn: g.turn, player: 0, text: `(auto) Choose a card: ${nameOf(g, unit)}`, ref: [unit] });
  // a revealed hand card is public too
  assert.deepEqual(Object.keys(autoEntry(g, 1, shown)).sort(), ['player', 'ref', 'text', 'turn']);
  // hand, facedown, deck: for the deciding player only
  for (const [p, id] of [[1, inHand], [1, fd], [0, inDeck]] as [PlayerId, ObjId][]) {
    const e = autoEntry(g, p, id);
    assert.deepEqual([e.only, e.pub], [[p], '(auto) Choose a card'], `${g.objects[id].zone}`);
    const other = (1 - p) as PlayerId;
    assert.equal(logSeenBy(g.log, other).at(-1)!.text, '(auto) Choose a card');
    assert.equal(logSeenBy(g.log, other).at(-1)!.ref, undefined);
    assert.equal(logSeenBy(g.log, p).at(-1)!.text, `(auto) Choose a card: ${nameOf(g, id)}`);
  }
  // the opponent's card in the deciding player's decision (e.g. a look at their hand): the owner sees it too
  const e = autoEntry(g, 0, inHand);
  assert.deepEqual(e.only, undefined, 'both players see a card of player 1\'s hand that player 0 is shown');
  const before = JSON.stringify(g.log);
  assert.deepEqual(logSeenBy(g.log, 0), logSeenBy(g.log, 0));
  assert.equal(JSON.stringify(g.log), before, 'reading the log for a player leaves the log as it was');
  const none: LogEntry[] = [{ turn: 1, player: null, text: 'x' }];
  assert.equal(logSeenBy(none, 0), none, 'a log without such a line is not copied');
});
