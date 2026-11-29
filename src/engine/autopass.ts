// AUTO-PASS: "does this player have anything to do in this priority/focus window other than pass?"
//
// Scope: the two pass-or-act windows the engine has — `chainResponse` (priority while the chain is open, CR 337-340) and
// `showdownAction` (focus in an open showdown, CR 341-347). Standard moves and hiding are main-phase only (CR 144, 811.2;
// legal.ts canStandardMove / play.ts canHide check `currentWindow === 'main'`), so in these windows the only discretionary
// actions are playing a card (Reaction timing in a chain window; Action or Reaction in a showdown — play.ts timingAllows) and
// activating an ability (same timing rule; Add abilities have Reaction timing, CR 429.2). The main phase is never in scope:
// `hasMeaningfulAction` answers true there, so nothing ever ends a player's turn for them.
//
// Soundness argument (tests/rules/auto-pass.test.ts checks it on random states):
//  - validate() (legal.ts) accepts `playCard` iff some playOptions() entry for that object passes canPlay(), and `activate` iff
//    the ability is in activatableAbilities(). We ask exactly those predicates, per object, so a direct non-pass action that
//    validate() would accept is never missed (we do not rely on topLevelActions' flattened enumeration).
//  - An Add ability (CR 429) resolves at once and keeps priority/focus, so "Add, then pass" differs from "pass" only by what the
//    Add did. Each available Add is simulated with applyAction on a copy: it is resource-only when it emitted nothing any
//    triggered ability reacted to (the engine's own trigger matching, counted by events.ts triggerHitCount — this covers every
//    scripted trigger generically, incl. 'activated' / 'exhaust' / 'recycle' / 'add' / 'die' listeners), the chain, the pending
//    decision and every visible characteristic stayed the same, and the state differs only in resource bookkeeping (pool,
//    the source's exhausted/zone, a recycled rune, a killed token). Anything else, or a simulation we can't classify, counts
//    as meaningful.
//  - "Add, then play" is covered by canAfford (it already counts the pool, runes and up to 3 Add sources), plus a pump search
//    for what auto-pay can't see (4+ Adds, Adds with a resource cost, Adds that enable a play's condition): when a play would be
//    legal with free resources (assumingAffordable) in the current state or after any single Add, the resource-only Adds are
//    applied for real (each alone, energy-only, then all of them) and the direct check is repeated.
import type { Action, GameEvent, GameState, ObjId, PlayerId } from './types.ts';
import { currentWindow, playOptions, canPlay, activatableAbilities, type ActOption } from './play.ts';
import { chars, withCharsMemo } from './chars.ts';
import { assumingAffordable } from './payment.ts';
import { triggerHitCount } from './events.ts';
import { applyAction, getLegalActions } from './game.ts';

/** Is the player's pending decision a pass-or-act window (respond to the chain / showdown focus)? */
export function isPassWindow(g: GameState, p: PlayerId): boolean {
  const d = g.pending;
  if (!d || d.inStep || d.player !== p || g.winner !== null) return false;
  if (d.kind !== 'chainResponse' && d.kind !== 'showdownAction') return false;
  const w = currentWindow(g, p);
  return w === 'chain' || w === 'showdown';
}

export interface MeaningfulReport {
  meaningful: boolean;
  /** why: 'main' | 'play:<obj>' | 'activate:<obj>:<index>' | 'add:<obj>:<index>' (an Add that does more than add resources)
   *  | 'pump:<how>' (a play becomes legal after Adds) | 'unsure:<what>' | 'none' */
  reason: string;
}

/**
 * True if `player` could legally do anything other than pass right now, not counting resource-only Add activations.
 * Always true in the player's main phase (never auto-end a turn); false when the player has no window at all.
 */
export function hasMeaningfulAction(state: GameState, player: PlayerId): boolean {
  return explainMeaningful(state, player).meaningful;
}

