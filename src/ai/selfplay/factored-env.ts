// SELFPLAY: SearchEnv over the factored action layer (src/ai/env/factored.ts). Default action source for self-play.
//
// Every sub-choice is one tree level / one recorded decision: "add this unit to the move", "2 damage to X", "pay with
// these runes", or a pass-through engine action. The state carries the sub-choice in progress plus the option ids
// picked so far in this decision, so a determinisation can replay the same partial decision on the resampled state.
// Engine actions built by the layer are applied with the rollback check (an action the engine undoes is illegal).
import type { Action, GameState, PlayerId } from '../../engine/types.ts';
import { applyAction } from '../../engine/index.ts';
import { factor, isAction, type FactorOptions, type FNode, type SubChoice as FSubChoice } from '../env/factored.ts';
import { determinize, type DeterminizeOptions } from '../determinize.ts';
import { encodeSubChoices, type EncodedActions, type Observation } from '../encode/index.ts';
import { RollbackError, sliceEncoded, type Choices, type SearchEnv } from './env.ts';
import { dedupFilter, equipGuardFilter, freeAcceptIndex, idleAddFilter } from './env-filters.ts';

/** `sim` (PERF 2026-12): a state inside a search simulation: a dealt world (determinize) or anything stepped from one.
 *  No player is ever shown such a state, so its steps leave out the engine's view-alias checkpoint (applyAction
 *  noViewRecord). States of the real game (root) never have it. */
export interface FState { g: GameState; node: FNode | null; path: string[]; sim?: boolean }

/** Self-play move filters (docs/ai/selfplay-action-filters.md): moves SearchAI / the rules bot never consider. */
export interface EnvFilters {
  /** hide the bare rune abilities (950 exhaust: Add [1], 951 recycle: Add [C]); payments already tap/recycle runes */
  hideRuneActions?: boolean;
  /** pass automatically in a chain-response window whose top item is the actor's own (SearchAI does the same) */
  autoPassOwnChain?: boolean;
  /** let search agents choose "auto-pay" or "pay using an Add source" (Mordekaiser's legend) when that recycles
   *  fewer runes: their seats get GameSetup.manualPay (playGame) and payment decisions offer auto + addSavingPlans
   *  (factored.ts), a forced auto otherwise. Engine bots' seats still auto-pay. */
  legendPayment?: boolean;
  /** answer "yes" to whitelisted free "you may" prompts (env-filters.ts FREE_OPTIONALS: Gloomist's draw) */
  autoAcceptFree?: boolean;
  /** hide standalone Add activations (Iron Revenant, Gold, Seals) while nothing offered could spend what they add */
  hideIdleAdds?: boolean;
  /** one option per group of options that are identical from the actor's view (copies in hand, identical units) */
  dedupOptions?: boolean;
  /** hide paid Equips that recycle a rune while the rune deck holds 2+: onto an exhausted unit in base, or (Weaponmaster
   *  legend: Azir) a second one in the same turn (env-filters.ts equipGuardFilter) */
  equipGuard?: boolean;
}

// applyAction options by (the action was validated against this state, the state is inside a simulation)
const APPLY_OPTS = [undefined, { validated: true }, { noViewRecord: true }, { validated: true, noViewRecord: true }] as const;

export const isRuneAction = (a: Action | undefined): boolean => !!a && a.type === 'activate' && (a.abilityIndex === 950 || a.abilityIndex === 951);

interface FChoices extends Choices { node: FNode; map: number[] }

function emptyEncoded(): EncodedActions {
  return { n: 0, feats: new Float32Array(0), ptrIdx: new Int32Array(0), ptrRole: new Int32Array(0), ptrVal: new Float32Array(0) };
}

/** Encode a factored sub-choice (the encoder handles pass-through engine actions with full action rows). */
export function encodeFactored(g: GameState, actor: PlayerId, c: FSubChoice, obs: Observation): EncodedActions {
  return encodeSubChoices(g, actor, c, obs);
}

