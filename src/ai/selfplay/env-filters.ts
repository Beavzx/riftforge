// SELFPLAY: four optional self-play move filters for FactoredEnv (docs/ai/selfplay-action-filters.md, sections 4-7).
//
//   autoAcceptFree  answer "yes" to a whitelisted free "you may" prompt (Gloomist's draw) when nothing can make it bad
//   hideIdleAdds    hide a standalone Add activation (Iron Revenant, Gold, Seals, ...) while nothing offered could spend it
//   dedupOptions    offer one option per group of options that are identical from the acting player's view
//   equipGuard      hide a paid Equip that recycles a rune while the rune deck still delays the curve, when it buys
//                   nothing this turn (exhausted unit in base) or, with a Weaponmaster legend (Azir), is the 2nd this turn
//
// Each returns indices into the sub-choice's options (a subset of `map`, in the same order) and never uses anything the
// acting player can't see. FactoredEnv.choices keeps the unfiltered list whenever a filter would leave nothing.
import type { Action, GameState, ObjId, PlayerId } from '../../engine/types.ts';
import type { ActivatedAbility } from '../../engine/abilities.ts';
import { abilityByIndex, allAbilities, chars } from '../../engine/chars.ts';
import { hiddenIdsFor } from '../../engine/hidden-ids.ts';
import { objectIds } from '../../engine/state.ts';
import { equipCostFor } from '../../engine/play.ts';
import type { SubChoice } from '../env/factored.ts';

const isRune = (a: Action | undefined): boolean => !!a && a.type === 'activate' && (a.abilityIndex === 950 || a.abilityIndex === 951);
const ON_BOARD = new Set(['base', 'battlefield', 'legendZone']);

// ================================================================ 1. autoAcceptFree

/** A whitelisted "you may" prompt that is free and has no downside (checked by hand, see the doc). */
export interface FreeOptional { card: string; prompt: string; why: string }

/** Keep this list short and explicit: a "may" effect is only added after checking its costs and side effects. */
export const FREE_OPTIONALS: FreeOptional[] = [
  { card: 'unl-193-219', prompt: 'Exhaust Gloomist to draw 1?',
    why: 'Vex legend; exhausting it costs nothing (it has no other ability, readies next turn) and the draw is a free card' },
];

/** A free draw is auto-accepted only while the deck holds at least this many cards (burn out: drawing from an empty deck
 *  gives the opponent a point, so a draw is not free near the end of the deck). */
export const MIN_DECK_FOR_FREE_DRAW = 10;

/** Cards under the drawing player's control that make an extra draw bad (checked on the board each time). */
export const DRAW_SENSITIVE_CARDS: Record<string, string> = {
  'rad-069-167': 'Zero Point Inflection (drawing with 9+ cards in hand discards the hand and gives a point away)',
};

/** Index (into c.options) of the "yes" answer if this is a whitelisted free prompt that should be taken now, else -1. */
export function freeAcceptIndex(g: GameState, actor: PlayerId, c: SubChoice): number {
  const d = g.pending;
  if (!d || c.kind !== 'engine' || c.decision !== 'optional' || c.step !== 0 || d.kind !== 'optional' || !d.inStep || d.player !== actor) return -1;
  const src = d.source ? g.objects[d.source] : undefined;
  if (!src || !ON_BOARD.has(src.zone) || src.controller !== actor || src.faceDown) return -1;
  if (!FREE_OPTIONALS.some(f => f.card === src.cardId && f.prompt === d.prompt)) return -1;
  if (g.players[actor].mainDeck.length < MIN_DECK_FOR_FREE_DRAW) return -1;
  // exhausting the source must not cost another use of it (e.g. a legend granted "[T]: ..." by Heartening Soul)
  if (allAbilities(g, src.id).some(r => r.ability.kind === 'activated')) return -1;
  for (const id of objectIds(g)) {
    const o = g.objects[id];
    if (o === undefined) continue;
    if (o.controller === actor && ON_BOARD.has(o.zone) && !o.faceDown && DRAW_SENSITIVE_CARDS[o.cardId]) return -1;
  }
  return c.options.findIndex(o => o.action?.type === 'choose' && o.action.optionIds.length === 1 && o.action.optionIds[0] === 'yes');
}

