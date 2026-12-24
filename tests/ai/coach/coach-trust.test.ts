// The trust line of a net review (tools/coach-trust.ts): the net's own self-play record with a deck, read from a
// run's telemetry, and what it means for the numbers a review may show. All telemetry here is generated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { linesBackwards, poolDecks, readSelfPlayRecord, trustFor, trustText, wilson, TRUST_DEFAULTS, type SelfPlayRecord } from '../../../tools/coach-trust.ts';

const ROOT = join(import.meta.dirname, '../../..');
const T0 = 1_800_000_000;   // some unix time

/** One telemetry line as src/ai/selfplay/telemetry.ts writes it (only the fields the trust line reads, plus filler). */
const line = (t: number, a: string, b: string, winner: number | null, o: { opp?: string; status?: string; who?: [string, string] } = {}) => JSON.stringify({
  t, opp: o.opp ?? 'self', netSeat: o.opp && o.opp !== 'self' ? 1 : null, status: o.status ?? 'ok', winner, turns: 14,
  seats: [{ deck: a, who: o.who?.[0] ?? 'nn', result: winner === 0 ? 'win' : 'loss', turns: 7, attacks: { fd: [0, 0, 0, 0] }, may: { 'Some Card — with ünïcode': [1, 1] } },
    { deck: b, who: o.who?.[1] ?? 'nn', result: winner === 1 ? 'win' : 'loss', turns: 7, attacks: { fd: [0, 0, 0, 0] }, may: {} }],
});

function runDir(files: Record<string, string[]>): string {
  const dir = mkdtempSync(join(tmpdir(), 'rftrust-'));
  mkdirSync(join(dir, 'workers'));
  for (const [f, lines] of Object.entries(files)) writeFileSync(join(dir, 'workers', f), lines.map(l => l + '\n').join(''));
  return dir;
}

