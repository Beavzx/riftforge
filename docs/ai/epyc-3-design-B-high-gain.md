# epyc-3 design proposal B: highest expected gain, judged from epyc-2's own evidence

Written 2026-11-30 from `runs/epyc-2` (read-only), the two Fable reviews, CHANGELOG lines 1451–1601 and the code on
`main` (462e3af). Nothing in the repo, the run or the worktrees was changed. The analysis scripts and their outputs
are in `/tmp/claude-1002/-home-jonathonbeavers-riftforge/05d4ee78-f94d-4a1f-9290-a340ea19a710/scratchpad/wf/e3/B/`
(`scan.py`, `games.py`, `score.py`, `probe.py`, `probe2.py`, `rawprobe2.py`, `memloc.py`, `an1.py`–`an3.py`, `sh.py`,
`retest2.ts`).

"Measured" means I ran it on epyc-2's shards or checkpoints today (CPU, 8 threads, `nice -n 19`). "Judgement" means
it is my reading. Expected gains are judgement unless a number is attached.

## 1. Decisions at a glance

Ranked by expected gain for this run. "Needs" says why the item belongs in the epyc-3 batch.

| # | Item | Decision | Needs | Evidence in one line |
|---|---|---|---|---|
| 1 | f. Decoupled heads + the offline A/B that sets them | **In** | restart | Trainer uses 46 of 1,170 samples/s it can do; policy shows no over-fitting; the value's memorising is per game, in the trunk (§2.9) |
| 2 | c. `fastNoise: false` | **In** | restart | Roughly 27–34 of a game's 123 moves are deliberate non-best moves today; this removes 21–28 of them (§2.5) |
| 3 | i-1. Battlefield-slot swap augmentation (new) | **In** | trainer only | Swapping two interchangeable battlefield slots moves the value by 0.145 on average; averaging the two views lifts unseen-game value correlation 0.642 → 0.652 (§2.7) |
| 4 | a. Auxiliary value targets: final point difference, points over the next 2 and 4 turns | **In**, loss weight from the A/B | new shard format | In a small net that memorises games the way the real one does, adding them lifts the result head on unseen games from 0.565 to 0.581 (± 0.004, 5 seeds) and narrows the gap to its training games by a quarter; the next-turn points do most of it, because they differ within a game and cannot be memorised per game. Labels can be back-filled into old shards, so the heads are testable before the run (§2.1, §2.2) |
| 5 | i-2. Weight averaging (EMA) of the self-play net (new) | **In**, on if the match confirms | trainer only | Averaging the last 5 checkpoints beats every single one on unseen games: value corr +0.005 to +0.009, policy CE −0.007 (§2.6) |
| 6 | b. Record every decision in turns 0–4 | **Knobs built, off at the start** | restart | Without mulligans, turns 0–4 hold exactly their share of the policy error (6.1%); mulligan targets are noise at 96 simulations (two searches agree 20%); more early positions per game do nothing for early value (§2.2, §2.3, §2.10) |
| 7 | g. Search: leftover simulations, `fastMaxConsidered`, edge keys by card id | **In** (keys on for eval/coach first) | restart | At 24 simulations and 16 candidates, 5+ options get one simulation each in round one; only 2% of simulations are left unused at 96 (§2.4) |
| 8 | d. Opponent mix and eval opponents | **In** | restart | Bot games are won 88% (0.53 bits per result); `best` games cost 2.3x per recorded position and are won 51.5% (§2.8) |
| 9 | i-3. Shard v2 bookkeeping, seeding from epyc-2, rolling held-out set (new) | **In** | new shard format | Seeding the window naively lets the trainer take 11,700 steps on old data at once; the frozen set's policy targets are stale (§2.11) |
| 10 | h. Behaviour telemetry | **In** | restart | Costs nothing; the rune problem was found this way |
| 11 | e. Card-ID dropout | **Knob in, off for epyc-3** unless the A/B arm is neutral | trainer only | Removing every card identity costs only 0.015 value corr and 0.015 nats of policy CE: the net already leans on card features (§2.12) |

Left out, with one line each, in §4.

## 2. New evidence (all measured today unless marked)

Data: the frozen held-out set (16,580 positions, 592 games) scored with `step_19250.pt`; the newest 2,400 shard
files (551,576 positions, 19,200 games, 05:38–10:34 today); worker logs; `metrics.jsonl`.

### 2.1 Games can be rebuilt from today's shards, so auxiliary labels can be back-filled

A shard holds whole games in order. A new game starts where the turn number falls, the winner's seat changes, the
legend pair changes or a seat's points fall. That rule gives 28.7 positions a game and 15.0% one-seat games, matching
the worker statistics (28.5 and 15%). From a rebuilt game I can compute, for every position:
- the final point difference (winner at the victory score, loser at its last recorded points);
- points each side scores over the next 2 and 4 turns (from later recorded positions of the same game).

These are approximations (the loser may score after its last recorded position; turn boundaries fall between
recorded positions), good enough to test the heads offline and to seed epyc-3's first window. The new shard format
records the exact values.

### 2.2 What the auxiliary targets look like

| Turns | Share of positions | corr(final point difference, result) | corr(points lead now, result) | corr(search value q, result) | matchup table alone |
|---|---|---|---|---|---|
| 0–4 | 7.8% | 0.87 | 0.06 | 0.37 | 0.30 |
| 4–8 | 26.5% | 0.87 | 0.20 | 0.51 | 0.31 |
| 8–12 | 38.6% | 0.87 | 0.38 | 0.68 | 0.34 |
| 12+ | 27.1% | 0.85 | 0.43 | 0.79 | 0.40 |

- 27.6% of positions come from games decided by exactly one point and 48.0% from games decided by one or two. For
  half the data, the ±1 result is settled by the last point or two. The point difference tells the net that such a
  game was close; the result alone cannot.
- In turns 0–4 the search value predicts the result barely better than the deck matchup does (0.37 against 0.30),
  and the net's own value is 0.40 on unseen games.

**Probe test: which targets can be read from a position?** Linear (ridge) probes on the frozen trunk output of
`step_16000.pt`, fitted on 3,200 games written after that checkpoint and tested on 800 others (23,395 positions), so
the net saw none of them. R² is counted beyond what the turn number alone explains.

| Target | Turns 0–4 | 4–8 | 8–12 | 12+ | All |
|---|---|---|---|---|---|
| Result z | 0.10 | 0.25 | 0.43 | 0.58 | 0.40 |
| Final point difference | 0.11 | 0.35 | 0.64 | 0.71 | **0.52** |
| My points, next 2 turns | 0.09 | 0.17 | 0.30 | 0.40 | 0.28 |
| Opponent's points, next 2 turns | −0.01 | 0.12 | 0.29 | 0.38 | 0.26 |
| My / opponent's points, next 4 turns | 0.03 / −0.03 | 0.16 / 0.17 | 0.39 / 0.38 | 0.46 / 0.43 | 0.33 / 0.32 |
| Turns remaining | −0.13 | −0.02 | 0.24 | 0.27 | 0.13 |

- The final point difference is the easier target from turn 4 on.
- From this trunk the next-turn point counts are harder to read than the result. But this trunk was trained on the
  result and the policy only, so the test leans towards the result; the next test does not use the trunk.