// ================================================================ 2. hideIdleAdds

/** Cards whose effects make the *side effects* of an Add's cost useful (banishing from a trash, a gear dying, using a gear
 *  ability, ...): while one is visible, every Add stays offered. */
export const ADD_SIDE_EFFECT_CARDS: Record<string, string> = {
  'ven-143-166': 'Master of Shadows (when you banish a card you own)',
  'sfd-075-221': 'Prize of Progress (when you use a gear ability: Gold)',
  'rad-005-167': 'Lingering Animus (enters ready if a friendly gear died this turn: Gold)',
  'rad-130-167': 'Battlefield Armorer (when a friendly gear dies)',
  'ven-114-166': 'Kharox (plays a unit from an opponent\'s trash: banishing denies it)',
  'ven-101-166': 'Gust Monk (banishes from any trash)',
  'unl-148-219': 'Cursed Sarcophagus (banishes units from your trash)',
};

/** Restrictions that only let the Add's resources pay for playing cards of these types. */
const PLAY_ONLY: Record<string, string[]> = { spell: ['Spell'], unit: ['Unit'], gear: ['Gear'], unitOrGear: ['Unit', 'Gear'] };

function addAbility(g: GameState, a: Action | undefined): ActivatedAbility | null {
  if (!a || a.type !== 'activate' || isRune(a)) return null;
  const ref = abilityByIndex(g, a.obj, a.abilityIndex);
  return ref && ref.ability.kind === 'activated' && ref.ability.isAdd ? ref.ability : null;
}

/**
 * Drop standalone Add activations that nothing offered right now could spend. The produced resources stay in the pool
 * until the end of the turn (CR 316.1), but the Add can just as well be activated later, in the window where a play
 * that spends it is offered (Add abilities are Reaction-speed and resolve at once), and the auto-payer uses Add sources
 * itself when a cost can't be paid otherwise. So an Add with no consumer now only pays its cost (exhaust the legend,
 * banish a trash card, kill the Gold) for nothing. Kept whenever in doubt:
 *  - Adds whose own cost includes Energy/Power or that convert (the auto-payer never uses them);
 *  - with 4+ Add sources offered (the auto-payer combines at most 3 when it checks what is affordable);
 *  - while a card from ADD_SIDE_EFFECT_CARDS is visible;
 *  - "play-only" resources (spell / unit / gear / unitOrGear): kept if a play of a matching card type, or a non-Add
 *    activation whose text plays something, is offered, or if the actor's own item is on the chain (it may play a card
 *    for a cost as it resolves);
 *  - any other resource: kept if anything other than pass / end turn is offered, or the chain or a showdown is open
 *    (resolution-time costs, combat triggers).
 */
