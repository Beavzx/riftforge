// SELFPLAY: card-keyed tree edges for the search below the root (search.edgeKeys 'card', mcts.ts).
//
// The shipped search ('object') keys an edge by the env's option key (JSON of the engine action, or a factored
// sub-choice id), which names engine object ids. Every simulation re-determinises the hidden cards over FIXED object
// ids (src/ai/determinize.ts), so below the root one edge collects statistics for different cards ("play o42" is
// Vex in one world and Ember Monk in the next), and a child node, found only through its parent edge, is a different
// decision whenever the worlds differ in which moves are forced (pipeline audit 2026-11-30: 43% of 96-sim and 68% of
// 800-sim simulations pass through such an edge or node).
//
// 'card' keys, below the root only:
//   edge  = the option key with every object id whose identity is not fixed by the root information set (resampled by
//           determinize, or created after the root) replaced by a card token: card id, zone, battlefield, controller,
//           and for board objects damage and exhausted. Ids the root actor can see keep their object id (their card is
//           the same in every world). Options with the same key are one option (copies of a card in hand).
//   node  = the edge's child is chosen by the decision reached: actor, decision kind, inStep, the source (as a token),
//           the prompt and the factored sub-choice kind/step. Different decisions behind one edge get their own nodes.
// The root keeps the env's keys: it is the real decision, and its keys must not depend on any sampled world.
// The set of unfixed ids is computed from the real state and the root actor only (resampledIds), never from a world.
import type { GameState, ObjId, PlayerId } from '../../engine/types.ts';
import { resampledIds, type DeterminizeOptions } from '../determinize.ts';
import type { Choices } from './env.ts';

export type EdgeKeyMode = 'object' | 'card';

const OBJ_RE = /(?<![A-Za-z0-9_])o\d+(?![A-Za-z0-9_])/g;

/** The factored env's choices carry their sub-choice (factored-env.ts FChoices.node.choice); the engine env's do not. */
function subChoice(ch: Choices): { kind: string; step: number } | undefined {
  return (ch as { node?: { choice?: { kind: string; step: number } } }).node?.choice;
}

export interface CardKeys {
  /** canonical key per option (same order as ch.keys) */
  keys: string[];
  /** distinct canonical keys, in order of first appearance */
  uniq: string[];
  /** canonical key -> index of its first option */
  first: Map<string, number>;
}

export class CardKeyer {
  private unfixed: Set<ObjId>;
  private rootIds: Set<ObjId>;
  constructor(real: GameState, rootActor: PlayerId, det: DeterminizeOptions = {}) {
    this.unfixed = resampledIds(real, rootActor, det);
    this.rootIds = new Set(Object.keys(real.objects));
  }
  /** true when the object is the same card in every determinisation of the root (visible to the root actor) */
  fixed(id: ObjId): boolean { return this.rootIds.has(id) && !this.unfixed.has(id); }
  token(g: GameState, id: ObjId): string {
    if (this.fixed(id)) return id;
    const o = g.objects[id];
    if (!o) return id;
    let t = `#${o.cardId}@${o.zone}`;
    if ((o.zone === 'battlefield' || o.zone === 'facedown') && o.battlefieldIndex !== undefined) t += o.battlefieldIndex;
    t += `/${o.controller}`;
    if (o.zone === 'base' || o.zone === 'battlefield') t += `/${o.damage}${o.exhausted ? 'x' : ''}`;
    return t;
  }
  canon(g: GameState, key: string): string { return key.replace(OBJ_RE, id => this.token(g, id)); }
  keys(g: GameState, ch: Choices): CardKeys {
    const keys = ch.keys.map(k => this.canon(g, k));
    const first = new Map<string, number>(), uniq: string[] = [];
    keys.forEach((k, i) => { if (!first.has(k)) { first.set(k, i); uniq.push(k); } });
    return { keys, uniq, first };
  }
  /** the decision a node stands for */
  sig(g: GameState, actor: PlayerId, ch: Choices): string {
    const d = g.pending, sub = subChoice(ch);
    return `${actor}|${d?.kind ?? '-'}|${d?.inStep ? 's' : ''}|${d?.source ? this.token(g, d.source) : ''}|${sub ? `${sub.kind}:${sub.step}` : ''}|${this.canon(g, d?.prompt ?? '')}`;
  }
}

/** Counters for how often the tree mixes cards or decisions below the root (set Mcts.probe; off = no cost).
 *  An edge's identity is the option with each object id replaced by its card id in the world at hand; a node's is the
 *  actor, decision kind, prompt and sub-choice. Both are recorded the first time and compared on every later visit. */
