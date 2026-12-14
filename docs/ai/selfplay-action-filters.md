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
   Curator of the Sands ven-145 (checked 2026-12-14 for pool-nasus: a [7]+ payment there leaves at least 6 runes
   exhausted, so floating first never gains; recheck for a list with more non-rune energy). (Battle Preparations rad-032, in home-azir, costs [2] and readies 2: no gain.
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
  its legend or chosen champion is such a source (`deckHasSkippedAddSource` in decks.ts: an Add ability with no
  resource cost that auto-pay doesn't use ahead of runes: an extra cost, no [T], or on a unit). Only sources present
  from the start count; main-deck cards and tokens (Gold from Pyke) are left out on purpose: Vex got 1 real choice in
  144 payment steps for ~10% more engine actions. Every other seat keeps auto-pay and plays exactly as with the
  switch off. In the 2026-11-30 pool only Mordekaiser qualifies.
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

**Would matter again with:** a deck whose Gold / other costed Add sources come from main-deck cards often enough to
matter (widen `deckHasSkippedAddSource`); within a qualifying seat every usable source in the payment decision's
`data.adds` is offered. Converters (Ancient Henge) stay reached through auto.
## 4–6. Filters from the 2026-11-30 pipeline audit (all off by default)

`src/ai/selfplay/env-filters.ts`, wired into `FactoredEnv.choices` (src/ai/selfplay/factored-env.ts) after the rune
filter. Config keys `env.autoAcceptFree`, `env.hideIdleAdds`, `env.dedupOptions` (python/riftzero/config.py defaults:
`false`). With all three off the option lists, games and recorded positions are byte-identical to before (tested).
Like the rune filter they only remove options; a filter that would leave nothing is ignored, and they read only what
the acting player can see. No schema change: the encoder still encodes the full sub-choice and the kept rows are sliced
out, so the policy target simply covers the kept options. Old shards in the replay window stay valid (they were real
targets of the unfiltered env). The filters also apply to the rules bot / SearchAI seats in evals (as the rune filter
does): when a filter leaves one option, the game loop plays it without asking the bot. `TRAINING_FILTERS`
(src/ai/selfplay/nn-evaluator.ts, the coach) lists them as off: change it together with a run that turns them on.

Measured on 12 sample games of the home pool (uniform evaluator, small search, 1,176 non-forced decisions): autoAcceptFree
fires at 1.4% of decisions, hideIdleAdds at 4.0% (all Iron Revenant), dedupOptions at 15.4% and removes 5.3% of all
options. Extra cost of `choices()` per decision (the option list itself costs ~775 µs to build): +3 µs, +17 µs and
+150 µs. A search step costs milliseconds, so the overhead is about 1%.

### 4. `env.autoAcceptFree`: whitelisted free "you may" prompts

Answers "yes" to an `optional` prompt only if its source and prompt text are on the explicit list `FREE_OPTIONALS`.
There is no general rule: "may" effects can hide downsides (discards, self-damage, revealing, recycling deck cards).

| Card | Prompt | Why it is free |
|---|---|---|
| Gloomist unl-193-219 (Vex legend) | Exhaust Gloomist to draw 1? | The legend has no other ability and readies next turn; a card for nothing. Declined in 31% of self-play prompts (audit). |

Guards, checked each time: the drawing player's deck holds at least `MIN_DECK_FOR_FREE_DRAW` = 10 cards (drawing from an
empty deck burns out: the trash is shuffled back and the opponent gains a point, CR 432.3 / engine `burnOut`; with 10+
cards the extra draw only brings a burn out that far away one draw closer); the source has no activated ability (a legend
given "[T]: …" by Heartening Soul would lose it); the player controls no `DRAW_SENSITIVE_CARDS` (Zero Point Inflection:
drawing with 9+ cards in hand gives a point away). No card in `data/cards.json` punishes an opponent's draw.

Checked and **not** included (scan of the 125 `optional:` scripts and the pool decks' "may" texts, 2026-11-30):

- Void Burrower sfd-187-221 (Rek'Sai legend, declined in 27% of prompts) and Rek'Sai: reveal the top 2 (information to the
  opponent) and recycle the rest (good cards go to the bottom); the "banish one and play it" step is a real choice.
- Trifarian Captain rad-129-167: which card to reveal and draw is a choice, and revealing tells the opponent.
- Hall of Legends, Concert Poster, Kennen, Guards!, Fiora, Sunken Temple, Protective Sands, Jax, Spirit Wheel and every
  other "pay [x] to …": costs resources.
- Ruined Monastery (discard 1), Detonation Amplifier / Dusk Rose Lab (kill your own), Altar of Memories (puts a card back):
  real costs.
- Startipped Peak, Relentless Storm, Grand Duelist (channel a rune exhausted): rune count matters to some cards (section 1).
- Candidates for later, not in any pool deck: Seraphine rad-065-167 (draw 1, no cost), Solari Shrine ogn-072-298,
  Titanic Shrine rad-089-167, Fresh Beans unl-011-219 (exhaust a gear with no other ability to draw 1). Add them with
  the same guards after checking the deck they come in.

### 5. `env.hideIdleAdds`: standalone Add activations with nothing to spend them on

Applies to top-level windows (main, chain response, showdown) only, to Add abilities other than the rune ones (section 1):
Iron Revenant (Mordekaiser legend: banish a unit/gear from your trash, exhaust: [A] for units or gear), Gold tokens,
Seals, mana units. The pool lasts until the end of the turn (CR 316.1, engine `emptyPool` at the start of the Main Phase
and in the Expiration step), but an Add is Reaction-speed and resolves at once, so it can always be activated later, in
the window where something that spends it is offered; and the auto-payer uses Add sources itself when a cost can't be
paid otherwise (payment.ts `autoPayPlain`). An Add activated with no consumer only pays its cost for nothing (audit: about
half of Iron Revenant activations, ~1.3 a Mordekaiser game).

Rule: hide the Add option when nothing else offered could spend its output.
- Resources restricted to plays (`only` spell / unit / gear / unitOrGear: Iron Revenant): kept if a play of a matching card
  type is offered (also when it is affordable without the Add: using the legend instead of recycling a rune is the
  correct use the audit saw for Accelerate), or a non-Add activation whose text plays something, or the actor's own item
  is on the chain (it may play a card for a cost when it resolves). Moves, hides and other abilities can't spend them.
- Any other resource (Gold, Seals, mana units): kept if anything other than pass / end turn is offered, or the chain or a
  showdown is open (resolution-time costs, combat triggers).
- Always kept: Adds whose own cost includes Energy/Power and converters (the auto-payer never uses them); 4+ Add options at
  once (the auto-payer combines at most 3 when it checks affordability); while any `ADD_SIDE_EFFECT_CARDS` card is
  visible: Master of Shadows, Prize of Progress, Lingering Animus, Battlefield Armorer (a banish / gear death / gear
  ability use that does something), Kharox and Gust Monk (an opponent using your trash: banishing denies it), Cursed
  Sarcophagus.

**Would matter again with:** cards that reward the Add's cost itself beyond that list (banishing from your trash, killing
your own Gold, exhausting your legend), resources restricted to something other than plays that are spent by effects
resolving later, or a play that needs 4 Add sources. The other agent's "use the legend to pay" payment sub-step (2026-11-30)
makes the "Add then play" route for Iron Revenant unnecessary; this filter still removes the idle activations.

### 6. `env.dedupOptions`: options that are identical from the acting player's view

Keeps one option per group of options that are the same action with interchangeable objects swapped: two copies of a card
in hand ("play", "hide", mulligan picks), identical units (moves, also inside the factored move sub-choice), identical
targets (`choose` answers, the factored pick sub-choice). The encoder rows can't decide this (they hash the internal object
id), so it compares game state:
- the object itself: everything in its record except id and timestamps (card, owner, controller, zone, location,
  exhausted, facedown, damage, counters/buffs, modifiers, stun, empower, combat role, hidden turn, token, moved this turn,
  epoch…), its current characteristics (`chars`) and what is attached to it;
- references to it from the rest of the state (chain items and their targets, showdown and combat, delayed effects,
  per-object memory and once-per-turn use, play permissions, reveals, damage sources, other objects' modifiers and
  attachments, and the actor's own earlier answers in the play in progress, so Falling Star's second target still sees
  the first). A reference in a different place (another chain item, another delayed effect) counts as different.
- never merged: objects hidden from the actor (`hiddenIdsFor`), deck cards (position matters), payment and damage-
  assignment sub-choices, ordering decisions, a choice made while another player's play can still be cancelled, and
  anything whose option carries more than the object (payment plans, data).

The kept option is the one with the lowest object ids (deterministic). Checked on the sample games: each of the 413
removed options was stepped and compared with its kept twin (board, hands, pools, chain, next decision): 0 differences.
Base order and hand order are not compared (the engine never uses them as game state).

## 7. `env.equipGuard`: paid Equips that recycle a rune for nothing (default off)

`equipGuardFilter` in `src/ai/selfplay/env-filters.ts`, wired into `FactoredEnv.choices` after `hideIdleAdds`
(pipeline audit 2026-11-30, finding behaviour#3). Same contract as sections 4–6: removes options only, never empties a
decision, reads only what the acting player can see, no schema change, `TRAINING_FILTERS` lists it as off, and with the
switch off the option lists, games and recorded positions are byte-identical (tested).

**The habit.** As Azir the net activates Equip (engine ability 900) about 0.9 times per own turn, and its runes in play
*fall* after turn 4 (live epyc-2 telemetry 2026-11-30: 5.4 / 5.2 / 4.2 at its turns 4/6/8, while every other deck's rise,
and SearchAI's Azir reaches 9.6–11.3). Replaying the audit's recorded net-vs-SearchAI games (18 unfiltered games, 15 net
Azir seats): 55 net Equips, **every one paid by recycling a rune** (rune deck 2+ in 53), up to 4 in one turn, with runes in
play going as low as 1 at the net's 4th turn; about a third onto an exhausted unit in base. SearchAI's Azir paid for 2
Equips in 45 offers, both with 0–1 runes left in the rune deck.

**Cost structure (pool decks).** Every Equipment in the pool has `[Equip] [C]`: one power, which the payment gets by
recycling a rune (exhausting it first, so its [1] floats; an exhausted rune can be recycled too). A recycled rune goes to
the bottom of the rune deck. The deck channels 2 runes a turn regardless, so while the rune deck holds 2+ runes a recycle
leaves the player one rune short every turn until the rune deck runs out; with 0–1 left it comes back at the next
channel. Weaponmaster (CR 821.1.c.3, engine `equipCostFor(..., { minusA: true })`: one power less, so Equip [C] is
**free**) is not a cheaper variant of ability 900: it is a "you may attach an Equipment you control" trigger when a
Weaponmaster unit is played (`builtin.ts` weaponmaster), and the free attach goes to that new unit, which is a Sand Soldier
token entering **exhausted in base**. Azir's legend gives Sand Soldiers Weaponmaster and makes one for [1],[T] once an
Equipment was played this turn; Guards! and Arise! make more. So a paid Equip is only beaten outright by the free route
when the paid target would also be an exhausted unit in base, which rule (a) below covers for every deck. (In the recorded
games the legend's Soldier was on offer at the moment of a net Equip 4 times in 55: a Weaponmaster-only rule would barely
touch the habit.)

**Rule.** While the Equip would recycle a rune (power in its cost, no power in the pool, rune deck 2+):
- **(a) every deck:** an Equip onto an exhausted unit in base buys nothing this turn (it can't move, attack or defend a
  battlefield), and the same Equip costs the same at the start of next turn (runes in play next turn are the same either
  way while the rune deck holds 2+), with the option kept: the next Weaponmaster Soldier or Arise! may take it for free,
  another unit may want it. The Equipment stays on the board if the unit dies. At an Equip target step those units are hidden; at the main decision the
  Equip activation is hidden when every unit it could go on is such a unit. Kept while a `BASE_EXIT_CARDS` card is
  visible to the player: Azir (his attack pulls every token unit in, exhausted ones in base too; counts when he is ready
  on the board, or in hand / champion zone with [4] + Accelerate's [1] of energy available), Tideturner (in hand or own
  facedown: swaps a base unit into a battlefield), Fiora (a unit made Mighty by the Equipment may be readied for [C]).
  Deathgrip is not on the list: equipping the defender directly is at least as good as equipping a base unit and then
  sacrificing it.
- **(b) Weaponmaster legends only (`WEAPONMASTER_LEGENDS`: Azir):** a second Equip activation in the same turn (the
  engine's per-turn usage of ability 900 on the player's gear). Unattached Equipment is picked up for free by the next
  Weaponmaster Soldier (one a turn from the legend, more from Guards! / Arise!), so the second rune in one turn buys
  only tempo. This part is a cap, not a dominance argument; it is the audit's fix sketch.

Kept: free Equips, Equips paid from power already in the pool, every Equip once the rune deck holds 0–1 runes, the first
Equip of a turn onto a unit that can act, and everything for decks without a Weaponmaster legend except (a).

**Measured.** On the recorded net-vs-SearchAI games above (unfiltered replays, the filter asked at every decision):
- net Azir: Equip offered at 260 main decisions; the filter fires at 65 (25%) and hides 18 of the net's 55 chosen Equips;
  at 30 of 44 target steps it hides an exhausted base unit (14 of the net's picks).
- net Vex: 2 Equips (Boots of Swiftness onto units that could act), 0 hidden. Rek'Sai: 2 Equips, 1 target redirected.
- SearchAI: Vex 2 of 4 Equips hidden (Boots of Swiftness onto an exhausted Astral Heron in base as the last move of the
  turn, rune deck 3–4); Rek'Sai 1 of 2; Azir 0 of 2. In evals the filter applies to the bots' seats too (as the other
  filters): it only matters when it leaves one option, which the game loop then plays without asking the bot.
- 32 paired sample games of the home pool (uniform evaluator, 8-sim search, both seats, same seeds off / on; the counts
  are decisions with 2+ options at the first sub-choice): Azir fires at 15.9% of its decisions (562 options removed),
  Vex 2.9% (Boots of Swiftness / Edge of Night onto exhausted base units), Mordekaiser 0.3%, Rek'Sai 0. Azir's Equips per
  own turn 0.88 → 0.43 and runes in play at its turns 4/6/8 4.9 / 5.2 / 7.0 → 5.6 / 7.5 / 8.6; Vex's Equips per turn
  0.22 → 0.24 (its useful Equips stay), the other decks' runes unchanged within noise. Overhead per decision not
  measured separately (one pass over the board when an Equip is offered). Strength is untested: that needs the paired GPU A/B
  (`tools/train-eval.ts --env '{"equipGuard":true}'`, which merges over the run's env).

**Would matter again with:** cards that move or ready your exhausted units in base on your turn other than the three
listed (add them to `BASE_EXIT_CARDS`), Equipment whose Equip has a side effect worth paying for now (an "when you
attach" trigger, an Equipment that does something in base), cards that punish unattached gear, and Equip costs that are
energy only (never hidden). New Weaponmaster legends go in `WEAPONMASTER_LEGENDS` after checking the deck makes
Weaponmaster units every turn.
