// AUTO-PASS property test: hasMeaningfulAction against an independent brute-force oracle on random game states.
//
// States: random real-card games (tools/fuzz-lib genDeck decks, a randomised bot policy), sampled at every chainResponse /
// showdownAction decision. Oracle, per state, for the deciding player p:
//  - accepted(g): every action validateAction accepts — getLegalActions plus a fallback sweep over every object: playCard to
//    every destination (none / base / each battlefield), activate every ability index (printed 0..15, Equip/Empower 900/901,
//    rune 950/951, granted 1000..1007), move each unit anywhere, hide each card at each battlefield.
//  - an accepted Add is "plain" when applying it (every answer to any choice it asks) emits only resource/cost events
//    (exhaust, recycle, add, activated, and die/killed/leaveBoard of the source itself), leaves the chain, the decision, the other
//    players and every other object unchanged. That is stricter-or-equal to the engine's own check (autopass.ts) and written
//    independently of it.
//  - search(g, depth): is there a non-pass accepted action that is not a plain Add, directly or after a sequence of plain
//    Adds (depth ≤ AUTO_PASS_DEPTH, deduplicated by resource state)?
// Properties:
//  1. hasMeaningfulAction false ⇒ search finds nothing (no missed play, also not after Adds).
//  2. hasMeaningfulAction true ⇒ the reason it gives checks out: 'play:' / 'activate:' actions validate; 'pump:' plays are
//     found by the search; 'add:' Adds are not plain by the oracle either (or are counted as conservative).
// AUTO_PASS_N (states, default 150), AUTO_PASS_SEED (first game seed), AUTO_PASS_DEPTH (default 2), AUTO_PASS_SHOW=1 (print).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGame, applyAction, getLegalActions, validateAction, explainMeaningful, isPassWindow } from '../../src/engine/index.ts';
import { chooseAction } from '../../src/engine/bot.ts';
import { makeRng } from '../../src/engine/rng.ts';
import { abilityByIndex, keywordAbilities } from '../../src/engine/chars.ts';
import { genDeck, loadDb } from '../../tools/fuzz-lib.ts';
import { place } from '../../src/engine/testkit.ts';
import { getScript } from '../../src/cards/registry.ts';
import type { Action, DeckList, GameEvent, GameState, ObjId, PlayerId } from '../../src/engine/types.ts';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const N = Number(process.env.AUTO_PASS_N ?? 150);
const SEED0 = Number(process.env.AUTO_PASS_SEED ?? 1);
const DEPTH = Number(process.env.AUTO_PASS_DEPTH ?? 2);
const SHOW = !!process.env.AUTO_PASS_SHOW;

// ---------------------------------------------------------------- states

/** half the games use the tournament lists in data/meta-decks (more Reaction / Action cards than generated decks) */
const META: DeckList[] = (() => {
  try {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '../../data/meta-decks');
    return readdirSync(dir).filter(f => /^\d+-.*\.json$/.test(f)).sort().map(f => { const { sideboard: _s, ...d } = (JSON.parse(readFileSync(join(dir, f), 'utf8')) as { deck: DeckList & { sideboard?: unknown } }).deck; return d as DeckList; });
  } catch { return []; }
})();

function* windows(seed: number, maxSteps = 1500): Generator<GameState> {
  const r = makeRng(seed * 104729 + 3);
  const db = loadDb();
  const deck = () => (META.length && r() < 0.5 ? structuredClone(META[Math.floor(r() * META.length)]) : genDeck(r, { dense: r() < 0.5 }, db));
  let g: GameState;
  try { g = createGame({ seed, cardDb: db, battlefieldSelection: 'random', players: [{ name: 'A', deck: deck() }, { name: 'B', deck: deck() }] }); } catch { return; }
  for (let step = 0; step < maxSteps && g.winner === null; step++) {
    const d = g.pending; if (!d) return;
    if (isPassWindow(g, d.player)) yield g;
    let a: Action | null;
    if (r() < 0.5) a = chooseAction(g, d.player, { randomness: 0.6, seed: seed + step });
    else {
      const legal = getLegalActions(g, d.player).filter(x => x.type !== 'cancel' && x.type !== 'concede');
      const busy = legal.filter(x => x.type !== 'endTurn' && x.type !== 'pass');
      a = busy.length && r() < 0.75 ? busy[Math.floor(r() * busy.length)] : legal[Math.floor(r() * legal.length)];
    }
    if (!a) return;
    try { g = applyAction(g, a).state; } catch { return; }
  }
}

