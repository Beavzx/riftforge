// Costs (CR 201-206, 356-357) and resource payment: auto-payer + manual plan validation.
// Basic runes: [T]: Add [1]  and  Recycle this: Add [C] (its domain). A rune may do both
// (exhaust first, then recycle), so energy and power choices never conflict.
import type { Action, Decision, Domain, GameState, ObjId, PlayerId, PaymentPlan, RestrictedResource } from './types.ts';
import type { CostSpec, ExtraCost, PowerSym, ActivatedAbility } from './abilities.ts';
import type { Ctx } from './context.ts';
import { chars, allAbilities, onBoard, isUnit, memoInScope, inCleanScope } from './chars.ts';
import { exhaust, recycle, addResources } from './actions.ts';
import { makeCtx } from './context.ts';
import { objectIds } from './state.ts';
import { emit } from './events.ts';
import { log, cardName, clone } from './util.ts';
import { ask, beginRun, keepRun, withPayableCheck, chooseOne, validateAnswer, Suspend, Rollback } from './ask.ts';

export type PowerReq = Domain[] | 'any';
export interface ResolvedCost { energy: number; power: PowerReq[]; exhaustSelf?: boolean; extra?: CostSpec['extra'] }
/** What a payment is for (restricted resources check it): playing a card, or an activated ability by source type. */
export type Purpose = 'spell' | 'unit' | 'gear' | 'ability' | 'unitAbility' | 'gearAbility' | 'legendAbility' | 'hide' | 'other';

export function resolvePower(syms: PowerSym[] | undefined, cardDomains: Domain[]): PowerReq[] {
  const doms = cardDomains.filter(d => d !== 'Colorless');
  return (syms ?? []).map(s => (s === 'A' ? 'any' : s === 'C' ? (doms.length ? [...doms] : 'any') : [s]));
}

/**
 * Which power symbol a one-power reduction removes: the hardest to pay, i.e. the one allowing the fewest domains ([Fury] before
 * a multi-domain [C], any domain symbol before [A]). Leaving the easier symbol is never worse for the payer; no CR text picks
 * one (decided 2026-11-28; was: an [A] first). -1 if there is no power.
 */
export function hardestPowerIndex(power: PowerReq[]): number {
  let best = -1, bestN = Infinity;
  for (let i = 0; i < power.length; i++) { const p = power[i]; const n = p === 'any' ? Infinity : p.length; if (best < 0 || n < bestN) { best = i; bestN = n; } }
  return best;
}

export function resolveCost(c: CostSpec | null | undefined, cardDomains: Domain[]): ResolvedCost {
  return { energy: c?.energy ?? 0, power: resolvePower(c?.power, cardDomains), exhaustSelf: c?.exhaustSelf, extra: c?.extra ?? [] };
}

export function costLabel(c: ResolvedCost): string {
  const parts: string[] = [];
  if (c.energy) parts.push(String(c.energy));
  for (const p of c.power) parts.push(p === 'any' ? 'A' : p.map(d => d[0]).join('/'));
  if (c.exhaustSelf) parts.push('T');
  for (const x of c.extra ?? []) parts.push(x.label);
  return parts.length ? parts.join(' ') : 'free';
}

// ---------- resource model ----------

interface PowerUnit { domain: Domain | 'any'; src: string; doms?: Domain[] }   // src: 'pool:<Domain>' | 'r:<runeId>' | 'x:<i>' | 'add:<key>'

let payingState: GameState | null = null;
/**
 * Spending restrictions ("Use only to play spells"...). `only` values: 'spell', 'unit', 'gear', 'unitOrGear',
 * 'ability' (any activated ability), 'unitOrUnitAbility', 'gearOrGearAbility', 'showdown' (only during showdowns).
 * Several can be combined with '|'.
 */
function restrictionOk(r: RestrictedResource, purpose: Purpose): boolean {
  return r.only.split('|').some(o => {
    switch (o) {
      case 'spell': return purpose === 'spell';
      case 'unit': return purpose === 'unit';
      case 'gear': return purpose === 'gear';
      case 'unitOrGear': return purpose === 'unit' || purpose === 'gear';
      case 'ability': return purpose === 'ability' || purpose === 'unitAbility' || purpose === 'gearAbility' || purpose === 'legendAbility';
      case 'unitOrUnitAbility': return purpose === 'unit' || purpose === 'unitAbility';
      case 'gearOrGearAbility': return purpose === 'gear' || purpose === 'gearAbility';
      case 'showdown': return !!payingState?.showdown;
      default: return true;
    }
  });
}

function matches(req: PowerReq, u: PowerUnit): boolean {
  if (u.doms) return req === 'any' || u.doms.some(d => req.includes(d));   // [C] of a multi-domain source: any one of its domains
  if (u.domain === 'any') return true;
  return req === 'any' || req.includes(u.domain);
}

/** Bipartite matching of requirements to units; units are tried in the given (preference) order. */
function matchPower(reqs: PowerReq[], units: PowerUnit[]): number[] | null {
  const owner: number[] = new Array(units.length).fill(-1);
  // specific requirements first
  const order = reqs.map((_, i) => i).sort((a, b) => (reqs[a] === 'any' ? 1 : 0) - (reqs[b] === 'any' ? 1 : 0));
  const tryAssign = (ri: number, seen: boolean[]): boolean => {
    for (let ui = 0; ui < units.length; ui++) {
      if (seen[ui] || !matches(reqs[ri], units[ui])) continue;
      seen[ui] = true;
      if (owner[ui] === -1 || tryAssign(owner[ui], seen)) { owner[ui] = ri; return true; }
    }
    return false;
  };
  for (const ri of order) if (!tryAssign(ri, new Array(units.length).fill(false))) return null;
  const res: number[] = new Array(reqs.length).fill(-1);
  owner.forEach((ri, ui) => { if (ri >= 0) res[ri] = ui; });
  return res;
}

/**
 * rules-decisions #66 tie-break: how much the player wants to keep a rune of each domain — the power symbols of that domain on the
 * cards in hand and in the champion zone (a multi-domain card's [C] counts for each of its domains in equal parts), minus the runes
 * of that domain in play; also [C]/domain power in keyword costs and in activated-ability costs on the board (ENGINE-9). Lower = recycled first. Only orders runes the Pareto rules leave open (same readiness).
 */
