// COACH: the trust line of a net review. How does the judge itself do with this deck?
//
// A net review's win chances mean "if both players play on the way this net plays". With a deck the net plays badly
// that is a statement about the net, not about the position: on 2026-12-18 it put a player on Ezreal at 12-25% all
// game, which is how the net's own Ezreal does against Vex. So every review opens with the net's own record with the
// reviewed deck, and in the matchup, from the run's self-play telemetry, with the sample size and the window.
//
// Source: runs/<run>/workers/wNNN-behaviour.jsonl (src/ai/selfplay/telemetry.ts; one line per finished game, appended
// by each worker). Only read, never written; a line being written while we read is skipped. Counted: self-play games
// (both seats the net) that ended in a win. Mirror games are left out of the deck and matchup records (one seat wins
// every mirror, so they say nothing about the deck).
//
// This file describes the JUDGE. It never says which move is right, and nothing here feeds the search or the net.
// Node only. No engine imports: the launcher of tools/review-last.ts can use it before an engine is chosen.
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';

export interface Tally { wins: number; games: number }

export interface SelfPlayRecord {
  /** the run directory's name */
  run: string;
  files: number;
  /** the window, unix seconds: it ends at the newest game found (or `until`) and reaches back `hours` */
  from: number; to: number; hours: number;
  /** decided self-play games in the window, mirrors included */
  games: number; mirrors: number;
  /** per deck name (the deck file's name without .json): its record against the other decks */
  decks: Record<string, Tally>;
  /** "<deck>|<other deck>": the first deck's record against the second */
  pairs: Record<string, Tally>;
}

interface Line { t?: number; opp?: string; status?: string; winner?: number | null; seats?: { deck?: string; who?: string }[] }

const CHUNK = 1 << 20;

/** Call `each` with every complete line of `path` from the last one backwards, until it returns false. Text after
 *  the file's last newline is a line still being written and is never passed on. `chunk`: bytes per read (tests). */
export function linesBackwards(path: string, each: (line: string) => boolean, chunk = CHUNK): void {
  const fd = openSync(path, 'r');
  try {
    let pos = fstatSync(fd).size;
    // bytes already read that are not yet passed on: the tail of a line whose start lies in an earlier chunk. It
    // always ends with that line's newline (or is empty)
    let carry: Buffer = Buffer.alloc(0);
    let sawNewline = false;   // false until the file's last newline is found: everything after it is unfinished
    while (pos > 0) {
      const n = Math.min(chunk, pos);
      pos -= n;
      const part = Buffer.alloc(n);
      readSync(fd, part, 0, n, pos);
      const buf = carry.length ? Buffer.concat([part, carry]) : part;
      let end = buf.length;
      if (!sawNewline) {
        end = buf.lastIndexOf(0x0a) + 1;
        if (end === 0) continue;   // no newline yet: still inside the unfinished last line
        sawNewline = true;
      }
      // buf[end - 1] is a newline. Pass on every line that starts inside buf, last first
      while (end > 1) {
        // (never a negative offset: Buffer.lastIndexOf would count it from the end and find the same newline again)
        const nl = buf.lastIndexOf(0x0a, end - 2);
        if (nl < 0) break;
        if (!each(buf.toString('utf8', nl + 1, end).trimEnd())) return;
        end = nl + 1;
      }
      carry = buf.subarray(0, end);
    }
    if (carry.length) each(carry.toString('utf8').trimEnd());
  } finally { closeSync(fd); }
}

const parse = (s: string): Line | null => { if (!s) return null; try { return JSON.parse(s) as Line; } catch { return null; } };

/** The behaviour files of a run directory (empty when there are none). */
export function behaviourFiles(runDir: string): string[] {
  const dir = join(runDir, 'workers');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f => /-behaviour\.jsonl$/.test(f)).sort().map(f => join(dir, f));
}

/**
 * The net's self-play record per deck and per matchup over the last `hours` (default 72) of a run's telemetry.
 * The window ends at the newest game in the files (`until`, unix seconds, overrides), so a paused run still reports
 * its last games. Null when the run has no telemetry files or no game in them.
 */
