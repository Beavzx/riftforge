// FIX: hunt "no legal options for <decision> (all rolled back)" in self-play-like games (factored env, random picks).
//   node --import tsx tools/hunt-rollback.ts <fromSeed> <toSeed> <outDir> [deckA deckB ...]
// For each failure writes <outDir>/fail-<seed>.json: the state (engine JSON) just before the decision, the pending
// decision, every option's engine action and the rollback reason the engine logged for it.
import { mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createGame, applyAction } from '../src/engine/index.ts';
import type { GameState } from '../src/engine/types.ts';
import { makeRng } from '../src/engine/rng.ts';
import { FactoredEnv, type FState } from '../src/ai/selfplay/factored-env.ts';
import { RollbackError } from '../src/ai/selfplay/env.ts';
import { loadDeckFile } from '../src/ai/selfplay/decks.ts';
import { cardDb } from './sim-lib.ts';
import { ROOT } from './fuzz-lib.ts';
import { SearchAgent } from '../src/ai/selfplay/game.ts';
import { UniformEvaluator } from '../src/ai/selfplay/evaluator.ts';
import { DEFAULT_SEARCH, DEFAULT_CAPS } from '../src/ai/selfplay/config.ts';
// HUNT_SEARCH=1: pick with the self-play search (uniform evaluator, 8 sims) instead of uniformly at random

const [from, to, out] = [Number(process.argv[2]), Number(process.argv[3]), process.argv[4]];
const names = process.argv.slice(5).length ? process.argv.slice(5) : ['home-rek-sai', 'home-vex', 'home-mordekaiser'];
const decks = names.map(n => loadDeckFile(join(ROOT, 'decks', `${n}.json`)));
mkdirSync(out, { recursive: true });
const env = new FactoredEnv();
let fails = 0;
for (let seed = from; seed < to; seed++) {
  const r = makeRng(seed * 7 + 3);
  const a = decks[0], b = decks[1 + (seed % (decks.length - 1))];
  const pair = seed % 2 ? [a, b] : [b, a];
  let g: GameState = createGame({ seed, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: (seed >> 1) % 2 as 0 | 1, enforceBanlist: false,
    players: [{ name: pair[0].name, deck: pair[0].deck }, { name: pair[1].name, deck: pair[1].deck }] });
  let s: FState = env.root(g);
  const agent = process.env.HUNT_SEARCH ? new SearchAgent('nn', env, new UniformEvaluator(0, 0.3), { ...DEFAULT_SEARCH, fullSims: 8, fastSims: 8, fullProb: 1, maxConsidered: 8 }, DEFAULT_CAPS, { record: false, noise: true, rng: r }) : null;
  let moves = 0, lastTurn = -1, mainThisTurn = 0;
  for (let steps = 0; steps < 3000; steps++) {
    const gg = env.game(s);
    if (gg.winner !== null || gg.turn > 40) break;
    const actor = env.actor(s);
    if (actor === null) break;
    if (gg.turn !== lastTurn) { lastTurn = gg.turn; mainThisTurn = 0; }
    if (gg.pending?.kind === 'mainAction' && !gg.pending.inStep) mainThisTurn++;
    let ch = env.choices(s, actor, { forceEndTurn: mainThisTurn > DEFAULT_CAPS.maxMainPerTurn });
    const tried: { key: string; reason: string }[] = [];
    const before = s;
    let next: FState | null = null;
    while (ch.n > 0) {
      const i = agent && ch.n > 1 ? (await agent.choose(env, s, actor, ch, moves++)) as number : Math.floor(r() * ch.n);
      try { next = env.step(s, i, ch); break; }
      catch (e) {
        if (!(e instanceof RollbackError)) throw e;
        // the engine's reason for undoing it: re-apply the full action directly to read the rollback event
        let reason = '?';
        const act = (ch as { actions?: unknown[] }).actions?.[i];
        if (act) { try { const rr = applyAction(before.g, act as never); reason = String((rr.events[0] as { reason?: unknown })?.reason ?? '?'); } catch (x) { reason = 'throws: ' + (x as Error).message; } }
        tried.push({ key: ch.keys[i].slice(0, 300), reason });
        ch = env.restrict(ch, [...Array(ch.n).keys()].filter(k => k !== i)) as typeof ch;
      }
    }
    if (!next) {
      fails++;
      const pd = gg.pending!;
      writeFileSync(join(out, `fail-${seed}.json`), JSON.stringify({ seed, decks: pair.map(d => d.name), turn: gg.turn, pending: pd, path: before.path, tried, state: before.g }, null, 1));
      console.log(`seed ${seed}: all rolled back at ${pd.kind} (turn ${gg.turn}, path ${before.path.length}); ${tried.length} options; reasons: ${[...new Set(tried.map(t => t.reason))].join(' | ').slice(0, 200)}`);
      break;
    }
    s = next;
  }
}
console.log(`done ${from}..${to}: ${fails} failures; files: ${readdirSync(out).length}`);
