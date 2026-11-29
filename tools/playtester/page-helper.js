// PLAYTESTER in-page helper (injected with addInitScript before the app loads). Read-only observation of the page:
//  - __pt.hook(): records every action the session applies (LocalSession.apply / HostSession.applyFor), in order, so the
//    node harness can replay them on its own engine copy (the page never gets anything from the harness);
//  - __pt.status(): is the page settled on a decision of the shown seat?
//  - __pt.scan(): every on-screen affordance a human could click now (visible, enabled, not dimmed, not covered),
//    with a click point that hit-tests to the element;
//  - __pt.info(): what the screen shows (counts, pool, chain, prompt, seen cards, look panel) for the information checks;
//  - __pt.leaks(names, ids): DOM text / attributes naming cards hidden from the player.
// It never calls into the game to act: all actions go through real mouse / keyboard input from playwright.
(() => {
  const PT = (window.__pt = {
    actions: [], toasts: [], rejections: [], consoleErrors: [], hooked: false, lookPanels: [], init: window.__ptInit || {},
  });
  // deterministic Math.random per run (game seed, bot choices, names): replays of a playtest page are reproducible
  if (PT.init.seed != null) {
    let a = PT.init.seed >>> 0;
    Math.random = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }
  // test data, like a returning user's saved decks and preferences (localStorage), set before the app reads them
  try { for (const [k, v] of Object.entries(PT.init.storage || {})) localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ }
  window.addEventListener('unhandledrejection', e => PT.rejections.push(String(e.reason && (e.reason.stack || e.reason.message) || e.reason)));
  // toasts (bad = error toasts) and look panels, as they appear (they disappear on their own)
  const seenToast = new WeakSet();
  const obs = new MutationObserver(() => {
    for (const t of document.querySelectorAll('.toast')) {
      if (seenToast.has(t)) continue; seenToast.add(t);
      PT.toasts.push({ text: t.textContent, bad: t.classList.contains('bad'), at: Date.now(), ac: curAc() });
    }
    const lp = document.querySelector('[data-testid="look-panel"]');
    if (lp && !seenToast.has(lp)) {
      seenToast.add(lp);
      PT.lookPanels.push({ at: Date.now(), ac: curAc(), entries: [...lp.querySelectorAll('[data-testid="look-entry"]')].map(e => ({
        head: e.querySelector('.muted')?.textContent ?? '', cards: [...e.querySelectorAll('[data-testid="look-card"]')].map(c => ({ outcome: c.dataset.outcome, card: c.querySelector('.card')?.dataset.card ?? null, title: c.querySelector('.card')?.title ?? '' })) })) });
    }
  });
  const startObs = () => obs.observe(document.body, { childList: true, subtree: true });
  if (document.body) startObs(); else document.addEventListener('DOMContentLoaded', startObs);
  function curAc() { try { return window.__riftforge?.board?.view?.state?.actionCount ?? null; } catch { return null; } }

  PT.hook = () => {
    const r = window.__riftforge; const s = r && r.session;
    if (!s || s.__ptHooked) return { ok: !!s, already: true };
    s.__ptHooked = true; PT.hooked = true;
    const rec = (a, err) => PT.actions.push({ a: JSON.parse(JSON.stringify(a)), err: err || null, at: Date.now() });
    if (typeof s.applyFor === 'function') {           // HostSession
      const orig = s.applyFor.bind(s);
      s.applyFor = a => { const e = orig(a); rec(a, e); return e; };
      return { ok: true, kind: 'host', ac: s.state.actionCount };
    }
    if (typeof s.apply === 'function' && s.state) {   // LocalSession
      const orig = s.apply.bind(s);
      s.apply = a => { const e = orig(a); rec(a, e); return e; };
      return { ok: true, kind: 'local', applied: s.actionsApplied, ac: s.state.actionCount };
    }
    return { ok: true, kind: 'guest' };
  };

  PT.status = () => {
    const r = window.__riftforge; const b = r && r.board; const v = b && b.view;
    if (!v) return { noview: true, lobby: !!(r && r.lobby), started: !!(r && r.lobby && r.lobby.state && r.lobby.state.started) };
    const p = v.pending;
    return {
      you: v.you, ac: v.state.actionCount, winner: v.state.winner, turn: v.state.turn, phase: v.state.phase,
      kind: p ? p.kind : null, player: p ? p.player : null, prompt: p ? p.prompt : null,
      mine: !!p && p.player === v.you && !v.autoPass, busy: !!b.busy, oq: !!b.orderQueue, dragging: !!b.dragging,
      nActions: PT.actions.length, ver: r.session && r.session.ver, thinking: r.session && r.session.status ? r.session.status.thinking : null,
      ended: r.session && r.session.status ? r.session.status.ended || null : null,
      gameover: !!document.querySelector('[data-testid="gameover"]'), popover: !!document.querySelector('.popover'),
      key: `${v.you}|${v.state.actionCount}|${p && p.kind}|${p && p.player}|${p && p.prompt}`,
    };
  };

  // ---------------------------------------------------------------- affordances
  const opacityOf = el => { let o = 1; for (let e = el; e && e.nodeType === 1; e = e.parentElement) { const cs = getComputedStyle(e); o *= parseFloat(cs.opacity || '1'); if (cs.visibility === 'hidden' || cs.display === 'none') return 0; } return o; };
  const hitPoint = (el, zone) => {
    const r = el.getBoundingClientRect();
    // a drop zone (base / battlefield) is clicked on its own surface, not on a card or button inside it (those take the click)
    if (zone) {
      for (const y of [0.85, 0.12, 0.5, 0.3, 0.7, 0.95, 0.05]) for (const x of [0.06, 0.94, 0.5, 0.25, 0.75, 0.15, 0.85, 0.35, 0.65]) {
        const px = r.left + r.width * x, py = r.top + r.height * y;
        if (px < 1 || py < 1 || px > innerWidth - 1 || py > innerHeight - 1) continue;
        const hit = document.elementFromPoint(px, py);
        if (hit && (hit === el || el.contains(hit)) && !(hit.closest('.card, button, .rune') && hit.closest('.card, button, .rune') !== el)) return { x: Math.round(px), y: Math.round(py) };
      }
    }
    if (r.width < 2 || r.height < 2) return null;
    const W = innerWidth, H = innerHeight;
    // try points over the element (hand cards overlap: their left/top part is what's visible)
    const fx = [0.5, 0.25, 0.15, 0.75, 0.85, 0.35, 0.65], fy = [0.5, 0.2, 0.12, 0.8, 0.35, 0.65, 0.06];
    for (const y of fy) for (const x of fx) {
      const px = r.left + r.width * x, py = r.top + r.height * y;
      if (px < 1 || py < 1 || px > W - 1 || py > H - 1) continue;
      const hit = document.elementFromPoint(px, py);
      if (hit && (hit === el || el.contains(hit))) return { x: Math.round(px), y: Math.round(py) };
    }
    return null;
  };
  const coverName = el => { const r = el.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); if (!hit) return 'offscreen'; const c = hit.closest('[class]'); return c ? (c.tagName.toLowerCase() + '.' + [...c.classList].slice(0, 3).join('.')) : hit.tagName; };
  const txt = el => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 90);
  const where = el => el.closest('.popover') ? 'popover' : el.closest('.look-panel') ? 'look' : el.closest('.modal-back,.modal') ? 'modal' : el.closest('.prompt') ? 'prompt'
    : el.closest('.chain-dock') ? 'chain' : el.closest('.move-bar') ? 'movebar' : el.closest('.hand') ? 'hand' : el.closest('.runes-zone') ? 'runes'
    : el.closest('.bfs') ? 'bfs' : el.closest('.mat') ? 'mat' : el.closest('.hud') ? 'hud' : el.closest('.gameover') ? 'gameover' : 'page';

  // (re-rendered prompts fade in from opacity 0; with reduced motion that lasts one frame — let it pass)
  PT.scanSettled = () => new Promise(res => requestAnimationFrame(() => requestAnimationFrame(() => res(PT.scan()))));
  /** board renders per second over `ms` (a prompt re-created on every render restarts its fade-in) */
  PT.renderRate = ms => new Promise(res => { const b = window.__riftforge && window.__riftforge.board; if (!b) return res(null); let n = 0; const orig = b.render; b.render = function () { n++; return orig.apply(this, arguments); }; setTimeout(() => { b.render = orig; res(n * 1000 / ms); }, ms); });
  PT.scan = () => {
    const out = [], covered = [];
    const els = new Set();
    const add = (el, role) => {
      if (els.has(el)) return; els.add(el);
      if (el.disabled || el.getAttribute('aria-disabled') === 'true' || el.classList.contains('no-opt')) return;
      if (el.closest('.no-opt') && !el.classList.contains('opt')) return;
      if (getComputedStyle(el).pointerEvents === 'none') return;
      const op = opacityOf(el);
      if (op < 0.45) return;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return;
      let pt = hitPoint(el, role === 'base' || role === 'bf');
      // a card in a scrolling list (prompt card lists) is reached by scrolling the list, as a person would
      let scroll = null;
      const list = el.closest('.p-cards');
      if (!pt && list && list.scrollWidth > list.clientWidth) {
        const keep = list.scrollLeft;
        const want = Math.max(0, Math.min(list.scrollWidth - list.clientWidth, el.offsetLeft - list.clientWidth / 2 + el.offsetWidth / 2));
        list.scrollLeft = want; pt = hitPoint(el, false); list.scrollLeft = keep;
        if (pt) scroll = { list: [...document.querySelectorAll('.p-cards')].indexOf(list), left: want };
      }
      const card = el.classList.contains('card') ? el : el.querySelector(':scope > .card, .rune-card');
      const a = {
        i: out.length + covered.length, role, zone: where(el), x: pt?.x, y: pt?.y, w: Math.round(r.width), h: Math.round(r.height),
        obj: el.dataset.obj || el.dataset.bfObj || card?.dataset?.obj || (role === 'button' ? el.closest('.rune[data-obj]')?.dataset.obj : null) || null, card: el.dataset.card || card?.dataset?.card || null, opt: el.dataset.opt ?? null,
        testid: el.dataset.testid || el.getAttribute('data-testid') || null, label: txt(el), title: el.title || el.getAttribute('aria-label') || '',
        cls: [...el.classList].filter(c => /^(legal|opt|opt-sel|selected|targetable|move-sel|pay-ex|pay-rc|exhausted|activatable|selectable|drop|target|sel|primary|on|ci-opt|in-hand|marked)$/.test(c)),
        pressed: el.getAttribute('aria-pressed') || el.getAttribute('aria-checked') || null, checked: el.type === 'checkbox' ? el.checked : undefined,
        badge: el.querySelector(':scope > .sel-badge, :scope > .sel-tick, :scope > .order-n')?.textContent ?? null,
        seen: el.dataset.seen || null, def: el.dataset.default === '1', scroll,
      };
      if (pt) out.push(a); else covered.push({ ...a, by: coverName(el) });
    };
    const root = document;
    // buttons (prompt, pass / end turn, popovers, move bar, select all, look panel, steppers, rune recycle)
    for (const b of root.querySelectorAll('button')) {
      if (b.closest('.hud') && !b.closest('.prompt')) continue;      // menu / theme / log toggles: not part of a decision
      add(b, b.closest('.popover') ? 'popover' : 'button');
    }
    // cards on the table and in hand that glow / are options
    for (const c of root.querySelectorAll('.g-main .card.legal, .g-main .card.opt, .g-main .card.targetable, .g-main .card.selected, .g-main .card.move-sel')) {
      if (c.closest('.prompt') && !c.classList.contains('opt')) continue;
      add(c, c.closest('.hand') ? 'hand' : c.closest('.prompt') ? 'promptcard' : 'board');
    }
    for (const o of root.querySelectorAll('[data-testid="first-roll"]')) add(o, 'overlay');   // game-start overlay (click dismisses)
    for (const r of root.querySelectorAll('.rune[role="button"]')) add(r, 'rune');
    // UI-GAPS affordances: glowing zone buttons (trash / banishment with a playable card, "More plays"), the zone viewer's
    // usable cards, battlefield heads with an activated ability
    for (const z of root.querySelectorAll('.has-play, [data-testid="elsewhere-plays"]')) { els.delete(z); add(z, 'zonebtn'); }
    for (const c of root.querySelectorAll('.modal-back [data-obj].legal')) add(c, 'zonecard');
    for (const hd of root.querySelectorAll('.bf-head.activatable')) add(hd, 'bfact');
    for (const z of root.querySelectorAll('.bf.drop, .bf.opt, .zone.base.drop, .zone.base.opt')) add(z.classList.contains('bf') ? (z.querySelector('.bf-head') || z) : z, z.classList.contains('bf') ? 'bf' : 'base');
    for (const c of root.querySelectorAll('.chain-item.opt')) add(c, 'chain');
    for (const c of root.querySelectorAll('.prompt .opt:not(.card), .prompt [role="checkbox"], .prompt [role="button"]')) add(c, 'promptcard');
    for (const i of root.querySelectorAll('.prompt input[type="range"], .prompt input[type="checkbox"]')) add(i, 'input');
    // battlefield heads carry the bf index; zones the base owner
    for (const a of out.concat(covered)) {
      if (a.role === 'bf') { const el = [...document.querySelectorAll('.bf')].find(b => b.dataset.bf !== undefined && b.getBoundingClientRect().left <= a.x && b.getBoundingClientRect().right >= a.x && b.getBoundingClientRect().top <= a.y && b.getBoundingClientRect().bottom >= a.y); if (el) { a.bf = +el.dataset.bf; a.opt = el.dataset.opt ?? a.opt; a.cls = [...el.classList].filter(c => /^(drop|opt|opt-sel|target)$/.test(c)); } }
    }
    for (const a of out.concat(covered)) if (a.role === 'base') { const el = document.elementFromPoint(a.x ?? 0, a.y ?? 0)?.closest('.zone.base') ?? document.querySelector('.mat.me .zone.base'); a.zoneId = el?.dataset.zone ?? null; }
    return { aff: out, covered, counter: document.querySelector('.prompt [data-testid="sel-count"]')?.textContent ?? null };
  };

  // ---------------------------------------------------------------- what the screen shows
  PT.info = () => {
    const q = s => document.querySelector(s), qa = s => [...document.querySelectorAll(s)];
    const prompt = q('.prompt:not(.waiting)');
    const pool = p => { const el = q(`[data-testid="pool-${p}"]`); if (!el) return null; const v = [...el.querySelectorAll('.pool-v')]; return { energy: v[0]?.querySelector('b')?.textContent ?? null, power: v[1]?.querySelector('b')?.textContent ?? null, text: el.textContent }; };
    return {
      prompt: prompt ? { kind: prompt.dataset.kind ?? null, title: prompt.querySelector('.p-title')?.textContent ?? '', text: txt(prompt), collapsed: !prompt.querySelector('.p-body') && !prompt.classList.contains('ctx') } : null,
      handCards: qa('.g-main .hand .card').map(c => c.dataset.obj),
      oppHand: q('.mat.opp .hand-backs .n')?.textContent ?? null,
      piles: qa('.mat').map(m => ({ me: m.classList.contains('me'), items: [...m.querySelectorAll('.pile, [class*="p-deck"], [class*="p-trash"], [class*="p-runedeck"]')].map(e => txt(e)) })),
      score: qa('.score').map(s => ({ p: s.dataset.score, num: s.querySelector('.num')?.textContent })),
      pool: [pool(0), pool(1)],
      chain: qa('.chain-dock .chain-item').map(e => ({ item: e.dataset.item, src: e.dataset.src, card: e.dataset.card, meta: e.querySelector('.ci-meta')?.textContent ?? e.title ?? '', top: e.classList.contains('top') })),
      seen: qa('[data-testid="seen-cards"] > *').map(e => ({ seen: e.dataset.seen, idx: e.dataset.seenIndex, card: e.dataset.card ?? e.querySelector('.card')?.dataset.card, reason: e.dataset.reason ?? null, opt: e.dataset.opt ?? null })),
      steppers: qa('.prompt .stepper').map(e => ({ target: e.dataset.target, v: e.querySelector('.v')?.textContent })),
      xval: q('.prompt .row .v')?.textContent ?? null, xrange: q('.prompt .row .muted')?.textContent ?? null,
      cost: q('.prompt .cost-need')?.textContent ?? null,
      payRunes: { ex: qa('.rune.pay-ex').map(e => e.dataset.obj), rc: qa('.rune.pay-rc').map(e => e.dataset.obj) },
      selected: qa('.opt-sel, .card.opt.selected, [aria-pressed="true"][data-opt], [aria-checked="true"]').map(e => e.dataset.opt).filter(Boolean),
      orderBtns: qa('.prompt [data-kind="orderTriggers"] button[data-testid^="opt-"], .prompt[data-kind="orderTriggers"] button[data-testid^="opt-"]').map(e => ({ id: e.dataset.testid.slice(4), n: e.querySelector('.order-n')?.textContent })),
      lookPanel: q('[data-testid="look-panel"]') ? qa('[data-testid="look-entry"]').map(e => ({ head: e.querySelector('.muted')?.textContent ?? '', n: e.querySelectorAll('[data-testid="look-card"]').length })) : null,
      gameover: !!q('[data-testid="gameover"]'), status: q('.hud-status')?.textContent ?? '',
      boardObjs: qa('.g-main .table [data-obj]').map(e => e.dataset.obj),
    };
  };

  // ---------------------------------------------------------------- hidden-information scan of the DOM
  PT.leaks = (names, ids) => {
    const hits = [];
    const nameRe = names.length ? new RegExp('(?<![\\w’\'])(' + names.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')(?![\\w’\'])', 'g') : null;
    const idSet = new Set(ids);
    const walk = el => {
      if (el.nodeType === 3) { if (nameRe) { const m = el.textContent.match(nameRe); if (m) hits.push({ what: 'text', match: m[0], ctx: (el.parentElement?.className || '') + ': ' + el.textContent.slice(0, 80) }); } return; }
      if (el.nodeType !== 1) return;
      if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE') return;
      for (const at of el.attributes) {
        const v = at.value; if (!v) continue;
        if (nameRe && (at.name === 'title' || at.name === 'aria-label' || at.name.startsWith('data-'))) { const m = v.match(nameRe); if (m) hits.push({ what: 'attr ' + at.name, match: m[0], ctx: el.tagName + '.' + el.className + ' ' + v.slice(0, 80) }); }
        if (idSet.size && (at.name.startsWith('data-') || at.name === 'src' || at.name === 'style')) for (const tok of v.split(/[^A-Za-z0-9_-]+/)) if (idSet.has(tok)) hits.push({ what: 'id in ' + at.name, match: tok, ctx: el.tagName + '.' + el.className });
      }
      for (const c of el.childNodes) walk(c);
    };
    walk(document.body);
    return hits.slice(0, 20);
  };
  /** JS-accessible game data of a guest page (its session's views / wire caches), minus the public card database. */
  PT.guestData = () => {
    const r = window.__riftforge; const s = r && r.session; if (!s) return '';
    const parts = [];
    const strip = v => { try { const c = JSON.parse(JSON.stringify(v)); if (c && c.state) delete c.state.cards; if (c && c.cx) delete c.cx; return JSON.stringify(c); } catch { return ''; } };
    try { parts.push(strip(r.board.view)); } catch { /* */ }
    for (const k of Object.keys(s)) { if (k === 'lobby' || k === 'db') continue; const x = s[k]; if (x instanceof Map) for (const v of x.values()) parts.push(strip(v)); else if (x && typeof x === 'object' && !(x instanceof Function)) parts.push(strip(x)); }
    return parts.join('\n');
  };
})();
