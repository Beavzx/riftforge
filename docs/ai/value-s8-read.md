# The value: what the S8 arms and the probes found (job J3, read of 2026-12-24)

**The answer.** The value output is limited by how it is trained, not by the data: it is shown each game's result
about 50 times and learns the games instead of the positions. Showing each result a quarter as often
(`train.valueSampleFrac: 0.25`, arm A1) lowers the value error on unseen games by 0.047 on the test set and by 0.030 on
games played in the 24 hours after the training data ends, with no cost to the policy. The same arm run a second time
gives the same number, and the CPU run that was stopped early shows the same effect at 15/16 of the day. That is the
one change I would put into the live trainer.

Protocol and predictions, written before the runs: `docs/ai/value-s8-protocol.md` (sections 6, 10, 11, 12). Full
tables: `docs/ai/value-s8-read-tables.md` (made by `tools/j3-read.py` and `python -m riftzero.probe_read`). Raw
per-game output: `~/ab-bundles/s8-282000/RAW-OUTPUT.md`.

## What was run

- One bundle of the live run's games: every arm starts from the checkpoint at step 266,000 and trains on the 24 hours
  of games that took the live trainer to step 282,000 (10,573 files, about 2.75M positions, about 16,100 steps).
- **All numbers below are on unseen games**: games no arm and no checkpoint trained on. "Value error" is the mean of
  (value - result)^2 over positions. Two sets:
  - **test**: 2,000 games (64,677 positions) written during the bundle's own hours, up to step 282,000. The arms
    file's rules are read on this set.
  - **late**: 2,680 games (87,159 positions) written in the 24 hours after it (10:08 on 23 December to 10:08 on
    24 December; the `selfplay.evalCache` restart at step 283,342 falls inside it). These are newer than anything an
    arm trained on, which is the situation the value is in when it plays.
  - **pooled**: both together, 4,680 games.
- Every interval is a by-game 95% bootstrap of the paired difference on the same positions.
- **The set that counts is the GPU set**: 17 arms trained on 24 December on the box's GPU while the live run was
  paused, in the live trainer's own arithmetic (bf16). Its baseline passed the validity rule (0.0029 above `live.pt`
  on the test set by the common scorer, 0.0026 by the tool; bar 0.005) and the early check (+0.0007 at step 267,000).
- **The CPU run stopped itself** at 01:57 on 24 December: its baseline came out 0.0051 below `live.pt` on the test
  set, 0.0001 over the validity bar, and the rule killed A1 at step 15,750 of about 16,100. By the rule as written no
  CPU arm counts. What survives of it is used only as a second look: its baseline, and A1's snapshot at 15/16 of the
  day beside the baseline's.

## The table

Unseen value error, arm minus baseline (negative is better). The prediction is the one I committed before the runs.

