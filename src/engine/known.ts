// KNOWN-CARDS: each player's memory of card identities in zones hidden from them (state.ex.known).
//
// A player legitimately keeps knowing a card after it goes out of sight: the cards The Candlelit Sanctum left on top of
// their deck (and the order they chose), a card revealed and then recycled to the bottom, a unit Rebuke returned to the
// opponent's hand, The Good Stuff going back to hand. Nothing else in the state remembers this: g.ex.revealed is cleared
// when the chain resolves (chain.ts), and pending options only show while the decision is open.
//
// The record is OFF unless a caller starts it (startKnownTracking, the AI layer does it for schema-v2 games): then
// applyAction keeps it up to date after every step (game.ts) and getView never ships it (hidden-ids.ts aliasView).
// With it off the engine's states, events and views are exactly as before.
//
// ex.known[observer][objId] = [cardId | null, zone instance when recorded, group]
//  - only objects hidden from `observer` (hidden-ids.ts hiddenIdsFor), in a hand, main deck, facedown or set aside
//  - mainDeck, group 0: the observer knows the card at this object's deck position (the index in the deck array; deck
//    positions move publicly: draws from the top, cards put on the top or bottom)
//  - mainDeck, group g > 0: several cards recycled at once are put at the bottom in a random order (CR 416.4): the
//    observer knows which cards occupy the positions of the group's objects, not which is where. Members the observer
//    did not identify are entries with card null. A group loses all its entries as soon as one member leaves.
//  - hand / facedown / set aside: unordered. An entry means "this zone holds a copy of this card"; consumers use counts
//    per (zone, card) only (the encoder, the determiniser), never which object holds it. So when a copy of X leaves
//    the zone in plain sight, one known X goes (the observer cannot tell whether it was the one they knew), and when a
//    card leaves it unseen (hidden facedown, put into a deck), one known copy of every card goes.
//
// When knowledge is gained (per observer, per step = one applyAction):
//  - the object was visible to the observer in the state they were last shown, or was named by a `reveal` /
//    `revealedFromDeck` event, or by their own `lookedAt` event, during the step, and is now hidden from them
//  - a known card on top of a deck that is drawn ("draw" event) is followed into its owner's hand
// When it is lost:
//  - another player privately looks at the object (`lookedAt` by someone else) after the observer last saw it
//  - its deck is shuffled (`burnOut`), or the deck's order changed while the rng moved (any other randomisation),
//    or the object's place among the cards that stayed in the deck changed and the observer did not see it this step
//  - it moves to another hidden zone (except the followed draw), or into sight (then the encoder sees it anyway)
// While an opponent can still cancel a play (UI-CANCEL), the others are shown the board from before it, so their
// records do not change (as trackHidden does for the view aliases). A rollback or a cancel returns the record of the
// state before the play (the engine undoes the play; nothing that happened inside it is remembered).
import type { GameEvent, GameState, ObjId, PlayerId } from './types.ts';
import { zoneInstance } from './hidden-ids.ts';
import { ruleApplies } from './rules.ts';
import { lookedAtBy } from './looks.ts';

/** [card id (null: an unidentified member of a recycle group), zone instance when recorded, group (0 = exact)] */
export type KnownEntry = [string | null, string, number];
/** per observer (player id as a key): object id -> entry */
export type KnownRecord = Record<string, Record<ObjId, KnownEntry>>;

const TRACKED = new Set(['hand', 'mainDeck', 'facedown', 'setAside']);

/** Turn the record on for a game (empty: nothing is known yet). The AI layer calls it right after createGame. */
export function startKnownTracking(g: GameState): void {
  const r: KnownRecord = {};
  for (const p of g.players) r[p.id] = {};
  g.ex.known = r;
}

// ---------------------------------------------------------------- visibility (mirrors hidden-ids.ts hiddenIdsFor)

interface Vis { rev: Set<ObjId>; over: boolean }
function visOf(s: GameState, v: PlayerId): Vis {
  const rev = new Set(s.ex.revealed);
  if (s.pending && s.pending.player === v) {
    for (const o of s.pending.options ?? []) for (const id of o.objIds ?? []) rev.add(id);
    if (s.pending.source) rev.add(s.pending.source);
  }
  // LOOK-FIX (website): the deck cards v is looking at are visible to v, as in hiddenIdsFor
  for (const id of lookedAtBy(s, v)) rev.add(id);
  return { rev, over: s.winner !== null || s.phase === 'gameOver' };
}
/** Is `id` hidden from `v` in `s`? Exactly hiddenIdsFor(s, v).has(id) (tests/engine/known.test.ts checks it). */
export function hiddenFromViewer(s: GameState, vis: Vis, v: PlayerId, id: ObjId): boolean {
  const o = s.objects[id];
  if (!o) return false;
  let hidden = false;
  if (o.zone === 'mainDeck' || o.zone === 'runeDeck' || o.zone === 'setAside') hidden = true;
  else if (o.zone === 'hand') hidden = o.owner !== v;
  else if (o.zone === 'facedown') hidden = o.controller !== v && !vis.over && !ruleApplies(s, 'seeFacedown', v, id);
  return hidden && !vis.rev.has(id);
}
export function visibilityOf(s: GameState, v: PlayerId): Vis { return visOf(s, v); }

