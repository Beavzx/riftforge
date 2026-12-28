// Census of joint non-resource costs (rules-decisions #83; src/engine/payment.ts payExtras): how often a payment has two
// or more non-resource costs, and how often their order changes the outcome (the payer is then asked which to pay first).
//
//   node --import tsx tools/cost-order-census.ts --games 2000 --seed 1 [--part 0/8] [--policy mix|bot|random]
//                                                [--config config/train-epyc-3.yaml] [--songstress] [--out file.json]
//   node --import tsx tools/cost-order-census.ts --merge a.json,b.json,...
//
// Plays games between two decks of the training pool (uniform pairs, random battlefields, the rules bot and / or a random
// policy, as tools/audit-rollbacks.ts does) and listens on payment.ts costOrderProbe. Counted per set of cost labels:
//   payments  comparisons made (one per state and payment; replays of the same play are not counted again)
//   asked     of those, the ones where the order changes the outcome (a 'chooseOrder' question)
//   cut       comparisons that ran into the budget (the answer is then "ask" when anything unseen turns up)
//   trials    payments tried on copies, in all
// --songstress: both legends are Starry-Eyed Songstress ("exhaust me and three friendly units: your spell costs [2]
// less", the only play rule with a non-resource cost) and every deck gets three copies of each spell with a
// non-resource additional cost, in place of its first cards: the set-up in which joint costs do come up.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGame, applyAction, getLegalActions, chooseAction } from '../src/engine/index.ts';
import { costOrderProbe } from '../src/engine/payment.ts';
import type { Action, CardDef, CardId, DeckList, GameState, PlayerId } from '../src/engine/types.ts';
import { makeRng } from '../src/engine/rng.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? 'true' : v;
}

const SONGSTRESS = 'rad-151-167';
/** spells with a non-resource additional cost (exhaust a unit, return a unit, kill a Mighty unit, discard, spend a buff) */
const COST_SPELLS = ['ogn-048-298', 'rad-028-167', 'rad-029-167', 'rad-051-167', 'unl-173-219', 'ven-008-166', 'ogn-146-298', 'ogn-207-298'];

interface Row { payments: number; asked: number; cut: number; trials: number; sources: Record<string, number> }
interface Report { games: number; ended: number; steps: number; plays: number; orderQuestions: number; errors: Record<string, number>; rows: Record<string, Row>; ms: number }

function poolDecks(config: string): { name: string; deck: DeckList }[] {
  const txt = readFileSync(join(ROOT, config), 'utf8');
  const files = [...new Set([...txt.matchAll(/^\s*-\s+(decks\/[\w-]+\.json)/gm)].map(m => m[1]))];
  return files.map(f => {
    const { sideboard: _s, ...deck } = (JSON.parse(readFileSync(join(ROOT, f), 'utf8')) as { deck: DeckList & { sideboard?: unknown } }).deck;
    void _s;
    return { name: f.replace(/^decks\/|\.json$/g, ''), deck: deck as DeckList };
  });
}

function merge(files: string[]): Report {
  const out: Report = { games: 0, ended: 0, steps: 0, plays: 0, orderQuestions: 0, errors: {}, rows: {}, ms: 0 };
  for (const f of files) {
    const r = JSON.parse(readFileSync(f, 'utf8')) as Report;
    out.games += r.games; out.ended += r.ended; out.steps += r.steps; out.plays += r.plays; out.orderQuestions += r.orderQuestions; out.ms += r.ms;
    for (const [k, v] of Object.entries(r.errors)) out.errors[k] = (out.errors[k] ?? 0) + v;
    for (const [k, v] of Object.entries(r.rows)) {
      const row = (out.rows[k] ??= { payments: 0, asked: 0, cut: 0, trials: 0, sources: {} });
      row.payments += v.payments; row.asked += v.asked; row.cut += v.cut; row.trials += v.trials;
      for (const [s, n] of Object.entries(v.sources)) row.sources[s] = (row.sources[s] ?? 0) + n;
    }
  }
  return out;
}

function show(r: Report): void {
  const rows = Object.entries(r.rows).sort((a, b) => b[1].payments - a[1].payments);
  const tot = rows.reduce((s, [, v]) => ({ p: s.p + v.payments, a: s.a + v.asked }), { p: 0, a: 0 });
  console.log(`games ${r.games} (ended ${r.ended}), steps ${r.steps}, plays and activations ${r.plays}`);
  console.log(`payments with two or more non-resource costs: ${tot.p} (${(1000 * tot.p / Math.max(1, r.plays)).toFixed(2)} per 1,000 plays), order changes the outcome in ${tot.a}; 'chooseOrder' cost questions answered in the games: ${r.orderQuestions}`);
  for (const [k, v] of rows) console.log(`  ${k}: payments ${v.payments}, asked ${v.asked}, cut ${v.cut}, trials ${v.trials}; ${Object.entries(v.sources).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([s, n]) => `${s} ${n}`).join(', ')}`);
  if (Object.keys(r.errors).length) console.log('errors', r.errors);
}

