// SELFPLAY: behaviour telemetry (config `telemetry.behaviour`, default off; pipeline audit 2026-11-30, "suggested
// order" item 1). A GameObserver (game.ts) that watches the real game, never the search, and counts per seat:
//   attacks      moves into a battlefield the mover does not control, split by what was there before the move:
//                fd = an opposing facedown card (with or without units), def = opposing units only, empty = neither;
//                each as [moves, conquered, moves with more might, conquered of those]. "Conquered" = the mover gained
//                control of that battlefield later in the same turn (engine `controlGained`), before moving in there
//                again. Might = the mover's units there plus the moved ones against the opposing units there, at the
//                decision (facedown cards count 0); "more" = strictly more.
//   equips       Equip activations (engine ability 900), and runesByTurn: runes in play at the end of each own turn
//   leaveHeld6   standard moves that take units out of a battlefield the mover controls while it has 6+ points;
//                leaveHeld6Emptied: of those, the mover had no unit left there right after
//   may          optional ("you may") prompts by source card name: [offered, accepted]. Gloomist (Vex's legend draw)
//                is the one the audit measured; the others come free.
//   adds         standalone Add activations (a player's own activate action, not auto-pay) by card name, bare rune
//                abilities (950/951) apart in runeAdds; addRes = resources those non-rune activations put in the pool;
//                addUnspent = the player's pool left at the end of that turn, capped by addRes of the turn (an upper
//                estimate of what was never spent: pools empty at the end of every turn)
//   strategy probes (2026-12-01; diagnosis only, never a training signal: they say whether self-play finds a deck's
//   real plan by itself, e.g. Jonathon's Rek'Sai: see the legend's reveal before spending, double-conquer and pull back)
//   scored       conquer / hold events (CR 469-471), replaced ones included
//   conquerTurns own turns with 0 / 1 / 2+ conquers
//   firstAct     own turns whose first move-or-play was a standard move / a card played from hand (not by an effect),
//                or neither
//   mayEnergy    optional prompts by source card name: [offered, sum of energy available, offered with 0-1 energy];
//                energy = ready runes + the player's pool (a rough "could it pay for what comes next")
//
// Observe only: the observer reads states and events and never calls anything that changes a game state or draws a
// random number (tests/ai/selfplay/telemetry.test.ts plays the same games with it on and off).
import type { GameEvent, GameState, ObjId, PlayerId } from '../../engine/types.ts';
import { mightOr0, withCharsMemo } from '../../engine/chars.ts';
import { unitsAtLoc } from '../../engine/actions.ts';
import type { GameObserver, GameResult } from './game.ts';

export type AttackKind = 'fd' | 'def' | 'empty';

export interface SeatBehaviour {
  /** own turns completed */
  turns: number;
  attacks: Record<AttackKind, [number, number, number, number]>;
  equips: number;
  runesByTurn: number[];
  leaveHeld6: number;
  leaveHeld6Emptied: number;
  may: Record<string, [number, number]>;
  adds: Record<string, number>;
  runeAdds: number;
  addRes: number;
  addUnspent: number;
  scored: { conquer: number; hold: number };
  conquerTurns: [number, number, number];
  firstAct: { move: number; play: number; none: number };
  mayEnergy: Record<string, [number, number, number]>;
}

export interface BehaviourLine {
  t: number;
  /** self, best, bot or searchai (opponents.ts) */
  opp: string;
  /** the net's seat against a fixed opponent; null in self-play (both seats are the net) */
  netSeat: PlayerId | null;
  /** the seat that took the first turn (the game's firstPlayer). The first player wins about 60% of self-play games,
   *  so a deck table that ignores it carries that as noise. null only for a result without its setup */
  first: PlayerId | null;
  status: GameResult['status'];
  winner: PlayerId | null;
  turns: number;
  seats: (SeatBehaviour & { deck: string; who: string; result: 'win' | 'loss' | 'draw' | 'timeout' })[];
}

const newSeat = (): SeatBehaviour => ({
  turns: 0, attacks: { fd: [0, 0, 0, 0], def: [0, 0, 0, 0], empty: [0, 0, 0, 0] }, equips: 0, runesByTurn: [],
  leaveHeld6: 0, leaveHeld6Emptied: 0, may: {}, adds: {}, runeAdds: 0, addRes: 0, addUnspent: 0,
  scored: { conquer: 0, hold: 0 }, conquerTurns: [0, 0, 0], firstAct: { move: 0, play: 0, none: 0 }, mayEnergy: {},
});

