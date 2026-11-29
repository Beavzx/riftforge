// PLAYTESTER coverage: decision kinds reached (local / online), cards played, legend abilities used, keywords exercised.
// Written to tools/playtester/out/coverage.json (merged across runs) + coverage.md (what was NOT reached).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Action, Decision, GameEvent, GameState } from '../../src/engine/types.ts';
import { deckableCards, loadDb } from './decks.ts';

export const KEYWORDS = ['Hidden', 'Accelerate', 'Repeat', 'Deflect', 'Equip', 'Ambush', 'Assault', 'Shield', 'Tank', 'Legion', 'Deathknell',
  'Temporary', 'Empower', 'Ganking', 'Backline', 'Vision', 'Hunt', 'Weaponmaster', 'Flow', 'Quick-Draw', 'Deploy', 'Disarm', 'Action', 'Reaction'];
export const DECISION_KINDS = ['mulligan', 'mainAction', 'showdownAction', 'chainResponse', 'chooseTargets', 'chooseMode', 'chooseX', 'optional', 'payment',
  'orderTriggers', 'assignDamage', 'chooseBattlefield', 'chooseCards', 'chooseUnitsToMove', 'chooseDestination', 'chooseNumber', 'confirm', 'chooseOrder', 'chooseShowdown', 'chooseOpponent'];

