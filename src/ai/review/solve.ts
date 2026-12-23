// SITE-REVIEW: the position suite's prover, copied from main (tools/position-suite/solve.ts at 0b1e972) so the page
// can prove facts about a finished game in its worker. Only the imports, fstateWith (from that suite's lib.ts), the
// debug print and an optional time limit (SolveCtx.deadline: a proof past it is 'unknown') changed; the search is the same. Keep the two files in step (tests/ai/review/solve.test.ts repeats that
// suite's hand-built positions here).
//
// POSITION SUITE: exhaustive proofs with the engine (docs/ai/position-suite.md, "How a position is verified").
//
// prove() answers one question about an env state, from the point of view of one player ("the observer", the player
// the suite position is posed to): does the PROVER have a way to reach the goal against every reply of the other player,
// in every world the observer considers possible?
//
//   goal 'win'      the prover has won before the horizon
//   goal 'survive'  the other player has not won when the horizon is reached
//
// It is an AND-OR search over the engine's own moves (the factored env: every decision is a finite list):
//   - at the prover's decisions one option has to work (OR), at the other player's every option has to (AND);
//   - forced steps (one option) are played out;
//   - an option the engine rolls back is not a move.
// Hidden information (the observer never sees the other player's hand, their facedown cards, either deck's order):
//   - observer = prover. The observer's own options do not depend on hidden cards, except through cards it draws on
//     the way: those are never used (a proof that ignores them holds whatever they are). The other player's options do:
//     at each of their windows the search adds, for every card they could hold there (and every card each facedown
//     card could be), the plays that card allows, each followed in a world that has it. So a line is covered when it is
//     possible in at least one world, and the proof is over every line.
//   - observer != prover ("this move of mine loses for certain"): the prover may use only options that exist in every
//     world, i.e. that involve none of its hidden cards; the observer answers with everything it has, and a card it
//     draws on the way is followed once for every card it could be.
//   - A step that shows the observer a hidden card it did not know (a facedown card put into the trash when its
//     battlefield is taken, a card revealed from a deck) is followed once for every card that object could be, and all
//     of them have to hold.
//   - Runes channelled on the way (the order of a rune deck is unknown) are followed once for every kind of rune they
//     could have been, unless the search ends at that state anyway.
//   - A step that draws a random number ends the search there as 'unknown'.
// A "world" is the state with the cards of hidden objects exchanged, the way src/ai/determinize.ts deals: only among
// objects it may re-deal and that the observer's own seen-card record does not name ("free"), within one owner, and a
// facedown object only ever holds a Hidden-capable card.
// 'unknown' is also the answer when the node budget runs out. Only 'yes' and 'no' are ever used as certificates.
import type { GameState, ObjId, PlayerId } from '../../engine/types.ts';
import { hiddenIdsFor } from '../../engine/hidden-ids.ts';
import { resampledIds } from '../determinize.ts';
import { RollbackError, type Choices } from '../selfplay/env.ts';
import type { FactoredEnv, FState } from '../selfplay/factored-env.ts';
import { factor, isAction, type FactorOptions, type FNode, type SubOption } from '../env/factored.ts';

export type FChoices = Choices & { node: FNode; map: number[] };

/** An env state: the game state plus the sub-choice ids already picked in the current decision, under the factor
 *  options of the env that will read it. */
export function fstateWith(g: GameState, path: string[], fopts: FactorOptions): FState {
  if (!path.length) return { g, node: null, path: [] };
  let node: FNode | null = factor(g, fopts);
  for (const id of path) {
    if (!node) throw new Error('position path: the decision vanished');
    const k = node.choice.options.findIndex(o => o.id === id);
    if (k < 0) throw new Error(`position path: option ${id} is not offered`);
    const r = node.pick(k);
    if (isAction(r)) throw new Error('position path: the decision finished early');
    node = r;
  }
  return { g, node, path: path.slice() };
}

export type Verdict = 'yes' | 'no' | 'unknown';

