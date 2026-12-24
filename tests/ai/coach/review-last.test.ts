// review-last (tools/coach-review-last.ts): the replay check, the list of differences, and the review as the player
// reads it. Every game here is generated (bots and a stand-in network); nothing is read from a real record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { applyAction, chooseAction, createGame, getLegalActions } from '../../../src/engine/index.ts';
import type { Action, GameSetup, GameState, PlayerId } from '../../../src/engine/types.ts';
import { NNCoach } from '../../../src/ai/selfplay/nn-evaluator.ts';
import { HashEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { loadDeckFile } from '../../../src/ai/selfplay/decks.ts';
import { RECORD_FORMAT, type GameRecord } from '../../../src/net/record.ts';
import { assembleNetReview, netDecisions, startGame, type Review } from '../../../tools/review.ts';
import { agreement, differencesOf, engineInfo, listedDifferences, loadedEngineRoot, noiseOf, patternsOf, replayRecord, reviewLastMarkdown, sizeWords, ReplayDivergence,
  type ReviewLastDoc, type Winnable } from '../../../tools/coach-review-last.ts';
import { trustFor, type SelfPlayRecord } from '../../../tools/coach-trust.ts';
import { openingOf } from '../../../tools/coach-playout.ts';
import { cardDb, ROOT } from '../../../tools/sim-lib.ts';

const deck = (n: string) => loadDeckFile(join(ROOT, 'decks', `${n}.json`));

/**
 * A game of the rules bot against itself, written down as the website writes its records: every action applied, also
 * one the engine undid. Vex against Rek'Sai, seed 70, with one play sent unpaid and undone (see below). `cancelFor` adds a play that seat starts and takes back, as a player can.
 */
function botRecord(cancelFor: PlayerId | null = 0): { rec: GameRecord; cancelAt: number; rollbackAt: number } {
  const decks = [deck('home-vex'), deck('home-rek-sai')];
  const setup: Omit<GameSetup, 'cardDb'> = { seed: 70, battlefieldSelection: 'random', firstPlayer: 0, enforceBanlist: false,
    players: decks.map(d => ({ name: d.name, deck: d.deck })) };
  let g: GameState = createGame({ ...setup, cardDb: cardDb() } as GameSetup);
  const actions: Action[] = [];
  let cancelAt = -1, rollbackAt = -1;
  while (g.winner === null && g.turn <= 40) {
    const p = g.pending!.player;
    if (cancelFor === p && cancelAt < 0 && !g.pending!.inStep && g.turn >= 3) {
      // a play that stops at a choice of its own and can still be taken back
      for (const a of getLegalActions(g, p)) {
        if (a.type !== 'playCard') continue;
        const r = applyAction(g, a);
        if (r.events[0]?.type === 'rollback' || !r.state.pending?.inStep || r.state.pending.player !== p) continue;
        const back = getLegalActions(r.state, p).find(x => x.type === 'cancel');
        if (!back) continue;
        cancelAt = actions.length;
        actions.push(a, back);
        g = applyAction(r.state, back).state;
        break;
      }
    }
    let a = chooseAction(g, p)!;
    // Engine audit 2026-12: the unpayable Baron Nashor is no longer listed, so the undone play is made on purpose, as in
    // tests/ai/selfplay/bot-rollback.test.ts: the first card played in a main phase from turn 7 is first sent with a
    // payment plan that pays nothing, which the engine undoes.
    if (rollbackAt < 0 && a.type === 'playCard' && !a.payment && g.turn >= 7 && g.pending?.kind === 'mainAction' && !g.pending.inStep) {
      a = { ...a, payment: { exhaust: [], recycle: [] } };
    }
    const r = applyAction(g, a);
    if (r.events[0]?.type === 'rollback' && rollbackAt < 0) rollbackAt = actions.length;
    actions.push(a);
    g = r.state;
  }
  const rec: GameRecord = { format: RECORD_FORMAT, setup: JSON.parse(JSON.stringify(setup)), actions, names: ['You', 'Bot'], you: 0, createdAt: '2026-12-01T10:00:00.000Z',
    result: { winner: g.winner as PlayerId | null, turn: g.turn, points: g.players.map(x => x.points) }, source: 'local' };
  return { rec, cancelAt, rollbackAt };
}

const { rec: REC, cancelAt: CANCEL_AT, rollbackAt: ROLLBACK_AT } = botRecord();

test('replay: a record replays to its result; undone and cancelled plays are marked, not reviewed', async () => {
  assert.ok(CANCEL_AT > 0, 'no play that could be cancelled came up');
  assert.ok(ROLLBACK_AT > 0, 'the game has no rollback');
  const rp = replayRecord(REC, startGame(REC));
  assert.equal(rp.states.length, REC.actions.length);
  assert.equal(rp.resultChecked, true);
  assert.equal(rp.final.winner, REC.result!.winner);
  assert.equal(rp.cancels, 1);
  assert.ok(rp.rollbacks >= 1);
  // the play that was started and taken back (two actions) and the play the engine undid
  for (const i of [CANCEL_AT, CANCEL_AT + 1, ROLLBACK_AT]) assert.ok(rp.voided.has(i), `action ${i} is not marked`);
  assert.equal(REC.actions[CANCEL_AT + 1].type, 'cancel');
  assert.ok(rp.voided.size <= 2 + 2 * rp.rollbacks + 2, `${rp.voided.size} actions marked`);
  // no setup choices in this record (random battlefields, a set first player): the deal is the start
  assert.equal(rp.dealIndex, 0);
  // the review leaves them out
  const nn = new NNCoach(new HashEvaluator(), 1, { ...DEFAULT_SEARCH, fullProb: 1 });
  const short = { ...REC, actions: REC.actions.slice(0, CANCEL_AT + 12) };
  const { decisions } = await netDecisions(short, 0, { nn, sims: 4, lineSims: 0, handSamples: 0 }, i => !rp.voided.has(i));
  assert.ok(decisions.length > 3);
  assert.ok(!decisions.some(d => rp.voided.has(d.index)));
  // without the filter the cancelled play would be reviewed as a move
  const all = await netDecisions(short, 0, { nn, sims: 4, lineSims: 0, handSamples: 0 });
  assert.ok(all.decisions.some(d => d.index === CANCEL_AT));
});

test('replay: a record with chosen battlefields and a first-player choice: the deal starts after them', () => {
  const setup = { ...REC.setup, battlefieldSelection: 'choose' as const, firstPlayer: undefined };
  let g = createGame({ ...setup, cardDb: cardDb() } as GameSetup);
  const actions: Action[] = [];
  const kinds: string[] = [];
  while (actions.length < 8) { kinds.push(g.pending!.kind); const a = chooseAction(g, g.pending!.player)!; actions.push(a); g = applyAction(g, a).state; }
  assert.deepEqual(kinds.slice(0, 4), ['chooseBattlefield', 'chooseBattlefield', 'chooseMode', 'mulligan']);
  const rec: GameRecord = { format: RECORD_FORMAT, setup: JSON.parse(JSON.stringify(setup)), actions, you: 1 };
  const rp = replayRecord(rec, startGame(rec));
  assert.equal(rp.dealIndex, 3);
  assert.equal(rp.resultChecked, false);
  assert.equal(rp.states[rp.dealIndex].pending!.kind, 'mulligan');
});

test('replay: anything that is not the recorded game stops the review, with the reason', () => {
  const start = () => startGame(REC);
  const n = REC.actions.length;
  const diverges = (rec: GameRecord, re: RegExp, at?: number) => {
    assert.throws(() => replayRecord(rec, startGame(rec)), (e: unknown) => {
      assert.ok(e instanceof ReplayDivergence, String(e));
      assert.match(e.message, /^The record does not replay on this engine: /);
      assert.match(e.message, re);
      assert.match(e.message, /Nothing was reviewed/);
      if (at !== undefined) assert.equal(e.index, at);
      return true;
    });
  };
  const withAction = (i: number, a: Action) => ({ ...REC, actions: [...REC.actions.slice(0, i), a, ...REC.actions.slice(i + 1)] });
  // a move by the seat that is not to act
  const k = REC.actions.findIndex((a, i) => i > 10 && a.type === 'endTurn');
  diverges(withAction(k, { ...REC.actions[k], player: (1 - REC.actions[k].player) as PlayerId }), /the engine is waiting for seat/, k);
  // a move the engine does not allow there
  diverges(withAction(k, { type: 'playCard', player: REC.actions[k].player, obj: 'o9999' }), /not legal in the replayed game \(engine: /, k);
  // one action dropped: the rest no longer fits
  diverges({ ...REC, actions: [...REC.actions.slice(0, 20), ...REC.actions.slice(21)] }, /./);
  // every move accepted, but another result than the record states
  diverges({ ...REC, result: { ...REC.result!, winner: (1 - REC.result!.winner!) as PlayerId } }, /the game ends differently: the record says seat \d won/, n - 1);
  diverges({ ...REC, result: { ...REC.result!, points: REC.result!.points.map(x => x + 1) } }, /the game ends differently/);
  // the record stops before the game does, or goes on after it
  diverges({ ...REC, actions: REC.actions.slice(0, n - 3) }, /the game ends differently: .* the replay gives no winner/);
  diverges({ ...REC, actions: [...REC.actions, { type: 'pass', player: 0 }] }, /the game is already over here/, n);
  // another deal (the seed): the first card played is not in that hand, or the result differs
  diverges({ ...REC, setup: { ...REC.setup, seed: 71 } }, /./);
  // and the record itself is fine
  assert.equal(replayRecord(REC, start()).final.turn, REC.result!.turn);
});

test('engine: without tools/engine-root.mjs the engine in use is this checkout\'s', () => {
  assert.equal(loadedEngineRoot(), join(ROOT));
  const e = engineInfo(REC, undefined);
  assert.equal(e.own, true);
  assert.equal(e.cardsSame, true);
  assert.throws(() => engineInfo(REC, '/tmp'), /start this tool through tools\/review-last\.ts/);
});

// ---------------------------------------------------------------- the differences and the written review

const T0 = 1_797_800_000;
const telemetry = (ezreal: [number, number]): SelfPlayRecord => ({
  run: 'epyc-3', files: 120, from: T0 - 72 * 3600, to: T0, hours: 72, games: 200000, mirrors: 9000,
  decks: { 'home-vex': { wins: ezreal[0], games: ezreal[1] }, 'home-rek-sai': { wins: 7000, games: 14000 }, 'home-azir': { wins: 7700, games: 14000 } },
  pairs: { 'home-vex|home-rek-sai': { wins: Math.round(ezreal[0] / 10), games: Math.round(ezreal[1] / 10) } },
});
const POOL = { [deck('home-vex').deck.legend]: { deck: 'home-vex', name: 'Vex' }, [deck('home-rek-sai').deck.legend]: { deck: 'home-rek-sai', name: 'Rek\'Sai' } };

async function reviewed(seed = 0): Promise<{ review: Review; doc: (rate: [number, number]) => ReviewLastDoc }> {
  const nn = new NNCoach(new HashEvaluator(), 1, { ...DEFAULT_SEARCH, fullProb: 1 });
  const rec = { ...REC, actions: REC.actions.slice(0, 120) };
  const start = startGame(rec);
  const rp = replayRecord({ ...rec, result: undefined }, start);
  const o = { nn, sims: 12, lineSims: 0, handSamples: 0, concurrent: 3, served: { step: 258000, run: 'epyc-3' }, start, seed };
  const { decisions, skipped } = await netDecisions(rec, 0, o, i => !rp.voided.has(i));
  const review = await assembleNetReview(rec, 0, decisions, skipped, o);
  const noise = noiseOf(review.settings.net!);
  const differences = differencesOf(rec, 0, rp, review);
  const winnable: Winnable = {
    games: [0, 1, 2].map(k => ({ seed: k, winner: (k === 0 ? 0 : 1) as PlayerId, status: 'ok' as const, turns: 15, points: k === 0 ? [8, 4] : [3, 8], actions: 150, decisions: 120, ms: 1000,
      opening: openingOf(start, rec.actions, 0) })),
    wins: 1, losses: 2, unfinished: 0, errors: 0, sims: 96, oppSims: 96, fromAction: 0, taken: [], yours: openingOf(start, rec.actions, 0),
  };
  const legend = (p: number) => start.objects[start.players[p].legend].cardId;
  const doc = (rate: [number, number]): ReviewLastDoc => {
    const trust = trustFor(telemetry(rate), POOL, legend(0), legend(1), { mine: 'Gloomist', theirs: 'Void Burrower' });
    return {
      format: 'riftforge-review-last', version: 1, createdAt: '2026-12-21T00:00:00.000Z',
      record: { file: '/somewhere/game.json', createdAt: rec.createdAt ?? null, names: rec.names!, you: 0, actions: rec.actions.length, result: { winner: 1, turn: 15, points: [1, 7] } },
      engine: { ...engineInfo(rec, undefined), cautions: [] }, replay: { rollbacks: rp.rollbacks, cancels: rp.cancels, voided: [...rp.voided], resultChecked: true },
      judge: { run: 'epyc-3', step: 258000, checkpoint: null, sha256: null, device: 'cpu', sims: 12, schema: 2, schemaHash: 1 },
      trust, mode: trust.mode, noise, review, differences, winnable,
      timing: { decisionsSec: 500, playoutsSec: 400, totalSec: 910, procs: 8, servers: 1, simulations: review.stats.simulations ?? 0 },
    };
  };
  return { review, doc };
}

test('differences: only decisions where the net chose otherwise and the gap is above search noise, biggest first', async () => {
  const { review, doc } = await reviewed();
  const d = doc([9000, 14000]);
  assert.ok(review.decisions.length >= 15, `${review.decisions.length} decisions`);
  const byIndex = new Map(review.decisions.map(x => [x.index, x]));
  // the document keeps every decision where the move was not the net's choice
  assert.deepEqual(d.differences.map(x => x.index).sort((a, b) => a - b), review.decisions.filter(x => x.rank !== null && x.rank !== undefined && x.rank !== 1 && x.played).map(x => x.index));
  for (const x of d.differences) {
    const dec = byIndex.get(x.index)!;
    assert.ok(Math.abs(x.cost - Math.max(0, x.best - x.mine)) < 1e-9 || dec.steps, 'the cost is the gap between the two numbers');
    assert.ok(Math.abs(x.relative - Math.min(1, x.cost / x.best)) < 1e-12);
    assert.equal(x.played, dec.played!.label);
    assert.equal(x.net, dec.best!.label);
    assert.notEqual(x.played, x.net);
  }
  assert.deepEqual(d.differences.map(x => x.cost), d.differences.map(x => x.cost).sort((a, b) => b - a));
  // a review lists those above the noise, and only those
  const listed = listedDifferences(d.differences, d.noise.points);
  assert.ok(listed.length >= 2, `${listed.length} differences above noise`);
  assert.ok(listed.length < d.differences.length, 'no difference inside the noise: the test has nothing to leave out');
  assert.ok(listed.every(x => 100 * x.cost >= d.noise.points) && d.differences.filter(x => !listed.includes(x)).every(x => 100 * x.cost < d.noise.points));
  assert.equal(listedDifferences(d.differences, 0).length, d.differences.length);
  assert.equal(listedDifferences(d.differences, 101).length, 0);
  // patterns: the same choice of the net at two or more decisions, one of them above the noise, with the turns
  const patterns = patternsOf(d.differences, d.noise.points);
  for (const p of patterns) {
    assert.ok(p.count >= 2);
    assert.ok(100 * p.worst >= d.noise.points);
    assert.ok(p.neverInTurns.every(t => p.turns.includes(t)));
    assert.equal(p.count, d.differences.filter(x => x.net === p.net).length);
  }
  assert.deepEqual(patternsOf(d.differences, 101), []);
});

test('the written review: the trust line comes first; win percentages only when the net does well enough with the deck', async () => {
  const { doc } = await reviewed();
  const good = doc([9000, 14000]), bad = doc([3000, 14000]);
  assert.equal(good.mode, 'percent');
  assert.equal(bad.mode, 'ranks');
  const mdP = reviewLastMarkdown(good), mdR = reviewLastMarkdown(bad);
  for (const md of [mdP, mdR]) {
    const blocks = md.split('\n\n');
    assert.match(blocks[0], /^# Your game: Vex against Rek'Sai \(you lost 1-7 on turn 15\)$/);
    assert.match(blocks[1], /^\*\*How far to trust the judge\.\*\*/, 'the trust line is not the first thing after the title');
    assert.match(blocks[1], /epyc-3 step 258,000, 12 simulations a decision/);
    assert.match(blocks[1], /200,000 self-play games of epyc-3/);
    assert.match(blocks[2], /^The record was replayed on this checkout's engine: all 120 moves were accepted/);
    for (const re of [/## The short version/, /## The biggest differences, largest first/, /### 1\. Turn \d+\. You: \*\*.+\*\*\. The net: \*\*.+\*\*/,
      /## Was it winnable\? The net plays your seat from the same deal/, /it won 1 and lost 2/, /They use the true deal/, /The net is never shown a hidden card/,
      /The opponent is this same net/, /3 games is a small sample/, /## What this review can and cannot tell you/, /never why/, /Not reviewed: \d+ plays? that the engine undid or you took back/,
      /Your first turns: mulligan: /, /The net's first turns in 3 of 3 play-outs \(1 won\)/]) assert.match(md, re);
    assert.ok(!/undefined|NaN|\[object|null/.test(md), 'bad text in the review');
    // a coach that describes, not one that rules: no verdict words anywhere
    assert.ok(!/\b(should have|you should|correct play|correct move|mistake|blunder|wrong move|misplay)\b/i.test(md), 'the review tells the player what correct play is');
  }
  // percent mode: win chances and costs in points
  assert.match(mdP, /your win chance was \d+% after its move and \d+% after yours: a cost of [\d.]+ points?/);
  assert.match(mdP, /win chance for you at the start of your turns: turn \d+ \d+%/);
  assert.match(mdP, /it won 64% of its 14,000 games with Vex/);
  // and, under each listed difference, the policy's weight on both moves before any search (2026-12-24)
  assert.match(mdP, /- Before any search the net's policy put (\d+% on your move|no weight on your move \(it is not among its options\)) and \d+% on the move it chose after searching/);
  assert.equal((mdP.match(/^- Before any search/gm) ?? []).length, (mdP.match(/^### \d+\. Turn/gm) ?? []).length);
  assert.doesNotMatch(mdR, /Before any search/);
  // ranks mode: ranks, and sizes next to the largest difference; no percentage outside the judge's own record and the
  // play-out caveats
  assert.match(mdR, /shows no win percentages/);
  assert.match(mdR, /Your move was the net's \d+(st|nd|rd|th) choice of \d+\. By the net's count this was the largest difference of the game\./);
  assert.match(mdR, /The biggest of them was about \d+ times the size of that noise\./);
  const body = mdR.slice(mdR.indexOf('## The short version'), mdR.indexOf('## Was it winnable'));
  assert.ok(!/%/.test(body), `a percentage in the ranks-mode review:\n${body.split('\n').filter(l => /%/.test(l)).join('\n')}`);
  assert.ok(!/win chance|points/.test(body));
  // both modes list the same decisions in the same order: biggest cost first
  const shown = listedDifferences(bad.differences, bad.noise.points);
  const heads = (md: string) => [...md.matchAll(/### \d+\. Turn (\d+)\. You: \*\*(.+?)\*\*\. The net: \*\*(.+?)\*\*/g)].map(m => [Number(m[1]), m[2], m[3]]);
  assert.deepEqual(heads(mdR), shown.slice(0, 5).map(x => [x.turn, x.played, x.net]));
  assert.deepEqual(heads(reviewLastMarkdown(bad, { mode: 'percent' })), heads(mdR));
  if (shown.length > 1) assert.match(mdR, /By the net's count the difference was (under|about) [a-z ]+ the size of the largest one\./);
  // --render: the same document in the other mode, and fewer items written out
  const forced = reviewLastMarkdown(bad, { mode: 'percent', top: 1 });
  assert.match(forced, /your win chance was \d+% after its move/);
  assert.ok(!/### 2\. Turn/.test(forced));
  if (listedDifferences(bad.differences, bad.noise.points).length > 1) assert.match(forced, /## The other differences above noise/);
  // another noise figure: the same document lists fewer or more
  const strict = reviewLastMarkdown({ ...bad, noise: { points: 101, source: 'a made-up figure' } });
  assert.ok(!/## The biggest differences/.test(strict));
  assert.match(strict, /At 0 the net's move looked better to it by more than its own search noise/);
  assert.match(strict, /Search noise: a made-up figure\./);
});

test('the same game reviewed twice: the same seeds give the same review, other seeds a measurable difference', async () => {
  const a = (await reviewed()).doc([9000, 14000]), again = (await reviewed()).doc([9000, 14000]), b = (await reviewed(1)).doc([9000, 14000]);
  const same = agreement(a, again);
  assert.deepEqual([same.sameChoice, same.cost.p90, same.winProb.p90, same.listed.one], [1, 0, 0, 0]);
  assert.equal(same.decisions, a.review.decisions.filter(d => d.rank !== null && d.rank !== undefined).length);
  const other = agreement(a, b);
  assert.equal(other.sims, 12);
  assert.equal(other.decisions, same.decisions);
  // a stand-in network at 12 simulations: the searches differ, somewhere
  assert.ok(other.sameChoice < 1 || other.cost.mean > 0 || other.winProb.mean > 0, 'another seed series gave the identical review');
  assert.ok(other.sameChoice > 0 && other.sameChoice <= 1 && other.cost.median <= other.cost.p90 && other.winProb.median <= other.winProb.p90);
  assert.equal(other.listed.both + other.listed.one + other.listed.neither, other.decisions);
  assert.throws(() => agreement(a, { ...b, judge: { ...b.judge, sims: 800 } }), /not of the same game, seat and simulation budget/);
});

test('the size of a difference next to the largest is given in coarse words', () => {
  assert.deepEqual([0.02, 0.1, 0.2, 0.25, 0.33, 0.5, 0.66, 0.8, 0.97].map(sizeWords),
    ['under a tenth the size', 'about a tenth the size', 'about a fifth the size', 'about a quarter the size', 'about a third the size', 'about half the size',
      'about two thirds the size', 'about three quarters the size', 'about the same size']);
});
