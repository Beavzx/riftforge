// SEALED (user 2026-11-28): "make an option to play sealed riftbound … you both open 6 packs of Radiance boosters and make a
// deck from what you get; allow those decks to be saved to play in the future or just rematch with the decks just made".
// Packs follow the official Radiance distribution (playriftbound.com, "The Radiance Overview"): 7 Commons, 3 Uncommons, 1 foil
// (Common/Uncommon/Rare/Epic), 1 Rare or Epic, 1 Rare-or-better slot, 1 Token/Rune slot — 14 cards. Deck rules (TR 602.4.a):
// 25+ main deck, up to three domains (a Legend covers two), Legend and Chosen Champion optional (one extra card if either is
// missing), no copy limits, battlefields from the pool or blanks, 12 basic runes of your domains (supplied, any number; the player sets the split).
import type { CardId, DeckList } from '../engine/types';
import { h, clear, uid, store } from './dom';
import { type CardDb, type CardRec, renderCard, DOMAIN_COLORS } from './cards';
import { type SavedDeck, loadDecks, saveDecks } from './decks';
import { validateDeck } from './engine';
import { toast, showPreview, hidePreview, modal } from './overlay';

export const SEALED_SET = 'rad';
export const SEALED_SET_NAME = 'Radiance';
/** Booster sets for sealed (user 2026-11-29: "add in all the other booster packs for sealed so we can choose what set to play").
 *  Every set's booster has the same layout: 7 Commons, 3 Uncommons, 2 foil Rares or better, 1 foil of any rarity, 1 token/rune
 *  slot (UVS sell sheets / retailer listings for Origins, Spiritforged, Unleashed, Vendetta; Radiance overview). Proving Grounds
 *  was a boxed starter, not boosters. */
export const SEALED_SETS: { id: string; name: string }[] = [
  { id: 'ogn', name: 'Origins' }, { id: 'sfd', name: 'Spiritforged' }, { id: 'unl', name: 'Unleashed' }, { id: 'ven', name: 'Vendetta' }, { id: 'rad', name: 'Radiance' },
];
export const setName = (id: string | undefined) => SEALED_SETS.find(x => x.id === id)?.name ?? SEALED_SET_NAME;
const SET_KEY = 'riftforge.sealedSet';
/** The set the player last chose for sealed (Radiance by default). */
export function sealedSet(): string { const v = store.get<string>(SET_KEY, SEALED_SET); return SEALED_SETS.some(x => x.id === v) ? v : SEALED_SET; }
export function setSealedSet(id: string): void { if (SEALED_SETS.some(x => x.id === id)) store.set(SET_KEY, id); }
/** A set picker for sealed (shared by the home screen and the lobby). */
export function sealedSetSelect(db: CardDb, onChange?: (id: string) => void, testid = 'sealed-set'): HTMLSelectElement {
  const cur = sealedSet();
  const sel = h('select', { 'data-testid': testid, 'aria-label': 'Booster set' },
    SEALED_SETS.filter(x => db.list.some(c => c.set === x.id)).map(x => h('option', { value: x.id, selected: x.id === cur }, x.name))) as HTMLSelectElement;
  sel.addEventListener('change', () => { setSealedSet(sel.value); onChange?.(sel.value); });
  return sel;
}
export const BLANK_BF = 'sealed-blank-bf';
export const PACKS = 6;
const DOMAINS = ['Fury', 'Calm', 'Mind', 'Body', 'Chaos', 'Order'] as const;
const RUNE_OF: Record<string, CardId> = { Fury: 'rad-r01', Calm: 'rad-r02', Mind: 'rad-r03', Body: 'rad-r04', Chaos: 'rad-r05', Order: 'rad-r06' };

export interface SealedPool { id: string; set: string; seed: number; packs: CardId[][]; at: number }
export interface SealedDeck extends SavedDeck { sealedPool?: SealedPool }

function rng(seed: number) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), s | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

