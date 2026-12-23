// POSITION SUITE: the same game with the seats exchanged, built with the engine.
//
// A recorded game G (deck A in seat 0, deck B in seat 1, first player f) is played again as M: deck B in seat 0, deck A
// in seat 1, first player 1 - f, each deck in the order G's shuffle gave it, the same battlefield for each deck, the same
// random numbers, and every action of G with the players, object ids and battlefield slots exchanged. M is then the
// position G's players would be in had they sat the other way round. In 1v1 battlefield slot 0 is seat 0's battlefield
// (engine turn.ts chooseBattlefields), so M also has the two battlefield slots exchanged: for the player to decide it is
// the same position with "battlefield slot" relabelled, which must not change anything (Jonathon: battlefield position
// never matters). Nothing here edits a state by hand except one number, the random-number state of M's replay base
// (createGame with skipShuffle draws no shuffle numbers, so its generator starts four shuffles behind G's).
//
// How it is checked, at every step of the replay: the mirrored action is legal in M (validateAction), and afterwards the
// two games agree on the random-number state, the turn, the phase, who decides what kind of decision, the points, the
// sizes of every zone and the number of options, with the seats exchanged. The replay stops at the first step where
// that fails (MirrorDiverged): positions after it are not used.
import { applyAction, createGame, validateAction } from '../../src/engine/index.ts';
import type { Action, DeckList, GameState, ObjId, PlayerId } from '../../src/engine/types.ts';
import { startKnownTracking } from '../../src/engine/known.ts';
import { cardDb } from '../sim-lib.ts';
import { deckByName, newGame, type GameRec } from './lib.ts';

export class MirrorDiverged extends Error { constructor(public ply: number, why: string) { super(`mirror diverged at action ${ply}: ${why}`); } }

const other = (p: number): PlayerId => (1 - p) as PlayerId;
const num = (id: ObjId) => Number(id.slice(1));

export interface MirrorStart { g: GameState; m: GameState; toM: Map<ObjId, ObjId>; firstNew: number }

