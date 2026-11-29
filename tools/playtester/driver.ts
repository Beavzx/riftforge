// PLAYTESTER driver: answers the shown seat's pending decision ONLY through the page — mouse clicks (and sometimes a
// drag, right-click, Esc / Enter) on visible, enabled, non-dimmed, hit-testable elements found by __pt.scan(). It picks
// randomly among what is on screen (weighted towards "interesting" choices) and records what it chose (the Intent) so
// checks.ts can verify that the engine received exactly that.
import type { Page } from 'playwright';
import type { Rng } from './decks.ts';

export interface Aff {
  i: number; role: string; zone: string; x: number; y: number; w: number; h: number; obj: string | null; card: string | null; opt: string | null;
  testid: string | null; label: string; title: string; cls: string[]; pressed: string | null; checked?: boolean; badge: string | null; seen: string | null; def: boolean;
  bf?: number; zoneId?: string | null; by?: string; scroll?: { list: number; left: number } | null;
}
export interface Scan { aff: Aff[]; covered: Aff[]; counter?: string | null }
export interface Status {
  noview?: boolean; you: number; ac: number; winner: number | null; turn: number; phase: string; kind: string | null; player: number | null; prompt: string | null;
  mine: boolean; busy: boolean; oq: boolean; dragging: boolean; nActions: number; ver?: number; thinking?: number | null; ended?: string | null; gameover: boolean; popover: boolean; key: string;
}
export type Expect =
  | { t: 'play'; obj: string; dest?: number | 'base'; hide?: boolean; mode?: string; x?: number }
  | { t: 'activate'; obj: string; index?: number; label?: string }
  /** a board / champion card clicked: whatever it does (play, activate) must be about this object */
  | { t: 'obj'; obj: string }
  /** a yes/no or single button: the option the engine got has this label */
  | { t: 'chooseLabel'; label: string }
  | { t: 'move'; units: string[]; to: number | 'base' }
  | { t: 'pass' } | { t: 'endTurn' } | { t: 'cancel' }
  | { t: 'choose'; ids: string[]; ordered?: boolean; resolutionOrder?: boolean; shown?: string[] }
  | { t: 'payAuto' } | { t: 'payManual'; exhaust: string[]; recycle: string[]; adds: number }
  | { t: 'x'; value: number }
  | { t: 'assign'; assignment: Record<string, number> };
export interface ClickRec { how: 'click' | 'right' | 'drag' | 'key'; role?: string; zone?: string; label?: string; obj?: string | null; opt?: string | null; testid?: string | null; key?: string; bf?: number; at?: [number, number] }
export interface Intent { kind: string; key: string; clicks: ClickRec[]; expect: Expect | null; finish: boolean; stuck: boolean; note?: string; uiMismatch?: string }

export const OPEN = new Set(['mainAction', 'chainResponse', 'showdownAction']);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export function wpick<T>(r: Rng, xs: [T, number][]): T | null {
  const tot = xs.reduce((s, [, w]) => s + Math.max(0, w), 0);
  if (tot <= 0) return null;
  let v = r() * tot;
  for (const [x, w] of xs) { v -= Math.max(0, w); if (v <= 0) return x; }
  return xs[xs.length - 1][0];
}
const pickOne = <T>(r: Rng, xs: T[]) => xs[Math.floor(r() * xs.length)];

export class Driver {
  /** card ids to favour (targeted mode) */
  favour = new Set<string>();
  turnCap = 30;
  /** how long a click may take to show its effect when the page isn't busy (online guests wait for the host) */
  quickMs = 250;
  constructor(public page: Page, public r: Rng, public log: (s: string) => void = () => {}) {}

  status(): Promise<Status> { return this.page.evaluate(() => (window as any).__pt.status()); }
  async scan(): Promise<Scan> {
    await this.page.mouse.move(1, 1);            // no hover previews over the board while looking
    return this.page.evaluate(() => (window as any).__pt.scanSettled());
  }

  /** After a click: wait until the decision changed and the page settled, or (page not busy) `quick` ms passed. */
  async waitAfter(key: string, quick: number, max = 20000): Promise<Status> {
    const t0 = Date.now();
    let st = await this.status();
    for (;;) {
      const el = Date.now() - t0;
      if (st.key !== key || st.winner !== null) {
        if (!st.busy && !st.oq) { await sleep(30); const s2 = await this.status(); if (s2.key === st.key && !s2.busy && !s2.oq) return s2; st = s2; continue; }
      } else if (!st.busy && !st.oq && el >= quick) return st;
      if (el > max) return st;
      await sleep(25);
      st = await this.status();
    }
  }