export interface SolveStats { steps: number; covers: number; worlds: number; hiddenOptions: number; reveals: number; aborts: Record<string, number>; maxDepth: number }

export interface SolveCtx {
  /** the observer: whose knowledge defines the possible worlds */
  me: PlayerId;
  /** the observer's options when it is the prover: the env the net plays in (its move filters included) */
  envMine: FactoredEnv; optsMine: FactorOptions;
  /** anybody's options when they answer a proof, and the other player's when it proves: no strategy filters, every payment plan */
  envFull: FactoredEnv; optsFull: FactorOptions;
  /** env steps left for the proof in progress (shared by the whole search; prove() returns 'unknown' when it hits 0) */
  nodes: number;
  stats: SolveStats;
  /** static bound "points + battlefields not yet scored this turn < victory score means no win this turn" may be used
   *  (false when a decklist has another source of points, or a deck is nearly empty: burn out) */
  pointBound: boolean;
  /** SITE-REVIEW (not on main): a performance.now() time after which the proof in progress gives up as 'unknown'
   *  (the page has a time budget as well as a step budget; an unfinished proof certifies nothing either way) */
  deadline?: number;
  /** full-information mode: the state is one concrete world and both players act on all of it (no hidden-card
   *  handling). Used only to show that an option is not a loss in at least one possible world. */
  fullInfo?: boolean;
}

export interface Proof {
  prover: PlayerId;
  goal: 'win' | 'survive';
  /** the horizon: the search stops at a state where this holds */
  stop: (g: GameState) => boolean;
  /** turn of the root state (the point bound only speaks about this turn) */
  turn0: number;
}

export interface ProofResult { verdict: Verdict; line: string[] }
const UNKNOWN: ProofResult = { verdict: 'unknown', line: [] };

export function newStats(): SolveStats { return { steps: 0, covers: 0, worlds: 0, hiddenOptions: 0, reveals: 0, aborts: {}, maxDepth: 0 }; }

const abort = (ctx: SolveCtx, why: string): 'abort' => { ctx.stats.aborts[why] = (ctx.stats.aborts[why] ?? 0) + 1; return 'abort'; };

/** The option record behind choice i. */
const optOf = (ch: FChoices, i: number): SubOption => ch.node.choice.options[ch.map[i]];

/** Every object an option names (the card played or hidden, units, picked cards, payment runes). */
function objsOf(o: SubOption): ObjId[] {
  const out = new Set<ObjId>(o.objIds ?? []);
  const a = o.action;
  if (a) {
    if (a.type === 'playCard' || a.type === 'activate' || a.type === 'hide') out.add(a.obj);
    else if (a.type === 'move') for (const u of a.units) out.add(u);
    else if (a.type === 'choose') for (const id of a.optionIds) if (/^o\d+$/.test(id)) out.add(id);
  } else if (/^o\d+$/.test(o.id)) out.add(o.id);
  return [...out];
}

// ---------------------------------------------------------------- worlds

const isHideable = (g: GameState, cid: string): boolean => !!g.cards[cid]?.keywords?.some(k => k.startsWith('Hidden'));

/** The objects of `owner` whose card the observer cannot pin down: hidden from it, re-dealt by determinize, and not
 *  named in the observer's own seen-card record (what another player knows does not narrow what the observer considers
 *  possible: determinize re-deals those objects too). H = in hand, D = in the main deck, F = face down (own). */
function freeObjects(g: GameState, me: PlayerId, owner: PlayerId): { H: ObjId[]; D: ObjId[]; F: ObjId[]; isFree: (id: ObjId) => boolean } {
  const res = resampledIds(g, me, { known: true });
  const pinned = new Set<ObjId>(Object.keys(g.ex.known?.[me] ?? {}));
  const isFree = (id: ObjId) => res.has(id) && !pinned.has(id) && g.objects[id]?.owner === owner;
  const pl = g.players[owner];
  const F: ObjId[] = [];
  for (const id in g.objects) { const o = g.objects[id]; if (o.zone === 'facedown' && o.controller === owner && isFree(id)) F.push(id); }
  return { H: owner === me ? [] : pl.hand.filter(isFree), D: pl.mainDeck.filter(isFree), F, isFree };
}

