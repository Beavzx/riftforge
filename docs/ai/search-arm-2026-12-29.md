# The search arm `sameWorlds` + `spendBudget` + `qShrink 2`: re-test on epyc-4's net, then a paired match (F-049, F-056)

Started 2026-12-29 15:20 UTC. Branch `j11/search-arm` (from `feat/obs-keys` = main d5add4f, with `feat/j11-search`
5ede579 merged in: the three switches, the lab, the match tool). Sections 1 to 6 are the protocol, committed before
any counted game is generated or any counted search is run. Results follow from section 7. Nothing here is deployed;
every switch is absent from every config.

## 1. The question, and the decision it feeds

Should the search arm J11 queued, `search: {sameWorlds: true, spendBudget: true, qShrink: 2}`, or a subset of its three
switches, go into the live run (epyc-4) at a later restart?

What is known (J11, `docs/ai/search-targets-2026-12.md`, epyc-3 step 280,500, schema v2, 1,200 positions from 180
games of 23 December): the three together improved the move the eval search plays at decisions with nine or more
options by +0.0031 ± 0.0013 of reference value (2.4 standard errors, one of ten comparisons; "it would not survive a
strict correction"), +0.0010 ± 0.0004 in the games' own mix, for 4% more network evaluations. No switch passed alone.
The position suite was not lowered. No game was ever played with any of the three, no match was run, and what the arm
does to the search value the value head is trained on was not measured.

So this job is a replication on another net with one primary figure named in advance, then the first games.

## 2. What is fixed

- **Net.** `runs/epyc-4/ckpt/step_19250.pt` (the newest checkpoint at 15:25 UTC; schema v3, hash 1099228691), copied
  to `~/riftforge-evidence/2026-12-29/j11-search-arm/ckpt/` and made read-only (sha256 9641fa22...). One net for
  everything.
- **Settings.** The bundle is a copy of `runs/epyc-4/resolved.json` and its tables (`tools/search-lab/servers.sh`):
  search 96 / 24 simulations, `fullProb` 0.25, `maxConsidered` 16, `knownCards` on, the five env filters on,
  `equipGuard` off, caps as the run, `RIFTFORGE_SCHEMA=3`. The arm changes the three keys and nothing else.
- **Inference.** CPU only, fp32, private servers on ports 48180 to 48199 with the GPU hidden
  (`CUDA_VISIBLE_DEVICES=""`); the live run serves bf16 on the card.
- **Machine limits.** At most 16 threads in all: 8 single-thread servers and 8 single-thread workers, everything at
  nice 19, heavy steps under `tools/search-lab/guarded.sh` (stops at `ddr5_max` 74 or a stale guard log) and
  `flock ~/riftforge-evidence/heavy-slot.lock`. The live run's rate: 181,100 positions an hour over the 12 hours to
  15:20 UTC (trainer-ingested positions in `metrics.jsonl`; hourly values 175,900 to 188,900).
  `rate-monitor.sh` logs it every 5 minutes. If a 60-minute window falls under 172,000 (95%), my threads go to 12,
  and to 8 if the next window is still under. Other agents' test suites run on the box too; a drop is treated as mine.
- **Request memory.** The lab, the game generator and the match wrap their client in `CachingEvaluator` (the live
  run's `selfplay.evalCache`): a repeated request gets its remembered answer. In the match both seats share it. It
  changes no answer beyond the float noise of a batched forward pass, and it is the same for every arm. Measured on
  the development positions: 39% of a lab worker's requests are repeats.
- **Code check.** `tests/ai/selfplay/root-switches.test.ts` passes (6 of 6) against a golden re-recorded today from
  main d5add4f's own `mcts.ts` and `config.ts` in this worktree: with the three keys absent the search of this branch
  is main's, row for row. (The golden of 23 December no longer matched main itself in 2 of 104 rows, one position:
  engine changes since.)

## 3. Part A: the S13 test on this net

**Games.** Step 19,250 plays itself here at the run's self-play settings (`tools/position-suite/gen.ts --mode
selfplay`): 300 games, deals 46000 to 46299 of the generator's own series (J11 used 40000 to 42005; the development
games of this job are 49000 to 49111, used for timing and for trying the tools, never counted).

**Positions** (`tools/search-lab.ts capture --seed 20261229 --per-deck 20 --per-deck-wide 40`): per decider's deck 40
`wide` decisions (main phase, seven or more options) and 20 `other` (any other decision with two or more options):
1,200 positions, two thirds of them wide because the rule is read at nine or more options. Every figure is also
re-weighted to the games' own mix (`pop`). I expect about 500 with nine or more options.

**Reference.** The rule is read on J11's flat reference (`Mcts.flat`: every option 96 simulations, simulation k of
every option in the same dealt world), because it is the instrument J11 validated and passed the arm on, and because
it favours no option. The brief names a 768-simulation reference; it is run as well (today's eval search at 768
simulations, 3 repeats) on every third position (400), and every arm is also scored on it there
(`analyse.py` table 8: visit-weighted Q of the three searches). Where the two references disagree about the sign of
the primary figure, that is said and the arm does not count as passed.

**Arms** (repetition r of a position uses the same seed in every arm):

| Arm | Search | Repeats, with noise / without |
|---|---|---|
| `base`, `base-e` | today's | 8 / 8 |
| `all3`, `all3-e` | `sameWorlds` + `spendBudget` + `qShrink` 2 (the queued arm) | 8 / 8 |
| `sw`, `sw-e` | `sameWorlds` | 4 / 4 |
| `sb`, `sb-e` | `spendBudget` | 4 / 4 |
| `ks2`, `ks2-e` | `qShrink` 2 | 4 / 4 |
| `swks`, `swks-e` | `sameWorlds` + `qShrink` 2 (the subset that costs no evaluation) | 4 / 8 |
| `b24`, `all3-24` | today's and the arm at 24 simulations (the fast move), with noise | 4 |
| `null-e` | today's eval search, other seeds (`--salt 100`) | 4 |
| `neg-e` | planted fault, `cScale` -1, on every sixth position (200) | 2 |
| `ref768` | today's eval search at 768 simulations, on every third position (400) | 3 |

Eight repeats for the primary pair because J11's rows say where the noise is: at nine or more options the per-position
spread of (arm minus base) falls from 0.042 with one repeat to 0.025 with four, so repeats are cheaper than positions.

**Stop checks, read before any arm** (J11's, on this net):

1. `null-e` minus `base-e` (move, first four repeats) is within 2 standard errors of zero at nine or more options and
   over all positions.
2. `neg-e` is below `base-e` by more than 2 standard errors.
3. The reference's best option (picked on one half of its simulations, valued on the other) is above the raw policy's
   top option by more than 2 standard errors.

If any fails, nothing is concluded about an arm.

**The pass rule** (J11's section 3, unchanged; "nine or more" and "two to eight" are numbers of options):

- **Primary figure:** the reference value of the move of `all3-e` minus that of `base-e`, mean over positions with
  nine or more options, with its standard error over positions.
- **The arm passes Part A** if it is above today's search by more than 2 standard errors on the primary figure or on
  the target (`all3` minus `base`) at nine or more options, is not below today's by more than 2 standard errors on
  the other of the two, nor on either in the two-to-eight group, and the suite gate holds.
- **Replicated** is the stricter word and is used only if the primary figure itself is beyond 2 standard errors with
  J11's sign.
- **A single switch or `swks`** is read by the same rule and reported as passed, failed (below by more than 2
  standard errors anywhere the rule looks) or "no difference seen". Six arms and two measures: about one "beyond 2
  standard errors" in twenty comes by chance, so a pass of a secondary arm is believed only with J11's sign for it.
- **Suite gate** (`tools/search-lab/suite-gate.sh`, this net): dominated answers over 12 search seeds, forced-win and
  avoid-loss over 2, for today's search, `all3` and `swks`. "Lowered": the dominated mean is below today's by more
  than 2 standard errors of the seed-by-seed differences, or forced-win plus avoid-loss lose more than 2 positions
  summed over the two seeds.

**What the arm changes in training** (reported, no rule): the policy target's entropy, its KL from the prior, how
often two searches agree on its top option, and its reference value; the search value `v` (`v_mix`, which
`train.valueTargetQ` 0.25 blends into the value target): its mean, its spread between searches of one position and
its squared distance from the reference value of the policy's own mix (`analyse.py --targets`); evaluations and
milliseconds per search at 96 and at 24 simulations.

## 4. Part B: the paired match

`tools/search-match.ts` (written by J11, never run before today): the same net in both seats, seat A searches with
the arm, seat B with today's search, `--mode eval` (96 simulations at every decision, no noise: what evals and the
website play, and the mode the primary figure is about). Deals are `panelDeals` over the 20 pool decks (every
pairing once per 210 deals, mirrors included) from the tool's own seeds (320,000,000 + deal); each deal is played
twice, A in seat 0 and A in seat 1, same decks, same shuffles, same first player. The deal is the unit: A's score over
a deal is 0, 0.5 or 1, and the standard error is over deals.

**The arm in the match** is the queued arm (`all3`), unless Part A shows it below today's search by more than 2
standard errors anywhere the rule looks; then no match is played.

**Validating the tool first** (it has never run): 6 deals with A = `cScale` -1 against today's search, and 6 deals
with B = `cScale` -1. A must lose nearly every game of the first and win nearly every game of the second (at least 10
of 12 each). That shows the override reaches the right seat and the result is booked to the right side. No null
match (today's against today's) is run: it would cost a quarter of the match and its expected score is 50% by the
symmetry of the design.

**Size.** Four rounds of 210 deals: 840 deals, 1,680 games, deals 0 to 839, played round by round. Expected cost
about 8.5 hours on 16 threads (measured 60 to 90 evaluations a second for a worker and server pair; about 11,500
evaluations a game).

**What it can resolve.** With a per-deal spread of 0.29 (what the `knownCards` match of 3 December implies), 840
deals give a standard error of 1.0 point of score: the 2-standard-error interval is ± 2.0 points, ± 14 Elo. The
effect I expect is smaller than that: J11's figure is a third of what a doubling of simulations buys, and the old
measurements of a doubling (55 to 70 Elo, epyc-2; nothing since) would make it 5 to 20 Elo, +8 as a point. So the
match is expected to end inside its own noise. A match that puts +8 Elo beyond 2 standard errors needs about
2,500 deals, 25 hours at these limits; I am not running that. What 840 deals do settle: whether the arm is weaker
by 14 Elo or more, whether it is stronger by 14 or more, and whether the three switches survive whole games (they
never played one).

**Reading rule.**

- **Stronger:** A's score minus 2 standard errors is above 50%.
- **Weaker:** A's score plus 2 standard errors is below 50%. The arm is then not recommended, whatever Part A says.
- **Otherwise:** "no difference seen at this size", with the interval in Elo.
- Any game that ends in an error is listed with its deal; a deal with an error is left out of the score. More than
  5 errors in a round stops the match until the cause is known.
- **No reading before the end.** Progress checks count games and errors only. If the box's rules (thermal, the
  live run's rate) or the session force an early end, the match is read at the last complete round (420 deals at
  least) and the report says so; the reason has to be operational, never the score.

## 5. The recommendation rule

- **The full arm goes forward** (to a later restart, as an in-run arm if the coordinator has one, otherwise as a
  switch with a rollback line) if Part A passes on this net, the suite is not lowered, and the match is not
  "weaker" and showed no error that today's search does not also show.
- **`swks` instead of the full arm** if the full arm passes and `all3-e` is not above `swks-e` on the primary figure
  (their paired difference at nine or more options is at or below zero) while `swks` is not below today's anywhere:
  the 4% of evaluations then buys nothing. `swks` would then be recommended untested in games, and the report
  says so.
- **Not forward** if Part A shows no difference on this net or the match says "weaker". A pooled figure over the
  two nets (this one and step 280,500, weighted by their standard errors) is given for information; it does not
  turn "no difference seen" into a pass.
- **F-056** (deal one world for several simulations) is a different switch (`search.worldReuse`, not built). J11
  declined to build it on 23 December because the run's limit is the GPU and it saves engine time only. This job
  re-reads that with today's numbers (who is the limit in the live run now) and either leaves it declined with the
  figure or says what would reopen it. It is not tested here.

## 6. Predictions (written 15:55 UTC on 29 December, before any counted game existed)

Seen so far on this net: the timing runs only (18 development games, 24 development positions with `base` and `all3`
for speed; their values were not analysed).

| Quantity | Prediction | Range I would not be surprised by |
|---|---|---|
| Positions with nine or more options | 500 | 430 to 580 |
| Stop checks | all three pass | |
| KL_inf of `base`, games' own mix (the review's 0.15 line; step 280,500 had 0.151) | 0.13 nats | 0.09 to 0.18 |
| **Primary: `all3-e` minus `base-e`, move, nine or more** | **+0.0025** | +0.0005 to +0.0050; standard error about 0.0010; beyond 2 SE: 55% |
| `all3` minus `base`, target, nine or more | +0.0010 | -0.0005 to +0.0025; not beyond 2 SE |
| `all3-e` move, games' own mix | +0.0008 | 0 to +0.0020 |
| Part A verdict for the full arm | passes: 60% | |
| `sw` alone | move +0.0007, target -0.001 at nine or more; no difference seen | |
| `sb` alone | move and target +0.0005 at nine or more; no difference seen (30% that one is beyond 2 SE) | |
| `ks2` alone | move +0.001; no difference seen | |
| `swks-e` minus `base-e`, move, nine or more | +0.0020 | 0 to +0.0040; beyond 2 SE: 40% |
| `all3-e` minus `swks-e`, paired, nine or more | +0.0005, inside its noise | |
| Evaluations per search, `all3` against `base` | 1.04 at 96 simulations; 1.03 at 24 | 1.03 to 1.05; 1.00 to 1.08 |
| Target entropy, `all3` minus `base`, nine or more | higher by 0.02 nats (`qShrink` pulls one-visit options toward the mix) | 0 to +0.06 |
| Top option of two targets agrees, `all3` minus `base` | +1 point | -1 to +4 |
| Search value `v`, `all3` minus `base` | within ± 0.003 in the mean; spread between searches within ± 10% | |
| Under the 768 reference (400 positions) | same sign as the flat reference for the primary figure; twice the standard error | |
| Suite, dominated, `all3` minus today's | +0.5 of 84 | -1 to +2; not lowered |
| Match tool validation | the planted fault loses at least 11 of 12 each way | |
| Match: per-deal spread | 0.29 | 0.25 to 0.33 |
| Match: A's score | 51.0% | 48.5% to 53.5% |
| Match verdict | no difference seen: 70%; stronger: 25%; weaker: 5% | |
| Errors in match games | 0 to 2 in 1,680 games, in both seats alike | |

## 6b. As run, and one addition (written 2026-12-30 00:50 UTC, after Part A was read and before any match game was read)

- The times in sections 2 and 6 were written from memory and run about ten minutes late: the protocol commit e41b3ca
  (15:47 UTC) carries the real one.
- **Threads.** The games were generated on 8 + 8 threads (15:51 to 16:54 UTC). The live run's 60-minute window to
  16:52 was 170,460 positions an hour, under the 172,000 of section 2, so everything after ran on 6 servers + 6
  workers (12 threads): Part A's searches 16:57 to 23:47 UTC, the suite gate to 00:26, the match from 00:36. Hourly
  windows of the live run at 12 threads: 173,900 to 181,600, mean 177,600 (1.9% under the 12 hours before).
- **Seen on the development positions after the protocol commit:** the `--targets` table was tried on the 24
  timing positions (`all3` minus `base`: target entropy +0.07, KL from the prior -0.12, evaluations +5). Not counted.
- **The match is played with the queued arm, four rounds, as written.** Part A did not show it below today's search
  anywhere the rule looks. On 12 threads a round takes longer than section 4 says (measured when the first is done).
- **One exploratory lab arm after the match:** `swsb` / `swsb-e` (`sameWorlds` + `spendBudget`, 8 repeats each, the
  same 1,200 positions, seeds and reference). Part A's read (section 7) is that `spendBudget` carries the target's
  gain, `sameWorlds` the move's, and `qShrink` 2 alone is at or just below zero; the pair without `qShrink` was not
  in the plan. It is chosen after seeing counted results, so no rule is applied to it and it cannot pass anything.