function domainKeepScore(g: GameState, p: PlayerId): Readonly<Partial<Record<string, number>>> {
  // PERF: independent of the cost being planned; memoised within a read-only scope (legal enumeration tries many plans).
  // The memoised object itself is returned: planWith only reads it.
  return memoInScope(g, `keep|${p}`, () => domainKeepScoreNow(g, p));
}
function domainKeepScoreNow(g: GameState, p: PlayerId): Partial<Record<string, number>> {
  const pl = g.players[p];
  const sc: Partial<Record<string, number>> = {};
  const need = (doms0: Domain[], n: number) => {
    const doms = doms0.filter(d => d !== 'Colorless');
    if (n > 0) for (const d of doms) sc[d] = (sc[d] ?? 0) + n / doms.length;
  };
  // [C] in printed keyword costs (Equip [C], Accelerate [1][C], …): count with the card's domains
  const kwC = (c: { keywordCosts?: Record<string, string> }) => Object.values(c.keywordCosts ?? {}).reduce((s, x) => s + (x.match(/\[C\]/g)?.length ?? 0), 0);
  for (const id of [...pl.hand, ...pl.championZone]) {
    const c = g.cards[g.objects[id]?.cardId];
    if (c) need(c.domains, (c.power ?? 0) + kwC(c));
  }
  // gear on the board with a keyword cost still to pay (Equip of unattached Equipment)
  for (const id of pl.base) {
    const o = g.objects[id]; const c = o && g.cards[o.cardId];
    if (c && c.type === 'Gear' && !o.attachedTo) need(c.domains, kwC(c));
  }
  // (ENGINE-9, ENGINE-8 OPEN 2) [C] / domain power in the costs of activated abilities of my objects on the board (units, gear,
  // legend): "[2][C]: …", "[C], [T]: …". Add abilities and the rune abilities don't count; [A] fits any domain, so it doesn't either.
  for (const id of objectIds(g)) {
    const o = g.objects[id];
    if (o === undefined) continue;
    if (o.controller !== p || !(o.zone === 'base' || o.zone === 'battlefield' || o.zone === 'legendZone')) continue;
    if (pl.runesInPlay.includes(id)) continue;
    let doms: Domain[] | null = null;
    for (const r of allAbilities(g, id)) {
      const ab = r.ability;
      if (ab.kind !== 'activated' || ab.isAdd || !ab.cost?.power?.length) continue;
      for (const s of ab.cost.power) {
        if (s === 'A') continue;
        if (s === 'C') need(doms ??= chars(g, id).domains, 1);
        else need([s as Domain], 1);
      }
    }
  }
  for (const r of pl.runesInPlay) { const d = g.cards[g.objects[r].cardId].domains[0]; if (d && d !== 'Colorless') sc[d] = (sc[d] ?? 0) - 1; }
  return sc;
}

interface AddSource { key: string; obj: ObjId; index: number; energy: number; power: (Domain | 'any')[]; powerDoms: (Domain[] | null)[]; only?: string; ab: ActivatedAbility }

/** Add abilities usable during payment (CR 429.3): activated, isAdd, no resource cost. */
export function addSources(g: GameState, p: PlayerId, exclude?: ObjId): AddSource[] {
  // PERF: a scan of every object's abilities; memoised within a read-only scope (items are never mutated by callers)
  return memoInScope(g, `adds|${p}|${exclude}`, () => addSourcesNow(g, p, exclude)).slice();
}
function addSourcesNow(g: GameState, p: PlayerId, exclude?: ObjId): AddSource[] {
  const out: AddSource[] = [];
  for (const id of objectIds(g)) {
    const o = g.objects[id];
    if (o === undefined) continue;
    if (o.controller !== p || id === exclude) continue;
    if (!(o.zone === 'base' || o.zone === 'battlefield' || o.zone === 'legendZone')) continue;
    for (const r of allAbilities(g, id)) {
      const ab = r.ability;
      if (ab.kind !== 'activated' || !ab.isAdd || !ab.produces) continue;
      if ((ab.cost.energy ?? 0) > 0 || (ab.cost.power ?? []).length > 0) continue;
      if (ab.cost.exhaustSelf && o.exhausted) continue;
      const ctx = makeCtx(g, id, p);
      if (ab.condition && !ab.condition(ctx)) continue;
      if (ab.cost.extra && !ab.cost.extra.every(x => x.canPay(ctx))) continue;
      const doms = chars(g, id).domains;
      const req = resolvePower(ab.produces.power, doms);
      const power = req.map(r => (r === 'any' ? 'any' : r[0]));
      const powerDoms = req.map(r => (r !== 'any' && r.length > 1 ? r : null));
      out.push({ key: `${id}:${r.index}`, obj: id, index: r.index, energy: ab.produces.energy ?? 0, power, powerDoms, only: ab.produces.only, ab });
    }
  }
  return out;
}

export interface PlanResult { plan: PaymentPlan; recycles: number; exhausts: number }

/** Pool power in spending order: domain power before universal power (AUTO-AUDIT AP-3 — keep the [A] that pays anything). */
function poolEntries(pw: Partial<Record<string, number>>): [string, number | undefined][] {
  return Object.entries(pw).sort((a, b) => Number(a[0] === 'Colorless') - Number(b[0] === 'Colorless'));
}

function planWith(g: GameState, p: PlayerId, cost: ResolvedCost, purpose: Purpose, adds: AddSource[], excludeRunes: Set<ObjId>): PlanResult | null {
  const pl = g.players[p];
  // pool power units
  const units: PowerUnit[] = [];
  for (const r of pl.poolRestricted) if (r.kind === 'power' && restrictionOk(r, purpose)) for (let i = 0; i < r.amount; i++) units.push({ domain: (r.domain ?? 'any') as Domain | 'any', src: 'x' });
  for (const [d, n] of poolEntries(pl.pool.power)) for (let i = 0; i < (n ?? 0); i++) units.push({ domain: d === 'Colorless' ? 'any' : (d as Domain), src: 'pool' });
  for (const a of adds) if (!a.only || restrictionOk({ kind: 'power', amount: 1, only: a.only }, purpose)) a.power.forEach((d, i) => units.push({ domain: d, src: `add:${a.key}`, doms: a.powerDoms[i] ?? undefined }));
  const poolCount = units.length;
  const runes = pl.runesInPlay.filter(r => !excludeRunes.has(r));
  // recycle preference: exhausted runes first (#19); then (rules-decisions #66 tie-break, a UX default) the domain the cards in
  // hand need least relative to the runes of it in play, so the domain the hand needs most is kept
  const keep = domainKeepScore(g, p);
  // PERF: each rune's domain, exhausted flag, keep score and the number of runes of its domain, once per plan. The sort
  // comparators below asked for all of them again on every comparison (a rune count per comparison is a pass over the
  // runes). The runes are sorted as indices into `runes` with the same comparisons, so the order is the same.
  const nR = runes.length;
  const rDom: (Domain | 'any')[] = new Array(nR), rExh: number[] = new Array(nR), rNotExh: boolean[] = new Array(nR), rKeep: number[] = new Array(nR), rCount: number[] = new Array(nR);
  const perDomain = new Map<Domain | 'any', number>();
  for (let i = 0; i < nR; i++) {
    const o = g.objects[runes[i]];
    const d0 = g.cards[o.cardId].domains[0];
    const d: Domain | 'any' = d0 && d0 !== 'Colorless' ? d0 : 'any';
    rDom[i] = d; rExh[i] = Number(o.exhausted); rNotExh[i] = !o.exhausted; rKeep[i] = keep[d] ?? 0;
    perDomain.set(d, (perDomain.get(d) ?? 0) + 1);
  }
  for (let i = 0; i < nR; i++) rCount[i] = perDomain.get(rDom[i])!;
  // (a, b: indices into runes) equal need: keep the last rune of a domain
  const expendable = (a: number, b: number) => rKeep[a] - rKeep[b] || rCount[b] - rCount[a];
  const all: number[] = new Array(nR);
  for (let i = 0; i < nR; i++) all[i] = i;
  const runeOrder = all.slice().sort((a, b) => rExh[b] - rExh[a] || expendable(a, b));
  for (const i of runeOrder) units.push({ domain: rDom[i], src: 'r:' + runes[i] });
  const m = matchPower(cost.power, units);
  if (!m) return null;
  // minimise recycles: matchPower tries units in order, pool first, so runes are only used when needed
  const recycleIds = m.filter(ui => ui >= poolCount).map(ui => units[ui].src.slice(2));
  // which domain each multi-domain [C] Add was matched to
  const addDomains: Record<string, string> = {};
  m.forEach((ui, ri) => { const u = units[ui]; if (u.doms && u.src.startsWith('add:')) { const rq = cost.power[ri]; addDomains[u.src.slice(4)] = rq === 'any' ? u.doms[0] : (u.doms.find(d => rq.includes(d)) ?? u.doms[0]); } });
  // energy
  let energyAvail = pl.pool.energy;
  for (const r of pl.poolRestricted) if (r.kind === 'energy' && restrictionOk(r, purpose)) energyAvail += r.amount;
  for (const a of adds) if (!a.only || restrictionOk({ kind: 'energy', amount: 1, only: a.only }, purpose)) energyAvail += a.energy;
  let need = Math.max(0, cost.energy - energyAvail);
  const exhaustIds: ObjId[] = [];
  // runes exhausted for energy: the recycled ones first, then the most expendable domain (a later [A] recycles exhausted runes
  // first, #19 — so the domain the hand needs stays ready and in play)
  if (need > 0) {
    // (PERF: only when energy is still needed; the loop below took nothing otherwise, and the order is not used elsewhere)
    const rRec: number[] = new Array(nR);
    for (let i = 0; i < nR; i++) rRec[i] = Number(recycleIds.includes(runes[i]));
    const readyPref = all.filter(i => rNotExh[i]).sort((a, b) => rRec[b] - rRec[a] || expendable(a, b));
    for (const i of readyPref) { if (need <= 0) break; exhaustIds.push(runes[i]); need--; }
  }
  if (need > 0) return null;
  // a ready rune the plan recycles is exhausted first: its [1] goes to the pool (which lasts through the phase, CR 316.1) instead
  // of being lost with the rune — never worse, since the rune leaves play anyway (rules-decisions #65). Manual plans unchanged.
  for (const r of recycleIds) if (!g.objects[r].exhausted && !exhaustIds.includes(r)) exhaustIds.push(r);
  return { plan: { exhaust: exhaustIds, recycle: recycleIds, other: adds.length ? { abilities: adds.map(a => a.key), addDomains } : undefined }, recycles: recycleIds.length, exhausts: exhaustIds.length };
}

