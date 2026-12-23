// Engine audit: enumerate-versus-execute differential over games of the training deck pool (docs/engine-audit-2026-12.md).
//
//   node --import tsx tools/audit-rollbacks.ts --games 200 --seed 1 --out <dir> [--part 0/12] [--policy mix|bot|random]
//                                              [--sample 0.5] [--budget 80] [--config config/train-epyc-3.yaml]
//                                              [--seeds 6196,1674]   (exactly these games instead of --games / --seed)
//   node --import tsx tools/audit-rollbacks.ts --merge <dir>          (combine the parts written to <dir> into report.json + a table)
//   node --import tsx tools/audit-rollbacks.ts --games 3000 --sample 0 --trace <file> [--part i/k]
//        (no side walks; one line per game with a hash of every action and its events: run it on two engine versions with the
//         same seeds and count the games whose hash differs = games whose course the change altered)
//
// Plays games between two decks of the pool (uniform pairs, random battlefields, as self-play does) with the rules bot
// and/or a random policy. At every top-level decision, each listed playCard / activate / hide action is tried on the side:
// its in-step decision tree (targets, modes, "you may", ...) is walked depth-first, within a node budget, until the play
// finalizes or the engine rolls it back. Counted per card:
//   immediate   the listed action rolls back at once (CLAUDE.md "Rollbacks": enumeration and payment disagree)
//   impossible  the whole tree was walked and every path ends in a rollback (no way to complete the listed action)
//   deadEnd     some paths roll back although others complete (an offered choice that makes the play unpayable)
//   cost        predicted play cost (testkit playCostOf for the listed destination) against what was paid, with the
//               "you may" / mode answers on the path: discounts lost at payment show up as paid > predicted with no answers
// plus how often each card was played and listed, for a per-game rate. Read-only on the game: the side walks never change it.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createGame, applyAction, getLegalActions, chooseAction, playCostOf } from '../src/engine/index.ts';
import type { Action, CardDef, CardId, DeckList, GameEvent, GameState, PlayerId } from '../src/engine/types.ts';
import { makeRng } from '../src/engine/rng.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? 'true' : v;
}

interface Finding { n: number; games: number; lastGame: number; example?: string }
interface Report {
  games: number; ended: number; steps: number; turns: number; topStates: number; explored: number; nodes: number; unknown: number; errors: Record<string, number>;
  played: Record<string, number>;          // card name -> finalized plays in the real games
  listed: Record<string, number>;          // card name -> top-level states where it was listed as playable (sampled states)
  deckGames: Record<string, number>;
  immediate: Record<string, Finding>;      // "<card>|<type>|<reason>"
  impossible: Record<string, Finding>;
  deadEnd: Record<string, Finding>;        // "<card>|<type>|<decision kind>|<prompt>|<reason>"
  cost: Record<string, number>;            // "<card>|<via>|pred e/p|paid e/p|<answers>"
  realRollbacks: Record<string, number>;   // rollbacks of the action the policy actually took
  ms: number;
}
const newReport = (): Report => ({ games: 0, ended: 0, steps: 0, turns: 0, topStates: 0, explored: 0, nodes: 0, unknown: 0, errors: {}, played: {}, listed: {}, deckGames: {}, immediate: {}, impossible: {}, deadEnd: {}, cost: {}, realRollbacks: {}, ms: 0 });

const norm = (s: string) => s.replace(/\bo\d+\b/g, 'oN').replace(/\d+/g, 'N').replace(/\s+/g, ' ').slice(0, 90);
const nameOf = (g: GameState, id: string | undefined): string => { const o = id ? g.objects[id] : undefined; const c = o ? g.cards[o.cardId] : undefined; return c ? (c.subtitle ? `${c.name}, ${c.subtitle}` : c.name) : '?'; };

