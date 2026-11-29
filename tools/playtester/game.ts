// PLAYTESTER: one game through the real client. Local (vs the Easy bot, or hotseat with both seats driven) or online
// (host + guest in two browser contexts over a relayed fake room with the real limits and message drops).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright';
import type { Action, GameState, PlayerId, PlayerView } from '../../src/engine/types.ts';
import { normalize } from '../../src/net/wire.ts';
import { ROOT, type DeckPick, type Rng } from './decks.ts';
import { Driver, OPEN, type Intent, type Status } from './driver.ts';
import { Shadow, diffPath, type GameSpec } from './shadow.ts';
import { forbidden, infoChecks, intentChecks, lookPanelChecks, signatureOf, viewIdChecks, type Finding, type PageInfo } from './checks.ts';
import type { Coverage } from './coverage.ts';
import { checkAffordances } from '../../tests/fixtures/ui-affordances.ts';

const HELPER = readFileSync(join(import.meta.dirname, 'page-helper.js'), 'utf8');
const SHIM = readFileSync(join(import.meta.dirname, 'relay-shim.js'), 'utf8');
const FAKE_ROOM = readFileSync(join(ROOT, 'tests/fixtures/fake-room.js'), 'utf8');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export interface RunCtx { url: string; outDir: string; coverage: Coverage; failures: Map<string, FailRec>; log: (s: string) => void }
export interface FailRec { sig: string; hash: string; kind: string; msg: string; soft: boolean; count: number; games: string[]; dir: string; mode: string }
export interface GameOpts {
  id: string; mode: 'bot' | 'hotseat' | 'online'; ptSeed: number; decks: [DeckPick, DeckPick]; manualPay: boolean; bfSel: 'choose' | 'random';
  drop: number; viewport: { width: number; height: number }; maxSteps: number; maxMs: number; turnCap: number; favour: string[];
  /** share of decisions where every legal action is checked for an on-screen path (UI-GAPS checker; the first decision of each kind always) */
  affordRate?: number;
}
export interface GameResult { id: string; mode: string; steps: number; turns: number; winner: number | null; ms: number; fallbacks: number; findings: number; ended: string; actions: number }

interface Side { page: Page; ctx: BrowserContext; seat: PlayerId; drv: Driver; errors: string[]; toastN: number; lookN: number; seenLooks: Set<number>; lastIntent: Intent | null; prevView?: PlayerView }

