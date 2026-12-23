// ENCODE: observation encoder for an entity-set (transformer) policy/value network.
//
// encodeObservation(state, player) reads the raw GameState for speed, but only what `player` may know:
// - visibility is exactly hiddenIdsFor() (the same rule getView uses for redaction)
// - hidden objects contribute only public facts: counts per zone, and the multiset of each player's unseen cards
//   (open decklists: decklist minus everything seen, as src/ai/determinize.ts assumes)
// - while an opponent may still cancel a play in progress, the pre-play board is encoded (as getView does)
// Invariant (tests/ai/encode/leak.test.ts): encodeObservation(determinize(state, p, r), p) is identical for every r.
//
// Output is compact (nEntities rows, no padding). The network side pads/masks per batch (see python/riftnet).
import type { Action, Decision, DecisionKind, GameObject, GameState, ObjId, Phase, PlayerId, ZoneKind } from '../../engine/types.ts';
import { hiddenIdsFor, zoneInstance } from '../../engine/hidden-ids.ts';
import { objectList } from '../../engine/state.ts';
import { chars, withCharsMemo } from '../../engine/chars.ts';
import { cancelBase } from '../../engine/cancel.ts';
import { effectivePlayCost } from '../../engine/play.ts';
import { cardIdxOf, CARD_TYPES, DOMAINS, KEYWORDS, UNKNOWN_IDX } from './cards.ts';
import { SCHEMA_VERSION, V2, V3 } from './version.ts';
import { declaredFacts, factValue, FACT_SLOTS } from '../../engine/facts.ts';

/** 1 = v1 (epyc-1/2), 2 = schema v2 (RIFTFORGE_SCHEMA=2, epyc-3 spec §3), 3 = schema v3 (docs/ai/schema-v3-spec.md) */
export const ENCODER_VERSION: number = SCHEMA_VERSION;
export const MAX_ENTITIES = 192;
export const MAX_BF = 4;   // battlefield slots encoded (1v1 uses 2-3)

export const ZONES: ZoneKind[] = ['mainDeck', 'runeDeck', 'hand', 'base', 'battlefield', 'trash', 'banishment', 'legendZone',
  'championZone', 'runePool', 'chain', 'facedown', 'setAside'];
export const PHASES: Phase[] = ['setup', 'mulligan', 'awaken', 'beginning', 'channel', 'draw', 'action', 'end', 'gameOver'];
export const DECISION_KINDS: DecisionKind[] = ['mulligan', 'mainAction', 'showdownAction', 'chainResponse', 'chooseTargets',
  'chooseMode', 'chooseX', 'optional', 'payment', 'orderTriggers', 'assignDamage', 'chooseBattlefield', 'chooseCards',
  'chooseUnitsToMove', 'chooseDestination', 'chooseNumber', 'confirm', 'chooseOrder', 'chooseShowdown', 'chooseOpponent'];
export const ENTITY_KINDS = ['object', 'chainItem', 'unseen'] as const;
const CHAIN_KINDS = ['spell', 'ability', 'trigger'] as const;
const HINTS = ['harm', 'help', 'neutral'] as const;

// ---------------- feature layouts (names double as the schema) ----------------
// Schema v2 (epyc-3 spec §3.2): extension columns, appended after the last v1 column of each layout, written only
// under V2 by encodeV2() below. A v2 frame with these columns cut is the v1 frame byte for byte
// (tests/ai/encode/schema-v2.test.ts).
export const GLOBAL_V2_EXT = [
  'me:playsThisTurn', 'opp:playsThisTurn', 'me:gearPlaysThisTurn', 'opp:gearPlaysThisTurn',
  'me:delayed', 'opp:delayed', 'delayed:endOfTurn', 'delayed:endOfCombat', 'delayed:later',
  'pending:answered', 'pending:partK', 'pending:partN', 'chain:topTgtMine', 'chain:topTgtOpp',
  // seen-card memory (engine/known.ts; zeros when the game has no record)
  'me:deckKnownTop', 'me:deckKnown', 'opp:deckKnownTop', 'opp:deckKnown', 'opp:handKnown', 'me:handKnownByOpp',
];
/** synthetic token card ids (src/cards/tokens.ts) -> one-hot column; tokens keep card index 1 (spec §3.2) */
export const TOKEN_COLUMNS: [string, string][] = [['tok-mech', 'tok:mech'], ['tok-bomb', 'tok:bomb'], ['tok-sand-soldier', 'tok:sandSoldier'],
  ['tok-shadow-clone', 'tok:shadowClone'], ['tok-tentacle', 'tok:tentacle']];
export const ENTITY_V2_EXT = [
  'tgt:n', 'tgt:byTop', 'tgt:byMine', 'tgt:byOpp', 'tgt:fromTop', 'chain:tgtMine', 'chain:tgtOpp', 'chain:tgtHidden',
  'ans:picked', 'usedThisTurn', 'delayed:source', 'delayed:ref', 'link:0', 'link:1', 'link:2', 'link:3',
  ...TOKEN_COLUMNS.map(([, c]) => c),
  // seen-card memory on unseen rows (per owner and card: how many of its unseen copies I know, and where) and on my own
  // hand rows (the opponent knows this card is in my hand)
  'kn:hand', 'kn:facedown', 'kn:deckTop', 'kn:deckNext', 'kn:deckDeep', 'kn:other', 'kn:oppKnows',
];

// Schema v3 (docs/ai/schema-v3-spec.md §4): further extension columns, appended after the v2 columns of the global and
// entity layouts and written only under V3 by encodeV3() below. A v3 frame with these columns cut is the v2 frame byte
// for byte (tests/ai/encode/schema-v3.test.ts, the golden of tools/schema-golden.ts). No name indexes a battlefield slot.
/** per-turn counters the ENGINE keeps for each player in g.ex.counts under "<name>:<player>" (cleared in turn.ts): [name, cap] */
export const TURN_COUNTS: [string, number][] = [['draws', 4], ['discard', 3], ['spells', 4], ['maxSpellEnergy', 8], ['spellEnergy', 12], ['energySpent', 12],
  ['powerSpent', 6], ['playedToBf', 4], ['unitsDied', 4], ['gearDied', 2], ['unitsDiedBeginning', 2], ['conquered', 3], ['holdPoints', 3], ['xpGained', 6],
  ['choseEnemyUnit', 4]];
/** what a restricted resource may be spent on (RestrictedResource.only), by the words in it; anything else counts as "other" */
export const RESTRICT_CLASSES = ['spell', 'unit', 'gear', 'ability'] as const;
export const PROMPT_BUCKETS = 24;
export const CHAIN_HASH_BUCKETS = 6;
export const GLOBAL_V3_EXT = [
  'me:extraTurns', 'opp:extraTurns', 'turn:extra',
  'me:playsCompleted', 'opp:playsCompleted', 'chain:openerTrigger',
  ...['me', 'opp'].flatMap(w => [...RESTRICT_CLASSES, 'other'].map(k => `${w}:restricted:${k}`)),
  ...['me', 'opp'].flatMap(w => TURN_COUNTS.map(([n]) => `${w}:tc:${n}`)),
  ...Array.from({ length: PROMPT_BUCKETS }, (_, i) => `prompt:h${i}`),
];
export const ENTITY_V3_EXT = [
  // chain rows: which ability of its source an item is, what was chosen with it, where a play in progress is headed
  'chain:ab0', 'chain:ab1', 'chain:ab2', 'chain:ab3+', 'chain:abBuiltin', 'chain:abDelayed',
  ...Array.from({ length: CHAIN_HASH_BUCKETS }, (_, i) => `chain:h${i}`),
  'chain:repeat', 'chain:x', 'chain:fromHidden', 'chain:viaFlow', 'chain:accelerate', 'chain:destBase', 'chain:destBf',
  // the battlefield card a pending play is headed for
  'bf:playDest',
  // what ends with the turn: the Might from timed modifiers, timed / lasting modifiers, timed keyword and ability grants
  'mod:mightTimed', 'mod:timed', 'mod:lasting', 'mod:kwTimed', 'mightOver',
  // a card someone has been allowed to play; linked banishment (the banished card, and the permanent holding it)
  'permit:me', 'permit:opp', 'ban:linked', 'ban:holds',
  // declared card facts (engine/facts.ts) on the declaring card's rows; units a named tag reaches
  ...Array.from({ length: FACT_SLOTS }, (_, i) => `cf:turn${i}`), ...Array.from({ length: FACT_SLOTS }, (_, i) => `cf:memo${i}`),
  'tag:hitMine', 'tag:hitOpp',
];
function layout(names: string[]): { names: string[]; at: Record<string, number>; dim: number } {
  const at: Record<string, number> = {};
  names.forEach((n, i) => { if (n in at) throw new Error(`duplicate feature ${n}`); at[n] = i; });
  return { names, at, dim: names.length };
}

