# The net against the hand-tuned evaluation as the coach's win chance (job C1, 2026-12-24)

Branch `feat/coach-net`. The question: on games the net never trained on, is the win chance the net coach prints
closer to what happens than the win chance the heuristic coach prints? Tool: `tools/coach-heldout.ts`.

## 0. Written before any row was computed (2026-12-24 17:35 UTC)

One game had been played at this point (the smoke test of the CPU server, `net:96` against SearchAI, result seen:
SearchAI won 8-3); no position of any game had been given to either evaluator.

**The two numbers compared**, each exactly as its review prints it for "the position as it stands":

- heuristic: `winProb(evaluate(g, p, weights, { plan }))`, the `winProbNow` of `analyse()` (`data/coach-calibration.json`);
- net: the `winProbNow` of `analyseNet()`: the 96-simulation search value of the position from the seat of the player
  to act, through `data/nn-calibration-v2.json` (`search` source), or the value head through its own calibration when
  the move is forced. The value head alone (`staticWinProb`) is reported beside it.

**The games** (fixed here): 240 new games, seeds 9,100,000 to 9,100,239, the 20 pool decks of
`config/train-epyc-3.yaml` drawn evenly for both seats (mirrors allowed, as in training), epyc-3 step 307,161 (what
`ckpt/latest.pt` held on 2026-12-24, the run paused). In sixes: two net(96) against net(96), two net(96) against
SearchAI, one SearchAI against SearchAI, one net(96) against the same net at 16 simulations. The stronger seat and the
first player alternate. No exploration noise. These games are played after the checkpoint was written and are not in
the run's shards, so no checkpoint has trained on them. Rows: one per turn, player and decision kind at the quiet
decisions (main action, chain response, showdown action), the rule `tools/coach-calibrate.ts` used for the heuristic's
own fit. Games without a winner (turn cap) are counted and left out of the scores.

**Definitions** (fixed here): Brier = mean (p − won)². Reliability in ten 10% bands. AUC over rows. "Lost positions" =
rows where the estimate is 20% or less, and 10% or less; overconfidence there = observed win rate minus mean estimate
(positive: it was too sure of the loss). Turn buckets as the net calibration's stages: turns 0-3, 4-7, 8-11, 12+.
Differences get a 95% interval from a bootstrap over games (2,000 resamples, the same games for both estimators).

**What I expect:**

1. All rows: Brier 0.165 for the net's search value (0.15 to 0.18) and 0.20 for the heuristic (0.18 to 0.22), so the
   net lower by 0.02 to 0.05. AUC 0.83 against 0.76.
2. By kind of game: the gap is largest in net against net (0.17 against 0.21) and smallest in SearchAI against SearchAI,
   the games the heuristic's curve was fitted on (though on other lists): there 0.18 against 0.19, and the heuristic
   may come out ahead.
3. By turn: turns 0-3 both at 0.23 to 0.25 with the net ahead by 0.01 or less; turns 12+ the net at about 0.10 and
   the heuristic at about 0.15.
4. Lost positions: the heuristic at 10% or less is overconfident by 5 points or more (its own held-out games said
   0.06 predicted, 0.13 observed). The net is within 4 points in net against net. In the games with seats of unequal
   strength (SearchAI or the 16-simulation net against the net at 96) I expect the opposite sign for the net: its
   value assumes both seats play on as it does, so the weaker seat wins less often than the net says.
5. The search value beats the value head alone by 0.003 to 0.010 of Brier.

What would change the recommendation ("keep the heuristic as the default until the evidence says otherwise"): the
net's interval for the Brier difference lying wholly below zero over all rows, and no kind of game or turn bucket
where the heuristic is clearly ahead (its interval wholly on its side).

**Added 2026-12-24 17:24 UTC, after six trial games on other seeds (9,900,000 to 9,900,005).** The trial was to time
the tool; I looked at the rows of one of its games (net against net, Ornn against Azir) to check the columns, and saw
three things that change what the tables must show. The series had been started a minute earlier (17:23:11); no rows
file of it had been written and none of its output had been read. (Section 0 above was written at about 17:10, not
17:35: I had misjudged the clock.)

