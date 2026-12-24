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
