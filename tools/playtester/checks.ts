// PLAYTESTER checks: (b) intent = outcome per decision kind, (c) information on screen per decision kind / zone and
// hidden information never in the DOM, plus view consistency against the harness's own engine copy.
import type { Action, Decision, GameState, ObjId, PlayerId, PlayerView, SeenCard, LookSummary } from '../../src/engine/types.ts';
import { hiddenIdsFor } from '../../src/engine/hidden-ids.ts';
import { checkViewIds } from '../../tests/fixtures/invariants.ts';
import type { Aff, Expect, Intent, Scan } from './driver.ts';
import { loadDb } from './decks.ts';

export interface Finding { kind: string; msg: string; soft?: boolean; detail?: unknown }
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every(x => b.includes(x));
const PICKS = new Set(['mulligan', 'chooseTargets', 'chooseCards', 'chooseUnitsToMove', 'chooseBattlefield', 'chooseDestination', 'chooseShowdown', 'chooseOrder', 'chooseOpponent', 'chooseMode']);

export interface PageInfo {
  prompt: { kind: string | null; title: string; text: string; collapsed: boolean } | null;
  handCards: string[]; oppHand: string | null; score: { p: string; num: string }[];
  pool: ({ energy: string | null; power: string | null; text: string } | null)[];
  chain: { item: string; src: string; card: string; meta: string; top: boolean }[];
  seen: { seen: string; idx: string; card: string; reason: string | null; opt: string | null }[];
  steppers: { target: string; v: string }[]; xval: string | null; xrange: string | null; cost: string | null;
  lookPanel: { head: string; n: number }[] | null; gameover: boolean; boardObjs: string[];
}

// ---------------------------------------------------------------- (c) information rules