  private async click(a: Aff, intent: Intent, button: 'left' | 'right' = 'left') {
    intent.clicks.push({ how: button === 'right' ? 'right' : 'click', role: a.role, zone: a.zone, label: a.label.slice(0, 60), obj: a.obj, opt: a.opt, testid: a.testid, bf: a.bf, at: [a.x, a.y] });
    if (a.scroll) { await this.page.evaluate(([i, left]) => { const l = document.querySelectorAll('.p-cards')[i] as HTMLElement | undefined; if (l) l.scrollLeft = left; }, [a.scroll.list, a.scroll.left] as const); await sleep(30); }
    await this.page.mouse.click(a.x, a.y, { button });
  }
  private async key(k: string, intent: Intent) { intent.clicks.push({ how: 'key', key: k }); await this.page.keyboard.press(k); }
  private async drag(a: Aff, to: Aff, intent: Intent) {
    intent.clicks.push({ how: 'drag', role: a.role, obj: a.obj, label: a.label.slice(0, 40), bf: to.bf, at: [to.x, to.y] });
    const m = this.page.mouse;
    await m.move(a.x, a.y); await m.down();
    for (let k = 1; k <= 6; k++) await m.move(a.x + (to.x - a.x) * k / 6, a.y + (to.y - a.y) * k / 6);
    await m.up();
  }

  /**
   * Answer the current decision (status.mine) through the page. Up to `maxClicks` random clicks, then a goal-directed
   * "finish" pass; returns the intent (expect = what the last committing interaction asked the game to do).
   */
  async decide(st0: Status, maxClicks = 12): Promise<Intent> {
    const kind = st0.kind!;
    const intent: Intent = { kind, key: st0.key, clicks: [], expect: null, finish: false, stuck: false };
    const state: DState = { sel: [], clicked: [], targetCount: -1, order: [], moved: false, manual: null, plannedAssign: false };
    for (let n = 0; n < maxClicks + 10; n++) {
      if (n >= maxClicks) intent.finish = true;
      const sc = await this.scan();
      if (!state.bounds && sc.counter) state.bounds = parseCounter(sc.counter);
      const step = this.policy(kind, sc, state, intent.finish, st0);
      if (!step) {
        const close = sc.aff.find(a => a.testid === 'look-panel-close');
        if (close && !state.closedLook) { state.closedLook = true; intent.note = 'closed the Cards seen panel to reach the controls'; await this.click(close, intent); await sleep(60); continue; }
        // a re-render (view repeat, status change) can catch the scan between frames: look again before giving up
        if (intent.finish && !state.retried) { state.retried = true; await sleep(450); continue; }
        if (intent.finish) { intent.note = `nothing to click; on screen: ${sc.aff.map(a => `${a.role}/${a.zone}:${a.testid ?? a.label.slice(0, 18)}`).join(', ').slice(0, 600)}; covered: ${sc.covered.map(a => `${a.role}:${a.testid ?? a.label.slice(0, 18)} by ${a.by}`).join(', ').slice(0, 400)}`; break; }
        intent.finish = true; continue;
      }
      if (step.expect !== undefined) intent.expect = step.expect;
      if (step.note) intent.note = step.note;
      if (step.uiMismatch) intent.uiMismatch = step.uiMismatch;
      if (step.readAssign && intent.expect?.t === 'assign') {
        const inf = await this.page.evaluate(() => (window as any).__pt.info()) as { steppers: { target: string; v: string }[] };
        intent.expect.assignment = Object.fromEntries(inf.steppers.filter(x => +x.v > 0).map(x => [x.target, +x.v]));
      }
      if (step.key) await this.key(step.key, intent);
      else if (step.drag) await this.drag(step.a!, step.drag, intent);
      else await this.click(step.a!, intent, step.right ? 'right' : 'left');
      const st = await this.waitAfter(st0.key, step.commit ? this.quickMs : 70);
      if (st.key !== st0.key || st.winner !== null) return intent;
      if (step.commit && !step.expectStay) {
        // the committing click didn't move the game: keep going (next clicks fix it), remember the attempt
        intent.note = `commit without progress: ${JSON.stringify(intent.expect)?.slice(0, 120)}`;
      }
    }
    intent.stuck = true;
    return intent;
  }

