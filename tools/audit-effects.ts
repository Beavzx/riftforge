// Engine audit: what each spell / ability of the training deck pool actually did when it resolved, over many games
// (docs/engine-audit-2026-12.md). A reading aid, not a test: for every "Resolving <card>: <ability>" line of the game log it
// collects the kinds of the engine events that follow until the resolution is over ("damage3 draw", "might+2", "playToken x2")
// and counts each distinct outcome per ability, so an effect that silently does nothing, or does something its text doesn't
// say, stands out. Abilities that were never put on the chain (no legal targets, declined, cost can't be paid) are counted too.
// Seats played by the rules bot answer a third of their in-step choices at random: the bot declines most "you may" choices.
//
//   node --import tsx tools/audit-effects.ts --games 2000 --seed 1 --out <dir> [--part 0/12] [--policy mix|bot|random]
//   node --import tsx tools/audit-effects.ts --merge <dir> [--card "Scuttle Crab"]
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGame, applyAction, getLegalActions, chooseAction } from '../src/engine/index.ts';
import type { Action, CardDef, CardId, DeckList, GameState, PlayerId } from '../src/engine/types.ts';
import { makeRng } from '../src/engine/rng.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? 'true' : v;
}

type Table = Record<string, Record<string, number>>;   // label -> outcome signature -> count
interface Report { games: number; steps: number; table: Table; skipped: Record<string, number>; plays: Record<string, number> }

function poolDecks(config: string): { name: string; deck: DeckList }[] {
  const txt = readFileSync(join(ROOT, config), 'utf8');
  const files = [...txt.matchAll(/^\s*-\s+(decks\/[\w-]+\.json)/gm)].map(m => m[1]);
  return files.map(f => {
    const { sideboard: _s, ...rest } = (JSON.parse(readFileSync(join(ROOT, f), 'utf8')) as { deck: DeckList & { sideboard?: unknown } }).deck;
    return { name: f.replace(/^decks\/|\.json$/g, ''), deck: rest as DeckList };
  });
}

