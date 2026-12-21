// COACH with the trained net as the evaluator (src/ai/coach/analyse.ts analyseNet, tools/review.ts reviewNet).
// No inference server here: the network is a stand-in whose output is a hash of exactly what it is sent (the
// observation and the encoded options), so anything hidden that reached the encoder would change the review.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGame, applyAction, getLegalActions, getView } from '../../../src/engine/index.ts';
import type { Action, GameSetup, GameState, PlayerId } from '../../../src/engine/types.ts';
import { clone } from '../../../src/engine/util.ts';
import { fastPolicy } from '../../../src/ai/index.ts';
import { analyse, analyseNet, analyseWith, publicState, labelAction, MATCHUP_SHARE_EARLY } from '../../../src/ai/coach/index.ts';
import { loadNNCalibration, calibrate } from '../../../src/ai/coach/nn-calibration.ts';
import { NNCoach } from '../../../src/ai/selfplay/nn-evaluator.ts';
import { UniformEvaluator, type EvalRequest, type EvalResult, type Evaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { encodeObservation } from '../../../src/ai/encode/index.ts';
import { review, reviewNet, netDecisions, assembleNetReview, normalizeRecord, toMarkdown, simulate, type Review } from '../../../tools/review.ts';
import type { GameRecord } from '../../../src/net/record.ts';
import { cardDb } from '../../../tools/sim-lib.ts';

/** A "network" that is a pure function of its input: value and logits are hashes of the observation and the options. */
class HashEvaluator implements Evaluator {
  count = 0;
  async evaluate(req: EvalRequest): Promise<EvalResult> {
    this.count++;
    let h = 2166136261;
    const mix = (x: number) => { h = Math.imul(h ^ (Math.round(x * 4096) | 0), 16777619); };
    const { obs, acts } = req;
    for (let i = 0; i < obs.global.length; i++) mix(obs.global[i]);
    for (let e = 0; e < obs.nEntities; e++) mix(obs.cardIdx[e]);
    const dim = obs.nEntities ? obs.entities.length / Math.max(1, obs.cardIdx.length) : 0;
    for (let i = 0; i < obs.nEntities * dim; i++) mix(obs.entities[i]);
    const value = (((h >>> 0) % 1601) / 1000 - 0.8);
    const A = acts.n ? acts.feats.length / acts.n : 0;
    const logits = new Float32Array(acts.n);
    for (let i = 0; i < acts.n; i++) {
      let k = h;
      for (let j = 0; j < A; j++) k = Math.imul(k ^ (Math.round(acts.feats[i * A + j] * 4096) | 0), 16777619);
      logits[i] = ((k >>> 0) % 4001) / 1000 - 2;
    }
    return { value, logits };
  }
}

const SEARCH = { ...DEFAULT_SEARCH, fullProb: 1 };
const coachOf = (ev: Evaluator) => new NNCoach(ev, 1, SEARCH);
const POOL: [string, string] = ['decks/home-azir.json', 'decks/home-vex.json'];   // two decks of the net's training pool
const cal = loadNNCalibration();
const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const noTime = (r: Review): Review => ({ ...r, stats: { ...r.stats, ms: 0 } });

function recorded(seed: number, decks: [string, string], n: number): GameRecord {
  const rec = normalizeRecord(JSON.parse(JSON.stringify(simulate(seed, decks, 'bot', 'bot'))));
  return { ...rec, actions: rec.actions.slice(0, n) };
}

test('net review: a complete review of a recorded game, with calibrated win chances, ranks and costs', async () => {
  const rec = recorded(13, POOL, 110);
  const r = await reviewNet(rec, 0, { nn: coachOf(new HashEvaluator()), sims: 16, lineSims: 8, top: 3, concurrent: 3, handSamples: 20, served: { step: cal.checkpoint.step, run: cal.checkpoint.run } });
  assert.equal(r.settings.evaluator, 'net');
  assert.equal(r.settings.net!.sims, 16);
  assert.ok(r.stats.analysed > 8, `analysed ${r.stats.analysed}`);
  assert.deepEqual(r.decisions.map(d => d.index), r.decisions.map(d => d.index).slice().sort((a, b) => a - b));
  let early = 0, late = 0;
  for (const d of r.decisions) {
    assert.ok(d.winProbBefore > 0 && d.winProbBefore < 1, `before ${d.winProbBefore}`);
    assert.ok(d.cost >= 0 && d.cost <= 1);
    assert.ok(d.best && d.best.label.length > 0 && d.bestAction, 'the net\'s move is missing');
    assert.ok(d.playedLabel, 'the move played is missing');
    assert.ok(d.staticWinProb! > 0 && d.staticWinProb! < 1);
    // the ranking: 1..n without gaps over searched + unsearched options, the net's choice first
    const ranks = [...d.candidates.map(c => c.rank!), ...d.unsearched!.map(u => u.rank)].sort((a, b) => a - b);
    assert.deepEqual(ranks, ranks.map((_, i) => i + 1));
    assert.equal(ranks.length, d.options);
    assert.equal(d.candidates.find(c => c.rank === 1)?.choice, true);
    if (d.rank !== null) {
      assert.ok(d.played && d.rank! >= 1 && d.rank! <= d.options!, `rank ${d.rank} of ${d.options}`);
      assert.equal(d.winProbAfter, d.played.winProb);
      // one sub-choice: the cost is the difference of the two numbers shown
      if (!d.steps) assert.ok(Math.abs(d.cost - Math.max(0, d.best.winProb - d.played.winProb)) < 1e-9);
      if (d.rank === 1) assert.equal(d.cost, 0);
      // the played option was searched as much as the net's choice (or is the same option)
      const mine = d.candidates.find(c => c.played), top = d.candidates.find(c => c.choice)!;
      if (mine && !d.steps) assert.ok(mine === top || mine.visits! >= 0.8 * top.visits!, `played ${mine.visits} sims, choice ${top.visits}`);
    } else assert.ok(d.note, 'an unscored move needs a note');
    // calibrated: the number shown is the search value through the calibration of this turn's stage
    assert.ok(Math.abs(d.winProbBefore - calibrate(cal, d.valueBefore!, d.turn, 'search').winProb) < 1e-12);
    // early = the turn's stage is one where the deck matchup alone explains at least half the net's skill (the epyc-2
    // calibration: turns 0-3; the epyc-3 one: none)
    const st = cal.matchup?.byStage.find(x => x.tag !== 'all' && d.turn >= x.lo && (x.hi === null || d.turn < x.hi));
    if (st && st.skillShare !== null && st.skillShare >= MATCHUP_SHARE_EARLY) { assert.equal(d.early, true); early++; } else { assert.equal(d.early, undefined); late++; }
  }
  const anyEarly = cal.matchup?.byStage.some(x => x.tag !== 'all' && x.skillShare !== null && x.skillShare >= MATCHUP_SHARE_EARLY);
  assert.ok((anyEarly ? early > 0 : early === 0) && late > 0, `early ${early}, late ${late}`);
  assert.ok(r.mistakes.length > 0 && r.mistakes.every((m, i) => i === 0 || r.mistakes[i - 1].cost >= m.cost));
  assert.ok(r.mistakes.every(m => m.handReads), 'mistakes get a hand read');
  assert.ok(r.mistakes.some(m => m.expectedLine.length > 0), 'no net line for any mistake');
  assert.equal(r.stats.top1, r.decisions.filter(d => d.rank === 1).length);
  // both decks are in the pool and the calibration is for the checkpoint named: the matchup is quoted, nothing to warn about
  // (how many games stand behind it depends on the file: hundreds with epyc-2's four decks, about ten per pairing in
  // the 20-deck fit of 2026-12-21, which is why review-last takes the matchup from the run's telemetry instead)
  assert.ok(r.settings.net!.matchup && r.settings.net!.matchup.games > 0);
  assert.deepEqual(r.settings.net!.warnings, []);
  const md = toMarkdown(r);
  for (const re of [/^# Game review:/, /## Overview/, /## Biggest mistakes/, /## All analysed decisions/, /## Talking it through/, /Net preferred: \*\*/, /You played: \*\*/,
    /Net's ranking/, /16 simulations per decision/, /ranked \d+ of \d+ by the net/, /Win chance before your move/, /\| Before \| After \| Rank \| Cost \|/,
    /has not been checked against results yet/]) assert.ok(re.test(md), `${re} not in the markdown:\n${md.slice(0, 6000)}`);
  // the early-turns note (with the matchup's own win rate) follows the calibration
  assert.equal(/mostly the matchup/.test(md), !!anyEarly);
  assert.equal(/Azir won \d+% against Vex/.test(md), !!anyEarly);
  assert.ok(!/undefined|NaN|\[object/.test(md), 'bad text in the markdown');
  assert.deepEqual(JSON.parse(JSON.stringify(r)).decisions.length, r.decisions.length);
  // the same review again is the same review (seeds are per decision, not per run), also split over two "processes"
  const nn = coachOf(new HashEvaluator());
  const o = { nn, sims: 16, lineSims: 8, top: 3, concurrent: 1, handSamples: 20, served: { step: cal.checkpoint.step, run: cal.checkpoint.run } };
  const p0 = await netDecisions(rec, 0, o, (_i, k) => k % 2 === 0), p1 = await netDecisions(rec, 0, o, (_i, k) => k % 2 === 1);
  const again = await assembleNetReview(rec, 0, [...p1.decisions, ...p0.decisions], p0.skipped + p1.skipped, o);
  assert.deepEqual(noTime(again), noTime(r));
});

test('net review: warns about decks outside the training pool and about another checkpoint', async () => {
  // Riven is in neither pool (epyc-2's four decks, epyc-3's twenty); the meta Vex list is not the pool's Vex list
  const rec = recorded(5, ['decks/pool-riven.json', '02-vex.json'], 50);
  const r = await reviewNet(rec, 0, { nn: coachOf(new HashEvaluator()), sims: 8, lineSims: 0, top: 2, handSamples: 0, served: { step: cal.checkpoint.step + 500, run: 'epyc-9' } });
  const w = r.settings.net!.warnings.join('\n');
  assert.match(w, /was not in the net's training pool/);
  assert.match(w, /list differs from the list the net trained with \(home-vex\)/);
  assert.match(w, /calibration was fitted on .* step \d+.*the net used here is epyc-9 step/);
  assert.equal(r.settings.net!.matchup, null);
  assert.match(toMarkdown(r), /Caution: /);
});

test('analyseNet: the search value is calibrated per stage; a forced move uses the value head\'s calibration', async () => {
  // a net that says +0.5 to whoever is asked: the root's raw value is 0.5, the search value is something else
  const nn = coachOf(new UniformEvaluator(0.5));
  let g = createGame({ seed: 7, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: 0, enforceBanlist: false,
    players: POOL.map((f, i) => ({ name: `P${i}`, deck: recordedDeck(f) })) } as GameSetup);
  let searched = 0, forced = 0;
  for (let i = 0; i < 60 && g.winner === null && (searched < 2 || forced < 1); i++) {
    const p = g.pending!.player;
    const an = await analyseNet(g, p, { nn, sims: 12, lineSims: 0 }, { handSamples: 0 });
    if (!an.trivial) {
      searched++;
      assert.equal(an.source, 'search');
      assert.ok(an.evalNow > -1 && an.evalNow < 0.5, `search value ${an.evalNow}`);
      assert.ok(Math.abs(an.winProbNow - calibrate(cal, an.evalNow, g.turn, 'search').winProb) < 1e-12);
      assert.ok(Math.abs(an.staticWinProb - calibrate(cal, 0.5, g.turn, 'value').winProb) < 1e-9);
      // pulled towards 50% (how far is the stage's slope: 0.67 to 0.83 in the first epyc-3 fit, 0.78 to 0.95 at step 258,000)
      assert.ok(an.staticWinProb < 0.75, 'the value head\'s 75% must come out lower (it is over-confident)');
      assert.ok(an.best && an.candidates[0].choice);
    } else if (an.candidates.length === 1) {
      forced++;
      assert.equal(an.source, 'value');
      assert.ok(Math.abs(an.winProbNow - calibrate(cal, 0.5, g.turn, 'value').winProb) < 1e-9);
    }
    // another player's decision is never evaluated from this seat
    const other = await analyseNet(g, (1 - p) as PlayerId, { nn, sims: 12, lineSims: 0 }, { handSamples: 0 });
    assert.ok(other.trivial && Number.isNaN(other.winProbNow) && other.candidates.length === 0);
    g = applyAction(g, fastPolicy(g, p)!).state;
  }
  assert.ok(searched >= 2 && forced >= 1, `searched ${searched}, forced ${forced}`);
});

function recordedDeck(file: string) { return normalizeRecord({ seed: 1, decks: [file, file], actions: [] }).setup.players[0].deck; }

test('analyseNet: a decision made of several sub-choices is reported as one move', async () => {
  // every multi-unit move is factored (maxFlatMoveUnits 1): "move units to X…" → add a unit → … → done
  const nn = new NNCoach(new HashEvaluator(), 1, SEARCH, undefined, undefined, { maxFlatMoveUnits: 1 });
  let found = 0;
  for (const seed of [3, 4, 5, 6, 8]) {
    let g = createGame({ seed, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: 0, enforceBanlist: false,
      players: POOL.map((f, i) => ({ name: `P${i}`, deck: recordedDeck(f) })) } as GameSetup);
    for (let i = 0; i < 500 && g.winner === null && found < 3; i++) {
      const p = g.pending!.player;
      const moves = g.pending!.kind === 'mainAction' ? getLegalActions(g, p).filter((a): a is Extract<Action, { type: 'move' }> => a.type === 'move' && a.units.length >= 2) : [];
      if (moves.length) {
        const played = moves[moves.length - 1];
        const an = await analyseNet(g, p, { nn, sims: 12, lineSims: 0 }, { include: [played], handSamples: 0, seed: 3 });
        assert.ok(an.played && an.played.found, 'the multi-unit move was not found in the factored options');
        // one move with one label, built from at least "destination", "unit", "unit", "done"
        assert.equal(an.played.label, labelAction(g, played));
        assert.ok(an.played.steps.length >= 2, `${an.played.steps.length} sub-choices`);
        assert.ok(an.played.winProb !== null && an.played.cost >= 0 && an.played.cost <= 1);
        assert.ok(Math.abs(an.played.cost - Math.min(1, an.played.steps.reduce((s, x) => s + x.cost, 0))) < 1e-9);
        assert.ok(an.played.rank !== null && an.candidates.filter(c => c.included).length === 1);
        // the net's move is a whole engine action the engine accepts, whatever the number of sub-choices
        assert.ok(an.best && an.best.subChoices >= 1);
        assert.notEqual(applyAction(g, an.best.action).events[0]?.type, 'rollback');
        found++;
      }
      g = applyAction(g, fastPolicy(g, p)!).state;
    }
  }
  assert.ok(found >= 1, 'no multi-unit move came up');
});

test('analyseNet: a choice of either copy of the same hand card is the same move, and is scored', async () => {
  // seat 0's opening hand here holds two Soul Swords. The net's option list keeps one copy of each card (the self-play
  // dedup filter); a record may name the other copy, and until 2026-12-21 that move came out as "not in the option list"
  const g = createGame({ seed: 1, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: 0, enforceBanlist: false,
    players: POOL.map((f, i) => ({ name: `P${i}`, deck: recordedDeck(f) })) } as GameSetup);
  assert.equal(g.pending?.kind, 'mulligan');
  const hand = g.pending!.options!.map(o => o.id);
  const name = (id: string) => g.cards[g.objects[id].cardId].name;
  const twins = hand.filter(id => hand.some(x => x !== id && g.objects[x].cardId === g.objects[id].cardId));
  assert.equal(twins.length, 2, `expected one pair of copies in ${hand.map(name).join(', ')}`);
  const other = hand.find(id => !twins.includes(id))!;
  const run = (ids: string[]) => analyseNet(g, 0, { nn: coachOf(new HashEvaluator()), sims: 24, lineSims: 0 },
    { include: [{ type: 'choose', player: 0, optionIds: ids }], handSamples: 0, seed: 4 });
  for (const ids of [[twins[0]], [twins[1]], [other, twins[0]], [other, twins[1]], [twins[1], twins[0]]]) {
    const an = await run(ids);
    assert.ok(an.played?.found, `put back ${ids.map(name).join(' + ')}: not found among the net's options`);
    assert.ok(an.played.rank !== null && an.played.winProb !== null);
  }
  // the two copies are one move: same rank, same cost, same number
  const a = (await run([twins[0]])).played!, b = (await run([twins[1]])).played!;
  assert.deepEqual({ rank: b.rank, cost: b.cost, winProb: b.winProb }, { rank: a.rank, cost: a.cost, winProb: a.winProb });
  const c = (await run([other, twins[0]])).played!, d = (await run([other, twins[1]])).played!;
  assert.deepEqual({ rank: d.rank, cost: d.cost, winProb: d.winProb }, { rank: c.rank, cost: c.cost, winProb: c.winProb });
});

test('heuristic path: the review without a net is byte-identical to before the net was wired in', () => {
  // hashes recorded on commit 5dbbcd8 (before this change) with the same calls
  const rec = simulate(13, ['01-azir.json', '02-vex.json'], 'bot', 'bot');
  const short = { ...normalizeRecord(JSON.parse(JSON.stringify(rec))), actions: rec.actions.slice(0, 70) };
  const r = review(short, 0, 'low', 3);
  r.stats.ms = 0;
  assert.equal(r.stats.analysed, 34);
  assert.equal(sha(JSON.stringify(r)), '4a73cb29f5f30813');
  assert.equal(sha(toMarkdown(r)), '06f1d369f1d1a429');
});

test('analyseWith: no net = the heuristic analysis, a net = the net\'s', async () => {
  const rec = recorded(13, POOL, 40);
  let g = createGame({ ...rec.setup, cardDb: cardDb() } as GameSetup);
  for (const a of rec.actions) g = applyAction(g, a).state;
  while (g.pending!.kind !== 'mainAction' || getLegalActions(g, g.pending!.player).length < 3) g = applyAction(g, fastPolicy(g, g.pending!.player)!).state;
  const p = g.pending!.player;
  const o = { determinizations: 1, contNodes: 20, maxCandidates: 4, handSamples: 0, seed: 9 };
  assert.deepEqual(await analyseWith(g, p, o).then(x => ({ ...x, ms: 0 })), { ...analyse(g, p, o), ms: 0 });
  const an = await analyseWith(g, p, { ...o, net: { nn: coachOf(new HashEvaluator()), sims: 8, lineSims: 0 } });
  assert.equal(an.evaluator, 'net');
});

// ---------------------------------------------------------------- hidden information

/**
 * The same game with other hidden cards: `rec` is replayed and every object that was ever visible to `seat` (outside a
 * main deck or the opponent's hand, or revealed) is noted. Of those that stayed hidden throughout, an opponent hand
 * card swaps identity with a card in the opponent's deck, and two cards of `seat`'s own deck swap (identities, as
 * src/ai/determinize.ts builds other worlds). The record replays on the twin unchanged, and `seat` sees the same game.
 */
function hiddenTwin(rec: GameRecord, seat: PlayerId): { twin: GameState; swaps: number } {
  const g0 = createGame({ ...rec.setup, cardDb: cardDb() } as GameSetup);
  const opp = (1 - seat) as PlayerId;
  const seen = new Set<string>();
  const note = (g: GameState) => {
    for (const id in g.objects) {
      const o = g.objects[id];
      if (!(o.zone === 'mainDeck' || (o.zone === 'hand' && o.owner === opp)) || g.ex.revealed.includes(id)) seen.add(id);
    }
    for (const op of g.pending?.options ?? []) for (const id of op.objIds ?? []) seen.add(id);
    if (g.pending?.source) seen.add(g.pending.source);
  };
  let g = g0; note(g);
  for (const a of rec.actions) { g = applyAction(g, a).state; note(g); }
  const twin = clone({ ...g0, cards: undefined }) as unknown as GameState; twin.cards = g0.cards;
  const swap = (xs: string[], ys: string[]): number => {
    for (const x of xs) for (const y of ys) {
      if (x === y || seen.has(x) || seen.has(y) || g0.objects[x].cardId === g0.objects[y].cardId) continue;
      // also in the replay base: the opening decisions are applied by replaying from it (as determinize does)
      for (const st of [twin, twin.ex.unit?.base]) if (st) { st.objects[x].cardId = g0.objects[y].cardId; st.objects[y].cardId = g0.objects[x].cardId; }
      return 1;
    }
    return 0;
  };
  const deck = g.players[seat].mainDeck;
  const swaps = swap(g.players[opp].hand, g.players[opp].mainDeck) + swap(deck.slice(0, 8), deck.slice(8));
  return { twin, swaps };
}

test('hidden cards: seat 0\'s net review is identical in two games that differ only in what seat 0 cannot see', async () => {
  const rec = recorded(13, POOL, 110);
  const { twin, swaps } = hiddenTwin(rec, 0);
  assert.equal(swaps, 2, 'could not build the twin game (an opponent hand card and two own deck cards)');
  // the two games: the same to seat 0 at every step, different underneath
  let a = createGame({ ...rec.setup, cardDb: cardDb() } as GameSetup), b = twin;
  const oppHand = (g: GameState) => g.players[1].hand.map(id => g.objects[id].cardId).join(',');
  let differ = 0;
  for (const act of rec.actions) {
    assert.deepEqual(getView(b, 0), getView(a, 0), 'the twin game is not the same game for seat 0');
    assert.deepEqual(encodeObservation(b, 0), encodeObservation(a, 0));
    if (oppHand(a) !== oppHand(b)) differ++;
    a = applyAction(a, act).state; b = applyAction(b, act).state;
  }
  assert.ok(differ > 0, 'the opponent\'s hand is the same in both games');
  assert.notDeepEqual(a.players[0].mainDeck.map(id => a.objects[id].cardId), b.players[0].mainDeck.map(id => b.objects[id].cardId));
  // what the coach works from is the same state
  const strip = (g: GameState) => { const { log: _l, cards: _c, ...rest } = publicState(g, 0); void _l; void _c; return rest; };
  assert.deepEqual(strip(b), strip(a));
  const run = (start?: GameState) => reviewNet(rec, 0, { nn: coachOf(new HashEvaluator()), sims: 16, lineSims: 8, top: 3, concurrent: 2, handSamples: 30, start });
  const ra = noTime(await run()), rb = noTime(await run(twin));
  assert.ok(ra.stats.analysed > 8 && ra.mistakes.length > 0);
  assert.deepEqual(rb, ra);
  assert.equal(toMarkdown(rb), toMarkdown(ra));
  assert.equal(JSON.stringify(rb), JSON.stringify(ra));
});

// ---------------------------------------------------------------- the command, with a server of its own

const ROOT = join(import.meta.dirname, '../../..');
const VENV_PY = join(ROOT, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const PY = existsSync(VENV_PY) ? VENV_PY : process.platform === 'win32' ? 'python' : 'python3';
const hasPy = spawnSync(PY, ['-c', 'import numpy, yaml'], { encoding: 'utf8' }).status === 0;

test('tools/review.ts --net: starts an inference server, reviews in two processes, and stops the server by PID',
  { skip: !hasPy && 'python3 with numpy+pyyaml not available' }, () => {
  // the mock backend stands in for torch (python/riftzero/mock_backend.py): the checkpoint file is only linked
  const dir = mkdtempSync(join(tmpdir(), 'rfreview-'));
  try {
    const recFile = join(dir, 'game.json'), ckpt = join(dir, 'step_7.pt'), out = join(dir, 'review');
    writeFileSync(recFile, JSON.stringify(recorded(13, POOL, 60)));
    writeFileSync(ckpt, 'not a checkpoint');
    const r = spawnSync(process.execPath, ['--import', 'tsx', join(ROOT, 'tools/review.ts'), recFile, '--player', '0', '--net', ckpt, '--backend', 'mock', '--python', PY,
      '--device', 'cpu', '--sims', '8', '--procs', '2', '--concurrent', '2', '--line-sims', '4', '--top', '2', '--out', out], { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
    assert.equal(r.status, 0, r.stderr.slice(-3000));
    const pid = Number(/\[coach-server\] starting pid (\d+)/.exec(r.stderr)?.[1]);
    const serveDir = /log (\S+)[/\\]server\.log\)/.exec(r.stderr)?.[1];
    assert.ok(pid > 0 && serveDir, r.stderr.slice(0, 500));
    assert.match(r.stderr, new RegExp(`\\[coach-server\\] stopped pid ${pid}`));
    assert.throws(() => process.kill(pid, 0), 'the server process is still there');
    assert.ok(!existsSync(serveDir), 'the serve directory was left behind');
    assert.ok(!existsSync(`${out}.part0.json`) && !existsSync(`${out}.part1.json`), 'worker files were left behind');
    const rev = JSON.parse(readFileSync(`${out}.json`, 'utf8')) as Review;
    assert.equal(rev.settings.evaluator, 'net');
    assert.equal(rev.settings.net!.sims, 8);
    assert.ok(rev.stats.analysed > 5);
    assert.deepEqual(rev.decisions.map(d => d.index), rev.decisions.map(d => d.index).slice().sort((a, b) => a - b));
    // not the calibrated checkpoint: the review says so
    assert.equal(rev.settings.net!.calibration.exactCheckpoint, false);
    const md = readFileSync(`${out}.md`, 'utf8');
    assert.match(md, /^# Game review:/);
    assert.match(md, /Caution: the win% calibration was fitted on/);
    assert.match(md, /8 simulations per decision/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
