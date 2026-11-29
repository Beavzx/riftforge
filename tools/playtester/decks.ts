// PLAYTESTER deck rotation: over a run every Legend in data/cards.json is played, and every deck-legal card appears in
// some deck (main / champion / runes / battlefields). Decks are built per legend from the least-covered cards that fit
// its domain identity (2 copies each, Unique 1), and the 20 data/meta-decks lists + the starter decks rotate in.
// Targeted mode (--card / --legend) stacks a deck with one card (max copies) plus the cheapest enablers.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CardDef, CardId, DeckList } from '../../src/engine/types.ts';
import { validateDeck } from '../../src/engine/deck.ts';
import { buildDb } from '../../src/ui/cards.ts';
import { starterDecks } from '../../src/ui/decks.ts';

export const ROOT = join(import.meta.dirname, '../..');
export type Db = Record<CardId, CardDef>;
let DB: Db | null = null;
export function loadDb(): Db { return DB ??= JSON.parse(readFileSync(join(ROOT, 'data/cards.json'), 'utf8')) as Db; }

const nameKey = (c: CardDef) => (c.subtitle ? `${c.name}, ${c.subtitle}` : c.name);
const isToken = (c: CardDef) => c.type === 'Token' || c.supertypes.includes('Token');
const fits = (c: CardDef, id: Set<string>) => c.domains.filter(d => d !== 'Colorless').every(d => id.has(d));
const unique = (c: CardDef) => /\[Unique\]/.test(c.text) || c.keywords.includes('Unique');
const isChamp = (c: CardDef) => c.type === 'Unit' && c.supertypes.includes('Champion') && !c.supertypes.includes('Signature') && !isToken(c);
function championTag(legend: CardDef, champ: CardDef): string | null {
  const shared = legend.tags.filter(t => champ.tags.includes(t));
  if (shared.length) return shared.find(t => t === champ.name) ?? shared[shared.length - 1];
  return legend.tags[legend.tags.length - 1] ?? null;
}

/** Every card a deck can hold (the coverage universe): no tokens, no alt-art duplicates of the same id. */
export function deckableCards(db: Db = loadDb()): CardDef[] {
  return Object.values(db).filter(c => !isToken(c) && ['Unit', 'Gear', 'Spell', 'Legend', 'Rune', 'Battlefield'].includes(c.type));
}