- Sample efficiency. Probes fitted on N games, correlation with the result on unseen games:

  | N games | Trained on result | On point difference | On a 50/50 mix |
  |---|---|---|---|
  | 50 | 0.550 | 0.566 | 0.570 |
  | 200 | 0.600 | 0.583 | 0.602 |
  | 800 | 0.625 | 0.597 | 0.621 |
  | 3,200 | 0.637 | 0.598 | 0.627 |

  The lower-variance target helps only while games are scarce relative to what is being fitted. A 257-weight probe
  leaves that regime after a few hundred games. Whether a 6M-weight net with 70,000 games in its window is inside
  it cannot be read from a probe; the A/B measures it.
- A fresh linear readout of the result beats the net's own value head on the same unseen games: 0.637 against
  0.618 (turns 4–8: 0.516 against 0.479). The head has fitted itself to remembered games (§2.9).
- More early positions per game do not help the value: an early-only probe fitted on one position per game scores
  0.362 on unseen early positions, on all recorded early positions (2.5 per game) 0.365.

**Multi-task test without the trunk: do the extra targets make the result head generalise?** A small net (two
hidden layers of 256) on the 124 raw global features plus the deck pair, trained from scratch on games written
after step 16,000 and tested on 800 other games. Result output's correlation with the result; mean ± sd of 5 seeds.

| Trained on | 800 games: unseen | 800 games: its own training games | 3,200 games: unseen | 3,200 games: its own training games |
|---|---|---|---|---|
| Result only | 0.479 ± 0.006 | 0.881 | 0.565 ± 0.004 | 0.739 |
| + final point difference | 0.482 ± 0.004 | 0.868 | 0.573 ± 0.003 | 0.729 |
| + points over the next 2 and 4 turns | 0.490 ± 0.004 | 0.849 | **0.581 ± 0.005** | 0.716 |
| + both | **0.497 ± 0.006** | 0.847 | **0.581 ± 0.003** | 0.715 |

- This small net memorises games as the real one does (0.74 on its own games, 0.57 on unseen ones). The extra
  targets raise the unseen figure by 0.016–0.018, three to four standard deviations, and cut the gap between
  trained and unseen games by a quarter (0.174 → 0.134).
- The next-turn points do most of it; the final point difference alone adds 0.003–0.008. The likely reason: the
  result and the final point difference are the same for every position of a game, so both can be memorised per
  game. Points over the next turns differ from position to position inside a game and cannot.
- In turns 0–4 these raw-feature nets read the next-turn points better than the result (R² 0.13–0.16 against
  0.10), the opposite of the frozen-trunk probe. The trunk was not built to carry them; a head will change that.
- It is a 100k-weight surrogate on board-summary features, not the 6M-weight net. It says the mechanism is real
  and which targets carry it. The A/B on back-filled labels measures the size.

### 2.3 Where the policy is wrong

Scored on 114,446 positions written after `step_16000.pt`, with that checkpoint, so the targets are fresh and the
games unseen. (The frozen held-out set reads worse and is stale for policy, §2.11.)

| Slice | Share of positions | KL(target ‖ policy), nats | Top choice agrees | Share of all policy error |
|---|---|---|---|---|
| All | 100% | 0.453 | 66.7% | 100% |
| Turns 0–4 | 7.7% | 0.597 | 59.2% | 10.2% |
| Turns 4–8 | 26.5% | 0.552 | 62.3% | 32.2% |
| Turns 8–12 | 38.7% | 0.422 | 67.7% | 36.1% |
| Turns 12+ | 27.1% | 0.361 | 71.5% | 21.6% |
| Mulligan | 1.6% | 1.164 | 27.2% | 4.1% |
| Turns 0–4 without mulligans | 6.1% | 0.449 | 67.6% | 6.1% |
| Main-phase action | 39.2% | 0.674 | 56.5% | 58.3% |
| Choose targets | 12.1% | 0.431 | 57.1% | 11.5% |
| Chain response | 18.7% | 0.184 | 89.8% | 7.6% |

- **The early-game excess is the mulligan and nothing else.** Without mulligans, turns 0–4 are exactly average
  (6.1% of positions, 6.1% of the error). The mulligan has 11 options, is recorded 0.46 times a game, and the
  policy matches the search there 27% of the time.
- Policy error is concentrated: the 20% of positions with the highest KL hold 63% of it; 20% of positions have
  almost none (KL below 0.02). Where the top prior is at least 0.9 (13.9% of recorded positions) the search agrees
  98% and those positions hold 2.2% of the error; where it is below 0.5 (38.8%) they hold 64.7%.
- Main-phase actions are 39% of positions and 58% of the error.

**Are the targets themselves reproducible?** `retest2.ts`: 234 decisions from rules-bot games on the four decks,
`step_19250.pt` on a CPU server, each searched twice at 96 simulations with self-play noise and different seeds.

| Decision | n | Options | Same top move in both searches | Target's top = prior's top | Mass on the target's top |
|---|---|---|---|---|---|
| Mulligan | 60 | 11.0 | **20%** | 24% | 0.67 |
| Main phase, turns 0–3 | 32 | 4.4 | 84% | 75% | 0.92 |
| Other, turns 0–3 | 22 | 2.8 | 73% | 57% | 0.85 |
| Main phase, turn 6 on | 60 | 8.4 | **58%** | 43% | 0.68 |
| Other, turn 6 on | 60 | 2.6 | 80% | 78% | 0.83 |

- Mulligan targets are close to noise at 96 simulations. Two searches of the same hand agree on the best keep one
  time in five, and each is confident (0.67 on its top choice). The policy's 27% agreement there is as good as the
  search's agreement with itself. Recording more mulligans would teach the policy the average of noise.
- Main-phase decisions from turn 6 reproduce 58% of the time. This is the slice with 58% of the policy error and
  the one where round one gives each candidate one or two simulations (§2.4). Part of the policy "error" there is
  target noise; it caps the agreement any amount of training can reach at roughly three in four (today 56%).
- Small samples (± 6 to ± 13 points), and positions from bot games, not self-play.
@@E15@@

### 2.4 Sequential halving, computed exactly from the recorded option counts

Option counts of recorded decisions: 39% have 2 options, 18.4% have 9 or more, 8.2% have 13 or more. Of main-phase
decisions (58% of the policy error), 38% have 9 or more options and 19% have 13 or more.

| Budget, `maxConsidered` | Simulations unused (all positions) | 9+ options: simulations per candidate in round one | 9+ options: visits on the move finally chosen |
|---|---|---|---|
| 96, 16 (today, recorded moves) | 1.9 of 96 (2.0%); some unused in 32% of positions | 1.55 | 24 |
| 96, 8 | 0.6 | 4.0 | 28 |
| 96, 4 | 0 | 12 | 36 |
| 24, 16 (today, fast moves) | 0.5 of 24 | 1.0 | 4.3; with 12+ options the search stops with 2–4 candidates still level at 2–4 visits |
| 24, 4 | 0 | 3.0 | 9 |
| 800, 16 (coach) | 2.3 of 800 | 16 | 207 |

