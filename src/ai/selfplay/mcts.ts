// SELFPLAY: determinised information-set MCTS guided by the network.
//
// One search = one decision of `actor` in the real state. Each simulation:
//   1. determinises the real state from the actor's point of view (resample opponent hand/deck/facedown cards from
//      the known decklist, own deck order, RNG — src/ai/determinize.ts);
//   2. walks the shared tree, whose nodes are keyed by the sequence of non-forced choices from the root (single-
//      observer information-set MCTS: one tree aggregated over all determinisations; at each node only the options
//      legal in this determinisation compete, so it handles the hidden information without peeking);
//   3. forced moves (one option) are auto-advanced and never become tree levels;
//   4. a new node is expanded with one network evaluation (priors + value of the player to act), or the game result;
//   5. the value is backed up from each acting player's perspective (two-player zero sum: v for one is -v for the other).
//
// Root selection:
//   gumbel (default): Gumbel AlphaZero (Danihelka et al., "Policy improvement by planning with Gumbel", 2022):
//     Gumbel-top-k candidates + sequential halving over the simulation budget, choice = argmax g + logit + σ(q̂),
//     training target = softmax(logits + σ(completed Q)). Works well at 16–64 simulations.
//   puct: classic AlphaZero: Dirichlet noise at the root, target = visit distribution, temperature sampling.
// Below the root both use PUCT with the network priors.
//
// search.edgeKeys (edge-keys.ts): 'object' (default) keys the tree below the root by the env's option keys (engine object
// ids) with one child node per edge. 'card' keys hidden or new objects by card, gives each decision behind an edge its
// own node (edge.children by decision signature), and prices options a visited node has not seen with one network
// evaluation (that evaluation ends the simulation, like an expansion; search.edgePriorFill false turns this part off, and
// unpriced options then get the flat default prior as in 'object'). The root is the same in both modes.
//
// search.obsKeys (obs-keys.ts, simulateObs; takes precedence over edgeKeys): nodes below the root are information states of
// the root actor (what it saw on the way: looked-at, revealed, drawn, played cards), so a decision after a look can
// depend on what was seen. A twin tree keyed without the observations sets the depth and pools statistics, so a branch
// that shows many different cards is not searched shallower than one that shows none.
//
// search.sameWorlds (default off; Gumbel root): within a halving phase, simulation k of every candidate starts from the
// same determinisation, so candidates are compared on the same deals. Below the root nothing changes.
// search.qShrink κ (default 0 = off; Gumbel root): an option's Q counts as N real visits plus κ visits at the root's mixed
// value: q' = (N·q + κ·v_mix) / (N + κ), in the halving, the final choice and the training target. A candidate seen once
// is one network evaluation in one dealt world; without this its Q moves its logit as much as a Q from many visits.
// search.spendBudget (default off; Gumbel root): the last halving phase gets every simulation the earlier phases'
// rounding left over (today 8 of 96 with 16 options are never run).
//
// search.hidDeal λ > 0 (default 0 = off; hid-deal.ts, determinize.ts opts.hid): the root evaluation also asks for the
// hidden-card head's logits on the root observation (once per search, never per simulation), and every determinisation
// of this search deals the opponent's hidden hand / facedown cards weighted by them, blended with plain odds. A server or
// model without the head returns none, and the search deals uniformly as before.
import type { GameState, PlayerId } from '../../engine/types.ts';
import { makeRng } from '../../engine/rng.ts';
import { encodeObservation, type EncodedActions, type Observation } from '../encode/index.ts';
import { RollbackError, type Choices, type SearchEnv } from './env.ts';
import type { Evaluator } from './evaluator.ts';
import { InferenceError } from './client.ts';
import { timeoutValues, type CapsConfig, type SearchConfig } from './config.ts';
import { CardKeyer, SearchProbe } from './edge-keys.ts';
import type { DeterminizeOptions } from '../determinize.ts';
import { ObsKeyer } from './obs-keys.ts';
import { hidDealFromObs } from './hid-deal.ts';

export interface SearchOpts {
  sims: number;
  /** self-play exploration (Gumbel noise / Dirichlet noise + temperature). Off for eval and analysis. */
  noise: boolean;
  rng: () => number;
  /** model slot on the inference server (0 latest, 1 best) */
  slot?: number;
  /** how many decisions this actor has made so far (PUCT temperature schedule) */
  moveNumber?: number;
}

export interface SearchResult {
  choice: number;                // index into the root choices
  policy: Float32Array;          // training target over root choices
  value: number;                 // search value for the actor, [-1, 1]
  rootValue: number;             // raw network value of the root
  logits: Float32Array;          // raw network logits of the root options
  visits: Int32Array;            // per root option
  q: Float32Array;               // per root option, actor's perspective (NaN = unvisited)
  sims: number;                  // simulations that completed
  evals: number;                 // network evaluations used
  obs: Observation;              // root observation (what gets recorded as the training input)
  acts: EncodedActions;          // root option encodings
}

