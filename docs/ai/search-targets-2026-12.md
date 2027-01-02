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

## 4b. Amendment: the fixes that are counted (2026-12-24, before any counted file was read)

(The clock times in the headings of sections 4b to 4e were written from memory and run a few minutes late; the
commits carry the real ones: 1191d6c, 62e66e8, 53cae0d and the commit of 4e.)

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

## 6. Results (2026-12-24)

Step 280,500, CPU fp32. Counted positions come from 180 self-play games played here at the live settings on 23
December (deals 41000 to 41179): the first 400 (141 with nine or more options) and an extension of 800 (265 with nine
or more), 1,200 in all. Searches were run 23 December 14:30 to 24 December 17:50 UTC. Values are reference values
(section 2), ± one standard error over positions. "Own mix" is the re-weighting to the games' own mix of decisions.
Files: `~/riftforge-evidence/2026-12-23/j11-search/` (`cnt/`, `cnt2/`, `all/analysis-*.txt`, `suite/tally.txt`).

### 6.1 The answer

- **The target is half signal and half noise, and the signal half points the right way.** One 96-simulation target
  is 0.309 nats from the raw policy (own mix, 1,200 positions); 0.151 ± 0.010 of that is still there in the mean of
  many searches and 0.158 (51%) changes from search to search. Two searches agree on the target's top option 81.5% of
  the time (68% at nine or more options, 90% at two). Under the reference the target is worth +0.0194 ± 0.0017 more
  than the policy's own mix, more than the policy's top option (+0.0108), and about as much as the move the search
  plays (+0.0199).
- **By the review's rule the net is at the line**: 0.151 ± 0.010 nats against the 0.15 above which "more games pay"
  (0.169 ± 0.018 on the first 400). At nine or more options it is 0.304 ± 0.021, at two options 0.096 ± 0.016. So the
  policy still has something to learn from this search at wide decisions and little at narrow ones.
- **The small fixes do almost nothing.** Of five counted settings one passes the rule of section 3: the three
  switches together (`sameWorlds` + `spendBudget` + `qShrink` 2) improve the move the eval search plays at nine or
  more options by +0.0031 ± 0.0013 (1,200 positions; +0.0035 ± 0.0014 on the first 400) and by +0.0010 ± 0.0004 in the
  games' own mix, for 4% more evaluations. That is about a seventh of what going from 24 to 96 simulations buys. None
  of its parts passes alone.
- **A softer root (`cScale` 0.25) makes the training target worse**: -0.0053 ± 0.0005 over all positions (ten standard
  errors), a fifth of everything the target adds to the policy, and it makes the noisy self-play move worse by the
  same amount. It is the best setting on the suite's dominated answers (+1.0 ± 0.44 positions of 84). Both are true:
  the suite counts a flip between two answers one rune apart as a failure, and such a flip costs almost no value,
  while a softer root gives up the part of the search that is right.
- **Simulations are what moves the yardstick** (section 9), and the cheapest gain found in this job is not in the
  search at all: 16% of a self-play game's network requests repeat an earlier request (`selfplay.evalCache`).

### 6.2 The instrument

- **The reference against itself and against 3 x 768.** A reference value has a standard error of 0.021 per option.
  Its two halves agree on the best option in 76% of positions (own mix, 1,200; 55% at nine or more options, where the top
  two are 0.03 apart). Against the brief's reference on the first 400: the correlation of the two sets of option values
  is 0.87 within a position (options with 24 or more visits in the 768 searches); the 768 searches' top option is
  0.005 below the flat reference's top in the flat reference's values, and the flat top is 0.006 below the 768 top in
  the 768 searches' values. The two references tell the same story to within half a hundredth.
