// Golden determinisations of the shipped determiniser (src/ai/determinize.ts), recorded from main d0e1b38 before
// search.hidDeal existed. hid-deal.test.ts checks that determinize with hidDeal off (absent, or λ 0) still deals exactly
// these worlds with the same rng draws.
// Regenerate (only after an intended determiniser change): UPDATE_GOLDEN=1 npx tsx --test tests/ai/selfplay/hid-deal.test.ts
import { createHash } from 'node:crypto';
import { applyAction, createGame, getLegalActions } from '../../../src/engine/index.ts';
import { startKnownTracking } from '../../../src/engine/known.ts';
import type { GameState, PlayerId } from '../../../src/engine/types.ts';
import { determinize, type DeterminizeOptions } from '../../../src/ai/determinize.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { cardDb, loadMetaDecks } from '../../../tools/sim-lib.ts';

/** Random play (hiding whenever it can, the seen-card record on) over the meta decks: states every few steps. */
export function detPositions(seeds = [3, 8, 13], every = 9, perSeed = 6): GameState[] {
  const decks = loadMetaDecks();
  const out: GameState[] = [];
  for (const seed of seeds) {
    const rng = makeRng(seed * 101 + 5);
    let g = createGame({ seed, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: (seed % 2) as 0 | 1, enforceBanlist: false,
      players: [{ name: 'A', deck: decks[seed % decks.length].deck }, { name: 'B', deck: decks[(seed * 7 + 3) % decks.length].deck }] });
    startKnownTracking(g);
    let n = 0;
    for (let step = 0; step < 1500 && g.winner === null && g.pending && n < perSeed; step++) {
      const legal = getLegalActions(g, g.pending.player).filter(a => a.type !== 'concede' && a.type !== 'cancel');
      if (!legal.length) break;
      if (step % every === 0 && g.pending.kind !== 'mulligan') { out.push(g); n++; }
      const hide = legal.filter(a => a.type === 'hide');
      const nonPass = legal.filter(a => a.type !== 'pass' && a.type !== 'endTurn');
      const pool = hide.length && rng() < 0.5 ? hide : nonPass.length && rng() < 0.7 ? nonPass : legal;
      try { g = applyAction(g, pool[Math.floor(rng() * pool.length)]).state; } catch { break; }
    }
  }
  return out;
}

/** One world as a hash: every object's card, the rng state, the seen-card record and the replay base's cards. */
export function worldHash(w: GameState): string {
  const ids = Object.keys(w.objects).sort();
  const base = w.ex.unit?.base;
  const s = JSON.stringify([ids.map(id => w.objects[id].cardId), w.rng, w.ex.known ?? null,
    base ? Object.keys(base.objects).sort().map(id => base.objects[id].cardId) : null, base?.ex.known ?? null]);
  return createHash('sha256').update(s).digest('hex').slice(0, 16);
}

export interface DetRow { case: string; hash: string; after: number }

/** Worlds of each position for both players, with and without opts.known; `extra` is merged into the options. `after`
 *  is the rng's next draw after the deal (the same draws were used). */
export function detRows(extra: (g: GameState, p: PlayerId) => DeterminizeOptions = () => ({})): DetRow[] {
  const rows: DetRow[] = [];
  const positions = detPositions();
  positions.forEach((g, i) => {
    for (const p of [0, 1] as PlayerId[]) for (const known of [false, true]) for (const seed of [1, 2]) {
      const r = makeRng(1000 * i + 10 * p + seed);
      const w = determinize(g, p, r, { ...(known ? { known: true } : {}), ...extra(g, p) });
      rows.push({ case: `pos${i}/p${p}/${known ? 'known' : 'plain'}/s${seed}`, hash: worldHash(w), after: Math.round(r() * 1e9) });
    }
  });
  return rows;
}
