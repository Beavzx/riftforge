# The value after A1: protocol and predictions (job S9)

Written 2026-12-27 14:30 UTC, before any arm ran. Nothing here changes the live run, a move, a filter, a reward or the
encoder. Everything runs on the CPU from J3's frozen game files. Results: `docs/ai/value-s9-read.md`.

## 1. The question

The live run has trained the value on a quarter of each batch (`train.valueSampleFrac: 0.25`, J3's arm A1) since
restart 2c (2026-12-26 20:20 UTC). What is the next value-training change worth trying on top of it?

1. How far apart do two separately trained A1 nets land (the real run-to-run spread)? J3's replicates shared their
   batches and their card-identity dropout draws and landed 0.0000 apart, which says nothing about it.
2. Does `valueTargetQ: 0.5` add to A1? (J3's A3, one run: -0.0073 pooled against A1.)
3. Is an eighth (`valueSampleFrac: 0.125`) better than a quarter? (Never run alone.)

"Value error" is the mean of (value - result)^2 over positions of unseen games. Every interval is a by-game 95%
bootstrap of the paired difference on the same positions. Negative is better.

## 2. Data

J3's bundle, unchanged: `~/ab-bundles/s8-282000/ab-epyc-3-282000` (`docs/ai/value-s8-protocol.md` sections 2 and 9).
Every arm starts from the live checkpoint at step 266,000 and trains on the same 24 hours of games (10,573 files, about
2.75M positions, about 16,100 steps). Read on the same unseen games J3 used:

- **test**: 2,000 games, 64,677 positions, written during the bundle's hours.
- **late**: 2,680 games, 87,159 positions, written in the 24 hours after it.
- **pooled**: both. Rules are read on pooled, with the interval, and test and late are shown beside it (J3's read,
  verdict 9: 2,000 test games alone cannot resolve 0.005 between two nets).

J3's own nets are read from its scores, not retrained: the GPU A1, A3, D1 and baseline (`probe-gpu`), and the stopped
CPU run's baseline and A1 snapshots (`probe`). New arms go to `ab-s9`, their scores to `probe-s9`, in the same bundle.

## 3. Arms

`config/ab-arms-s9.yaml`. The baseline is A1, and every arm has **seed 9** (the bundle's is 1).

| Arm | Setting | Read against |
|---|---|---|
| `S9_A1` | `valueSampleFrac` 0.25: A1 again, another seed | J3's A1 (the spread); it is the baseline of the others |
| `S9_A1_q05` | A1 and `valueTargetQ` 0.5 (live: 0.25) | `S9_A1` |
| `S9_vsf0125` | `valueSampleFrac` 0.125 | `S9_A1` |
| `S9_vsf05` | `valueSampleFrac` 0.5 (the bracket) | **not run**: see below |

**What a seed changes** (new arm key `seed`, `python/riftzero/abtrain.py`): which positions fill each batch, the
card-identity dropout draws, the battlefield-slot swaps and which rows of a batch the value trains on. So `S9_A1` and
J3's A1 are two separately trained nets. The scorer does not read the seed.

**Why three arms.** Measured here today beside the live run (J3's mini bundle, 40 steps): three arms at once on 5
threads each take 0.152 steps a second each, so 29.4 hours for the day's 16,093 steps; four on 4 threads each take
0.126, so 35.5 hours. The brief gives about 30 hours and puts 0.5 last. J3's B1 (half the positions of every game, which
also halves each result's exposure) was 0.016 worse than A1 pooled, so 0.5 being better than 0.25 is the least likely
of the open questions.

**The other arms share the S9 A1's batches** (same seed). That is deliberate: an arm against the S9 A1 is then a
paired reading of one setting, as J3's arms were against its baseline. What a shared seed cannot show is how much of
a difference would survive another seed; that is what the spread and rule N's bar are for (section 5).

## 4. How they run, and the checks

`scripts/s9/run-s9.sh` from a frozen copy of the branch (`~/riftforge-evidence/2026-12-27-s9-value/code`).

- **One window for the three arms** (`python/riftzero/abshare.py`, new). An arm alone holds the 2M-position window,
  about 70 to 90 GB. Arms with one seed draw the same batches, so one process keeps the window and makes each batch
  once, and one process per arm trains on it. Both halves are `abtrain`'s own code, split at the batch.
- **Limits.** CPU only (`CUDA_VISIBLE_DEVICES=""`). Three arms of 5 threads, plus one thread for scoring while they
  train; the process that makes the batches sleeps nearly all the time (16 busy threads). Everything at nice 19. The
  job stops itself under 60 GB of memory available or 60 GB of disk, sleeps while the memory modules read 74 °C or
  more (the brief's limit is 80) or the sensor log is over 3 minutes old, and holds the heavy slot.
  `touch ~/riftforge-evidence/2026-12-27-s9-value/STOP` ends it.

Checks, each able to stop the job:

1. **Golden** (before anything else): on J3's mini bundle, two arms trained alone by `abtrain` and the three trained
   together, 30 steps, the same thread count. The weights and snapshots must be equal bit for bit.
   `python/tests/test_ab_s9.py` checks the same on a synthetic bundle, with the dose log.
2. **Early check** (about 2 hours in): the S9 A1's first snapshot (1/16 of the day) against the same snapshot of J3's
   CPU A1 (the same arm in the same arithmetic, seed 1). Stop if the weights moved less than half or more than twice as
   far from `init.pt`, or if the unseen value errors on the test set are more than 0.010 apart. Weak on purpose, as
   J3's was: it catches training at the wrong rate or from the wrong state.
3. **Validity** (at the end; it stops nothing, it says whether the arms count). Both on pooled:
   - |`S9_A1` minus J3's GPU A1| at most **0.011**. That is three times 0.0036, the pooled distance between J3's two
     separately trained baselines, the only real spread measured so far. Not 0.005: that was smaller than the distance
     between two good runs and stopped one.
   - `S9_A1` minus J3's GPU baseline at most **-0.019** (half of A1's -0.0372), interval below zero: the S9 A1 must
     show A1's effect.
   If either fails, the read says so first and no arm is judged.

## 5. Reading rules

**Spread S** = the largest pooled |difference| in value error among these pairs of one arm trained twice:

- `S9_A1` against J3's GPU A1, at the end (other seed, other device);
- the two at 15/16 of the day;
- `S9_A1` against J3's CPU A1 at 15/16 (other seed, same device; J3's CPU A1 was stopped there);
- J3's two baselines (0.0036) and J3's two A1 nets at 15/16 (0.0011), from its read.

**Rule N (worth the next restart).** An arm beats A1 beyond the spread when, against `S9_A1`:

1. its pooled value error is lower by at least **the larger of S and 0.005**, and
2. the by-game interval of that difference is wholly below zero, and
3. the difference on late alone is also below zero, and
4. its pooled policy loss is not higher by more than 0.003.

Point 1 means the arm also beats J3's A1 on the point estimates, whichever of the two A1 nets came out better.
An arm that meets 1, 2 and 4 with late above zero, interval clear of zero, is **unstable**, not a pass. 0.005 is the
smallest gain I would restart the live run for.

**One recommendation.**

- Neither arm meets rule N: **nothing beats A1 beyond the spread.** Keep A1; say what the instrument could and could
  not resolve.
- One meets it: that one.
- Both meet it: the one with the lower pooled value error, if the interval of the difference between the two arms is
  clear of zero. Otherwise `valueTargetQ: 0.5`: it will then have been measured twice with different seeds and
  devices (J3's A3 against A1, and here), and restart 2c already named it as the next step. One change, not both: A1
  with both on top was not run.

**The gate for the live change**, in restart 2c's form: mean `fresh_v_mse` over the 24 h starting 24 h after the
restart at most the mean of the 24 h before it minus g, and mean `fresh_pi_ce` not higher than before by more than
0.003. g = half the arm's gain on late (2c's 0.015 was half of A1's 0.030). Both numbers are measured against the game
result, so `valueTargetQ` does not change what they mean. A caution fixed now, from `runs/epyc-3/metrics.jsonl` read
today: in the four quiet days from 18 December 20:20 UTC the 24-hour mean of `fresh_v_mse` moved by about 0.002 from one day
to the next (0.5935, 0.5900, 0.5905, 0.5901), and in the four days before restart 2c it was falling by about 0.004 a
day (0.5815, 0.5758, 0.5743, 0.5700). If g comes out under 0.004, a one-day threshold cannot tell the change from an
ordinary day, and the recommendation will give the gate that can be read honestly instead of a number the drift would
pass by itself.

## 6. Predictions

| What | Prediction | Range (about 80%) |
|---|---|---|
| Training time | 29.4 h for the three | 28 to 33 h |
| Golden | equal | 90% |
| `S9_A1` and J3's GPU A1, pooled | 0.003 apart | 0.000 to 0.008 |
| The same on test / on late | 0.005 / 0.002 apart | 0 to 0.012 / 0 to 0.007 |
| `S9_A1` and J3's CPU A1 at 15/16, pooled | 0.003 apart | 0.000 to 0.008 |
| Spread S | 0.0045 | 0.0036 (it cannot be less) to 0.009 |
| Validity | passes | 90% |
| `S9_A1` minus J3's GPU baseline, pooled | -0.036 | -0.044 to -0.028 |
| `S9_A1_q05` minus `S9_A1`: pooled / test / late | -0.006 / -0.007 / -0.005 | -0.010 to -0.002 pooled |
| `S9_A1_q05`: policy loss, pooled | +0.0002 | -0.001 to +0.0015 |
| `S9_A1_q05` meets rule N | 50% | |
| `S9_vsf0125` minus `S9_A1`: pooled / test / late | -0.006 / -0.009 / -0.004 | -0.014 to +0.002 pooled |
| `S9_vsf0125`: policy loss, pooled | 0.000 | ±0.002 |
| `S9_vsf0125` meets rule N | 45% | |
| Interval half-width of an arm's pooled difference from `S9_A1` | ±0.003 | 0.002 to 0.004 |
| `S9_vsf0125`'s gap between games it trained on and unseen games | 65% of `S9_A1`'s | 45% to 85% |
| `S9_A1_q05`'s gap | 75% of `S9_A1`'s (J3: A3 -0.050, A1 -0.067) | 55% to 95% |
| The two arms against each other, pooled | within 0.004 | 55% that Q 0.5 is the lower |
| At least one arm meets rule N | 65% | |

Why: J3's arms show each halving of the value's exposure closing about a third of the gap between trained and unseen
games (baseline -0.154, half -0.099, quarter -0.067), with less gained each time, so an eighth should give about a
fifth of what A1 gave. Against that, 32 rows a batch is a noisy value gradient and a weaker pull on the shared layers.
For Q 0.5 the only evidence is A3 against A1 in one run, -0.0073; I expect it to hold at a slightly smaller size. My
record on this value is poor (J3's predictions were wrong on the headline by a factor of nine), so the ranges are wide.

## 7. What is not tested

- Strength. No game is played with any arm's net.
- More than one day of training. An eighth pulls half as hard on the shared layers as a quarter; `valueTargetQ` 0.5
  trains the value half on the search's own estimate, which the value itself feeds. Neither long-run effect can show
  in a day from a frozen stream of games.
- `valueSampleFrac` 0.5, A1 with both changes together at an eighth, and the simulated blitz rows on top of A1.
- Each new arm is one run with one seed. Only A1 will have been trained with two seeds.