- A row is written whenever the turn, the player or the decision kind differs from the quiet decision before it, as
  `tools/coach-calibrate.ts` does it (its comment says "one row per turn, player and decision kind"; its code
  compares with the previous row only). So a turn gives several rows of the same kind, about 145 a game.
- About four rows in ten are forced: one option, usually a pass in a chain or showdown window. `analyseNet` gives
  those the value head alone, and self-play never records a forced decision, so the value head is asked about a kind
  of position it has no training rows for. In the trial game it said 22% for the second player at a forced pass on
  turn 1 where it said 48% for the first player one action earlier. `tools/review.ts` never analyses a forced move
  (it lists decisions with more than one real option), so the rows that stand for what a review prints are the
  searched ones. The tables therefore get two more lines, "searched" and "forced", and **the searched rows are the
  ones the recommendation is read on.** Expectation for the forced rows: the net's value head is clearly worse there
  than on searched rows, and may be worse than the heuristic.
- The comparison of search against the value head alone (item 5) is read on the searched rows only (on forced rows
  the two are the same number).

## 1. What was run

- **Games.** All 240 of the series finished with a winner (no turn cap, no engine error): 80 net against net (41-39
  by seat), 80 net against SearchAI (the net won 78), 40 SearchAI against SearchAI (20-20), 40 net at 96 simulations
  against the net at 16 (the 96 seat won 31). Turns 9 to 23, 14.0 on average. The first player won 132 of 240. Each of
  the 20 pool decks was drawn 15 to 31 times.
- **When and on what.** 2026-12-24 17:23 to 18:25 UTC on the EPYC, CPU only, nice 19: 12 inference servers of 4 torch
  threads and 36 worker processes, two games each. The live run was paused. Net: epyc-3 step 307,161, the copy in
  `~/riftforge-evidence/2026-12-24/c1-coach-net/ckpt/` (SHA-256 `86bf5837…`; its served weights are the paused run's
  `latest.pt`, compared tensor for tensor).
- **Rows.** 34,576, about 144 a game: 18,692 where the player had more than one option (searched at 96 simulations)
  and 15,884 forced (the value head alone). Each row has the heuristic's number and the net's for the same position,
  from the seat of the player to act, and whether that player won.
- **Calibration files as shipped:** `data/coach-calibration.json` for the heuristic; `data/nn-calibration-v2.json` for
  the net, which was fitted on step 258,000, not on this checkpoint. Its search source is the identity, so a searched
  row's net number is the raw search value; only forced rows pass through a fitted curve.
- **Code.** The games were played by the tool as committed in 5165ad5 (started from 312080d plus the uncommitted
  tool; the diff is in the evidence folder). The report was made at the branch tip.

Evidence folder (not in git): `~/riftforge-evidence/2026-12-24/c1-coach-net/` (`games/g91000NN.json` the records,
`games/g91000NN.rows.json` the rows, `report.json`, `report.md`, `logs/`). The tool's whole report is
`docs/ai/coach-net-heldout-report.md`. Intervals below are 95%, from 2,000 resamples of whole games.

## 2. The result

Brier: lower is closer to what happened; 0.25 is what "50% every time" scores. "Net" is the number a net review
prints; "heuristic" the number the hand-tuned review prints.

| Rows | Games | Rows | Brier: heuristic | Brier: net | net − heuristic (95%) | AUC: heuristic | AUC: net | net − heuristic (95%) |
|---|---|---|---|---|---|---|---|---|
| all rows | 240 | 34,576 | 0.183 | 0.123 | -0.060 (-0.073 to -0.046) | 0.804 | 0.910 | +0.106 (+0.082 to +0.130) |
| **searched rows** (what a review analyses) | 240 | 18,692 | 0.180 | 0.114 | -0.066 (-0.080 to -0.051) | 0.816 | 0.921 | +0.105 (+0.081 to +0.128) |
| forced rows (value head alone) | 240 | 15,884 | 0.186 | 0.133 | -0.053 (-0.066 to -0.040) | 0.794 | 0.894 | +0.101 (+0.075 to +0.126) |
| main-action rows | 240 | 9,174 | 0.183 | 0.126 | -0.057 (-0.071 to -0.043) | 0.805 | 0.905 | +0.100 (+0.076 to +0.125) |

