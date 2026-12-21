# Win% from the trained net: calibration (2026-11-30)

The net's value is not a win chance until it is calibrated: a raw 75% from the value head won 62% of the time.
`tools/calibrate-nn.py` measures that on games the checkpoint was not trained on and writes
`data/nn-calibration.json`; `src/ai/coach/nn-calibration.ts` loads it and turns a value into the win% the coach shows.

Current files: `data/nn-calibration.json` is **epyc-2 step 19,250**, schema 2349895024 (v1), fitted 2026-11-30; full
report `docs/ai/nn-calibration-report-2026-11-30.txt`. `data/nn-calibration-v2.json` (read under `RIFTFORGE_SCHEMA=2`) is
**epyc-3 step 258,000**, schema 3747784266, fitted 2026-12-21 on 20-deck games; report
`docs/ai/nn-calibration-report-2026-12-21.txt`, summary in "epyc-3 step 258,000" at the end of this file. The sections
in between describe the epyc-2 fit.

## What was measured

- **Data.** 412 shard files of epyc-2 that step 19,250's trainer had not loaded when it saved the checkpoint at 10:21
  (its own list of seen shards is stored in the checkpoint): 3,296 games, 96,700 positions, finished between 10:21 and
  11:26 by the weights of the time (the trainer reached step 19,750 meanwhile). The 489 games against fixed opponents (recorded from the net's seat only)
  are left out of the fit, which leaves **2,807 self-play games / 88,991 positions**. No game hit the turn cap.
- **Split.** By game: 1,403 games to fit, 1,404 to test. Every interval is a bootstrap over games.
- **Second test set.** The run's frozen held-out set (`runs/epyc-2/holdout`: 519 self-play games, 15,512 positions,
  played on 2026-11-29 by much older weights) took no part in the fit. On it the tool reproduces the trainer's own
  held-out numbers for step 19,250 (value MSE 0.5955 here, 0.5956 in `metrics.jsonl`), so CPU fp32 scoring matches
  the bf16 GPU path.
