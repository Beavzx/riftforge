# The value: S8 arms and three probes. Protocol and predictions (job J3)

Written 2026-12-23 before any counted number. Nothing here changes the live run, a move, a filter, a reward or the
encoder. Everything runs on the CPU from frozen game files.

- The arms and their rules were written on 2026-12-21: `config/ab-arms-s8.yaml` (its header is the rule text; this file
  does not change it). The review step is S8 of `reports/Riftforge review and strategy 2026-12-21.md`.
- This file adds what that header leaves open: the bundle, the order of work, the checks that can stop the job early,
  the stage-2 trim, the three probes with their reading rules, and my predictions.
- Results go to `~/riftforge-evidence/2026-12-23/j3-value/` and into the bundle. A reader who ran nothing writes the
  verdict from the raw per-game output; this file and the run's tables carry no verdict.

## 1. The question

What limits the value output: on games in the replay window its error was 0.355, on games of the same age that it never
trained on 0.616 (step 254,000, 472 games each; 0.379 and 0.586 at step 256,500, 320 games; CHANGELOG 2026-12-21). The
live run's reading on new positions before training (`fresh_v_mse`) has been 0.58 to 0.59 since step 141,263.

1. Does any S8 arm lower the value error on unseen games by 0.010 or more without costing the policy (rule S), so that
   the January restart (R5) can carry it?
2. What does the value recognise games by (P1), does the recognition follow how often a game was drawn (P2), and does
   it cost anything on unseen games (P3)?

"Value error" everywhere below is the mean of (value - result)^2 over positions, result +1 / 0 / -1 from the side to
act. "Unseen" games are games no arm and no checkpoint trained on. Every interval is a 95% by-game bootstrap (games
are resampled, never positions: the positions of a game share its result).

## 2. Data

One bundle, cut once by `scripts/j3/cut-bundle.sh` (`tools/make-ab-bundle.sh --train-hours 24 --pre-hours 21
--shards-dir ~/shard-archive/epyc-3 --link --frozen-apart`):

- `init.pt`: the newest live checkpoint at least 24 h older than `live.pt`. Every arm starts from it, continuing as
  the live trainer did (raw weights, optimiser state, schedule position, the averaged weights).
- `shards/train`: the game files written between `init.pt` and `live.pt`, replayed in arrival order.
- `shards/pre`: the 21 h of files before that. They fill the 2,000,000-position window as it was at `init.pt`. The
  plan said 18 h; 18 h at the pace before restart 1 is about 1.9M positions, under the window's size, and extra files
  only fall out of the window again, so 21 h is the safe side.
- `shards/test`: the files the trainer's hold-out ledger vouches for (hash-picked, held out when new and kept out
  since), written up to `live.pt`. This is the unseen set every rule is read on. The ledger starts at 03:55 on
  22 December, so every test game is from the bundle's own 34 hours or so.
- `shards/frozen`: the run's frozen held-out set (four-deck games of 2 December), kept apart: it is not part of the
  test set here (`--frozen-apart`). The arms file's header already names the ledger's files as the test games; the
  tool's default would have mixed about 500 four-deck games of three weeks ago into them.
- `live-ckpts/`: hard links to the live run's own checkpoints between `init.pt` and `live.pt` (every 250 steps).
- Shard files are hard links into the archive (a shard file is never rewritten), so the cut copies nothing.

The training window contains restart 1 (2026-12-23 07:18 UTC: `selfplay.concurrentGames 6`, `harness.tsLoader fast`;
the games are the same in kind, there are about 28% more of them per hour afterwards) and a trainer restart at the same
minute. The harness does not model a trainer restart. The validity check says whether that matters.

