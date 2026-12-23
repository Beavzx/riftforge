// The game board. Renders a PlayerView, highlights only legal actions, and sends intents through a GameSession.
import type { Action, CardDef, Decision, GameEvent, GameObject, GameState, ObjId, PlayerId, PlayerView } from '../engine/types';
import type { GameSession, SessionStatus } from '../net/session';
import { h, clear, reducedMotion } from './dom';
import { type CardDb, type CardRec, DOMAIN_COLORS, renderCard, cardBack, mainDomain, rulesHtml, objMight, objKeywords } from './cards';
import { indexLegal, moveDestinations, findMove, findChoose, optionBattlefield, isMine, optionObjs, type LegalIndex, PICK_KINDS, pickOrdered, placeOf } from './legal';
import { animate, snapshot, type Snapshot } from './anim';
import { modal, toast, popover, popoverOpen, closePopover, showPreview, hidePreview, confirmDialog, type PopItem } from './overlay';
import { renderPrompt, type PromptUi, freshPromptUi, initPayUi } from './prompt';
import { noteLooks } from './seen';
import { AUTO_PASS_TEXT } from '../net/autopass';
import { resolvePrinted, warmArt, imageCandidates } from './art';
import { themeToggle } from './theme';
import { matchWinner } from '../net/match';
import { GameRecorder, newGameId, loadHistory, gameText, downloadText } from './history';
import { saveOrShow } from './save-file';
import { playSfx, sfxForViews, sfxEnabled, setSfxEnabled, sfxVolume, setSfxVolume } from './sfx';

const PHASES: [GameState['phase'], string][] = [['awaken', 'Awaken'], ['beginning', 'Beginning'], ['channel', 'Channel'], ['draw', 'Draw'], ['action', 'Action'], ['end', 'End']];
const UNIT_TYPES = new Set(['Unit', 'Token']);

export interface BoardOpts { record?: boolean; onExit: () => void; onRematch?: () => void; title?: string; onNextGame?: (loser: PlayerId, goFirst: boolean) => void;
  /** SITE-REVIEW: open the review of this game (a button on the game-over panel) */
  onReview?: () => void;
  /** SITE-REVIEW: more entries for the game menu */
  menuItems?: () => { label: string; onClick: () => void }[] }

