// POSITION SUITE: strictly dominated answers ("the same position, with less Energy").
//
//   node --import tsx tools/position-suite/twins.ts --games a.jsonl[,b.jsonl] --out twins.jsonl [--shard k/n]
//
// At a decision inside a play (an engine in-step decision), every answer is played in the engine and the positions
// they leave are compared. Answer A is strictly dominated by answer B when
//   1. both end at a settled state of a game that goes on: no play in progress, the chain empty, no trigger waiting.
//      An answer that leaves an item on the chain is played on while nobody has a choice (solve.ts playForced: the
//      decider can only pass, and so can the other player whatever they hold); if somebody has a choice before the
//      state settles, the answer is not compared. An answer after which the game is over is not compared either: in a
//      finished game nothing is left to be richer for (Targon's Peak's end-of-turn ready just before the opponent's
//      winning hold was such a case: readying fewer runes there is no mistake);
//   2. neither step touched anything hidden: the random-number state did not move; both main decks, both rune decks,
//      the other player's hand and the facedown cards are the same lists as before; nothing was revealed; the seen-card
//      record is unchanged. So the comparison is the same in every world the decider considers possible;
//   3. the two states are equal as data, apart from: the Energy in the decider's pool, which of its runes in play are
//      exhausted, its Energy-spent counter for the turn, and the engine's bookkeeping (the log, the last action's
//      events, the action counter, the event-batch counter, which matters only to events still stored, and none are:
//      point 1);
//   4. B has at least as much pool Energy and its exhausted runes are a subset of A's, and one of the two is strict.
// Then A's position is B's with Energy taken away that B's side is free not to use: whatever A's side can do from there,
// B's side can do too. Nothing in the card pool rewards having less Energy or more exhausted runes (the audit in
// docs/ai/selfplay-action-filters.md section 8, on the poorer-twin filter's branch); Power is never part of the
// difference (a recycled rune changes the rune count, which cards read). This is the same relation as that filter's;
// the code here is separate on purpose: a test must not share code with the thing it tests.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { GameState, ObjId, PlayerId } from '../../src/engine/types.ts';
import { RollbackError } from '../../src/ai/selfplay/env.ts';
import type { FactoredEnv, FState } from '../../src/ai/selfplay/factored-env.ts';
import { canon, fstateAt, liveEnv, readJsonl, replayMany, sha, type FChoices, type GameRec, type PickRec } from './lib.ts';
import { fullEnv, solveCtx } from './mine.ts';
import { playForced } from './solve.ts';

function arg(n: string, d?: string) { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; }

export interface TwinResult {
  actor: PlayerId; n: number; keys: string[]; labels: string[];
  /** options that a twin strictly dominates, and for each the option that does and what it has less of */
  dominated: number[];
  by: Record<number, { better: number; energy: number; runes: number }>;
  /** why an option was not compared (not settled, touched hidden cards, rolled back) */
  skipped: Record<number, string>;
  /** options whose state settled only after forced steps (an item left the chain with nobody able to act): how many */
  forced?: Record<number, number>;
}

export const settled = (g: GameState): boolean => g.winner !== null || (!g.ex.unit && g.chain.length === 0 && (g.triggerQueue?.length ?? 0) === 0 && !!g.pending && !g.pending.inStep);