- **Model.** Per turn bucket (the trainer's stages: turns 0–3, 4–7, 8–11, 12+),
  `winProb = sigmoid(a + b · logit(clip((v + 1) / 2, 0.001, 0.999)))`. `b` below 1 pulls the number towards 50%;
  `a` below 0 lowers it for the player about to act. A slope alone, two slopes (ahead / behind) and one fit for all
  turns were compared on the test games; see "Choices" below.

## Results: value head (no search)

Test games, before → after calibration:

| Turns | a (95% CI) | b (95% CI) | Positions | Brier | Log loss | Mean predicted → calibrated / actual |
|---|---|---|---|---|---|---|
| 0–3 | −0.116 (−0.22, −0.02) | 0.727 (0.63, 0.85) | 3,472 | 0.2294 → 0.2251 | 0.6519 → 0.6409 | 57.4% → 53.2% / 52.5% |
| 4–7 | −0.187 (−0.24, −0.13) | 0.731 (0.65, 0.82) | 11,866 | 0.1981 → 0.1936 | 0.5804 → 0.5678 | 57.5% → 52.5% / 52.5% |
| 8–11 | −0.276 (−0.35, −0.23) | 0.731 (0.67, 0.80) | 17,652 | 0.1451 → 0.1407 | 0.4429 → 0.4312 | 57.7% → 52.8% / 53.1% |
| 12+ | −0.321 (−0.40, −0.23) | 0.771 (0.70, 0.85) | 11,790 | 0.1121 → 0.1084 | 0.3483 → 0.3368 | 55.6% → 51.8% / 52.1% |
| all | | | 44,780 | 0.1570 → 0.1528 | 0.4706 → 0.4588 | 57.1% → 52.5% / 52.6% |

Reliability, all turns, test games (predicted → actual win rate):

| Bin | Raw: n | Raw: predicted → actual | Calibrated: n | Calibrated: predicted → actual |
|---|---|---|---|---|
| 0–10% | 5,967 | 3.7% → 3.2% | 4,788 | 4.3% → 2.2% |
| 10–20% | 3,587 | 15.0% → 16.1% | 3,978 | 15.1% → 12.8% |
| 20–30% | 3,007 | 24.9% → 27.7% | 3,914 | 24.9% → 26.3% |
| 30–40% | 2,755 | 34.9% → 35.8% | 3,739 | 35.1% → 36.7% |
| 40–50% | 2,787 | 45.0% → 42.2% | 3,897 | 45.1% → 45.8% |
| 50–60% | 3,002 | 55.0% → 47.7% | 4,476 | 55.1% → 52.7% |
| 60–70% | 3,633 | 65.1% → 54.1% | 4,851 | 65.1% → 63.3% |
| 70–80% | 4,290 | 75.2% → 62.5% | 4,800 | 74.8% → 76.5% |
| 80–90% | 5,318 | 85.1% → 75.0% | 4,269 | 85.0% → 88.1% |
| 90–100% | 10,434 | 96.6% → 93.3% | 6,068 | 95.8% → 97.1% |

The head is honest when it thinks the player to act is behind and 7–13 points too high when it thinks that player is
ahead. That is why the fit needs an intercept, not just a slope. Largest gap after calibration: 3 points (by stage:
up to 7 points in single bins of 500–800 positions; the per-stage tables are in the report).

On the frozen held-out set (older games): Brier 0.1480 → 0.1455, log loss 0.4451 → 0.4391. Turns 8+ improve;
turns 0–3 get slightly worse there (log loss 0.6095 → 0.6143, 1,251 positions), turns 4–7 are flat.

## Results: search value (self-play's 96 simulations, the `q` field)

| Turns | Fitted b (95% CI) | Brier raw → fitted | Log loss raw → fitted |
|---|---|---|---|
| 0–3 | 0.867 (0.75, 1.01) | 0.2250 → 0.2243 | 0.6411 → 0.6392 |
| 4–7 | 0.891 (0.79, 1.00) | 0.1863 → 0.1863 | 0.5488 → 0.5490 |
| 8–11 | 0.844 (0.78, 0.93) | 0.1307 → 0.1311 | 0.4035 → 0.4059 |
| 12+ | 0.913 (0.81, 1.03) | 0.0958 → 0.0957 | 0.2987 → 0.2993 |
| all | | 0.1436 → 0.1436 | 0.4328 → 0.4338 |

The raw search value is already honest: its worst bin is off by 2.9 points (75.0% predicted, 72.1% actual), and the
fit does not improve the test games. So the file keeps the search value **uncalibrated** (`identity: true`, a = 0,
b = 1) and records the fitted numbers for reference.

Value head against search value on the same test positions (Brier, lower is better):

| Turns | Value head, calibrated | Search value (96 sims), raw | Mean of the two, calibrated |
|---|---|---|---|
| 0–3 | 0.2251 | 0.2250 | 0.2234 |
| 4–7 | 0.1936 | 0.1863 | 0.1875 |
| 8–11 | 0.1407 | 0.1307 | 0.1333 |
| 12+ | 0.1084 | 0.0958 | 0.0990 |
| all | 0.1528 | 0.1436 | 0.1456 |

## The deck matchup alone

A predictor that knows only the two decks (win rate of the pair on the fit games), and one that also knows who goes
first, against the calibrated net, on the test games:

| Turns | Brier: coin | Decks | Decks + who is first | Net | Decks' share of the net's skill (with first) | Variance of the raw value between matchups (split by first) |
|---|---|---|---|---|---|---|
| 0–3 | 0.2500 | 0.2310 | 0.2245 | 0.2251 | 76% (102%) | 55% (71%) |
| 4–7 | 0.2500 | 0.2257 | 0.2226 | 0.1936 | 43% (49%) | 32% (44%) |
| 8–11 | 0.2500 | 0.2207 | 0.2182 | 0.1407 | 27% (29%) | 23% (29%) |
| 12+ | 0.2500 | 0.2153 | 0.2209 | 0.1084 | 25% (21%) | 26% (28%) |

"Share of skill" is the Brier improvement over a coin flip that the decks alone reach, divided by the net's.
In turns 0–3 the net knows nothing that the two decklists and the coin toss do not: 71% of the variation of its value
is which matchup it is and who goes first, and that predictor scores the same as the net. The search value is no
better there (0.2250). From turn 8 the net is mostly reading the board.

Self-play win rates of this net (2,807 games; the player who goes first wins 58.6%):

| Deck | vs Mordekaiser | vs Rek'Sai | vs Azir | vs Vex |
|---|---|---|---|---|
| Mordekaiser | – | 66.7% | 52.3% | 32.4% |
| Rek'Sai | 33.3% | – | 45.2% | 26.6% |
| Azir | 47.7% | 54.8% | – | 26.7% |
| Vex | 67.6% | 73.4% | 73.3% | – |

(320–370 games per pair.)

## Choices

- **Show the search value as the win%.** It predicts the result better than the calibrated value head at every stage
  from turn 4 (overall Brier 0.1436 against 0.1528), it needs no correction at 96 simulations, and the move ranking
  comes from the same search, so the headline number and the per-move numbers agree. Averaging the two is not better
  than the search value alone.
- **Use the value head only where there is no search**: a forced move (`NNAnalysis.sims === 0`), `NNCoach.evaluate`,
  or a quick one-inference-per-position graph. There it must go through the `value` calibration.
- **Do not show both as two win chances.** The gap between them (calibrated head minus search value) is useful as a
  flag that looking ahead changed the picture, not as a second estimate.
- **Intercept for the value head, none for the search value.** Test log loss, value head: raw 0.4706, slope only
  0.4638, intercept and slope 0.4588. Two other splits of the same games give the same order (0.4887 / 0.4766 /
  0.4726 and 0.4712 / 0.4635 / 0.4582), and so does the held-out set. Two slopes (ahead / behind) did no better than
  intercept and slope (tried on the first 2,104 games). Search value: an intercept changes nothing (0.4337 / 0.4338),
  and on the two other splits the fit moves the log loss by −0.0009 and +0.0011: nothing to apply.
- **Fit on the fresh shards, not on the frozen held-out set.** The held-out set is 519 self-play games, too few for
  four stages (slope intervals of ±0.2), and they were played by weights from a day earlier. It is used as an
  independent check instead.

## Where it is used

`src/ai/coach/analyse.ts` (`analyseNet`) and `tools/review.ts --net / --server`: the review shows the search value
through the `search` source, the value head through the `value` source for forced moves and as the "without search"
figure, marks the turns where `matchupShare` is at least 0.5, quotes `matchupPrior` and the first-player rate in the
header, and warns when the checkpoint served is not this file's (SHA-256 of the checkpoint file when it is known,
else the step). See `docs/agents/coach.md`. How much a cost moves from one search to the next is a separate
measurement: `tools/coach-noise.ts` → `data/coach-net-noise.json`.