export class Board {
  root: HTMLElement;
  view: PlayerView | null = null;
  idx: LegalIndex = indexLegal([]);
  private prevState: GameState | null = null;
  private prevYou: PlayerId | null = null;
  private snap: Snapshot | null = null;
  private selHand: ObjId | null = null;
  private selUnits = new Set<ObjId>();
  private sideOpen = false;
  private busy = false;
  private dragging = false;
  private queued: PlayerView | null = null;
  private pendingKey = '';
  pui: PromptUi = freshPromptUi();
  private status: SessionStatus;
  private unsubs: (() => void)[] = [];
  private logScrollPinned = true;
  /** UI-FEEDBACK: while picking options for one of my decisions: the places (placeOf) that hold options (non-options
   *  there are dimmed) and whether the order of the picks matters (numbered badges). */
  private pickState: { places: Set<string>; ordered: boolean } | null = null;
  /** hovered option (target line from the decision's source), chain item whose targets are shown, flash of an
   *  opponent's finalized targets */
  private hoverOpt: HTMLElement | null = null;
  private hoverChain: string | null = null;
  private flash: { item: string; until: number } | null = null;
  private seenTargets = new Set<string>();
  private linkSvg: SVGSVGElement | null = null;
  private linkTimer: ReturnType<typeof setTimeout> | null = null;
  private flashTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private host: HTMLElement, public session: GameSession, public db: CardDb, private opts: BoardOpts) {
    this.root = h('div', { class: 'game', id: 'game' });
    clear(host); host.appendChild(this.root);
    this.status = session.status;
    if (opts.record) this.recorder = new GameRecorder(newGameId(), session.status.mode, id => { const c = this.db.byId[id]; return c ? (c.tags[0] && c.type === 'Legend' ? `${c.tags[0]}, ${c.name}` : c.name) : undefined; });
    this.unsubs.push(session.subscribe((v, ev) => this.onView(v, ev)));
    this.unsubs.push(session.onStatus(s => { this.status = s; this.render(); }));
    const v = session.view();
    if (v) this.onView(v, []); else this.render();
    // re-render when crossing the desktop/narrow breakpoint (prompts dock in different places)
    try { const mq = matchMedia('(min-width: 720px)'); const f = () => this.render(); mq.addEventListener('change', f); this.unsubs.push(() => mq.removeEventListener('change', f)); } catch { /* ignore */ }
    this.root.addEventListener('pointerdown', e => { if (!(e.target as Element).closest('.card,.popover,.prompt,.btn,.rune,[data-drop],.bf')) { this.clearSel(); } });
    // UI-CANCEL: Esc backs out of the play being made (dialogs and text fields keep their own Esc)
    const onKey = (e: KeyboardEvent) => {
      if ((e.key !== 'Escape' && e.key !== 'Enter') || e.defaultPrevented || !this.root.isConnected) return;
      const t = e.target as Element | null;
      if (t?.closest?.('.modal-back,input,textarea,select') || document.querySelector('.modal-back')) return;
      if (e.key === 'Enter') {
        // UI-FEEDBACK: Enter presses the prompt's default (primary) button unless the focused element handles Enter itself
        if (t?.closest?.('button,a,[role="button"],[role="checkbox"],[tabindex="0"]') || !isMine(this.view ?? ({} as PlayerView))) return;
        const def = this.root.querySelector<HTMLButtonElement>('.prompt:not(.waiting) button[data-default]:not([disabled])');
        if (def) { e.preventDefault(); def.click(); }
        return;
      }
      if (this.idx.cancel) { e.preventDefault(); this.act(this.idx.cancel); return; }
      // no play to cancel: Esc clears the current pick selection
      if (this.pickState && this.pui.sel.length) { e.preventDefault(); this.pui.sel = []; this.render(); }
    };
    document.addEventListener('keydown', onKey);
    this.unsubs.push(() => document.removeEventListener('keydown', onKey));
    const onResize = () => this.drawLinks();
    window.addEventListener('resize', onResize);
    // UI-FEEDBACK: target lines follow scrolling (narrow layouts scroll the board)
    let scrollRaf = 0;
    const onScroll = () => { if (!scrollRaf && this.linkSvg?.childElementCount) scrollRaf = requestAnimationFrame(() => { scrollRaf = 0; this.drawLinks(); }); };
    document.addEventListener('scroll', onScroll, true);
    this.unsubs.push(() => document.removeEventListener('scroll', onScroll, true));
    this.unsubs.push(() => { window.removeEventListener('resize', onResize); this.linkSvg?.remove(); this.linkSvg = null; if (this.linkTimer) clearTimeout(this.linkTimer); if (this.flashTimer) clearTimeout(this.flashTimer); });
  }

  destroy() { try { if (this.view) this.recorder?.update(this.view, true); } catch { /* ignore */ } for (const u of this.unsubs) u(); this.session.close(); hidePreview(); closePopover(); this.handZoom(null); }

  private warmed = false;
  /** Load the image atlases of the cards in this game first (visible cards + imported printings), the rest when idle. */
  private warm(v: PlayerView) {
    if (this.warmed) return; this.warmed = true;
    const codes: string[] = [];
    for (const o of Object.values(v.state.objects)) { const c = this.card(o); const k = c ? imageCandidates(c, this.printed(o))[0] : undefined; if (k) codes.push(k); }
    for (const m of this.session.printings?.() ?? []) if (m) codes.push(...Object.values(m));
    warmArt(codes);
  }
  private onView(v: PlayerView, _events: GameEvent[]) {
    if (this.dragging) { this.queued = v; return; }
    try { for (const sfx of sfxForViews(this.view, v).slice(0, 2)) playSfx(sfx); } catch { /* sound is best-effort */ }
    try { this.recorder?.update(v); } catch { /* the saved log is best-effort */ }
    this.view = v;
    noteLooks(this, v);                                  // LOOK-FIX: summary panel of looks / reveals no prompt showed (ui/seen.ts)
    this.warm(v);
    this.idx = indexLegal(isMine(v) && !this.spectator() ? v.legal : []);
    const key = `${v.you}|${v.state.actionCount}|${v.pending?.kind}|${v.pending?.player}|${v.pending?.prompt}`;
    if (key !== this.pendingKey) {
      this.pendingKey = key; this.pui = freshPromptUi(); this.selHand = null; this.selUnits.clear(); closePopover();
      if (v.autoPassed) toast(AUTO_PASS_TEXT);          // AUTO-PASS: once per state version (repeated views share the key)
    }
    if (v.pending?.kind === 'payment' && v.pending.player === v.you) initPayUi(this.pui, v.pending);
    if (v.state.firstRoll && !this.rollShown && v.state.turn === 0) { this.rollShown = true; this.showFirstRoll(v); }
    // continue an ordering the player already set (see submitChoose)
    const q = this.orderQueue;
    if (q) {
      const d = v.pending;
      const mine = !!d && d.player === v.you && d.kind === q.kind && !this.spectator();
      const opts = new Set((d?.options ?? []).map(o => o.id));
      const ids = q.ids.filter(id => opts.has(id));
      if (mine && ids.length && (d!.max ?? 1) === 1 && ids.length === opts.size) {
        this.orderQueue = ids.length > 1 ? { kind: q.kind, ids: ids.slice(1) } : null;
        if (ids.length === 1 && opts.size === 1) { this.orderQueue = null; }
        this.view = v; this.idx = indexLegal(v.legal);
        // PLAYTESTER: a LocalSession emits this view from inside the previous pick's act(), so the board is still busy
        // (act() ignores calls while busy) — send the next pick once that act() returned, if this decision is still shown
        const key = this.pendingKey;
        const feed = () => { if (this.pendingKey !== key) return; if (this.busy) { setTimeout(feed, 5); return; } this.submitChoose([ids[0]]); };
        queueMicrotask(feed);
      } else this.orderQueue = null;
    }
    // drop stale selections
    for (const u of [...this.selUnits]) if (!this.idx.movable.has(u)) this.selUnits.delete(u);
    if (this.selHand && !this.idx.play.has(this.selHand)) this.selHand = null;
    this.render();
  }

  /** user 2026-11-28: "show a random number roll for selecting who gets to pick who goes first" — both d20s tumble, then land. */
  private rollShown = false;
  private showFirstRoll(v: PlayerView) {
    const fr = v.state.firstRoll!; const s = v.state;
    const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    const name = (i: number) => (i === v.you ? 'You' : s.players[i]?.name ?? `Player ${i + 1}`);
    const dice = fr.rolls.map((n, i) => h('div', { class: ['fr-player', i === fr.chooser && 'win', i === v.you ? 'me' : 'opp'] },
      h('div', { class: 'fr-die', 'data-testid': `first-roll-${i}`, 'aria-label': `${name(i)} rolled ${n}` }, String(reduce ? n : 1 + Math.floor(Math.random() * 20))),
      h('div', { class: 'fr-name' }, name(i))));
    const result = h('div', { class: 'fr-result' }, '');
    const el = h('div', { class: 'first-roll', role: 'status', 'data-testid': 'first-roll', onClick: () => el.remove() },
      h('div', { class: 'fr-title' }, 'Rolling for who chooses to go first'), h('div', { class: 'fr-dice' }, dice), result);
    document.body.appendChild(el);
    const land = () => {
      dice.forEach((d, i) => { const die = d.querySelector('.fr-die')!; die.textContent = String(fr.rolls[i]); die.classList.add('landed'); });
      result.textContent = fr.chooser === v.you ? 'You rolled highest — you choose who goes first' : `${name(fr.chooser)} rolled highest and chooses who goes first`;
      el.classList.add('done'); playSfx('roll-land');
      setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 400); }, 3200);
    };
    if (reduce) { land(); return; }
    playSfx('roll');
    let t = 0;
    const tick = setInterval(() => {
      t++; dice.forEach(d => { d.querySelector('.fr-die')!.textContent = String(1 + Math.floor(Math.random() * 20)); });
      if (t >= 14) { clearInterval(tick); land(); }
    }, 70);
  }

  // ---------- helpers ----------
  card(o: GameObject | undefined): CardRec | undefined {
    if (!o || o.cardId === 'hidden') return undefined;
    return (this.db.byId[o.cardId] ?? this.view?.state.cards[o.cardId]) as CardRec | undefined;
  }
  obj(id: ObjId) { return this.view?.state.objects[id]; }
  bfName(i: number) { const s = this.view?.state; if (!s) return `Battlefield ${i + 1}`; const b = s.battlefields[i]; return this.card(s.objects[b?.objId])?.name ?? `Battlefield ${i + 1}`; }
  me(): PlayerId { return this.view?.you ?? 0; }
  spectator() { return this.status.mode === 'botvbot'; }
  opp(): PlayerId { const s = this.view?.state; const me = this.me(); return (s?.players.find(p => p.id !== me)?.id ?? (1 - me)) as PlayerId; }
  private clearSel() { if (this.selHand || this.selUnits.size) { this.selHand = null; this.selUnits.clear(); this.render(); } }

  async act(a: Action) {
    if (this.busy) return;
    closePopover(); hidePreview();
    this.busy = true;
    const err = await this.session.act(a);
    this.busy = false;
    if (err) { toast(err, 'bad'); this.render(); }
  }
  private unitsAt(bf: number): GameObject[] {
    const s = this.view!.state;
    const bfObj = s.battlefields[bf]?.objId;
    return Object.values(s.objects).filter(o => o.zone === 'battlefield' && o.battlefieldIndex === bf && o.id !== bfObj && this.card(o)?.type !== 'Battlefield')
      .sort((a, b) => a.timestamp - b.timestamp);
  }
  private facedownAt(bf: number): GameObject[] {
    const s = this.view!.state;
    return Object.values(s.objects).filter(o => o.zone === 'facedown' && o.battlefieldIndex === bf);
  }
  /** Printed code (alt art) the owner imported for this object's card, resolved to a printings.json key. */
  printed(o: GameObject | undefined): string | null {
    if (!o || o.cardId === 'hidden') return null;
    const raw = this.session.printings?.()?.[o.owner]?.[o.cardId];
    if (!raw) return null;
    const key = o.cardId + '|' + raw;
    if (!this.printCache.has(key)) this.printCache.set(key, resolvePrinted(raw, o.cardId, this.db.printings));
    return this.printCache.get(key)!;
  }
  private printCache = new Map<string, string | null>();
  /** Contextual prompt anchored at a battlefield (showdown focus), built in render(). */
  private ctxPrompt: { bf: number; el: HTMLElement } | null = null;
  private wide = () => { try { return matchMedia('(min-width: 720px)').matches; } catch { return true; } };

  // ---------- render ----------
  render() {
    const v = this.view;
    this.handZoom(null);
    const keepLog = this.root.querySelector('.log');
    if (keepLog) this.logScrollPinned = keepLog.scrollTop + keepLog.clientHeight >= keepLog.scrollHeight - 30;
    const prevSnap = this.snap ?? (this.root.isConnected ? snapshot(this.root) : null);
    const animFrom = snapshot(this.root);
    clear(this.root);
    if (!v) {
      this.root.append(h('div', { class: 'g-main connecting' }, this.hud(null), h('div', { class: 'panel', style: { margin: 'auto', textAlign: 'center' } },
        h('h2', null, 'Connecting…'), h('p', { class: 'muted', 'data-testid': 'waiting-text' }, this.status.waitingFor ?? 'Waiting for game state.'),
        // NET-FIX: nothing arrived for 10 s: let the guest ask again
        this.status.stalled && this.session.requestResync ? h('button', { class: 'btn', 'data-testid': 'request-again', onClick: () => this.session.requestResync?.() }, 'Request again') : null)));
      if (this.status.ended) this.root.append(this.endedOverlay(this.status.ended));
      return;
    }
    const s = v.state; const me = this.me(); const op = this.opp();
    this.root.style.setProperty('--nbf', String(Math.max(1, s.battlefields.length)));
    const mine = isMine(v) && !this.spectator();
    const pending = v.pending;
    const optObjs = mine ? optionObjs(pending) : new Map<ObjId, string>();
    // UI-FEEDBACK: picking options (runes, units, gear, cards, legends, battlefields, chain items) for my decision
    const pick = mine && !!pending && PICK_KINDS.has(pending.kind) && !!pending.options?.length;
    const bfIds = new Set(s.battlefields.map(x => x.objId));
    this.pickState = pick ? { places: new Set([...optObjs.keys()].filter(id => !bfIds.has(id)).map(id => placeOf(s.objects[id]?.zone))), ordered: pickOrdered(pending) } : null;
    this.root.classList.toggle('choosing', pick);
    if (!pick) this.hoverOpt = null;
    this.noteFinalizedTargets(s);
    const moveDests = this.selUnits.size ? moveDestinations(this.idx, [...this.selUnits]) : [];
    const playDests = this.selHand ? this.playDestinations(this.selHand) : [];
    const dests = new Set<number | 'base'>([...moveDests, ...playDests]);
    const bfOpts = new Map<number | 'base', string>();
    if (mine && pending?.options) for (const o of pending.options) { const b = optionBattlefield(o, s); if (b !== null && (pending.kind === 'chooseBattlefield' || pending.kind === 'chooseDestination' || pending.kind === 'chooseShowdown' || !o.objIds?.length || s.battlefields.some(x => x.objId === o.objIds![0]))) bfOpts.set(b, o.id); }

    // Contextual prompts: responding to the chain happens on the top chain card (chain display, right side of
    // the board); a showdown focus decision on the battlefield where the showdown is. The centre round button
    // ends the turn (or passes when nothing else carries the pass).
    const ctxKind = mine && (pending?.kind === 'chainResponse' || pending?.kind === 'showdownAction') ? pending.kind : null;
    this.ctxPrompt = ctxKind === 'showdownAction' && !s.chain.length && s.showdown ? { bf: s.showdown.battlefieldIndex, el: this.showdownPrompt() } : null;
    const bfs = h('div', { class: 'bfs' }, s.battlefields.map((_, i) => this.battlefield(i, dests.has(i), bfOpts.get(i), optObjs)));
    const chainEl = this.chainStack(!!ctxKind);
    let floatingFocus: HTMLElement | null = null;
    if (ctxKind && !chainEl && !this.ctxPrompt) floatingFocus = this.showdownPrompt(true); // focus without a known showdown location
    if (floatingFocus) bfs.appendChild(floatingFocus);
    if (this.selUnits.size && mine) bfs.appendChild(this.moveBar(moveDests));
    const passElsewhere = !!(this.idx.pass && (chainEl?.querySelector('[data-testid="pass"]') || this.ctxPrompt || floatingFocus));
    const table = h('div', { class: ['table', s.chain.length > 0 && 'has-chain'] },
      this.mat(op, false, optObjs),
      bfs,
      this.mat(me, true, optObjs, dests.has('base'), bfOpts.get('base')),
      chainEl,
    );
    const wide = this.wide();
    const dock = h('div', { class: 'dock' });
    const endBtn = this.endButton(passElsewhere);
    if (wide) table.appendChild(endBtn);
    const hud = this.hud(v);
    const main = h('div', { class: 'g-main' }, hud, table, dock, this.handZone(me, optObjs));
    // Prompts: compact ones sit next to the card / zone they are about (source card, chain card, runes for
    // payment, the battlefield for damage); big decisions float over the battlefields. Phones: compact
    // prompts dock in a bar above the hand.
    const promptEl = this.spectator() || ctxKind ? null : renderPrompt(this);
    // user 2026-11-30: "when selecting a card in mulligan its like the ui blinks and refreshes" — each pick redraws the
    // board, which replayed the panel's fade-in, every selection badge's pop and the option glow's pulse. A redraw of the
    // same decision is "steady": no fade-in, only the newly picked badge pops, the glow keeps its phase (--pulse-phase).
    const promptKey = v.pending ? `${v.pending.kind}|${v.pending.player}|${v.pending.prompt ?? ''}|${(v.pending.options ?? []).map(o => o.id).join(',')}` : '';
    const steady = !!promptEl && promptKey === this.lastPromptKey;
    if (promptEl && steady) {
      promptEl.classList.add('steady');
      for (const bd of promptEl.querySelectorAll<HTMLElement>('.sel-badge')) {
        const opt = bd.parentElement?.dataset.opt;
        if (opt && this.lastPromptSel.includes(opt)) bd.style.animation = 'none';
      }
    }
    this.lastPromptKey = promptEl ? promptKey : ''; this.lastPromptSel = [...this.pui.sel];
    this.root.style.setProperty('--pulse-phase', `-${Math.round(performance.now() % 1600)}ms`);
    const waiting = !!promptEl && promptEl.classList.contains('waiting');
    if (promptEl && waiting) hud.querySelector('.hud-status')?.replaceChildren(promptEl);
    else if (promptEl && !wide && promptEl.classList.contains('min')) dock.appendChild(promptEl);
    else if (promptEl) table.appendChild(promptEl);
    if (!wide && !dock.childElementCount) dock.appendChild(h('div', { class: 'status-line' }, this.statusText()));
    if (!wide) dock.appendChild(endBtn);
    this.root.append(main, this.side());
    if (promptEl && !waiting && wide) this.placePrompt(promptEl, table);
    if (this.status.banner) this.root.append(h('div', { class: 'banner', role: 'status' }, this.status.banner));
    if (s.winner !== null || s.phase === 'gameOver') this.root.append(this.gameOver());
    else if (this.status.ended) this.root.append(this.endedOverlay(this.status.ended));
    const log = this.root.querySelector('.log'); if (log && this.logScrollPinned) log.scrollTop = log.scrollHeight;
    // animations from previous view
    const youSame = this.prevYou === v.you;
    if (youSame) animate(animFrom.rects.size ? animFrom : prevSnap, this.root, this.prevState, s, me);
    this.prevState = s; this.prevYou = v.you; this.snap = null;
    this.scheduleLinks();
  }

  // ---------- UI-FEEDBACK: target lines / markers ----------
  /** An opponent's chain item whose targets were just finalized (not pending, targets set): flash them briefly. The
   *  opponent's choice in progress is never shown (their pending decision's options are not used for this). */
  private noteFinalizedTargets(s: GameState) {
    const me = this.me();
    for (const it of s.chain) {
      const tg = it.targets.flat();
      if (it.pending || !tg.length) continue;
      const key = `${it.id}|${tg.join(',')}`;
      if (this.seenTargets.has(key)) continue;
      this.seenTargets.add(key);
      if (this.prevState && (it.controller !== me || this.spectator())) {
        this.flash = { item: it.id, until: Date.now() + 2600 };
        if (this.flashTimer) clearTimeout(this.flashTimer);
        this.flashTimer = setTimeout(() => { this.flashTimer = null; this.drawLinks(); }, 2700);
      }
    }
  }
  private scheduleLinks() {
    requestAnimationFrame(() => this.drawLinks());
    if (this.linkTimer) clearTimeout(this.linkTimer);
    this.linkTimer = setTimeout(() => { this.linkTimer = null; this.drawLinks(); }, 340); // after FLIP animations settle
  }
  /** Element showing an object on the table (board, runes, hand, chain), not the prompt's copy. */
  private objEl(id: ObjId): HTMLElement | null {
    const s = this.view?.state; if (!s) return null;
    const bf = s.battlefields.findIndex(b => b.objId === id);
    if (bf >= 0) return this.root.querySelector(`[data-bf="${bf}"] .bf-head`);
    return this.root.querySelector<HTMLElement>(`.g-main :is(.table, .hand) [data-obj="${id}"]:not(.prompt *)`)
      ?? this.root.querySelector<HTMLElement>(`.chain-dock [data-item="${id}"]`);
  }
  /** Element of a decision option (board first, else the prompt's card / button). */
  private optEl(optId: string): HTMLElement | null {
    const all = [...this.root.querySelectorAll<HTMLElement>(`[data-opt="${CSS.escape(optId)}"]`)];
    return all.find(e => !e.closest('.prompt')) ?? all[0] ?? null;
  }
  /** Where the decision's source is shown: its chain card, its card on the table, else the prompt's source pill. */
  private sourceEl(src: ObjId | undefined): HTMLElement | null {
    if (!src) return null;
    return this.root.querySelector<HTMLElement>(`.chain-dock .chain-item.top[data-src="${src}"] .cs-card, .chain-dock [data-src="${src}"]`)
      ?? this.root.querySelector<HTMLElement>(`.g-main :is(.table, .hand) [data-obj="${src}"]:not(.prompt *)`)
      ?? this.root.querySelector<HTMLElement>('.prompt .p-src');
  }
  /** Lines from a source to its targets: the hovered option (dashed) and the selected ones (solid, with a reticle)
   *  while choosing targets; the targets of a hovered chain item; an opponent's just-finalized targets. */
  drawLinks() {
    for (const e of this.root.querySelectorAll('.tgt-flash')) e.classList.remove('tgt-flash');
    const v = this.view;
    // narrow layouts: the board scrolls under docked prompts, so lines could point at hidden cards — badges, rings and
    // the counter carry the feedback there (no hover on touch anyway)
    if (!this.root.isConnected || !v || !this.wide()) { this.linkSvg?.replaceChildren(); return; }
    const links: { from: HTMLElement; to: HTMLElement; kind: 'hover' | 'sel' | 'flash' }[] = [];
    const d = v.pending;
    if (this.pickState && d && d.kind === 'chooseTargets') {
      const src = this.sourceEl(d.source);
      if (src) {
        for (const o of this.pui.sel) { const el = this.optEl(o); if (el && el !== src) links.push({ from: src, to: el, kind: 'sel' }); }
        if (this.hoverOpt?.isConnected && this.hoverOpt !== src && !links.some(l => l.to === this.hoverOpt)) links.push({ from: src, to: this.hoverOpt, kind: 'hover' });
      }
    }
    if (this.flash && Date.now() > this.flash.until) this.flash = null;
    for (const [itemId, kind] of [[this.hoverChain, 'hover'], [this.flash?.item, 'flash']] as const) {
      const it = itemId ? v.state.chain.find(c => c.id === itemId) : undefined;
      if (!it) continue;
      const from = this.root.querySelector<HTMLElement>(`.chain-dock [data-item="${it.id}"] .cs-card, .chain-dock [data-item="${it.id}"]`);
      for (const t of it.targets.flat()) {
        const to = this.objEl(t); if (!from || !to) continue;
        to.classList.add('tgt-flash');
        links.push({ from, to, kind });
      }
    }
    if (!links.length) { this.linkSvg?.replaceChildren(); return; }
    const NS = 'http://www.w3.org/2000/svg';
    if (!this.linkSvg || !this.linkSvg.isConnected) {
      this.linkSvg = document.createElementNS(NS, 'svg') as SVGSVGElement;
      this.linkSvg.setAttribute('class', 'tgt-links'); this.linkSvg.setAttribute('aria-hidden', 'true');
      document.body.appendChild(this.linkSvg);
    }
    const svg = this.linkSvg;
    const mk = (tag: string, attrs: Record<string, string | number>) => { const e = document.createElementNS(NS, tag); for (const [k, x] of Object.entries(attrs)) e.setAttribute(k, String(x)); return e; };
    const defs = mk('defs', {});
    for (const k of ['hover', 'sel', 'flash']) {
      const m = mk('marker', { id: `tgt-arrow-${k}`, viewBox: '0 0 10 10', refX: 8, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' });
      m.appendChild(mk('path', { d: 'M0,0 L10,5 L0,10 z', class: `tgt-head ${k}` })); defs.appendChild(m);
    }
    const parts: Element[] = [defs];
    for (const l of links) {
      const a = l.from.getBoundingClientRect(), b = l.to.getBoundingClientRect();
      if (!a.width || !b.width) continue;
      const x1 = a.left + a.width / 2, y1 = a.top + a.height / 2, x2 = b.left + b.width / 2, y2 = b.top + b.height / 2;
      const dist = Math.hypot(x2 - x1, y2 - y1); if (dist < 8) continue;
      // stop at the target's edge (roughly) so the arrow head stays visible
      const r = Math.min(b.width, b.height) * 0.42, k = Math.max(0, (dist - r) / dist);
      const ex = x1 + (x2 - x1) * k, ey = y1 + (y2 - y1) * k;
      const mx = (x1 + ex) / 2 - (ey - y1) * 0.18, my = (y1 + ey) / 2 + (ex - x1) * 0.18;
      parts.push(mk('path', { d: `M${x1},${y1} Q${mx},${my} ${ex},${ey}`, class: `tgt-line ${l.kind}`, 'marker-end': `url(#tgt-arrow-${l.kind})` }));
      if (l.kind !== 'hover') parts.push(mk('circle', { cx: x2, cy: y2, r: Math.max(10, r * 0.55), class: `tgt-reticle ${l.kind}` }));
    }
    svg.replaceChildren(...parts);
  }
  /** Hovering an option (pick decision): target line from the source + hover style (CSS). */
  private hoverOption(el: HTMLElement) {
    el.addEventListener('pointerenter', () => { if (!this.pickState) return; this.hoverOpt = el; this.drawLinks(); });
    el.addEventListener('pointerleave', () => { if (this.hoverOpt === el) { this.hoverOpt = null; this.drawLinks(); } });
  }
  /** Light preview of where a hovered playable hand card / movable unit could go (from the legal-action index). */
  private hoverDests(el: HTMLElement, dests: () => (number | 'base')[]) {
    const sel = (d: number | 'base') => d === 'base' ? `[data-zone="base-${this.me()}"]` : `[data-bf="${d}"]`;
    el.addEventListener('pointerenter', e => {
      if ((e as PointerEvent).pointerType !== 'mouse' || this.dragging || this.selHand || this.selUnits.size || this.pickState) return;
      for (const d of dests()) this.root.querySelector(sel(d))?.classList.add('dest-preview');
    });
    el.addEventListener('pointerleave', () => { for (const x of this.root.querySelectorAll('.dest-preview')) x.classList.remove('dest-preview'); });
  }
  /** Selected-option badge: a check, or the pick number when the order matters. */
  private selBadge(optId: string): HTMLElement | null {
    const n = this.pui.sel.indexOf(optId);
    if (n < 0) return null;
    return h('span', { class: 'sel-badge', 'aria-hidden': 'true' }, this.pickState?.ordered ? String(n + 1) : '✓');
  }
  private topChainName(): string {
    const s = this.view!.state; const top = s.chain[s.chain.length - 1];
    if (!top) return '';
    return this.card(s.objects[top.source])?.name ?? 'the top item';
  }
  private passLabel(): string {
    const s = this.view!.state;
    if (s.chain.length) return `Pass — let ${this.topChainName()} resolve`;
    if (this.view!.pending?.kind === 'showdownAction') return 'Pass focus';
    return 'Pass';
  }
  /** The chain display ("now resolving"), on the right side of the board: the top item's card shown large with
   *  the pass / respond controls on top of it, the rest of the chain stacked beneath. */
  private chainStack(respond: boolean): HTMLElement | null {
    const v = this.view!; const s = v.state; const me = this.me();
    if (!s.chain.length) return null;
    const top = s.chain[s.chain.length - 1];
    const topName = this.topChainName();
    const who = (pl: PlayerId) => pl === me ? 'Your' : (s.players[pl]?.name ?? 'Opponent') + '’s';
    const targetsOf = (it: typeof top) => it.targets.flat().map(t => this.card(s.objects[t])?.name ?? '?');
    const p = v.pending;
    // UI-FEEDBACK: chain items as options of my pick decision (e.g. a counterspell's target), and hovering an item
    // shows its (public, finalized) targets on the board
    const chainOpt = (it: typeof top) => this.pickState && p?.options?.some(o => o.id === it.id) ? it.id : undefined;
    const wire = (el: HTMLElement, it: typeof top) => {
      el.dataset.item = it.id; el.dataset.src = it.source;
      el.addEventListener('pointerenter', () => { if (!it.pending && it.targets.flat().length) { this.hoverChain = it.id; this.drawLinks(); } });
      el.addEventListener('pointerleave', () => { if (this.hoverChain === it.id) { this.hoverChain = null; this.drawLinks(); } });
      const o = chainOpt(it);
      if (o === undefined) return el;
      const picked = this.pui.sel.includes(o);
      el.classList.add('opt', picked ? 'opt-sel' : 'ci-opt'); el.dataset.opt = o;
      el.setAttribute('role', 'button'); el.setAttribute('aria-pressed', String(picked)); el.tabIndex = 0;
      const bd = this.selBadge(o); if (bd) el.appendChild(bd);
      el.addEventListener('click', e => { e.stopPropagation(); this.onTarget(o); });
      el.addEventListener('keydown', e => { if ((e as KeyboardEvent).key === 'Enter' || (e as KeyboardEvent).key === ' ') { e.preventDefault(); this.onTarget(o); } });
      this.hoverOption(el);
      return el;
    };
    const canPass = respond && !!p && !!this.idx.pass;
    // top item: large card with the pass button on it
    const tsrc = s.objects[top.source]; const tc = this.card(tsrc);
    const big = tc ? renderCard(tc, { size: 'md', printed: this.printed(tsrc), eager: true, classes: ['ci-card', 'cs-big'] }) : cardBack(undefined, 'md', ['ci-card', 'cs-big']);
    big.removeAttribute('data-obj');
    const ttg = targetsOf(top);
    const topEl = h('div', { class: ['chain-item', 'top', top.controller === me ? 'mine' : 'theirs'], dataset: { card: tsrc?.cardId } },
      h('div', { class: 'cs-card' }, big,
        canPass ? h('button', { class: 'btn primary chain-pass', 'data-testid': 'pass', onClick: (e: Event) => { e.stopPropagation(); this.act(this.idx.pass!); } }, this.passLabel()) : null),
      h('div', { class: 'ci-body' },
        h('span', { class: 'ci-name', title: tc?.name ?? 'Hidden' }, tc?.name ?? 'Hidden'),
        top.label && top.label !== tc?.name ? h('span', { class: 'ci-sub', title: top.label }, top.label) : null,
        h('span', { class: 'ci-meta', title: `${who(top.controller)} ${top.kind}${ttg.length ? ' → ' + ttg.join(', ') : ''}` }, `${who(top.controller)} ${top.kind}${ttg.length ? ' → ' + ttg.join(', ') : ''}`)));
    wire(topEl, top);
    topEl.prepend(h('div', { class: 'ci-next' }, h('span', null, 'Resolves next'), h('b', { title: `${s.chain.length} item${s.chain.length > 1 ? 's' : ''} on the chain` }, String(s.chain.length))));
    this.hoverPreview(big, tc, ttg.length ? [`Targets: ${ttg.join(', ')}`] : [], this.printed(tsrc));
    const rest = [...s.chain].reverse().slice(1).map(it => {
      const src = s.objects[it.source]; const c = this.card(src);
      const thumb = c ? renderCard(c, { size: 'sm', printed: this.printed(src), eager: true, classes: ['ci-card'] }) : cardBack(undefined, 'sm', ['ci-card']);
      thumb.removeAttribute('data-obj');
      const tg = targetsOf(it);
      const desc = `${c?.name ?? 'Hidden'} — ${who(it.controller)} ${it.kind}${tg.length ? ' → ' + tg.join(', ') : ''}`;
      const el = h('div', { class: ['chain-item', 'ci-thumb', it.controller === me ? 'mine' : 'theirs'], dataset: { card: src?.cardId }, title: desc, 'aria-label': desc }, thumb);
      this.hoverPreview(el, c, tg.length ? [`Targets: ${tg.join(', ')}`] : [], this.printed(src));
      return wire(el, it);
    });
    const waitingFor = p ? (s.players[p.player]?.name ?? 'Opponent') : '';
    let foot: HTMLElement;
    if (respond && p) {
      const plays = this.idx.play.size + this.idx.activate.size + this.idx.moves.length;
      foot = h('div', { class: 'chain-act prompt ctx', 'data-testid': 'prompt', dataset: { kind: p.kind }, role: 'group', 'aria-label': p.prompt },
        top.controller === me && canPass ? null : h('div', { class: 'ca-msg' }, top.controller === me
          ? 'Resolves when both players pass.'
          : plays ? 'Or play a highlighted Reaction.' : 'No Reactions to play.'),
        (p.options ?? []).length ? h('div', { class: 'p-opts' }, (p.options ?? []).map(o => h('button', { class: 'btn small', 'data-testid': 'opt-' + o.id, onClick: () => this.submitChoose([o.id]) }, o.label))) : null,
        this.idx.other.length ? h('div', { class: 'p-opts' }, this.idx.other.map(a => h('button', { class: 'btn small', onClick: () => this.act(a) }, this.describe(a)))) : null,
        // no pass on the card (e.g. a hidden card): keep one here
        this.idx.pass && !canPass ? h('button', { class: 'btn primary', 'data-testid': 'pass', onClick: () => this.act(this.idx.pass!) }, this.passLabel()) : null);
    } else {
      foot = h('div', { class: 'chain-act waiting' }, p ? `${p.player === me && !this.spectator() ? 'You decide' : waitingFor + ' may respond'}…` : `${topName} is resolving…`);
    }
    return h('div', { class: ['chain-stack', 'chain-dock', rest.length > 0 && 'multi'], 'aria-label': `Chain: ${s.chain.length} item${s.chain.length > 1 ? 's' : ''}; top resolves first` },
      topEl, foot,
      rest.length ? h('div', { class: 'cs-items', title: 'Below the top item (resolve later, top to bottom)' }, rest) : null);
  }
  /** Showdown focus prompt, anchored at the showdown's battlefield. */
  private showdownPrompt(floating = false): HTMLElement {
    const v = this.view!; const s = v.state; const p = v.pending!;
    const combat = !!s.showdown?.isCombat;
    const plays = this.idx.play.size + this.idx.activate.size + this.idx.moves.length;
    return h('div', { class: ['ctx-prompt', 'prompt', 'ctx', floating && 'floating'], 'data-testid': 'prompt', dataset: { kind: p.kind }, role: 'group', 'aria-label': p.prompt },
      h('div', { class: 'cp-title' }, `${combat ? 'Combat' : 'Showdown'} — you have focus`),
      h('div', { class: 'cp-hint' }, plays ? 'Play an Action or Reaction (highlighted), or pass focus. Ends when both players pass in a row.' : 'Nothing to play. Ends when both players pass in a row.'),
      (p.options ?? []).length ? h('div', { class: 'p-opts' }, (p.options ?? []).map(o => h('button', { class: 'btn', 'data-testid': 'opt-' + o.id, onClick: () => this.submitChoose([o.id]) }, o.label))) : null,
      this.idx.other.length ? h('div', { class: 'p-opts' }, this.idx.other.map(a => h('button', { class: 'btn', onClick: () => this.act(a) }, this.describe(a)))) : null,
      this.idx.pass ? h('button', { class: 'btn primary', 'data-testid': 'pass', onClick: (e: Event) => { e.stopPropagation(); this.act(this.idx.pass!); } }, this.passLabel()) : null);
  }
  /** Shown while units are selected for a standard move. */
  private moveBar(dests: (number | 'base')[]): HTMLElement {
    const n = this.selUnits.size;
    return h('div', { class: 'move-bar', role: 'status', 'data-testid': 'move-bar' },
      h('span', null, h('b', null, `${n} unit${n > 1 ? 's' : ''} selected`), dests.length ? ' — click a glowing destination (or drag) to move them together' : ' — these units have no common destination'),
      h('button', { class: 'btn small', onClick: (e: Event) => { e.stopPropagation(); this.selUnits.clear(); this.render(); } }, 'Clear'));
  }
  private statusText(): string {
    const v = this.view; if (!v) return '';
    const pend = v.pending; const s = v.state;
    if (v.autoPass) return 'No legal plays — passing…';
    if (this.status.thinking != null) return `${s.players[this.status.thinking]?.name ?? 'Bot'} is thinking…`;
    return this.status.waitingFor ?? (pend ? (pend.player === this.me() && !this.spectator() ? (pend.kind === 'orderTriggers' ? 'Choose the order your triggered abilities resolve — 1 happens first' : pend.prompt) : `Waiting: ${s.players[pend.player]?.name ?? 'opponent'}`) : '');
  }

  /** Compact game HUD along the top edge (between the opponent's main deck and hand): menu, turn + phase,
   *  showdown / match / connection pills, seat switch, theme, log, and the status / waiting line. */
  private hud(v: PlayerView | null): HTMLElement {
    const s = v?.state;
    const me = this.me();
    const turnTxt = !s ? '' : (s.phase === 'mulligan' || v?.pending?.kind === 'mulligan') ? 'Mulligan' : s.phase === 'setup' ? 'Setup' : s.phase === 'gameOver' ? 'Game over' : `Turn ${s.turn} · ${s.activePlayer === me ? 'Your turn' : (s.players[s.activePlayer]?.name ?? 'Opponent') + "'s turn"}`;
    const st = this.status;
    return h('div', { class: 'hud g-top' },
      h('div', { class: 'hud-row' },
        h('button', { class: 'btn small menu-btn', onClick: () => this.menu(), 'aria-label': 'Game menu' }, '☰'),
        h('span', { class: ['turn', s && (s.activePlayer === me ? 'mine' : 'theirs')], 'aria-live': 'polite' }, turnTxt),
        h('span', { class: 'spacer' }),
        st.online ? h('span', { class: 'pill hide-xs', title: 'Connection' }, h('span', { class: 'dot', style: { width: '8px', height: '8px', borderRadius: '50%', background: st.opponentConnected ? 'var(--good)' : 'var(--bad)' } }), st.opponentConnected ? 'Online' : 'Opponent offline') : null,
        this.session.canSwitchSeat && s ? h('button', { class: 'btn small', onClick: () => this.session.switchSeat?.((1 - me) as PlayerId), title: 'Hotseat: switch which side you see' }, `⇄ ${s.players[me]?.name}`) : null,
        themeToggle(),
        soundToggle(),
        h('button', { class: 'btn small side-toggle', onClick: () => { this.sideOpen = !this.sideOpen; this.render(); }, 'aria-expanded': String(this.sideOpen) }, 'Log')),
      s ? h('div', { class: 'hud-row' },
        h('div', { class: 'phase', 'aria-label': 'Phase' }, PHASES.map(([p, l]) => h('span', { class: s.phase === p ? 'on' : '' }, l))),
        st.match && st.match.bestOf > 1 ? h('span', { class: 'pill hide-xs', title: 'Match score' }, `Game ${st.match.game} · ${st.match.wins[0]}–${st.match.wins[1]}`) : null) : null,
      s?.showdown ? h('span', { class: 'pill sd-pill' }, `${s.showdown.isCombat ? 'Combat' : 'Showdown'} at ${this.bfName(s.showdown.battlefieldIndex)} · focus: ${s.players[s.showdown.focus]?.name}`) : null,
      s ? h('div', { class: 'hud-status status-line' }, this.statusText()) : null,
    );
  }

  private recorder: GameRecorder | null = null;
  private menu() {
    const items: { label: string; onClick: () => void }[] = [];
    const v = this.view;
    if (v) items.push({ label: 'Download game log', onClick: () => { this.recorder?.update(v, true); const g = loadHistory()[0]; if (g && this.recorder) downloadText(`riftforge-game-${new Date(g.at).toISOString().slice(0, 16).replace(/[:T]/g, '-')}.txt`, gameText(g)); else toast('No log yet.', 'bad'); } });
    if (v && v.state.winner === null && this.status.mode !== 'botvbot') items.push({ label: 'Concede', onClick: async () => { if (await confirmDialog('Concede?', 'You will lose this game.', 'Concede')) this.act({ type: 'concede', player: this.me() }); } });
    const hs = this.session as GameSession & { claimWin?: () => string | null; disconnectedFor?: () => number };
    if (this.status.mode === 'host' && !this.status.opponentConnected && hs.claimWin) items.push({ label: 'Claim win (opponent gone)', onClick: () => { const e = hs.claimWin!(); if (e) toast(e, 'bad'); } });
    const rec = this.session.gameRecord?.();
    if (rec) items.push({ label: 'Export game record (for review)', onClick: () => this.exportRecord(rec) });
    for (const it of this.opts.menuItems?.() ?? []) items.push(it);
    items.push({ label: 'Rules text help', onClick: () => this.help() });
    items.push({ label: 'Leave game', onClick: async () => { if (!v || v.state.winner !== null || await confirmDialog('Leave the game?', this.status.online ? 'Your opponent will be told you left.' : 'This game will be lost.', 'Leave')) this.opts.onExit(); } });
    popover(this.root.querySelector('.hud .menu-btn')!, 'Menu', items);
  }
  /** COACH: hand the replayable game record to the player: save it as a file (copy dialog where saving isn't possible). */
  private exportRecord(rec: object) {
    const json = JSON.stringify(rec);
    const name = `riftforge-game-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`;
    void saveOrShow(name, json, { title: 'Game record', mime: 'application/json', note: 'Replay it with tools/review.ts to get a move-by-move review.' });
  }
  private help() {
    modal('How to play here', h('div', { class: 'col' },
      h('p', null, 'Everything is automated: the game only asks you for real decisions. Highlighted cards and zones are legal right now.'),
      h('ul', null,
        h('li', null, 'Play a card: click it in your hand (or drag it to a highlighted zone).'),
        h('li', null, 'Move units: click each unit you want to move (a blue ✓ marks it) or use “Select all” on a location, then click a glowing battlefield or your base, or drag the selection. One move takes them all together — select every unit before moving into a showdown.'),
        h('li', null, 'Abilities: click your legend, gear or a unit. If it has one usable ability it happens at once; otherwise you get a menu.'),
        h('li', null, 'Runes: click a rune to exhaust it for 1 Energy; right-click (long-press on touch, or its ↺ button) to recycle it for Power.'),
        h('li', null, 'Spells and abilities go on the chain, shown large on the right side of the board. The top item resolves when both players pass in a row: “Pass — let … resolve”. In a showdown, with nothing on the chain, you pass focus instead.'),
        h('li', null, 'Hover (or long-press on touch) any card to zoom it with its full rules text. Keywords show their reminder text.'),
        h('li', null, 'Exhausted cards are turned sideways, like on a real table.'),
        h('li', null, 'The round button in the middle of the board ends your turn. Passing happens on the chain card (right side) or on the showdown battlefield.')),
      h('h3', null, 'Battlefield colours'),
      h('div', { class: 'bf-legend' },
        h('span', { class: 'bfl me' }, 'Blue band on your side — you control it'),
        h('span', { class: 'bfl opp' }, 'Red band on their side — opponent controls it'),
        h('span', { class: 'bfl none' }, 'Grey outline — uncontrolled'),
        h('span', { class: 'bfl contested' }, 'Blue/red stripes — contested'),
        h('span', { class: 'bfl sd' }, '◎ / ⚔ — showdown / combat here')),
      h('div', { class: 'c-text', html: rulesHtml('Symbols: [1] energy, [A] any power, [C] power of your domains, [S] Might, [T] exhaust, [>] cost then effect.') })));
  }

  /** One player's half of the board. Desktop positions every piece on the full-bleed board (styles.css):
   *  opponent across the top (legend + champion far left, base, runes; deck / trash top-left, rune deck +
   *  floating pool top-right, score track and name plate top-right), you mirrored along the bottom (runes,
   *  base, legend + champion far right; rune deck + pool bottom-left, deck / trash bottom-right, score track and
   *  name plate bottom-left). Narrow screens stack `.m-bar` (counters) and `.m-row` (zones). */
  private mat(p: PlayerId, isMe: boolean, optObjs: Map<ObjId, string>, drop = false, bfOpt?: string): HTMLElement {
    const s = this.view!.state; const pl = s.players[p];
    if (!pl) return h('div');
    const legend = s.objects[pl.legend];
    // fixed-size slots: they keep their outline when empty (the champion leaves its zone), so nothing shifts
    const zoneSlot = (label: string, cls: string, content: HTMLElement | HTMLElement[] | null) =>
      h('div', { class: ['zslot', cls, !content && 'empty'] }, h('span', { class: 'zlabel' }, label), content);
    const champs = pl.championZone.map(id => this.slot(s.objects[id], optObjs));
    const active = s.activePlayer === p && s.phase !== 'gameOver';
    return h('section', { class: ['mat', isMe ? 'me' : 'opp', active && 'active'], 'aria-label': `${pl.name} — ${isMe ? 'you' : 'opponent'}` },
      h('div', { class: 'm-bar' },
        this.plate(p, isMe),
        this.scoreTrack(p, isMe),
        this.pile('Deck', `deck-${p}`, pl.mainDeck.length, 'back', undefined, 'Main deck', 'p-deck'),
        this.zonePile(p, 'trash'),
        this.pile('Rune deck', `runes-${p}`, pl.runeDeck.length, 'rune', undefined, 'Rune deck', 'p-runedeck'),
        this.poolEl(p),
        this.zonePile(p, 'banishment'),
        !isMe ? h('div', { class: 'hand-backs', 'aria-label': `${pl.hand.length} cards in hand`, title: `${pl.hand.length} cards in hand`, style: { '--n': String(Math.min(10, pl.hand.length)) } },
          // HIDDEN-IDS: the opponent's hand cards get fresh aliases whenever a card enters their hand, so the backs are keyed
          // by position (anim.ts flies a new back in from the deck) rather than by id
          pl.hand.slice(0, 10).map((_id, i, arr) => { const b = cardBack(`hand-${p}-${i}`, 'xs'); b.style.setProperty('--off', String(i - (arr.length - 1) / 2)); return b; }),
          h('span', { class: 'n' }, String(pl.hand.length))) : null),
      h('div', { class: 'm-row' },
        h('div', { class: 'mat-legend' },
          zoneSlot('Legend', 'z-legend', legend ? this.slot(legend, optObjs) : null),
          zoneSlot('Champion', 'z-champ', champs.length ? champs : null)),
        this.baseZone(p, isMe, optObjs, drop, bfOpt),
        this.runeRow(p, isMe, optObjs)),
    );
  }

  /** Name plate: name + small icons (you / opponent tag, active-turn dot, XP). */
  private plate(p: PlayerId, isMe: boolean): HTMLElement {
    const s = this.view!.state; const pl = s.players[p];
    const active = s.activePlayer === p && s.phase !== 'gameOver';
    return h('div', { class: ['plate', 'pname', active && 'active'] },
      h('span', { class: 'nm', title: pl.name }, pl.name),
      h('span', { class: 'plate-icons' },
        h('span', { class: 'tag' }, isMe ? 'You' : 'Opp'),
        active ? h('span', { class: 'turn-dot', title: 'Active player' }) : null,
        pl.xp ? h('span', { class: 'xp', title: 'Experience' }, `XP ${pl.xp}`) : null),
      // BOT-UPGRADE: the search AI on this seat is deciding
      this.status.thinking === p ? h('span', { class: 'thinking-pill', role: 'status', 'data-testid': 'thinking', dataset: { seat: p } }, 'Thinking…') : null);
  }
  /** Score track: numbered circles 0..victory score in a vertical zig-zag (current score highlighted). */
  private scoreTrack(p: PlayerId, isMe: boolean): HTMLElement {
    const s = this.view!.state; const pl = s.players[p];
    const vs = s.victoryScore || 8;
    return h('div', { class: 'score', dataset: { score: p }, style: { '--n': String(vs + 1) }, 'aria-label': `${pl.points} of ${vs} points`, title: `${pl.name}: ${pl.points} of ${vs} points` },
      Array.from({ length: vs + 1 }, (_, i) => {
        const row = isMe ? vs - i + 1 : i + 1;
        const col = i === vs ? '1 / 3' : (i % 2 === 0) === isMe ? '1' : '2';
        return h('i', { class: ['pt', i < pl.points && 'on', i === pl.points && 'cur', i === vs && 'win'], style: { gridRow: String(row), gridColumn: col } }, String(i));
      }),
      h('span', { class: 'num' }, `${pl.points}/${vs}`));
  }
  /** Floating (unspent) rune pool: "Floating · Energy N · Power N". */
  private poolEl(p: PlayerId): HTMLElement {
    const pl = this.view!.state.players[p];
    const power = Object.entries(pl.pool?.power ?? {}).filter(([, n]) => n) as [string, number][];
    const pw = power.reduce((a, [, n]) => a + n, 0);
    // restricted Adds ("Spend this Power only to play units or gear" — Iron Revenant, Daughter of the Void, …) live in
    // poolRestricted; they float too, so count and show them, marked with what they may be spent on
    const ONLY: Record<string, string> = { unitOrGear: 'units/gear', unit: 'units', gear: 'gear', spell: 'spells' };
    const restr = ((pl as { poolRestricted?: { kind: string; domain?: string; amount: number; only: string }[] }).poolRestricted ?? []).filter(r => r.amount > 0);
    const rE = restr.filter(r => r.kind === 'energy'), rP = restr.filter(r => r.kind === 'power');
    const e = (pl.pool?.energy ?? 0) + rE.reduce((a, r) => a + r.amount, 0);
    const pwAll = pw + rP.reduce((a, r) => a + r.amount, 0);
    const note = (rs: typeof restr) => rs.length ? h('span', { class: 'pool-only', title: rs.map(r => `${r.amount} only for ${ONLY[r.only] ?? r.only}`).join(', ') },
      ` (${rs.map(r => `${r.amount} ${ONLY[r.only] ?? r.only} only`).join(', ')})`) : null;
    const pips = (d: string, n: number) => Array.from({ length: n }, () => h('i', { class: `ico ico-pip pip-${d === 'any' ? 'Colorless' : d}` }));
    return h('div', { class: ['pool', (e > 0 || pwAll > 0) && 'has'], 'data-testid': `pool-${p}`, title: 'Floating rune pool (unspent Energy / Power)' },
      h('span', { class: 'pool-l' }, 'Floating'),
      h('span', { class: 'pool-v' }, 'Energy ', h('b', { class: 'e' }, String(e)), note(rE)),
      h('span', { class: 'pool-v' }, 'Power ', h('b', null, String(pwAll)), power.map(([d, n]) => h('span', null, pips(d, n))), rP.map(r => h('span', null, pips(r.domain ?? 'any', r.amount))), note(rP)));
  }

  /** Channelled runes beside the base: one row per domain, stacked. Click = exhaust for energy; right-click /
   *  long-press (or the ↺ button) = recycle for power. During payment, clicks build a manual payment. */
  private runeRow(p: PlayerId, isMe: boolean, optObjs: Map<ObjId, string>): HTMLElement {
    const s = this.view!.state; const pl = s.players[p];
    const mine = isMine(this.view!) && !this.spectator();
    const pay = mine && this.view!.pending?.kind === 'payment' && isMe;
    const groups = new Map<string, ObjId[]>();
    for (const id of pl.runesInPlay) { const d = mainDomain(this.card(s.objects[id])); (groups.get(d) ?? groups.set(d, []).get(d)!).push(id); }
    for (const g of groups.values()) g.sort((a, b) => Number(!!s.objects[a]?.exhausted) - Number(!!s.objects[b]?.exhausted));
    const rowEls = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([dom, ids]) => h('div', { class: 'rune-grp', style: { '--rc': DOMAIN_COLORS[dom as keyof typeof DOMAIN_COLORS] } },
      ids.map(id => this.rune(id, pay, optObjs)),
      groups.size > 1 ? h('span', { class: 'rune-n', title: `${dom}: ready / total` }, `${ids.filter(i => !s.objects[i]?.exhausted).length}/${ids.length}`) : null));
    const ready = pl.runesInPlay.filter(id => !s.objects[id]?.exhausted).length;
    // runes are shown at card size in one row; they overlap more as the row fills up
    const n = pl.runesInPlay.length;
    const ov = n <= 4 ? 0.06 : n <= 6 ? -0.18 : n <= 8 ? -0.36 : n <= 10 ? -0.5 : -0.6;
    // crowded rows: an exhausted (turned) rune is 1.4x wider, so it overlaps its neighbour by that much more (styles.css)
    return h('div', { class: ['zone', 'runes-zone', ov < 0 && 'crowded'], style: { '--rov': String(ov) }, 'aria-label': `Runes: ${ready} of ${pl.runesInPlay.length} ready` },
      h('span', { class: 'zlabel' }, 'Runes'),
      h('span', { class: 'zcount', title: 'Ready / total runes' }, `${ready}/${pl.runesInPlay.length}`),
      h('div', { class: 'runes' }, rowEls));
  }
  private rune(id: ObjId, pay: boolean, optObjs: Map<ObjId, string>): HTMLElement {
    const s = this.view!.state; const o = s.objects[id]; const c = this.card(o);
    const ex = this.pui.payEx.has(id), rc = this.pui.payRc.has(id);
    const sel = optObjs.has(id);
    const picked = sel && this.pui.sel.includes(optObjs.get(id)!);
    const noOpt = !sel && !pay && !!this.pickState?.places.has('runePool');
    const acts = (!pay && !sel && o?.controller === this.me() && this.idx.activate.get(id)) || [];
    const exhaustA = acts.find(a => a.type === 'activate' && a.abilityIndex === 950);
    const recycleA = acts.find(a => a.type === 'activate' && a.abilityIndex === 951);
    const primary = exhaustA ?? (acts.length === 1 ? acts[0] : undefined);
    const tip = `${c?.name ?? 'Rune'}${o?.exhausted ? ' (exhausted)' : ''}${exhaustA ? ' — click: exhaust for 1 Energy' : ''}${recycleA ? '; right-click / long-press: recycle for Power' : ''}`;
    const el: HTMLElement = h('div', {
      class: ['rune', o?.exhausted && 'exhausted', (pay || sel) && 'selectable', sel && 'opt', picked && 'opt-sel', noOpt && 'no-opt', acts.length > 0 && 'activatable', ex && 'pay-ex', rc && 'pay-rc'],
      dataset: { obj: id, card: o?.cardId, opt: sel ? optObjs.get(id) : undefined }, title: tip, 'aria-label': tip,
      'aria-pressed': sel ? String(picked) : undefined, 'aria-disabled': noOpt ? 'true' : undefined,
      role: pay || sel || acts.length > 0 ? 'button' : undefined, tabindex: pay || sel || acts.length > 0 ? 0 : undefined,
      onClick: (e: Event) => {
        e.stopPropagation();
        if (pay) { this.pui.cycleRune(id, !!o?.exhausted); this.render(); }
        else if (sel) this.onTarget(optObjs.get(id)!);
        else if (primary) this.act(primary);
        else if (acts.length) this.abilityMenu(id, el);
      },
    }, c ? renderCard(c, { size: 'sm', printed: this.printed(o), eager: true, classes: ['rune-card'] }) : cardBack(undefined, 'sm'),
      sel ? this.selBadge(optObjs.get(id)!) : null,
      recycleA ? h('button', { class: 'rune-rc', title: 'Recycle for Power', 'aria-label': `Recycle ${c?.name ?? 'rune'} for Power`, onClick: (e: Event) => { e.stopPropagation(); this.act(recycleA); } }, '↺') : null);
    el.querySelector('.card')?.removeAttribute('data-obj');
    if (sel) this.hoverOption(el);
    if (recycleA) {
      el.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); this.act(recycleA); });
      let t: ReturnType<typeof setTimeout> | null = null;
      el.addEventListener('pointerdown', e => { if ((e as PointerEvent).pointerType !== 'mouse') t = setTimeout(() => { t = null; this.longPressed = true; this.act(recycleA); }, 520); });
      const cancel = () => { if (t) { clearTimeout(t); t = null; } };
      el.addEventListener('pointerup', cancel); el.addEventListener('pointerleave', cancel);
    } else if (c) this.hoverPreview(el, c, o?.exhausted ? ['Exhausted'] : [], this.printed(o));
    return el;
  }

  /** Deck / trash / rune deck pile with a count badge (trash: top card face + eye icon, opens the viewer). */
  private pile(label: string, anchor: string, n: number, top: 'back' | 'rune' | GameObject | null | undefined, onClick: (() => void) | undefined, title: string, cls = ''): HTMLElement {
    let face: HTMLElement | null = null;
    if (n && top === 'back') face = cardBack(undefined, 'sm', ['pile-card']);
    else if (n && top === 'rune') face = cardBack(undefined, 'sm', ['pile-card', 'rune-back']);
    else if (n && top && typeof top === 'object') { const c = this.card(top); face = c ? renderCard(c, { size: 'sm', printed: this.printed(top), eager: true, classes: ['pile-card'] }) : cardBack(undefined, 'sm', ['pile-card']); face.removeAttribute('data-obj'); }
    const el = h(onClick ? 'button' : 'div', { class: ['pile', cls, !n && 'empty', n > 1 && 'stacked'], dataset: { anchor }, title: `${title}: ${n}`, onClick, 'aria-label': `${title}: ${n}` },
      face, h('span', { class: 'pile-n' }, h('b', null, String(n)), h('span', { class: 'pile-l' }, label)),
      onClick ? h('i', { class: 'eye', 'aria-hidden': 'true' }) : null);
    return el;
  }

  // ---------- UI-GAPS: cards used from zones that are not on the table (trash, banishment, anywhere else) ----------
  /** The ids in this list the player can play or activate right now. */
  private usable(ids: readonly ObjId[]): ObjId[] { return ids.filter(id => this.idx.play.has(id) || this.idx.activate.has(id)); }
  /** Legal plays / activations whose object the table does not show (not in a hand, base, battlefield, facedown, legend,
   *  champion, rune, trash or banishment spot): e.g. a card an effect lets you play from the top of your deck or a
   *  set-aside zone. They get their own glowing "More plays" button so no legal action is without an on-screen path. */
  elsewhereUsable(): ObjId[] {
    const s = this.view?.state; if (!s) return [];
    const shown = new Set<ObjId>(s.battlefields.map(b => b.objId));
    for (const pl of s.players) for (const id of [...pl.hand, ...pl.championZone, ...pl.base, ...pl.trash, ...pl.banishment, ...pl.runesInPlay, pl.legend]) shown.add(id);
    for (const o of Object.values(s.objects)) if ((o.zone === 'battlefield' || o.zone === 'facedown') && o.battlefieldIndex != null && s.battlefields[o.battlefieldIndex]) shown.add(o.id);
    return this.usable([...new Set([...this.idx.play.keys(), ...this.idx.activate.keys()])]).filter(id => !shown.has(id));
  }
  /** Trash pile / banishment eye: opens the zone viewer; glows (with a count) while a card inside can be used now. */
  private zonePile(p: PlayerId, zone: 'trash' | 'banishment'): HTMLElement {
    const pl = this.view!.state.players[p];
    const ids = zone === 'trash' ? pl.trash : pl.banishment;
    const n = this.usable(ids).length;
    const sel = !!this.selHand && ids.includes(this.selHand);
    const what = zone === 'trash' ? 'trash' : 'banishment';
    const anchor = `${zone === 'trash' ? 'trash' : 'banish'}-${p}`;
    const open = () => this.viewZone(`${pl.name}'s ${what}`, ids, anchor);
    const playN = n ? h('span', { class: 'play-n', 'aria-hidden': 'true' }, `▶ ${n}`) : null;
    const note = n ? ` — ${n} can be played now` : '';
    let el: HTMLElement;
    if (zone === 'trash') {
      const top = ids.length ? this.view!.state.objects[ids[ids.length - 1]] : null;
      el = this.pile('Trash', anchor, ids.length, top, open, `View trash${note}`, 'p-trash');
    } else {
      el = h('button', { class: 'eye-btn banish-eye', dataset: { anchor }, title: `View banishment (${ids.length})${note}`, 'aria-label': `View ${pl.name}'s banishment: ${ids.length}${note}`, onClick: open },
        h('i', { class: 'eye', 'aria-hidden': 'true' }), h('b', null, String(ids.length)));
    }
    if (n) { el.classList.add('has-play'); el.dataset.playable = String(n); el.appendChild(playN!); }
    if (sel) el.classList.add('selected');
    return el;
  }
  /** Zone viewer (trash, banishment, "More plays"): every card; the ones usable now glow and play / activate on click
   *  (the same flow as a hand card: destination highlights + popover when there is a choice), the rest are dimmed. */
  viewZone(title: string, ids: ObjId[], anchor?: string) {
    const s = this.view!.state;
    const usable = new Set(isMine(this.view!) && !this.spectator() ? this.usable(ids) : []);
    let close: () => void = () => {};
    const items = [...ids].reverse().map(id => {
      const o = s.objects[id]; const c = this.card(o);
      const can = usable.has(id);
      const cls = can ? ['legal'] : usable.size ? ['no-opt'] : [];
      const el = c ? renderCard(c, { size: 'md', obj: o, printed: this.printed(o), classes: cls }) : cardBack(id, 'md', cls);
      el.dataset.obj = id;   // the modal is outside the board root: no FLIP confusion
      if (c) this.hoverPreview(el, c, can ? ['Click to use it now'] : [], this.printed(o));
      if (can) {
        const use = () => { close(); this.useFromZone(id, anchor); };
        el.setAttribute('role', 'button'); el.tabIndex = 0; el.setAttribute('aria-label', `${c?.name ?? 'Card'}: click to use it now`);
        el.addEventListener('click', e => { e.stopPropagation(); use(); });
        el.addEventListener('keydown', e => { if ((e as KeyboardEvent).key === 'Enter' || (e as KeyboardEvent).key === ' ') { e.preventDefault(); use(); } });
      } else if (usable.size) el.setAttribute('aria-disabled', 'true');
      return el;
    });
    close = modal(title, h('div', { class: 'col zone-view', 'data-testid': 'zone-view' },
      usable.size ? h('p', { class: 'hint' }, usable.size === 1 ? 'The glowing card can be used now — click it to play it.' : `The ${usable.size} glowing cards can be used now — click one to play it.`) : null,
      ids.length ? h('div', { class: 'gallery' }, items) : h('p', { class: 'muted' }, 'Empty.')), undefined, { wide: true });
  }
  /** Play / activate a card picked in the zone viewer (the viewer is closed; popovers anchor at the zone's button). */
  private useFromZone(id: ObjId, anchor?: string) {
    hidePreview();
    const sel = anchor ? `[data-anchor="${anchor}"]` : '[data-testid="elsewhere-plays"]';
    const el = this.root.querySelector<HTMLElement>(sel) ?? this.root;
    if (this.idx.play.has(id)) { this.onPlayClick(id, el, sel); return; }
    const acts = this.idx.activate.get(id) ?? [];
    if (acts.length === 1) this.act(acts[0]); else if (acts.length) this.abilityMenu(id, el, false, sel);
  }

  /** Non-unit, non-attached cards first? No: table order (timestamp); attached gear rides under its unit. */
  private slots(objs: GameObject[], optObjs: Map<ObjId, string>): HTMLElement[] {
    const s = this.view!.state;
    const attached = new Map<ObjId, GameObject[]>();
    for (const o of objs) if (o.attachedTo && s.objects[o.attachedTo]) (attached.get(o.attachedTo) ?? attached.set(o.attachedTo, []).get(o.attachedTo)!).push(o);
    return objs.filter(o => !(o.attachedTo && objs.some(u => u.id === o.attachedTo))).map(o => this.slot(o, optObjs, attached.get(o.id) ?? []));
  }
  /** A card on the table: rotated 90° when exhausted, attached gear tucked underneath. */
  slot(o: GameObject | undefined, optObjs: Map<ObjId, string>, gear: GameObject[] = []): HTMLElement {
    if (!o) return h('span');
    const el = this.objCard(o, 'sm', optObjs);
    const g = gear.map((x, i) => { const ge = this.objCard(x, 'sm', optObjs); ge.classList.add('gear-under'); ge.style.setProperty('--gi', String(i + 1)); return ge; });
    return h('div', { class: ['slot', o.exhausted && 'exh', o.faceDown && 'fd'], style: { '--gears': String(gear.length) } }, g.reverse(), el);
  }

  /** "Select all" for a location with several units that can move: one standard move takes them together. */
  private selectAllChip(objs: GameObject[]): HTMLElement | null {
    const movable = objs.filter(o => this.idx.movable.has(o.id)).map(o => o.id);
    if (movable.length < 2) return null;
    const all = movable.every(id => this.selUnits.has(id));
    return h('button', {
      class: ['sel-all', all && 'on'], 'data-testid': 'select-all', title: all ? 'Deselect these units' : 'Select every unit here that can move, then pick one destination',
      onClick: (e: Event) => { e.stopPropagation(); this.selHand = null; if (all) movable.forEach(id => this.selUnits.delete(id)); else movable.forEach(id => this.selUnits.add(id)); this.render(); },
    }, all ? `✓ ${movable.length} selected` : `Select all ${movable.length}`);
  }

  private baseZone(p: PlayerId, isMe: boolean, optObjs: Map<ObjId, string>, drop = false, bfOpt?: string): HTMLElement {
    const s = this.view!.state; const pl = s.players[p];
    const objs = (pl?.base ?? []).map(id => s.objects[id]).filter(Boolean);
    // width in card widths (a turned card 1.4, +0.22 per attached gear, as styles.css .slot); room for about 5.5
    const tops = objs.filter(o => !(o.attachedTo && objs.some(u => u.id === o.attachedTo)));
    const units = tops.reduce((a, o) => a + (o.exhausted ? 1.4 : 1) + 0.22 * objs.filter(g => g.attachedTo === o.id).length, 0);
    const crowd = units > 5.5 && tops.length > 1 ? -Math.min(0.8, (units - 5.5) / (tops.length - 1) + 0.08) : 0;
    return h('div', {
      class: ['zone', 'base', drop && 'drop', bfOpt && 'target', bfOpt && 'opt', bfOpt && this.pui.sel.includes(bfOpt) && 'opt-sel'], dataset: { drop: isMe && drop ? 'base' : undefined, zone: `base-${p}`, opt: bfOpt }, 'aria-label': `${pl?.name} base`,
      onClick: drop ? () => this.onDest('base') : bfOpt ? () => this.onTarget(bfOpt) : undefined,
    },
      h('span', { class: 'zlabel' }, 'Base'),
      h('span', { class: 'zcount', title: 'Cards in base' }, String(objs.length)),
      isMe ? this.selectAllChip(objs) : null,
      // PLAYTESTER: a full base overlaps its cards (like the rune row) instead of overflowing under the legend / champion slots
      // (earlier cards on top: each card keeps its right part visible, where its attached gear peeks out)
      h('div', { class: ['zone-cards', crowd < 0 && 'crowded'], style: crowd < 0 ? { '--bov': String(crowd) } : undefined },
        this.slots(objs, optObjs).map((e, i, all) => { if (crowd < 0) e.style.zIndex = String(all.length - i); return e; })));
  }

  private battlefield(i: number, drop: boolean, bfOpt: string | undefined, optObjs: Map<ObjId, string>): HTMLElement {
    const s = this.view!.state; const b = s.battlefields[i]; const me = this.me();
    const bfObj = s.objects[b.objId]; const bc = this.card(bfObj);
    const units = this.unitsAt(i);
    const mineU = units.filter(o => o.controller === me), oppU = units.filter(o => o.controller !== me);
    const ctrl = b.controller === null ? 'none' : b.controller === me ? 'me' : 'opp';
    const sd = s.showdown?.battlefieldIndex === i;
    const fd = this.facedownAt(i);
    const bfCard = bc ? renderCard(bc, { size: 'sm', printed: this.printed(bfObj), eager: true, classes: ['bf-card'] }) : h('div', { class: 'card landscape bf-card' });
    bfCard.removeAttribute('data-obj');
    const mightSum = (us: GameObject[]) => us.reduce((a, o) => a + (objMight(o, this.card(o)) ?? 0), 0);
    const ctrlText = ctrl === 'none' ? 'Uncontrolled' : ctrl === 'me' ? 'You control this battlefield' : 'Your opponent controls this battlefield';
    const status = [ctrlText, b.contested ? 'Contested' : '', sd ? (s.showdown!.isCombat ? 'Combat here' : 'Showdown here') : ''].filter(Boolean).join(' · ');
    // control is shown as colour + position (a band on the controller's side), contested as stripes: no labels on the art
    // UI-GAPS: a battlefield's activated ability (Black Market "[A][A]: Draw 1 …"): the head glows and uses it on click
    // (a menu when there are several); while a play / move destination or a battlefield option is shown, the click
    // goes to the battlefield instead
    const bfActs = !drop && !bfOpt && !this.pickState ? this.idx.activate.get(b.objId) ?? [] : [];
    const actTip = bfActs.length ? ` — click to use: ${bfActs.map(a => this.describe(a).replace(/^Activate: /, '')).join(' / ')}` : '';
    const useBf = (e: Event) => { e.stopPropagation(); if (bfActs.length === 1) this.act(bfActs[0]); else this.abilityMenu(b.objId, head); };
    const head = h('div', {
      class: ['bf-head', bfActs.length > 0 && 'activatable'], dataset: { card: bfObj?.cardId, bfObj: bfActs.length ? b.objId : undefined }, tabindex: 0, title: status + actTip,
      role: bfActs.length ? 'button' : undefined, 'aria-label': `${bc?.name ?? 'Battlefield'}. ${status}${actTip}. ${bc?.text ?? ''}`,
      onClick: bfActs.length ? useBf : undefined,
      onKeydown: bfActs.length ? (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); useBf(e); } } : undefined,
    },
      h('span', { class: 'bf-band', 'aria-hidden': 'true' }), bfCard,
      sd ? h('span', { class: 'bf-sd', title: s.showdown!.isCombat ? 'Combat' : 'Showdown', 'aria-hidden': 'true' }, s.showdown!.isCombat ? '⚔' : '◎') : null,
      bfActs.length ? h('span', { class: 'bf-act', 'aria-hidden': 'true' }, bfActs.length > 1 ? `▶ ${bfActs.length}` : '▶') : null);
    // user 2026-11-28: no tooltip hints on hover — just the card (and who controls it)
    this.hoverPreview(head, bc, [status], this.printed(bfObj));
    const ctx = this.ctxPrompt && this.ctxPrompt.bf === i ? this.ctxPrompt.el : null;
    const bfEl = h('div', {
      class: ['bf', `ctrl-${ctrl}`, b.contested && 'contested', sd && 'showdown', drop && 'drop', bfOpt && 'target', bfOpt && 'opt', bfOpt && this.pui.sel.includes(bfOpt) && 'opt-sel'],
      dataset: { bf: i, drop: drop ? `bf:${i}` : undefined, opt: bfOpt }, 'aria-label': `Battlefield ${bc?.name ?? i + 1}: ${status}`,
      onClick: drop ? () => this.onDest(i) : bfOpt ? () => this.onTarget(bfOpt) : undefined,
    },
      h('div', { class: 'bf-units opp' }, this.slots(oppU, optObjs)),
      h('div', { class: 'bf-mid' },
        head,
        fd.length ? h('div', { class: 'bf-fd', title: 'Facedown (hidden) card' }, fd.map(o => this.slot(o, optObjs))) : null,
        ctx),
      h('div', { class: 'bf-units me' }, this.slots(mineU, optObjs)),
      this.selectAllChip(mineU),   // a small chip in the box's bottom-left corner (takes no room from the cards)
      // unit counts / Might totals, small in the box corners (theirs top, yours bottom)
      h('span', { class: ['bf-might', 'opp', !oppU.length && 'none'], title: `Opponent: ${oppU.length} unit${oppU.length === 1 ? '' : 's'}, Might ${mightSum(oppU)}` }, oppU.length ? h('i', { class: 'ico ico-might' }) : null, oppU.length ? String(mightSum(oppU)) : '0'),
      h('span', { class: ['bf-might', 'me', !mineU.length && 'none'], title: `You: ${mineU.length} unit${mineU.length === 1 ? '' : 's'}, Might ${mightSum(mineU)}` }, mineU.length ? h('i', { class: 'ico ico-might' }) : null, mineU.length ? String(mightSum(mineU)) : '0'));
    if (bfOpt) { this.hoverOption(bfEl); if (this.pui.sel.includes(bfOpt)) bfEl.appendChild(h('span', { class: 'sel-badge bf-badge', 'aria-hidden': 'true' }, '\u2713')); }
    return bfEl;
  }

  private handZone(p: PlayerId, optObjs: Map<ObjId, string>): HTMLElement {
    const s = this.view!.state; const pl = s.players[p];
    const ids = pl?.hand ?? [];
    const n = ids.length;
    const spread = Math.min(5, 36 / Math.max(1, n));
    const overlap = n <= 4 ? -0.02 : n <= 6 ? -0.1 : n <= 8 ? -0.2 : n <= 10 ? -0.28 : -0.34;
    const mulligan = isMine(this.view!) && this.view!.pending?.kind === 'mulligan';
    const cards = ids.map((id, i) => {
      const o = s.objects[id]; const off = i - (n - 1) / 2;
      const el = this.objCard(o, 'md', optObjs, true);
      // BASICS BX-4: the current cost (engine PlayerView.costs) when cost modifications change it from the printed cost
      const ec = this.view!.costs?.[id]; const pc = s.cards[o.cardId];
      if (ec && pc && (ec.energy !== (pc.energy ?? 0) || ec.power.length !== (pc.power ?? 0))) {
        const lbl = [String(ec.energy), ...ec.power.map(x => (x === 'any' ? 'A' : x.map(d => d[0]).join('/')))].join(' ');
        el.appendChild(h('span', { class: ['eff-cost', ec.energy < (pc.energy ?? 0) || ec.power.length < (pc.power ?? 0) ? 'down' : 'up'], title: `Current cost: ${lbl}`, 'data-testid': 'eff-cost' }, lbl));
      }
      el.style.setProperty('--rot', `${off * spread}deg`);
      el.style.setProperty('--lift', `${off * off * 1.2}px`);
      // hover zooms in place: grow from the bottom, towards the centre for edge cards (stays on screen)
      el.style.setProperty('--ox', `${n <= 1 ? 50 : Math.round(15 + 70 * (i / (n - 1)))}%`);
      el.style.zIndex = String(i + 1);
      if (mulligan && this.pui.sel.includes(optObjs.get(id) ?? '')) el.classList.add('marked');
      el.addEventListener('pointerenter', e => { if ((e as PointerEvent).pointerType === 'mouse' && !this.dragging) this.handZoom(el); });
      el.addEventListener('pointerleave', () => this.handZoom(null));
      el.addEventListener('focus', () => { if (el.matches(':focus-visible')) this.handZoom(el); });
      el.addEventListener('blur', () => this.handZoom(null));
      el.addEventListener('pointerdown', () => this.handZoom(null));
      return el;
    });
    // UI-GAPS: legal plays of cards the table doesn't show (e.g. "you may play the top card of your deck")
    const elsewhere = this.elsewhereUsable();
    const more = elsewhere.length ? h('button', { class: ['btn', 'small', 'more-plays', 'has-play'], 'data-testid': 'elsewhere-plays', dataset: { playable: elsewhere.length },
      title: 'Cards you can use now that are not on the table', onClick: (e: Event) => { e.stopPropagation(); this.viewZone('More plays', elsewhere); } }, `▶ More plays (${elsewhere.length})`) : null;
    return h('div', { class: 'hand-wrap' }, more, h('div', { class: 'hand', style: { '--overlap': String(overlap) }, 'aria-label': `Your hand, ${n} cards` }, cards));
  }

  /** Last rendered decision (kind|player|prompt|option ids) and its selection: a redraw of the same one doesn't re-animate. */
  private lastPromptKey = '';
  private lastPromptSel: string[] = [];

  /** In-place zoom of a hand card: a larger, non-interactive copy rising from the card's spot (kept on screen).
   *  The real card keeps its small hit area, so moving the pointer up to the board isn't blocked. */
  private zoomEl: HTMLElement | null = null;
  handZoom(el: HTMLElement | null) {
    if (el && popoverOpen()) return;   // never cover an open menu
    this.zoomEl?.remove(); this.zoomEl = null;
    if (!el || !el.isConnected || window.innerWidth < 600) return;
    playSfx('hover');
    const r = el.getBoundingClientRect();
    const hw = parseFloat(getComputedStyle(el).width) || r.width;
    // user 2026-11-30: "the cards in hand … should be the same size as the azir in my base there when i hover" — the zoom is
    // the size of the hover preview of a card on the board (.card.size-xl, up to 300px), rising from the card's spot
    const W = Math.max(hw, previewCardWidth());
    const z = el.cloneNode(true) as HTMLElement;
    z.removeAttribute('data-obj'); z.removeAttribute('tabindex'); z.setAttribute('aria-hidden', 'true');
    z.classList.add('hand-zoom'); z.classList.remove('marked');
    const left = Math.max(6, Math.min(window.innerWidth - W - 6, r.left + r.width / 2 - W / 2));
    Object.assign(z.style, { position: 'fixed', left: left + 'px', bottom: '6px', top: 'auto', margin: '0', transform: 'none', rotate: 'none', zIndex: '45', pointerEvents: 'none' });
    z.style.setProperty('--w', W + 'px');
    document.body.appendChild(z);
    this.zoomEl = z;
  }

  /** Might breakdown lines for the zoom ("+2 Bulwark Hymn (this turn)", "+1 buff", "+3 Assault (attacking)"...). */
  mightBreakdown(o: GameObject, c: CardRec | undefined): string[] {
    if (!c || c.might == null) return [];
    const s = this.view!.state;
    const cur = objMight(o, c);
    const dur = (d?: string) => d === 'static' || d === 'permanent' || !d ? '' : d === 'endOfTurn' ? ' (this turn)' : d === 'endOfCombat' ? ' (this combat)' : d === 'nextTurn' ? ' (until next turn)' : d === 'whileSource' ? ' (while its source stays)' : '';
    const sign = (n: number) => (n > 0 ? '+' : '') + n;
    const srcName = (id: ObjId | null | undefined) => (id ? this.card(s.objects[id])?.name : undefined);
    const lines: string[] = [];
    const ds = (o.derived as { mightSources?: { source: ObjId | null; label?: string; amount: number; duration?: string }[] } | undefined)?.mightSources;
    if (Array.isArray(ds) && ds.length) {
      for (const x of ds) {
        if (!x.amount || (x.source === null && /^base might$/i.test(x.label ?? ''))) continue; // the printed value is the header
        const name = srcName(x.source);
        const label = x.label && name && !x.label.includes(name) ? `${name} — ${x.label}` : x.label ?? name ?? 'effect';
        lines.push(`${sign(x.amount)} ${label}${dur(x.duration)}`);
      }
    } else {
      let known = 0;
      for (const m of o.modifiers ?? []) {
        if (m.setMight != null) { lines.push(`Might set to ${m.setMight} by ${srcName(m.source) ?? 'an effect'}${dur(m.duration)}`); continue; }
        if (m.might) { known += m.might; lines.push(`${sign(m.might)} ${srcName(m.source) ?? m.note ?? 'effect'}${dur(m.duration)}`); }
      }
      const buff = o.counters?.buff ?? 0; if (buff) { known += buff; lines.push(`${sign(buff)} buff`); }
      const kws = objKeywords(o, c);
      const kv = (k: string) => { const m = kws.map(x => new RegExp(`^${k}(?: (\\d+))?$`).exec(x)).find(Boolean); return m ? Number(m[1] ?? 1) : 0; };
      if (o.combatRole === 'attacker' && kv('Assault')) { known += kv('Assault'); lines.push(`+${kv('Assault')} Assault (attacking)`); }
      if (o.combatRole === 'defender' && kv('Shield')) { known += kv('Shield'); lines.push(`+${kv('Shield')} Shield (defending)`); }
      const gear = Object.values(s.objects).filter(g => g.attachedTo === o.id).map(g => this.card(g)?.name).filter(Boolean);
      const rest = cur != null && !o.modifiers?.some(m => m.setMight != null) ? cur - c.might - known : 0;
      if (rest) lines.push(`${sign(rest)} ${gear.length ? `equipment / other effects (${gear.join(', ')})` : 'other effects (static abilities)'}`);
    }
    if (cur === c.might && !lines.length) return [];
    return [`Might ${cur} (printed ${c.might})`, ...lines];
  }

  /** Render a game object as an interactive card. */
  objCard(o: GameObject | undefined, size: 'xs' | 'sm' | 'md', optObjs: Map<ObjId, string>, inHand = false): HTMLElement {
    if (!o) return h('span');
    const c = this.card(o);
    const id = o.id;
    const playable = this.idx.play.has(id);
    const movable = this.idx.movable.has(id);
    const activatable = this.idx.activate.has(id);
    const opt = optObjs.get(id);
    const classes: string[] = [];
    const pend = this.view!.pending;
    const picked = opt !== undefined && this.pui.sel.includes(opt);
    if (opt !== undefined) classes.push('opt', picked ? 'selected' : 'targetable', ...(picked ? ['opt-sel'] : []));
    else if (this.pickState?.places.has(placeOf(o.zone))) classes.push('no-opt');
    else if (playable || movable || activatable) classes.push('legal');
    if (this.selHand === id || this.selUnits.has(id)) classes.push('selected');
    if (this.selUnits.has(id)) classes.push('move-sel');
    if (o.faceDown && c) classes.push('facedown-own');
    const top = this.view!.state.chain[this.view!.state.chain.length - 1];
    if (top && top.source === id && !inHand) classes.push('on-chain');
    const printed = this.printed(o);
    const el = c ? renderCard(c, { size, obj: o, classes, showText: inHand ? false : undefined, printed, eager: true }) : cardBack(id, size, classes);
    if (inHand) el.classList.add('in-hand');
    // your face-down cards: "▶ Free" when you can play them from hiding now, "Next turn" the turn you hid them
    if (o.faceDown && c && o.controller === this.view!.you) {
      const st = playable ? h('span', { class: 'c-hide-state ready', 'data-testid': 'hidden-ready' }, '▶ Free')
        : (o as { hiddenTurn?: number }).hiddenTurn === this.view!.state.turn ? h('span', { class: 'c-hide-state wait', 'data-testid': 'hidden-wait' }, 'Next turn') : null;
      if (st) el.appendChild(st);
    }
    el.tabIndex = (opt !== undefined || playable || movable || activatable) ? 0 : -1;
    if (opt !== undefined) {
      el.setAttribute('role', 'button'); el.setAttribute('aria-pressed', String(picked)); el.dataset.opt = opt;
      const bd = this.selBadge(opt); if (bd) el.appendChild(bd);
      this.hoverOption(el);
    } else if (this.pickState) el.setAttribute('aria-disabled', 'true');
    if (opt === undefined && (playable || movable)) this.hoverDests(el, () => playable ? this.playDestinations(id) : moveDestinations(this.idx, [id]));
    const extra: string[] = [];
    extra.push(...this.mightBreakdown(o, c));
    if (o.damage) extra.push(`Damage: ${o.damage}`);
    if (o.stunned) extra.push('Stunned');
    for (const md of o.modifiers ?? []) if (md.note && !md.might) extra.push(md.note);
    // user 2026-11-28: no hover tooltips/hints — only the "why" lines (Might changes, damage, stun, effect notes)
    this.hoverPreview(el, c, extra, printed, inHand);
    const acts = this.idx.activate.get(id) ?? [];
    const onActivate = () => {
      if (opt !== undefined) { this.onTarget(opt); return; }
      if (pend?.kind === 'mulligan') return;
      if (playable) { this.onPlayClick(id, el); return; }
      if (movable) {
        if (this.selUnits.has(id)) this.selUnits.delete(id); else this.selUnits.add(id);
        this.selHand = null;
        if (activatable && this.selUnits.has(id)) this.abilityMenu(id, el, true);
        this.render(); return;
      }
      // a single legal ability happens on click; a menu only when there's a real choice
      if (acts.length === 1) { this.act(acts[0]); return; }
      if (activatable) { this.abilityMenu(id, el); return; }
    };
    el.addEventListener('click', e => { e.stopPropagation(); if (!this.dragJustEnded) onActivate(); });
    el.addEventListener('keydown', e => { if ((e as KeyboardEvent).key === 'Enter' || (e as KeyboardEvent).key === ' ') { e.preventDefault(); onActivate(); } });
    if ((playable || movable) && opt === undefined) this.enableDrag(el, id, playable ? 'play' : 'move');
    return el;
  }

  /** Zoom on hover (mouse), long-press (touch), right-click, or keyboard focus. Hand cards zoom in place via CSS
   *  instead (mouse); they still get the zoom on long-press. */
  private hoverPreview(el: HTMLElement, c: CardRec | undefined, extra: string[] = [], printed: string | null = null, inHand = false) {
    if (!c) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    el.addEventListener('pointerenter', e => { if ((e as PointerEvent).pointerType === 'mouse' && !this.dragging && !inHand) showPreview(c, el, extra, printed); });
    el.addEventListener('pointerleave', () => { hidePreview(); if (timer) clearTimeout(timer); });
    el.addEventListener('focus', () => { if (el.matches(':focus-visible')) showPreview(c, el, extra, printed); });
    el.addEventListener('blur', () => hidePreview());
    el.addEventListener('pointerdown', e => { if ((e as PointerEvent).pointerType !== 'mouse') { timer = setTimeout(() => { showPreview(c, el, extra, printed); this.longPressed = true; }, 420); } });
    el.addEventListener('pointerup', () => { if (timer) clearTimeout(timer); if (this.longPressed) { this.longPressed = false; setTimeout(() => hidePreview(), 1800); } });
    el.addEventListener('contextmenu', e => { e.preventDefault(); showPreview(c, el, extra, printed); });
  }
  private longPressed = false;
  private dragJustEnded = false;

  // ---------- play / move ----------
  playDestinations(id: ObjId): (number | 'base')[] {
    const acts = this.idx.play.get(id) ?? [];
    const out = new Set<number | 'base'>();
    for (const a of acts) {
      if (a.type === 'playCard') out.add(a.destination ?? 'base');
      else if (a.type === 'hide') out.add(a.battlefieldIndex);
    }
    return [...out];
  }
  describe(a: Action): string {
    switch (a.type) {
      case 'playCard': {
        const parts = [a.destination === undefined ? 'Play' : a.destination === 'base' ? 'Play to base' : `Play to ${this.bfName(a.destination)}`];
        if (a.mode) parts.push(`(mode ${a.mode})`); if (a.x !== undefined) parts.push(`(X=${a.x})`); if (a.hidden) parts.push('(hidden)');
        return parts.join(' ');
      }
      case 'hide': return `Hide at ${this.bfName(a.battlefieldIndex)}`;
      case 'activate': return `Activate: ${this.abilityLabel(a.obj, a.abilityIndex)}`;
      case 'move': return `Move ${a.units.length > 1 ? a.units.length + ' units' : this.card(this.obj(a.units[0]))?.name ?? 'unit'} to ${a.to === 'base' ? 'base' : this.bfName(a.to)}`;
      case 'pass': return 'Pass';
      case 'endTurn': return 'End turn';
      case 'concede': return 'Concede';
      case 'assignDamage': return 'Assign damage';
      case 'choose': return 'Choose ' + a.optionIds.join(', ');
      case 'cancel': return 'Cancel';
    }
  }
  /** Cost of playing a card now, from the view's cost table ("2 Energy + 1 Chaos", "free"). */
  private costLabel(id: ObjId): string | null {
    const c = this.view?.costs?.[id]; if (!c) return null;
    const pw = new Map<string, number>();
    for (const p of c.power) { const k = p === 'any' ? 'Power' : p.length === 1 ? p[0] : p.join('/'); pw.set(k, (pw.get(k) ?? 0) + 1); }
    const parts = [c.energy ? `${c.energy} Energy` : '', ...[...pw].map(([k, n]) => `${n} ${k}`)].filter(Boolean);
    return parts.length ? parts.join(' + ') : 'free';
  }
  /**
   * Menu items for playing a card (user 2026-11-30: "make hidden card more intuitive when played … very clunky … easy to
   * misclick"). A card that can also be hidden gets two labelled groups — "Play now — <cost>" and "Hide face down — 1 Power" —
   * with a line saying what hiding does; a face-down card of yours reads "Play from hiding — free".
   */
  playItems(id: ObjId, acts: Action[]): PopItem[] {
    const o = this.obj(id); const name = this.card(o)?.name ?? 'card';
    const done = (a: Action) => () => { this.selHand = null; this.act(a); };
    const hides = acts.some(a => a.type === 'hide');
    const cost = this.costLabel(id);
    if (o?.faceDown) return acts.map(a => {
      const to = a.type === 'playCard' && typeof a.destination === 'number' ? this.bfName(a.destination) : null;
      return { label: `Play from hiding${cost === 'free' || !cost ? ' — free' : ` — ${cost}`}`, note: `Reveals ${name}${to ? ` at ${to}` : ''}.`, primary: true, onClick: done(a), testid: 'play-from-hiding', title: this.describe(a) };
    });
    if (!hides) return acts.map(a => ({ label: this.describe(a), onClick: done(a) }));
    const kc = this.card(o)?.keywordCosts?.Hidden;
    const hideCost = kc ? kc.replace(/\[A\]/g, '1 Power').replace(/\[(\d+)\]/g, '$1 Energy').replace(/\[([^\]]+)\]/g, '$1') : '1 Power';
    const playNow = acts.filter(a => a.type !== 'hide').map(a => ({
      section: `Play now${cost ? ` — ${cost}` : ''}`,
      label: a.type === 'playCard' ? (a.destination === undefined ? 'Play' : a.destination === 'base' ? 'To your base' : `To ${this.bfName(a.destination)}`) : this.describe(a),
      onClick: done(a), testid: a.type === 'playCard' ? `play-to-${a.destination ?? 'any'}` : undefined, title: this.describe(a),
    }));
    const hideNow = acts.filter((a): a is Extract<Action, { type: 'hide' }> => a.type === 'hide').map(a => ({
      section: `Hide face down — ${hideCost}`,
      label: `Hide at ${this.bfName(a.battlefieldIndex)}`,
      note: `Stays hidden from your opponent. From the next turn on (yours or theirs), play it from there for free.`,
      onClick: done(a), testid: `hide-at-${a.battlefieldIndex}`, title: this.describe(a),
    }));
    return [...playNow, ...hideNow];
  }
  abilityLabel(obj: ObjId, i: number): string {
    if (i === 950) return 'Exhaust: add 1 Energy';
    if (i === 951) return 'Recycle: add 1 Power';
    const c = this.card(this.obj(obj)); if (!c) return `ability ${i + 1}`;
    // UI-GAPS: keyword abilities (engine chars.ts keywordAbilities) are not lines of the card text
    if (i === 900) return `Equip${c.keywordCosts?.Equip ? ' ' + c.keywordCosts.Equip.replace(/\[([^\]]+)\]/g, (_, x) => /^\d+$/.test(x) ? `(${x})` : x) : ''}`;
    if (i === 901) return 'Empower';
    const lines = c.text.split('\n').filter(l => /:/.test(l) && !/^\[(Empowered|Level)/.test(l));
    const t = lines[i] ?? lines[0] ?? c.text.split('\n')[i];
    return t ? t.replace(/\[([^\]]+)\]/g, (_, x) => x === 'T' ? '⟳' : x === 'S' ? 'Might' : x === '>' ? '›' : /^\d+$/.test(x) ? `(${x})` : x).slice(0, 80) : `ability ${i + 1}`;
  }
  /** anchorSel: where the popover goes when the card is not on the table (UI-GAPS: a card picked in the zone viewer). */
  private onPlayClick(id: ObjId, el: HTMLElement, anchorSel?: string) {
    const acts = this.idx.play.get(id) ?? [];
    if (acts.length === 1 && (acts[0].type !== 'playCard' || acts[0].destination === undefined || acts[0].destination === 'base')) { this.act(acts[0]); return; }
    // Multiple options: select (board highlights destinations) + popover listing them
    this.selHand = this.selHand === id ? null : id; this.selUnits.clear();
    this.render();
    if (this.selHand) {
      const anchor = this.root.querySelector(`[data-obj="${id}"]`) ?? (anchorSel ? this.root.querySelector(anchorSel) : null) ?? el;
      const extra = this.idx.activate.get(id) ?? [];
      popover(anchor, this.card(this.obj(id))?.name ?? 'Play', [...this.playItems(id, acts), ...extra.map(a => ({ label: this.describe(a), onClick: () => { this.selHand = null; this.act(a); } }))]);
    }
  }
  private abilityMenu(id: ObjId, el: HTMLElement, alsoMove = false, anchorSel?: string) {
    const acts = this.idx.activate.get(id) ?? [];
    const items = acts.map(a => ({ label: this.describe(a), onClick: () => { this.selUnits.delete(id); this.act(a); } }));
    if (alsoMove) items.push({ label: 'Keep selected to move', onClick: () => { /* stays selected */ } });
    // battlefields (UI-GAPS) have no data-obj on the table: their head is the anchor
    const bf = this.view?.state.battlefields.findIndex(b => b.objId === id) ?? -1;
    const find = () => this.root.querySelector(bf >= 0 ? `[data-bf="${bf}"] .bf-head` : `[data-obj="${id}"]`) ?? (anchorSel ? this.root.querySelector(anchorSel) : null) ?? el;
    setTimeout(() => popover(find(), this.card(this.obj(id))?.name ?? 'Abilities', items), 0);
  }
  private async onDest(to: number | 'base') {
    if (this.selHand) {
      const id = this.selHand;
      const acts = (this.idx.play.get(id) ?? []).filter(a => (a.type === 'playCard' && (a.destination ?? 'base') === to) || (a.type === 'hide' && a.battlefieldIndex === to));
      if (acts.length === 1) { this.selHand = null; this.act(acts[0]); }
      else if (acts.length > 1) popover(this.root.querySelector(to === 'base' ? '[data-drop="base"]' : `[data-bf="${to}"]`)!, `${this.card(this.obj(id))?.name ?? 'Play'} — play how?`, this.playItems(id, acts));
      return;
    }
    if (this.selUnits.size) {
      const units = [...this.selUnits];
      const m = findMove(this.idx, units, to);
      if (!m) { toast('Those units cannot move there together.', 'bad'); return; }
      if (!m.exact && this.session.check) { const err = this.session.check(m.action); if (err) { toast(err, 'bad'); return; } }
      this.selUnits.clear();
      this.act(m.action);
    }
  }
  onTarget(optId: string) {
    const d = this.view?.pending; if (!d) return;
    const cap = d.max ?? 1;
    if (cap > 1 && d.kind !== 'orderTriggers' && !this.pui.sel.includes(optId) && this.pui.sel.length >= cap) { toast(`You can choose up to ${cap} — click a selected one to deselect it first.`); return; }
    this.pui.toggle(optId, d);
    const max = d.max ?? 1, min = d.min ?? 1;
    const immediate = ['chooseTargets', 'chooseBattlefield', 'chooseDestination', 'chooseShowdown', 'chooseOrder', 'chooseOpponent', 'chooseCards', 'chooseUnitsToMove', 'chooseMode'].includes(d.kind) && max === 1 && min === 1;
    if (immediate && this.pui.sel.length === 1) { this.submitChoose(this.pui.sel); return; }
    this.render();
  }
  /** Rest of an ordering the player set in one go, fed to the engine's one-at-a-time "(k of n)" ordering steps. */
  private orderQueue: { kind: string; ids: string[] } | null = null;

  submitChoose(ids: string[], data?: unknown, ordered = false) {
    const v = this.view!; const d = v.pending!;
    // The engine orders triggers / cards one pick per decision (min = max = 1, "(1 of n)"), while the panel lets the
    // player click the whole order at once. Send the first pick now and queue the rest for the following steps.
    if (ordered && data === undefined && ids.length > 1 && (d.kind === 'orderTriggers' || d.kind === 'chooseOrder') && (d.max ?? ids.length) === 1) {
      this.orderQueue = { kind: d.kind, ids: ids.slice(1) };
      ids = ids.slice(0, 1);
    }
    const found = findChoose(this.idx, ids, ordered);
    const a: Action = found && data === undefined ? found : { type: 'choose', player: v.you, optionIds: ids, ...(data !== undefined ? { data } : {}) };
    if (!found && this.idx.choose.length && data === undefined && !ordered && this.session.check) {
      const err = this.session.check(a); if (err) { toast(err, 'bad'); return; }
    }
    void d;
    this.act(a);
  }

  // drag & drop (pointer events; works with touch)
  private enableDrag(el: HTMLElement, id: ObjId, kind: 'play' | 'move') {
    el.addEventListener('pointerdown', (e: PointerEvent) => {
      if (e.button !== 0 || this.busy) return;
      const sx = e.clientX, sy = e.clientY;
      let ghost: HTMLElement | null = null; let hot: Element | null = null;
      // dragging a selected unit (or any unit while others are selected) moves the whole selection together
      const units = kind === 'move' ? (this.selUnits.has(id) ? [...this.selUnits] : this.selUnits.size && moveDestinations(this.idx, [...this.selUnits, id]).length ? [...this.selUnits, id] : [id]) : [];
      const dests = kind === 'play' ? this.playDestinations(id) : moveDestinations(this.idx, units);
      const move = (ev: PointerEvent) => {
        if (!ghost && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 10) return;
        if (!ghost) {
          if (!dests.length) return;
          this.dragging = true; hidePreview(); closePopover();
          ghost = el.cloneNode(true) as HTMLElement;
          const r = el.getBoundingClientRect();
          Object.assign(ghost.style, { position: 'fixed', left: '0px', top: '0px', width: r.width + 'px', zIndex: '100', pointerEvents: 'none', opacity: '.92', transform: 'none', margin: '0' });
          ghost.classList.add('dragging');
          document.body.appendChild(ghost);
          el.style.opacity = '.35';
          for (const d of dests) this.root.querySelector(d === 'base' ? '[data-zone="base-' + this.me() + '"]' : `[data-bf="${d}"]`)?.classList.add('drop');
        }
        ghost.style.transform = `translate(${ev.clientX - ghost.offsetWidth / 2}px, ${ev.clientY - ghost.offsetHeight * 0.6}px) rotate(-4deg)`;
        const under = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('[data-zone^="base-"], [data-bf]') ?? null;
        if (hot !== under) { hot?.classList.remove('drop-hot'); hot = under; if (hot && hot.classList.contains('drop')) hot.classList.add('drop-hot'); }
      };
      const up = (ev: PointerEvent) => {
        window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
        if (!ghost) return;
        ghost.remove(); el.style.opacity = '';
        this.dragging = false; this.dragJustEnded = true; setTimeout(() => (this.dragJustEnded = false), 50);
        const target = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('[data-zone^="base-"], [data-bf]') as HTMLElement | null;
        let to: number | 'base' | null = null;
        if (target?.dataset.bf !== undefined) to = +target.dataset.bf; else if (target?.dataset.zone === `base-${this.me()}`) to = 'base';
        const q = this.queued; this.queued = null;
        if (to !== null && dests.includes(to)) {
          if (kind === 'play') { this.selHand = id; this.selUnits.clear(); } else { this.selUnits = new Set(units); this.selHand = null; }
          this.onDest(to);
        } else this.render();
        if (q) this.onView(q, []);
      };
      window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
    });
  }

  // ---------- centre button / log ----------
  /** The round button dead centre between the battlefields: End turn in the open main phase; Pass when no
   *  chain card / showdown battlefield carries the pass; otherwise a waiting indicator. */
  private endButton(passElsewhere = false): HTMLElement {
    const v = this.view;
    let label = 'Waiting…', enabled = false, primary = false, pulse = false, icon = '⋯', cap = 'Wait';
    if (v && v.state.winner !== null) { label = 'Game over'; cap = 'Over'; }
    else if (v && isMine(v) && !this.spectator()) {
      if (this.idx.endTurn) {
        label = 'End turn'; enabled = true; primary = true; icon = '▶'; cap = 'End turn';
        pulse = !this.idx.play.size && !this.idx.moves.length && !this.idx.activate.size;
      } else if (this.idx.pass && !passElsewhere) { label = this.passLabel(); enabled = true; primary = true; icon = '▶'; cap = 'Pass'; }
      else if (this.idx.pass) { label = 'Pass on the chain card or the showdown battlefield'; icon = '↗'; cap = 'Respond'; }
      else { label = 'Decide…'; cap = 'Decide'; }
    } else if (v?.autoPass) { label = 'No legal plays — passing…'; cap = 'Passing'; }
    else if (v) { label = v.pending ? `${v.state.players[v.pending.player]?.name ?? 'Opponent'}…` : 'Waiting…'; cap = 'Wait'; }
    return h('button', { class: ['btn', 'end-btn', 'center-btn', primary ? 'primary' : 'waiting', pulse && 'pulse'], disabled: !enabled, onClick: () => this.onEndClick(), 'aria-label': label, title: label, 'data-testid': enabled && this.idx.endTurn ? 'end-turn' : enabled ? 'pass-end' : undefined },
      h('span', { class: 'cb-ico', 'aria-hidden': 'true' }, icon), h('span', { class: 'cb-cap' }, cap));
  }
  private onEndClick() {
    const a = this.idx.endTurn ?? this.idx.pass;
    if (a) this.act(a);
  }
  /** Game log: a drawer from the right edge (toggled from the HUD). */
  private side(): HTMLElement {
    const s = this.view!.state; const me = this.me();
    const log = s.log.slice(-150).map(l => h('div', { class: ['le', l.player === null ? '' : l.player === me ? 'me' : 'opp'] }, h('span', { class: 't' }, `T${l.turn}`), l.text));
    return h('aside', { class: ['g-side', this.sideOpen && 'open'], 'aria-label': 'Game log' },
      h('div', { class: 'side-sec' }, h('h3', null, 'Game log'), h('button', { class: 'btn small ghost', 'aria-label': 'Close log', onClick: () => { this.sideOpen = false; this.render(); } }, '✕')),
      h('div', { class: 'log', role: 'log', 'aria-live': 'polite' }, log));
  }
  /** Where a prompt belongs: next to the card / zone it is about. */
  private promptAnchor(table: HTMLElement): Element | null {
    const v = this.view!; const d = v.pending; const s = v.state;
    if (!d || !isMine(v)) return null;
    const q = (sel: string) => table.querySelector(sel);
    if (d.kind === 'mulligan' || d.kind === 'mainAction') return null;
    if (d.kind === 'payment') return q('.mat.me .runes-zone');
    if (d.kind === 'assignDamage') {
      const t0 = (d.data?.targets as unknown[] | undefined)?.[0];
      const firstId = typeof t0 === 'string' ? t0 : (t0 as { obj?: ObjId } | undefined)?.obj ?? (d.options?.[0]?.objIds ?? [])[0] ?? '';
      const bf = s.showdown?.battlefieldIndex ?? s.objects[firstId]?.battlefieldIndex;
      if (bf !== undefined && bf !== null) return q(`[data-bf="${bf}"]`);
    }
    if (d.source) {
      if (s.chain.some(c => c.source === d.source)) return q('.chain-dock') ;
      const el = q(`.mat [data-obj="${d.source}"], .bfs [data-obj="${d.source}"]`);
      if (el) return el;
    }
    if (s.chain.length) return q('.chain-dock');
    return null;
  }
  /** Position a prompt beside its anchor (desktop), clamped inside the board and off the highlighted choices
   *  (targets, selectable runes) so they stay clickable. Without an anchor it stays over the battlefields. */
  private placePrompt(el: HTMLElement, table: HTMLElement) {
    const big = el.querySelector('.p-cards');
    const anchor = big ? null : this.promptAnchor(table);
    const tr = table.getBoundingClientRect();
    const w = el.offsetWidth, hgt = el.offsetHeight, pad = 8;
    const hot = [...table.querySelectorAll('.card.targetable, .card.opt, .bf.target, .zone.target, .rune.selectable, .rune.opt, .zone.drop, .bf.drop')]
      .filter(e => !el.contains(e)).map(e => e.getBoundingClientRect());
    if (!anchor && (!hot.length || big)) return; // stays centred over the battlefields
    const clamp = (x: number, y: number): [number, number] => [Math.max(tr.left + pad, Math.min(tr.right - w - pad, x)), Math.max(tr.top + pad, Math.min(tr.bottom - hgt - pad, y))];
    const overlap = (x: number, y: number) => hot.reduce((a, r) => a + Math.max(0, Math.min(x + w, r.right) - Math.max(x, r.left)) * Math.max(0, Math.min(y + hgt, r.bottom) - Math.max(y, r.top)), 0);
    const cands: [number, number, number][] = []; // x, y, preference penalty
    const bfs = table.querySelector('.bfs')?.getBoundingClientRect() ?? tr;
    if (anchor) {
      const ar = anchor.getBoundingClientRect();
      const cx = ar.left + ar.width / 2 - w / 2, cy = ar.top + ar.height / 2 - hgt / 2;
      const above: [number, number] = [cx, ar.top - hgt - 10], below: [number, number] = [cx, ar.bottom + 10];
      const left: [number, number] = [ar.left - w - 12, cy], right: [number, number] = [ar.right + 12, cy];
      let order: [number, number][];
      if (anchor.classList.contains('chain-dock')) order = [left, [ar.left - w - 12, bfs.top], [ar.left - w - 12, bfs.bottom - hgt]];
      else if ((anchor as HTMLElement).dataset.bf !== undefined && this.view!.state.battlefields.length > 1) {
        const leftHalf = ar.left + ar.width / 2 < bfs.left + bfs.width / 2;
        order = leftHalf ? [right, left] : [left, right]; // beside the battlefield it is about (over the other one)
      } else order = ar.top + ar.height / 2 < tr.top + tr.height / 2 ? [below, above, right, left] : [above, below, right, left];
      order.forEach(([x, y], i) => cands.push([...clamp(x, y), i * 800]));
    }
    for (const fx of [0.5, 0.25, 0.75, 0.08, 0.92]) for (const fy of [0.5, 0.2, 0.8, 0.02, 0.98])
      cands.push([...clamp(bfs.left + bfs.width * fx - w / 2, bfs.top + bfs.height * fy - hgt / 2), (anchor ? 4000 : 0) + Math.hypot(fx - 0.5, fy - 0.5) * 2000]);
    let best = cands[0]; let bestScore = Infinity;
    for (const c of cands) { const sc = overlap(c[0], c[1]) * 4 + c[2]; if (sc < bestScore) { bestScore = sc; best = c; } }
    el.classList.add('anchored');
    el.style.left = (best[0] - tr.left) + 'px'; el.style.top = (best[1] - tr.top) + 'px';
  }

  private canChooseFor(loser: PlayerId): boolean {
    switch (this.status.mode) {
      case 'hotseat': return true;
      case 'bot': case 'host': return loser === 0;
      case 'guest': return loser === this.me();
      default: return false;
    }
  }
  private gameOver(): HTMLElement {
    const s = this.view!.state; const me = this.me();
    const won = s.winner === me;
    const names = s.players.map(p => p.name);
    const neutral = this.session.canSwitchSeat || this.status.mode === 'botvbot';
    const text = s.winner === null ? 'Game over' : neutral ? `${names[s.winner]} wins` : won ? 'Victory' : 'Defeat';
    const m = this.status.match;
    const inMatch = !!m && m.bestOf > 1;
    const mw = m ? matchWinner(m) : null;
    const loser = s.winner === null ? null : (1 - s.winner) as PlayerId;
    let matchEl: HTMLElement | null = null;
    if (inMatch && m) {
      const score = h('p', { 'data-testid': 'match-score' }, `Best of ${m.bestOf} · game ${m.game} · ${names[0]} ${m.wins[0]} – ${m.wins[1]} ${names[1]}`);
      if (mw !== null) matchEl = h('div', null, score, h('h3', { style: { color: 'var(--gold)' } }, `${names[mw]} wins the match`));
      else if (loser !== null && this.opts.onNextGame && this.canChooseFor(loser)) {
        const you = !neutral;
        matchEl = h('div', null, score,
          h('p', { class: 'muted' }, you ? 'You lost this game, so you choose who goes first next.' : `${names[loser]} lost, so they choose who goes first next.`),
          h('div', { class: 'row', style: { justifyContent: 'center' } },
            h('button', { class: 'btn primary', 'data-testid': 'next-first', onClick: () => this.opts.onNextGame!(loser, true) }, you ? 'Go first' : `${names[loser]} goes first`),
            h('button', { class: 'btn', 'data-testid': 'next-second', onClick: () => this.opts.onNextGame!(loser, false) }, you ? 'Go second' : `${names[1 - loser]} goes first`)));
      } else matchEl = h('div', null, score, h('p', { class: 'muted' }, loser !== null ? `Waiting for ${names[loser]} to choose who goes first in game ${m.game + 1}…` : ''));
    }
    return h('div', { class: 'gameover', 'data-testid': 'gameover' }, h('div', { class: 'panel' },
      h('h2', { style: { color: won && !neutral ? 'var(--gold)' : 'var(--text)' } }, text),
      h('p', { class: 'muted' }, s.players.map(p => `${p.name}: ${p.points}`).join(' · ')),
      matchEl,
      h('div', { class: 'row', style: { justifyContent: 'center', marginTop: '8px' } },
        this.opts.onReview && s.winner !== null ? h('button', { class: 'btn primary', 'data-testid': 'open-review', title: 'The bot’s estimate over the game, the largest swings, and what the engine can prove', onClick: () => this.opts.onReview!() }, 'Review this game') : null,
        h('button', { class: 'btn', onClick: () => { this.root.querySelector('.gameover')?.remove(); } }, 'View board'),
        this.opts.onRematch && (!inMatch || mw !== null) ? h('button', { class: 'btn', onClick: () => this.opts.onRematch!() }, inMatch ? 'New match' : 'Rematch') : null,
        h('button', { class: ['btn', !(inMatch && mw === null) && !this.opts.onReview && 'primary'], onClick: () => this.opts.onExit() }, 'Main menu'))));
  }
  private endedOverlay(msg: string): HTMLElement {
    return h('div', { class: 'gameover' }, h('div', { class: 'panel' }, h('h2', null, 'Game ended'), h('p', { class: 'muted' }, msg),
      h('button', { class: 'btn primary', onClick: () => this.opts.onExit() }, 'Back to menu')));
  }
}

