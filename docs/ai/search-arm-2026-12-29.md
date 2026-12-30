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

## 7. Part A, results (read 2026-12-30 00:30 UTC)

epyc-4 step 19,250, CPU fp32. 300 games played here on 29 December 15:51 to 16:54 UTC (deals 46000 to 46299, no
error); 1,200 positions from all 300 games (800 wide, 400 other; 552 with nine or more options, 648 with two to
eight). Searches 29 December 16:57 to 23:47 UTC. Values are reference values under the flat reference, ± one standard
error over positions; "own mix" is the re-weighting to the games' own mix of decisions. Files:
`~/riftforge-evidence/2026-12-29/j11-search-arm/` (`cnt/`, `analysis/checks.txt`, `arms.txt`, `vs-swks.txt`,
`vs-b24.txt`, `extra.txt`, `suite/tally.txt`).

### 7.1 Stop checks (read first, before any arm file)

| Check | Result | |
|---|---|---|
| `null-e` minus `base-e`, move | -0.0005 ± 0.0007 at nine or more; 0.0000 ± 0.0004 over all 1,200 | passes |
| `neg-e` minus `base-e`, move (200 positions) | -0.255 ± 0.024 | passes |
| reference's best minus the raw policy's top option | +0.0161 ± 0.0014 (own mix +0.0091 ± 0.0014) | passes |

The reference: 0.017 standard error per option; its two halves agree on the best option in 70% of positions (59% at
nine or more). Against 3 x 768 on the 400: correlation of option values 0.91 within a position; each reference's top
option is 0.007 to 0.009 below the other's top in the other's values.

### 7.2 Today's search on this net (S13's figures, for the record)

KL_inf 0.137 ± 0.018 nats in the games' own mix (0.228 ± 0.016 at nine or more options, 0.080 ± 0.018 at two): just
under the review's 0.15 line, where step 280,500 was just above it (0.151 ± 0.010). One target is 0.246 from the
policy and 0.109 of that (44%) changes from search to search. Two searches agree on the target's top option 85%
of the time (74% at nine or more). The target is worth +0.0110 ± 0.0013 more than the policy's own mix (the policy's
top option +0.0071, the eval move +0.0119, the reference's best +0.0163). A 24-simulation target is 0.0052 ± 0.0008
below a 96-simulation one.

### 7.3 The arms (arm minus today's search; * = beyond 2 standard errors)

| Arm | Eval move, 9+ (primary) | Eval move, 2-8 | Eval move, own mix | Target, 9+ | Target, 2-8 | Target, own mix | Evaluations, 9+ / own mix |
|---|---|---|---|---|---|---|---|
| **all three** (`qShrink` 2) | **+0.0006 ± 0.0005** | +0.0007 ± 0.0003* | +0.0004 ± 0.0003 | +0.0014 ± 0.0004* | 0.0000 ± 0.0002 | +0.0001 ± 0.0002 | +8.3% / +1.8% |
| `sameWorlds` | +0.0010 ± 0.0007 | +0.0011 ± 0.0005* | +0.0009 ± 0.0004* | +0.0003 ± 0.0005 | +0.0001 ± 0.0003 | +0.0003 ± 0.0003 | 0 |
| `spendBudget` | 0.0000 ± 0.0003 | +0.0001 ± 0.0002 | +0.0001 ± 0.0001 | +0.0007 ± 0.0002* | +0.0001 ± 0.0001 | +0.0001 ± 0.0001 | +8.3% / +1.8% |
| `qShrink` 2 | -0.0003 ± 0.0005 | +0.0001 ± 0.0002 | +0.0002 ± 0.0002 | -0.0002 ± 0.0005 | -0.0002 ± 0.0001* | -0.0002 ± 0.0001 | 0 |
| `sameWorlds` + `qShrink` 2 | +0.0004 ± 0.0005 | +0.0007 ± 0.0003* | +0.0003 ± 0.0003 | +0.0003 ± 0.0005 | -0.0001 ± 0.0003 | +0.0002 ± 0.0003 | 0 |

