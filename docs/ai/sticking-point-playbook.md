# Playbook: when a deck, matchup or behaviour doesn't improve

Agreed with Jonathon on 2026-12-01, adapted from the independent review of 2026-11-29 to 2026-12-01 (`reports/`, not
in git). Use it for any deck. Rek'Sai is the worked example at the end.

**Do the steps in order. Build nothing until a step has produced evidence: a number or a failing test.**

## Step 0. Is it real, and is it moving?

| Question | Number to use | How many games |
|---|---|---|
| Is the deck or matchup weak in self-play? | Matchup table from `runs/<run>/workers/*-behaviour.jsonl` (`tools/behaviour-trend.py --run runs/<run> --deck <deck>`) | 1,000 games a cell gives ±3 points; a day of epyc-2 self-play gives about 6,000 a cell |
| Is it moving? | The same table for two windows at least 24 hours apart | Under 3 points between two 6,000-game windows means "not moving" |
| Is it weak against SearchAI? | Eval `byMatchup`, **pooled over 10 or more evals** | One eval has 4–8 games a matchup: never read a single eval's matchup line |
| Is a behaviour unusual? | `tools/behaviour-trend.py --deck … --card …`, next to SearchAI's line | Diagnosis only. It never justifies a change |

Rules of thumb: 80 games is ±10 points, 400 is ±5, 1,600 is ±2.5. For a paired match, count the deals that flipped
each way and use the sign test.

**Stop if** it is inside the noise, or moving the right way. Write down the number and a date to look again.

## Step 1. Deck, or pilot?

- **Check:** SearchAI in both seats, every pairing, 200+ games a pairing (`tools/ai-bench.ts --vs ai`).
- **Evidence:** the gap between that neutral-pilot win rate and the net's self-play win rate for the same pairing.
- **Caveat:** SearchAI guesses hidden cards the same way the net's search does (`src/ai/determinize.ts`). Where hidden
  cards are central, also run the net at 800 simulations in both seats.

## Step 2. Is the engine right?

- **Check:** the deck's ten most important cards and interactions, each with a test in `tests/cards/` that sets it up
  and asserts the result. Replay real game records (`riftforge-game/1` exports from the client) through the engine, as `tools/review.ts` does. Ask Jonathon what "didn't look right" in his
  own games, and ask about **timing** (when a choice is made), not only outcomes.
- **Evidence:** a failing test, or a ruling that contradicts the engine.
- **Fix:** an engine fix with a regression test, then the fuzzer. Always allowed.

## Step 3. Is the right line offered?

- **Check:** at a constructed position, list the options at each step of the line (`FactoredEnv` choices with
  `TRAINING_FILTERS`). Look for a filter hiding a step, or a choice the engine makes for the player (auto-pay,
  auto-order).
- **Evidence:** a step of the line missing from the options.
- **Fix:** an action-layer fix. Allowed. Changing a filter goes through the three-step rule in `CLAUDE.md`.

## Step 4. Can the net see what the decision depends on?

