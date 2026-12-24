// COACH: "was it winnable?" The net plays a seat on from a recorded deal.
//
// playOut() takes a state of a recorded game (tools/review-last.ts gives it the state after the recorded battlefield
// picks and first-player choice, before the mulligans) and lets the net play BOTH seats to the end, as in an eval
// game: the training env with the self-play move filters, no exploration noise, the run's caps
// (src/ai/selfplay/game.ts playGame with `start`). The seat under review gets `sims` simulations a decision, the
// other seat `oppSims`. Every play-out has its own search seed, so the games differ.
//
// What is and is not the same as the recorded game (the review prints this):
//  - the deal is the TRUE one: both decks are in the order they were really shuffled into, so the net is dealt the
//    hand the player was dealt and draws the same cards for as long as nothing reorders a deck. A mulligan, a
//    recycle or a shuffle the net does differently changes what comes next.
//  - the net is never SHOWN a hidden card: it decides from its seat's observation and searches worlds it deals
//    itself (src/ai/determinize.ts), exactly as in any game it plays. Only the game runs on the true cards.
//  - the opponent is this net, not the opponent of the recorded game.
import { applyAction } from '../src/engine/index.ts';
import type { Action, DeckList, GameState, PlayerId } from '../src/engine/types.ts';
import { makeRng } from '../src/engine/rng.ts';
import { isMana } from '../src/ai/core/policy.ts';
import { KNOWN_TRACKING } from '../src/ai/encode/index.ts';
import { cardNameOf } from '../src/ai/coach/labels.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH, type CapsConfig, type SearchConfig } from '../src/ai/selfplay/config.ts';
import type { Evaluator } from '../src/ai/selfplay/evaluator.ts';
import { FactoredEnv, type FState } from '../src/ai/selfplay/factored-env.ts';
import { playGame, SearchAgent, type Agent } from '../src/ai/selfplay/game.ts';
import { SLOT_LATEST } from '../src/ai/selfplay/client.ts';
import { TRAINING_FILTERS } from '../src/ai/selfplay/nn-evaluator.ts';
import { RecordingEnv } from './net-game.ts';

/** Trained play ends by about turn 26; the run's own cap after its anneal is 40 (CLAUDE.md, caps for RL self-play). */
export const PLAYOUT_CAPS: CapsConfig = { ...DEFAULT_CAPS, maxTurns: 40 };

/** What one seat did in one of its own turns: the cards it played, the moves, the abilities, in order. */
export interface TurnLine { turn: number; moves: string[] }
export interface Opening {
  /** null: the mulligan was not part of the actions given */
  mulligan: string | null;
  turns: TurnLine[];
}

export interface PlayOut {
  seed: number;
  winner: PlayerId | null; status: 'ok' | 'timeout' | 'error';
  turns: number; points: number[]; actions: number; decisions: number; ms: number;
  opening: Opening;
  error?: string;
}

const place = (g: GameState, to: number | 'base' | undefined): string =>
  to === undefined ? '' : to === 'base' ? 'base' : cardNameOf(g, g.battlefields[to]?.objId) || `battlefield ${to + 1}`;

/** A short, card-name label of one top-level action ("Ezreal to base", "move Ezreal to Bandle Tree"). */
export function shortLabel(g: GameState, a: Action): string | null {
  switch (a.type) {
    case 'playCard': return `${cardNameOf(g, a.obj)}${a.destination !== undefined ? ` to ${place(g, a.destination)}` : ''}${a.hidden ? ' (hidden)' : ''}`;
    case 'move': return `move ${a.units.map(u => cardNameOf(g, u)).join(' and ')} to ${place(g, a.to)}`;
    case 'activate': return isMana(a) ? null : `use ${cardNameOf(g, a.obj)}`;
    case 'hide': return `hide ${cardNameOf(g, a.obj)} at ${place(g, a.battlefieldIndex)}`;
    default: return null;
  }
}

/**
 * What `seat` did in its first `turns` turns of its own, read off a list of actions applied from `start`.
 * Names only cards `seat` itself played, moved or put back: its own cards.
 */
export function openingOf(start: GameState, actions: Action[], seat: PlayerId, turns = 3): Opening {
  const out: Opening = { mulligan: null, turns: [] };
  let g = start;
  let open: TurnLine | null = null;   // the turn line holding the label of the play in progress
  for (const a of actions) {
    const d = g.pending;
    if (!d || g.winner !== null) break;
    let r: ReturnType<typeof applyAction>;
    try { r = applyAction(g, a); } catch { break; }
    // a play the engine undid (rollback) or the player took back (cancel) is not a move
    const undone = r.events[0]?.type === 'rollback' || a.type === 'cancel';
    if (d.inStep) {
      if (undone && open) { open.moves.pop(); open = null; }
      if (a.player === seat && d.player === seat && d.kind === 'mulligan' && a.type === 'choose') {
        const names = a.optionIds.map(id => cardNameOf(g, id));
        out.mulligan = names.length ? `put back ${names.join(' and ')}` : 'kept the opening hand';
      }
    } else {
      open = null;
      if (a.player === seat && d.player === seat && g.activePlayer === seat && g.turn > 0) {
        let line = out.turns[out.turns.length - 1];
        if (!line || line.turn !== g.turn) {
          if (out.turns.length >= turns) break;
          out.turns.push(line = { turn: g.turn, moves: [] });
        }
        const lbl = shortLabel(g, a);
        if (lbl && !undone) { line.moves.push(lbl); open = line; }
      }
    }
    g = r.state;
  }
  return out;
}

export interface PlayOutOptions {
  /** the state to play on from; not changed */
  start: GameState;
  ev: Evaluator; slot?: number;
  /** the seat under review, its simulations per decision, and the other seat's (default: the same) */
  seat: PlayerId; sims: number; oppSims?: number;
  seed: number;
  /** labels and decklists of the two seats (the record's setup) */
  players: { name: string; deck: DeckList }[];
  caps?: CapsConfig; search?: Partial<SearchConfig>;
  openingTurns?: number;
}

/** One play-out. Never throws for a game that goes wrong: the result then has status 'error'. */
export async function playOut(o: PlayOutOptions): Promise<PlayOut> {
  const t0 = performance.now();
  const caps = o.caps ?? PLAYOUT_CAPS;
  const rec = new RecordingEnv({}, TRAINING_FILTERS);
  const agent = (seat: number): Agent<FState> => {
    const cfg: SearchConfig = { ...DEFAULT_SEARCH, knownCards: KNOWN_TRACKING, ...(o.search ?? {}), fullSims: seat === o.seat ? o.sims : o.oppSims ?? o.sims };
    return new SearchAgent(seat === o.seat ? 'net' : 'net (opponent)', new FactoredEnv({}, TRAINING_FILTERS), o.ev, cfg, caps,
      { record: false, noise: false, slot: o.slot ?? SLOT_LATEST, rng: makeRng((o.seed * 7919 + seat + 1) >>> 0) });
  };
  const decks = o.players.map(p => ({ name: p.name, deck: p.deck })) as [{ name: string; deck: DeckList }, { name: string; deck: DeckList }];
  const r = await playGame({ env: rec, agents: [agent(0), agent(1)], decks, seed: o.seed, firstPlayer: (o.start.firstPlayer ?? 0) as PlayerId, caps, start: o.start });
  return {
    seed: o.seed, winner: r.winner, status: r.status, turns: r.turns, points: r.points, actions: rec.actions.length, decisions: r.decisions,
    ms: performance.now() - t0, opening: openingOf(o.start, rec.actions, o.seat, o.openingTurns ?? 3), ...(r.error ? { error: r.error } : {}),
  };
}