class Edge {
  N = 0; W = 0; child: Node | null = null;
  /** edgeKeys 'card': one child per decision signature */
  children: Map<string, Node> | null = null;
  constructor(public prior: number) {}
}
class Node {
  expanded = false;
  edges = new Map<string, Edge>();
  /** options that rolled back in some determinisation: masked out of this node */
  banned = new Set<string>();
  /** network value of this node for each player, from its expansion */
  v: number[] = [0, 0, 0, 0];
  /** obsKeys: children by (root actor's view of the edge, what it saw, next decision) (obs-keys.ts) */
  kids: Map<string, Node> | null = null;
  N = 0;
  defaultPrior = 0;
  expand(keys: string[], priors: Float32Array, actor: PlayerId, value: number) {
    this.expanded = true;
    keys.forEach((k, i) => this.edges.set(k, new Edge(priors[i])));
    this.defaultPrior = 1 / Math.max(1, keys.length);
    this.v = valuesFor(actor, value);
  }
  /** expand with keys that may repeat (edgeKeys 'card': copies of a card are one option): priors of a key are summed */
  expandMerged(keys: string[], priors: Float32Array, actor: PlayerId, value: number) {
    this.expanded = true;
    keys.forEach((k, i) => { const e = this.edges.get(k); if (e) e.prior += priors[i]; else this.edges.set(k, new Edge(priors[i])); });
    this.defaultPrior = 1 / Math.max(1, this.edges.size);
    this.v = valuesFor(actor, value);
  }
}

function valuesFor(actor: PlayerId, v: number): number[] { const out = [-v, -v, -v, -v]; out[actor] = v; return out; }

export function softmax(x: ArrayLike<number>): Float32Array {
  let m = -Infinity; for (let i = 0; i < x.length; i++) if (x[i] > m) m = x[i];
  const out = new Float32Array(x.length); let s = 0;
  for (let i = 0; i < x.length; i++) { out[i] = Math.exp(x[i] - m); s += out[i]; }
  for (let i = 0; i < x.length; i++) out[i] /= s;
  return out;
}

function gumbel(r: () => number): number { const u = Math.min(1 - 1e-12, Math.max(1e-12, r())); return -Math.log(-Math.log(u)); }
function gammaSample(alpha: number, r: () => number): number {
  if (alpha < 1) return gammaSample(alpha + 1, r) * Math.pow(Math.max(1e-12, r()), 1 / alpha);
  const d = alpha - 1 / 3, c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number, v: number;
    do { const u1 = Math.max(1e-12, r()), u2 = r(); x = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2); v = 1 + c * x; } while (v <= 0);
    v = v * v * v; const u = r();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}
function dirichlet(n: number, alpha: number, r: () => number): Float32Array {
  const out = new Float32Array(n); let s = 0;
  for (let i = 0; i < n; i++) { out[i] = gammaSample(alpha, r); s += out[i]; }
  for (let i = 0; i < n; i++) out[i] /= s || 1;
  return out;
}

export class Mcts<S> {
  evals = 0;
  /** optional instrumentation of mixed edges / nodes below the root (edge-keys.ts); never changes the search */
  probe: SearchProbe | null = null;
  /** search.knownCards: determinisations keep the cards the root actor knows (src/ai/determinize.ts) */
  private readonly det: DeterminizeOptions;
  /** search.hidDeal: searches that asked for the hidden-card head / got its predictions and dealt weighted */
  hidAsked = 0; hidDealt = 0;
  constructor(private env: SearchEnv<S>, private ev: Evaluator, private cfg: SearchConfig, private caps: CapsConfig) {
    this.det = cfg.knownCards ? { known: true } : {};
  }

  /** Game result for each player if the state is terminal (win/loss, or a cap draw), else null. */
  terminal(g: GameState): number[] | null {
    if (g.winner !== null) { const out = [-1, -1, -1, -1]; out[g.winner] = 1; return out; }
    if (g.turn > this.caps.maxTurns || g.actionCount >= this.caps.maxActions) return timeoutValues(g.players.map(p => p.points), g.victoryScore, this.caps.timeoutShaping);
    return null;
  }

  private async evaluate(s: S, actor: PlayerId, ch: Choices, slot: number, hid = false) {
    const obs = encodeObservation(this.env.game(s), actor);
    const acts = ch.encode(obs);
    this.evals++;
    const r = hid ? await this.ev.evaluate({ obs, acts }, slot, { hid: true }) : await this.ev.evaluate({ obs, acts }, slot);
    return { value: Math.max(-1, Math.min(1, r.value)), logits: r.logits, obs, acts, hid: r.hid };
  }