/** Ready runes plus the player's pool. */
function energyAvailable(g: GameState, p: PlayerId): number {
  let n = poolTotal(g, p);
  for (const r of g.players[p].runesInPlay) if (g.objects[r] && !g.objects[r].exhausted) n++;
  return n;
}

/** The events the last engine action added. An action that continues a suspended play (pending.inStep) replays the
 *  whole unit from its base, so its state's lastEvents start with the events already reported; the engine slices them
 *  off at `ex.unitEvents` (src/engine/game.ts applyAction), and so does this. */
export function newEvents(before: GameState, after: GameState): GameEvent[] {
  const ev = after.ex.lastEvents ?? [];
  if (ev[0]?.type === 'rollback') return [];
  const from = before.pending?.inStep && before.ex.unit ? ((before.ex as { unitEvents?: number }).unitEvents ?? 0) : 0;
  return ev.slice(from);
}

function poolTotal(g: GameState, p: PlayerId): number {
  const pl = g.players[p];
  let n = pl.pool.energy;
  for (const v of Object.values(pl.pool.power)) n += v ?? 0;
  for (const r of pl.poolRestricted ?? []) n += r.amount;
  return n;
}

function cardName(g: GameState, id: ObjId | undefined): string {
  const o = id ? g.objects[id] : undefined;
  return (o && g.cards[o.cardId]?.name) ?? '?';
}

/** 'yes' answers to an optional prompt: an engine choose action with optionIds ['yes'] (its JSON key), or a factored
 *  sub-choice key ending in ':yes'. */
function isYes(key: string): boolean {
  if (key.startsWith('{')) { try { const a = JSON.parse(key) as { optionIds?: string[] }; return !!a.optionIds?.includes('yes'); } catch { return false; } }
  return /(^|:)yes$/.test(key);
}

interface OpenAttack { kind: AttackKind; more: boolean }

export class BehaviourObserver implements GameObserver {
  readonly seats: [SeatBehaviour, SeatBehaviour] = [newSeat(), newSeat()];
  /** "<player>:<bf>" → the latest move into that battlefield this turn, not yet conquered */
  private open = new Map<string, OpenAttack>();
  /** resources standalone Adds put in each player's pool this turn */
  private addedThisTurn = [0, 0];
  /** conquers by the turn player this turn, and what it did first (move or play) */
  private conquersThisTurn = 0;
  private firstThisTurn: 'move' | 'play' | null = null;

  step(before: GameState, after: GameState, key: string): void {
    const pd = before.pending;
    if (pd?.kind === 'optional' && (pd.player === 0 || pd.player === 1)) {
      const row = (this.seats[pd.player].may[cardName(before, pd.source)] ??= [0, 0]);
      row[0]++; if (isYes(key)) row[1]++;
      const e = (this.seats[pd.player].mayEnergy[cardName(before, pd.source)] ??= [0, 0, 0]);
      const n = energyAvailable(before, pd.player);
      e[0]++; e[1] += n; if (n <= 1) e[2]++;
    }
    const ev = newEvents(before, after);
    for (let i = 0; i < ev.length; i++) {
      const e = ev[i];
      const p = e.player as 0 | 1;
      if ((e.type === 'conquer' || e.type === 'hold') && (p === 0 || p === 1)) {
        this.seats[p].scored[e.type]++;
        if (e.type === 'conquer' && p === before.activePlayer) this.conquersThisTurn++;
      }
      if (p === before.activePlayer && this.firstThisTurn === null) {
        if (e.type === 'standardMove') this.firstThisTurn = 'move';
        else if (e.type === 'play' && !e.byEffect && !e.token && e.from === 'hand') this.firstThisTurn = 'play';
      }
      if (e.type === 'standardMove' && (p === 0 || p === 1)) this.move(before, after, p, e.units as ObjId[], e.to as number | 'base');
      else if (e.type === 'controlGained' && (p === 0 || p === 1)) {
        const k = `${p}:${e.bf}`, a = this.open.get(k);
        if (a) { const row = this.seats[p].attacks[a.kind]; row[1]++; if (a.more) row[3]++; this.open.delete(k); }
      } else if (e.type === 'activated' && typeof e.index === 'number' && (p === 0 || p === 1)) {
        const s = this.seats[p];
        if (e.index === 900) s.equips++;
        if (!e.isAdd) continue;
        if (e.index === 950 || e.index === 951) { s.runeAdds++; continue; }
        const name = cardName(after, e.obj as ObjId) !== '?' ? cardName(after, e.obj as ObjId) : cardName(before, e.obj as ObjId);
        s.adds[name] = (s.adds[name] ?? 0) + 1;
        // the Add resolves at once (CR 429.2): its `add` events follow before the next activation
        for (let j = i + 1; j < ev.length && ev[j].type !== 'activated'; j++) {
          const a = ev[j];
          if (a.type !== 'add' || a.player !== p || (a.source != null && a.source !== e.obj)) continue;
          const n = Number(a.energy ?? 0) + ((a.power as unknown[] | undefined)?.length ?? 0);
          s.addRes += n; this.addedThisTurn[p] += n;
        }
      }
    }
    if (after.turn !== before.turn && before.turn >= 1) this.endTurn(before);
  }