/** Open `n` booster packs of the set (seeded, so a pool can be re-created and checked). */
export function openPacks(db: CardDb, seed: number, n = PACKS, set = SEALED_SET): CardId[][] {
  const r = rng(seed);
  const isToken = (c: CardRec) => c.supertypes.includes('Token') || c.type === 'Token';
  const inSet = db.list.filter(c => c.set === set && !isToken(c));
  const by = (rar: string) => inSet.filter(c => c.rarity === rar && c.type !== 'Rune');
  const C = by('Common'), U = by('Uncommon'), R = by('Rare'), E = by('Epic');
  // token/rune slot: the set's runes, else its tokens, else the basic runes (it never adds a playable card)
  const setRunes = inSet.filter(c => c.type === 'Rune'), setTokens = db.list.filter(c => c.set === set && isToken(c));
  const runes = setRunes.length ? setRunes : setTokens.length ? setTokens : db.list.filter(c => c.type === 'Rune');
  const pick = (a: CardRec[], avoid: Set<string>) => { for (let i = 0; i < 20; i++) { const c = a[Math.floor(r() * a.length)]; if (!avoid.has(c.id)) { avoid.add(c.id); return c.id; } } return a[Math.floor(r() * a.length)].id; };
  const packs: CardId[][] = [];
  for (let p = 0; p < n; p++) {
    const seen = new Set<string>(); const pack: CardId[] = [];
    for (let i = 0; i < 7; i++) pack.push(pick(C, seen));
    for (let i = 0; i < 3; i++) pack.push(pick(U, seen));
    // Epics replace a card in a rare slot; about 6 Epics per 24-pack box (Riot, "Collectability in Riftbound: Origins"),
    // so ~0.25 per pack: 2% from the foil slot, 12% from each Rare-or-better slot
    const f = r(); pack.push(pick(f < 0.6 ? C : f < 0.88 ? U : f < 0.98 ? R : E, seen));     // foil of any rarity
    pack.push(pick(r() < 0.88 ? R : E, seen));                                               // Rare or better
    pack.push(pick(r() < 0.88 ? R : E, seen));                                               // Rare or better
    pack.push(runes[Math.floor(r() * runes.length)].id);                                     // Token / Rune slot
    packs.push(pack);
  }
  return packs;
}
export function newPool(db: CardDb, set = sealedSet()): SealedPool { const seed = Math.floor(Math.random() * 2 ** 31); return { id: uid(), set, seed, packs: openPacks(db, seed, PACKS, set), at: Date.now() }; }
export const poolCards = (p: SealedPool) => p.packs.flat();

const count = (ids: CardId[]) => { const m = new Map<CardId, number>(); for (const id of ids) m.set(id, (m.get(id) ?? 0) + 1); return m; };

/** Pool-membership check (the engine checks the sealed deck rules). */
export function poolProblems(deck: DeckList, pool: SealedPool): string[] {
  const have = count(poolCards(pool)), use = count([...(deck.legend ? [deck.legend] : []), ...(deck.champion ? [deck.champion] : []), ...deck.main, ...deck.battlefields.filter(b => b !== BLANK_BF)]);
  const out: string[] = [];
  for (const [id, n] of use) if ((have.get(id) ?? 0) < n) out.push(`${id}: using ${n}, opened ${have.get(id) ?? 0}`);
  return out;
}

export function isSealed(d: SavedDeck | undefined): d is SealedDeck { return !!d && d.deck.format === 'sealed'; }

/** Default deck from a pool: the two deepest domains, the best legend/champion there, 25+ cards by curve. */
export function autoBuild(db: CardDb, pool: SealedPool): DeckList {
  const ids = poolCards(pool); const cards = ids.map(id => db.byId[id]).filter(Boolean);
  const score = new Map<string, number>();
  for (const c of cards) if (['Unit', 'Spell', 'Gear'].includes(c.type) && !c.supertypes.includes('Token')) for (const d of c.domains) if (d !== 'Colorless') score.set(d, (score.get(d) ?? 0) + (c.rarity === 'Epic' ? 3 : c.rarity === 'Rare' ? 2 : 1));
  const top = [...score].sort((a, b) => b[1] - a[1]).map(x => x[0]);
  let doms = top.slice(0, 2);
  const legend = cards.find(c => c.type === 'Legend' && c.domains.every(d => doms.includes(d))) ?? cards.find(c => c.type === 'Legend' && c.domains.some(d => doms.includes(d)));
  if (legend) doms = [...new Set([...legend.domains, ...doms])].slice(0, 3);
  const fits = (c: CardRec) => c.domains.every(d => d === 'Colorless' || doms.includes(d));
  const champ = cards.filter(c => c.type === 'Unit' && c.supertypes.includes('Champion') && fits(c)).sort((a, b) => (b.rarity === 'Epic' ? 1 : 0) - (a.rarity === 'Epic' ? 1 : 0))[0];
  const main: CardId[] = [];
  const left = count(ids); if (champ) left.set(champ.id, (left.get(champ.id) ?? 1) - 1);
  const playable = cards.filter(c => ['Unit', 'Spell', 'Gear'].includes(c.type) && !c.supertypes.includes('Token') && fits(c) && c.id !== champ?.id);
  const seen = new Set<CardId>();
  for (const c of playable.sort((a, b) => (a.energy ?? 0) - (b.energy ?? 0))) { if (seen.has(c.id)) continue; seen.add(c.id); for (let i = 0; i < (left.get(c.id) ?? 0); i++) main.push(c.id); }
  const bfs = cards.filter(c => c.type === 'Battlefield').map(c => c.id).slice(0, 3);
  while (bfs.length < 3) bfs.push(BLANK_BF);
  return { legend: legend?.id ?? '', champion: champ?.id ?? '', main, runes: runesFor(doms), battlefields: bfs, format: 'sealed', domains: doms };
}
/** 12 basic runes split evenly over the domains (first domains get the remainder). */
export function runesFor(doms: string[]): CardId[] {
  const d = doms.filter(x => RUNE_OF[x]); if (!d.length) return [];
  const out: CardId[] = []; for (let i = 0; i < 12; i++) out.push(RUNE_OF[d[i % d.length]]);
  return out.sort();
}

