# Pipeline audit, 2026-11-30

Nine reviewers went through the search, the self-play loop, the encoder, the trainer, the eval code, the data
epyc-2 has written, and 25 games of the step-19,250 net played on CPU. Each finding then went to a second agent
whose job was to refute it. 30 were checked in the first pass; the other 10 were checked in a second pass the
same afternoon (9 checks, because two findings were the same defect).

- **40 findings raised, all 40 checked, and every one held up:** 3 medium, 37 low, none high.
- The second pass downgraded all three of the finder's "medium" guesses to low.
- Nothing in the repo or the run was changed. Every fix below is a proposal.

**Headline: nothing on the scale of the rune filter was found.** No hidden-information leak, no sign or
perspective error in the value targets, no stale weights, no Elo error. The three medium findings are each worth
a point or two at most by the checkers' own estimates. The clearest playing weakness: the net attacks
battlefields that hold an opposing facedown card and, in 38 such attacks against SearchAI, never conquered one.

Several reviewers found the same defect independently, so the 40 findings come to about 25 distinct issues.

## Medium, checked

| # | What is wrong | Where | How often, and the cost | Fix | New run needed? |
|---|---|---|---|---|---|
| 1 | Auto-pay never spends Mordekaiser's legend (Iron Revenant) while a rune can pay. The net's only route is to activate the legend as a separate move first, and it does that under half the time. | `src/ai/selfplay/game.ts:79`, `src/engine/payment.ts:311-327` | A rune-saving legend plan exists in 26–28% of Mordekaiser's payments, about 2 per game. Rules-bot test, 800 games per arm, mirror match: 55.0% with legend-first against 47.0% without (about 3 standard errors). The checker's guess for the net: 2–5 points for Mordekaiser seats, about 1 across the pool. Not measured. | Medium. Offer manual payment to the net's seats only. | No |
| 2 | The net cannot see what a spell or ability on the chain is aimed at. Only the number of targets is encoded. | `src/ai/encode/obs.ts:214` | About 12% of recorded positions have a targeted item on the chain; in 9% the net is choosing a response to one. The search recovers most of it at 96 simulations because the engine state keeps the real targets. The checker called it "the low end of medium". | Small, but it adds encoder features. | Yes: changes the schema, so batch it |
| 3 | Every published net is one raw optimiser step, with no weight averaging. The value output swings by about ±0.07 over a cycle of roughly 16 steps. | `python/riftzero/train.py:95` | Every checkpoint. Averaging the last 4–8 checkpoints' weights recovers 2.1–2.5% of held-out value error, about 4 hours of training at the current trend. A ±0.05 offset changes the 96-simulation move in 21–23% of positions (from the finder's logs; the checker did not re-run that part). | Small. Keep a running average of the weights (EMA, decay 0.99–0.998) and publish that. | No |

## Second pass: the 10 findings that were unchecked

All real, all low. None is a coding error in the usual sense; most are known limits of this kind of search, now
measured. Files from the checks are in the scratchpad (`audit/check2/`), summarised in
`docs/audits/2026-11-30-pipeline-audit-check2.json`.

| What | Finder said | Checked | What the check found |
|---|---|---|---|
| **The net attacks battlefields that hold an opposing facedown card** | medium | low, reproduced | Larger sample (3 log sets): **38 attacks into facedown against SearchAI, 0 conquered**, including 0 of 6 where the net had more might. Without a facedown card it conquers 46 of 87 (32 of 36 with more might). SearchAI also attacks into facedown, 13 times, and conquers 5. The net does see the facedown card in its input. About one such attack per game, a third of them in already-lost positions. The checker's estimate: a few percent of win rate against SearchAI. Fix: telemetry first, then re-test once card-keyed tree edges exist. |
| **Shared tree edges keyed by object id** (known) | medium | low, reproduced | 43% of simulations at 96 sims, 68% at 800, pass through an edge or node that belongs to another card or decision. The effect on the chosen move could not be told apart from seed noise. Fix: card-keyed edges as an opt-in search option, tested before use. Matters most for the coach at 800 sims. |
| **Leaf values mix two viewpoints** (opponent-view leaves can't see the searching player's hand) | medium | low, reproduced | The mechanism replicated, and a first-order correction changes the move in about 15% of probed decisions (24% in the main phase). But the direction of the bias did **not** replicate, and one of the finder's statistics was biased by construction. So the search would play differently, with no evidence it would play better. A known limit of determinised search. Test only with a paired match. |
| Unvisited options below the root get a flat prior; nodes reached as a different decision | low | low, reproduced | 16–25% of below-root selections meet an option with no prior; no measurable effect at 96 sims, a small optimism bias (about 0.01) at 800. Fold into the edge-key fix. |
| Sequential halving compares candidates in different sampled worlds | low | low, reproduced | Pairing the worlds removes 74% of the noise between candidates and makes the training targets about 30% less noisy, but accuracy against an 800-sim reference did not improve. About 4 lines; worth an A/B, not a direct change. |
| Sequential-halving budget left unspent (known) | low | low, reproduced | About 2% of sims wasted on average, 8–15% in the 8% of decisions with 13+ candidates. Worth roughly 1–2 Elo. Free fix: spend the leftover in the last round. |
| Evals and workers not reproducible (one shared random stream) | low | low | Same defect as the eval item below (found three times in all). |
| As Azir, the net pays a rune to Equip gear far more than SearchAI and runs 2–3 runes short | low | low, reproduced | Confirmed in self-play data: Equip is the top move in 17.5% of Azir's own-turn decisions. A 17-game test hiding Equip restored the runes but not the results. No filter; add telemetry. |
| At 7–2 the net retreated from the battlefield that would have won and lost 7–8 | low | low | Confirmed from the log and the rules. About 1 game in 40 against SearchAI; rare in self-play. Add telemetry and a coach flag for leaving a held battlefield at 6–7 points. The planned point-difference value targets address it. |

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

## What was checked and found sound

- **Hidden information:** no leak found in the search, the encoder or the determinization. Re-dealing a player's
  hidden cards leaves the opponent's value unchanged to 5 decimal places at 107 positions.
- **Self-play loop and recording:** value-target sign and perspective, timeouts, recording, shard writing and
  client batching all correct.
- **Inference and evals:** no stale or half-loaded weights, no mixed batches, no Elo arithmetic error, no unfair
  eval set-up.

## Suggested order

1. Behaviour telemetry in the workers: facedown attacks and their conquer rate, Equip use and runes in play per
   deck, retreats from a held battlefield at 6+ points. Cheap, and it shows whether self-play fixes these itself.
2. At the next restart of epyc-2, with weights kept: weight averaging (finding 3), Mordekaiser's legend payment
   (finding 1), the two "free effect" filters, duplicate-option removal, and the eval fixes. All switchable.
3. Search options, each behind a switch and tested by a paired match on the home PC: card-keyed edges (with
   the node fixes), paired worlds in sequential halving, spending the leftover budget.
4. Put the encoder items (finding 2 and the section above) into the epyc-3 design as one schema change.

Raw findings and verdicts: `docs/audits/2026-11-30-pipeline-audit-raw.json`.
