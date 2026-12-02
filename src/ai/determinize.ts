// META-SIM AI: determinization. Produces a copy of the real state in which everything the deciding player
// cannot know is resampled: the opponents' hands, main decks and facedown cards are re-dealt from the pool of
// their unseen cards (the decklist is treated as known, as in open-decklist events), the decider's own main
// deck is reshuffled, rune decks are reshuffled, and the engine RNG is reseeded (so future shuffles/random
// effects are not foreseen). The same permutation is applied to the replay unit base (ex.unit.base), because
// in-step decisions are applied by replaying from that base.
//
// Seen-card memory (engine/known.ts, state.ex.known; present in schema-v2 games): with `opts.known` (search.knownCards,
// default off) every card the deciding player knows stays where they know it: an exact deck position keeps its card, the
// known cards of a recycle group are dealt among the group's positions, and the known cards of a hand or facedown zone
// are dealt to random members of that zone. Only the rest is re-dealt. Without `opts.known` the deal is exactly as
// before (same rng draws). Either way the other players' records are rewritten to the dealt world (they "know" the
// cards their known objects hold there), so a search never reads another player's true private knowledge, and with
// `opts.known` the player's own record is re-anchored to the objects that hold the known cards in the dealt world.
import type { GameState, ObjId, PlayerId } from '../engine/types.ts';
import type { KnownEntry } from '../engine/known.ts';
import { zoneInstance } from '../engine/hidden-ids.ts';
import { seedToState } from '../engine/rng.ts';
import { clone } from '../engine/util.ts';

export interface DeterminizeOptions {
  /** keep the cards the player knows (state.ex.known) in their known places (search.knownCards; default false) */
  known?: boolean;
}

const cloneDeep = clone;   // structuredClone semantics for game states, several times faster (engine/util.ts)

/** Swap cardIds of a set of object ids according to `perm` (objId -> new cardId). */
function applyPerm(g: GameState, perm: Map<ObjId, string>): void {
  for (const [id, cid] of perm) { const o = g.objects[id]; if (o) o.cardId = cid; }
}