/** Find a payment for the resource part of a cost (energy + power). Returns null if impossible. */
export function autoPay(g: GameState, p: PlayerId, cost: ResolvedCost, purpose: Purpose, opts: { exclude?: ObjId; excludeRunes?: ObjId[] } = {}): PlanResult | null {
  return autoPayPlain(g, p, cost, purpose, opts) ?? withConverter(g, p, cost, purpose, opts);
}

/** Ready converter Adds of the player (abilities with `convert`, cost [T] only): Ancient Henge. */
function converters(g: GameState, p: PlayerId, exclude?: ObjId): { key: string; obj: ObjId; ab: ActivatedAbility }[] {
  const out: { key: string; obj: ObjId; ab: ActivatedAbility }[] = [];
  for (const id of objectIds(g)) {
    const o = g.objects[id];
    if (o === undefined) continue;
    if (o.controller !== p || id === exclude || o.exhausted) continue;
    if (!(o.zone === 'base' || o.zone === 'battlefield' || o.zone === 'legendZone')) continue;
    for (const r of allAbilities(g, id)) {
      const ab = r.ability;
      if (ab.kind !== 'activated' || ab.convert !== 'energyToAny' || !ab.cost.exhaustSelf) continue;
      if ((ab.cost.energy ?? 0) > 0 || (ab.cost.power ?? []).length > 0 || (ab.cost.extra ?? []).length > 0) continue;
      const ctx = makeCtx(g, id, p);
      if (ab.condition && !ab.condition(ctx)) continue;
      out.push({ key: `${id}:${r.index}`, obj: id, ab });
    }
  }
  return out;
}

/**
 * The costs left once a converter turned n Energy into n [A]: n more Energy and n fewer power symbols. Pool [A] pays power of
 * any domain (CR 135.2.e.5.b, decision #18), so it may stand in for [A], [C] or a domain symbol: one candidate per distinct
 * choice of n symbols, in a fixed order (deterministic).
 */
function convertedCosts(cost: ResolvedCost, n: number): ResolvedCost[] {
  const out: ResolvedCost[] = [], seen = new Set<string>(), m = cost.power.length;
  const pick = (from: number, chosen: number[]) => {
    if (out.length >= 32) return;                       // power costs have a handful of symbols; a guard, not a rule
    if (chosen.length === n) {
      const power = cost.power.filter((_, i) => !chosen.includes(i));
      const key = power.map(x => (x === 'any' ? 'any' : [...x].sort().join('/'))).sort().join(',');
      if (!seen.has(key)) { seen.add(key); out.push({ ...cost, energy: cost.energy + n, power }); }
      return;
    }
    for (let i = from; i < m; i++) pick(i + 1, [...chosen, i]);
  };
  pick(0, []);
  return out;
}

/**
 * RJ#7770 (ENGINE-9; CR 429.3 Add abilities while paying, 430): when nothing else pays the cost, use one ready converter (Ancient
 * Henge): pay n Energy to it for n universal power, the least n that works. The plan records it as `other.convert` {key, n}.
 */
function withConverter(g: GameState, p: PlayerId, cost: ResolvedCost, purpose: Purpose, opts: { exclude?: ObjId; excludeRunes?: ObjId[] }): PlanResult | null {
  const na = cost.power.length;
  if (na === 0) return null;
  const cv = converters(g, p, opts.exclude);
  if (!cv.length) return null;
  for (let n = 1; n <= na; n++) {
    for (const c of convertedCosts(cost, n)) {
      const r = autoPayPlain(g, p, c, purpose, { ...opts, exclude: opts.exclude });
      if (r) return { ...r, plan: { ...r.plan, other: { ...(r.plan.other ?? {}), convert: { key: cv[0].key, n } } } };
    }
  }
  return null;
}