Searched rows by kind of game:

| Rows | Games | Rows | Brier: heuristic | Brier: net | net − heuristic (95%) | AUC: heuristic | AUC: net | net − heuristic (95%) |
|---|---|---|---|---|---|---|---|---|
| net against net | 80 | 6,829 | 0.172 | 0.110 | -0.062 (-0.089 to -0.034) | 0.835 | 0.928 | +0.093 (+0.049 to +0.137) |
| net against SearchAI | 80 | 5,862 | 0.205 | 0.104 | -0.100 (-0.123 to -0.076) | 0.766 | 0.935 | +0.169 (+0.125 to +0.207) |
| SearchAI against SearchAI | 40 | 2,618 | 0.169 | 0.172 | +0.003 (-0.030 to +0.044) | 0.834 | 0.834 | -0.000 (-0.068 to +0.057) |
| net against the net at 16 simulations | 40 | 3,383 | 0.164 | 0.097 | -0.067 (-0.091 to -0.043) | 0.850 | 0.945 | +0.094 (+0.053 to +0.137) |

Searched rows by turn:

| Rows | Games | Rows | Brier: heuristic | Brier: net | net − heuristic (95%) | AUC: heuristic | AUC: net | net − heuristic (95%) |
|---|---|---|---|---|---|---|---|---|
| turns 0-3 | 240 | 1,306 | 0.260 | 0.244 | -0.017 (-0.040 to +0.009) | 0.520 | 0.646 | +0.127 (+0.044 to +0.200) |
| turns 4-7 | 240 | 5,057 | 0.251 | 0.154 | -0.097 (-0.119 to -0.074) | 0.637 | 0.857 | +0.220 (+0.167 to +0.272) |
| turns 8-11 | 240 | 7,266 | 0.152 | 0.096 | -0.056 (-0.073 to -0.039) | 0.869 | 0.944 | +0.075 (+0.048 to +0.103) |
| turns 12+ | 196 | 5,063 | 0.129 | 0.068 | -0.062 (-0.083 to -0.038) | 0.908 | 0.972 | +0.064 (+0.040 to +0.089) |

In words:

- **Over the rows a review analyses, the net's win chance is closer to the result than the heuristic's**: Brier 0.114
  against 0.180, and the interval of the difference is wholly on the net's side. It also orders positions better (AUC
  0.921 against 0.816). Log-loss 0.348 against 0.534; the side it puts above 50% won 82.7% of the time against 72.4%.
- **The heuristic says nothing about the first eight turns.** Through turn 7 its Brier is 0.25 or worse, which is what
  saying 50% every time scores, and its AUC is 0.52 on turns 0-3 and 0.64 on turns 4-7. The net is at 0.154 on turns
  4-7. On turns 0-3 neither is good (0.244 against 0.260, the difference inside its interval).
- **One kind of game is a tie: SearchAI against SearchAI**, 0.172 against 0.169 on 40 games, the interval wide both
  ways (-0.030 to +0.044). Those are the games the heuristic's curve was fitted on (with other lists), played by the
  program that maximises this evaluation; they are also games the net has only seen from one seat (SearchAI is 5% of
  its opponents). The heuristic is nowhere clearly ahead.
- **Searching 96 simulations adds little to the value head for this purpose**: on searched rows 0.114 against 0.119
  for the value head alone (-0.004, -0.007 to -0.002). In net against net it is -0.012 (-0.016 to -0.008); against
  SearchAI it is +0.003 (-0.001 to +0.008).