  // ---------------------------------------------------------------- policy
  private policy(kind: string, sc: Scan, s: DState, finish: boolean, st0: Status): Step | null {
    const A = sc.aff;
    const r = this.r;
    const by = (f: (a: Aff) => boolean) => A.filter(f);
    const tid = (t: string) => A.find(a => a.testid === t);
    const overlay = A.find(a => a.role === 'overlay');
    if (overlay) return { a: overlay, commit: false };
    const popItems = by(a => a.role === 'popover');
    // popovers first (play / ability menus): choose an item, sometimes Cancel
    if (popItems.length) {
      const items = popItems.filter(a => a.label !== 'Cancel');
      const cancel = popItems.find(a => a.label === 'Cancel');
      const it = finish ? (items.find(a => /^Play|^Hide|^Activate/.test(a.label)) ?? items[0]) : (r() < 0.07 && cancel ? cancel : pickOne(r, items.length ? items : popItems));
      if (!it) return null;
      return { a: it, commit: it !== cancel && !/Keep selected/.test(it.label), expect: it === cancel ? s.lastExpect ?? null : this.popoverExpect(it, s) };
    }
    const cancelPlay = tid('cancel-play');
    if (cancelPlay && !finish && r() < 0.035) return r() < 0.5 ? { a: cancelPlay, commit: true, expect: { t: 'cancel' } } : { key: 'Escape', commit: true, expect: { t: 'cancel' } };
    const collapse = A.find(a => a.role === 'button' && a.zone === 'prompt' && (a.label === 'Show' || a.label === 'Hide') && /prompt/i.test(a.title));
    if (collapse?.label === 'Show') return { a: collapse, commit: false };
    if (collapse && !finish && r() < 0.02) return { a: collapse, commit: false };
    // the zone viewer (trash / banishment / "More plays"): use a glowing card, or close it
    const modalAff = A.filter(a => a.zone === 'modal');
    if (modalAff.length) {
      const cards = A.filter(a => a.role === 'zonecard' && a.obj);
      if (cards.length && !finish && r() < 0.9) { const c = pickOne(r, cards); s.lastClickObj = c.obj!; return { a: c, commit: true, expect: { t: 'play', obj: c.obj! }, expectStay: true }; }
      const close = modalAff.find(a => a.role === 'button' && /^(Close|✕|Cancel)$/.test(a.label)) ?? modalAff.find(a => a.role === 'button');
      if (close) return { a: close, commit: false };
      return { key: 'Escape', commit: false };
    }
    if (OPEN.has(kind)) return this.openPolicy(sc, s, finish, st0);
    switch (kind) {
      case 'orderTriggers': return this.orderPolicy(sc, s, finish);
      case 'payment': return this.payPolicy(sc, s, finish);
      case 'assignDamage': return this.assignPolicy(sc, s, finish);
      case 'chooseX': case 'chooseNumber': return this.xPolicy(sc, s, finish);
      case 'optional': {
        const yes = tid('opt-yes'), no = tid('opt-no');
        if (yes || no) { const a = (yes && (!no || r() < 0.6)) ? yes : no!; return { a, commit: true, expect: { t: 'chooseLabel', label: a.label } }; }
        break;
      }
      case 'confirm': { const c = tid('confirm'); if (c) return { a: c, commit: true, expect: { t: 'chooseLabel', label: c.label } }; break; }
    }
    return this.pickPolicy(kind, sc, s, finish);
  }