  /** Advance forced moves. Returns the state, its actor and choices, or terminal values. */
  private settle(s: S): { s: S; actor?: PlayerId; ch?: Choices; values?: number[] } {
    for (let k = 0; ; k++) {
      const t = this.terminal(this.env.game(s));
      if (t) return { s, values: t };
      const actor = this.env.actor(s);
      if (actor === null) return { s, values: [0, 0, 0, 0] };
      const ch = this.env.choices(s, actor);
      if (ch.n === 0) return { s, values: [0, 0, 0, 0] };
      if (ch.n > 1 || k >= this.cfg.forcedStepCap) return { s, actor, ch };
      s = this.env.step(s, 0, ch);   // a rollback here propagates: the simulation is dropped
    }
  }

  /** settle() that also records what the root actor sees at every state it passes (obsKeys) */
  private settleObs(s: S, ok: ObsKeyer, acc: Set<string>, ids?: Set<string>): { s: S; actor?: PlayerId; ch?: Choices; values?: number[]; hidRoot?: Set<string> } {
    for (let k = 0; ; k++) {
      const g = this.env.game(s);
      const hidRoot = ok.hidden(g, ok.rootActor);
      ok.observe(g, hidRoot, acc, ids);
      const t = this.terminal(g);
      if (t) return { s, values: t };
      const actor = this.env.actor(s);
      if (actor === null) return { s, values: [0, 0, 0, 0] };
      const ch = this.env.choices(s, actor);
      if (ch.n === 0) return { s, values: [0, 0, 0, 0] };
      if (ch.n > 1 || k >= this.cfg.forcedStepCap) return { s, actor, ch, hidRoot };
      s = this.env.step(s, 0, ch);
    }
  }

  private selectKey(node: Node, keys: string[], actor: PlayerId): string {
    let sumN = 0;
    for (const k of keys) sumN += node.edges.get(k)?.N ?? 0;
    const sq = Math.sqrt(Math.max(1, sumN));
    const fpu = node.v[actor] - 0.2;
    let best = keys[0], bestScore = -Infinity;
    for (const k of keys) {
      if (node.banned.has(k)) continue;
      const e = node.edges.get(k);
      const n = e?.N ?? 0, p = e?.prior ?? node.defaultPrior;
      const q = n ? e!.W / n : fpu;
      const sc = q + this.cfg.cPuct * p * sq / (1 + n);
      if (sc > bestScore) { bestScore = sc; best = k; }
    }
    return best;
  }

  /** One simulation from the real root state. `rootKey` forces the first move (Gumbel). Returns false if wasted. */
  private async simulate(root: Node, real: S, rootActor: PlayerId, rootKey: string | null, r: () => number, slot: number, keyer: CardKeyer | ObsKeyer | null = null, det: DeterminizeOptions = this.det): Promise<boolean> {
    if (keyer instanceof ObsKeyer) return this.simulateObs(root, real, rootActor, rootKey, r, slot, keyer, det);
    if (keyer) return this.simulateCard(root, real, rootActor, rootKey, r, slot, keyer, det);
    const pr = this.probe; pr?.begin();
    let s: S;
    try { s = this.env.determinize(real, rootActor, r, det); } catch { return false; }
    let node = root;
    const path: { node: Node; edge: Edge; actor: PlayerId }[] = [];
    let values: number[] | null = null;
    let endKind = 'expand';
    try {
      for (let depth = 0; ; depth++) {
        const st = this.settle(s);
        s = st.s;
        if (st.values) { values = st.values; endKind = 'terminal'; break; }
        const actor = st.actor!, ch = st.ch!;
        if (!node.expanded) {
          const e = await this.evaluate(s, actor, ch, slot);
          node.expand(ch.keys, softmax(e.logits), actor, e.value);
          if (pr && depth > 0) pr.nodeExpanded(node, this.env.game(s), actor, ch);
          values = node.v;
          break;
        }
        if (pr && depth > 0) pr.nodeVisit(node, this.env.game(s), actor, ch);
        let key: string;
        if (depth === 0 && rootKey !== null) { if (!ch.keys.includes(rootKey)) return false; key = rootKey; }
        else key = this.selectKey(node, ch.keys, actor);
        let edge = node.edges.get(key);
        if (!edge) { edge = new Edge(node.defaultPrior); node.edges.set(key, edge); pr?.flat.add(edge); }
        const edgeRef = edge;
        if (node.banned.has(key)) return false;
        if (pr && depth > 0) pr.selection(edge, this.env.game(s), key);
        try { s = this.env.step(s, ch.keys.indexOf(key), ch); }
        catch (e) { if (e instanceof RollbackError) { node.banned.add(key); node.edges.delete(key); return false; } throw e; }
        path.push({ node, edge, actor });
        node = edgeRef.child ??= new Node();
      }
    } catch (e) {
      if (e instanceof InferenceError) throw e;   // the network failed: not a property of this determinisation
      return false;   // an engine error inside a determinisation: drop this simulation
    }
    for (const { node: n, edge, actor } of path) { edge.N++; edge.W += values![actor]; n.N++; }
    pr?.end(path.length, rootKey ?? path[0]?.edge, endKind, values![rootActor]);
    return true;
  }