export interface DeckPick { deck: DeckList; name: string; source: string }
export type Rng = () => number;
export function makeRng(seed: number): Rng { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

/** In-deck counters shared by the run (cards put into decks, by id). */
export class DeckRotation {
  db = loadDb();
  inDeck = new Map<CardId, number>();
  played = new Set<CardId>();
  private legends: CardDef[];
  private li = 0; private mi = 0; private si = 0; private n = 0;
  meta: { file: string; deck: DeckList }[];
  starters: { name: string; deck: DeckList }[];
  constructor(private r: Rng) {
    this.legends = Object.values(this.db).filter(c => c.type === 'Legend').sort((a, b) => a.id.localeCompare(b.id));
    for (let i = this.legends.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [this.legends[i], this.legends[j]] = [this.legends[j], this.legends[i]]; }
    const dir = join(ROOT, 'data/meta-decks');
    this.meta = readdirSync(dir).filter(f => /^\d+-.*\.json$/.test(f)).sort().map(f => {
      const d = (JSON.parse(readFileSync(join(dir, f), 'utf8')) as { deck: DeckList }).deck; const { sideboard: _s, ...rest } = d as DeckList & { sideboard?: unknown };
      return { file: f, deck: structuredClone(rest) as DeckList };
    });
    const udb = buildDb(this.db as never);
    this.starters = starterDecks(udb, 39).filter(s => validateDeck(s.deck, this.db).length === 0).map(s => ({ name: s.name, deck: s.deck }));
  }
  note(deck: DeckList) { for (const id of [deck.legend, deck.champion, ...deck.main, ...deck.runes, ...deck.battlefields]) this.inDeck.set(id, (this.inDeck.get(id) ?? 0) + 1); }
  /** least-covered first (never in a deck, then never played, then fewest decks), random tie-break */
  private score(c: CardDef) { return (this.inDeck.get(c.id) ?? 0) * 10 + (this.played.has(c.id) ? 1000 : 0) + this.r(); }

  /** Next deck: mostly coverage decks (rotating legends), every 4th a meta deck, every 7th a starter. */
  next(opts: { legend?: string; card?: string } = {}): DeckPick {
    this.n++;
    let p: DeckPick;
    if (opts.card) p = this.targeted(opts.card, opts.legend);
    else if (opts.legend) p = this.coverage(this.findLegend(opts.legend));
    else if (this.n % 7 === 0 && this.starters.length) { const s = this.starters[this.si++ % this.starters.length]; p = { deck: structuredClone(s.deck), name: s.name, source: 'starter' }; }
    else if (this.n % 4 === 0 && this.meta.length) { const m = this.meta[this.mi++ % this.meta.length]; p = { deck: structuredClone(m.deck), name: 'Meta ' + m.file.replace(/\.json$/, ''), source: 'meta:' + m.file }; }
    else p = this.coverage(this.legends[this.li++ % this.legends.length]);
    this.note(p.deck);
    return p;
  }
  findLegend(q: string): CardDef {
    const ql = q.toLowerCase();
    const l = this.legends.find(c => c.id === q) ?? this.legends.find(c => c.name.toLowerCase() === ql || nameKey(c).toLowerCase() === ql)
      ?? this.legends.find(c => nameKey(c).toLowerCase().includes(ql) || c.tags.some(t => t.toLowerCase() === ql));
    if (!l) throw new Error(`no legend matching "${q}"`);
    return l;
  }

  /** A legal deck for `legend` filled with the least-covered cards of its identity (2 copies, Unique 1). */
  coverage(legend: CardDef, must: CardId[] = [], cheap = false): DeckPick {
    const all = Object.values(this.db);
    const ident = new Set<string>(legend.domains);
    let lastErr = '';
    for (let attempt = 0; attempt < 30; attempt++) {
      const champs = all.filter(c => isChamp(c) && fits(c, ident) && legend.tags.some(t => c.tags.includes(t)));
      if (!champs.length) throw new Error(`no champion for ${legend.name}`);
      const forced = must.map(id => this.db[id]).find(c => c && isChamp(c) && champs.includes(c));
      // a champion whose own card or whose Signature cards are least covered
      const sigScore = (ch: CardDef) => { const tg = championTag(legend, ch); const sg = all.filter(c => c.supertypes.includes('Signature') && !isToken(c) && tg !== null && c.tags.includes(tg) && fits(c, ident)); return Math.min(this.score(ch), ...sg.map(c => this.score(c))); };
      const champ = forced ?? champs.map(c => [c, sigScore(c)] as const).sort((a, b) => a[1] - b[1])[attempt % champs.length][0];
      const tag = championTag(legend, champ);
      const pool = all.filter(c => ['Unit', 'Gear', 'Spell'].includes(c.type) && !isToken(c) && fits(c, ident) && (!c.supertypes.includes('Signature') || (tag !== null && c.tags.includes(tag))));
      const count = new Map<string, number>([[nameKey(champ), 1]]);
      let sigs = 0;
      const main: CardId[] = [];
      const put = (c: CardDef, want: number) => {
        const k = nameKey(c); const have = count.get(k) ?? 0;
        const anyNumber = /Your deck can have any number of cards named/.test(c.text);
        let lim = anyNumber ? 99 : unique(c) ? 1 - have : 3 - have;
        if (c.supertypes.includes('Signature')) lim = Math.min(lim, 3 - sigs);
        const n = Math.max(0, Math.min(lim, want, 39 - main.length));
        for (let i = 0; i < n; i++) main.push(c.id);
        count.set(k, have + n); if (c.supertypes.includes('Signature')) sigs += n;
      };
      for (const id of must) { const c = this.db[id]; if (c && pool.includes(c)) put(c, 3); }
      const ordered = cheap
        ? [...pool].sort((a, b) => ((a.energy ?? 0) + (a.power ?? 0)) - ((b.energy ?? 0) + (b.power ?? 0)) || this.r() - 0.5)
        : [...pool].sort((a, b) => this.score(a) - (a.supertypes.includes('Signature') ? 5 : 0) - this.score(b) + (b.supertypes.includes('Signature') ? 5 : 0));
      // shuffle the head a little between attempts so a rejected deck changes
      if (attempt) for (let i = 0; i < Math.min(30, ordered.length - 1); i++) { const j = i + Math.floor(this.r() * Math.min(8, ordered.length - i)); [ordered[i], ordered[j]] = [ordered[j], ordered[i]]; }
      for (const c of ordered) { if (main.length >= 39) break; put(c, 2); }
      for (const c of ordered) { if (main.length >= 39) break; put(c, 3); }
      if (main.length < 39) { lastErr = `only ${main.length} cards for ${legend.name}`; continue; }
      const doms = legend.domains.filter(d => d !== 'Colorless');
      const runesAll = all.filter(c => c.type === 'Rune');
      const runeFor = (d: string) => runesAll.find(x => x.domains.includes(d as never))!.id;
      const rl: CardId[] = [];
      if (doms.length <= 1) for (let i = 0; i < 12; i++) rl.push(runeFor(doms[0] ?? 'Fury'));
      else for (let i = 0; i < 12; i++) rl.push(runeFor(doms[i % doms.length]));
      const bfPool = all.filter(c => c.type === 'Battlefield' && fits(c, ident)).sort((a, b) => this.score(a) - this.score(b));
      const bfs: CardDef[] = [];
      for (const id of must) { const c = this.db[id]; if (c?.type === 'Battlefield' && bfPool.includes(c)) bfs.push(c); }
      for (const b of bfPool) { if (bfs.length >= 3) break; if (!bfs.some(x => x.name === b.name)) bfs.push(b); }
      const deck: DeckList = { legend: legend.id, champion: champ.id, main, runes: rl, battlefields: bfs.map(c => c.id) };
      if (main.some(id => /choose up to 3 different legends/.test(this.db[id].text))) {
        deck.extraLegends = this.legends.filter(l => l.id !== legend.id).slice(0, 3).map(l => l.id);
      }
      const probs = validateDeck(deck, this.db, { battlefields: 3 });
      if (!probs.length) return { deck, name: `PT ${legend.name}${must.length ? ' +' + must.map(id => this.db[id]?.name).join('/') : ''}`, source: must.length ? 'targeted' : 'coverage' };
      lastErr = probs.map(p => p.message).join('; ');
      // drop the offending cards from consideration next time
      for (const pr of probs) { const m = /(\w{3}-\d+\w*)/.exec(pr.message); if (m) this.inDeck.set(m[1], (this.inDeck.get(m[1]) ?? 0) + 100); }
    }
    throw new Error(`deck for ${legend.name}: ${lastErr}`);
  }

  /** Sweep: a deck stacked with up to 5 never-played cards of one identity (3 copies each) + the cheapest enablers. */
  sweep(): DeckPick & { must: CardId[] } {
    const cands = Object.values(this.db).filter(c => ['Unit', 'Gear', 'Spell'].includes(c.type) && !isToken(c) && !this.played.has(c.id) && !this.tried.has(c.id))
      .sort((a, b) => (this.inDeck.get(a.id) ?? 0) - (this.inDeck.get(b.id) ?? 0) || this.r() - 0.5);
    for (const c of cands.slice(0, 30)) {
      const legends = this.legends.filter(l => fits(c, new Set(l.domains))).sort(() => this.r() - 0.5);
      for (const l of legends.slice(0, 4)) {
        const ident = new Set<string>(l.domains);
        const more = cands.filter(x => x !== c && fits(x, ident) && !x.supertypes.includes('Signature')).slice(0, 4).map(x => x.id);
        try {
          const p = this.coverage(l, [c.id, ...more], true);
          const must = [c.id, ...more].filter(id => p.deck.main.includes(id) || p.deck.champion === id);
          if (!must.includes(c.id)) continue;
          for (const id of must) this.tried.add(id);
          this.note(p.deck);
          return { ...p, name: `PT sweep ${l.name}`, source: 'sweep', must };
        } catch { /* next legend */ }
      }
      this.tried.add(c.id);
    }
    const p = this.next(); return { ...p, must: [] };
  }
  tried = new Set<CardId>();

  /** Near-scenario for one card: its legend (or the first legend whose identity fits), the card at max copies (or as
   *  champion / legend / battlefield), the rest the cheapest cards of the identity. */
  targeted(cardQ: string, legendQ?: string): DeckPick {
    const c = this.db[cardQ] ?? Object.values(this.db).find(x => nameKey(x).toLowerCase() === cardQ.toLowerCase() || x.name.toLowerCase() === cardQ.toLowerCase());
    if (!c) throw new Error(`no card matching "${cardQ}"`);
    if (c.type === 'Legend') return this.coverage(c, [], true);
    const cands = legendQ ? [this.findLegend(legendQ)] : this.legends.filter(l => fits(c, new Set(l.domains)));
    let err = '';
    for (const l of cands.sort(() => this.r() - 0.5)) {
      try { const p = this.coverage(l, [c.id], true); if ([p.deck.champion, ...p.deck.main, ...p.deck.battlefields].includes(c.id)) return p; } catch (e) { err = (e as Error).message; }
    }
    throw new Error(`no legal targeted deck for ${c.name}: ${err}`);
  }
}
