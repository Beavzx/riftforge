// ALIAS AUDIT (docs/ai/schema-v3-spec.md): shared pieces. Positions are decisions of recorded net-played games
// (tools/position-suite/lib.ts GameRec: seed + decks + actions), rebuilt by replay. Nothing here reads a network.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { applyAction } from '../../src/engine/index.ts';
import type { GameState } from '../../src/engine/types.ts';
import { newGame, readJsonl, type GameRec } from '../position-suite/lib.ts';

export function fnv(s: string): number { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; }

/** dev = one game in ten (by id hash): the games the tool was developed on, never counted. */
export const isDev = (rec: GameRec) => fnv(rec.id) % 10 === 0;

export function loadGames(dir: string, split: 'dev' | 'count' | 'all'): GameRec[] {
  const out: GameRec[] = [];
  for (const f of readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort()) for (const r of readJsonl<GameRec>(join(dir, f))) {
    if (split === 'all' || (split === 'dev') === isDev(r)) out.push(r);
  }
  return out;
}

/** Replay one game, calling `at` on every state that waits on a decision and is sampled: (hash(id) + ply) % every === 0.
 *  A game whose replay rolls back or throws stops there (returned as `broken`). */
export function eachDecision(rec: GameRec, every: number, at: (ply: number, g: GameState) => void): { plies: number; broken: string | null } {
  let g = newGame(rec); const h = fnv(rec.id);
  for (let ply = 0; ply <= rec.actions.length; ply++) {
    if (g.pending && g.winner === null && (h + ply) % every === 0) at(ply, g);
    if (ply === rec.actions.length) break;
    try {
      const r = applyAction(g, rec.actions[ply]);
      if (r.events[0]?.type === 'rollback') return { plies: ply, broken: `rollback at ${ply}` };
      g = r.state;
    } catch (e) { return { plies: ply, broken: `throw at ${ply}: ${(e as Error).message.slice(0, 120)}` }; }
  }
  return { plies: rec.actions.length, broken: null };
}

/** A key with object ids, epochs and numbers replaced: "o12#3:foo:1" -> "<o>#<n>:foo:<n>". */
export function normKey(k: string): string {
  return k.replace(/\bo\d+\b/g, '<o>').replace(/\bci\d+\b/g, '<ci>').replace(/\d+/g, '<n>');
}

export function argOf(name: string, dflt?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
}