  /** One simulation with edgeKeys 'card' (edge-keys.ts). Same contract as simulate(). */
  private async simulateCard(root: Node, real: S, rootActor: PlayerId, rootKey: string | null, r: () => number, slot: number, keyer: CardKeyer, det: DeterminizeOptions = this.det): Promise<boolean> {
    const pr = this.probe; pr?.begin();
    let s: S;
    try { s = this.env.determinize(real, rootActor, r, det); } catch { return false; }
    let node = root;
    let inEdge: Edge | null = null;
    const path: { node: Node; edge: Edge; actor: PlayerId }[] = [];
    let values: number[] | null = null;
    let endKind = 'expand';
    try {
      for (let depth = 0; ; depth++) {
        const st = this.settle(s);
        s = st.s;
        if (st.values) { values = st.values; endKind = 'terminal'; break; }
        const actor = st.actor!, ch = st.ch!;
        const g = this.env.game(s);
        // the root keeps the env's keys; below it, card keys and one node per decision behind the edge
        let keys = ch.keys, uniq = ch.keys, first: Map<string, number> | null = null;
        if (depth > 0) {
          ({ keys, uniq, first } = keyer.keys(g, ch));
          const sig = keyer.sig(g, actor, ch);
          const kids = (inEdge!.children ??= new Map());
          let child = kids.get(sig);
          if (!child) kids.set(sig, child = new Node());
          node = child;
        }
        if (!node.expanded) {
          const e = await this.evaluate(s, actor, ch, slot);
          node.expandMerged(keys, softmax(e.logits), actor, e.value);
          if (pr && depth > 0) pr.nodeExpanded(node, g, actor, ch);
          values = node.v;
          break;
        }
        if (pr && depth > 0) pr.nodeVisit(node, g, actor, ch);
        if (depth > 0 && this.cfg.edgePriorFill !== false) {
          // options this node has never priced (another world's hand, another legal set): one evaluation here gives them
          // the network's priors and its value ends the simulation, so PUCT never meets a flat-prior option below the root
          let missing = false;
          for (const k of uniq) if (!node.edges.has(k) && !node.banned.has(k)) { missing = true; break; }
          if (missing) {
            const e = await this.evaluate(s, actor, ch, slot);
            const pri = softmax(e.logits), add = new Map<string, number>();
            keys.forEach((k, i) => { if (!node.edges.has(k) && !node.banned.has(k)) add.set(k, (add.get(k) ?? 0) + pri[i]); });
            for (const [k, p] of add) node.edges.set(k, new Edge(p));
            if (pr) pr.newOptionEvals++;
            values = valuesFor(actor, e.value);
            endKind = 'fill';
            break;
          }
        }
        let key: string;
        if (depth === 0 && rootKey !== null) { if (!ch.keys.includes(rootKey)) return false; key = rootKey; }
        else key = this.selectKey(node, uniq, actor);
        let edge = node.edges.get(key);
        if (!edge) { edge = new Edge(node.defaultPrior); node.edges.set(key, edge); pr?.flat.add(edge); }
        if (node.banned.has(key)) return false;
        const idx = first ? first.get(key)! : ch.keys.indexOf(key);
        if (pr && depth > 0) pr.selection(edge, g, ch.keys[idx]);
        try { s = this.env.step(s, idx, ch); }
        catch (e) { if (e instanceof RollbackError) { node.banned.add(key); node.edges.delete(key); return false; } throw e; }
        path.push({ node, edge, actor });
        inEdge = edge;
      }
    } catch (e) {
      if (e instanceof InferenceError) throw e;
      return false;
    }
    for (const { node: n, edge, actor } of path) { edge.N++; edge.W += values![actor]; n.N++; }
    pr?.end(path.length, rootKey ?? path[0]?.edge, endKind, values![rootActor]);
    return true;
  }

