// SITE-REVIEW: the review panel shown after a game against the trained net (docs/ai/page-review.md).
// A graph of your chance by the bot's estimate, the three largest swings with your decisions inside them and the net's
// numbers for each, what the engine proved about the last turns, "Play it again from here", and "Copy for Claude".
// The panel only draws a ReviewState (src/ai/review/types.ts); the numbers are computed in the AI worker after the game.
import { h, clear, type Child } from './dom';
import { toast } from './overlay';
import { saveOrShow } from './save-file';
import type { CardDef, CardId } from '../engine/types';
import type { ProvenFact, ReviewState, Segment, Timeline, YourDecision } from '../ai/review/types';
import { WHAT_THE_NUMBERS_ARE, drawSentence, nothingProved, pct, policySentence, reviewText, searchSentence, shownDelta, signed, smallSwingSentence, swingSentence } from '../ai/review/text';

export interface ReviewHooks {
  /** restart the game at the decision whose record index is `at` */
  replay(at: number): void;
  /** this review is of a game started from a reviewed position: open the review of the game it came from */
  openOrigin?: () => void;
}

const SVG = 'http://www.w3.org/2000/svg';
function s(tag: string, attrs: Record<string, string | number> = {}, ...kids: (SVGElement | string)[]): SVGElement {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  for (const k of kids) el.append(k);
  return el;
}

const shortPrompt = (p: string) => (/^Your turn/.test(p) ? 'your turn' : p.replace(/\s*\(.*\)$/, '').replace(/:.*$/, '')).toLowerCase();

