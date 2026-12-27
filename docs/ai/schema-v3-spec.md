# Schema v3: what the net cannot see, and the exact fix (job J10, 2026-12-23)

Branch `feat/schema-v3` (from main 0b1e972). Schema v3 is built here as a prototype behind `RIFTFORGE_SCHEMA=3` and is
**not deployed**: no run config uses it, schema v2 is byte-identical, and the live run was not touched. Evidence:
`~/riftforge-evidence/2026-12-23/j10/`. The protocol and its predictions, committed before the counted run:
`docs/ai/alias-audit-protocol.md`.

## 1. The answer

**What the schema-v2 observation leaves out, ranked by what it plausibly costs.** Rates are positions per 1,000
decisions of 1,218 games the two epyc-3 nets played on the 20 decks (the position suite's games, not the live run's).
"Alias" = the audit built a second state the decider can tell apart and the frame bytes did not change (6,384
decisions, one in 40); "holds it" = measured directly (25,494 decisions, one in 10).

| # | Gap | How often | Why it matters | v3 columns |
|---|---|---|---|---|
| 1 | **What a chain item is**: which ability of its source card, the mode chosen with it, a paid Repeat, Flow, and where a play still being made is headed | An ability or trigger whose source card has two or more of that kind is on the chain in 54.1; a mode 4.0; a Repeat 3.1; a pending play with a destination 15.7 (to a battlefield 2.8). Alias: Flow 2.8, Repeat 1.9 | "Respond or pass?" is the most common decision with an alias (it is the top decision kind in 11 of the 15 aliasing families), and the net answers it knowing the item's card but not which of its abilities it is | 20 entity |
| 2 | **What ends with the turn**: the Might from this-turn effects, and timed keyword and ability grants | A unit with timed Might is in play in 287.6; in 109.0 the timed part cannot be worked out from `mightDelta` and the buff counter (auras, gear and timed effects mix). A timed keyword grant aliases a lasting one in 13.8 (104 per 1,000 of Kennen's decisions) | Every "will this unit hold next turn" judgement. The net sees a 7-Might unit and not that it is a 4 again at the end of the turn | 4 entity |
| 3 | **The question being asked** (the prompt's words) | 26.6 decisions share kind, source card and option shape with a different question (2,262 of 85,176): Blade Dancer's two Yes/No questions are 449 of them; "Pay 2 M for Accelerate?" and "Pay M?" differ only in the prompt | The price or the effect of "Yes" is only in the words. Blade Dancer's re-arm is the prompt the position suite's search gets wrong | 24 global |
| 4 | **What a restricted resource may pay for** (only the total is an input) | Held in 27.7 (191 per 1,000 of Kai'Sa's decisions). Alias 16.9 (spells 9.1, gear 4.7, units or gear 3.1) | A Power that only pays for spells looks like one that only pays for gear | 10 global |
| 5 | **State a card keeps for itself**: the count behind Ezreal's legend, the tag The List named, "played a unit or gear to a battlefield this turn" | Ezreal's count: held in 37.4, alias 8.5 (99 per 1,000 of Ezreal's decisions); the named tag: held in 28.2, alias 5.5 (87 per 1,000 of Ezreal's, whose list runs The List); the third: 2.5 (34 of Evelynn's) | The J10 brief's known gap, plus two the audit found. The net cannot know its own List's tag, or the opponent's | 6 entity + a registry |
| 6 | **Plays completed this turn** (v2 has plays finalized) and **whether a trigger opened the chain** | Alias 10.8 (179 per 1,000 of Vex's decisions) and 8.6. Completed differs from finalized in 141.1; "opened by a trigger" differs from "the bottom item is a trigger" in 10.9 | "When you play your second card" counts completed plays; who acts next after a pass depends on the opener | 3 global |
| 7 | **A queued extra turn** | Queued in 0.13, being taken in 0.87; 1 of 1 sampled aliased | Rare and decisive: after Time Warp, where every answer wins on the spot, step 258,000 values the winner at -0.59 and -0.99 (position suite, section 8) | 3 global |
| 8 | **Permission to play a card** from trash or banishment this turn; **which banished cards a permanent holds** | Alias 0.8 (all Kennen); a link is held in 188.8 and no consequence was found within the audit's horizon (0 of 1,205) | Cheap to show; the second is unproven | 4 entity |
| 9 | **The engine's per-turn counters** (spells played, units died, discards, ...) | **0 aliases in 6,384 decisions.** The cards that read them show the result in inputs the net has (a cost, a keyword, an option) | Insurance for a wider pool only; today's evidence says they are not needed | 30 global |
| 10 | **Might above 12** (the input clips there) | A unit at 12 or more in 22.6 | Small | 1 entity |

**Encoded wrongly rather than missing** (found, fixed elsewhere, not by v3):

- **An object number reaches the net as a counter value.** `counter:other` sums every counter but buff and xp, and the
  `clockwork` counter (Lady of Clockwork) holds the legend's object number: 1 in seat 0 and 58 in seat 1. A gear-unit
  with it is in play in 21.1 per 1,000 decisions (257 per 1,000 of Orianna's). A second one of the same kind is in the
  engine: `counters.replaced` on a replacement battlefield (`src/engine/context.ts:611`), not met in the pool. The fix
  is in the engine (a counter holds a count), not in the schema: branch `fix/counter-object-ids` (section 9).
- **An option label with an object number in it.** The action rows hash an option's label words into 48 buckets; one
  label in 5,641 decisions of 80 development games carried an object id ("Imperial Decree: kill the damaged unit (for
  o115)", an order-triggers option), which hashes differently by seat. Rare; the fix is the label's wording in the
  engine. Not fixed. (The other suspect, option ids that are not options and get hashed as they are, did not occur:
  0 of 7,743 choose rows. Prompts carried no object id and no player name in 1,649 in-step prompts of 90 counted
  games, so the v3 prompt buckets are seat-free on that sample.)
- **`mightDelta` saturates** (clipped at 6) in 92.9 per 1,000: gear that became a unit has no printed Might, so the
  whole Might is "delta". Not fixed: `might` and the printed Might are both inputs.

**Does it pass the brief's stop rule ("fewer than 3 families aliasing in 1 decision in 100: not worth a surgery by
itself")?** It passes the rule as committed: timed keyword grants 13.8, restricted resources 16.9 as one fact, plays
completed 10.8 pooled, and six facts at 34 to 191 per 1,000 of one deck's own decisions. Read strictly it is closer:
plays completed can mostly be worked out from inputs the net has, and the fourth family over 10
(`unit.open.destination`, 13.2) is mostly an artifact of my mutation (section 2.3). **My reading: no single gap is
large; together 83 decisions in 1,000 hold an alias, and gaps 1 to 3, which the mutation audit cannot count because
they are measured directly, are the larger part. v3 is worth cutting with the next change that forces a restart of the
replay window anyway; by itself it is a judgement call.**

**The spec** is section 4: 70 global and 35 entity columns appended to v2 (G 187 → 257, F 136 → 171, A 153 and the
static table unchanged; hash 3349953854 as built here, **1099228691 since 2026-12-27**, when the hash began to cover
the declared card facts of section 4.3, `src/ai/encode/wire.ts`). **The surgery** is section 5: a second stage of zero side layers; epyc-3's
step 280,500 carried to v3 is **bit-identical** in value and logits on 954 of the run's hold-out frames (random values
in the new columns) and on 530 positions encoded by both encoders. **Cost:** `encodeObservation` 0.503 ms against
0.470 ms (+7%, mean of three alternating runs; the pairs gave +12%, +8% and +1%); a frame grows by about 10.2 kB at
the mean of 71 rows (+24%).

## 2. The audit

### 2.1 Method (as committed in the protocol)

`tools/alias-audit/`: `census.ts` (which families of engine state occur), `audit.ts` (mutation), `derived.ts` and
`prompts.ts` (direct measurements). For each sampled decision and each fact present, `audit.ts` builds a twin state
without the fact (or with another value the census saw), applies the same change to the replay unit's base state, and
asks: does the decider's frame change (**seen**)? If not, can the decider tell the states apart: other legal actions
now, a different observation one step on after any legal action, a difference when both games are played on with one
fixed policy to two turn changes on, or in four random playouts to the end of the turn (**alias**)? Otherwise
**inert**. Facts are only removed or changed, never invented.

Data: the 1,349 games of `~/position-suite/games` (steps 258,000 and 199,500; 20 decks; mostly played without
search). 131 development games (one in ten by id hash) were used to build the tool and are not counted; the other
1,218 are.

### 2.2 Controls

| Control | Required | Counted run |
|---|---|---|
| The decider's legend flipped ready / exhausted (an input) | seen every time | 6,384 of 6,384 |
| A once-per-turn use of a live object removed (an input) | seen every time | 2,352 of 2,352 |
| The count behind Ezreal's legend (the known gap) | an alias at least once | 54 of 229 (10 seen through an option that appears at 2) |
| Twins the engine threw on | under 5% | 1 of 72,421 fact-in-position verdicts |

Sensitivity: the Ezreal count needs a follow-up play before it shows, and is found in about a quarter of the positions
that hold it. Rates for facts of that kind are lower bounds.

### 2.3 Result by family (6,384 counted decisions; 528 hold at least one alias, 83 per 1,000)

| Family | Held | Seen | Alias | Inert | Alias per 1,000 | Most affected deck (per 1,000 of its decisions) |
|---|---|---|---|---|---|---|
| Timed keyword grant made lasting | 108 | 0 | 88 | 20 | 13.8 | Kennen 104 |
| `unit.open.destination` (see below) | 84 | 0 | 84 | 0 | 13.2 | Rengar 39 |
| Plays completed (`usage:playsCompleted`) | 4,453 | 0 | 69 | 4,383 | 10.8 | Vex 179 |
| Restricted resource, spells only | 95 | 1 | 58 | 36 | 9.1 | Kai'Sa 131 |
| Chain opened by a trigger | 1,836 | 0 | 55 | 1,781 | 8.6 | Sett 28 |
| Ezreal's count (`turnFacts:B8:explorer`) | 229 | 10 | 54 | 165 | 8.5 | Ezreal 99 |
| The List's named tag (`memo:namedTag`) | 180 | 2 | 35 | 143 | 5.5 | Ezreal 87 |
| Restricted resource, gear only | 48 | 2 | 30 | 16 | 4.7 | Ornn 66 |
| Restricted resource, units or gear | 43 | 0 | 20 | 23 | 3.1 | Mordekaiser 52 |
| Flow on a chain item | 23 | 0 | 18 | 5 | 2.8 | Kai'Sa 12 |
| `counts:b6:playedPermToBf` | 105 | 2 | 16 | 87 | 2.5 | Evelynn 34 |
| Repeat on a chain item | 17 | 0 | 12 | 5 | 1.9 | Ezreal 8 |
| Play permission | 13 | 2 | 5 | 6 | 0.8 | Kennen 13 |
| "From hidden" on a chain item | 67 | 0 | 3 | 64 | 0.5 | |
| Queued extra turn | 1 | 0 | 1 | 0 | 0.2 | Kai'Sa 3 |
| The engine's per-turn counters (19 keys: draws, spells, unitsDied, discard, ...) | 6,124 (draws) to 269 | 0 | **0** | all | 0 | |
| `turnFacts`: conquered, prevController, excess, `B8:draws` | 1,858 to 444 | 8 | 0 | rest | 0 | |
| Linked banishment (`ex.links`) | 1,208 | 3 | 0 | 1,205 | 0 | |
| Last damage source, staged showdowns, a second move this turn | 330, 101, 142 | 0 | 0 | all | 0 | |
| Delayed effects (10 kinds) | 8 to 109 each | all but 1 | 0 | 1 | 0 | |

**A correction to my own mutation.** `unit.open.destination` rewrites the destination in the opening action of the
play the decider is in the middle of. In most of those 84 positions the card had already entered: the board shows
where it went, and the recorded frame cannot change because it was computed before the rewrite. The pair test of
section 6 found 8 real cases in 48 (the play still pending on the chain). The honest size of this gap is the direct
measurement: a chain item with a destination in 15.7 per 1,000 decisions, to a battlefield in 2.8.

**The same audit under schema v3** (same decisions, mutations and seeds; prediction committed first: 10 to 20 per
1,000 left): see section 6.4.

### 2.4 Predictions against the outcome

| Prediction (per 1,000) | Outcome | |
|---|---|---|
| 1. Per-turn counters, all keys: 10 to 60; top key `unitsDied` or `spells` | 0 of the engine's keys; 2.5 for the one card-made key | **Wrong.** The cards that read these counters turn them into a cost, a keyword or an option, which the frame shows |
| 2. Turn facts and card memory: 3 to 15; 100 to 300 per 1,000 of Ezreal's decisions | 14.0 (8.5 + 5.5); Ezreal 99 and 87 | Right overall; Ezreal just under the range for each fact |
| 3. What a chain item will do: 2 to 15 | 5.2 (Flow, Repeat, from hidden) | Right |
| Restricted resources 2 to 10 | 16.9 | Low |
| Timed keyword grants 1 to 8 | 13.8 | Low |
| Extra turn under 1, every one an alias | 0.2; 1 of 1 | Right |
| Links, damage source, staged: under 2 each | 0 | Right |

### 2.5 Measured directly (25,494 decisions, one in 10; `count/derived.json`)

| Fact | Per 1,000 | Top decks (per 1,000 of their decisions) |
|---|---|---|
| A unit in play with timed Might | 287.6 | Lillia 559, Rengar 514, Orianna 509 |
| ... whose timed part cannot be read from `mightDelta` and `counter:buff` | 109.0 | Irelia 294, Orianna 287, Azir 222 |
| A timed keyword, ability grant or untargetability on a unit | 60.5 | Kennen 196, Vex 144 |
| An ability / trigger on the chain whose source has 2+ of that kind | 54.1 | Nasus 124, Ornn 114, Kha'Zix 93 |
| Plays completed differ from plays finalized | 141.1 | Lillia 226 |
| Restricted resources in a pool | 27.7 | Kai'Sa 191, Mordekaiser 105, Ornn 92 |
| A counter holding an object number | 21.1 | Orianna 257 |
| The decider's own play in progress, headed for a battlefield / for base | 14.0 / 25.4 | Evelynn 44, Rengar 44 |
| Chain opened by a trigger, bottom item not a trigger (or the reverse) | 10.9 | Rengar 32 |
| A mode / a Repeat on a chain item | 4.0 / 3.1 | Orianna 24 / Ezreal 14 |
| `might` at its clip (12 or more) / `mightDelta` at its clip | 22.6 / 92.9 | Irelia 56 / Irelia 202 |
| A used object with two once-per-turn abilities | 0 | |
| A known object the net cannot identify (card index 1, no token column) | 0 | |
| A delayed effect whose source has no row | 0 | |
| Entity rows dropped (192 allowed; the most met was 112, mean 71.2) | 0 | |

Prompts (`count/prompts.json`, 85,176 decisions, one in 3; 15,684 in-step): 2,262 decisions (26.6 per 1,000) fall
under a key (kind, source card, hint, min / max, option shape) that two or more different prompts share. The largest:
Blade Dancer 449 ("Exhaust Blade Dancer and pay [A] to ready that unit?" 318, "Pay [1] to ready Blade Dancer?" 131),
Discipline 328 and Stupefy 237 (the plain prompt and its "Repeat:" form), Thousand-Tailed Watcher 184 (three prices
for Accelerate), The Empyrean 142, Edge of Night 122, Mordekaiser 92 (three unrelated Yes/No questions). In several of
these the context separates them (Blade Dancer's two differ in whether the legend is exhausted); the words are still
the only place the price is.

## 3. Every field of the engine state against the encoder

"v2" = read by `src/ai/encode/obs.ts` today. Fields of `GameState`, `PlayerState`, `GameObject`, `Modifier`,
`ChainItem`, `BattlefieldState`, `ShowdownState`, `Decision` and `EngineExtra` (`src/engine/types.ts`); the census
looked for fields outside those types and found one, `ex.unitEvents` (engine-internal).

| State | In v2 | Not in v2 | Verdict |
|---|---|---|---|
| `turn`, `activePlayer`, `firstPlayer`, `phase`, `victoryScore`, `winner` | all | `priority` (the pending decision's player says it) | fine |
| `players[]`: points, hand / deck / trash / banishment sizes, runes, pool energy and power by domain, xp, turnsTaken, mulliganDone | all | `poolRestricted[].only`, `.kind`, `.domain` (the total amount is in) | **gap 4** |
| `objects[]`: zone, owner, controller, location, exhausted, faceDown, damage, stunned, empowered, enteredThisTurn, movedThisTurn, isToken, attachedTo, combatRole, playedFromHidden, hiddenTurn (as "playable"), counters buff / xp | all | `movesThisTurn` beyond 1 (0 of 142 aliased); other counters are summed into `counter:other` | fine; **`counter:other` carries object numbers (section 9)** |
| `objects[].modifiers`: the resulting Might, keywords, type, untargetability, number of grants, number of modifiers | through `chars()` | `duration`; how much Might is timed; which ability a grant gives | **gap 2** (which granted ability: not fixed, held in 34.2) |
| `battlefields[]`: controller, contested, contestedBy, scoredThisTurnBy, owner | all | | fine |
| `chain[]`: order, controller, kind, pending, targets (v2 `tgt:*`) | all | `abilityKey` / `abilityIndex`, `mode`, `x`, `repeat`, `viaFlow`, `fromHidden`, `leaveTo`, `choices.dest`, `choices.accelerate`; `event` (what set a trigger off) | **gap 1** (`leaveTo` and `event` not fixed: `leaveTo` follows from the card and Flow; the event's type mostly from the ability) |
| `showdown`: battlefield, focus, passes, attacker / defender, stage | all | | fine |
| `pending`: kind, player, inStep, min / max, option count, hint, source, options (as action rows), "(k of n)" | all | the prompt's other words; `data` (payment cost, damage total: in the action rows as `sub:*`) | **gap 3** |
| `ex.playedThisTurn`, `ex.usage` per object and `playsCompletedGear`, `ex.delayed`, `ex.revealed`, `ex.passes`, `ex.chainOpener.player`, `ex.cancelFor`, `ex.unit.actions` (own earlier answers), `ex.known` | v2 columns | `ex.usage['playsCompleted:p']`, `ex.chainOpener.byTrigger`, the opening action of the unit (destination) | **gap 6**, gap 1 |
| `ex.extraTurns`, `ex.memo.__inExtraTurn` | | all | **gap 7** |
| `ex.counts` (per turn; engine keys and card-made keys) | | all | gap 9 (engine keys: 0 aliases), **gap 5** (card-made) |
| `ex.turnFacts` (per turn): conquered, prevController, excess; card-made `B8:explorer`, `B8:draws`, `B8:<key>:<obj>`, `B1:peekFacedown`, `dockside`, `B2:bfPrev` | | all | **gap 5** for the declared one; conquered is `bf:scoredMe`; the rest inert. `B1:peekFacedown:<player>` is **private** to that player (it marks that the player looked at a facedown card); it is not declared and stays out. What the look showed is in the seen-card memory (`kn:facedown`) |
| `ex.memo` (lasting, per object) | | all | **gap 5** for `namedTag`; the `__*` keys are engine-internal (`__mighty` is derived from Might) |
| `ex.links` | | all | gap 8 |
| `ex.playPermissions` | the option appears when playable | the permission itself | gap 8 |
| `ex.damageSrc` (kill attribution), `ex.staged`, `ex.combat`, `ex.tasks`, `triggerQueue` | combat roles, contested flags, phase | the rest | inert in the audit (0 of 330 and 0 of 101); `tasks` is the engine's own continuation |
| `ex.setAsideBattlefields`, `ex.extraLegends`, `ex.manualPay`, `ex.bfChoice`, `ex.hid`, `ex.viewKey`, `rng`, `seed`, `log` | | all | not game state a player acts on, or hidden by design |

## 4. Schema v3: the columns

Rules, as for v2: appended after the last v2 column of the layout; written only under `V3` by `encodeV3()`
(`src/ai/encode/obs.ts`) from the observed state and the decider's own pending decision; no column indexes a
battlefield slot (the slot-swap map of `train.bfSwapProb` is v2's); every entity column is written only on rows with
`known = 1`. `clip(x, h)` is the existing helper (`min(max(x, -h), h) / h`). Action layout (153) and static card table
(282 columns, sha256 unchanged): as v2.

### 4.1 Global: 187 → 257

| Name | Definition | Visibility |
|---|---|---|
| `me:extraTurns`, `opp:extraTurns` | `clip(n, 2)`, n = entries of `g.ex.extraTurns` that are me / the opponent | public |
| `turn:extra` | 1 while `g.ex.memo.__inExtraTurn` (the current turn is an additional one) | public |
| `me:playsCompleted`, `opp:playsCompleted` | `clip(g.ex.usage['playsCompleted:'+p], 6)` | public |
| `chain:openerTrigger` | 1 if the chain is not empty and `g.ex.chainOpener.byTrigger` | public |
| `me:restricted:<c>`, `opp:restricted:<c>`, c in spell, unit, gear, ability, other (10) | sum over `poolRestricted` of `amount / 4`, capped at 1, into every class whose word occurs in `only` (lower case): `unitOrGear` counts for unit and for gear, `gearOrGearAbility` for gear and ability; an `only` with none of the four words (e.g. `showdown`) counts as other | public (v2 already shows both totals) |
| `me:tc:<name>`, `opp:tc:<name>` (30) | `clip(g.ex.counts['<name>:'+p], cap)` for the engine's own per-turn counters `TURN_COUNTS`: draws 4, discard 3, spells 4, maxSpellEnergy 8, spellEnergy 12, energySpent 12, powerSpent 6, playedToBf 4, unitsDied 4, gearDied 2, unitsDiedBeginning 2, conquered 3, holdPoints 3, xpGained 6, choseEnemyUnit 4 | public (events both players saw) |
| `prompt:h0` … `prompt:h23` | the decider's own prompt as an averaged bag of hashed words: words = `[a-z0-9+\-']+` of the lower-cased prompt (numbers are words), bucket = FNV-1a(`"p/" + word`) mod 24, each word adds 1 / (number of words) | only when the pending decision is the observer's (another player's prompt is blanked by `observedState()`, as today) |

### 4.2 Entity: 136 → 171

| Name | Rows | Definition |
|---|---|---|
| `chain:ab0`, `chain:ab1`, `chain:ab2`, `chain:ab3+` | ability and trigger rows on the chain | the item's `abilityKey` is `card:<card>:<i>`: the i-th printed ability of its source (the buckets of the action rows' `ability:ab*`) |
| `chain:abBuiltin`, `chain:abDelayed` | same | the key starts with `builtin:` (a keyword's own ability: Equip, Weaponmaster, Temporary, ...) / `delayed:` (a delayed effect firing) |
| `chain:h0` … `chain:h5` | chain rows | one bucket set to 1 for a key that is not `card:…` (bucket = FNV-1a(`"c/" + key`) mod 6: which keyword, which delayed effect), and one for a chosen mode (`"c/mode=" + mode`) |
| `chain:repeat`, `chain:x` | chain rows | `clip(repeat, 2)`; `clip(x, 10)` |
| `chain:fromHidden`, `chain:viaFlow`, `chain:accelerate` | chain rows | the item's flags (`choices.accelerate`: Accelerate was paid, it enters ready) |
| `chain:destBase`, `chain:destBf` | chain rows | `choices.dest` is base / a battlefield (a permanent's play is on the chain only while its choices are being made) |
| `bf:playDest` | battlefield card rows | 1 on the battlefield a chain item's `choices.dest` names (the slot index only finds the row) |
| `mod:mightTimed` | object rows | `clip(sum of might over modifiers with duration endOfTurn, endOfCombat or nextTurn, 6)` (signed) |
| `mod:timed`, `mod:lasting` | object rows | `clip(n, 4)`: modifiers with those durations / with any other |
| `mod:kwTimed` | object rows | `clip(n, 3)`: keywords and abilities granted, and untargetability, by timed modifiers |
| `mightOver` | rows whose `might` is at its clip | `clip(might - 12, 12)` |
| `permit:me`, `permit:opp` | the card a play permission names (its epoch still current) | 1: I / the opponent may play it |
| `ban:linked`, `ban:holds` | a banished card linked to a permanent still in play at the linking epoch; that permanent | 1; `min(1, n / 4)`. Both rows must be known |
| `cf:turn0`, `cf:turn1`, `cf:memo0`, `cf:memo1` | every known row of a card that declared a fact (section 4.3) | count: `clip(value, cap)` (a list counts its length); flag: 1; tag: 1 when a string is stored |
| `tag:hitMine`, `tag:hitOpp` | units in play | 1 if the unit has a tag that a permanent I / the opponent control has named (a declared fact of kind `tag`) |

Not written on hidden rows, tested (object ids survive `determinize()`, so the leak test cannot see an id-keyed leak):
a permission, a link, a timed modifier, card memory and a per-turn fact keyed to an object hidden from the observer
leave its frame byte-identical (`tests/ai/encode/v3-columns.test.ts`).

### 4.3 Declared card facts (`src/engine/facts.ts`)

The two rival designs (section 7) agreed on the diagnosis: a card-made key is a free string, so nothing outside the
script can know whether `…:1` is a player, a battlefield or an object, or whether the fact is public. The merged
design is design A's core with no migration of the stored keys:

```ts
declareFact('sfd-199-221', { store: 'turnFacts', key: 'B8:explorer:{controller}', kind: 'count', cap: 4, vis: 'public' });
declareFact('unl-138-219', { store: 'memo',      key: '{self}:namedTag',          kind: 'tag',              vis: 'public' });
```

- A script declares the fact next to the code that keeps it: which record (`turnFacts`, `counts`, `usage`: per turn;
  `memo`: lasting), the stored key with its subject left open (`{controller}`, `{self}` = `<id>#<epoch>`, `{id}`), the
  kind, and who may know it (`public`, or `controller`: then it is never shown to the other player; tested).
- The encoder reads the registry and writes the value on the rows of the declaring card, in the slot the declaration
  got (two per-turn and two lasting slots per card; a third throws when the script loads). The card's identity on that
  row is what gives the number its meaning, so no card is named in the encoder and no key is parsed.
- Nothing in the rules reads the registry: a declaration changes no game. Four are in this branch: Ezreal's legend
  (Prodigal Explorer), The List, `rad-070-167` ("costs 2 less if you've played a unit or gear to a battlefield this
  turn") and `rad-015-167` (Akali's moves this turn).
- **What a new card costs:** it reads an engine counter: nothing. It keeps a fact of its own: one `declareFact` line,
  no encoder or schema change. More than two facts of one lifetime on one card, or a fact about something other than
  the card or its controller: a schema change.
- **Not done here, needed before v3 is relied on:** a census test that fails when a script writes a key that is
  neither the engine's nor declared (design A's first test). Card scripts write about 70 such sites in 10 files today
  (design A's count by grep); most are bookkeeping that should be declared "not for the net". Until then an undeclared
  fact is simply not shown, as in v2.

### 4.4 Looked at and left out, with the evidence

| Candidate | Evidence | |
|---|---|---|
| Which once-per-turn ability of an object was used (design A's `used:ab*`) | 0 of 25,494 decisions have a used object with two such abilities | out |
| `movesThisTurn` as a count | 0 aliases in 142 | out |
| Conquered against held per battlefield, previous controller (design A's `bf:conquered*`, `bf:prev*`) | 0 aliases in 1,847 and 1,858 | out |
| Hashed buckets for every script key (design B) | needs every key rebuilt with a typed scope (about 120 lines over engine and scripts, in files Jonathon edits) and 208 global columns; the facts it would add over declared facts were inert in the audit | out for now (section 7) |
| Which ability a grant gives | held in 34.2; no alias pair built | open |
| What set a trigger off (`ChainItem.event`) | not measured apart from the ability's identity | open |
| Static card table: an "extra turn" effect column, heal, swap, empower | 16 of the pool's 258 cards have an effect the extractor files under `fx:otherVerb`, 9 have `fx:extractMiss`, 9 are unscripted (section 8) | a table change with no schema risk; not built |

## 5. The surgery: epyc-3's net into v3, bit for bit

epyc-3's net is already a surgered net: its v1 input layers read the v1 columns and four trained side layers
(`glob_x`, `ent_x`, `act_x`, `static_x`) read the v2 columns. Widening those side layers would change the summation
order of their matrix products, so v3 gets **a second stage** of the same construction (`python/riftzero/model.py`,
`ext_dims`):

```
ent = ent_proj(E[:, :108]) + ent_x(E[:, 108:136]) + ent_x2(E[:, 136:171]) + card_emb + static_proj(...) + static_x(...)
g0  = glob_proj[0](G[:, :167]) + glob_x(G[:, 167:187]) + glob_x2(G[:, 187:257])
```

- `model_cfg` keeps `base_dims` (v1) and gains `ext_dims: [{G: 187, F: 136, A: 153, S: 282}]` (the widths the net was
  already widened to). Stage k ≥ 2 side layers are `glob_x<k>` …, bias-free, zero-initialised, created after every
  other module; a layout that did not grow gets none (v3: `glob_x2` and `ent_x2` only, (70 + 35) × 256 = 26,880
  parameters). Without `ext_dims` the model is today's, layer for layer.
- Zero weights times finite inputs are exactly 0.0 and `y + 0.0 == y`, and every existing product keeps its width, so
  the v3 net equals the v2 net on the v2 columns whatever the v3 columns hold.
- `python -m riftzero.surgery --from <epyc-3 step_N.pt> --old-schema runs/epyc-3/schema.json --new-schema
  <v3 run>/schema.json --out <file>` now accepts a surgered source: it checks additivity (the v2 names are the first
  names of every v3 layout), keeps the source's heads (aux 6, hid 2), copies every tensor, runs level 2 on its own
  output and writes `surgery.stage: 2` and `surgery.zero_layers: ["ent_x2", "glob_x2"]`. The run-time guard
  (`surgery.guard`, called by the trainer at `initFrom`) requires only those layers to be zero; the trained `*_x` are
  left alone.

### Exactness, by level

| Level | What | Result |
|---|---|---|
| 1. Encoder | v2 frames hash as recorded on main before any v3 change; v3 frames cut to the v2 columns hash the same; v3 cut to v1 is still main's v1 | 3,882 decisions × 3 frames of 45 games on all 20 decks (`tests/ai/encode/fixtures/v2-golden.json.gz`), under v2 and under v3: 0 mismatches. v1 fixture under v3: 0 mismatches |
| 2. Net, CPU fp32, synthetic | v1 net → surgery → every weight moved → second surgery; eval and train mode, 1 and 4 threads; a third stage | `torch.equal` on value, logits, aux and hid outputs |
| 2. Net, CPU fp32, epyc-3 step 280,500 | (a) 954 frames of the run's hold-out shards with random values in the v3 columns; (b) 530 golden positions encoded by the v2 and by the v3 encoder (the v3 columns are set in more than half of them) | (a) bit-identical, max difference 0; (b) bit-identical, max difference 0 |
| 3. GPU bf16 | as epyc-3 spec §3.4 level 3 | **not run** (no GPU for this job) |
| 4, 5. Play | fixed deals; a step-0 mirror against the frozen v2 net | **not run**; they belong to the deploy |

### What a deploy would need (not done; a runbook outline)

1. Merge this branch; `RIFTFORGE_SCHEMA=3 npx tsx tools/encode-schema.ts` already matches the committed
   `python/riftnet/schema-v3.json`.
2. A run config with `encoder.schema: 3` (`python/riftzero/config.py` accepts it); `tools/train-schema.ts` writes the
   run's schema; the surgery command above from epyc-3's last checkpoint; `initFrom` it (the guard runs).
3. **The replay window starts empty**, as at epyc-3's launch: v2 frames lack the v3 columns, and padding them with
   zeros would teach the net that the new facts are never true (epyc-3 spec, item 22).
4. The frozen eval opponents and the anchor must be v3 checkpoints: each is surgered the same way (they then play
   exactly as before).
5. The website bundle and `TRAINING_FILTERS` are untouched until a v3 net is exported; the page would then need the
   v3 encoder in its bundle (`npm run bundle`).
6. Levels 3 to 5 of the table, as for epyc-3.

## 6. Tests, and what they cost

### 6.1 Files

| Test | What it pins |
|---|---|
| `tests/ai/encode/schema-v3.test.ts` (runs itself under v2 and v3) | level 1 above; the v3 layouts are v2's plus the lists of section 4; no slot-indexed name; `schema-v3.json` current |
| `tests/ai/encode/v3-columns.test.ts` (v3) | the pair tests: for 17 facts, twin states whose frames cut to v2 are byte-identical (the alias, pinned) and whose v3 frames differ; hidden rows; a private declared fact; extra-turn and prompt values |
| `tests/ai/encode/leak.test.ts` | now also under v3 (488 observations × 2 re-deals, the getView cross-check) |
| `python/tests/test_schema_v3_surgery.py` | level 2, synthetic and on epyc-3's net |
| `python/tests/test_epyc3_surgery.py` | one expectation changed: a surgered checkpoint offered with the schema it came from is refused for its widths (it used to be refused for being surgered at all) |

Pair tests, v2-blind pairs found on the golden games and how many v3 tells apart: extra turn 7 of 7; restricted
resource 24 of 24; Ezreal's count 24 of 24; timed keyword grant 24 of 24; timed Might made lasting 24 of 24; Flow 7
of 7; Repeat 6 of 6; pending destination 8 of 8; plays completed 24 of 24; chain opener 24 of 24; which ability a
chain item is 24 of 24; mode 5 of 5; prompt 24 of 24; play permission 16 of 16; link 24 of 24; `playedPermToBf` 21 of
24 (the other 3: the card that reads it is on no row the decider knows); named tag 6 of 24 (the other 18 are stale
memory of a List that has left play: nothing to show).

### 6.2 Cost per observation

`tools/schema-fixture.ts --bench` (2,000 fixture positions, thread CPU time, best of 5 passes; three alternating runs
on the loaded box, 2026-12-23, finished 09:44 UTC):

| Run | v2 `encodeObservation` | v3 | v2 with the factored options | v3 |
|---|---|---|---|---|
| 1 | 0.492 ms | 0.550 ms | 1.057 ms | 1.136 ms |
| 2 | 0.461 ms | 0.498 ms | 0.871 ms | 1.165 ms |
| 3 | 0.456 ms | 0.461 ms | 1.108 ms | 1.023 ms |
| mean | 0.470 ms | 0.503 ms (+7%) | 1.012 ms | 1.108 ms (+9%) |

The runs are noisy (the box had a load of about 140); the smallest pair says +1% and the largest +12%. Against a
search simulation of about 13 ms this is under half a percent of self-play time.

### 6.3 Size

- Frame: + 4 × (70 + 35 × rows) bytes: 10.2 kB at the mean of 71.2 rows (counted positions), about +24% on a 43 kB
  frame. Shards, the hold-out ledger and trainer RAM grow by the same share (epyc-3 spec §3.2 has the v2 figures:
  about 85 GB of 503 GB at 2.0 M positions; v3 would be about 105 GB). Not measured on a real shard.
- A leaner cut, if the size matters more than the insurance: without gap 9 the global row loses 30 columns (120
  bytes a frame: nothing); the entity columns are what cost, and the 12 `chain:ab*` / `chain:h*` columns could be 8.

### 6.4 The audit again, under schema v3

Run on the same 6,384 decisions with the same mutations and seeds (`audit-count-v3.json`; the prediction, 10 to 20
per 1,000 left, was committed before the result was read).

| | Schema v2 | Schema v3 |
|---|---|---|
| Decisions with at least one alias | 528 (83 per 1,000) | 79 (12 per 1,000) |
| Families with an alias | 15 | 3 |

What is left under v3:

| Family | Held | Seen | Alias | What it is |
|---|---|---|---|---|
| `unit.open.destination` | 84 | 18 | 66 | the artifact of section 2.3: the 18 are the plays still pending, which v3 shows; in the 66 the card has already entered and the board shows where |
| `counts:b6:playedPermToBf` | 105 | 82 | 10 | the declared fact is shown on the rows of the card that reads it; in these 10 that card is on no row the decider knows (it is in a deck or the other hand) and is drawn or played later in a playout. 9.5% of the positions that hold it: under the reading rule's 1 in 10 |
| Play permission | 13 | 9 | 3 | all three are a permitted card already on the chain, being played (its permission is used up when the play completes); removing it there rolls the play back. An artifact of the mutation, not a fact the decider lacks: it sees its own play on the chain |

Every other family that aliased under v2 is seen in every position that holds it: timed keyword grants 108 of 108,
plays completed 4,453 of 4,453, the three kinds of restricted resource 186 of 186, the chain opener, Ezreal's count,
Flow, Repeat, the extra turn. The named tag is seen wherever the List that named it is in play. The controls are as
before (6,384 of 6,384 and 2,352 of 2,352).

## 7. The two rival designs, and the merge

Two sub-agents wrote a design each for "per-turn facts and card-made state in general, no card named in the encoder",
without seeing each other's or this spec. Both got the same facts sheet
(`~/riftforge-evidence/2026-12-23/j10/designs/facts.md`).

| | Design A (explicit) | Design B (general) |
|---|---|---|
| Engine counters | 40 named global columns `who:tc:<name>` | hashed: 48 buckets × 2 channels × 2 players |
| Card-made facts | the card declares them (`declareFact`), values in 2 + 2 slot columns on the declaring card's row; keys migrated to a `cf|…` form (about 70 sites) | every key rebuilt by one function `fk(name, scope, vis, vkind)`; the encoder hashes the name into buckets per player (48) and per object row (16); about 120 lines migrated; a lint test against raw keys |
| Relations | `mark:*`, `tag:hit*`, `ban:*`, a second `ref:0..3` row code | `ref:0..3` for links, object-valued and string-valued facts |
| Columns | G +40, F +26, S +4 | G +208, F +39, S +64 |
| A new card's fact | one declaration; a third slot is a schema change | nothing, until two names collide in a bucket (then rename) |
| Its own stated weakness | each slot is learned per card; the migration touches script files Jonathon edits; two slots is a guess | buckets are unreadable without a table; 54% of new names collide on first try; about 120 lines against 9,300 tests |
| Found on the way | `counters.replaced` and the `b3:gearlki` count also store an object or player number | the same two |

**Merged:** A's declared facts on the declaring card's row, **without** moving the stored keys (the declaration
carries the existing key as a template, so no script logic and no stored state changes, and the perf goldens cannot
move); A's named engine counters, cut to the 15 a card script reads or plausibly will; A's `tag:hit*` and `ban:*`,
without the row code (the audit found no consequence that needs to know which holder). From B: the requirement that
visibility is declared, not inferred, and the census/lint test as the gate before the mechanism is relied on (not
built). Not taken from B: hashed buckets for everything. The audit says the facts beyond the declared ones are inert
in this pool, and B's price is a typed rebuild of every key in files that change weekly. If the pool grows to where
declarations become a chore, B's `fk()` is the next step and is additive over this.

Both designs said, unprompted, that the rest of the facts sheet (durations, chain items, restricted kinds, prompts,
extra turns) are typed engine fields that want explicit columns. That is sections 4.1 and 4.2.

## 8. "Cards by value, not just by id": the card table

Checked on the 258 cards of the 20 pool decks (`data/card-effect-features.json`, the v2 `fx:*` block):

- Amounts are carried: Falling Star and Hextech Ray `fx:deal` 0.375 (3), Void Seeker 0.5 (4), Discipline
  `fx:mightUp` 0.333 (+2) and `fx:draw` 0.25; cost, Might, keyword values and target kinds likewise.
- 16 cards have an effect the extractor only files under `fx:otherVerb`: Time Warp (an extra turn), Janna (heal),
  Switcheroo (swap Mights), Baron Nashor, Hwei, Lady of Clockwork, The Boss, Mordekaiser, Guardian Angel, ...; 9 have
  `fx:extractMiss`; 9 are unscripted for the extractor. For these the net has the identity embedding and the text
  embedding only.
- Not carried as a feature of its own: where a targeted effect may reach ("a unit at a battlefield" against "a unit":
  the rows of Hextech Ray and Falling Star differ only in `fx:tgt:unit`, 0.5 against 1.0, which I did not trace to a
  location rule), and the Might of a token a card makes.
- Per object, the values that matter are live: current Might, damage, Might left, keywords with values, effective
  cost of the own hand; all 8 token kinds met have a card row or a token column (0 unidentified known rows in
  25,494 decisions).

Extending the extractor is a static-table change (more `fx:*` columns: additive on S, one more `static_x2`); it is
independent of the rest of v3 and was not built.

## 9. Fixed outside the schema: counters that hold object numbers

Branch `fix/counter-object-ids` (from main; its own changelog fragment). A counter is a count: `clockwork` becomes 1
and which legend animates the gear moves to `g.ex.memo['__clockworkBy:<gear>']`; `replaced` likewise
(`__replaced:<token>`). Its test fails on main; the position suite's seat-symmetry todo for Lady of Clockwork becomes
a passing test.
The game does not change. The observation changes on exactly the rows that carried an object number: seat 1's
Orianna positions then read what seat 0's always read (1 + the gear's Might, over 10), which the net was trained on.
It is independent of v3 and can go with any restart. **If both branches merge**, the v2 golden of this branch must
be re-recorded after the fix (it holds seat-1 Orianna rows with the old value):
`RIFTFORGE_SCHEMA=2 node --import tsx tools/schema-golden.ts --record` on the merged tree, before any further encoder
change.

## 10. What was not verified

- **That any of this makes the net stronger.** The audit shows what the net cannot tell apart, not what telling it
  apart is worth. No training was run. The one position-level piece of evidence is the position suite's (-0.59 and
  -0.99 on won positions after Time Warp).
- **The positions are not the live run's**: games the two nets played for the position suite, 1,255 of 1,349 without
  search. Rates in live self-play at 96 simulations may differ.
- **Aliases are found by mutation**: the twin state lacks a fact the real state has. For some families the fact can
  be worked out from other inputs (plays completed; the chain opener in most positions), and a removed fact can make
  a state no game reaches. Each family's row says which.
- **Horizons are short**: one step, a passive play-on, four random playouts to the end of the turn. "Inert" is "no
  difference found"; the links row (1,205 inert) is the main case where a consequence may lie beyond it.
- **GPU bf16 exactness, play-level exactness, the launcher path and the browser bundle** were not run. ONNX export of
  a two-stage net is tested on a synthetic tiny net only (`test_onnx_export_of_a_two_stage_net`), not on epyc-3's.
  `python/riftzero/abtrain.py` names the stage-1 side layers in a list (`NEW_MODULES`) and was not updated for stage 2.
- **Frame and RAM growth** are computed from the layout and the mean row count, not measured on a shard.
- **Hash buckets**: 24 prompt buckets and 6 chain buckets were chosen by judgement; collisions were not counted.
- **The full repo suite and the fuzzer**: see the report for what `scripts/premerge.sh` said.