const perPlayerGlobal = (who: string) => [
  `${who}:points`, `${who}:toWin`, `${who}:hand`, `${who}:mainDeck`, `${who}:runeDeck`, `${who}:runesInPlay`, `${who}:runesReady`,
  `${who}:trash`, `${who}:banishment`, `${who}:baseUnits`, `${who}:bfUnits`, `${who}:facedown`, `${who}:xp`, `${who}:turnsTaken`,
  `${who}:energy`, ...DOMAINS.map(d => `${who}:power:${d}`), `${who}:restricted`, `${who}:unseen`,
  ...DOMAINS.map(d => `${who}:runeDeck:${d}`), `${who}:mulliganDone`, `${who}:legendExhausted`,
];
export const GLOBAL = layout([
  'myTurn', 'iAmFirst', 'turn', 'victoryScore',
  ...PHASES.map(p => `phase:${p}`),
  'pending:mine', 'pending:none', ...DECISION_KINDS.map(k => `pending:${k}`), 'pending:inStep', 'pending:min', 'pending:max',
  'pending:nOptions', ...HINTS.map(h => `pending:hint:${h}`), 'pending:hasSource', 'pending:canCancel',
  'showdown:active', 'showdown:combat', 'showdown:closing', 'showdown:focusMe', 'showdown:iAttack', 'showdown:iDefend',
  ...Array.from({ length: MAX_BF }, (_, i) => `showdown:bf${i}`), 'showdown:passedMe', 'showdown:passedOpp',
  'chain:len', 'chain:topMine', 'chain:openerMine', 'chain:passes',
  ...perPlayerGlobal('me'), ...perPlayerGlobal('opp'),
  ...Array.from({ length: MAX_BF }, (_, i) => [`bf${i}:exists`, `bf${i}:mine`, `bf${i}:theirs`, `bf${i}:contested`,
    `bf${i}:scoredMe`, `bf${i}:scoredOpp`, `bf${i}:myUnits`, `bf${i}:oppUnits`, `bf${i}:myMight`, `bf${i}:oppMight`]).flat(),
  'entitiesTruncated',
  ...(V2 ? GLOBAL_V2_EXT : []),
  ...(V3 ? GLOBAL_V3_EXT : []),
]);

export const ENTITY = layout([
  ...ENTITY_KINDS.map(k => `kind:${k}`), 'known',
  ...ZONES.map(z => `zone:${z}`),
  'ownerMe', 'controllerMe', 'loc:base', ...Array.from({ length: MAX_BF }, (_, i) => `loc:bf${i}`),
  'exhausted', 'faceDown', 'damage', 'stunned', 'empowered', 'enteredThisTurn', 'movedThisTurn', 'isToken', 'attached',
  'attachments', 'attacker', 'defender', 'playedFromHidden', 'hiddenPlayable', 'revealed',
  'counter:buff', 'counter:xp', 'counter:other', 'modifiers',
  'hasChars', 'might', 'mightDelta', 'mightLeft', 'lethal', ...KEYWORDS.map(k => `kw:${k}`),
  ...CARD_TYPES.map(t => `curType:${t}`), 'untargetable', 'grants',
  'cost:energy', 'cost:power', 'cost:known',
  'chain:on', 'chain:pos', 'chain:fromTop', 'chain:mine', ...CHAIN_KINDS.map(k => `chain:${k}`), 'chain:pendingItem', 'chain:targets',
  'bf:card', 'bf:mine', 'bf:theirs', 'bf:contested', 'bf:contestedByMe', 'bf:scoredMe', 'bf:scoredOpp', 'bf:ownerMe',
  'bf:myUnits', 'bf:oppUnits', 'bf:myFacedown', 'bf:oppFacedown',
  'unseen:count',
  'opt:inMyDecision', 'opt:isSource', 'order',
  ...(V2 ? ENTITY_V2_EXT : []),
  ...(V3 ? ENTITY_V3_EXT : []),
]);

export interface Observation {
  version: number;
  player: PlayerId;
  global: Float32Array;          // GLOBAL.dim
  nEntities: number;
  entities: Float32Array;        // nEntities * ENTITY.dim (row-major)
  cardIdx: Int32Array;           // nEntities: index into the static card table / embedding (0 pad, 1 unknown)
  /** pointer map: objId -> entity row (only visible objects; hidden objects have no row) */
  entityOf: Map<ObjId, number>;
  /** chain item id -> entity row (abilities/triggers; spells point at their object row) */
  chainEntityOf: Map<string, number>;
  /** battlefield slot -> entity row of the battlefield card */
  bfEntity: number[];
}

/** The state `player` actually observes (UI-CANCEL: the pre-play board while an opponent can still cancel). */
export function observedState(state: GameState, player: PlayerId): { g: GameState; pending: Decision | null } {
  const cf = state.ex.cancelFor;
  if (cf !== undefined && cf !== player && state.pending?.inStep && state.ex.unit) {
    const g = cancelBase(state);
    return { g, pending: { kind: state.pending.kind, player: state.pending.player, prompt: '', inStep: true } };
  }
  const pd = state.pending;
  return { g: state, pending: pd && pd.player !== player ? { kind: pd.kind, player: pd.player, prompt: '', inStep: pd.inStep } : pd };
}

const SCRATCH = new Float32Array(MAX_ENTITIES * ENTITY.dim);
const ZONE_AT = Object.fromEntries(ZONES.map(z => [z, ENTITY.at[`zone:${z}`]])) as Record<ZoneKind, number>;
const LOC_AT = Array.from({ length: MAX_BF }, (_, i) => ENTITY.at[`loc:bf${i}`]);
const KW_AT: Record<string, number> = Object.fromEntries(KEYWORDS.map(k => [k, ENTITY.at[`kw:${k}`]]));
const TYPE_AT: Record<string, number> = Object.fromEntries(CARD_TYPES.map(t => [t, ENTITY.at[`curType:${t}`]]));

const clip = (x: number, hi: number) => (x > hi ? hi : x < -hi ? -hi : x) / hi;

export function encodeObservation(state: GameState, player: PlayerId, opts: { costs?: boolean } = {}): Observation {
  const { g, pending } = observedState(state, player);
  return withCharsMemo(g, () => encodeInner(g, player, pending, opts.costs !== false));
}