/** Domain of a basic rune id (RUNE_OF reverse). */
const runeDomain = (id: CardId): string | undefined => Object.keys(RUNE_OF).find(d => RUNE_OF[d] === id);
/**
 * The player's rune split (user 2026-11-29: "pick runes … in the deck builder"), kept for domains still in the identity
 * when the domains change; runes of domains that left go to the new / remaining domains (fewest first), always 12 in total.
 */
export function rebalanceRunes(cur: CardId[], doms: string[]): CardId[] {
  const d = doms.filter(x => RUNE_OF[x]); if (!d.length) return [];
  const n = new Map(d.map(x => [x, 0]));
  for (const id of cur) { const x = runeDomain(id); if (x && n.has(x) && [...n.values()].reduce((a, b) => a + b, 0) < 12) n.set(x, n.get(x)! + 1); }
  let total = [...n.values()].reduce((a, b) => a + b, 0);
  if (total === 0) return runesFor(d);
  while (total < 12) { const lo = d.reduce((a, b) => (n.get(b)! < n.get(a)! ? b : a)); n.set(lo, n.get(lo)! + 1); total++; }
  return d.flatMap(x => Array(n.get(x)!).fill(RUNE_OF[x]) as CardId[]).sort();
}
/** Move one rune into domain `to` (from the domain with the most other runes), or out of it (`delta` -1, to the fewest). */
export function shiftRune(cur: CardId[], doms: string[], to: string, delta: 1 | -1): CardId[] {
  const d = doms.filter(x => RUNE_OF[x]); if (!d.includes(to) || d.length < 2) return cur;
  const n = new Map(d.map(x => [x, cur.filter(id => runeDomain(id) === x).length]));
  const others = d.filter(x => x !== to);
  if (delta > 0) { const from = others.filter(x => n.get(x)! > 0).sort((a, b) => n.get(b)! - n.get(a)!)[0]; if (!from) return cur; n.set(from, n.get(from)! - 1); n.set(to, n.get(to)! + 1); }
  else { if (n.get(to)! <= 0) return cur; const dest = others.sort((a, b) => n.get(a)! - n.get(b)!)[0]; n.set(to, n.get(to)! - 1); n.set(dest, n.get(dest)! + 1); }
  return d.flatMap(x => Array(n.get(x)!).fill(RUNE_OF[x]) as CardId[]).sort();
}

const POOLS_KEY = 'riftforge.sealedPools.v1';
export function savePool(p: SealedPool) { const all = store.get<SealedPool[]>(POOLS_KEY, []).filter(x => x.id !== p.id); store.set(POOLS_KEY, [p, ...all].slice(0, 20)); }
export function loadPools(): SealedPool[] { const a = store.get<SealedPool[]>(POOLS_KEY, []); return Array.isArray(a) ? a : []; }

/** Sort / group options for opened cards and the pool (user 2026-11-29: "sort packs by legend, champion, domain, cost…"). */
export type SortKey = 'pack' | 'type' | 'legend' | 'champion' | 'domain' | 'cost' | 'rarity' | 'name';
export const SORT_LABELS: Record<SortKey, string> = { pack: 'Pack', type: 'Card type', legend: 'Legend (what fits each)', champion: 'Champion', domain: 'Domain', cost: 'Energy cost', rarity: 'Rarity', name: 'Name' };
const RARITY_ORDER = ['Epic', 'Rare', 'Uncommon', 'Common'];
const TYPE_ORDER = ['Legends', 'Champion units', 'Units', 'Spells', 'Gear', 'Battlefields', 'Runes'];
export interface CardGroup { title: string; ids: CardId[] }