A later addition, fixed here: when the arms are done, the held-out files written after `live.pt` (from a newer
checkpoint's ledger) are added as the set `late`. No arm trained on them and they are newer than every arm's last
training game. They are reported beside the test set and pooled with it; the rules are read on the test set.

Bundle facts (step numbers, file and game counts) are in section 9, filled in at the cut and committed before the
first score.

## 3. Arms and order of work

The arms are the ten of `config/ab-arms-s8.yaml`, unchanged. Each is run as
`python -m riftzero.abtrain --cpu --train-sample 0 --snap-files <1/16 of the training files> --dose-log` by
`scripts/j3/run-s8.sh` from a frozen checkout of this branch: 12 threads an arm, two arms at a time, nice 19,
`CUDA_VISIBLE_DEVICES=""`, under the heavy-slot lock. Differences from the header's command lines, none of which
changes what an arm trains on (`python/tests/test_ab_j3.py` and a golden run against `main` check the weights):

- `--train-sample 0`: the tool's own "in-window" sample is skipped. It reads every training file into memory to draw
  20,000 positions (about 90 GB and 20 minutes an arm on a 24 h bundle). The probe scorer measures the in-window side
  instead, on a fixed set of files that is the same for every arm.
- `--snap-files`: the published weights are saved 15 times along the way.
- `--dose-log`: the draws per game are counted.

Order:

1. **Reference.** `riftzero.score` on `live.pt`; `init.pt` and `live.pt` on the test set with the probe scorer.
2. **Line A starts the baseline alone.** After its first snapshot (1/16 of the day, about 1,000 steps), the **early
   check**: the snapshot against the live run's checkpoint of the same step, on the test set.
   Stop if their unseen value errors are more than 0.010 apart, or if the snapshot's weights have moved less than half
   or more than twice as far from `init.pt` as the live checkpoint's. This is the cheapest check that can end the job
   (about an hour in instead of twelve). It is weak on purpose: at 1,000 steps both nets are still close to `init.pt`,
   so it catches a harness that trains at the wrong rate or from the wrong state, not a subtle drift.
3. **Line B starts when the early check passes:** A1, then A2. Line A goes on: baseline, then B1, B2.
4. **Validity (the arms file's rule):** the finished baseline must be within 0.005 of `live.pt` on unseen value error.
   If not, everything stops: the harness is wrong and no arm counts.
5. **Probes 1** (section 5) on the stage-1 nets, then the **simulated blitz arms** (section 10, added 2026-12-23
   before anything ran), then **stage 2**, trimmed by rule (below), then **probes 2** and the `late` set.

**Stage-2 trim, decided by `python -m riftzero.probe_read trim` from the stage-1 summary:**

- C1, C2 and E1 always run.
- A3 (A1 and A2 together) runs only if A1 or A2 lowers the unseen value error by 0.005 or more against the baseline
  (point estimate). The header: "only worth running if either helps".
- D1 (twice the passes for the policy, the value's exposure as in A1; judged against A1 by rule T) runs unless A1 is
  itself harmful: A1's unseen value error more than 0.005 above the baseline's, or its policy loss more than 0.003
  above. D1 costs two arms' time, so it runs last.

## 4. Reading rules for the arms

The header's, as `riftzero.score summary` applies them: validity, rule S, rule T, "A1, A2, A3 all within 0.005: the
value is limited by data", "B2 worse than B1 by 0.010 or more with the policy about equal: games are what the value is
short of", and no pass rule for C1 and C2.

Added here, before any number:

- **How games are counted.** The tool keys a game by its game id alone; the probe scorer keys it by file and id (ids
  could repeat after a worker restart). Section 9 records whether any id repeats in this test set. The tool's summary
  is reported as it prints; the probe's table T1 gives every arm's difference with its own key as a cross-check.
- **The instrument cannot answer** when the by-game interval of an arm's value-error difference is wider than ±0.010
  (the bar of rule S is then inside the noise), or when validity fails. Say so and stop; do not read the arms.
- **The `late` set** is a second reading, not a second chance: if an arm meets rule S on the test set and its
  difference on `late` has the other sign with an interval clear of zero, report the arm as unstable, not as a pass.
- A pass is a reason to try the setting in the live run and read the pool panel and value skill afterwards. A better
  number on unseen games is not yet a stronger player (review section 4.5).

## 5. The probes

All scoring by `python -m riftzero.probe` (CPU). Fixed sets of files, written to `<bundle>/probe/sets.json` before any
score: `test` (above); `tw`, every 6th training file; `twS`, every 24th (a subset of `tw`); `pw`, every 24th
pre-window file; `late` (the first 24 h after `live.pt`). Tables by `python -m riftzero.probe_read`.

"In-window" = the set `twW`: positions of `twS` written in the last 12 h before `live.pt`. Every one of them is still
in the window when an arm ends (the window holds at least the last 14 h at today's pace). "Unseen, same age" = the set
`testW`: test positions written in the same 12 h. "Gap" = in-window value error minus unseen same-age value error
(negative: better on trained games).

**P1. Which inputs carry the memory?** `live.pt` scored on both sets with one input group blanked at a time: the
seen-card memory (`kn`), the identity embedding (`cardid`), identity plus text embedding (`cardid_text`), every card
row made the unknown card (`allid`), the battlefields (`bf`), my hand (`hand`), the decklist remainder (`unseen`), the
legends and champions (`legend`), trash and banishment (`grave`), units and gear in play (`board`). The definitions
are in the docstring of `python/riftzero/probe.py`.
Reading rule: a group that closes more than half of the gap while moving the unseen error by less than 0.010 is **the
key**. One that closes a third or more (interval clear of zero) while moving unseen error by less than 0.010 is **a
carrier**. Otherwise: **no group**. A blank that raises the unseen error by more than 0.010 removed something the value
legitimately uses, and what it does to the gap says little: the net is then off the inputs it was trained on.
The same table by turn (0-3, 4-7, 8-11, 12+), unblanked, says where in the game the gap sits.

**P2. Dose.** In the baseline arm every draw of a position into a batch is counted per game. Its final net is scored on
`tw` and `test`.
- Table A: value error by when the game was written, beside unseen games of the same two hours. Dose and age move
  together here, so this is a description.
- Table B, the test: within one shard file (8 games that arrived together and sat in the window for the same steps)
  the draws differ only by the sampler's luck. The slope of a game's value error on its draws per position, file means
  removed, is the effect of drawing a game more often on that game's own error.
  Reading rule: slope interval wholly below zero: the net's advantage on trained games comes from repeated exposure to
  that game. Interval including zero: the gap is not explained by the draws (look for a leak or a selection effect
  before believing any gap number).
- Table C: games that left the window, by how long ago: how fast the memory fades.

**P3. Harm.** For every arm's final net: in-window error, unseen same-age error, the gap, the unseen error on the
whole test set against the baseline, the calibration slope of the result on the value over unseen positions, and the
error a straight-line rescaling of the value would remove.
Reading rule, on the arms whose gap is at least a third smaller than the baseline's: if their unseen error is lower by
0.010 or more with the interval below zero, **memorising harms** at today's dose. If it is within ±0.005, memorising is
**harmless recall** at today's dose. Anything else: **not resolved**. A calibration slope below 0.95 on unseen games
with a rescaling gain of 0.005 or more would say the value is over-confident on new games (the cheap form of harm).

**F. Free readings** from the game files alone: the value the playing net gave each position before its search (`v0`;
no net has trained on a game it is still playing) and the search value `q`, both against the result, on the test set
and on `tw`. If `v0`'s error on test games differs from its error on training-file games of the same hours by more
than their intervals allow, the held-out files are not a fair sample and every unseen number needs that caveat.

**At most one extra arm** may be proposed from the probes after stage 1, with its pass rule written before it runs. It
is added to this file as a dated section, not to the arms file. (Section 10 is not that arm: it was asked for by the
coordinator and written before anything ran.)

## 6. Predictions (written before the cut)

My honest expectation is that the value is close to what this data supports and that no arm meets rule S.

| What | Prediction | Range (about 80%) | Would prove it wrong |
|---|---|---|---|
| Validity: baseline minus `live.pt`, unseen value error | within 0.003 | -0.004 to +0.004; 85% that it is within 0.005 | outside ±0.005 |
| By-game interval of an arm's value difference | ±0.004 to ±0.007 | | wider than ±0.010: the instrument cannot answer |
| `live.pt`: in-window value error, last 12 h | 0.37 | 0.33 to 0.42 | |
| `live.pt`: unseen same-age value error | 0.60 | 0.57 to 0.63 | |
| `live.pt`: gap | -0.23 | -0.28 to -0.17 | a gap above -0.10 |
| A1 minus baseline, unseen value error | -0.005 | -0.018 to +0.005; 30% that it meets rule S | |
| A1 minus baseline, policy loss | -0.001 | -0.004 to +0.002 | worse by more than 0.003 |
| A1's gap | about half the baseline's | 35% to 70% of it | unchanged gap |
| A2 minus baseline, unseen value error | -0.004 | -0.014 to +0.004; 15% rule S | |
| B1 minus baseline, unseen value error | -0.001 | -0.008 to +0.006 | |
| B2 minus B1, unseen value error | +0.003 | -0.004 to +0.012; 12% that it is +0.010 or more | +0.010 or more (the review's prediction) |
| C1 (3e-5) minus baseline | value -0.003, policy -0.004 | value -0.010 to +0.003; policy -0.008 to -0.001 | policy not better |
| C2 (2e-4) minus baseline | value +0.008, policy +0.008 | value +0.002 to +0.018; policy +0.003 to +0.014 | either better |
| E1 minus baseline | value 0.000, policy 0.000 | ±0.003, ±0.002 | value better by 0.005 |
| D1 minus A1, policy loss | -0.004 | -0.010 to +0.002; 30% rule T | |
| A3, if it runs | about 0.8 of A1's plus A2's change | | |
| P1 | no group is the key, none a carrier | 10% a key, 20% a carrier (`kn` or `grave` the likeliest) | any group closing half the gap with unseen error moved under 0.010 |
| P1, `allid` | closes 50-90% of the gap and raises unseen error by more than 0.05 | | |
| P1, `cardid` | closes under 20% (the text columns still name the card) | | |
| P1 by turn | the gap is widest on turns 0-3 (about -0.35) and narrowest on 12+ (about -0.10) | | the reverse |
| P2 slope, games in the window | -0.20 per draw per position | -0.40 to -0.08, interval below zero | interval including zero |
| P2 slope, games that left | -0.08 | -0.20 to 0.00 | steeper than in the window |
| P2 table C | half the advantage is gone within 600,000 newer positions | | no fading |
| P3 | harmless recall: A1 shrinks the gap by a third or more and moves unseen error by under 0.010 | 55% harmless, 25% harms, 20% not resolved | |
| P3 calibration, baseline | slope 0.96; a rescaling removes under 0.004 | slope 0.92 to 1.00 | slope under 0.90 |
| F: `live.pt` minus `v0` on test games | -0.003 | -0.012 to +0.006 | `live.pt` better by 0.02 |
| Overall | no arm meets rule S: "limited by data; stop tuning the value loss" | 60% | |

Why I expect this: one result is shared by about 34 positions and each position is drawn 1.5 times, so the value sees
each result about 50 times. Fitting those results is cheap for the net and shows up as the gap. Whether it also
damages what the net says about new games is a separate matter: the 7 December run (1.5 extra passes made unseen value
worse by 0.024, interval 0.007 to 0.040) says it can; the usual experience with this kind of training says the two
mostly coexist. A1 quarters the value's exposure, which should shrink the gap a lot. If the unseen error does not
follow, the gap was recall, and the lever is more games, not a different loss.

## 7. Stop rules

- The early check fails, or validity fails: stop, report, no arm is read.
- The thermal guard's newest line is over 3 minutes old or the memory modules read 74 °C or more: every process of the
  job sleeps until the reading is back under 71 °C; two hours without that: stop.
- Memory available under 25 GB, or disk under 60 GB free: stop.
- Another job waits for the heavy slot: the arms sleep, the slot is handed over, and the arms resume when it comes
  back (an arm holds about 70 GB of memory while it sleeps).
- `touch ~/riftforge-evidence/2026-12-23/j3-value/STOP` ends it within a minute.

## 8. What is not tested here

- Whether a better unseen value number makes a stronger player. That is the pool panel's job after a restart.
- A trainer restart inside the day (the harness trains through it).
- Longer horizons: an arm runs one day of games from a net trained for 280,000 steps with today's settings. A setting
  whose benefit needs many days will look neutral here.
- `valueSampleFrac` below 1 also quarters the value's pull on the shared layers. A1 cannot separate "the value sees
  each result less often" from "the shared layers hear less from the value".

## 9. Bundle facts

Cut on 2026-12-23 at 10:11 UTC, as soon as the live checkpoint's ledger vouched for 2,000 test games (the brief's floor;
the plan hoped for 3,000 a day later, and the `late` set makes up the difference afterwards). Counts only; nothing was
scored to write this section. Bundle: `~/ab-bundles/s8-282000/ab-epyc-3-282000`.

- Cut 2026-12-23 10:11:05 local from commit 35d126b; `init.pt` = step 266000 (2026-12-22 09:50 UTC), `live.pt` = step 282000 (2026-12-23 10:08 UTC): 16000 live steps between them.
- Files: train 10573, pre 8171, test 250 (all 250 from the hold-out ledger of 250 names), frozen 71 (apart). Hard links: True.
- Test set: 2000 games, 64677 positions, written 2026-12-22 03:55 to 2026-12-23 10:06 UTC; 816 games in the last 12 h. Positions by opponent kind: {3: 1747, 0: 62930}.
- Game ids that occur in two test files (the tool's by-game bootstrap counts each such pair as one game): 0 of 2000 ids.
- train: about 2.75M positions (260 a file over a sample of 40 files); so about 16093 steps for a full arm (1.5 x positions / 256).
- pre: about 2.08M positions (254 a file over a sample of 40 files); the window holds 2.0M.
- Training files written after restart 1 (07:18 on 23 December): 1528 of 10573.
- Snapshots every 661 training files; live checkpoints linked: 66.
- The bundle's own settings (what the baseline arm runs): maxSampleReuse 1.5, valueWeight 1, valueSampleFrac 1,
  valueTargetQ 0.25, hidWeight 0.2, cosine from 3e-4 to step 400,000 (about 8.9e-5 falling to 8.2e-5 over these steps),
  window 2,000,000, weight average 0.999, bfSwapProb 0.5, valueSelfPlayOnly false (R2 is not deployed).
- Time: 0.36 training steps a second on 12 idle-priority threads beside the live run (measured on 120 steps, and the
  same per thread at 6 and 8 threads). A full arm is about 12.4 hours, B1 and B2 about 6.2 each, D1 about 25. Stage 1
  is two lines of about 25 hours; stage 2, if nothing is trimmed, two lines of about 37 hours.
- **Correction to section 4, made before any score:** I expected game ids to repeat across test files after a worker
  restart. They do not in this test set (0 of 2,000), so the tool's by-game bootstrap counts every game once here and
  no fix is needed. The probe's key (file and id) stays; it gives the same games.

## 10. Simulated blitz arms (added 2026-12-23 10:30 UTC, before the run had started; nothing had been scored)

Asked by the coordinator: idea N1 of `reports/Ideas beyond the plan 2026-12-23.md` ("blitz games for the value": idle
CPU threads play whole games with no search and give the value a few value-only rows per game, about four times the
independent results per hour). Its cheap check passed there (the live value predicts no-search games about as well as
search games). The question for this harness: **do extra independent game results, given as a few value-only rows per
game, lower the value error on unseen games?**

**What the harness can and cannot do.** It cannot test blitz games: none exist, and playing them is N1's own build.
It can test the idea's premise with the bundle's own games standing in: an arm trains in full on a share of the games
and gets the rest of the games as 4 value-only rows each (the observation and the result, an all-zero policy target,
the policy flag cleared: the row kind `selfplay.opponents.bestValueTargets` writes). Built for this: the arm key
`valueOnlyRows` in `python/riftzero/abtrain.py` (off by default; the golden weights against `main` are unchanged).
The stand-in games were played with the full search and come from the same stream, so this is the kindest case for
the idea. A null here is strong evidence against N1. A pass says only that the premise holds and the generator is
worth building; it does not say no-search games are as good.

**Arms** (`config/ab-arms-s8-blitz.yaml`, run after probes 1, two at a time like every arm):

| Arm | Trains on | Results against its reference | Reference |
|---|---|---|---|
| `NH_blitz4` | half the games in full (the same games as B2) + 4 value-only rows from each other game | 2 times, for about 6% more rows | `B2_half_games` (stage 1) |
| `NQ_quarter_games` | a quarter of the games, all their positions | | |
| `NQ_blitz4` | the same quarter in full + 4 value-only rows from each other game | 4 times, for about 37% more rows | `NQ_quarter_games` |
| `NQ_quarter_positions` | every game, a quarter of its positions (policy targets included) | 4 times, for the same rows | `NQ_quarter_games` |

`NQ_blitz4` is N1's own proportion (four times the results). `NQ_quarter_positions` is the control that separates
"more independent results" from "more rows": it has the same rows and steps as its reference. The quarter arms take
about 4,000 to 5,500 steps (3 to 4.5 hours each), `NH_blitz4` about 8,500 (6.5 hours): about 10 hours for the phase.

**Reading rule** (rule S of the S8 header against the named reference; read on the test set, `late` as in section 4):

- `NQ_blitz4` or `NH_blitz4` lowers the unseen value error by 0.010 or more, interval wholly below 0, policy loss not
  higher by more than 0.003: **the premise holds**. Extra independent results help the value even as a few value-only
  rows a game; N1's generator is worth building and its own arm then tests real no-search games.
- Both within 0.005 of their references: **the premise fails at this horizon**. With search-quality games standing in,
  two and four times the results do not move the value in a day of training. Real blitz rows cannot be expected to do
  better; drop N1 or defer it behind the settings that did move the value.
- Anything else: **not resolved**; say which arm moved and by how much.
- `NQ_quarter_positions` against `NQ_quarter_games` is the B1-against-B2 question at four times the contrast; it is
  reported, with the same 0.010 bar, and has no decision of its own.
- Caveat that goes with every reading: the references are thinned runs (a half or a quarter of the day's games), not
  the live run with blitz rows added on top. A gain when games are made scarce need not carry over to today's supply.

**Predictions.**

| What | Prediction | Range (about 80%) |
|---|---|---|
| `NH_blitz4` minus `B2`, unseen value error | -0.002 | -0.008 to +0.004; 8% that it meets the rule |
| `NQ_blitz4` minus `NQ_quarter_games` | -0.004 | -0.012 to +0.003; 15% that it meets the rule |
| `NQ_quarter_positions` minus `NQ_quarter_games` | -0.004 | -0.012 to +0.004 |
| Policy loss, each blitz arm against its reference | 0.000 | ±0.002 |
| `NQ_quarter_games` minus baseline, unseen value error | +0.004 | -0.004 to +0.012 |

I expect "the premise fails at this horizon" (about 60%), for the same reason as section 6: a net trained for 280,000
steps moves little in one day whatever it is fed, and what limits the value looks like the noise in a result given
the position, which more results average out only slowly.

**Marks for the windows** (from the coordinator, 2026-12-23): the live run restarts once more today with
`selfplay.evalCache` (no rule change). That restart falls inside the `late` set's 24 hours (10:08 on 23 December to
10:08 on 24 December), not inside the bundle. The write-up names its step from `runs/epyc-3/events.jsonl`. The first
150,000 positions after a trainer start are not held out, so `late` has a gap of about an hour there. Also from the
coordinator: the GPU is now what limits the live run (91-98% busy at 10:06 UTC), so the CPU these arms take costs the
live run less than the 6% measured on 7 December.

## 11. The GPU window (added 2026-12-23 15:10 UTC; no arm had finished and no arm's score had been seen)

Jonathon approved pausing the live run for offline tests. This job has the box's one GPU (RTX 3060 Ti, 8 GB) for about
12 hours from about 10:30 UTC on 24 December. What had been seen when this was written: the reference (`live.pt` on the
2,000 test games: value error 0.6113, policy loss 0.6955) and the CPU run's early check (baseline snapshot against the
live checkpoint at step 267,000: value error apart +0.0010, interval -0.0015 to +0.0033; weights moved 3.335 against
3.332 from `init.pt`; pass). The CPU baseline was at step 3,750 of about 16,100.

**What the window is for.** At the CPU's pace (0.27 steps a second an arm with two arms running, slower than the 0.36
measured alone) stage 1 ends at about 21:00 on 24 December, and the probes, the simulated blitz arms and stage 2 would
take about 70 hours more. On the GPU an arm should take well under two hours (the live trainer did 4.4 steps a second
on this card while sharing it with the inference servers; *write-up*, review section 5.3). So:

- **The CPU run** goes on and finishes stage 1 as written above (baseline, A1, A2, B1, B2: the instrument the rules
  were written for). Its later phases are not run on the CPU if the window covers them: when the CPU run reaches its
  blitz phase and the window has scored the blitz arms and stage 2's unconditional arms, the window's script writes
  the CPU run's STOP file. If the window does not cover them, the CPU run goes on as planned.
- **The GPU** (`scripts/j3/gpu-window.sh`, arms into `<bundle>/ab-gpu`) trains, from one queue, up to two arms at a
  time: its own baseline first and alone, then B2, A1, NH_blitz4, E1, NQ_quarter_games, NQ_blitz4,
  NQ_quarter_positions, C1, A2, C2, A3 and D1 (by section 3's trim rule, on this set), B1. An arm is not started if
  it cannot finish before the stop. The same code as the CPU run (`abtrain.py`, the arms files: unchanged since
  457d6f0); on a GPU it uses bf16 mixed precision and TF32, which is what the live trainer uses.
- **The idle CPU cores** (the live run is paused) do the probe scoring, up to three processes of 24 threads: the
  `late` set, P1 on `live.pt`, P2 / P3 / T0 for the CPU run's finished arms, and every GPU arm as it finishes (into
  `<bundle>/probe-gpu`). Everything is scored by the same CPU scorer in 32-bit floats, whatever trained it.
- **Stops.** Nothing touches the GPU before `~/riftforge-evidence/2026-12-24-gpu-window/GO` exists and every other
  process has let go of it. A CUDA smoke on a 70-file slice first. The GPU baseline's first snapshot against the live
  checkpoint of the same step (as section 3's early check), and the finished GPU baseline within 0.005 of `live.pt`:
  either failing stops the GPU arms. A hard stop at the window's hours (default 11.5, never over 12): every process is
  killed and `DONE` is written once none of them has the GPU open. It also leaves at once if the live trainer or an
  inference server of `runs/epyc-3` appears.

**The GPU set is its own set.** A GPU arm is judged against the GPU baseline (or its named reference in the GPU set)
by the rules of sections 4 and 10. Stage 2 and the simulated blitz arms will exist on the GPU only.

**Stage 1 will exist twice** (CPU in 32-bit floats, GPU in the live trainer's arithmetic; the same data and the same
batches). That is a replication the plan did not have, and a first look at how far two runs of one arm land apart,
which the by-game interval does not cover (it covers which test games were drawn). Reading rules, fixed now:

- An arm of stage 1 **meets rule S** only if it meets it in both sets. Met in one set and, in the other, the same sign
  with at least half the bar (-0.005): **met once, not confirmed**; say so and do not adopt on it. Otherwise **not met**.
- **Run-to-run spread** = the largest |GPU run minus CPU run| in unseen value error over the arms trained twice
  (table R of `probe_read rep`). A difference of a GPU-only arm (stage 2, blitz) from its reference that is smaller
  than twice that spread is reported as **inside the run-to-run spread**, whatever its by-game interval says.
- If the two baselines differ by more than 0.005 in unseen value error, the two sets are not comparable: each is read
  alone and the report says so first.

**Predictions.**

| What | Prediction | Range (about 80%) |
|---|---|---|
| GPU speed, one arm alone | 6 steps a second | 3.5 to 10 (a full arm in 27 to 77 minutes) |
| Two arms at once fit in 8 GB | yes | 80% |
| GPU baseline minus `live.pt`, unseen value error | within 0.003 | 85% within 0.005 |
| GPU baseline minus CPU baseline, unseen value error | 0.002 apart | 0 to 0.005 |
| Run-to-run spread over the arms trained twice | 0.004 | 0.002 to 0.008 |
| The queue finishes inside the window | all but D1 | 60% everything, 30% all but D1 or B1 |

If the spread comes out near the top of that range, rule S's bar of 0.010 is only two or three spreads wide, and a
single run of an arm cannot carry an adoption on its own; that would be a finding about the instrument.

**What is not tested by it.** The GPU arms' data pacing follows positions as before; only the arithmetic differs. A
replicate here shares its batches with the CPU run, so the spread it shows is a floor: runs with different batch
draws would differ at least as much.

## 12. The CPU run stopped at validity; three instrument arms (added 2026-12-24 13:50 UTC, inside the GPU window)

**What had been seen when this was written:** the two baselines and nothing else. No other arm of either set had been
scored.

| Baseline | Unseen value error (2,000 test games, 64,677 positions) | Minus `live.pt` (0.6113) | By-game 95% interval of that difference | Policy loss (`live.pt` 0.6955) |
|---|---|---|---|---|
| CPU run, 32-bit floats, finished 01:57 on 24 December | 0.6061 | -0.0051 | -0.0130 to +0.0027 | 0.6973 |
| GPU run, bf16 (the live trainer's arithmetic), finished 13:42 | 0.6139 | +0.0026 | -0.0058 to +0.0104 | 0.6974 |

- **The CPU run stopped itself by the rule** (the baseline 0.0051 from `live.pt`, 0.0001 over the bar) and killed A1 at
  step 15,750 of about 16,100. By the rule as written no CPU arm counts. A1's snapshots survive (the last at 15/16 of
  the day).
- **The GPU baseline passed** the same rule and the early check (+0.0007, interval -0.0017 to +0.0029), so the GPU set
  is now the only full set, and stage 1 will not exist twice as section 11 expected.
- **Two predictions of mine were wrong.** The by-game interval of a difference between two trained nets is about
  ±0.008 on these 2,000 games, not ±0.004 to ±0.007. And the two baselines are 0.0078 apart, outside my 0 to 0.005.
  Section 11's rule applies: the two sets are not comparable and each is read alone.
- **What that means for the rules.** The validity bar of 0.005 is smaller than what 2,000 test games can resolve
  between two nets (the CPU baseline's interval includes zero), and rule S's bar of 0.010 is about one interval
  half-width. The `late` set (335 more files, about 2,680 games) is therefore not an extra any more: differences are
  reported on the test set, as the rules say, and on test and `late` pooled, and the report gives both for every arm.

**The question this section adds:** are the two baselines apart because 32-bit training gives a better value than
bf16, or because any two runs of one arm land this far apart? Three arms in the GPU queue, after C2 and before the
conditional arms, in `config/ab-arms-s8-blitz.yaml` (the running script reads arms whose names start with N from that
file; the file in the frozen checkout was replaced by this commit's, whose other arms are unchanged):

| Arm | What | Reads on |
|---|---|---|
| `Nrep_baseline` | the baseline again, learning rate higher by one part in a million (the last bits of every update differ, nothing else) | the GPU baseline |
| `Nrep_A1` | A1 again, perturbed the same way | A1 of the GPU set |
| `Nfp32_baseline` | the baseline in 32-bit floats on the GPU (`ampDtype: fp32`; may not fit the card's memory, in which case it is reported as not run) | the GPU baseline |

**Reading rules.**

- **Run-to-run spread** (replaces section 11's definition, which needed arms trained on both devices): the larger of
  |`Nrep_baseline` minus baseline| and |`Nrep_A1` minus A1| in unseen value error, on test and `late` pooled.
  A GPU arm's difference from its reference that is smaller than twice that spread is reported as **inside the
  run-to-run spread**, whatever its by-game interval says.
- **A1's effect twice:** A1 minus baseline and `Nrep_A1` minus `Nrep_baseline`. Rule S is **met** for A1 only if both
  meet it; one meets it and the other has the same sign with at least half the bar: **met once, not confirmed**.
- **Precision:** `Nfp32_baseline` lower than the GPU baseline by more than twice the spread, with its by-game interval
  (pooled) below zero: **32-bit training gives a better value**, and that becomes a candidate setting with its own cost
  (time and memory on the card) to be measured. Within twice the spread: **the CPU baseline's 0.0078 is run-to-run
  spread, not precision**.
- The CPU set is reported for what it has (its baseline, the dose log, the probes on its baseline, A1's 15/16
  snapshot against the baseline's 15/16 snapshot), marked as a set that stopped at validity.

**Predictions.** `Nrep_baseline` against the baseline: 0.004 apart (0.001 to 0.009). `Nrep_A1` against A1: the same.
`Nfp32_baseline` minus the GPU baseline: -0.001 (-0.008 to +0.006); I give 25% to "32-bit training gives a better
value" and 30% to the arm not fitting in memory. A1's two readings of its effect differ by 0.004 (0.001 to 0.010).

**Cost.** About 36 minutes each for the two replicates and about an hour for the 32-bit arm, inside the window's
hours (the queue would otherwise have ended about 4.4 hours before the hard stop). The hard stop and the `DONE` file
are unchanged.