function main(): void {
  if (arg('merge')) { const r = merge(arg('merge')!.split(',')); if (arg('out')) writeFileSync(arg('out')!, JSON.stringify(r, null, 1)); show(r); return; }
  const games = Number(arg('games', '200'));
  const seed0 = Number(arg('seed', '1'));
  const [part, parts] = (arg('part', '0/1')!).split('/').map(Number);
  const policy = arg('policy', 'mix')!;
  const maxTurns = Number(arg('max-turns', '40'));
  const songstress = !!arg('songstress');
  const db = JSON.parse(readFileSync(join(ROOT, 'data/cards.json'), 'utf8')) as Record<CardId, CardDef>;
  let pool = poolDecks(arg('config', 'config/train-epyc-3.yaml')!);
  if (songstress) pool = pool.map(d => ({ name: d.name, deck: { ...d.deck, legend: SONGSTRESS, main: [...COST_SPELLS.flatMap(c => [c, c, c]), ...d.deck.main.slice(COST_SPELLS.length * 3)] } }));
  const rep: Report = { games: 0, ended: 0, steps: 0, plays: 0, orderQuestions: 0, errors: {}, rows: {}, ms: 0 };
  const bump = (m: Record<string, number>, k: string) => { m[k] = (m[k] ?? 0) + 1; };
  const nameOf = (g: GameState, id: string): string => { const c = g.cards[g.objects[id]?.cardId ?? '']; return c ? c.name : '?'; };
  costOrderProbe.fn = info => {
    if (!info.fresh) return;
    const row = (rep.rows[info.costs.join(' + ')] ??= { payments: 0, asked: 0, cut: 0, trials: 0, sources: {} });
    row.payments++; row.trials += info.trials;
    if (info.options.length > 1) row.asked++;
    if (!info.whole) row.cut++;
    bump(row.sources, nameOf(info.g, info.source));
  };
  const t0 = Date.now();
  for (let i = part; i < games; i += parts) {
    const seed = seed0 + i;
    const r = makeRng(seed * 7919 + 11);
    const A = pool[Math.floor(r() * pool.length)], B = pool[Math.floor(r() * pool.length)];
    const pol: ('bot' | 'random')[] = policy === 'mix' ? [r() < 0.7 ? 'bot' : 'random', r() < 0.7 ? 'bot' : 'random'] : [policy as 'bot', policy as 'bot'];
    let g: GameState;
    try {
      g = createGame({ seed, cardDb: db, battlefieldSelection: 'random', firstPlayer: (r() < 0.5 ? 0 : 1) as PlayerId, enforceBanlist: false, ...(songstress ? { validateDecks: false } : {}),
        players: [{ name: A.name, deck: A.deck }, { name: B.name, deck: B.deck }] });
    } catch (e) { bump(rep.errors, `create: ${String((e as Error).message).slice(0, 80)}`); continue; }
    rep.games++;
    let banned = new Set<string>();
    let steps = 0;
    try {
      while (g.winner === null && g.turn <= maxTurns && steps < 4000) {
        const d = g.pending;
        if (!d) { bump(rep.errors, 'no pending decision'); break; }
        const p = d.player;
        const legal = getLegalActions(g, p).filter(x => x.type !== 'cancel');
        if (!legal.length) { bump(rep.errors, `no legal actions for ${d.kind}`); break; }
        const costQuestion = d.kind === 'chooseOrder' && d.prompt === 'Choose which cost to pay first';
        let a: Action | null = null;
        const open = legal.filter(x => !banned.has(JSON.stringify(x)));
        const cand = open.length ? open : legal;
        if (pol[p] === 'bot') { try { a = chooseAction(g, p, { randomness: 0.35, seed }); } catch { a = null; } if (a && (banned.has(JSON.stringify(a)) || a.type === 'cancel')) a = null; }
        if (!a) {
          if (d.inStep) a = cand[Math.floor(r() * cand.length)];
          else { const nonEnd = cand.filter(x => x.type !== 'endTurn' && x.type !== 'pass'); a = nonEnd.length && r() < 0.7 ? nonEnd[Math.floor(r() * nonEnd.length)] : cand[Math.floor(r() * cand.length)]; }
        }
        let res;
        try { res = applyAction(g, a); } catch {
          const alt = cand[Math.floor(r() * cand.length)];
          try { res = applyAction(g, alt); a = alt; } catch (e2) { bump(rep.errors, `apply threw: ${String((e2 as Error).message).slice(0, 80)}`); break; }
        }
        steps++;
        if (res.events[0]?.type === 'rollback') {
          banned.add(JSON.stringify(a));
          if (costQuestion) bump(rep.errors, 'a cost order that was offered undid the play');
          if (banned.size > 200) break;
        } else {
          if (costQuestion) rep.orderQuestions++;
          if (!res.state.pending?.inStep) banned = new Set();
          for (const e of res.events) if ((e.type === 'play' && !e.token) || e.type === 'spellFinalized' || e.type === 'activated') rep.plays++;
        }
        g = res.state;
      }
    } catch (e) { bump(rep.errors, `game threw: ${String((e as Error).message).slice(0, 80)}`); }
    if (g.winner !== null) rep.ended++;
    rep.steps += steps;
  }
  rep.ms = Date.now() - t0;
  if (arg('out')) writeFileSync(arg('out')!, JSON.stringify(rep, null, 1));
  show(rep);
}

main();
