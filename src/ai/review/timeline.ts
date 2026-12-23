// SITE-REVIEW: the graph and the swings (docs/ai/page-review.md). Pure functions of a game record and the bot's own
// estimates: the game is replayed (the engine is deterministic) and nothing is searched or evaluated here.
//
// A graph point is one decision of the bot: your chance is 1 − the win estimate its search gave (the number the game
// log shows beside each of its moves). The last point is the result. A segment is the stretch between two consecutive
// searched points (an estimate made without a search is a different, noisier number: it is kept as a point and left
// out of the line); a swing is a segment that holds at least one real decision of yours, and the list takes the largest
// changes in either direction. A change is not a verdict: it also holds the cards drawn in between and the search's own noise.
import type { Action, CardDef, CardId, GameEvent, GameState, PlayerId } from '../../engine/types.ts';
import { applyAction, createGame, getView } from '../../engine/index.ts';
import { startKnownTracking } from '../../engine/known.ts';
import { labelAction } from '../coach/labels.ts';
import { FactoredEnv, isRuneAction, type FState } from '../selfplay/factored-env.ts';
import { TRAINING_FILTERS } from '../selfplay/nn-evaluator.ts';
import type { Choices } from '../selfplay/env.ts';
import type { FNode } from '../env/factored.ts';
import type { GameRecord } from '../../net/record.ts';
import type { Estimate, GraphPoint, Happening, ReviewInput, Segment, Timeline, TurnMark, YourDecision } from './types.ts';

export type FChoices = Choices & { node: FNode; map: number[] };

/** card text that gives points other than by conquering and holding (tools/position-suite/mine.ts hasExtraPoints) */
export const EXTRA_POINTS = /scores? \d+ points?|gains? \d+ points?/i;

/** One applied action of the record. */
export interface Step {
  at: number; action: Action; before: GameState; after: GameState; events: GameEvent[];
  /** the log entries this action added: [logFrom, logTo) */
  logFrom: number; logTo: number;
  /** the engine undid it (a rollback), or the player took the play back (cancel): not part of the game */
  voided: boolean;
}
export interface Replay { start: GameState; steps: Step[]; final: GameState }

/** The first state of a recorded game. `known`: with the seen-card memory on (bookkeeping only: the game is the same).
 *  `you`: the seats are named "Player" (you) and "Bot" instead of the record's names, so no name a person typed is in
 *  any log line or label of the review (names are labels only: the game is the same). */
export function startOf(record: GameRecord, cards: Record<CardId, CardDef>, known = true, you?: PlayerId): GameState {
  const players = you === undefined ? record.setup.players : record.setup.players.map((p, i) => ({ ...p, name: i === you ? SEAT_YOU : SEAT_BOT }));
  const g = createGame({ ...record.setup, players, cardDb: cards });
  if (known) startKnownTracking(g);
  return g;
}
export const SEAT_YOU = 'Player', SEAT_BOT = 'Bot';

/** Replay a record. Stops quietly at an action the engine refuses (a record cut short still gives its first part). */
export function replayGame(record: GameRecord, cards: Record<CardId, CardDef>, known = true, you?: PlayerId): Replay {
  const start = startOf(record, cards, known, you);
  const steps: Step[] = [];
  let g = start;
  /** per player: where their play in progress started (index into steps), -1 when none */
  const unitStart = [-1, -1];
  for (let at = 0; at < record.actions.length; at++) {
    const action = record.actions[at];
    let r: { state: GameState; events: GameEvent[] };
    try { r = applyAction(g, action); } catch { break; }
    const p = action.player;
    const undone = action.type === 'cancel' || r.events[0]?.type === 'rollback';
    const step: Step = { at, action, before: g, after: r.state, events: r.events, logFrom: g.log.length, logTo: r.state.log.length, voided: undone };
    if (!g.pending?.inStep && action.type !== 'cancel') unitStart[p] = at;
    if (undone && unitStart[p] >= 0) { for (let k = unitStart[p]; k < at; k++) if (steps[k].action.player === p) steps[k].voided = true; }
    if (undone) unitStart[p] = -1;
    steps.push(step);
    g = r.state;
  }
  return { start, steps, final: g };
}

/** The state before action `at` of the record (the position a "Play it again from here" starts in). */
export function stateAt(record: GameRecord, cards: Record<CardId, CardDef>, at: number, known = true): GameState {
  let g = startOf(record, cards, known);
  for (let i = 0; i < at && i < record.actions.length; i++) g = applyAction(g, record.actions[i]).state;
  return g;
}

// ---------------------------------------------------------------- your decisions

