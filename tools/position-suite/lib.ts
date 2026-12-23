// POSITION SUITE: shared pieces (docs/ai/position-suite.md).
//
// A suite position is a decision of one player in a recorded game, rebuilt by replay (the engine is deterministic:
// same seed + same actions = same state), plus the sub-choices already made inside the current engine decision (the
// factored env asks one sub-choice at a time). Nothing here reads a network.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyAction, createGame } from '../../src/engine/index.ts';
import type { Action, DeckList, GameState, PlayerId } from '../../src/engine/types.ts';
import { startKnownTracking } from '../../src/engine/known.ts';
import { chars } from '../../src/engine/chars.ts';
import { factor, isAction, type FactorOptions, type FNode } from '../../src/ai/env/factored.ts';
import { FactoredEnv, type EnvFilters, type FState } from '../../src/ai/selfplay/factored-env.ts';
import { loadDeckFile, type NamedDeck } from '../../src/ai/selfplay/decks.ts';
import type { Choices } from '../../src/ai/selfplay/env.ts';
import { cardDb } from '../sim-lib.ts';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// ---------------------------------------------------------------- decks

const DECKS = new Map<string, NamedDeck>();
/** A pool deck by name (decks/<name>.json of this checkout: the suite never reads a run directory for decks). */
export function deckByName(name: string): NamedDeck {
  let d = DECKS.get(name);
  if (!d) DECKS.set(name, d = loadDeckFile(join(ROOT, 'decks', `${name}.json`)));
  return d;
}
/** Decklists that come with a suite file take the place of the checkout's files of the same name: the suite's games
 *  replay with the lists they were played with, whatever happens to decks/ later. */
export function registerDecks(decks: Record<string, DeckList>): void {
  for (const [name, deck] of Object.entries(decks)) DECKS.set(name, { name, deck });
}

/** The 20 decks of config/train-epyc-3.yaml, in its order. */
export const POOL_DECKS = ['home-azir', 'home-vex', 'home-rek-sai', 'home-mordekaiser', 'pool-viktor', 'pool-ornn', 'pool-fiora',
  'pool-kha-zix', 'pool-akali', 'pool-evelynn', 'pool-ezreal', 'pool-irelia', 'pool-kai-sa', 'pool-kennen', 'pool-lillia',
  'pool-master-yi', 'pool-nasus', 'pool-orianna', 'pool-rengar', 'pool-sett'];

// ---------------------------------------------------------------- game records

/** One env decision with two or more options, as it was met in the game. */
export interface PickRec {
  /** engine actions applied before this decision */
  ply: number;
  /** sub-choice option ids already picked inside the current engine decision */
  path: string[];
  /** options offered, the key of the one taken, who decided */
  n: number; key: string; actor: PlayerId;
  /** the pick was rolled back by the engine, or backed out of as a dead end: it is not part of the game */
  dead?: boolean;
}

/** A recorded game: everything needed to rebuild any of its states. */
export interface GameRec {
  id: string;
  /** who played it and how (free text for the reader: 'selfplay step 258000', 'raw policy step 199500', ...) */
  source: string;
  seed: number;
  decks: [string, string];
  firstPlayer: PlayerId;
  /** seats created with GameSetup.manualPay (env.legendPayment); absent = none */
  manualPay?: boolean[];
  /** the engine actions that changed the state, in order (rolled-back attempts are not in the list) */
  actions: Action[];
  picks?: PickRec[];
  result?: { winner: PlayerId | null; status: string; turns: number; points: number[] };
}

/** The first state of a recorded game, with the seen-card memory on (schema v2 games always record it). */
export function newGame(rec: Pick<GameRec, 'seed' | 'decks' | 'firstPlayer' | 'manualPay'>): GameState {
  const d0 = deckByName(rec.decks[0]), d1 = deckByName(rec.decks[1]);
  const g = createGame({ seed: rec.seed, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: rec.firstPlayer, enforceBanlist: false,
    players: [{ name: d0.name, deck: d0.deck }, { name: d1.name, deck: d1.deck }], ...(rec.manualPay?.some(x => x) ? { manualPay: rec.manualPay } : {}) });
  startKnownTracking(g);
  return g;
}