/** Rule table: what of the pending decision / the zones must be on screen. `v` = the page's view (== engine view). */
export function infoChecks(v: PlayerView, sc: Scan, info: PageInfo, hotseat: boolean): Finding[] {
  const out: Finding[] = [];
  const s = v.state; const d = v.pending; const me = v.you; const op = (1 - me) as PlayerId;
  const A = sc.aff;
  const has = (f: (a: Aff) => boolean) => A.some(f);
  const coveredBy = (f: (a: Aff) => boolean) => sc.covered.find(f)?.by;
  const name = (id: ObjId) => { const o = s.objects[id]; return (o && (loadDb()[o.cardId]?.name ?? s.cards[o.cardId]?.name)) ?? id; };
  const mine = !!d && d.player === me && !v.autoPass;
  // --- zones (always)
  const pl = s.players[me], opl = s.players[op];
  if (info.handCards.length !== pl.hand.length) out.push({ kind: 'info:hand-count', msg: `hand shows ${info.handCards.length} cards, view has ${pl.hand.length}` });
  if (info.oppHand !== null && Number(info.oppHand) !== opl.hand.length) out.push({ kind: 'info:opp-hand-count', msg: `opponent hand shows ${info.oppHand}, view has ${opl.hand.length}` });
  for (const sc0 of info.score) { const p = s.players[Number(sc0.p)]; if (p && sc0.num !== `${p.points}/${s.victoryScore || 8}`) out.push({ kind: 'info:score', msg: `score p${sc0.p} shows ${sc0.num}, view ${p.points}` }); }
  for (const p of [0, 1] as PlayerId[]) {
    const pi = info.pool[p]; const P = s.players[p]; if (!pi || !P) continue;
    const restr = ((P as { poolRestricted?: { kind: string; amount: number }[] }).poolRestricted ?? []).filter(r => r.amount > 0);
    const e = (P.pool?.energy ?? 0) + restr.filter(r => r.kind === 'energy').reduce((a, r) => a + r.amount, 0);
    const pw = Object.values(P.pool?.power ?? {}).reduce((a: number, n) => a + (n ?? 0), 0) + restr.filter(r => r.kind === 'power').reduce((a, r) => a + r.amount, 0);
    if (pi.energy !== null && Number(pi.energy) !== e) out.push({ kind: 'info:pool-energy', msg: `p${p} Floating Energy shows ${pi.energy}, pool has ${e} (incl. restricted)` });
    if (pi.power !== null && Number(pi.power) !== pw) out.push({ kind: 'info:pool-power', msg: `p${p} Floating Power shows ${pi.power}, pool has ${pw} (incl. restricted)` });
  }
  if (s.chain.length && info.chain.length !== s.chain.length) out.push({ kind: 'info:chain-count', msg: `chain shows ${info.chain.length} items, view has ${s.chain.length}` });
  // chain items: finalized targets are named
  for (const it of s.chain) {
    const el = info.chain.find(c => c.item === it.id); if (!el) continue;
    if (!it.pending) for (const t of it.targets.flat()) { const o = s.objects[t]; if (o && o.cardId !== 'hidden' && !el.meta.includes(name(t)) && !info.chain.some(c => c.item === it.id && c.meta.includes(name(t)))) out.push({ kind: 'info:chain-target', msg: `chain item ${name(it.source)} target ${name(t)} not named`, soft: true }); }
  }
  if (!mine || !d) return out;
  if (info.prompt?.collapsed) return out;
  // --- the pending decision's options must be on screen and clickable
  const optVisible = (id: string) => has(a => a.opt === id || a.testid === 'opt-' + id);
  const optCovered = (id: string) => coveredBy(a => a.opt === id || a.testid === 'opt-' + id);
  if (PICKS.has(d.kind) || d.kind === 'optional' || d.kind === 'orderTriggers') {
    const seen = (d.data?.seen as SeenCard[] | undefined) ?? null;
    for (const o of d.options ?? []) {
      if (d.kind === 'optional') continue;   // yes / no buttons (checked below)
      if (!optVisible(o.id)) {
        const cov = optCovered(o.id);
        // "Show list" lists the options in the prompt: a covered board option is still reachable (soft: layout issue)
        const viaList = has(a => a.role === 'button' && a.label === 'Show list');
        out.push({ kind: cov ? 'info:option-covered' : 'info:option-missing', msg: `${d.kind} "${d.prompt}": option ${o.id} (${o.label}) ${cov ? 'is covered by ' + cov : 'is not on screen'}${viaList ? ' (reachable via Show list)' : ''}`, soft: viaList });
      }
    }
    if (d.kind === 'optional' && !has(a => a.testid === 'opt-yes' || a.testid === 'opt-no' || !!a.testid?.startsWith('opt-'))) out.push({ kind: 'info:optional-buttons', msg: `optional "${d.prompt}": no answer buttons` });
    if (seen?.length) {
      if (info.seen.length !== seen.length) out.push({ kind: 'info:seen-count', msg: `look "${d.prompt}": ${info.seen.length} cards listed, ${seen.length} looked at` });
      seen.forEach((c, i) => {
        const el = info.seen[i]; if (!el) return;
        const wantCard = s.objects[c.id]?.cardId;
        if (el.card && wantCard && el.card !== wantCard) out.push({ kind: 'info:seen-order', msg: `look "${d.prompt}": card ${i + 1} shows ${el.card}, expected ${wantCard}` });
        if ((el.seen === 'selectable') !== c.selectable) out.push({ kind: 'info:seen-selectable', msg: `look "${d.prompt}": card ${i + 1} selectable=${el.seen} but engine says ${c.selectable}` });
      });
    }
  }
  if (d.kind === 'chooseX' || d.kind === 'chooseNumber') {
    const nums = v.legal.filter((a): a is Extract<Action, { type: 'choose' }> => a.type === 'choose').map(a => Number(a.optionIds[0])).filter(Number.isFinite);
    if (nums.length && info.xrange) {
      const want = `${Math.min(...nums)}–${Math.max(...nums)}`;
      if (info.xrange.trim() !== want) out.push({ kind: 'info:x-range', msg: `${d.kind} "${d.prompt}": range shows ${info.xrange}, legal ${want}` });
    }
  }
  if (d.kind === 'payment') {
    const cost = (d.data?.cost ?? {}) as { energy?: number };
    if ((cost.energy ?? 0) > 0 && !(info.cost ?? '').includes(String(cost.energy))) out.push({ kind: 'info:pay-cost', msg: `payment "${d.prompt}": cost ${cost.energy} energy not shown (${info.cost})` });
    if (!has(a => a.testid === 'pay-auto')) out.push({ kind: 'info:pay-auto', msg: 'payment: no Auto-pay button', soft: true });
  }
  if (d.kind === 'assignDamage') {
    const rawT = (d.data?.targets as unknown[] | undefined) ?? [];
    if (rawT.length && info.steppers.length !== rawT.length) out.push({ kind: 'info:assign-targets', msg: `assignDamage: ${info.steppers.length} steppers for ${rawT.length} targets` });
  }
  if (d.kind === 'mainAction' || d.kind === 'chainResponse' || d.kind === 'showdownAction') {
    // every legal play / move / ability has a glowing, clickable object
    const objs = new Map<string, string>();
    for (const a of v.legal) {
      if (a.type === 'playCard' || a.type === 'hide') objs.set(a.obj, a.type);
      else if (a.type === 'activate') objs.set(a.obj, 'activate');
      else if (a.type === 'move') for (const u of a.units) objs.set(u, 'move');
    }
    for (const [id, t] of objs) {
      const zone = s.objects[id]?.zone;
      const viaZone = (zone !== 'hand' && zone !== 'base' && zone !== 'battlefield' && zone !== 'runePool' && zone !== 'legendZone' && zone !== 'championZone' && zone !== 'facedown')
        && has(a => a.role === 'zonebtn');                                     // UI-GAPS: trash / banishment / "More plays" viewer
      const ok = viaZone || has(a => a.obj === id && (a.cls.includes('legal') || a.cls.includes('activatable') || a.role === 'rune' || a.role === 'bfact'));
      if (!ok) {
        const cov = coveredBy(a => a.obj === id);
        // HIDDEN-IDS: a legal action on an object the board doesn't render (set aside / facedown elsewhere) is a gap too
        out.push({ kind: cov ? 'info:legal-covered' : 'info:legal-missing', msg: `${d.kind}: legal ${t} of "${name(id)}" (${s.objects[id]?.zone}) ${cov ? 'covered by ' + cov : 'has no glowing clickable card'}`, soft: hotseat });
      }
    }
    if (v.legal.some(a => a.type === 'endTurn') && !has(a => a.testid === 'end-turn')) out.push({ kind: 'info:end-turn', msg: 'endTurn legal but no End turn button' });
    if (v.legal.some(a => a.type === 'pass') && !v.legal.some(a => a.type === 'endTurn') && !has(a => a.testid === 'pass' || a.testid === 'pass-end')) out.push({ kind: 'info:pass', msg: `${d.kind}: pass legal but no Pass button${coveredBy(a => a.testid === 'pass' || a.testid === 'pass-end') ? ' (covered by ' + coveredBy(a => a.testid === 'pass' || a.testid === 'pass-end') + ')' : ''}` });
  }
  return out;
}