export function readSelfPlayRecord(runDir: string, o: { hours?: number; until?: number; chunkBytes?: number } = {}): SelfPlayRecord | null {
  const files = behaviourFiles(runDir);
  if (!files.length) return null;
  const hours = o.hours ?? 72;
  let to = o.until ?? 0;
  if (o.until === undefined) {
    for (const f of files) linesBackwards(f, s => { const j = parse(s); if (j && typeof j.t === 'number') { if (j.t > to) to = j.t; return false; } return true; }, o.chunkBytes);
  }
  if (!(to > 0)) return null;
  const from = to - hours * 3600;
  const rec: SelfPlayRecord = { run: runDir.replace(/[/\\]+$/, '').split(/[/\\]/).pop() ?? runDir, files: files.length, from, to, hours, games: 0, mirrors: 0, decks: {}, pairs: {} };
  const add = (m: Record<string, Tally>, k: string, won: boolean) => { const t = m[k] ??= { wins: 0, games: 0 }; t.games++; if (won) t.wins++; };
  for (const f of files) {
    linesBackwards(f, s => {
      const j = parse(s);
      if (!j || typeof j.t !== 'number') return true;
      if (j.t > to) return true;
      if (j.t < from) return false;   // a worker's file is in time order
      if (j.opp !== 'self' || j.status !== 'ok' || (j.winner !== 0 && j.winner !== 1) || j.seats?.length !== 2) return true;
      const [a, b] = [j.seats[0].deck, j.seats[1].deck];
      if (!a || !b || j.seats[0].who !== 'nn' || j.seats[1].who !== 'nn') return true;
      rec.games++;
      if (a === b) { rec.mirrors++; return true; }
      add(rec.decks, a, j.winner === 0); add(rec.decks, b, j.winner === 1);
      add(rec.pairs, `${a}|${b}`, j.winner === 0); add(rec.pairs, `${b}|${a}`, j.winner === 1);
      return true;
    }, o.chunkBytes);
  }
  return rec.games ? rec : null;
}

/** Wilson 95% interval of a rate. */
export function wilson(wins: number, games: number): [number, number] {
  if (games <= 0) return [0, 1];
  const z = 1.959964, p = wins / games, d = 1 + z * z / games;
  const c = (p + z * z / (2 * games)) / d, h = z * Math.sqrt(p * (1 - p) / games + z * z / (4 * games * games)) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

/** Legend card id → the deck file (name without .json) of the pool decks in `<repo>/decks`, and a short name. */
export function poolDecks(repoRoot: string, names?: Iterable<string>): Record<string, { deck: string; name: string }> {
  const dir = join(repoRoot, 'decks');
  const only = names ? new Set(names) : null;
  const out: Record<string, { deck: string; name: string }> = {};
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir).filter(x => x.endsWith('.json')).sort()) {
    const stem = f.replace(/\.json$/, '');
    if (only && !only.has(stem)) continue;
    try {
      const j = JSON.parse(readFileSync(join(dir, f), 'utf8')) as { legendName?: string; deck?: { legend?: string } };
      const legend = j.deck?.legend;
      if (legend && !out[legend]) out[legend] = { deck: stem, name: (j.legendName ?? stem).split(',')[0].trim() };
    } catch { /* not a deck file */ }
  }
  return out;
}

export type NumberMode = 'percent' | 'ranks';

export interface TrustOptions {
  /** the net "does badly with the deck" when the upper end of the 95% interval of its win rate with it (against the
   *  rest of the pool) is below this. Default 0.35: it loses about two games in three with a deck in its own hands */
  ranksBelow?: number;
  /** ... or when the upper end of the interval of its win rate in this matchup is below this. Default 0.25 */
  ranksBelowMatchup?: number;
  /** a record with fewer games than this is too small to vouch for the win percentages. Default 200 */
  minGames?: number;
}
export const TRUST_DEFAULTS: Required<TrustOptions> = { ranksBelow: 0.35, ranksBelowMatchup: 0.25, minGames: 200 };

export interface Trust {
  run: string | null;
  window: { from: number; to: number; hours: number; games: number } | null;
  /** the reviewed player's deck in the net's hands, against the rest of the pool */
  deck: { name: string; pool: string | null; wins: number; games: number; rate: number | null; rank: number | null; of: number; ci: [number, number] | null };
  /** ... and against the opponent's deck */
  matchup: { opponent: string; pool: string | null; wins: number; games: number; rate: number | null; ci: [number, number] | null } | null;
  /** the other decks' win rates in the same window: lowest and highest (the reviewed deck left out) */
  others: { lo: number; hi: number; decks: number } | null;
  mode: NumberMode;
  /** why the mode is what it is, in the review's own words (one sentence, no advice) */
  reason: string;
  /** 'auto': decided from the record; else the caller asked for it */
  chosen: 'auto' | 'forced';
}

/**
 * The trust line's facts and the number mode of the review.
 * `mine` / `theirs`: legend card ids of the reviewed player's deck and the opponent's. `rec` null = no telemetry.
 * Ranks (no win percentages) when the net does badly with the deck, by the thresholds in TrustOptions, and also when
 * there is no record to check its percentages against (deck not in the pool, no telemetry, too few games).
 */