- **The primary figure did not replicate.** +0.0006 ± 0.0005 where step 280,500 gave +0.0031 ± 0.0013 and I predicted
  +0.0025. It is inside the range I wrote (+0.0005 to +0.0050), at its bottom; the standard error is half of what I
  expected because this net's positions spread less. The two nets differ by 0.0025 ± 0.0014; pooled by their standard
  errors: +0.0009 ± 0.0005.
- **By the rule the full arm passes Part A, through the target.** `all3` minus `base` at nine or more options is
  +0.0014 ± 0.0004 (3.6 standard errors; step 280,500: +0.0011 ± 0.0007, same sign). The move is not below today's in
  either group, the target is level at two to eight, and the suite holds (7.5).
- **Where the target's gain comes from.** `spendBudget` alone has half of it (+0.0007 ± 0.0002, the only single
  switch beyond 2 standard errors at nine or more, with J11's sign), and the full arm is above the pair without it by
  +0.0007 ± 0.0002 (`vs-swks.txt`). It is paid for: 8.3% more evaluations at these decisions. This net's own
  24-against-96 gap puts a doubling at about +0.005 of target value at nine or more options, so 8.3% more simulations
  would buy about +0.0006 by themselves. `spendBudget` is the budget doing what it says, no more.
- **Where the move's gain comes from.** `sameWorlds` alone: +0.0010 ± 0.0004 over all positions and +0.0009 ± 0.0004
  in the games' own mix, for nothing (step 280,500: +0.0007 ± 0.0006 over all). Not beyond 2 standard errors at nine or
  more options, where the rule looks, so by the rule: no difference seen.
- **`qShrink` 2 alone is at or just below zero** and fails the rule on one cell: its target at two to eight options
  is -0.0002 ± 0.0001; with noise its move is -0.0007 ± 0.0003 over all positions. Added to `sameWorlds` it takes away
  about half of that switch's gain on the eval move (+0.0010 to +0.0005 over all).
- **In the games' own mix the full arm is not told from zero**: move +0.0004 ± 0.0003, target +0.0001 ± 0.0002. For
  scale, J11 measured a doubling of simulations at about +0.003 there.
- **The full arm against the pair that costs nothing** (`all3-e` minus `swks-e`, paired, nine or more): +0.0002 ±
  0.0002. Above zero, so the rule of section 5 keeps the full arm.
- **At 24 simulations** (three self-play moves in four): `all3-24` minus `b24`, target +0.0002 ± 0.0004 and move
  +0.0005 ± 0.0006 in the own mix; +2.1% evaluations.
- **Under the 768-simulation reference** (the 400): `all3-e` move +0.0020 ± 0.0013 at nine or more and +0.0013 ±
  0.0006 over all; target +0.0012 ± 0.0011 at nine or more. The same signs. That reference fails its own null check
  at nine or more options (`null-e` minus `base-e`: -0.0035 ± 0.0014), so it is given as support, not as a second
  verdict.

### 7.4 What the arm changes in what training sees (`all3` minus `base`, with noise, 96 simulations)

| | Today's | Change at 9+ | Change at 2-8 | Change, own mix |
|---|---|---|---|---|
| Target's KL from the prior (nats) | 0.448 / 0.256 / 0.246 | -0.082 ± 0.009 | -0.037 ± 0.005 | -0.040 ± 0.005 |
| Target's entropy (nats) | 0.684 / 0.330 / 0.333 | +0.033 ± 0.006 | +0.024 ± 0.003 | +0.023 ± 0.003 |
| Target's largest probability | 0.744 / 0.863 / 0.862 | -0.011 ± 0.003 | -0.012 ± 0.002 | -0.011 ± 0.002 |
| Two targets share their top option | 73.8% / 84.4% / 85.2% | +3.9 ± 0.8 points | +2.4 ± 0.6 | +2.3 ± 0.6 |
| Target's reference value | | +0.0014 ± 0.0004 | 0.0000 ± 0.0002 | +0.0001 ± 0.0002 |
| Search value `v` (the Q in the value target) | reads 0.029 / 0.018 / 0.015 under the reference | +0.0038 ± 0.0007 | +0.0008 ± 0.0005 | +0.0006 ± 0.0006 |
| Spread of `v` between two searches | 0.020 / 0.021 / 0.021 | +0.0007 ± 0.0006 | +0.0016 ± 0.0005 | +0.0016 ± 0.0006 |
| Squared error of `v` against the reference | 0.0048 / 0.0032 / 0.0029 | -0.0003 ± 0.0002 | -0.0001 ± 0.0001 | +0.0001 ± 0.0001 |