export function idleAddFilter(g: GameState, actor: PlayerId, c: SubChoice, map: number[]): number[] {
  const d = g.pending;
  if (!d || d.inStep || c.kind !== 'engine' || c.step !== 0 || d.player !== actor) return map;
  const adds = new Map<number, ActivatedAbility>();
  for (const i of map) { const ab = addAbility(g, c.options[i].action); if (ab) adds.set(i, ab); }
  if (!adds.size || adds.size >= 4) return map;
  for (const id of objectIds(g)) {
    const o = g.objects[id];
    if (o === undefined) continue;
    if (!ADD_SIDE_EFFECT_CARDS[o.cardId]) continue;
    const visible = (ON_BOARD.has(o.zone) && !o.faceDown) || o.controller === actor && (o.zone === 'hand' || o.zone === 'championZone' || o.zone === 'facedown');
    if (visible) return map;
  }
  const others = map.filter(i => !adds.has(i) && !isRune(c.options[i].action));
  const ownOnChain = g.chain.some(it => it.controller === actor);
  const hide = new Set<number>();
  for (const [i, ab] of adds) {
    if ((ab.cost.energy ?? 0) > 0 || (ab.cost.power ?? []).length > 0 || ab.convert || !ab.produces) continue;
    const only = ab.produces.only;
    const parts = only ? only.split('|') : [];
    const playOnly = parts.length > 0 && parts.every(p => PLAY_ONLY[p]);
    let used: boolean;
    if (playOnly) {
      const types = new Set(parts.flatMap(p => PLAY_ONLY[p]));
      used = ownOnChain || others.some(k => {
        const a = c.options[k].action;
        if (a?.type === 'playCard') { const t = g.objects[a.obj] ? chars(g, a.obj).type : undefined; return !t || types.has(t); }
        if (a?.type === 'activate') { const r = abilityByIndex(g, a.obj, a.abilityIndex); return !r || r.ability.kind !== 'activated' || /\bplay/i.test(r.ability.text ?? r.ability.label ?? 'play'); }
        return false;
      });
    } else {
      used = g.chain.length > 0 || g.showdown !== null || others.some(k => { const t = c.options[k].action?.type; return t !== 'pass' && t !== 'endTurn'; });
    }
    if (!used) hide.add(i);
  }
  return hide.size ? map.filter(i => !hide.has(i)) : map;
}

// ================================================================ 3. dedupOptions

const ID_RE = /^o\d+$/;
const OWNER_KEY = /^(o\d+)(?![0-9])/;
const ORDERED_DECISIONS = new Set(['chooseOrder', 'orderTriggers']);
/** zones whose position matters or that the actor can't inspect: never merged */
const NO_MERGE_ZONES = new Set(['mainDeck', 'runeDeck', 'setAside', 'chain']);
/** player-state arrays that only record zone membership (already in each object's `zone`) */
const ZONE_ARRAYS = new Set(['hand', 'mainDeck', 'runeDeck', 'trash', 'banishment', 'base', 'runesInPlay', 'championZone']);
/** engine bookkeeping that is history / host-only, not game state that can tell two objects apart */
const SKIP_EX = new Set(['unit', 'hid', 'lastEvents', 'viewKey', 'dirty', 'stepGuard', 'manualPay', 'bfChoice', 'attachCount', 'typeStatics', 'cancelFor']);

const idNum = (id: string): number => { const n = Number(id.slice(1)); return Number.isFinite(n) ? n : Infinity; };

function sortedJson(x: unknown): string {
  return JSON.stringify(x, (_k, v) => {
    if (v instanceof Map) return [...v.entries()].sort();
    if (v && typeof v === 'object' && !Array.isArray(v)) return Object.fromEntries(Object.keys(v).sort().map(k => [k, (v as Record<string, unknown>)[k]]));
    return v;
  });
}

/** Everything about the object itself that the rules can see (internal timestamps excluded). */
function objectSignature(g: GameState, id: ObjId): string {
  const o = g.objects[id];
  const { id: _i, timestamp: _t, derived: _d, modifiers, ...rest } = o;
  const mods = (modifiers ?? []).map(m => { const { timestamp: _mt, id: _mi, ...mr } = m; return sortedJson(mr); }).sort();
  const c = chars(g, id);
  const { mightSources: _ms, ...cr } = c;
  const children: string[] = [];
  for (const k of objectIds(g)) if (g.objects[k]?.attachedTo === id) children.push(k);
  return sortedJson({ rest, mods, chars: cr, children: children.sort() });
}

/**
 * Where the state refers to members of a group (outside their own records and zone lists): one string per reference,
 * the member as '@' and the other members as '#'. Paths keep the index of object arrays (chain items, delayed
 * abilities), so the same role in a different item reads as different. Skips objects hidden from the actor and other
 * players' in-progress answers (ex.unit), so it reads nothing the actor can't see.
 */
