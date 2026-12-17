// epyc-3 WP2 (docs/ai/epyc-3-spec.md §4.3): card effect features read from the engine's card scripts.
//
//   nice -n 19 npx tsx tools/card-effects.ts            -> data/card-effect-features.json (+ coverage summary on stdout)
//   nice -n 19 npx tsx tools/card-effects.ts --check    -> exit 1 if the committed JSON differs from a fresh extraction
//
// Per card, the script's declarative ability fields (kind, trigger event, targets, costs, flags, static mods, cost mods, rules)
// are read directly. Effect closures are run against a stub ctx (never a real GameState): every state-changing Ctx method is
// recorded as a "verb" with its numeric argument; queries get fixed answers from a small fixed world (a friendly and an enemy
// unit at battlefield 0, gear, hand, trash, deck, runes, two battlefields, one chain item). Each effect runs under a few fixed
// variants (may/mayPay yes and no; situational yes/no queries true and inverted; each "choose one" option) and the union is
// taken. Delayed, reflexive and granted abilities referenced by key are followed once per card.
//
// Deterministic: fixed answers, a fresh stub world per run, cards in sorted id order, outputs rounded to 1e-6. Read-only use
// of the engine: the tool imports src/engine/index.ts only to register the scripts, and never writes to the registry.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import '../src/engine/index.ts';
import { getScript, getDelayed, getGrant } from '../src/cards/registry.ts';
import { Ctx } from '../src/engine/context.ts';
import type { Ability, CostSpec, Effect, Mode, StaticMods, TargetSpec } from '../src/engine/abilities.ts';
import type { CardDef } from '../src/engine/types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
export const OUT_FILE = join(ROOT, 'data/card-effect-features.json');
export const FORMAT_VERSION = 1;
const CALL_LIMIT = 300;
const DEBUG = process.env.CARD_FX_DEBUG;

// ---------------------------------------------------------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------------------------------------------------------

const KINDS = ['spell', 'triggered', 'activated', 'static', 'replacement', 'costMod', 'playRule', 'rule', 'asPlay', 'playFrom', 'movePermission'] as const;
const ON_GROUPS = ['play', 'die', 'attack', 'defend', 'conquer', 'hold', 'move', 'turnStep', 'damage', 'other'] as const;
const ON_MAP: Record<string, typeof ON_GROUPS[number]> = {
  play: 'play', die: 'die', killed: 'die', attack: 'attack', unitsAttack: 'attack', playerAttack: 'attack', defend: 'defend',
  playerDefend: 'defend', conquer: 'conquer', hold: 'hold', move: 'move', beginningPhase: 'turnStep', mainStart: 'turnStep',
  endOfTurn: 'turnStep', damage: 'damage',
};
const TGT_KINDS = ['unit', 'gear', 'card', 'battlefield', 'chainItem', 'destination', 'other'] as const;
/** effect verbs with their own column (the value rule is in `finish`) */
const VERB_COLS = ['draw', 'deal', 'dealSplit', 'kill', 'banish', 'recycle', 'returnToHand', 'recall', 'ready', 'exhaust', 'stun',
  'buff', 'mightUp', 'mightDown', 'keyword', 'token', 'channel', 'points', 'discard', 'burn', 'look', 'move', 'counter', 'delay',
  'play', 'xp', 'add', 'control', 'fight', 'prevent', 'attach', 'toHand', 'otherVerb'] as const;

export const NAMES: string[] = [
  'fx:scripted', 'fx:nAbilities', 'fx:extractMiss',
  ...KINDS.map(k => `fx:kind:${k}`),
  ...ON_GROUPS.map(k => `fx:on:${k}`),
  'fx:oncePerTurn', 'fx:optional', 'fx:deathknell', 'fx:isAdd', 'fx:reaction', 'fx:modes',
  'fx:req:legion', 'fx:req:level', 'fx:req:empowered', 'fx:req:mighty',
  ...TGT_KINDS.map(k => `fx:tgt:${k}`), 'fx:tgt:harm', 'fx:tgt:help', 'fx:tgt:fromHand', 'fx:tgt:fromTrash', 'fx:tgt:multi', 'fx:tgt:split',
  'fx:act:energy', 'fx:act:power', 'fx:act:exhaustSelf', 'fx:act:extra',
  'fx:st:might', 'fx:st:keywords', 'fx:st:others', 'fx:st:untargetable', 'fx:st:dynamic',
  'fx:cost:discount', 'fx:cost:increase', 'fx:cost:selfOnly', 'fx:rule:any',
  'fx:addlCost', 'fx:entersReady',
  ...VERB_COLS.map(v => `fx:${v}`),
];

/** Ctx method -> verb column ('' = a verb without its own column: counts for coverage and sets fx:otherVerb) */
const VERBS: Record<string, string> = {
  deal: 'deal', dealEach: 'deal', dealSplit: 'deal', kill: 'kill', banish: 'banish', recycle: 'recycle', returnToHand: 'returnToHand',
  recall: 'recall', ready: 'ready', exhaust: 'exhaust', stun: 'stun', buff: 'buff', giveMight: 'might', doubleMight: 'might',
  giveKeyword: 'keyword', createToken: 'token', channel: 'channel', gainPoints: 'points', scorePoint: 'points', discard: 'discard',
  discardCards: 'discard', draw: 'draw', drawCard: 'draw', burn: 'burn', lookTop: 'look', predict: 'look', revealTop: 'look',
  revealUntil: 'look', reveal: 'look', revealHand: 'look', move: 'move', swapLocations: 'move', counter: 'counter',
  counterReturn: 'counter', delay: 'delay', play: 'play', allowPlay: 'play', gainXp: 'xp', add: 'add', takeControl: 'control',
  takeControlOfItem: 'control', fight: 'fight', prevent: 'prevent', attach: 'attach', detach: 'attach', toHand: 'toHand',
  heal: '', setMight: '', removeKeyword: '', grant: '', untargetable: '', toZone: '', toDeck: '', empower: '', disempower: '',
  addTag: '', spendXp: '', spendBuff: '', losePoints: '', extraTurn: '', winGame: '', becomeCopy: '', becomeUnit: '',
  stopBeingUnit: '', replaceBattlefield: '', swapBackBattlefield: '', addBattlefield: '', reflexive: '', addLegend: '',
  activateTriggers: '', emit: '', addPlayCost: '', banishAfterResolve: '', swapMight: '', pay: '', payResolved: '',
};

// ---------------------------------------------------------------------------------------------------------------------------
// Stub world
// ---------------------------------------------------------------------------------------------------------------------------

interface Variant { may: boolean; flip: boolean; modeIdx: number }
type KeyRef = [string, Record<string, unknown>];
interface Rec { verbs: Map<string, number[]>; tgts: TargetSpec[]; keys: KeyRef[]; maxOptions: number; mayCalled: boolean; modeCalled: boolean; calls: number; queried: Set<string> }
const newRec = (): Rec => ({ verbs: new Map(), tgts: [], keys: [], maxOptions: 0, mayCalled: false, modeCalled: false, calls: 0, queried: new Set() });
function note(r: Rec, verb: string, n = 1): void { const a = r.verbs.get(verb) ?? []; a.push(n); r.verbs.set(verb, a); }