export type { CardDef, Decision };
export { reducedMotion };

/** Sound on/off (remembered). */
/** Width of the hover preview's card (.card.size-xl in styles.css: up to 300px, shrunk to fit the window), measured from
 *  the stylesheet so the hand zoom and the board preview always match. */
function previewCardWidth(): number {
  const probe = h('div', { class: 'card size-xl', style: { position: 'fixed', visibility: 'hidden', left: '-9999px', top: '0' } });
  document.body.appendChild(probe);
  const w = parseFloat(getComputedStyle(probe).width) || probe.offsetWidth;
  probe.remove();
  return w >= 60 ? w : Math.min(300, window.innerWidth * 0.74, (window.innerHeight - 40) / 1.4);
}

function soundToggle(): HTMLElement {
  // User 2026-11-29: volume slider. The button opens a small panel: mute/unmute + a volume slider (remembered).
  const icon = () => (!sfxEnabled() || sfxVolume() === 0 ? '🔇' : sfxVolume() < 0.4 ? '🔉' : '🔊');
  const b = h('button', { class: 'btn small ghost sound-toggle', 'data-testid': 'sound-toggle', 'aria-haspopup': 'dialog', 'aria-label': 'Sound: volume and mute' }, icon());
  b.addEventListener('click', e => {
    e.stopPropagation();
    const open = document.querySelector('.sound-panel');
    if (open) { open.remove(); return; }
    const pct = h('span', { class: 'sound-pct' }, `${Math.round(sfxVolume() * 100)}%`);
    const range = h('input', { type: 'range', min: '0', max: '100', step: '5', value: String(Math.round(sfxVolume() * 100)), 'data-testid': 'sound-volume', 'aria-label': 'Volume' }) as HTMLInputElement;
    const mute = h('button', { class: 'btn small', 'data-testid': 'sound-mute' }, sfxEnabled() ? 'Mute' : 'Unmute');
    range.addEventListener('input', () => {
      setSfxVolume(Number(range.value) / 100); pct.textContent = `${range.value}%`;
      if (!sfxEnabled() && Number(range.value) > 0) { setSfxEnabled(true); mute.textContent = 'Mute'; }
      b.textContent = icon();
    });
    range.addEventListener('change', () => playSfx('click'));
    mute.addEventListener('click', ev => { ev.stopPropagation(); setSfxEnabled(!sfxEnabled()); mute.textContent = sfxEnabled() ? 'Mute' : 'Unmute'; b.textContent = icon(); });
    const panel = h('div', { class: 'sound-panel', role: 'dialog', 'aria-label': 'Sound' },
      h('div', { class: 'sound-row' }, h('span', null, 'Volume'), pct), range, mute);
    panel.addEventListener('click', ev => ev.stopPropagation());
    document.body.appendChild(panel);
    const r = b.getBoundingClientRect();
    panel.style.top = `${Math.round(r.bottom + 6)}px`;
    panel.style.left = `${Math.round(Math.max(8, Math.min(window.innerWidth - panel.offsetWidth - 8, r.left + r.width / 2 - panel.offsetWidth / 2)))}px`;
    const close = (ev: Event) => { if (!panel.contains(ev.target as Node)) { panel.remove(); document.removeEventListener('pointerdown', close, true); } };
    setTimeout(() => document.addEventListener('pointerdown', close, true), 0);
  });
  return b;
}