- The unused simulations are a small loss (2%). The larger effect is the first round: with 9 or more options each
  candidate gets one or two simulations, and a single simulation with a resampled opposing hand decides which half
  survives. The home-PC match (`docs/runs/home-considered-match-2026-11-30.md`) measures what that costs.
- Fast moves are 77% of all moves. With 5 or more options they get one simulation per candidate in round one, and
  with 12 or more the halving never finishes. The 8-against-24 result (30–70) shows fast-move strength matters.

### 2.5 Exploration noise today

The recorded targets put 22.5% of their mass off the top choice on average (mean of 1 − max π), and a Gumbel root
samples close to that distribution. So roughly 22% of full-search moves are not the search's best move. Fast
searches have a softer scale (fewer visits), so at least as many. A game has 123 searched decisions, 28.5 of them
full: about 6 exploratory moves from full searches and about 21–28 from fast ones. `fastNoise: false` keeps the 6.

Training games against SearchAI score 54.8% (last 6 h, n 1,132); the evals on the same weights score 72–77% with
no noise and 96 simulations on every move. Noise on fast moves is part of that 20-point gap (judgement on the
split; the 8-against-24 match says the fast budget is the other part).

### 2.6 Averaging checkpoints

Held-out set, same 16,580 positions. The last 13 single checkpoints read: value corr 0.638 ± 0.0045 (sd), value
MSE 0.596 ± 0.007, policy CE 1.0873 ± 0.003.

| Weights | Value corr | Value MSE | Policy CE | Top choice agrees |
|---|---|---|---|---|
| step 18,750 | 0.6377 | 0.5954 | 1.0916 | 62.2% |
| step 19,250 | 0.6418 | 0.5929 | 1.0896 | 62.4% |
| mean of 3 checkpoints (18,750–19,250) | 0.6464 | 0.5844 | 1.0847 | 62.7% |
| mean of 5 (18,250–19,250) | 0.6469 | 0.5837 | 1.0827 | 62.8% |
| mean of 9 (17,250–19,250) | 0.6463 | 0.5848 | 1.0811 | 63.0% |

The averaged net is better than any single checkpoint on all three measures, by about two standard deviations of
the checkpoint-to-checkpoint jitter. For scale: held-out policy CE moved by 0.012 in the 6,000 steps before step
9,250. This says the learning rate (3e-4, cosine barely started) leaves real noise in the weights that self-play
then plays with.

### 2.7 The net has not learnt that the two battlefield slots are interchangeable

In every recorded 1v1 position slot 0 is seat 0's battlefield and slot 1 is seat 1's (checked on 5,701 positions),
so which slot is "mine" depends only on the seat. Swapping the slot-indexed inputs (global `bf0:*`/`bf1:*`,
`showdown:bf*`, entity `loc:bf*`, action `dest:bf*`) gives the same position as the other seat would label it.

| | Value corr with result (unseen games) | Policy CE |
|---|---|---|
| Original | 0.6418 | 1.0896 |
| Slots swapped | 0.6432 | 1.0934 |
| Mean of the two values | **0.6523** | — |

