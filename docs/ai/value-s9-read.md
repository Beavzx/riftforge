# The value after A1: what the S9 arms found (read of 2026-12-28)

**The answer.** Both candidates beat A1 by about 0.006 on unseen games, beyond the run-to-run spread, and they are
level with each other. The one to try next in the live trainer is **`train.valueTargetQ: 0.5`** (from 0.25): it has
now been measured twice with different seeds and devices (-0.0073 in J3's run, -0.0063 here) and costs the policy
nothing. `valueSampleFrac: 0.125` gains the same (-0.0061) with a small policy cost (+0.0009), and is the candidate
after it.

Protocol and predictions, written before the arms ran: `docs/ai/value-s9-protocol.md`. Full tables:
`docs/ai/value-s9-read-tables.md` (made by `tools/s9-read.py`). Evidence: `~/riftforge-evidence/2026-12-27-s9-value/`.

## What was run

- J3's bundle: every arm starts from the live checkpoint at step 266,000 and trains on the same 24 hours of games
  (16,004 steps). Three arms, all with seed 9 (J3's had seed 1), trained together on the CPU in 27.3 hours.
- **All numbers are on unseen games**, the same ones J3 read: test (2,000 games), late (2,680 games written in the 24
  hours after the training data ends), and pooled (both). "Value error" is the mean of (value - result)^2. Every
  interval is a by-game 95% bootstrap of the paired difference. Negative is better.
- `valueSampleFrac: 0.5` was not run: three arms filled the 30 hours (protocol section 3).

## Checks

- **Golden:** two arms trained alone and the same arms trained together from one window have the same weights, bit
  for bit (6 checkpoints).
- **Early check** (1/16 of the day, against J3's CPU A1): weights moved 3.253 against 3.259; value error 0.0003 apart.
- **Validity: pass.** The S9 A1 is 0.0001 from J3's GPU A1 pooled (bar 0.011) and 0.0373 below J3's GPU baseline
  (bar 0.019; J3's A1: 0.0372).

## Run-to-run spread

Two separately trained A1 nets (other batches, other dropout draws, other device) land in the same place:

| Pair | Test | Late | Pooled |
|---|---|---|---|
| S9 A1 minus J3's GPU A1, end of the day | +0.0013 [-0.0034, +0.0061] | -0.0011 [-0.0057, +0.0033] | -0.0001 [-0.0034, +0.0031] |
| The same at 15/16 of the day | +0.0018 | -0.0017 | -0.0002 |
| S9 A1 minus J3's CPU A1 at 15/16 | +0.0013 | +0.0006 | +0.0009 |
| J3's two baselines (from its read) | +0.0080 | +0.0004 | +0.0036 |

- The largest pooled distance with the new A1 in it is **0.0009**. The spread S of the protocol is **0.0036**, because
  it also counts J3's two baselines; rule N's bar is therefore its floor, **0.005**.
- What a second seed does change is the interval: ±0.003 pooled and ±0.005 on the test set between two A1 nets
  (J3's same-seed replicate: ±0.0006). Two nets that agree on average still disagree game by game.
- Early in the day the two were further apart: 0.0055 on the test set at a quarter of the day (interval +0.0010 to
  +0.0100), 0.0007 at half, 0.0012 at three quarters. A reading before half a day of training would have been wrong.

## The table

Arm minus the S9 A1 (same seed, same batches). Predictions are the ones committed before the run.

| Arm | Test | Late | Pooled | Policy loss, pooled | Pooled, against J3's GPU A1 | Predicted (pooled) | Rule N |
|---|---|---|---|---|---|---|---|
| A1 + `valueTargetQ` 0.5 | -0.0079 [-0.0110, -0.0046] | -0.0052 [-0.0079, -0.0024] | **-0.0063** [-0.0084, -0.0041] | +0.0001 [-0.0001, +0.0004] | -0.0064 [-0.0095, -0.0034] | -0.006 (-0.010 to -0.002) | **met** |
| `valueSampleFrac` 0.125 | -0.0080 [-0.0118, -0.0042] | -0.0047 [-0.0082, -0.0015] | **-0.0061** [-0.0088, -0.0036] | +0.0009 [+0.0006, +0.0012] | -0.0062 [-0.0095, -0.0030] | -0.006 (-0.014 to +0.002) | **met** |
| 0.125 minus Q 0.5 | -0.0001 [-0.0024, +0.0020] | +0.0004 [-0.0014, +0.0023] | +0.0002 [-0.0013, +0.0016] | +0.0007 [+0.0005, +0.0010] | | within 0.004 | level |
| J3: A3 minus A1 (the Q 0.5 contrast, seed 1, GPU) | -0.0088 | -0.0062 | -0.0073 [-0.0094, -0.0052] | +0.0001 | | | |

Levels: S9 A1 0.5688 on test and 0.5540 on late; with Q 0.5, 0.5609 and 0.5489; with 0.125, 0.5608 and 0.5493. J3's
GPU baseline (the trainer before restart 2c): 0.6141 and 0.5853.

Policy loss by set, against the S9 A1: Q 0.5 is -0.0006 on test and +0.0007 on late (interval +0.0004 to +0.0010; J3
saw the same +0.0007); 0.125 is +0.0002 on test and +0.0013 on late. All far inside the 0.003 allowance.

## Why Q 0.5 and not 0.125

- By the protocol's rule: both meet rule N and the interval of their difference includes zero, so the choice goes to
  `valueTargetQ: 0.5`, the one measured twice. The S9 net and J3's A3 are 0.0009 apart pooled.
- 0.125 is one run with one seed, and it is the one with a policy cost whose interval is clear of zero.
- They may not add. Both shrink the same thing: the gap between games a net trained on and unseen games of the same
  hours is -0.067 for A1, -0.054 with Q 0.5 and -0.049 with 0.125. A1 with both was not run.

Along the day (test set), Q 0.5's lead is largest early (-0.0124 at a quarter, -0.0085 at half) and settles at about
-0.007; 0.125's grows from -0.005 to -0.008 by three quarters. Both are flat from there to the end.

## What I would put into the live trainer

**One change: `train.valueTargetQ: 0.5`** (from 0.25) in `config/train-epyc-3.yaml`. The value's training target
becomes half the game result and half the search's own estimate (`zt = 0.5 z + 0.5 q` in `compute_losses`); nothing
else changes.

- **When.** After restart 2c's gate is read, and once `fresh_v_mse` has stopped falling: two 24-hour means in a row
  within 0.003. It is still settling (0.5700 the day before 2c, 0.5443 the first day after, 0.5381 over the first 23
  hours of the second). A restart into a falling series cannot be read.
- **What to expect.** `fresh_v_mse` lower by about 0.005 (late: 0.0052), `fresh_pi_ce` unchanged. Both are measured
  against the game result, so the new target does not change what they mean. `loss_value` will drop by about half
  (0.074 to 0.037 in the arms): the target is less noisy; that is not the gain.
- **Gate, in 2c's form.** Mean `fresh_v_mse` over the 24 h starting 24 h after the restart **not higher than the mean
  of the 24 h before it by more than 0.004**, and mean `fresh_pi_ce` not higher by more than 0.003. Otherwise set it
  back to 0.25 and restart.
- **Why a no-harm gate.** Half the expected gain is 0.0026. The 24-hour mean moves by about 0.002 from one quiet day
  to the next and has lately been falling by up to 0.006 a day, so a one-day threshold of 0.0026 would pass or
  fail on drift. The protocol said this would be stated instead of a number the noise decides.
- **Confirmation.** Mean `fresh_v_mse` over the 72 h starting 24 h after the restart lower than the 72 h before it by
  0.0026 or more (two quiet 72-hour means in December were 0.0013 apart, so this is at the edge of what the series
  resolves). Then the pool panel over the following 48 h by its usual rule; that is the judge of strength.

## What is not known

- **Strength.** No game was played with any arm's net.
- **More than a day.** With Q 0.5 the value learns half from the search's estimate, which the value itself feeds. A
  day of training on a frozen stream of games cannot show a slow drift from that. `fresh_v_mse` against the game
  result is the watch.
- **Q 0.5 and 0.125 together**, `valueSampleFrac` 0.5, and blitz rows on top of A1 were not run.
- 0.125 has one run and one seed.

## My predictions against the results

Right: the spread between two A1 nets (0.003 predicted, 0.0001 pooled; inside the range), validity, A1's effect
(-0.036 predicted, -0.0373), Q 0.5 on pooled, test and late (-0.006 / -0.007 / -0.005 predicted, -0.0063 / -0.0079 /
-0.0052), its policy (+0.0002, +0.0001), 0.125 on all three (-0.006 / -0.009 / -0.004 predicted, -0.0061 / -0.0080 /
-0.0047), the two arms level, the intervals (±0.003 predicted, ±0.002 to ±0.003), the gaps (0.125: 65% of A1's
predicted, 72%; Q 0.5: 75% predicted, 80%). Wrong: the training time (29.4 hours predicted, range 28 to 33; it took
27.3). I gave 65% to at least one arm meeting rule N; both did.

## One fault in the run

Three scorers started together and wrote the same temporary file for the shared list of late positions; one died
after scoring and before saving. Its score was redone (the same numbers come out of the same net and positions) and
the temporary name now carries the process id (`python/riftzero/probe.py`). No arm's training was affected.