/** Group card ids (duplicates kept) by `key`; within a group, cheapest first then by name. `packs` is used for 'pack'. */
export function groupCards(db: CardDb, ids: CardId[], key: SortKey, packs?: CardId[][]): CardGroup[] {
  const C = (id: CardId) => db.byId[id];
  const inner = (a: CardId, b: CardId) => (C(a)?.energy ?? 99) - (C(b)?.energy ?? 99) || (C(a)?.name ?? a).localeCompare(C(b)?.name ?? b);
  if (key === 'pack' && packs) return packs.map((pk, i) => ({ title: `Pack ${i + 1}`, ids: [...pk] }));
  if (key === 'name') return [{ title: 'All cards', ids: [...ids].sort((a, b) => (C(a)?.name ?? a).localeCompare(C(b)?.name ?? b)) }];
  const groups = new Map<string, CardId[]>();
  const put = (g: string, id: CardId) => { if (!groups.has(g)) groups.set(g, []); groups.get(g)!.push(id); };
  const realDoms = (c: CardRec) => c.domains.filter(d => d !== 'Colorless');
  const typeOf = (c: CardRec) => c.type === 'Legend' ? 'Legends' : c.type === 'Unit' && c.supertypes.includes('Champion') ? 'Champion units' : c.type === 'Unit' ? 'Units' : c.type === 'Spell' ? 'Spells' : c.type === 'Gear' ? 'Gear' : c.type === 'Battlefield' ? 'Battlefields' : 'Runes';
  let order: string[] = [];
  if (key === 'type') { for (const id of ids) { const c = C(id); if (c) put(typeOf(c), id); } order = TYPE_ORDER; }
  else if (key === 'rarity') { for (const id of ids) { const c = C(id); if (c) put(c.type === 'Rune' ? 'Runes' : c.rarity, id); } order = [...RARITY_ORDER, 'Runes']; }
  else if (key === 'cost') {
    for (const id of ids) { const c = C(id); if (!c) continue; put(['Legend', 'Battlefield', 'Rune'].includes(c.type) ? 'No cost (legends, battlefields, runes)' : (c.energy ?? 0) >= 7 ? '7+ Energy' : `${c.energy ?? 0} Energy`, id); }
    order = [...Array.from({ length: 7 }, (_, i) => `${i} Energy`), '7+ Energy', 'No cost (legends, battlefields, runes)'];
  } else if (key === 'domain') {
    for (const id of ids) { const c = C(id); if (!c) continue; const d = realDoms(c); put(c.type === 'Battlefield' ? 'Battlefields' : d.length === 0 ? 'Colorless' : d.join(' + '), id); }
    order = [...DOMAINS, 'Colorless', 'Battlefields'];
  } else if (key === 'champion') {
    // every champion name the set has (legend tags + champion-unit tags); a card goes under the champion it names
    const champs = new Set<string>(); for (const c of db.list) if (c.type === 'Unit' && c.supertypes.includes('Champion')) champs.add(c.name);   // champion units are named for the champion (tags also hold regions)
    for (const id of ids) { const c = C(id); if (!c) continue; const t = c.tags.find(x => champs.has(x)); put(t ?? (c.type === 'Rune' ? 'Runes' : 'No champion'), id); }
    order = [...[...groups.keys()].filter(g => g !== 'No champion' && g !== 'Runes').sort(), 'No champion', 'Runes'];
  } else if (key === 'legend') {
    // each legend you opened, then the cards it can play (its domains + one more of your choice in sealed — shown here: its own two)
    const legends = [...new Set(ids)].map(C).filter(c => c && c.type === 'Legend') as CardRec[];
    for (const id of ids) { const c = C(id); if (c?.type === 'Legend') put('Legends you opened', id); }
    for (const L of legends) {
      const ld = realDoms(L); const title = `Fits ${L.tags[0] ? L.tags[0] + ', ' : ''}${L.name} (${ld.join(' + ')})`;
      for (const id of ids) { const c = C(id); if (!c || ['Legend', 'Rune', 'Battlefield'].includes(c.type)) continue; const d = realDoms(c); if (d.length && d.every(x => ld.includes(x as never))) put(title, id); }
    }
    for (const id of ids) { const c = C(id); if (!c || ['Legend', 'Rune', 'Battlefield'].includes(c.type)) continue; const d = realDoms(c);
      if (!d.length) put('Colorless (fits any legend)', id);
      else if (!legends.some(L => d.every(x => realDoms(L).includes(x as never)))) put('Fits none of your legends', id); }
    for (const id of ids) { const c = C(id); if (c?.type === 'Battlefield') put('Battlefields', id); else if (c?.type === 'Rune') put('Runes', id); }
    order = [...groups.keys()].filter(g => !['Fits none of your legends', 'Colorless (fits any legend)', 'Battlefields', 'Runes'].includes(g)).concat(['Colorless (fits any legend)', 'Fits none of your legends', 'Battlefields', 'Runes']);
  }
  const rank = (g: string) => { const i = order.indexOf(g); return i < 0 ? order.length : i; };
  return [...groups].filter(([, v]) => v.length).sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0])).map(([title, v]) => ({ title, ids: v.sort(inner) }));
}
const SORT_KEY = 'riftforge.sealedSort';