function autoPayPlain(g: GameState, p: PlayerId, cost: ResolvedCost, purpose: Purpose, opts: { exclude?: ObjId; excludeRunes?: ObjId[] } = {}): PlanResult | null {
  payingState = g;
  if (cost.energy === 0 && cost.power.length === 0 && g.players[p].pool.energy >= 0) {
    // PERF: nothing to pay (every [T]-only ability, the two abilities of every rune: half the canAfford calls of a legal
    // enumeration). planWith's answer for it is always this plan: no power to match, no energy needed (the pool is never
    // negative; the test above only keeps the equivalence exact), no Add source.
    // The keep score is still asked for where its answer is memoised, so the read-only scope's caches fill in the same
    // order as before (chars.ts memoInScope: a later value can depend on what an earlier read cached).
    if (inCleanScope(g)) domainKeepScore(g, p);
    return { plan: { exhaust: [], recycle: [], other: undefined }, recycles: 0, exhausts: 0 };
  }
  const ex = new Set(opts.excludeRunes ?? []);
  const base = planWith(g, p, cost, purpose, [], ex);
  if (base && base.recycles === 0) return base;
  if (cost.energy === 0 && cost.power.length === 0) return { plan: { exhaust: [], recycle: [] }, recycles: 0, exhausts: 0 };
  // AUTO-AUDIT AP-2: only sources whose resources this purpose may spend
  const adds = addSources(g, p, opts.exclude).filter(a => !a.only || restrictionOk({ kind: 'energy', amount: 1, only: a.only }, purpose));
  // B2-14: Add abilities whose costs only affect the source (Gold-like) are preferred; others are a last resort
  const weight = (a: AddSource) => (a.ab.cost.extra ?? []).reduce((s, x) => s + (x.self ? 1 : 10), 0);
  const sorted = [...adds].sort((a, b) => weight(a) - weight(b));
  // drop activated sources the plan doesn't need (AP-2: Lux / Seal of Focus exhausted for nothing)
  const prune = (used: AddSource[], r: PlanResult): PlanResult => {
    let cur = used, best = r;
    for (const a of [...used].reverse()) {
      const without = cur.filter(x => x !== a);
      const r2 = planWith(g, p, cost, purpose, without, ex);
      if (r2 && r2.recycles <= best.recycles) { cur = without; best = r2; }
    }
    return best;
  };
  if (base) {
    // AP-1: a free Add (exhaust-only, no other cost, not a unit) that replaces a recycle is strictly better — the rune stays in play
    // and the source readies next turn (e.g. Seal of Rage for [Fury] instead of recycling a Fury rune)
    const free = sorted.filter(a => weight(a) === 0 && !(a.ab.cost.extra?.length) && a.ab.cost.exhaustSelf && !isUnit(g, a.obj));
    let best = base;
    for (let k = 1; k <= Math.min(3, free.length); k++) {
      const r = planWith(g, p, cost, purpose, free.slice(0, k), ex);
      if (r && r.recycles < best.recycles) best = prune(free.slice(0, k), r);
    }
    return best;
  }
  // try add sources, cheapest (exhaust-only) first, up to 3 of them
  for (let k = 1; k <= Math.min(3, sorted.length); k++) {
    const r = planWith(g, p, cost, purpose, sorted.slice(0, k), ex);
    if (r) return prune(sorted.slice(0, k), r);
  }
  return null;
}

export function canAfford(g: GameState, p: PlayerId, cost: ResolvedCost, purpose: Purpose, opts: { exclude?: ObjId; excludeRunes?: ObjId[] } = {}): boolean {
  return autoPay(g, p, cost, purpose, opts) !== null;
}

/** Validate a manual payment plan. Returns error or null. */
export function validatePlan(g: GameState, p: PlayerId, cost: ResolvedCost, purpose: Purpose, plan: PaymentPlan, opts: { exclude?: ObjId } = {}): string | null {
  payingState = g;
  const cv = plan.other?.convert as { key: string; n: number } | undefined;
  if (cv) {
    if (!converters(g, p, opts.exclude).some(c => c.key === cv.key)) return 'converter not usable';
    if (!(cv.n > 0) || cv.n > cost.power.length) return 'bad converter amount';
    const { convert: _c, ...rest } = plan.other as Record<string, unknown>;
    let err: string | null = 'bad converter amount';
    for (const c of convertedCosts(cost, cv.n)) { err = validatePlan(g, p, c, purpose, { ...plan, other: rest }, opts); if (err === null) return null; }
    return err;
  }
  const pl = g.players[p];
  const ex = new Set(plan.exhaust), rc = new Set(plan.recycle);
  if (ex.size !== plan.exhaust.length || rc.size !== plan.recycle.length) return 'duplicate rune in plan';
  for (const r of [...ex, ...rc]) if (!pl.runesInPlay.includes(r)) return `${r} is not your rune in play`;
  for (const r of ex) if (g.objects[r].exhausted) return `${r} is already exhausted`;
  const keys = ((plan.other?.abilities as string[] | undefined) ?? []);
  if (new Set(keys).size !== keys.length) return 'duplicate add ability in plan';
  const adds = addSources(g, p, opts.exclude).filter(a => keys.includes(a.key));
  if (adds.length !== keys.length) return 'unknown add ability in plan';
  const r = planAddDomains(g, p, cost, purpose, plan, adds);
  if (typeof r === 'string') return r;
  // energy an Add makes for something else ("Use only to play spells") can't pay this cost (as planWith)
  let energy = pl.pool.energy + ex.size + adds.reduce((s, a) => s + (!a.only || restrictionOk({ kind: 'energy', amount: 1, only: a.only }, purpose) ? a.energy : 0), 0);
  for (const r of pl.poolRestricted) if (r.kind === 'energy' && restrictionOk(r, purpose)) energy += r.amount;
  if (energy < cost.energy) return 'plan does not cover the energy cost';
  return null;
}

/**
 * Match a plan's produced power to the cost (pool, Adds, recycled runes). A multi-domain [C] Add counts for any of its domains
 * (AUTO-AUDIT F-6); the domain it is matched to is returned per Add key (a domain the plan names in addDomains is kept if it fits).
 * Returns an error string if the power cost isn't covered.
 */
function planAddDomains(g: GameState, p: PlayerId, cost: ResolvedCost, purpose: Purpose, plan: PaymentPlan, adds: AddSource[]): Record<string, string> | string {
  const pl = g.players[p];
  const named = (plan.other?.addDomains as Record<string, string> | undefined) ?? {};
  const units: PowerUnit[] = [];
  for (const r of pl.poolRestricted) if (r.kind === 'power' && restrictionOk(r, purpose)) for (let i = 0; i < r.amount; i++) units.push({ domain: (r.domain ?? 'any') as Domain | 'any', src: 'x' });
  for (const [d, n] of poolEntries(pl.pool.power)) for (let i = 0; i < (n ?? 0); i++) units.push({ domain: d === 'Colorless' ? 'any' : (d as Domain), src: 'pool' });
  for (const a of adds) {
    if (a.only && !restrictionOk({ kind: 'power', amount: 1, only: a.only }, purpose)) continue;
    a.power.forEach((d, i) => {
      const doms = a.powerDoms[i];
      const fixed = doms && named[a.key] && doms.includes(named[a.key] as Domain) ? [named[a.key] as Domain] : doms;
      units.push({ domain: d, src: `add:${a.key}`, doms: fixed ?? undefined });
    });
  }
  for (const r of new Set(plan.recycle)) { const d = g.cards[g.objects[r].cardId].domains[0]; units.push({ domain: d && d !== 'Colorless' ? d : 'any', src: 'r:' + r }); }
  const m = matchPower(cost.power, units);
  if (!m) return 'plan does not cover the power cost';
  const out: Record<string, string> = { ...named };
  m.forEach((ui, ri) => { const u = units[ui]; if (u.doms && u.src.startsWith('add:')) { const rq = cost.power[ri]; out[u.src.slice(4)] = rq === 'any' ? u.doms[0] : (u.doms.find(d => rq.includes(d)) ?? u.doms[0]); } });
  return out;
}

