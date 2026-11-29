// BOT-UPGRADE: rebuild a searchable GameState from ONE player's view (getView), never from the real state.
//
// The search AI needs an engine state to simulate on. When it plays on the site it only gets what that seat may see:
// `getView(state, seat)` (hidden objects are opaque aliases with cardId 'hidden', no seed / RNG, no replay unit, an
// empty engine memo) plus public game info — the two decklists (open-decklist convention, the same assumption the
// determinizer always made) and the card definitions of the game. `stateFromView`:
//  1. renames every hidden alias to a canonical id (by zone instance and rank), so two views that differ only in hidden
//     information (which card is in hand, deck order, seed, view key) give byte-identical states;
//  2. deals cards to the hidden objects from each player's unseen pool (decklist minus every visible card they own),
//     category by category (main-deck cards to hand / deck / facedown — Hidden-capable ones to facedown —, runes to the
//     rune deck, battlefields / extra legends to set-aside), with the caller's RNG;
//  3. gives the state a fresh RNG from the same RNG (future shuffles and random effects are not foreseen).
// The result is a plausible world consistent with everything the seat can see; SearchAI then determinizes it again per
// search as usual. It has no replay unit (`ex.unit`), so in-step answers can't be applied to it directly — see
// ViewAI (src/ai/view-ai.ts), which rebuilds the unit from its own quiet decision and its own answers.
import type { CardDef, CardId, DeckList, GameObject, GameState, ObjId, PlayerId, PlayerView } from '../engine/types.ts';
import { seedToState } from '../engine/rng.ts';

/** Public game information the AI may use besides its view. */
export interface PublicInfo {
  /** decklists by seat (open decklists) */
  decks: DeckList[];
  /** card definitions of the game (both decklists, tokens, battlefields) */
  cards: Record<CardId, CardDef>;
}

const ALIAS = /"(h[0-9a-f]{14})"/g;
const isHiddenCard = (o: GameObject) => o.cardId === 'hidden';

function shuffle<T>(xs: T[], r: () => number): T[] {
  const a = xs.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/** The view's state with hidden aliases renamed canonically (no randomness: identical for views equal up to hidden info). */
export function canonicalViewState(view: PlayerView): GameState {
  const objs = view.state.objects;
  const groups = new Map<string, string[]>();
  for (const id in objs) {
    const o = objs[id];
    if (!isHiddenCard(o)) continue;
    const k = `${o.zone}|${o.owner}|${o.controller}|${o.battlefieldIndex ?? ''}`;
    const g = groups.get(k); if (g) g.push(id); else groups.set(k, [id]);
  }
  const map = new Map<string, string>();
  let n = 0;
  for (const k of [...groups.keys()].sort()) for (const al of groups.get(k)!.sort()) map.set(al, 'h' + (n++).toString(16).padStart(14, '0'));
  const json = JSON.stringify(view.state).replace(ALIAS, (m, al: string) => (map.has(al) ? `"${map.get(al)}"` : m));
  const s = JSON.parse(json) as GameState;
  // objects: visible ones in view order, then hidden ones in canonical order (the view lists them in alias order)
  const out: Record<ObjId, GameObject> = {};
  const hidden: GameObject[] = [];
  for (const id in s.objects) { const o = s.objects[id]; if (isHiddenCard(o)) hidden.push(o); else out[id] = o; }
  hidden.sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const o of hidden) out[o.id] = o;
  s.objects = out;
  // zone arrays: hidden members in canonical order (they carry no position information in the view)
  const fix = (arr: ObjId[]) => { const vis = arr.filter(id => !isHiddenCard(out[id] ?? ({} as GameObject))); const hid = arr.filter(id => out[id] && isHiddenCard(out[id])).sort(); return [...vis, ...hid]; };
  for (const p of s.players) { p.hand = fix(p.hand); p.mainDeck = fix(p.mainDeck); p.runeDeck = fix(p.runeDeck); p.trash = fix(p.trash); p.banishment = fix(p.banishment); p.base = fix(p.base); p.runesInPlay = fix(p.runesInPlay); p.championZone = fix(p.championZone); }
  if (s.ex.setAsideBattlefields) s.ex.setAsideBattlefields = s.ex.setAsideBattlefields.map(fix);
  if (s.ex.extraLegends) s.ex.extraLegends = (s.ex.extraLegends as ObjId[][]).map(fix);
  return s;
}