const STUB_UNIT: CardDef = { id: 'stub-unit', name: 'Stub Unit', type: 'Unit', supertypes: [], tags: ['Mech'], domains: ['Fury'], energy: 3, power: 1, might: 3, keywords: [], text: '', set: 'stub', rarity: 'Common' } as CardDef;
const STUB_SPELL: CardDef = { ...STUB_UNIT, id: 'stub-spell', name: 'Stub Spell', type: 'Spell', might: null, tags: [] } as CardDef;
const STUB_GEAR: CardDef = { ...STUB_UNIT, id: 'stub-gear', name: 'Stub Gear', type: 'Gear', might: null, tags: [] } as CardDef;
const STUB_BF: CardDef = { ...STUB_UNIT, id: 'stub-bf', name: 'Stub Battlefield', type: 'Battlefield', might: null, energy: null, power: null, tags: [] } as CardDef;
const STUB_RUNE: CardDef = { ...STUB_UNIT, id: 'stub-rune', name: 'Stub Rune', type: 'Rune', might: null, energy: null, power: null, tags: [] } as CardDef;
const STUB_LEGEND: CardDef = { ...STUB_UNIT, id: 'stub-legend', name: 'Stub Legend', type: 'Legend', might: null, energy: null, power: null, tags: [] } as CardDef;

type Loc = 'base' | number;
interface WObj { id: string; cardId: string; owner: 0 | 1; controller: 0 | 1; zone: string; loc: Loc | null; battlefieldIndex?: number; attachedTo?: string }

/** The fixed world: self (o1) plus friendly/enemy units and gear, hand, trash, deck, battlefields, runes, legends. */
function world(card: CardDef, activeIn: string | undefined, flip: boolean) {
  const typeZone = card.type === 'Spell' ? 'chain' : card.type === 'Battlefield' ? 'battlefield' : card.type === 'Legend' ? 'legendZone' : card.type === 'Rune' ? 'runes' : 'board';
  // an ability active only in another zone (trash, hand, ...) sees its card there
  const selfZone = activeIn && activeIn !== 'board' && activeIn !== 'any' ? activeIn : typeZone;
  // units are at battlefield 0 (at base in the inverted variant), gear at base (at battlefield 0 in the inverted variant)
  const selfLoc: Loc | null = selfZone !== 'board' && selfZone !== 'battlefield' ? null
    : card.type === 'Battlefield' ? 0 : card.type === 'Gear' ? (flip ? 0 : 'base') : (flip ? 'base' : 0);
  const L: WObj[] = [
    { id: 'o1', cardId: card.id, owner: 0, controller: 0, zone: selfZone, loc: selfLoc },
    { id: 'o2', cardId: 'stub-unit', owner: 0, controller: 0, zone: 'board', loc: 0 },
    { id: 'o3', cardId: 'stub-unit', owner: 1, controller: 1, zone: 'board', loc: 0 },
    { id: 'o4', cardId: 'stub-gear', owner: 0, controller: 0, zone: 'board', loc: 'base', attachedTo: card.type === 'Gear' ? undefined : 'o2' },
    { id: 'o5', cardId: 'stub-gear', owner: 1, controller: 1, zone: 'board', loc: 'base' },
    { id: 'o6', cardId: 'stub-unit', owner: 0, controller: 0, zone: 'hand', loc: null },
    { id: 'o7', cardId: 'stub-spell', owner: 0, controller: 0, zone: 'hand', loc: null },
    { id: 'o8', cardId: 'stub-unit', owner: 0, controller: 0, zone: 'trash', loc: null },
    { id: 'o9', cardId: 'stub-spell', owner: 0, controller: 0, zone: 'trash', loc: null },
    { id: 'o10', cardId: 'stub-unit', owner: 0, controller: 0, zone: 'mainDeck', loc: null },
    { id: 'o11', cardId: 'stub-spell', owner: 0, controller: 0, zone: 'mainDeck', loc: null },
    { id: 'o12', cardId: 'stub-gear', owner: 0, controller: 0, zone: 'mainDeck', loc: null },
    { id: 'o13', cardId: card.type === 'Battlefield' ? card.id : 'stub-bf', owner: 0, controller: 0, zone: 'battlefield', loc: 0, battlefieldIndex: 0 },
    { id: 'o14', cardId: 'stub-bf', owner: 1, controller: 1, zone: 'battlefield', loc: 1, battlefieldIndex: 1 },
    { id: 'o15', cardId: 'stub-rune', owner: 0, controller: 0, zone: 'runes', loc: null },
    { id: 'o16', cardId: 'stub-rune', owner: 0, controller: 0, zone: 'runes', loc: null },
    { id: 'o17', cardId: card.type === 'Legend' ? card.id : 'stub-legend', owner: 0, controller: 0, zone: 'legendZone', loc: null },
    { id: 'o18', cardId: 'stub-legend', owner: 1, controller: 1, zone: 'legendZone', loc: null },
    { id: 'o19', cardId: 'stub-unit', owner: 1, controller: 1, zone: 'hand', loc: null },
    { id: 'o20', cardId: 'stub-unit', owner: 1, controller: 1, zone: 'trash', loc: null },
    { id: 'o21', cardId: 'stub-unit', owner: 0, controller: 0, zone: 'board', loc: 'base' },
    { id: 'o22', cardId: 'stub-unit', owner: 1, controller: 1, zone: 'board', loc: 1 },
    { id: 'o23', cardId: 'stub-spell', owner: 1, controller: 1, zone: 'trash', loc: null },
    { id: 'o24', cardId: 'stub-rune', owner: 0, controller: 0, zone: 'runeDeck', loc: null },
    { id: 'o25', cardId: 'stub-unit', owner: 0, controller: 0, zone: 'board', loc: 0 },
    { id: 'o26', cardId: 'stub-unit', owner: 1, controller: 1, zone: 'board', loc: 0 },
    // what createToken returns
    { id: 'o30', cardId: 'stub-unit', owner: 0, controller: 0, zone: 'board', loc: 'base' },
    { id: 'o31', cardId: 'stub-unit', owner: 0, controller: 0, zone: 'board', loc: 'base' },
    { id: 'o32', cardId: 'stub-unit', owner: 0, controller: 0, zone: 'board', loc: 'base' },
  ];
  return L;
}

function cardOf(db: Record<string, CardDef>, id: string): CardDef | undefined {
  return db[id] ?? ({ 'stub-unit': STUB_UNIT, 'stub-spell': STUB_SPELL, 'stub-gear': STUB_GEAR, 'stub-bf': STUB_BF, 'stub-rune': STUB_RUNE, 'stub-legend': STUB_LEGEND } as Record<string, CardDef>)[id];
}

class Limit extends Error {}

/** Might of the stub units (different values, so "less Might than" comparisons can pass) */
const MIGHT: Record<string, number> = { o2: 3, o3: 4, o21: 5, o22: 2, o25: 2, o26: 6 };

/** Methods the stub knows. The test checks that every Ctx.prototype method is either here or a verb. */
export const STUB_QUERIES = new Set<string>();

interface StubOpts { card: CardDef; db: Record<string, CardDef>; rec: Rec; v: Variant; targets: string[][]; mode?: string; ev: Record<string, unknown>; specs: TargetSpec[]; activeIn?: string; data?: Record<string, unknown> }

