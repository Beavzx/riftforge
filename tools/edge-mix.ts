// SEARCH: how often does the tree below the root mix cards or decisions? (search.edgeKeys, src/ai/selfplay/edge-keys.ts)
// Positions come from rules-bot games on the training decks (decks/home-*.json); each is searched once per edge-key
// mode with the same seed, the training env (factored, hideRuneActions) and no noise, with a SearchProbe attached.
// Prints, per mode: the share of simulations that pass through an edge first taken with another card, a node
// expanded as another decision, or an edge with no network prior (any of them = "mixed"), the mean path length,
// evaluations and time per simulation, and how often the two modes pick the same move.
//
//   nice -n 19 node --import tsx tools/edge-mix.ts [--sims 96] [--positions 60] [--games 6] [--eval hash|uniform] [--modes object,card,card-nofill]
import { applyAction, chooseAction, createGame } from '../src/engine/index.ts';
import type { GameState } from '../src/engine/types.ts';
import { makeRng } from '../src/engine/rng.ts';
import { cardDb, ROOT } from './sim-lib.ts';
import { loadDeckFile } from '../src/ai/selfplay/decks.ts';
import { FactoredEnv } from '../src/ai/selfplay/factored-env.ts';
import { HashEvaluator, UniformEvaluator } from '../src/ai/selfplay/evaluator.ts';
import { Mcts } from '../src/ai/selfplay/mcts.ts';
import { CardKeyer, SearchProbe } from '../src/ai/selfplay/edge-keys.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH } from '../src/ai/selfplay/config.ts';
import { join } from 'node:path';

function arg(n: string, d: string) { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; }
const SIMS = Number(arg('sims', '96')), NPOS = Number(arg('positions', '60')), GAMES = Number(arg('games', '6'));
const EVAL = arg('eval', 'hash'), MODES = arg('modes', 'object,card').split(',');
// modes: object, card, card-nofill (card keys with search.edgePriorFill false)
const modeCfg = (m: string) => m === 'card-nofill' ? { edgeKeys: 'card' as const, edgePriorFill: false } : { edgeKeys: m as 'object' | 'card' };
const ENV_FILTERS = { hideRuneActions: true };

const decks = ['home-azir', 'home-vex', 'home-rek-sai', 'home-mordekaiser'].map(n => loadDeckFile(join(ROOT, 'decks', `${n}.json`)));

/** Positions with >= 2 options in the training env, spread evenly over GAMES rules-bot games. */
function positions(): GameState[] {
  const env = new FactoredEnv({}, ENV_FILTERS);
  const per = Math.ceil(NPOS / GAMES), out: GameState[] = [];
  for (let k = 0; k < GAMES; k++) {
    const a = decks[k % 4], b = decks[(k + 1 + Math.floor(k / 4)) % 4];
    let g = createGame({ seed: 7000 + k, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: (k % 2) as 0 | 1, enforceBanlist: false,
      players: [{ name: 'A', deck: a.deck }, { name: 'B', deck: b.deck }] });
    const cands: GameState[] = [];
    for (let i = 0; i < 4000 && g.winner === null && g.pending; i++) {
      const p = g.pending.player;
      if (g.pending.kind !== 'mulligan') { const s = env.root(g); const ch = env.choices(s, p); if (ch.n >= 2) cands.push(g); }
      const act = chooseAction(g, p); if (!act) break;
      g = applyAction(g, act).state;
    }
    const step = Math.max(1, Math.floor(cands.length / per));
    for (let i = 0; i < cands.length && out.length < (k + 1) * per; i += step) out.push(cands[i]);
  }
  return out.slice(0, NPOS);
}

/** time spent computing card keys and node signatures (the keying overhead of 'card', apart from its shallower paths) */
let keyMs = 0;
for (const m of ['keys', 'sig'] as const) {
  const f = CardKeyer.prototype[m] as (...a: unknown[]) => unknown;
  (CardKeyer.prototype as unknown as Record<string, unknown>)[m] = function (this: CardKeyer, ...a: unknown[]) {
    const t = performance.now(); try { return f.apply(this, a); } finally { keyMs += performance.now() - t; }
  };
}

async function main() {
  const ps = positions();
  console.log(`${ps.length} positions, ${SIMS} sims, evaluator ${EVAL}, modes ${MODES.join('/')}`);
  const choices: Record<string, number[]> = {};
  for (const mode of MODES) {
    const env = new FactoredEnv({}, ENV_FILTERS);
    const probe = new SearchProbe();
    let ms = 0, sims = 0, evals = 0; keyMs = 0;
    choices[mode] = [];
    for (let i = 0; i < ps.length; i++) {
      const ev = EVAL === 'uniform' ? new UniformEvaluator(0, 0.3) : new HashEvaluator();
      const mcts = new Mcts(env, ev, { ...DEFAULT_SEARCH, fullSims: SIMS, ...modeCfg(mode) }, DEFAULT_CAPS);
      mcts.probe = probe;
      const s = env.root(ps[i]); const actor = env.actor(s)!; const ch = env.choices(s, actor);
      const t0 = performance.now();
      const r = await mcts.search(s, actor, ch, { sims: SIMS, noise: false, rng: makeRng(1000 + i) });
      ms += performance.now() - t0; sims += r.sims; evals += r.evals;
      choices[mode].push(r.choice);
    }
    console.log(JSON.stringify({ mode, ...probe.summary(), msPerSim: +(ms / Math.max(1, sims)).toFixed(2), evalsPerSim: +(evals / Math.max(1, sims)).toFixed(3),
      msPerEdge: +(ms / Math.max(1, probe.pathEdges)).toFixed(2), keyingMsPerSim: +(keyMs / Math.max(1, sims)).toFixed(3) }));
  }
  if (MODES.length === 2) {
    const [a, b] = MODES.map(m => choices[m]);
    console.log(`same move in ${a.filter((c, i) => c === b[i]).length} of ${a.length} positions`);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