("Today's" is nine or more / two to eight / own mix.)

- **The policy target gets softer and steadier.** It sits 16% closer to the prior (18% at nine or more options) and
  two searches agree on its top option 2 to 4 points more often. By switch: `qShrink` 2 does most of the softening
  (-0.067 at nine or more; no change in agreement), `sameWorlds` the rest and all of the agreement (-0.034; +3.6
  points), `spendBudget` sharpens slightly (+0.024). A softer target moves the policy less per step. Whether that is
  less noise or less signal is what the reference value says: level or slightly up. J11's `cScale` 0.25, which
  softened far more, lost 0.005.
- **The value head's Q barely moves.** `v` rises by 0.004 at wide decisions, toward the reference (today it reads
  0.029 low there), and by 0.0006 ± 0.0006 in the own mix; its spread between searches rises by 8% at two to eight
  options; its squared error is unchanged. `train.valueTargetQ` is 0.25, so a quarter of these shifts reaches the
  value target.
- **Cost.** Network evaluations per search: +8.3% at nine or more options (87.8 to 95.0), +1.2% at two to eight,
  +1.8% in the own mix at 96 simulations and +2.1% at 24: +1.95% over self-play's mix of full and fast moves, all of
  it `spendBudget`. The live run's limit is the GPU, so that is about 2% fewer games an hour. Time per search is in
  section 9 (the lab's own `ms` is no measure: its request memory makes whichever arm runs later faster).

### 7.5 The suite gate (this net; `suite/tally.txt`)

| Setting | Dominated, mean of 12 seeds (of 79) | Minus today's | Right priors broken per seed | Forced-win (of 108), 2 seeds | Avoid-loss (of 68) |
|---|---|---|---|---|---|
| today's search | 76.92 (74 to 79) | | 0.75 | 107, 107 | 65, 65 |
| all three | 77.50 (76 to 78) | +0.58 ± 0.34 | 0.17 | 107, 107 | 65, 65 |
| `sameWorlds` + `qShrink` 2 | 77.50 (76 to 78) | +0.58 ± 0.34 | 0.17 | 107, 107 | 65, 65 |

Not lowered. The two arms pass the same positions with every seed. The suite scores 79, 108 and 68 positions here
where J11's run of 24 December scored 84, 131 and 73: not looked into (the scorer and suite file are main's).

### 7.6 Predictions of section 6 against what happened

