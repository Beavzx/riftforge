// SELFPLAY: hidden-card labels (epyc-3, Jonathon's ruling 2026-12-01): a TRAINING TARGET ONLY. The net may be trained to
// predict the opponent's hidden cards; the true cards are only the answer it is graded against, never an input. They
// are written into the shard v2 trailer (shards.ts, selfplay.recordHidden) next to the frame and never into it: the
// frame comes from encodeObservation, which reads only what the actor may see (tests/ai/selfplay/hidden-labels.test.ts).
// Nothing in search, the servers or the coach reads them.
//
// For the actor (the player to move) the label is, over the objects hidden from the actor in the state the actor
// observes (observedState + hiddenIdsFor, exactly as encode/obs.ts builds its unseen rows), owned by the opponent and in
// the opponent's hand or facedown: one entry per distinct card, [cardIdx, nHand, nFacedown], sorted by cardIdx. cardIdx
// is the encoder's card index (encode/cards.ts cardIdxOf), so an entry matches the opponent's unseen row of the same
// card in the frame (kind:unseen = 1, ownerMe = 0, the row's card index): the trainer predicts, per unseen copy of that
// card, whether it is in the hand or facedown.
import type { GameState, PlayerId } from '../../engine/types.ts';
import { hiddenIdsFor } from '../../engine/hidden-ids.ts';
import { observedState } from '../encode/obs.ts';
import { cardIdxOf } from '../encode/cards.ts';

export interface HiddenLabels {
  /** [cardIdx, nHand, nFacedown] per distinct card, sorted by cardIdx */
  entries: [number, number, number][];
  /** totals: the opponent's hidden hand cards and hidden facedown cards */
  hand: number; facedown: number;
}

/** The hidden-card label of `actor` in `state` (the real state of the game at the decision, never a determinisation). */
export function hiddenCardLabels(state: GameState, actor: PlayerId): HiddenLabels {
  const { g } = observedState(state, actor);
  const hidden = hiddenIdsFor(g, actor);
  const by = new Map<number, [number, number, number]>();
  let hand = 0, facedown = 0;
  for (const id of hidden) {
    const o = g.objects[id];
    if (!o || o.owner === actor) continue;
    const inHand = o.zone === 'hand', fd = o.zone === 'facedown';
    if (!inHand && !fd) continue;
    const k = cardIdxOf(o.cardId);
    let e = by.get(k); if (!e) by.set(k, e = [k, 0, 0]);
    if (inHand) { e[1]++; hand++; } else { e[2]++; facedown++; }
  }
  return { entries: [...by.values()].sort((a, b) => a[0] - b[0]), hand, facedown };
}