export interface CoverageData {
  games: Record<string, number>; decisions: Record<string, { local: number; online: number }>; uiPaths: Record<string, number>;
  inDeck: Record<string, number>; played: Record<string, number>; activated: Record<string, number>;
  legendsInGame: Record<string, number>; legendAbility: Record<string, number>; keywordsPlayed: Record<string, number>; keywordsExercised: Record<string, number>;
}
const empty = (): CoverageData => ({ games: {}, decisions: {}, uiPaths: {}, inDeck: {}, played: {}, activated: {}, legendsInGame: {}, legendAbility: {}, keywordsPlayed: {}, keywordsExercised: {} });
const inc = (m: Record<string, number>, k: string, n = 1) => { m[k] = (m[k] ?? 0) + n; };
const kwBase = (k: string) => k.replace(/ \d+$/, '').replace(/ \[.*$/, '');

export class Coverage {
  d: CoverageData = empty();
  private db = loadDb();
  /** keywords of a card: CardDef.keywords plus the [Keyword] tags of its own text (Legion, Deathknell aren't in keywords) */
  kws(cardId: string | undefined): string[] {
    const c = cardId ? this.db[cardId] : undefined; if (!c) return [];
    const own = c.text.replace(/\([^)]*\)/g, '').match(/\[([A-Z][a-z]+(?:-[A-Z][a-z]+)?)/g)?.map(x => x.slice(1)).filter(k => KEYWORDS.includes(k)) ?? [];
    return [...new Set([...(c.keywords ?? []).map(kwBase), ...own])];
  }
  game(mode: string, decks: { legend: string; champion: string; main: string[]; runes: string[]; battlefields: string[] }[]) {
    inc(this.d.games, mode); inc(this.d.games, 'total');
    for (const dk of decks) { inc(this.d.legendsInGame, dk.legend); for (const id of new Set([dk.legend, dk.champion, ...dk.main, ...dk.runes, ...dk.battlefields])) inc(this.d.inDeck, id); }
  }
  decision(kind: string, online: boolean) { const e = this.d.decisions[kind] ??= { local: 0, online: 0 }; e[online ? 'online' : 'local']++; }
  uiPath(p: string) { inc(this.d.uiPaths, p); }
  /** one applied action (any seat) on the harness's engine copy */
  observe(before: GameState, a: Action, d: Decision | null, events: GameEvent[], after: GameState) {
    const cid = (id: unknown) => (typeof id === 'string' ? (before.objects[id]?.cardId ?? after.objects[id]?.cardId) : undefined);
    const exer = (k: string) => inc(this.d.keywordsExercised, k);
    for (const e of events) {
      if (e.type === 'play') {
        const c = cid(e.obj); if (!c || c === 'hidden') continue;
        inc(this.d.played, c);
        for (const k of this.kws(c)) inc(this.d.keywordsPlayed, k);
        if (e.fromHidden) exer('Hidden');
        const ks = this.kws(c);
        if (ks.includes('Ambush') && typeof e.loc === 'number') exer('Ambush');
        // Accelerate paid: the unit entered ready; Legion: another card was played before it this turn
        const ob = after.objects[e.obj as string];
        if (ks.includes('Accelerate') && ob && (ob.zone === 'base' || ob.zone === 'battlefield') && !ob.exhausted) exer('Accelerate');
        const pl = e.player as number;
        if (ks.includes('Legion') && ((before.ex.playedThisTurn?.[pl]?.length ?? 0) > 0)) exer('Legion');
        for (const k of ['Vision', 'Ganking', 'Hunt', 'Flow', 'Quick-Draw', 'Deploy', 'Weaponmaster', 'Action', 'Reaction', 'Empower', 'Disarm']) if (ks.includes(k)) exer(k);
      } else if (e.type === 'spellFinalized') { const c = cid(e.obj); if (c) { inc(this.d.played, c); for (const k of this.kws(c)) inc(this.d.keywordsPlayed, k); for (const k of ['Action', 'Reaction', 'Repeat']) if (this.kws(c).includes(k) && k !== 'Repeat') exer(k); } }
      else if (e.type === 'activated') {
        const c = (e.cardId as string | undefined) ?? cid(e.obj); if (!c) continue;
        if (!e.isAdd || e.cardType !== 'Rune') inc(this.d.activated, c);
        if (e.cardType === 'Legend' || this.db[c]?.type === 'Legend') inc(this.d.legendAbility, c);
        if (this.db[c]?.type === 'Gear' && this.kws(c).includes('Equip')) exer('Equip');
      } else if (e.type === 'hide') exer('Hidden');
      else if (e.type === 'die') {
        const c = cid(e.obj) ?? ((e.lki as { cardId?: string } | undefined)?.cardId);
        if (this.kws(c).includes('Deathknell')) exer('Deathknell');
        if (this.kws(c).includes('Temporary')) exer('Temporary');
      } else if (e.type === 'unitsAttack') { for (const u of (e.units as string[]) ?? []) for (const k of this.kws(cid(u))) if (['Assault', 'Backline', 'Ganking'].includes(k)) exer(k); }
      else if (e.type === 'defend') { for (const k of this.kws(cid(e.obj))) if (['Shield', 'Tank', 'Backline'].includes(k)) exer(k); }
      else if (e.type === 'empower') exer('Empower');
    }
    // legend triggered abilities: a chain item from the legend
    for (const it of after.chain) if (!before.chain.some(c => c.id === it.id)) { const c = cid(it.source); if (c && this.db[c]?.type === 'Legend') inc(this.d.legendAbility, c); }
    if (d && a.type === 'choose') {
      const yes = (d.options ?? []).find(o => a.optionIds.includes(o.id) && /^(yes|accept|do|true|y)$/i.test(o.id));
      if (d.kind === 'optional' && yes && /^Accelerate/.test(d.prompt)) exer('Accelerate');
      if (d.kind === 'optional' && yes && /Repeat/.test(d.prompt)) exer('Repeat');
      if (d.kind === 'chooseTargets') for (const o of d.options ?? []) if (a.optionIds.includes(o.id)) for (const id of o.objIds ?? []) if (this.kws(cid(id)).includes('Deflect')) exer('Deflect');
    }
  }
  merge(o: CoverageData) {
    for (const k of Object.keys(this.d) as (keyof CoverageData)[]) {
      const dst = this.d[k] as Record<string, unknown>, src = o[k] as Record<string, unknown>;
      for (const [kk, v] of Object.entries(src ?? {})) {
        if (typeof v === 'number') dst[kk] = ((dst[kk] as number) ?? 0) + v;
        else { const e = (dst[kk] ??= { local: 0, online: 0 }) as { local: number; online: number }; e.local += (v as { local: number }).local; e.online += (v as { online: number }).online; }
      }
    }
  }
  /** Summary numbers + what's missing. */
  summary() {
    const db = this.db;
    const universe = deckableCards(db);
    const legends = universe.filter(c => c.type === 'Legend');
    const playable = universe.filter(c => ['Unit', 'Gear', 'Spell'].includes(c.type));
    const notPlayed = playable.filter(c => !this.d.played[c.id]);
    const notInDeck = universe.filter(c => !this.d.inDeck[c.id]);
    const legendsNotPlayed = legends.filter(c => !this.d.legendsInGame[c.id]);
    const legendNoAbility = legends.filter(c => !this.d.legendAbility[c.id]);
    const kindsMissing = DECISION_KINDS.filter(k => !this.d.decisions[k]);
    const kindsNoOnline = DECISION_KINDS.filter(k => this.d.decisions[k] && !this.d.decisions[k].online);
    const kwMissing = KEYWORDS.filter(k => !this.d.keywordsExercised[k]);
    return {
      games: this.d.games,
      cards: { universe: universe.length, inDeck: universe.length - notInDeck.length, playable: playable.length, played: playable.length - notPlayed.length },
      legends: { total: legends.length, inGame: legends.length - legendsNotPlayed.length, abilityUsed: legends.length - legendNoAbility.length },
      decisionKinds: { total: DECISION_KINDS.length, reached: DECISION_KINDS.length - kindsMissing.length, online: DECISION_KINDS.length - kindsMissing.length - kindsNoOnline.length },
      keywords: { total: KEYWORDS.length, exercised: KEYWORDS.length - kwMissing.length },
      missing: {
        decisionKinds: kindsMissing, decisionKindsNotOnline: kindsNoOnline, keywords: kwMissing,
        legendsNotPlayed: legendsNotPlayed.map(c => `${c.id} ${c.name}`), legendAbilityNotUsed: legendNoAbility.map(c => `${c.id} ${c.name}`),
        cardsNotInDeck: notInDeck.map(c => `${c.id} ${c.name}`), cardsNotPlayed: notPlayed.map(c => `${c.id} ${c.name}`),
      },
    };
  }
}

export function loadCoverage(file: string): CoverageData | null { return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')).data as CoverageData) : null; }
export function writeCoverage(cov: Coverage, file: string, md: string, extra: Record<string, unknown> = {}) {
  const s = cov.summary();
  writeFileSync(file, JSON.stringify({ updated: new Date().toISOString(), summary: { ...s, missing: undefined }, missing: s.missing, ...extra, data: cov.d }, null, 1));
  const L: string[] = ['# Playtester coverage', '', `Updated ${new Date().toISOString().slice(0, 16)}. Games: ${Object.entries(s.games).map(([k, v]) => `${k} ${v}`).join(', ')}.`, ''];
  L.push(`- Legends: ${s.legends.inGame}/${s.legends.total} in a game, ${s.legends.abilityUsed}/${s.legends.total} with an ability activated / triggered`);
  L.push(`- Cards: ${s.cards.inDeck}/${s.cards.universe} in some deck; ${s.cards.played}/${s.cards.playable} units/spells/gear played`);
  L.push(`- Decision kinds: ${s.decisionKinds.reached}/${s.decisionKinds.total} reached (${s.decisionKinds.online} also online)`);
  L.push(`- Keywords exercised: ${s.keywords.exercised}/${s.keywords.total}`);
  for (const [k, v] of Object.entries(extra)) if (typeof v !== 'object') L.push(`- ${k}: ${v}`);
  L.push('', '## Not reached', '');
  L.push(`- Decision kinds never reached: ${s.missing.decisionKinds.join(', ') || 'none'}`);
  L.push(`- Decision kinds reached only locally (not online): ${s.missing.decisionKindsNotOnline.join(', ') || 'none'}`);
  L.push(`- Keywords never exercised: ${s.missing.keywords.join(', ') || 'none'}`);
  L.push(`- Legends never in a game (${s.missing.legendsNotPlayed.length}): ${s.missing.legendsNotPlayed.join('; ') || 'none'}`);
  L.push(`- Legends whose ability was never used (${s.missing.legendAbilityNotUsed.length}): ${s.missing.legendAbilityNotUsed.join('; ') || 'none'}`);
  L.push(`- Cards never in a deck (${s.missing.cardsNotInDeck.length}): ${s.missing.cardsNotInDeck.slice(0, 80).join('; ') || 'none'}`);
  L.push(`- Units/spells/gear never played (${s.missing.cardsNotPlayed.length}); first 150: ${s.missing.cardsNotPlayed.slice(0, 150).join('; ')}`);
  L.push('', 'Targeted runs for these: `npm run playtest -- --card <id> --games 3`, `--legend <name>`.');
  writeFileSync(md, L.join('\n') + '\n');
}
