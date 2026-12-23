// POSITION SUITE: carry the suite over a change of the rules.
//
//   RIFTFORGE_SCHEMA=2 node --import tsx tools/position-suite/carry.ts --from data/position-suite/suite-v1.json.gz
//        --out data/position-suite/suite-v2.json.gz [--repair] [--drop problems-0.jsonl,...] [--report carried.json]
//        [--date 2026-12-23]
//
// A position is a decision in a recorded game, rebuilt by replaying the game's actions. After an engine change that
// alters the rules, some recorded games no longer replay (an action is refused, or a prompt comes in another place)
// and some replay to another position. verify.ts stops at the first game that does not replay; this tool goes through
// all of them, keeps what still stands and lists what does not:
//   position   kept when its game replays to its ply on this engine and the decision is the same one: the decider, the
//              options in the same order, the fingerprint (positionPrint). The proofs are NOT run here: run verify.ts
//              on the output, then this tool again with --drop <the --out files of verify.ts> to leave out the
//              positions whose proof no longer holds.
//   mirror     kept when mirror.ts still rebuilds it with the seats exchanged, the options still correspond, the
//              observation is still the slot-swapped original, and the decision has as many options as recorded.
// --repair: a rules change can move a choice earlier (the engine audit of 2026-12: the unit a Quick-Draw gear attaches to
// and Abandoned Hall's unit are chosen as the trigger goes on the chain, not when it resolves). The recorded game then
// has the answer, but later. Where a recorded action is refused because the engine is waiting for a choice, the same
// player's next recorded `choose` that is a valid answer here is moved up to this point and the replay goes on (the
// later positions' plies follow). Whether that rebuilt the recorded position is decided by the same test as without
// it: the decider, the options, the fingerprint; and by verify.ts, which proves every claim again on the state the
// replay gives. A position's claim is about that state, not about how the game got there. The output file holds the
// action lists as replayed.
// Ids, the fast marks and every other field stay as they are, so rows scored on the old file can be compared on the
// kept ids. Games are cut to the actions the kept positions need. Nothing is mined or added: refilling the suite
// needs games played under the new rules (gen.ts, mine.ts, twins.ts, build.ts).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { gzipSync } from 'node:zlib';
import { applyAction, validateAction } from '../../src/engine/index.ts';
import type { Action, GameState, PlayerId } from '../../src/engine/types.ts';
import { encodeObservation } from '../../src/ai/encode/index.ts';
import { fstateAt, liveEnv, loadSuite, newGame, positionPrint, readJsonl, type FChoices, type GameRec, type MirrorPosition, type Suite, type SuitePosition } from './lib.ts';
import { mirrorOptions, mirrorReplay, slotSwapEqual } from './mirror.ts';

function arg(n: string, d?: string) { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; }

export interface Dropped { id: string; kind: 'position' | 'mirror'; category?: string; game: string; ply: number; deck: string; why: string }
export interface Carried { suite: Suite; dropped: Dropped[]; /** game id -> recorded answers moved earlier (--repair) */ moved: Record<string, number> }

const short = (e: unknown) => String((e as Error).message ?? e).split('\n')[0].slice(0, 160);

/**
 * The part of `from` that still stands on this engine. `leaveOut`: position ids to drop whatever the replay says, with
 * the reason (the proofs that verify.ts found broken).
 */