### Reliability, searched rows

Mean estimate → share of those rows the player went on to win (rows).

| Band | Heuristic | Net |
|---|---|---|
| 0-10% | 6.6% → 8.7% (1,834) | 3.1% → 1.5% (3,420) |
| 10-20% | 15.2% → 23.9% (2,464) | 14.6% → 14.1% (1,387) |
| 20-30% | 24.7% → 38.6% (2,207) | 25.0% → 28.3% (1,188) |
| 30-40% | 34.9% → 48.7% (1,813) | 35.0% → 38.2% (1,085) |
| 40-50% | 44.9% → 51.9% (1,202) | 45.0% → 43.4% (1,082) |
| 50-60% | 55.1% → 56.9% (1,537) | 54.9% → 51.6% (1,132) |
| 60-70% | 65.2% → 63.4% (1,911) | 65.1% → 62.7% (1,279) |
| 70-80% | 75.0% → 78.8% (2,370) | 75.1% → 69.7% (1,379) |
| 80-90% | 85.0% → 92.4% (2,297) | 85.2% → 86.6% (1,843) |
| 90-100% | 92.2% → 99.0% (1,057) | 97.3% → 98.4% (4,897) |

The heuristic's bands are off by 6.9 points on average (weighted by rows), the net's by 2.0. The heuristic's largest
gaps are in the 20-40% bands: a position it calls 25% was won 39% of the time, one it calls 35%, 49%. The net's
largest is its 70-80% band (75% said, 70% won). The net uses the ends far more: 44% of its searched rows are under
10% or over 90%, against 15% of the heuristic's, and those rows came out as it said (1.5% and 98.4%).

### Lost positions

Rows where the estimate is at most 20% (and 10%): rows (games), mean estimate → share won, and the gap in points
(positive: the players won more often than the coach said, so it was too sure of the loss).

| Rows | Heuristic says ≤ 20% | Net says ≤ 20% | Heuristic says ≤ 10% | Net says ≤ 10% |
|---|---|---|---|---|
| all rows | 7,806 (240): 11.8% → 14.0%, +2.1 | 9,266 (238): 6.8% → 4.1%, -2.7 | 3,108 (236): 6.6% → 6.3%, -0.3 | 6,422 (233): 3.3% → 1.1%, -2.2 |
| searched rows | 4,298 (240): 11.6% → 17.4%, +5.9 | 4,807 (237): 6.4% → 5.1%, -1.3 | 1,834 (232): 6.6% → 8.7%, +2.1 | 3,420 (225): 3.1% → 1.5%, -1.6 |
| searched, net against net | 1,685 (80): 11.6% → 13.9%, +2.4 | 1,712 (78): 6.7% → 2.6%, -4.1 | 738 (77): 6.8% → 7.5%, +0.7 | 1,204 (73): 3.4% → 0.8%, -2.6 |
| searched, net against SearchAI | 1,222 (80): 11.5% → 24.4%, +12.9 | 1,572 (80): 5.4% → 5.7%, +0.3 | 527 (80): 6.4% → 13.7%, +7.2 | 1,195 (79): 2.5% → 1.1%, -1.4 |
| searched, SearchAI against SearchAI | 553 (40): 11.7% → 12.5%, +0.8 | 616 (39): 7.3% → 11.4%, +4.1 | 219 (36): 6.4% → 0.9%, -5.5 | 412 (36): 3.7% → 5.3%, +1.6 |
| searched, net against the net at 16 | 838 (40): 11.5% → 17.5%, +6.1 | 907 (40): 6.8% → 4.4%, -2.4 | 350 (39): 6.5% → 8.6%, +2.1 | 609 (37): 3.0% → 0.8%, -2.2 |
| searched, turns 4-7 | 605 (158): 16.6% → 35.0%, +18.4 | 864 (151): 10.7% → 7.1%, -3.7 | 1 (1): 9.6% → 0.0%, -9.6 | 369 (83): 5.1% → 1.9%, -3.2 |
| searched, turns 8-11 | 1,895 (217): 12.1% → 12.4%, +0.3 | 2,167 (210): 5.8% → 4.7%, -1.1 | 663 (113): 6.5% → 7.4%, +0.8 | 1,647 (174): 3.1% → 2.2%, -0.8 |
| searched, turns 12+ | 1,798 (188): 9.3% → 16.8%, +7.5 | 1,729 (180): 4.7% → 4.3%, -0.4 | 1,170 (180): 6.6% → 9.4%, +2.8 | 1,395 (173): 2.5% → 0.3%, -2.2 |