  /** main phase / chain response / showdown focus: play, move, activate, pass, end turn */
  private openPolicy(sc: Scan, s: DState, finish: boolean, st0: Status): Step | null {
    const A = sc.aff; const r = this.r;
    const drops = A.filter(a => (a.role === 'bf' || a.role === 'base') && a.cls.includes('drop'));
    const selUnits = A.filter(a => a.cls.includes('move-sel') && a.obj);
    const selHand = A.find(a => a.role === 'hand' && a.cls.includes('selected'));
    const pass = A.find(a => a.testid === 'pass') ?? A.find(a => a.testid === 'pass-end');
    const end = A.find(a => a.testid === 'end-turn');
    const passLike = pass ?? end;
    const passExpect = (a: Aff): Expect => a.testid === 'end-turn' ? { t: 'endTurn' } : { t: 'pass' };
    if (finish) {
      if (selUnits.length && drops.length) { const d = pickOne(r, drops); return { a: d, commit: true, expect: { t: 'move', units: selUnits.map(u => u.obj!), to: d.role === 'base' ? 'base' : d.bf! } }; }
      if (passLike) return { a: passLike, commit: true, expect: passExpect(passLike) };
      return null;
    }
    if (selUnits.length) {
      const more = A.filter(a => a.role === 'board' && a.cls.includes('legal') && !a.cls.includes('move-sel') && a.zone !== 'mat' && a.obj && s.movable?.has(a.obj));
      const clear = A.find(a => a.zone === 'movebar' && a.label === 'Clear');
      const c = wpick<string>(r, [['drop', drops.length ? 6 : 0], ['more', more.length ? 2 : 0], ['clear', clear ? 0.6 : 0], ['drag', drops.length ? 0.6 : 0]]);
      if (c === 'drop' || c === 'drag') {
        const bfd = drops.filter(d => d.role === 'bf');
        const d = bfd.length && r() < 0.75 ? pickOne(r, bfd) : pickOne(r, drops);
        const exp: Expect = { t: 'move', units: selUnits.map(u => u.obj!), to: d.role === 'base' ? 'base' : d.bf! };
        if (c === 'drag') return { a: selUnits[0], drag: d, commit: true, expect: exp };
        return { a: d, commit: true, expect: exp };
      }
      if (c === 'more') { const m = pickOne(r, more); return { a: m, commit: false, expect: null }; }
      if (c === 'clear') return { a: clear!, commit: false };
      return passLike ? { a: passLike, commit: true, expect: passExpect(passLike) } : null;
    }
    if (selHand && drops.length) {
      const d = pickOne(r, drops);
      return { a: d, commit: true, expect: { t: 'play', obj: selHand.obj!, dest: d.role === 'base' ? 'base' : d.bf!, ...(s.hideIntent ? { hide: true } : {}) } };
    }
    const hand = A.filter(a => a.role === 'hand' && a.cls.includes('legal') && a.obj);
    const board = A.filter(a => a.role === 'board' && a.cls.includes('legal') && a.obj);
    const runes = A.filter(a => a.role === 'rune' && a.cls.includes('activatable'));
    const rc = A.filter(a => a.role === 'button' && a.label === '↺');
    const selAll = A.filter(a => a.testid === 'select-all');
    const promptOpts = A.filter(a => a.role === 'button' && a.testid?.startsWith('opt-'));
    const mainPhase = st0.kind === 'mainAction';
    const late = st0.turn > this.turnCap;
    const fav = (a: Aff) => (a.card && this.favour.has(a.card) ? 6 : 1);
    const choices: [() => Step, number][] = [];
    for (const h of hand) choices.push([() => {
      // drag a hand card onto a glowing destination sometimes (needs destinations; the board glows them on hover/select)
      s.lastExpect = { t: 'play', obj: h.obj! }; s.lastClickObj = h.obj!;
      return { a: h, commit: true, expect: { t: 'play', obj: h.obj! }, expectStay: true };
    }, (mainPhase ? 3 : 2.2) * fav(h) / Math.max(1, hand.length) * Math.min(hand.length, 3)]);
    for (const b of board) choices.push([() => {
      s.lastClickObj = b.obj!; s.movable ??= new Set(); s.movable.add(b.obj!);
      return { a: b, commit: true, expect: { t: 'obj', obj: b.obj! }, expectStay: true, boardClick: true };
    }, 2.4 * fav(b) / Math.max(1, board.length) * Math.min(board.length, 3)]);
    // left click = the rune's one ability: exhaust for Energy when ready; an exhausted rune's only ability is recycle
    for (const x of runes) choices.push([() => ({ a: x, commit: true, expect: { t: 'activate', obj: x.obj!, ...(x.cls.includes('exhausted') ? {} : { index: 950 }) }, right: false }), 0.25 / runes.length]);
    for (const x of runes) choices.push([() => ({ a: x, right: true, commit: true, expect: { t: 'activate', obj: x.obj!, index: 951 } }), 0.08 / runes.length]);
    for (const x of rc) choices.push([() => ({ a: x, commit: true, expect: { t: 'activate', obj: x.obj ?? '', index: 951 }, rcButton: true }), 0.08 / rc.length]);
    for (const x of selAll) choices.push([() => ({ a: x, commit: false }), 0.4]);
    for (const z of A.filter(a => a.role === 'zonebtn')) choices.push([() => ({ a: z, commit: false }), 1.6]);
    for (const x of A.filter(a => a.role === 'bfact' && a.obj)) choices.push([() => { s.lastClickObj = x.obj!; return { a: x, commit: true, expect: { t: 'obj', obj: x.obj! }, expectStay: true }; }, 1.2]);
    for (const x of promptOpts) choices.push([() => ({ a: x, commit: true, expect: null }), 0.6]);
    if (passLike) choices.push([() => ({ a: passLike, commit: true, expect: passExpect(passLike) }), late ? 50 : mainPhase ? (hand.length + board.length ? 0.9 : 3) : 1.6]);
    const f = wpick(r, choices);
    if (f) return f();
    // nothing to click: something covers the controls — a human closes the "Cards seen" panel
    const close = A.find(a => a.testid === 'look-panel-close');
    return close ? { a: close, commit: false } : null;
  }