const canon = (x: unknown): string => {
  if (x === null || typeof x !== 'object') return JSON.stringify(x) ?? 'null';
  if (Array.isArray(x)) return '[' + x.map(canon).join(',') + ']';
  const o = x as Record<string, unknown>;
  return '{' + Object.keys(o).filter(k => o[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canon(o[k])).join(',') + '}';
};
/** The same engine action (key order, and the order of the units of a move, do not matter). */
export function sameAction(a: Action, b: Action): boolean {
  if (a.type !== b.type || a.player !== b.player) return false;
  if (a.type === 'move' && b.type === 'move') return a.to === b.to && a.units.slice().sort().join() === b.units.slice().sort().join();
  return canon(a) === canon(b);
}

/** The env the net is asked in: the self-play move filters (src/ai/selfplay/nn-evaluator.ts TRAINING_FILTERS). */
export const reviewEnv = (): FactoredEnv => new FactoredEnv({}, TRAINING_FILTERS);
const noDedupEnv = (): FactoredEnv => new FactoredEnv({}, { ...TRAINING_FILTERS, dedupOptions: false });

export interface Offered { s: FState; ch: FChoices; labels: string[] }
export function offered(env: FactoredEnv, g: GameState, p: PlayerId): Offered {
  const s = env.root(g);
  const ch = env.choices(s, p) as FChoices;
  const labels = ch.n ? ch.map.map(i => { const o = ch.node.choice.options[i]; return o.action ? labelAction(g, o.action, g.pending) : o.label; }) : [];
  return { s, ch, labels };
}

/** Which offered option the played action is (index into the choices), or -1 when the net is not offered it: a rune
 *  tapped by hand, or a variant the action layer leaves out. A copy of an offered option (the move filters merge
 *  options that are identical from the actor's view) counts as that option. */
export function playedIndex(off: Offered, g: GameState, a: Action): number {
  const { ch } = off;
  for (let i = 0; i < ch.n; i++) { const o = ch.node.choice.options[ch.map[i]]; if (o.action && sameAction(o.action, a)) return i; }
  if (a.type === 'move') { const k = ch.map.findIndex(i => ch.node.choice.options[i].id === `move:${a.to}`); if (k >= 0) return k; }
  // a merged twin: the option that was offered in its place has the same label
  let label: string;
  try { label = labelAction(g, a, g.pending); } catch { return -1; }
  const full = offered(noDedupEnv(), g, a.player);
  const there = full.ch.n ? full.ch.map.some(i => { const o = full.ch.node.choice.options[i]; return !!o.action && sameAction(o.action, a); }) : false;
  if (!there) return -1;
  return off.labels.indexOf(label);
}

// ---------------------------------------------------------------- the timeline

const nameOf = (g: GameState, id: string | undefined) => (id && g.cards[g.objects[id]?.cardId]?.name) || '?';

/** The game log as your seat was shown it at the end (getView's log), one line per entry, with the bot's estimates
 *  beside its moves as on the page. The replay names the seats "Player" and "Bot" (startOf). */
export function seatLog(rep: Replay, you: PlayerId, estimates: Estimate[]): { lines: string[]; byStep: [number, number][] } {
  const view = getView(rep.final, you);
  const est = new Map(estimates.filter(e => e.seat !== you).map(e => [e.at, e]));
  const lines: string[] = [], byStep: [number, number][] = [];
  // (what the log held before the first action: the battlefields, who goes first)
  for (let k = 0; k < rep.start.log.length; k++) { const e = view.state.log[k]; if (e) lines.push(`[T${e.turn}] ${e.text}`); }
  for (const st of rep.steps) {
    const from = lines.length;
    for (let k = st.logFrom; k < st.logTo; k++) { const e = view.state.log[k]; if (e) lines.push(`[T${e.turn}] ${e.text}`); }
    const e = est.get(st.at);
    if (e && st.after !== st.before) lines.push(`[T${st.after.turn}] Bot's estimate before this move: ${Math.round(100 * e.winProb)}% for the bot (${e.mode === 'search' ? `${e.sims} simulations` : 'policy only'})`);
    byStep.push([from, lines.length]);
  }
  return { lines, byStep };
}

export function buildTimeline(input: ReviewInput, cards: Record<CardId, CardDef>, o: { swings?: number } = {}, rep: Replay = replayGame(input.record, cards, true, input.you)): { timeline: Timeline; log: string[]; replay: Replay } {
  const { record, you } = input;
  const bot = (1 - you) as PlayerId;
  const { steps, final } = rep;
  const env = reviewEnv();
  const { lines, byStep } = seatLog(rep, you, input.estimates);

  // graph points: the bot's estimates that belong to an applied action of this record, then the result
  const points: GraphPoint[] = [];
  for (const e of input.estimates) {
    if (e.seat !== bot || !(e.at >= 0 && e.at < steps.length) || !Number.isFinite(e.winProb)) continue;
    if (points.length && points[points.length - 1].at >= e.at) continue;
    points.push({ at: e.at, turn: e.turn, you: 1 - e.winProb, kind: 'estimate', searched: e.mode === 'search' });
  }
  if (final.winner !== null && steps.length === record.actions.length) points.push({ at: steps.length, turn: final.turn, you: final.winner === you ? 1 : 0, kind: 'result', searched: true });
  // with no searched estimate at all (a bot set to its policy alone) the line is what there is
  if (points.filter(p => p.kind === 'estimate' && p.searched).length < 2) for (const p of points) p.searched = true;

  const turns: TurnMark[] = [];
  let lastTurn = -1;
  for (const st of steps) if (st.before.turn !== lastTurn && st.before.turn >= 1) { lastTurn = st.before.turn; turns.push({ turn: st.before.turn, at: st.at, active: st.before.activePlayer }); }

  // your real decisions
  const decisions: YourDecision[] = [];
  const decisionAt = new Map<number, number>();
  for (const st of steps) {
    const a = st.action;
    if (a.player !== you || st.voided || a.type === 'concede' || a.type === 'cancel' || isRuneAction(a)) continue;
    const d = st.before.pending;
    if (!d || d.player !== you || st.before.turn < 1) continue;   // (before turn 1: the mulligan and the battlefield pick)
    let n = 0;
    try { n = (env.choices(env.root(st.before), you) as FChoices).n; } catch { n = 0; }
    if (n < 2) continue;
    let played: string = a.type;
    try { played = labelAction(st.before, a, d); } catch { /* keep the type */ }
    decisionAt.set(st.at, decisions.length);
    decisions.push({ at: st.at, turn: st.before.turn, score: [st.before.players[you].points, st.before.players[bot].points], prompt: d.prompt ?? d.kind, played, options: n });
  }

  const segments: Segment[] = [];
  const line = points.map((p, i) => ({ p, i })).filter(x => x.p.searched);
  for (let k = 0; k + 1 < line.length; k++) {
    const A = line[k].p, B = line[k + 1].p;
    const seg: Segment = { from: line[k].i, to: line[k + 1].i, before: A.you, after: B.you, delta: B.you - A.you, turnFrom: A.turn, turnTo: B.turn, fromAt: A.at, toAt: B.at,
      decisions: [], drew: [], botDrew: 0, happenings: [] };
    for (let i = A.at; i < B.at && i < steps.length; i++) {
      const st = steps[i];
      const di = decisionAt.get(i);
      if (di !== undefined) seg.decisions.push(di);
      if (st.voided) continue;
      for (const ev of st.events) {
        if (ev.type !== 'draw' || typeof ev.obj !== 'string') continue;
        if (ev.player === you) seg.drew.push(nameOf(st.after, ev.obj)); else seg.botDrew++;
      }
      const who: Happening['who'] = st.action.player === you ? 'you' : 'bot';
      for (let l = byStep[i][0]; l < byStep[i][1]; l++) seg.happenings.push({ at: i, turn: st.before.turn, who, text: lines[l].replace(/^\[T\d+\] /, '') });
    }
    segments.push(seg);
  }
  const swings = segments.map((s, i) => ({ s, i })).filter(x => x.s.decisions.length > 0)
    .sort((x, y) => Math.abs(y.s.delta) - Math.abs(x.s.delta) || x.i - y.i).slice(0, o.swings ?? 3).map(x => x.i);

  // "Kennen, Heart of the Tempest": the legend's tag that names its champion (a legend's first tag can be a region or a kind)
  const legend = (p: PlayerId) => {
    const d = record.setup.players[p]?.deck; const c = d ? cards[d.legend] : undefined;
    if (!c) return '?';
    const champ = (cards[d!.champion]?.name ?? '').split(',')[0].trim();
    const tag = (c.tags ?? []).find(t => t === champ) ?? c.tags?.[0];
    return tag ? `${tag}, ${c.name}` : c.name;
  };
  const e0 = input.estimates.find(e => e.seat === bot);
  const timeline: Timeline = {
    you, bot, names: { you: 'You', bot: 'Bot' }, decks: { you: legend(you), bot: legend(bot) },
    result: { winner: final.winner as PlayerId | null, turn: final.turn, points: final.players.map(p => p.points), victoryScore: final.victoryScore },
    actions: steps.length, points, turns, segments, decisions, swings,
    sims: e0?.sims ?? 0, step: e0?.step ?? null, resumedAt: record.resumed?.at ?? null,
    extraPoints: record.setup.players.some(pl => [pl.deck.legend, pl.deck.champion, ...pl.deck.main, ...pl.deck.battlefields].some(id => EXTRA_POINTS.test(cards[id]?.text ?? ''))),
  };
  return { timeline, log: lines, replay: rep };
}