/** The state after the first `ply` actions of a recorded game. */
export function replayTo(rec: GameRec, ply: number): GameState {
  if (ply > rec.actions.length) throw new Error(`game ${rec.id}: ply ${ply} is past its end (${rec.actions.length} actions)`);
  let g = newGame(rec);
  for (let i = 0; i < ply; i++) {
    const r = applyAction(g, rec.actions[i]);
    if (r.events[0]?.type === 'rollback') throw new Error(`game ${rec.id}: action ${i} rolls back on replay (the engine changed since the game was recorded)`);
    g = r.state;
  }
  return g;
}

/** Replay a game once, calling `at` with the state before action `ply` for every ply in `plies` (ascending). */
export function replayMany(rec: GameRec, plies: number[], at: (ply: number, g: GameState) => void): void {
  let g = newGame(rec), k = 0;
  for (let ply = 0; k < plies.length; ply++) {
    while (k < plies.length && plies[k] === ply) at(plies[k++], g);
    if (k >= plies.length) break;
    if (ply >= rec.actions.length) throw new Error(`game ${rec.id}: ply ${plies[k]} is past its end (${rec.actions.length} actions)`);
    const r = applyAction(g, rec.actions[ply]);
    if (r.events[0]?.type === 'rollback') throw new Error(`game ${rec.id}: action ${ply} rolls back on replay`);
    g = r.state;
  }
}

export function readJsonl<T>(file: string): T[] {
  const raw = file.endsWith('.gz') ? gunzipSync(readFileSync(file)).toString('utf8') : readFileSync(file, 'utf8');
  return raw.split('\n').filter(l => l.trim()).map(l => JSON.parse(l) as T);
}

// ---------------------------------------------------------------- env states

/** The live run's env (config/train-epyc-3.yaml `env`): what the net is asked in self-play, evals and on the website. */
export const LIVE_FILTERS: EnvFilters = { hideRuneActions: true, autoPassOwnChain: false, legendPayment: true, autoAcceptFree: true,
  hideIdleAdds: true, dedupOptions: true, equipGuard: false };

export function liveEnv(filters: EnvFilters = LIVE_FILTERS): FactoredEnv { return new FactoredEnv({}, filters); }

/** The live env's factor options (FactoredEnv turns env.legendPayment into payment 'addSaving'). */
export const LIVE_FACTOR: FactorOptions = { payment: 'addSaving' };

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

/** The env state of a position in the live env. */
export function fstateAt(g: GameState, path: string[]): FState { return fstateWith(g, path, LIVE_FACTOR); }

export type FChoices = Choices & { node: FNode; map: number[] };

// ---------------------------------------------------------------- canonical state text

/** JSON with sorted object keys (insertion order is not game state). */
export function canon(x: unknown): string {
  if (x === null || typeof x !== 'object') return JSON.stringify(x) ?? 'null';
  if (Array.isArray(x)) return '[' + x.map(v => (v === undefined || typeof v === 'function' ? 'null' : canon(v))).join(',') + ']';
  const o = x as Record<string, unknown>;
  const keys = Object.keys(o).filter(k => o[k] !== undefined && typeof o[k] !== 'function').sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canon(o[k])).join(',') + '}';
}

export function sha(s: string | Uint8Array, n = 16): string { return createHash('sha256').update(s).digest('hex').slice(0, n); }

/** A short fingerprint of what a position is for the suite: who decides what among which options, and the public
 *  numbers. It changes when an engine change alters the position (then the position has to be verified again). */