  /** obsKeys selection at information-state node `o` whose shared twin is `t`: PUCT with o's priors and visit counts, and
   *  each option's value shrunk towards the twin's (κ virtual visits at the twin's mean): Q = (W_o + κ Q_t) / (N_o + κ). */
  private selectKeyObs(o: Node, t: Node, keys: string[], actor: PlayerId, kappa: number): string {
    let sumN = 0;
    for (const k of keys) sumN += o.edges.get(k)?.N ?? 0;
    const sq = Math.sqrt(Math.max(1, sumN));
    const fpu = o.v[actor] - 0.2;
    let best = keys[0], bestScore = -Infinity;
    for (const k of keys) {
      if (o.banned.has(k) || t.banned.has(k)) continue;
      const e = o.edges.get(k), et = t.edges.get(k);
      const n = e?.N ?? 0, p = e?.prior ?? et?.prior ?? o.defaultPrior;
      const nt = et?.N ?? 0;
      let q: number;
      if (nt > 0 && kappa > 0) q = ((e?.W ?? 0) + kappa * et!.W / nt) / (n + kappa);
      else q = n ? e!.W / n : fpu;
      const sc = q + this.cfg.cPuct * p * sq / (1 + n);
      if (sc > bestScore) { bestScore = sc; best = k; }
    }
    return best;
  }

  /** One simulation with obsKeys (obs-keys.ts). Same contract as simulate().
   *  Two trees share each simulation. The twin tree t is keyed by the root actor's view of each choice only (never by a
   *  card the root actor cannot see) and pools every world: it decides how deep a simulation goes (it ends where t is not
   *  expanded yet, with one network evaluation) and holds the pooled statistics. The information-state tree o adds what
   *  the root actor saw (obs-keys.ts): its nodes choose the move, with their own visit statistics shrunk towards the
   *  twin's, and at the root actor's first decision after it saw something new, priors from one network evaluation of
   *  that world (the net sees the cards). A new information state therefore never ends a simulation: a branch that shows
   *  many different cards is searched as deep as one that shows none (ending it there evaluated such branches shallower:
   *  CHANGELOG, card-keyed edges' wrong-way lean). */
  private async simulateObs(root: Node, real: S, rootActor: PlayerId, rootKey: string | null, r: () => number, slot: number, ok: ObsKeyer, det: DeterminizeOptions = this.det): Promise<boolean> {
    const pr = this.probe; pr?.begin();
    let s: S;
    try { s = this.env.determinize(real, rootActor, r, det); } catch { return false; }
    const kappa = this.cfg.obsBackoff ?? 1;
    let t = root, o = root, tParent: Node | null = null, oParent: Node | null = null, via = '';
    const path: { t: Node; et: Edge; o: Node; eo: Edge; actor: PlayerId }[] = [];
    const acc = new Set<string>(), seenIds = new Set<string>(), nowIds = new Set<string>();
    let fresh = false;   // the root actor saw something new since its last informed evaluation
    let values: number[] | null = null;
    let endKind = 'expand';
    try {
      for (let depth = 0; ; depth++) {
        let st: { s: S; actor?: PlayerId; ch?: Choices; values?: number[]; hidRoot?: Set<string> };
        if (depth === 0) st = this.settle(s); else st = this.settleObs(s, ok, acc, nowIds);
        s = st.s;
        if (st.values) { values = st.values; endKind = 'terminal'; break; }
        const actor = st.actor!, ch = st.ch!;
        const g = this.env.game(s);
        let keys = ch.keys, uniq = ch.keys, first: Map<string, number> | null = null;
        let hidRoot: Set<string> | null = null;
        if (depth > 0) {
          hidRoot = st.hidRoot!;
          for (const id of nowIds) if (!seenIds.has(id)) { seenIds.add(id); fresh = true; }
          nowIds.clear();
          ({ keys, uniq, first } = ok.keys(g, ch, actor === rootActor ? hidRoot : ok.hidden(g, actor)));
          const sig = ok.sig(g, actor, ch, hidRoot);
          const tk = `t|${via}|${sig}`, okey = `o|${via}|${[...acc].sort().join(',')}|${sig}`;
          acc.clear();
          const tk2 = (tParent!.kids ??= new Map()), ok2 = (oParent!.kids ??= new Map());
          let tc = tk2.get(tk); if (!tc) tk2.set(tk, tc = new Node());
          let oc = ok2.get(okey); if (!oc) { ok2.set(okey, oc = new Node()); pr?.obsChild(oParent!, via); }
          t = tc; o = oc;
        }
        if (!t.expanded) {
          // the twin's frontier: one evaluation of this world ends the simulation
          const e = await this.evaluate(s, actor, ch, slot);
          const pri = softmax(e.logits);
          t.expandMerged(keys, pri, actor, e.value);
          if (!o.expanded) o.expandMerged(keys, pri, actor, e.value);
          if (pr && depth > 0) pr.nodeExpanded(t, g, actor, ch);
          values = t.v;
          break;
        }
        if (depth > 0) {
          if (!o.expanded && fresh && actor === rootActor) {
            // the root actor's first decision after it saw something new: the net's priors for this world (it sees the cards)
            const e = await this.evaluate(s, actor, ch, slot);
            const pri = softmax(e.logits);
            o.expandMerged(keys, pri, actor, e.value);
            keys.forEach((k, i) => { if (!t.edges.has(k) && !t.banned.has(k)) t.edges.set(k, new Edge(pri[i])); });
            fresh = false;
            if (pr) pr.infoEvals++;
          }
          // options the twin has not priced (another world's hand, mostly another player's decision): one evaluation,
          // and the simulation goes on
          let missing = false;
          for (const k of uniq) if (!t.edges.has(k) && !t.banned.has(k)) { missing = true; break; }
          if (missing) {
            const e = await this.evaluate(s, actor, ch, slot);
            const pri = softmax(e.logits), add = new Map<string, number>();
            keys.forEach((k, i) => { if (!t.edges.has(k) && !t.banned.has(k)) add.set(k, (add.get(k) ?? 0) + pri[i]); });
            for (const [k, p] of add) t.edges.set(k, new Edge(p));
            if (pr) pr.newOptionEvals++;
          }
          if (!o.expanded) {
            o.expanded = true; o.v = t.v.slice(); o.defaultPrior = t.defaultPrior;
          }
          for (const k of uniq) if (!o.edges.has(k) && !o.banned.has(k)) { const et = t.edges.get(k); if (et) o.edges.set(k, new Edge(et.prior)); }
        }
        if (pr && depth > 0) pr.nodeVisit(t, g, actor, ch);
        let key: string;
        if (depth === 0 && rootKey !== null) { if (!ch.keys.includes(rootKey)) return false; key = rootKey; }
        else if (depth === 0) key = this.selectKey(t, uniq, actor);
        else key = this.selectKeyObs(o, t, uniq, actor, kappa);
        let et = t.edges.get(key);
        if (!et) { et = new Edge(t.defaultPrior); t.edges.set(key, et); pr?.flat.add(et); }
        let eo = o === t ? et : o.edges.get(key);
        if (!eo) { eo = new Edge(et.prior); o.edges.set(key, eo); }
        if (t.banned.has(key) || o.banned.has(key)) return false;
        const idx = first ? first.get(key)! : ch.keys.indexOf(key);
        if (pr && depth > 0) pr.selection(et, g, ch.keys[idx]);
        via = depth === 0 ? key : ok.edgeView(g, ch.keys[idx], actor, hidRoot!);
        try { s = this.env.step(s, idx, ch); }
        catch (e) {
          if (e instanceof RollbackError) { for (const n of [t, o]) { n.banned.add(key); n.edges.delete(key); } return false; }
          throw e;
        }
        path.push({ t, et, o, eo, actor });
        tParent = t; oParent = o;
      }
    } catch (e) {
      if (e instanceof InferenceError) throw e;
      return false;
    }
    for (const { t: tn, et, o: on, eo, actor } of path) {
      const v = values![actor];
      et.N++; et.W += v; tn.N++;
      if (eo !== et) { eo.N++; eo.W += v; on.N++; }
    }
    pr?.end(path.length, rootKey ?? path[0]?.et, endKind, values![rootActor]);
    return true;
  }