function encodeInner(g: GameState, me: PlayerId, pending: Decision | null, withCosts: boolean): Observation {
  const hidden = hiddenIdsFor(g, me);
  const F = ENTITY.dim, EA = ENTITY.at;
  SCRATCH.fill(0);
  const rows = { length: 0 }; const idxs: number[] = [];
  const entityOf = new Map<ObjId, number>(); const chainEntityOf = new Map<string, number>();
  const bfEntity: number[] = Array(MAX_BF).fill(-1);
  const isMe = (pl: PlayerId | null | undefined) => pl === me;
  const myOpts = new Set<ObjId>();
  if (pending && pending.player === me) for (const o of pending.options ?? []) for (const id of o.objIds ?? []) myOpts.add(id);
  const pendSource = pending?.player === me ? pending.source : undefined;
  const bfObj = new Map<ObjId, number>(); g.battlefields.forEach((b, i) => bfObj.set(b.objId, i));
  const revealed = new Set(g.ex.revealed);

  // per-battlefield tallies (visible facts only; facedown counts are public)
  const nb = g.battlefields.length;
  const tally = Array.from({ length: Math.max(nb, MAX_BF) }, () => ({ myU: 0, opU: 0, myM: 0, opM: 0, myF: 0, opF: 0 }));
  const all = objectList(g);
  const byZone = new Map<ZoneKind, GameObject[]>();
  const zc = new Map<string, number>();
  const attachN = new Map<ObjId, number>();
  for (const o of all) {
    const id = o.id;
    let zl = byZone.get(o.zone); if (!zl) byZone.set(o.zone, zl = []); zl.push(o);
    const zk = o.zone + o.controller; zc.set(zk, (zc.get(zk) ?? 0) + 1);
    if (o.attachedTo) attachN.set(o.attachedTo, (attachN.get(o.attachedTo) ?? 0) + 1);
    const bi = o.battlefieldIndex;
    if (bi === undefined || bi >= tally.length) continue;
    if (o.zone === 'facedown') { if (isMe(o.controller)) tally[bi].myF++; else tally[bi].opF++; }
    else if (o.zone === 'battlefield' && !bfObj.has(id) && !hidden.has(id)) {
      let isU = false, m = 0;
      try { const c = chars(g, id); isU = c.type === 'Unit'; m = Math.max(0, c.might ?? 0); } catch { /* ignore */ }
      if (!isU) continue;
      if (isMe(o.controller)) { tally[bi].myU++; tally[bi].myM += m; } else { tally[bi].opU++; tally[bi].opM += m; }
    }
  }

  const chainPosOf = new Map<ObjId, number>();
  g.chain.forEach((it, i) => { if (it.kind === 'spell') chainPosOf.set(it.source, i); });

  const addObject = (o: GameObject) => {
    if (rows.length >= MAX_ENTITIES || entityOf.has(o.id)) return;
    const r = SCRATCH.subarray(rows.length * F, (rows.length + 1) * F);
    const known = !hidden.has(o.id);
    r[EA['kind:object']] = 1; r[EA.known] = known ? 1 : 0;
    r[ZONE_AT[o.zone]] = 1;
    r[EA.ownerMe] = isMe(o.owner) ? 1 : 0; r[EA.controllerMe] = isMe(o.controller) ? 1 : 0;
    if (o.zone === 'base') r[EA['loc:base']] = 1;
    if ((o.zone === 'battlefield' || o.zone === 'facedown') && o.battlefieldIndex !== undefined && o.battlefieldIndex < MAX_BF) r[LOC_AT[o.battlefieldIndex]] = 1;
    r[EA.exhausted] = o.exhausted ? 1 : 0; r[EA.faceDown] = o.faceDown ? 1 : 0;
    if (known) {
      r[EA.damage] = clip(o.damage, 10); r[EA.stunned] = o.stunned ? 1 : 0; r[EA.empowered] = clip(o.empowered ?? 0, 3);
      r[EA.enteredThisTurn] = o.enteredThisTurn ? 1 : 0; r[EA.movedThisTurn] = o.movedThisTurn ? 1 : 0;
      r[EA.isToken] = o.isToken ? 1 : 0; r[EA.attached] = o.attachedTo ? 1 : 0; r[EA.attachments] = clip(attachN.get(o.id) ?? 0, 4);
      r[EA.attacker] = o.combatRole === 'attacker' ? 1 : 0; r[EA.defender] = o.combatRole === 'defender' ? 1 : 0;
      r[EA.playedFromHidden] = o.playedFromHidden ? 1 : 0;
      r[EA.hiddenPlayable] = o.zone === 'facedown' && o.hiddenTurn !== undefined && o.hiddenTurn < g.turn ? 1 : 0;
      r[EA.revealed] = revealed.has(o.id) ? 1 : 0;
      let other = 0; for (const k in o.counters) if (k !== 'buff' && k !== 'xp') other += o.counters[k] ?? 0;
      r[EA['counter:buff']] = clip(o.counters.buff ?? 0, 5); r[EA['counter:xp']] = clip(o.counters.xp ?? 0, 10);
      r[EA['counter:other']] = clip(other, 10); r[EA.modifiers] = clip(o.modifiers.length, 8);
      const charsZone = o.zone === 'base' || o.zone === 'battlefield' || o.zone === 'legendZone' || o.zone === 'chain' || o.zone === 'championZone' || o.zone === 'facedown';
      if (charsZone) {
        try {
          const c = chars(g, o.id); const d = g.cards[o.cardId];
          r[EA.hasChars] = 1;
          if (c.might !== null) {
            r[EA.might] = clip(c.might, 12); r[EA.mightDelta] = clip(c.might - (d?.might ?? 0), 6);
            r[EA.mightLeft] = clip(c.might - o.damage, 12); r[EA.lethal] = c.might - o.damage <= 0 ? 1 : 0;
          }
          for (const [k, v] of c.keywords) { const at = KW_AT[k]; if (at !== undefined && v) r[at] = Math.min(v, 10) / 5; }
          r[TYPE_AT[c.type] ?? TYPE_AT.Token] = 1;
          r[EA.untargetable] = c.cantBeChosenByEnemy ? 1 : 0; r[EA.grants] = clip(c.grants.length, 4);
        } catch { /* chars can throw on odd transient objects */ }
      }
      if (withCosts && isMe(o.owner) && (o.zone === 'hand' || o.zone === 'championZone')) {
        try { const c = effectivePlayCost(g, me, o.id); if (c) { r[EA['cost:energy']] = clip(c.energy, 12); r[EA['cost:power']] = clip(c.power.length, 4); r[EA['cost:known']] = 1; } } catch { /* ignore */ }
      }
      const cp = chainPosOf.get(o.id);
      if (cp !== undefined) setChain(r, cp, g.chain[cp]);
      const bi = bfObj.get(o.id);
      if (bi !== undefined) {
        const b = g.battlefields[bi]; const t = tally[bi];
        r[EA['bf:card']] = 1; r[EA['bf:mine']] = isMe(b.controller) ? 1 : 0; r[EA['bf:theirs']] = b.controller !== null && !isMe(b.controller) ? 1 : 0;
        r[EA['bf:contested']] = b.contested ? 1 : 0; r[EA['bf:contestedByMe']] = isMe(b.contestedBy) ? 1 : 0;
        r[EA['bf:scoredMe']] = b.scoredThisTurnBy.includes(me) ? 1 : 0; r[EA['bf:scoredOpp']] = b.scoredThisTurnBy.some(x => x !== me) ? 1 : 0;
        r[EA['bf:ownerMe']] = isMe(b.owner) ? 1 : 0;
        r[EA['bf:myUnits']] = clip(t.myU, 6); r[EA['bf:oppUnits']] = clip(t.opU, 6); r[EA['bf:myFacedown']] = clip(t.myF, 3); r[EA['bf:oppFacedown']] = clip(t.opF, 3);
        if (bi < MAX_BF) bfEntity[bi] = rows.length;
      }
      r[EA['opt:inMyDecision']] = myOpts.has(o.id) ? 1 : 0; r[EA['opt:isSource']] = pendSource === o.id ? 1 : 0;
    }
    r[EA.order] = clip(rows.length, MAX_ENTITIES);
    entityOf.set(o.id, rows.length);
    rows.length++; idxs.push(known ? cardIdxOf(o.cardId) : UNKNOWN_IDX);
  };
  function setChain(r: Float32Array, i: number, it: GameState['chain'][number]) {
    r[EA['chain:on']] = 1; r[EA['chain:pos']] = clip(i, 8); r[EA['chain:fromTop']] = clip(g.chain.length - 1 - i, 8);
    r[EA['chain:mine']] = isMe(it.controller) ? 1 : 0; r[EA[`chain:${it.kind}`]] = 1; r[EA['chain:pendingItem']] = it.pending ? 1 : 0;
    let n = 0; for (const t of it.targets) n += t.length; r[EA['chain:targets']] = clip(n, 4);
  }
  const zoneCount = (pl: PlayerId, z: ZoneKind) => zc.get(z + pl) ?? 0;
  const byTs = (a: GameObject, b: GameObject) => a.timestamp - b.timestamp || (a.id < b.id ? -1 : 1);
  for (const zl of byZone.values()) zl.sort(byTs);
  const inZone = (z: ZoneKind) => byZone.get(z) ?? [];
  const objs = (pred: (o: GameObject) => boolean) => all.filter(pred).sort(byTs);
  const visible = (o: GameObject) => !hidden.has(o.id);
  const opp = (pl: PlayerId) => !isMe(pl);

  // 1. battlefields (slot order), legends, champion zones
  g.battlefields.forEach(b => { const o = g.objects[b.objId]; if (o) addObject(o); });
  for (const pl of [me, ...g.players.map(p => p.id).filter(opp)]) {
    const P = g.players[pl]; const L = g.objects[P.legend]; if (L) addObject(L);
    for (const id of P.championZone) if (g.objects[id] && visible(g.objects[id])) addObject(g.objects[id]);
  }
  // 2. board: battlefield units / gear (slot, then timestamp), facedown (hidden ones as unknown), base
  for (const o of inZone('battlefield')) if (!bfObj.has(o.id)) addObject(o);
  for (const o of inZone('facedown')) addObject(o);
  for (const o of inZone('base')) addObject(o);
  // 3. chain (bottom -> top): spells are objects; abilities / triggers are chain-item entities
  g.chain.forEach((it, i) => {
    if (it.kind === 'spell' && g.objects[it.source]) { addObject(g.objects[it.source]); return; }
    if (rows.length >= MAX_ENTITIES) return;
    const r = SCRATCH.subarray(rows.length * F, (rows.length + 1) * F); const src = g.objects[it.source];
    const known = !!src && !hidden.has(src.id);
    r[EA['kind:chainItem']] = 1; r[EA.known] = known ? 1 : 0; r[EA['zone:chain']] = 1;
    r[EA.controllerMe] = isMe(it.controller) ? 1 : 0; r[EA.ownerMe] = src && isMe(src.owner) ? 1 : 0;
    setChain(r, i, it); r[EA.order] = clip(rows.length, MAX_ENTITIES);
    chainEntityOf.set(it.id, rows.length); rows.length++; idxs.push(known ? cardIdxOf(src!.cardId) : UNKNOWN_IDX);
  });
  // 4. my hand (hand order), opponents' revealed hand cards, rune pools
  for (const id of g.players[me].hand) if (g.objects[id]) addObject(g.objects[id]);
  for (const P of g.players) if (opp(P.id)) for (const id of P.hand) if (g.objects[id] && visible(g.objects[id])) addObject(g.objects[id]);
  for (const pl of [me, ...g.players.map(p => p.id).filter(opp)]) for (const id of g.players[pl].runesInPlay) if (g.objects[id]) addObject(g.objects[id]);
  for (const o of inZone('runePool')) if (!entityOf.has(o.id)) addObject(o);
  // 5. other visible objects outside the usual zones (revealed deck cards, revealed set-aside cards, decision objects)
  for (const z of ['mainDeck', 'setAside', 'runeDeck', 'hand'] as ZoneKind[]) for (const o of inZone(z)) if (!entityOf.has(o.id) && visible(o)) addObject(o);
  // 6. unseen multisets (decklist minus everything seen): one count entity per distinct card, per player
  const unseenTotal: number[] = g.players.map(() => 0);
  const unseenRows: { pl: PlayerId; idx: number; n: number }[] = [];
  for (const P of g.players) {
    const cnt = new Map<number, number>();
    for (const id of hidden) {
      const o = g.objects[id];
      if (o.owner !== P.id || o.zone === 'runeDeck') continue;
      if (o.zone === 'setAside') { const t = g.cards[o.cardId]?.type; if (t === 'Battlefield' || t === 'Legend' || t === 'Rune') continue; }
      const k = cardIdxOf(o.cardId); cnt.set(k, (cnt.get(k) ?? 0) + 1); unseenTotal[P.id]++;
    }
    for (const [idx, n] of [...cnt].sort((a, b) => a[0] - b[0])) unseenRows.push({ pl: P.id, idx, n });
  }
  // 7. trash / banishment: most recent first, with the remaining budget (unseen rows are reserved first)
  const pile: GameObject[] = [];
  for (const pl of [me, ...g.players.map(p => p.id).filter(opp)]) {
    const P = g.players[pl];
    for (const id of [...P.trash].reverse()) if (g.objects[id]) pile.push(g.objects[id]);
    for (const id of [...P.banishment].reverse()) if (g.objects[id] && visible(g.objects[id])) pile.push(g.objects[id]);
  }
  // anything else visible that no group covered (banishment of non-owners, transient zones)
  const inPile = new Set(pile.map(o => o.id));
  for (const o of all) if (!entityOf.has(o.id) && !inPile.has(o.id) && visible(o)) pile.push(o);
  let truncated = 0;
  const budget = MAX_ENTITIES - unseenRows.length;
  for (const o of pile) { if (rows.length >= budget) { truncated++; continue; } addObject(o); }
  const unseenRowOf = V2 ? new Map<string, number>() : null;
  for (const u of unseenRows) {
    if (rows.length >= MAX_ENTITIES) { truncated++; continue; }
    if (unseenRowOf) unseenRowOf.set(`${u.pl}:${u.idx}`, rows.length);
    const r = SCRATCH.subarray(rows.length * F, (rows.length + 1) * F);
    r[EA['kind:unseen']] = 1; r[EA.known] = 1; r[EA.ownerMe] = isMe(u.pl) ? 1 : 0; r[EA.controllerMe] = r[EA.ownerMe];
    r[EA['unseen:count']] = clip(u.n, 3); r[EA.order] = clip(rows.length, MAX_ENTITIES);
    rows.length++; idxs.push(u.idx);
  }

  // ---------------- global ----------------
  const G = new Float32Array(GLOBAL.dim); const GA = GLOBAL.at;
  G[GA.myTurn] = isMe(g.activePlayer) ? 1 : 0; G[GA.iAmFirst] = isMe(g.firstPlayer) ? 1 : 0;
  G[GA.turn] = clip(g.turn, 30); G[GA.victoryScore] = clip(g.victoryScore, 12);
  if (GA[`phase:${g.phase}`] !== undefined) G[GA[`phase:${g.phase}`]] = 1;
  if (!pending) G[GA['pending:none']] = 1;
  else {
    G[GA['pending:mine']] = isMe(pending.player) ? 1 : 0;
    if (GA[`pending:${pending.kind}`] !== undefined) G[GA[`pending:${pending.kind}`]] = 1;
    G[GA['pending:inStep']] = pending.inStep ? 1 : 0;
    if (isMe(pending.player)) {
      G[GA['pending:min']] = clip(pending.min ?? 0, 8); G[GA['pending:max']] = clip(pending.max ?? 0, 8);
      G[GA['pending:nOptions']] = clip(pending.options?.length ?? 0, 16);
      if (pending.hint) G[GA[`pending:hint:${pending.hint}`]] = 1;
      G[GA['pending:hasSource']] = pending.source ? 1 : 0;
      G[GA['pending:canCancel']] = g.ex.cancelFor === me ? 1 : 0;
    }
  }
  const sd = g.showdown;
  if (sd) {
    G[GA['showdown:active']] = 1; G[GA['showdown:combat']] = sd.isCombat ? 1 : 0; G[GA['showdown:closing']] = sd.stage === 'closing' ? 1 : 0;
    G[GA['showdown:focusMe']] = isMe(sd.focus) ? 1 : 0; G[GA['showdown:iAttack']] = isMe(sd.attacker) ? 1 : 0; G[GA['showdown:iDefend']] = isMe(sd.defender) ? 1 : 0;
    if (sd.battlefieldIndex < MAX_BF) G[GA[`showdown:bf${sd.battlefieldIndex}`]] = 1;
    G[GA['showdown:passedMe']] = sd.passes.includes(me) ? 1 : 0; G[GA['showdown:passedOpp']] = sd.passes.some(x => !isMe(x)) ? 1 : 0;
  }
  G[GA['chain:len']] = clip(g.chain.length, 8);
  G[GA['chain:topMine']] = g.chain.length && isMe(g.chain[g.chain.length - 1].controller) ? 1 : 0;
  G[GA['chain:openerMine']] = isMe(g.ex.chainOpener?.player) ? 1 : 0; G[GA['chain:passes']] = clip(g.ex.passes.length, 4);
  const oppId = g.players.find(p => !isMe(p.id))?.id ?? me;
  for (const [who, pl] of [['me', me], ['opp', oppId]] as const) {
    const P = g.players[pl]; const s = (k: string, v: number) => { G[GA[`${who}:${k}`]] = v; };
    s('points', clip(P.points, 12)); s('toWin', clip(g.victoryScore - P.points, 12));
    s('hand', clip(P.hand.length, 12)); s('mainDeck', clip(P.mainDeck.length, 40)); s('runeDeck', clip(P.runeDeck.length, 12));
    s('runesInPlay', clip(P.runesInPlay.length, 12));
    s('runesReady', clip(P.runesInPlay.filter(id => g.objects[id] && !g.objects[id].exhausted).length, 12));
    s('trash', clip(P.trash.length, 40)); s('banishment', clip(P.banishment.length, 12));
    s('baseUnits', clip(zoneCount(pl, 'base'), 10));
    s('bfUnits', clip(tally.reduce((a, t) => a + (isMe(pl) ? t.myU : t.opU), 0), 10));
    s('facedown', clip(zoneCount(pl, 'facedown'), 3)); s('xp', clip(P.xp ?? 0, 10)); s('turnsTaken', clip(P.turnsTaken ?? 0, 20));
    s('energy', clip(P.pool.energy, 12));
    for (const d of DOMAINS) s(`power:${d}`, clip(P.pool.power[d] ?? 0, 6));
    s('restricted', clip((P.poolRestricted ?? []).reduce((a, x) => a + x.amount, 0), 6));
    s('unseen', clip(unseenTotal[pl] ?? 0, 40));
    const rd: Record<string, number> = {};
    for (const id of P.runeDeck) { const d = g.cards[g.objects[id]?.cardId]?.domains[0]; if (d) rd[d] = (rd[d] ?? 0) + 1; }
    for (const d of DOMAINS) s(`runeDeck:${d}`, clip(rd[d] ?? 0, 12));
    s('mulliganDone', P.mulliganDone ? 1 : 0); s('legendExhausted', g.objects[P.legend]?.exhausted ? 1 : 0);
  }
  for (let i = 0; i < MAX_BF; i++) {
    const b = g.battlefields[i]; if (!b) continue; const t = tally[i]; const s = (k: string, v: number) => { G[GA[`bf${i}:${k}`]] = v; };
    s('exists', 1); s('mine', isMe(b.controller) ? 1 : 0); s('theirs', b.controller !== null && !isMe(b.controller) ? 1 : 0);
    s('contested', b.contested ? 1 : 0); s('scoredMe', b.scoredThisTurnBy.includes(me) ? 1 : 0); s('scoredOpp', b.scoredThisTurnBy.some(x => !isMe(x)) ? 1 : 0);
    s('myUnits', clip(t.myU, 6)); s('oppUnits', clip(t.opU, 6)); s('myMight', clip(t.myM, 20)); s('oppMight', clip(t.opM, 20));
  }
  G[GA.entitiesTruncated] = clip(truncated, 20);
  if (V2) encodeV2(g, me, pending, hidden, rows.length, entityOf, chainEntityOf, G, unseenRowOf!);
  if (V3) encodeV3(g, me, pending, rows.length, entityOf, chainEntityOf, bfEntity, G);

  const n = rows.length;
  const entities = SCRATCH.slice(0, n * F);
  return { version: ENCODER_VERSION, player: me, global: G, nEntities: n, entities, cardIdx: Int32Array.from(idxs), entityOf, chainEntityOf, bfEntity };
}