/**
 * A richer neighbour of a sampled window (the deciding player's side only, so the window stays the same): random scripted
 * cards in hand (biased to Reaction / Action / Hidden), an activated-ability permanent, Gold tokens, floating Energy/Power,
 * a hidden card (hidden this turn or before), a card in the trash.
 */
function mutate(g0: GameState, seed: number): GameState {
  const r = makeRng(seed * 31 + g0.actionCount);
  const g = structuredClone(g0);
  const p = g.pending!.player;
  const db = loadDb();
  const all = Object.values(db).filter(c => getScript(c.id) && !c.supertypes.includes('Token') && c.type !== 'Token');
  const fast = all.filter(c => (c.type === 'Spell' || c.type === 'Unit' || c.type === 'Gear') && c.keywords.some(k => /^(Reaction|Action|Hidden|Quick-Draw|Ambush)/.test(k)));
  const actv = all.filter(c => (c.type === 'Gear' || c.type === 'Unit') && getScript(c.id)!.abilities.some(a => a.kind === 'activated'));
  const pick = <T,>(xs: T[]): T => xs[Math.floor(r() * xs.length)];
  const add = (id: string) => { g.cards[id] = db[id]; return id; };
  const k = 1 + Math.floor(r() * 4);
  for (let i = 0; i < k; i++) place(g, p, add((r() < 0.7 ? pick(fast) : pick(all)).id), 'hand');
  if (r() < 0.35) place(g, p, add(pick(actv).id), 'base');
  const gold = Object.values(db).find(c => c.name === 'Gold' && (c.supertypes.includes('Token') || c.type === 'Token'));
  if (gold && r() < 0.3) { const n = 1 + Math.floor(r() * 4); for (let i = 0; i < n; i++) place(g, p, add(gold.id), 'base', { token: true }); }
  if (r() < 0.4) { g.players[p].pool.energy += Math.floor(r() * 4); const d = pick(['Fury', 'Calm', 'Mind', 'Body', 'Chaos', 'Order'] as const); g.players[p].pool.power[d] = (g.players[p].pool.power[d] ?? 0) + Math.floor(r() * 3); }
  const mine = g.battlefields.map((b, i) => (b.controller === p ? i : -1)).filter(i => i >= 0);
  const hidden = fast.filter(c => c.keywords.includes('Hidden'));
  if (mine.length && hidden.length && r() < 0.3) place(g, p, add(pick(hidden).id), 'hand', { faceDownAt: pick(mine), hiddenTurn: r() < 0.5 ? g.turn : g.turn - 1 });
  if (r() < 0.2) place(g, p, add(pick(all).id), 'trash');
  g.timestamp++;
  return g;
}

// ---------------------------------------------------------------- oracle

const IDX = [...Array.from({ length: 16 }, (_, i) => i), 900, 901, 950, 951, ...Array.from({ length: 8 }, (_, i) => 1000 + i)];

function accepted(g: GameState, p: PlayerId): Action[] {
  const c: Action[] = [...getLegalActions(g, p)];
  const dests: (number | 'base' | undefined)[] = [undefined, 'base', ...g.battlefields.map((_, i) => i)];
  for (const id in g.objects) {
    const o = g.objects[id];
    if (o.owner === p || o.controller === p) for (const d of dests) c.push({ type: 'playCard', player: p, obj: id, ...(d === undefined ? {} : { destination: d }) });
    if (['base', 'battlefield', 'legendZone', 'runePool'].includes(o.zone)) for (const i of IDX) c.push({ type: 'activate', player: p, obj: id, abilityIndex: i });
    if (o.controller === p && (o.zone === 'base' || o.zone === 'battlefield')) for (const d of dests) if (d !== undefined) c.push({ type: 'move', player: p, units: [id], to: d });
    if (o.owner === p && (o.zone === 'hand' || o.zone === 'championZone')) g.battlefields.forEach((_, i) => c.push({ type: 'hide', player: p, obj: id, battlefieldIndex: i }));
  }
  const seen = new Set<string>(); const out: Action[] = [];
  for (const a of c) { const k = JSON.stringify(a); if (seen.has(k)) continue; seen.add(k); if (validateAction(g, a) === null) out.push(a); }
  return out;
}