function finalized(a: Action, ev: GameEvent[]): GameEvent | null {
  for (const e of ev) {
    if (a.type === 'playCard' && (e.type === 'spellFinalized' || e.type === 'play') && e.obj === a.obj) return e;
    if (a.type === 'activate' && e.type === 'activated' && e.obj === a.obj) return e;
    if (a.type === 'hide' && e.type === 'hide' && e.obj === a.obj) return e;
  }
  return null;
}

interface Walk { status: 'immediate' | 'impossible' | 'ok' | 'unknown'; reason?: string; nodes: number; deadEnds: { kind: string; prompt: string; reason: string }[]; costs: { paid: string; answers: string }[] }

/** Walk the in-step tree of a listed top-level action. */
function walk(g0: GameState, a: Action, budget: number): Walk {
  const out: Walk = { status: 'unknown', nodes: 0, deadEnds: [], costs: [] };
  let completions = 0, exhausted = false;
  const first = applyAction(g0, a);
  out.nodes++;
  if (first.events[0]?.type === 'rollback') return { ...out, status: 'immediate', reason: String(first.events[0].reason) };
  const rec = (g: GameState, ev: GameEvent[], answers: string[]): void => {
    const fin = finalized(a, ev);
    if (fin || !g.pending?.inStep || g.winner !== null) {
      completions++;
      const paid = fin?.paid as { energy?: number; power?: number } | undefined;
      if (paid && out.costs.length < 12) out.costs.push({ paid: `${paid.energy ?? 0}/${paid.power ?? 0}`, answers: answers.join(';') });
      return;
    }
    const d = g.pending;
    const legal = getLegalActions(g, d.player).filter(x => x.type !== 'cancel');
    for (const x of legal) {
      if (out.nodes >= budget) { exhausted = true; return; }
      out.nodes++;
      let r;
      try { r = applyAction(g, x); } catch (e) { out.deadEnds.push({ kind: d.kind, prompt: norm(d.prompt), reason: `THROW ${norm(String((e as Error).message))}` }); continue; }
      if (r.events[0]?.type === 'rollback') { out.deadEnds.push({ kind: d.kind, prompt: norm(d.prompt), reason: norm(String(r.events[0].reason)) }); continue; }
      const label = x.type === 'choose' && (d.kind === 'optional' || d.kind === 'chooseMode' || d.kind === 'chooseNumber' || d.kind === 'chooseDestination') ? [`${norm(d.prompt).slice(0, 50)}=${x.optionIds.join('+')}`] : [];
      rec(r.state, r.events, [...answers, ...label]);
      // one completion is enough to know the action is possible; keep sampling a little for dead ends and cost variants
      if (completions >= 6) return;
    }
  };
  rec(first.state, first.events, []);
  out.status = completions > 0 ? 'ok' : exhausted ? 'unknown' : 'impossible';
  if (out.status === 'impossible') out.reason = [...new Set(out.deadEnds.map(d => d.reason))].slice(0, 3).join(' / ');
  return out;
}

function poolDecks(config: string): { name: string; deck: DeckList }[] {
  const txt = readFileSync(join(ROOT, config), 'utf8');
  const files = [...txt.matchAll(/^\s*-\s+(decks\/[\w-]+\.json)/gm)].map(m => m[1]);
  return files.map(f => ({ name: f.replace(/^decks\/|\.json$/g, ''), deck: (JSON.parse(readFileSync(join(ROOT, f), 'utf8')) as { deck: DeckList & { sideboard?: unknown } }).deck }))
    .map(d => { const { sideboard: _s, ...rest } = d.deck as DeckList & { sideboard?: unknown }; return { name: d.name, deck: rest as DeckList }; });
}

function bump(m: Record<string, number>, k: string, n = 1): void { m[k] = (m[k] ?? 0) + n; }
function hit(m: Record<string, Finding>, k: string, game: number, example: () => string): void {
  const f = (m[k] ??= { n: 0, games: 0, lastGame: -1 });
  f.n++;
  if (f.lastGame !== game) { f.games++; f.lastGame = game; }
  if (!f.example) f.example = example();
}