## What the search value still needs

The coach will search at about 800 simulations with no root noise. That is a different statistic from self-play's
96 simulations with noise, and it has not been measured. Until it is, the `search` source is the 96-simulation
result (no correction) and `calibrate(...).fittedAtSims` says 96.

Data needed: decisions from games the checkpoint was not trained on, each with the coach's own search value at the
coach's budget, the raw value, the turn, and the game result, from both seats. About 2,000 games gave slope
intervals of ±0.1 here. `tools/record-search-values.ts` records exactly that: it plays self-play games as the run
does and, at a random 6% of decisions, also runs `NNCoach.analyse` at `--sims` without letting it steer the game.
It needs a GPU inference server, so it has only been tested with an in-process stand-in evaluator, never against
a real net.

```bash
# home PC, checkpoint bundle as for scripts/sims-match.sh (tools/make-sims-bundle.sh on the EPYC), server on a free port
PYTHONPATH=python .venv/bin/python -m riftzero.infer_server --run runs/<bundle> --port 47100 --gpu 0 --backend torch &
node --import tsx tools/record-search-values.ts --run runs/<bundle> --port 47100 --games 2000 --sims 800 --out runs/<bundle>/search-values.jsonl
PYTHONPATH=python .venv/bin/python tools/calibrate-nn.py import-jsonl --jsonl runs/<bundle>/search-values.jsonl \
    --run runs/<bundle> --ckpt runs/<bundle>/ckpt/latest.pt --sims 800 --description "NNCoach.analyse, 800 simulations, no noise" --out search800.npz
PYTHONPATH=python .venv/bin/python tools/calibrate-nn.py fit --rows <value rows>.npz --search-rows search800.npz --run runs/<bundle> --out data/nn-calibration.json
```