/** New look summaries in the log since `fromN` that the client must have shown in a "Cards seen" panel. */
export function lookPanelChecks(v: PlayerView, seenLooks: Set<number>, panels: { entries: { head: string; cards: unknown[] }[] }[]): Finding[] {
  const out: Finding[] = [];
  const entries = v.state.log.filter(e => !!e.look) as (typeof v.state.log[number] & { look: LookSummary })[];
  for (const e of entries) {
    const L = e.look;
    if (seenLooks.has(L.n)) continue;
    seenLooks.add(L.n);
    if (L.player === v.you && L.asked) continue;          // shown by the decision's own seen list
    if (L.player !== v.you && !L.reveal) continue;        // the opponent's private look: nothing to show
    const ok = panels.some(p => p.entries.some(x => x.cards.length === L.cards.length));
    if (!ok) out.push({ kind: 'info:look-panel', msg: `${L.player === v.you ? 'own' : 'opponent'} ${L.reveal ? 'reveal' : 'look'} of ${L.cards.length} (${L.source ?? ''}) never shown in a Cards seen panel (panels: ${panels.map(p => p.entries.map(x => x.cards.length).join('+')).join(', ') || 'none'})` });
  }
  return out;
}

// ---------------------------------------------------------------- hidden information

/** Names / card ids of cards hidden from `viewer` that the view doesn't show anywhere else (so the page must not either). */
let TAGSET: Set<string> | null = null;
/** words that are also tags / supertypes / domains (a card named "Shadow" vs the tag "Shadow Isles") */
const TAGS = () => TAGSET ??= new Set(Object.values(loadDb()).flatMap(c => [...c.tags, ...c.supertypes, ...c.domains, ...c.tags.flatMap(t => t.split(' '))]));
export function forbidden(g: GameState, v: PlayerView): { names: string[]; cardIds: string[]; objIds: string[] } {
  const db = loadDb();
  const masked = g.ex.cancelFor !== undefined && g.ex.cancelFor !== v.you && !!g.pending?.inStep && !!g.ex.unit;
  const ref = masked ? g.ex.unit!.base : g;
  const hid = hiddenIdsFor(ref, v.you);
  const visibleCards = new Set<string>();
  for (const o of Object.values(v.state.objects)) if (o.cardId !== 'hidden') visibleCards.add(o.cardId);
  const logText = v.state.log.map(e => e.text).join('\n');
  const visibleText = [...visibleCards].map(id => `${db[id]?.name ?? v.state.cards[id]?.name ?? ''}, ${db[id]?.subtitle ?? ''}\n${db[id]?.text ?? v.state.cards[id]?.text ?? ''}`).join('\n') + '\n' + logText + '\n' + JSON.stringify(v.pending ?? '') ;
  const names = new Set<string>(), cardIds = new Set<string>();
  for (const id of hid) {
    const c = ref.objects[id]?.cardId; if (!c) continue;
    const def = db[c] ?? ref.cards[c];
    if (visibleCards.has(c)) continue;
    cardIds.add(c);
    if (def && def.name.length >= 4 && !TAGS().has(def.name) && !visibleText.includes(def.name) && ![...visibleCards].some(vc => (db[vc] ?? v.state.cards[vc])?.name === def.name)) names.add(def.name);
  }
  return { names: [...names], cardIds: [...cardIds], objIds: [...hid] };
}

