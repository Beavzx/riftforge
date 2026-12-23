// SITE-REVIEW: the review in words (the panel's sentences and the "Export for Claude" text). Every sentence is a number
// the net computed or a fact the engine proved; none states a rule of play. No player names: "You" and "the bot".
// The export holds nothing your seat was not shown: the log is getView's log for your seat at the end of the game.
import type { CardDef, CardId, DeckList } from '../../engine/types.ts';
import { OWN_MOVE, type ReviewState, type Segment, type Timeline, type YourDecision } from './types.ts';

export const pct = (x: number | null | undefined): string => (x === null || x === undefined || !Number.isFinite(x) ? '?' : `${Math.round(100 * x)}%`);
export const signed = (x: number): string => `${x >= 0 ? '+' : '−'}${Math.abs(Math.round(100 * x))}`;

const turnsOf = (s: Segment) => (s.turnFrom === s.turnTo ? `turn ${s.turnFrom}` : `turns ${s.turnFrom} to ${s.turnTo}`);

/** "Your chance by the bot's estimate went from 58% to 31% (−27) across turn 9." */
export function swingSentence(tl: Timeline, s: Segment): string {
  const end = tl.points[s.to].kind === 'result';
  const to = end ? (s.after >= 0.5 ? 'the game ended: you won' : 'the game ended: the bot won') : `${pct(s.after)}`;
  return `Across ${turnsOf(s)}, your chance by the bot's estimate went from ${pct(s.before)} to ${to} (${signed(s.delta)} points) over ${s.decisions.length} decision${s.decisions.length === 1 ? '' : 's'} of yours.`;
}

/** For a swing no larger than the estimate moves on its own: the measured figure. Empty otherwise. */
export function smallSwingSentence(s: Segment): string {
  if (Math.abs(s.delta) > OWN_MOVE.p90) return '';
  return `This is no more than the estimate moves with no decision of yours in between: ${Math.round(100 * OWN_MOVE.p90)} points or less nine times in ten (measured on ${OWN_MOVE.stretches} such stretches of ${OWN_MOVE.games} games).`;
}

/** "You drew Fury Rune, Ride the Wind. The bot drew 1 card." (empty when nothing was drawn) */
export function drawSentence(s: Segment): string {
  const a = s.drew.length ? `You drew ${s.drew.join(', ')}.` : '';
  const b = s.botDrew ? `The bot drew ${s.botDrew} card${s.botDrew === 1 ? '' : 's'}.` : '';
  return [a, b].filter(Boolean).join(' ');
}

/** The numbers for one decision of yours. */
export function policySentence(d: YourDecision): string {
  const p = d.policy;
  if (!p) return '';
  if (p.played === null) return `The net's policy is not offered your move here (a rune tapped by hand, or a variant its option list leaves out); its top option was "${p.top}" at ${pct(p.topWeight)}.`;
  if (p.note === 'your move is the policy\'s top option') return `The net's policy gave your move ${pct(p.played)}: its top option of ${d.options}.`;
  return `The net's policy gave your move ${pct(p.played)} and its top option, "${p.top}", ${pct(p.topWeight)} (of ${d.options} options).`;
}
export function searchSentence(d: YourDecision): string {
  const s = d.search;
  if (!s) return '';
  if (!s.sims) return s.note ? `Search from your seat: ${s.note}.` : '';
  if (s.same) return `A ${s.sims}-simulation search from your seat chose the same move (${pct(s.bestWin)} for you).`;
  const mine = s.playedWin === null ? 'gave your move no simulation' : `put your move at ${pct(s.playedWin)}`;
  return `A ${s.sims}-simulation search from your seat chose "${s.best}" (${pct(s.bestWin)} for you) and ${mine}.`;
}

export const WHAT_THE_NUMBERS_ARE = [
  'The graph is the bot\'s own search estimate at each of its decisions (the "% to win" lines of the game log), turned round to your side. It is the net\'s opinion, not a measurement.',
  'A swing is the change between two bot decisions. It holds your moves, the cards drawn in between and the search\'s own noise; the list shows the three largest that contain a decision of yours.',
  'Policy weight: one evaluation of the network from your seat, seeing only what you saw. Search: the bot\'s own search run from your seat after the game, with everything you could not see re-dealt.',
  'Proven: an exhaustive engine search of the last three turns, from what your seat could see (a reply that needs two particular unseen cards together is covered only when a dealt world holds both). A certain win that was not taken is a fact about that position; the move played may still have won later.',
];