The value rows must come from the same checkpoint file (the tool compares the SHA-256).

## Refitting (new checkpoint, or after an encoder change)

```bash
# 1. copy the checkpoint out of the run (the run prunes old ones); on a training box keep the GPU out of it
cp runs/epyc-2/ckpt/step_<N>.pt /tmp/ck.pt
# 2. wait for games the checkpoint has not seen (about 380 shard files an hour on the EPYC), then score them
CUDA_VISIBLE_DEVICES="" PYTHONPATH=python .venv/bin/python tools/calibrate-nn.py extract --run runs/epyc-2 --ckpt /tmp/ck.pt \
    --shards runs/epyc-2/shards --unseen --out /tmp/fresh.npz               # ~135 positions/s on 8 busy CPU threads
CUDA_VISIBLE_DEVICES="" PYTHONPATH=python .venv/bin/python tools/calibrate-nn.py extract --run runs/epyc-2 --ckpt /tmp/ck.pt \
    --shards runs/epyc-2/holdout --out /tmp/holdout.npz
# 3. fit, test, write
PYTHONPATH=python .venv/bin/python tools/calibrate-nn.py fit --rows /tmp/fresh.npz --search-rows /tmp/fresh.npz \
    --check-rows /tmp/holdout.npz --run runs/epyc-2 --out data/nn-calibration.json --report /tmp/calibration.txt
```

`extract --skip-rows a.npz b.npz` leaves out shards an earlier extraction read, so more games can be added later;
`fit --rows` takes several files. `--device cuda` scores on an idle GPU. `fit` decides two things from the test
games and says so in the report: whether a source gets an intercept (`--intercept auto|yes|no`) and whether its fit
is applied at all (`--identity auto|yes|no`; not applied when it gains 0.001 log loss or less over the raw value).

## File format (`data/nn-calibration.json`, format `riftforge-nn-calibration`, version 1)

```jsonc
{
  "format": "riftforge-nn-calibration", "version": 1,
  "schemaHash": 2349895024,                       // encoder schema of the checkpoint; the loader refuses any other
  "checkpoint": { "run": "epyc-2", "step": 19250, "file": "step_19250.pt", "sha256": "…", "modelSize": "medium" },
  "date": "2026-11-30",
  "model": "winProb = sigmoid(a + b * logit(clip((value + 1) / 2, eps, 1 - eps))) …", "eps": 0.001,
  "sources": {
    "value":  { "sims": 0,  "symmetric": false, "identity": false, "description": "…",
                "stages": [ { "lo": 0, "hi": 4, "a": -0.11641, "b": 0.72723, "aCi": [..], "bCi": [..], "pooled": false,
                              "fitPositions": 3470, "fitGames": 1291 }, …, { "lo": 12, "hi": null, … } ],
                "test": { "all": { "positions", "games", "base", "raw", "calibrated", "reliabilityRaw", "reliabilityCalibrated" },
                          "byStage": { "t0_4": …, "t4_8": …, "t8_12": …, "t12p": … }, "oneFitForAllTurns": … } },
    "search": { "sims": 96, "symmetric": true, "identity": true, "stages": [ { "lo": 0, "hi": 4, "a": 0, "b": 1,
                "fitted": { "a": 0, "b": 0.86734, "bCi": [..] }, … } ], "test": … }
  },
  "matchup": { "legends": { "<legend card id>": { "name", "deck" } },
               "pairs": { "<my legend id>|<opponent's legend id>": { "winRate", "games" } },
               "firstPlayer": { "winRate": 0.58639, "games": 2807 },
               "byStage": [ { "lo", "hi", "tag", "positions", "brierBase", "brierMatchup", "brierMatchupFirst", "brierNet",
                              "skillShare", "skillShareWithFirst", "valueVarianceShare", "valueVarianceShareWithFirst", … } ] },
  "data": { "valueRows": [..], "searchRows": [..], "positions", "games", "testFrac", "splitSeed", "checks": [..] },
  "notes": [ "…" ],
  "selfCheck": [ { "source", "turn", "value", "winProb" }, … ]   // computed in Python; the TypeScript test recomputes them
}
```