export class SearchProbe {
  sims = 0;              // completed simulations
  mixedSims = 0;         // ... that passed through at least one mixed edge, mixed node or no-prior edge below the root
  edgeSims = 0;          // ... through an edge first taken with another card
  nodeSims = 0;          // ... through a node expanded as another decision
  flatSims = 0;          // ... that selected an edge with no network prior
  selections = 0;        // below-root selections
  edgeMismatch = 0;
  flatPrior = 0;
  nodeVisits = 0;        // below-root visits of an expanded node
  nodeMismatch = 0;
  newOptionEvals = 0;    // 'card' / obsKeys: evaluations that priced options a node had not seen
  infoEvals = 0;         // obsKeys: evaluations at the root actor's first decision after it saw something new
  pathEdges = 0;         // edges on completed simulation paths (mean depth = pathEdges / sims)
  /** edge -> card ids of every option taken through it (the test checks there is one per edge in 'card' mode) */
  readonly edgeCards = new Map<object, Set<string>>();
  /** edge -> the option key (env form, object ids) it was first taken with (with keepEdgeCards) */
  readonly edgeKey = new Map<object, string>();
  readonly edgeIdent = new WeakMap<object, string>();
  readonly nodeIdent = new WeakMap<object, string>();
  readonly flat = new WeakSet<object>();
  /** obsKeys: parent node -> root actor's view of the edge -> distinct children (one per thing seen / next decision) */
  readonly obsKids = new Map<object, Map<string, number>>();
  obsChild(parent: object, via: string) {
    let m = this.obsKids.get(parent); if (!m) this.obsKids.set(parent, m = new Map());
    m.set(via, (m.get(via) ?? 0) + 1);
  }
  /** per-simulation flags */
  cur = { edge: false, node: false, flat: false };
  constructor(public keepEdgeCards = false) {}

  static optionIdent(g: GameState, key: string): string { return key.replace(OBJ_RE, id => g.objects[id]?.cardId ?? id); }
  static nodeIdentOf(g: GameState, actor: PlayerId, ch: Choices): string {
    const sub = subChoice(ch);
    return `${actor}|${g.pending?.kind ?? '-'}|${sub ? `${sub.kind}:${sub.step}` : ''}|${g.pending?.prompt ?? ''}`;
  }
  begin() { this.cur = { edge: false, node: false, flat: false }; }
  nodeVisit(node: object, g: GameState, actor: PlayerId, ch: Choices) {
    const id = SearchProbe.nodeIdentOf(g, actor, ch);
    const was = this.nodeIdent.get(node);
    if (was === undefined) { this.nodeIdent.set(node, id); return; }
    this.nodeVisits++;
    if (was !== id) { this.nodeMismatch++; this.cur.node = true; }
  }
  nodeExpanded(node: object, g: GameState, actor: PlayerId, ch: Choices) { this.nodeIdent.set(node, SearchProbe.nodeIdentOf(g, actor, ch)); }
  selection(edge: object, g: GameState, optionKey: string) {
    this.selections++;
    const id = SearchProbe.optionIdent(g, optionKey);
    const was = this.edgeIdent.get(edge);
    if (was === undefined) this.edgeIdent.set(edge, id);
    else if (was !== id) { this.edgeMismatch++; this.cur.edge = true; }
    if (this.flat.has(edge)) { this.flatPrior++; this.cur.flat = true; }
    if (this.keepEdgeCards) {
      let s = this.edgeCards.get(edge);
      if (!s) { this.edgeCards.set(edge, s = new Set()); this.edgeKey.set(edge, optionKey); }
      s.add(id);
    }
  }
  /** per root option (key or edge): how its simulations ended ('expand' | 'fill' | 'terminal') by path length, and the
   *  root actor's value summed per ending (diagnosis of depth asymmetry between root options; see CHANGELOG obs keys) */
  readonly endings = new Map<unknown, Map<string, { n: number; v: number }>>();
  end(pathLen: number, root?: unknown, kind?: string, v?: number) {
    this.sims++; this.pathEdges += pathLen;
    if (root !== undefined && kind !== undefined) {
      let m = this.endings.get(root); if (!m) this.endings.set(root, m = new Map());
      const k = `${kind}@${pathLen}`; const e = m.get(k) ?? { n: 0, v: 0 }; e.n++; e.v += v ?? 0; m.set(k, e);
    }
    const c = this.cur;
    if (c.edge) this.edgeSims++;
    if (c.node) this.nodeSims++;
    if (c.flat) this.flatSims++;
    if (c.edge || c.node || c.flat) this.mixedSims++;
  }
  summary() {
    const pct = (a: number, b: number) => b ? +(100 * a / b).toFixed(1) : 0;
    return {
      sims: this.sims, mixedPct: pct(this.mixedSims, this.sims), edgePct: pct(this.edgeSims, this.sims), nodePct: pct(this.nodeSims, this.sims),
      flatPct: pct(this.flatSims, this.sims), selections: this.selections, edgeMismatchPct: pct(this.edgeMismatch, this.selections),
      flatPriorPct: pct(this.flatPrior, this.selections), nodeMismatchPct: pct(this.nodeMismatch, this.nodeVisits),
      newOptionEvals: this.newOptionEvals, infoEvals: this.infoEvals, meanPath: this.sims ? +(this.pathEdges / this.sims).toFixed(2) : 0,
    };
  }
}