| Quantity | Predicted (range) | Result | |
|---|---|---|---|
| Positions with nine or more options | 500 (430 to 580) | 552 | held |
| Stop checks | all pass | all pass | held |
| KL_inf, own mix | 0.13 (0.09 to 0.18) | 0.137 ± 0.018 | held |
| **Primary: `all3-e` move, 9+** | **+0.0025 (+0.0005 to +0.0050); 55% beyond 2 SE** | **+0.0006 ± 0.0005** | in range at the bottom; not beyond 2 SE |
| `all3` target, 9+ | +0.0010; not beyond 2 SE | +0.0014 ± 0.0004 | the size held; it is beyond 2 SE |
| `all3-e` move, own mix | +0.0008 (0 to +0.0020) | +0.0004 ± 0.0003 | in range |
| Part A verdict | passes: 60% | passes (on the target, not on the primary figure) | |
| `sameWorlds` alone | move +0.0007, target -0.001 at 9+; no difference seen | +0.0010 ± 0.0007 and +0.0003 ± 0.0005; no difference seen by the rule | held; the target is not negative |
| `spendBudget` alone | +0.0005 on both at 9+; 30% beyond 2 SE | move 0.0000 ± 0.0003, target +0.0007 ± 0.0002 | the target is beyond 2 SE |
| `qShrink` 2 alone | move +0.001; no difference seen | -0.0003 ± 0.0005; fails on the target at 2-8 | wrong sign |
| `swks-e` move, 9+ | +0.0020 (0 to +0.0040) | +0.0004 ± 0.0005 | in range at the bottom |
| `all3-e` minus `swks-e`, 9+ | +0.0005, inside its noise | +0.0002 ± 0.0002 | held |
| Evaluations, `all3` / `base` | 1.04 at 96; 1.03 at 24 | 1.05 over the sample, 1.018 own mix; 1.021 at 24 | held |
| Target entropy at 9+ | +0.02 (0 to +0.06) | +0.033 ± 0.006 | held |
| Top option agreement | +1 point (-1 to +4) | +2.3 own mix, +3.9 at 9+ | in range, above the point |
| `v`: mean within ± 0.003, spread within ± 10% | | +0.0006 own mix (+0.0038 at 9+); spread +8% | held in the own mix; the mean at 9+ is outside |
| 768 reference: same sign, twice the standard error | | same sign; 2.5 times | held |
| Suite, dominated | +0.5 (-1 to +2); not lowered | +0.58 ± 0.34 | held |

## 6c. The match ends after two rounds (written 2026-12-30 09:50 UTC; no game result has been read)

Operational, by the clause of section 4. What I know of the match at this point: games finished (788) and errors (0).

- **A round takes 5 hours on 12 threads, not the 2.1 hours on 16 that section 4 assumed.** Round 0 ran 00:52 to
  05:51 UTC. My estimate of the cost of a game was wrong by a factor of about 1.8; the thread cut is the rest.
- **The rate rule tripped again.** At 09:42 UTC the live run's 60-minute window was 171,958 positions an hour (under
  172,000) with nothing else of note on the box. By section 2 the job went to 8 threads at 09:43: two of round 1's
  six worker and server pairs were stopped by hand; their 16 unfinished games are played after the other four
  finish (a game depends on its deal and seat, not on the shard that plays it).
- On 8 threads rounds 2 and 3 would take about 15 more hours. They are not played. **The match is read at 420 deals
  (840 games), the minimum section 4 allows.** At the predicted per-deal spread of 0.29 that is a standard error of
  1.4 points of score: the 2-standard-error interval is ± 2.8 points, ± 20 Elo (840 deals would have given ± 14).
  The reading rule is unchanged.
- The exploratory arm of section 6b and a timing pass follow on 8 threads.

## 8. Part B, the match (read once, 2026-12-30 11:05 UTC)

Step 19,250 in both seats, seat A `sameWorlds` + `spendBudget` + `qShrink` 2, seat B today's search, eval mode (96
simulations, no noise). Deals 0 to 419 of the match tool's series (two full rounds of the 20-deck panel), each played
in both seats: 840 games, 30 December 00:52 to 11:01 UTC. `analysis/match.txt`, `match/round-0`, `match/round-1`.

**The tool's check** (12 deals, never part of the match): with the planted fault (`cScale` -1) in seat A, A lost 12
of 12; with it in seat B, A won 12 of 12. The override reaches the seat it is given to and the result is booked to
the right side.

| | Games | A wins - losses - draws | A's score, by deal | Elo (2 standard errors) | Deals A won twice / B won twice / one each |
|---|---|---|---|---|---|
| Round 0 (deals 0 to 209) | 420 | 223 - 196 - 1 | 53.2% ± 1.9 | +22 (-4 to +49) | 38 / 25 / 147 |
| Round 1 (deals 210 to 419) | 420 | 227 - 193 - 0 | 54.0% ± 1.9 | +28 (+1 to +55) | 42 / 25 / 143 |
| **Both** | **840** | **450 - 389 - 1** | **53.6% ± 1.35** | **+25 (+6 to +44)** | 80 / 50 / 290 (sign test p = 0.011) |