/** UI-CANCEL: `v` is being shown the board from before the play in progress (obs.ts observedState, getView). */
function masked(s: GameState, v: PlayerId): boolean {
  return s.ex.cancelFor !== undefined && s.ex.cancelFor !== v && !!s.pending?.inStep && !!s.ex.unit;
}

// ---------------------------------------------------------------- what the step's events say

interface StepInfo {
  sightAll: Map<ObjId, number>;                  // reveal / revealedFromDeck: last event index
  sightBy: Map<PlayerId, Map<ObjId, number>>;    // the player's own lookedAt: object -> last index
  looks: Map<ObjId, [PlayerId, number][]>;       // private looks (lookedAt): who, when
  draws: Map<ObjId, number>;
  recycled: Map<ObjId, number>;
  groups: Map<ObjId, number>;                    // members of a multi-card recycle into one main deck -> group id
  burnOut: Map<PlayerId, number>;
}

function idsOf(x: unknown): ObjId[] {
  if (typeof x === 'string') return [x];
  if (Array.isArray(x)) return x.filter((y): y is string => typeof y === 'string');
  return [];
}

const STEP_TYPES = new Set(['reveal', 'revealedFromDeck', 'lookedAt', 'draw', 'burnOut', 'recycle']);
const QUIET: StepInfo = Object.freeze({ sightAll: new Map(), sightBy: new Map(), looks: new Map(), draws: new Map(), recycled: new Map(), groups: new Map(), burnOut: new Map() }) as StepInfo;

function stepInfo(events: GameEvent[], g: GameState): StepInfo {
  if (!events.some(e => STEP_TYPES.has(e.type))) return QUIET;   // (most steps: nothing revealed, looked at or moved by these)
  const info: StepInfo = { sightAll: new Map(), sightBy: new Map(), looks: new Map(), draws: new Map(), recycled: new Map(), groups: new Map(), burnOut: new Map() };
  let k = 0;
  events.forEach((e, i) => {
    switch (e.type) {
      case 'reveal': case 'revealedFromDeck':
        for (const id of idsOf(e.objs)) info.sightAll.set(id, i);
        break;
      case 'lookedAt': {
        const p = e.player as PlayerId;
        for (const id of idsOf(e.objs)) {
          let m = info.sightBy.get(p); if (!m) info.sightBy.set(p, m = new Map()); m.set(id, i);
          let l = info.looks.get(id); if (!l) info.looks.set(id, l = []); l.push([p, i]);
        }
        break;
      }
      case 'draw': for (const id of idsOf(e.obj)) info.draws.set(id, i); break;
      case 'burnOut': info.burnOut.set(e.player as PlayerId, i); break;
      case 'recycle': {
        const byDeck = new Map<PlayerId, ObjId[]>();
        for (const id of idsOf(e.objs)) {
          info.recycled.set(id, i);
          const o = g.objects[id];
          if (!o || o.zone !== 'mainDeck') continue;
          let a = byDeck.get(o.owner); if (!a) byDeck.set(o.owner, a = []); a.push(id);
        }
        // CR 416.4 (actions.ts recycle): several cards recycled to one main deck at once are put in a random order
        for (const a of byDeck.values()) if (a.length > 1) { const gid = g.actionCount * 64 + (++k); for (const id of a) info.groups.set(id, gid); }
        break;
      }
    }
  });
  return info;
}

/** Indices (into b) of the members of `b` outside a longest common subsequence of a and b (same element set). */
function movedMembers(a: ObjId[], b: ObjId[]): Set<ObjId> {
  const posA = new Map(a.map((id, i) => [id, i]));
  const seq = b.map(id => posA.get(id)!);
  // longest increasing subsequence of seq (patience sorting), keep its members
  const tails: number[] = [], tailIdx: number[] = [], prevIdx: number[] = new Array(seq.length).fill(-1);
  for (let i = 0; i < seq.length; i++) {
    let lo = 0, hi = tails.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (tails[m] < seq[i]) lo = m + 1; else hi = m; }
    tails[lo] = seq[i]; tailIdx[lo] = i; prevIdx[i] = lo > 0 ? tailIdx[lo - 1] : -1;
  }
  const keep = new Set<number>();
  for (let i = tails.length ? tailIdx[tails.length - 1] : -1; i >= 0; i = prevIdx[i]) keep.add(i);
  const out = new Set<ObjId>();
  b.forEach((id, i) => { if (!keep.has(i)) out.add(id); });
  return out;
}