export function carry(from: Suite, o: { leaveOut?: Map<string, string>; date?: string; note?: string; repair?: boolean } = {}): Carried {
  const env = liveEnv(from.env);
  const dropped: Dropped[] = [];
  const keepP: SuitePosition[] = [], keepM: MirrorPosition[] = [];
  const posBy = new Map<string, SuitePosition[]>(), mirBy = new Map<string, MirrorPosition[]>();
  for (const p of from.positions) { let a = posBy.get(p.game); if (!a) posBy.set(p.game, a = []); a.push(p); }
  for (const m of from.mirrors ?? []) { let a = mirBy.get(m.game); if (!a) mirBy.set(m.game, a = []); a.push(m); }
  const dropP = (p: SuitePosition, why: string) => dropped.push({ id: p.id, kind: 'position', category: p.category, game: p.game, ply: p.ply, deck: p.deck, why });
  const dropM = (m: MirrorPosition, why: string) => dropped.push({ id: m.id, kind: 'mirror', game: m.game, ply: m.ply, deck: m.deck, why });

  // ---- positions: one replay per game, action by action, until the last ply needed or the first action that fails
  const moved: Record<string, number> = {};
  const acts = new Map<string, Action[]>();            // the action list as replayed (repair moves answers up)
  const newPly = new Map<string, number>();            // position or mirror id -> its ply in that list
  for (const gid of new Set([...posBy.keys(), ...mirBy.keys()])) {
    const rec = from.games[gid];
    const ps = posBy.get(gid) ?? [];
    if (!rec) { for (const p of ps) dropP(p, 'its game is not in the file'); continue; }
    const list = rec.actions.slice(), orig = list.map((_, i) => i);
    // a decision recorded before old action q is, in the replayed list, before the place old action q has now
    const at = (q: number) => (q >= orig.length ? q : orig.indexOf(q));
    const want = [...ps].sort((a, b) => a.ply - b.ply);
    const last = Math.max(0, ...ps.map(p => p.ply), ...(mirBy.get(gid) ?? []).map(m => m.ply));
    let g: GameState | null = null, broke = '';
    try { g = newGame(rec); } catch (e) { broke = `the game cannot be set up: ${short(e)}`; }
    let k = 0;
    for (let ply = 0; ; ply++) {
      while (k < want.length && at(want[k].ply) === ply) {
        const p = want[k++];
        if (!g) { dropP(p, broke); continue; }
        if (o.leaveOut?.has(p.id)) { dropP(p, o.leaveOut.get(p.id)!); continue; }
        let why = '';
        try {
          if (g.pending?.player !== p.actor) why = 'another player decides here';
          else {
            const ch = env.choices(fstateAt(g, p.path), p.actor) as FChoices;
            if (ch.keys.length !== p.keys.length || ch.keys.some((x, i) => x !== p.keys[i])) why = 'the options differ';
            else if (positionPrint(g, p.actor, ch.keys) !== p.print) why = 'the position differs (fingerprint)';
          }
        } catch (e) { why = `the decision cannot be rebuilt: ${short(e)}`; }
        if (why) dropP(p, why); else { keepP.push(p); newPly.set(p.id, ply); }
      }
      if (!g) { for (; k < want.length; k++) dropP(want[k], broke); break; }
      if (ply >= at(last) || ply >= list.length) break;
      for (let tries = 0; g; tries++) {
        const cur: GameState = g;
        let refused = '';
        try {
          const r = applyAction(cur, list[ply]);
          if (r.events[0]?.type === 'rollback') { broke = `action ${orig[ply]} is undone on replay`; g = null; } else g = r.state;
          break;
        } catch (e) { refused = short(e); }
        // --repair: the engine waits for a choice the recorded game made later
        const d = cur.pending;
        let j = -1;
        if (o.repair && tries < 4 && d && /expected a 'choose' action/.test(refused))
          for (let x = ply + 1; x < list.length && x < ply + 60; x++) if (list[x].type === 'choose' && list[x].player === d.player && validateAction(cur, list[x]) === null) { j = x; break; }
        if (j < 0) { broke = `action ${orig[ply]} is refused on replay: ${refused}`; g = null; break; }
        list.splice(ply, 0, ...list.splice(j, 1)); orig.splice(ply, 0, ...orig.splice(j, 1));
        moved[gid] = (moved[gid] ?? 0) + 1;
      }
    }
    // a position the walk did not come to: the answer that was moved up is the action it stood before
    const seenIds = new Set([...keepP, ...dropped.filter(d => d.kind === 'position')].map(x => x.id));
    for (const p of ps) if (!seenIds.has(p.id)) dropP(p, 'its place in the game is gone: the recorded answer it stood before was moved up');
    acts.set(gid, list);
    for (const m of mirBy.get(gid) ?? []) newPly.set(m.id, at(m.ply));
  }

  // ---- mirrors: mirror.ts replays both games; the decisions it reaches before it stops are checked as build.ts does
  for (const [gid, ms] of mirBy) {
    const rec = from.games[gid];
    if (!rec) { for (const m of ms) dropM(m, 'its game is not in the file'); continue; }
    const seen = new Map<number, string>();
    let stopped = '';
    const ply2 = (m: MirrorPosition) => newPly.get(m.id) ?? m.ply;
    try {
      mirrorReplay({ ...rec, actions: acts.get(gid) ?? rec.actions }, [...new Set(ms.map(ply2))].sort((a, b) => a - b), (ply, g, m, toM) => {
        const p = g.pending?.player as PlayerId | undefined;
        if (p === undefined || g.winner !== null) { seen.set(ply, 'no decision here'); return; }
        const ch = env.choices(fstateAt(g, []), p), chM = env.choices(fstateAt(m, []), (1 - p) as PlayerId);
        if (!mirrorOptions(g, m, ch, chM, toM)) seen.set(ply, 'the options do not correspond');
        else if (!slotSwapEqual(encodeObservation(g, p), encodeObservation(m, (1 - p) as PlayerId))) seen.set(ply, 'the observation differs');
        else seen.set(ply, `ok ${p} ${ch.n}`);
      });
    } catch (e) { stopped = `the replay stops: ${short(e)}`; }
    for (const m of ms) {
      const s = seen.get(ply2(m));
      if (s === undefined) dropM(m, stopped || 'not reached');
      else if (!s.startsWith('ok ')) dropM(m, s);
      else if (s !== `ok ${m.actor} ${m.n}`) dropM(m, 'another decision than the one recorded (decider or number of options)');
      else keepM.push(m);
    }
  }

  // ---- the file: the same order, the games cut to what is still needed
  const idsP = new Set(keepP.map(p => p.id)), idsM = new Set(keepM.map(m => m.id));
  const positions = from.positions.filter(p => idsP.has(p.id)).map(p => ({ ...p, ply: newPly.get(p.id) ?? p.ply }));
  const mirrors = (from.mirrors ?? []).filter(m => idsM.has(m.id)).map(m => ({ ...m, ply: newPly.get(m.id) ?? m.ply }));
  const need = new Map<string, number>();
  for (const x of [...positions, ...mirrors]) need.set(x.game, Math.max(need.get(x.game) ?? 0, x.ply));
  const games: Record<string, GameRec> = {};
  for (const gid of Object.keys(from.games)) if (need.has(gid)) games[gid] = { ...from.games[gid], actions: (acts.get(gid) ?? from.games[gid].actions).slice(0, need.get(gid)!) };
  const used = new Set(Object.values(games).flatMap(r => r.decks));
  const suite: Suite = { ...from, created: o.date ?? from.created, note: o.note ?? from.note,
    ...(from.decks ? { decks: Object.fromEntries(Object.entries(from.decks).filter(([n]) => used.has(n))) } : {}),
    games, positions, ...(from.mirrors ? { mirrors } : {}) };
  for (const gid of Object.keys(moved)) if (!games[gid]) delete moved[gid];
  return { suite, dropped, moved };
}