// ---------------- schema v2 extension (epyc-3 spec §3.2, §4.1, §4.2) ----------------
// Runs after every row is placed (v1 rows untouched), from the observed state `g` and `pending` only. Hidden-information
// rules (spec §4.2; object ids survive determinize(), so the leak test cannot see id-keyed leaks, see
// tests/ai/encode/v2-columns.test.ts):
// - tgt:*, usedThisTurn, delayed:source/ref, link:*, tok:* only on rows with known = 1
// - a chain target without a known row (hidden, or no row) only counts in its item's chain:tgtHidden
// - delayed abilities whose source is hidden from `me` are skipped everywhere
// - earlier answers: only `me`'s own choose actions of the unit, only while `me` is answering an in-step decision
// - the prompt only gives "(k of n)"; no words are read
const USAGE_PREFIXES: [string, string][] = [['mem:', ':'], ['B8:', ':'], ['', '#']];
const PART_RE = /\((\d+) of (\d+)\)/;
const TOKEN_AT = new Map(TOKEN_COLUMNS.map(([id, c]) => [id, c]));

function encodeV2(g: GameState, me: PlayerId, pending: Decision | null, hidden: Set<ObjId>, n: number,
  entityOf: Map<ObjId, number>, chainEntityOf: Map<string, number>, G: Float32Array, unseenRowOf: Map<string, number>): void {
  const F = ENTITY.dim, EA = ENTITY.at, GA = GLOBAL.at, S = SCRATCH;
  const KNOWN = EA.known;
  const known = (r: number) => S[r * F + KNOWN] === 1;

  // --- chain targets
  const chain = g.chain, L = chain.length;
  let topMine = 0, topOpp = 0;
  if (L) {
    const itemRow = new Map<string, number>(), itemCtl = new Map<string, PlayerId>();
    for (const it of chain) {
      const r = it.kind === 'spell' ? entityOf.get(it.source) : chainEntityOf.get(it.id);
      if (r !== undefined) itemRow.set(it.id, r);
      itemCtl.set(it.id, it.controller);
    }
    const tN = new Map<number, { n: number; top: boolean; mine: boolean; opp: boolean; fromTop: number }>();
    for (let i = 0; i < L; i++) {
      const it = chain[i]; const fromTop = L - 1 - i; const mineItem = it.controller === me;
      let mine = 0, opp = 0, hid = 0;
      const rowsHere: number[] = [];
      for (const grp of it.targets) for (const id of grp) {
        let r = entityOf.get(id); let ctl: PlayerId | undefined;
        if (r !== undefined) ctl = g.objects[id]?.controller;
        else { r = itemRow.get(id); ctl = itemCtl.get(id); }
        if (r === undefined || !known(r)) { hid++; continue; }
        if (ctl === me) mine++; else opp++;
        if (rowsHere.includes(r)) continue;
        rowsHere.push(r);
        let t = tN.get(r); if (!t) tN.set(r, t = { n: 0, top: false, mine: false, opp: false, fromTop });
        t.n++; if (fromTop === 0) t.top = true; if (mineItem) t.mine = true; else t.opp = true; if (fromTop < t.fromTop) t.fromTop = fromTop;
      }
      const r = itemRow.get(it.id);
      if (r !== undefined) {
        const o = r * F;
        S[o + EA['chain:tgtMine']] = clip(mine, 4); S[o + EA['chain:tgtOpp']] = clip(opp, 4); S[o + EA['chain:tgtHidden']] = clip(hid, 4);
      }
      if (fromTop === 0) { topMine = mine ? 1 : 0; topOpp = opp ? 1 : 0; }
    }
    for (const [r, t] of tN) {
      const o = r * F;
      S[o + EA['tgt:n']] = clip(t.n, 4); S[o + EA['tgt:byTop']] = t.top ? 1 : 0; S[o + EA['tgt:byMine']] = t.mine ? 1 : 0;
      S[o + EA['tgt:byOpp']] = t.opp ? 1 : 0; S[o + EA['tgt:fromTop']] = clip(1 + t.fromTop, 8);
    }
  }
  G[GA['chain:topTgtMine']] = topMine; G[GA['chain:topTgtOpp']] = topOpp;

  // --- earlier answers of this unit (own, in-step) and "(k of n)" prompts
  if (pending && pending.player === me) {
    if (pending.inStep && g.ex.unit) {
      let answered = 0; const picked = new Map<number, number>();
      for (const a of g.ex.unit.actions) {
        if (a.type !== 'choose' || a.player !== me) continue;
        answered++;
        // option ids of target / card choices are object ids (targets.ts chooseGroup, context.ts chooseCards)
        for (const id of a.optionIds) { const r = entityOf.get(id); if (r !== undefined) picked.set(r, (picked.get(r) ?? 0) + 1); }
      }
      G[GA['pending:answered']] = clip(answered, 4);
      for (const [r, k] of picked) S[r * F + EA['ans:picked']] = clip(k, 2);
    }
    const m = PART_RE.exec(pending.prompt ?? '');
    if (m) { G[GA['pending:partK']] = clip(Number(m[1]), 4); G[GA['pending:partN']] = clip(Number(m[2]), 4); }
  }

  // --- per-turn history: plays this turn (Legion), once-per-turn use, delayed effects
  const oppId = g.players.find(p => p.id !== me)?.id ?? me;
  G[GA['me:playsThisTurn']] = clip(g.ex.playedThisTurn[me]?.length ?? 0, 6); G[GA['opp:playsThisTurn']] = clip(g.ex.playedThisTurn[oppId]?.length ?? 0, 6);
  G[GA['me:gearPlaysThisTurn']] = clip(g.ex.usage[`playsCompletedGear:${me}`] ?? 0, 3);
  G[GA['opp:gearPlaysThisTurn']] = clip(g.ex.usage[`playsCompletedGear:${oppId}`] ?? 0, 3);
  // usage keys "<id>#<epoch>#<key>" (events.ts usageKey), "mem:<id>#<epoch>:<key>" (context.ts remember),
  // "B8:<id>#<epoch>:<key>" (cards/helpers/B8.ts markThisTurn): per object id, [epoch, count] pairs
  const used = new Map<ObjId, number[]>();
  for (const k in g.ex.usage) {
    const v = g.ex.usage[k]; if (!v) continue;
    for (const [pre, sep] of USAGE_PREFIXES) {
      if (pre && !k.startsWith(pre)) continue;
      const h = k.indexOf('#', pre.length); if (h <= pre.length) break;
      let j = h + 1; while (j < k.length && k.charCodeAt(j) >= 48 && k.charCodeAt(j) <= 57) j++;
      if (j === h + 1 || k[j] !== sep) break;
      const id = k.slice(pre.length, h); let l = used.get(id); if (!l) used.set(id, l = []);
      l.push(Number(k.slice(h + 1, j)), v);
      break;
    }
  }
  const delayed = g.ex.delayed.filter(d => d.source === null || d.source === undefined || !hidden.has(d.source));
  const dSrc = new Map<ObjId, number>(), dRef = new Map<ObjId, number>();
  let dMe = 0, dOpp = 0, dEot = 0, dEoc = 0, dLater = 0;
  for (const d of delayed) {
    if (d.controller === me) dMe++; else dOpp++;
    if (d.expires === 'endOfTurn') dEot++; else if (d.expires === 'endOfCombat') dEoc++; else dLater++;
    if (d.source) dSrc.set(d.source, (dSrc.get(d.source) ?? 0) + 1);
    const data = d.data as { obj?: unknown; objs?: unknown } | undefined;
    const refs = new Set<ObjId>();
    if (typeof data?.obj === 'string') refs.add(data.obj);
    if (Array.isArray(data?.objs)) for (const x of data.objs) if (typeof x === 'string') refs.add(x);
    for (const x of refs) dRef.set(x, (dRef.get(x) ?? 0) + 1);
  }
  G[GA['me:delayed']] = clip(dMe, 4); G[GA['opp:delayed']] = clip(dOpp, 4);
  G[GA['delayed:endOfTurn']] = clip(dEot, 4); G[GA['delayed:endOfCombat']] = clip(dEoc, 4); G[GA['delayed:later']] = clip(dLater, 4);

  // --- per known object row: once-per-turn use, delayed links, Equipment link, token identity
  const linkCode = (o: number, hostRow: number) => {
    const r = hostRow + 1;
    S[o + EA['link:0']] = Math.sin(0.37 * r); S[o + EA['link:1']] = Math.cos(0.37 * r);
    S[o + EA['link:2']] = Math.sin(1.91 * r); S[o + EA['link:3']] = Math.cos(1.91 * r);
  };
  for (const [id, r] of entityOf) {
    if (r >= n || !known(r)) continue;
    const ob = g.objects[id]; if (!ob) continue;
    const o = r * F;
    const u = used.get(id);
    if (u) { const ep = ob.epoch ?? 0; let s = 0; for (let i = 0; i < u.length; i += 2) if (u[i] === ep) s += u[i + 1]; if (s) S[o + EA.usedThisTurn] = clip(s, 3); }
    const ds = dSrc.get(id); if (ds) S[o + EA['delayed:source']] = clip(ds, 3);
    const dr = dRef.get(id); if (dr) S[o + EA['delayed:ref']] = clip(dr, 3);
    const tc = TOKEN_AT.get(ob.cardId); if (tc) S[o + EA[tc]] = 1;
    if (ob.attachedTo) {
      const h = entityOf.get(ob.attachedTo);
      if (h !== undefined && known(h)) { linkCode(o, h); linkCode(h * F, h); }
    }
  }
  if (g.ex.known) encodeKnown(g, me, oppId, hidden, entityOf, unseenRowOf, G);
}

