// META-SIM AI: determinization. Produces a copy of the real state in which everything the deciding player
// cannot know is resampled: the opponents' hands, main decks and facedown cards are re-dealt from the pool of
// their unseen cards (the decklist is treated as known, as in open-decklist events), the decider's own main
// deck is reshuffled, rune decks are reshuffled, and the engine RNG is reseeded (so future shuffles/random
// effects are not foreseen). The same permutation is applied to the replay unit base (ex.unit.base), because
// in-step decisions are applied by replaying from that base. A card of a hidden zone that the deciding player sees right
// now (revealed, offered by their own decision, or a facedown card a rule lets them look at) is never re-dealt
// (shownTo). Battlefield picks the other players made before the
// deciding player's own (hidden and simultaneous; kept in the replay unit's recorded actions) are redrawn too
// (withoutPrivatePicks).
//
// Seen-card memory (engine/known.ts, state.ex.known; present in schema-v2 games): with `opts.known` (search.knownCards,
// default off) every card the deciding player knows stays where they know it: an exact deck position keeps its card, the
// known cards of a recycle group are dealt among the group's positions, and the known cards of a hand or facedown zone
// are dealt to random members of that zone. Only the rest is re-dealt. Without `opts.known` the deal is exactly as
// before (same rng draws). Either way the other players' records are rewritten to the dealt world (they "know" the
// cards their known objects hold there), so a search never reads another player's true private knowledge, and with
// `opts.known` the player's own record is re-anchored to the objects that hold the known cards in the dealt world.
//
// Weighted deal (`opts.hid`, search.hidDeal λ > 0; default off): the other players' hidden hand and facedown cards are
// dealt from their unseen pool by weighted sampling without replacement instead of a uniform shuffle. Each copy of card c
// weighs w_c = (1 − λ)·base + λ·p_c, where p_c is the hidden-card head's probability that one unseen copy of c is in
// the hand (or facedown), predicted once per search from the deciding player's observation only (mcts.ts, hid-deal.ts),
// and base is the per-copy chance of the uniform deal (hand slots / pool copies; facedown: facedown slots / Hidden-capable
// copies). Weights are floored at HID_MIN_FRAC·base, so no card is ever ruled out. The decklist stays known and the pool
// is the same multiset: only which unseen cards land in hand / facedown vs the deck changes; the deck gets the rest in a
// uniform random order. With `opts.known` the known cards stay put first and only the rest is weighted (p_c is then
// conditioned on the known copies). λ 0 or no predictions: exactly the deal without it (same rng draws).
import type { Action, GameState, ObjId, PlayerId } from '../engine/types.ts';
import type { KnownEntry } from '../engine/known.ts';
import { zoneInstance } from '../engine/hidden-ids.ts';
import { objectIds, objectList } from '../engine/state.ts';
import { ruleApplies } from '../engine/rules.ts';
import { seedToState } from '../engine/rng.ts';
import { clone } from '../engine/util.ts';

export interface DeterminizeOptions {
  /** keep the cards the player knows (state.ex.known) in their known places (search.knownCards; default false) */
  known?: boolean;
  /** weighted deal of the other players' hidden hand / facedown cards (search.hidDeal; absent or lambda 0 = off) */
  hid?: HidDeal | null;
  /** The coach (src/ai/coach/analyse.ts publicState): instead of resampling, put every group of cards `p` cannot tell
   *  apart into a FIXED order (sorted) and give the state a fixed RNG (seed 1). With `known`, the cards p knows stay
   *  where p knows them first, as in the random deal. The result is the same for every real state `p` could be in with
   *  what they have seen, so anything computed from it cannot depend on hidden cards. `r` is not called and `hid` is
   *  ignored. It is not a world to play out as it is (the opponent "holds" the first cards of the alphabet): searches
   *  resample from it as usual. */
  canonical?: boolean;
}

/** Hidden-card predictions for the weighted deal: per card id, the probability that one unseen copy of that card is in
 *  the opponent's hand / facedown (the hidden-card head on the deciding player's observation; src/ai/selfplay/hid-deal.ts).
 *  A card with no entry gets plain odds. Two-player games: the maps describe "the opponent". */
export interface HidDeal {
  /** λ in [0, 1]: weight of the predictions against plain odds (0 = the uniform deal) */
  lambda: number;
  hand: ReadonlyMap<string, number>;
  facedown: ReadonlyMap<string, number>;
}

