// Golden results of the Gumbel root as it was on main 0b1e972 (2026-12-23), before search.sameWorlds, search.qShrink
// and search.spendBudget existed: 96 and 24 simulations (the live run's full and fast searches), with and without root
// noise, the factored env under the live run's move filters, plus the qRescale variant. root-switches.test.ts checks
// that the search with the three switches absent, or set to their off values, still gives exactly these rows.
// The fixture was written by this file in a worktree of main 0b1e972 (mcts.ts and config.ts untouched).
// Regenerate (only after an intended search or engine behaviour change): UPDATE_GOLDEN=1 npx tsx --test tests/ai/selfplay/root-switches.test.ts
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import { HashEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { Mcts } from '../../../src/ai/selfplay/mcts.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH, type SearchConfig } from '../../../src/ai/selfplay/config.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { samplePositions } from './_util.ts';

export interface RootRow { case: string; n: number; choice: number; visits: number[]; q: (number | null)[]; policy: number[]; value: number; sims: number; evals: number }

export const LIVE = { hideRuneActions: true, autoPassOwnChain: false, legendPayment: true, autoAcceptFree: true, hideIdleAdds: true, dedupOptions: true, equipGuard: false };

export async function rootRows(extra: Partial<SearchConfig> = {}, only?: (c: { variant: string; sims: number; noise: boolean }) => boolean, mkEnv: () => FactoredEnv = () => new FactoredEnv({}, LIVE)): Promise<RootRow[]> {
  // states of random play, by (seed, index): 4 small decisions, 5 with 9 to 12 options and 7 with 16 to 53 (the halving
  // starts from maxConsidered 16 candidates, one simulation each at 96 and at 24)
  const PICKS: [number, number][] = [[5, 2], [5, 10], [5, 20], [41, 7], [11, 44], [11, 113], [37, 101], [71, 127], [103, 47],
    [11, 142], [11, 244], [11, 278], [23, 68], [37, 115], [71, 125], [103, 61]];
  const bySeed = new Map<number, ReturnType<typeof samplePositions>>();
  const positions = PICKS.map(([seed, idx]) => {
    let all = bySeed.get(seed);
    if (!all) bySeed.set(seed, all = samplePositions(seed, 1 + Math.max(...PICKS.filter(q => q[0] === seed).map(q => q[1])), 1));
    return all[idx];
  });
  const rows: RootRow[] = [];
  const round = (x: number) => Math.round(x * 1e6) / 1e6;
  for (const variant of ['plain', 'rescale'] as const) {
    for (const sims of [96, 24]) for (const noise of [false, true]) {
      if (only && !only({ variant, sims, noise })) continue;
      for (let p = 0; p < positions.length; p++) {
        const env = mkEnv();
        const cfg = { ...DEFAULT_SEARCH, ...(variant === 'rescale' ? { qRescale: true, cScale: 0.1 } : {}), ...extra } as SearchConfig;
        const mcts = new Mcts(env, new HashEvaluator(), cfg, DEFAULT_CAPS);
        const s = env.root(positions[p]); const actor = env.actor(s)!;
        const ch = env.choices(s, actor);
        if (ch.n < 2) continue;
        const r = await mcts.search(s, actor, ch, { sims, noise, rng: makeRng(700 + p), moveNumber: 0 });
        rows.push({ case: `${variant}/${sims}/${noise ? 'noise' : 'plain'}/p${p}`, n: ch.n, choice: r.choice, visits: Array.from(r.visits),
          q: Array.from(r.q, x => (Number.isFinite(x) ? round(x) : null)), policy: Array.from(r.policy, round), value: round(r.value), sims: r.sims, evals: r.evals });
      }
    }
  }
  return rows;
}
