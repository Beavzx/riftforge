// PLAYTESTER shadow game: the harness's own engine copy, built from the same setup and fed the actions the page applied
// (recorded in-page by __pt.hook). It never talks to the page; it's the reference for the checks (full state, views).
import type { Action, DeckList, GameEvent, GameSetup, GameState, PlayerId, PlayerView } from '../../src/engine/types.ts';
import { createGame, applyAction, getView } from '../../src/engine/index.ts';
import { withOptions, type MatchOptions } from '../../src/net/match.ts';
import { loadDb } from './decks.ts';

export interface GameSpec {
  mode: 'bot' | 'hotseat' | 'online';
  seed: number;                      // the game's engine seed (read from the page once the game started)
  decks: [DeckList, DeckList];
  deckNames: [string, string];
  names: [string, string];
  opts: MatchOptions;
  manualPay: [boolean, boolean];
  /** playtester run seed + game index (page Math.random seed) */
  ptSeed: number;
}

export function setupOf(spec: GameSpec): GameSetup {
  const setup = withOptions({ seed: spec.seed, cardDb: loadDb(), players: [{ name: spec.names[0], deck: spec.decks[0] }, { name: spec.names[1], deck: spec.decks[1] }] }, spec.opts);
  if (spec.manualPay.some(Boolean)) setup.manualPay = [...spec.manualPay];
  return setup;
}

export class Shadow {
  state: GameState;
  actions: Action[] = [];
  lastEvents: GameEvent[] = [];
  constructor(public spec: GameSpec, base?: GameState) {
    this.state = base ?? createGame(setupOf(spec));
  }
  apply(a: Action): string | null {
    try {
      const r = applyAction(this.state, a);
      this.state = r.state; this.lastEvents = r.events; this.actions.push(a);
      return null;
    } catch (e) { return (e as Error).message; }
  }
  view(p: PlayerId): PlayerView { return getView(this.state, p); }
}

/** First differing JSON path of two values (or null). */
export function diffPath(a: unknown, b: unknown, path = '$'): string | null {
  if (a === b) return null;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return `${path}: ${JSON.stringify(a)?.slice(0, 80)} != ${JSON.stringify(b)?.slice(0, 80)}`;
  if (Array.isArray(a) !== Array.isArray(b)) return `${path}: array mismatch`;
  const ka = Object.keys(a as object), kb = Object.keys(b as object);
  for (const k of new Set([...ka, ...kb])) {
    const d = diffPath((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`);
    if (d) return d;
  }
  return null;
}