/** The state with these objects holding these cards (shares everything else: engine states are never mutated). A play
 *  in progress is answered by replaying it from its base state (engine ask.ts), so the base gets the same cards, as
 *  src/ai/determinize.ts does. */
function withCards(g: GameState, card: Map<ObjId, string>): GameState {
  const swap = (objs: GameState['objects']): GameState['objects'] => {
    let out: GameState['objects'] | null = null;
    for (const [id, c] of card) if (objs[id] && c !== objs[id].cardId) { out ??= { ...objs }; out[id] = { ...objs[id], cardId: c }; }
    return out ?? objs;
  };
  const objects = swap(g.objects);
  const unit = g.ex.unit;
  const baseObjects = unit ? swap(unit.base.objects) : null;
  if (objects === g.objects && (!unit || baseObjects === unit.base.objects)) return g;
  return { ...g, objects, ...(unit ? { ex: { ...g.ex, unit: { base: { ...unit.base, objects: baseObjects! }, actions: unit.actions } } } : {}) };
}

/** for tests */
export const _internals = { withCards };

// ---------------------------------------------------------------- one step

interface Stepped { s: FState; taint: ObjId[]; runes?: ObjId[] }

/** Take option i. 'rollback': not a move. 'abort': the result would depend on the world (a random number) or the
 *  engine failed. { reveal }: the step showed the observer these hidden cards (not in `expected`): the caller follows
 *  every card they could be. Cards the observer draws are returned as `taint`. */
function advance(ctx: SolveCtx, env: FactoredEnv, s: FState, i: number, ch: FChoices, expected?: ReadonlySet<ObjId>, branchDraws = false): Stepped | 'rollback' | 'abort' | { reveal: ObjId[] } {
  const g0 = s.g;
  let s2: FState;
  ctx.nodes--; ctx.stats.steps++;
  try { s2 = env.step(s, i, ch); }
  catch (e) { if (e instanceof RollbackError) return 'rollback'; return abort(ctx, 'engine-error'); }
  const g2 = s2.g;
  if (g2 === g0 || ctx.fullInfo) return { s: s2, taint: [] };
  if (g2.rng !== g0.rng) return abort(ctx, 'random');
  // a finished game shows every facedown card: nothing after it depends on them
  if (g2.winner !== null) return { s: s2, taint: [] };
  const hid0 = hiddenIdsFor(g0, ctx.me), hid2 = hiddenIdsFor(g2, ctx.me);
  let allowed: Set<ObjId> | null = null;
  const taint: ObjId[] = [], reveal: ObjId[] = [], runes: ObjId[] = [];
  for (const id of hid0) {
    if (hid2.has(id)) continue;
    const o0 = g0.objects[id], o2 = g2.objects[id];
    if (!o2) continue;
    // a card the observer drew. When it proves, the card is never used (taint). When it answers the other player's
    // proof it may use anything it has, so the draw is followed once for every card it could have been
    if (o2.zone === 'hand' && o2.owner === ctx.me && o0.zone === 'mainDeck' && o0.owner === ctx.me) {
      if (expected?.has(id)) continue;
      if (branchDraws) reveal.push(id); else taint.push(id);
      continue;
    }
    // the hidden card this very option plays
    allowed ??= new Set(objsOf(optOf(ch, i)));
    if (allowed.has(id) || expected?.has(id)) continue;
    // channelled runes come off a rune deck whose order nobody knows: a chance event. Where the search ends anyway it
    // does not matter; elsewhere the caller follows every rune it could have been
    if (o0.zone === 'runeDeck' && o2.zone === 'runePool') { runes.push(id); continue; }
    // a deck position the observer knew (seen-card memory): nothing new
    const kn = g0.ex.known?.[ctx.me]?.[id];
    if (kn && kn[0] === o0.cardId && kn[2] === 0 && o0.zone === 'mainDeck') continue;
    reveal.push(id);
  }
  if (reveal.length) {
    return { reveal: [...reveal, ...runes] };
  }
  return { s: s2, taint, ...(runes.length ? { runes } : {}) };
}