Stages are `[lo, hi)` in `GameState.turn`, contiguous from 0, the last one open (`hi: null`).
Rows file (`extract` / `import-jsonl` output, `.npz`): arrays `v, z, q, turn, player, first, my_legend, opp_legend,
game, shard` (one entry per position; legends are card-table rows) and a JSON `meta` string (run, step, schema hash,
checkpoint SHA-256, shard file names, search simulations).

## Loader (`src/ai/coach/nn-calibration.ts`)

```ts
import { loadNNCalibration, calibrate, matchupPrior, matchupShare, checkpointNote } from './src/ai/coach/nn-calibration.ts';

const cal = loadNNCalibration();                 // data/nn-calibration.json; throws NNCalibrationError if the file was
                                                 // fitted for another schemaHash() than this build's, or is malformed
const a = await nn.analyse(state, player, { sims: 800 });           // NNCoach
const w = calibrate(cal, a.value, state.turn, a.sims > 0 ? 'search' : 'value');
// w.winProb (0..1, for `player`, who is about to act), w.rawWinProb, w.stage, w.slope, w.fittedAtSims (96 today)
const staticRead = calibrate(cal, a.rootValue, state.turn, 'value').winProb;   // the head alone, for the "search changed it" flag
// per candidate: calibrate(cal, c.q, state.turn, 'search') when c.q !== null
matchupPrior(cal, myLegendCardId, oppLegendCardId);   // { winRate, games } in the net's self-play, or null (deck not in the pool)
matchupShare(cal, state.turn);                        // the row of the matchup table for this turn, or null
checkpointNote(cal, servedStep, runName);             // a sentence when the net in use is not the calibrated checkpoint
```

Rules for callers:

- A value is that of the **player about to act** (what `NNCoach` returns for the decision's player). Calibrate that
  value and show the other seat as 100% minus it. With an intercept, calibrating a negated value gives another number.
- A search value of exactly ±1 (a decided game) comes out as 99.9% / 0.1% because of the clip; print "won" / "lost".
- The numbers mean "if both players play like this net". Against the run's weaker fixed opponents the net's seat won
  70.9% where the calibrated value said 61.5%.
- Decks outside the four in the pool were not measured; `matchupPrior` returns null for them.
- Hidden information: the calibration only maps a number the net produced; it adds no input. The matchup table uses
  the two decklists, which the project treats as known.

## Findings for the training side

- **The value head is about 4.5 points optimistic for the player to act** (mean raw 57.1% against 52.6% actual),
  and the excess is all on the "ahead" side. It is there on positions the checkpoint trained on too (40 recent seen
  shards: 57.1% against 53.3%), so it is not a generalisation effect. Games against weaker fixed opponents (the net's
  seat wins 71%, 8% of positions) can explain about 1.5 points of it. The search value does not have it (53.1%
  against 52.6%). Cause not found.
- **Memorisation gap.** On those seen shards (320 games) the raw value's Brier is 0.139, on the unseen games 0.162
  (slope of result on prediction 0.96 against 0.89).
- **The early game is the matchup.** See the table above; lower-variance value targets for turns 0–4 are the planned
  fix (epyc-3).

## epyc-3 step 258,000, 20 decks (2026-12-21)

Refit for `review-last` (plan step S6): the file before it was step 64,500 on four decks.

- **Data.** 658 shard files of epyc-3 that step 258,000's trainer had not loaded when it saved the checkpoint (21
  December, 20:00 UTC): 4,860 games, 160,860 positions, played in the two hours after it by the weights of the time.
  581 games against a fixed opponent are left out, which leaves **4,279 self-play games / 150,627 positions**, all 20
  decks. Split by game: 2,139 to fit, 2,140 to test. Every figure below is on the test games.