function main(): void {
  if (arg('merge')) { merge(arg('merge')!); return; }
  const games = Number(arg('games', '100'));
  const seed0 = Number(arg('seed', '1'));
  const [part, parts] = (arg('part', '0/1')!).split('/').map(Number);
  const sample = Number(arg('sample', '0.5'));
  const budget = Number(arg('budget', '80'));
  const policy = arg('policy', 'mix')!;
  const outDir = arg('out', join(ROOT, 'audit-out'))!;
  const maxTurns = Number(arg('max-turns', '40'));
  const traceFile = arg('trace');
  const traces: string[] = [];
  mkdirSync(join(outDir, 'states'), { recursive: true });
  const db = JSON.parse(readFileSync(join(ROOT, 'data/cards.json'), 'utf8')) as Record<CardId, CardDef>;
  const pool = poolDecks(arg('config', 'config/train-epyc-3.yaml')!);
  const rep = newReport();
  const t0 = Date.now();
  const dumped = new Set<string>();
  const dump = (kind: string, key: string, g: GameState, a: Action, meta: object): string => {
    const h = createHash('sha1').update(`${kind}|${key}`).digest('hex').slice(0, 10);
    const n = [...dumped].filter(x => x.startsWith(h)).length;
    const file = join(outDir, 'states', `${kind}-${h}-${part}-${n}.json`);
    if (n < 2) { dumped.add(`${h}:${n}`); writeFileSync(file, JSON.stringify({ kind, key, action: a, meta, state: { ...g, cards: undefined } })); }
    return file;
  };
  // --seeds a,b,c: play exactly these games (a game is fully determined by its seed) instead of seed .. seed + games - 1
  const seedList = arg('seeds') ? arg('seeds')!.split(',').map(Number) : null;
  const total = seedList ? seedList.length : games;
  for (let i = part; i < total; i += parts) {
    const seed = seedList ? seedList[i] : seed0 + i;
    const r = makeRng(seed * 7919 + 11);
    const A = pool[Math.floor(r() * pool.length)], B = pool[Math.floor(r() * pool.length)];
    const pol: ('bot' | 'random')[] = policy === 'mix' ? [r() < 0.7 ? 'bot' : 'random', r() < 0.7 ? 'bot' : 'random'] : [policy as 'bot', policy as 'bot'];
    let g: GameState;
    try {
      g = createGame({ seed, cardDb: db, battlefieldSelection: 'random', firstPlayer: (r() < 0.5 ? 0 : 1) as PlayerId, enforceBanlist: false,
        players: [{ name: A.name, deck: A.deck }, { name: B.name, deck: B.deck }] });
    } catch (e) { bump(rep.errors, `create: ${norm(String((e as Error).message))}`); continue; }
    rep.games++; bump(rep.deckGames, A.name); bump(rep.deckGames, B.name);
    let banned = new Set<string>();
    let steps = 0;
    const th = traceFile ? createHash('sha1') : null;
    const meta = (step: number) => ({ seed, decks: [A.name, B.name], policies: pol, step, turn: g.turn });
    try {
      while (g.winner === null && g.turn <= maxTurns && steps < 4000) {
        const d = g.pending;
        if (!d) { bump(rep.errors, 'no pending decision'); break; }
        const p = d.player;
        const legal = getLegalActions(g, p).filter(x => x.type !== 'cancel');
        if (!legal.length) { bump(rep.errors, `no legal actions for ${d.kind}`); break; }
        if (!d.inStep && r() < sample) {
          rep.topStates++;
          const seenCards = new Set<string>();
          for (const a of legal) {
            if (a.type !== 'playCard' && a.type !== 'activate' && a.type !== 'hide') continue;
            const card = nameOf(g, a.obj);
            if (a.type === 'playCard' && !seenCards.has(card)) { seenCards.add(card); bump(rep.listed, card); }
            // bare rune abilities are the same for every rune: one of each per state is enough
            if (a.type === 'activate' && (a.abilityIndex === 950 || a.abilityIndex === 951)) { const k = `rune${a.abilityIndex}`; if (seenCards.has(k)) continue; seenCards.add(k); }
            let w: Walk;
            try { w = walk(g, a, budget); } catch (e) { bump(rep.errors, `walk threw: ${card}: ${norm(String((e as Error).message))}`); dump('throw', `${card}|${norm(String((e as Error).message))}`, g, a, meta(steps)); continue; }
            rep.explored++; rep.nodes += w.nodes;
            const tag = `${card}|${a.type}${a.type === 'activate' ? '#' + a.abilityIndex : ''}`;
            if (w.status === 'immediate') hit(rep.immediate, `${tag}|${norm(w.reason ?? '')}`, i, () => dump('immediate', `${tag}|${norm(w.reason ?? '')}`, g, a, meta(steps)));
            else if (w.status === 'impossible') hit(rep.impossible, `${tag}|${w.reason}`, i, () => dump('impossible', `${tag}|${w.reason}`, g, a, meta(steps)));
            else if (w.status === 'unknown') rep.unknown++;
            if (w.status === 'ok') for (const de of w.deadEnds) { const k = `${tag}|${de.kind}|${de.prompt}|${de.reason}`; hit(rep.deadEnd, k, i, () => dump('deadend', k, g, a, meta(steps))); }
            if (a.type === 'playCard' && w.costs.length) {
              let pred = '?';
              try { const c = playCostOf(g, p, a.obj, { dest: a.destination }); if (c) pred = `${c.energy}/${c.power.length}`; } catch { /* keep ? */ }
              const zone = g.objects[a.obj]?.zone ?? '?';
              for (const c of w.costs) bump(rep.cost, `${card}|${zone}|pred ${pred}|paid ${c.paid}|${c.answers}`);
            }
          }
        }
        // the real move
        let a: Action | null = null;
        const open = legal.filter(x => !banned.has(JSON.stringify(x)));
        const cand = open.length ? open : legal;
        if (pol[p] === 'bot') { try { a = chooseAction(g, p, { randomness: 0.35, seed }); } catch { a = null; } if (a && (banned.has(JSON.stringify(a)) || a.type === 'cancel')) a = null; }
        if (!a) {
          if (d.inStep) a = cand[Math.floor(r() * cand.length)];
          else { const nonEnd = cand.filter(x => x.type !== 'endTurn' && x.type !== 'pass'); a = nonEnd.length && r() < 0.7 ? nonEnd[Math.floor(r() * nonEnd.length)] : cand[Math.floor(r() * cand.length)]; }
        }
        let res;
        try { res = applyAction(g, a); } catch (e) {
          // a bot answer the engine refuses: fall back to a listed one
          const alt = cand[Math.floor(r() * cand.length)];
          try { res = applyAction(g, alt); a = alt; } catch (e2) { bump(rep.errors, `apply threw: ${norm(String((e2 as Error).message))}`); dump('throw', `apply|${norm(String((e2 as Error).message))}`, g, alt, meta(steps)); void e; break; }
        }
        steps++;
        th?.update(JSON.stringify(a)).update(JSON.stringify(res.events));
        if (res.events[0]?.type === 'rollback') {
          banned.add(JSON.stringify(a));
          bump(rep.realRollbacks, `${'obj' in a ? nameOf(g, a.obj) : a.type}|${a.type}|${norm(String(res.events[0].reason))}`);
          if (banned.size > 200) break;
        } else {
          if (!res.state.pending?.inStep) banned = new Set();
          for (const e of res.events) if ((e.type === 'play' && !e.token) || e.type === 'spellFinalized') bump(rep.played, nameOf(res.state, e.obj as string));
        }
        g = res.state;
      }
    } catch (e) { bump(rep.errors, `loop threw: ${norm(String((e as Error).stack ?? e))}`); }
    rep.steps += steps; rep.turns += g.turn; if (g.winner !== null) rep.ended++;
    if (th) traces.push(JSON.stringify({ i, seed, decks: [A.name, B.name], policies: pol, hash: th.digest('hex').slice(0, 16), steps, turn: g.turn, winner: g.winner }));
    if (rep.games % 5 === 0) { rep.ms = Date.now() - t0; writeFileSync(join(outDir, `part-${part}.json`), JSON.stringify(rep)); }
  }
  rep.ms = Date.now() - t0;
  writeFileSync(join(outDir, `part-${part}.json`), JSON.stringify(rep));
  if (traceFile) writeFileSync(traceFile, traces.join('\n') + '\n');
  console.log(`part ${part}: ${rep.games} games, ${rep.topStates} states, ${rep.explored} actions walked (${rep.nodes} nodes) in ${(rep.ms / 1000).toFixed(0)}s; immediate ${Object.keys(rep.immediate).length}, impossible ${Object.keys(rep.impossible).length}, dead ends ${Object.keys(rep.deadEnd).length}`);
}