/** AUTO-AUDIT E1: every Add source this payment may use, for the payment Decision's panel ({key, obj, label}). */
export function paymentAdds(g: GameState, p: PlayerId, purpose: Purpose, exclude?: ObjId): { key: string; obj: ObjId; label: string }[] {
  payingState = g;
  return addSources(g, p, exclude)
    .filter(a => !a.only || restrictionOk({ kind: 'energy', amount: 1, only: a.only }, purpose))
    .map(a => ({ key: a.key, obj: a.obj, label: `${cardName(g, a.obj)}: ${a.ab.label ?? a.ab.text ?? 'Add'}` }));
}

/**
 * The plan to execute for a payment (A-1 / AUTO-AUDIT E2): the auto-pay plan, or — when the player chose "choose runes when paying"
 * (`manualPay`) and the cost needs resources — a 'payment' Decision with the auto-pay plan preselected (`data.suggested`) and every
 * usable Add source listed (`data.adds`). Used by plays, activations, hiding, trigger costs and Deflect, costs paid during a
 * resolution (ctx.pay) and token Accelerate.
 */
export function choosePayment(g: GameState, p: PlayerId, cost: ResolvedCost, purpose: Purpose, auto: PlanResult, source?: ObjId, opts: { exclude?: ObjId; prompt?: string } = {}): PaymentPlan {
  if (!g.ex.manualPay?.[p] || (cost.energy === 0 && cost.power.length === 0)) return auto.plan;
  const res = { energy: cost.energy, power: cost.power };   // (Decision data must stay serializable: no extra-cost functions)
  const a = ask(g, { kind: 'payment', player: p, prompt: opts.prompt ?? `Pay ${costLabel(res)}`, source: source || undefined,
    options: [{ id: 'auto', label: 'Auto-pay' }, { id: 'manual', label: 'Choose runes' }], min: 1, max: 1,
    data: { validator: 'payment', cost: res, purpose, suggested: auto.plan, adds: paymentAdds(g, p, purpose, opts.exclude), ...(opts.exclude ? { exclude: opts.exclude } : {}) } });
  if (a.type === 'choose' && a.optionIds[0] === 'manual' && a.data) return a.data as PaymentPlan;
  return auto.plan;
}

/** Execute a plan: produce resources then spend the cost from the pool. */
export function executePayment(g: GameState, p: PlayerId, cost: ResolvedCost, purpose: Purpose, plan: PaymentPlan): void {
  payingState = g;
  const pl = g.players[p];
  const keys = ((plan.other?.abilities as string[] | undefined) ?? []);
  // a manual plan may leave out which domain a multi-domain [C] Add makes: take the one the match needs (F-6)
  const planned = addSources(g, p).filter(a => keys.includes(a.key));
  const doms0 = planned.some(a => a.powerDoms.some(x => x)) ? planAddDomains(g, p, cost, purpose, plan, planned) : {};
  const addDoms = typeof doms0 === 'string' ? ((plan.other?.addDomains as Record<string, string> | undefined) ?? {}) : doms0;
  for (const k of keys) {
    const a = addSources(g, p).find(x => x.key === k);
    if (!a) continue;
    const ctx = makeCtx(g, a.obj, p);
    const srcChars = chars(g, a.obj);
    const was = { cardId: g.objects[a.obj]?.cardId, cardType: srcChars.type };   // (the source may be killed as the cost: Gold)
    ctx.data.__srcDomains = srcChars.domains;
    const ad = addDoms[k];
    if (ad) ctx.data.__domain = ad;
    if (a.ab.cost.exhaustSelf) exhaust(g, [a.obj], p);
    for (const x of a.ab.cost.extra ?? []) x.pay(ctx);
    a.ab.effect(ctx);
    emit(g, { type: 'activated', obj: a.obj, player: p, isAdd: true, cardId: was.cardId, cardType: was.cardType, sourceType: was.cardType });
  }
  for (const r of plan.exhaust) { exhaust(g, [r], p); addResources(g, p, 1, [], undefined, r); }
  for (const r of plan.recycle) {
    const d = g.cards[g.objects[r].cardId].domains[0];
    recycle(g, [r]);
    addResources(g, p, 0, [d && d !== 'Colorless' ? d : 'any'], undefined, r);
  }
  // RJ#7770: a converter (Ancient Henge) is activated with the produced resources: exhaust it, pay n Energy, Add n [A]
  const cv = plan.other?.convert as { key: string; n: number } | undefined;
  const conv = cv ? converters(g, p).find(c => c.key === cv.key) : undefined;
  if (cv && conv) {
    const cd = g.objects[conv.obj]?.cardId;
    exhaust(g, [conv.obj], p);
    spendFromPool(g, p, { energy: cv.n, power: [] }, purpose);
    g.ex.counts[`energySpent:${p}`] = (g.ex.counts[`energySpent:${p}`] ?? 0) + cv.n;
    addResources(g, p, 0, new Array(cv.n).fill('any'), undefined, conv.obj);
    log(g, p, `${cardName(g, conv.obj)}: pay ${cv.n} Energy, add ${cv.n} [A]`);
    emit(g, { type: 'activated', obj: conv.obj, player: p, isAdd: true, cardId: cd, cardType: chars(g, conv.obj).type, sourceType: chars(g, conv.obj).type });
  }
  spendFromPool(g, p, cost, purpose);
  // B4-5: amounts spent this turn
  g.ex.counts[`energySpent:${p}`] = (g.ex.counts[`energySpent:${p}`] ?? 0) + cost.energy;
  g.ex.counts[`powerSpent:${p}`] = (g.ex.counts[`powerSpent:${p}`] ?? 0) + cost.power.length;
  if (cost.energy || cost.power.length) log(g, p, `${pl.name} pays ${costLabel(cost)}`);
}

function spendFromPool(g: GameState, p: PlayerId, cost: ResolvedCost, purpose: Purpose): void {
  const pl = g.players[p];
  // energy: restricted first
  let e = cost.energy;
  for (const r of pl.poolRestricted) {
    if (e <= 0) break;
    if (r.kind !== 'energy' || !restrictionOk(r, purpose)) continue;
    const t = Math.min(e, r.amount); r.amount -= t; e -= t;
  }
  pl.pool.energy -= e;
  if (pl.pool.energy < 0) pl.pool.energy = 0;
  // power: build units from restricted + pool, match, then consume
  const units: (PowerUnit & { ref: RestrictedResource | Domain })[] = [];
  for (const r of pl.poolRestricted) if (r.kind === 'power' && restrictionOk(r, purpose)) for (let i = 0; i < r.amount; i++) units.push({ domain: (r.domain ?? 'any') as Domain | 'any', src: 'x', ref: r });
  for (const [d, n] of poolEntries(pl.pool.power)) for (let i = 0; i < (n ?? 0); i++) units.push({ domain: d === 'Colorless' ? 'any' : (d as Domain), src: 'pool', ref: d as Domain });
  const m = matchPower(cost.power, units);
  if (m) for (const ui of m) {
    const u = units[ui];
    if (typeof u.ref === 'string') pl.pool.power[u.ref] = (pl.pool.power[u.ref] ?? 1) - 1;
    else u.ref.amount -= 1;
  }
  pl.poolRestricted = pl.poolRestricted.filter(r => r.amount > 0);
  for (const k of Object.keys(pl.pool.power) as Domain[]) if (!pl.pool.power[k]) delete pl.pool.power[k];
}