| Arm | One change | Test, against the GPU baseline | Pooled, against the GPU baseline | Pooled, against the CPU baseline | Policy loss, pooled | My prediction (test) | Rule |
|---|---|---|---|---|---|---|---|
| A1 | `valueSampleFrac` 0.25 | **-0.0466** [-0.0551, -0.0381] | -0.0372 [-0.0426, -0.0321] | -0.0335 [-0.0386, -0.0287] | -0.0007 | -0.005 (range -0.018 to +0.005) | S: **met, twice** |
| A1 again (`Nrep_A1`) | the same, last bits perturbed | -0.0465 [-0.0553, -0.0378] | -0.0372 [-0.0426, -0.0321] | -0.0336 [-0.0388, -0.0285] | -0.0007 | within 0.004 of A1 | 0.0000 from A1 |
| A2 | `valueTargetQ` 0.5 | -0.0324 [-0.0383, -0.0260] | -0.0279 [-0.0319, -0.0243] | -0.0243 [-0.0281, -0.0205] | -0.0015 | -0.004 (-0.014 to +0.004) | S: met (one run) |
| A3 | A1 and A2 together | -0.0554 [-0.0645, -0.0459] | -0.0444 [-0.0506, -0.0390] | -0.0408 [-0.0467, -0.0352] | -0.0006 | 0.8 of A1 + A2 | S: met (one run) |
| D1 | reuse 3, `valueSampleFrac` 0.125 | -0.0506 [-0.0596, -0.0412] | -0.0399 [-0.0458, -0.0346] | -0.0363 [-0.0419, -0.0307] | -0.0003 | policy -0.004 against A1 | T: **not met** (policy +0.0001 against A1) |
| B1 | half the positions of every game | -0.0272 [-0.0350, -0.0192] | -0.0213 [-0.0266, -0.0162] | -0.0177 [-0.0227, -0.0126] | +0.0021 | -0.001 (-0.008 to +0.006) | none |
| B2 | half the games | -0.0067 [-0.0169, +0.0040] | +0.0037 [-0.0028, +0.0097] | +0.0073 [+0.0007, +0.0138] | +0.0032 | B2 minus B1: +0.003 | B2 minus B1: **+0.0205** on test [+0.0107, +0.0299], +0.0250 pooled |
| C1 | constant rate 3e-5 | -0.0362 [-0.0433, -0.0287] | -0.0281 [-0.0328, -0.0238] | -0.0245 [-0.0291, -0.0202] | -0.0007 | value -0.003, policy -0.004 | none (see below) |
| C2 | constant rate 2e-4 | +0.0091 [-0.0006, +0.0191] | +0.0140 [+0.0079, +0.0204] | +0.0176 [+0.0115, +0.0240] | +0.0039 | value +0.008, policy +0.008 | none: worse on both |
| E1 | `hidWeight` 0 | -0.0033 [-0.0070, +0.0009] | -0.0015 [-0.0039, +0.0009] | +0.0021 [-0.0017, +0.0060] | +0.0000 | 0.000 ±0.003 | S: not met; inside the spread |
| `NQ_quarter_games` | a quarter of the games | +0.0031 [-0.0073, +0.0142] | +0.0128 [+0.0051, +0.0200] | +0.0164 [+0.0088, +0.0235] | +0.0051 | +0.004 | reference |
| `NQ_quarter_positions` | every game, a quarter of its positions | -0.0395 [-0.0480, -0.0307] | -0.0312 [-0.0371, -0.0258] | -0.0276 [-0.0330, -0.0222] | +0.0040 | -0.004 against `NQ_quarter_games` | against it: -0.0426 test, -0.0440 pooled |
| `NQ_blitz4` | a quarter of the games + 4 value-only rows from each other game | -0.0143 [-0.0239, -0.0045] | -0.0056 [-0.0121, +0.0005] | -0.0020 [-0.0080, +0.0043] | +0.0053 | -0.004 against `NQ_quarter_games` | S against it: **met** (-0.0174 test, -0.0183 pooled) |
| `NH_blitz4` | half the games + 4 value-only rows from each other game | -0.0101 [-0.0192, -0.0007] | -0.0059 [-0.0122, -0.0003] | -0.0023 [-0.0085, +0.0036] | +0.0035 | -0.002 against B2 | S against B2: not met on test (-0.0034); -0.0096 pooled |
| `Nrep_baseline` | the baseline again | -0.0022 [-0.0060, +0.0014] | +0.0008 [-0.0016, +0.0031] | +0.0044 [+0.0008, +0.0080] | -0.0002 | 0.004 apart | the spread |
| `Nfp32_baseline` | the baseline in 32-bit floats on the GPU | -0.0007 [-0.0043, +0.0030] | +0.0008 [-0.0014, +0.0031] | +0.0044 [+0.0008, +0.0081] | -0.0002 | -0.001 | not precision |
| `live.pt` | the live checkpoint itself | -0.0029 [-0.0111, +0.0055] | -0.0046 [-0.0100, +0.0007] | -0.0010 [-0.0062, +0.0044] | -0.0029 | within 0.003 | validity: pass |
| CPU baseline | 32-bit floats, the stopped run | -0.0080 [-0.0139, -0.0020] | -0.0036 [-0.0074, +0.0001] | | +0.0001 | 0.002 apart | apart by more than I predicted |