function isAdd(g: GameState, a: Action): boolean {
  if (a.type !== 'activate') return false;
  const ref = abilityByIndex(g, a.obj, a.abilityIndex) ?? keywordAbilities(g, a.obj).find(r => r.index === a.abilityIndex);
  return !!ref && ref.ability.kind === 'activated' && !!ref.ability.isAdd;
}

const PLAIN_EVENTS = new Set(['exhaust', 'recycle', 'add', 'activated', 'die', 'killed', 'leaveBoard']);

/** Apply an Add every way its choices allow. Returns the end states, or why it is not plain. */
function plainAdd(g: GameState, p: PlayerId, a: Action & { type: 'activate' }): { states: GameState[] } | { not: string } {
  const out: GameState[] = [];
  const walk = (s: GameState, x: Action, depth: number): string | null => {
    let r: { state: GameState; events: GameEvent[] };
    try { r = applyAction(s, x); } catch (e) { return `throws ${(e as Error).message}`; }
    if (r.events[0]?.type === 'rollback') return null;
    const n = r.state;
    if (n.pending?.inStep && n.pending.player === p && depth < 4) {
      for (const y of getLegalActions(n, p).filter(y => y.type !== 'cancel').slice(0, 8)) { const e = walk(n, y, depth + 1); if (e) return e; }
      return null;
    }
    for (const e of r.events) {
      if (!PLAIN_EVENTS.has(e.type)) return `event ${e.type}`;
      if ((e.type === 'die' || e.type === 'killed' || e.type === 'leaveBoard') && e.obj !== a.obj && !(Array.isArray(e.objs) && (e.objs as ObjId[]).every(o => o === a.obj))) return `event ${e.type} of another object`;
    }
    if (!n.pending || n.pending.inStep || n.pending.kind !== g.pending!.kind || n.pending.player !== p) return 'decision changed';
    if (JSON.stringify(n.chain.map(c => c.id)) !== JSON.stringify(g.chain.map(c => c.id))) return 'chain changed';
    for (const pl of g.players) if (pl.id !== p && JSON.stringify(pl) !== JSON.stringify(n.players[pl.id])) return `player ${pl.id} changed`;
    for (const id in g.objects) {
      if (id === a.obj) continue;
      const o0 = g.objects[id], o1 = n.objects[id];
      if (!o1) return `object ${id} gone`;
      if (JSON.stringify({ ...o0, timestamp: 0 }) !== JSON.stringify({ ...o1, timestamp: 0 })) return `object ${id} changed`;
    }
    const pl0 = g.players[p], pl1 = n.players[p];
    for (const z of ['hand', 'mainDeck', 'championZone', 'banishment'] as const) if (JSON.stringify(pl0[z]) !== JSON.stringify(pl1[z])) return `${z} changed`;
    if (pl0.points !== pl1.points || pl0.xp !== pl1.xp) return 'points/xp changed';
    out.push(n);
    return null;
  };
  const e = walk(g, a, 0);
  return e ? { not: e } : { states: out };
}

const resSig = (g: GameState, p: PlayerId) => JSON.stringify([g.players[p].pool, g.players[p].poolRestricted, g.players[p].runesInPlay.map(r => g.objects[r].exhausted), Object.values(g.objects).filter(o => o.controller === p && o.zone !== 'runePool' && (o.zone === 'base' || o.zone === 'legendZone' || o.zone === 'battlefield')).map(o => `${o.id}${o.exhausted ? 'x' : ''}`)]);
const addSig = (g: GameState, a: Action & { type: 'activate' }) => { const o = g.objects[a.obj]; return o.zone === 'runePool' ? `rune|${o.cardId}|${a.abilityIndex}|${o.exhausted}` : `${a.obj}|${a.abilityIndex}`; };

