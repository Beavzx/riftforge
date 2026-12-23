// SITE-REVIEW (node, no browser): what the session does for the review after a game against the trained net.
//  1. the net's win estimate at each of its decisions is kept, pointing at the move it then made
//  2. "Play it again from here": a session started with `resume` stands in exactly the position of the first game
//     (every zone, the random-number state, the log with the net's lines), then goes on as a normal game whose record
//     replays; its record says where it was started from
//  3. the review gets the game's AI client only once the game is over, and works after the session is closed
//  4. the bot is told nothing new: a bot host only ever receives init / decide / observe, with its own seat's view, and
//     the review message arrives after the game has a winner; the bot of the second game is a fresh one
// The trained net is replaced by a stand-in host (the rules bot's move and a made-up estimate): this test is about the
// session, not the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Action, CardDef, CardId, DeckList, GameSetup, PlayerId } from '../../src/engine/types.ts';
import * as Eng from '../../src/ui/engine.ts';
import { LocalSession } from '../../src/net/session.ts';
import type { AiHostLike } from '../../src/net/ai-client.ts';
import type { FromAi, ToAi } from '../../src/ai/host.ts';
import { runReview } from '../../src/ai/review/index.ts';
import { applyPart, newReviewState } from '../../src/ai/review/state.ts';
import { replayGame } from '../../src/ai/review/timeline.ts';
import type { ReviewPart } from '../../src/ai/review/types.ts';

const DB: Record<CardId, CardDef> = JSON.parse(readFileSync(new URL('../../data/cards.json', import.meta.url), 'utf8'));
const deck = (n: string): DeckList => { const j = JSON.parse(readFileSync(new URL(`../../decks/${n}.json`, import.meta.url), 'utf8')); return j.deck ?? j; };
const setup = (seed: number): GameSetup => ({ seed, cardDb: DB, battlefieldSelection: 'random', players: [{ name: 'Human Name', deck: deck('home-azir') }, { name: 'Forge Bot', deck: deck('home-vex') }] });

interface Seen { type: string; seat?: number; viewYou?: number; winnerThen: number | null; keys: string[] }
/** A stand-in for the trained net's host. It notes every message it is sent. */
function standIn(sessOf: () => LocalSession, seen: Seen[]): AiHostLike {
  let n = 0;
  const note = (m: ToAi) => seen.push({ type: m.type, seat: (m as { seat?: number }).seat, viewYou: (m as { view?: { you: number } }).view?.you, winnerThen: sessOf()?.state.winner ?? null, keys: Object.keys(m).sort() });
  return {
    *steps(m: ToAi): Generator<void, FromAi | null> { note(m); return null; },
    isAsync: (m: ToAi) => m.type === 'decide',
    run: async (m: ToAi): Promise<FromAi | null> => {
      note(m);
      if (m.type !== 'decide') return null;
      const S = sessOf();
      const action = Eng.botAction(S.state, m.seat);
      const winProb = 0.5 + 0.4 * Math.sin(++n);
      return { type: 'action', id: m.id, action, ms: 1, stats: { nodes: 0, searched: 1, replayedUnits: 0, flatUnits: 0,
        neural: { step: 258000, winProb, sims: 96, evals: 1, mode: 'search', steps: [{ prompt: '', best: 'x', winProb, sims: 96, options: 2 }], listed: true } } };
    },
    review: async (m, post) => { seen.push({ type: 'review', winnerThen: sessOf()?.state.winner ?? null, keys: Object.keys(m).sort() }); await runReview(m.input, m.cards, null, p => post({ type: 'review', id: m.id, ...p }), m.opts ?? {}); },
  };
}

/** the human seat plays the rules bot's move; resolves when the game is over (or `stop` says so) */
async function playOut(S: LocalSession, stop: () => boolean = () => false): Promise<void> {
  for (let i = 0; i < 200000; i++) {
    const g = S.state;
    if (g.winner !== null || stop()) return;
    if (g.pending?.player === 0) { const a = Eng.botAction(g, 0); if (a) await S.act(a); }
    else await new Promise(r => setTimeout(r, 0));
    if (g.turn > 60) throw new Error('the game did not end');
  }
  throw new Error('the game did not end');
}
const open = (seed: number, seen: Seen[], resume?: { actions: Action[]; estimates?: LocalSession['estimates'] }) => {
  let S!: LocalSession;
  S = new LocalSession(setup(seed), 'bot', { botDelay: 0, ai: ['rules', 'neural'], aiSeed: 5, aiWorkerUrl: null, aiMakeHost: () => standIn(() => S, seen), autoPass: [false, false], ...(resume ? { resume } : {}) });
  return S;
};