Absolute levels, for scale: GPU baseline 0.6141 on test and 0.5853 on late; A1 0.5675 and 0.5552; A3 0.5588 and
0.5490. The value the playing nets themselves gave these positions before their search scores 0.5978 and 0.5760, and
their 96-simulation search value 0.5580 and 0.5420. So A1's raw value is within 0.010 to 0.013 of what the live net
only reaches after a search, and A3's is level with it on the test set and 0.007 above it on late.

## Run-to-run spread

- By section 12's definition (the larger of |`Nrep_baseline` minus baseline| and |`Nrep_A1` minus A1|, pooled):
  **0.0008**. Twice that is 0.0016.
- That number is too kind, and I say so against my own rule: the two replicates share their batches and, as it turned
  out, their card-identity dropout draws with the originals (the dropout mask is drawn on the training device from the
  run's seed, as I read `model.py`), so they are near-copies (A1 and its replicate are 0.0000
  apart with an interval of ±0.001). The two baselines trained on different devices do not share the dropout draws
  and are the better sample: **0.0036 apart pooled, 0.0080 on the test set, 0.0004 on late**.
- Either way the reading does not change. A1, A2 and A3 are at least 4 times the wider spread on the test set and 7
  times it pooled. `NQ_blitz4` against its reference is 2.2 times it on the test set and 5 times pooled. E1 and
  `Nfp32_baseline` are inside it.
- A1's effect, three ways: -0.0466 (A1 against the baseline), -0.0443 (its replicate against the baseline's
  replicate), and in the stopped CPU run at 15/16 of the day -0.0373 on test and -0.0327 pooled. The GPU run at the
  same point: -0.0455 and -0.0352. The two runs' A1 nets at that point are 0.0011 apart pooled; their baselines 0.0036.

## Verdicts by the protocol's rules