- **By the reading rule: stronger.** A's score minus 2 standard errors is 50.9%. No game ended in an error; one hit
  the turn cap (a draw). The per-deal spread is 0.276 (predicted 0.29).
- **It is more than I predicted** (51.0%, range 48.5% to 53.5%; "stronger" at 25%). 53.6% is just outside that
  range. Part A's own-mix figure for the eval move (+0.0004 ± 0.0003 of value a decision) over the 70 searches a seat
  makes in a game adds up to about +1.4 points of score, +10 Elo, with a range that reaches +3.5 points; the match
  says +3.6 ± 1.35. The two agree within their noise, and the match is the higher of the two. Taken together the arm
  is worth something like +10 to +25 Elo in eval-mode play: between a sixth and a half of what a doubling of
  simulations was worth by the old measurements (55 to 70 Elo, epyc-2), for 2% more evaluations.
- **What the match cannot say.** The interval's low end is +6 Elo: stronger, by an amount known only to within a
  factor of several. One net, one mode (no noise, every move at 96): it does not measure self-play with noise and the
  24-simulation fast moves, and it says nothing about what training on the arm's targets does. No null match was
  run (section 4); the design is symmetric (each deal in both seats, the same net and request memory for both), and
  the planted fault shows the bookkeeping is right.
- **Cost in the match.** Seat A made 94.2 network evaluations a search against 92.4 (+1.9%), and 96.0 simulations
  against 94.2.
- A going first scored 67.9%, going second 39.4%: the first player's edge in this pool, the same for both seats by
  design.

## 9. After the match: the pair without `qShrink` (exploratory), and time per search

Both ran on 8 threads, 30 December 11:02 to 12:58 UTC (`analysis/swsb.txt`, `vs-swsb.txt`, `timing.txt`).

### 9.1 `sameWorlds` + `spendBudget` (declared in section 6b after Part A was read: exploratory, no rule applied)

The same 1,200 positions, seeds and reference; 8 repeats with noise and 8 without.

| | Eval move, 9+ | Eval move, 2-8 | Eval move, own mix | Target, 9+ | Target, own mix | Target's KL from the prior, own mix | Top option agreement, own mix |
|---|---|---|---|---|---|---|---|
| `swsb` minus today's | +0.0001 ± 0.0005 | +0.0009 ± 0.0003 | +0.0004 ± 0.0003 | +0.0013 ± 0.0003 | +0.0003 ± 0.0002 | -0.017 ± 0.005 | +2.4 ± 0.6 points |
| all three minus today's | +0.0006 ± 0.0005 | +0.0007 ± 0.0003 | +0.0004 ± 0.0003 | +0.0014 ± 0.0004 | +0.0001 ± 0.0002 | -0.040 ± 0.005 | +2.3 ± 0.6 points |
| all three minus `swsb`, paired | +0.0004 ± 0.0003 | -0.0001 ± 0.0001 | -0.0001 ± 0.0001 | +0.0001 ± 0.0002 | -0.0002 ± 0.0001 | | |

In the lab `qShrink` 2 adds nothing that can be measured to the other two (the paired differences are a few
ten-thousandths, of both signs), and it is the switch that changes the training target most: with it the target sits
16% closer to the prior, without it 7%. The pair has the same gain in agreement and the same cost. It has not played a
game: the match was all three.

### 9.2 Time per search

One search at a time per worker, no request memory, CPU inference, every sixth position (200), 2 repeats, with noise
(`plans/timing.json`); own mix. The live run's servers are on the GPU, so the wall times here are not the run's; the
ratios are what carries over.

| | Today's | The arm | Ratio |
|---|---|---|---|
| 96 simulations: network evaluations a search | 93.3 | 95.4 | 1.022 (1.080 at nine or more options, 1.012 at two to eight) |
| 96 simulations: the worker's CPU time a search | 1,452 ms | 1,422 ms | 0.98 (per position: 1.028, x/ 1.009) |
| 96 simulations: wall time a search | 3,168 ms | 3,234 ms | 1.021 |
| 24 simulations: network evaluations | 23.8 | 24.7 | 1.035 (1.021 on all 1,200 positions, section 7.4) |
| 24 simulations: the worker's CPU time | 264 ms | 278 ms | 1.054 |
| 24 simulations: wall time | 710 ms | 745 ms | 1.049 |
| CPU time a simulation (96 / 24) | 15.4 / 10.8 ms | 15.1 / 10.6 ms | no change |

