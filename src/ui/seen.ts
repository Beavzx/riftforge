// LOOK-FIX: showing every card a look / reveal showed you.
//  - renderSeen: the chooser of a chooseCards decision over looked-at cards (Decision.data.seen) lists ALL of them in
//    deck order — the qualifying ones are the normal selectable option cards, the others are dimmed with the reason on
//    hover (title / aria-label).
//  - noteLooks: a finished look / reveal (LogEntry.look, engine/looks.ts) that no decision showed you pops up a
//    non-blocking panel ("You looked at: … — none could be chosen; recycled"), and the opponent gets one for reveals.
// Self-contained (inline styles) so it doesn't depend on styles.css. The panel sits at the LEFT edge: on the right it
// covered the chain dock and its Pass button (PLAYTESTER finding).
import type { Decision, DecisionOption, LogEntry, LookSummary, PlayerView, SeenCard } from '../engine/types';
import { h } from './dom';
import { renderCard } from './cards';
import type { Board } from './board';

/** The looked-at cards of a decision, or null. */
export function seenOf(d: Decision): SeenCard[] | null {
  const s = d.data?.seen;
  return Array.isArray(s) && s.length ? (s as SeenCard[]) : null;
}

export function seenHint(seen: SeenCard[], multi: boolean): string {
  const k = seen.filter(c => c.selectable).length;
  const dim = seen.length - k;
  return `${seen.length === 1 ? 'The card' : `All ${seen.length} cards`} you looked at, top of the deck first.` +
    (dim ? ` ${k} of ${seen.length} can be chosen — the dimmed ${dim === 1 ? 'one doesn’t' : 'ones don’t'} qualify (hover for why).` : '') +
    (multi ? ' Click cards to select them.' : '');
}

const DIM = { opacity: '0.38', filter: 'grayscale(0.8)', cursor: 'not-allowed' };

/** Every seen card in deck order: options rendered by `optCard`, the rest dimmed with their reason. */
export function renderSeen(b: Board, d: Decision, seen: SeenCard[], optCard: (o: DecisionOption) => HTMLElement): HTMLElement {
  const s = b.view!.state;
  const byObj = new Map((d.options ?? []).map(o => [o.objIds?.[0], o] as const));
  return h('div', { class: 'p-cards p-seen', 'data-testid': 'seen-cards' }, seen.map((c, i) => {
    const o = c.selectable ? byObj.get(c.id) : undefined;
    if (o) { const el = optCard(o); el.dataset.seen = 'selectable'; el.dataset.seenIndex = String(i); return el; }
    const ob = s.objects[c.id]; const card = b.card(ob);
    const name = card?.name ?? c.label ?? 'Card';
    const why = c.reason ?? 'Can’t be chosen';
    const el = card ? renderCard(card, { size: 'sm', obj: ob }) : h('div', { class: 'btn' }, name);
    el.removeAttribute('data-obj');
    Object.assign(el.style, DIM);
    el.dataset.seen = 'dimmed'; el.dataset.seenIndex = String(i); el.dataset.reason = why;
    el.title = `${name}: ${why}`;
    el.setAttribute('aria-disabled', 'true'); el.setAttribute('aria-label', `${name} (can't be chosen: ${why})`);
    return el;
  }));
}

// ---------------------------------------------------------------- end-of-look panel

const handled = new WeakMap<Board, Set<number>>();
let panelEl: HTMLElement | null = null;
let panelTimer: ReturnType<typeof setTimeout> | undefined;

/** Board.onView: pop up the summary of each new look / reveal that no decision showed this player. */
export function noteLooks(b: Board, v: PlayerView): void {
  const entries = v.state.log.filter((e): e is LogEntry & { look: LookSummary } => !!e.look);
  let done = handled.get(b);
  if (!done) { handled.set(b, new Set(entries.map(e => e.look.n))); return; }   // the first view: history, not news
  const fresh = entries.filter(e => !done!.has(e.look.n));
  for (const e of fresh) done.add(e.look.n);
  const show = fresh.filter(e => e.look.player !== v.you || !e.look.asked);
  if (show.length) lookPanel(b, v, show);
}

function lookPanel(b: Board, v: PlayerView, entries: (LogEntry & { look: LookSummary })[]): void {
  if (typeof document === 'undefined') return;
  closeLookPanel();
  const name = (p: number) => v.state.players[p]?.name ?? 'Opponent';
  const el = h('div', {
    class: 'look-panel', role: 'status', 'aria-live': 'polite', 'data-testid': 'look-panel',
    style: { position: 'fixed', top: '64px', left: '12px', zIndex: '60', maxWidth: 'min(560px, 92vw)', padding: '10px 12px', borderRadius: '10px',
      background: 'var(--panel, #1b1f2a)', color: 'var(--text, #eee)', border: '1px solid var(--line2, #444)', borderLeft: '4px solid var(--accent, #c60)', boxShadow: 'var(--shadow, 0 8px 24px rgba(0,0,0,.45))' },
  },
  h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' } },
    h('b', { style: { flex: '1' } }, 'Cards seen'),
    h('button', { class: 'btn small ghost', 'aria-label': 'Close', 'data-testid': 'look-panel-close', onClick: () => closeLookPanel() }, '✕')),
  entries.map(e => {
    const L = e.look; const mine = L.player === v.you;
    const who = mine ? (L.reveal ? 'You revealed' : 'You looked at') : `${name(L.player)} revealed`;
    const head = `${who}${L.source ? ` (${L.source})` : ''}${L.none ? ' — none could be chosen' : ''}`;
    return h('div', { 'data-testid': 'look-entry', style: { marginBottom: '6px' } },
      h('div', { class: 'muted', style: { fontSize: '13px', marginBottom: '4px' } }, head),
      h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } }, L.cards.map(c => {
        const rec = (b.db.byId[c.cardId] ?? v.state.cards[c.cardId]) as Parameters<typeof renderCard>[0];
        const card = rec ? renderCard(rec, { size: 'sm' }) : h('div', { class: 'btn' }, c.name);
        card.title = `${c.name}: ${c.outcome}`;
        return h('div', { 'data-testid': 'look-card', dataset: { outcome: c.outcome }, style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '2px' } },
          card, h('span', { style: { fontSize: '11px', color: 'var(--muted, #aaa)' } }, c.outcome));
      })));
  }));
  document.body.appendChild(el);
  panelEl = el;
  panelTimer = setTimeout(closeLookPanel, 12000);
}

export function closeLookPanel(): void {
  if (panelTimer) clearTimeout(panelTimer);
  panelTimer = undefined;
  panelEl?.remove();
  panelEl = null;
}