// ---------------- several non-resource costs in one payment (CR 357)
//
// Non-resource costs (exhaust, kill, return, recycle, ...) are paid one after another, and two of them can draw on the same
// objects: Sacrifice's "kill a friendly Mighty unit" and Starry-Eyed Songstress's "exhaust me and three friendly units"
// with exactly three ready units, one of them the Mighty one. Each cost can be paid on its own, so each one's canPay said
// yes; paid in the order they are listed (the kill first) the second could not be, and the listed play was undone (fuzz
// 844325e6af, seed 302000). CR 357: non-standard costs are paid in any order, and not in a way that makes a later one
// impossible unless that cannot be avoided (357.3). So:
//   - a set of two or more is payable only if it can be paid one after another in SOME order (canPayNonResource);
//   - it is paid in the listed order when that can be completed, otherwise in the first order that can (payExtras);
//     when another order leads to an outcome that one cannot, the payer chooses which cost is paid first (further down);
//   - while another cost is still owed, a choice asked carries the 'payableCost' check (game.ts): an answer from which the
//     costs can no longer be paid is not offered.
// "Can be completed" is found by doing it: the costs are paid on a throwaway copy of the state, every choice they ask
// tried in turn, within a budget (past it the answer is yes, as before this existed). Nothing here knows any card.

const TRIAL_BUDGET = 48;      // payments tried on copies, per question
const TRIAL_ANSWERS = 12;     // answers tried per choice
const TRIAL_ORDERS = 24;      // orders tried (all of them up to four costs)

/** A throwaway copy of the state to try a payment on (the replay unit is left out: nothing here replays). */
function trialCopy(g: GameState): GameState {
  const { cards, log: lg, ex, ...rest } = g;
  const { unit: _unit, hid, known, ...exRest } = ex;
  void _unit;
  const c = clone({ ...rest, ex: exRest }) as GameState;
  c.cards = cards; c.log = lg.slice();
  c.ex.unit = null;
  if (hid !== undefined) c.ex.hid = hid;
  if (known !== undefined) c.ex.known = known;
  return c;
}

/** The paying context on a copy of the state: same source, payer, choices and data (the data copied: a cost writes to it). */
function ctxOn(s: GameState, ctx: Ctx): Ctx {
  const item = ctx.item ? (s.chain.find(i => i.id === ctx.item!.id) ?? clone(ctx.item)) : undefined;
  const t = makeCtx(s, ctx.self, ctx.controller, { event: ctx.event, item, data: { ...ctx.data } });
  t.targets = ctx.targets; t.mode = ctx.mode; t.x = ctx.x; t.abilitySource = ctx.abilitySource; t.iteration = ctx.iteration; t.shownOff = ctx.shownOff;
  return t;
}

/** The answers to try for a choice a cost asks on a copy: sets of its options within min..max, smallest first. null: a
 *  kind that is not enumerated here (a rune payment, a damage split). */
export function trialAnswers(d: Decision): Action[] | null {
  if (d.kind === 'assignDamage' || d.kind === 'payment') return null;
  const ids = (d.options ?? []).map(o => o.id);
  const max = Math.min(d.max ?? 1, ids.length), min = Math.min(d.min ?? 1, max);
  const out: Action[] = [];
  const rec = (from: number, pick: string[]): void => {
    if (out.length >= TRIAL_ANSWERS) return;
    if (pick.length >= min) out.push({ type: 'choose', player: d.player, optionIds: pick });
    if (pick.length >= max) return;
    for (let i = from; i < ids.length; i++) rec(i + 1, [...pick, ids[i]]);
  };
  rec(0, []);
  return out;
}

/** Can `order` be paid one after another from `g`, for some answers to the choices the costs ask? `pre` is done to the
 *  copy first (the payment's own "exhaust me"). */
function completes(g: GameState, mk: (s: GameState) => Ctx, order: ExtraCost[], budget: { n: number }, pre?: (s: GameState) => void): boolean {
  const rec = (answers: Action[]): boolean => {
    if (--budget.n < 0) return true;
    let out: boolean | Decision;
    try {
      out = keepRun(() => {
        const s = trialCopy(g);
        beginRun(answers, 0);
        try {
          pre?.(s);
          const ctx = mk(s);
          for (const x of order) if (!x.canPay(ctx) || x.pay(ctx) === false) return false;
          return true;
        } catch (e) {
          if (e instanceof Suspend) return e.decision;
          if (e instanceof Rollback) return false;
          throw e;
        }
      });
    } catch { return true; }      // a cost that throws on the copy is not judged here: the payment itself will say
    if (typeof out === 'boolean') return out;
    const as = trialAnswers(out);
    if (!as) return true;
    for (const a of as) if (rec([...answers, a])) return true;
    return false;
  };
  return rec([]);
}

function* orders<T>(xs: T[]): Generator<T[]> {
  if (xs.length <= 1) { yield xs; return; }
  for (let i = 0; i < xs.length; i++) for (const rest of orders([...xs.slice(0, i), ...xs.slice(i + 1)])) yield [xs[i], ...rest];
}

/** An order in which all of `extras` can be paid from `g`: the listed order if it can be completed, else the first one
 *  that can; null when none can. One cost (or none) is its own order and is not tried. */
function payableOrder(g: GameState, mk: (s: GameState) => Ctx, extras: ExtraCost[], pre?: (s: GameState) => void): ExtraCost[] | null {
  if (extras.length < 2) return extras;
  const budget = { n: TRIAL_BUDGET };
  let n = 0;
  for (const o of orders(extras)) {
    if (completes(g, mk, o, budget, pre)) return o;
    if (++n >= TRIAL_ORDERS) return extras;
  }
  return null;
}

// ---------------- the order of several non-resource costs is the player's (rules-decisions #83)
//
// Jonathon, 2026-12-28: when a play has several non-resource costs that can be paid in more than one order, and the
// orders lead to different outcomes, the player chooses the order. Sacrifice's kill with the Songstress's "exhaust me and
// three friendly units" and four ready units: kill first exhausts the three that are left; exhaust first can exhaust the
// unit that is then killed, and leaves another one ready.
//   - "different outcomes" is found by doing it: each order is paid on throwaway copies of the state, every listed answer
//     of every choice the costs ask, and what is left (outcomeKey) compared;
//   - the question is asked only when a cost other than the one paid first today (payableOrder: the listed order, or the
//     first one that can be completed) leads, paid first, to an outcome that today's order cannot reach. Otherwise there
//     is no question and the costs are paid exactly as before;
//   - it is a 'chooseOrder' decision of the payer: "Choose which cost to pay first", one option per such cost, today's
//     first cost as the first option. With three or more costs it is asked again for those that are left;
//   - an order is offered only when a payment in it was completed on a copy. Past the budget the comparison is cut short:
//     an outcome of another order not seen among those walked for today's order then counts as different (the player is
//     asked; the worst case is a question between orders that lead to the same places).
// Nothing here knows any card. The comparison is made once per state and payment (ORDER_SEEN): a play is replayed from
// its start for every answer given during it, and it would otherwise be made again each time.

