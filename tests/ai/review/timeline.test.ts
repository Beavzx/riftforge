// SITE-REVIEW: the review's data on two recorded games (tests/ai/review/fixtures/study-*.json: games of the stop check,
// played through the page's own session; the strong seat is the site's bot at 96 simulations and the reviewed seat is
// the other one). Checks: the record replays to its result; the graph is the bot's estimates turned round plus the
// result; the swings listed are the three largest changes among the stretches that hold a decision of the reviewed
// seat (recomputed here from the raw estimates); the decisions are real choices of that seat; the export names no
// player and no card the reviewed seat was not shown; the engine proofs on the won game.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { CardDef, CardId, PlayerId } from '../../../src/engine/types.ts';
import { getView } from '../../../src/engine/index.ts';
import { HashEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { isRuneAction } from '../../../src/ai/selfplay/factored-env.ts';
import { buildTimeline, replayGame, sameAction, stateAt } from '../../../src/ai/review/timeline.ts';
import { provenFacts } from '../../../src/ai/review/facts.ts';
import { runReview } from '../../../src/ai/review/index.ts';
import { applyPart, newReviewState } from '../../../src/ai/review/state.ts';
import { reviewText } from '../../../src/ai/review/text.ts';
import type { Estimate, ReviewInput, ReviewPart } from '../../../src/ai/review/types.ts';
import type { GameRecord } from '../../../src/net/record.ts';

const CARDS: Record<CardId, CardDef> = JSON.parse(readFileSync(new URL('../../../data/cards.json', import.meta.url), 'utf8'));
interface Fixture { weak: PlayerId; strong: PlayerId; record: GameRecord; estimates: Estimate[]; result: { winner: number | null; turn: number; points: number[] } }
const load = (f: string): Fixture => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const WON = load('study-7004.json'), LOST = load('study-7010.json');
const inputOf = (g: Fixture): ReviewInput => ({ record: g.record, you: g.weak, estimates: g.estimates });

for (const [name, G] of [['won game', WON], ['lost game', LOST]] as const) {
  test(`${name}: the record replays to its result, with or without the seen-card memory`, () => {
    const a = replayGame(G.record, CARDS, true), b = replayGame(G.record, CARDS, false);
    assert.equal(a.steps.length, G.record.actions.length);
    assert.equal(a.final.winner, G.result.winner);
    assert.deepEqual(a.final.players.map(p => p.points), G.result.points);
    assert.deepEqual(a.final.rng, b.final.rng);
    assert.deepEqual(a.final.players.map(p => [p.hand, p.mainDeck, p.trash, p.base]), b.final.players.map(p => [p.hand, p.mainDeck, p.trash, p.base]));
    // the seats are named at the source: the same game under other names
    const c = replayGame(G.record, CARDS, true, G.weak);
    assert.deepEqual(c.final.rng, a.final.rng);
    assert.deepEqual(c.final.players.map(p => p.name), G.weak === 0 ? ['Player', 'Bot'] : ['Bot', 'Player']);
    assert.equal(stateAt(G.record, CARDS, 40).actionCount, a.steps[40].before.actionCount);
  });

  test(`${name}: the graph is the bot's estimates turned round, then the result`, () => {
    const { timeline: tl } = buildTimeline(inputOf(G), CARDS);
    const est = G.estimates.filter(e => e.seat === G.strong);
    const pts = tl.points.filter(p => p.kind === 'estimate');
    assert.equal(pts.length, est.length);
    pts.forEach((p, i) => { assert.equal(p.at, est[i].at); assert.ok(Math.abs(p.you - (1 - est[i].winProb)) < 1e-12); assert.equal(G.record.actions[p.at].player, G.strong, 'a point sits on a move of the bot'); });
    const last = tl.points[tl.points.length - 1];
    assert.equal(last.kind, 'result');
    assert.equal(last.you, G.result.winner === G.weak ? 1 : 0);
    assert.equal(last.at, G.record.actions.length);
    for (let i = 1; i < tl.points.length; i++) assert.ok(tl.points[i].at > tl.points[i - 1].at);
    // the line and its stretches use the searched estimates; one made without a search is a point beside the line
    pts.forEach((p, i) => assert.equal(p.searched, est[i].mode === 'search'));
    assert.ok(pts.some(p => !p.searched) && last.searched);
    assert.equal(tl.segments.length, tl.points.filter(p => p.searched).length - 1);
    for (const s of tl.segments) assert.ok(tl.points[s.from].searched && tl.points[s.to].searched);
    assert.ok(tl.turns.length >= G.result.turn - 1);
    assert.equal(tl.sims, 96);
  });

  test(`${name}: your decisions are real choices of your seat`, () => {
    const { timeline: tl, replay } = buildTimeline(inputOf(G), CARDS);
    assert.ok(tl.decisions.length > 10);
    let prev = -1;
    for (const d of tl.decisions) {
      const st = replay.steps[d.at];
      assert.ok(d.at > prev); prev = d.at;
      assert.equal(st.action.player, G.weak);
      assert.equal(st.before.pending?.player, G.weak);
      assert.ok(d.options >= 2 && !isRuneAction(st.action) && !st.voided && st.before.turn >= 1);
      assert.ok(sameAction(st.action, G.record.actions[d.at]));
      assert.ok(d.played.length > 0 && d.prompt.length > 0);
    }
    // every decision lies in exactly one stretch (or before the bot's first searched estimate)
    const seen = new Map<number, number>();
    tl.segments.forEach(s => s.decisions.forEach(di => seen.set(di, (seen.get(di) ?? 0) + 1)));
    assert.ok([...seen.values()].every(n => n === 1));
    const firstOnLine = tl.points.find(p => p.searched)!.at;
    tl.decisions.forEach((d, i) => { if (d.at >= firstOnLine) assert.equal(seen.get(i), 1, `decision at ${d.at}`); });
  });

  test(`${name}: the swings listed are the three largest changes among the stretches that hold a decision of yours`, () => {
    const { timeline: tl } = buildTimeline(inputOf(G), CARDS);
    // recomputed from the raw numbers: your chance at each bot decision, the result last
    const you = [...G.estimates.filter(e => e.seat === G.strong && e.mode === 'search').map(e => ({ at: e.at, v: 1 - e.winProb })), { at: G.record.actions.length, v: G.result.winner === G.weak ? 1 : 0 }];
    const mine = new Set(tl.decisions.map(d => d.at));
    const rows = you.slice(1).map((b, k) => ({ k, delta: b.v - you[k].v, has: [...mine].some(at => at >= you[k].at && at < b.at) }));
    const want = rows.filter(r => r.has).sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta) || x.k - y.k).slice(0, 3).map(r => r.k);
    assert.deepEqual(tl.swings, want);
    assert.equal(tl.swings.length, 3);
    for (const si of tl.swings) {
      const s = tl.segments[si];
      assert.ok(s.decisions.length >= 1);
      assert.ok(Math.abs(s.delta - (s.after - s.before)) < 1e-12);
      assert.ok(Math.abs(s.delta - rows[si].delta) < 1e-12);
      assert.ok(s.happenings.length > 0, 'the log lines in between');
      for (const di of s.decisions) assert.ok(tl.decisions[di].at >= s.fromAt && tl.decisions[di].at < s.toAt);
    }
    // no stretch with a decision of yours and a larger change was left out
    const least = Math.min(...tl.swings.map(i => Math.abs(tl.segments[i].delta)));
    tl.segments.forEach((s, i) => { if (s.decisions.length && !tl.swings.includes(i)) assert.ok(Math.abs(s.delta) <= least + 1e-12); });
    // a stretch without a decision of yours is never listed, however large
    assert.ok(tl.swings.every(i => rows[i].has));
  });
}