export class ReviewPanel {
  private back: HTMLElement;
  private body: HTMLElement;
  private graphBox: HTMLElement | null = null;
  private ro: ResizeObserver | null = null;
  private lastW = 0;
  private openKeys = new Set<string>();
  private onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('.modal-back')) { e.stopPropagation(); this.close(); } };
  constructor(public state: ReviewState, private cards: Record<CardId, CardDef>, private hooks: ReviewHooks, private onClose?: () => void) {
    this.body = h('div', { class: 'review-body' });
    this.back = h('div', { class: 'review-back', 'data-testid': 'review', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Game review', onClick: (e: Event) => { if (e.target === this.back) this.close(); } },
      h('div', { class: 'review panel' }, this.body));
  }
  get isOpen() { return this.back.isConnected; }
  open() {
    if (this.isOpen) return;
    document.body.appendChild(this.back);
    document.addEventListener('keydown', this.onKey, true);
    try { this.ro = new ResizeObserver(() => { const w = this.graphBox?.clientWidth ?? 0; if (w && Math.abs(w - this.lastW) > 4) this.drawGraph(); }); } catch { this.ro = null; }
    this.update();
    (this.back.querySelector('.review-close') as HTMLElement | null)?.focus();
  }
  close() {
    if (!this.isOpen) return;
    this.ro?.disconnect(); this.ro = null;
    document.removeEventListener('keydown', this.onKey, true);
    this.back.remove();
    this.onClose?.();
  }

  /** Draw the state again (called for every part that arrives); the scroll position and open logs are kept. */
  update() {
    if (!this.isOpen) return;
    const top = this.back.scrollTop, inner = (this.back.firstElementChild as HTMLElement).scrollTop;
    clear(this.body);
    const st = this.state, tl = st.timeline;
    this.body.append(this.header());
    if (!tl) {
      this.body.append(h('p', { class: 'muted', 'data-testid': 'review-wait' }, st.status === 'error' ? `The review could not be made: ${st.error ?? 'unknown error'}` : 'Replaying the game…'));
      return;
    }
    this.body.append(this.statusLine());
    this.graphBox = h('div', { class: 'rv-graph', 'data-testid': 'review-graph' });
    this.body.append(h('section', null,
      h('h3', null, 'Your chance of winning, by the bot’s estimate'),
      h('p', { class: 'muted rv-sub' }, (() => { const n = tl.points.filter(p => p.kind === 'estimate' && p.searched).length, raw = tl.points.filter(p => !p.searched).length; return `One point for each decision the bot searched (${n}), turned round to your side; turn numbers along the bottom, your turns shaded.${raw ? ` The ${raw} small circle${raw === 1 ? ' is an estimate' : 's are estimates'} it made without a search.` : ''}`; })()),
      this.graphBox, this.numbersTable(tl)));
    this.ro?.disconnect(); this.ro?.observe(this.graphBox);
    this.drawGraph();
    this.body.append(this.swings(tl), this.facts(tl), this.about());
    this.back.scrollTop = top; (this.back.firstElementChild as HTMLElement).scrollTop = inner;
  }

  private header(): HTMLElement {
    const tl = this.state.timeline;
    const res = !tl ? '' : tl.result.winner === null ? 'unfinished' : `${tl.result.winner === tl.you ? 'you won' : 'the bot won'} ${tl.result.points[tl.you]}–${tl.result.points[tl.bot]} on turn ${tl.result.turn}`;
    return h('div', { class: 'rv-head' },
      h('div', { class: 'rv-title' }, h('h2', null, 'Game review'),
        tl ? h('div', { class: 'muted' }, `You (${tl.decks.you}) against the bot (${tl.decks.bot}) · ${res}`) : null,
        tl && tl.resumedAt !== null ? h('div', { class: 'muted rv-sub' }, 'This game was started again from a reviewed position.',
          this.hooks.openOrigin ? h('button', { class: 'btn small ghost', 'data-testid': 'review-origin', onClick: () => this.hooks.openOrigin!() }, 'Review of the first game') : null) : null),
      h('div', { class: 'rv-actions' },
        h('button', { class: 'btn primary', 'data-testid': 'review-copy', disabled: !tl, title: 'A compact text of the game and this review, to paste into a chat with Claude', onClick: () => this.copy() }, 'Copy for Claude'),
        h('button', { class: 'btn', 'data-testid': 'review-save', disabled: !tl, onClick: () => this.save() }, 'Save as file'),
        h('button', { class: 'btn review-close', 'data-testid': 'review-close', 'aria-label': 'Close the review', onClick: () => this.close() }, 'Close')));
  }

  private statusLine(): HTMLElement {
    const st = this.state;
    const text = st.status === 'running'
      ? (st.searchLeft > 0 ? `Searching your decisions from your seat… ${st.searchLeft} left` : st.facts ? 'Searching your decisions from your seat…' : 'Working out the numbers…')
      : st.status === 'stopped' ? 'Stopped: the numbers below are what was ready.' : '';
    return h('div', { class: 'rv-status muted', 'data-testid': 'review-status', 'data-status': st.status, role: 'status' },
      st.status === 'running' ? h('span', { class: 'rv-spin', 'aria-hidden': 'true' }) : null, text,
      st.error ? h('span', { class: 'warn' }, ` ${st.error}`) : null);
  }

  /** A <details> whose open state survives a redraw. */
  private details(key: string, cls: string, summary: string, ...kids: Child[]): HTMLElement {
    const d = h('details', { class: `rv-details ${cls}`.trim(), open: this.openKeys.has(key) }, h('summary', null, summary), ...kids) as HTMLDetailsElement;
    d.addEventListener('toggle', () => { if (d.open) this.openKeys.add(key); else this.openKeys.delete(key); });
    return d;
  }

  /** The same numbers as text (the graph's table view). */
  private numbersTable(tl: Timeline): HTMLElement {
    const byTurn = new Map<number, number[]>();
    for (const p of tl.points) if (p.kind === 'estimate' && p.searched) { let a = byTurn.get(p.turn); if (!a) byTurn.set(p.turn, a = []); a.push(Math.round(100 * p.you)); }
    return this.details('numbers', '', 'The numbers',
      h('div', { class: 'rv-numbers' }, [...byTurn].map(([t, xs]) => h('span', null, h('b', null, `T${t}`), ` ${xs.join(' ')}`))));
  }

  // ---------------------------------------------------------------- graph

  private drawGraph() {
    const box = this.graphBox, tl = this.state.timeline;
    if (!box || !tl) return;
    clear(box);
    const W = Math.max(280, box.clientWidth || 640), narrow = W < 520;
    this.lastW = W;
    const H = narrow ? 190 : 230, L = 42, R = 14, T = 24, B = 24;
    const pts = tl.points;
    if (pts.length < 2) { box.append(h('p', { class: 'muted' }, 'The bot made too few estimates in this game to draw a graph.')); return; }
    const x0 = 0, x1 = Math.max(1, tl.actions);
    const X = (at: number) => L + (W - L - R) * (at - x0) / (x1 - x0);
    const Y = (v: number) => T + (H - T - B) * (1 - v);
    const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'aria-label': `Your chance of winning by the bot's estimate over ${tl.result.turn} turns, from ${pct(pts[0].you)} to ${pct(pts[pts.length - 1].you)}` });
    // your turns, shaded
    tl.turns.forEach((t, i) => {
      if (t.active !== tl.you) return;
      const a = X(t.at), b = X(tl.turns[i + 1]?.at ?? tl.actions);
      svg.append(s('rect', { x: a, y: T, width: Math.max(0, b - a), height: H - T - B, class: 'rv-myturn' }));
    });
    // grid and y axis
    for (const v of narrow ? [0, 0.5, 1] : [0, 0.25, 0.5, 0.75, 1]) {
      svg.append(s('line', { x1: L, x2: W - R, y1: Y(v), y2: Y(v), class: v === 0.5 ? 'rv-ref' : 'rv-grid' }));
      svg.append(s('text', { x: L - 6, y: Y(v) + 4, 'text-anchor': 'end', class: 'rv-tick' }, `${Math.round(100 * v)}%`));
    }
    // turn numbers
    let lastLabel = -99;
    tl.turns.forEach(t => {
      const x = X(t.at);
      svg.append(s('line', { x1: x, x2: x, y1: H - B, y2: H - B + 4, class: 'rv-grid' }));
      if (x - lastLabel >= 26) { svg.append(s('text', { x: x + 2, y: H - 6, class: 'rv-tick' }, `T${t.turn}`)); lastLabel = x; }
    });
    // the line, with a light wash under it
    const lp = pts.filter(p => p.searched);
    const d = lp.map((p, i) => `${i ? 'L' : 'M'}${X(p.at).toFixed(1)},${Y(p.you).toFixed(1)}`).join(' ');
    svg.append(s('path', { d: `${d} L${X(lp[lp.length - 1].at).toFixed(1)},${Y(0)} L${X(lp[0].at).toFixed(1)},${Y(0)} Z`, class: 'rv-area' }));
    // estimates made without a search: beside the line, not on it
    for (const p of pts) if (!p.searched) svg.append(s('circle', { cx: X(p.at), cy: Y(p.you), r: 2.5, class: 'rv-raw' }));
    svg.append(s('path', { d, class: 'rv-line' }));
    // the listed swings: the stretch drawn heavier, numbered
    tl.swings.forEach((si, k) => {
      const g = tl.segments[si], A = pts[g.from], Bp = pts[g.to];
      svg.append(s('line', { x1: X(A.at), y1: Y(A.you), x2: X(Bp.at), y2: Y(Bp.you), class: 'rv-swing' }));
      for (const p of [A, Bp]) svg.append(s('circle', { cx: X(p.at), cy: Y(p.you), r: 4, class: 'rv-dot' }));
      const mx = Math.min(W - R - 10, Math.max(L + 10, (X(A.at) + X(Bp.at)) / 2)), my = Math.max(T - 8, Math.min(Y(A.you), Y(Bp.you)) - 14);
      const badge = s('g', { class: 'rv-badge', tabindex: 0, role: 'button', 'aria-label': `Swing ${k + 1}: ${signed(shownDelta(g))} points`, 'data-swing': k });
      badge.append(s('circle', { cx: mx, cy: my, r: 9 }), s('text', { x: mx, y: my + 4, 'text-anchor': 'middle' }, String(k + 1)));
      const go = () => this.body.querySelector(`[data-swing-card="${k}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      badge.addEventListener('click', go);
      badge.addEventListener('keydown', e => { if ((e as KeyboardEvent).key === 'Enter' || (e as KeyboardEvent).key === ' ') { e.preventDefault(); go(); } });
      svg.append(badge);
    });
    const last = pts[pts.length - 1];
    if (last.kind === 'result') {
      svg.append(s('circle', { cx: X(last.at), cy: Y(last.you), r: 4, class: 'rv-dot' }));
      svg.append(s('text', { x: X(last.at) - 6, y: last.you > 0.5 ? Y(1) - 6 : Y(0) - 6, 'text-anchor': 'end', class: 'rv-tick rv-end' }, last.you > 0.5 ? 'you won' : 'the bot won'));
    }
    // proofs: a small diamond on the axis
    for (const f of this.state.facts?.facts ?? []) {
      const x = X(f.at), y = H - B;
      const m = s('path', { d: `M${x},${y - 6} L${x + 5},${y} L${x},${y + 6} L${x - 5},${y} Z`, class: 'rv-fact' });
      m.append(s('title', {}, f.text));
      svg.append(m);
    }
    // hover: a crosshair that snaps to the nearest bot decision, and a readout
    const cross = s('line', { y1: T, y2: H - B, class: 'rv-cross', visibility: 'hidden' });
    const hov = s('circle', { r: 5, class: 'rv-dot rv-hov', visibility: 'hidden' });
    svg.append(cross, hov);
    const tip = h('div', { class: 'rv-tip', hidden: true });
    const prevOf = (i: number) => { for (let k = i - 1; k >= 0; k--) if (pts[k].searched) return pts[k]; return null; };
    const move = (cx: number) => {
      const r = svg.getBoundingClientRect();
      const px = (cx - r.left) * (W / Math.max(1, r.width));
      let best = 0; for (let i = 1; i < pts.length; i++) if (Math.abs(X(pts[i].at) - px) < Math.abs(X(pts[best].at) - px)) best = i;
      const p = pts[best], x = X(p.at), y = Y(p.you);
      cross.setAttribute('x1', String(x)); cross.setAttribute('x2', String(x)); cross.setAttribute('visibility', 'visible');
      hov.setAttribute('cx', String(x)); hov.setAttribute('cy', String(y)); hov.setAttribute('visibility', 'visible');
      clear(tip);
      tip.append(h('b', null, p.kind === 'result' ? (p.you > 0.5 ? 'You won' : 'The bot won') : `${pct(p.you)} for you`),
        h('span', { class: 'muted' }, p.kind === 'result' ? ` · turn ${p.turn}` : !p.searched ? ` · turn ${p.turn}, the bot's estimate without a search (not on the line)` : ` · turn ${p.turn}, the bot's estimate at its decision${prevOf(best) ? ` (${signed(p.you - prevOf(best)!.you)} since its last)` : ''}`));
      tip.hidden = false;
      tip.style.left = `${Math.min(Math.max(0, x - 110), W - 220)}px`;
    };
    const leave = () => { cross.setAttribute('visibility', 'hidden'); hov.setAttribute('visibility', 'hidden'); tip.hidden = true; };
    svg.addEventListener('pointermove', e => move((e as PointerEvent).clientX));
    svg.addEventListener('pointerdown', e => move((e as PointerEvent).clientX));
    svg.addEventListener('pointerleave', leave);
    box.append(svg, tip);
  }

  // ---------------------------------------------------------------- swings

  private replayBtn(at: number, label = 'Play it again from here', small = false): HTMLElement {
    return h('button', { class: ['btn', small && 'small'], 'data-testid': 'review-replay', 'data-at': at,
      title: 'Start the game again at this decision, with every hidden card where it was, against the bot', onClick: () => this.hooks.replay(at) }, label);
  }

  private decisionRow(d: YourDecision): HTMLElement {
    const p = d.policy, se = d.search;
    const bar = (v: number | null | undefined) => (v === null || v === undefined ? null : h('span', { class: 'rv-bar', 'aria-hidden': 'true' }, h('i', { style: { width: `${Math.round(100 * Math.max(0, Math.min(1, v)))}%` } })));
    return h('li', { class: 'rv-dec', 'data-testid': 'review-decision', 'data-at': d.at },
      h('div', { class: 'rv-dec-head' },
        h('span', { class: 'pill', title: `Turn ${d.turn}, with the points at ${d.score[0]} for you and ${d.score[1]} for the bot` }, `T${d.turn} · ${d.score[0]}–${d.score[1]}`), h('span', { class: 'rv-played' }, d.played), h('span', { class: 'faint rv-prompt' }, shortPrompt(d.prompt))),
      p ? h('div', { class: 'rv-num' }, bar(p.played), h('span', null, policySentence(d))) : null,
      se ? h('div', { class: 'rv-num rv-search' }, h('span', null, searchSentence(d))) : null,
      !se && p && p.played !== null && this.state.status !== 'running' ? h('div', { class: 'rv-num' }, h('span', null, 'Not searched (at most ten decisions a swing are).')) : null,
      h('div', { class: 'rv-dec-foot' }, this.replayBtn(d.at, 'Play again from this decision', true)));
  }

  private swings(tl: Timeline): HTMLElement {
    const sec = h('section', { 'data-testid': 'review-swings' }, h('h3', null, tl.swings.length === 3 ? 'The three largest swings' : 'The largest swings'));
    if (!tl.swings.length) { sec.append(h('p', { class: 'muted' }, 'No stretch between two of the bot’s decisions held a decision of yours.')); return sec; }
    sec.append(h('p', { class: 'muted rv-sub' }, 'A swing is the change of the bot’s estimate between two of its decisions. It holds your moves, the bot’s moves, the cards drawn in between and the search’s own noise.'));
    tl.swings.forEach((si, k) => {
      const g: Segment = tl.segments[si];
      const first = tl.decisions[g.decisions[0]];
      const up = g.delta >= 0;
      const log = this.details(`log${si}`, '', `What the log showed in between (${g.happenings.length} lines)`,
        h('ol', { class: 'rv-log' }, g.happenings.map(x => h('li', { class: x.who === 'you' ? 'rv-you' : 'rv-bot' }, h('span', { class: 'faint' }, `T${x.turn} `), x.text))));
      sec.append(h('article', { class: 'rv-card', 'data-swing-card': k, 'data-testid': 'review-swing' },
        h('div', { class: 'rv-card-head' },
          h('span', { class: 'rv-rank' }, String(k + 1)),
          h('span', { class: ['rv-delta', up ? 'up' : 'down'] }, `${up ? '▲' : '▼'} ${signed(shownDelta(g))}`),
          h('span', { class: 'rv-fromto' }, `${pct(g.before)} → ${tl.points[g.to].kind === 'result' ? (g.after > 0.5 ? 'won' : 'lost') : pct(g.after)}`),
          h('span', { class: 'spacer' }),
          first ? this.replayBtn(first.at) : null),
        h('p', null, swingSentence(tl, g), drawSentence(g) ? ' ' + drawSentence(g) : ''),
        smallSwingSentence(g) ? h('p', { class: 'muted rv-sub', 'data-testid': 'review-small' }, smallSwingSentence(g)) : null,
        h('ul', { class: 'rv-decs' }, g.decisions.map(di => this.decisionRow(tl.decisions[di]))),
        log));
    });
    return sec;
  }

  // ---------------------------------------------------------------- proofs

  private facts(tl: Timeline): HTMLElement {
    const f = this.state.facts;
    const sec = h('section', { 'data-testid': 'review-facts' }, h('h3', null, 'Proven by the engine'));
    let body: Child;
    if (!f) body = h('p', { class: 'muted' }, this.state.status === 'running' ? 'Checking the last three turns…' : 'The proofs did not run.');
    else if (f.skipped) body = h('p', { class: 'muted' }, f.skipped);
    else if (!f.facts.length) body = h('p', { class: 'muted' }, nothingProved(f));
    else body = h('ul', { class: 'rv-facts' }, f.facts.map((x: ProvenFact) => h('li', { class: 'rv-factrow', 'data-testid': 'review-fact', 'data-kind': x.kind },
      h('span', { class: 'rv-diamond', 'aria-hidden': 'true' }, '◆'), h('div', null, h('p', null, x.text), this.replayBtn(tl.decisions[x.decision]?.at ?? x.at, 'Play it again from here', true)))));
    sec.append(h('p', { class: 'muted rv-sub' }, 'A search of every line of the engine’s own moves, from what your seat could see, inside a step and time budget. A proof that does not finish shows nothing.'), body);
    return sec;
  }

  private about(): HTMLElement {
    return this.details('about', 'rv-about', 'What these numbers are', h('ul', null, WHAT_THE_NUMBERS_ARE.map(t => h('li', null, t))));
  }

  // ---------------------------------------------------------------- export

  text(): string { return reviewText(this.state, this.cards); }
  private fileName() { return `riftforge-review-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.txt`; }
  private async copy() {
    const text = this.text();
    try { await navigator.clipboard.writeText(text); toast('Review copied. Paste it into a chat with Claude.'); }
    catch { void saveOrShow(this.fileName(), text, { title: 'Review for Claude', note: 'Copy this into a chat with Claude.' }); }
  }
  private save() { void saveOrShow(this.fileName(), this.text(), { title: 'Review for Claude' }); }
}