function referenceFingerprints(g: GameState, actor: PlayerId, group: ObjId[], hidden: Set<ObjId>): Map<ObjId, string> {
  const set = new Set(group);
  const src = `(?<![A-Za-z0-9])(${group.join('|')})(?![0-9])`;
  const tok = new RegExp(src, 'g'), has = new RegExp(src);
  const refs = new Map<ObjId, string[]>(group.map(x => [x, []]));
  const emit = (path: string, text: string) => {
    const seen = new Set<string>();
    for (const m of text.matchAll(tok)) seen.add(m[1]);
    for (const me of seen) refs.get(me)!.push(path + '=' + text.replace(tok, (_s, x: string) => (x === me ? '@' : '#')));
  };
  const walk = (v: unknown, path: string): void => {
    if (typeof v === 'string') { if (has.test(v)) emit(path, v); return; }
    if (!v || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      const prim = v.every(x => typeof x !== 'object' || x === null);
      v.forEach((x, i) => walk(x, `${path}.${prim ? '*' : i}`));
      return;
    }
    if (v instanceof Map) { walk([...v.entries()], path); return; }
    for (const k of Object.keys(v)) {
      const own = OWNER_KEY.exec(k);
      if (own && hidden.has(own[1])) continue;     // memory of an object the actor can't see ("<obj>#<epoch>:...")
      const val = (v as Record<string, unknown>)[k];
      if (has.test(k)) { emit(path, `{${k}}:${sortedJson(val) ?? ''}`); continue; }
      walk(val, `${path}.${k}`);
    }
  };
  for (const k of Object.keys(g)) {
    if (k === 'cards' || k === 'log' || k === 'objects' || k === 'players' || k === 'pending' || k === 'ex') continue;
    walk((g as Record<string, unknown>)[k], k);
  }
  for (const k of Object.keys(g.ex)) if (!SKIP_EX.has(k)) walk((g.ex as unknown as Record<string, unknown>)[k], `ex.${k}`);
  // the actor's own earlier answers in the play in progress (Falling Star's second target must see the first)
  (g.ex.unit?.actions ?? []).forEach((a, i) => { if (a.player === actor) walk(a, `unit.${i}`); });
  g.players.forEach((pl, i) => { for (const k of Object.keys(pl)) if (!ZONE_ARRAYS.has(k)) walk((pl as unknown as Record<string, unknown>)[k], `players.${i}.${k}`); });
  for (const id of objectIds(g)) if (!set.has(id) && !hidden.has(id) && g.objects[id] !== undefined) walk(g.objects[id], `objects.${id}`);
  const out = new Map<ObjId, string>();
  for (const [x, r] of refs) out.set(x, r.sort().join('\n'));
  return out;
}

/** Object ids an option is about (for choosing the representative of a group). */
function optionObjects(g: GameState, o: SubChoice['options'][number]): ObjId[] {
  const out: ObjId[] = [];
  const take = (v: unknown) => {
    if (typeof v === 'string') { if (ID_RE.test(v) && g.objects[v]) out.push(v); return; }
    if (Array.isArray(v)) for (const x of v) take(x);
    else if (v && typeof v === 'object') for (const x of Object.values(v)) take(x);
  };
  if (o.action) take(o.action); else if (!o.isDone) take(o.id);
  return out.sort((a, b) => idNum(a) - idNum(b));
}

/**
 * Keep one option per group of options that lead to the same game from the actor's point of view: the same action
 * with interchangeable objects swapped (two copies of a card in hand, identical units: same card, controller, zone,
 * location, damage, buffs/counters, modifiers, status flags, current characteristics, attachments, and the same
 * references from the rest of the state — chain targets, delayed effects, memory, combat, reveals). The kept option is
 * the one whose objects have the lowest ids. Objects hidden from the actor, deck cards and payment / damage-assignment
 * sub-choices are never merged.
 */