/** The first states of a recorded game and of its mirror, and the object-id map from the game to the mirror. */
export function mirrorStart(rec: Pick<GameRec, 'seed' | 'decks' | 'firstPlayer' | 'manualPay'>): MirrorStart {
  const g = newGame(rec);
  if (g.players.length !== 2 || g.battlefields.length !== 2) throw new Error('mirror: 1v1 only');
  const decks = [deckByName(rec.decks[0]).deck, deckByName(rec.decks[1]).deck];
  // the objects of each seat in creation order: legend, champion, main deck (in shuffled order), runes, battlefields
  const own = [0, 1].map(p => Object.values(g.objects).filter(o => o.owner === p).map(o => o.id).sort((a, b) => num(a) - num(b)));
  const parts = [0, 1].map(p => {
    const d = decks[p], ids = own[p];
    const nMain = d.main.length, nRunes = d.runes.length, nBf = d.battlefields.length;
    if (ids.length !== 2 + nMain + nRunes + nBf + (d.extraLegends?.length ?? 0)) throw new Error('mirror: unexpected object count');
    return { head: ids.slice(0, 2), main: ids.slice(2, 2 + nMain), runes: ids.slice(2 + nMain, 2 + nMain + nRunes), bfs: ids.slice(2 + nMain + nRunes, 2 + nMain + nRunes + nBf), rest: ids.slice(2 + nMain + nRunes + nBf) };
  });
  // which of its three battlefields each seat drew: the index is the random number, the same in the mirror
  const pick = [0, 1].map(p => parts[p].bfs.indexOf(g.battlefields[p].objId));
  if (pick.some(i => i < 0)) throw new Error('mirror: battlefield pick not found');
  const cardOf = (id: ObjId) => g.objects[id].cardId;
  // mirror seat s holds the deck of seat 1 - s; it draws index pick[s], which must be that deck's own battlefield
  const mirrorDeck = (s: number): { deck: DeckList; bfPerm: number[] } => {
    const p = 1 - s, d = decks[p];
    const perm = d.battlefields.map((_, i) => i);
    [perm[pick[s]], perm[pick[p]]] = [perm[pick[p]], perm[pick[s]]];
    return { deck: { ...d, main: parts[p].main.map(cardOf), runes: parts[p].runes.map(cardOf), battlefields: perm.map(i => cardOf(parts[p].bfs[i])) }, bfPerm: perm };
  };
  const md = [mirrorDeck(0), mirrorDeck(1)];
  let m = createGame({ seed: rec.seed, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: other(rec.firstPlayer), enforceBanlist: false, skipShuffle: true,
    players: [{ name: rec.decks[1], deck: md[0].deck }, { name: rec.decks[0], deck: md[1].deck }],
    ...(rec.manualPay?.some(x => x) ? { manualPay: [!!rec.manualPay[1], !!rec.manualPay[0]] } : {}) });
  // the one hand edit: the mirror's replay base gets the game's random-number state (after the game's four shuffles)
  const gb = g.ex.unit?.base, mb = m.ex.unit?.base;
  if (!gb || !mb) throw new Error('mirror: the game does not start inside the mulligan');
  m = { ...m, rng: g.rng, ex: { ...m.ex, unit: { base: { ...mb, rng: gb.rng }, actions: m.ex.unit!.actions } } };
  startKnownTracking(m);
  // object ids: seat p's k-th object is the mirror's seat (1 - p)'s k-th, battlefields by the permutation
  const mOwn = [0, 1].map(s => Object.values(m.objects).filter(o => o.owner === s).map(o => o.id).sort((a, b) => num(a) - num(b)));
  const toM = new Map<ObjId, ObjId>();
  for (const p of [0, 1]) {
    const s = 1 - p, gi = own[p], mi = mOwn[s];
    if (gi.length !== mi.length) throw new Error('mirror: object counts differ');
    const bf0 = gi.indexOf(parts[p].bfs[0]);
    gi.forEach((id, k) => {
      const j = k - bf0;
      // the game's battlefield j sits at the mirror's index i where perm[i] === j
      const k2 = j >= 0 && j < parts[p].bfs.length ? bf0 + md[s].bfPerm.indexOf(j) : k;
      toM.set(id, mi[k2]);
    });
  }
  for (const [a, b] of toM) if (g.objects[a].cardId !== m.objects[b].cardId) throw new Error(`mirror: object ${a} maps to another card`);
  return { g, m, toM, firstNew: g.nextObj };
}

const mapId = (toM: Map<ObjId, ObjId>, id: string): string => toM.get(id) ?? id;
const mapToken = (toM: Map<ObjId, ObjId>, s: string): string => (/^o\d+$/.test(s) ? mapId(toM, s) : s.replace(/\bo\d+\b/g, x => mapId(toM, x)));
const SLOT_KEYS = new Set(['to', 'destination', 'battlefieldIndex']);
const BF_DECISIONS = new Set(['chooseBattlefield', 'chooseShowdown', 'chooseDestination', 'chooseOpponent']);   // answers '0' / '1' name a slot or a player

/** An action of the game as the mirror's action: players, object ids and battlefield slots exchanged. `kind`: the
 *  kind of the decision it answers (answers that name a battlefield slot are exchanged too). */
export function mirrorAction(a: Action, toM: Map<ObjId, ObjId>, kind?: string): Action {
  const walk = (x: unknown, key?: string): unknown => {
    if (typeof x === 'string') return mapToken(toM, x);
    if (typeof x === 'number') return key === 'player' ? 1 - x : key && SLOT_KEYS.has(key) && (x === 0 || x === 1) ? 1 - x : x;
    if (Array.isArray(x)) return x.map(v => walk(v, key));
    if (x && typeof x === 'object') { const o: Record<string, unknown> = {}; for (const [k, v] of Object.entries(x)) o[mapToken(toM, k)] = walk(v, k); return o; }
    return x;
  };
  const b = walk(a) as Action;
  if (b.type === 'choose' && kind && BF_DECISIONS.has(kind)) b.optionIds = b.optionIds.map(id => (id === '0' ? '1' : id === '1' ? '0' : id));
  return b;
}