  private popoverExpect(it: Aff, s: DState): Expect | null {
    const obj = s.lastClickObj ?? '';
    const L = it.label;
    let m: RegExpExecArray | null;
    if ((m = /^Hide at (.+)$/.exec(L))) return { t: 'play', obj, hide: true, dest: this.bfIndexByName(m[1]) };
    if ((m = /^Play(?: to (base|.+?))?(?: \(mode ([^)]+)\))?(?: \(X=(\d+)\))?( \(hidden\))?$/.exec(L))) {
      const dest = m[1] === undefined ? undefined : m[1] === 'base' ? 'base' as const : this.bfIndexByName(m[1]);
      return { t: 'play', obj, ...(dest !== undefined ? { dest } : {}), ...(m[2] ? { mode: m[2] } : {}), ...(m[3] ? { x: +m[3] } : {}), ...(m[4] ? { hide: true } : {}) };
    }
    if (/^Activate: /.test(L)) return { t: 'activate', obj, label: L };
    if ((m = /^Move (.+) to (base|.+)$/.exec(L))) return null;
    return null;
  }
  bfNames: string[] = [];
  private bfIndexByName(n: string): number | undefined { const i = this.bfNames.indexOf(n); return i >= 0 ? i : undefined; }

  /** options as board objects / prompt cards / buttons; random subset within the on-screen counter's bounds, then confirm */
  private pickPolicy(kind: string, sc: Scan, s: DState, finish: boolean): Step | null {
    const A = sc.aff; const r = this.r;
    const opts = new Map<string, Aff>();
    for (const a of A) {
      const id = a.opt ?? (a.testid?.startsWith('opt-') && a.zone === 'prompt' ? a.testid.slice(4) : null);
      if (id === null || id === undefined) continue;
      if (a.seen === 'dimmed') continue;
      const prev = opts.get(id);
      if (!prev || (prev.zone === 'prompt' && a.zone !== 'prompt' && r() < 0.5) || (a.zone === 'prompt' && prev.zone !== 'prompt' && r() < 0.3)) opts.set(id, a);
    }
    const confirm = A.find(a => a.testid === 'confirm' || a.testid === 'confirm-none');
    const showList = A.find(a => a.role === 'button' && (a.label === 'Show list' || a.label === 'Hide list'));
    if (showList && !finish && r() < 0.06) return { a: showList, commit: false };
    const selected = [...opts.entries()].filter(([, a]) => a.cls.includes('opt-sel') || a.cls.includes('selected') || a.pressed === 'true' || a.cls.includes('sel') || a.cls.includes('marked')).map(([id]) => id);
    // single pick (no counter, no confirm): click one option → submitted at once
    if (!confirm && !sc.counter) {
      const ids = [...opts.keys()];
      if (!ids.length) return null;
      const id = pickOne(r, ids);
      return { a: opts.get(id)!, commit: true, expect: { t: 'choose', ids: [id] } };
    }
    if (s.targetCount < 0) {
      const b = s.bounds ?? { min: 0, max: opts.size };
      const hi = Math.min(b.max, opts.size);
      s.targetCount = kind === 'mulligan' ? (r() < 0.5 ? 0 : Math.floor(r() * (hi + 1))) : Math.max(b.min, Math.min(hi, b.min + Math.floor(r() * (hi - b.min + 1))));
    }
    if (selected.length < s.targetCount && !finish) {
      // mulligan keeps the cards under test (targeted / sweep runs)
      const cand = [...opts.keys()].filter(id => !selected.includes(id) && !s.clicked.includes(id) && !(kind === 'mulligan' && opts.get(id)!.card && this.favour.has(opts.get(id)!.card!)));
      if (cand.length) { const id = pickOne(r, cand); s.clicked.push(id); s.order.push(id); return { a: opts.get(id)!, commit: false, expect: null }; }
    }
    if (!finish && selected.length && r() < 0.04) { const id = pickOne(r, selected); s.order = s.order.filter(x => x !== id); s.clicked.push('-' + id); return { a: opts.get(id)!, commit: false }; }
    // finishing (e.g. after the client refused a combination): drop picks one by one towards the minimum
    if (finish && selected.length > (s.bounds?.min ?? 0) && !s.dropped?.has(selected.join())) { (s.dropped ??= new Set()).add(selected.join()); const id = selected[selected.length - 1]; s.order = s.order.filter(x => x !== id); return { a: opts.get(id)!, commit: false }; }
    if (confirm) {
      const shown = selected;
      const ordered = kind === 'chooseOrder' || /ordered/.test(s.orderedHint ?? '');
      const ids = ordered ? s.order.filter(id => shown.includes(id)) : shown;
      const exp: Expect = { t: 'choose', ids, ordered, shown };
      if (A.find(a => a.testid === 'confirm' && a.def) && r() < 0.15) return { key: 'Enter', commit: true, expect: exp };
      return { a: confirm, commit: true, expect: exp };
    }
    // confirm disabled (not enough picked): pick more
    const cand = [...opts.keys()].filter(id => !selected.includes(id));
    if (cand.length) { const id = cand[0]; s.order.push(id); return { a: opts.get(id)!, commit: false }; }
    return null;
  }

  private orderPolicy(sc: Scan, s: DState, finish: boolean): Step | null {
    const A = sc.aff; const r = this.r;
    const btns = A.filter(a => a.role === 'button' && a.testid?.startsWith('opt-') && a.zone === 'prompt');
    const un = btns.filter(b => !b.cls.includes('sel'));
    const reset = A.find(a => a.role === 'button' && a.label === 'Reset');
    if (un.length) {
      if (!finish && s.order.length && reset && r() < 0.05) { s.order = []; return { a: reset, commit: false }; }
      const b = pickOne(r, un); s.order.push(b.testid!.slice(4));
      return { a: b, commit: false };
    }
    const c = A.find(a => a.testid === 'confirm');
    if (!c) return null;
    const shown = [...btns].sort((x, y) => Number(x.badge) - Number(y.badge)).map(b => b.testid!.slice(4));
    return { a: c, commit: true, expect: { t: 'choose', ids: s.order.slice(), resolutionOrder: true, shown } };
  }

  private payPolicy(sc: Scan, s: DState, finish: boolean): Step | null {
    const A = sc.aff; const r = this.r;
    const auto = A.find(a => a.testid === 'pay-auto'), man = A.find(a => a.testid === 'pay-manual');
    if (s.manual === null) s.manual = !finish && r() < 0.45 ? Math.floor(r() * 3) : -1;
    if (finish || s.manual < 0 || !man) { if (auto) return { a: auto, commit: true, expect: { t: 'payAuto' } }; if (man) return { a: man, commit: true, expect: this.manualExpect(A) }; return null; }
    if (s.manual > 0) {
      s.manual--;
      const runes = A.filter(a => a.role === 'rune' && a.zone === 'runes' && a.cls.includes('selectable'));
      const adds = A.filter(a => a.role === 'input' && a.testid === 'pay-add');
      if (adds.length && r() < 0.2) return { a: pickOne(r, adds), commit: false };
      if (runes.length) return { a: pickOne(r, runes), commit: false };
    }
    return { a: man, commit: true, expect: this.manualExpect(A) };
  }
  private manualExpect(A: Aff[]): Expect {
    const ex = A.filter(a => a.role === 'rune' && a.cls.includes('pay-ex')).map(a => a.obj!);
    const rc = A.filter(a => a.role === 'rune' && a.cls.includes('pay-rc')).map(a => a.obj!);
    const adds = A.filter(a => a.role === 'input' && a.testid === 'pay-add' && a.checked).length;
    return { t: 'payManual', exhaust: ex, recycle: rc, adds };
  }

  private assignPolicy(sc: Scan, s: DState, finish: boolean): Step | null {
    const A = sc.aff; const r = this.r;
    const assign = A.find(a => a.testid === 'confirm');
    const sugg = A.find(a => a.role === 'button' && a.label === 'Suggested');
    if (finish && sugg && !s.suggestedOnce) { s.suggestedOnce = true; return { a: sugg, commit: false }; }
    if (!s.plannedAssign) {
      s.plannedAssign = true;
      s.assignMoves = finish ? 0 : r() < 0.3 ? 1 + Math.floor(r() * 4) : 0;
      if (sugg && r() < 0.3) return { a: sugg, commit: false };
    }
    if ((s.assignMoves ?? 0) > 0 && !finish) {
      s.assignMoves!--;
      const steppers = A.filter(a => a.role === 'button' && a.zone === 'prompt' && (a.label === '−' || a.label === '+'));
      if (steppers.length) return { a: pickOne(r, steppers), commit: false };
    }
    if (assign) return { a: assign, commit: true, expect: { t: 'assign', assignment: s.assignShown ?? {} }, readAssign: true };
    // total not met: add damage somewhere
    const plus = A.filter(a => a.role === 'button' && a.zone === 'prompt' && a.label === '+');
    if (plus.length) return { a: pickOne(r, plus), commit: false };
    if (sugg) return { a: sugg, commit: false };
    return null;
  }

  private xPolicy(sc: Scan, s: DState, finish: boolean): Step | null {
    const A = sc.aff; const r = this.r;
    const minus = A.find(a => a.role === 'button' && a.zone === 'prompt' && a.label === '−');
    const plus = A.find(a => a.role === 'button' && a.zone === 'prompt' && a.label === '+');
    if (s.xMoves === undefined) s.xMoves = finish ? 0 : Math.floor(r() * 4);
    if (s.xMoves > 0 && !finish) { s.xMoves--; const b = r() < 0.6 ? minus : plus; if (b) return { a: b, commit: false }; }
    const c = A.find(a => a.testid === 'confirm');
    if (!c) return null;
    const m = /(-?\d+)\s*$/.exec(c.label);
    return { a: c, commit: true, expect: m ? { t: 'x', value: +m[1] } : null };
  }
}