interface Found { path: Action[]; action: Action; why: string }
const ORACLE = { nodes: 0, adds: 0 };
function search(g: GameState, p: PlayerId, depth: number, budget: { n: number }, seen = new Set<string>(), path: Action[] = []): Found | null {
  if (--budget.n < 0) return null;
  ORACLE.nodes++;
  const acc = accepted(g, p);
  const adds: (Action & { type: 'activate' })[] = [];
  for (const a of acc) {
    if (a.type === 'pass') continue;
    if (isAdd(g, a)) { adds.push(a as Action & { type: 'activate' }); continue; }
    return { path, action: a, why: 'accepted non-Add action' };
  }
  const bySig = new Map<string, Action & { type: 'activate' }>();
  for (const a of adds) if (!bySig.has(addSig(g, a))) bySig.set(addSig(g, a), a);
  const next: [Action, GameState][] = [];
  for (const a of bySig.values()) {
    ORACLE.adds++;
    const r = plainAdd(g, p, a);
    if ('not' in r) return { path, action: a, why: `Add not plain: ${r.not}` };
    for (const s of r.states) next.push([a, s]);
  }
  if (depth <= 0) return null;
  for (const [a, s] of next) {
    const k = resSig(s, p);
    if (seen.has(k)) continue; seen.add(k);
    const f = search(s, p, depth - 1, budget, seen, [...path, a]);
    if (f) return f;
  }
  return null;
}

// ---------------------------------------------------------------- the test

test(`auto-pass property: hasMeaningfulAction agrees with a brute-force oracle on ${N} random pass windows`, () => {
  const stats = { states: 0, falseN: 0, trueN: 0, reasons: {} as Record<string, number>, conservative: [] as string[], ms: 0 };
  const bad: string[] = [];
  let seed = SEED0;
  while (stats.states < N && seed < SEED0 + 2000) {
    let perGame = 0;
    for (const g0 of windows(seed)) {
      if (stats.states >= N || perGame >= 12) break;
      // thin out: every second window of a game, so states spread over turns; every other one is mutated (richer side)
      if ((g0.actionCount + seed) % 2) continue;
      perGame++; stats.states++;
      const g = stats.states % 2 ? mutate(g0, seed) : g0;
      if (!isPassWindow(g, g.pending!.player)) continue;
      const p = g.pending!.player;
      const t0 = performance.now();
      const rep = explainMeaningful(g, p);
      stats.ms += performance.now() - t0;
      const kind = rep.reason.split(':')[0];
      stats.reasons[kind] = (stats.reasons[kind] ?? 0) + 1;
      const tag = `seed ${seed} action ${g.actionCount} ${g.pending!.kind} p${p}`;
      if (!rep.meaningful) {
        stats.falseN++;
        const f = search(g, p, DEPTH, { n: 40 });
        if (f) bad.push(`${tag}: hasMeaningfulAction=false but ${f.why}: ${JSON.stringify(f.action)}${f.path.length ? ` after ${JSON.stringify(f.path)}` : ''}`);
      } else {
        stats.trueN++;
        if (kind === 'play' || kind === 'activate') {
          const acc = accepted(g, p);
          const id = rep.reason.split(':')[1];
          if (!acc.some(a => (a.type === 'playCard' || a.type === 'activate') && a.obj === id && !isAdd(g, a))) bad.push(`${tag}: reason ${rep.reason} but the oracle accepts no such action`);
        } else if (kind === 'add') {
          const [, obj, idx] = rep.reason.split(' ')[0].split(':');
          const r = plainAdd(g, p, { type: 'activate', player: p, obj, abilityIndex: Number(idx) });
          if (!('not' in r)) stats.conservative.push(`${tag}: ${rep.reason} (oracle: plain)`);
        } else if (kind === 'pump') {
          const f = search(g, p, 6, { n: 200 });
          if (!f) bad.push(`${tag}: reason ${rep.reason} but the oracle finds no play after Adds`);
        } else if (kind === 'unsure') stats.conservative.push(`${tag}: ${rep.reason}`);
      }
    }
    seed++;
  }
  if (SHOW || bad.length) console.log(JSON.stringify({ ...stats, oracle: ORACLE, conservative: stats.conservative.length, avgMs: +(stats.ms / Math.max(1, stats.states)).toFixed(1) }), '\n' + stats.conservative.slice(0, 20).join('\n'));
  assert.ok(stats.states >= Math.min(N, 30), `only ${stats.states} pass windows sampled`);
  assert.ok(stats.falseN > 0 && stats.trueN > 0, 'both outcomes occur');
  assert.deepEqual(bad.slice(0, 10), [], `${bad.length} counterexamples`);
});