/** The sealed pack opening + deck builder screen. `onDone(deck)` is called after saving (e.g. back to the lobby). */
export function sealedScreen(scr: HTMLElement, db: CardDb, opts: { pool?: SealedPool; deck?: SealedDeck; onDone?: (d: SealedDeck) => void; onCancel?: () => void; doneLabel?: string }) {
  const pool = opts.pool ?? opts.deck?.sealedPool ?? newPool(db);
  savePool(pool);
  const saved: SealedDeck = opts.deck ?? { id: uid(), name: `Sealed ${setName(pool.set)} — ${new Date(pool.at).toLocaleDateString()} ${new Date(pool.at).toLocaleTimeString().slice(0, 5)}`, deck: autoBuild(db, pool), updated: Date.now(), sealedPool: pool };
  const deck = saved.deck;
  let revealed = !!opts.deck || !!opts.pool;   // a fresh pool starts with the packs to open
  let filterDom = '';
  const opened = new Set<number>();
  let openSort = (store.get<SortKey>(SORT_KEY + '.open', 'pack') as SortKey) || 'pack';
  let poolSort = (store.get<SortKey>(SORT_KEY + '.pool', 'type') as SortKey) || 'type';
  const sortSelect = (cur: SortKey, keys: SortKey[], set: (k: SortKey) => void, testid: string) => {
    const sel = h('select', { 'aria-label': 'Sort cards by', 'data-testid': testid }, keys.map(k => h('option', { value: k, selected: k === cur }, SORT_LABELS[k]))) as HTMLSelectElement;
    sel.addEventListener('change', () => set(sel.value as SortKey));
    return h('label', { class: 'row sealed-sort' }, h('span', { class: 'faint' }, 'Sort by'), sel);
  };
  /** Groups of tiles with headers; duplicates collapse to one tile with ×n unless grouping by pack. */
  const groupedTiles = (groups: CardGroup[], collapse: boolean, make: (id: CardId, n: number) => HTMLElement) => groups.map(g => {
    const body = h('div', { class: 'deck-cards pictures' });
    const seen = new Map<CardId, number>(); if (collapse) for (const id of g.ids) seen.set(id, (seen.get(id) ?? 0) + 1);
    for (const [id, n] of collapse ? [...seen] : g.ids.map(id => [id, 1] as [CardId, number])) body.append(make(id, n));
    return h('div', { class: 'sealed-group', 'data-testid': 'sealed-group' }, h('h4', null, `${g.title} (${g.ids.length})`), body);
  });
  const render = () => {
    clear(scr);
    if (!revealed) {
      const openPack = (i: number) => { if (opened.has(i)) return; opened.add(i); render(); };
      const openedIds = [...opened].sort((a, b) => a - b).flatMap(i => pool.packs[i]);
      const openedPacks = [...opened].sort((a, b) => a - b).map(i => pool.packs[i]);
      const groups = openSort === 'pack' ? groupCards(db, openedIds, 'pack', openedPacks).map((g, k) => ({ ...g, title: `Pack ${[...opened].sort((a, b) => a - b)[k] + 1}` })) : groupCards(db, openedIds, openSort);
      scr.append(h('div', { class: 'panel col sealed', style: { maxWidth: '1180px', margin: '20px auto' } },
        h('h2', { style: { margin: 0 } }, `Sealed — ${pool.packs.length} ${setName(pool.set)} booster packs`),
        h('p', { class: 'muted' }, 'Each pack: 7 Commons, 3 Uncommons, 2 foil Rares or better, 1 foil of any rarity and 1 token/rune. Click a pack to open it, then build a 25+ card deck from what you open.'),
        h('div', { class: 'sealed-packs' }, pool.packs.map((_, i) => h('button', { class: ['sealed-pack', opened.has(i) && 'opened'], dataset: { set: pool.set }, 'data-testid': 'sealed-pack', disabled: opened.has(i), 'aria-label': opened.has(i) ? `Pack ${i + 1} (opened)` : `Open pack ${i + 1}`, onClick: () => openPack(i) },
          pool.set !== 'rad' ? h('span', { class: 'sp-set' }, setName(pool.set)) : null, h('span', { class: 'sp-label' }, opened.has(i) ? `Pack ${i + 1} · opened` : `Pack ${i + 1}`)))),
        h('div', { class: 'row', style: { justifyContent: 'space-between', flexWrap: 'wrap' } },
          opened.size ? sortSelect(openSort, ['pack', 'type', 'legend', 'champion', 'domain', 'cost', 'rarity', 'name'], k => { openSort = k; store.set(SORT_KEY + '.open', k); render(); }, 'sealed-open-sort') : h('span'),
          h('div', { class: 'row' },
            opts.onCancel ? h('button', { class: 'btn', onClick: opts.onCancel }, 'Cancel') : null,
            opened.size < pool.packs.length ? h('button', { class: 'btn', 'data-testid': 'sealed-open-all', onClick: () => { pool.packs.forEach((_, i) => opened.add(i)); render(); } }, 'Open all') : null,
            h('button', { class: 'btn primary', 'data-testid': 'sealed-build', onClick: () => { revealed = true; render(); } }, 'Build my deck'))),
        ...groupedTiles(groups, openSort !== 'pack', (id, n) => tile(id, n > 1 ? `×${n}` : undefined))));
      return;
    }
    const have = count(poolCards(pool));
    const used = count([...(deck.legend ? [deck.legend] : []), ...(deck.champion ? [deck.champion] : []), ...deck.main, ...deck.battlefields]);
    const legend = db.byId[deck.legend];
    const identity = new Set<string>([...(deck.domains ?? []), ...(legend?.domains.filter(d => d !== 'Colorless') ?? [])]);
    const fits = (c: CardRec) => c.domains.every(d => d === 'Colorless' || identity.has(d));
    const v = validateDeck(deck, db.byId), pp = poolProblems(deck, pool);
    const identityOf = () => { const L = db.byId[deck.legend]; return [...new Set([...(L?.domains.filter(d => d !== 'Colorless') ?? []), ...(deck.domains ?? [])])]; };
    const mutate = (fn: () => void) => { fn(); deck.runes = rebalanceRunes(deck.runes, identityOf()); saved.updated = Date.now(); render(); };
    const setDomains = (ds: string[]) => { deck.domains = ds; const L = db.byId[deck.legend]; const idn = new Set([...ds, ...(L?.domains ?? [])]); deck.main = deck.main.filter(id => db.byId[id] && db.byId[id].domains.every(d => d === 'Colorless' || idn.has(d))); if (deck.champion && !db.byId[deck.champion]?.domains.every(d => d === 'Colorless' || idn.has(d))) deck.champion = ''; };
    const domChips = h('div', { class: 'row sealed-doms' }, h('b', null, 'Domains (up to 3):'), DOMAINS.map(d => {
      const on = identity.has(d), fromLegend = !!legend?.domains.includes(d);
      return h('button', { class: ['btn', 'small', on && 'primary'], disabled: fromLegend, title: fromLegend ? 'Your legend\'s domain' : '', style: { borderColor: DOMAIN_COLORS[d] }, 'data-testid': `sealed-dom-${d}`,
        onClick: () => mutate(() => { const cur = (deck.domains ?? []).filter(x => x !== d); if (!on) { if (identity.size >= 3) { toast('Sealed decks can use up to three domains.', 'bad'); return; } cur.push(d); } setDomains(cur); }) }, d);
    }));
    const poolIds = poolCards(pool).filter(id => db.byId[id] && db.byId[id].type !== 'Rune' && !db.byId[id].supertypes.includes('Token') && (!filterDom || db.byId[id].domains.includes(filterDom as never)));
    const poolTile = (id: CardId): HTMLElement => {
      const c = db.byId[id];
      const left = (have.get(c.id) ?? 0) - (used.get(c.id) ?? 0);
      const inDom = c.type === 'Battlefield' || c.type === 'Legend' || fits(c);
      const t = tile(c.id, `${left}/${have.get(c.id)}`, !inDom || left <= 0);
      const ctl = h('div', { class: 'dt-ctl' });
      if (c.type === 'Legend') ctl.append(h('button', { class: ['btn', 'small', deck.legend === c.id && 'primary'], onClick: () => mutate(() => { if (deck.legend === c.id) deck.legend = ''; else { const extra = (deck.domains ?? []).filter(d => !c.domains.includes(d as never)); if (new Set([...c.domains, ...extra]).size > 3) extra.length = Math.max(0, 3 - c.domains.length); deck.legend = c.id; setDomains(extra); } }) }, deck.legend === c.id ? 'Legend ✓' : 'Use as legend'));
      else if (c.type === 'Battlefield') ctl.append(h('button', { class: ['btn', 'small', deck.battlefields.includes(c.id) && 'primary'], onClick: () => mutate(() => { const i = deck.battlefields.indexOf(c.id); if (i >= 0) deck.battlefields[i] = BLANK_BF; else { const j = deck.battlefields.indexOf(BLANK_BF); if (j >= 0) deck.battlefields[j] = c.id; else toast('Three battlefields already — remove one first.', 'bad'); } }) }, deck.battlefields.includes(c.id) ? 'Battlefield ✓' : 'Use'));
      else {
        if (c.supertypes.includes('Champion') && c.type === 'Unit') ctl.append(h('button', { class: ['btn', 'small', deck.champion === c.id && 'primary'], disabled: !inDom, onClick: () => mutate(() => { if (deck.champion === c.id) { deck.champion = ''; deck.main.push(c.id); } else { const i = deck.main.indexOf(c.id); if (i >= 0) deck.main.splice(i, 1); else if (left <= 0) return; if (deck.champion) deck.main.push(deck.champion); deck.champion = c.id; } }) }, deck.champion === c.id ? 'Champion ✓' : 'Champion'));
        ctl.append(h('button', { class: 'btn small primary', disabled: !inDom || left <= 0, 'aria-label': `Add ${c.name}`, onClick: () => mutate(() => { deck.main.push(c.id); }) }, '+'));
      }
      t.append(ctl); return t;
    };
    const poolEl = h('div', { class: 'sealed-pool' }, groupedTiles(groupCards(db, poolIds, poolSort === 'pack' ? 'type' : poolSort), true, id => poolTile(id)));
    const mainEl = h('div', { class: 'deck-cards pictures' });
    for (const [id, n] of [...count(deck.main)].sort((a, b) => (db.byId[a[0]]?.energy ?? 0) - (db.byId[b[0]]?.energy ?? 0))) {
      const t = tile(id, `×${n}`); t.append(h('div', { class: 'dt-ctl' }, h('button', { class: 'btn small', 'aria-label': 'Remove one', onClick: () => mutate(() => { deck.main.splice(deck.main.lastIndexOf(id), 1); }) }, '−')));
      mainEl.append(t);
    }
    const nameIn = h('input', { type: 'text', value: saved.name, 'aria-label': 'Deck name', style: { flex: '1', minWidth: '220px' } }) as HTMLInputElement;
    nameIn.addEventListener('change', () => { saved.name = nameIn.value.trim() || saved.name; });
    const total = deck.main.length + (deck.champion ? 1 : 0);
    // rune split: a − / + per domain, total always 12 (a rune moves from / to the other domains)
    const runeDoms = identityOf().filter(d => RUNE_OF[d]);
    const runeEditor = h('span', { class: 'sealed-runes', 'data-testid': 'sealed-runes' }, h('b', null, 'Runes: '), runeDoms.length ? runeDoms.map(d => {
      const n = deck.runes.filter(id => runeDomain(id) === d).length;
      const step = (delta: 1 | -1) => mutate(() => { deck.runes = shiftRune(deck.runes, runeDoms, d, delta); });
      return h('span', { class: 'rune-step', style: { borderColor: DOMAIN_COLORS[d as keyof typeof DOMAIN_COLORS] } },
        h('button', { class: 'btn small', disabled: n <= 0 || runeDoms.length < 2, 'aria-label': `One fewer ${d} rune`, 'data-testid': `sealed-rune-minus-${d}`, onClick: () => step(-1) }, '−'),
        h('span', { 'data-testid': `sealed-rune-n-${d}` }, `${n} ${d}`),
        h('button', { class: 'btn small', disabled: n >= 12 || runeDoms.length < 2, 'aria-label': `One more ${d} rune`, 'data-testid': `sealed-rune-plus-${d}`, onClick: () => step(1) }, '+'));
    }) : '—');
    const ok = v.ok && !pp.length;
    scr.append(h('div', { class: 'panel col sealed', style: { maxWidth: '1280px', margin: '16px auto' }, 'data-testid': 'sealed-builder' },
      h('div', { class: 'row' }, h('h2', { style: { margin: 0 } }, `Sealed — ${setName(pool.set)}`), nameIn),
      domChips,
      h('div', { class: 'row', style: { gap: '14px', flexWrap: 'wrap' } },
        h('span', null, h('b', null, 'Legend: '), legend ? `${legend.tags[0] ? legend.tags[0] + ', ' : ''}${legend.name}` : 'none (draw 1 extra card)'),
        h('span', null, h('b', null, 'Champion: '), deck.champion ? db.byId[deck.champion]?.name ?? deck.champion : 'none'),
        h('span', null, h('b', null, 'Battlefields: '), deck.battlefields.map(b => b === BLANK_BF ? 'Blank' : db.byId[b]?.name ?? b).join(', ')),
        runeEditor),
      h('div', { class: ok ? 'ok' : 'err', 'data-testid': 'sealed-valid' }, ok ? `✓ Legal sealed deck — ${total} cards` : `${total} cards · ${[...v.errors, ...pp].slice(0, 4).join(' · ')}`),
      h('div', { class: 'row', style: { justifyContent: 'flex-end' } },
        h('button', { class: 'btn', onClick: () => { const d = autoBuild(db, pool); Object.assign(deck, d); render(); } }, 'Auto-build'),
        h('button', { class: 'btn', onClick: () => mutate(() => { deck.main = []; deck.champion = ''; }) }, 'Clear'),
        opts.onCancel ? h('button', { class: 'btn', onClick: opts.onCancel }, 'Back') : null,
        h('button', { class: 'btn primary', 'data-testid': 'sealed-save', disabled: !ok, onClick: () => {
          const all = loadDecks().filter(x => x.id !== saved.id);
          if (!saveDecks([saved, ...all])) { toast('Could not save (browser storage full?).', 'bad'); return; }
          toast('Sealed deck saved — it is in your deck list.');
          opts.onDone?.(saved);
        } }, opts.doneLabel ?? 'Save deck')),
      h('h3', { style: { margin: '6px 0 0' } }, `Your deck (${total})`),
      mainEl.childElementCount ? mainEl : h('p', { class: 'faint' }, 'Add cards from your pool below.'),
      h('div', { class: 'row', style: { justifyContent: 'space-between', alignItems: 'baseline' } },
        h('h3', { style: { margin: '10px 0 0' } }, `Your pool (${poolCards(pool).length} cards from ${pool.packs.length} packs)`),
        h('div', { class: 'row', style: { flexWrap: 'wrap' } }, sortSelect(poolSort, ['type', 'legend', 'champion', 'domain', 'cost', 'rarity', 'name'], k => { poolSort = k; store.set(SORT_KEY + '.pool', k); render(); }, 'sealed-pool-sort'),
          h('span', { class: 'faint' }, 'Show:'), ['', ...DOMAINS].map(d => h('button', { class: ['btn', 'small', filterDom === d && 'primary'], onClick: () => { filterDom = d; render(); } }, d || 'All')))),
      poolEl));
  };
  function tile(id: CardId, badge?: string, dim = false): HTMLElement {
    const c = db.byId[id];
    const pic = c ? renderCard(c, { size: 'md' }) : h('div', { class: 'card size-md' }, id);
    pic.removeAttribute('data-obj'); pic.style.cursor = 'zoom-in';
    pic.addEventListener('click', () => { if (c) { hidePreview(); modal(c.name, h('div', { style: { display: 'grid', placeItems: 'center' } }, renderCard(c, { size: 'xl', showText: true }))); } });
    const t = h('div', { class: ['deck-tile', dim && 'dim'] }, pic, badge ? h('span', { class: 'dt-n' }, badge) : null);
    t.addEventListener('pointerenter', e => { if ((e as PointerEvent).pointerType === 'mouse') showPreview(c, t); }); t.addEventListener('pointerleave', hidePreview);
    return t;
  }
  render();
}