- **Null arm** (today's eval search with other seeds, first 400): +0.0012 ± 0.0012 over all positions, +0.0016 ±
  0.0016 at nine or more options. Within two standard errors, and a warning about size: a difference of 0.002 to 0.003
  at nine or more options is what two runs of the same search can show on 141 positions.
- **Planted fault** (`cScale` -1, development set): -0.229 ± 0.023. **The reference's best option** is 0.0145 above
  the raw policy's top option (own mix, 1,200; ± 0.0020, seven standard errors).

### 6.3 S13: the predictions of section 4 against what happened

| Quantity | Predicted (range) | First 400 | All 1,200 | |
|---|---|---|---|---|
| KL_inf, own mix | 0.20 (0.12 to 0.30) | 0.169 ± 0.018 | 0.151 ± 0.010 | in range, below the point |
| KL_inf, `wide` / `other` | 0.28 / 0.17 | 0.287 / 0.138 | 0.302 / 0.114 | held for `wide`; `other` below |
| One target's KL (KL_1), own mix | 0.33 (0.22 to 0.45) | 0.348 | 0.309 | held |
| Share of KL_1 that changes between searches | 40% (25% to 55%) | 51% | 51% | in range, above the point |
| Two `base` searches agree on the top option | 80% (72% to 88%) | 80.7% | 81.5% | held |
| Two eval searches play the same move | 80% | 78.7% (null arm) | | held |
| Eval move minus the policy's top option | +0.015 (0.005 to 0.03) | +0.0084 sample, +0.0078 own mix | +0.0112, +0.0091 | in range, below the point |
| The same at 24 simulations | +0.008 (0 to 0.02) | -0.0014, -0.0002 | +0.0020, +0.0024 | the first 400 at the bottom of the range |
| Target minus the policy's mix | +0.02, beyond 2 SE | +0.0211 ± 0.0023 | +0.0226 ± 0.0016 | held |
| Verdict | mostly signal (60% repeats), 0.15 nats or more | 49% repeats; 0.169 | 49%; 0.151 | half and half; at the line |

Value given up, own mix, 1,200 positions (the reference's best option = 0): the raw policy's top option -0.0145, the
24-simulation eval move -0.0121, the 96-simulation eval move -0.0054. By number of options: at nine or more the policy's
top option gives up 0.027 and the 96-simulation move 0.016; at two options 0.012 and 0.001.

By deck (60 positions each, own mix of the deck's decisions; `all/analysis-base.txt`): KL_inf runs from 0.084 ±
0.023 (Rengar), 0.094 (Lillia), 0.096 (Irelia) to 0.228 ± 0.049 (Fiora), 0.247 (Kennen) and 0.254 ± 0.074 (Evelynn).
Agreement on the top option is 76% to 90% for every deck. The standard errors are a quarter to a third of the values,
so the order of the middle fourteen decks is not established. Telemetry of this kind diagnoses; it is no reason to
treat a deck differently.

### 6.4 The fixes: predictions of section 4b against what happened

Arm minus today's search. "Target": the noise arm's target (what is trained on). "Move": the eval search's move.
Nine or more options first (141 and 406 positions), then all positions.

| Arm | Predicted, 9+ | Target 9+, first 400 | Target 9+, 1,200 | Move 9+, first 400 | Move 9+, 1,200 | Target all, 1,200 | Move all, 1,200 | Evaluations |
|---|---|---|---|---|---|---|---|---|
| `sameWorlds` | target 0, move +0.003, no pass | -0.0012 ± 0.0009 | -0.0014 ± 0.0007 | +0.0030 ± 0.0013 | +0.0007 ± 0.0009 | -0.0005 ± 0.0004 | +0.0007 ± 0.0006 | 1.00 |
| `spendBudget` | target +0.002, move +0.001, no pass | +0.0006 ± 0.0004 | +0.0005 ± 0.0003 | 0.0000 ± 0.0008 | +0.0007 ± 0.0004 | +0.0003 ± 0.0001 | +0.0002 ± 0.0002 | 1.04 |
| `qShrink` 4 | target 0, move +0.002, no pass | +0.0014 ± 0.0012 | +0.0009 ± 0.0008 | +0.0025 ± 0.0015 | +0.0017 ± 0.0011 | +0.0002 ± 0.0003 | +0.0008 ± 0.0004 | 1.00 |
| `cScale` 0.25 | target about -0.005 over all positions, beyond 2 SE; move -0.002 | -0.0058 ± 0.0013 | -0.0074 ± 0.0011 | +0.0006 ± 0.0028 | -0.0005 ± 0.0015 | -0.0053 ± 0.0005 | -0.0007 ± 0.0007 | 1.00 |
| all three (`qShrink` 2) | target +0.002, move +0.003; 20% beyond 2 SE | +0.0004 ± 0.0009 | +0.0011 ± 0.0007 | +0.0035 ± 0.0014 | +0.0031 ± 0.0013 | +0.0004 ± 0.0004 | +0.0017 ± 0.0006 | 1.04 |

- **`sameWorlds`: not passed.** On the first 400 its move was beyond two standard errors (+0.0030 ± 0.0013), which
  the rule of section 3 would have passed. The extension gave -0.0006 ± 0.0012 and the 1,200 together +0.0007 ±
  0.0009; by section 4c that is not a pass. Its target is slightly worse at nine or more options in both sets
  (-0.0014 ± 0.0007 together). The null arm moved by half as much on the same 141 positions.
- **`spendBudget`: no pass, consistently just above zero** (target over all 1,200 positions +0.0003 ± 0.0001; the
  noisy move at nine or more options +0.0011 ± 0.0004). A real effect of about a thousandth at wide decisions for 4%
  more evaluations overall (up to 9% more simulations where there are nine to sixteen options).
- **`qShrink` 4: no difference seen.** Two searches agree on the target's top option 78.5% of the time against 76.9%.
- **`cScale` 0.25: fails as predicted** on the target, and on the move with noise (-0.0052 ± 0.0006 over all
  positions). The eval move is not visibly changed (-0.0007 ± 0.0007).
- **All three together: passes.** The eval move at nine or more options is +0.0035 ± 0.0014 on the first 400, +0.0030
  ± 0.0018 on the extension and +0.0031 ± 0.0013 together; over all 1,200 positions +0.0017 ± 0.0006, own mix +0.0010 ±
  0.0004. The move with noise at nine or more options +0.0017 ± 0.0008, the target +0.0011 ± 0.0007. Nothing is below
  today's search in the two-to-eight group. The development set had the same sign (+0.0031 ± 0.0038). I had given
  this 20%.
- A target recomputed from today's own searches with another sigma or shrink, the search and its move untouched
  (first 400, relative to today's target): `cScale` 0.5 -0.0019 ± 0.0003, 0.25 -0.0054 ± 0.0007, 0.1 -0.0108 ±
  0.0012; `cVisit` 20 -0.0011 ± 0.0002, 0 -0.0032 ± 0.0005; `qShrink` 1 to 4 within ± 0.0002, 16 -0.0013 ± 0.0003;
  `qRescale` with `cScale` 0.1 -0.0024 ± 0.0006; `cScale` 2 +0.0001 ± 0.0003. Every softer target is worse and a
  sharper one is no better: today's sigma is where this yardstick puts the optimum. (On the 1,200 the recomputation
  differs from the recorded target in a few positions with a rolled-back option, so the clean 400 are quoted.)

**The parts of the arm that passed** (section 4e: chosen after the counted read, exploratory, no rule applied; all
1,200 positions, arm minus today's search):

| Arm | Eval move, 9+ | Eval move, all | Eval move, own mix | Target, 9+ | Evaluations |
|---|---|---|---|---|---|
| all three (counted) | +0.0031 ± 0.0013 | +0.0017 ± 0.0006 | +0.0010 ± 0.0004 | +0.0011 ± 0.0007 | 1.04 |
| `sameWorlds` + `qShrink` 2 | +0.0024 ± 0.0013 | +0.0013 ± 0.0006 | +0.0008 ± 0.0004 | +0.0003 ± 0.0007 | 1.00 |
| `spendBudget` + `qShrink` 2 | +0.0017 ± 0.0009 | +0.0007 ± 0.0004 | +0.0002 ± 0.0002 | +0.0013 ± 0.0006 | 1.04 |
| `sameWorlds` + `spendBudget` | +0.0012 ± 0.0009 | +0.0010 ± 0.0005 | +0.0006 ± 0.0004 | -0.0007 ± 0.0007 | 1.04 |
| `qShrink` 2 | +0.0011 ± 0.0009 | +0.0006 ± 0.0003 | +0.0002 ± 0.0002 | +0.0004 ± 0.0006 | 1.00 |

No part carries the gain; each adds a thousandth or so at wide decisions and they add up. The pair that costs no
evaluation (`sameWorlds` + `qShrink` 2) has about three quarters of the gain of all three. It was not put through
the suite gate.

### 6.5 The suite gate

`scripts/position-suite.sh`'s scorer on step 280,500, `--subset all`, 96 simulations (`suite/tally.txt`). Dominated:
12 search seeds; forced-win and avoid-loss: 2 seeds. The raw policy passes 78 of 84 dominated positions.

| Setting | Dominated, mean of 12 (of 84) | Minus today's, seed by seed | Right priors broken per seed | Forced-win (of 131) | Avoid-loss (of 73) |
|---|---|---|---|---|---|
| today's search | 77.08 (75 to 79) | | 3.75 | 129, 129 | 70, 71 |
| `sameWorlds` | 78.00 (76 to 80) | +0.92 ± 0.79 | 2.75 | 129, 129 | 71, 70 |
| `spendBudget` | 76.75 (74 to 79) | -0.33 ± 0.26 | 4.00 | 129, 129 | 70, 71 |
| `qShrink` 4 | 76.67 (74 to 79) | -0.42 ± 0.23 | 3.92 | 129, 129 | 70, 70 |
| `cScale` 0.25 | 78.08 (77 to 79) | +1.00 ± 0.44 | 1.17 | 128, 128 | 70, 70 |
| all three | 77.92 (76 to 80) | +0.83 ± 0.75 | 2.58 | 129, 129 | 71, 70 |
| `qRescale`, `cScale` 0.1 | 70.33 (66 to 73) | -6.75 ± 0.66 | 12.42 | 129, 128 | 71, 70 |

- No counted fix lowers the suite by the rule of section 3. The prediction for `sameWorlds` (about +1 dominated
  position) held, within its noise.
- The newer net's search is one position below its raw policy on dominated answers (77.08 against 78); for step
  258,000 it was two and a half (suite doc, finding 1). `dom-46c763` still fails with every seed, for today's
  search, for `cScale` 0.25 and for the three switches together.
- `qRescale` breaks twelve right priors a seed and repairs no forced win: it is not a lever for won positions.

### 6.6 Verdicts by the rules of section 3

- **Signal or noise:** neither "mostly". 49% of a target's distance from the policy repeats (the rule's line is
  half), and the target is better than the policy by more than ten standard errors.
- **The review's rule:** 0.151 ± 0.010 nats, at the 0.15 line; 0.30 at wide decisions. More games still teach the
  policy at wide decisions; at two or three options there is little left at this budget.
- **Fixes:** the three switches together pass. `sameWorlds`, `spendBudget` and `qShrink` 4 alone: no difference seen.
  `cScale` 0.25: fails.
- **The match:** not run, agreed with the coordinator on 24 December (the effect is below what 1,600 games see;
  the in-run arm is the test).

## 7. The development grid, for the record

200 development positions (60 with nine or more options), 4 repeats an arm, arm minus today's search over all
positions; none of it counted (`dev/analysis-1.json` and the tables printed by `analyse.py` on `dev/`).

| Setting | Target | Eval move | |
|---|---|---|---|
| 192 simulations | +0.0071 ± 0.0022 | +0.0065 ± 0.0021 | twice the evaluations |
| 64 simulations | -0.0028 ± 0.0017 | -0.0042 ± 0.0024 | 66% |
| 48 simulations | -0.0067 ± 0.0020 | -0.0073 ± 0.0026 | 52% |
| 24 simulations | -0.0137 ± 0.0030 | -0.0066 ± 0.0031 | 28% |
| `cScale` 0.5 / 0.25 / 0.1 | -0.0026 ± 0.0010 / -0.0065 ± 0.0017 / -0.0111 ± 0.0024 | -0.0027 ± 0.0015 / -0.0022 ± 0.0027 / -0.0053 ± 0.0032 | |
| `cScale` 0.25 + `sameWorlds` | -0.0065 ± 0.0021 | -0.0022 ± 0.0026 | |
| `cVisit` 10 | -0.0030 ± 0.0012 | -0.0009 ± 0.0021 | |
| `qRescale`, `cScale` 0.1 | -0.0023 ± 0.0014 | -0.0005 ± 0.0013 | |
| `maxConsidered` 8 | +0.0005 ± 0.0017 | +0.0013 ± 0.0019 | |
| `qShrink` 1 / 2 / 4 / 8 | -0.0005 / +0.0007 / +0.0008 / +0.0006, each ± 0.0009 to 0.0016 | -0.0004 / +0.0005 / +0.0009 / -0.0002 | |
| `qShrink` 4 or `cScale` 0.25 at 64 simulations | -0.0015 ± 0.0019 / -0.0070 ± 0.0021 | -0.0026 ± 0.0028 / -0.0039 ± 0.0026 | neither recovers what 64 simulations lose |
| the three switches, `qShrink` 2, or `maxConsidered` 8, at 24 simulations (against 24) | +0.0027 / +0.0013 / +0.0025 | not run without noise | differences of two rows, each ± about 0.003 |

## 8. Proven wins

Not built. What the suite says about step 280,500 at 96 simulations: 129 of 131 certain wins are taken with both
seeds (the raw policy takes 125), by today's search and by every counted fix alike; `cScale` 0.25 takes 128. The suite
doc explains the misses of step 258,000: positions where every option is worth nearly +1 and the prior decides
between +0.99 and +1.00, and one line the net cannot see (the queued extra turn is not in the observation, a schema
question). Two levers were looked at and neither is one:

- `qRescale` (the root's values stretched to their own range, so a gap of 0.007 counts) takes no more certain wins
  (129 and 128) and costs 6.75 ± 0.66 dominated answers of 84 and 0.002 of target value: stretching small gaps
  stretches the noise between near-equal answers as much as the gap that mattered.
- A rule that lets an exact game result outrank a network value would need the tree to keep "this line ends the game,
  won, in every dealt world, with no decision of the opponent on the way". In a tree shared by all dealt worlds that
  bookkeeping is neither small nor obviously sound, and what it would repair is two positions of 131 in which the
  net is winning anyway. I did not build it.

## 9. Inference: what a simulation buys, and requests that need not be made

Since restart 1 the GPU is the live run's limit (the coordinator read it at 91% to 98% busy on 23 December).

### 9.1 Repeated requests

Six self-play games of step 280,500 at the live settings (deals 42000 to 42005, 37,761 network requests, CPU;
`tools/search-lab/eval-dups.ts`, `dups/dups.jsonl`): 16.3% of the requests ask for a position the same game already
had evaluated (13.9% to 19.1% by game). 4.7% repeat a request of the same search (two move orders reach one position)
and 11.6% repeat one of an earlier search (the next decision's search starts where the last one already looked).
Every repeat was within the game's last 256 requests, and the server gave the same value both times in every case.
`selfplay.evalCache` (a worker remembers its last N answers; a game is identical with and without it under a
deterministic evaluator) came out of this; the coordinator took it onto main as 9f9fdc5 on 23 December. What it saves
on the live servers is for the live run's own counters to say (`evalHits` in the worker stats); six games on CPU is a
small sample.

### 9.2 The simulation curve

Today's search at other budgets, minus today's 96, all 1,200 counted positions (own mix in brackets). Predictions of
section 4d next to the results.

| Simulations | Evaluations | Target, predicted | Target | Eval move, predicted | Eval move |
|---|---|---|---|---|---|
| 24 | 27% | | -0.0094 ± 0.0010 (-0.0068) | | -0.0092 ± 0.0014 (-0.0067) |
| 48 | 52% | -0.006 (-0.004) | -0.0051 ± 0.0007 (-0.0035) | -0.007 | -0.0046 ± 0.0008 (-0.0036) |
| 64 | 66% | -0.003 (-0.0015) | -0.0035 ± 0.0006 (-0.0025) | -0.004 | -0.0021 ± 0.0007 (-0.0018) |
| 96 | 100% | | 0 | | 0 |
| 192 | 201% | +0.004 (+0.002) | +0.0048 ± 0.0005 (+0.0029) | +0.004 | +0.0041 ± 0.0008 (+0.0025) |

- **A doubling of simulations is worth about +0.003 in the games' own mix**, for the target and for the move alike,
  and the same from 24 to 48, 48 to 96 and 96 to 192: no sign of flattening in this range. At nine or more options
  it is about +0.007.
- **The three switches together** (+0.0010 ± 0.0004 on the eval move, own mix) are worth about a third of a doubling,
  a quarter more simulations, for 4% more evaluations.
- **What a target is worth by budget**, as its reference value above the raw policy's own mix (own mix; 96
  simulations: +0.0194): 24 simulations 65% of that, 48 simulations 82%, 64 simulations 87%, 192 simulations 115%.
  Self-play runs 42 simulations a move today (a quarter of the moves at 96, the rest at 24), 57% of them in the
  recorded searches. Recorded searches at 64 would be 34 a move, 19% fewer, with targets worth 87% each; whether
  more games with slightly weaker targets train better than fewer with stronger ones is not something this lab can
  say. It is a question for the in-run arm or for a training arm, and it is named here as a candidate, not a
  recommendation.
- No setting tried at 64 simulations recovers what 64 loses (section 7).

## 10. What was not verified, and what a figure here does not mean

- **No strength was measured.** Everything in sections 6 and 7 is a value under a reference built from the same net
  searching deeper. It cannot see an error the net's value makes at every depth. The paired match was not run (agreed
  with the coordinator); the in-run arm is the strength test.
- **One net** (step 280,500), **one day's games** (180 for the counted sets, 60 for development), CPU inference in
  fp32 where the live run serves bf16.
- **Standard errors are over positions**; the 1,200 counted positions come from 180 games, 6.7 a game, and positions
  of one game are not independent. The extension is not a second experiment: it shares the games.
- **Multiplicity.** Five fixes, two measures, several groups: about one "beyond 2 SE" in twenty is expected by
  chance. `sameWorlds` on the first 400 was probably that. The one pass (the three switches together) is 2.4 standard
  errors on 1,200 positions, with the same sign in the development set and in both counted sets; it would not
  survive a strict correction for ten comparisons.
- **The target value is a one-step measure.** It does not see what a sharper or flatter learned prior does to the
  next search, nor how target noise interacts with the optimiser. Only training can.
- **The reference is noisy per position** (0.021 per option); differences between arms are unbiased because the
  reference's seeds are independent of the arms', but "the reference's best option" is known only to that precision.
- **Root noise.** Noise arms use the same Gumbel draws in every arm; with `sameWorlds` or `spendBudget` the worlds
  dealt after those draws differ.
- **`spendBudget` and `qShrink` have never run in a game** outside the unit tests; `sameWorlds` ran in the suite and
  in the lab only. No self-play worker has run with any of them.
- **Not run for this branch:** the full test suite, the fuzzer, `scripts/premerge.sh`. No engine file changed.
  `npx tsc -p .` shows only the three known `sharp` errors; `tests/ai/**` 310 pass, 1 todo (run on 23 December,
  before the merge of 9f9fdc5; the files touched since are tools and this document).

## 11. What exists, in the code's terms

- `src/ai/selfplay/mcts.ts`, Gumbel root only, all absent by default and then result-for-result the search of main
  0b1e972 (`tests/ai/selfplay/root-switches.test.ts`, 104 golden searches recorded in a worktree of main):
  - `search.sameWorlds: true`: simulation k of every candidate of a halving phase is dealt from the same seed.
  - `search.spendBudget: true`: the last halving phase runs the simulations the earlier phases' rounding left.
  - `search.qShrink: k`: an option's Q is (N q + k v_mix) / (N + k) in the halving, the choice and the target.
  - `Mcts.flat`: the reference instrument; nothing in play or self-play calls it.
- `python/riftzero/config.py` type-checks the three keys; they are absent from `resolved.json` unless a config names
  them (`python/tests/test_root_switches.py`).
- To run the arm that passed, as an in-run A/B arm or in an eval: `search` (and `evalSearch`, which inherits it)
  gets `sameWorlds: true, spendBudget: true, qShrink: 2`. Expect about 4% more network evaluations per search.
  The variant with no extra evaluations is `sameWorlds: true, qShrink: 2` (exploratory, section 6.4).
- Tools: `tools/search-lab.ts` (capture / run / flat), `tools/search-lab/analyse.py`, `suite-gate.sh`,
  `suite-tally.ts`, `eval-dups.ts`, `batch.sh`, `servers.sh`, `guarded.sh`, `status.sh`; `tools/search-match.ts`
  (a paired match for a search setting; written, type-checked, never run).