export function positionPrint(g: GameState, actor: PlayerId, keys: string[]): string {
  const d = g.pending;
  return sha(canon({
    turn: g.turn, phase: g.phase, active: g.activePlayer, actor, kind: d?.kind, prompt: d?.prompt, inStep: !!d?.inStep,
    pts: g.players.map(p => p.points), hand: g.players.map(p => p.hand.length), deck: g.players.map(p => p.mainDeck.length),
    runes: g.players.map(p => p.runesInPlay.length), ready: g.players.map(p => p.runesInPlay.filter(id => !g.objects[id].exhausted).length),
    bf: g.battlefields.map(b => [b.controller, b.contested, b.scoredThisTurnBy]), chain: g.chain.length, showdown: g.showdown ? [g.showdown.battlefieldIndex, g.showdown.isCombat] : null,
    board: Object.values(g.objects).filter(o => o.zone === 'base' || o.zone === 'battlefield').map(o => [o.id, o.cardId, o.controller, o.zone, o.battlefieldIndex ?? -1, o.exhausted, o.damage]).sort(),
    myHand: g.players[actor].hand.map(id => g.objects[id].cardId).sort(),
    keys,
  }));
}

// ---------------------------------------------------------------- describing a position (for people)

/** A few lines that say what the decider sees: points, battlefields, bases, its hand, runes. Its own view only. */
export function describePosition(g: GameState, me: PlayerId): string[] {
  const opp = (1 - me) as PlayerId;
  const nm = (id: string) => g.cards[g.objects[id]?.cardId]?.name ?? '?';
  const unit = (id: string) => {
    const o = g.objects[id];
    let m: number | null = null;
    try { m = chars(g, id).might; } catch { /* not a unit */ }
    return `${nm(id)}${m !== null ? ` ${m}` : ''}${o.damage ? ` (-${o.damage})` : ''}${o.exhausted ? ' [exhausted]' : ''}${o.attachedTo ? ` on ${nm(o.attachedTo)}` : ''}`;
  };
  const who = (p: PlayerId | null) => (p === null ? 'nobody' : p === me ? 'me' : 'opponent');
  const out: string[] = [];
  out.push(`turn ${g.turn}, ${g.activePlayer === me ? 'my' : "the opponent's"} turn, points me ${g.players[me].points} - opponent ${g.players[opp].points} (to ${g.victoryScore})`);
  g.battlefields.forEach((b, i) => {
    const at = Object.values(g.objects).filter(o => o.zone === 'battlefield' && o.battlefieldIndex === i && o.id !== b.objId);
    const fd = Object.values(g.objects).filter(o => o.zone === 'facedown' && o.battlefieldIndex === i);
    out.push(`battlefield ${i} ${nm(b.objId)}: held by ${who(b.controller)}${b.scoredThisTurnBy.length ? `, scored this turn by ${b.scoredThisTurnBy.map(p => who(p)).join(' and ')}` : ''}`
      + `; mine: ${at.filter(o => o.controller === me).map(o => unit(o.id)).join(', ') || '-'}; theirs: ${at.filter(o => o.controller === opp).map(o => unit(o.id)).join(', ') || '-'}`
      + (fd.length ? `; face down: ${fd.map(o => (o.controller === me ? `mine (${nm(o.id)})` : 'theirs')).join(', ')}` : ''));
  });
  for (const p of [me, opp]) {
    const pl = g.players[p];
    const ready = pl.runesInPlay.filter(id => !g.objects[id].exhausted).length;
    out.push(`${p === me ? 'my' : 'their'} base: ${pl.base.map(unit).join(', ') || '-'}; runes ${ready} ready of ${pl.runesInPlay.length}; legend ${nm(pl.legend)}${g.objects[pl.legend]?.exhausted ? ' [exhausted]' : ''}`
      + (p === me ? `; hand: ${pl.hand.map(nm).join(', ') || '-'}` : `; hand: ${pl.hand.length} cards`));
  }
  if (g.chain.length) out.push(`chain: ${g.chain.map(c => `${c.label ?? nm(c.source)} (${who(c.controller)})`).join(' <- ')}`);
  if (g.showdown) out.push(`showdown at battlefield ${g.showdown.battlefieldIndex}${g.showdown.isCombat ? ` (combat, ${who(g.showdown.attacker ?? null)} attacks)` : ''}`);
  return out;
}

// ---------------------------------------------------------------- the suite file

export type Category = 'forced-win' | 'avoid-loss' | 'dominated' | 'value-won' | 'value-lost';
export const CATEGORIES: Category[] = ['forced-win', 'avoid-loss', 'dominated', 'value-won', 'value-lost'];