export function explainMeaningful(state: GameState, player: PlayerId): MeaningfulReport {
  const w = currentWindow(state, player);
  if (!w) return { meaningful: false, reason: 'none' };
  if (w === 'main') return { meaningful: true, reason: 'main' };
  const direct = withCharsMemo(state, () => directAction(state, player));
  if (direct) return { meaningful: true, reason: direct };
  // Add abilities: anything beyond resources is meaningful; the resource-only ones may still enable a play
  const adds = withCharsMemo(state, () => activatableAbilities(state, player).filter(a => a.ab.isAdd));
  if (!adds.length) return { meaningful: false, reason: 'none' };
  const after: GameState[] = [];
  const seen = new Map<string, GameState[]>();
  for (const a of adds) {
    const sig = addSignature(state, a);
    let res = seen.get(sig);
    if (!res) {
      const r = simulateAdd(state, player, a);
      if (r.kind === 'meaningful') return { meaningful: true, reason: `add:${a.obj}:${a.index}${r.why ? ` (${r.why})` : ''}` };
      if (r.kind === 'unsure') return { meaningful: true, reason: `unsure:${a.obj}:${a.index} ${r.why}` };
      res = r.states;
      seen.set(sig, res);
      after.push(...res);
    }
  }
  // pump: only worth trying when some play/ability is blocked by resources alone (here, or after one Add)
  const blocked = (g: GameState) => withCharsMemo(g, () => assumingAffordable(() => directAction(g, player)));
  if (!blocked(state) && !after.some(s => isPassWindow(s, player) && blocked(s))) return { meaningful: false, reason: 'none' };
  for (const s of after) { const d = isPassWindow(s, player) && withCharsMemo(s, () => directAction(s, player)); if (d) return { meaningful: true, reason: `pump:one:${d}` }; }
  for (const mode of ['energy', 'all'] as const) {
    const s = pumpAll(state, player, mode);
    if (s === 'unsure') return { meaningful: true, reason: `unsure:pump-${mode}` };
    const d = s && isPassWindow(s, player) && withCharsMemo(s, () => directAction(s, player));
    if (d) return { meaningful: true, reason: `pump:${mode}:${d}` };
  }
  return { meaningful: false, reason: 'none' };
}

/** A non-Add play or ability validate() would accept, as a reason string, or null. */
function directAction(g: GameState, p: PlayerId): string | null {
  for (const opt of playOptions(g, p)) if (canPlay(g, p, opt)) return `play:${opt.obj}`;
  for (const a of activatableAbilities(g, p)) if (!a.ab.isAdd) return `activate:${a.obj}:${a.index}`;
  return null;
}

/** Interchangeable Adds simulate alike: the two basic rune abilities depend only on the rune's card and readiness. */
function addSignature(g: GameState, a: ActOption): string {
  const o = g.objects[a.obj];
  if (o.zone === 'runePool' && (a.index === 950 || a.index === 951)) return `rune|${o.cardId}|${a.index}|${o.exhausted ? 1 : 0}`;
  return `obj|${a.obj}|${a.index}`;
}

type SimResult = { kind: 'resource'; states: GameState[] } | { kind: 'meaningful'; why?: string } | { kind: 'unsure'; why: string };

const MAX_BRANCH = 6, MAX_DEPTH = 4;