function makeStub(o: StubOpts): Ctx {
  const { card, db, rec, v } = o;
  const objs = world(card, o.activeIn, v.flip);
  const byId = new Map(objs.map(x => [x.id, x]));
  const isBfCard = card.type === 'Battlefield';
  const cardDef = (id: string) => { const w = byId.get(id); return w ? cardOf(db, w.cardId) : undefined; };
  const typeOf = (id: string) => (id === 'o1' && card.additionalTypes?.includes('Unit') ? 'Unit' : cardDef(id)?.type ?? 'Unit');
  const isUnitId = (id: string) => { const w = byId.get(id); return !!w && (typeOf(id) === 'Unit' || !!cardOf(db, w.cardId)?.additionalTypes?.includes('Unit')); };
  const isGearId = (id: string) => { const w = byId.get(id); return !!w && (typeOf(id) === 'Gear' || !!cardOf(db, w.cardId)?.additionalTypes?.includes('Gear')); };
  const onBoardId = (id: string) => { const w = byId.get(id); return !!w && (w.zone === 'board' || w.zone === 'battlefield' || (id === 'o1' && !o.activeIn && w.zone !== 'chain')); };
  const mightOf = (id: string) => MIGHT[id] ?? cardDef(id)?.might ?? 3;
  const unitIds = () => objs.filter(x => x.zone === 'board' && isUnitId(x.id)).map(x => x.id);
  const gearIds = () => objs.filter(x => x.zone === 'board' && isGearId(x.id)).map(x => x.id);
  const locOf = (id: string): Loc | null => byId.get(id)?.loc ?? null;
  const flip = (b: boolean) => (v.flip ? !b : b);
  const memo = new Map<string, unknown>();
  const chainItem = { id: 'c1', kind: card.type === 'Spell' ? 'spell' : 'ability', source: 'o1', controller: 0, targets: o.targets, choices: {} as Record<string, unknown>, mode: o.mode, fromHidden: false, label: card.name };
  const enemyItem = { id: 'c2', kind: 'spell', source: 'o19', controller: 1, targets: [['o2']], choices: {}, fromHidden: false, label: 'Enemy spell' };
  const players = [0, 1].map(p => ({
    id: p, name: `P${p}`, points: 3, xp: 2, legend: p === 0 ? 'o17' : 'o18',
    hand: objs.filter(x => x.zone === 'hand' && x.owner === p).map(x => x.id).slice(0, v.flip ? 1 : 9),
    trash: objs.filter(x => x.zone === 'trash' && x.owner === p).map(x => x.id),
    mainDeck: objs.filter(x => x.zone === 'mainDeck' && x.owner === p).map(x => x.id),
    runesInPlay: objs.filter(x => x.zone === 'runes' && x.owner === p).map(x => x.id),
    runeDeck: objs.filter(x => x.zone === 'runeDeck' && x.owner === p).map(x => x.id), banishment: [], championZone: [], facedown: [], pool: { energy: 0, power: [] },
  }));
  const gObjects: Record<string, unknown> = {};
  const writes = (id: string) => ({
    set(t: Record<string, unknown>, k: string, val: unknown) {
      if (k === 'exhausted') note(rec, val ? 'exhaust' : 'ready'); else if (k !== 'counters') note(rec, `other:set:${k}`);
      t[k] = val; return true;
    },
    get(t: Record<string, unknown>, k: string) { return id === 'o1' && k === 'zone' ? byId.get('o1')!.zone : t[k]; },
  });
  for (const w of objs) gObjects[w.id] = new Proxy({
    id: w.id, cardId: w.cardId, owner: w.owner, controller: w.controller, zone: w.zone, battlefieldIndex: w.battlefieldIndex ?? (typeof w.loc === 'number' ? w.loc : undefined),
    exhausted: false, faceDown: false, damage: 1, counters: {}, attachedTo: w.attachedTo, modifiers: [], enteredThisTurn: false, timestamp: 1, epoch: 0,
  } as Record<string, unknown>, writes(w.id));
  const g = {
    version: 1, seed: 1, rng: 1, nextObj: 100, timestamp: 100, cards: new Proxy(db, { get: (t, k: string) => t[k] ?? cardOf(db, k) }),
    objects: gObjects, players, battlefields: [{ objId: 'o13', controller: 0, contested: false }, { objId: 'o14', controller: 1, contested: false }],
    turn: 3, activePlayer: 0, firstPlayer: 0, phase: 'main', priority: 0, chain: [chainItem, enemyItem], showdown: null, pending: null,
    triggerQueue: [], winner: null, log: [], actionCount: 0, mode: '1v1', victoryScore: 8,
    ex: { counts: {}, usage: {}, delayed: [], turnFacts: {}, playedThisTurn: { 0: ['o2', 'o21'], 1: ['o3', 'o23'] }, extraTurns: [], extraLegends: {}, tasks: [], passes: [], unit: null },
  };
  // the event's object: me (o1), or another friendly unit (o2) in the inverted variant; its last-known info answers "yes"
  const lki = new Proxy({ loc: 0, controller: 0, owner: 0, might: 3, cardId: 'stub-unit', type: 'Unit', epoch: 0, id: v.flip ? 'o2' : 'o1' } as Record<string, unknown>, { get: (t, k: string) => (k in t ? t[k] : !v.flip) });
  const evObj: Record<string, unknown> = { ...o.ev, obj: v.flip ? 'o2' : 'o1', lki };
  const pickCands = (spec: TargetSpec): string[] => candidates(spec, objs, byId, card, isUnitId, isGearId);
  const resolveTargets = (spec: TargetSpec): string[] => {
    let c = pickCands(spec);
    const f = spec.filter;
    if (f) { const ok = c.filter(id => { try { return f(stub, id); } catch (e) { if (e instanceof Limit) throw e; return false; } }); if (ok.length) c = ok; }
    const n = Math.max(1, Math.min(spec.max ?? 1, 2));
    const fresh = c.filter(id => !o.targets.flat().includes(id));
    if (fresh.length) c = [...fresh, ...c.filter(id => !fresh.includes(id))];
    if (spec.sameLocation && c.length > 1) { const l = locOf(c[0]); c = c.filter(id => locOf(id) === l); }
    return c.slice(0, n);
  };
  const ids = (x: unknown): string[] => (x == null ? [] : Array.isArray(x) ? (x as string[]).filter(Boolean) : [x as string]);
  const verb = (name: string, n = 1) => { const col = VERBS[name]; if (col === undefined) throw new Error(`unclassified verb ${name}`); note(rec, col === '' ? `other:${name}` : col, n); };

  const M: Record<string, (...a: any[]) => unknown> = {
    // ---- identity / info
    opponents: () => [1], isOpponent: (p: number) => p === 1, obj: (id: string) => gObjects[id], exists: (id: unknown) => typeof id === 'string' && id in gObjects,
    name: (id: string) => cardDef(id)?.name ?? 'Stub', chars: (id: string) => charsOf(id), might: (id: string) => mightOf(id),
    rawMight: (id: string) => (isUnitId(id) ? mightOf(id) : cardDef(id)?.might ?? null), has: (id: string, kw: string) => flip((cardDef(id)?.keywords ?? []).some(k => k.startsWith(kw))),
    kw: () => (v.flip ? 0 : 2),
    isUnit: (id: string) => isUnitId(id), isGear: (id: string) => isGearId(id), isEquipment: (id: string) => isGearId(id) && !!cardDef(id)?.keywords?.some(k => k.startsWith('Equip')) || id === 'o4',
    type: (id: string) => typeOf(id), tags: (id: string) => cardDef(id)?.tags ?? [], hasTag: (id: string, t: string) => flip((cardDef(id)?.tags ?? []).includes(t)),
    isChampion: (id: string) => flip(!!cardDef(id)?.supertypes?.includes('Champion')), isToken: (id: string) => flip(false),
    ctrl: (id: string) => byId.get(id)?.controller ?? 0, owner: (id: string) => byId.get(id)?.owner ?? 0,
    isEnemy: (id: string) => byId.get(id)?.controller === 1, isFriendly: (id: string) => byId.get(id)?.controller === 0,
    onBoard: (id: string) => onBoardId(id), sourceSame: () => flip(true), loc: (id: string) => (isBfCard && id === 'o1' ? null : locOf(id)),
    here: () => (isBfCard ? 0 : locOf('o1')), bfIndex: () => (isBfCard ? 0 : -1), atBattlefield: (id: string) => typeof locOf(id) === 'number',
    sameLocation: (a: string, b: string) => flip(locOf(a) === locOf(b)), isHere: (id: string) => flip(locOf(id) === 0),
    units: (f?: (id: string) => boolean) => unitIds().filter(u => !f || f(u)),
    unitsAt: (l: Loc, f?: (id: string) => boolean) => unitIds().filter(u => locOf(u) === l && (!f || f(u))),
    enemyUnits: (f?: (id: string) => boolean) => unitIds().filter(u => byId.get(u)!.controller === 1 && (!f || f(u))),
    friendlyUnits: (f?: (id: string) => boolean) => unitIds().filter(u => byId.get(u)!.controller === 0 && (!f || f(u))),
    gear: (f?: (id: string) => boolean) => gearIds().filter(u => !f || f(u)), attachments: (u: string) => objs.filter(x => x.attachedTo === u).map(x => x.id),
    battlefields: () => [0, 1], bfController: (bf: number) => (bf === 0 || v.flip ? 0 : 1), controls: (bf: number, p = 0) => flip((bf === 0 ? 0 : 1) === p),
    controlledBattlefields: (p = 0) => (p === 0 ? (v.flip ? [0, 1] : [0]) : [1]), bfCard: (bf: number) => (bf === 0 ? 'o13' : 'o14'), facedownAt: () => null,
    permanentsAt: (bf: number) => [...unitIds(), ...gearIds()].filter(u => locOf(u) === bf),
    points: () => 3, xp: () => 2, hand: (p = 0) => players[p].hand, deck: (p = 0) => players[p].mainDeck, trash: (p = 0) => players[p].trash,
    runes: (p = 0) => players[p].runesInPlay, legend: (p = 0) => players[p].legend, conqueredThisTurn: () => [0], excessDamage: () => 2,
    isMyTurn: () => flip(true), inShowdown: () => flip(true), inCombat: () => flip(true), isAttacking: (id: string) => flip(id !== 'o3'),
    isDefending: (id: string) => flip(id === 'o3'), isStunned: () => flip(false), isBuffed: () => flip(true), isExhausted: () => flip(false),
    isEmpowered: () => flip(true), isMighty: () => flip(true), damage: () => 1, lethallyDamaged: () => flip(false),
    playedThisTurn: (p = 0) => (p === 0 ? (v.flip ? [] : ['o2', 'o21']) : ['o3', 'o23']), count: () => 2, bump: () => 2, turn: () => 3,
    target: (i = 0) => o.targets[i]?.[0], targetsOf: (i = 0) => o.targets[i] ?? [],
    destination: (i = 0) => { const t = o.targets[i]?.[0]; return t === 'loc:base' ? 'base' : t === 'o14' ? 1 : t === 'o13' ? 0 : (t === undefined ? null : 0); },
    canMoveTo: () => flip(true), validMoveDest: () => flip(true), destOf: (id: string) => (id === 'loc:base' ? 'base' : id === 'o14' ? 1 : id === 'o13' ? 0 : null),
    split: (i = 0, total?: number) => splitOf(i, total), labelOf: () => 'x', isLegalTarget: () => flip(true), chose: () => flip(true),
    // ---- choices
    choose: (spec: TargetSpec) => { if (!spec.pick) rec.tgts.push(spec); return resolveTargets(spec); },
    chooseOneObj: (spec: TargetSpec) => { if (!spec.pick) rec.tgts.push(spec); return resolveTargets({ ...spec, max: 1 })[0]; },
    may: () => { rec.mayCalled = true; return v.may; }, mayFor: () => { rec.mayCalled = true; return v.may; },
    mayPay: () => { rec.mayCalled = true; return v.may; }, mayPayFor: () => { rec.mayCalled = true; return v.may; },
    chooseMode: (opts: { id: string }[]) => { rec.modeCalled = true; rec.maxOptions = Math.max(rec.maxOptions, opts.length); return opts.length ? opts[v.modeIdx % opts.length].id : ''; },
    chooseNumber: (min: number, max: number) => Math.max(min, Math.min(max, 2)),
    chooseCards: (list: string[], min: number, max: number) => list.slice(0, Math.min(list.length, Math.max(min, Math.min(max, 1)))),
    chooseOpponent: () => 1, chooseBattlefield: (f?: (bf: number) => boolean) => [0, 1].find(b => !f || f(b)),
    chooseLocation: (opts: Loc[]) => opts[0], choosePlayer: (_p?: string, f?: (p: number) => boolean) => [1, 0].find(p => !f || f(p)) ?? 1,
    chooseFor: (_p: number, spec: TargetSpec) => { if (!spec.pick) rec.tgts.push(spec); return resolveTargets(spec); },
    nameTag: () => 'Mech', nameCard: () => 'stub-unit', showOff: () => (v.may ? 'o6' : null),
    // ---- other queries
    as: (p: number) => (p === 0 ? stub : makeStub({ ...o, specs: o.specs })), memo: (obj: string, key: string, value?: unknown) => { const k = `${obj}:${key}`; if (value !== undefined) memo.set(k, value); return memo.get(k); },
    history: () => 2, movesThisTurn: () => 1, extraLegends: () => [], batchOf: () => [evObj], hiddenPlayBattlefield: () => undefined,
    playTiming: () => 'normal', playedObj: (id: string) => ({ id, epoch: 0 }), playAffordableWith: () => flip(true), canPlayByEffect: () => flip(true),
    canPay: () => flip(true), grantedRepeatCost: () => ({ energy: 0, power: [], extra: [] }), canPayResolved: () => flip(true),
    eachPlayer: (fn: (p: number) => void, opts: { opponentsOnly?: boolean; others?: boolean } = {}) => { for (const p of (opts.opponentsOnly || opts.others) ? [1] : [0, 1]) fn(p); },
    chainItems: () => g.chain, item_: (id: string) => g.chain.find(c => c.id === id), itemTargets: (id: string) => (g.chain.find(c => c.id === id)?.targets ?? []).flat(),
    cardIdOf: (id: string) => byId.get(id)?.cardId ?? 'stub-unit', banishedWithThis: () => ['o8'], beforeRevealFromDeck: (l: string[]) => l,
    remember: () => undefined, remembered: () => flip(false), isSpell: (id: string) => typeOf(id) === 'Spell',
    energyCost: (id: string) => cardDef(id)?.energy ?? 2, powerCost: (id: string) => cardDef(id)?.power ?? 1, domains: (id: string) => cardDef(id)?.domains ?? [],
    battlefieldOwnerPlayer: () => 0, log: () => undefined, emitTargeted: () => undefined, ids: (x: unknown) => ids(x), detachLeaving: () => undefined,
    // ---- verbs with a return value the scripts use
    deal: (n: number, t: unknown) => { verb('deal', n); return Object.fromEntries(ids(t).map(id => [id, n])); },
    dealEach: (list: { id: string; amount: number }[]) => { for (const x of list ?? []) verb('dealEach', x.amount); return Object.fromEntries((list ?? []).map(x => [x.id, x.amount])); },
    dealSplit: (i = 0, total?: number) => { const parts = splitOf(i, total); note(rec, 'dealSplit'); verb('dealSplit', total ?? splitTotal(i) ?? 0); return parts; },
    kill: (t: unknown) => { verb('kill'); return ids(t); }, banish: (t: unknown) => { verb('banish'); return ids(t); },
    recycle: (t: unknown) => { verb('recycle'); return ids(t); }, returnToHand: (t: unknown) => { verb('returnToHand'); return ids(t); },
    discard: (n: number, p = 0) => { verb('discard', n); return players[p].hand.slice(0, n); }, discardCards: (l: string[]) => { verb('discardCards', l?.length ?? 1); return l ?? []; },
    draw: (n = 1, p = 0) => { if (p === 0) verb('draw', n); else verb('draw', 0); return players[p].mainDeck.slice(0, n); },
    drawCard: () => { verb('drawCard', 1); return true; }, burn: (n: number) => { verb('burn', n); return ['o10']; },
    channel: (n = 1) => { verb('channel', n); return ['o15']; }, buff: (t: unknown) => { if (t) verb('buff'); return !!t; },
    giveMight: (t: unknown, n: number) => { verb('giveMight', n); }, doubleMight: (id: string) => { verb('doubleMight', mightOf(id)); },
    move: (t: unknown) => { verb('move'); return ids(t); }, createToken: (_n: string, _l: Loc, opts: { count?: number } = {}) => { const c = opts.count ?? 1; verb('createToken', c); return Array.from({ length: Math.min(c, 3) }, (_, i) => `o${30 + i}`); },
    gainPoints: (n = 1) => { verb('gainPoints', n); return n; }, scorePoint: (_p = 0, n = 1) => { verb('scorePoint', n); return n; },
    lookTop: (n: number) => { verb('lookTop'); return players[0].mainDeck.slice(0, n); }, revealTop: (n: number) => { verb('revealTop'); return players[0].mainDeck.slice(0, n); },
    revealUntil: (pred: (id: string) => boolean) => { verb('revealUntil'); const d = players[0].mainDeck; const hit = d.find(id => pred(id)) ?? null; return { revealed: d, hit }; },
    revealHand: (p: number) => { verb('revealHand'); return players[p].hand; },
    counter: () => { verb('counter'); return true; }, counterReturn: () => { verb('counterReturn'); return true; },
    play: () => { verb('play'); return v.may; }, attach: () => { verb('attach'); return true; }, empower: () => { verb('empower'); return true; },
    disempower: () => { verb('disempower'); return true; }, spendXp: () => { verb('spendXp'); return true; }, spendBuff: () => { verb('spendBuff'); return true; },
    losePoints: (n = 1) => { verb('losePoints', n); return n; }, toZone: () => { verb('toZone'); return true; },
    pay: () => { verb('pay'); return v.may; }, payResolved: () => { verb('payResolved'); return v.may; },
    replaceBattlefield: () => { verb('replaceBattlefield'); return 'o13'; }, swapBackBattlefield: () => { verb('swapBackBattlefield'); return true; },
    addBattlefield: () => { verb('addBattlefield'); return 2; }, addLegend: () => { verb('addLegend'); return true; },
    activateTriggers: () => { verb('activateTriggers'); return 1; }, takeControlOfItem: () => { verb('takeControlOfItem'); return true; },
    delay: (key: string, data: Record<string, unknown> = {}) => { verb('delay'); rec.keys.push([key, data]); },
    reflexive: (key: string, data: Record<string, unknown> = {}) => { verb('reflexive'); rec.keys.push([key, data]); },
    grant: (t: unknown, key: string) => { verb('grant'); rec.keys.push([key, {}]); },
    giveKeyword: (t: unknown, kw: string | string[]) => { verb('giveKeyword'); for (const k of [kw].flat()) if (/^Reaction/.test(k)) note(rec, 'grantReaction'); },
  };
  for (const name of Object.keys(VERBS)) if (!(name in M)) M[name] = () => { verb(name); };

  const charsOf = (id: string) => {
    const d = cardDef(id);
    return { name: d?.name ?? 'Stub', type: typeOf(id), supertypes: d?.supertypes ?? [], tags: d?.tags ?? [], domains: d?.domains ?? [], energy: d?.energy ?? null,
      power: d?.power ?? null, might: isUnitId(id) ? mightOf(id) : d?.might ?? null, keywords: d?.keywords ?? [], copyOf: undefined, controller: byId.get(id)?.controller ?? 0 };
  };
  const splitTotal = (i: number): number | undefined => {
    const sp = o.specs[i]?.splitAmount; if (sp === undefined) return undefined;
    return typeof sp === 'function' ? sp(stub) : sp;
  };
  const splitOf = (i: number, total?: number): Record<string, number> => {
    const t = o.targets[i] ?? []; const amt = total ?? splitTotal(i) ?? t.length;
    const out: Record<string, number> = {}; let left = amt;
    t.forEach((id, k) => { if (left <= 0) return; const n = k === t.length - 1 ? left : 1; out[id] = n; left -= n; });
    return out;
  };

  const fields: Record<string | symbol, unknown> = {
    g, self: isBfCard ? 'o13' : 'o1', controller: 0, you: 0, opponent: 1, event: evObj, item: chainItem, data: { ...(o.data ?? {}) } as Record<string, unknown>,
    targets: o.targets, mode: o.mode, x: 2, abilitySource: undefined, iteration: 0, shownOff: v.may ? 'o6' : null,
  };
  const stub: Ctx = new Proxy(fields, {
    get(t, k) {
      if (k in t) return t[k];
      if (typeof k === 'symbol') return undefined;
      const m = M[k];
      if (!m) throw new Error(`stub: no ${k}`);
      return (...a: unknown[]) => { if (++rec.calls > CALL_LIMIT) throw new Limit("call limit"); rec.queried.add(k); const r = m(...a); if (DEBUG === card.id) console.error(`   ${k}(${a.map(x => typeof x === "function" ? "fn" : JSON.stringify(x)).join(",")}) -> ${typeof r === "function" ? "fn" : JSON.stringify(r)}`); return r; };
    },
    set(t, k, val) { t[k] = val; return true; },
    has(t, k) { return k in t || (typeof k === 'string' && k in M); },
  }) as unknown as Ctx;
  for (const k of Object.keys(M)) STUB_QUERIES.add(k);
  return stub;
}