/** The smallest weight of a copy, as a fraction of plain odds (λ 1 never rules a card out) */
export const HID_MIN_FRAC = 0.02;

const cloneDeep = clone;   // structuredClone semantics for game states, several times faster (engine/util.ts)

/** Swap cardIds of a set of object ids according to `perm` (objId -> new cardId). */
function applyPerm(g: GameState, perm: Map<ObjId, string>): void {
  for (const [id, cid] of perm) { const o = g.objects[id]; if (o) o.cardId = cid; }
}

/** Set only while `determinize(..., { canonical: true })` runs (synchronous): every shuffle becomes a sort. */
let CANON = false;

function shuffled<T>(xs: T[], r: () => number): T[] {
  if (CANON) return xs.slice().sort();
  const a = xs.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/** The deep copy of a state's own data (engine/game.ts cloneState does the same). PERF 2026-12: ex.hid and ex.known are
 *  carried over by reference, as there: both are only ever replaced as a whole (trackHidden, trackKnown, syncKnown
 *  below), never edited in place. Their keys keep their place in `ex`. */
function copyOwn(rest: object, exRest: Partial<GameState['ex']>): GameState {
  const hid = exRest.hid, known = exRest.known;
  if (hid !== undefined) exRest.hid = undefined;
  if (known !== undefined) exRest.known = undefined;
  const g = cloneDeep({ ...rest, ex: exRest }) as GameState;
  if (hid !== undefined) g.ex.hid = hid;
  if (known !== undefined) g.ex.known = known;
  return g;
}

export function determinize(real: GameState, p: PlayerId, r: () => number, opts: DeterminizeOptions = {}): GameState {
  if (opts.canonical) { CANON = true; try { return deal(real, p, () => 0, { known: opts.known }); } finally { CANON = false; } }
  return deal(real, p, r, opts);
}

function deal(real: GameState, p: PlayerId, r: () => number, opts: DeterminizeOptions): GameState {
  // shallow-share immutable parts the same way the engine's own clone does
  const { cards, log, ex, ...rest } = real;
  const { unit, lastEvents, ...exRest } = ex;
  const g = copyOwn(rest, exRest);
  g.cards = cards; g.log = log.slice(); g.ex.lastEvents = [];
  void lastEvents;
  let base: GameState | null = null;
  if (unit) {
    const { cards: c2, log: l2, ex: ex2, ...rest2 } = unit.base;
    const { unit: u2, lastEvents: le2, ...exRest2 } = ex2;
    base = copyOwn(rest2, exRest2);
    base.cards = c2; base.log = l2.slice(); base.ex.lastEvents = []; base.ex.unit = u2 ?? null;
    void le2;
    g.ex.unit = { base, actions: withoutPrivatePicks(real, p, unit.actions, r) };
  } else g.ex.unit = null;

  const revealed = shownTo(real, p);
  const perm = new Map<ObjId, string>();
  const K = opts.known && real.ex.known ? validKnown(real, p, revealed) : null;
  const H = opts.hid && opts.hid.lambda > 0 ? opts.hid : null;
  for (const pl of real.players) {
    if (K) dealKnown(real, p, pl.id, revealed, K, perm, r, H);
    else if (H && pl.id !== p) dealWeighted(real, pl.id, revealed, H, perm, r);
    else if (pl.id === p) {
      // own main deck order is unknown to us
      const ids = pl.mainDeck.filter(id => !revealed.has(id));
      const cids = shuffled(ids.map(id => real.objects[id].cardId), r);
      ids.forEach((id, i) => perm.set(id, cids[i]));
    } else {
      const facedown = objectList(real).filter(o => o.zone === 'facedown' && o.controller === pl.id && o.owner === pl.id && !revealed.has(o.id)).map(o => o.id);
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
  const seed = CANON ? 1 : Math.floor(r() * 2 ** 31);
  // The replay base keeps its RNG: in-step answers are applied by replaying the unit from the base, and a
  // different RNG there would rewrite what already happened. Only quiescent states get a fresh RNG.
  if (!base) g.rng = seedToState(seed);
  return g;
}

/**
 * Battlefield picks made before `p`'s own are hidden from `p` (battlefieldSelection 'choose': the picks are private and
 * simultaneous, src/engine/turn.ts chooseBattlefields). The engine asks the players in turn order and keeps the earlier
 * answers only as the replay unit's recorded actions until everyone has chosen; an answer names a set-aside battlefield
 * object, and that object's id gives its card away (the objects are created in decklist order, and decklists are open).
 * Replayed as recorded, every world would hold the other player's TRUE pick. So while `p`'s own pick is pending, each
 * earlier pick of another player is dealt like any other hidden card: a uniform draw from that player's candidates
 * (canonical: the first one), and the world replays a pick the player could have made.
 * Any other state gets its actions back unchanged and `r` is not called (self-play and evals use 'random', where the
 * engine never asks: their deals are exactly as before).
 */
function withoutPrivatePicks(real: GameState, p: PlayerId, actions: Action[], r: () => number): Action[] {
  const d = real.pending;
  if (!d || d.kind !== 'chooseBattlefield' || d.player !== p) return actions;
  return actions.map(a => {
    if (a.type !== 'choose' || a.player === p || a.optionIds.length !== 1) return a;
    const cands = real.ex.setAsideBattlefields[a.player] ?? [];
    if (cands.length < 2 || !cands.includes(a.optionIds[0])) return a;
    return { ...a, optionIds: [cands[CANON ? 0 : Math.min(cands.length - 1, Math.floor(r() * cands.length))]] };
  });
}

/** The object ids whose card identity `determinize(real, p, r)` may change: the ids it resamples (own main deck, the
 *  other players' hidden hand / main deck / facedown cards, every rune deck). Computed from `real` and `p` only (what
 *  `p` can see), never from a determinisation, so it is safe to use when keying a search tree (mcts.ts edgeKeys 'card').
 *  Mirrors the id selection of determinize() exactly; tests/ai/selfplay/edge-keys.test.ts checks it against it. */
export function resampledIds(real: GameState, p: PlayerId, opts: DeterminizeOptions = {}): Set<ObjId> {
  const revealed = shownTo(real, p);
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

/** Objects of hidden zones that `p` sees in `s`: revealed ones, those of p's own pending decision, and another player's
 *  facedown cards that a rule lets p look at right now (the engine's `seeFacedown` rule, e.g. "you can look at their
 *  facedown cards this turn"). The same three things hiddenIdsFor (getView), the seen-card memory and the encoder take
 *  as visible; without the third a world re-dealt a card the player's own observation shows (schema v3 review,
 *  2026-12-24). The rule is asked of the real state and reads only what p sees (who may look, and whose cards), never a
 *  card's identity. A state with no facedown card of another player, or where no such rule applies, gets the set it
 *  got before. */
function shownTo(s: GameState, p: PlayerId): Set<ObjId> {
  const revealed = new Set(s.ex.revealed);
  if (s.pending && s.pending.player === p) {
    for (const o of s.pending.options ?? []) for (const id of o.objIds ?? []) revealed.add(id);
    if (s.pending.source) revealed.add(s.pending.source);
  }
  for (const id of lookedAtBy(s, p)) revealed.add(id);
  const ids = objectIds(s);
  for (let i = 0; i < ids.length; i++) {
    const o = s.objects[ids[i]];
    if (o !== undefined && o.zone === 'facedown' && o.controller !== p && !revealed.has(o.id) && ruleApplies(s, 'seeFacedown', p, o.id)) revealed.add(o.id);
  }
  return revealed;
}

/** The deck cards `p` is looking at right now, on an engine that keeps a look open until its effect ends (the
 *  website's engine: its src/engine/looks.ts records them in ex.looks, and its own determinize keeps them in place the
 *  same way). There p sees every card of the look, also those a decision does not offer. This checkout's engine has no
 *  such record, so here the list is always empty; the coach runs on the website's engine for website games
 *  (tools/engine-root.mjs), and a search must not re-deal what the player is looking at. */
function lookedAtBy(s: GameState, p: PlayerId): ObjId[] {
  const looks = (s.ex as { looks?: { player: PlayerId; owner: PlayerId; objs: ObjId[]; epochs: number[] }[] }).looks;
  if (!looks?.length) return [];
  const out: ObjId[] = [];
  for (const L of looks) {
    if (L.player !== p) continue;
    L.objs.forEach((id, i) => { const o = s.objects[id]; if (o && o.zone === 'mainDeck' && o.owner === L.owner && (o.epoch ?? 0) === L.epochs[i]) out.push(id); });
  }
  return out;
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

// ---------------------------------------------------------------- weighted deal (opts.hid)

const clamp01 = (x: number) => (x > 0 ? (x < 1 ? x : 1) : 0);

/** Weight of one copy of `c`: (1 − λ)·base + λ·p_c (p_c = plain odds when the card has no prediction), floored. */
export function hidCopyWeight(m: ReadonlyMap<string, number>, c: string, base: number, lambda: number): number {
  const v = m.get(c);
  const p = v === undefined || !Number.isFinite(v) ? base : clamp01(v);
  return Math.max((1 - lambda) * base + lambda * p, HID_MIN_FRAC * base, 1e-12);
}

/** One weighted draw without replacement from `pool` among the indices where `ok` holds; -1 when none qualifies. */
function drawWeighted(pool: string[], w: (c: string) => number, r: () => number, ok?: (c: string) => boolean): number {
  let total = 0;
  for (const c of pool) if (!ok || ok(c)) total += w(c);
  if (!(total > 0)) return -1;
  let x = r() * total, last = -1;
  for (let i = 0; i < pool.length; i++) {
    if (ok && !ok(pool[i])) continue;
    last = i; x -= w(pool[i]);
    if (x < 0) return i;
  }
  return last;   // rounding: the last candidate
}

/** Weighted deal of facedown slots `fd` and hand slots `hand` from `pool` (copies, consumed); sets `perm` for them and
 *  returns the rest of the pool in a uniform random order (the deck's cards). Facedown objects get Hidden-capable cards
 *  (as the uniform deal does); one with none left keeps its own card. */
function weightedDeal(real: GameState, pool: string[], fd: ObjId[], hand: ObjId[], m: { hand: ReadonlyMap<string, number>; facedown: ReadonlyMap<string, number> },
  lambda: number, perm: Map<ObjId, string>, r: () => number): string[] {
  const cid = (id: ObjId) => real.objects[id].cardId;
  const hideable = (c: string) => isHideable(real, c);
  if (fd.length) {
    const nH = pool.filter(hideable).length;
    const base = nH ? Math.min(1, fd.length / nH) : 1;
    const w = (c: string) => hidCopyWeight(m.facedown, c, base, lambda);
    for (const id of fd) {
      const j = drawWeighted(pool, w, r, hideable);
      if (j >= 0) { perm.set(id, pool.splice(j, 1)[0]); continue; }
      perm.set(id, cid(id));
      const self = pool.indexOf(cid(id)); if (self >= 0) pool.splice(self, 1);
    }
  }
  if (hand.length) {
    const base = pool.length ? Math.min(1, hand.length / pool.length) : 1;
    const w = (c: string) => hidCopyWeight(m.hand, c, base, lambda);
    for (const id of hand) {
      const j = drawWeighted(pool, w, r);
      perm.set(id, j >= 0 ? pool.splice(j, 1)[0] : cid(id));
    }
  }
  return shuffled(pool, r);
}

/** The weighted deal of opponent `q` without opts.known: the same objects as the uniform path. */
function dealWeighted(real: GameState, q: PlayerId, revealed: Set<ObjId>, H: HidDeal, perm: Map<ObjId, string>, r: () => number): void {
  const pl = real.players[q];
  const facedown = objectList(real).filter(o => o.zone === 'facedown' && o.controller === q && o.owner === q && !revealed.has(o.id)).map(o => o.id);
  const hand = pl.hand.filter(id => !revealed.has(id));
  const deck = pl.mainDeck.filter(id => !revealed.has(id));
  const pool = [...hand, ...deck, ...facedown].map(id => real.objects[id].cardId);
  const rest = weightedDeal(real, pool, facedown, hand, H, H.lambda, perm, r);
  deck.forEach((id, i) => perm.set(id, rest[i] ?? real.objects[id].cardId));
}

/** Predictions conditioned on the known copies (opts.known): the head's p_c is per unseen copy of c, over all n_c of
 *  them; k_c of them are known (kz_c in zone z), so each of the n_c − k_c copies left to deal is in z with probability
 *  (p_c·n_c − kz_c) / (n_c − k_c). */
function condition(m: ReadonlyMap<string, number>, n: Map<string, number>, k: Map<string, number>, kz: Map<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  for (const [c, p] of m) {
    const nc = n.get(c) ?? 0, kc = k.get(c) ?? 0;
    if (!Number.isFinite(p) || nc - kc <= 0) continue;
    out.set(c, clamp01((clamp01(p) * nc - (kz.get(c) ?? 0)) / (nc - kc)));
  }
  return out;
}

/** Deal player `q`'s resampled objects (the same set as the default path) keeping what `p` knows (validKnown). */
function dealKnown(real: GameState, p: PlayerId, q: PlayerId, revealed: Set<ObjId>, K: Map<ObjId, KnownEntry>, perm: Map<ObjId, string>, r: () => number, H: HidDeal | null = null): void {
  const pl = real.players[q];
  const deck = pl.mainDeck.filter(id => !revealed.has(id));
  const hand = q === p ? [] : pl.hand.filter(id => !revealed.has(id));
  const facedown = q === p ? [] : objectList(real).filter(o => o.zone === 'facedown' && o.controller === q && o.owner === q && !revealed.has(o.id)).map(o => o.id);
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
  if (H && q !== p) return dealKnownWeighted(real, q, deck, hand, facedown, fixed, groups, zones, pool, H, perm, r);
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

/** dealKnown with the weighted deal (opts.hid) for an opponent: known cards stay put (fixed deck positions, the known
 *  cards of hand / facedown zones on random members), then the unknown facedown and hand members are dealt weighted from
 *  the rest of the pool, then recycle groups and the other deck positions get what is left in a uniform random order. */
function dealKnownWeighted(real: GameState, q: PlayerId, deck: ObjId[], hand: ObjId[], facedown: ObjId[], fixed: Set<ObjId>,
  groups: Map<number, { members: ObjId[]; cards: string[] }>, zones: Map<string, string[]>, pool: string[], H: HidDeal,
  perm: Map<ObjId, string>, r: () => number): void {
  const cid = (id: ObjId) => real.objects[id].cardId;
  // per card: unseen copies n (pool + known), known copies k, known copies in hand / facedown zones
  const inc = (m: Map<string, number>, c: string) => m.set(c, (m.get(c) ?? 0) + 1);
  const n = new Map<string, number>(), k = new Map<string, number>(), kh = new Map<string, number>(), kf = new Map<string, number>();
  for (const c of pool) inc(n, c);
  const known = (c: string) => { inc(n, c); inc(k, c); };
  for (const id of fixed) known(cid(id));
  for (const gr of groups.values()) for (const c of gr.cards) known(c);
  for (const [key, cs] of zones) for (const c of cs) { known(c); inc(key.startsWith('facedown:') ? kf : kh, c); }
  for (const id of fixed) perm.set(id, cid(id));
  // unordered zones first: the known cards go to random members of the zone
  const done = new Set<ObjId>([...fixed, ...[...groups.values()].flatMap(gr => gr.members)]);
  for (const key of [...zones.keys()].sort()) {
    const cs = zones.get(key)!;
    const members = shuffled([...hand, ...facedown].filter(id => zoneInstance(real.objects[id]) === key), r);
    cs.forEach((c, i) => { if (members[i]) { perm.set(members[i], c); done.add(members[i]); } });
  }
  const m = { hand: condition(H.hand, n, k, kh), facedown: condition(H.facedown, n, k, kf) };
  const rest = weightedDeal(real, pool, facedown.filter(id => !done.has(id)), hand.filter(id => !done.has(id)), m, H.lambda, perm, r);
  for (const gid of [...groups.keys()].sort((a, b) => a - b)) {
    const gr = groups.get(gid)!;
    const cards = shuffled([...gr.cards, ...rest.splice(0, gr.members.length - gr.cards.length)], r);
    gr.members.forEach((id, i) => perm.set(id, cards[i] ?? cid(id)));
  }
  let j = 0;
  for (const id of deck) if (!done.has(id)) perm.set(id, rest[j++] ?? cid(id));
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
    const cands = b.grp ? b.ids : objectIds(s).filter(id => s.objects[id] !== undefined && !rev.has(id) && zoneInstance(s.objects[id]) === b.zone);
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