function main(): void {
  if (arg('merge')) { merge(arg('merge')!, arg('card')); return; }
  const games = Number(arg('games', '200')), seed0 = Number(arg('seed', '1'));
  const [part, parts] = (arg('part', '0/1')!).split('/').map(Number);
  const policy = arg('policy', 'mix')!;
  const outDir = arg('out', join(ROOT, 'audit-out'))!;
  mkdirSync(outDir, { recursive: true });
  const db = JSON.parse(readFileSync(join(ROOT, 'data/cards.json'), 'utf8')) as Record<CardId, CardDef>;
  const pool = poolDecks(arg('config', 'config/train-epyc-3.yaml')!);
  const rep: Report = { games: 0, steps: 0, table: {}, skipped: {}, plays: {} };
  const bump = (label: string, sig: string) => { const t = (rep.table[label] ??= {}); t[sig] = (t[sig] ?? 0) + 1; };
  for (let i = part; i < games; i += parts) {
    const seed = seed0 + i;
    const r = makeRng(seed * 7919 + 11);
    const A = pool[Math.floor(r() * pool.length)], B = pool[Math.floor(r() * pool.length)];
    const pol: ('bot' | 'random')[] = policy === 'mix' ? [r() < 0.7 ? 'bot' : 'random', r() < 0.7 ? 'bot' : 'random'] : [policy as 'bot', policy as 'bot'];
    let g: GameState;
    try { g = createGame({ seed, cardDb: db, battlefieldSelection: 'random', firstPlayer: (r() < 0.5 ? 0 : 1) as PlayerId, enforceBanlist: false, players: [{ name: 'P0', deck: A.deck }, { name: 'P1', deck: B.deck }] }); } catch { continue; }
    rep.games++;
    let banned = new Set<string>();
    let logPos = g.log.length;
    // the ability being resolved, with the events seen since its "Resolving ..." log line
    let open: { label: string; ev: Record<string, number> } | null = null;
    const close = () => {
      if (!open) return;
      const sig = Object.entries(open.ev).sort((a, b) => a[0].localeCompare(b[0])).map(([k, n]) => (n > 1 ? `${k}x${n}` : k)).join(' ');
      bump(open.label, sig || '(no events)');
      open = null;
    };
    // events that belong to what follows a resolution (turn structure, combat), not to the resolving ability
    const STOP = new Set(['turnStart', 'awaken', 'beginningPhase', 'mainStart', 'endOfTurn', 'showdownStart', 'showdownEnd', 'combatStart', 'combatEnd', 'combatResult', 'playerAttack', 'playerDefend', 'attack', 'defend', 'unitsAttack', 'hold', 'conquer', 'score', 'gameOver', 'spellFinalized', 'activated', 'standardMove', 'hide']);
    const NOISE = new Set(['targeted', 'killed', 'leaveBoard', 'spellResolved', 'controlLost', 'contested', 'reveal', 'lookedAt', 'revealedFromDeck']);
    const evKey = (e: { type: string; [k: string]: unknown }): string | null => {
      if (NOISE.has(e.type)) return null;
      if (e.type === 'damage') return e.combat ? null : `damage${e.amount}`;
      if (e.type === 'mightChanged') return Number(e.to) > Number(e.from) ? `might+${Number(e.to) - Number(e.from)}` : `might${Number(e.to) - Number(e.from)}`;
      if (e.type === 'play') return e.token ? 'playToken' : `play${String(e.cardType ?? '')}`;
      if (e.type === 'enter') return e.token ? null : null;
      if (e.type === 'add') return `add(${e.energy}e${(e.power as unknown[] | undefined)?.length ?? 0}p)`;
      if (e.type === 'xpGained') return `xp${e.n}`;
      if (e.type === 'pointsGained') return `points${e.n}(${String(e.how)})`;
      if (e.type === 'move') return `move->${typeof e.to === 'number' ? 'bf' : 'base'}`;
      return e.type;
    };
    for (let steps = 0; g.winner === null && g.turn <= 40 && steps < 4000; steps++) {
      const d = g.pending; if (!d) break;
      const p = d.player;
      const legal = getLegalActions(g, p).filter(x => x.type !== 'cancel');
      if (!legal.length) break;
      const cand = legal.filter(x => !banned.has(JSON.stringify(x)));
      let a: Action | null = null;
      // the rules bot declines most "you may" choices and takes the minimum of "up to N": a third of its in-step answers are
      // drawn at random instead, so optional effects are exercised too
      if (pol[p] === 'bot' && !(d.inStep && r() < 0.35)) { try { a = chooseAction(g, p, { randomness: 0.35, seed }); } catch { a = null; } if (a && banned.has(JSON.stringify(a))) a = null; }
      if (!a) {
        const c2 = cand.length ? cand : legal;
        if (d.inStep) a = c2[Math.floor(r() * c2.length)];
        else { const nonEnd = c2.filter(x => x.type !== 'endTurn' && x.type !== 'pass'); a = nonEnd.length && r() < 0.7 ? nonEnd[Math.floor(r() * nonEnd.length)] : c2[Math.floor(r() * c2.length)]; }
      }
      let res;
      try { res = applyAction(g, a); } catch { const c2 = cand.length ? cand : legal; a = c2[Math.floor(r() * c2.length)]; try { res = applyAction(g, a); } catch { break; } }
      rep.steps++;
      if (res.events[0]?.type === 'rollback') { banned.add(JSON.stringify(a)); if (banned.size > 200) break; g = res.state; logPos = g.log.length; continue; }
      if (!res.state.pending?.inStep) banned = new Set();
      g = res.state;
      // new log lines of this step (an in-step continuation replays its unit: the log keeps the same prefix)
      let label: string | null = null, sawStop = false;
      for (const e of g.log.slice(logPos)) {
        const t = e.text;
        const m = /^Resolving (.*)$/.exec(t);
        if (m) { label = m[1]; continue; }
        const nd = /^(.*?): (no legal targets|nothing to do|declined|cost can't be paid|no mode can be chosen)/.exec(t);
        if (nd) bump(nd[1], `[not put on the chain: ${nd[2]}]`);
        const pm = /^P[01] plays (.+?)(?: from hiding)?(?: to .*)?$/.exec(t);
        if (pm) rep.plays[pm[1]] = (rep.plays[pm[1]] ?? 0) + 1;
      }
      logPos = g.log.length;
      if (label) { close(); open = { label, ev: {} }; }
      if (open) {
        for (const e of res.events) {
          if (STOP.has(e.type)) { sawStop = true; break; }
          const k = evKey(e as { type: string });
          if (k) open.ev[k] = (open.ev[k] ?? 0) + 1;
        }
        // the resolution is over once the game waits on a top-level decision (or what follows it has begun)
        if (sawStop || !g.pending?.inStep) close();
      }
    }
    close();
    if (rep.games % 20 === 0) writeFileSync(join(outDir, `fx-${part}.json`), JSON.stringify(rep));
  }
  writeFileSync(join(outDir, `fx-${part}.json`), JSON.stringify(rep));
  console.log(`part ${part}: ${rep.games} games, ${rep.steps} actions, ${Object.keys(rep.table).length} labels`);
}

function merge(dir: string, card?: string): void {
  const tot: Report = { games: 0, steps: 0, table: {}, skipped: {}, plays: {} };
  for (const f of readdirSync(dir).filter(x => /^fx-\d+\.json$/.test(x))) {
    const r = JSON.parse(readFileSync(join(dir, f), 'utf8')) as Report;
    tot.games += r.games; tot.steps += r.steps;
    for (const [k, n] of Object.entries(r.plays)) tot.plays[k] = (tot.plays[k] ?? 0) + n;
    for (const [label, sigs] of Object.entries(r.table)) { const t = (tot.table[label] ??= {}); for (const [s, n] of Object.entries(sigs)) t[s] = (t[s] ?? 0) + n; }
  }
  writeFileSync(join(dir, 'fx-report.json'), JSON.stringify(tot, null, 1));
  console.log(`${tot.games} games, ${tot.steps} actions, ${Object.keys(tot.table).length} labels`);
  for (const label of Object.keys(tot.table).sort()) {
    if (card && !label.startsWith(card)) continue;
    const sigs = Object.entries(tot.table[label]).sort((a, b) => b[1] - a[1]);
    const n = sigs.reduce((s, x) => s + x[1], 0);
    console.log(`\n${label}   [${n}]`);
    for (const [s, k] of sigs.slice(0, 12)) console.log(`   ${String(k).padStart(6)}  ${s}`);
    if (sigs.length > 12) console.log(`   ... ${sigs.length - 12} more`);
  }
}

main();