export class FactoredEnv implements SearchEnv<FState> {
  readonly kind = 'factored';
  /** env.legendPayment: playGame gives search agents' seats GameSetup.manualPay (SearchEnv.payChoice) */
  readonly payChoice: boolean;
  constructor(private opts: FactorOptions = {}, private filters: EnvFilters = {}) {
    this.payChoice = !!filters.legendPayment;
    if (this.payChoice) this.opts = { ...opts, payment: 'addSaving' };
  }
  root(g: GameState): FState { return { g, node: null, path: [], sim: false }; }
  game(s: FState) { return s.g; }
  private nodeOf(s: FState): FNode | null { return s.node ?? (s.node = factor(s.g, this.opts)); }
  actor(s: FState): PlayerId | null {
    if (s.g.winner !== null || !s.g.pending) return null;
    return this.nodeOf(s)?.choice.player ?? s.g.pending.player;
  }
  choices(s: FState, actor: PlayerId, opts: { forceEndTurn?: boolean } = {}): FChoices {
    const node = this.nodeOf(s);
    if (!node) return { n: 0, keys: [], node: null as unknown as FNode, map: [], encode: () => emptyEncoded() };
    const c = node.choice;
    let map = c.options.map((_, i) => i);
    if (opts.forceEndTurn) { const e = map.filter(i => c.options[i].action?.type === 'endTurn'); if (e.length) map = e; }
    if (this.filters.autoPassOwnChain && !s.path.length && s.g.pending?.kind === 'chainResponse' && s.g.chain.length
      && s.g.chain[s.g.chain.length - 1].controller === actor) {
      const k = map.filter(i => c.options[i].action?.type === 'pass'); if (k.length) map = k;
    }
    if (this.filters.hideRuneActions) { const k = map.filter(i => !isRuneAction(c.options[i].action)); if (k.length) map = k; }
    if (this.filters.autoAcceptFree && !s.path.length) { const y = freeAcceptIndex(s.g, actor, c); if (y >= 0 && map.includes(y)) map = [y]; }
    if (this.filters.hideIdleAdds && !s.path.length) { const k = idleAddFilter(s.g, actor, c, map); if (k.length) map = k; }
    if (this.filters.equipGuard && !s.path.length) { const k = equipGuardFilter(s.g, actor, c, map); if (k.length) map = k; }
    if (this.filters.dedupOptions) { const k = dedupFilter(s.g, actor, c, map); if (k.length) map = k; }
    const keys = map.map(i => { const o = c.options[i]; return o.action ? JSON.stringify(o.action) : `${c.kind}:${c.step}:${o.id}`; });
    const actions = map.every(i => c.options[i].action) ? map.map(i => c.options[i].action!) : undefined;
    const full = map.length === c.options.length;
    return {
      n: map.length, keys, actions, node, map,
      encode: (obs) => { const e = encodeFactored(s.g, actor, c, obs); return full ? e : sliceEncoded(e, map); },
    };
  }
  step(s: FState, i: number, ch: Choices): FState {
    const fc = ch as FChoices;
    const oi = fc.map[i];
    const id = fc.node.choice.options[oi].id;
    const r = fc.node.pick(oi);
    // (PERF 2026-12: pick() has just validated the action it built against this state (factored.ts finish), so the
    // engine is told not to validate it again; only when the options really are this state's own)
    if (isAction(r)) return this.applyAction(s, r, ch.keys[i], fc.node === s.node);
    return { g: s.g, node: r, path: [...s.path, id], sim: s.sim === true };
  }
  restrict(ch: Choices, keep: number[]): Choices {
    const fc = ch as FChoices;
    return { ...fc, n: keep.length, keys: keep.map(i => fc.keys[i]), actions: fc.actions ? keep.map(i => fc.actions![i]) : undefined,
      map: keep.map(i => fc.map[i]), encode: (obs) => sliceEncoded(fc.encode(obs), keep) } as FChoices;
  }
  /** apply a whole engine action (bots, or the end of a factored decision) */
  applyAction(s: FState, a: Action, key = JSON.stringify(a), validated = false): FState {
    const sim = s.sim === true;
    const r = applyAction(s.g, a, APPLY_OPTS[(validated ? 1 : 0) + (sim ? 2 : 0)]);
    if (r.events[0]?.type === 'rollback') throw new RollbackError(key, String(r.events[0].reason ?? ''));
    return { g: r.state, node: null, path: [], sim };
  }
  determinize(s: FState, p: PlayerId, rng: () => number, opts?: DeterminizeOptions): FState {
    const g = determinize(s.g, p, rng, opts);
    let node = factor(g, this.opts);
    for (const id of s.path) {
      if (!node) throw new Error('factored replay: decision vanished');
      const k = node.choice.options.findIndex(o => o.id === id);
      if (k < 0) throw new Error(`factored replay: option ${id} missing after determinisation`);
      const r = node.pick(k);
      if (isAction(r)) throw new Error('factored replay: decision finished early');
      node = r;
    }
    // (PERF 2026-12: a dealt world and everything stepped from it is never shown to a player: sim)
    return { g, node, path: s.path.slice(), sim: true };
  }
}

export function makeFactoredSearchEnv(opts: FactorOptions = {}, filters: EnvFilters = {}): FactoredEnv { return new FactoredEnv(opts, filters); }