// ---------------------------------------------------------------- the checkpoint

/**
 * Checkpoint after a step (game.ts applyAction): compute g.ex.known from prev's record, the transition prev -> g and
 * the step's events. No-op when prev has no record (tracking off).
 */
export function trackKnown(prev: GameState, g: GameState, events: GameEvent[]): void {
  const old = prev.ex.known;
  if (!old) return;
  const info = stepInfo(events, g);
  const next: KnownRecord = {};
  const cands = new Map<GameState, ObjId[]>();
  for (const pl of g.players) {
    const v = pl.id;
    const was = old[v] ?? {};
    if (masked(g, v)) { next[v] = was; continue; }
    const sp = masked(prev, v) ? prev.ex.unit!.base : prev;          // the state v was last shown
    let c = cands.get(sp); if (!c) cands.set(sp, c = candidates(sp, g, info));
    // nothing known and nothing new to learn: keep the same (never mutated) record object
    let empty = true; for (const _ in was) { empty = false; break; }
    next[v] = empty && !c.length ? was : observe(sp, g, v, was, info, c);
  }
  g.ex.known = next;
}

/** Objects of g's tracked zones that someone may have identified as they went out of sight: they changed zone, owner or
 *  controller since `sp`, were revealed or shown in a decision there, or were seen in this step's events. Everything
 *  else was hidden from the same players before and stayed so (or became visible), so it brings no new knowledge. */
function candidates(sp: GameState, g: GameState, info: StepInfo): ObjId[] {
  const shown = new Set(sp.ex.revealed);
  if (sp.pending) { for (const o of sp.pending.options ?? []) for (const id of o.objIds ?? []) shown.add(id); if (sp.pending.source) shown.add(sp.pending.source); }
  const out: ObjId[] = [];
  for (const id in g.objects) {
    const o = g.objects[id];
    if (!TRACKED.has(o.zone)) continue;
    const so = sp.objects[id];
    if (so && so.zone === o.zone && so.owner === o.owner && so.controller === o.controller && !shown.has(id)
      && !info.sightAll.has(id) && !info.looks.has(id)) continue;
    out.push(id);
  }
  return out;
}

const NO_CHANGE = { shuffledAt: -Infinity, moved: new Set<ObjId>() };