function main() {
  const fromFile = arg('from')!, out = arg('out')!;
  if (!fromFile || !out) { console.error('usage: carry.ts --from <suite> --out <suite> [--drop verify-out.jsonl,...] [--report file.json] [--date YYYY-MM-DD]'); process.exit(2); }
  const from = loadSuite(fromFile);
  const leaveOut = new Map<string, string>();
  for (const f of (arg('drop') ?? '').split(',').filter(Boolean))
    for (const r of readJsonl<{ id: string; ok: boolean; problems: string[] }>(f)) if (!r.ok) leaveOut.set(r.id, `its proof no longer holds: ${r.problems.join('; ').slice(0, 200)}`);
  const date = arg('date', new Date().toISOString().slice(0, 10))!;
  const base = from.note.split(' Carried over ')[0];
  const { suite, dropped, moved } = carry(from, { leaveOut, date, repair: process.argv.includes('--repair') });
  suite.note = `${base} Carried over a change of the rules by tools/position-suite/carry.ts on ${date}: ${suite.positions.length} of ${from.positions.length} positions and ${suite.mirrors?.length ?? 0} of ${from.mirrors?.length ?? 0} mirrors still stand.`;
  mkdirSync(dirname(out), { recursive: true });
  const json = JSON.stringify(suite);
  writeFileSync(out, out.endsWith('.gz') ? gzipSync(json, { level: 9 }) : json);
  const count = <T,>(xs: T[], key: (x: T) => string) => { const c: Record<string, number> = {}; for (const x of xs) c[key(x)] = (c[key(x)] ?? 0) + 1; return c; };
  const reason = (d: Dropped) => d.why.replace(/action \d+/, 'action N').replace(/o\d+/g, 'oN').slice(0, 90);
  const summary = {
    from: fromFile, out, positions: { before: from.positions.length, kept: suite.positions.length }, mirrors: { before: from.mirrors?.length ?? 0, kept: suite.mirrors?.length ?? 0 },
    games: { before: Object.keys(from.games).length, kept: Object.keys(suite.games).length, withMovedAnswers: Object.keys(moved).length, movedAnswers: Object.values(moved).reduce((a, b) => a + b, 0) },
    keptInGamesWithMovedAnswers: { positions: suite.positions.filter(p => moved[p.game]).length, mirrors: (suite.mirrors ?? []).filter(m => moved[m.game]).length },
    byCategory: Object.fromEntries(Object.entries(count(from.positions, p => p.category)).map(([c, n]) => [c, { before: n, kept: suite.positions.filter(p => p.category === c).length }])),
    fast: { before: from.positions.filter(p => p.fast).length, kept: suite.positions.filter(p => p.fast).length, mirrorsBefore: (from.mirrors ?? []).filter(m => m.fast).length, mirrorsKept: (suite.mirrors ?? []).filter(m => m.fast).length },
    byDeck: Object.fromEntries(Object.entries(count(from.positions, p => p.deck)).sort().map(([d, n]) => [d, { before: n, kept: suite.positions.filter(p => p.deck === d).length }])),
    droppedPositionsBy: count(dropped.filter(d => d.kind === 'position'), reason), droppedMirrorsBy: count(dropped.filter(d => d.kind === 'mirror'), reason),
  };
  if (arg('report')) writeFileSync(arg('report')!, JSON.stringify({ ...summary, moved, dropped }, null, 1));
  console.log(JSON.stringify(summary, null, 1));
}

if (process.argv[1]?.endsWith('carry.ts')) main();
