// SITE-REVIEW: the review of one finished game (docs/ai/page-review.md). Runs after the game, in the AI worker (or, with
// no worker, on the main thread between frames), and streams its parts:
//   1. timeline  the graph, the stretches between the bot's decisions, your decisions, the three largest swings
//   2. policy    one network evaluation from YOUR seat at each of your decisions inside a listed swing: the weight the
//                policy gave your move and its top option
//   3. facts     engine proofs about your decisions of the last three turns (facts.ts)
//   4. search    the bot's own search from your seat at those decisions (lowest policy weight first), for the move it
//                would choose and the win estimates of that move and of yours
// Hidden information: the timeline is built from the record and the estimates the bot already made. The evaluations
// encode what your seat saw (src/ai/encode, leak-tested) and the search re-deals everything your seat could not see
// (src/ai/determinize.ts), exactly as the bot does from its own seat during the game. Nothing here is ever sent to a bot.
import type { CardDef, CardId } from '../../engine/types.ts';
import { encodeObservation } from '../encode/index.ts';
import { NNCoach, TRAINING_FILTERS } from '../selfplay/nn-evaluator.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH, type SearchConfig } from '../selfplay/config.ts';
import type { Evaluator } from '../selfplay/evaluator.ts';
import { Mcts } from '../selfplay/mcts.ts';
import { makeRng } from '../../engine/rng.ts';
import { provenFacts } from './facts.ts';
import { buildTimeline, offered, playedIndex, reviewEnv } from './timeline.ts';
import { reviewOptions, type ReviewInput, type ReviewOptions, type ReviewPart, type YourDecision } from './types.ts';

/** The site bot's search (src/ai/neural/neural-ai.ts NEURAL_SEARCH; repeated here so this module does not load the bot). */
export const REVIEW_SEARCH: SearchConfig = { ...DEFAULT_SEARCH, algorithm: 'gumbel', fullSims: 96, fastSims: 96, fullProb: 1, maxConsidered: 16, cVisit: 50, cScale: 1, cPuct: 1.5, forcedStepCap: 64,
  edgeKeys: 'object', edgePriorFill: true, obsKeys: false, hidDeal: 0, knownCards: true };

function softmax(xs: ArrayLike<number>): number[] {
  let m = -Infinity; for (let i = 0; i < xs.length; i++) if (xs[i] > m) m = xs[i];
  const e = Array.from(xs, x => Math.exp(x - m)); const s = e.reduce((a, b) => a + b, 0);
  return e.map(x => x / s);
}
const tick = () => new Promise<void>(r => setTimeout(r, 0));

