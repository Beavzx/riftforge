# Pipeline audit, 2026-11-30

Nine reviewers went through the search, the self-play loop, the encoder, the trainer, the eval code, the data
epyc-2 has written, and 25 games of the step-19,250 net played on CPU. Each finding then went to a second agent
whose job was to refute it. The audit was stopped early to stay inside the usage limit, so:

- **40 findings raised. 30 were checked, and all 30 held up:** 3 medium, 27 low, none high.
- **10 were not checked.** They are marked "unchecked" below and carry only the finder's own rating.
- Nothing in the repo or the run was changed. Every fix below is a proposal.

**Headline: nothing on the scale of the rune filter was found.** No hidden-information leak, no sign or
perspective error in the value targets, no stale weights, no Elo error. The three medium findings are each worth
a point or two at most by the checkers' own estimates. The most interesting item is unchecked: the net attacks
battlefields that hold an opposing facedown card and almost never wins them.

Several reviewers found the same defect independently, so the 40 findings come to about 25 distinct issues.

## Medium, checked

| # | What is wrong | Where | How often, and the cost | Fix | New run needed? |
|---|---|---|---|---|---|
| 1 | Auto-pay never spends Mordekaiser's legend (Iron Revenant) while a rune can pay. The net's only route is to activate the legend as a separate move first, and it does that under half the time. | `src/ai/selfplay/game.ts:79`, `src/engine/payment.ts:311-327` | A rune-saving legend plan exists in 26–28% of Mordekaiser's payments, about 2 per game. Rules-bot test, 800 games per arm, mirror match: 55.0% with legend-first against 47.0% without (about 3 standard errors). The checker's guess for the net: 2–5 points for Mordekaiser seats, about 1 across the pool. Not measured. | Medium. Offer manual payment to the net's seats only. | No |
| 2 | The net cannot see what a spell or ability on the chain is aimed at. Only the number of targets is encoded. | `src/ai/encode/obs.ts:214` | About 12% of recorded positions have a targeted item on the chain; in 9% the net is choosing a response to one. The search recovers most of it at 96 simulations because the engine state keeps the real targets. The checker called it "the low end of medium". | Small, but it adds encoder features. | Yes: changes the schema, so batch it |
| 3 | Every published net is one raw optimiser step, with no weight averaging. The value output swings by about ±0.07 over a cycle of roughly 16 steps. | `python/riftzero/train.py:95` | Every checkpoint. Averaging the last 4–8 checkpoints' weights recovers 2.1–2.5% of held-out value error, about 4 hours of training at the current trend. A ±0.05 offset changes the 96-simulation move in 21–23% of positions (from the finder's logs; the checker did not re-run that part). | Small. Keep a running average of the weights (EMA, decay 0.99–0.998) and publish that. | No |

## Unchecked, rated medium by the finder

These three need the second check before anyone acts on them.

- **Attacks into facedown cards.** In 25 logged games the net attacked a battlefield holding an opposing facedown
  card 42 times and conquered once. Against SearchAI it lost 3.59 might per such attack for 1.26 killed. SearchAI's
  own attacks conquer 79% of the time. An 800-simulation search rejects these moves: 0 of 5 kept in games that
  were still open. The attack was the raw policy's first choice in 22 of 42. The mechanism is not established;
  the shared tree edges (next item) are the finder's suspect.
- **Shared tree edges, measured.** This is the known "edges keyed by object id" issue. 44% of simulations at 96
  simulations, and 68% at 800, pass through an edge that stands for a different card or a different decision.
  But the effect on the chosen move at 96 simulations could not be told apart from seed noise (same move in 84.4%
  of positions against 79.9% ± 4 between two seeds). A related finding that tree nodes are shared between
  different decisions **was** checked: real, low, about 15 lines in `src/ai/selfplay/mcts.ts:176`. The finder's
  advice is to build card-keyed edges as an option and test before putting them in a run.
- **Leaf values mix two viewpoints.** A search leaf where the opponent decides is valued from the opponent's
  view, which cannot see the searching player's hand; a leaf where the player decides can. Options differ in
  their mix of the two (ending the turn: 82% opponent-view leaves; other options: 36%). The finder estimates this
  changes the chosen move in about 10% of decisions that include a pass (`src/ai/selfplay/mcts.ts:161`).

## Low, checked: cheap, and no schema change

Each is small and could go in at a restart, behind a config switch.