/** Fixed candidate lists per target kind / zone, enemies first for harm, friends first for help. */
function candidates(spec: TargetSpec, objs: WObj[], byId: Map<string, WObj>, card: CardDef, isUnit: (id: string) => boolean, isGear: (id: string) => boolean): string[] {
  const zones = spec.zones;
  const inZones = (zs: string[]) => objs.filter(x => zs.includes(x.zone === 'runes' ? 'runes' : x.zone === 'legendZone' ? 'legends' : x.zone === 'battlefield' ? 'battlefields' : x.zone)).map(x => x.id);
  const order = (l: string[]) => spec.hint === 'help' ? [...l.filter(id => byId.get(id)?.controller === 0), ...l.filter(id => byId.get(id)?.controller !== 0)]
    : [...l.filter(id => byId.get(id)?.controller === 1), ...l.filter(id => byId.get(id)?.controller !== 1)];
  const boardOf = (f: (id: string) => boolean) => order(objs.filter(x => x.zone === 'board' && f(x.id) && x.id !== 'o1').map(x => x.id));
  void card;
  switch (spec.kind) {
    case 'chainItem': return spec.hint === 'help' ? ['c1', 'c2'] : ['c2', 'c1'];
    case 'battlefield': return ['o13', 'o14'];
    case 'destination': return ['o13', 'o14', 'loc:base'];
    case 'rune': return ['o15', 'o16'];
    case 'legend': return ['o17', 'o18'];
    case 'card': return order(inZones(zones ?? ['hand']));
  }
  if (zones && zones.some(z => z !== 'board')) return order(inZones(zones.map(z => z === 'board' ? 'board' : z)).filter(id => spec.kind === 'gear' ? isGear(id) : spec.kind === 'unit' ? isUnit(id) : true));
  if (spec.kind === 'unit') return boardOf(isUnit);
  if (spec.kind === 'gear') return boardOf(isGear);
  return boardOf(() => true);
}

