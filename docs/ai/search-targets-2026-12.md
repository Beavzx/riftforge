# The search's training target: signal or noise, and the small fixes (job J11, review step S13)

Started 2026-12-23. This file is the protocol first (sections 1 to 5, committed before any counted result) and the
results after (from section 6). Nothing here is deployed; every switch is off unless a config names it.

## 1. The question

Self-play trains the policy on the Gumbel search's target: softmax(logits + sigma(completed Q)), from a 96-simulation
search with root noise (`src/ai/selfplay/mcts.ts`). Is that target mostly something the policy should learn, or mostly
the luck of one search? And which small changes to the root make it better: the same dealt worlds for every candidate,
the simulations the halving leaves unused, shrinking a Q from few visits, the constants of sigma?

The decision it feeds: whether more games at this search teach the policy anything (review of 2026-12-21, S13), and
which search switch, if any, the coordinator runs as an in-run A/B arm. A switch changes how the net searches, never
what it is told to play.

## 2. What is measured, on what

**The net.** `~/ckpt-archive/epyc-3/step_280500.pt`, the newest archived checkpoint when the job began, for every
measurement. CPU inference in fp32 on private servers (ports 48180 to 48199, GPU hidden); the live run serves bf16.

**The positions.** Decisions from games that step 280,500 played against itself here with the live run's self-play
search (96 / 24 simulations by playout cap, root noise, the run's env, filters and caps; `tools/position-suite/gen.ts`
on deals no other job uses). The seen-card memory is on in these games and in every replay, as in the run. Two
strata, per decider's deck: `wide` (a main-phase decision with seven or more options) and `other` (any other decision
with two or more options); the same number of positions for each of the 20 decks in each stratum, at most one per game
and stratum while other games can supply one (`tools/search-lab.ts capture`).

- **Development set:** 60 games (deals 40000 to 40059), 5 positions per deck and stratum: 200 positions. Used to
  build the tools, to look at any setting, and to choose which settings are counted. Nothing from it is a result.
- **Counted set:** 180 games (deals 41000 to 41179), 10 per deck and stratum: 400 positions, half of them `wide`.
  No game is in both sets. Only the arms named in section 4 (as amended, with a commit, before the counted searches
  start) are run on it.

Every figure is given for the sample as drawn, for each stratum, for decisions with nine or more options, and
re-weighted to the games' own mix (a position stands for all the decisions of its deck and stratum in the games).

**The searches** (`tools/search-lab.ts run`; repetition r of a position uses the same seed in every arm, so two arms get
the same Gumbel noise):

| Arm | Search | Repeats | For |
|---|---|---|---|
| `base` | today's self-play search, 96 simulations, noise | 8 | the target that is trained on |
| `base-e` | today's eval search, 96 simulations, no noise | 4 | the move evals and the website play |
| `b24`, `b24-e` | the same at 24 simulations | 4, 2 | the fast move (3 moves in 4 of self-play) |
| `ref768` | today's eval search at 768 simulations | 3 | the brief's reference |
| `null-e` | `base-e` again with other seeds | 4 | null test: must not differ from `base-e` |
| `neg-e` (development set only) | eval search with `cScale` -1 (the root prefers the worst Q) | 2 | planted fault: must come out worse |

**The reference** (`Mcts.flat`, `tools/search-lab.ts flat`): every option of the position gets 96 simulations (PUCT
below the root as in the search), simulation k of every option in the same dealt world. It favours no option: the
768-simulation search of the brief gives its two finalists 180 visits and the options it drops first 12, and a
low-visit option's value there is as noisy as the thing under test. `ref768` is run as well and the two references are
compared (section 6 reports how well they agree); findings are read on the flat reference.

**The figures** (`tools/search-lab/analyse.py`):

1. *Nats.* KL(mean target || raw policy) for `base`. The mean of R targets is itself noisy, which inflates the KL by
   about c / R (two coin-flip targets average to something the policy is "far" from even when it is exactly their
   mean). So it is computed for R = 2, 4 and 8 and extrapolated: KL_inf = 2 KL_8 - KL_4. The review's rule is read on
   KL_inf in the games' own mix.