  /** INSTRUMENT (tools/search-lab.ts, docs/ai/search-targets-2026-12.md); never called in play, self-play or evals.
   *  A reference for one decision that favours no option: every root option gets `per` simulations (PUCT below the
   *  root, exactly as in search()), and simulation k of every option starts from the same dealt world. Returns the value
   *  of each simulation for the actor, per option (NaN: the simulation was dropped; a rolled-back option is all NaN). */
  async flat(real: S, actor: PlayerId, ch: Choices, o: { per: number; rng: () => number; slot?: number }): Promise<{ vals: Float32Array[]; rootValue: number; logits: Float32Array; evals: number }> {
    const slot = o.slot ?? 0, evals0 = this.evals;
    const rootEval = await this.evaluate(real, actor, ch, slot);
    const root = new Node();
    const keyer = this.cfg.obsKeys ? new ObsKeyer(this.env.game(real), actor, this.det)
      : this.cfg.edgeKeys === 'card' ? new CardKeyer(this.env.game(real), actor, this.det) : null;
    root.expand(ch.keys, softmax(rootEval.logits), actor, rootEval.value);
    const vals = ch.keys.map(() => new Float32Array(o.per).fill(NaN));
    for (let k = 0; k < o.per; k++) {
      const world = Math.floor(o.rng() * 0x100000000) >>> 0;
      for (let i = 0; i < ch.n; i++) {
        if (root.banned.has(ch.keys[i])) continue;
        const w0 = root.edges.get(ch.keys[i])?.W ?? 0;
        if (await this.simulate(root, real, actor, ch.keys[i], makeRng(world), slot, keyer, this.det)) vals[i][k] = (root.edges.get(ch.keys[i])?.W ?? 0) - w0;
      }
    }
    return { vals, rootValue: rootEval.value, logits: Float32Array.from(rootEval.logits), evals: this.evals - evals0 };
  }