test('estimates are kept, a resumed session stands in the same position, and the review comes after the game', async () => {
  const seen: Seen[] = [];
  const S = open(4242, seen);
  assert.equal(S.releaseAi(), null, 'the AI is not handed over while the game is on');
  await playOut(S);
  assert.notEqual(S.state.winner, null);
  const rec = S.gameRecord();

  // 1. the estimates
  assert.ok(S.estimates.length >= 10, `${S.estimates.length} estimates`);
  let prev = -1;
  for (const e of S.estimates) {
    assert.ok(e.at > prev && e.at < rec.actions.length); prev = e.at;
    assert.equal(rec.actions[e.at].player, 1, 'the estimate points at a move of the bot');
    assert.equal(e.seat, 1); assert.equal(e.sims, 96); assert.equal(e.step, 258000);
    assert.ok(e.winProb > 0 && e.winProb < 1);
  }
  const netLines = S.state.log.filter(l => /^Trained net \(step 258000\): \d+% to win · 96 sims$/.test(l.text));
  // (the log keeps fewer lines than there are estimates: a line added while a play is in progress is dropped when the
  // engine replays that play for its next answer. That was so before this change; the review reads `estimates`.)
  assert.ok(netLines.length > 0 && netLines.length <= S.estimates.length, `${netLines.length} log lines, ${S.estimates.length} estimates`);
  assert.equal(rec.resumed, undefined);

  // 4. what the bot's host was sent during the game
  assert.ok(seen.length > 0 && seen.every(m => ['init', 'decide', 'observe'].includes(m.type)), [...new Set(seen.map(m => m.type))].join());
  assert.ok(seen.filter(m => m.type !== 'init').every(m => m.seat === 1 && m.viewYou === 1), 'only its own seat\'s view');
  assert.ok(seen.filter(m => m.type === 'decide').every(m => m.keys.join() === 'hardMs,id,seat,softMs,type,undone,view'));

  // 3. the review: the client is handed over once, and works after the session is closed
  const client = S.releaseAi();
  assert.ok(client && S.ai === null);
  assert.equal(S.releaseAi(), null);
  S.close();
  const input = { record: rec, you: 0 as PlayerId, estimates: S.estimates.slice() };
  const state = newReviewState(input);
  const parts: ReviewPart[] = [];
  await new Promise<void>(res => { client!.review(input, { sims: 0 }, p => { parts.push(p); applyPart(state, p); if (p.part === 'done') res(); }); });
  assert.deepEqual(parts.map(p => p.part), ['timeline', 'facts', 'done']);
  assert.equal(state.status, 'done');
  assert.equal(state.timeline!.points.length, S.estimates.length + 1);
  assert.equal(state.timeline!.swings.length, 3);
  const rv = seen.filter(m => m.type === 'review');
  assert.equal(rv.length, 1);
  assert.notEqual(rv[0].winnerThen, null, 'the review was asked for after the game had a winner');
  client!.close();

  // 2. play it again from one of your decisions in the middle of the game
  const d = state.timeline!.decisions[Math.floor(state.timeline!.decisions.length / 2)];
  const seen2: Seen[] = [];
  const R = open(4242, seen2, { actions: rec.actions.slice(0, d.at), estimates: S.estimates.filter(e => e.at < d.at) });
  const want = replayGame(rec, DB, false).steps[d.at].before;
  // (the log is compared on its own below: the session adds the net's lines to it, and a state inside a play in
  // progress carries a copy of the log in its replay base)
  const strip = (g: unknown) => JSON.parse(JSON.stringify(g, (k, v) => (k === 'log' || k === 'cards' ? undefined : v)));
  assert.deepEqual(strip(R.state), strip(want), 'the same position: every zone, every hidden card, the random-number state');
  assert.equal(R.state.pending?.player, 0, 'your decision');
  assert.deepEqual(R.state.log.map(l => l.text), S.state.log.slice(0, R.state.log.length).map(l => l.text), 'the log up to there, the net\'s lines included');
  assert.deepEqual(R.estimates, S.estimates.filter(e => e.at < d.at));
  assert.equal(R.actionsApplied, d.at);
  // the bot of the second game is new: nothing was sent to it but its seat's set-up
  await new Promise(r => setTimeout(r, 20));
  assert.ok(seen2.every(m => m.type === 'init'), seen2.map(m => m.type).join());
  // a different move than the first game's, then on to the end
  const legal = Eng.getLegalActions(R.state, 0).filter(a => a.type !== 'concede' && a.type !== 'cancel');
  const other = legal.find(a => JSON.stringify(a) !== JSON.stringify(rec.actions[d.at])) ?? legal[0];
  assert.equal(await R.act(other), null);
  await playOut(R);
  assert.notEqual(R.state.winner, null);
  const rec2 = R.gameRecord();
  assert.deepEqual(rec2.resumed, { at: d.at });
  assert.deepEqual(rec2.actions.slice(0, d.at), rec.actions.slice(0, d.at));
  assert.ok(seen2.filter(m => m.type !== 'init').every(m => ['decide', 'observe'].includes(m.type) && m.seat === 1 && m.viewYou === 1));
  const rep2 = replayGame(rec2, DB, false);
  assert.equal(rep2.steps.length, rec2.actions.length);
  assert.equal(rep2.final.winner, R.state.winner, 'the second game\'s record replays to its result');
  assert.ok(R.estimates.length > S.estimates.filter(e => e.at < d.at).length, 'the new bot made its own estimates');
  R.close();
});