/** A step showed the observer hidden cards it did not know: the same step in one world for every combination of cards
 *  those objects could be. null: could not be established. */
function branchReveal(ctx: SolveCtx, env: FactoredEnv, fopts: FactorOptions, s: FState, i: number, ch: FChoices, ids: ObjId[], branchDraws = false): Stepped[] | null {
  const g = s.g, me = ctx.me;
  ctx.stats.reveals++;
  const used = new Set(objsOf(optOf(ch, i)));
  const actor = g.pending!.player;
  const frees = new Map<PlayerId, ReturnType<typeof freeObjects>>();
  const freeOf = (p: PlayerId) => { let f = frees.get(p); if (!f) frees.set(p, f = freeObjects(g, me, p)); return f; };
  // the cards each shown object could be
  const cands: string[][] = [];
  let combos = 1;
  for (const id of ids) {
    const o = g.objects[id], f = freeOf(o.owner);
    if (o.zone === 'runeDeck') {
      // a rune deck is in an unknown order: the rune could be any kind still in it
      const c = [...new Set(g.players[o.owner].runeDeck.map(x => g.objects[x].cardId))].sort();
      cands.push(c); combos *= c.length; continue;
    }
    if (!f.isFree(id)) { cands.push([o.cardId]); continue; }
    const pool = new Set([...f.H, ...f.D, ...f.F].map(x => g.objects[x].cardId));
    const c = [...pool].filter(cid => o.zone !== 'facedown' || isHideable(g, cid)).sort();
    if (!c.includes(o.cardId)) c.push(o.cardId);
    cands.push(c); combos *= c.length;
  }
  if (combos > 40) { abort(ctx, 'reveal-many'); return null; }
  const out: Stepped[] = [];
  const idx = ids.map(() => 0);
  const expected = new Set(ids);
  for (;;) {
    // build this combination by exchanges with other free objects of the same owner
    const card = new Map<ObjId, string>();
    const cur = (x: ObjId) => card.get(x) ?? g.objects[x].cardId;
    const locked = new Set<ObjId>(ids);
    let feasible = true;
    for (let k = 0; k < ids.length && feasible; k++) {
      const id = ids[k], want = cands[k][idx[k]];
      if (cur(id) === want) continue;
      const o = g.objects[id], f = freeOf(o.owner);
      const donor = o.zone === 'runeDeck'
        ? g.players[o.owner].runeDeck.find(d => !locked.has(d) && cur(d) === want)
        : [...f.D, ...f.H, ...f.F].find(d => !locked.has(d) && !used.has(d) && cur(d) === want && (g.objects[d].zone !== 'facedown' || isHideable(g, cur(id))));
      if (!donor) { feasible = false; break; }   // not enough copies left for this combination: it is no world
      const x = cur(id); card.set(id, want); card.set(donor, x); locked.add(donor);
    }
    if (feasible) {
      const gw = withCards(g, card);
      let sw: FState, chw: FChoices;
      try { sw = gw === g ? s : fstateWith(gw, s.path, fopts); chw = env.choices(sw, actor) as FChoices; } catch { abort(ctx, 'engine-error'); return null; }
      const j = chw.keys.indexOf(ch.keys[i]);
      if (j < 0) { abort(ctx, 'reveal-option-missing'); return null; }
      const r = advance(ctx, env, sw, j, chw, expected, branchDraws);
      if (r === 'rollback' || r === 'abort' || 'reveal' in r) { if (r !== 'abort') abort(ctx, 'reveal-differs'); return null; }
      out.push(r);
    }
    let k = 0;
    for (; k < ids.length; k++) { if (++idx[k] < cands[k].length) break; idx[k] = 0; }
    if (k === ids.length) break;
  }
  if (!out.length) { abort(ctx, 'reveal-no-world'); return null; }
  return out;
}