  private move(before: GameState, after: GameState, p: 0 | 1, units: ObjId[], to: number | 'base') {
    const s = this.seats[p];
    // leaving a battlefield the mover controls at 6+ points
    if (before.players[p].points >= 6) {
      const from = new Set<number>();
      for (const u of units) { const o = before.objects[u]; if (o?.zone === 'battlefield' && o.battlefieldIndex !== undefined && o.battlefieldIndex !== to) from.add(o.battlefieldIndex); }
      for (const j of from) {
        if (before.battlefields[j]?.controller !== p) continue;
        s.leaveHeld6++;
        const left = withCharsMemo(after, () => unitsAtLoc(after, j).some(u => after.objects[u].controller === p));
        if (!left) s.leaveHeld6Emptied++;
      }
    }
    if (to === 'base' || typeof to !== 'number') return;
    const bf = before.battlefields[to];
    if (!bf || bf.controller === p) return;
    let fd = false;
    for (const id in before.objects) { const o = before.objects[id]; if (o.zone === 'facedown' && o.battlefieldIndex === to && o.controller !== p) { fd = true; break; } }
    const { mine, theirs, opp } = withCharsMemo(before, () => {
      let mine = 0, theirs = 0, opp = 0;
      const moved = new Set(units);
      for (const u of unitsAtLoc(before, to)) {
        if (moved.has(u)) continue;
        if (before.objects[u].controller === p) mine += mightOr0(before, u); else { theirs += mightOr0(before, u); opp++; }
      }
      for (const u of units) if (before.objects[u]) mine += mightOr0(before, u);
      return { mine, theirs, opp };
    });
    const kind: AttackKind = fd ? 'fd' : opp > 0 ? 'def' : 'empty';
    const more = mine > theirs;
    const row = s.attacks[kind];
    row[0]++; if (more) row[2]++;
    this.open.set(`${p}:${to}`, { kind, more });
  }

  private endTurn(before: GameState) {
    const p = before.activePlayer;
    if (p === 0 || p === 1) {
      const s = this.seats[p]; s.turns++; s.runesByTurn.push(before.players[p].runesInPlay.length);
      s.conquerTurns[Math.min(2, this.conquersThisTurn)]++;
      s.firstAct[this.firstThisTurn ?? 'none']++;
    }
    this.conquersThisTurn = 0; this.firstThisTurn = null;
    for (const q of [0, 1] as const) {
      if (this.addedThisTurn[q] > 0) this.seats[q].addUnspent += Math.min(poolTotal(before, q), this.addedThisTurn[q]);
      this.addedThisTurn[q] = 0;
    }
    this.open.clear();
  }

  /** The JSONL line for a finished game. `who` names each seat's player (nn, bot, searchai, best). */
  line(r: GameResult, o: { opp: string; netSeat: PlayerId | null; who: [string, string]; t?: number }): BehaviourLine {
    const res = (p: number) => r.status === 'timeout' ? 'timeout' as const : r.winner === null ? 'draw' as const : r.winner === p ? 'win' as const : 'loss' as const;
    return {
      t: o.t ?? Date.now() / 1000, opp: o.opp, netSeat: o.netSeat, first: r.repro?.firstPlayer ?? null, status: r.status, winner: r.winner, turns: r.turns,
      seats: this.seats.map((s, p) => ({ deck: r.decks[p], who: o.who[p], result: res(p), ...s })),
    };
  }
}