function observe(sp: GameState, g: GameState, v: PlayerId, was: Record<ObjId, KnownEntry>, info: StepInfo, cands: ObjId[]): Record<ObjId, KnownEntry> {
  const visG = visOf(g, v), visS = visOf(sp, v);
  const hidG = (id: ObjId) => hiddenFromViewer(g, visG, v, id);
  const hidS = (id: ObjId) => hiddenFromViewer(sp, visS, v, id);
  const mine = info.sightBy.get(v);
  const sight = (id: ObjId) => Math.max(info.sightAll.get(id) ?? -Infinity, mine?.get(id) ?? -Infinity);
  const loss = (id: ObjId) => { let m = -Infinity; for (const [p, i] of info.looks.get(id) ?? []) if (p !== v && i > m) m = i; return m; };
  const rngMoved = sp.rng !== g.rng;
  const deckCache = new Map<PlayerId, { shuffledAt: number; moved: Set<ObjId> }>();
  /** shuffledAt: entries in this deck last seen before it are lost (Infinity: all); moved: members whose place changed */
  const deck = (q: PlayerId) => {
    let d = deckCache.get(q);
    if (d) return d;
    const a = sp.players[q]?.mainDeck ?? [], b = g.players[q]?.mainDeck ?? [];
    const bo0 = info.burnOut.get(q);
    if (bo0 === undefined && a.length === b.length && a.every((id, i) => id === b[i])) { deckCache.set(q, d = NO_CHANGE); return d; }
    const inB = new Set(b);
    const sa = a.filter(id => inB.has(id) && !info.recycled.has(id));
    const inA = new Set(sa);
    const sb = b.filter(id => inA.has(id));
    let changed = sa.length !== sb.length;
    for (let i = 0; !changed && i < sa.length; i++) changed = sa[i] !== sb[i];
    const bo = info.burnOut.get(q);
    d = { shuffledAt: bo ?? -Infinity, moved: new Set() };
    if (changed) { if (rngMoved && bo === undefined) d.shuffledAt = Infinity; else d.moved = movedMembers(sa, sb); }
    deckCache.set(q, d);
    return d;
  };

  const nx: Record<ObjId, KnownEntry> = {};
  let groupsSeen: Set<number> | null = null;
  // A. carry what was known
  for (const id in was) {
    const e = was[id]; const o = g.objects[id];
    if (!o || !TRACKED.has(o.zone) || !hidG(id)) continue;
    const zk = zoneInstance(o);
    const s = Math.max(sight(id), -1), l = loss(id);
    if (zk === e[1]) {
      if (o.zone === 'mainDeck') {
        const d = deck(o.owner);
        if (s <= d.shuffledAt || l > s || (d.moved.has(id) && s < 0)) continue;
        // recycled again together with other cards after it was last seen: now only known as a member of that group
        const gid = info.groups.get(id);
        if (gid !== undefined && info.recycled.get(id)! > s) { nx[id] = [e[0], zk, gid]; (groupsSeen ??= new Set()).add(gid); continue; }
      }
      nx[id] = e;
    } else if (o.zone === 'hand' && e[2] === 0 && e[0] !== null && e[1] === `mainDeck:${o.owner}`) {
      // a known top card drawn in sight of everyone follows into the hand
      const di = info.draws.get(id);
      if (di !== undefined && l < di) nx[id] = [e[0], zk, 0];
    }
  }
  // a recycle group is only known as a whole
  const lostGroups = new Set<number>();
  for (const id in was) { const gid = was[id][2]; if (gid && nx[id]?.[2] !== gid) lostGroups.add(gid); }
  if (lostGroups.size) for (const id in nx) if (lostGroups.has(nx[id][2])) delete nx[id];

  // B. cards leaving an unordered zone (hand / facedown / set aside) the observer had entries in
  const zones = new Set<string>();
  for (const id in was) if (!was[id][1].startsWith('mainDeck:')) zones.add(was[id][1]);
  for (const Z of zones) {
    for (const m of membersOf(sp, Z)) {
      if (!hidS(m)) continue;
      const o = g.objects[m];
      if (o && TRACKED.has(o.zone) && zoneInstance(o) === Z) continue;
      const ent = was[m];
      const seen = (o !== undefined && !hidG(m)) || sight(m) > -Infinity;
      if (seen) { if (!ent) dropOne(nx, Z, o?.cardId ?? sp.objects[m].cardId); }
      else for (const t of typesIn(nx, Z)) if (!ent || t !== ent[0]) dropOne(nx, Z, t);
    }
  }

  // C. cards that went out of sight while the observer could identify them
  for (const id of cands) {
    const o = g.objects[id];
    if (nx[id] || !hidG(id)) continue;
    let s = sight(id);
    if (s === -Infinity) {
      if (!sp.objects[id] || hidS(id)) continue;
      s = -1;
    }
    if (loss(id) > s) continue;
    let grp = 0;
    if (o.zone === 'mainDeck') {
      const d = deck(o.owner);
      if (s <= d.shuffledAt) continue;
      const gid = info.groups.get(id);
      if (gid !== undefined && info.recycled.get(id)! > s) { grp = gid; (groupsSeen ??= new Set()).add(gid); }
    }
    nx[id] = [o.cardId, zoneInstance(o), grp];
  }
  // D. the unidentified members of a recycle group the observer knows part of
  if (groupsSeen) {
    for (const [id, gid] of info.groups) {
      if (!groupsSeen.has(gid) || nx[id]) continue;
      const o = g.objects[id];
      if (o && o.zone === 'mainDeck' && hidG(id)) nx[id] = [null, zoneInstance(o), gid];
    }
  }
  return nx;
}

function membersOf(s: GameState, Z: string): ObjId[] {
  const [z, a] = Z.split(':');
  if (z === 'hand') return s.players[Number(a)]?.hand ?? [];
  const out: ObjId[] = [];
  for (const id in s.objects) { const o = s.objects[id]; if (o.zone === z && zoneInstance(o) === Z) out.push(id); }
  return out;
}

function typesIn(nx: Record<ObjId, KnownEntry>, Z: string): string[] {
  const t = new Set<string>();
  for (const id in nx) if (nx[id][1] === Z && nx[id][0] !== null) t.add(nx[id][0]!);
  return [...t];
}

function dropOne(nx: Record<ObjId, KnownEntry>, Z: string, card: string): void {
  for (const id in nx) if (nx[id][1] === Z && nx[id][0] === card) { delete nx[id]; return; }
}