// --- seen-card memory (engine/known.ts). Only my own record (g.ex.known[me]) describes hidden cards; the opponent's
// record is read only for its entries on my own hand cards (what they know of my hand, which I can see). Every entry
// is checked against the observed state (object hidden from me, still in the recorded zone) and read as counts per
// (owner, card, place) on the unseen rows, never per hidden object: which object holds a known card in a hand or a
// recycle group is not something the player knows, and determinize() may move it (tests/ai/encode/known.test.ts).
const KN_TOP = 3;   // "top" = the next KN_TOP draws
function encodeKnown(g: GameState, me: PlayerId, oppId: PlayerId, hidden: Set<ObjId>, entityOf: Map<ObjId, number>,
  unseenRowOf: Map<string, number>, G: Float32Array): void {
  const F = ENTITY.dim, EA = ENTITY.at, GA = GLOBAL.at, S = SCRATCH;
  const mine = g.ex.known![me];
  type Cnt = { hand: number; fd: number; top: number; next: number; deep: number; other: number };
  const cnt = new Map<number, Cnt>();
  const deckPos = new Map<ObjId, number>();
  for (const P of g.players) P.mainDeck.forEach((id, i) => deckPos.set(id, i));
  const groupMax = new Map<number, number>();
  const known: [ObjId, string | null, string, number][] = [];
  if (mine) for (const id in mine) {
    const [card, zone, grp] = mine[id]; const o = g.objects[id];
    if (!o || !hidden.has(id) || zoneInstance(o) !== zone) continue;
    known.push([id, card, zone, grp]);
    if (grp) groupMax.set(grp, Math.max(groupMax.get(grp) ?? -1, deckPos.get(id) ?? Infinity));
  }
  const topKnown = [new Set<number>(), new Set<number>()];   // me / opp deck: positions known exactly
  const deckKnown = [0, 0];
  let oppHand = 0;
  for (const [id, card, zone, grp] of known) {
    if (card === null) continue;
    const o = g.objects[id];
    const row = unseenRowOf.get(`${o.owner}:${cardIdxOf(card)}`);
    const who = o.owner === me ? 0 : 1;
    let c: Cnt | undefined;
    if (row !== undefined) { c = cnt.get(row); if (!c) cnt.set(row, c = { hand: 0, fd: 0, top: 0, next: Infinity, deep: 0, other: 0 }); }
    if (zone.startsWith('hand:')) { if (c) c.hand++; if (who) oppHand++; }
    else if (zone.startsWith('facedown:')) { if (c) c.fd++; }
    else if (zone.startsWith('mainDeck:')) {
      deckKnown[who]++;
      const pos = deckPos.get(id) ?? Infinity;
      if (grp === 0) {
        topKnown[who].add(pos);
        if (c) { if (pos < KN_TOP) c.top++; else c.deep++; if (pos < c.next) c.next = pos; }
      } else if (c) { if ((groupMax.get(grp) ?? Infinity) < KN_TOP) c.top++; else c.deep++; }
    } else if (c) c.other++;
  }
  for (const [row, c] of cnt) {
    const o = row * F;
    S[o + EA['kn:hand']] = clip(c.hand, 3); S[o + EA['kn:facedown']] = clip(c.fd, 3);
    S[o + EA['kn:deckTop']] = clip(c.top, 3); S[o + EA['kn:deckNext']] = c.next === Infinity ? 0 : clip(1 + c.next, 8);
    S[o + EA['kn:deckDeep']] = clip(c.deep, 3); S[o + EA['kn:other']] = clip(c.other, 3);
  }
  const run = (s: Set<number>) => { let k = 0; while (s.has(k)) k++; return k; };
  G[GA['me:deckKnownTop']] = clip(run(topKnown[0]), 4); G[GA['me:deckKnown']] = clip(deckKnown[0], 8);
  G[GA['opp:deckKnownTop']] = clip(run(topKnown[1]), 4); G[GA['opp:deckKnown']] = clip(deckKnown[1], 8);
  G[GA['opp:handKnown']] = clip(oppHand, 6);
  // the opponent's knowledge of my hand (their entries on my hand cards; I see my hand, so this tells me nothing hidden)
  const theirs = g.ex.known![oppId];
  let byOpp = 0;
  if (theirs && oppId !== me) for (const id in theirs) {
    const o = g.objects[id]; const e = theirs[id];
    if (!o || o.zone !== 'hand' || o.owner !== me || e[1] !== `hand:${me}` || e[0] === null || hidden.has(id)) continue;
    byOpp++;
    const r = entityOf.get(id); if (r !== undefined) S[r * F + EA['kn:oppKnows']] = 1;
  }
  G[GA['me:handKnownByOpp']] = clip(byOpp, 6);
}

