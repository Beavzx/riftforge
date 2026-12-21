// SELFPLAY: deck loading and per-game deck/seat selection.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { CardDef, CardId, DeckList, PlayerId } from '../../engine/types.ts';
import { makeRng } from '../../engine/rng.ts';
import { getScript } from '../../cards/registry.ts';
import '../../cards/scripts/index.ts';
import type { DeckConfig } from './config.ts';

export interface NamedDeck { name: string; deck: DeckList }

/** Accepts both data/meta-decks/*.json ({ deck: DeckList, ... }) and a bare DeckList JSON. */
export function loadDeckFile(path: string): NamedDeck {
  const j = JSON.parse(readFileSync(path, 'utf8'));
  const deck: DeckList = j.deck ?? j;
  if (!deck?.legend || !Array.isArray(deck.main)) throw new Error(`${path}: not a deck (needs legend, champion, main, runes, battlefields)`);
  return { name: basename(path).replace(/\.json$/, ''), deck };
}

/** Cards that make a move hidden by the self-play filters matter again (docs/ai/selfplay-action-filters.md). */
export const RUNE_SENSITIVE_CARDS: Record<string, string> = {
  'ogn-110-298': 'Ekko (ready your runes: float first)', 'ven-150-166': 'Acceleration Gate (readies 4 for [3])',
  'sfd-049-221': 'Aphelios (ready 2 runes)', 'unl-080-219': 'Hwei (ready 2 runes)', 'ven-145-166': 'Curator of the Sands (ready 2 runes)',
  'ven-019-166': 'Renekton (4 or fewer runes)', 'ven-016-166': 'Eclipse Dragon (4 or fewer runes)', 'ven-006-166': 'Oasis Raider (fewer runes)',
  'ven-005-166': 'Forsaken Baccai (fewer runes)', 'ven-001-166': 'Baccai Sandspinner (4 or fewer runes)', 'ven-162-166': 'Protective Sands (4 or fewer runes)',
  'sfd-203-221': 'Battle Mistress (when you recycle a rune)',
};

/** Warnings for decks in a self-play pool that contain RUNE_SENSITIVE_CARDS while env.hideRuneActions is on. */
export function filterWarnings(decks: NamedDeck[], env: { hideRuneActions?: boolean }): string[] {
  if (!env.hideRuneActions) return [];
  const out: string[] = [];
  for (const d of decks) {
    const ids = new Set([...d.deck.main, ...(d.deck.battlefields ?? []), d.deck.legend, d.deck.champion].filter(Boolean) as string[]);
    const hits = [...ids].filter(id => RUNE_SENSITIVE_CARDS[id]).map(id => RUNE_SENSITIVE_CARDS[id]);
    if (hits.length) out.push(`deck ${d.name}: ${hits.join(', ')} — env.hideRuneActions hides moves these cards use; see docs/ai/selfplay-action-filters.md`);
  }
  return out;
}

export class DeckPicker {
  private pool: NamedDeck[];
  private me?: NamedDeck;
  private opps: NamedDeck[];
  private cum?: number[];
  constructor(private cfg: DeckConfig) {
    this.pool = cfg.pool.map(loadDeckFile);
    const w = cfg.weights ?? {};
    if (cfg.mode === 'pool' && Object.keys(w).length) {
      const names = new Set(this.pool.map(d => d.name));
      for (const [k, v] of Object.entries(w)) {
        if (!names.has(k)) throw new Error(`decks.weights: ${k} is not in decks.pool`);
        if (!(typeof v === 'number' && Number.isFinite(v) && v > 0)) throw new Error(`decks.weights.${k} must be a positive number`);
      }
      let t = 0; this.cum = this.pool.map(d => (t += w[d.name] ?? 1));
    }
    this.me = cfg.me ? loadDeckFile(cfg.me) : undefined;
    this.opps = (cfg.opponents ?? []).map(loadDeckFile);
    if (cfg.mode === 'matchup' && (!this.me || !this.opps.length)) throw new Error('decks.mode=matchup needs decks.me and decks.opponents');
    if (cfg.mode === 'pool' && this.pool.length < (cfg.allowMirror ? 1 : 2)) throw new Error('decks.pool needs at least 2 decks (or allowMirror)');
  }
  get allDecks(): NamedDeck[] { return [...this.pool, ...(this.me ? [this.me] : []), ...this.opps]; }
  /** [seat0, seat1]; seats are randomised so each deck plays both sides. */
  pick(r: () => number): [NamedDeck, NamedDeck] {
    let a: NamedDeck, b: NamedDeck;
    if (this.cfg.mode === 'matchup') { a = this.me!; b = this.opps[Math.floor(r() * this.opps.length)]; }
    else {
      if (this.cum) { const x = r() * this.cum[this.cum.length - 1]; a = this.pool[Math.max(0, this.cum.findIndex(c => x < c))]; }
      else a = this.pool[Math.floor(r() * this.pool.length)];
      do { b = this.pool[Math.floor(r() * this.pool.length)]; } while (!this.cfg.allowMirror && b === a);
    }
    return r() < 0.5 ? [a, b] : [b, a];
  }
}

/** One eval game's setup: seat decks, engine seed (shuffles, random battlefields) and first player. */
export interface Deal { decks: [NamedDeck, NamedDeck]; seed: number; firstPlayer: PlayerId }

/** Eval deals in pairs ("duplicate" format): games 2j and 2j+1 get the same decks, seed and first player, and the
 *  caller swaps which agent sits in which seat. Each side then plays both halves of the same deal, so matchup and
 *  draw luck cancel out within a pair instead of adding noise to the score. An odd count leaves the last one unpaired. */
