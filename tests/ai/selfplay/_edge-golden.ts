// Golden search results of the shipped search (search.edgeKeys 'object'), recorded from main 16643a7 before card-keyed
// edges existed. edge-keys.test.ts checks that the default search still gives exactly these results.
// Regenerate (only after an intended engine/search behaviour change): UPDATE_GOLDEN=1 npx tsx --test tests/ai/selfplay/edge-keys.test.ts
import { EngineEnv, type SearchEnv } from '../../../src/ai/selfplay/env.ts';
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import { HashEvaluator, type Evaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { Mcts } from '../../../src/ai/selfplay/mcts.ts';
import { SearchProbe } from '../../../src/ai/selfplay/edge-keys.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH, type SearchConfig } from '../../../src/ai/selfplay/config.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { samplePositions } from './_util.ts';

export interface GoldenRow { case: string; choice: number; visits: number[]; policy: number[]; value: number; sims: number; evals: number }

export async function goldenRows(extra: Partial<SearchConfig> = {}, probe = false, mkEv: () => Evaluator = () => new HashEvaluator()): Promise<GoldenRow[]> {
  const positions = [...samplePositions(5, 3), ...samplePositions(11, 3, 5)];
  const rows: GoldenRow[] = [];
  for (const algorithm of ['gumbel', 'puct'] as const) {
    for (const kind of ['engine', 'factored'] as const) {
      for (const noise of [false, true]) {
        for (let p = 0; p < positions.length; p++) {
          const env: SearchEnv<any> = kind === 'engine' ? new EngineEnv() : new FactoredEnv();
          const mcts = new Mcts(env, mkEv(), { ...DEFAULT_SEARCH, algorithm, ...extra }, DEFAULT_CAPS);
          if (probe) mcts.probe = new SearchProbe(true);
          const s = env.root(positions[p]); const actor = env.actor(s)!;
          const ch = env.choices(s, actor);
          if (ch.n < 2) continue;
          const r = await mcts.search(s, actor, ch, { sims: 32, noise, rng: makeRng(100 + p), moveNumber: 0 });
          const round = (x: number) => Math.round(x * 1e6) / 1e6;
          rows.push({ case: `${algorithm}/${kind}/${noise ? 'noise' : 'plain'}/p${p}`, choice: r.choice, visits: Array.from(r.visits),
            policy: Array.from(r.policy, round), value: round(r.value), sims: r.sims, evals: r.evals });
        }
      }
    }
  }
  return rows;
}