/** The other player's plays that need a card the observer cannot see: for every card they could hold (and every card
 *  each of their facedown cards could be) in some world, a world that has it there and the options it allows. Every
 *  card of the free pool is put into a free hand slot (each Hidden-capable one into each free facedown slot) in at
 *  least one of the worlds. null: could not be established. */
function hiddenOptions(ctx: SolveCtx, s: FState, who: PlayerId, publicKeys: Set<string>): { s: FState; ch: FChoices; i: number }[] | null {
  const g = s.g, me = ctx.me;
  const hid = hiddenIdsFor(g, me);
  const hand = g.players[who].hand.filter(id => hid.has(id));
  const fd: ObjId[] = [];
  for (const id in g.objects) { const o = g.objects[id]; if (o.zone === 'facedown' && o.controller === who && hid.has(id)) fd.push(id); }
  if (!hand.length && !fd.length) return [];
  if (g.ex.unit) { abort(ctx, 'cover-in-play'); return null; }
  ctx.stats.covers++;
  const { H: Hf, D: Df, F: Ff } = freeObjects(g, me, who);
  const pool = [...Hf, ...Df, ...Ff];
  const poolCards = [...new Set(pool.map(id => g.objects[id].cardId))].sort();
  // what the state itself does not show: cards not in the hand now; for each free facedown slot, the other Hidden cards
  const inHand = new Set(hand.map(id => g.objects[id].cardId));
  let handTargets = Hf.length ? poolCards.filter(c => !inHand.has(c)) : [];
  let fdTargets: [ObjId, string][] = Ff.flatMap(f => poolCards.filter(c => isHideable(g, c) && c !== g.objects[f].cardId).map(c => [f, c] as [ObjId, string]));
  const out = new Map<string, { s: FState; ch: FChoices; i: number }>();
  const collect = (w: FState): boolean => {
    // listing a world's options costs about what a step costs: it counts against the same budget
    ctx.stats.worlds++; ctx.nodes--;
    let ch: FChoices;
    try { ch = ctx.envFull.choices(w, who) as FChoices; } catch { abort(ctx, 'engine-error'); return false; }
    const hidW = hiddenIdsFor(w.g, me);
    const pub = new Set<string>();
    for (let i = 0; i < ch.n; i++) {
      const o = optOf(ch, i);
      const hiddenObjs = objsOf(o).filter(id => hidW.has(id));
      if (!hiddenObjs.length) { pub.add(ch.keys[i]); continue; }
      // the same play with another copy of the card (a hand has no order) is one option; a facedown card keeps its place
      let key = ch.keys[i];
      for (const id of hiddenObjs) {
        const ob = w.g.objects[id];
        key = key.split(`"${id}"`).join(ob.zone === 'facedown' ? `"fd:${id}:${ob.cardId}"` : `"hand:${ob.cardId}"`);
      }
      if (!out.has(key)) out.set(key, { s: w, ch, i });
    }
    // an option that names no hidden card has to exist in every world: otherwise it depends on one after all
    if (pub.size !== publicKeys.size || [...pub].some(k => !publicKeys.has(k))) { abort(ctx, 'public-differs'); return false; }
    return true;
  };
  if (!collect(s)) return null;
  for (let round = 0; round < 64 && (handTargets.length || fdTargets.length); round++) {
    if (ctx.nodes <= 0) { abort(ctx, 'budget'); return null; }
    const card = new Map<ObjId, string>(pool.map(id => [id, g.objects[id].cardId]));
    const locked = new Set<ObjId>();
    const swap = (a: ObjId, b: ObjId) => { const x = card.get(a)!; card.set(a, card.get(b)!); card.set(b, x); };
    const placedHand: string[] = [], placedFd: [ObjId, string][] = [];
    for (const c of handTargets) {
      const slot = Hf.find(h => !locked.has(h));
      if (!slot) break;
      // a donor in the deck; else a facedown copy, first moved into the deck in exchange for a Hidden-capable deck card
      let donor = Df.find(d => !locked.has(d) && card.get(d) === c);
      if (!donor) {
        const f = Ff.find(x => !locked.has(x) && card.get(x) === c);
        const e = f ? Df.find(d => !locked.has(d) && isHideable(g, card.get(d)!)) : undefined;
        if (f && e) { swap(f, e); locked.add(f); donor = e; }
      }
      if (!donor) continue;   // every copy is pinned or has to stay face down: it cannot be in the hand
      swap(slot, donor); locked.add(slot); locked.add(donor); placedHand.push(c);
    }
    for (const [f, c] of fdTargets) {
      if (locked.has(f)) continue;
      const donor = [...Df, ...Hf, ...Ff].find(d => d !== f && !locked.has(d) && card.get(d) === c);
      if (!donor) continue;
      swap(f, donor); locked.add(f); locked.add(donor); placedFd.push([f, c]);
    }
    if (!placedHand.length && !placedFd.length) break;   // the rest cannot be dealt there in any world
    if (!collect({ g: withCards(g, card), node: null, path: [] })) return null;
    handTargets = handTargets.filter(c => !placedHand.includes(c));
    fdTargets = fdTargets.filter(([f, c]) => !placedFd.some(([f2, c2]) => f2 === f && c2 === c));
  }
  ctx.stats.hiddenOptions += out.size;
  return [...out.values()];
}