2. *Retest.* One target's KL from the policy; the part that repeats (KL_inf) and the part that changes between
   searches (the rest); how often two searches agree on the target's top option; for `base-e`, on the move.
3. *Value given up.* Under the flat reference Q: the reference value of the raw policy's top option, of the move a
   96 or 24 simulation search plays, of the target (sum over options of target x Q), and of the reference's own best
   option, picked on half of its simulations and valued on the other half (no winner's curse). All relative to the
   raw policy's own mix (sum of prior x Q).
4. *A fix against today's search:* per position, the mean over repeats of Q(move of the fix) - Q(move of today's
   search) for the no-noise arms, and of sum((target of the fix - today's target) x Q) for the noise arms. Mean and
   standard error over positions.

The target value is the right yardstick for "better target" in one step: it is linear in the target, so the value of
the mean target (what the policy converges to on this position) is the mean of the targets' values. It does not see
second-order effects (a sharper or flatter prior changes the next search); those are the in-run arm's job.

## 3. Reading rules (written before any counted number)

- **The review's rule (2026-12-21).** KL_inf of 0.15 nats or more: the net is behind its own search and more games
  pay. 0.07 or less: more games at this budget teach the policy little; the fixes are what is left. Between: both.
- **Signal or noise.** "Mostly signal" if more than half of one target's KL from the policy repeats (KL_inf > half of
  KL_1) AND the target's reference value is above the raw policy's by more than 2 standard errors. "Mostly noise" if
  less than half repeats OR the target is not better than the policy under the reference.
- **A fix passes S13** if, in the group with nine or more options on the counted set, it beats today's search by more
  than 2 standard errors on the move (no-noise arm) or on the target (noise arm), is not below today's search by more
  than 2 standard errors on the other of the two or in the group with two to eight options, and does not lower the
  position suite. A fix that neither passes nor fails ("no difference seen") is reported as that.
- **The suite gate** (`scripts/position-suite.sh`, step 280,500, `--subset all`): the dominated category at 96
  simulations over 12 search seeds for today's search and for the fix; forced-win and avoid-loss over 2 seeds. "Lowers
  the suite": the dominated mean is below today's by more than 2 standard errors of the 12 seed-by-seed differences,
  or forced-win plus avoid-loss lose more than 2 positions summed over the two seeds.
- **The match** (protocol added in section 5b before it starts): only for a fix that passed, or for the best candidate
  if none did and the coordinator's in-run arm still needs a pre-check that it is not weaker.
- **Stop: the instrument cannot answer this.** Any of: `null-e` differs from `base-e` by more than 2 standard errors
  on the move in any group (the yardstick moves by itself); `neg-e` is not below `base-e` by more than 2 standard
  errors (the yardstick cannot see a planted fault); the reference's best option (split-half) is not above the raw
  policy's top option by more than 2 standard errors on the development set (the reference cannot tell a good move
  from the policy's guess). Then the reference is rebuilt or the job stops, and nothing is concluded about a fix.
- **Stop: nothing to fix.** KL_inf at or under 0.07 and no fix passes: search work stops for now (the brief's stop).

## 4. The fixes, and what is predicted

All are Gumbel-root switches in `SearchConfig`, absent by default, and with them absent the search is the one on main
0b1e972 result for result (`tests/ai/selfplay/root-switches.test.ts`, golden recorded in a worktree of main).

| Switch | What it does | Inference cost |
|---|---|---|
| `sameWorlds: true` | simulation k of every candidate of a halving phase starts from the same dealt world (the switch of `feat/poorer-twin-filter` 4b7bd3b, unchanged) | none |
| `spendBudget: true` | the last halving phase also runs the simulations the earlier phases' rounding left over (with 16 options, 88 of 96 are run today) | up to +9% evaluations at 9 to 16 options, 0 at 2 to 8 |
| `qShrink: k` | an option's Q counts as its N visits plus k visits at the root's mixed value: (N q + k v_mix) / (N + k), in the halving, the choice and the target | none |
| `cVisit`, `cScale`, `qRescale` | the constants of sigma (they exist) | none |

Target-only variants (another sigma or shrink for the target while the search and its move stay today's) are computed
from the recorded searches at no cost; one becomes a switch only if the development set says it is worth counting.

Not built here, and why: `search.worldReuse` (several simulations per dealt world) saves engine time, and since restart
1 the live run's limit is the GPU, not the engine; evaluating a leaf in more worlds costs inference per move. Proven-win
handling is discussed in section 8.

**Predictions** (written 2026-12-23 before the development games were finished; the only data seen was a 12-position
smoke test of the tools on four throw-away games, all `wide`: KL_2 0.41, KL extrapolated from two searches 0.33 ± 0.15):

| Quantity (counted set) | Prediction | Range I would not be surprised by |
|---|---|---|
| KL_inf, the games' own mix | 0.20 nats | 0.12 to 0.30 |
| KL_inf, `wide` / `other` | 0.28 / 0.17 | |
| One target's KL from the policy (KL_1), own mix | 0.33 | 0.22 to 0.45 |
| Share of KL_1 that changes between searches | 40% | 25% to 55% |
| Two `base` searches agree on the target's top option | 80% | 72% to 88% |
| Two `base-e` searches play the same move | 80% | 72% to 88% |
| Move of `base-e` minus the raw policy's top option, reference value | +0.015 | +0.005 to +0.03 |
| The same for 24 simulations | +0.008 | 0 to +0.02 |
| Target of `base` minus the raw policy's mix, reference value | +0.02 | +0.008 to +0.04, above 2 standard errors |
| Verdict by the rules of section 3 | mostly signal (about 60% repeats; the target is better than the policy), and 0.15 nats or more: the net is still behind its search | |
| `sameWorlds` | move +0.002 in the 9+ group; does not pass (under 2 standard errors); suite: dominated about +1 position, not lowered | |
| `spendBudget` | move +0.002 in the 9+ group, zero below 9 by construction; does not pass | |
| `qShrink` 1 to 4 | target value about equal (within 0.003), retest agreement up by 2 to 5 points; whether it passes: 35% | |
| lower `cScale` or `cVisit` as a target-only change | lowers the target's reference value (a softer target keeps more of the prior); retest agreement up | |
| the three switches together | 40% that it passes on the target or the move | |
| `null-e` against `base-e` | within 2 standard errors of zero | |
| `neg-e` against `base-e` | below by more than 0.03 | |

## 5. Order of work

1. Development set: the reference, `base`, `base-e`, the null and planted arms, then the grid of settings.
   The three stop checks of section 3 are read first.
2. Amend section 4 with the arms that will be counted (at most four fixes) and commit, with the code frozen.
3. Counted set: reference, `ref768`, base arms, null, the counted fixes. The suite gate for the counted fixes.
4. Section 5b (the match protocol) and the match, if section 3 calls for one.

**As launched (2026-12-23 09:40 UTC, before any development or counted number existed).** One detached script
(`~/riftforge-evidence/2026-12-23/j11-search/pipeline-1.sh`, three worker / server pairs: 6 processes, under
`tools/search-lab/guarded.sh`) runs steps 1 and 3 back to back, without the fixes on the counted set:

- development set: flat reference, `plans/base.json`, `null.json`, `neg.json`, then the grid: `grid1.json`
  (`sameWorlds`, `spendBudget`, `qShrink` 1 / 2 / 4 / 8) and `grid2.json` (`cScale` 0.5 and 0.25, `cVisit` 10,
  `qRescale` with `cScale` 0.1, the three switches together with `qShrink` 2, `maxConsidered` 8, 192 simulations as a
  scale for effect sizes, and three 24-simulation arms), each with noise and without, 4 repeats; added 10:20 UTC,
  still before any development number: `grid3.json` (`cScale` 0.1, `cScale` 0.25 with `sameWorlds`, today's search at
  64 and 48 simulations, and `cScale` 0.25 and `qShrink` 4 at 64: since restart 1 the GPU is the run's limit, so "the
  same value for fewer simulations" is worth as much as "more value for the same"). The coordinator relayed at 10:15
  that another job's probe on the position suite (step 258,000, three seeds, no strength test) found `cScale` 0.25
  at 79.0 of 84 dominated against 76.3 today; `cScale` 0.25 and 0.5 were already in `grid2.json`, and it is treated
  here as one more arm of the grid, not as a result;
- counted set: capture (seed 20261224), flat reference, `base.json`, `null.json`, `ref768.json`. These arms are fixed
  by this protocol and do not depend on which fix is chosen, so they may run before the amendment of step 2. **No
  counted file is read, by a script or by eye, before that amendment is committed**, and no fix runs on the counted
  set before it.

Also measured on the way, outside the protocol's question: how many network requests of a self-play game repeat a
request the game already made (`tools/search-lab/eval-dups.ts`, six games on deals 42000 to 42005; section 9).

## 4b. Amendment: the fixes that are counted (2026-12-24 13:50 UTC, before any counted file was read)

**What happened first.** `pipeline-1.sh` skipped every second step on 2026-12-23: `servers.sh stop` returned before its
servers had exited, so the next step found its port in use. The reference, the null arm, `grid1` and `grid3` ran;
today's search, the planted fault, `grid2`, and on the counted set today's search and `ref768` did not. Found on
2026-12-24 13:26 UTC when the job was resumed; `servers.sh` now waits, and `pipeline-1b.sh` runs the skipped steps.
Nothing was read from the counted set in between (its reference and null arm are on disk, unread).

**The development set as read at 13:45** (200 positions, 60 of them with nine or more options; `grid2` and the planted
fault still running; `~/riftforge-evidence/2026-12-23/j11-search/dev/analysis-1.json`). Not a result:

- KL_inf 0.138 ± 0.019 in the games' own mix (0.257 at nine or more options, 0.170 at two to eight). One target is
  0.303 from the policy; 0.166 of that (55%) changes from search to search. Two searches agree on the target's top
  option 82% of the time (61% at nine or more options).
- Under the reference, own mix, relative to the raw policy's mix: the policy's top option +0.0078, the move of the
  96-simulation eval search +0.0125, the target +0.0097 ± 0.0021, the reference's best +0.0206.
- Stop checks: the null arm is -0.0011 ± 0.0012 from `base-e` (passes); the reference's best is 0.023 above the
  policy's top option, about five standard errors (passes); the planted fault is still to run.
- No setting beat today's search by two standard errors anywhere. Nine or more options, target / move without noise:
  `sameWorlds` -0.0002 ± 0.0041 / +0.0059 ± 0.0040; `spendBudget` +0.0034 ± 0.0018 / +0.0008 ± 0.0009; `qShrink` 4
  +0.0013 ± 0.0046 / +0.0041 ± 0.0057. `cScale` 0.1 is worse on the target by more than two standard errors in every
  group (-0.018 ± 0.006 at nine or more), and a target recomputed with `cScale` 0.25 from today's searches is worse
  by -0.0055 ± 0.0012 over all positions. Today's search at 64 simulations: target -0.0028 ± 0.0017, move -0.0042 ±
  0.0024 over all positions; at 48: -0.0067 ± 0.0020 and -0.0073 ± 0.0026.

**Counted fixes** (five, one more than section 5 allowed, because the coordinator asked for `cScale` 0.25 as an arm
after the protocol was written; ten comparisons at two standard errors will give about one false "beyond 2 SE" in two
runs of this size, so a pass is believed only if the development set has the same sign):

| Arm (noise / no noise) | Setting | Prediction, nine or more options (about 120 positions) |
|---|---|---|
| `sw`, `sw-e` | `sameWorlds` | target 0 ± 0.004; move +0.003; does not pass |
| `sb`, `sb-e` | `spendBudget` | target +0.002 (60% that it is positive, 25% beyond 2 SE); move +0.001; does not pass |
| `ks4`, `ks4-e` | `qShrink` 4 | target 0 ± 0.004, move +0.002; does not pass; agreement on the top option up 2 points |
| `cs025`, `cs025-e` | `cScale` 0.25 | target below today's by more than 2 SE over all positions (about -0.005); move -0.002, not beyond 2 SE |
| `all3`, `all3-e` | `sameWorlds` + `spendBudget` + `qShrink` 2 | target +0.002, move +0.003; 20% that either is beyond 2 SE |

Each: 8 repeats with noise, 4 without, 96 simulations (`plans/fix.json`). The suite gate (section 3) runs on the same
five, on today's search, and on `qRescale` with `cScale` 0.1 for information (the existing lever for positions where
every option is worth nearly the same; section 8).

**The match.** By section 3 a match follows only a pass. If nothing passes, as predicted, I do not expect a CPU match
inside this job's 8 processes to change the decision: the largest plausible effect here (about +0.002 a move, a third
of what going from 64 to 96 simulations is worth) is too small for 800 games to see, and the in-run arm sees it in a
day. I will say so and not run it, unless the coordinator lends processes for a larger one.

## 4c. Amendment: an extension of the counted set (2026-12-24 14:00 UTC, before any counted file was read)

The development set showed that the differences between the fixes and today's search are a few thousandths of value,
and that the 400 counted positions (about 120 with nine or more options) give a standard error of about 0.004 there:
the counted set as planned can say "no difference larger than about 0.008" and little more. The coordinator lent
processes until 00:30 UTC on 25 December. So, before reading anything counted:

- **Extension set:** 800 more positions from the same 180 counted games (20 per deck and stratum, capture seed
  20261225, the 400 positions already drawn excluded): `cnt2/pos.jsonl`. The flat reference, `plans/base.json` and
  `plans/fix.json` are run on it exactly as on the first 400. No `ref768` and no null arm.
- **Reading.** Every figure is reported for the first 400 (the set the predictions of sections 4 and 4b were written
  for) and for all 1,200 together; the rules of section 3 are applied to the first 400 as written, and the 1,200 are
  given next to them. Where the two disagree about a pass, that is said, and the fix does not count as passed.
- The positions of one game are not independent draws; standard errors here are over positions. The 1,200 come from
  the same 180 games as the 400.

## 4d. Amendment: the simulation curve on the counted sets (2026-12-24 14:05 UTC, before any counted file was read)

Since restart 1 the GPU is the live run's limit, so what a simulation buys matters as much as what a fix buys. The
development set (not a result) put today's search at 64 simulations at -0.0028 ± 0.0017 on the target and -0.0042 ±
0.0024 on the move over all positions, for 66% of the evaluations, and a 24-simulation target at -0.0137 ± 0.0030,
which leaves it about level with the raw policy's own mix. Added to both counted sets (`plans/sims.json`): today's
search at 48, 64 and 192 simulations, 8 repeats with noise and 4 without (24 and 96 are in `base.json` already).

Prediction, all 1,200 positions, target value minus today's 96 (own mix in brackets): 48: -0.006 (-0.004); 64: -0.003
(-0.0015); 192: +0.004 (+0.002). Move without noise: 48: -0.007; 64: -0.004; 192: +0.004. Evaluations: 52%, 66%, 195%.
This is a measurement, not a fix: nothing passes or fails on it. What it is for is in section 9.

## 4e. After the counted read: four exploratory arms (2026-12-24 16:20 UTC)

Written after the five counted fixes were read on all 1,200 positions (section 6). Only the three switches together
passed, and its parts did not pass one by one. To see which parts carry it, and whether the part that costs
evaluations (`spendBudget`) is needed, four more arms run on the same 1,200 positions (`plans/parts.json`):
`sameWorlds` + `qShrink` 2, `spendBudget` + `qShrink` 2, `sameWorlds` + `spendBudget`, and `qShrink` 2 alone. These
were chosen after seeing counted results: they are exploratory, no rule of section 3 is applied to them, and they are
reported as such.