/** "Selected 1 / up to 2 (at least 1)" | "Selected 0 / 2" | "Selected 0 / any" → bounds (legal.ts pickCounter) */
export function parseCounter(t: string): { min: number; max: number } | undefined {
  const m = /Selected \d+ \/ (up to (\d+)|(\d+)|any)(?: \(at least (\d+)\))?/.exec(t);
  if (!m) return undefined;
  const max = m[2] ? +m[2] : m[3] ? +m[3] : 99;
  const min = m[4] ? +m[4] : m[3] ? +m[3] : 0;
  return { min, max };
}

interface DState {
  sel: string[]; clicked: string[]; targetCount: number; order: string[]; moved: boolean; manual: number | null; plannedAssign: boolean;
  assignMoves?: number; suggestedOnce?: boolean; closedLook?: boolean; retried?: boolean; dropped?: Set<string>; assignShown?: Record<string, number>; xMoves?: number; counter?: string | null; bounds?: { min: number; max: number };
  orderedHint?: string; lastExpect?: Expect | null; lastClickObj?: string; movable?: Set<string>; hideIntent?: boolean;
}
interface Step {
  a?: Aff; key?: string; drag?: Aff; right?: boolean; commit: boolean; expect?: Expect | null; expectStay?: boolean; note?: string; uiMismatch?: string;
  boardClick?: boolean; rcButton?: boolean; readAssign?: boolean; optLabel?: string;
}
