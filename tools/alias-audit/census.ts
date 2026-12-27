// ALIAS AUDIT, step 1: a census of engine state by family over net-played positions.
//   node --import tsx tools/alias-audit/census.ts --games ~/position-suite/games --split dev --every 7 --out census.json [--shard i/n]
// For every sampled decision it lists the "families" of state present (a family = a field or a normalised key of the
// engine's bookkeeping: ex.counts keys, modifiers by shape, counters by name, ...), and counts positions per family,
// per deck, with example values. It reads no encoder: which families the net is shown is alias-audit.ts's question.
import { writeFileSync } from 'node:fs';
import type { GameState } from '../../src/engine/types.ts';
import { argOf, eachDecision, loadGames, normKey } from './lib.ts';

const HOME = process.env.HOME ?? '';
const dir = (argOf('games', '~/position-suite/games') as string).replace(/^~/, HOME);
const split = argOf('split', 'dev') as 'dev' | 'count' | 'all';
const every = Number(argOf('every', '7'));
const [shard, nShard] = (argOf('shard', '0/1') as string).split('/').map(Number);
const out = argOf('out', 'census.json') as string;

const val = (v: unknown): string => {
  if (v === null || v === undefined) return String(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'string') return `"${normKey(v).slice(0, 30)}"`;
  if (Array.isArray(v)) return `[${v.length}]`;
  return `{${Object.keys(v as object).map(normKey).sort().join(',').slice(0, 60)}}`;
};

/** families present in a state: family -> a value signature */
export function families(g: GameState): Map<string, string> {
  const f = new Map<string, string>();
  const add = (k: string, v: string) => { if (!f.has(k)) f.set(k, v); };
  const ex = g.ex;
  if (ex.extraTurns.length) add('ex.extraTurns', String(ex.extraTurns.length));
  for (const k in ex.turnFacts) add(`ex.turnFacts:${normKey(k)}`, val(ex.turnFacts[k]));
  for (const k in ex.counts) add(`ex.counts:${normKey(k)}`, val(ex.counts[k]));
  for (const k in ex.usage) add(`ex.usage:${normKey(k)}`, val(ex.usage[k]));
  for (const k in ex.memo) add(`ex.memo:${normKey(k)}`, val(ex.memo[k]));
  for (const d of ex.delayed) add(`ex.delayed:${normKey(d.key)}|${d.expires}${d.uses !== undefined ? '|uses' : ''}|${Object.keys(d.data ?? {}).sort().join(',')}`, d.source ? 'src' : 'nosrc');
  for (const pp of ex.playPermissions) add(`ex.playPermissions:${pp.until}${pp.ignoreCost ? '|ignoreCost' : ''}${pp.ignoreEnergy ? '|ignoreEnergy' : ''}`, g.objects[pp.obj]?.zone ?? '?');
  for (const id in ex.links) { add('ex.links', g.objects[id]?.zone ?? '?'); break; }
  for (const id in ex.damageSrc) { const d = ex.damageSrc[id]; add(`ex.damageSrc${d.combat ? '|combat' : ''}${d.stale ? '|stale' : ''}${d.by ? '|by' : ''}`, g.objects[id]?.zone ?? 'gone'); }
  if (ex.staged.length) add('ex.staged', ex.staged.map(s => s.kind).join(','));
  if (ex.combat) add(`ex.combat${ex.combat.recalled ? '|recalled' : ''}`, '1');
  for (const t of ex.tasks) add(`ex.tasks:${t.t}`, Object.keys(t).sort().join(','));
  if (ex.revealed.length) add('ex.revealed', String(ex.revealed.length));
  if (ex.chainOpener?.byTrigger) add('ex.chainOpener.byTrigger', '1');
  if (g.triggerQueue.length) add('triggerQueue', String(g.triggerQueue.length));
  for (const P of g.players) {
    for (const r of P.poolRestricted ?? []) add(`player.poolRestricted:${r.kind}|${r.domain ?? '-'}|${r.only}`, String(r.amount));
    if (P.xp) add('player.xp', String(P.xp));
  }
  for (const id in g.objects) {
    const o = g.objects[id];
    for (const c in o.counters) if (o.counters[c]) add(`obj.counter:${c}@${o.zone}`, String(o.counters[c]));
    for (const m of o.modifiers) {
      const keys = Object.keys(m).filter(k => !['source', 'layer', 'duration', 'timestamp', 'id', 'note'].includes(k) && (m as unknown as Record<string, unknown>)[k] !== undefined).sort();
      add(`obj.modifier:${m.duration}|${keys.join(',')}|L${m.layer}@${o.zone}`, m.note ? normKey(m.note).slice(0, 40) : val(m.might ?? m.addKeywords ?? m.grants));
      if (m.data) add(`obj.modifier.data:${Object.keys(m.data).map(normKey).sort().join(',')}`, m.duration);
    }
    if (o.stunned) add('obj.stunned', o.zone);
    if (o.empowered) add('obj.empowered', String(o.empowered));
    if ((o.movesThisTurn ?? 0) > 0) add(`obj.movesThisTurn:${Math.min(o.movesThisTurn!, 3)}`, o.zone);
    if (o.playedFromHidden) add('obj.playedFromHidden', o.zone);
    if (o.hiddenTurn !== undefined && o.zone === 'facedown') add('obj.hiddenTurn', String(g.turn - o.hiddenTurn));
    if (o.isToken) add(`obj.isToken:${o.cardId}`, o.zone);
    if (o.owner !== o.controller) add('obj.controller!=owner', o.zone);
    for (const k in o) if (!KNOWN_OBJ.has(k)) add(`obj.field:${k}`, val((o as unknown as Record<string, unknown>)[k]));
  }
  for (const it of g.chain) {
    const extra = (['mode', 'x', 'repeat', 'fromHidden', 'viaFlow', 'isAdd', 'leaveTo', 'abilitySource', 'from'] as const).filter(k => it[k] !== undefined && it[k] !== false);
    for (const k of extra) add(`chain.${k}${k === 'from' ? `:${it.from}` : ''}`, val(it[k]));
    for (const k in it.choices) add(`chain.choices:${normKey(k)}`, val(it.choices[k]));
    if (it.event) add(`chain.event:${it.event.type}`, Object.keys(it.event).sort().join(','));
  }
  for (const b of g.battlefields) {
    if (b.contestedBy !== undefined && b.contestedBy !== null) add('bf.contestedBy', '1');
    if (b.scoredThisTurnBy.length) add('bf.scoredThisTurnBy', String(b.scoredThisTurnBy.length));
  }
  if (g.pending?.data) for (const k in g.pending.data) add(`pending.data:${g.pending.kind}.${normKey(k)}`, val(g.pending.data[k]));
  for (const k in ex) if (!KNOWN_EX.has(k)) add(`ex.field:${k}`, val((ex as unknown as Record<string, unknown>)[k]));
  for (const k in g) if (!KNOWN_G.has(k)) add(`g.field:${k}`, val((g as Record<string, unknown>)[k]));
  return f;
}
const KNOWN_OBJ = new Set(['id', 'cardId', 'owner', 'controller', 'zone', 'battlefieldIndex', 'exhausted', 'faceDown', 'damage', 'counters', 'attachedTo',
  'modifiers', 'enteredThisTurn', 'timestamp', 'epoch', 'stunned', 'empowered', 'combatRole', 'hiddenTurn', 'isToken', 'playedFromHidden', 'movedThisTurn', 'movesThisTurn']);