/** Activate one Add on a copy (answering any in-step choice it asks, every way up to a cap) and classify the result. */
export function simulateAdd(g: GameState, p: PlayerId, a: ActOption): SimResult {
  const act: Action = { type: 'activate', player: p, obj: a.obj, abilityIndex: a.index };
  const out: GameState[] = [];
  const walk = (s: GameState, x: Action, depth: number): string | null => {
    const hits0 = triggerHitCount();
    let r: { state: GameState; events: GameEvent[] };
    try { r = applyAction(s, x); } catch (e) { return `throws: ${(e as Error).message}`; }
    const hits = triggerHitCount() - hits0;
    if (r.events[0]?.type === 'rollback') return null;                 // could not be paid after all: not a real option
    const n = r.state;
    if (n.pending?.inStep && n.pending.player === p) {
      if (depth >= MAX_DEPTH) return 'too many choices';
      const answers = getLegalActions(n, p).filter(y => y.type !== 'cancel');
      if (!answers.length) return 'no answer';
      if (answers.length > MAX_BRANCH) return 'too many answers';
      for (const y of answers) { const e = walk(n, y, depth + 1); if (e) return e; }
      return null;
    }
    // the replay of a unit re-runs it from its base, so the last call's count covers the whole activation
    if (hits > 0) return `!triggered ${hits}`;
    const why = resourceOnlyDiff(g, n, p, a.obj);
    if (why) return `!${why}`;
    out.push(n);
    return null;
  };
  const e = walk(g, act, 0);
  if (e) return e.startsWith('!') ? { kind: 'meaningful', why: e.slice(1) } : { kind: 'unsure', why: e };
  return { kind: 'resource', states: out };
}

/** Apply resource-only Adds until none is left ('energy': only exhaust-for-energy style Adds that keep the source in play). */
function pumpAll(g0: GameState, p: PlayerId, mode: 'energy' | 'all'): GameState | null | 'unsure' {
  let g = g0;
  for (let guard = 0; guard < 64; guard++) {
    const adds = withCharsMemo(g, () => activatableAbilities(g, p).filter(a => a.ab.isAdd && (mode === 'all' || energyOnly(a))))
      .sort((x, y) => x.index - y.index || (x.obj < y.obj ? -1 : 1));     // runes: exhaust (950) before recycle (951)
    if (!adds.length) return g;
    const r = simulateAdd(g, p, adds[0]);
    if (r.kind !== 'resource') return 'unsure';     // classified resource-only from g0 before; a change here is unexpected
    if (!r.states.length) return g;
    g = r.states[0];
  }
  return 'unsure';
}

function energyOnly(a: ActOption): boolean {
  if (a.index === 950) return true;
  const c = a.ab.cost;
  return !!c.exhaustSelf && !(c.extra?.length) && !(c.power?.length) && !(c.energy) && !!a.ab.produces && !(a.ab.produces.power?.length);
}

// ---------------------------------------------------------------- resource-only check

/** Fields of the Add's own source that paying its cost may change (exhaust it, recycle it, kill it). */
const SOURCE_FIELDS = new Set(['exhausted', 'zone', 'epoch', 'timestamp', 'battlefieldIndex', 'enteredThisTurn', 'movedThisTurn']);

/**
 * Null if `after` differs from `before` only in resource bookkeeping of player p's Add from `src`; else what else changed.
 * Allowed: p's pool and restricted pool; `src` exhausted / moved to the rune deck / trash / gone (a killed token); engine
 * counters (log, timestamps, action count, event batch ids, once-per-turn use of that ability, passes in succession reset
 * — CR 337.2/347.2.a: an Add is still an item, so the other player gets the window again, which only helps them).
 */
export function resourceOnlyDiff(before: GameState, after: GameState, p: PlayerId, src: ObjId): string | null {
  if (after.winner !== before.winner) return 'game result';
  const d0 = before.pending, d1 = after.pending;
  if (!d1 || d1.inStep || d1.kind !== d0?.kind || d1.player !== d0.player) return 'decision changed';
  if (after.chain.length !== before.chain.length || after.chain.some((c, i) => c.id !== before.chain[i].id)) return 'chain changed';
  if ((after.triggerQueue as unknown[]).length) return 'trigger queued';
  // visible characteristics (statics that read runes / exhaustion / the pool would show here)
  for (const id in before.objects) {
    const o = before.objects[id];
    if (id === src || !(o.zone === 'base' || o.zone === 'battlefield' || o.zone === 'legendZone')) continue;
    if (!after.objects[id]) return `object ${id} gone`;
    if (charsKey(before, id) !== charsKey(after, id)) return `characteristics of ${id}`;
  }
  const gone = !after.objects[src];
  if (gone && !before.objects[src]?.isToken) return 'source left the game';
  const moved = gone || after.objects[src].zone !== before.objects[src]?.zone;
  const a = normalize(before, p, src, gone, moved), b = normalize(after, p, src, gone, moved);
  const path = firstDiff(a, b, '$');
  return path ? `state ${path}` : null;
}