- **Search value (self-play's 96 simulations): still shown as it is.** Brier 0.1410, log loss 0.4245, mean predicted
  53.9% against 52.9% actual. The fitted slope (0.94 over all turns) changes the test log loss by 0.0006, so it is not
  applied (`identity: true`). It is less exact than epyc-2's was: by 10% band, predicted to actual, 3.4 → 3.0, 14.9 →
  18.3, 24.9 → 29.3, 34.9 → 37.0, 45.0 → 44.6, 55.1 → 50.3, 65.1 → 60.8, 75.1 → 68.6, 85.3 → 81.2, 96.7 → 96.4. The
  worst band is off by 6.4 points (epyc-2 step 19,250: 2.9): too low when behind, too high when ahead.
- **Value head: slope only**, 0.945 (turns 0-3), 0.785 (4-7), 0.783 (8-11), 0.831 (12+); an intercept gains 0.0006 log
  loss, under the tool's 0.001 bar. Brier 0.1511 → 0.1480, log loss 0.4525 → 0.4440, mean predicted 54.7% → 54.4%
  against 52.9%.
- **How much the refit changes.** Little. The step-64,500 file applied to the same test games gives Brier 0.1483 and log
  loss 0.4450 for the value head (new: 0.1480 / 0.4440), and its search value was already uncorrected. What changes is
  what the file says about the net: the checkpoint it names is the one in use, all 20 legends are known (the old file
  called 16 pool decks "not in the training pool"), and the accuracy quoted for the search value is today's.
- **Per deck** (all 4,279 games; the search value is not fitted, so none of them was used for it): mean search value
  against actual result over a deck's own positions differs by 5.1 points at most (Evelynn 61.1% against 56.0%; next
  Ornn 54.7% against 59.1%). Ezreal: 32.0% against 30.8% over 13,171 positions, and band by band 3.1 → 2.3,
  14.5 → 14.0, 24.8 → 28.0, 34.8 → 39.9, 45.0 → 46.7, 55.1 → 54.0, 65.0 → 60.0, 75.0 → 67.5, 85.1 → 73.2, 96.3 → 94.4.
  So the net's low numbers for Ezreal are honest about its own games. They are a statement about how this net plays
  Ezreal, which is what the review's trust line says (`tools/coach-trust.ts`).
- **The matchup table is thin.** 400 ordered pairings share 4,279 games: about 11 games each. `matchupPrior` still
  answers, but `review-last` takes the deck and matchup records from the run's telemetry instead (about 1,700 games a
  pairing in 72 hours). No stage reaches the "mostly the matchup" mark now: the two decklists carry 31% of the net's
  skill in turns 0-3 (49% with who goes first), 24% in turns 4-7. The player going first wins 61.3%.
- **Not checked.** The 800-simulation search value against results (`tools/record-search-values.ts` is still unused),
  and the frozen held-out set (`runs/epyc-3/holdout`: a trainer restart put those files into training, CHANGELOG
  2026-12-21, so it is no longer an independent set).
- **Commands.** `tools/calibrate-nn.py extract --run runs/epyc-3 --ckpt <copy of step_258000.pt> --shards
  runs/epyc-3/shards --unseen --threads 8` (156 positions a second on 8 CPU threads with the run live: 17 minutes),
  then `fit --rows fresh.npz --search-rows fresh.npz --run runs/epyc-3 --out data/nn-calibration-v2.json`.