- **The heuristic is too sure of a loss in the rows a review analyses**: where it said 20% or less (11.6% on
  average) the player won 17.4%. Most of that is in two places: turns 4-7, where a position it calls 17% was won 35%
  of the time, and positions of the net against SearchAI (11.5% said, 24.4% won: the net coming back). Over all
  rows the gap is smaller (+2.1) and at 10% or less it is about right (-0.3). So the known fault, "overconfident in
  lost positions", is real for searched decisions and comes from the middle game.
- **The net errs the other way, by less**: where it said 20% or less (6.4% on average) the player won 5.1%; at 10% or
  less, 3.1% said and 1.5% won. In the 4,298 searched rows the heuristic puts at 20% or less, the net says 19.1% on
  average and 17.4% were won.

### What the win chance assumes: both seats play on as this net does

Rows of the 120 games between seats of unequal strength, by the seat to act. Gaps: at ≤ 20%, share won minus estimate;
at ≥ 80%, estimate minus share won. Positive means the coach was too sure.

| Seat | Net says ≤ 20% | Net says ≥ 80% | Heuristic says ≤ 20% | Heuristic says ≥ 80% |
|---|---|---|---|---|
| the net at 96 (the stronger seat) | 639 (25): 9.0% → 27.2%, +18.3 | 4,634 (110): 94.2% → 98.6%, -4.4 | 930 (61): 12.8% → 60.6%, +47.9 | 2,180 (109): 87.4% → 99.7%, -12.3 |
| the net at 16 | 1,338 (32): 7.0% → 1.5%, -5.6 | 489 (13): 91.7% → 91.8%, -0.1 | 1,138 (35): 11.5% → 3.9%, -7.6 | 250 (14): 86.9% → 87.6%, -0.7 |
| SearchAI | 2,918 (79): 5.5% → 0.1%, -5.4 | 216 (16): 87.9% → 26.9%, +61.1 | 1,791 (79): 11.3% → 0.1%, -11.1 | 237 (22): 85.6% → 18.1%, +67.4 |

This is the row to keep in mind when a person's game against the net is reviewed. A win chance is the chance if
both seats play on at this net's level. Where SearchAI stood at 80% or more by the net's count (216 rows in 16
games) it won 27% of the time, because the opponent was a player that beat it 78 times in 80. The same happened to
the heuristic's number (86% said, 18% won). And the stronger seat, at 20% or less by the net's count, still won 27%.
Against the net at 16 simulations the effect is a few points. A review cannot know how strong its reader is; its
costs compare two moves in the same position, which this does not touch.

## 3. Against what I expected