function merge(dir: string): void {
  const tot = newReport();
  const addF = (into: Record<string, Finding>, from: Record<string, Finding>) => { for (const [k, f] of Object.entries(from)) { const t = (into[k] ??= { n: 0, games: 0, lastGame: -1 }); t.n += f.n; t.games += f.games; t.example ??= f.example; } };
  const addN = (into: Record<string, number>, from: Record<string, number>) => { for (const [k, n] of Object.entries(from)) into[k] = (into[k] ?? 0) + n; };
  for (const f of readdirSync(dir).filter(x => /^part-\d+\.json$/.test(x))) {
    const r = JSON.parse(readFileSync(join(dir, f), 'utf8')) as Report;
    for (const k of ['games', 'ended', 'steps', 'turns', 'topStates', 'explored', 'nodes', 'unknown', 'ms'] as const) tot[k] += r[k];
    addN(tot.errors, r.errors); addN(tot.played, r.played); addN(tot.listed, r.listed); addN(tot.deckGames, r.deckGames); addN(tot.cost, r.cost); addN(tot.realRollbacks, r.realRollbacks);
    addF(tot.immediate, r.immediate); addF(tot.impossible, r.impossible); addF(tot.deadEnd, r.deadEnd);
  }
  writeFileSync(join(dir, 'report.json'), JSON.stringify(tot, null, 1));
  const top = (m: Record<string, Finding>) => Object.entries(m).sort((a, b) => b[1].games - a[1].games);
  console.log(`${tot.games} games (${tot.ended} ended), ${tot.steps} actions, ${tot.topStates} top-level states sampled, ${tot.explored} listed actions walked, ${tot.nodes} nodes, ${tot.unknown} over budget, ${(tot.ms / 60000).toFixed(1)} process-minutes`);
  console.log('errors:', JSON.stringify(tot.errors));
  for (const [title, m] of [['IMMEDIATE (listed, rolls back at once)', tot.immediate], ['IMPOSSIBLE (listed, every path rolls back)', tot.impossible], ['DEAD ENDS (an offered choice rolls the play back)', tot.deadEnd]] as const) {
    console.log(`\n== ${title}`);
    for (const [k, f] of top(m)) console.log(`${String(f.games).padStart(5)} games ${String(f.n).padStart(6)}x  ${k}${existsSync(f.example ?? '') ? '' : ''}`);
  }
  console.log('\n== real-game rollbacks (the policy picked a listed action that rolled back)');
  for (const [k, n] of Object.entries(tot.realRollbacks).sort((a, b) => b[1] - a[1])) console.log(`${String(n).padStart(6)}x  ${k}`);
}

main();