const ORDER_BUDGET = 300;     // payments tried on copies, per question
const ORDER_BASE_SHARE = 0.6; // of them, at most this share on today's order
const ORDER_ANSWERS = 64;     // answers tried per choice (legal.ts lists at most as many)
const ORDER_SEEN_MAX = 32;

/** For tools (tools/cost-order-census.ts): called at every payment of two or more non-resource costs with what was
 *  found. `options`: indices into `costs` of the costs offered as "pay first" ([] = no question); `fresh`: the comparison
 *  was made now (not remembered from a replay of the same play). Never set in play. */
export const costOrderProbe: { fn: ((info: { g: GameState; source: ObjId; player: PlayerId; costs: string[]; options: number[]; fresh: boolean; trials: number; whole: boolean }) => void) | null } = { fn: null };

// What a payment left behind, as a string two orders can be compared by: the whole state and the paying context's data (a
// cost writes what it paid there), keys sorted. Left out, because they record WHEN something happened and not what: the
// log and the events of the step, the timestamps (objects, modifiers, queued triggers) and the number of an event batch
// made during the payment (a batch is "the events of one moment"; which batches a queued trigger shares, and the order of
// the queue, stay in: triggers of separate events go on the chain in the order they were met, so that order is an
// outcome). Written as the difference from the state before the payment (`Before`): a payment touches a few objects, and
// a part that reads the same as before is not written out again.
const KEY_DROP = new Set(['timestamp', 'ts', 'qts', '__batch', '__batchType']);
interface Before { batch: number; fast: Map<string, string>; canon: Map<string, string>; parts: Map<string, unknown> }

function writeKey(x: unknown, out: string[], oldBatch: number, ranks: Map<number, number>): void {
  if (x === null || x === undefined || typeof x === 'function') { out.push('null'); return; }
  if (typeof x !== 'object') { out.push(JSON.stringify(x)); return; }
  if (Array.isArray(x)) { out.push('['); for (const v of x) { writeKey(v, out, oldBatch, ranks); out.push(','); } out.push(']'); return; }
  out.push('{');
  const rec = x as Record<string, unknown>;
  for (const k of Object.keys(rec).sort()) {
    const v = rec[k];
    if (v === undefined || typeof v === 'function' || KEY_DROP.has(k)) continue;
    out.push(JSON.stringify(k), ':');
    if (k === 'batch' && typeof v === 'number' && v > oldBatch) { let r = ranks.get(v); if (r === undefined) ranks.set(v, r = ranks.size); out.push('+' + r); }
    else writeKey(v, out, oldBatch, ranks);
    out.push(',');
  }
  out.push('}');
}
const canonOf = (x: unknown, oldBatch: number, ranks: Map<number, number>): string => { const out: string[] = []; writeKey(x, out, oldBatch, ranks); return out.join(''); };

/** The parts a state is compared by: every object, every other field of the state and of `ex`, and the paying data. */
function stateParts(s: GameState, data: unknown, each: (name: string, v: unknown) => void): void {
  for (const id in s.objects) each('o:' + id, s.objects[id]);
  for (const k in s) if (k !== 'objects' && k !== 'cards' && k !== 'log' && k !== 'ex' && k !== 'timestamp') each('g:' + k, s[k]);
  const ex = s.ex as unknown as Record<string, unknown>;
  for (const k in ex) if (k !== 'unit' && k !== 'hid' && k !== 'known' && k !== 'lastEvents') each('x:' + k, ex[k]);
  each('data', data);
}
function beforeOf(g: GameState, data: unknown): Before {
  const b: Before = { batch: (g.ex.memo?.__batch as number | undefined) ?? 0, fast: new Map(), canon: new Map(), parts: new Map() };
  stateParts(g, data, (name, v) => { b.fast.set(name, JSON.stringify(v) ?? 'null'); b.parts.set(name, v); });
  return b;
}
function outcomeKey(s: GameState, data: unknown, b: Before): string {
  const changed: [string, unknown][] = [];
  let seen = 0;
  stateParts(s, data, (name, v) => { const was = b.fast.get(name); if (was !== undefined) seen++; if (was !== (JSON.stringify(v) ?? 'null')) changed.push([name, v]); });
  changed.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  const out: string[] = [];
  const ranks = new Map<number, number>();
  for (const [name, v] of changed) {
    const c = canonOf(v, b.batch, ranks);
    if (b.parts.has(name)) {
      let was = b.canon.get(name);
      if (was === undefined) b.canon.set(name, was = canonOf(b.parts.get(name), b.batch, ranks));
      if (was === c) continue;          // only the "when" changed
    }
    out.push(name, '=', c, ';');
  }
  if (seen < b.fast.size) for (const name of [...b.fast.keys()].sort()) if (!hasPart(s, name)) out.push(name, ' gone;');
  return out.join('');
}
function hasPart(s: GameState, name: string): boolean {
  const k = name.slice(2);
  return name === 'data' || (name.startsWith('o:') ? k in s.objects : name.startsWith('g:') ? k in s : k in s.ex);
}

/** The answers to walk for a choice a cost asks on the copy `s`: the sets of its options within min..max that the
 *  decision's own validator accepts. `cut`: not all of them (too many, or a kind that is not enumerated here). */
function orderAnswers(s: GameState, d: Decision): { list: Action[]; cut: boolean } {
  if (d.kind === 'assignDamage' || d.kind === 'payment') return { list: [], cut: true };
  const ids = (d.options ?? []).map(o => o.id);
  const max = Math.min(d.max ?? 1, ids.length), min = Math.min(d.min ?? 1, max);
  const list: Action[] = [];
  let cut = false;
  const rec = (from: number, pick: string[]): void => {
    if (pick.length >= min) {
      if (list.length >= ORDER_ANSWERS) { cut = true; return; }
      const a: Action = { type: 'choose', player: d.player, optionIds: pick };
      let ok = false;
      try { ok = validateAnswer(s, d, a) === null; } catch { cut = true; }
      if (ok) list.push(a);
    }
    if (pick.length >= max) return;
    for (let i = from; i < ids.length && !cut; i++) rec(i + 1, [...pick, ids[i]]);
  };
  rec(0, []);
  return { list, cut };
}

/** Pay `order` from `g` on copies in every way (each listed answer of each choice asked), calling `end` with the
 *  outcome of each completed payment; `end` returns true to stop. Returns false when not every way was walked (budget,
 *  a choice cut short, a cost that throws on the copy), true otherwise (also when `end` stopped it). */