1. **Rule S (adopt): A1 meets it, twice** (section 12's test), with the policy loss 0.0019 lower on the test set and
   level on late. A2 and A3 meet it in one run each. A3 is the best value in the table: 0.0073 better than A1 pooled
   (interval -0.0094 to -0.0052), but it is two changes.
2. **"A1, A2, A3 all within 0.005: the value is limited by data"**: refuted. This was my 60% expectation and it was
   wrong by a factor of nine on A1.
3. **Rule T (D1 against A1): not met.** Twice the passes over the same games did not improve the policy (+0.0001 on
   test, +0.0007 on late against A1); the value is 0.0028 better pooled, interval reaching zero.
4. **B2 against B1: +0.0205 on the test set (+0.0250 pooled) with the policy about equal (+0.0013).** By the header's words, "games,
   not positions, are what the value is short of; plan the fast-move trial". I would not take that reading on its
   own: most of B1's advantage is the same thing A1 does (each result shown half as often), not more games. What the
   bundle does say about games is in point 6.
5. **C1 and C2 (no pass rule).** Twice the rate is worse on value and policy on both sets. A third of the rate has the
   best policy loss on the test set (-0.0030) and a worse one on late (+0.0011, interval +0.0006 to +0.0016), and its
   value gain is the memorising effect again (its gap shrinks like A1's). So the arms do not separate on policy once
   newer games are counted, and the header's fallback applies: **1.0e-4 for January, and do not raise it.**
6. **The simulated blitz arms (section 10): the premise holds.** With a quarter of the games kept, adding the other
   games as 4 value-only rows each lowers the unseen value error by 0.0174 on test and 0.0190 on late, policy level.
   With half the games kept the gain is 0.0034 on test (not met) and 0.0142 on late. Cutting the games to a quarter
   costs 0.0128 pooled by itself. So independent results are worth something to this value. Two cautions from the
   protocol stand: the stand-in games were search-played, and the references are thinned runs. A third is new: all of
   it was measured with today's value loss, which wastes results by memorising them; N1 should be re-measured against
   a baseline that already has A1.
7. **E1: training the hidden-card output costs the value nothing** (-0.0015 pooled, inside the spread).
8. **Precision (section 12): not the cause.** The 32-bit GPU baseline is 0.0008 from the bf16 one. The CPU baseline's
   better test-set number is run-to-run spread (and it vanishes on late: 0.0004).
9. **Validity, in hindsight.** The 0.005 bar is smaller than what 2,000 test games resolve between two separately
   trained nets (the CPU baseline's interval against `live.pt` was -0.0130 to +0.0027). The rule stopped a run that
   was fine. A future bundle should read validity on test and late pooled, with the interval.

## The probes

**P3, does memorising cost anything: it harms.** Across the nine arms, the smaller an arm's advantage on games it
trained on, the lower its error on unseen games (correlation -0.98). The baseline scores 0.441 on in-window games and
0.595 on unseen games of the same hours (gap -0.154); A1 scores 0.485 and 0.552 (gap -0.067). The baseline's value is
also over-confident on new games: the result rises only 0.877 per unit of value (A1: 0.954, A3: 0.980). Rescaling the
value by that slope would remove 0.0076 of its error, about a sixth of what A1 removes, so over-confidence is the
small part of the harm. I predicted "harmless recall" at 55%. Wrong.

**P1, what the value recognises games by: the battlefields, more than anything else.** On `live.pt`, replacing the
two battlefield cards by the unknown card closes 63% of the gap (interval 43% to 97%) and leaves the unseen error
where it was (-0.0003, interval -0.0215 to +0.0202). By the rule that makes the battlefields **the key**, on the point
estimates; the unseen interval is wide, so "costs nothing" is not shown to better than ±0.02. The battlefield pair is
drawn at random for each game and stays for all of its positions, which makes it a tag for the game. Next: the trash
and banishment (59% closed, but unseen error +0.023), identity plus text embedding (59%, +0.012), cards in play (52%,
+0.063), my hand (38%, +0.049), the decklist remainder (31%, +0.010). The seen-card memory closes 2% and the identity
embedding alone 11%. By turn the gap is narrowest early (-0.073 on turns 0 to 3) and widest late (-0.172 on turns 8
to 11), the reverse of what I predicted. I predicted no key at 90%. Wrong.

**P2, dose: the advantage comes from seeing that game.** Among the 8 games of one shard file, which arrived together
and differ only in how often the sampler happened to draw them, a game drawn more often is predicted better: -0.083
value error per extra draw per position (interval -0.143 to -0.014; 10,299 in-window games, the GPU baseline; the
stopped CPU run's baseline, which drew the same batches, gives -0.085; I predicted -0.20). By age, error on trained
games falls from about 0.54 in their first two hours (0.11 draws per position) to about 0.40 at one draw per position
and 0.365 at 1.5. It fades slowly after a game leaves the window: 0.348 just after, 0.413 after 600,000 to 800,000
newer positions, against about 0.62 for unseen games of those hours. I predicted half the advantage gone by then;
about a quarter is.

**Free readings.** The playing net's own value scores about the same on held-out test games (0.598) and on the
training-file sample (0.580, intervals overlapping), so the held-out files are a fair sample. `live.pt` predicts the
test games 0.0135 worse than the nets that played them did at the time (interval +0.0042 to +0.0222), and the GPU
baseline's test-set error rises through the day (0.5975 at 1/16, 0.6119 at 15/16, 0.6141 at the end): on games of
the same hours as its window, a day of training with today's loss makes the value worse.

## Why test and late differ, and which to believe

Every arm that reduces memorising gains more on the test set than on late (A1: -0.047 and -0.030). The test games
were played in the same hours, by the same nets, as the games in the window, so they resemble the memorised games
most; that is where a memorising value is hurt most. Late games are what the value actually meets when it plays. The
honest size of A1 for play is the late number: **-0.030 (interval -0.037 to -0.024)**, three times the bar of rule S.

## How fast the change acts

On the test set, snapshots of the GPU arms along the day (`init.pt` scores 0.5970):

| Share of the day's games | Baseline | A1 |
|---|---|---|
| 1/4 (about 6 h) | 0.5997 | 0.5786 |
| 1/2 | 0.6017 | 0.5731 |
| 3/4 | 0.6076 | 0.5667 |
| 15/16 | 0.6119 | 0.5664 |
| end | 0.6141 | 0.5675 |

A1 has most of its gain after 18 hours of games, which is about one turnover of the window, and is flat after that.
The baseline keeps getting worse on these same-hours games. So the live run should show the effect within a day or
two of the restart, and a day-long arm was long enough to see it.

## What I would put into the live trainer

**One change: `train.valueSampleFrac: 0.25`** (from 1.0). It is a config line; the switch is in the live trainer
(`train.py`, the same `compute_losses` arm A1 ran on the GPU). Nothing else changes: not the rate, not the reuse, not
`valueTargetQ`.

- **What to expect.** The live trainer's own reading on new positions before it trains on them (`fresh_v_mse`, 0.57 to
  0.59 since the pool went to 20 decks) should fall by about 0.03 within one to two days, as the window turns over. Its training value loss
  will rise (it stops fitting the games); that is the point, not a fault. `fresh_pi_ce` should not move.
- **Gate.** Mean `fresh_v_mse` over the 24 hours from 24 hours after the restart lower than the 48 hours before it by
  0.015 or more, and mean `fresh_pi_ce` not higher by more than 0.003: keep. Otherwise set it back to 1.0. Then the
  pool panel over the following 48 hours by its usual rule. A lower unseen error is not yet a stronger player.
- **Why not A3 at once.** It is better by 0.007 pooled, but it is two changes and its policy loss on late is 0.0008
  above the baseline's. `valueTargetQ: 0.5` is the natural second step once A1 has passed its gate.

## What is not known

- **Longer than a day.** Each arm trained one day from a net with 266,000 steps behind it. A value that is shown each
  result a quarter as often also pulls a quarter as hard on the shared layers; over weeks that could slow what the
  value learns about new decks. The gate's `fresh_v_mse` series is the watch for it.
- **The best dose.** 0.25 was the only single-change dose tried. D1 (an eighth, with twice the reuse, so the same
  exposure) says nothing about 0.125 alone.
- **Strength.** No game was played with any arm's net.
- **One run each** for A2, A3, C1, D1 and the blitz arms. Only A1 and the baseline were run twice, and the stopped
  CPU run adds a partial third look at A1.
- **P1's blanks** move the net off the inputs it was trained on; the battlefield result is the one where the unseen
  error did not move, to within ±0.02. P1 was run on `live.pt` only.
- **The CPU set's other arms** (A2, B1, B2) were never run.

## My predictions against the results

Wrong: the headline (I gave 30% to A1 meeting rule S and expected -0.005; it is -0.047), "limited by data" (60%), P3
(harmless recall), P1 (no key), B2 against B1 (+0.003 predicted, +0.0205), the blitz premise (60% that it fails), the
by-game interval (±0.004 to ±0.007 predicted, about ±0.008 between separately trained nets), the two baselines
(0 to 0.005 predicted, 0.008 on test), P1's turn pattern, how fast the memory fades. Right: validity of the GPU
baseline, E1 (nothing), C2 (worse on both), precision (not the cause), D1 (30% to rule T; not met), A1's gap (43% of
the baseline's; 35% to 70% predicted), the P2 slope's sign. The review's own prediction for A1 (0.005 to 0.02) was
also too small.