export function trustFor(rec: SelfPlayRecord | null, pool: Record<string, { deck: string; name: string }>, mine: string, theirs: string,
  names: { mine: string; theirs: string }, o: TrustOptions & { force?: NumberMode } = {}): Trust {
  const t = { ...TRUST_DEFAULTS, ...o };
  const me = pool[mine] ?? null, opp = pool[theirs] ?? null;
  const myName = me?.name ?? names.mine, oppName = opp?.name ?? names.theirs;
  const d = me && rec ? rec.decks[me.deck] ?? null : null;
  const m = me && opp && rec && me.deck !== opp.deck ? rec.pairs[`${me.deck}|${opp.deck}`] ?? null : null;
  const rate = (x: Tally | null) => x && x.games ? x.wins / x.games : null;
  let rank: number | null = null, of = 0;
  let others: Trust['others'] = null;
  if (rec) {
    const rows = Object.entries(rec.decks).filter(([, x]) => x.games >= 30).map(([k, x]) => ({ k, r: x.wins / x.games })).sort((a, b) => b.r - a.r);
    of = rows.length;
    if (me) { const i = rows.findIndex(x => x.k === me.deck); rank = i >= 0 ? i + 1 : null; }
    const rest = rows.filter(x => x.k !== me?.deck);
    if (rest.length) others = { lo: rest[rest.length - 1].r, hi: rest[0].r, decks: rest.length };
  }
  const deck: Trust['deck'] = { name: myName, pool: me?.deck ?? null, wins: d?.wins ?? 0, games: d?.games ?? 0, rate: rate(d), rank, of, ci: d ? wilson(d.wins, d.games) : null };
  const matchup: Trust['matchup'] = me && opp && me.deck === opp.deck ? null
    : { opponent: oppName, pool: opp?.deck ?? null, wins: m?.wins ?? 0, games: m?.games ?? 0, rate: rate(m), ci: m ? wilson(m.wins, m.games) : null };
  let mode: NumberMode = 'percent', reason = '';
  if (!rec) { mode = 'ranks'; reason = 'no self-play telemetry was found, so there is no record of how this net does with the deck to check its win percentages against'; }
  else if (!me) { mode = 'ranks'; reason = `${myName} is not one of the decks this net trains on, so there is no record to check its win percentages against`; }
  else if (!d || d.games < t.minGames) { mode = 'ranks'; reason = `the net has only ${d?.games ?? 0} self-play games with ${myName} in this window, too few to check its win percentages against`; }
  else if (deck.ci![1] < t.ranksBelow) {
    mode = 'ranks';
    reason = `the net wins far less with ${myName} than with the other decks it trains on, so its win percentages for ${myName} say more about how this net plays the deck than about your position`;
  } else if (m && m.games >= t.minGames && matchup!.ci![1] < t.ranksBelowMatchup) {
    mode = 'ranks';
    reason = `the net rarely wins this matchup with ${myName} in its own games, so its win percentages here say more about how this net plays the matchup than about your position`;
  } else reason = `the net's own results with ${myName} are in the range of the other decks it trains on`;
  const chosen: Trust['chosen'] = o.force ? 'forced' : 'auto';
  if (o.force && o.force !== mode) { mode = o.force; reason = `${reason} (the numbers are shown as ${mode === 'ranks' ? 'ranks' : 'win percentages'} because the review was asked for that way)`; }
  return { run: rec?.run ?? null, window: rec ? { from: rec.from, to: rec.to, hours: rec.hours, games: rec.games } : null, deck, matchup, others, mode, reason, chosen };
}

const pct = (x: number) => `${(100 * x).toFixed(0)}%`;
const n = (x: number) => x.toLocaleString('en-US');
const ordinal = (k: number) => `${k}${k % 100 >= 11 && k % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][k % 10] ?? 'th'}`;
const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ');

/** The trust line as text: what the judge's own record is, then what that means for the numbers in this review. */
export function trustText(t: Trust, judge: string): string {
  const L: string[] = [];
  const w = t.window;
  if (!w) L.push(`**How far to trust the judge.** This review is the opinion of the net (${judge}). Its own record with ${t.deck.name} is not known: ${t.reason}.`);
  else {
    const span = `${n(w.games)} self-play games of ${t.run}, ${day(w.from)} to ${day(w.to)} UTC, the last ${w.hours} hours of its games`;
    const d = t.deck, m = t.matchup;
    const deckPart = d.rate !== null
      ? `it won ${pct(d.rate)} of its ${n(d.games)} games with ${d.name} against other decks${d.rank !== null ? ` (${ordinal(d.rank)} of the ${d.of} decks it trains on${t.others ? `; the others run from ${pct(t.others.lo)} to ${pct(t.others.hi)}` : ''})` : ''}`
      : `it has no games with ${d.name}`;
    const pairPart = m ? (m.rate !== null ? `, and ${pct(m.rate)} of ${n(m.games)} with ${d.name} against ${m.opponent}` : `, and it has no games with ${d.name} against ${m.opponent}`) : '';
    L.push(`**How far to trust the judge.** This review is the opinion of the net (${judge}). In its own games (${span}) ${deckPart}${pairPart}.`);
    L.push(t.mode === 'ranks'
      ? `That matters here: ${t.reason}. So this review shows no win percentages. For each decision it says where your move came in the net's ranking of the options, and how large the difference was next to the largest one of this game.`
      : `So ${t.reason}, and the win percentages below can be read as this net's estimate of the game between two players who play the way it does.`);
  }
  return L.join(' ');
}