const swapSlotWords = (label: string): string => label.replace(/battlefield ([01])\b/g, (_x, d) => `battlefield ${1 - Number(d)}`);

/** An action of the game as the mirror's action, given both states. An answer to an in-step decision is matched by
 *  what the option is (the objects it names, its label), not by its id: ids that are positions in a list (the order of
 *  triggers), player numbers or battlefield slots are not the same in the mirror. */
export function mirrorActionIn(a: Action, g: GameState, m: GameState, toM: Map<ObjId, ObjId>): Action {
  const d = g.pending, dm = m.pending;
  if (a.type !== 'choose' || !d?.options?.length || !dm?.options?.length || d.kind === 'payment') return mirrorAction(a, toM, d?.kind);
  const sigG = (o: { id: string; label: string; objIds?: ObjId[] }) => `${(o.objIds ?? []).map(x => mapId(toM, x)).sort().join(',')}|${swapSlotWords(o.label)}`;
  const sigM = (o: { id: string; label: string; objIds?: ObjId[] }) => `${(o.objIds ?? []).slice().sort().join(',')}|${o.label}`;
  const used = new Set<number>();
  const ids: string[] = [];
  for (const id of a.optionIds) {
    const o = d.options.find(x => x.id === id);
    if (!o) return mirrorAction(a, toM, d.kind);
    const want = sigG(o);
    const j = dm.options.findIndex((x, k) => !used.has(k) && sigM(x) === want);
    if (j < 0) return mirrorAction(a, toM, d.kind);   // no option of that description: the generic mapping (then validated)
    used.add(j); ids.push(dm.options[j].id);
  }
  const b = mirrorAction(a, toM, undefined) as Extract<Action, { type: 'choose' }>;
  b.optionIds = ids;
  return b;
}

/** A sub-choice id of the factored env in the mirror ("move:1" names a battlefield slot). */
export function mirrorSubId(id: string, toM: Map<ObjId, ObjId>): string {
  const mv = /^move:(\d)$/.exec(id);
  if (mv) return `move:${1 - Number(mv[1])}`;
  return mapToken(toM, id);
}

/** What both games must agree on, from one seat's side. */
function sideView(s: GameState, flip: boolean): string {
  const P = (p: number | null | undefined) => (p === null || p === undefined ? p : flip ? 1 - p : p);
  const pl = flip ? [s.players[1], s.players[0]] : s.players;
  const bf = flip ? [s.battlefields[1], s.battlefields[0]] : s.battlefields;
  return JSON.stringify({ rng: s.rng, turn: s.turn, phase: s.phase, active: P(s.activePlayer), winner: P(s.winner), pending: s.pending ? [s.pending.kind, P(s.pending.player), !!s.pending.inStep, s.pending.options?.length ?? 0] : null,
    chain: s.chain.map(c => [c.kind, P(c.controller)]), showdown: s.showdown ? [flip ? 1 - s.showdown.battlefieldIndex : s.showdown.battlefieldIndex, s.showdown.isCombat, P(s.showdown.focus)] : null,
    players: pl.map(p => [p.points, p.hand.length, p.mainDeck.length, p.runeDeck.length, p.runesInPlay.length, p.trash.length, p.banishment.length, p.base.length, p.pool.energy, p.xp]),
    bf: bf.map(b => [P(b.controller), b.contested, b.scoredThisTurnBy.map(x => P(x)).sort()]), nObj: Object.keys(s.objects).length, next: s.nextObj });
}

/** Replay a game and its mirror in step; `at(ply, g, m, toM)` is called with the states before action `ply` for every
 *  ply in `plies` (ascending; ply 0 is skipped: the mirror's first state is only consistent after its first action).
 *  Throws MirrorDiverged at the first step where the two games no longer agree. */