export function dedupFilter(g: GameState, actor: PlayerId, c: SubChoice, map: number[]): number[] {
  if (map.length < 2 || c.kind === 'payment' || c.kind === 'assignDamage' || ORDERED_DECISIONS.has(c.decision)) return map;
  // while someone else's play can still be cancelled the actor sees the pre-play board (encode/obs.ts observedState)
  if (g.ex.cancelFor !== undefined && g.ex.cancelFor !== actor && g.pending?.inStep && g.ex.unit) return map;
  // cheap pre-check: with every object replaced by its card id, do any two options look alike at all?
  const rough = (i: number) => {
    const o = c.options[i];
    const v = o.action ? o.action : o.isDone ? null : o.id;
    return JSON.stringify(v, (_k, x) => (typeof x === 'string' && ID_RE.test(x) && g.objects[x] ? g.objects[x].cardId : x));
  };
  const roughKeys = map.map(rough);
  if (new Set(roughKeys).size === roughKeys.length) return map;
  // candidate objects: those in options that collide on the rough key
  const counts = new Map<string, number>();
  for (const k of roughKeys) counts.set(k, (counts.get(k) ?? 0) + 1);
  const hidden = hiddenIdsFor(g, actor);
  const cand = new Set<ObjId>();
  map.forEach((i, j) => { if (counts.get(roughKeys[j])! > 1) for (const id of optionObjects(g, c.options[i])) cand.add(id); });
  const mergeable = (id: ObjId) => !hidden.has(id) && !NO_MERGE_ZONES.has(g.objects[id].zone);
  // object classes: same signature, then the same references from the rest of the state
  const bySig = new Map<string, ObjId[]>();
  const sigOf = new Map<ObjId, string>();
  for (const id of cand) {
    if (!mergeable(id)) continue;
    const s = objectSignature(g, id);
    sigOf.set(id, s);
    bySig.set(s, [...(bySig.get(s) ?? []), id]);
  }
  const cls = new Map<ObjId, string>();
  let next = 0;
  for (const [, ids] of bySig) {
    if (ids.length < 2) continue;
    const fp = referenceFingerprints(g, actor, ids, hidden);
    const byFp = new Map<string, number>();
    for (const id of ids) {
      const f = fp.get(id)!;
      if (!byFp.has(f)) byFp.set(f, next++);
      cls.set(id, `#cls${byFp.get(f)}`);
    }
  }
  if (!cls.size) return map;
  const canon = (x: unknown): unknown => (typeof x === 'string' && cls.has(x) ? cls.get(x) : x);
  // an option counts as its object only when it is nothing more than that object
  const plain = (id: string, objIds?: ObjId[]) => !!g.objects[id] && (!objIds || (objIds.length === 1 && objIds[0] === id));
  const keyOf = (i: number): string => {
    const o = c.options[i];
    if (!o.action) return o.isDone ? `done:${o.id}` : `pick:${plain(o.id, o.objIds) ? String(canon(o.id)) : `=${o.id}`}`;
    const a = o.action;
    if (a.type === 'move') return JSON.stringify({ ...a, units: a.units.map(u => String(canon(u))).sort() });
    if (a.type === 'choose') {
      if (a.data !== undefined) return JSON.stringify(a);
      const opts = new Map((g.pending?.options ?? []).map(op => [op.id, op]));
      const ids = a.optionIds.map(id => { const op = opts.get(id); return op && plain(id, op.objIds) ? String(canon(id)) : `=${id}`; });
      return JSON.stringify({ ...a, optionIds: ids.sort() });
    }
    if (a.type === 'activate' || a.type === 'playCard' || a.type === 'hide') {
      if ((a as { payment?: unknown }).payment !== undefined) return JSON.stringify(a);
      return JSON.stringify({ ...a, obj: canon(a.obj) });
    }
    return JSON.stringify(a);
  };
  const best = new Map<string, number>();
  const rank = (i: number) => optionObjects(g, c.options[i]).map(idNum);
  const less = (x: number[], y: number[]) => { for (let k = 0; k < Math.min(x.length, y.length); k++) if (x[k] !== y[k]) return x[k] < y[k]; return x.length < y.length; };
  for (const i of map) {
    const k = keyOf(i);
    const b = best.get(k);
    if (b === undefined || less(rank(i), rank(b))) best.set(k, i);
  }
  if (best.size === map.length) return map;
  const keep = new Set(best.values());
  return map.filter(i => keep.has(i));
}