/** Review one game. `evaluator`: the trained net (null: the graph, the swings and the proofs only). */
export async function runReview(input: ReviewInput, cards: Record<CardId, CardDef>, evaluator: Evaluator | null, post: (p: ReviewPart) => void,
  o: ReviewOptions = {}, cancelled: () => boolean = () => false): Promise<void> {
  const opt = reviewOptions(o);
  const t0 = performance.now();
  try {
    const { timeline, log, replay } = buildTimeline(input, cards, { swings: opt.swings });
    post({ part: 'timeline', timeline, log });
    await tick();
    const you = input.you;
    const env = reviewEnv();
    const inSwing = timeline.swings.flatMap(si => timeline.segments[si].decisions);

    // ---- policy: one evaluation per decision of yours in a listed swing
    const pol = new Map<number, NonNullable<YourDecision['policy']>>();
    let netError = '';
    if (evaluator && inSwing.length) {
      try {
        for (const di of inSwing) {
          if (cancelled()) break;
          const d = timeline.decisions[di], st = replay.steps[d.at];
          const off = offered(env, st.before, you);
          const obs = encodeObservation(st.before, you);
          const r = await evaluator.evaluate({ obs, acts: off.ch.encode(obs) });
          const pri = softmax(r.logits);
          let top = 0; for (let i = 1; i < pri.length; i++) if (pri[i] > pri[top]) top = i;
          const pi = playedIndex(off, st.before, st.action);
          pol.set(di, { played: pi >= 0 ? pri[pi] : null, top: off.labels[top], topWeight: pri[top], value: (r.value + 1) / 2,
            ...(pi < 0 ? { note: 'your move is not among the options the net is offered here' } : pi === top || off.labels[pi] === off.labels[top] ? { note: 'your move is the policy\'s top option' } : {}) });
        }
        post({ part: 'policy', decisions: [...pol].map(([index, policy]) => ({ index, policy })) });
      } catch (e) { netError = (e as Error)?.message ?? String(e); }
    }
    await tick();

    // ---- proofs
    if (opt.proofSteps > 0 && !cancelled()) {
      try { post({ part: 'facts', report: await provenFacts(replay, timeline, opt, tick, cancelled) }); }
      catch (e) { post({ part: 'facts', report: { facts: [], checked: 0, unsettled: 0, steps: 0, ms: 0, skipped: 'the prover stopped: ' + ((e as Error)?.message ?? e) } }); }
    }

    // ---- search from your seat, swing by swing, lowest policy weight first
    if (evaluator && opt.sims > 0 && !netError) {
      const todo: number[] = [];
      for (const si of timeline.swings) {
        const ds = timeline.segments[si].decisions.filter(di => { const p = pol.get(di); return !!p && p.played !== null; })
          .sort((a, b) => (pol.get(a)!.played! - pol.get(b)!.played!) || a - b).slice(0, opt.searchPerSwing);
        todo.push(...ds);
      }
      const nn = new NNCoach(evaluator, 0, { ...REVIEW_SEARCH, fullSims: opt.sims, fastSims: opt.sims }, DEFAULT_CAPS, TRAINING_FILTERS);
      for (let k = 0; k < todo.length; k++) {
        if (cancelled()) break;
        const di = todo[k], d = timeline.decisions[di], st = replay.steps[d.at];
        try {
          const off = offered(env, st.before, you);
          const pi = playedIndex(off, st.before, st.action);
          const a = await nn.analyse(st.before, you, { sims: opt.sims, seed: opt.seed * 1000003 + d.at });
          const byId = (id: string) => a.candidates.find(c => c.option.id === id) ?? null;
          const bestIdx = off.ch.map.findIndex(i => off.ch.node.choice.options[i].id === a.best.id);
          const best = byId(a.best.id);
          const mine = pi >= 0 ? byId(off.ch.node.choice.options[off.ch.map[pi]].id) : null;
          const same = pi >= 0 && (pi === bestIdx || off.labels[pi] === off.labels[bestIdx]);
          let playedWin = same ? best?.winProb ?? null : mine?.winProb ?? null;
          // a move the search gave few simulations is searched on its own, with as many as its choice got (as the
          // coach on main does), so the two estimates rest on a like number of simulations
          if (!same && pi >= 0 && best && (!mine || mine.winProb === null || mine.visits < 0.8 * best.visits)) {
            try {
              const f = await new Mcts(env, evaluator, { ...REVIEW_SEARCH, fullSims: opt.sims, fastSims: opt.sims }, DEFAULT_CAPS)
                .search(off.s, you, env.restrict(off.ch, [pi]), { sims: Math.max(8, best.visits), noise: false, rng: makeRng(opt.seed * 1000003 + d.at + 7), slot: 0 });
              if (f.sims > 0 && !Number.isNaN(f.q[0])) playedWin = (f.q[0] + 1) / 2;
            } catch { /* keep what the first search gave */ }
          }
          post({ part: 'search', index: di, left: todo.length - k - 1, search: { sims: a.sims > 0 ? opt.sims : 0, best: bestIdx >= 0 ? off.labels[bestIdx] : a.best.label,
            bestWin: best?.winProb ?? null, playedWin, same,
            ...(!same && playedWin === null ? { note: 'the search gave your move no simulation' } : {}) } });
        } catch (e) {
          post({ part: 'search', index: di, left: todo.length - k - 1, search: { sims: 0, best: '', bestWin: null, playedWin: null, same: false, note: 'not searched: ' + ((e as Error)?.message ?? e) } });
        }
      }
    }
    if (netError) post({ part: 'error', message: 'the net could not be asked: ' + netError });
  } catch (e) {
    post({ part: 'error', message: (e as Error)?.message ?? String(e) });
  }
  post({ part: 'done', ms: performance.now() - t0 });
}

export { newReviewState, applyPart } from './state.ts';