export function viewIdChecks(g: GameState, v: PlayerView): Finding[] {
  return checkViewIds(g, v.you, v).map(m => ({ kind: 'hidden:view-ids', msg: m }));
}

// ---------------------------------------------------------------- (b) intent = outcome

/**
 * `acts`: the actions the engine applied for this seat in response (consecutive, first one first). `before`/`after`:
 * the harness's engine states around them; `d`: the decision that was answered.
 */
export function intentChecks(it: Intent, d: Decision, acts: Action[], before: GameState, after: GameState): Finding[] {
  const out: Finding[] = [];
  const e = it.expect;
  const a = acts[0];
  const fail = (msg: string, soft = false) => out.push({ kind: `intent:${d.kind}:${e?.t ?? 'none'}`, msg, soft });
  if (!a) { if (e) fail(`UI showed progress but the engine got no action from this seat (expected ${JSON.stringify(e)})`); return out; }
  if (!e) return out;
  const nm = (id: string) => before.cards[before.objects[id]?.cardId ?? '']?.name ?? id;
  switch (e.t) {
    case 'play':
      if (a.type !== 'playCard' && a.type !== 'hide') { fail(`clicked to play ${nm(e.obj)} but the engine got ${a.type}`); break; }
      if (a.obj !== e.obj) { fail(`clicked ${nm(e.obj)} but the engine played ${nm(a.obj)}`); break; }
      if (e.hide && a.type !== 'hide' && !(a.type === 'playCard' && a.hidden)) fail(`chose Hide for ${nm(e.obj)} but the engine got ${JSON.stringify(a).slice(0, 100)}`);
      if (e.dest !== undefined) {
        const got = a.type === 'hide' ? a.battlefieldIndex : (a.destination ?? 'base');
        if (got !== e.dest) fail(`chose destination ${e.dest} for ${nm(e.obj)} but the engine got ${got}`);
      }
      if (e.mode !== undefined && a.type === 'playCard' && a.mode !== e.mode) fail(`chose mode ${e.mode} but the engine got ${a.mode}`);
      if (e.x !== undefined && a.type === 'playCard' && a.x !== e.x) fail(`chose X=${e.x} but the engine got ${a.x}`);
      break;
    case 'obj':
      if (!('obj' in a) || (a as { obj: string }).obj !== e.obj) { if (!(a.type === 'move' && a.units.includes(e.obj))) fail(`clicked ${nm(e.obj)} but the engine got ${JSON.stringify(a).slice(0, 100)}`); }
      break;
    case 'activate':
      if (a.type !== 'activate' || (e.obj && a.obj !== e.obj)) { fail(`clicked to activate ${nm(e.obj)} but the engine got ${JSON.stringify(a).slice(0, 100)}`); break; }
      if (e.index !== undefined && a.abilityIndex !== e.index) fail(`rune ${e.index === 950 ? 'exhaust' : 'recycle'} clicked but the engine got ability ${a.abilityIndex}`);
      break;
    case 'move': {
      if (a.type !== 'move') { fail(`moved ${e.units.map(nm).join(', ')} but the engine got ${a.type}`); break; }
      if (!sameSet(a.units, e.units)) fail(`selected units ${e.units.map(nm).join(', ')} but the engine moved ${a.units.map(nm).join(', ')}`);
      if (a.to !== e.to) fail(`chose destination ${e.to} but the engine moved to ${a.to}`);
      // outcome: right after the move, each unit is at the destination (unless it left the board meanwhile)
      for (const u of a.units) {
        const o = after.objects[u]; if (!o || (o.zone !== 'base' && o.zone !== 'battlefield')) continue;
        const at = o.zone === 'base' ? 'base' : o.battlefieldIndex;
        if (at !== a.to && acts.length === 1 && !after.ex.unit) fail(`moved ${nm(u)} to ${a.to} but it is at ${at}`, true);
      }
      break;
    }
    case 'pass': if (a.type !== 'pass') fail(`clicked Pass, the engine got ${a.type}`); break;
    case 'endTurn': if (a.type !== 'endTurn' && a.type !== 'pass') fail(`clicked End turn, the engine got ${a.type}`); break;
    case 'cancel': if (a.type !== 'cancel') fail(`clicked Cancel / Esc, the engine got ${a.type}`); break;
    case 'chooseLabel': {
      if (a.type !== 'choose') { fail(`clicked "${e.label}", the engine got ${a.type}`); break; }
      const o = d.options?.find(x => x.id === a.optionIds[0]);
      if (o && o.label !== e.label && !(e.label === 'OK' && (d.options?.length ?? 0) <= 1) && !(e.label === 'Yes' || e.label === 'No')) fail(`clicked "${e.label}", the engine got option "${o.label}"`);
      break;
    }
    case 'choose': {
      const chosen = acts.filter(x => x.type === 'choose').flatMap(x => (x as { optionIds: string[] }).optionIds);
      if (a.type !== 'choose') { fail(`chose ${JSON.stringify(e.ids)}, the engine got ${a.type}`); break; }
      if (e.shown && !e.resolutionOrder && !sameSet(e.shown, e.ids) && !e.ordered) fail(`selection shown on screen ${JSON.stringify(e.shown)} differs from the clicks ${JSON.stringify(e.ids)}`);
      if (e.resolutionOrder) {
        // ORDER-TRIGGERS: the player numbers the RESOLUTION order (1 happens first); the engine picks the chain order
        // (first pick goes on the chain first = resolves last), one pick per step
        const want = [...e.ids].reverse();
        const got = chosen.slice(0, want.length);
        const gotFull = got.length === want.length - 1 ? [...got, want[want.length - 1]] : got;   // the last one is implied
        if (gotFull.join() !== want.join()) fail(`ordered ${e.ids.join(' > ')} (1 first) but the engine received picks ${chosen.join(', ')} (expected ${want.join(', ')})`);
        // outcome: the new chain items, top first, are in the clicked order
        const srcOf = (id: string) => d.options?.find(o => o.id === id)?.objIds?.[0];
        const srcs = e.ids.map(srcOf);
        if (srcs.every(Boolean) && new Set(srcs).size === srcs.length) {
          const chainTop = [...after.chain].reverse().map(c => c.source).filter(x => srcs.includes(x));
          if (chainTop.length === srcs.length && chainTop.join() !== srcs.join()) fail(`chain after ordering resolves ${chainTop.map(nm).join(' > ')}, the player ordered ${srcs.map(x => nm(x!)).join(' > ')}`);
        }
        break;
      }
      if (e.ordered) {
        if (chosen.slice(0, e.ids.length).join() !== e.ids.join() && !(chosen.length === e.ids.length - 1 && chosen.join() === e.ids.slice(0, -1).join())) fail(`picked in order ${e.ids.join(', ')} but the engine received ${chosen.join(', ')}`);
        break;
      }
      if (!sameSet(a.optionIds, e.ids)) fail(`picked ${JSON.stringify(e.ids)} but the engine got ${JSON.stringify(a.optionIds)}`);
      // outcome checks
      const picked = (d.options ?? []).filter(o => a.optionIds.includes(o.id)).flatMap(o => o.objIds ?? []);
      if (d.kind === 'mulligan') for (const id of picked) if (after.objects[id]?.zone === 'hand' && after.players[d.player].mainDeck.length > 2) fail(`mulligan: recycled ${nm(id)} but it is still in hand`, true);
      if (d.kind === 'chooseTargets' && d.source) {
        // (only a first choice: Repeat / later target specs keep theirs elsewhere — item.choices['repeatTargets:n'])
        const item = after.chain.find(c => c.source === d.source && !c.pending);
        const had = before.chain.find(c => c.id === item?.id)?.targets.flat().length ?? 0;
        if (item && !had && item.targets.flat().length && picked.length && !picked.every(p => item.targets.flat().includes(p)) && !after.ex.unit) fail(`targeted ${picked.map(nm).join(', ')} but the chain item targets ${item.targets.flat().map(nm).join(', ')}`, true);
      }
      break;
    }
    case 'payAuto':
      if (a.type !== 'choose' || !/auto/i.test(a.optionIds[0] ?? '')) fail(`clicked Auto-pay, the engine got ${JSON.stringify(a).slice(0, 120)}`);
      break;
    case 'payManual': {
      if (a.type !== 'choose' || !/manual/i.test(a.optionIds[0] ?? '')) { fail(`clicked Pay with selected, the engine got ${JSON.stringify(a).slice(0, 120)}`); break; }
      const plan = (a.data ?? {}) as { exhaust?: string[]; recycle?: string[] };
      if (!sameSet(plan.recycle ?? [], e.recycle)) fail(`marked runes to recycle ${e.recycle.map(nm).join(', ') || 'none'} but the plan recycles ${(plan.recycle ?? []).map(nm).join(', ') || 'none'}`);
      if (!e.exhaust.every(r => (plan.exhaust ?? []).includes(r))) fail(`marked runes to exhaust ${e.exhaust.map(nm).join(', ')} but the plan exhausts ${(plan.exhaust ?? []).map(nm).join(', ')}`);
      // outcome: exhausted ones are exhausted (or gone), recycled ones left the rune pool
      for (const r of e.exhaust) { const o = after.objects[r]; if (o && o.zone === 'runePool' && !o.exhausted && !after.ex.unit) fail(`rune ${nm(r)} marked for Energy is still ready after paying`, true); }
      for (const r of e.recycle) { const o = after.objects[r]; if (o && o.zone === 'runePool' && after.players[d.player].runesInPlay.includes(r) && before.players[d.player].runesInPlay.includes(r) && !after.ex.unit) fail(`rune ${nm(r)} marked for recycling is still in play after paying`, true); }
      break;
    }
    case 'x': if (a.type !== 'choose' || Number(a.optionIds[0]) !== e.value) fail(`chose ${d.kind === 'chooseX' ? 'X' : 'number'} = ${e.value}, the engine got ${JSON.stringify(a).slice(0, 100)}`); break;
    case 'assign': {
      if (a.type !== 'assignDamage') { fail(`clicked Assign, the engine got ${a.type}`); break; }
      const want = Object.entries(e.assignment).filter(([, n]) => n > 0).sort().join();
      const got = Object.entries(a.assignment).filter(([, n]) => n > 0).sort().join();
      if (want !== got) fail(`steppers showed ${want} but the engine got ${got}`);
      break;
    }
  }
  return out;
}

/** Normalised failure signature: kind + message without ids / numbers / names in quotes. */
export function signatureOf(f: Finding): string {
  return f.kind + '|' + f.msg.replace(/^(mainAction|chainResponse|showdownAction): /, '').replace(/ (covered by) [\w.-]+/, ' $1 X').replace(/"[^"]*"/g, '"…"').replace(/\b[oh][0-9a-f]{1,16}\b/g, '#').replace(/\d+/g, 'N').replace(/\s+/g, ' ').slice(0, 160);
}