// ---------------- schema v3 extension (docs/ai/schema-v3-spec.md §4) ----------------
// Runs after encodeV2, from the observed state `g` and `pending` only, and writes only the v3 columns. Hidden-information
// rules: every entity column is written only on rows with known = 1 (object ids survive determinize(), so the leak test
// cannot see an id-keyed leak: tests/ai/encode/v3-columns.test.ts); a link, a permission or a declared fact whose object
// has no known row is skipped everywhere; a declared fact with vis 'controller' is shown to its controller only; the
// prompt is the observer's own (another player's prompt is blanked by observedState()).
const TIMED = new Set(['endOfTurn', 'endOfCombat', 'nextTurn']);
const CARD_AB = /^card:[^:]+:(\d+)$/;
function fnv(s: string): number { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; }
const PROMPT_CACHE = new Map<string, Float32Array>();
/** averaged bag of hashed words of a prompt (numbers are words too: "[1]" and "[2]" differ) */
function promptBuckets(prompt: string): Float32Array {
  let b = PROMPT_CACHE.get(prompt);
  if (!b) {
    b = new Float32Array(PROMPT_BUCKETS);
    const words = prompt.toLowerCase().match(/[a-z0-9+\-']+/g) ?? [];
    for (const w of words) b[fnv('p/' + w) % PROMPT_BUCKETS] += 1 / words.length;
    if (PROMPT_CACHE.size < 20000) PROMPT_CACHE.set(prompt, b);
  }
  return b;
}
const CHAIN_BUCKET = new Map<string, number>();
function chainBucket(s: string): number { let b = CHAIN_BUCKET.get(s); if (b === undefined) { b = fnv('c/' + s) % CHAIN_HASH_BUCKETS; if (CHAIN_BUCKET.size < 20000) CHAIN_BUCKET.set(s, b); } return b; }

function encodeV3(g: GameState, me: PlayerId, pending: Decision | null, n: number, entityOf: Map<ObjId, number>,
  chainEntityOf: Map<string, number>, bfEntity: number[], G: Float32Array): void {
  const F = ENTITY.dim, EA = ENTITY.at, GA = GLOBAL.at, S = SCRATCH;
  const KNOWN = EA.known;
  const known = (r: number | undefined): r is number => r !== undefined && r < n && S[r * F + KNOWN] === 1;
  const oppId = g.players.find(p => p.id !== me)?.id ?? me;

  // --- global: additional turns, completed plays, restricted resources by what they pay for, the engine's per-turn counters
  let xMe = 0, xOpp = 0; for (const p of g.ex.extraTurns) if (p === me) xMe++; else xOpp++;
  G[GA['me:extraTurns']] = clip(xMe, 2); G[GA['opp:extraTurns']] = clip(xOpp, 2); G[GA['turn:extra']] = g.ex.memo.__inExtraTurn ? 1 : 0;
  G[GA['chain:openerTrigger']] = g.chain.length && g.ex.chainOpener?.byTrigger ? 1 : 0;
  for (const [who, pl] of [['me', me], ['opp', oppId]] as const) {
    G[GA[`${who}:playsCompleted`]] = clip(g.ex.usage[`playsCompleted:${pl}`] ?? 0, 6);
    for (const r of g.players[pl].poolRestricted ?? []) {
      const only = String(r.only).toLowerCase(); let hit = false;
      for (const c of RESTRICT_CLASSES) if (only.includes(c)) { G[GA[`${who}:restricted:${c}`]] += r.amount / 4; hit = true; }
      if (!hit) G[GA[`${who}:restricted:other`]] += r.amount / 4;
    }
    for (const c of [...RESTRICT_CLASSES, 'other']) { const k = GA[`${who}:restricted:${c}`]; if (G[k] > 1) G[k] = 1; }
    for (const [name, cap] of TURN_COUNTS) { const v = g.ex.counts[`${name}:${pl}`]; if (v) G[GA[`${who}:tc:${name}`]] = clip(v, cap); }
  }
  if (pending && pending.player === me && pending.prompt) G.set(promptBuckets(pending.prompt), GA['prompt:h0']);

  // --- chain rows
  for (const it of g.chain) {
    const r = it.kind === 'spell' ? entityOf.get(it.source) : chainEntityOf.get(it.id);
    if (!known(r)) continue;
    const o = r * F;
    if (it.kind !== 'spell') {
      const key = it.abilityKey ?? (it.abilityIndex !== undefined ? (it.abilityIndex >= 900 ? `builtin:${it.abilityIndex}` : `card::${it.abilityIndex}`) : '');
      const m = CARD_AB.exec(key);
      if (m) { const i = Number(m[1]); S[o + EA[i >= 3 ? 'chain:ab3+' : `chain:ab${i}`]] = 1; }
      else if (key) {
        if (key.startsWith('builtin:')) S[o + EA['chain:abBuiltin']] = 1; else if (key.startsWith('delayed:')) S[o + EA['chain:abDelayed']] = 1;
        S[o + EA[`chain:h${chainBucket(key)}`]] = 1;
      }
    }
    if (it.mode !== undefined) S[o + EA[`chain:h${chainBucket('mode=' + it.mode)}`]] = 1;
    if (it.repeat) S[o + EA['chain:repeat']] = clip(it.repeat, 2);
    if (it.x !== undefined) S[o + EA['chain:x']] = clip(it.x, 10);
    if (it.fromHidden) S[o + EA['chain:fromHidden']] = 1;
    if (it.viaFlow) S[o + EA['chain:viaFlow']] = 1;
    if (it.choices?.accelerate) S[o + EA['chain:accelerate']] = 1;
    const dest = it.choices?.dest;
    if (dest === 'base') S[o + EA['chain:destBase']] = 1;
    else if (typeof dest === 'number') { S[o + EA['chain:destBf']] = 1; const b = bfEntity[dest]; if (known(b)) S[b * F + EA['bf:playDest']] = 1; }
  }

  // --- play permissions, linked banishment
  for (const pp of g.ex.playPermissions) {
    const ob = g.objects[pp.obj]; const r = entityOf.get(pp.obj);
    if (!ob || (ob.epoch ?? 0) !== pp.epoch || !known(r)) continue;
    S[r * F + EA[pp.player === me ? 'permit:me' : 'permit:opp']] = 1;
  }
  let anyLink = false; for (const _ in g.ex.links) { anyLink = true; break; }
  if (anyLink) for (const id in g.ex.links) {
    const l = g.ex.links[id]; const ob = g.objects[id], by = g.objects[l.by];
    if (!ob || ob.zone !== 'banishment' || !by || (by.epoch ?? 0) !== l.epoch) continue;
    const r = entityOf.get(id), h = entityOf.get(l.by);
    if (!known(r) || !known(h)) continue;
    S[r * F + EA['ban:linked']] = 1;
    const k = h * F + EA['ban:holds']; S[k] = Math.min(1, S[k] + 0.25);
  }

  // --- per known object row: timed modifiers, Might past the clip, declared card facts
  const tagsMine: string[] = [], tagsOpp: string[] = [];
  for (const [id, r] of entityOf) {
    if (!known(r)) continue;
    const ob = g.objects[id]; if (!ob) continue;
    const o = r * F;
    if (ob.modifiers.length) {
      let mt = 0, nt = 0, nl = 0, kw = 0;
      for (const m of ob.modifiers) {
        if (TIMED.has(m.duration)) { nt++; mt += m.might ?? 0; kw += (m.addKeywords?.length ?? 0) + (m.grants?.length ?? 0) + (m.cantBeChosenByEnemy ? 1 : 0); }
        else nl++;
      }
      S[o + EA['mod:mightTimed']] = clip(mt, 6); S[o + EA['mod:timed']] = clip(nt, 4); S[o + EA['mod:lasting']] = clip(nl, 4); S[o + EA['mod:kwTimed']] = clip(kw, 3);
    }
    // `might` is clip(might, 12): the part above 12 (the v2 column saturates)
    if (S[o + EA.might] >= 1) { try { const c = chars(g, id); if (c.might !== null && c.might > 12) S[o + EA.mightOver] = clip(c.might - 12, 12); } catch { /* as the v1 block */ } }
    const decls = declaredFacts(ob.cardId);
    if (decls) for (const d of decls) {
      if (d.vis === 'controller' && ob.controller !== me) continue;
      const v = factValue(g, d, ob);
      if (v === undefined || v === null || v === false) continue;
      let x = 0;
      if (d.kind === 'count') x = clip(Array.isArray(v) ? v.length : Number(v) || 0, d.cap ?? 4);
      else if (d.kind === 'flag') x = v ? 1 : 0;
      else if (typeof v === 'string' && v) { x = 1; if (ob.zone === 'base' || ob.zone === 'battlefield') (ob.controller === me ? tagsMine : tagsOpp).push(v); }
      if (x) S[o + EA[`cf:${d.lasting ? 'memo' : 'turn'}${d.slot}`]] = x;
    }
  }
  // units in play that a named tag reaches (the tag is named by a permanent I / the opponent control)
  if (tagsMine.length || tagsOpp.length) for (const [id, r] of entityOf) {
    if (!known(r)) continue;
    const ob = g.objects[id]; if (!ob || (ob.zone !== 'base' && ob.zone !== 'battlefield')) continue;
    let tags: readonly string[] | undefined;
    try { const c = chars(g, id); if (c.type !== 'Unit') continue; tags = c.tags; } catch { continue; }
    if (!tags) continue;
    if (tagsMine.some(t => tags!.includes(t))) S[r * F + EA['tag:hitMine']] = 1;
    if (tagsOpp.some(t => tags!.includes(t))) S[r * F + EA['tag:hitOpp']] = 1;
  }
}

/** Pad an observation to MAX_ENTITIES rows (+ mask), for consumers that want fixed shapes. */
export function toPadded(o: Observation): { entities: Float32Array; cardIdx: Int32Array; mask: Uint8Array } {
  const F = ENTITY.dim;
  const entities = new Float32Array(MAX_ENTITIES * F); entities.set(o.entities);
  const cardIdx = new Int32Array(MAX_ENTITIES); cardIdx.set(o.cardIdx);
  const mask = new Uint8Array(MAX_ENTITIES); mask.fill(1, 0, o.nEntities);
  return { entities, cardIdx, mask };
}

export type { Action };