function charsKey(g: GameState, id: ObjId): string {
  try { const c = withCharsMemo(g, () => chars(g, id)); return `${c.might}|${[...c.keywords.entries()].sort().join(',')}|${c.type}|${c.controller}`; }
  catch { return 'err'; }
}

function normalize(g: GameState, p: PlayerId, src: ObjId, gone: boolean, moved: boolean): unknown {
  const s = { ...g } as Record<string, unknown>;
  for (const k of ['log', 'actionCount', 'timestamp', 'pending']) delete s[k];
  s.players = g.players.map(pl => {
    const c = { ...pl } as Record<string, unknown>;
    if (pl.id === p) { delete c.pool; delete c.poolRestricted; }
    for (const z of ['runesInPlay', 'runeDeck', 'trash', 'base', 'banishment', 'mainDeck', 'hand']) c[z] = (pl[z as keyof typeof pl] as ObjId[]).filter(x => x !== src);
    return c;
  });
  const objs: Record<string, unknown> = {};
  for (const [id, o] of Object.entries(g.objects)) {
    // a source that changed zones (recycled rune, killed gear) is a new object (CR 124): only its identity is compared
    if (id === src) { const c: Record<string, unknown> = {}; for (const [k, v] of Object.entries(o)) if (moved ? k === 'cardId' || k === 'owner' : !SOURCE_FIELDS.has(k)) c[k] = v; objs[id] = gone ? undefined : c; continue; }
    objs[id] = o;
  }
  s.objects = objs;
  if (g.showdown) s.showdown = { ...g.showdown, passes: [] };
  const ex = { ...g.ex } as Record<string, unknown>;
  for (const k of ['unit', 'passes', 'dirty', 'lastEvents', 'hid', 'stepGuard', 'cancelFor', 'viewKey']) delete ex[k];
  ex.usage = Object.fromEntries(Object.entries(g.ex.usage).filter(([k]) => !k.startsWith(`${src}#`)));
  // per-turn history counters a cost bumps (a killed Gold: gearDied / permanentsDied). They are read only by conditions checked
  // later this turn — at a play or ability (which needs a window of its own, where the Add can be used first) or by a trigger's
  // "if" (the documented limit, docs/auto-decisions.md AP-L2). Every other counter must stay the same.
  ex.counts = Object.fromEntries(Object.entries(g.ex.counts).filter(([k]) => k !== '__itemSeq' && !/^(units|gear|permanents)Died:\d$|^(energy|power)Spent:\d$/.test(k)));
  ex.memo = Object.fromEntries(Object.entries(g.ex.memo ?? {}).filter(([k]) => k !== '__batch' && k !== '__batchType' && k !== '__rolledBack' && k !== '__mighty'));   // __mighty: cleanup's
  // Mighty bookkeeping (R-11) — a real change of Mighty status shows in the characteristics check above
  s.ex = ex;
  return s;
}

function firstDiff(a: unknown, b: unknown, path: string): string | null {
  if (a === b) return null;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return (a === undefined && b === undefined) ? null : path;
  if (Array.isArray(a) !== Array.isArray(b)) return path;
  const ka = Object.keys(a as object).filter(k => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b as object).filter(k => (b as Record<string, unknown>)[k] !== undefined);
  if (ka.length !== kb.length) return `${path}{keys}`;
  for (const k of ka) { const d = firstDiff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`); if (d) return d; }
  return null;
}
