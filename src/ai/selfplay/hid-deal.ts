// SELFPLAY: predictions for the weighted deal (search.hidDeal; src/ai/determinize.ts opts.hid). Default off.
//
// The hidden-card head (python/riftzero/model.py hid_head, epyc-3 spec §5.5) gives two logits per entity token. On the
// opponent's unseen multiset rows of the frame (kind:unseen = 1, ownerMe = 0: one row per distinct opponent card still
// unseen by the deciding player, keyed by the encoder's card index) sigmoid(logit_k) is the probability that one unseen
// copy of that card is in the opponent's hand (k = 0) or facedown (k = 1). The search asks the server for these logits on
// its root evaluation only (mcts.ts search(): one request per move, never per simulation), so the predictions come from
// the deciding player's observation and nothing else: the same observation gives the same weights in every world, and
// the true hidden cards never reach them (the frame is built by encodeObservation, which reads only what the player
// sees; tests/ai/encode/leak.test.ts, tests/ai/selfplay/hid-deal.test.ts).
import type { HidDeal } from '../determinize.ts';
import { ENTITY, type Observation } from '../encode/index.ts';
import { cardIndex, FIRST_CARD_IDX } from '../encode/cards.ts';

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/** The weighted-deal predictions of one root observation: per opponent card id, P(one unseen copy is in hand) and
 *  P(... facedown). `hid` is the head's (nEntities × 2) logits, row-major. Null when there is nothing to use (no head
 *  output, a length that does not match the frame, no opponent unseen row, λ 0, or not a two-player game). */
export function hidDealFromObs(obs: Observation, hid: Float32Array | undefined, lambda: number, nPlayers = 2): HidDeal | null {
  if (!hid || !(lambda > 0) || nPlayers !== 2 || hid.length !== obs.nEntities * 2) return null;
  const F = ENTITY.dim, cKind = ENTITY.at['kind:unseen'], cOwn = ENTITY.at.ownerMe;
  const ids = cardIndex().ids;
  const hand = new Map<string, number>(), facedown = new Map<string, number>();
  for (let e = 0; e < obs.nEntities; e++) {
    if (!(obs.entities[e * F + cKind] > 0.5) || obs.entities[e * F + cOwn] > 0.5) continue;
    const idx = obs.cardIdx[e];
    const card = idx >= FIRST_CARD_IDX ? ids[idx - FIRST_CARD_IDX] : undefined;   // unknown-index rows: plain odds
    if (card === undefined) continue;
    const h = hid[2 * e], f = hid[2 * e + 1];
    if (Number.isFinite(h)) hand.set(card, sigmoid(h));
    if (Number.isFinite(f)) facedown.set(card, sigmoid(f));
  }
  if (!hand.size && !facedown.size) return null;
  return { lambda: Math.min(1, lambda), hand, facedown };
}