// ================================================================ 4. equipGuard

/** A recycle only delays the rune curve while the rune deck holds at least this many runes: with 0 or 1 left, the
 *  recycled rune comes back with the next channel (2 a turn), so paying power then costs nothing in later turns. */
export const EQUIP_GUARD_MIN_RUNE_DECK = 2;

/** Legends whose units get Weaponmaster (CR 821.1.c.3: attaching costs the Equip cost minus one power, so Equip [C] is
 *  free): unattached Equipment is picked up for free by the next such unit, so paying a rune for it can wait. */
export const WEAPONMASTER_LEGENDS: Record<string, string> = {
  'sfd-197-221': 'Azir, Emperor of the Sands (Sand Soldiers have Weaponmaster; [1],[T]: a Sand Soldier once an Equipment was played this turn; Guards!, Arise! make more)',
};

/** Cards that can still get the actor's exhausted units out of base this turn (or ready them), so an Equipment on such
 *  a unit may fight this turn. `on` says when the card counts: in play under the actor's control (ready = also not
 *  exhausted), or in the actor's hand / champion zone / own facedown (Azir: only if the actor can pay [4] + Accelerate's
 *  [1] now, else he can't attack this turn). Checked against the 2026-11-30 home pool. */
export const BASE_EXIT_CARDS: Record<string, { why: string; on: ('ready' | 'board' | 'hand' | 'facedown' | 'affordable')[] }> = {
  'sfd-177-221': { why: 'Azir: when he attacks, any of your token units (exhausted ones in base too) may move to his battlefield', on: ['ready', 'affordable'] },
  'ogn-199-298': { why: 'Tideturner (Hidden): swaps itself with a unit you control at another location (a base unit into a battlefield)', on: ['hand', 'facedown'] },
  'sfd-180-221': { why: 'Fiora: a unit of yours that becomes Mighty may be readied for [C] (an Equipment can make it Mighty)', on: ['board', 'hand'] },
};

function baseExitVisible(g: GameState, actor: PlayerId): boolean {
  const pl = g.players[actor];
  let energy = -1;
  for (const id in g.objects) {
    const o = g.objects[id];
    const e = BASE_EXIT_CARDS[o.cardId];
    if (!e) continue;
    const board = (o.zone === 'base' || o.zone === 'battlefield') && o.controller === actor && !o.faceDown;
    const hand = o.owner === actor && (o.zone === 'hand' || o.zone === 'championZone');
    if (board && (e.on.includes('board') || (e.on.includes('ready') && !o.exhausted))) return true;
    if (hand && e.on.includes('hand')) return true;
    if (o.zone === 'facedown' && o.controller === actor && e.on.includes('facedown')) return true;
    if (hand && e.on.includes('affordable')) {
      if (energy < 0) energy = pl.pool.energy + pl.runesInPlay.filter(r => !g.objects[r]?.exhausted).length;
      if (energy >= (g.cards[o.cardId]?.energy ?? 0) + 1) return true;
    }
  }
  return false;
}

/** Would paying this Equip recycle a rune that the rune deck then holds back for turns? (power in the cost, no power
 *  in the pool to pay it, and a rune deck that still delays the curve) */
function equipRecycles(g: GameState, actor: PlayerId, gear: ObjId, unit: ObjId): boolean {
  const pl = g.players[actor];
  if (pl.runeDeck.length < EQUIP_GUARD_MIN_RUNE_DECK) return false;
  const c = equipCostFor(g, actor, gear, unit);
  if (!c || !c.power.length) return false;
  let pool = 0;
  for (const v of Object.values(pl.pool.power)) pool += v ?? 0;
  for (const r of pl.poolRestricted ?? []) if (r.kind === 'power') pool += r.amount;
  return pool === 0;
}