| | Expected | Found |
|---|---|---|
| 1. Brier, all rows | net 0.165 (0.15 to 0.18), heuristic 0.20 (0.18 to 0.22), net lower by 0.02 to 0.05; AUC 0.83 against 0.76 | net 0.123, heuristic 0.183, net lower by 0.060; AUC 0.910 against 0.804. The heuristic is where I put it; the net is better than my range |
| 2. By kind of game | largest gap in net against net; smallest in SearchAI against SearchAI, where the heuristic might lead | largest in net against SearchAI (-0.093 over all rows; net against net -0.056); SearchAI against SearchAI a tie (-0.004, -0.035 to +0.032), as expected |
| 3. By turn | turns 0-3 both 0.23 to 0.25, net ahead by 0.01 or less; turns 12+ 0.10 against 0.15 | turns 0-3: 0.226 against 0.261 (all rows), so the heuristic is worse than 50% every time; turns 12+: 0.074 against 0.129 |
| 4. Lost positions | heuristic at ≤ 10% too sure by 5 points or more; net within 4 points in net against net; the weaker seat of an unequal game wins less than the net says | heuristic at ≤ 10%: -0.3 over all rows, +2.1 on searched rows, so wrong at that threshold; the gap is at ≤ 20% on searched rows (+5.9) and in its 20-40% bands. Net in net against net: -2.9 at ≤ 10% (all rows), -4.9 at ≤ 20%. The weaker seat: yes (-5.6 and -5.4 at ≤ 20%) |
| 5. Search against the value head | better by 0.003 to 0.010 | 0.004 on searched rows (0.002 to 0.007) |
| Addendum: forced rows | the value head clearly worse there, perhaps worse than the heuristic | worse than on searched rows (0.133 against 0.119) and still well ahead of the heuristic there (0.186). The turn-1 number that prompted it was not typical |

The rule written in section 0 for "the evidence says otherwise" is met on the searched rows: the net's interval for
the Brier difference is wholly below zero (-0.080 to -0.051), and in no kind of game and no turn bucket is the
heuristic's interval wholly on its side.

## 4. What this does and does not show

It shows that **the win chance a net review prints for a position is a better forecast of the result than the one the
heuristic review prints**, on new games between the net, SearchAI and a weakened net, on the 20 pool decks, at 96
simulations, for step 307,161.

It does not show:

- **That the net's costs are right.** A review's main output is the gap between two moves. This compares one number
  per position with the result; whether a stated cost predicts what is lost is job J8's check (`docs/open-findings.md`
  F-057), not this one.
- **Anything at 800 or 64 simulations**, the review's defaults on a GPU and on the CPU. Only 96 was run, the budget the
  calibration was fitted at.
- **Games with a person in a seat, or decks outside the pool.** The unequal-seat table is the nearest thing here.
- **An advantage on equal terms.** The net forecasts games it plays in itself (200 of the 240), and its play helps its
  forecasts come true; the 40 games it did not play in are the tie. For a review of a game against this net that is
  the right setting; for a game between two other players the SearchAI line is the honest guide.
- **The calibration for this checkpoint.** The value head's curve is step 258,000's. Uncalibrated, the value head
  scores 0.119 on searched rows (the same as calibrated) and 0.134 against 0.133 on forced rows, so little hangs on it
  here; the review still prints its caution.
- **Independence of rows.** Rows of one game share a result; hence intervals from whole games. 240 games is the
  sample, not 34,576.

**Recommendation.** `tools/review.ts` keeps the hand-tuned evaluation when no net is named: that path needs no
checkpoint, no Python and no server, and it is the only one that works on a machine without them. Whenever a
checkpoint is at hand, the evidence here is for `--evaluator net`: its win chances are closer to results everywhere
except the SearchAI mirror, where the two tie. Making `net` the default (for instance when `runs/<run>/ckpt/latest.pt`
exists) is a decision for the coordinator and Jonathon; this branch does not make it.

## 5. To run it again

```bash
E=~/riftforge-evidence/<date>/<name>
RIFTFORGE_SCHEMA=2 nice -n 19 node --import tsx tools/coach-heldout.ts play --net <step_N.pt> --out $E/games \
  --games 240 --seed0 9100000 --sims 96 --weak-sims 16 --servers 12 --threads 4 --procs 36 --concurrent 2 --device cpu
RIFTFORGE_SCHEMA=2 nice -n 19 node --import tsx tools/coach-heldout.ts report --out $E/games --boot 2000 --write $E/report
```

`play` took 62 minutes with the live run paused (84 threads at nice 19); `report` 9 minutes on one thread (the
resampling). A game whose `rows.json` exists is skipped, so `play` can be started again after an interruption. Use
another `--seed0` for another checkpoint only if the games must differ; the same seeds give the same deals.