// ---------------------------------------------------------------------------------------------------------------------------
// Running effects
// ---------------------------------------------------------------------------------------------------------------------------

interface RunOut { verbs: Map<string, number[]>; tgts: TargetSpec[]; keys: KeyRef[]; mayCalled: boolean; modeCalled: boolean; queried: Set<string>; error?: string }

function eventFor(ab: Ability): Record<string, unknown> {
  const evs = ab.kind === 'triggered' ? [ab.on.event].flat() : ab.kind === 'replacement' ? [ab.event].flat() : ['x'];
  return { type: evs[0], obj: 'o1', player: 0, bf: 0, loc: 0, to: 0, from: 'base', amount: 2, units: ['o1', 'o2'], source: 'o3', card: 'o6', combat: true, n: 2 };
}

function targetIds(specs: TargetSpec[], card: CardDef, db: Record<string, CardDef>, v: Variant, activeIn?: string): string[][] {
  // targets are picked inside a throwaway stub (the filter sees the same fixed world)
  const rec = newRec();
  const out: string[][] = [];
  const probe = makeStub({ card, db, rec, v, targets: out, ev: {}, specs, activeIn });
  for (const s of specs) out.push((probe as unknown as { choose: (s: TargetSpec) => string[] }).choose({ ...s, pick: true }));
  return out;
}