- **Check:** two positions that differ only in the fact that matters; encode both. Identical bytes mean the net can't
  see it. This found the Falling Star gap (the second target pick couldn't see the first).
- **Evidence:** identical encodings for positions a player would treat differently.
- **Fix:** new input columns. Allowed, but they change the schema and cost a cold start, so batch them. The leak test
  must stay green; any column keyed by object id needs its own hidden-information test.

## Step 5. Can the search tell the options apart?

- **First validate the test.** Find positions where one option is **provably never worse under the engine's rules**,
  and confirm it on paired deals (same hidden cards, both options played out). A player's conviction is a reason to
  look, not a proof. If you can't show it, you don't have a test.
- **Check:** how often the search picks the right option at 96, 400 and 800 simulations, and how often the raw policy
  does (`tools/train-eval.ts --mine-sims`, `tools/target-retest.ts`).
- **Reading it:**
  - Right at 800, wrong at 96: a budget problem. Self-play learns it slowly; more simulations on those decisions is a
    legitimate fix.
  - At chance at every budget **and** the paired-deal gap is real: a structural blind spot. A general search fix is
    justified.
  - At chance with a paired-deal gap under about 0.02: the options are nearly equal. Stop.
- **Fix:** a general search change behind a switch, with (a) the validated test, (b) a second test from another deck,
  (c) a paired strength match. Never a card-specific rule.

## Step 6. Is it getting enough practice?

- **Check:** how often the situation occurs in self-play, and the fresh-game value and policy numbers for that part
  of the game.
- **Evidence:** the situation is rare (under about 1 game in 20), or the policy target there is close to uniform.
- **Fix:** seat weights, opponent mix and curriculum are Jonathon's call every time. Prefer widening the pool to
  weighting a deck.

## Step 7. It may just be the deck in this pool

If steps 1–6 find nothing, record the matchup as real for this pool and move on. A weak deck in a four-deck pool is
not a defect.

## What is allowed

| Kind of change | Allowed? |
|---|---|
| Engine fix with a regression test | Yes |
| Offering a line that was missing | Yes |
| New inputs | Yes (batch schema changes) |
| A general search change that passes a validated test | Yes |
| More simulations | Yes |
| A filter that removes a move that is **never** better, with the argument written down | Yes; ask Jonathon first if the argument rests on strategy |
| An extra prediction target for the net | Yes as a training target; Jonathon's sign-off before the search uses it |
| Seat weights, opponent mix, curriculum | Jonathon's sign-off |
| A card-specific rule (even a never-worse one), an ordering default, a shaping reward, a coach flag about "correct" play | No |
| Any change justified by a behaviour number | No |

## When to just wait

All four must hold: the right line is offered; the net can see what it depends on; the search gets it right at 800
simulations; and the self-play number moved in the last 24 hours. Then set a number and a date ("Rek'Sai against Azir
above 40% by Friday") and leave it alone until then.

## Habits (from the mistakes of 2026-11-29 to 2026-12-01)

1. **No building before evidence.** Each step ends in a number or a failing test.
2. **Validate the test before the fix.**
3. **Write the prediction down first**, with the result that would mean "stop".
4. **State confidence honestly:** "I expect X because Y; I haven't checked Z."
5. **Telemetry diagnoses. It never justifies.**
6. **Tell Jonathon what was built, in the code's own terms,** before it is scheduled to go on.
7. **An unanswered question the plan depends on stops the plan.**
8. **Give every number with its window** ("+3.3 Elo/h over the last 24 h, +6 over the whole run"), and say whether a
   loss is the training or the unseen-games figure.
9. **One change per restart where possible,** and a new eval-series marker whenever eval conditions change.

## Worked example: Rek'Sai (2026-12-01)

| Step | Finding | Status |
|---|---|---|
| 0 | 33% in self-play, flat for 29 hours over about 34,000 games | Real, not moving |
| 1 | SearchAI in both seats: 42% (80 games a pairing) | About half the gap is the pool (Vex), half piloting. Rerun at 200+ a pairing |
| 2 | Undertitan + Void Burrower and the Sanctum + Void Burrower trigger order are correct (tests in `tests/cards/B7/reksai-interactions.test.ts`). Jonathon: the Void Burrower decision is made **before** Sanctum's look, as the engine does; random battlefields are right (a Bo3 plays all three) | Closed |
| 3 | No missing line found | Closed |
| 4 | After a Sanctum look the cards left on top aren't in the net's inputs, and the search re-deals them | Seen-card memory and a determiniser that keeps known cards: being built for epyc-3 |
| 5 | A day of search work on the Sanctum order, on a test that was never validated. On paired deals the gap is ≤ 0.015 and goes both ways | Stop: not a valid test |
| 6 | Rek'Sai already has a quarter of all seats | Don't weight it |
| 7 | Against Vex, probably the deck in this pool | Look again a few days after epyc-3's launch |
