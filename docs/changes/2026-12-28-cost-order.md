## 2026-12-28: the order of several non-resource costs is the player's when it changes the outcome (rules-decisions #83)

Branch `e2/cost-order` (from `feat/obs-keys` 7ffb171). Engine: `src/engine/payment.ts` only. No card has a rule of its
own. No schema change; nothing restarted; not merged.

### The ruling

Jonathon, 2026-12-28, on the question `e2/keeper` left open (rules-decisions #82): when a play has several non-resource
costs that can be paid in more than one order, and the orders lead to different outcomes, the player chooses the order
("yes if its beneficial to do so"). Until now the engine paid them in the listed order whenever that could be completed.

Sacrifice ("as an additional cost, kill a friendly Mighty unit") paid for with Starry-Eyed Songstress ("exhaust me and
three friendly units: that spell costs [2] less"), four ready units, one of them Mighty:

- kill first (the listed order): the three units that are left are exhausted;
- exhaust first: the Mighty unit can be one of the three exhausted, and the fourth unit stays ready.

### How often (measured before building, `tools/cost-order-census.ts`)

- **The cards.** No card has two non-resource costs in a cost of its own (1,053 scripts). The only play rule with a
  non-resource cost is the Songstress's. So a joint payment is the Songstress's exhaust together with a spell's own
  additional cost: Sacrifice (kill a Mighty unit), Parallel Convergence (return a unit), Meditation / Ki Burst / Life
  from Stone (exhaust a unit), Ruthless Strike (discard 1), Wallop / Call to Glory (spend a buff).
- **The pool.** None of the 20 decks of `config/train-epyc-3.yaml` has the Songstress. Their own non-resource costs
  (the additional costs of Sacrifice, Life from Stone, Call to Glory, Shimmering Swimmer, Skystrike Squadron and Safety
  Inspector; the activated abilities of seven cards and one Equip cost) are one cost each, some with `[T]`, which is
  paid before them and is not one of the costs ordered here. 4,000 pool games (rules bot / random, seeds
  from 5,300,000; 173,687 plays and activations): **0 payments with two or more non-resource costs**.
- **With the Songstress forced in** (`--songstress`: both legends, and three copies of each of the eight spells above
  in every deck; 2,400 games, 168,325 plays and activations): 117 joint payments (0.70 per 1,000 plays). The order
  changed the outcome in **8** of them (Sacrifice 6, Parallel Convergence 2) and the question was asked and answered 8
  times; no offered order undid a play. The 99 payments of the pairs that don't touch each other (discard, or exhaust
  one unit, with the exhaust of three) asked nothing; no comparison ran into its budget.

### What was built

- `payExtras` (every payment loop: plays, activations, move costs, trigger costs): with two or more costs left to pay
  and an order that can be completed (#82's `payableOrder`: the listed one, else the first that can), `firstCostChoice`
  finds which costs to offer as "pay first". More than one: the payer is asked a **`chooseOrder`** decision, "Choose
  which cost to pay first", one option per cost (id = its index among the costs left, label = the cost's label), the
  cost #82 pays first as option `0`. The chosen cost is paid; with three or more it is asked again for the rest.
- `firstCostOptions`: each order is paid on throwaway copies of the state (`walkOrder`), every listed answer of every
  choice the costs ask (`orderAnswers`: the sets the decision's validator accepts, up to 64). Each completed payment
  gives an `outcomeKey`. A cost other than the first is offered when, paid first, it reaches an outcome that #82's
  order cannot. Otherwise no question, and the payment is #82's to the letter.
- `outcomeKey`: the state after the payment and the paying data, keys sorted, as the difference from the state before.
  Left out: the log, the step's events, timestamps and the numbers of event batches made during the payment. The order
  of the trigger queue stays in (triggers of separate events go on the chain in the order they were met).
- Bounds: 300 payments on copies per question, at most 60% of them on #82's order. Past the bound, an outcome of
  another order not seen among those walked counts as different. Measured: 3 copies when the first answer already
  differs, 148 for two exhaust costs over six units, the full 300 over eight (about 0.2 s, once).
- `ORDER_SEEN`: the answer is remembered by the exact state and payment (32 entries). A play is replayed from its start
  for every answer given during it, and each replay would otherwise compare again. A pure memo: same state, same answer.
- `costOrderProbe`: a hook for the census tool, null in play.
- **Not changed:** a payment with fewer than two non-resource costs does not reach any of this; `canPayNonResource`,
  the listing and the `payableCost` check are #82's. No Decision or Action semantics changed; `chooseOrder` is the kind
  the engine already uses for "which replacement effect first" and "whose death first".

### The bots and the action layer

- Rules bot (`bot.ts` `answerInStep`, default case): the first legal answer, i.e. #82's order: it plays as before.
- SearchAI (`search.ts`): hands a `chooseOrder` to the rules bot, as it does the two existing ones. Same.
- Self-play: `factor()` gives one flat `engine` choice of the orders, each a complete `choose` action; `encodeActions`
  and `encodeSubChoices` write the generic `choose` row (position, label hash), the decision kind is one of the
  existing one-hots. `dedupFilter` leaves `chooseOrder` alone. No offered order is undone (each was completed on a copy,
  and the first cost's own choices carry the `payableCost` check), so there is nothing new for rollback masking.

### Tests

- `tests/rules/cost-order.test.ts` (8): the question (kind, prompt, player, source, options, legal answers); kill
  first and exhaust first each give their outcome; one order only asks nothing; two costs with the same outcomes ask
  nothing and every path ends the same way (Life from Stone, five units: both orders walked whole); the same answers
  give the same game, with the comparison made afresh or remembered, and every path ends with the play made; the
  rules bot, `fastPolicy`, `factor`, `dedupFilter` and the encoders on the question; a made-up spell with three costs
  (the question again for the two left, and none when the two left don't touch).
- `tests/rules/joint-costs.test.ts`: three of E2's six set-ups now meet the question first (four units; two Mighty
  units; Mordekaiser) and answer it with the listed order; what they assert afterwards is unchanged.