test('telemetry: decided self-play games of the window are counted per deck and per matchup; the rest is left out', () => {
  const h = 3600;
  const dir = runDir({
    'w000-behaviour.jsonl': [
      line(T0 - 100 * h, 'pool-ezreal', 'home-vex', 0),                          // before the window
      line(T0 - 70 * h, 'pool-ezreal', 'home-vex', 1),
      line(T0 - 50 * h, 'home-vex', 'pool-ezreal', 0),
      line(T0 - 40 * h, 'pool-ezreal', 'home-vex', 0),
      line(T0 - 30 * h, 'pool-ezreal', 'pool-ezreal', 1),                        // a mirror
      line(T0 - 20 * h, 'pool-ezreal', 'home-azir', 1, { opp: 'searchai', who: ['nn', 'searchai'] }),   // not self-play
      line(T0 - 10 * h, 'pool-ezreal', 'home-azir', null, { status: 'timeout' }),                       // no winner
      line(T0 - 5 * h, 'home-azir', 'pool-ezreal', 1),
    ],
    'w001-behaviour.jsonl': [line(T0 - 60 * h, 'home-azir', 'home-vex', 0), line(T0, 'home-vex', 'home-azir', 0)],
    'w001.json': ['{"not":"telemetry"}'],
    'w001-opponents.jsonl': [line(T0, 'home-vex', 'home-azir', 1)],
  });
  try {
    const r = readSelfPlayRecord(dir, { hours: 72 })!;
    assert.equal(r.files, 2);
    assert.equal(r.to, T0);
    assert.equal(r.from, T0 - 72 * h);
    assert.equal(r.games, 7);      // six games between different decks and the mirror
    assert.equal(r.mirrors, 1);
    assert.deepEqual(r.decks['pool-ezreal'], { wins: 2, games: 4 });
    assert.deepEqual(r.decks['home-vex'], { wins: 3, games: 5 });
    assert.deepEqual(r.decks['home-azir'], { wins: 1, games: 3 });
    assert.deepEqual(r.pairs['pool-ezreal|home-vex'], { wins: 1, games: 3 });
    assert.deepEqual(r.pairs['home-vex|pool-ezreal'], { wins: 2, games: 3 });
    assert.deepEqual(r.pairs['pool-ezreal|home-azir'], { wins: 1, games: 1 });
    // a shorter window, and a window that ends earlier
    assert.equal(readSelfPlayRecord(dir, { hours: 6 })!.games, 2);
    const early = readSelfPlayRecord(dir, { hours: 24, until: T0 - 30 * h })!;
    assert.deepEqual([early.games, early.mirrors, early.to], [3, 1, T0 - 30 * h]);
    assert.equal(readSelfPlayRecord(join(dir, 'nowhere')), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('telemetry: files larger than one read, and a line still being written, are read correctly', () => {
  // 6,000 lines of about 420 bytes: the reader goes backwards through several 1 MiB chunks, lines straddle them
  const lines: string[] = [];
  let wins = 0;
  for (let k = 0; k < 6000; k++) { const w = (k * 7) % 10 < 3 ? 0 : 1; if (w === 0) wins++; lines.push(line(T0 - 6000 + k, 'pool-ezreal', 'home-vex', w)); }
  const dir = runDir({ 'w000-behaviour.jsonl': lines });
  try {
    appendFileSync(join(dir, 'workers', 'w000-behaviour.jsonl'), line(T0 + 5, 'pool-ezreal', 'home-vex', 0).slice(0, 180));   // no newline yet
    const r = readSelfPlayRecord(dir, { hours: 72 })!;
    assert.equal(r.to, T0 - 1, 'the unfinished line must not be read');
    assert.deepEqual(r.decks['pool-ezreal'], { wins, games: 6000 });
    assert.deepEqual(r.pairs['home-vex|pool-ezreal'], { wins: 6000 - wins, games: 6000 });
    // only the last 1,000 seconds (both ends of the window count: 1,001 games, one a second)
    assert.equal(readSelfPlayRecord(dir, { hours: 1000 / 3600 })!.games, 1001);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('telemetry: every line is read exactly once, wherever the read boundaries fall', () => {
  // Regression (2026-12-21): a read boundary that fell right before a newline sent the reader back to the end of the
  // chunk for ever (Buffer.lastIndexOf counts a negative offset from the end), and a review hung at the trust line.
  // Small reads over lines of many lengths put a boundary at every place in a line, the newline included.
  const dir = runDir({});
  try {
    const file = join(dir, 'workers', 'w000-behaviour.jsonl');
    for (const chunk of [1, 2, 3, 7, 16, 64]) {
      for (let pad = 0; pad < 2 * chunk && pad < 40; pad++) {
        const lines = Array.from({ length: 23 }, (_, k) => `${'x'.repeat((k * 5 + pad) % 19)}|${k}`);
        writeFileSync(file, lines.join('\n') + '\n' + 'unfinished'.slice(0, pad % 5));
        const got: string[] = [];
        let calls = 0;
        linesBackwards(file, l => { if (++calls > 1000) throw new Error(`the reader does not end (chunk ${chunk}, pad ${pad})`); got.push(l); return true; }, chunk);
        assert.deepEqual(got, lines.slice().reverse(), `chunk ${chunk}, pad ${pad}`);
        // stopping early stops
        const some: string[] = [];
        linesBackwards(file, l => { some.push(l); return some.length < 4; }, chunk);
        assert.deepEqual(some, lines.slice(-4).reverse());
      }
    }
    // empty lines, a file without a final newline, an empty file
    writeFileSync(file, 'a\n\nb\n');
    const got: string[] = [];
    linesBackwards(file, l => { got.push(l); return true; }, 2);
    assert.deepEqual(got, ['b', '', 'a']);
    writeFileSync(file, 'only an unfinished line');
    linesBackwards(file, () => { throw new Error('an unfinished line was passed on'); }, 4);
    writeFileSync(file, '');
    linesBackwards(file, () => { throw new Error('a line in an empty file'); }, 4);
    // the telemetry reader with small reads gives what it gives with large ones
    const h = 3600;
    writeFileSync(file, Array.from({ length: 300 }, (_, k) => line(T0 - 300 + k, k % 3 ? 'pool-ezreal' : 'home-azir', 'home-vex', k % 4 === 0 ? 0 : 1)).join('\n') + '\n');
    const big = readSelfPlayRecord(dir, { hours: 200 / h })!;
    for (const chunkBytes of [1, 5, 97, 1000, 4096]) assert.deepEqual(readSelfPlayRecord(dir, { hours: 200 / h, chunkBytes }), big, `chunk ${chunkBytes}`);
    assert.equal(big.games, 201);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const record = (decks: Record<string, [number, number]>, pairs: Record<string, [number, number]> = {}): SelfPlayRecord => ({
  run: 'test-run', files: 3, from: T0 - 72 * 3600, to: T0, hours: 72, games: 50000, mirrors: 100,
  decks: Object.fromEntries(Object.entries(decks).map(([k, [w, g]]) => [k, { wins: w, games: g }])),
  pairs: Object.fromEntries(Object.entries(pairs).map(([k, [w, g]]) => [k, { wins: w, games: g }])),
});
const POOL = { ez: { deck: 'pool-ezreal', name: 'Ezreal' }, vex: { deck: 'home-vex', name: 'Vex' }, azir: { deck: 'home-azir', name: 'Azir' } };
const NAMES = { mine: 'Prodigal Explorer', theirs: 'Gloomist' };

test('trust: ranks instead of win percentages when the net does badly with the deck, and when there is nothing to check against', () => {
  const rec = record({ 'pool-ezreal': [2300, 10000], 'home-vex': [6600, 10000], 'home-azir': [5300, 10000] },
    { 'pool-ezreal|home-vex': [240, 1700], 'home-vex|pool-ezreal': [1460, 1700], 'home-azir|home-vex': [500, 1700], 'home-vex|home-azir': [1200, 1700] });
  // far below the pool
  const ez = trustFor(rec, POOL, 'ez', 'vex', NAMES);
  assert.equal(ez.mode, 'ranks');
  assert.deepEqual([ez.deck.name, ez.deck.pool, ez.deck.games, ez.deck.rank, ez.deck.of], ['Ezreal', 'pool-ezreal', 10000, 3, 3]);
  assert.ok(Math.abs(ez.deck.rate! - 0.23) < 1e-12);
  assert.deepEqual([ez.matchup!.opponent, ez.matchup!.games], ['Vex', 1700]);
  assert.ok(Math.abs(ez.matchup!.rate! - 240 / 1700) < 1e-12);
  assert.deepEqual(ez.others, { lo: 0.53, hi: 0.66, decks: 2 });
  // in the range of the others
  const vex = trustFor(rec, POOL, 'vex', 'ez', NAMES);
  assert.equal(vex.mode, 'percent');
  assert.equal(vex.deck.rank, 1);
  // a fine deck in a matchup the net almost never wins with it
  const azir = trustFor(record({ 'home-azir': [5300, 10000], 'home-vex': [6600, 10000] }, { 'home-azir|home-vex': [300, 1700] }), POOL, 'azir', 'vex', NAMES);
  assert.equal(azir.mode, 'ranks');
  assert.match(azir.reason, /rarely wins this matchup/);
  // the thresholds are the upper end of the 95% interval: 34% of 100 games is not "far below" 35% for sure
  assert.equal(trustFor(record({ 'pool-ezreal': [340, 1000], 'home-vex': [600, 1000] }), POOL, 'ez', 'vex', NAMES).mode, 'percent');
  assert.equal(trustFor(record({ 'pool-ezreal': [300, 1000], 'home-vex': [600, 1000] }), POOL, 'ez', 'vex', NAMES).mode, 'ranks');
  assert.ok(wilson(340, 1000)[1] > TRUST_DEFAULTS.ranksBelow && wilson(300, 1000)[1] < TRUST_DEFAULTS.ranksBelow);
  // nothing to check the percentages against: no telemetry, a deck outside the pool, too few games
  for (const t of [trustFor(null, POOL, 'ez', 'vex', NAMES), trustFor(rec, POOL, 'riven', 'vex', NAMES),
    trustFor(record({ 'pool-ezreal': [60, 120], 'home-vex': [600, 1000] }), POOL, 'ez', 'vex', NAMES)]) {
    assert.equal(t.mode, 'ranks');
    assert.equal(t.chosen, 'auto');
  }
  assert.equal(trustFor(rec, POOL, 'riven', 'vex', NAMES).deck.name, 'Prodigal Explorer');   // no pool deck: the name given
  // asked for by hand
  const forced = trustFor(rec, POOL, 'ez', 'vex', NAMES, { force: 'percent' });
  assert.deepEqual([forced.mode, forced.chosen], ['percent', 'forced']);
  assert.match(forced.reason, /because the review was asked for that way/);
  // a mirror has no matchup line
  assert.equal(trustFor(rec, POOL, 'vex', 'vex', NAMES).matchup, null);
});

test('trust line: it gives the record with sample sizes and the window, and never says what to play', () => {
  const rec = record({ 'pool-ezreal': [2300, 10000], 'home-vex': [6600, 10000], 'home-azir': [5300, 10000] }, { 'pool-ezreal|home-vex': [240, 1700] });
  const judge = 'epyc-3 step 258,000, 800 simulations a decision';
  const ranks = trustText(trustFor(rec, POOL, 'ez', 'vex', NAMES), judge);
  assert.match(ranks, /^\*\*How far to trust the judge\.\*\*/);
  for (const re of [/epyc-3 step 258,000/, /50,000 self-play games of test-run/, /the last 72 hours/, /won 23% of its 10,000 games with Ezreal/, /3rd of the 3 decks/, /from 53% to 66%/,
    /14% of 1,700 with Ezreal against Vex/, /shows no win percentages/, /where your move came in the net's ranking/, /next to the largest one of this game/]) assert.match(ranks, re);
  const percent = trustText(trustFor(rec, POOL, 'vex', 'ez', NAMES), judge);
  assert.match(percent, /won 66% of its 10,000 games with Vex/);
  assert.match(percent, /win percentages below can be read as this net's estimate/);
  const none = trustText(trustFor(null, POOL, 'ez', 'vex', NAMES), judge);
  assert.match(none, /Its own record with Ezreal is not known/);
  // it describes the judge: no advice, no verdict on a move or a deck
  for (const text of [ranks, percent, none]) assert.ok(!/\b(should|correct|mistake|blunder|wrong|best move|right move|bad deck|weak deck)\b/i.test(text), text);
});

test('pool decks: every deck of the repository\'s pool is found by its legend, with a short name', () => {
  const all = poolDecks(ROOT);
  const ez = Object.values(all).find(d => d.deck === 'pool-ezreal');
  assert.deepEqual(ez, { deck: 'pool-ezreal', name: 'Ezreal' });
  assert.ok(Object.keys(all).length >= 20);
  const some = poolDecks(ROOT, ['home-vex', 'home-azir']);
  assert.deepEqual(Object.values(some).map(d => d.deck).sort(), ['home-azir', 'home-vex']);
  assert.deepEqual(Object.values(some).map(d => d.name).sort(), ['Azir', 'Vex']);
});