- The swapped view is as good an input as the original, so the swap is a valid symmetry for the net.
- Yet the value changes by 0.145 on average between the two views (median 0.066, 90th percentile 0.40; the
  value's standard deviation is 0.70). That difference is pure error.
- Averaging the two views gains +0.010 overall (by stage: +0.023, +0.009, +0.009, +0.012). That is a third of
  everything the held-out value gained between steps 12,000 and 19,250 (0.609 → 0.641).

### 2.8 Fixed opponents: what a game costs and what it tells

| Opponent | Net's win rate, last 6 h | Bits per result | Lane-seconds per game | Recorded positions per game | Lane-seconds per recorded position |
|---|---|---|---|---|---|
| Self-play | — | 1.0 | 443 | 31.1 | 14 |
| SearchAI | 54.8% ± 2.9 (n 1,132) | 0.99 | 236 | 15.0 | 16 |
| Rules bot | 88.0% ± 1.8 (n 1,231) | 0.53 | 204 | 15.0 | 14 |
| `best` checkpoint | 51.5% ± 2.9 (n 1,169) | 1.00 | 491 | 15.0 | 33 |

- Bot games are nearly decided before they start.
- `best` is at most 1,500 steps behind the net and plays it level. Those games are self-play with one seat's
  positions thrown away, at 2.3 times the cost per position.
- A SearchAI game gives an independent result for 53% of the cost of a self-play game, and results (not positions)
  are what the value head is short of.

### 2.9 The trainer has headroom, and the memorising is per game

- `metrics.jsonl`: the trainer ran at 1,130–1,170 samples/s while catching up after starts; in steady state the
  reuse limit holds it at 46. It uses 4% of what the shared card gives it. Trainer RSS is 70.1 GB at 2.0M positions
  (35.5 KB each, measured), not 60.
- The window turns over in 17.9 h (2.0M ÷ 111.7k positions/h), so a position 9.5 h old has been sampled 0.79 times
  on average and 45% of them never. Yet the value's correlation on games of that age is far above unseen games
  (next bullet). A position the net never trained on is "remembered" through the other positions of its game.
  What the value head sees too often is each game's result (about 43 times: 28.7 positions × 1.5), not each
  position.
- Measured today with `step_19250.pt`: on 1,280 in-window games aged 10 h (35,615 positions) the value correlates
  0.751 with the result (by stage 0.45, 0.63, 0.79, 0.86; MSE 0.44). On the frozen unseen set it is 0.642 (0.40,
  0.54, 0.64, 0.77; MSE 0.59). The gap was 0.20 at step 9,250 and is 0.11 now.
- Where the memory sits: a new linear readout fitted on half of those in-window games predicts the *other*
  in-window games at 0.737 and unseen games at 0.629. The trunk's output already carries the remembered result
  for games it trained on. It is not only the head.

- Consequence for the knobs: the trunk is where the memory is, so `valueWeight` (the value's share of the trunk
  update) is the main lever. Under AdamW it leaves the value head's own two layers stepping at the full learning
  rate (Adam normalises per parameter), and §2.2 shows the head is mis-fitted too, so a per-head learning-rate
  multiplier is the second lever. Masking the value loss on a random part of each batch ("separate reuse") is, to
  first order, the same as a smaller `valueWeight`; §3.1 keeps it as one A/B arm to check that claim.

### 2.10 What recording more of the early game costs

| Rule | Extra simulations | Positions per game | Early share of data |
|---|---|---|---|
| Today | — | 28.7 | 7.8% |
| Every mulligan (2 a game) | +2.3% | 30.2 | 12% |
| Full search with probability 0.5 in turns 0–3 | +3.8% | 31.3 | 15% |
| Every decision in turns 0–3 (9.6 a game) | +11.0% | 36.1 (+26%) | 27% |
| Every decision in turns 0–4 (15.9 a game) | +18.2% | 40.9 (+42%) | 39% |

With every early decision recorded, the same 2.0M window holds 55,400 games instead of 69,700, and each game's
result is presented 54 times instead of 43 at the same reuse. Both push the value head the wrong way, for a slice
that (mulligans aside) has no more policy error than the rest and whose value does not improve with more positions
per game.

### 2.11 Measurement findings

- Held-out policy CE on the frozen set has been flat since step 8,000 (1.086, 1.085, 1.085, 1.085, 1.092 at steps
  8k, 12k, 14k, 16k, 18k) while the training policy loss fell from 1.08 to 1.035. The frozen set's targets were
  produced by searches of the step 1,500–7,235 nets. It is a sound value yardstick (results do not age) and a
  poor policy yardstick: `step_16000.pt` scores CE 1.084 and 62.8% top-choice agreement on it, and CE 1.015 and
  66.7% on unseen positions written after that checkpoint. The search now overrules the policy in 33% of
  decisions, not 37%.
- The value head is no longer over-confident: the slope of result on prediction is 0.98, 0.93, 0.88, 0.95 by stage
  (it was 0.74 early at step 9,250).
- The reuse limit counts every position loaded. Dropping epyc-2's 2M positions into epyc-3's shard folder would
  allow 1.5 × 2M ÷ 256 = 11,700 trainer steps at full speed on data the net has already seen.
- `runs/epyc-2/shards` holds 170 files (2%) that the hash rule kept out of training after the frozen set filled.
  No checkpoint has seen them. A seed that copies the folder would train on them; kept apart, they are a
  ready-made unseen test set (about 39,000 positions) for the A/B. The 74 frozen files' originals are already
  pruned from that folder.

### 2.12 Card identity

With every card-identity embedding replaced by "unknown" (static card features kept): value corr 0.642 → 0.627,
policy CE 1.090 → 1.105, top-choice agreement 62.4% → 61.0%. The net already works mostly from card features.

## 3. Items included

Conventions: "default" is the value that reproduces epyc-2 exactly; "epyc-3" is what I would start with. Every new
key is added to `python/riftzero/config.py` DEFAULTS, `src/ai/selfplay/config.ts` and `TRAINING.md`.

### 3.1 (f) Decoupled heads, and the offline A/B that sets them

**What is computed.** Loss = `policyWeight` × policy CE + `valueWeight` × value MSE + `auxWeight` × auxiliary loss
(§3.4). Three optimiser parameter groups: trunk and policy head; `value_head`; `aux_head`. The value and auxiliary
groups use `lr × valueLrMult` and `lr × auxLrMult`. When every multiplier is 1 the optimiser has one group, as
today, so an epyc-2 checkpoint resumes bit for bit.

**Config (default → epyc-3).**
- `train.maxSampleReuse` 1.5 → from the A/B (I expect 3–4)
- `train.valueWeight` 1.0 → from the A/B (expect 0.4–0.5); `train.policyWeight` 1.0
- `train.valueLrMult` 1.0 → from the A/B; `train.auxLrMult` 1.0
- `train.valueSampleFrac` 1.0 (value and aux loss on a random fraction of each batch, divided by the full batch
  size, so its expected size is `valueWeight` × the fraction). One A/B arm only; delete the knob if it matches the
  equivalent `valueWeight` arm.
- `train.lr`, `train.schedule`, `train.warmupSteps` already exist and apply on `initFrom`.

**The A/B (deliverable).**
- `tools/make-ab-bundle.sh runs/epyc-2 [--train-hours 5]`, run on the EPYC, read-only on the run:
  packs the newest checkpoint older than the training shards (`init.pt`), the live checkpoint at the end of them
  (`live.pt`, the reference), the training shards (5 h ≈ 550k positions ≈ 20 GB), the hash-held-out shard files
  as the unseen test set (170 files today, ≈ 39k positions, 1.4 GB; no epyc-2 checkpoint trained on them, so
  `live.pt` can be scored on them too), the frozen held-out set, schema and card files, and a manifest with hashes.
  `--backfill-aux` rewrites the shards as v2 with the labels of §2.1 (`tools/backfill-aux.py`).
- `scripts/ab-train.sh <bundle> [--arms config/ab-arms.yaml]` on the home PC: for each arm, `python -m
  riftzero.abtrain` starts from `init.pt` exactly as epyc-3 will (`initFrom`: optimiser reset, new heads added),
  trains `reuse × N ÷ batch` steps on the static training set, then scores the test set.
- Scores per arm, in `ab/<arm>.json` and one `ab/summary.md`: value corr and MSE on unseen games (all, by stage,
  and with the matchup removed), the same on the training games (the memorising gap), policy KL and top-choice
  agreement by stage and decision kind, auxiliary R², each with a by-game bootstrap interval against the baseline.
- Built-in validity check: the baseline arm (reuse 1.5, weight 1) must land near `live.pt` on every score. If it
  does not, the harness is not reproducing the live trainer and no arm is trusted.
- `scripts/ab-match.sh <bundle> <armA> <armB>`: 200 paired games of raw policy against raw policy (minutes) and
  200 at 96 simulations (1–1.5 h), on fixed deals, through `tools/train-eval.ts` with a new `--best-sims N`.
- Default arms: baseline; reuse 3 / weight 0.5 / head lr 0.5; reuse 4 / 0.375 / 0.375; reuse 4 / 1.0 / 1.0 (the
  control that should show the value damage); reuse 6 / 0.25 / 0.25; the reuse-4 arm plus each of: all aux
  targets, the point difference alone, the next-turn points alone, slot swap, EMA 0.999, `lr` 1e-4, card-ID
  dropout 0.1, `valueSampleFrac` 0.375 at weight 1; and baseline plus all aux targets. About 14 arms at 5–15
  minutes each on the 5070 Ti, then two matches: one night.

**Files.** `python/riftzero/train.py` (loss, groups), `python/riftzero/abtrain.py` (new), `tools/make-ab-bundle.sh`,
`tools/backfill-aux.py`, `scripts/ab-train.sh`, `scripts/ab-match.sh`, `config/ab-arms.yaml`, `tools/train-eval.ts`.

**Tests.** Param groups: with multipliers 1 the optimiser state dict has the same keys and shapes as an epyc-2
checkpoint's and loads it; with `valueLrMult` 0.5 the value head's lr is half at every scheduler step. A mock-data
`abtrain` run of two tiny arms end to end (CPU, numpy shards from `tests/ai/selfplay/_make_shard.ts`). The
bundle script on a 3-file fake run directory.

**How we will know.** Before the run: the A/B table and the two matches. An arm is adopted if policy top-choice
agreement on the unseen test set rises by at least 2 points, unseen-game value corr does not fall by more than
0.005, and it does not lose the 96-simulation match (200 games resolve about ±7 points; the raw-policy match is the
sensitive one because raw policy is where the gain should appear). In the run: training-game win rate against
SearchAI (`tools/opp-trend.py`, about 400 games per 4 h with the new mix, ±5 points) and the rolling held-out
policy readings (§3.9) within the first day.

**Risk.** More passes make the value head memorise more (measured on 2026-11-28: MSE 0.663 at reuse 1.2–1.6, 0.742
at 3.15 with weight 1). The control arm measures exactly that, and the trainer logs the in-window against unseen
gap so it is visible within hours. A static offline window is not the live loop; the baseline-against-`live.pt`
check bounds that error.

### 3.2 (c) No exploration noise on fast moves

**Rule.** Already built: `search.fastNoise: false` plays fast (unrecorded) searches without Gumbel noise; full
searches keep it (`src/ai/selfplay/game.ts:37-41`). The `best` opponent follows the same rule.

**Config.** `search.fastNoise` true → false.

**Files.** `config/train-epyc-3.yaml` only. **Tests.** Exists in `tests/ai/selfplay/filters.test.ts`.

**How we will know.** Three readings within 6 hours of the start, all from files the run already writes:
- training games against SearchAI should step up from about 55% (1,100 games in 6 h at today's share, ±3 points;
  more with the new mix);
- `corr(q, z)` on new self-play shards (0.655 today, standard error 0.002 on two hours of data) should rise if
  results became less noisy;
- mean game length and the behaviour counters of §3.10.

**Risk.** Less variety in the positions visited. Full searches (23% of moves) still explore, deals are random and
15% of games are against other opponents. If the unseen-game value corr on the new rolling set falls over the
first window turnover (18 h), switch it back; it is a config change with a worker restart.

### 3.3 (i-1) Battlefield-slot swap augmentation

**What is computed.** In the trainer's batch builder, each sample is swapped with probability `bfSwapProb`: among
the battlefields that exist (`bf{i}:exists`), permute the slot-indexed columns: global `bf{i}:*` blocks and
`showdown:bf{i}`, entity `loc:bf{i}`, action `dest:bf{i}`, and the `order` value of the battlefield-card rows.
Pointers are entity references and do not change. Targets are unchanged (the options keep their rows). Self-play
and inference are untouched, so step-0 outputs are identical.

**Config.** `train.bfSwapProb` 0 → 0.5.

**Files.** `python/riftzero/dataset.py` (`swap_bf_slots`, called from `make_batch`; the column lists come from
`schema.json` names, nothing hard-coded), `python/riftzero/train.py`.

**Tests.**
- Exactness, in TS (`tests/ai/encode/bfswap.test.ts`): for random game states, physically swap the two
  battlefields in a cloned state (array order, `battlefieldIndex`, showdown index, pending destinations), encode,
  and compare with the column-permuted encoding of the original. This test is the authority on which columns
  move; it writes the column map the Python side reads (`tools/encode-schema.ts` adds `bfSlotColumns` to
  `schema.json` outside the hashed names, so the schema hash does not change).
- Python: the swap is an involution; a batch with one battlefield is unchanged; `pi`, `z`, masks untouched.

**How we will know.** A/B arm: unseen-game value corr should gain about what the two-view average gains today
(+0.010), and mean |v − v_swapped| should fall from 0.145 toward the noise floor. In the run: the trainer logs
`held_bfswap_absdiff` at each checkpoint; it should fall within a few thousand steps.

**Risk.** If some slot-dependent feature is missed, augmented inputs are slightly inconsistent. The exactness test
exists to catch that; the measured policy CE on swapped inputs (1.0934 against 1.0896) says any inconsistency in my
quick version is small. 3-battlefield formats are handled by permuting only existing slots.

### 3.4 (a) Auxiliary value targets

**What is recorded** (per position, from the actor's side, exact, at game end):
- `fdiff` = clip((my final points − opponent's final points) ÷ victory score, −1, 1);
- `pts2_me`, `pts2_opp` = points each side scores from this position until the first decision of turn t+2, ÷ 4,
  clipped to [0, 1]; `pts4_me`, `pts4_opp` the same to turn t+4, ÷ 8;
- `turnsLeft` = clip((last turn − t) ÷ 20, 0, 1) (recorded, loss weight 0).
`playGame` notes each seat's points at the first decision of every turn (`GameResult.turnPoints`);
`assignOutcome` fills the six numbers. Labels use outcomes only; no network input changes, so the schema hash and
`leak.test.ts` are untouched.

**Shard v2.** Header version 2. Each record keeps the v1 layout and appends a trailer: `u16 trailerVersion, u16
nAux, u32 flags, u32 gameId, u16 ply, u8 oppKind, u8 turn, f32 v0, f32 priorKL, f32 aux[nAux]` (48 bytes with 6
targets). Flags: 1 aux valid, 2 policy target valid, 4 back-filled (approximate), 8 boosted record (§3.6),
16 fixed-opponent game. `v0` is the raw root value and `priorKL` is KL(target ‖ prior) at generation; both are for
measurement. The v1 reader already skips to `recBytes`, so epyc-2's trainer could read v2 files; the v2 reader
gives v1 records flags 2 and no aux (masked).

**Model.** `aux_head = Linear(d, d) → GELU → Linear(d, 6)` on the global token, beside `value_head`. The last layer
starts at zero, so the head's first gradients into the trunk are zero and grow as it learns. Outputs: tanh for
`fdiff`, sigmoid for the other five. `forward` still returns `(value, logits)`; `forward(...,
return_aux=True)` adds the aux tensor. The existing outputs do not depend on the new head.

**Loss.** `auxWeight × Σ_k w_k × MSE_k` over samples whose aux flag is set (a batch with none skips the term).

**Config.** `target.aux` false → true (workers write v2); `model.auxHeads` 0 → 6; `train.auxWeight` 0 → 0.5
(from the A/B); `train.auxWeights` `{fdiff: 1, pts2: 0.5, pts4: 0.5, turnsLeft: 0}` (the weights of the test in
§2.2; the A/B has arms with the point difference alone and the next-turn points alone); `search.valueMixDiff` 0
(reserved, see below); `inference.sendAux` false.

**Mixing into the search value.** Not in epyc-3's first config. The wire format already has room (`RFR1` extra
floats). Today's probe says no: adding a fresh readout of the point difference to the net's value lifts
unseen-game correlation by 0.008, while a fresh readout of the result itself lifts it by 0.019, so the gain is
the fresh readout, not the point difference. Bring it in only if the trained head adds to predicting the result
once the value is known (partial correlation above 0.03 on the A/B test set), and then only after a paired match.

**Files.** `src/ai/selfplay/game.ts`, `opponents.ts`, `shards.ts`, `config.ts`; `python/riftzero/dataset.py`
(`read_shard`, `Record` with `__slots__`, `make_batch` adds `aux`, `aux_mask`, `flags`), `model.py`, `train.py`
(loss, logging `aux_r2_*` on the held-out set), `torch_backend.py` and `wire.py` only if `sendAux`,
`tests/ai/selfplay/_make_shard.ts`.

**Tests.**
- Step-0 identity (constraint 1), `python/tests/test_epyc3_init.py`: load the newest `runs/epyc-2/ckpt/step_*.pt`
  when present (otherwise a fixture checkpoint written by the old model class), build the old model and the new
  model through the epyc-3 `initFrom` path with aux heads, dropout, EMA and slot swap all configured; on 512
  positions, CPU, fp32, eval mode: `torch.equal` on value and on logits. Also: the only missing state-dict keys are
  `aux_head.*`, none unexpected; and the same check through `TorchBackend.infer` with `allowCpu`.
- TS: a scripted game with known scoring gives the expected six labels at chosen positions, including a game that
  ends before turn t+2 and a timeout; v2 round trip TS → Python; a v1 fixture shard still loads with aux masked.
- Python: aux loss ignores masked rows; a batch of only v1 records gives exactly today's loss.
- `tools/backfill-aux.py`: on a v2 shard stripped back to v1, the rebuilt `fdiff` matches the exact one within one
  point in at least 95% of positions (documents the approximation).

**How we will know.** Before the run: the aux arms against their twins in the A/B, on back-filled labels; success
is unseen-game value corr up by 0.01 overall with the policy unchanged, and a smaller gap between training and
unseen games (the surrogate gave +0.016 and a quarter off the gap). In the run: the
frozen epyc-2 held-out set stays as a second yardstick (§3.9), so `held_v_corr_*` continues the same curve across
the run boundary; the gap between in-window and unseen value corr should narrow over one window turnover (18–25
h). The aux heads' own R² is logged from the first checkpoint.

**Risk.** The aux loss can pull the trunk away from what the policy needs; the zero-initialised head, the weight
of 0.5 and the A/B bound that. Back-filled labels are approximate; they are flagged, and
`train.auxUseBackfilled` (default true) can drop them.

### 3.5 (i-2) Weight averaging for the net that plays

**What is computed.** The trainer keeps an exponential moving average of the weights: `ema ← decay × ema +
(1 − decay) × weights` after every step. With `emaDecay` > 0, `latest.pt` and `step_N.pt` carry the average under
`"model"` (what the inference servers and evals load) and the raw weights under `"raw_model"` (what the trainer
resumes from). At `initFrom` the average starts equal to the loaded weights.

**Config.** `train.emaDecay` 0 → 0.999 (a 1,000-step horizon, about the span of the 5-checkpoint average of §2.6),
if the match below agrees.

**Files.** `python/riftzero/train.py` (`save_checkpoint`, resume), `checkpoints.py` docstring. The server code
does not change.

**Tests.** With decay 0 the checkpoint has exactly today's keys. With decay 0.5 on a toy model the saved `"model"`
equals the hand-computed average and resume continues from `"raw_model"`. The step-0 identity test covers the
start.

**How we will know.** Before the run, on the home PC: the 5-checkpoint average of epyc-2 against `step_19250`, 200
paired games at raw policy and 200 at 96 simulations (`scripts/ab-match.sh`); the weights can be built from the
existing checkpoints with a ten-line script. Offline it already wins on unseen games (§2.6). In the run: held-out
readings should jitter less from checkpoint to checkpoint (sd 0.0045 on value corr today).

**Risk.** The playing net lags the trainer by about 1,000 steps. At 550 steps an hour that is two hours; at reuse 4
under an hour. Checkpoint files grow from 57 MB to about 80 MB.

### 3.6 (b) Early-game recording: the knobs, off at the start

**Decision.** Build the switches; do not turn them on in epyc-3's first config. The evidence is against the
proposed form:
- §2.3: without the mulligan, turns 0–4 hold exactly their share of the policy error.
- §2.3 retest: the mulligan's targets are noise at 96 simulations, so four times as many of them teaches little.
- §2.2: 2.5 times the early positions per game moves the early value by 0.003.
- §2.10: every decision in turns 0–3 costs 11% of the simulations and shows each game's result to the value head
  a quarter more often.

**Rule (built).** `search.fullProbByKind` and `search.fullSimsByKind` map a decision kind to its full-search
probability and budget; kinds not listed use `fullProb` and `fullSims`. `search.earlyTurns` with
`search.earlyFullProb` does the same by turn. The existing random draw is reused, so with the defaults the random
stream and every game are unchanged. Records made under a raised probability carry the "boosted" flag, and
`train.boostedValueWeight` multiplies their value and aux loss, so extra positions can teach the policy without
showing each game's result to the value head more often.

**Config.** All defaults (`{}`, `{}`, 0, `fullProb`, 1.0) in epyc-3's first config.

**What would turn it on.** The mulligan is the one early decision the policy has not learnt, and the fix is on
the search side. A ten-minute test on the home PC GPU (`tools/target-retest.ts` with a `--kinds mulligan --sims
96,384,1536` option): if two searches agree on the top keep more than half the time at 384 or 1,536 simulations,
set `fullSimsByKind: {mulligan: N}`. Only recorded mulligans pay (0.46 a game): +2.8% of simulations at 384.
@@E16@@

**Files.** `src/ai/selfplay/game.ts` (`SearchAgent.choose`), `config.ts`, `shards.ts` (flag),
`python/riftzero/train.py`, `tools/target-retest.ts`.

**Tests.** With defaults, the seeded mock game of `selfplay.test.ts` is byte-identical to today's. With
`fullProbByKind: {mulligan: 1}` both mulligans of every game are recorded and no other decision changes its draw.
`fullSimsByKind` changes the budget of that kind only. The loss weight applies only to flagged rows.

**How we will know.** The retest above decides whether to switch it on. If it is on: mulligan top-choice agreement
on the rolling held-out set (27% today), over two days.

**Risk.** None while off.

### 3.7 (g) Search

**g1. Use the leftover simulations.** After the last halving phase, any remaining budget goes to the surviving
candidates in score order, one at a time (this is what the reference implementation does with the remainder).
`search.shRemainder` `drop` → `last`. Worth 2% of simulations on average, 7 of 96 where there are 9 or more options.

**g2. Candidates per use.** `search.fastMaxConsidered` (default: `maxConsidered`) for fast searches;
`evalSearch.maxConsidered` already resolves separately; the coach passes its own. epyc-3: fast 4, pending the
home-PC rows. Ask the home PC for three more rows, net against net on the same weights, 200 paired games each:
24 simulations with 4 candidates against 24 with 16; 16 with 4 against 24 with 16; 96 with 8 against 96 with 16. If
16-with-4 holds level with 24-with-16, `fastSims` can drop to 16, which is 16% fewer simulations per game.

**g3. Edge keys by card id.** `search.edgeKeys` `object` → `card`, first in `evalSearch` and the coach only. At
the start of a search, `resampledIds(real, actor)` (exported from `src/ai/determinize.ts`, the same sets it
permutes) lists the objects whose identity a determinisation may change. In `Mcts`, every reference to such an
object in an option key is replaced by `cardId#k` (k = its rank among same-card objects of that owner in this
determinisation), for the whole simulation, so "the opponent plays hand object 37" becomes "the opponent plays
Card X". Keys not seen when the node was expanded keep the existing default prior.

**Files.** `src/ai/selfplay/mcts.ts`, `config.ts`, `game.ts` (fast `maxConsidered`), `src/ai/determinize.ts`
(export only), `src/ai/selfplay/nn-evaluator.ts`, `tools/train-eval.ts` (`--mine-edge-keys`).

**Tests.** With defaults, `tools/perf-golden.sh check` against a baseline recorded on `main` (same hashes) and the
determinism test in `mcts.test.ts`. `shRemainder: last`: simulations used equal the budget for every option count
from 2 to 40 at 24, 96 and 800 (a table test against §2.4's arithmetic). `resampledIds`: over random states, every
object whose card differs between two determinisations is in the set, and no object outside it ever differs. Card
keys: two determinisations with the same card in different hand objects reach the same edge; two copies of one
card give two distinct keys; searches stay deterministic for a seed.

**How we will know.** g1 and g2: the home-PC rows above (200 paired games resolve ±7 points; net against net on
fixed deals is the sharpest test available). g3: the sims-match at 800 simulations with and without card keys, 100
paired deals, as the status review asked. Training keeps object keys unless a 96-simulation match shows no loss.

**Risk.** g3 changes which priors opponent nodes see (more default priors); that is why it starts outside
training. g1 is safe. g2 at 4 candidates narrows exploration on fast moves, which are not recorded.

### 3.8 (d) Opponent mix and eval opponents

**Training mix.** `selfplay.opponents.weights` `{self 0.85, best 0.05, bot 0.05, searchai 0.05}` → `{self 0.88,
searchai 0.09, bot 0.01, best 0.02}`. Bot games tell little (§2.8); `best` games are costly self-play with half the
data; SearchAI games are the cheapest independent results and the trend measure gets 1.8 times the sample (about
340 games an hour). Games per hour stay the same (423 lane-seconds a game before and after) and recorded
positions rise by 1.7%.

**Eval.** New opponents in `tools/train-eval.ts` and the launcher:
- `searchai-strong`: SearchAI with `eval.searchAiStrong` (larger `turnNodes`, `turnBudget`, `replanNodes`),
  never used in training;
- `anchor:<name>`: frozen checkpoints from `eval.anchors` (`{e2-3000: …/step_3000.pt, e2-9751: …/step_9751.pt,
  e2-final: …}`), copied into `runs/epyc-3/anchors/` at start and served from extra inference slots (3 and up).
- `eval.gamesByOpponent` `{searchai: 80, searchai-strong: 60, anchor:*: 40 each, bot: 40, best: 0}`, all on
  `eval.dealSeed: 1`. Against the anchors both sides search at `evalSearch`, so a pair costs about what `best` did.

**Files.** `config/train-epyc-3.yaml`, `tools/train-eval.ts`, `python/riftzero/launch.py`, `torch_backend.py`
(anchor slots), `src/ai/selfplay/client.ts` (slot constants), `python/riftzero/elo.py`, `dashboard.py`.

**Tests.** Slot routing: a request tagged with an anchor slot is answered by that file's weights (mock backend
with per-slot values, as `server.test.ts` does for slots 0–2). Config validation of the new opponent names. Eval
JSON has one result block per opponent with `perGame`.

**How we will know.** The anchors give a scale that does not depend on SearchAI: epyc-3 should pass 50% against
`e2-final` within a day or two if the batch works at all, and that reading cannot be explained by learning
SearchAI's habits. If the score against `searchai` rises while `searchai-strong` and the anchors do not, the net is
fitting the training opponent.

**Risk.** Nine percent of games against one hand-written opponent invites that fitting; the never-trained
opponents are there to show it. Calibrate `searchai-strong` first: it should beat plain SearchAI about 60–40 in a
bot-only match (CPU, no net) and stay under about 3x its time per game.

### 3.9 (i-3) Shard bookkeeping, seeding and held-out sets

**Seeding from epyc-2.** `train.seedShardsFrom: runs/epyc-2/shards` loads that folder's newest `replayPositions`
into the window as already-counted files: no reuse budget (§2.11), never deleted (pruning only touches the run's
own folder). Files the hash rule held out in epyc-2 and any name in `runs/epyc-2/holdout` are skipped, so they
stay unseen. v1 records have aux masked;
`tools/backfill-aux.py --out runs/epyc-3/seed` can add approximate labels first.

**Held-out sets.** Three readings at every checkpoint:
- epyc-3's own frozen set (as today);
- `train.extraHoldout: {e2: runs/epyc-2/holdout}`, read-only: the same 16,384 positions epyc-2 was measured on,
  so the value curve continues across the run boundary;
- `train.holdoutRollingKeep: 16384`: the newest held-out positions, for policy readings on fresh targets (KL and
  top-choice agreement by stage and decision kind) and for the in-window gap.
Also logged: value corr with the matchup removed, and on mirror games only.

**Per-record bookkeeping** (in the v2 trailer): game id, ply, opponent kind, flags, raw root value, prior KL.
This is what makes per-game hold-out, the opponent split and "how often does the search overrule the policy"
exact instead of rebuilt by heuristics.

**Files.** `python/riftzero/dataset.py`, `train.py`, `dashboard.py`.

**Tests.** A seeded window adds zero to `total_positions`; frozen epyc-2 names are never loaded; a source folder is
never written or pruned (run the test on a read-only directory). Rolling set never overlaps the window.

**How we will know.** It is measurement. The check is that `held_e2_v_corr` at step 0 equals epyc-2's own reading
for the checkpoint epyc-3 starts from, to three decimals.

**Risk.** For the first hours every sample comes from epyc-2 games the net has already trained on. That is what
continuing epyc-2 would have done.

### 3.10 (h) Behaviour telemetry

**What is recorded.** In `playGame`, per seat and keyed by agent kind (net, best, searchai, bot), from the state
at each decision: at `endTurn`, ready runes and unspent energy; cards played in the turn; whether a `playCard`
option was on offer when the seat passed or ended the turn. Worker stats gain `behaviour[kind] = {turns,
unspentEnergy, readyRunesAtEnd, cardsPlayed, passes, passesWithPlayable}`. SearchAI's figures come from the same
games, so the two columns sit side by side. Nothing is drawn from any random generator.

**Files.** `src/ai/selfplay/game.ts`, `worker.ts`, `python/riftzero/status.py`, `dashboard.py`.
**Tests.** A scripted game with known plays gives the expected counters; the seeded mock game is unchanged.
**How we will know.** It is measurement; the first reading is the baseline. **Risk.** None to the run.

### 3.11 (e) Card-ID dropout

**What is computed.** In training mode only, each entity's identity-embedding index is replaced by "unknown" with
probability `cardIdDropout`; the static-feature lookup keeps the true index. Eval mode is untouched.

**Config.** `model.cardIdDropout` 0 → 0 for epyc-3, or 0.1 if its A/B arm is within noise of its twin.
**Files.** `python/riftzero/model.py` (`forward`), `train.py`. **Tests.** Eval-mode outputs equal with any rate;
at rate 1 in train mode the embedding rows used are all "unknown".
**How we will know.** Not on four decks. Its payoff test is the day the pool widens: value and policy on a deck
the net has not trained on. §2.12 says the net is already mostly feature-driven, so I expect a small effect.
**Risk.** A small loss of precision on the four training decks; the arm measures it.

## 4. Left out

- **Mixing the aux prediction into the search value now:** no evidence yet that it adds to the value on unseen
  games; the criterion is in §3.4.
- **Recording every decision in turns 0–4 (candidate b), as a setting:** §3.6. The knobs are built and off.
- **A turns-remaining head:** recorded (4 bytes), weight 0. It is constant within a game like the result, and the
  probe reads it poorly (§2.2).
- **Surprise-weighted sampling:** the error is concentrated (top 20% of positions hold 63%), but part of that is
  target noise the policy cannot learn. The v2 trailer records the prior KL so it can be tested offline first.
- **Search-dependent full-search probability** (fewer full searches where the prior is above 0.9): saves at most
  8% of simulations and changes what the value head sees; not worth a new mechanism yet.
- **Policy target pruning:** it answers visit-count targets with forced playouts; these targets are the Gumbel
  completed-Q policy, which has no forced visits to prune.
- **A different z/q mix:** 0.25 was chosen by an offline A/B two days ago and nothing since contradicts it; it can
  be one more arm in `config/ab-arms.yaml`.
- **Auxiliary policy targets (the opponent's reply):** only 23% of decisions are recorded, so the next decision's
  target exists for a quarter of positions at best.
- **Value calibration or temperature in search:** the slope is now 0.88–0.98 (§2.11).
- **Recording the fixed opponent's decisions as value-only samples:** the value head is short of games, not
  positions.
- **Frozen checkpoints as training opponents:** the drift they guard against has not shown since the rune filter;
  they go into the eval instead.
- **Two-view value averaging at inference:** twice the evaluations in self-play; the augmentation should give
  most of it for nothing. Reasonable for the coach later.
- **Larger model, learning-rate drop as a run setting:** A/B arms on the home PC, not design changes.
- **Text embeddings:** out of scope; they change the inputs.
- **`cScale`, `autoPassOwnChain`, in-step RNG reseed:** no new evidence.

## 5. Constraints

1. **Starts from epyc-2's newest checkpoint with identical outputs.** No input changes, so the schema hash is the
   same. The new head reads the global token and feeds nothing back. EMA starts equal to the weights. Dropout and
   slot swap act in training only. The test is `python/tests/test_epyc3_init.py` (§3.4), bit-exact on CPU.
2. **No hidden information in inputs.** No input changes at all; labels use outcomes; `leak.test.ts` is untouched
   and stays in the targeted test list.
3. **Engine untouched.** No file under `src/engine` or `src/cards` changes. `determinize.ts` gains an export only.
4. **Old shards load.** v1 records read as today with aux masked; seeding is §3.9.
5. **Every change is a config switch with epyc-2 defaults.** Checked three ways: `resolve()` of
   `config/train-epyc-2.yaml` on the branch equals `runs/epyc-2/resolved.json` plus only new keys at their
   defaults; `tools/perf-golden.sh check` against a `main` baseline; the seeded mock game writes a byte-identical
   v1 shard.
6. **Replay memory.** Measured today: 35.5 KB per position, trainer RSS 70.1 GB at 2.0M. The v2 trailer is 48 bytes
   (0.14%): 96 MB per 2M on disk, and about 0.3–0.5 GB in the trainer with Python object overhead, offset by
   giving `Record` `__slots__`. The window stays at 2.0M positions. EMA adds 23 MB per checkpoint file. If §3.6
   is ever switched on for whole turns, every extra recorded position per game costs 2.5 GB at the same number of
   games in the window.
7. **Determinism.** No new random source in TS: the full-probability rule reuses the existing draw, card keys and the
   remainder rule are pure functions of the state, telemetry and labels read the state only. Trainer-side
   randomness (slot swap, dropout, value mask) uses the window's seeded numpy generator and torch's seeded
   generator.

## 6. Suggested `config/train-epyc-3.yaml` (differences from epyc-2)

```yaml
run: { name: epyc-3 }
search: { fastNoise: false, shRemainder: last, fastMaxConsidered: 4 }  # fastMaxConsidered pending the home-PC rows
evalSearch: { fullSims: 96 }                    # edgeKeys: card once the 800-sim match confirms
target: { aux: true }
model: { size: medium, auxHeads: 6, cardIdDropout: 0 }
selfplay: { opponents: { weights: { self: 0.88, searchai: 0.09, bot: 0.01, best: 0.02 } } }
train:
  initFrom: runs/epyc-2/ckpt/step_<newest>.pt
  seedShardsFrom: runs/epyc-2/shards
  extraHoldout: { e2: runs/epyc-2/holdout }
  holdoutRollingKeep: 16384
  maxSampleReuse: 3.0      # A/B decides: reuse, valueWeight, valueLrMult, auxWeight
  valueWeight: 0.5
  valueLrMult: 0.5
  auxWeight: 0.5
  bfSwapProb: 0.5
  emaDecay: 0.999
eval:
  opponents: [searchai, searchai-strong, "anchor:e2-3000", "anchor:e2-9751", "anchor:e2-final", bot]
  gamesByOpponent: { searchai: 80, searchai-strong: 60, "anchor:e2-3000": 40, "anchor:e2-9751": 40, "anchor:e2-final": 40, bot: 40 }
  dealSeed: 1
```

The values marked "A/B decides" are placeholders until the home-PC table exists. If the A/B cannot run before
Jonathon wants to start, begin with reuse 1.5, weights 1 and the rest as above, and change the trainer settings
live (they apply on a trainer restart without a new run).

## 7. Order of work (on `feat/epyc-3`)

1. **Shard v2 reader and writer, flags, `Record` slots, v1 fixtures** (§3.4, §3.9). Everything else builds on it.
2. **`tools/backfill-aux.py`** from the game-rebuilding rule of §2.1, with its accuracy test.
3. **Trainer knobs and the aux head**: weights, parameter groups, slot swap, EMA, dropout, boosted-record weight,
   value mask; then the step-0 identity test against epyc-2's newest checkpoint.
4. **A/B bundle and harness** (§3.1). Hand the bundle to the home PC as soon as this passes its mock test; the
   rest of the list does not block it. First results the next morning.
5. **Self-play side**: exact aux labels in `playGame`, full-search probability by kind, telemetry, opponent kind
   and game id in the trailer.
6. **Search**: remainder rule, `fastMaxConsidered`, card keys with `resampledIds`; then ask the home PC for the
   net-against-net rows and the 800-simulation key match.
7. **Eval and measurement**: `searchai-strong` (calibrated without the net), anchor slots, the three held-out
   sets, seeding, dashboard panels.
8. **Config, `TRAINING.md`, CHANGELOG**; then the gates: `npx tsc -p .`, the targeted tests, the full suite
   compared by name with the known failures, `tools/perf-golden.sh check` with defaults against a `main`
   baseline, the fuzzer (no engine change, so it is a formality), and a mock-backend smoke on a scratch run name
   and the 48100 port range.
9. **A written summary for Jonathon** with the A/B table, the match results and the proposed config. He decides
   when epyc-3 starts.

Steps 1–4 are the critical path, because the A/B needs a night on the home PC and sets the values that matter
most. Steps 5–7 can be done in parallel by separate agents; they touch different files except `game.ts`
(steps 5 and 6: one owner).

## 8. What I did not check

- No strength match of any kind: the box has no free GPU. Every "expected gain" above is from held-out scores,
  arithmetic on recorded data, or earlier matches in the CHANGELOG.
- The slot-swap exactness for pending decisions that reference a battlefield by number; the TS test in §3.3 is the
  check.
- Whether the home PC has the RAM for a 550k-position bundle (20 GB in memory). `--train-hours 3` gives 12 GB.
- The probes of §2.2 use a frozen trunk or a small surrogate net. They show what the targets contain and that the
  mechanism works, not how much the full net gains. The A/B is the test.