| What | Where | How often | Fix |
|---|---|---|---|
| Vex's free legend draw (Gloomist) is declined in 31% of prompts in self-play: about one card a game thrown away | `src/ai/selfplay/mcts.ts:229` | 1.4% of recorded positions | Auto-accept free "you may" effects |
| About half of standalone Add activations (Mordekaiser's legend, Gold tokens) are never spent | `src/ai/selfplay/factored-env.ts:57` | About 1.3 wasted legend uses per Mordekaiser game | Offer the Add only when something can use it |
| Identical options are offered twice (two copies of a card, identical units) and split the search | `src/ai/selfplay/factored-env.ts:57` | 11.7% of recorded positions; 4.6% of all options | Keep one per group |
| A hash of the engine's internal object id is the strongest label on some option rows | `src/ai/encode/actions.ts:230` | 13–14% of option rows | Drop it for pass-through options |
| Tokens (Sand Soldier, Mech and others) have no card identity and share an embedding row with hidden cards | `src/ai/encode/cards.ts:67` | 47–52% of recorded positions contain one | Give the five tokens their own ids |
| In a "pick up to N" choice, each option's first simulation returns the root's own value | `src/ai/selfplay/mcts.ts:229` | 2.4% of searched decisions | Evaluate after the pick is applied |
| While the replay window fills, early positions are sampled up to 7 times, not 1.5 | `python/riftzero/train.py:244` | Every new run, for about 20 hours | Cap reuse per position. Matters for epyc-3's start, not for epyc-2 now |
| The search re-deals cards the player already knows the location of | `src/ai/determinize.ts:55` | 2–4% of sampled worlds are impossible | Search-side part needs no schema change |
| The value loss supplies about 2.3 times the policy's gradient on the shared weights (known) | `python/riftzero/train.py:262` | Every step | Already an arm of the planned offline test (`train.valueWeight`) |

Unchecked, low: using the same sampled worlds for every candidate within a halving round, which the finder says
removes about 40% of target noise at no cost (`src/ai/selfplay/mcts.ts:217`).

## Low, checked: needs an encoder change

Batch these with finding 2 in the next run that breaks the schema. None justifies a break alone.

- **Earlier answers inside one play are not encoded** (found four times). Falling Star's second target prompt
  reaches the net byte-identical to the first: about 1% of recorded positions, in two of the four decks. Two
  checkers thought a narrow fix without a schema change is possible and two did not; that needs settling.
- **Which Equipment is on which unit is not encoded** (Azir). Negligible on the current pool.
- **Per-turn history is not encoded**: cards played this turn (Legion), once-per-turn abilities already used,
  delayed effects. Under 1% of decisions each.

## Measurement, checked

- **Evals are not reproducible.** All concurrent games in an eval share one random-number stream, so the same
  deal on the same weights can flip (`tools/train-eval.ts:70`). The same deal replays with correlation 0.30, so the
  fixed deals make comparisons only about 17% tighter than unpaired ones. Fix: one stream per game. Small.
- **Held-out policy loss is measured on stale targets.** The frozen set's targets come from nets of steps
  600–8,700, so the line shows no policy progress while fresh games show a clear gain. Keep the frozen set for
  value; add a rolling set for policy (`python/riftzero/dataset.py:133`).
- **The SearchAI yardstick runs on its default budget** (known). At four times the budget it is about 80 Elo
  stronger and is never trained against. Add it as an eval-only opponent.
- **A rolled-back bot action makes the harness pick an arbitrary move for the bot** (found three times). About
  0.7–1% of bot games, always Vex holding an unpayable Baron Nashor (`src/ai/selfplay/game.ts:115`).
- **An eval never checks that the served weights match the step it is labelled with.** No case so far in epyc-2.
- **For the coach:** `NNCoach` gives a wrong answer if asked about the player who is not to act
  (`src/ai/selfplay/nn-evaluator.ts:68`), and the value head reads 10–30% against SearchAI in positions the net
  goes on to win about half the time, because its matchup sense comes from self-play. A win% calibrated on
  self-play games will mislead when Jonathon reviews games against other opponents.
- **Sequential-halving budget** (known, still unfixed): 13 or more candidates occur in 8.1% of decisions. The
  finder could not measure a gain from either obvious fix at 96 simulations. Unchecked.

## Other unchecked observations from watching the net play

- As Azir, the net pays a rune to Equip gear seven times as often as SearchAI and runs about 3 runes short by
  mid-game. Hiding Equip restored the runes but did not change results, so the finder advises no filter.
- One game: at 7–2 and holding the battlefield that would have won next turn, the net moved its ready units back
  to base and lost 7–8. The finder links it to a habit of leaving a battlefield and re-conquering it. One case,
  not a rate.

## What was checked and found sound

- **Hidden information:** no leak found in the search, the encoder or the determinization. Re-dealing a player's
  hidden cards leaves the opponent's value unchanged to 5 decimal places at 107 positions.
- **Self-play loop and recording:** value-target sign and perspective, timeouts, recording, shard writing and
  client batching all correct.
- **Inference and evals:** no stale or half-loaded weights, no mixed batches, no Elo arithmetic error, no unfair
  eval set-up.

## Suggested order

1. Finish the 10 unchecked findings, starting with the facedown attacks. About 1 hour of agent time.
2. At the next restart of epyc-2, with weights kept: weight averaging (finding 3), Mordekaiser's legend payment
   (finding 1), the two "free effect" filters, duplicate-option removal, and the eval fixes. All switchable.
3. Put the encoder items (finding 2 and the section above) into the epyc-3 design as one schema change.

Raw findings and verdicts: `docs/audits/2026-11-30-pipeline-audit-raw.json`.