export function pairedDeals(picker: DeckPicker, rng: () => number, games: number, baseSeed: number): Deal[] {
  const out: Deal[] = [];
  for (let j = 0; out.length < games; j++) {
    const d: Deal = { decks: picker.pick(rng), seed: baseSeed + j, firstPlayer: (j % 2) as PlayerId };
    out.push(d);
    if (out.length < games) out.push(d);
  }
  return out;
}

/** Deals in one cycle of the eval panel: every unordered pairing of n decks, mirrors included (20 decks: 210). */
export function panelCycle(n: number): number { return n * (n + 1) / 2; }

/**
 * The eval panel's endless deal list (config `eval.panel`, tools/train-eval.ts). Deal number j is fixed by the deck
 * list, `seed` and j alone, so an eval that plays deals [from, from + count) plays the same games however it is
 * sharded, and successive evals take successive slices.
 *   - Cycle c = floor(j / P), P = panelCycle(n), holds every unordered pairing of the n decks exactly once, mirrors
 *     included, in an order shuffled by (seed, c). Any P consecutive deals that start on a cycle boundary are all the
 *     pairings; any P consecutive deals at all miss a pairing only where the two cycles' orders overlap.
 *   - Like every eval deal it is played twice with the agents' seats swapped (the caller's games k and k ^ 1). Within
 *     one deal the net therefore plays both decks, and goes first in exactly one of the two games.
 *   - Which deck sits in seat 0 and which seat goes first are drawn per pairing for each pair of cycles (2m, 2m + 1):
 *     cycle 2m + 1 swaps the decks' seats and keeps the first player. Over the two cycles the net plays each deck of
 *     each pairing once going first and once going second (a mirror: twice each).
 * Engine seeds are baseSeed + j: no two deals share shuffles.
 */
export function panelDeals(decks: NamedDeck[], seed: number, from: number, count: number, baseSeed: number): Deal[] {
  const n = decks.length, P = panelCycle(n);
  if (n < 1) throw new Error('eval.panel needs at least one deck');
  if (!(Number.isInteger(from) && from >= 0 && Number.isInteger(count) && count >= 0)) throw new Error(`panelDeals: bad range ${from} + ${count}`);
  const pairs: [number, number][] = [];
  for (let a = 0; a < n; a++) for (let b = a; b < n; b++) pairs.push([a, b]);
  const orders = new Map<number, number[]>(), draws = new Map<number, { swap: boolean[]; first: PlayerId[] }>();
  const orderOf = (c: number) => {
    let o = orders.get(c);
    if (!o) {
      const r = makeRng((Math.imul(seed | 0, 0x9e3779b1) ^ Math.imul(c + 1, 0x85ebca6b) ^ 0x50414e) >>> 0);
      o = [...Array(P).keys()];
      for (let i = P - 1; i > 0; i--) { const k = Math.floor(r() * (i + 1)); [o[i], o[k]] = [o[k], o[i]]; }
      orders.set(c, o);
    }
    return o;
  };
  const drawOf = (m: number) => {
    let d = draws.get(m);
    if (!d) {
      const r = makeRng((Math.imul(seed | 0, 0xc2b2ae35) ^ Math.imul(m + 1, 0x27d4eb2f) ^ 0x4f5249) >>> 0);
      d = { swap: [], first: [] };
      for (let q = 0; q < P; q++) { d.swap.push(r() < 0.5); d.first.push(r() < 0.5 ? 0 : 1); }
      draws.set(m, d);
    }
    return d;
  };
  const out: Deal[] = [];
  for (let j = from; j < from + count; j++) {
    const c = Math.floor(j / P), q = orderOf(c)[j % P], d = drawOf(Math.floor(c / 2));
    const [a, b] = pairs[q];
    const swap = d.swap[q] !== (c % 2 === 1);
    out.push({ decks: swap ? [decks[b], decks[a]] : [decks[a], decks[b]], seed: baseSeed + j, firstPlayer: d.first[q] });
  }
  return out;
}

/**
 * env.legendPayment: does this decklist start the game with an Add source the auto-payer skips while a rune can pay
 * (payment.ts autoPayPlain: an Add ability with no resource cost is used ahead of runes only when it is exhaust-only,
 * has no other cost and is not on a unit)? Only the legend and the chosen champion are checked: sources present from
 * the start. Mordekaiser's legend Iron Revenant (banish from trash) qualifies. Main-deck cards and tokens (Gold from
 * Pyke, ...) are left out on purpose: they rarely give a real choice (Vex: 1 in 144 payment steps) and every payment
 * step costs engine actions. Seats that fail keep auto-pay. Memoised per DeckList object.
 */
export function deckHasSkippedAddSource(deck: DeckList, db: Record<CardId, CardDef>): boolean {
  const hit = SKIPPED_ADD_MEMO.get(deck);
  if (hit !== undefined) return hit;
  const r = skippedAddSourceNow(deck, db);
  SKIPPED_ADD_MEMO.set(deck, r);
  return r;
}
const SKIPPED_ADD_MEMO = new WeakMap<DeckList, boolean>();
function skippedAddSourceNow(deck: DeckList, db: Record<CardId, CardDef>): boolean {
  for (const id of [deck.legend, deck.champion].filter(Boolean) as CardId[]) {
    for (const ab of getScript(id)?.abilities ?? []) {
      if (ab.kind !== 'activated' || !ab.isAdd || !ab.produces || (ab.section ?? 'rules') !== 'rules') continue;
      if ((ab.cost.energy ?? 0) > 0 || (ab.cost.power ?? []).length > 0) continue;   // not usable while paying
      const free = !!ab.cost.exhaustSelf && !(ab.cost.extra?.length) && db[id]?.type !== 'Unit';
      if (!free) return true;
    }
  }
  return false;
}
