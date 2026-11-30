# Self-play action filters

Checklist for widening the self-play deck pool: each filter below hides moves that are redundant *for the current
pool*; the listed cards are the ones that would make a hidden move matter again.

## 1. Bare rune actions (950 exhaust / 951 recycle)

SearchAI, the rules bot and the coach never offer the bare rune abilities as moves (`isMana` filter). Runes are only
spent through a card's or ability's payment, which already exhausts a ready rune before recycling it so its [1] floats
in the pool for the rest of the phase (payment.ts `planWith`, factored.ts payment plans, rules-decisions #65).
Self-play offered them as separate moves; the 2026-11-29 review found the net kept ~3 runes in play (bot 5–7) because it
recycled runes through them. The self-play filter removes them for the AI only — the online game keeps manual tapping.

## Cards that would need a standalone rune action (none are in the 2026-11-29 deck pool)

Checked against `data/cards.json` on 2026-11-29. If a deck with any of these joins a self-play pool, add a *single*
macro action offered only while such a card is relevant, rather than re-enabling the per-rune actions:

1. **Float before a ready-runes effect larger than its cost** ("tap all ready runes" macro): Ekko ogn-110 (Deathknell:
   ready your runes), Acceleration Gate ven-150 (cost [3], ready up to 4), Aphelios sfd-049, Hwei unl-080,
   Curator of the Sands ven-145. (Battle Preparations rad-032, in home-azir, costs [2] and readies 2: no gain.
   Gentle Gemdragon unl-104 costs [8] and readies 2: no gain. End-of-turn readiers — Sona ogn-073, Dark Child ogs-017,
   Targon's Peak ogn-289 — gain nothing either, the pool empties at cleanup.)
2. **Shrink your own rune count on purpose** ("recycle a rune of domain X" macro): Renekton ven-019, Eclipse Dragon
   ven-016, Oasis Raider ven-006, Forsaken Baccai ven-005, Baccai Sandspinner ven-001, Protective Sands ven-162
   (4 or fewer runes / fewer runes than an opponent).
3. **Battle Mistress** sfd-203 ("when you recycle a rune"): payment recycles already trigger it; a standalone recycle
   just for the Gold token is marginal.

The self-play deck loader checks the pool against this list (see `RUNE_SENSITIVE_CARDS`) and warns at start-up.

## 2. Own-chain response windows (SearchAI auto-passes; search.ts `chainResponse` with your own item on top)

When the top item of the chain is your own, the only extra play is stacking one of your own Reactions on top before the
opponent acts. Waiting is never worse here: if the opponent responds you get a full window on top of their item, and if
they pass your item resolves and you can play the Reaction next (or you could have played it first). It does not stop
playing two spells in a row. Checked 2026-11-29 against the pool's Reactions (Discipline, Defy, Deathgrip, Battle
Preparations, Not So Fast, Janna, Rengar, Sacrifice, Shen): none needs your own spell still on the chain.

**Would matter again with:** cards that need your *own* spell/ability on the chain — copy/double/redirect your spell,
"counter a spell" used on your own for value, or a trigger that rewards responding to your own play. Check new decks for
those before relying on the auto-pass.

## 3. Payment with an Add source the auto-payer skips (`env.legendPayment`, default off)

Not a filter but an added choice (audit 2026-11-30, finding 1). The engine's auto-payer uses an Add ability with an
extra cost (Mordekaiser's legend Iron Revenant: banish a unit or gear from your trash, [T]: Add [A] for units or gear;
Gold tokens: kill this, [T]: Add [A]) only when no rune can pay (payment.ts `autoPayPlain`). So without this switch the
only way to save a rune with the legend is to activate it as a separate move first, which the net did under half the
time (a rune-saving legend plan exists in 26–28% of Mordekaiser's payments; rules-bot A/B: 55.0% vs 47.0%).

With `env.legendPayment: true`:
- `playGame` creates the game with `GameSetup.manualPay` on for a seat only if its agent is not an engine bot
  (`Agent.autoPay`: EngineBotAgent, gen-bot-games' RecordingBotAgent; the rules bot and SearchAI keep auto-pay) **and**
  its own decklist can produce such a source (`deckHasSkippedAddSource` in decks.ts): a static check of the legend,
  champion, main deck and the tokens their text (or the deck's battlefields) creates ("... Gold gear token ..."), for an
  Add ability with no resource cost that auto-pay doesn't use ahead of runes (an extra cost, no [T], or on a unit). Every
  other seat would only ever get a forced auto, about 20% more engine actions per game for nothing, so it keeps
  auto-pay and plays exactly as with the switch off. Not covered: a source the opponent's cards give you (none in the
  pool). In the 2026-11-30 pool: Mordekaiser (legend) and Vex (Pyke plays Gold) qualify; Azir and Rek'Sai don't.
  `GameResult.repro.manualPay` records the seats, so an error repro is complete.
- Every paid cost of those seats is then an engine `payment` decision (after targets, Accelerate, Repeat etc., so the
  plan fits the final cost). The factored layer's `payment: 'addSaving'` mode (`addSavingPlans` in factored.ts) offers
  `auto` plus, per set of Add sources, the plan from `enumeratePayments` (engine-validated) that recycles the fewest
  runes, and only if it recycles fewer runes than auto-pay and uses an Add source auto-pay doesn't. Otherwise the
  decision has one option (auto) and is a forced step: no search, nothing recorded.
- If the legend's cost has a choice (several unit/gear cards in trash), the engine asks which card to banish next.
- No encoder change: payment answers are pass-through `choose` rows (`dk:payment`, `sub:payment`, and `pay:*` with
  pointers to the runes for the manual plan); the net has never trained on them, so turn it on at a run (re)start.
- The standalone legend activation stays offered. With the switch on it is mostly redundant (the payment step also
  covers Accelerate's [A]); hiding it is a possible follow-up once the payment rows have been trained.

**Would matter again with:** other Add abilities with extra costs or restrictions in a new deck: they are picked up
automatically (anything in the payment decision's `data.adds`). Converters (Ancient Henge) stay reached through auto.
