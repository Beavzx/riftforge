// SELFPLAY: observation-keyed search tree (search.obsKeys, mcts.ts simulateObs). Default off.
//
// The shipped search ('object' edge keys) is single-observer ISMCTS: one tree over all determinisations, a node found by
// the sequence of choices from the root. Below the root a node therefore pools worlds that showed the root actor
// DIFFERENT cards (Sanctum's look, a draw, a reveal: same object ids, different cards per determinisation), so a decision
// after the look cannot depend on what was seen, and looking has no value in the search (strategy fusion).
//
// obsKeys keys every node below the root by the ROOT ACTOR'S information state, POMCP-style:
//   child = parent + (the root actor's view of the edge taken) + (what the root actor saw on the way) + (whose decision
//   comes next; for the root actor also the decision itself).
//   - "what the root actor saw": a card token (card id, zone, deck position / battlefield, controller, damage, exhausted)
//     for every object whose card is NOT fixed by the root information set (resampled by determinize, or created after
//     the root) and that is visible to the root actor (engine/hidden-ids.ts hiddenIdsFor, the rule getView and the encoder
//     use), collected at every state the simulation passes, forced steps included; plus the public hand / deck counts.
//   - "the root actor's view of the edge": the option key with ids the root actor cannot see replaced by their location
//     ('?hand/1') when another player chose it; the root actor's own options keep every id (they are its actions).
// A key is a function of what the root actor has seen, so it is the same in every determinisation that agrees on that
// (tests/ai/selfplay/obs-keys.test.ts checks this), and the information never enters the key otherwise.
// Edges inside a node are keyed in the ACTING player's view (their own hand by card, what they cannot see by object id:
// a resampled slot id is exchangeable and says nothing about the card), and options with the same key are one option.
import type { GameState, ObjId, PlayerId } from '../../engine/types.ts';
import { hiddenIdsFor } from '../../engine/hidden-ids.ts';
import { resampledIds, type DeterminizeOptions } from '../determinize.ts';
import type { Choices } from './env.ts';
import type { CardKeys } from './edge-keys.ts';

const OBJ_RE = /(?<![A-Za-z0-9_])o\d+(?![A-Za-z0-9_])/g;

function subChoice(ch: Choices): { kind: string; step: number } | undefined {
  return (ch as { node?: { choice?: { kind: string; step: number } } }).node?.choice;
}

export class ObsKeyer {
  private unfixed: Set<ObjId>;
  private rootIds: Set<ObjId>;
  constructor(real: GameState, readonly rootActor: PlayerId, det: DeterminizeOptions = {}) {
    this.unfixed = resampledIds(real, rootActor, det);
    this.rootIds = new Set(Object.keys(real.objects));
  }
  /** the object is the same card in every determinisation of the root */
  fixed(id: ObjId): boolean { return this.rootIds.has(id) && !this.unfixed.has(id); }
  /** ids hidden from `viewer` in `g` (engine rule) */
  hidden(g: GameState, viewer: PlayerId): Set<ObjId> { return hiddenIdsFor(g, viewer); }

  /** a visible object's card token */
  card(g: GameState, id: ObjId): string {
    const o = g.objects[id];
    if (!o) return id;
    let t = `#${o.cardId}@${o.zone}`;
    if ((o.zone === 'battlefield' || o.zone === 'facedown') && o.battlefieldIndex !== undefined) t += o.battlefieldIndex;
    else if (o.zone === 'mainDeck') t += `:${g.players[o.owner]?.mainDeck.indexOf(id)}`;
    t += `/${o.controller}`;
    if (o.zone === 'base' || o.zone === 'battlefield') t += `/${o.damage}${o.exhausted ? 'x' : ''}`;
    return t;
  }
  /** option key in the view of the player whose hidden set is `hid`: fixed ids stay, visible unfixed objects become card
   *  tokens, objects hidden from that player keep their (exchangeable) id */
  canon(g: GameState, key: string, hid: Set<ObjId>): string {
    return key.replace(OBJ_RE, id => (this.fixed(id) || hid.has(id) || !g.objects[id]) ? id : this.card(g, id));
  }
  keys(g: GameState, ch: Choices, hid: Set<ObjId>): CardKeys {
    const keys = ch.keys.map(k => this.canon(g, k, hid));
    const first = new Map<string, number>(), uniq: string[] = [];
    keys.forEach((k, i) => { if (!first.has(k)) { first.set(k, i); uniq.push(k); } });
    return { keys, uniq, first };
  }
  /** the root actor's view of option `key` taken by `actor` (before the step) */
  edgeView(g: GameState, key: string, actor: PlayerId, hidRoot: Set<ObjId>): string {
    if (actor === this.rootActor) return this.canon(g, key, hidRoot);
    return key.replace(OBJ_RE, id => {
      if (this.fixed(id) || !g.objects[id]) return id;
      if (hidRoot.has(id)) { const o = g.objects[id]; return `?${o.zone}${o.zone === 'facedown' ? o.battlefieldIndex ?? '' : ''}/${o.owner}`; }
      return this.card(g, id);
    });
  }
  /** add what the root actor sees in `g` of objects whose card the root does not fix (tokens to `acc`, their ids to `ids`) */
  observe(g: GameState, hidRoot: Set<ObjId>, acc: Set<string>, ids?: Set<ObjId>): void {
    for (const id in g.objects) {
      if (this.fixed(id) || hidRoot.has(id)) continue;
      acc.add(this.card(g, id));
      ids?.add(id);
    }
    let n = '';
    for (const p of g.players) n += `${p.hand.length}.${p.mainDeck.length}.`;
    acc.add(`n:${n}`);
  }
  /** the next decision as the root actor sees it: its own decision in full, another player's only by who acts */
  sig(g: GameState, actor: PlayerId, ch: Choices, hidRoot: Set<ObjId>): string {
    if (actor !== this.rootActor) return `p${actor}`;
    const d = g.pending, sub = subChoice(ch);
    const src = d?.source ? this.canon(g, d.source, hidRoot) : '';
    return `me|${d?.kind ?? '-'}|${d?.inStep ? 's' : ''}|${src}|${sub ? `${sub.kind}:${sub.step}` : ''}|${this.canon(g, d?.prompt ?? '', hidRoot)}`;
  }
}