export interface SuitePosition {
  id: string;
  category: Category;
  game: string; ply: number; path: string[];
  actor: PlayerId; deck: string; opp: string; turn: number;
  kind: string; prompt: string;
  /** positionPrint() under the engine and env that verified it */
  print: string;
  /** the options of the live env, in its order */
  keys: string[]; labels: string[];
  /** policy test. `good`: options proved right; `bad`: options proved wrong (indices into keys); an option in neither
   *  is one the proofs did not settle. Both empty: a value-only position.
   *  test 'pick-good' (forced-win): the choice passes when it is in `good` (every option is settled there).
   *  test 'avoid-bad' (avoid-loss, dominated): the choice passes unless it is in `bad`; at least one option is in
   *  `good`, i.e. shown not to be bad, so a bad option is never better than something on offer. */
  good: number[]; bad: number[];
  test?: 'pick-good' | 'avoid-bad';
  /** value test: the sign the value must have for the decider (0: no claim) */
  value: -1 | 0 | 1;
  /** what was proved, one letter per option (Y yes, n no, ? not settled, - not asked): solve.ts W / L / S, and
   *  T / f / ? for "survives in at least one sampled world"; dominated: option -> the option that dominates it */
  proof: { W?: string; L?: string; S?: string; safeWorld?: string; dominatedBy?: Record<string, number>; line?: string[] };
  /** avoid-loss: 'certain' = every passing option is certain to survive to the horizon; 'some-world' = at least one of
   *  them only survives in a sampled world (it is not a certain loss, which is all the test needs) */
  strength?: 'certain' | 'some-world';
  reason: string;
  /** chance that a uniformly random option passes the policy test */
  pRandom: number;
  /** part of the fast subset */
  fast?: boolean;
}

export interface Suite {
  version: 1;
  created: string;
  /** the env the positions were verified under (the live run's filters) */
  env: EnvFilters;
  note: string;
  /** the decklists the games were played with (by name) */
  decks?: Record<string, DeckList>;
  games: Record<string, GameRec>;
  positions: SuitePosition[];
  /** decisions (any stage of a game) that are scored together with the same decision in the mirrored game: the seats
   *  exchanged, hence the battlefield slots exchanged (mirror.ts). The network's value and top option must not change */
  mirrors?: MirrorPosition[];
}

export interface MirrorPosition { id: string; game: string; ply: number; actor: PlayerId; deck: string; opp: string; turn: number; kind: string; n: number; fast?: boolean }

// suite-v2: suite-v1 carried over the engine audit of 2026-12 (carry.ts; docs/ai/position-suite.md section 11). suite-v1
// stays in the folder for the engine before it (main up to 0b1e972): its games do not replay on this one.
export const SUITE_FILE = join(ROOT, 'data', 'position-suite', 'suite-v2.json.gz');

export function loadSuite(file: string = SUITE_FILE): Suite {
  const raw = file.endsWith('.gz') ? gunzipSync(readFileSync(file)).toString('utf8') : readFileSync(file, 'utf8');
  const suite = JSON.parse(raw) as Suite;
  if (suite.decks) registerDecks(suite.decks);
  return suite;
}

/** Rebuild the game state of every position (one replay per game). */
export function suiteStates(suite: Suite, positions: SuitePosition[] = suite.positions): Map<string, GameState> {
  const out = new Map<string, GameState>();
  const byGame = new Map<string, SuitePosition[]>();
  for (const p of positions) { let a = byGame.get(p.game); if (!a) byGame.set(p.game, a = []); a.push(p); }
  for (const [gid, ps] of byGame) {
    const rec = suite.games[gid];
    if (!rec) throw new Error(`suite: game ${gid} is missing`);
    const plies = [...new Set(ps.map(p => p.ply))].sort((a, b) => a - b);
    const at = new Map<number, GameState>();
    replayMany(rec, plies, (ply, g) => at.set(ply, g));
    for (const p of ps) out.set(p.id, at.get(p.ply)!);
  }
  return out;
}
