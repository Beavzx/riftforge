## 2026-12-24: the search's training target measured; three Gumbel-root switches, all off (job J11; branch `feat/j11-search`; nothing deployed)

Protocol, predictions, results and what was not verified: `docs/ai/search-targets-2026-12.md`. Evidence:
`~/riftforge-evidence/2026-12-23/j11-search/`. No engine, encoder or training file changes.

- **The measurement (review step S13).** Step 280,500, CPU, 1,200 decisions from 180 self-play games played at the
  live settings on 23 December, each searched 8 times as self-play searches it and valued against a reference that
  gives every option 96 simulations in the same dealt worlds. One 96-simulation target is 0.309 nats from the raw
  policy (the games' own mix of decisions); 0.151 ± 0.010 of that repeats across searches and 51% changes from search
  to search. The target is worth +0.0194 ± 0.0017 more than the policy's own mix. Half signal, half noise, and the
  signal points the right way; the policy is at the review's 0.15 line (0.30 at nine or more options, 0.10 at two).
- **`search.sameWorlds`, `search.spendBudget`, `search.qShrink`** (`src/ai/selfplay/mcts.ts`; absent = the search of
  main 0b1e972 result for result, `tests/ai/selfplay/root-switches.test.ts` against a golden recorded in a worktree
  of main). Alone, none differs measurably from today's search. Together (`qShrink` 2) the eval move at nine or more
  options is +0.0031 ± 0.0013 better (+0.0010 ± 0.0004 over the games' own mix), about what a quarter more
  simulations buy, for 4% more evaluations; the position suite is not lowered (dominated 77.9 against 77.1 of 84 over
  12 search seeds). That is the one candidate for an in-run arm. No strength was measured.
- **A softer root is worse for training.** `cScale` 0.25 lowers the target's value by 0.0053 ± 0.0005 (a fifth of
  what the target adds to the policy) and the noisy self-play move by as much, although it is the best setting on
  the suite's dominated answers (+1.0 ± 0.44 of 84). `qRescale` with `cScale` 0.1 loses 6.75 ± 0.66 dominated answers.
- **A doubling of simulations is worth about +0.003 a move** (own mix) from 24 to 192, for the target and the move.
  A 64-simulation target keeps 87% of a 96-simulation target's value over the policy for 66% of the evaluations.
- **`selfplay.evalCache`** came out of this job (16.3% of a self-play game's network requests repeat an earlier one;
  six games) and is on main already as 9f9fdc5.
- **`Mcts.flat`** is an instrument (the reference); nothing in play calls it. Tools: `tools/search-lab.ts`,
  `tools/search-lab/*`, `tools/search-match.ts` (written, not run: the paired match was dropped because the effect is
  below what 1,600 games can see).
- Not run for this branch: the full suite, the fuzzer, `scripts/premerge.sh`.