// ---------------------------------------------------------------- the search

const prio = (o: SubOption): number => {
  const a = o.action;
  if (!a) return o.isDone ? 2 : 1;
  switch (a.type) {
    case 'move': return a.to === 'base' ? 0 : 4;
    case 'pass': return 3;
    case 'assignDamage': return 3;
    case 'choose': return 2;
    case 'playCard': case 'activate': return 1;
    case 'endTurn': return -5;
    default: return 0;
  }
};

/** Does the prover reach the goal from `s` whatever the other player does, in every world the observer considers
 *  possible? `tainted`: cards the observer drew since the root (never used). */
export function prove(ctx: SolveCtx, s: FState, P: Proof, tainted: ReadonlySet<ObjId> = new Set(), depth = 0): ProofResult {
  const other = (1 - P.prover) as PlayerId;
  let g = s.g;
  if (depth > ctx.stats.maxDepth) ctx.stats.maxDepth = depth;
  if (g.winner !== null) return { verdict: (P.goal === 'win' ? g.winner === P.prover : g.winner !== other) ? 'yes' : 'no', line: [] };
  if (P.stop(g)) return { verdict: P.goal === 'survive' ? 'yes' : 'no', line: [] };
  if (P.goal === 'win' && ctx.pointBound && g.turn === P.turn0
    && g.players[P.prover].points + g.battlefields.filter(b => !b.scoredThisTurnBy.includes(P.prover)).length < g.victoryScore) return { verdict: 'no', line: [] };
  if (ctx.nodes <= 0) { abort(ctx, 'budget'); return UNKNOWN; }
  if (ctx.deadline !== undefined && performance.now() > ctx.deadline) { abort(ctx, 'time'); return UNKNOWN; }
  if (depth > 500) { abort(ctx, 'depth'); return UNKNOWN; }
  const pending = g.pending;
  if (!pending) return { verdict: P.goal === 'survive' ? 'yes' : 'no', line: [] };
  // the answering player chooses how to pay (every payment plan): its seat asks the engine's payment decision from the
  // next play it starts (a play already in progress keeps the seat's own setting: the engine replays it from its start)
  if (!s.path.length && !pending.inStep && !g.ex.unit && !g.ex.manualPay[other]) {
    g = { ...g, ex: { ...g.ex, manualPay: g.ex.manualPay.map((x, k) => (k === other ? true : x)) } };
    s = { g, node: null, path: [] };
  }
  const actor: PlayerId = pending.player;
  const mine = P.prover === ctx.me;
  const env = actor === P.prover && mine ? ctx.envMine : ctx.envFull;
  const fopts = actor === P.prover && mine ? ctx.optsMine : ctx.optsFull;
  let ch: FChoices;
  try { ch = env.choices(s, actor) as FChoices; } catch { abort(ctx, 'engine-error'); return UNKNOWN; }
  if (ch.n === 0) { abort(ctx, 'no-options'); return UNKNOWN; }
  const hid = ctx.fullInfo ? null : hiddenIdsFor(g, ctx.me);
  const usesHidden = (c: FChoices, i: number) => hid !== null && objsOf(optOf(c, i)).some(id => hid.has(id) || tainted.has(id));

  /** take option i of `st` and prove the rest (in every world a reveal on the way allows) */
  const follow = (e: FactoredEnv, fo: FactorOptions, st: FState, i: number, c: FChoices): ProofResult | 'rollback' => {
    const draws = !mine;   // the observer answers the other player's proof: its draws are followed card by card
    const r = advance(ctx, e, st, i, c, undefined, draws);
    if (r === 'rollback') return r;
    if (r === 'abort') return UNKNOWN;
    // channelled runes only matter where the search goes on: there, one branch for every rune they could have been
    const outs = 'reveal' in r ? branchReveal(ctx, e, fo, st, i, c, r.reveal, draws)
      : r.runes && r.s.g.winner === null && !P.stop(r.s.g) ? branchReveal(ctx, e, fo, st, i, c, r.runes, draws) : [r];
    if (!outs) return UNKNOWN;
    let res: ProofResult | null = null, unknown = false;
    for (const o of outs) {
      const sub = prove(ctx, o.s, P, o.taint.length ? new Set([...tainted, ...o.taint]) : tainted, depth + 1);
      if (sub.verdict === 'no') return sub;
      if (sub.verdict === 'unknown') unknown = true; else res ??= sub;
    }
    return unknown || !res ? UNKNOWN : res;
  };

  if (actor === P.prover) {
    // the prover: options that exist in every world (none of its hidden cards when the observer is the other player;
    // none of the cards the observer drew on the way when it is the observer)
    const usable: number[] = [];
    let restricted = false;
    for (let i = 0; i < ch.n; i++) { if (usesHidden(ch, i)) restricted = true; else usable.push(i); }
    if (!usable.length) { abort(ctx, 'prover-hidden-only'); return UNKNOWN; }
    if (usable.length === 1 && !restricted) {
      const r = follow(env, fopts, s, usable[0], ch);
      return r === 'rollback' ? UNKNOWN : r;
    }
    usable.sort((a, b) => prio(optOf(ch, b)) - prio(optOf(ch, a)));
    let unknown = restricted, firstNo: string[] | null = null;
    for (const i of usable) {
      const sub = follow(env, fopts, s, i, ch);
      if (sub === 'rollback') continue;
      if (sub.verdict === 'yes') return { verdict: 'yes', line: [optOf(ch, i).label, ...sub.line] };
      if (sub.verdict === 'unknown') unknown = true;
      else firstNo ??= [`(${optOf(ch, i).label})`, ...sub.line];
    }
    // for a 'no' the line is one refutation: the replies that beat the prover's first option at each of its decisions
    return { verdict: unknown ? 'unknown' : 'no', line: unknown ? [] : firstNo ?? [] };
  }

  // the other player: every option has to fail for them
  const todo: { s: FState; ch: FChoices; i: number }[] = [];
  if (actor === ctx.me) {
    // the observer answers the other player's proof with everything it has; its own options never depend on a world
    for (let i = 0; i < ch.n; i++) {
      if (usesHidden(ch, i)) { abort(ctx, 'observer-hidden-option'); return UNKNOWN; }
      todo.push({ s, ch, i });
    }
  } else {
    const pub = new Set<string>();
    for (let i = 0; i < ch.n; i++) if (!usesHidden(ch, i)) { todo.push({ s, ch, i }); pub.add(ch.keys[i]); }
    const topWindow = !s.path.length && !pending.inStep;
    if (topWindow && !ctx.fullInfo) {
      const h = hiddenOptions(ctx, s, actor, pub);
      if (h === null) return UNKNOWN;
      // the state's own hidden plays come back from hiddenOptions (its first world is the state itself)
      todo.push(...h);
    } else if (todo.length !== ch.n) {
      // a choice among their hidden cards inside a play (a discard, a reveal): its options differ by world
      abort(ctx, 'hidden-choice'); return UNKNOWN;
    }
  }
  if (todo.length === 1 && todo[0].s === s) {
    const r = follow(ctx.envFull, ctx.optsFull, s, todo[0].i, ch);
    if (r === 'rollback') { abort(ctx, 'forced-rollback'); return UNKNOWN; }
    return r;
  }
  // likely refutations first (a 'no' ends the node)
  todo.sort((a, b) => prio(optOf(b.ch, b.i)) - prio(optOf(a.ch, a.i)));
  let unknown = false, line: string[] | null = null, any = false;
  for (const t of todo) {
    const sub = follow(ctx.envFull, ctx.optsFull, t.s, t.i, t.ch);
    if (sub === 'rollback') continue;
    any = true;
    if (sub.verdict === 'no') return { verdict: 'no', line: [optOf(t.ch, t.i).label, ...sub.line] };
    if (sub.verdict === 'unknown') unknown = true;
    else if (line === null) line = sub.line;
  }
  if (!any) { abort(ctx, 'no-reply'); return UNKNOWN; }
  return { verdict: unknown ? 'unknown' : 'yes', line: line ?? [] };
}