function shuffled<T>(xs: T[], r: () => number): T[] {
  const a = xs.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

export function determinize(real: GameState, p: PlayerId, r: () => number, opts: DeterminizeOptions = {}): GameState {
  // shallow-share immutable parts the same way the engine's own clone does
  const { cards, log, ex, ...rest } = real;
  const { unit, lastEvents, ...exRest } = ex;
  const g = cloneDeep({ ...rest, ex: exRest }) as GameState;
  g.cards = cards; g.log = log.slice(); g.ex.lastEvents = [];
  void lastEvents;
  let base: GameState | null = null;
  if (unit) {
    const { cards: c2, log: l2, ex: ex2, ...rest2 } = unit.base;
    const { unit: u2, lastEvents: le2, ...exRest2 } = ex2;
    base = cloneDeep({ ...rest2, ex: exRest2 }) as GameState;
    base.cards = c2; base.log = l2.slice(); base.ex.lastEvents = []; base.ex.unit = u2 ?? null;
    void le2;
    g.ex.unit = { base, actions: unit.actions };
  } else g.ex.unit = null;

  const revealed = shownTo(real, p);
  const perm = new Map<ObjId, string>();
  const K = opts.known && real.ex.known ? validKnown(real, p, revealed) : null;
  for (const pl of real.players) {
    if (K) dealKnown(real, p, pl.id, revealed, K, perm, r);
    else if (pl.id === p) {
      // own main deck order is unknown to us
      const ids = pl.mainDeck.filter(id => !revealed.has(id));
      const cids = shuffled(ids.map(id => real.objects[id].cardId), r);
      ids.forEach((id, i) => perm.set(id, cids[i]));
    } else {
      const facedown = Object.values(real.objects).filter(o => o.zone === 'facedown' && o.controller === pl.id && o.owner === pl.id && !revealed.has(o.id)).map(o => o.id);
      const hidden = [...pl.hand, ...pl.mainDeck].filter(id => !revealed.has(id));
      // facedown cards are re-dealt only among themselves and hidden cards that could also have been hidden
      const pool = [...hidden, ...facedown];
      const cids = shuffled(pool.map(id => real.objects[id].cardId), r);
      // keep facedown cards Hidden-capable: give each facedown object a Hidden card from the shuffled pool
      const isHideable = (cid: string) => !!real.cards[cid]?.keywords?.some(k => k.startsWith('Hidden'));
      const fdCids: string[] = [];
      for (let k = 0; k < facedown.length; k++) {
        const j = cids.findIndex(isHideable);
        fdCids.push(j >= 0 ? cids.splice(j, 1)[0] : real.objects[facedown[k]].cardId);
        if (j < 0) { const self = cids.indexOf(real.objects[facedown[k]].cardId); if (self >= 0) cids.splice(self, 1); }
      }
      facedown.forEach((id, i) => perm.set(id, fdCids[i]));
      hidden.forEach((id, i) => perm.set(id, cids[i] ?? real.objects[id].cardId));
    }
    // rune deck order
    const rids = pl.runeDeck;
    const rc = shuffled(rids.map(id => real.objects[id].cardId), r);
    rids.forEach((id, i) => perm.set(id, rc[i]));
  }
  const Kb = K && base?.ex.known ? validKnown(base, p, shownTo(base, p)) : null;
  applyPerm(g, perm);
  if (base) applyPerm(base, perm);
  if (real.ex.known) { syncKnown(g, p, K); if (base?.ex.known) syncKnown(base, p, Kb); }
  const seed = Math.floor(r() * 2 ** 31);
  // The replay base keeps its RNG: in-step answers are applied by replaying the unit from the base, and a
  // different RNG there would rewrite what already happened. Only quiescent states get a fresh RNG.
  if (!base) g.rng = seedToState(seed);
  return g;
}

/** The object ids whose card identity `determinize(real, p, r)` may change: the ids it resamples (own main deck, the
 *  other players' hidden hand / main deck / facedown cards, every rune deck). Computed from `real` and `p` only (what
 *  `p` can see), never from a determinisation, so it is safe to use when keying a search tree (mcts.ts edgeKeys 'card').
 *  Mirrors the id selection of determinize() exactly; tests/ai/selfplay/edge-keys.test.ts checks it against it. */
export function resampledIds(real: GameState, p: PlayerId, opts: DeterminizeOptions = {}): Set<ObjId> {
  const revealed = new Set(real.ex.revealed);
  if (real.pending && real.pending.player === p) {
    for (const o of real.pending.options ?? []) for (const id of o.objIds ?? []) revealed.add(id);
    if (real.pending.source) revealed.add(real.pending.source);
  }
  const out = new Set<ObjId>();
  for (const pl of real.players) {
    if (pl.id === p) { for (const id of pl.mainDeck) if (!revealed.has(id)) out.add(id); }
    else {
      for (const id of [...pl.hand, ...pl.mainDeck]) if (!revealed.has(id)) out.add(id);
      for (const o of Object.values(real.objects)) {
        if (o.zone === 'facedown' && o.controller === pl.id && o.owner === pl.id && !revealed.has(o.id)) out.add(o.id);
      }
    }
    for (const id of pl.runeDeck) out.add(id);
  }
  // opts.known: exact deck positions keep their card (hand / group / facedown members may still change identity)
  if (opts.known && real.ex.known) for (const [id, e] of validKnown(real, p, revealed)) if (e[2] === 0 && e[1].startsWith('mainDeck:')) out.delete(id);
  return out;
}

// ---------------------------------------------------------------- seen-card memory (opts.known)

/** Objects of hidden zones that `p` sees in `s`: revealed ones and those of p's own pending decision. */
function shownTo(s: GameState, p: PlayerId): Set<ObjId> {
  const revealed = new Set(s.ex.revealed);
  if (s.pending && s.pending.player === p) {
    for (const o of s.pending.options ?? []) for (const id of o.objIds ?? []) revealed.add(id);
    if (s.pending.source) revealed.add(s.pending.source);
  }
  return revealed;
}

const isHideable = (real: GameState, cid: string) => !!real.cards[cid]?.keywords?.some(k => k.startsWith('Hidden'));

/** The player's entries that describe the real state as it is: object present, in the recorded zone, one determinize
 *  resamples, with that card (always so in a real game; a check, not information). */
function validKnown(real: GameState, p: PlayerId, revealed: Set<ObjId>): Map<ObjId, KnownEntry> {
  const out = new Map<ObjId, KnownEntry>();
  const rec = real.ex.known?.[p];
  if (!rec) return out;
  for (const id in rec) {
    const e = rec[id]; const o = real.objects[id];
    if (!o || revealed.has(id) || zoneInstance(o) !== e[1]) continue;
    const inR = o.zone === 'mainDeck' || (o.owner !== p && (o.zone === 'hand' || (o.zone === 'facedown' && o.controller === o.owner)));
    if (!inR || (e[0] !== null && e[0] !== o.cardId)) continue;
    out.set(id, e);
  }
  return out;
}

/** Deal player `q`'s resampled objects (the same set as the default path) keeping what `p` knows (validKnown). */
function dealKnown(real: GameState, p: PlayerId, q: PlayerId, revealed: Set<ObjId>, K: Map<ObjId, KnownEntry>, perm: Map<ObjId, string>, r: () => number): void {
  const pl = real.players[q];
  const deck = pl.mainDeck.filter(id => !revealed.has(id));
  const hand = q === p ? [] : pl.hand.filter(id => !revealed.has(id));
  const facedown = q === p ? [] : Object.values(real.objects).filter(o => o.zone === 'facedown' && o.controller === q && o.owner === q && !revealed.has(o.id)).map(o => o.id);
  const cid = (id: ObjId) => real.objects[id].cardId;
  const fixed = new Set<ObjId>();
  const groups = new Map<number, { members: ObjId[]; cards: string[] }>();
  const zones = new Map<string, string[]>();      // unordered zone instance -> known cards
  const pool: string[] = [];
  for (const id of deck) {
    const e = K.get(id);
    if (e && e[2] === 0) { fixed.add(id); continue; }
    pool.push(cid(id));
    if (e) { let gr = groups.get(e[2]); if (!gr) groups.set(e[2], gr = { members: [], cards: [] }); gr.members.push(id); if (e[0] !== null) gr.cards.push(e[0]); }
  }
  for (const id of [...hand, ...facedown]) {
    pool.push(cid(id));
    const e = K.get(id);
    if (e && e[0] !== null) { let z = zones.get(e[1]); if (!z) zones.set(e[1], z = []); z.push(e[0]); }
  }
  // known cards leave the pool (they are in it: the record only names real cards of these objects)
  const take = (c: string) => { const i = pool.indexOf(c); if (i < 0) return false; pool.splice(i, 1); return true; };
  for (const gr of groups.values()) gr.cards = gr.cards.filter(take);
  for (const [k, cs] of zones) zones.set(k, cs.filter(take));
  const cids = shuffled(pool, r);
  for (const id of fixed) perm.set(id, cid(id));
  // recycle groups: their known cards plus unknown ones, in a random order over the group's positions
  for (const gid of [...groups.keys()].sort((a, b) => a - b)) {
    const gr = groups.get(gid)!;
    const cards = shuffled([...gr.cards, ...cids.splice(0, gr.members.length - gr.cards.length)], r);
    gr.members.forEach((id, i) => perm.set(id, cards[i] ?? cid(id)));
  }
  // unordered zones: the known cards go to random members of the zone
  const done = new Set<ObjId>([...fixed, ...[...groups.values()].flatMap(gr => gr.members)]);
  for (const key of [...zones.keys()].sort()) {
    const cs = zones.get(key)!;
    const members = shuffled([...hand, ...facedown].filter(id => zoneInstance(real.objects[id]) === key), r);
    cs.forEach((c, i) => { if (members[i]) { perm.set(members[i], c); done.add(members[i]); } });
  }
  // the rest as the default path: facedown objects get Hidden-capable cards first, then hand and deck
  for (const id of facedown) {
    if (done.has(id)) continue;
    const j = cids.findIndex(c => isHideable(real, c));
    perm.set(id, j >= 0 ? cids.splice(j, 1)[0] : cid(id));
    if (j < 0) { const self = cids.indexOf(cid(id)); if (self >= 0) cids.splice(self, 1); }
    done.add(id);
  }
  let k = 0;
  for (const id of [...hand, ...deck]) if (!done.has(id)) perm.set(id, cids[k++] ?? cid(id));
}

/** Rewrite the records of a dealt state `s`: other players' entries take the dealt cards of their objects; with `own`
 *  the player's own entries are re-anchored to objects holding the known cards (same zone / group). */
function syncKnown(s: GameState, p: PlayerId, own: Map<ObjId, KnownEntry> | null): void {
  const rec = s.ex.known!;
  const out: Record<string, Record<ObjId, KnownEntry>> = {};
  for (const key in rec) {
    const by = rec[key];
    if (Number(key) !== p) {
      let same = true;
      for (const id in by) { const e = by[id]; const o = s.objects[id]; if (e[0] !== null && o && o.cardId !== e[0]) { same = false; break; } }
      if (same) { out[key] = by; continue; }
      const m: Record<ObjId, KnownEntry> = {};
      for (const id in by) { const e = by[id]; const o = s.objects[id]; m[id] = e[0] !== null && o ? [o.cardId, e[1], e[2]] : e; }
      out[key] = m;
    } else out[key] = own ? reanchor(by, s, own, p) : by;
  }
  s.ex.known = out;
}

/** Move the valid entries (`valid`, checked on the state before dealing) onto objects that hold their cards after it:
 *  exact deck entries stay; an unordered zone's known cards go to members holding them; a group's to its members. */
function reanchor(by: Record<ObjId, KnownEntry>, s: GameState, valid: Map<ObjId, KnownEntry>, p: PlayerId): Record<ObjId, KnownEntry> {
  const out: Record<ObjId, KnownEntry> = {};
  const taken = new Set<ObjId>();
  const buckets = new Map<string, { zone: string; grp: number; ids: ObjId[]; cards: string[] }>();
  for (const id in by) {
    const e = by[id];
    if (!valid.has(id) || (e[2] === 0 && e[1].startsWith('mainDeck:'))) { out[id] = e; taken.add(id); continue; }
    const k = `${e[1]}|${e[2]}`;
    let b = buckets.get(k); if (!b) buckets.set(k, b = { zone: e[1], grp: e[2], ids: [], cards: [] });
    b.ids.push(id); if (e[0] !== null) b.cards.push(e[0]);
  }
  const rev = shownTo(s, p);
  for (const b of buckets.values()) {
    // an unordered zone's candidates: its members that determinize dealt (hidden; a revealed card keeps its own row)
    const cands = b.grp ? b.ids : Object.keys(s.objects).filter(id => !rev.has(id) && zoneInstance(s.objects[id]) === b.zone);
    for (const c of b.cards) {
      const ok = (id: ObjId) => !taken.has(id) && s.objects[id]?.cardId === c;
      const pick = cands.find(id => ok(id) && by[id]?.[0] === c) ?? cands.find(ok);
      if (pick === undefined) continue;
      taken.add(pick); out[pick] = [c, b.zone, b.grp];
    }
    if (b.grp) for (const id of b.ids) if (!taken.has(id)) out[id] = [null, b.zone, b.grp];
  }
  return out;
}