const KNOWN_EX = new Set(['unit', 'tasks', 'passes', 'chainOpener', 'delayed', 'playedThisTurn', 'usage', 'setAsideBattlefields', 'manualPay', 'extraTurns', 'staged',
  'dirty', 'lastEvents', 'stepGuard', 'combat', 'revealed', 'bfChoice', 'firstChooser', 'damageSrc', 'turnFacts', 'counts', 'attachCount', 'links', 'playPermissions',
  'typeStatics', 'memo', 'extraLegends', 'cancelFor', 'viewKey', 'hid', 'known']);
const KNOWN_G = new Set(['version', 'seed', 'rng', 'nextObj', 'timestamp', 'cards', 'objects', 'players', 'battlefields', 'turn', 'activePlayer', 'firstPlayer', 'phase',
  'priority', 'chain', 'showdown', 'pending', 'triggerQueue', 'winner', 'log', 'actionCount', 'mode', 'victoryScore', 'ex']);

if (process.argv[1]?.endsWith('census.ts')) {
  const games = loadGames(dir, split).filter((_, i) => i % nShard === shard);
  const stat = new Map<string, { n: number; decks: Record<string, number>; vals: Record<string, number>; eg: string[] }>();
  const deckPos: Record<string, number> = {};
  let positions = 0, broken = 0;
  for (const rec of games) {
    const r = eachDecision(rec, every, (ply, g) => {
      positions++;
      for (const d of new Set(rec.decks)) deckPos[d] = (deckPos[d] ?? 0) + 1;
      for (const [k, v] of families(g)) {
        let s = stat.get(k); if (!s) stat.set(k, s = { n: 0, decks: {}, vals: {}, eg: [] });
        s.n++; for (const d of new Set(rec.decks)) s.decks[d] = (s.decks[d] ?? 0) + 1;
        if (Object.keys(s.vals).length < 12 || v in s.vals) s.vals[v] = (s.vals[v] ?? 0) + 1;
        if (s.eg.length < 3) s.eg.push(`${rec.id}@${ply}`);
      }
    });
    if (r.broken) broken++;
  }
  writeFileSync(out, JSON.stringify({ split, every, games: games.length, broken, positions, deckPos, families: Object.fromEntries([...stat].sort((a, b) => b[1].n - a[1].n)) }));
  console.log(`census: ${games.length} games (${broken} broken), ${positions} positions, ${stat.size} families -> ${out}`);
}