export async function runGame(browser: Browser, R: RunCtx, o: GameOpts, r: Rng): Promise<GameResult> {
  const t0 = Date.now();
  const online = o.mode === 'online';
  const res: GameResult = { id: o.id, mode: o.mode, steps: 0, turns: 0, winner: null, ms: 0, fallbacks: 0, findings: 0, ended: 'running', actions: 0 };
  const sides: Side[] = [];
  const clickLog: unknown[] = [];
  let shadow: Shadow | null = null;
  let spec: GameSpec | null = null;
  const names: [string, string] = online ? ['PT Host', 'PT Guest'] : o.mode === 'bot' ? ['PT Human', 'Forge Bot'] : ['PT Human (P1)', 'PT Human (P2)'];
  const typedName = (seat: number) => (o.mode === 'hotseat' ? 'PT Human' : names[seat as 0 | 1]);   // hotseat: the app appends (P1) / (P2)
  const report = async (f: Finding, side?: Side, extra?: Record<string, unknown>) => {
    res.findings++;
    const sig = signatureOf(f);
    const hash = createHash('sha1').update(sig).digest('hex').slice(0, 10);
    const known = R.failures.get(hash);
    if (known) { known.count++; if (known.games.length < 8 && !known.games.includes(o.id)) known.games.push(o.id); return; }
    const dir = join(R.outDir, `${f.kind.replace(/[^a-z0-9]+/gi, '-')}-${hash}`);
    const rec: FailRec = { sig, hash, kind: f.kind, msg: f.msg, soft: !!f.soft, count: 1, games: [o.id], dir, mode: o.mode };
    R.failures.set(hash, rec);
    R.log(`  ${f.soft ? 'soft' : 'FAIL'} [${o.id} ${o.mode}] ${f.kind}: ${f.msg.slice(0, 220)}`);
    mkdirSync(dir, { recursive: true });
    const sd = side ?? sides[0];
    try { if (sd) await sd.page.screenshot({ path: join(dir, 'screenshot.png') }); } catch { /* page gone */ }
    try { if (sd) writeFileSync(join(dir, 'view.json'), await sd.page.evaluate(() => JSON.stringify((window as any).__riftforge?.board?.view ?? null))); } catch { /* */ }
    writeFileSync(join(dir, 'clicks.json'), JSON.stringify(clickLog.slice(-40), null, 1));
    writeFileSync(join(dir, 'replay.json'), JSON.stringify({ spec, actions: shadow?.actions ?? [], note: 'node --import tsx tools/playtester/replay.ts <this file>' }));
    writeFileSync(join(dir, 'finding.json'), JSON.stringify({ ...rec, detail: f.detail, extra, side: sd?.seat }, null, 1));
  };

  try {
    // ---------------------------------------------------------------- open the page(s) and start through the UI
    const storage = (deckA: DeckPick, deckB: DeckPick, me: number) => ({
      'riftforge.decks.v1': [{ id: 'pt-a', name: deckA.name, deck: deckA.deck, updated: 1 }, { id: 'pt-b', name: deckB.name, deck: deckB.deck, updated: 1 }],
      'riftforge.name': typedName(me), 'riftforge.botLevel': 'rules', 'riftforge.theme': me ? 'light' : 'dark',
      'riftforge.opts': { battlefieldSelection: o.bfSel, enforceBanlist: false, bestOf: 1 },
    });
    const open = async (seat: PlayerId): Promise<Side> => {
      const ctx = await browser.newContext({ viewport: o.viewport, reducedMotion: 'reduce' });
      if (online) {
        await ctx.exposeBinding('__ptBCSend', async (_src, name: string, text: string) => {
          for (const s of sides) if (s.ctx !== ctx) s.page.evaluate(([n, t]) => (window as any).__ptBCDeliver?.(n, t), [name, text] as const).catch(() => {});
        });
        await ctx.addInitScript({ content: SHIM });
      }
      await ctx.addInitScript({ content: `window.__ptInit = ${JSON.stringify({ seed: (o.ptSeed * 31 + seat) >>> 0, storage: storage(o.decks[0], o.decks[1], seat) })}; window.__rfDrop = ${online ? o.drop : 0};` });
      await ctx.addInitScript({ content: HELPER });
      if (online) await ctx.addInitScript({ content: FAKE_ROOM });
      const page = await ctx.newPage();
      const side: Side = { page, ctx, seat, drv: new Driver(page, r), errors: [], toastN: 0, lookN: 0, seenLooks: new Set(), lastIntent: null };
      side.drv.quickMs = online && seat === 1 ? 1500 : online ? 400 : 250;
      side.drv.turnCap = o.turnCap; side.drv.favour = new Set(o.favour);
      page.on('pageerror', e => side.errors.push('pageerror: ' + e.message));
      page.on('console', m => { if (m.type() === 'error' && !/^Failed to load resource/.test(m.text())) side.errors.push('console.error: ' + m.text().slice(0, 300)); });
      // the artifact host allows no requests to other hosts: any request off the local server is a finding
      // (blocked here, so runs don't wait on the network)
      await ctx.route(u => !u.href.startsWith(R.url) && !/^(data|blob|about):/.test(u.href), route => { side.errors.push('external request: ' + route.request().url().slice(0, 160)); route.abort().catch(() => {}); });
      page.on('requestfailed', q => { if (q.url().startsWith(R.url)) side.errors.push('request failed: ' + q.url().replace(R.url, '/').slice(0, 120) + ' ' + (q.failure()?.errorText ?? '')); });
      sides.push(side);
      await page.goto(R.url);
      return side;
    };
    const A = await open(0);
    const B = online ? await open(1) : null;
    for (const s of sides) await s.page.waitForSelector('[data-testid="play-bot"]', { timeout: 30000 });
    const setHome = async (s: Side) => {
      const p = s.page;
      await p.fill('input[aria-label="Your name"]', typedName(s.seat)); await p.press('input[aria-label="Your name"]', 'Tab');
      await p.selectOption('#deck-me', s.seat === 0 ? 'pt-a' : 'pt-b');
      if (o.bfSel === 'random') await p.selectOption('#opt-bf', 'random');
      const cb = p.locator('#opt-manualpay');
      if ((await cb.isChecked()) !== o.manualPay) await cb.click();
    };
    await setHome(A);
    if (!online) {
      if (o.mode === 'bot') { await A.page.selectOption('#bot-deck', 'pt-b'); await A.page.selectOption('#bot-level', 'rules'); await A.page.click('[data-testid="play-bot"]'); }
      else { await A.page.selectOption('#deck-p2', 'pt-b'); await A.page.click('[data-testid="play-hotseat"]'); }
    } else {
      await setHome(B!);
      await A.page.waitForSelector('[data-testid="create-room"]:not([disabled])', { timeout: 30000 });
      await A.page.click('[data-testid="create-room"]');
      const code = (await A.page.locator('[data-testid="room-code"]').textContent({ timeout: 15000 }))!.trim();
      await B!.page.waitForSelector('[data-testid="join-room"]:not([disabled])', { timeout: 30000 });
      await B!.page.fill('[data-testid="join-code"]', code);
      await B!.page.click('[data-testid="join-room"]');
      await B!.page.waitForFunction(() => (window as any).__riftforge?.lobby?.state?.joined === true, null, { timeout: 40000 });
      await B!.page.selectOption('#deck-me', 'pt-b');
      await B!.page.click('[data-testid="ready"]');
      await A.page.selectOption('#deck-me', 'pt-a');
      await A.page.click('[data-testid="ready"]');
      await A.page.waitForSelector('[data-testid="start"]:not([disabled])', { timeout: 40000 });
      await A.page.click('[data-testid="start"]');
    }
    await A.page.waitForFunction(() => (window as any).__riftforge?.board?.view, null, { timeout: 30000 });
    const hk = await A.page.evaluate(() => (window as any).__pt.hook());
    if (B) await B.page.waitForFunction(() => (window as any).__riftforge?.board?.view, null, { timeout: 60000 });
    // pacing: the Easy bot answers after 20 ms instead of 700 ms (LocalSession.botDelay; test speed only)
    if (o.mode === 'bot') await A.page.evaluate(() => { (window as any).__riftforge.session.botDelay = 20; });
    const pageState = JSON.parse(await A.page.evaluate(() => JSON.stringify((window as any).__riftforge.session.state))) as GameState;
    if ((hk.applied ?? 0) !== 0 || (pageState.actionCount ?? 0) !== (hk.ac ?? 0)) await report({ kind: 'harness:hook-late', msg: `hooked after ${hk.applied} actions` });
    const mp = (pageState.ex.manualPay ?? [false, false]) as boolean[];
    spec = { mode: o.mode, seed: pageState.seed, decks: [o.decks[0].deck, o.decks[1].deck], deckNames: [o.decks[0].name, o.decks[1].name], names, opts: { battlefieldSelection: o.bfSel, enforceBanlist: false, bestOf: 1 }, manualPay: [!!mp[0], !!mp[1]], ptSeed: o.ptSeed };
    if (!online) {
      shadow = new Shadow(spec);
      const d = diffPath(normalize({ o: shadow.state.objects, p: shadow.state.players, b: shadow.state.battlefields, d: shadow.state.pending }), normalize({ o: pageState.objects, p: pageState.players, b: pageState.battlefields, d: pageState.pending }));
      if (d) { await report({ kind: 'harness:setup-mismatch', msg: d }); shadow = new Shadow(spec, pageState); }
    } else shadow = new Shadow(spec, pageState);   // online: the host's secret view key keys the guest's aliases; start from the host's state
    R.coverage.game(o.mode, [o.decks[0].deck, o.decks[1].deck]);
    for (const s of sides) s.drv.bfNames = shadow.state.battlefields.map(b => shadow!.state.cards[shadow!.state.objects[b.objId]?.cardId]?.name ?? '');

    // ---------------------------------------------------------------- the game loop
    let nAct = 0;
    // what each seat has been shown so far (ids / card ids in any of its views): remembering a card you saw isn't a leak
    const everIds: Set<string>[] = [new Set(), new Set()], everCards: Set<string>[] = [new Set(), new Set()];
    const learn = () => { if (o.mode === 'hotseat') return; for (const p of [0, 1] as PlayerId[]) { const v = shadow!.view(p); for (const [id, ob] of Object.entries(v.state.objects)) if (ob.cardId !== 'hidden') { everIds[p].add(id); everCards[p].add(ob.cardId); }
      for (const e of v.state.log) for (const c of e.look?.cards ?? []) everCards[p].add(c.cardId); } };   // look summaries name the cards
    learn();
    const sync = async (): Promise<Action[]> => {
      const fresh = await A.page.evaluate(n => (window as any).__pt.actions.slice(n), nAct) as { a: Action; err: string | null }[];
      nAct += fresh.length;
      const ok: Action[] = [];
      for (const x of fresh) {
        // free-form answers the player builds (manual payment plan, damage split) may be refused with the reason shown: soft
        const freeForm = x.a.type === 'assignDamage' || (x.a.type === 'choose' && x.a.data !== undefined);
        if (x.err) { await report({ kind: freeForm ? 'engine-rejected:free-form' : 'engine-rejected', msg: `the engine rejected an action the client sent: ${x.err.slice(0, 160)} — ${JSON.stringify(x.a).slice(0, 160)}`, soft: freeForm }); continue; }
        const before = shadow!.state; const d = before.pending;
        const err = shadow!.apply(x.a);
        if (err) { await report({ kind: 'harness:replay', msg: `harness engine refused ${JSON.stringify(x.a).slice(0, 120)}: ${err}` }); continue; }
        R.coverage.observe(before, x.a, d, shadow!.lastEvents, shadow!.state);
        learn();
        ok.push(x.a);
      }
      return ok;
    };
    const pageView = async (s: Side) => JSON.parse(await s.page.evaluate(() => JSON.stringify((window as any).__riftforge.board.view))) as PlayerView;
    const checkSide = async (s: Side, st: Status) => {
      const v = await pageView(s);
      const sv = shadow!.view(v.you);
      // view consistency: the board shows exactly getView(state, seat)
      const strip = (x: PlayerView) => normalize({ ...x, autoPass: undefined, autoPassed: undefined, state: { ...x.state, ex: {} } });
      const dp = diffPath(strip(v), strip(sv));
      if (dp) await report({ kind: online && s.seat === 1 ? 'online:guest-view' : 'view-mismatch', msg: `p${v.you} page view != getView(state, p${v.you}): ${dp}` }, s);
      for (const f of viewIdChecks(shadow!.state, v)) await report(f, s);
      if (o.mode !== 'hotseat') {
        const fb0 = forbidden(shadow!.state, v);
        const fb = { names: fb0.names, cardIds: fb0.cardIds.filter(c => !everCards[v.you].has(c)), objIds: fb0.objIds.filter(id => !everIds[v.you].has(id)) };
        fb.names = fb.names.filter(n => ![...everCards[v.you]].some(c => shadow!.state.cards[c]?.name === n));
        const hits = await s.page.evaluate(([n, ids]) => (window as any).__pt.leaks(n, ids), [fb.names, [...fb.cardIds, ...fb.objIds]] as const) as { what: string; match: string; ctx: string }[];
        for (const h of hits) await report({ kind: 'hidden:dom', msg: `p${v.you} page shows hidden "${h.match}" (${h.what}) in ${h.ctx.slice(0, 80)}` }, s);
        if (online && s.seat === 1) {
          const data = await s.page.evaluate(() => (window as any).__pt.guestData()) as string;
          const toks = new Set(data.match(/(?<![A-Za-z0-9_])o\d+(?![A-Za-z0-9_])/g) ?? []);
          for (const id of fb.objIds) if (toks.has(id)) { await report({ kind: 'hidden:guest-js', msg: `guest page data holds the internal id of hidden ${shadow!.state.objects[id]?.zone} object` }, s); break; }
        }
      }
      // information on screen: only what persists over two looks 400 ms apart counts (prompts fade / slide in)
      const look = async () => { const sc = await s.drv.scan(); const info = await s.page.evaluate(() => (window as any).__pt.info()) as PageInfo; return infoChecks(v, sc, info, o.mode === 'hotseat'); };
      let fs = await look();
      if (fs.length) { await sleep(400); const again = new Set((await look()).map(f => f.kind + f.msg)); fs = fs.filter(f => again.has(f.kind + f.msg)); }
      for (const f of fs) await report(f, s, { prompt: v.pending?.prompt });
      const panels = await s.page.evaluate(n => (window as any).__pt.lookPanels.slice(n), s.lookN) as { entries: { head: string; cards: unknown[] }[] }[];
      s.lookN += panels.length;
      if (o.mode !== 'hotseat') for (const f of lookPanelChecks(v, s.seenLooks, panels)) await report(f, s);
      s.prevView = v;
      void st;
      return v;
    };
    const drainSignals = async (s: Side) => {
      const t = await s.page.evaluate(n => (window as any).__pt.toasts.slice(n), s.toastN) as { text: string; bad: boolean }[];
      s.toastN += t.length;
      for (const x of t) if (x.bad) await report({ kind: 'toast-bad', msg: `error toast "${x.text.slice(0, 120)}" after ${s.lastIntent ? s.lastIntent.kind + ' ' + JSON.stringify(s.lastIntent.expect).slice(0, 100) : 'start'}`, soft: true }, s);   // the engine's refusals are reported as engine-rejected; a toast alone is the client explaining itself
      const rej = await s.page.evaluate(() => (window as any).__pt.rejections.splice(0)) as string[];
      for (const x of rej) await report({ kind: 'unhandled-rejection', msg: x.slice(0, 200) }, s);
      for (const e of s.errors.splice(0)) {
        if (/search AI:/.test(e)) continue;
        await report({ kind: /^external request/.test(e) ? 'external-request' : 'page-error', msg: e.slice(0, 220), soft: /^external request/.test(e) }, s);
      }
    };
    // settle: wait for a decision of a driven seat (or the end)
    const settle = async (): Promise<{ side: Side; st: Status } | null> => {
      const tStart = Date.now();
      let lastKey = '';
      for (;;) {
        await sync();
        const g = shadow!.state;
        if (g.winner !== null) return null;
        const p = g.pending?.player ?? null;
        const side = online ? sides.find(s => s.seat === p) ?? null : (o.mode === 'hotseat' || p === 0 ? A : null);
        if (side) {
          const st = await side.drv.status();
          const caughtUp = !online || side.seat === 0 || st.ver === g.actionCount || st.ac === g.actionCount;
          if (st.mine && !st.busy && !st.oq && caughtUp && st.ac === g.actionCount) return { side, st };
          if (st.key !== lastKey) { lastKey = st.key; }
        }
        if (Date.now() - tStart > (online ? 45000 : 20000)) {
          await report({ kind: 'progress:stalled', msg: `no decision on screen for ${(Date.now() - tStart) / 1000}s: engine waits for p${p} ${g.pending?.kind} "${g.pending?.prompt}"` }, side ?? A);
          return null;
        }
        await sleep(online ? 60 : 25);
      }
    };
    const concede = async (s: Side) => {
      await s.page.click('.hud .menu-btn');
      await s.page.locator('.popover button', { hasText: 'Concede' }).click();
      await s.page.locator('.modal-back button', { hasText: 'Concede' }).last().click();
      await sleep(200);
    };

    const affordSeen = new Set<string>();
    while (res.steps < o.maxSteps && Date.now() - t0 < o.maxMs) {
      const at = await settle();
      for (const s of sides) await drainSignals(s);
      if (!at) break;
      const { side, st } = at;
      if (online) for (const s of sides) if (s !== side) { const os = await s.drv.status(); if (os.ac === shadow.state.actionCount && !os.noview) await checkSide(s, os); }
      const v = await checkSide(side, st);
      const d = v.pending!;
      R.coverage.decision(d.kind, online);
      res.steps++; res.turns = v.state.turn;
      if (st.turn > o.turnCap + 4 && d.kind === 'mainAction') { await concede(side); R.coverage.uiPath('concede'); await sync(); res.ended = 'conceded (turn cap)'; break; }
      // unreachable legal actions (UI-GAPS tests/fixtures/ui-affordances.ts): every legal action must have an on-screen path
      if (!affordSeen.has(d.kind) || r() < (o.affordRate ?? 0.12)) {
        affordSeen.add(d.kind);
        try {
          const rep = await checkAffordances(side.page);
          for (const g of rep.gaps) {
            const a = g.action as Action & { obj?: string };
            const ob = a.obj ? shadow.state.objects[a.obj] : undefined;
            // (chooseX / chooseNumber values are reached with the −/+ steppers, which the checker doesn't try: soft)
            await report({ kind: `unreachable:${a.type}`, soft: d.kind === 'chooseNumber' || d.kind === 'chooseX', msg: `${d.kind}: legal ${a.type}${a.obj ? ` of "${shadow.state.cards[ob?.cardId ?? '']?.name ?? a.obj}" (${ob?.zone})` : ''} has no on-screen path: ${g.reasons[0] ?? ''}`.slice(0, 300), detail: g }, side);
          }
          for (const x of rep.extra) await report({ kind: `ui-extra-action:${x.action.type}`, msg: `${d.kind}: an on-screen path sends ${x.action.type}, which the view doesn't list as legal (${x.path.slice(-2).join(' > ')})`, soft: x.action.type === 'move' }, side);
          R.coverage.uiPath('affordance-check');
        } catch (e) { await report({ kind: 'harness:affordances', msg: (e as Error).message.slice(0, 200), soft: true }, side); }
        await side.drv.waitAfter('', 0, 500);
      }
      const before = shadow.state;
      const nBefore = nAct;
      const intent = await side.drv.decide(st);
      side.lastIntent = intent;
      clickLog.push({ step: res.steps, seat: side.seat, kind: d.kind, prompt: d.prompt, intent });
      for (const c of intent.clicks) R.coverage.uiPath(`${d.kind}:${c.how}:${c.role ?? c.key}`);
      // the seat's actions in response (consecutive, before the other seat acts)
      const fresh = await A.page.evaluate(n => (window as any).__pt.actions.slice(n), nBefore) as { a: Action; err: string | null }[];
      const seatActs: Action[] = [];
      for (const x of fresh) { if (x.a.player !== d.player) break; if (!x.err) seatActs.push(x.a); }
      // engine copy right after the seat's actions
      let after: GameState = before;
      { const tmp = new Shadow(spec, before); for (const a of seatActs) if (tmp.apply(a)) break; after = tmp.state; }
      if (intent.stuck) {
        await report({ kind: 'progress:stuck', msg: `${d.kind} "${d.prompt}": no on-screen way to answer found in ${intent.clicks.length} clicks (${intent.clicks.slice(-4).map(c => `${c.how}:${c.role ?? c.key}:${c.label ?? ''}`).join(' | ')})`, detail: { legal: v.legal.slice(0, 12), note: intent.note } }, side);
        res.fallbacks++;
        // keep the game going (after reporting): the board's own act() with a legal action
        await side.page.evaluate(() => { const r = (window as any).__riftforge; const lg = r.board.view.legal.filter((a: any) => a.type !== 'concede'); const a = lg.find((x: any) => x.type === 'pass' || x.type === 'endTurn') ?? lg[0]; if (a) r.board.act(a); });
        await side.drv.waitAfter(st.key, 300, 5000);
        continue;
      }
      if (intent.uiMismatch) await report({ kind: `ui-mismatch:${d.kind}`, msg: intent.uiMismatch }, side);
      for (const f of intentChecks(intent, d, seatActs, before, after)) await report(f, side, { intent, actions: seatActs });
    }
    await sync();
    for (const s of sides) await drainSignals(s);
    res.winner = shadow.state.winner;
    if (res.winner !== null) {
      res.ended = res.ended === 'running' ? 'won' : res.ended;
      for (const s of sides) {
        try { await s.page.waitForSelector('[data-testid="gameover"]', { timeout: online ? 20000 : 5000 }); }
        catch { await report({ kind: 'progress:no-gameover', msg: `p${s.seat}: the game ended (winner p${res.winner}) but no game-over panel` }, s); }
      }
    } else if (res.ended === 'running') res.ended = Date.now() - t0 >= o.maxMs ? 'time limit' : res.steps >= o.maxSteps ? 'step limit' : 'stalled';
    if (online) {
      for (const s of sides) { const st = await s.page.evaluate(() => (window as any).__rfStats); if (st?.rejected) await report({ kind: 'online:emit-rejected', msg: `${st.rejected} room emits over 4 KiB rejected` }, s); if (st?.budgetDropped) await report({ kind: 'online:budget', msg: `${st.budgetDropped} room emits over the 40/s budget dropped`, soft: true }, s); }
    }
  } catch (e) {
    const msg = (e as Error).message.split('\n')[0];
    await report({ kind: 'harness:exception', msg: msg.slice(0, 200), soft: true }, sides[0]);
    res.ended = 'harness exception: ' + msg.slice(0, 80);
  } finally {
    res.actions = shadow?.actions.length ?? 0;
    res.ms = Date.now() - t0;
    for (const s of sides) await s.ctx.close().catch(() => {});
  }
  return res;
}

export function saveFailures(R: RunCtx): void {
  for (const f of R.failures.values()) {
    if (!existsSync(f.dir)) continue;
    const file = join(f.dir, 'finding.json');
    try { const old = JSON.parse(readFileSync(file, 'utf8')); writeFileSync(file, JSON.stringify({ ...old, count: f.count, games: f.games }, null, 1)); } catch { /* */ }
  }
}