  /** Search one decision. `ch` must be the actor's choices in `real` (n >= 2). */
  async search(real: S, actor: PlayerId, ch: Choices, o: SearchOpts): Promise<SearchResult> {
    const slot = o.slot ?? 0;
    const evals0 = this.evals;
    // search.hidDeal: the head's predictions on the root observation only (what the actor sees), once per search
    const lambda = this.cfg.hidDeal ?? 0;
    const rootEval = await this.evaluate(real, actor, ch, slot, lambda > 0);
    let det = this.det;
    if (lambda > 0) {
      this.hidAsked++;
      const hid = hidDealFromObs(rootEval.obs, rootEval.hid, lambda, this.env.game(real).players.length);
      if (hid) { det = { ...this.det, hid }; this.hidDealt++; }
    }
    const n = ch.n, logits = rootEval.logits;
    const root = new Node();
    // edgeKeys 'card': built from the real root state and the actor only (what the actor can see), never from a world
    const keyer = this.cfg.obsKeys ? new ObsKeyer(this.env.game(real), actor, this.det)
      : this.cfg.edgeKeys === 'card' ? new CardKeyer(this.env.game(real), actor, this.det) : null;
    const priors = softmax(logits);
    root.expand(ch.keys, priors, actor, rootEval.value);
    let sims = 0;
    const qOf = (i: number) => { const e = root.edges.get(ch.keys[i]); return e && e.N ? e.W / e.N : NaN; };
    const visitsOf = (i: number) => root.edges.get(ch.keys[i])?.N ?? 0;
    const okRoot = (i: number) => !root.banned.has(ch.keys[i]);
    let choice = 0;
    let policy: Float32Array;
    let value: number;

    if (this.cfg.algorithm === 'gumbel') {
      const g = new Float32Array(n);
      if (o.noise) for (let i = 0; i < n; i++) g[i] = gumbel(o.rng);
      const m = Math.max(1, Math.min(n, this.cfg.maxConsidered, Math.max(2, o.sims)));
      let cand = [...Array(n).keys()].sort((a, b) => (g[b] + logits[b]) - (g[a] + logits[a])).slice(0, m);
      const sigma = (q01: number) => {
        let maxN = 0; for (let i = 0; i < n; i++) maxN = Math.max(maxN, visitsOf(i));
        return (this.cfg.cVisit + maxN) * this.cfg.cScale * q01;
      };
      // qRescale: completed Q of every option (unvisited: v_mix), min-max scaled over the root (mctx rescale_values)
      const mixValue = () => {
        let sumN = 0, pv = 0, pq = 0;
        for (let i = 0; i < n; i++) { const N = visitsOf(i); sumN += N; if (N > 0) { pv += priors[i]; pq += priors[i] * qOf(i); } }
        return sumN > 0 && pv > 0 ? (rootEval.value + (sumN / pv) * pq) / (1 + sumN) : rootEval.value;
      };
      // search.qShrink κ: q' = (N·q + κ·v_mix) / (N + κ) wherever an option's Q is ranked or turned into a target
      // (κ 0 / absent: the plain mean, the search before 2026-12-23). `mu` is refreshed with to01.
      const kappa = this.cfg.qShrink ?? 0;
      let mu = kappa > 0 ? mixValue() : 0;
      const qUse = kappa > 0
        ? (i: number) => { const q = qOf(i); if (Number.isNaN(q)) return q; const N = visitsOf(i); return (N * q + kappa * mu) / (N + kappa); }
        : qOf;
      const q01Of = (): ((q: number) => number) => {
        if (!this.cfg.qRescale) return q => (q + 1) / 2;
        const vm = mixValue();
        let lo = Infinity, hi = -Infinity;
        for (let i = 0; i < n; i++) { const q = qUse(i), c = Number.isNaN(q) ? vm : q; if (c < lo) lo = c; if (c > hi) hi = c; }
        const span = Math.max(hi - lo, 1e-8);
        return q => (q - lo) / span;
      };
      let to01 = q01Of();
      const score = (i: number) => { const q = qUse(i); return g[i] + logits[i] + (Number.isNaN(q) ? 0 : sigma(to01(q))); };
      const phases = Math.max(1, Math.ceil(Math.log2(m)));
      let budget = o.sims;
      for (let ph = 0; ph < phases && budget > 0 && cand.length > 0; ph++) {
        let per = Math.max(1, Math.floor(o.sims / (phases * cand.length)));
        // search.spendBudget: the last phase takes what the rounding of the earlier ones left (`extra` candidates, the
        // best-ranked first, get one simulation more when it does not divide)
        let extra = 0;
        if (this.cfg.spendBudget && ph === phases - 1 && budget > per * cand.length) { per = Math.floor(budget / cand.length); extra = budget - per * cand.length; }
        // search.sameWorlds: simulation k of every candidate of this phase is dealt from the same seed, so the candidates
        // are compared in the same worlds (off: every simulation draws its own deal from the search rng, as before)
        const worlds = this.cfg.sameWorlds ? Array.from({ length: per + (extra ? 1 : 0) }, () => Math.floor(o.rng() * 0x100000000) >>> 0) : null;
        for (let c = 0; c < cand.length; c++) {
          const i = cand[c], mine = per + (c < extra ? 1 : 0);
          for (let k = 0; k < mine && budget > 0; k++, budget--) {
            if (await this.simulate(root, real, actor, ch.keys[i], worlds ? makeRng(worlds[k]) : o.rng, slot, keyer, det)) sims++;
          }
        }
        if (cand.length > 1) { to01 = q01Of(); if (kappa > 0) mu = mixValue(); cand = cand.sort((a, b) => score(b) - score(a)).slice(0, Math.ceil(cand.length / 2)); }
      }
      to01 = q01Of(); if (kappa > 0) mu = mixValue();
      const alive = cand.filter(okRoot);
      choice = (alive.length ? alive : cand).sort((a, b) => score(b) - score(a))[0];
      // completed Q (unvisited options get v_mix) → improved policy target
      let sumN = 0, pv = 0, pq = 0;
      for (let i = 0; i < n; i++) { const N = visitsOf(i); sumN += N; if (N > 0) { pv += priors[i]; pq += priors[i] * qOf(i); } }
      const vmix = sumN > 0 && pv > 0 ? (rootEval.value + (sumN / pv) * pq) / (1 + sumN) : rootEval.value;
      const completed = new Float32Array(n);
      for (let i = 0; i < n; i++) { const q = qUse(i); completed[i] = logits[i] + sigma(to01(Number.isNaN(q) ? vmix : q)); }
      policy = softmax(completed);
      value = vmix;
    } else {
      if (o.noise) {
        const d = dirichlet(n, this.cfg.dirichletAlpha, o.rng), f = this.cfg.dirichletFrac;
        ch.keys.forEach((k, i) => { const e = root.edges.get(k); if (e) e.prior = (1 - f) * priors[i] + f * d[i]; });
      }
      for (let k = 0; k < o.sims; k++) if (await this.simulate(root, real, actor, null, o.rng, slot, keyer, det)) sims++;
      const visits = new Float32Array(n); let tot = 0;
      for (let i = 0; i < n; i++) { visits[i] = visitsOf(i); tot += visits[i]; }
      policy = tot > 0 ? visits.map(v => v / tot) : priors.slice();
      if (o.noise && (o.moveNumber ?? 0) < this.cfg.temperatureMoves) {
        let x = o.rng(); choice = n - 1;
        for (let i = 0; i < n; i++) { x -= policy[i]; if (x <= 0) { choice = i; break; } }
        if (!okRoot(choice)) choice = Math.max(0, [...Array(n).keys()].find(okRoot) ?? 0);
      } else {
        choice = Math.max(0, [...Array(n).keys()].find(okRoot) ?? 0);
        for (let i = 0; i < n; i++) {
          if (!okRoot(i) || i === choice) continue;
          if (policy[i] > policy[choice] || (policy[i] === policy[choice] && priors[i] > priors[choice])) choice = i;
        }
      }
      let W = 0, N = 0; for (const e of root.edges.values()) { W += e.W; N += e.N; }
      value = (rootEval.value + W) / (1 + N);
    }
    const visits = new Int32Array(n), q = new Float32Array(n);
    for (let i = 0; i < n; i++) { visits[i] = visitsOf(i); q[i] = qOf(i); }
    // banned (rolled-back) root options get no training mass
    let mass = 0; for (let i = 0; i < n; i++) { if (!okRoot(i)) policy[i] = 0; mass += policy[i]; }
    if (mass > 0) for (let i = 0; i < n; i++) policy[i] /= mass;
    return { choice, policy, value, rootValue: rootEval.value, logits: Float32Array.from(logits), visits, q, sims, evals: this.evals - evals0, obs: rootEval.obs, acts: rootEval.acts };
  }
}