The arm's whole cost is the simulations `spendBudget` adds: about 2% more evaluations and 2% to 3% more time a
decision over self-play's mix of full and fast moves (8% at decisions with nine or more options). A simulation costs
the same with or without the arm.

## 10. Verdicts, the recommendation, and what was not verified

### 10.1 Against the rules written first

| Rule | Result |
|---|---|
| Stop checks (section 3) | all three pass |
| Part A, the full arm | **passes**, on the target at nine or more options (+0.0014 ± 0.0004, J11's sign); the move is not below today's anywhere |
| "Replicated" (the primary figure beyond 2 SE with J11's sign) | **no**: +0.0006 ± 0.0005 |
| Suite gate | holds (+0.58 ± 0.34 dominated; forced-win and avoid-loss identical) |
| Single switches | `spendBudget` passes on the target (+0.0007 ± 0.0002, J11's sign); `sameWorlds` and `swks`: no difference seen at nine or more options; `qShrink` 2 fails on one cell (target at two to eight: -0.0002 ± 0.0001) |
| `swks` instead of the full arm (section 5) | no: `all3-e` minus `swks-e` is +0.0002 ± 0.0002, above zero |
| Match (420 deals of 840 planned; ended early for the live run's rate, section 6c) | **stronger**: 53.6% ± 1.35, +25 Elo (+6 to +44), no error |
| Recommendation rule (section 5) | **the full arm goes forward** |

### 10.2 Recommendation

**Take `search: {sameWorlds: true, spendBudget: true, qShrink: 2}` to a later restart of the live run, as one change
with nothing else in it, and read it as a before-and-after (or as an in-run arm if one exists by then).** It is a
general change to how the net searches; it tells the net nothing about what to play.

What it is, in the code's terms (`src/ai/selfplay/mcts.ts`, Gumbel root only): within a halving phase every candidate
move is simulated in the same dealt worlds; the last phase runs the simulations the rounding of the earlier phases
left unused (with 16 options, 88 of 96 run today); and a candidate's value counts as its visits plus two visits at
the root's mixed value. Absent, the search is main's, row for row (the golden test).

What to expect, and what to set next to it:

- **Throughput:** about 2% more network evaluations per decision, so about 2% fewer games an hour while the GPU is
  the limit.
- **The policy loss shifts by construction.** The target is 0.02 nats higher in entropy (0.03 at wide decisions), so
  `fresh_pi_ce` and `held_pi_ce` rise by about that much with no change in the policy. A gate on those lines has to
  allow for it. The policy's own entropy should rise slightly; the value target's Q moves by under 0.001 in the mean.
- **`evalSearch` inherits `search`.** With the arm on, every net in an eval searches with it too (the run's net, the
  panel net and the anchor alike), so the panel and anchor lines stay comparisons of nets under one search; the line
  against `searchai:strong` should step up by roughly what the match shows. To keep the eval series on today's
  search instead, name the three keys off in `evalSearch`.
- **Rollback:** remove the three keys and restart.
- **The gate I would write for it** (before the restart, with predictions): the panel line over the next 6 evals
  (720 games) not below its last 6 by more than 2 standard errors; `fresh_v_mse` no worse beyond batch noise; games
  an hour within 3% of before. Strength gained through training cannot be seen in less than several days of evals at
  this size, so the gate can only say "not worse"; the case for the arm is this document.

**If the smallest change to the training target is wanted instead:** `sameWorlds` + `spendBudget` has the same
lab figures and moves the target less than half as far (section 9.1). It is not what the match played. It would need
its own match (about 10 hours on 12 threads for 420 deals) before I would put it ahead of the arm that was tested.

**For play, apart from training:** the match is the mode the website's bot and the coach's search play in (no
noise, 96 simulations). The same three keys there are worth what the match shows and cost 2% of search time. Not
done here; a site change is its own branch.

### 10.3 F-056 (deal one world for several simulations): declined for now

Not built and not tested. It saves engine time only (the path replay, 5.1 engine steps a simulation), and the live
run's limit is the GPU (CHANGELOG 2026-12-23 and 2026-12-24). It is a different search that can only be equal or
weaker per simulation, so its test is a match that shows "not weaker", and this job's match needed 840 games to put
an effect of 25 Elo two standard errors from zero. Reopen it when the engine is the limit again (a second GPU in the
box would do that). One thing this job adds: with `sameWorlds` on, simulation k of every candidate in a phase already
starts from the same deal, so that deal could be made once and shared without changing any result. That would be a
speed change checked by identity, not a new search. Not built, not measured.

### 10.4 What was not verified

- **Training.** Nothing here trains. The softer, steadier target and the slightly higher search value are measured
  one step deep; what they do to the next search and to the policy over days is the restart's question.
- **One net** (epyc-4 step 19,250), **one day's games**, CPU inference in fp32 where the run serves bf16.
- **The match is half the planned size** and was read once, at an end fixed for an operational reason before any
  result was seen (section 6c, commit 8cbf660). Its interval reaches down to +6 Elo. No null match.
- **Self-play mode in games.** The match is eval mode. The arm with root noise and 24-simulation fast moves was
  measured in the lab only (no difference seen at 24 simulations: target +0.0002 ± 0.0004, move +0.0005 ± 0.0006).
- **The primary figure did not replicate**, and the pass rests on the target, a figure I had predicted would not be
  beyond 2 standard errors. Seven arms and two measures were read; `spendBudget`'s part of the target gain is no
  more than its extra simulations buy.
- **Standard errors are over positions**; the 1,200 come from 300 games, 4 a game on average and up to 12.
- **The 768-simulation reference** fails its own null check at nine or more options; the verdicts are on the flat
  reference.
- **The suite scores fewer positions than on 24 December** (79 / 108 / 68 against 84 / 131 / 73). Not looked into.
- **`qShrink` 2's part** is not shown by anything here; it is in the arm because the arm that was tested has it.
- **The live run's rate.** With 12 of my threads at nice 19 its hourly rate read 173,900 to 181,600 (mean 177,600)
  overnight and 172,000 to 173,800 in the two hours before the cut to 8, against 181,100 before the job. Whether
  the last drop was mine is not established (nothing else was running; the run's own rate moves by 2% hour to hour).
- **Not run for this branch:** the full test suite, the fuzzer, `scripts/premerge.sh`. No engine, encoder, env or
  training file differs from main d5add4f; `src/ai/selfplay/mcts.ts` and `config.ts` carry the three switches (off),
  `python/riftzero/config.py` their type check. `npx tsc -p .`: the three known `sharp` errors only.
  `tests/ai/selfplay/root-switches.test.ts` 6 of 6, `python/tests/test_root_switches.py` 2 of 2.

### 10.5 What exists

- Branch `j11/search-arm` (worktree `~/riftforge-j11`): main d5add4f + `feat/j11-search` 5ede579 + this job. Nothing
  pushed, nothing merged.
- Tools changed here: `tools/search-lab.ts` (`--cache`, `capture --per-deck-wide`, CPU time in a row),
  `tools/search-match.ts` and `tools/position-suite/gen.ts` (`--cache`), `tools/search-lab/analyse.py` (`--targets`,
  the 768-reference tables), `batch.sh` and `suite-gate.sh` (schema, run directory and loader from the environment),
  `tests/ai/selfplay/fixtures/root-golden.json` (re-recorded from main d5add4f's search).
- Evidence: `~/riftforge-evidence/2026-12-29/j11-search-arm/` (`pipeline-A.sh`, `-A2`, `-B`, `-B2`, `-C`, `plans/`,
  `games/`, `cnt/`, `suite/`, `match/`, `analysis/`, `logs/rate.log`).