test('the export names no player, and no card your seat was not shown', async () => {
  for (const G of [WON, LOST]) {
    // a name a person could have typed, for both seats
    const rec: GameRecord = JSON.parse(JSON.stringify(G.record));
    rec.setup.players[G.weak].name = 'Zyxwv Qrstu'; rec.setup.players[G.strong].name = 'Mnbvc Lkjhg'; rec.names = ['Zyxwv Qrstu', 'Mnbvc Lkjhg'];
    const input = { record: rec, you: G.weak, estimates: G.estimates };
    const state = newReviewState(input);
    const parts: ReviewPart[] = [];
    await runReview(input, CARDS, new HashEvaluator(), p => { parts.push(p); applyPart(state, p); }, { sims: 8, searchPerSwing: 2 });
    assert.deepEqual(parts.map(p => p.part).filter((x, i, a) => a.indexOf(x) === i), ['timeline', 'policy', 'facts', 'search', 'done']);
    assert.equal(state.status, 'done');
    const text = reviewText(state, CARDS);
    assert.ok(!/Zyxwv|Qrstu|Mnbvc|Lkjhg/.test(text) && !/Zyxwv|Mnbvc/.test(JSON.stringify(state.timeline)), 'no player name');
    // what your seat was shown: its own decklist, and the final view (the log and every public zone)
    const rep = replayGame(rec, CARDS, true, G.weak);
    const view = getView(rep.final, G.weak);
    const shown = JSON.stringify(view.state.log) + ' ' + Object.values(view.state.objects).map(o => view.state.cards[o.cardId]?.name ?? '').join(' ');
    const myDeck = rec.setup.players[G.weak].deck, botDeck = rec.setup.players[G.strong].deck;
    const mine = new Set([myDeck.legend, myDeck.champion, ...myDeck.main, ...myDeck.battlefields, ...myDeck.runes].map(id => CARDS[id].name));
    const hidden = [...new Set([botDeck.champion, ...botDeck.main].map(id => CARDS[id].name))].filter(n => !mine.has(n) && !shown.includes(n));
    assert.ok(hidden.length > 0, 'the bot held cards your seat never saw');
    for (const n of hidden) assert.ok(!text.includes(n), `a card your seat never saw is in the export: ${n}`);
    // the log section is your seat's log, line for line
    const logLines = text.slice(text.indexOf('GAME LOG')).split('\n').slice(1).filter(l => !/Bot's estimate before this move/.test(l));
    assert.deepEqual(logLines, view.state.log.map(e => `[T${e.turn}] ${e.text}`));
    // numbers and proofs only: no verdict words outside the log
    const head = text.slice(0, text.indexOf('GAME LOG'));
    assert.ok(!/\b(mistake|blunder|error|wrong|should have|bad move|good move|best move|correct|inaccura)/i.test(head), head.match(/\b(mistake|blunder|error|wrong|should have|bad move|good move|best move|correct|inaccura)\w*/i)?.[0]);
    // the policy numbers of the listed swings are filled in, each a probability
    const tl = state.timeline!;
    for (const si of tl.swings) for (const di of tl.segments[si].decisions) {
      const p = tl.decisions[di].policy;
      assert.ok(p && p.topWeight > 0 && p.topWeight <= 1 && (p.played === null || (p.played >= 0 && p.played <= p.topWeight + 1e-9)));
    }
    assert.ok(tl.decisions.filter(d => d.search).length >= 1 && tl.decisions.filter(d => d.search).length <= 6);
  }
});

test('the won game: the engine proves the win of the last turn, and nothing about a loss', async () => {
  const { timeline: tl, replay } = buildTimeline(inputOf(WON), CARDS);
  const r = await provenFacts(replay, tl, { proofTotalMs: 120_000, proofMs: 60_000 });
  const win = r.facts.filter(f => f.kind === 'win-available');
  assert.equal(win.length, 1, JSON.stringify(r));
  assert.equal(win[0].outcome, 'won');
  assert.equal(win[0].turn, tl.decisions[tl.decisions.length - 1].turn);
  assert.ok(win[0].line.length >= 1);
  assert.equal(tl.decisions[win[0].decision].at, win[0].at);
  assert.match(win[0].text, /a certain win this turn was available/);
  assert.ok(!r.facts.some(f => f.kind === 'lost-from-here' || f.kind === 'safe-move-available'));
  assert.equal(r.contradicted ?? 0, 0, 'the plain search of the real deal agrees with the certificate');
  // the same game with the proofs off
  assert.equal((await provenFacts(replay, tl, { proofSteps: 0 })).skipped, 'proofs are off');
});

test('the lost game: no certain win is claimed for the seat that lost', async () => {
  const { timeline: tl, replay } = buildTimeline(inputOf(LOST), CARDS);
  const r = await provenFacts(replay, tl, { proofTotalMs: 120_000, proofMs: 60_000 });
  assert.ok(!r.facts.some(f => f.kind === 'win-available' && f.outcome === 'won'));
  for (const f of r.facts) assert.ok(f.turn >= replay.final.turn - 2, 'only the last three turns');
});

test('a record cut short still gives the graph of its first part, with no result point', () => {
  const rec: GameRecord = { ...WON.record, actions: WON.record.actions.slice(0, 80) };
  const { timeline: tl } = buildTimeline({ record: rec, you: WON.weak, estimates: WON.estimates }, CARDS);
  assert.ok(tl.points.length > 3 && tl.points.every(p => p.kind === 'estimate' && p.at < 80));
  assert.equal(tl.result.winner, null);
});