/** A complete, engine-runnable state consistent with `view` (see the header). Deterministic for a given `r`. */
export function stateFromView(view: PlayerView, info: PublicInfo, r: () => number): GameState {
  const s = canonicalViewState(view);
  // LOOK-FIX: getView strips ex.looks, but the deck cards the viewer is looking at stay visible in the view. Visible,
  // unrevealed main-deck cards can only be the viewer's own open look: reopen it, so hiddenIdsFor (and the encoder, and
  // determinize) treat them as known exactly as on the real state.
  {
    const rev = new Set(s.ex.revealed ?? []);
    const byOwner = new Map<number, GameObject[]>();
    for (const pl of s.players) for (const id of pl.mainDeck) {
      const o = s.objects[id];
      if (o && !isHiddenCard(o) && !rev.has(id)) { const a = byOwner.get(o.owner) ?? []; a.push(o); byOwner.set(o.owner, a); }
    }
    if (byOwner.size) {
      s.ex.looks = [...byOwner].map(([owner, os], i) => ({ n: i + 1, player: view.you, owner: owner as PlayerId, reveal: false, source: null,
        objs: os.map(o => o.id), epochs: os.map(o => o.epoch ?? 0), cardIds: os.map(o => o.cardId) }));
      s.ex.lookSeq = s.ex.looks.length;
    }
  }
  s.cards = { ...info.cards, ...s.cards };
  for (const id in s.objects) delete s.objects[id].derived;   // UI-only (post-layer copies); the engine recomputes
  const typeOf = (cid: CardId) => s.cards[cid]?.type;
  const hideable = (cid: CardId) => !!s.cards[cid]?.keywords?.some(k => k.startsWith('Hidden'));
  for (let pid = 0; pid < s.players.length; pid++) {
    const deck = info.decks[pid];
    const hidden = Object.values(s.objects).filter(o => isHiddenCard(o) && o.owner === pid);
    if (!hidden.length) continue;
    // unseen pool = the decklist minus every visible card this player owns (tokens aren't in the list)
    const pool = new Map<CardId, number>();
    const add = (c: CardId | undefined) => { if (c) pool.set(c, (pool.get(c) ?? 0) + 1); };
    if (deck) { add(deck.legend); add(deck.champion); deck.main.forEach(add); deck.runes.forEach(add); deck.battlefields.forEach(add); (deck.extraLegends ?? []).forEach(add); }
    for (const o of Object.values(s.objects)) {
      if (o.owner !== pid || isHiddenCard(o) || o.isToken) continue;
      const k = pool.get(o.cardId); if (k) pool.set(o.cardId, k - 1);
    }
    const unseen: CardId[] = [];
    for (const [c, k] of [...pool].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) for (let i = 0; i < k; i++) unseen.push(c);
    const cat = (c: CardId) => { const t = typeOf(c); return t === 'Rune' ? 'rune' : t === 'Battlefield' || t === 'Legend' ? 'side' : 'main'; };
    const zcat = (o: GameObject) => o.zone === 'runeDeck' ? 'rune' : o.zone === 'setAside' ? 'side' : 'main';
    const fallback = { main: deck?.main ?? [], rune: deck?.runes ?? [], side: [...(deck?.battlefields ?? []), ...(deck?.extraLegends ?? [])] } as Record<string, CardId[]>;
    for (const k of ['main', 'rune', 'side'] as const) {
      const objs = hidden.filter(o => zcat(o) === k);
      if (!objs.length) continue;
      const cids = shuffle(unseen.filter(c => cat(c) === k), r);
      // facedown objects first, each with a Hidden-capable card when the pool has one
      const fd = objs.filter(o => o.zone === 'facedown'), rest = objs.filter(o => o.zone !== 'facedown');
      const take = (pred: (c: CardId) => boolean): CardId | undefined => { const j = cids.findIndex(pred); return j >= 0 ? cids.splice(j, 1)[0] : undefined; };
      const any = () => { const fb = fallback[k].length ? fallback[k] : (deck?.main ?? []); return fb.length ? fb[Math.floor(r() * fb.length)] : undefined; };
      for (const o of fd) o.cardId = take(hideable) ?? take(() => true) ?? any() ?? o.cardId;
      for (const o of rest) o.cardId = cids.shift() ?? any() ?? o.cardId;
    }
  }
  // anything still unknown (no decklist given): a card the state knows of the same owner, so the engine never sees 'hidden'
  // (or a decklist that doesn't match the game: a card without a definition)
  for (const o of Object.values(s.objects)) if (isHiddenCard(o) || !s.cards[o.cardId]) {
    const known = Object.values(s.objects).find(x => x.owner === o.owner && !isHiddenCard(x) && !!s.cards[x.cardId] && typeOf(x.cardId) !== 'Legend' && typeOf(x.cardId) !== 'Battlefield');
    o.cardId = known?.cardId ?? Object.keys(s.cards)[0];
  }
  s.rng = seedToState(Math.floor(r() * 2 ** 31));
  s.ex.unit = null;
  s.ex.lastEvents = [];
  return s;
}