function runOne(card: CardDef, db: Record<string, CardDef>, fn: (ctx: Ctx) => unknown, specs: TargetSpec[], v: Variant, ev: Record<string, unknown>, mode?: string, activeIn?: string, data?: Record<string, unknown>): RunOut & { maxOptions: number } {
  const rec = newRec();
  let targets: string[][] = [];
  try { targets = targetIds(specs, card, db, v, activeIn); } catch { targets = specs.map(() => []); }
  const ctx = makeStub({ card, db, rec, v, targets, mode, ev, specs, activeIn, data });
  let error: string | undefined;
  try { fn(ctx); } catch (e) { error = e instanceof Limit ? 'call limit' : `${(e as Error)?.name ?? 'Error'}: ${String((e as Error)?.message ?? e).slice(0, 80)}`; }
  if (DEBUG === card.id) console.error(`[${card.id}] ${JSON.stringify(v)} mode=${mode} targets=${JSON.stringify(targets)} verbs=${JSON.stringify([...rec.verbs])} error=${error ?? ''}`);
  return { verbs: rec.verbs, tgts: rec.tgts, keys: rec.keys, mayCalled: rec.mayCalled, modeCalled: rec.modeCalled, queried: rec.queried, maxOptions: rec.maxOptions, error };
}

/** Run an effect under all variants; numeric verb values: per-run sum, then max over variants. */
function runVariants(card: CardDef, db: Record<string, CardDef>, fn: (ctx: Ctx) => unknown, specs: TargetSpec[], ev: Record<string, unknown>, mode?: string, activeIn?: string, data?: Record<string, unknown>) {
  const agg = new Map<string, number>();       // verb -> max over runs of the per-run sum (or max for deal / might)
  const tgts: TargetSpec[] = []; const keys = new Map<string, Record<string, unknown>>(); const errors: string[] = [];
  let mayCalled = false, modeCalled = false; const queried = new Set<string>();
  const runs: Variant[] = [];
  for (const flip of [false, true]) for (const may of [true, false]) runs.push({ may, flip, modeIdx: 0 });
  for (let i = 0; i < runs.length; i++) {
    const r = runOne(card, db, fn, specs, runs[i], ev, mode, activeIn, data);
    if (r.error) errors.push(r.error);
    mayCalled ||= r.mayCalled; modeCalled ||= r.modeCalled; for (const q of r.queried) queried.add(q);
    tgts.push(...r.tgts); for (const [k, d] of r.keys) if (!keys.has(k)) keys.set(k, d);
    for (const [verb, vals] of r.verbs) {
      const isMax = verb === 'deal';
      const val = verb === 'might' ? Math.max(...vals) : isMax ? Math.max(...vals) : vals.reduce((a, b) => a + b, 0);
      agg.set(verb, Math.max(agg.get(verb) ?? -Infinity, val));
      if (verb === 'might') { const neg = Math.min(...vals); if (neg < 0) agg.set('mightNeg', Math.max(agg.get('mightNeg') ?? 0, -neg)); }
    }
    // one extra run per further "choose one" option (first variant flags)
    if (runs[i].modeIdx === 0 && r.maxOptions > 1 && i < 4) for (let m = 1; m < Math.min(r.maxOptions, 5); m++) runs.push({ ...runs[i], modeIdx: m });
  }
  return { agg, tgts, keys, errors, mayCalled, modeCalled, queried };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Per-card extraction
// ---------------------------------------------------------------------------------------------------------------------------

interface CardAcc {
  f: Map<string, number>;
  draw: number; deal: number; mightUp: number; mightDown: number; token: number; channel: number;
  verbs: Set<string>; tgtCount: Map<string, number>;
  effectAbilities: number; effectHits: number; misses: string[];
  visited: Set<string>;
}

const GATE_QUERIES = [['playedThisTurn', 'legion'], ['xp', 'level'], ['isEmpowered', 'empowered'], ['isMighty', 'mighty']] as const;
const max = (m: Map<string, number>, k: string, v: number) => m.set(k, Math.max(m.get(k) ?? 0, v));
const clip = (x: number, h: number) => Math.max(-h, Math.min(h, x));

function addTargets(acc: CardAcc, specs: TargetSpec[]): void {
  for (const s of specs) {
    const k = (TGT_KINDS as readonly string[]).includes(s.kind) ? s.kind : 'other';
    acc.tgtCount.set(k, (acc.tgtCount.get(k) ?? 0) + 1);
    if (s.hint === 'harm') acc.f.set('fx:tgt:harm', 1);
    if (s.hint === 'help') acc.f.set('fx:tgt:help', 1);
    if (s.zones?.includes('hand')) acc.f.set('fx:tgt:fromHand', 1);
    if (s.zones?.includes('trash')) acc.f.set('fx:tgt:fromTrash', 1);
    if ((s.max ?? 1) > 1) acc.f.set('fx:tgt:multi', 1);
    if (s.splitAmount !== undefined) acc.f.set('fx:tgt:split', 1);
  }
}

function addMods(acc: CardAcc, mods: StaticMods, keys: KeyRef[]): void {
  if (typeof mods.might === 'number') acc.f.set('fx:st:might', (acc.f.get('fx:st:might') ?? 0) + mods.might);
  if (mods.keywords?.length) {
    acc.f.set('fx:st:keywords', (acc.f.get('fx:st:keywords') ?? 0) + mods.keywords.length);
    if (mods.keywords.some(k => /^Reaction/.test(k))) acc.f.set('fx:reaction', 1);
  }
  if (mods.cantBeChosenByEnemy) acc.f.set('fx:st:untargetable', 1);
  for (const k of mods.grants ?? []) keys.push([k, {}]);
}

/** A stub ctx for evaluating declarative closures (static mods, cost-mod deltas). */
function declCtx(card: CardDef, db: Record<string, CardDef>): Ctx {
  return makeStub({ card, db, rec: newRec(), v: { may: true, flip: false, modeIdx: 0 }, targets: [], ev: {}, specs: [] });
}

function abilityPart(acc: CardAcc, ab: Ability, card: CardDef, db: Record<string, CardDef>, own: boolean, data?: Record<string, unknown>): void {
  const keys: KeyRef[] = [];
  if ((KINDS as readonly string[]).includes(ab.kind)) acc.f.set(`fx:kind:${ab.kind}`, (acc.f.get(`fx:kind:${ab.kind}`) ?? 0) + (own ? 1 : 0));
  // gates: declared dependencies; a custom dependency, an activation/trigger condition or a playIf is read from the queries its
  // test asks (helpers' legion() is a custom dependency on playedThisTurn)
  const gates: ((ctx: Ctx) => unknown)[] = [];
  for (const d of ab.requires ?? []) if (d.kind === 'custom') gates.push(d.test); else acc.f.set(`fx:req:${d.kind}`, 1);
  const cond = (ab as { condition?: unknown }).condition, playIf = (ab as { playIf?: unknown }).playIf;
  if (typeof cond === 'function') gates.push(cond as (ctx: Ctx) => unknown);
  if (typeof playIf === 'function') gates.push(playIf as (ctx: Ctx) => unknown);
  for (const t of gates) {
    const rec = newRec();
    try { t(makeStub({ card, db, rec, v: { may: true, flip: false, modeIdx: 0 }, targets: [], ev: {}, specs: [] })); } catch { /* unreadable test */ }
    for (const [q, col] of GATE_QUERIES) if (rec.queried.has(q)) acc.f.set(`fx:req:${col}`, 1);
  }
  const a = ab as unknown as Record<string, unknown>;
  if (a.oncePerTurn) acc.f.set('fx:oncePerTurn', 1);
  if (a.optional) acc.f.set('fx:optional', 1);
  if (a.isAdd) acc.f.set('fx:isAdd', 1);
  if (a.modes || a.chooseModes && Number(a.chooseModes) > 1) acc.f.set('fx:modes', 1);

  // effect closures: (fn, target specs, mode id)
  const runs: { fn: (ctx: Ctx) => unknown; specs: TargetSpec[]; mode?: string }[] = [];
  switch (ab.kind) {
    case 'triggered': {
      const evs = [ab.on.event].flat();
      for (const e of evs) { const gname = ON_MAP[e] ?? 'other'; if (own) acc.f.set(`fx:on:${gname}`, 1); }
      if (ab.deathknell) acc.f.set('fx:deathknell', 1);
      if (ab.modes?.length) for (const m of ab.modes) runs.push({ fn: m.effect, specs: [...(ab.targets ?? []), ...(m.targets ?? [])], mode: m.id });
      else runs.push({ fn: ab.effect, specs: ab.targets ?? [] });
      addTargets(acc, ab.targets ?? []); for (const m of ab.modes ?? []) addTargets(acc, m.targets ?? []);
      break;
    }
    case 'spell': {
      if (ab.modes?.length) for (const m of ab.modes as Mode[]) { runs.push({ fn: m.effect, specs: m.targets ?? [], mode: m.id }); addTargets(acc, m.targets ?? []); }
      if (ab.effect) runs.push({ fn: ab.effect, specs: ab.targets ?? [] });
      addTargets(acc, ab.targets ?? []);
      break;
    }
    case 'activated': {
      const c = ab.cost as CostSpec;
      if (!ab.isAdd || own) {
        max(acc.f, 'fx:act:energy', clip(c.energy ?? 0, 6) / 6);
        max(acc.f, 'fx:act:power', clip(c.power?.length ?? 0, 3) / 3);
        if (c.exhaustSelf) acc.f.set('fx:act:exhaustSelf', 1);
        if (c.extra?.length) acc.f.set('fx:act:extra', 1);
      }
      if (ab.timing === 'reaction' && !ab.isAdd) acc.f.set('fx:reaction', 1);
      if (ab.modes?.length) for (const m of ab.modes) { runs.push({ fn: m.effect, specs: [...(ab.targets ?? []), ...(m.targets ?? [])], mode: m.id }); addTargets(acc, m.targets ?? []); }
      else runs.push({ fn: ab.effect, specs: ab.targets ?? [] });
      addTargets(acc, ab.targets ?? []);
      break;
    }
    case 'asPlay': runs.push({ fn: ab.effect, specs: [] }); break;
    case 'replacement': {
      // the replacement's own actions run inside apply(ev, ctx); not an "effect ability" for coverage
      const ev = { ...eventFor(ab), type: [ab.event].flat()[0] };
      runs.push({ fn: ctx => ab.apply(ev as never, ctx), specs: [] });
      break;
    }
    case 'static': {
      if (ab.affects !== 'self') acc.f.set('fx:st:others', 1);
      if (typeof ab.mods === 'function') {
        acc.f.set('fx:st:dynamic', 1);
        try { const m = ab.mods(declCtx(card, db), ab.affects === 'self' ? 'o1' : 'o2'); if (m) addMods(acc, m, keys); } catch { /* dynamic mods the stub can't evaluate */ }
      } else addMods(acc, ab.mods, keys);
      break;
    }
    case 'costMod': {
      let e = ab.energy ?? 0, p = ab.power ?? 0;
      const rw = ab as unknown as Record<string, unknown>;
      const saved = (['energy', 'power', 'minEnergy'] as const).map(k => [k, Object.getOwnPropertyDescriptor(rw, k)] as const);
      try { ab.applies(declCtx(card, db), 'o6'); e = ab.energy ?? 0; p = ab.power ?? 0; } catch { /* keep static deltas */ }
      // costModDyn / selfCostDyn write their delta onto the ability inside applies(): restore it (never leave the registry changed)
      for (const [k, desc] of saved) if (desc) Object.defineProperty(rw, k, desc); else delete rw[k];
      if (e < 0 || p < 0 || ab.either?.length) acc.f.set('fx:cost:discount', 1);
      if (e > 0 || p > 0) acc.f.set('fx:cost:increase', 1);
      if (ab.selfOnly) acc.f.set('fx:cost:selfOnly', 1);
      break;
    }
    case 'playRule': {
      if (ab.grantsTiming === 'reaction') acc.f.set('fx:reaction', 1);
      if (ab.entersReady) acc.f.set('fx:entersReady', 1);
      if (ab.additionalCost) acc.f.set('fx:addlCost', 1);
      break;
    }
    case 'rule': acc.f.set('fx:rule:any', 1); break;
  }

  const isEffect = ab.kind === 'spell' || ab.kind === 'triggered' || ab.kind === 'activated' || ab.kind === 'asPlay';
  let any = false; const errs: string[] = [];
  for (const r of runs) {
    const out = runVariants(card, db, r.fn, r.specs, eventFor(ab), r.mode, ab.activeIn?.[0], data);
    if (out.mayCalled) acc.f.set('fx:optional', 1);
    if (out.modeCalled) acc.f.set('fx:modes', 1);
    // an effect that reads the plays of this turn is Legion-dependent ("[Legion] — Kill it now instead"); one that reads XP, Level-dependent
    if (out.queried.has('playedThisTurn')) acc.f.set('fx:req:legion', 1);
    if (out.queried.has('xp')) acc.f.set('fx:req:level', 1);
    addTargets(acc, dedupeSpecs(out.tgts));
    keys.push(...out.keys.entries());
    errs.push(...out.errors);
    for (const [verb, val] of out.agg) {
      if (verb === 'grantReaction') { acc.f.set('fx:reaction', 1); continue; }
      if (verb === 'mightNeg') { acc.mightDown = Math.max(acc.mightDown, val); continue; }
      any = true;
      if (verb === 'draw') acc.draw += Math.max(0, val);
      else if (verb === 'deal') acc.deal = Math.max(acc.deal, val);
      else if (verb === 'might') { if (val > 0) acc.mightUp = Math.max(acc.mightUp, val); }
      else if (verb === 'token') acc.token += val;
      else if (verb === 'channel') acc.channel += val;
      acc.verbs.add(verb.startsWith('other:') ? 'otherVerb' : verb);
    }
  }
  if (isEffect && own) {
    acc.effectAbilities++;
    if (any) acc.effectHits++;
    else acc.misses.push(`${ab.kind}${a.text ? ` "${String(a.text).slice(0, 40)}"` : ''}: ${errs.length ? errs[0] : 'no verb recorded'}`);
  }
  // follow delayed / reflexive / granted abilities by key, once per card
  for (const [k, d] of keys) {
    if (acc.visited.has(k)) continue;
    acc.visited.add(k);
    const sub = getDelayed(k) ?? getGrant(k);
    if (sub) abilityPart(acc, sub, card, db, false, d);
  }
}

function dedupeSpecs(l: TargetSpec[]): TargetSpec[] {
  const seen = new Set<TargetSpec>(); const out: TargetSpec[] = [];
  for (const s of l) if (!seen.has(s)) { seen.add(s); out.push(s); }
  // the same spec object chosen in several variants counts once; distinct objects with equal content count once too
  const key = (s: TargetSpec) => `${s.kind}|${s.hint}|${(s.zones ?? []).join(',')}|${s.max}|${s.splitAmount !== undefined}`;
  const byKey = new Map<string, TargetSpec>(); for (const s of out) if (!byKey.has(key(s))) byKey.set(key(s), s);
  return [...byKey.values()];
}

export interface CardEffectFile {
  version: number; extractor_sha256: string; names: string[]; rows: Record<string, number[]>; misses: Record<string, string>;
  coverage: { scriptedCards: number; effectAbilities: number; withVerb: number; fraction: number };
}

export function extractCardEffects(): CardEffectFile {
  const db: Record<string, CardDef> = JSON.parse(readFileSync(join(ROOT, 'data/cards.json'), 'utf8'));
  const ids = Object.keys(db).sort();
  const rows: Record<string, number[]> = {}; const misses: Record<string, string> = {};
  let effectAbilities = 0, withVerb = 0, scripted = 0;
  for (const id of ids) {
    const card = db[id];
    const s = getScript(id);
    const acc: CardAcc = { f: new Map(), draw: 0, deal: 0, mightUp: 0, mightDown: 0, token: 0, channel: 0, verbs: new Set(), tgtCount: new Map(), effectAbilities: 0, effectHits: 0, misses: [], visited: new Set() };
    if (s) {
      scripted++;
      acc.f.set('fx:scripted', 1);
      acc.f.set('fx:nAbilities', Math.min(s.abilities.length, 4) / 4);
      for (const ab of s.abilities) abilityPart(acc, ab, card, db, true);
      if (s.additionalCosts?.length) acc.f.set('fx:addlCost', 1);
      if (s.entersReady) acc.f.set('fx:entersReady', 1);
    }
    for (const k of KINDS) if (acc.f.has(`fx:kind:${k}`)) acc.f.set(`fx:kind:${k}`, Math.min(acc.f.get(`fx:kind:${k}`)!, 2) / 2);
    for (const k of TGT_KINDS) if (acc.tgtCount.has(k)) acc.f.set(`fx:tgt:${k}`, Math.min(acc.tgtCount.get(k)!, 2) / 2);
    if (acc.f.has('fx:st:might')) acc.f.set('fx:st:might', clip(acc.f.get('fx:st:might')!, 6) / 6);
    if (acc.f.has('fx:st:keywords')) acc.f.set('fx:st:keywords', Math.min(acc.f.get('fx:st:keywords')!, 3) / 3);
    for (const v of acc.verbs) if ((VERB_COLS as readonly string[]).includes(v)) acc.f.set(`fx:${v}`, 1);
    if (acc.verbs.has('might')) { if (acc.mightUp > 0) acc.f.set('fx:mightUp', clip(acc.mightUp, 6) / 6); }
    if (acc.mightDown > 0) acc.f.set('fx:mightDown', clip(acc.mightDown, 6) / 6);
    if (acc.verbs.has('draw')) acc.f.set('fx:draw', clip(acc.draw, 4) / 4);
    if (acc.verbs.has('deal')) acc.f.set('fx:deal', clip(acc.deal, 8) / 8);
    if (acc.verbs.has('dealSplit')) acc.f.set('fx:dealSplit', 1);
    if (acc.verbs.has('token')) acc.f.set('fx:token', clip(Math.max(acc.token, 1), 3) / 3);
    if (acc.verbs.has('channel')) acc.f.set('fx:channel', clip(Math.max(acc.channel, 1), 3) / 3);
    if (acc.misses.length) { acc.f.set('fx:extractMiss', 1); misses[id] = acc.misses.join(' | '); }
    effectAbilities += acc.effectAbilities; withVerb += acc.effectHits;
    rows[id] = NAMES.map(n => Math.round((acc.f.get(n) ?? 0) * 1e6) / 1e6 + 0);
  }
  return {
    version: FORMAT_VERSION, extractor_sha256: createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex'),
    names: NAMES, rows, misses,
    coverage: { scriptedCards: scripted, effectAbilities, withVerb, fraction: Math.round(withVerb / Math.max(1, effectAbilities) * 1e4) / 1e4 },
  };
}

export function serialise(f: CardEffectFile): string {
  // one card per line keeps diffs readable
  const rows = Object.entries(f.rows).map(([id, r]) => `  ${JSON.stringify(id)}: ${JSON.stringify(r)}`).join(',\n');
  const misses = Object.entries(f.misses).map(([id, r]) => `  ${JSON.stringify(id)}: ${JSON.stringify(r)}`).join(',\n');
  return `{\n"version": ${f.version},\n"extractor_sha256": ${JSON.stringify(f.extractor_sha256)},\n"coverage": ${JSON.stringify(f.coverage)},\n` +
    `"names": ${JSON.stringify(f.names)},\n"rows": {\n${rows}\n},\n"misses": {\n${misses}\n}\n}\n`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const f = extractCardEffects();
  const text = serialise(f);
  if (process.argv.includes('--check')) {
    const cur = readFileSync(OUT_FILE, 'utf8');
    if (cur !== text) { console.error('data/card-effect-features.json is stale: run tools/card-effects.ts'); process.exit(1); }
    console.log('card-effect-features.json up to date');
  } else {
    writeFileSync(OUT_FILE, text);
    console.log(`${Object.keys(f.rows).length} cards, ${f.names.length} columns; ${f.coverage.scriptedCards} scripted; effect abilities with a verb: ${f.coverage.withVerb}/${f.coverage.effectAbilities} (${(100 * f.coverage.fraction).toFixed(1)}%); misses on ${Object.keys(f.misses).length} cards`);
    console.log(`sha256 ${createHash('sha256').update(text).digest('hex')}`);
  }
}