// ---------------------------------------------------------------- nobody has a choice

/** Play on from `s` while nobody has a choice, until `done` holds: steps with one option, and windows in which the
 *  player to act can only pass (the observer: among everything it has; the other player: in every world, i.e. no card
 *  they could hold or have face down can be played there). Returns the state reached and how many steps it took, or
 *  null when somebody has a real choice first, a step depends on a hidden card or a random number, or `max` steps pass. */
export function playForced(ctx: SolveCtx, s: FState, done: (g: GameState) => boolean, max = 24): { s: FState; steps: number } | null {
  for (let k = 0; k <= max; k++) {
    const g = s.g;
    if (done(g)) return { s, steps: k };
    if (g.winner !== null || !g.pending || k === max) return null;
    const actor = g.pending.player;
    let ch: FChoices;
    try { ch = ctx.envFull.choices(s, actor) as FChoices; } catch { return null; }
    if (ch.n !== 1) return null;
    if (actor !== ctx.me && !s.path.length && !g.pending.inStep) {
      const h = hiddenOptions(ctx, s, actor, new Set(ch.keys));
      if (h === null || h.length) return null;
    }
    const r = advance(ctx, ctx.envFull, s, 0, ch);
    if (r === 'rollback' || r === 'abort' || 'reveal' in r || r.taint.length || r.runes) return null;
    s = r.s;
  }
  return null;
}

// ---------------------------------------------------------------- horizons

/** "this turn": the search stops when the turn number changes. */
export const stopThisTurn = (turn0: number) => (g: GameState): boolean => g.turn !== turn0;

/** For a position in the observer's own turn: through the end of that turn and the other player's Beginning Phase
 *  (their hold is scored there, before they channel and draw). For a position in the other player's turn: that turn. */
export function stopAfterHold(g0: GameState, me: PlayerId): (g: GameState) => boolean {
  const turn0 = g0.turn;
  if (g0.activePlayer !== me) return g => g.turn !== turn0;
  return g => g.turn > turn0 + 1 || (g.turn === turn0 + 1 && g.phase !== 'awaken' && g.phase !== 'beginning');
}