/** Did the step from g0 to g2 leave everything hidden exactly where it was? */
function touchedHidden(g0: GameState, g2: GameState, me: PlayerId): boolean {
  if (g0.rng !== g2.rng) return true;
  const same = (a: ObjId[], b: ObjId[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  for (const p of g0.players) {
    const q = g2.players[p.id];
    if (!same(p.mainDeck, q.mainDeck) || !same(p.runeDeck, q.runeDeck)) return true;
    if (p.id !== me && !same(p.hand, q.hand)) return true;
  }
  const fd = (g: GameState) => Object.values(g.objects).filter(o => o.zone === 'facedown').map(o => `${o.id}:${o.controller}:${o.battlefieldIndex}`).sort().join(',');
  if (fd(g0) !== fd(g2)) return true;
  if (canon(g0.ex.revealed) !== canon(g2.ex.revealed)) return true;
  if (canon(g0.ex.known ?? null) !== canon(g2.ex.known ?? null)) return true;
  return false;
}

/** The state as data without the parts a twin may differ in (point 3), and those parts. */
export function split(g: GameState, me: PlayerId): { rest: string; energy: number; exhausted: Set<ObjId> } {
  const pl = g.players[me];
  const runes = new Set(pl.runesInPlay);
  const exhausted = new Set(pl.runesInPlay.filter(id => g.objects[id].exhausted));
  const { cards: _c, log: _l, actionCount: _ac, ex, objects, players, ...top } = g;
  const { unit: _u, lastEvents: _e, memo, counts, ...exRest } = ex;
  const { __batch: _b, __batchType: _bt, ...memoRest } = (memo ?? {}) as Record<string, unknown>;
  const { [`energySpent:${me}`]: _es, ...countsAll } = counts ?? {};
  // a counter that was never touched and one that stands at 0 are the same count
  const countsRest: Record<string, number> = {};
  for (const k in countsAll) if (countsAll[k] !== 0) countsRest[k] = countsAll[k];
  const objs: Record<string, unknown> = {};
  for (const id in objects) objs[id] = runes.has(id) ? { ...objects[id], exhausted: false } : objects[id];
  const pls = players.map(p => (p.id === me ? { ...p, pool: { ...p.pool, energy: 0 } } : p));
  const exOut = { ...exRest, memo: memoRest, counts: countsRest } as Record<string, unknown>;
  delete exOut.unitEvents;
  return { rest: sha(canon({ ...top, ex: exOut, objects: objs, players: pls }), 32), energy: pl.pool.energy, exhausted };
}

/** The answers of one decision that a twin strictly dominates. */
export function twins(g: GameState, path: string[], env: FactoredEnv, envFull: FactoredEnv = fullEnv()): TwinResult {
  const s0 = fstateAt(g, path);
  const me = g.pending!.player;
  const ch = env.choices(s0, me) as FChoices;
  const out: TwinResult = { actor: me, n: ch.n, keys: ch.keys, labels: ch.map.map(k => ch.node.choice.options[k].label), dominated: [], by: {}, skipped: {} };
  const parts: (ReturnType<typeof split> | null)[] = [];
  for (let i = 0; i < ch.n; i++) {
    let k: FState;
    try { k = env.step(s0, i, ch); } catch (e) { if (!(e instanceof RollbackError)) throw e; parts.push(null); out.skipped[i] = 'rolled back'; continue; }
    if (k.g === g) { parts.push(null); out.skipped[i] = 'a further sub-choice'; continue; }
    if (!settled(k.g)) {
      // an item on the chain: play on while nobody has a choice
      const f = k.g.ex.unit ? null : playForced(solveCtx(g, me, env, envFull, true, 64), k, settled);
      if (!f) { parts.push(null); out.skipped[i] = 'not settled'; continue; }
      k = f.s; (out.forced ??= {})[i] = f.steps;
    }
    if (k.g.winner !== null) { parts.push(null); out.skipped[i] = 'the game is over'; continue; }
    if (touchedHidden(g, k.g, me)) { parts.push(null); out.skipped[i] = 'touched hidden cards'; continue; }
    parts.push(split(k.g, me));
  }
  for (let a = 0; a < ch.n; a++) {
    const A = parts[a]; if (!A) continue;
    for (let b = 0; b < ch.n; b++) {
      const B = parts[b]; if (b === a || !B || B.rest !== A.rest) continue;
      if (B.energy < A.energy) continue;
      let subset = true;
      for (const r of B.exhausted) if (!A.exhausted.has(r)) { subset = false; break; }
      if (!subset) continue;
      const dE = B.energy - A.energy, dR = A.exhausted.size - B.exhausted.size;
      if (dE === 0 && dR === 0) continue;   // the same position: neither is poorer
      const cur = out.by[a];
      if (!cur || dE + dR > cur.energy + cur.runes) out.by[a] = { better: b, energy: dE, runes: dR };
    }
    if (out.by[a]) out.dominated.push(a);
  }
  return out;
}

async function main() {
  const files = (arg('games') ?? '').split(',').filter(Boolean);
  const out = arg('out'); if (!files.length || !out) throw new Error('--games and --out required');
  const [sk, sn] = (arg('shard', '0/1')!).split('/').map(Number);
  const maxOptions = Number(arg('max-options', '20'));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, '');
  const env = liveEnv(), envFull = fullEnv();
  const recs = files.flatMap(f => readJsonl<GameRec>(f)).filter(r => r.result?.status !== 'error');
  let nGames = 0, nDec = 0, nHit = 0;
  const t0 = performance.now();
  for (let gi = 0; gi < recs.length; gi++) {
    if (gi % sn !== sk) continue;
    const rec = recs[gi];
    const picks = (rec.picks ?? []).filter(p => !p.dead && p.n >= 2 && p.n <= maxOptions);
    const byPly = new Map<number, PickRec[]>();
    for (const p of picks) { let a = byPly.get(p.ply); if (!a) byPly.set(p.ply, a = []); a.push(p); }
    nGames++;
    try {
      replayMany(rec, [...byPly.keys()].sort((a, b) => a - b), (ply, g) => {
        if (!g.pending?.inStep || g.winner !== null) return;
        for (const p of byPly.get(ply)!) {
          nDec++;
          let t: TwinResult;
          try { t = twins(g, p.path, env, envFull); } catch (e) { console.error(`[twins] ${rec.id} ply ${ply}: ${(e as Error).message.split('\n')[0]}`); continue; }
          if (!t.dominated.length || t.n !== p.n) continue;
          nHit++;
          appendFileSync(out, JSON.stringify({ game: rec.id, ply, path: p.path, turn: g.turn, active: g.activePlayer, decks: rec.decks, kind: g.pending!.kind, prompt: g.pending!.prompt,
            source: g.pending!.source ? g.cards[g.objects[g.pending!.source]?.cardId]?.name : undefined, points: g.players.map(x => x.points), played: p.key, ...t }) + '\n');
        }
      });
    } catch (e) { console.error(`[twins] ${rec.id}: ${(e as Error).message.split('\n')[0]}`); }
    if (nGames % 20 === 0) console.log(`[twins ${sk}/${sn}] ${nGames} games, ${nDec} in-step decisions, ${nHit} with a dominated answer, ${((performance.now() - t0) / 1000).toFixed(0)}s`);
  }
  console.log(`[twins ${sk}/${sn}] done: ${nGames} games, ${nDec} in-step decisions, ${nHit} with a dominated answer, ${((performance.now() - t0) / 1000).toFixed(0)}s`);
}

const isMain = process.argv[1]?.endsWith('twins.ts');
if (isMain) main().catch(e => { console.error(`[twins] fatal: ${(e as Error).stack ?? e}`); process.exit(2); });