function deckLines(d: DeckList | undefined, cards: Record<CardId, CardDef>): string {
  if (!d) return '';
  const name = (id: string) => cards[id]?.name ?? id;
  const count = new Map<string, number>();
  for (const id of d.main) count.set(name(id), (count.get(name(id)) ?? 0) + 1);
  const main = [...count].sort((a, b) => a[0].localeCompare(b[0])).map(([n, c]) => `${c} ${n}`).join(', ');
  return `Legend ${name(d.legend)}; champion ${name(d.champion)}; battlefields ${d.battlefields.map(name).join(', ')}; main deck: ${main}.`;
}

/** The compact text to paste into a chat with Claude. `cards`: card names for your own decklist (optional). */
export function reviewText(st: ReviewState, cards?: Record<CardId, CardDef>): string {
  const tl = st.timeline;
  if (!tl) return 'No review yet.';
  const L: string[] = [];
  const r = tl.result;
  const res = r.winner === null ? 'unfinished' : r.winner === tl.you ? 'you won' : 'the bot won';
  L.push('RIFTFORGE GAME REVIEW (Riftbound, one game against the trained net)');
  L.push(`You: ${tl.decks.you}. Bot: ${tl.decks.bot}, trained net${tl.step !== null ? ` step ${tl.step}` : ''} at ${tl.sims} simulations a move.`);
  L.push(`Result: ${res}, ${r.points[tl.you]}-${r.points[tl.bot]} (to ${r.victoryScore}) on turn ${r.turn}. ${tl.turns[0] ? (tl.turns[0].active === tl.you ? 'You' : 'The bot') + ' went first.' : ''}`
    + (tl.resumedAt !== null ? ` This game was started again from a position of an earlier game (its first ${tl.resumedAt} actions are that game's).` : ''));
  if (cards) { const d = deckLines(st.input.record.setup.players[tl.you]?.deck, cards); if (d) L.push(`Your deck: ${d}`); }
  L.push('');
  L.push('WHAT THE NUMBERS ARE');
  for (const w of WHAT_THE_NUMBERS_ARE) L.push(`- ${w}`);
  L.push('');
  L.push('YOUR CHANCE BY THE BOT\'S ESTIMATE (one number per bot decision, by turn)');
  const byTurn = new Map<number, string[]>();
  for (const p of tl.points) { if (p.kind !== 'estimate') continue; let a = byTurn.get(p.turn); if (!a) byTurn.set(p.turn, a = []); a.push(String(Math.round(100 * p.you))); }
  L.push([...byTurn].map(([t, xs]) => `T${t}: ${xs.join(' ')}`).join(' | ') || '(the bot made no estimate)');
  L.push('');
  L.push(`THE ${tl.swings.length === 3 ? 'THREE ' : ''}LARGEST SWINGS`);
  if (!tl.swings.length) L.push('(none: no stretch between two bot decisions held a decision of yours)');
  tl.swings.forEach((si, k) => {
    const s = tl.segments[si];
    L.push(`${k + 1}. ${[swingSentence(tl, s), drawSentence(s), smallSwingSentence(s)].filter(Boolean).join(' ')}`);
    for (const di of s.decisions) {
      const d = tl.decisions[di];
      L.push(`   - Turn ${d.turn} (points ${d.score[0]}-${d.score[1]}), "${d.prompt}": you played "${d.played}". ${[policySentence(d), searchSentence(d)].filter(Boolean).join(' ')}`.trimEnd());
    }
  });
  L.push('');
  L.push('PROVEN BY THE ENGINE (last three turns)');
  const f = st.facts;
  if (!f) L.push('(the proofs had not finished when this was exported)');
  else if (f.skipped) L.push(`(${f.skipped})`);
  else if (!f.facts.length) L.push(`Nothing was proved (${f.checked} decision${f.checked === 1 ? '' : 's'} checked${f.unsettled ? `, ${f.unsettled} proof${f.unsettled === 1 ? '' : 's'} not settled inside the budget` : ''}).`);
  else for (const x of f.facts) L.push(`- ${x.text}`);
  L.push('');
  L.push('GAME LOG (your seat, as the page showed it; "Player" is you; the bot\'s estimates are beside its moves)');
  L.push(...st.log);
  return L.join('\n');
}
