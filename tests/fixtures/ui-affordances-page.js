// UI-GAPS: in-page half of tests/fixtures/ui-affordances.ts (plain JS: it is sent to the page as source text).
// For every legal action of the shown view, look for an on-screen path that a person could take — visible, enabled,
// not dimmed, not covered elements, clicked at a point that hit-tests to them — and check that following it makes the
// board send exactly that action. The session's act() is replaced by a recorder while it runs (nothing is applied),
// and the view is re-injected (board.onView) before every attempt, so selections / popovers / dialogs start fresh.
// Paths: cards / runes / units / battlefield heads (+ popover items, + glowing destinations, + "Play how?" items),
// glowing zone buttons (trash, banishment, "More plays") -> zone viewer card, unit selection + destination (moves),
// pass / end-turn buttons, the game menu (concede), Cancel / Esc (cancel), prompt options + confirm (choose),
// X / number steppers, damage steppers + Assign (assignDamage).
async function __uiAffordances(args) {
  const R = globalThis.__riftforge; const b = R && R.board;
  if (!b || !(args.view || b.view)) return { error: 'no board / view' };
  const v0 = args.view || b.view;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const tick = async () => { await sleep(0); await sleep(0); await sleep(0); };
  const me = v0.you; const d = v0.pending;
  if (!d || d.player !== me || v0.autoPass) return { skipped: 'not this seat’s decision', gaps: [], reached: [] };
  const sess = b.session; const origAct = sess.act;
  let captured = [];
  sess.act = async a => { captured.push(JSON.parse(JSON.stringify(a))); return null; };
  const ordered = d.kind === 'orderTriggers' || d.kind === 'chooseOrder' || (d.data && d.data.ordered === true);
  const canon = a => {
    const c = JSON.parse(JSON.stringify(a));
    if (c.type === 'move') c.units = [...c.units].sort();
    if (c.type === 'choose' && !ordered) c.optionIds = [...c.optionIds].sort();
    if (c.type === 'assignDamage') { const o = {}; for (const k of Object.keys(c.assignment).sort()) if (c.assignment[k]) o[k] = c.assignment[k]; c.assignment = o; }
    const keys = Object.keys(c).sort(); const out = {}; for (const k of keys) if (c[k] !== undefined) out[k] = c[k];
    return JSON.stringify(out);
  };
  const closeOverlays = () => { for (const m of document.querySelectorAll('.modal-back, .popover')) m.remove(); };
  const reset = async () => {
    closeOverlays();
    b.pendingKey = ''; b.busy = false; b.orderQueue = null; b.dragging = false; b.queued = null;
    b.onView(v0, []);
    captured = [];
    await tick();
  };
  // ---- visibility / hit testing (same rules as the PLAYTESTER's scan)
  const opacityOf = el => { let o = 1; for (let e = el; e && e.nodeType === 1; e = e.parentElement) { const cs = getComputedStyle(e); o *= parseFloat(cs.opacity || '1'); if (cs.visibility === 'hidden' || cs.display === 'none') return 0; } return o; };
  const why = (el, zone) => {
    if (!el || !el.isConnected) return 'missing';
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return 'disabled';
    if (el.classList.contains('no-opt')) return 'dimmed';
    if (getComputedStyle(el).pointerEvents === 'none') return 'pointer-events none';
    if (opacityOf(el) < 0.45) return 'invisible';
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return 'zero size';
    const fx = zone ? [0.06, 0.94, 0.5, 0.25, 0.75, 0.15, 0.85] : [0.5, 0.25, 0.15, 0.75, 0.85, 0.35, 0.65];
    const fy = zone ? [0.85, 0.12, 0.5, 0.3, 0.7, 0.95, 0.05] : [0.5, 0.2, 0.12, 0.8, 0.35, 0.65, 0.06];
    for (const y of fy) for (const x of fx) {
      const px = r.left + r.width * x, py = r.top + r.height * y;
      if (px < 1 || py < 1 || px > innerWidth - 1 || py > innerHeight - 1) continue;
      const hit = document.elementFromPoint(px, py);
      if (!hit || !(hit === el || el.contains(hit))) continue;
      if (zone) { const inner = hit.closest('.card, button, .rune'); if (inner && inner !== el && el.contains(inner)) continue; }
      el.__hit = hit; return null;
    }
    return 'covered by ' + (() => { const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); const c = h && h.closest('[class]'); return c ? c.tagName.toLowerCase() + '.' + [...c.classList].slice(0, 3).join('.') : 'offscreen'; })();
  };
  const settle = async () => { for (const a of document.getAnimations()) if (a.playState === 'running' && isFinite(a.effect?.getTiming?.().iterations ?? 1)) { try { await Promise.race([a.finished, sleep(400)]); } catch { /* cancelled */ } } };
  const usableEls = (sel, zone) => [...document.querySelectorAll(sel)].filter(el => why(el, zone) === null);
  const click = async el => { (el.__hit || el).click(); await tick(); };
  // A step = { sel, i, zone?, key? } — re-found after every reset (render() rebuilds the DOM)
  const doStep = async st => {
    if (st.key) { document.dispatchEvent(new KeyboardEvent('keydown', { key: st.key, bubbles: true, cancelable: true })); await tick(); return null; }
    if (st.fn) { await settle(); const err = await st.fn(); return err; }
    // what a person waits for: fade-ins (dialogs, popovers) and the next frame
    let el = null, w = 'missing';
    for (let t = 0; t < 12; t++) {
      el = [...document.querySelectorAll(st.sel)][st.i ?? 0] || null;
      w = el ? why(el, st.zone) : 'missing';
      if (!w) break;
      await sleep(50);
    }
    if (w) return `${st.sel}: ${w}`;
    if (st.ctx) { (el.__hit || el).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); await tick(); return null; }
    await click(el);
    return null;
  };
  const run = async steps => {
    await reset();
    for (const st of steps) { const err = await doStep(st); if (err) return { err }; if (captured.length) break; }
    await tick();
    return { got: captured.slice() };
  };
  const label = st => st.key ? `key:${st.key}` : st.label || `${st.sel}${st.i ? `[${st.i}]` : ''}`;
  // follow-up candidates after a click that sent nothing: popover items and glowing destinations
  const followUps = () => {
    const out = [];
    [...document.querySelectorAll('.popover button[role="menuitem"]')].forEach((el, i) => { if (why(el) === null) out.push({ sel: '.popover button[role="menuitem"]', i, label: `popover "${el.textContent.trim()}"` }); });
    for (const el of document.querySelectorAll('#game [data-drop]')) if (why(el, true) === null) out.push({ sel: `#game [data-drop="${el.dataset.drop}"]`, zone: true, label: `drop ${el.dataset.drop}` });
    return out;
  };
  /** Explore from a prefix: every action reachable through up to `depth` follow-up clicks. */
  const explore = async (prefix, depth, found) => {
    const r = await run(prefix);
    if (r.err) return r.err;
    if (r.got.length) { const k = canon(r.got[0]); if (!found.has(k)) found.set(k, { path: prefix.map(label), n: r.got.length }); return null; }
    if (depth <= 0) return null;
    await settle();
    const next = followUps();
    for (const st of next) await explore([...prefix, st], depth - 1, found);
    return null;
  };

  const legal = v0.legal.filter(a => !args.skipTypes || !args.skipTypes.includes(a.type));
  const want = new Map(legal.map(a => [canon(a), a]));
  const found = new Map();       // canon -> { path, n }
  const notes = new Map();       // canon -> reasons
  const note = (a, r) => { const k = canon(a); notes.set(k, [...(notes.get(k) || []), r]); };
  const esc = s => (globalThis.CSS && CSS.escape) ? CSS.escape(s) : s;

  // ---- objects: playCard / hide / activate
  const objIds = [...new Set(legal.filter(a => a.type === 'playCard' || a.type === 'hide' || a.type === 'activate').map(a => a.obj))];
  for (const id of objIds) {
    await reset();
    const starts = [];
    const q = `#game [data-obj="${esc(id)}"]:not(.prompt *):not(.hand-zoom)`;
    if (document.querySelector(q)) starts.push([{ sel: q, label: `card ${id}` }]);
    // runes: right-click / long-press recycles (their small recycle button only shows on hover)
    if (document.querySelector(q)?.classList.contains('rune')) starts.push([{ sel: q, ctx: true, label: `right-click rune ${id}` }]);
    const bq = `#game [data-bf-obj="${esc(id)}"]`;
    if (document.querySelector(bq)) starts.push([{ sel: bq, label: `battlefield ${id}` }]);
    // zone buttons that glow (trash, banishment, More plays) -> the card in the zone viewer
    await reset();
    const openers = [...document.querySelectorAll('#game .has-play')];
    for (let j = 0; j < openers.length; j++) {
      const op = openers[j];
      const r = await run([{ sel: '#game .has-play', i: j }]);
      if (r.err || r.got.length) continue;
      await settle();
      if (document.querySelector(`.modal-back [data-obj="${esc(id)}"]`)) starts.push([{ sel: '#game .has-play', i: j, label: `zone button "${(op.getAttribute('aria-label') || op.title || op.textContent).trim().slice(0, 40)}"` }, { sel: `.modal-back [data-obj="${esc(id)}"]`, label: `zone viewer card ${id}` }]);
    }
    if (!starts.length) { for (const a of legal) if ((a.type === 'playCard' || a.type === 'hide' || a.type === 'activate') && a.obj === id) note(a, 'no element shows this object (not on the table, in a glowing zone button, or More plays)'); continue; }
    for (const s of starts) { const err = await explore(s, 2, found); if (err) for (const a of legal) if (a.obj === id && 'obj' in a) note(a, `${s.map(label).join(' > ')}: ${err}`); }
  }

  // ---- moves: select each unit, then the destination
  for (const a of legal.filter(x => x.type === 'move')) {
    const steps = [];
    for (const u of a.units) {
      steps.push({ sel: `#game [data-obj="${esc(u)}"]:not(.prompt *)`, label: `unit ${u}` });
      // a unit with abilities opens a menu when selected: keep it selected
      steps.push({ fn: async () => { const k = [...document.querySelectorAll('.popover button[role="menuitem"]')].find(e => /Keep selected/.test(e.textContent)); if (k) await click(k); else closeOverlays(); return null; }, label: '(keep selected)' });
    }
    steps.push({ sel: `#game [data-drop="${a.to === 'base' ? 'base' : 'bf:' + a.to}"]`, zone: true, label: `drop ${a.to}` });
    const r = await run(steps);
    if (r.err) { note(a, r.err); continue; }
    const k = r.got.length ? canon(r.got[0]) : null;
    if (k) { if (!found.has(k)) found.set(k, { path: steps.filter(s => !s.fn).map(label), n: r.got.length }); if (k !== canon(a)) note(a, `selecting the units and clicking the destination sent ${k}`); }
    else note(a, 'selecting the units and clicking the destination sent nothing');
  }

  // ---- buttons with a fixed meaning
  const tryPaths = async (a, paths) => {
    for (const steps of paths) {
      const r = await run(steps);
      if (r.err) { note(a, r.err); continue; }
      if (r.got.length) { const k = canon(r.got[0]); if (!found.has(k)) found.set(k, { path: steps.map(label), n: r.got.length }); if (k === canon(a)) return; note(a, `${steps.map(label).join(' > ')} sent ${k}`); }
      else note(a, `${steps.map(label).join(' > ')} sent nothing`);
    }
  };
  const popItem = re => ({ fn: async () => { const el = [...document.querySelectorAll('.popover button[role="menuitem"]')].find(e => re.test(e.textContent)); if (!el) return `no popover item ${re}`; const w = why(el); if (w) return `popover item ${re}: ${w}`; await click(el); return null; }, label: `popover ${re}` });
  const btnText = (scope, re) => ({ fn: async () => { const el = [...document.querySelectorAll(scope + ' button')].find(e => re.test(e.textContent.trim())); if (!el) return `no button ${re} in ${scope}`; const w = why(el); if (w) return `button ${re}: ${w}`; await click(el); return null; }, label: `${scope} button ${re}` });
  for (const a of legal) {
    if (found.has(canon(a))) continue;
    if (a.type === 'pass') await tryPaths(a, [[{ sel: '[data-testid="pass"]' }], [{ sel: '[data-testid="pass-end"]' }]]);
    else if (a.type === 'endTurn') await tryPaths(a, [[{ sel: '[data-testid="end-turn"]' }]]);
    else if (a.type === 'concede') await tryPaths(a, [[{ sel: '#game .menu-btn', label: 'menu' }, popItem(/^Concede$/), btnText('.modal-back .m-actions', /^Concede$/)]]);
    else if (a.type === 'cancel') await tryPaths(a, [[{ sel: '[data-testid="cancel-play"]' }], [{ key: 'Escape' }]]);
  }

  // ---- choose (prompts / options on the board)
  const optEl = id => { const all = [...document.querySelectorAll(`[data-opt="${esc(id)}"], [data-testid="opt-${esc(id)}"]`)]; return all.find(e => why(e, e.classList.contains('bf') || e.classList.contains('zone')) === null) || all[0] || null; };
  const clickOpt = id => ({ fn: async () => { await settle(); const el = optEl(id); if (!el) return `option ${id}: no element`; const zone = el.classList.contains('bf') || el.classList.contains('zone'); const w = why(el, zone); if (w) return `option ${id}: ${w}`; await click(el); return null; }, label: `option ${id}` });
  const confirm = { fn: async () => { if (captured.length) return null; await settle(); const el = [...document.querySelectorAll('.prompt [data-testid="confirm"], .prompt [data-testid="confirm-none"], .prompt button[data-default]')].find(e => why(e) === null); if (!el) return 'no enabled confirm button'; await click(el); return null; }, label: 'confirm' };
  const setNumber = n => ({ fn: async () => {
    for (let guard = 0; guard < 200; guard++) {
      const val = document.querySelector('.prompt .row .v'); if (!val) return 'no number shown';
      const cur = Number(val.textContent); if (cur === n) return null;
      await settle();
      const bt = [...document.querySelectorAll('.prompt .row button')].find(e => e.textContent.trim() === (cur < n ? '+' : '−'));
      if (!bt || why(bt)) return `can't reach ${n} (at ${cur}: ${bt ? why(bt) : 'no button'})`; await click(bt);
    }
    return 'stepper loop';
  }, label: `set ${n}` });
  for (const a of legal.filter(x => x.type === 'choose')) {
    if (found.has(canon(a))) continue;
    const ids = a.optionIds; const paths = [];
    if (d.kind === 'payment') paths.push([{ sel: ids[0] === 'auto' ? '[data-testid="pay-auto"]' : `[data-testid="opt-${esc(ids[0])}"]` }]);
    else if ((d.kind === 'chooseX' || d.kind === 'chooseNumber') && ids.length === 1 && Number.isFinite(Number(ids[0])) && !(d.options || []).length) paths.push([setNumber(Number(ids[0])), confirm]);
    else if (d.kind === 'orderTriggers' && ids.length === 1) paths.push([...(d.options || []).filter(o => o.id !== ids[0]).map(o => clickOpt(o.id)), clickOpt(ids[0]), confirm]);
    else if (!ids.length) paths.push([confirm]);
    else { paths.push([...ids.map(clickOpt), confirm]); if (ids.length === 1) paths.push([{ sel: `[data-testid="opt-${esc(ids[0])}"]` }]); }
    await tryPaths(a, paths);
  }
  // ---- assignDamage (steppers + Assign)
  for (const a of legal.filter(x => x.type === 'assignDamage')) {
    if (found.has(canon(a))) continue;
    const set = { fn: async () => {
      const steppers = () => [...document.querySelectorAll('.prompt .stepper')];
      for (const pass of ['down', 'up']) for (const st of steppers()) {
        const t = st.dataset.target; const goal = pass === 'down' ? 0 : (a.assignment[t] || 0);
        for (let guard = 0; guard < 99; guard++) {
          const el = document.querySelector(`.prompt .stepper[data-target="${esc(t)}"]`); if (!el) return `no stepper for ${t}`;
          const cur = Number(el.querySelector('.v').textContent); if (cur === goal) break;
          await settle();
          const bt = [...el.querySelectorAll('button')].find(e => e.textContent.trim() === (cur < goal ? '+' : '−'));
          if (!bt || why(bt)) return `stepper ${t} can't reach ${goal} (at ${cur}: ${bt ? why(bt) : 'no button'})`; await click(bt);
        }
      }
      for (const t of Object.keys(a.assignment)) if (a.assignment[t] && !document.querySelector(`.prompt .stepper[data-target="${esc(t)}"]`)) return `no stepper for ${t}`;
      return null;
    }, label: 'set damage steppers' };
    await tryPaths(a, [[set, confirm]]);
  }

  // ---- report
  await reset();
  sess.act = origAct;
  const gaps = [], reached = [];
  for (const [k, a] of want) {
    const f = found.get(k);
    if (f) reached.push({ action: a, path: f.path, sent: f.n });
    else gaps.push({ action: a, reasons: notes.get(k) || ['no on-screen path found'] });
  }
  // something on screen sent an action the engine doesn't list (only offered actions should be clickable)
  const extra = [...found.entries()].filter(([k]) => !want.has(k)).map(([k, f]) => ({ action: JSON.parse(k), path: f.path }));
  return { gaps, reached, extra };
}
