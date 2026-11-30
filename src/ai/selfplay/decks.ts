// SELFPLAY: deck loading and per-game deck/seat selection.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { CardDef, CardId, DeckList, PlayerId } from '../../engine/types.ts';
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
  constructor(private cfg: DeckConfig) {
    this.pool = cfg.pool.map(loadDeckFile);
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
      a = this.pool[Math.floor(r() * this.pool.length)];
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

/**
 * env.legendPayment: can this decklist ever give its player an Add source the auto-payer skips while a rune can pay
 * (payment.ts autoPayPlain: an Add ability with no resource cost is used ahead of runes only when it is exhaust-only,
 * has no other cost and is not on a unit)? Mordekaiser's legend Iron Revenant (banish from trash) and Gold tokens (kill
 * this) qualify. A static check over the player's own decklist: legend, champion, main deck, and the tokens their
 * text creates ("... Gold gear token ..."), also from the deck's own battlefields. Only seats that pass get a payment
 * step; for the others it would be a forced auto every time. Not covered: a source the opponent's cards give you (none
 * in the current pool). Memoised per DeckList object.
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
  const ids = new Set<CardId>([deck.legend, deck.champion, ...deck.main].filter(Boolean) as CardId[]);
  // token makers: the deck's cards and its own battlefields (a battlefield's text can create tokens too)
  const makers = [...ids, ...(deck.battlefields ?? [])];
  const tokens = Object.values(db).filter(c => c.supertypes?.includes('Token') && c.type !== 'Battlefield');
  for (const id of makers) {
    const text = db[id]?.text ?? '';
    for (const t of tokens) if (new RegExp(`\\b${t.name.replace(/[^A-Za-z ]/g, '')}\\b[^.]*\\btoken`, 'i').test(text)) ids.add(t.id);
  }
  for (const id of ids) {
    for (const ab of getScript(id)?.abilities ?? []) {
      if (ab.kind !== 'activated' || !ab.isAdd || !ab.produces || (ab.section ?? 'rules') !== 'rules') continue;
      if ((ab.cost.energy ?? 0) > 0 || (ab.cost.power ?? []).length > 0) continue;   // not usable while paying
      const free = !!ab.cost.exhaustSelf && !(ab.cost.extra?.length) && db[id]?.type !== 'Unit';
      if (!free) return true;
    }
  }
  return false;
}