function walkOrder(g: GameState, ctx: Ctx, order: ExtraCost[], before: Before, budget: { n: number }, end: (key: string) => boolean): boolean {
  let whole = true, stop = false;
  const rec = (answers: Action[]): void => {
    if (--budget.n < 0) { whole = false; stop = true; return; }
    let out: string | false | { d: Decision; s: GameState };
    try {
      out = keepRun(() => {
        const s = trialCopy(g);
        beginRun(answers, 0);
        try {
          const t = ctxOn(s, ctx);
          for (const x of order) if (!x.canPay(t) || x.pay(t) === false) return false;
          return outcomeKey(s, t.data, before);
        } catch (e) {
          if (e instanceof Suspend) return { d: e.decision, s };
          if (e instanceof Rollback) return false;
          throw e;
        }
      });
    } catch { whole = false; return; }
    if (out === false) return;
    if (typeof out === 'string') { if (end(out)) stop = true; return; }
    const as = orderAnswers(out.s, out.d);
    if (as.cut) whole = false;
    for (const a of as.list) { rec([...answers, a]); if (stop) return; }
  };
  rec([]);
  return whole;
}

const without = <T>(xs: T[], i: number): T[] => [...xs.slice(0, i), ...xs.slice(i + 1)];

/** The costs of `left` (two or more, in today's order: left[0] is paid first when nobody is asked) to offer as "pay
 *  first", as indices into `left`: 0, then every other cost that, paid first, leads to an outcome paying left[0] first
 *  cannot reach. [] when there is no such cost: no question. Today's order gets at most ORDER_BASE_SHARE of the budget,
 *  so that the others are always tried. */
function firstCostOptions(g: GameState, ctx: Ctx, left: ExtraCost[], before: Before): { options: number[]; trials: number; whole: boolean } {
  const first = { n: Math.floor(ORDER_BUDGET * ORDER_BASE_SHARE) };
  const base = new Set<string>();
  let whole = true;
  for (const rest of orders(without(left, 0))) whole = walkOrder(g, ctx, [left[0], ...rest], before, first, k => { base.add(k); return false; }) && whole;
  const budget = { n: ORDER_BUDGET - (Math.floor(ORDER_BUDGET * ORDER_BASE_SHARE) - Math.max(first.n, 0)) };
  const options = [0];
  if (base.size) for (let i = 1; i < left.length && budget.n > 0; i++) {
    let novel = false;
    for (const rest of orders(without(left, i))) {
      whole = walkOrder(g, ctx, [left[i], ...rest], before, budget, k => (novel = !base.has(k))) && whole;
      if (novel) break;
    }
    if (novel) options.push(i);
  }
  return { options: options.length > 1 ? options : [], trials: ORDER_BUDGET - Math.max(budget.n, 0), whole };
}

/** firstCostOptions, remembered by the exact state and payment it was asked for (a pure function of them). */
const ORDER_SEEN = new Map<string, number[]>();
function firstCostChoice(g: GameState, ctx: Ctx, left: ExtraCost[]): number[] {
  const before = beforeOf(g, ctx.data);
  const key = [...before.fast.values()].join('\n') + '\n' + JSON.stringify([g.timestamp, ctx.self, ctx.controller, ctx.item?.id, ctx.targets, ctx.mode, ctx.x, ctx.abilitySource, ctx.iteration, ctx.shownOff, ctx.event, left.map(x => x.label)]);
  let options = ORDER_SEEN.get(key);
  const fresh = options === undefined;
  let trials = 0, whole = true;
  if (options === undefined) {
    ({ options, trials, whole } = firstCostOptions(g, ctx, left, before));
    if (ORDER_SEEN.size >= ORDER_SEEN_MAX) ORDER_SEEN.delete(ORDER_SEEN.keys().next().value!);
    ORDER_SEEN.set(key, options);
  }
  costOrderProbe.fn?.({ g, source: ctx.self, player: ctx.controller, costs: left.map(x => x.label), options, fresh, trials, whole });
  return options;
}

/** Pay the non-resource costs `extras` with the paying context `ctx` (see above). Returns the cost that could not be
 *  paid, or null when all were. Two or more costs whose order changes the outcome: the payer chooses which is paid
 *  first (rules-decisions #83). */
export function payExtras(g: GameState, ctx: Ctx, extras: ExtraCost[]): ExtraCost | null {
  const found = payableOrder(g, s => ctxOn(s, ctx), extras);
  let order = found ?? extras;
  for (let i = 0; i < order.length; i++) {
    let chosen = false;
    if (found && order.length - i >= 2) {
      const left = order.slice(i);
      const options = firstCostChoice(g, ctx, left);
      if (options.length > 1) {
        const id = chooseOne(g, ctx.controller, 'chooseOrder', 'Choose which cost to pay first',
          options.map(k => ({ id: String(k), label: left[k].label })), ctx.self && g.objects[ctx.self] ? { source: ctx.self } : {});
        const k = options.includes(Number(id)) ? Number(id) : 0;
        if (k > 0) { order = [...order.slice(0, i), left[k], ...without(left, k)]; chosen = true; }
      }
    }
    const x = order[i];
    const paid = i < order.length - 1 ? withPayableCheck(() => x.pay(ctx)) : x.pay(ctx);
    if (paid === false) return x;
    // the costs left after a chosen one: in their own order when that can be completed from here, as at the start
    if (chosen && order.length - i - 1 >= 2) { const rest = order.slice(i + 1); order = [...order.slice(0, i + 1), ...(payableOrder(g, s => ctxOn(s, ctx), rest) ?? rest)]; }
  }
  return null;
}

/** Non-resource parts of a cost: exhaust self + extra costs. Two or more extra costs must also be payable together. */
export function canPayNonResource(g: GameState, p: PlayerId, src: ObjId, cost: ResolvedCost): boolean {
  if (cost.exhaustSelf) { const o = g.objects[src]; if (!o || o.exhausted) return false; }
  const ctx = makeCtx(g, src, p);
  const extra = cost.extra ?? [];
  if (!extra.every(x => x.canPay(ctx))) return false;
  if (extra.length < 2) return true;
  return payableOrder(g, s => makeCtx(s, src, p), extra, cost.exhaustSelf ? s => { exhaust(s, [src], p); } : undefined) !== null;
}

/** `data` (SF-5): the paying item's data, so a cost can pass what it paid to the effect (pay.killFriendly's killedForCost*) */
export function payNonResource(g: GameState, p: PlayerId, src: ObjId, cost: ResolvedCost, data?: Record<string, unknown>): boolean {
  if (cost.exhaustSelf) { if (g.objects[src]?.exhausted) return false; exhaust(g, [src], p); }
  const ctx = makeCtx(g, src, p, data ? { data } : {});
  return payExtras(g, ctx, cost.extra ?? []) === null;
}

export function addCosts(a: ResolvedCost, b: ResolvedCost): ResolvedCost {
  return { energy: a.energy + b.energy, power: [...a.power, ...b.power], exhaustSelf: a.exhaustSelf || b.exhaustSelf, extra: [...(a.extra ?? []), ...(b.extra ?? [])] };
}
export { onBoard };

/** Payment purpose for an activated ability, by the type of its source (B8-7). */
export function abilityPurpose(g: GameState, src: ObjId): Purpose {
  const o = g.objects[src];
  if (!o) return 'ability';
  if (o.zone === 'legendZone') return 'legendAbility';
  const t = chars(g, src).type;
  return t === 'Unit' ? 'unitAbility' : t === 'Gear' ? 'gearAbility' : 'ability';
}