export function mirrorReplay(rec: GameRec, plies: number[], at: (ply: number, g: GameState, m: GameState, toM: Map<ObjId, ObjId>) => void): void {
  const st = mirrorStart(rec);
  let { g, m } = st;
  const toM = st.toM;
  let k = 0;
  for (let ply = 0; k < plies.length; ply++) {
    while (k < plies.length && plies[k] === ply) { if (ply > 0) at(ply, g, m, toM); k++; }
    if (k >= plies.length) break;
    if (ply >= rec.actions.length) throw new Error(`mirror: ply ${plies[k]} is past the end of game ${rec.id}`);
    const a = rec.actions[ply];
    const b = mirrorActionIn(a, g, m, toM);
    const bad = validateAction(m, b);
    if (bad) throw new MirrorDiverged(ply, `the mirrored action is not legal (${bad})`);
    g = applyAction(g, a).state;
    const r = applyAction(m, b);
    if (r.events[0]?.type === 'rollback') throw new MirrorDiverged(ply, 'the mirrored action rolls back');
    m = r.state;
    if (sideView(g, false) !== sideView(m, true)) throw new MirrorDiverged(ply, 'the two games no longer agree');
  }
}

// ---------------------------------------------------------------- what the mirror must look like to the encoder

import { bfSlotColumns, ENTITY, GLOBAL, type Observation } from '../../src/ai/encode/index.ts';

/** Is `b` (the mirror's observation, from the mirrored player) exactly `a` (the game's) with the two battlefield slots
 *  relabelled? Global: the slot-indexed columns exchanged. Entities: the same rows as a set, with the location columns
 *  exchanged and the `order` column left out (the battlefield rows come first in slot order, so they trade places).
 *  This is what python/riftzero/train.py BfSwap does to a training sample (train.bfSwapProb). */
export function slotSwapEqual(a: Observation, b: Observation): boolean {
  const cols = bfSlotColumns();
  if (a.nEntities !== b.nEntities) return false;
  const ga = Float32Array.from(a.global);
  for (let k = 0; k < cols.global[0].length; k++) { const x = ga[cols.global[0][k]]; ga[cols.global[0][k]] = ga[cols.global[1][k]]; ga[cols.global[1][k]] = x; }
  for (let i = 0; i < GLOBAL.dim; i++) if (ga[i] !== b.global[i]) return false;
  const F = ENTITY.dim, ord = ENTITY.at.order;
  const rows = (o: Observation, swap: boolean): string[] => {
    const out: string[] = [];
    for (let r = 0; r < o.nEntities; r++) {
      const row = Array.from(o.entities.subarray(r * F, (r + 1) * F));
      if (swap) for (let k = 0; k < cols.entity[0].length; k++) { const x = row[cols.entity[0][k]]; row[cols.entity[0][k]] = row[cols.entity[1][k]]; row[cols.entity[1][k]] = x; }
      row[ord] = 0;
      out.push(`${o.cardIdx[r]}|${row.join(',')}`);
    }
    return out.sort();
  };
  const ra = rows(a, true), rb = rows(b, false);
  return ra.every((x, i) => x === rb[i]);
}

import type { Choices } from '../../src/ai/selfplay/env.ts';
import type { FChoices } from './lib.ts';

/** For each option of the game's decision, the index of the same option in the mirror's decision (null: an option has
 *  no counterpart, so the two decisions are not the same list). */
export function mirrorOptions(g: GameState, m: GameState, ch: Choices, chM: Choices, toM: Map<ObjId, ObjId>): number[] | null {
  if (ch.n !== chM.n) return null;
  const f = ch as FChoices;
  const out: number[] = [];
  for (let i = 0; i < ch.n; i++) {
    const o = f.node.choice.options[f.map[i]];
    const key = o.action ? JSON.stringify(mirrorActionIn(o.action, g, m, toM)) : `${f.node.choice.kind}:${f.node.choice.step}:${mirrorSubId(o.id, toM)}`;
    const j = chM.keys.indexOf(key);
    if (j < 0 || out.includes(j)) return null;
    out.push(j);
  }
  return out;
}