/** Equip activations (ability 900) the actor made this turn (the engine's once-per-turn usage, cleared each turn). */
function equipsThisTurn(g: GameState, actor: PlayerId): number {
  let n = 0;
  for (const k in g.ex.usage) {
    if (!k.endsWith('#act:900')) continue;
    const o = g.objects[k.slice(0, k.indexOf('#'))];
    if (o && o.controller === actor) n += g.ex.usage[k];
  }
  return n;
}

const isEquipAct = (a: Action | undefined, actor: PlayerId): a is Extract<Action, { type: 'activate' }> =>
  !!a && a.type === 'activate' && a.abilityIndex === 900 && a.player === actor;

/**
 * Paid Equips that recycle a rune for nothing this turn. A power cost recycles a rune (payment exhausts a ready rune
 * first, so only the rune itself is lost), and while the rune deck holds 2+ runes that rune is missing from the curve
 * for turns. Hidden, while such an Equip would recycle (no power in the pool, rune deck >= 2):
 *  (a) every player: an Equip onto an exhausted unit in base — it can't move, attack or defend a battlefield this turn,
 *      and the same Equip costs the same next turn (the Equipment stays on the board even if the unit dies), unless a
 *      BASE_EXIT_CARDS card is visible. At the target step those units are hidden; at the main decision the Equip
 *      activation is hidden when every unit it could go on is such a unit;
 *  (b) a player whose legend is in WEAPONMASTER_LEGENDS (Azir): a second Equip activation in the same turn — Weaponmaster
 *      units attach Equipment for free, so a backlog of unattached gear is picked up over the next turns without runes.
 * Free Equips, Equips paid from power already in the pool, and every Equip once the rune deck holds 0-1 runes are kept.
 */
export function equipGuardFilter(g: GameState, actor: PlayerId, c: SubChoice, map: number[]): number[] {
  const d = g.pending;
  if (!d || d.player !== actor || c.kind !== 'engine' || c.step !== 0) return map;
  const idle = (u: ObjId) => { const o = g.objects[u]; return !!o && o.zone === 'base' && o.exhausted; };
  let exit: boolean | null = null;
  const anyExit = () => (exit ??= baseExitVisible(g, actor));
  // the target step of an Equip in progress: "Equip <gear> to" (its chain item is on top, not yet paid)
  if (d.inStep) {
    const top = g.chain[g.chain.length - 1];
    if (d.kind !== 'chooseTargets' || !top || !top.pending || top.abilityIndex !== 900 || top.controller !== actor || top.source !== d.source) return map;
    const hide = new Set<number>();
    for (const i of map) {
      const a = c.options[i].action;
      if (a?.type !== 'choose' || a.optionIds.length !== 1) continue;
      const u = a.optionIds[0];
      if (idle(u) && equipRecycles(g, actor, top.source, u) && !anyExit()) hide.add(i);
    }
    return hide.size ? map.filter(i => !hide.has(i)) : map;
  }
  if (d.kind !== 'mainAction') return map;
  const equips = map.filter(i => isEquipAct(c.options[i].action, actor));
  if (!equips.length) return map;
  const legend = g.objects[g.players[actor].legend];
  const capped = !!legend && !!WEAPONMASTER_LEGENDS[legend.cardId] && equipsThisTurn(g, actor) >= 1;
  const units: ObjId[] = [];
  for (const id in g.objects) {
    const o = g.objects[id];
    if ((o.zone === 'base' || o.zone === 'battlefield') && o.controller === actor && !o.faceDown && !o.attachedTo && chars(g, id).type === 'Unit') units.push(id);
  }
  const hide = new Set<number>();
  for (const i of equips) {
    const gear = (c.options[i].action as Extract<Action, { type: 'activate' }>).obj;
    const targets = units.filter(u => u !== gear);
    if (!targets.length || !targets.every(u => equipRecycles(g, actor, gear, u))) continue;
    if (capped || (targets.every(idle) && !anyExit())) hide.add(i);
  }
  return hide.size ? map.filter(i => !hide.has(i)) : map;
}
