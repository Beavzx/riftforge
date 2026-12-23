# Engine audit of the training decks' cards (2026-12-22)

The trained net learns the game only from the rules engine, so a card the engine gets wrong teaches it a wrong game.
This audit checked every distinct card of the 20 decks in `config/train-epyc-3.yaml` (`decks.pool`) against its text
and the rulings, fixed what was clearly wrong, and asked Jonathon about the rest.

Branch `audit/engine-cards-2026-12` (from `main` d074c95). Not merged, nothing restarted, the live run untouched.
Jonathon answered the audit's four questions on 2026-12-22. His answers are applied on the branch (B11 to B14) and
recorded in `docs/rulings.md`.

## Result

| | |
|---|---|
| Cards checked | 246 (94 units, 64 spells, 30 gear, 32 battlefields, 20 legends, 6 runes) |
| ok | 210 |
| changed by a fix | 36 cards, through 14 fixes (B1 to B14), each its own commit with a test that fails without it |
| question for Jonathon | none open: the four that were asked are answered and done (B11 to B14) |
| open, not fixed | none. Four small things are left as they are on purpose (N2 to N5), none a wrong outcome in these decks |
| known engine todos (CLAUDE.md) | none touches these decks: RJ#906 is 2v2 only, ven-163 Risen Altar is in no pool deck |

What to look at first:

- **B6 Patched Porobot** is the most frequent rules error found: it was not treated as a gear, so it never got Ornn's
  Forge's [1] less and Ornn and Aspiring Engineer could not fetch it. 22% of the Ornn list's bot games change course.
- **B10 Ruined Monastery** (Rek'Sai and Mordekaiser lists): conquering there with an **empty hand** now channels a
  rune. The engine only channelled after a discard. Jonathon confirmed the reading ("fine").
- **B1 Baron Nashor at Hunters' Circle** (Vex list): playable with 9 runes, as the FAQ says. It was listed at [9],
  charged [10] and undone.
- **B11 and B13 move a question earlier** (Quick-Draw's unit, Abandoned Hall's unit): the net meets those two choices
  in a new place, in about 22% and 9% of bot games.

## How it was checked

1. **Text against script, all 246 cards.** Each card's text in `data/cards.json` (errata applied) was read next to its
   script in `src/cards/scripts/`. The published errata list was compared with the data: the 19 pool cards on it carry
   the current text.
2. **Enumeration against payment** (`tools/audit-rollbacks.ts`). In games between pool decks (rules bot and random
   moves), every listed play, ability and hide is tried on the side and its whole decision tree walked, to find
   actions the engine lists and then undoes ("the hunter" below). 6,000 games on the engine before the fixes, 1.85
   million listed actions walked; after them, those 6,000 games again and 6,000 others.
3. **What each ability did** (`tools/audit-effects.ts`): the events of every resolved ability in 8,000 pool games, by
   card, read for abilities that never did what their text says.
4. **Rulings.** The repo's (`docs/rulings.md`, `docs/riftjudge/DECISIONS.md`), and, as an independent second source,
   the community FAQ at riftboundfaq.com (written by a level 2 judge, unofficial): all 35 card pages it has for pool
   cards and its 11 keyword pages. For the rules a finding rests on, the Core Rules 1.5 wording was read on that
   site's copy of the rules documents. Where the FAQ disagrees with the engine and the Core Rules text settles it,
   that is a fix; where it does not, a question.
5. **A test for each finding** in `tests/cards/audit/` (41 tests). Each fix has tests that fail without it;
   `listed-actions.test.ts` runs the tool of step 2 on 8 games as a standing check (it fails on d074c95).

How often self-play meets a bug is given two ways, both from bot and random play, not the net's:

- **Games changed:** the same 3,000 games between pool decks (each seat the rules bot with probability 0.7, else
  random moves; `--trace`) are played on the commit before a fix and on the fix. A game counts when anything in it
  differs: an action offered, a prompt, a cost, an outcome.
- **Hunter:** games with the finding in the 6,000-game enumeration run on the engine before the fixes.

The live run's telemetry has rollbacks (23 in 53,505 games since its last restart, all causes) and the answers to
"you may" prompts by card, but no per-card play counts.

## Bugs fixed

Ranked by "games changed". The sections below are in the same order. For B11 and B13 the count is mostly a prompt that
now comes earlier; how often the outcome differs is in their sections.

| Rank | Fix | What was wrong | Cards | Games changed (of 3,000) | Hunter (of 6,000) | Commit |
|---|---|---|---|---|---|---|
| 1 | B11 | Quick-Draw's unit was picked on resolution and not chosen | Long Sword, Sterak's Gage, Cloth Armor; Irelia, Fervent | 666 (22.2%) | - | `8003fa4` |
| 2 | B13 | Abandoned Hall's unit was chosen on resolution | Abandoned Hall | 269 (9.0%), all with the Orianna, Lillia or Irelia list | - | `ce2bbfa` |
| 3 | B6 | Patched Porobot was not a gear | Patched Porobot, Ornn's Forge, Ornn, Blacksmith, Aspiring Engineer | 67 (2.2%), all with the Ornn list: 22% of its 304 games | - | `a836aa4` |
| 4 | B12 | Lady of Clockwork's earlier gear stayed a unit until the new choice resolved | Lady of Clockwork | 62 (2.1%), all with the Orianna list: 24% of its 255 games | - | `bd761f2` |
| 5 | B9 | Rift Herald's Deathknell forced the play from hand | Rift Herald | 10 (0.33%), all with the Fiora list: 3.4% of its games | - | `de11a6a` |
| 6 | B2 | A play or ability was listed although a later target could not be paid for | Falling Star, Defiant Dance, Void Assault, Star-Crossed, Rampage, Switcheroo at Sandswept Tomb, Heart of the Tempest, Voidreaver | 9 (0.30%) | listed and impossible in 11 games, an offered target undid the ability in 11 | `879c172` |
| 7 | B5 | Unit tokens could be sent to Rockfall Path and were lost | Herald of the Arcane, Vanguard Armory, Sprite Burst, Bashful Bloom, Guards!, Arise! | 8 (0.27%) | - | `9578f19` |
| 8 | B10 | Ruined Monastery gave no channel with an empty hand | Ruined Monastery | 5 (0.17%), 4 of them with the Rek'Sai list. The net conquers there far more than the bot, see B10 | - | `44628ad` |
| 9 | B1 | Baron Nashor at Hunters' Circle: listed at [9], charged [10], undone | Baron Nashor, Hunters' Circle | 2 (0.07%) | 7 games (24 listed plays) | `6bc2adf` |
| 10 | B7 | Thrill of the Hunt could send the unit to Rockfall Path | Thrill of the Hunt | 2 (0.07%) | - | `d923f62` |
| 11 | B14 | A set of targets that can't be paid for was accepted and the play undone | Bellows Breath; any choice of several targets | 1 (0.03%) | 3 games | `3723278` |
| 12 | B8 | A spell given Flow by Kennen was charged its dearer printed Flow | Kennen, Storm of Shuriken; Lightning Rush | 0: the bot did not play that line | seen as a listed play | `3856fd4` |
| 13 | B4 | Hold 'Em lost its [2] less | Hold 'Em | 0 | - | `f03de12` |
| 14 | B3 | Frigid Jewel fired on the third draw | Frigid Jewel | 0: cannot happen with the current lists, see B3 | - | `52017cc` |

### B11. Quick-Draw: the unit was picked on resolution and not chosen

- **Cards:** Long Sword, Sterak's Gage, Cloth Armor (six lists have one); Irelia, Fervent ("When you choose or ready
  me, give me +1 [S] this turn").
- **Jonathon, 2026-12-22:** "fix".
- **Expected:** "When you play this, attach it to a unit you control" names the unit, so it is a target: chosen as the
  trigger goes on the chain, and it counts as choosing (CR 819.1.d, 355.10; the community FAQ's Equipment page says
  the same). `docs/keywords.md` already had it as a target, and `docs/rulings-queue.md` listed the gap as a todo with
  "no effect in the training decks". The Orianna list now has both Cloth Armor and Irelia.
- **Engine:** picked the unit when the trigger resolved, without choosing it: no +1 for Irelia, and if the unit left
  in response another could be picked.
- **Fix:** `8003fa4`. **Test:** `tests/cards/audit/quick-draw.test.ts` (3 tests).
- **How often:** the prompt moves in every Quick-Draw play with a choice of unit (666 of 3,000 games). The outcome
  differs less often: Irelia was the unit in 23 of 3,000 bot games (0.8%), all with the Orianna list (9% of its 255
  games), plus the games in which someone responds to the attach.
- **Changes self-play:** the unit is picked before the opponent can respond, in a `chooseTargets` decision (it was a
  `chooseCards` on resolution), so the net meets this choice in a new place in about a fifth of its games.

### B13. Abandoned Hall: the unit was chosen on resolution

- **Text:** "When a player plays a spell, they may give a unit they control here +1 [S] this turn."
- **Jonathon, 2026-12-22:** "on the chain".
- **Expected:** the unit is a target, chosen by the spell's player as the trigger goes on the chain (CR 403.2; the
  engine's own rule for a leading "may", DECISIONS principle 11): the opponent sees it before responding, choosing
  none removes the trigger, and if the unit is gone when the trigger resolves there is no +1 and no second choice.
- **Engine:** put the trigger on the chain without a unit and asked when it resolved.
- **Fix:** `ce2bbfa`. It is the first trigger whose choices are another player's and include a target: the chain item
  records who chose, and on resolution its targets are judged as that player's choices (their own unit that "can't be
  chosen by enemy spells and abilities" stays chosen when the opponent holds the Hall).
- **Test:** `tests/cards/audit/abandoned-hall.test.ts` (4 tests).
- **How often:** the question comes earlier whenever the Hall triggers: 269 of 3,000 games, all with one of the three
  lists that bring the Hall (Orianna, Lillia, Irelia). The outcome differs only when someone responds to the trigger.

### B6. Patched Porobot is a gear

- **Cards:** Patched Porobot (a Gear Unit), Ornn's Forge, Ornn, Blacksmith, Aspiring Engineer, all in the Ornn list.
- **Expected:** a Gear Unit is a gear (CR 178.3; RJ#11842, RJ#12166).
- **Engine:** Ornn's Forge gave it no [1] less and did not count it as the first gear played, so the next gear got
  the discount instead; Ornn could not reveal and draw it; Aspiring Engineer could not return it from the trash.
- **Fix:** `a836aa4`. **Test:** `tests/cards/audit/gear-units.test.ts` (3 tests).
- **Changes self-play:** for the Ornn list in most games where Porobot is drawn.

### B12. Lady of Clockwork: the earlier gear stayed a unit until the new choice resolved

- **Text:** "... It becomes a unit gear with Might equal to its Energy cost until you choose another gear with me."
- **Jonathon, 2026-12-22:** "at once".
- **Expected:** the earlier gear is a plain gear again when the new one is chosen, as the trigger goes on the chain and
  before anyone can respond (the community FAQ rules the same).
- **Engine:** ended it when the ability resolved. In between the opponent could still hit the old gear as a unit, and
  if the new gear was removed in response the old one stayed a unit.
- **Fix:** `bd761f2`. Triggered abilities get a step that runs once the trigger is on the chain (`onFinalize`); Lady
  of Clockwork uses it. An earlier gear at a battlefield is then recalled by the cleanup, as any gear without Deploy.
- **Test:** `tests/cards/audit/lady-of-clockwork.test.ts` (3 tests).
- **How often:** 62 of 3,000 games, all with the Orianna list (24% of its 255 games): each time she moves on to
  another gear.

### B9. Rift Herald's Deathknell forced the play

- **Text:** "[Deathknell] Play a unit from your hand to your base, ignoring its Energy cost."
- **Expected:** the player may decline with a unit in hand. A hand is private, and an instruction that names a card
  type can't compel a player to act on private cards (CR 128.6, whose own example is "Play a unit from your hand,
  ignoring its costs"; the community FAQ rules the same).
- **Engine:** forced a pick whenever a unit's Power cost could be paid.
- **Fix:** `de11a6a`. **Test:** `tests/cards/audit/rift-herald.test.ts`. No other pool card has an instruction of
  this kind.

### B2. A play or ability was listed although one of its later targets could not be paid for

- **Cards:** Falling Star, Defiant Dance, Void Assault, Star-Crossed, Rampage (a later target can be an enemy unit),
  Switcheroo at Sandswept Tomb (a pair of units), Heart of the Tempest and Voidreaver (legend abilities with a target).
- **Situation:** e.g. Falling Star ("Deal 3 to a unit. Deal 3 to a unit.") when the only unit is an enemy with Deflect
  and there is Power for one Deflect: both halves must choose it, so two extra Power are owed.
- **Expected:** not a legal play, so not listed (CR 355.16: a choice that can't be paid for can't be made; CR 358.5).
- **Engine:** looked only at the first target when listing. The play was listed, then undone when played ("a required
  target is no longer available"), or one of the offered targets undid it ("cannot pay A").
- **Fix:** `879c172`. Listing a play or ability now looks through all its target groups for one payable way to fill
  them; while choosing, a target from which the rest can't be paid for is not offered.
- **Test:** `tests/cards/audit/enumeration-vs-payment.test.ts` (7 of its 10 tests).
- **Changes self-play:** these plays are no longer offered in those states, so the harness no longer has to back out
  of them (CHANGELOG 2026-12-11 and 2026-12-14). Elsewhere nothing changes.

### B5. Unit tokens could be sent to Rockfall Path and were lost

- **Cards:** Herald of the Arcane, Vanguard Armory, Sprite Burst (Viktor list), Bashful Bloom (Lillia), Guards!,
  Arise! (Azir). Rockfall Path ("Units can't be played here") is a battlefield of the Ezreal and Nasus lists.
- **Engine:** offered Rockfall Path as the place for a played unit token when the player controlled it; choosing it
  played no token (RJ#10713 is why none is played there).
- **Fix:** `9578f19`: a battlefield where the token can't be played is not offered.
- **Test:** `tests/cards/audit/rockfall-path.test.ts`.

### B10. Ruined Monastery: no channel with an empty hand

- **Text:** "When you conquer here, you may discard 1 and channel 1 rune exhausted."
- **Situation:** the conquering player has no cards in hand.
- **Expected:** they may still channel 1 rune exhausted. The discard is an instruction, not a cost: a cost inside an
  instruction reads "[do X] to [do Y]" (CR 204.3), this one reads "and", and the channel does not refer to the
  discard. An impossible discard is negated and the rest still happens (CR 423.4, with the example "Discard 2, then
  draw 2" on an empty hand; CR 359.3.e.14.b). The community FAQ rules the same.
- **Engine:** did not offer the trigger with an empty hand, and channelled only if a card was discarded. Every other
  "discard, then draw" card in the pool already drew regardless.
- **Fix:** `44628ad`. With cards in hand, "yes" still discards one.
- **Test:** `tests/cards/audit/ruined-monastery.test.ts` (4 tests; one is the Rek'Sai list's whole turn: conquer with
  an empty hand, channel, Void Burrower's unit with Rek'Sai's Accelerate).
- **How often:** 5 of 3,000 bot games, but the bot rarely conquers there. In the live run the net is asked the
  Monastery's question 0.9 times a game with the Rek'Sai list and 0.9 with the Mordekaiser list, and says yes 38% and
  41% of the time (net seats, the latest 361,820 games of `runs/epyc-3/workers/*-behaviour.jsonl`, 112 hours). Those
  are conquers with a card in hand; conquers with an empty hand were never asked, so they are not in the telemetry.
- **Changes self-play:** yes, for both players in games with either list: a conquer there with an empty hand is worth
  a rune, at no cost.

### B1. Baron Nashor at Hunters' Circle: listed at [9], charged [10]

- **Situation:** Baron Nashor ([10][C][C][C]) played to a Hunters' Circle he controls, as the first unit there this
  turn, with exactly 9 runes.
- **Expected:** [9]: the location is chosen before the cost is worked out, then he enters the Baron Pit
  (DECISIONS #12853; the community FAQ says 9).
- **Engine:** listed the play for [9]; at payment the destination had already become the Baron Pit, so it asked for
  [10] and undid the play ("cannot pay 10 C C C"). With 10 runes it paid 10.
- **Fix:** `6bc2adf`: the cost is worked out for the location chosen for the play.
- **Test:** `tests/cards/audit/enumeration-vs-payment.test.ts` (3 tests).
- **Changes self-play:** the Vex list can play Baron a rune earlier at Hunters' Circle. Before, 11 of the 28 undone
  actions the policy picked in the 6,000 hunter games were this play.

### B7. Thrill of the Hunt could send the unit to Rockfall Path

- **Text:** "Banish a friendly unit, then its owner plays it to any battlefield, ignoring its cost."
- **Engine:** offered Rockfall Path; the unit then stayed banished. **Fix:** `d923f62`.
- **Test:** `tests/cards/audit/rockfall-path.test.ts`.

### B14. A set of targets that can't be paid for was accepted, and the play undone

- **Cards:** Bellows Breath ("Deal 1 to up to three units at the same location"), and any choice of several targets:
  Switcheroo's two units, a spell with [Repeat] choosing again.
- **Situation:** two enemy units with Deflect and Power for one. Each unit alone can be paid for, so both were
  offered; picking both undid the whole play ("cannot pay 1 M A A").
- **Jonathon, 2026-12-22:** "yes refuse it".
- **Now:** a set the play can't be paid for is not a valid answer: it is not listed, and if sent it is refused with a
  message while the choice stays open. The engine marks a choice of several targets when some set can cost more than
  its members (the play is not payable before any pick, or the largest Deflect bill of a full set is not payable on
  top, or more target groups follow) and tries each answer to a marked choice on a copy of the play in progress.
  Choices that are not marked are asked exactly as before.
- **Fix:** `3723278`. **Test:** `tests/cards/audit/unpayable-sets.test.ts` (5 tests).
- **How often:** hunter, same 6,000 games: an offered set undid the play in 4 games before this fix and in
  none after. 1 of 3,000 bot games changes course.
- **Cost:** a marked choice takes 2 to 4 ms for each answer checked, so about 0.2 s to list the answers with ten units
  to choose from. In bot play about 1 state in 50,000 is such a choice.

### B8. Kennen, Storm of Shuriken: a spell given Flow was charged its dearer printed Flow

- **Text:** "When I conquer, give a spell in your trash [Flow] equal to its cost this turn."
- **Situation:** the spell is Lightning Rush ([1], printed Flow [2][A]): it now has two Flow costs.
- **Expected:** the player's choice, so [1]. **Engine:** used the printed [2][A] whenever it was affordable.
- **Fix:** `3856fd4`: a spell playable from the trash in several ways is played the cheapest way.
- **Test:** `tests/cards/audit/kennen-flow.test.ts` (2 tests).
- **How often:** the bot never played the line in 3,000 games. It is a line a trained net can find (the same card
  again for [1] after each Kennen conquer).

### B4. Hold 'Em: the [2] less was lost

- **Text:** costs [2] less "if you've played a unit or gear to a battlefield this turn".
- **Engine:** its tracker only saw plays made while Hold 'Em was in hand or trash, and otherwise needed the played
  card still at the battlefield. Drawn after the unit had moved away or died, it cost the full [3].
- **Fix:** `f03de12`. **Test:** `tests/cards/audit/hold-em.test.ts`. Not seen in 3,000 bot games.

### B3. Frigid Jewel fired on the third draw

- **Text:** "When you draw your second card each turn, give a friendly unit +2 [S] this turn."
- **Engine:** kept its own list of draws, which missed "reveal ... and draw it" draws (Trifarian Captain, Ornn, Rift
  Herald, Lightning Rush) made before the Jewel was on the board. A Jewel played after such a draw fired one draw late.
- **Fix:** `52017cc`: it reads the engine's count of cards drawn this turn.
- **Test:** `tests/cards/audit/frigid-jewel.test.ts` (2 tests).
- **How often:** never with today's lists: the two lists with Frigid Jewel (Lillia, Orianna) have no card that draws
  that way. It becomes reachable when a list pairs them.

## Left as it is

None of these is a wrong outcome in the 20 lists. (N1, Bellows Breath, is fixed as B14.)

- **N2. Call to Glory with a buff spent** ("ignore this spell's cost") also waives the Deflect of an enemy target.
  By the reading used for "ignoring its cost" elsewhere, Deflect would still be owed. It only matters when pumping
  an enemy unit, which nobody does.
- **N3. Sandswept Tomb, the other direction.** A spell whose first target is optional is not listed when only the
  Tomb's [A] less on a later target would make it payable. No spell of the one list with the Tomb (Kha'Zix) is built
  that way today.
- **N4. Seen outside the pool, not looked into:** fuzz repro `2b3f08cc25` (Atakhan listed, then "cannot pay", same
  class as B1).
- **N5. Offered though it does nothing or loses:** Blade Dancer's "pay [1] to ready me" while already ready; Bedeviling
  Stranger leaves an empty trigger on the chain when no enemy unit is at the chosen battlefield (the community FAQ
  removes it); Void Burrower offers only revealed cards that can be paid for (banishing one you can't play is legal
  and loses the card).

## Jonathon's answers (2026-12-22)

The audit asked four questions and flagged two fixes that rest on a reading of the card. His words, as given:

| | Question | Jonathon | Done as |
|---|---|---|---|
| Q1 | Lady of Clockwork: does the gear chosen earlier stop being a unit at once (when the new one is chosen), or when the ability resolves? | "at once" | B12 |
| Q2 | Abandoned Hall: is the unit that gets +1 chosen when the trigger goes on the chain, or when it resolves? | "on the chain" | B13 |
| Q3 | Bellows Breath: may the engine refuse, as an invalid answer, a set of targets whose Deflect can't be paid, instead of undoing the play? | "yes refuse it" | B14 |
| Q4 | Quick-Draw: take the fix that makes the unit a target chosen as the trigger goes on the chain? | "fix" | B11 |
| | B10 (Ruined Monastery channels with an empty hand) and B9 (Rift Herald's play can be declined): are the readings right? | "fine" | kept |

They are recorded with the tests and commits in `docs/rulings.md`. The tests that pinned the old behaviour
(`questions.test.ts`) are replaced by the tests of B11 to B14.

## What changes for self-play

No encoder feature changed, so the schema hash is the same and checkpoints still load. The engine's behaviour changes
only where a fix applies:

| Fix | Change the net will see |
|---|---|
| B11 | Quick-Draw's unit is chosen earlier and as a target (a `chooseTargets` decision as the gear is played); Irelia, Fervent gets her +1 |
| B13 | Abandoned Hall asks for its unit before the trigger is on the chain; declining leaves nothing to respond to |
| B6 | Patched Porobot costs [1] less at Ornn's Forge and uses the discount up; Ornn and Aspiring Engineer can take it |
| B12 | Lady of Clockwork's earlier gear is a plain gear as soon as the new one is chosen |
| B9 | Rift Herald's Deathknell has a "play nothing" answer |
| B2 | plays and abilities that could not be completed are no longer listed; fewer back-outs |
| B5, B7 | Rockfall Path is no longer a choice for unit tokens and for Thrill of the Hunt |
| B10 | Ruined Monastery offers its channel with an empty hand (Rek'Sai and Mordekaiser lists, and their opponents) |
| B1 | Baron Nashor is payable with 9 runes at Hunters' Circle |
| B14 | in a choice of several targets, a set that can't be paid for is not offered (that decision's check is `payable`) |
| B8 | a spell Kennen gave Flow to costs its own cost (Lightning Rush [1], was [2][A]) |
| B4 | Hold 'Em costs [2] less in more turns |
| B3 | nothing with today's lists |

Engine speed: inside the spread of the measurement. Base and branch were run side by side on the golden games and
compared on the games whose course did not change. The final branch took 1.3% more on 554 fuzz games. Earlier runs,
on the first ten fixes, gave 0.2% less and 1.8% more on 579 fuzz games and 1.9% more on 61 self-play games, and a
control pair of two equivalent engines differed by 1.2% and 0.6%. So the cost is between 0 and 2%.

## Verification

On the tip of `audit/engine-cards-2026-12`, with all 14 fixes:

- `npx tsc -p .`: only the three known `sharp` errors.
- Engine suites (`npm run test:engine`): 9,297 tests, 9,296 pass, 0 fail, 1 todo (RJ#906).
- AI, fuzz and smoke suites (`tests/ai`, `tests/fuzz`, `tests/smoke`): 309 tests, 309 pass.
- Client suites (`tests/ui`): 17 of 18 pass; `art.test.ts` needs `sharp`, as before.
- Fuzzer (`tools/fuzz.ts`, random decks from the whole card pool): 985 games, 0 new repros, 1 soft signature (15
  long games). The one open repro (`2b3f08cc25`, Atakhan, N4) still fails, the rest pass.
- Hunter on the final engine, 12,000 games, 1.85 million listed actions tried: the 6,000 games that had 28 undone picks
  on d074c95 and 6,000 others. No listed action is undone at once, none is impossible to complete, no offered choice
  undoes a play, and the policy picked 0 actions that were undone.
- Golden games (`tools/perf-golden.ts`: 600 fuzz games, 64 self-play games with the search and a uniform evaluator):
  no engine failure, and the same 62 finished and 2 timed-out self-play games as on d074c95.
- Recorded test data: the exactness fixture replays all 48 games and 2,000 positions; the determiniser and search
  goldens pass.
- Not run: the Python tests (see "Not covered").

## Every card

Status: `ok`, or `fixed Bn` (changed by that fix). "Plays / game" is from the 6,000 hunter games on d074c95 (bot and
random play, both seats), so it shows which cards are played often, not what the net plays.

### Legends (20)

| Status | Card | Decks | Plays / game | Note |
|---|---|---|---|---|
| ok | Agony's Embrace `rad-153-167` | 1 | - | community rulings match |
| fixed B5 | Bashful Bloom `unl-189-219` | 1 | - | its Sprite could be sent to Rockfall Path and was lost |
| ok | Blade Dancer `sfd-195-221` | 1 | - | "pay [1] to ready me" is still offered when it is already ready (legal, does nothing) |
| ok | Curator of the Sands `ven-145-166` | 1 | - |  |
| ok | Daughter of the Void `ogn-247-298` | 1 | - |  |
| ok | Emperor of the Sands `sfd-197-221` | 1 | - |  |
| ok | Fire Below the Mountain `sfd-189-221` | 1 | - | community rulings match |
| ok | Gloomist `unl-193-219` | 1 | - |  |
| ok | Grand Duelist `sfd-205-221` | 1 | - |  |
| fixed B2 | Heart of the Tempest `ven-155-166` | 1 | - | its ability was listed while the only target it could choose (an enemy unit with Deflect) could not be paid for |
| fixed B5 | Herald of the Arcane `ogn-265-298` | 1 | - | its Recruit could be sent to Rockfall Path and was lost |
| ok | Iron Revenant `rad-143-167` | 1 | - | community rulings match |
| fixed B12 | Lady of Clockwork `rad-145-167` | 1 | - | the earlier gear stayed a unit until the new choice resolved (Jonathon: "at once"); community rulings 1-5 and 7 match |
| ok | Pridestalker `unl-183-219` | 1 | - | community ruling matches: mandatory, a Deflect cost can be declined and removes it |
| ok | Prodigal Explorer `sfd-199-221` | 1 | - |  |
| ok | Rogue Assassin `ven-139-166` | 1 | - |  |
| ok | The Boss `ogn-269-298` | 1 | - |  |
| ok | Void Burrower `sfd-187-221` | 1 | - | only a revealed card that can be paid for is offered to banish (banishing one you cannot play is legal but loses the card) |
| fixed B2 | Voidreaver `unl-201-219` | 1 | - | same as Heart of the Tempest ("Spend 1 XP, [T]: Buff a unit") |
| ok | Wuju Bladesman, Starter `ogs-019-024` | 1 | - |  |

### Battlefields (32)

| Status | Card | Decks | Plays / game | Note |
|---|---|---|---|---|
| fixed B13 | Abandoned Hall `unl-205-219` | 3 | - | the unit was chosen on resolution (Jonathon: "on the chain"); community rulings 1 and 3 match |
| ok | Bandle Scouts' Academy `rad-157-167` | 2 | - |  |
| ok | Bandle Tree `ogn-278-298` | 1 | - |  |
| ok | Forbidding Waste `unl-210-219` | 2 | - |  |
| ok | Frozen Fortress `unl-212-219` | 2 | - |  |
| ok | Grove of the God-Willow `ogn-280-298` | 1 | - |  |
| ok | Hall of Legends `sfd-210-221` | 1 | - |  |
| fixed B1 | Hunters' Circle `rad-163-167` | 4 | - | Baron Nashor played here was listed at [9] and charged [10] |
| ok | Minefield `sfd-212-221` | 2 | - |  |
| ok | Monastery of Hirana `ogn-282-298` | 3 | - |  |
| fixed B6 | Ornn's Forge `sfd-213-221` | 2 | - | Patched Porobot (a Gear Unit) did not get the [1] less and did not use the discount up |
| ok | Packed Amphitheater `rad-164-167` | 1 | - |  |
| ok | Power Nexus `sfd-214-221` | 1 | - |  |
| ok | Ripper's Bay `unl-214-219` | 1 | - |  |
| fixed B5, B7 | Rockfall Path `sfd-216-221` | 2 | - | was offered as the place for played unit tokens and for Thrill of the Hunt, where the unit is then not played |
| fixed B10 | Ruined Monastery `rad-166-167` | 2 | - | with an empty hand the conqueror was not offered the channel |
| fixed B2 | Sandswept Tomb `ven-164-166` | 1 | - | Switcheroo: a pair of units was offered that could not be paid for; one gap left, see N3 |
| ok | Seat of Power `sfd-217-221` | 3 | - |  |
| ok | Sigil of the Storm `ogn-287-298` | 2 | - | errata text ("you must recycle", not a choice of a target) |
| ok | Startipped Peak `ogn-288-298` | 1 | - |  |
| ok | Sunken Temple `sfd-218-221` | 3 | - | community ruling matches (a unit Mighty only through Assault counts) |
| ok | Targon's Peak `ogn-289-298` | 3 | - | errata text ("up to 2 runes") |
| ok | The Academy `unl-216-219` | 1 | - | Time Warp is not in the same deck (Repeat on it gives one extra turn only) |
| ok | The Candlelit Sanctum `ogn-291-298` | 2 | - |  |
| ok | Threshold of the Gray `ven-166-166` | 1 | - |  |
| ok | Treasure Hoard `sfd-220-221` | 1 | - |  |
| ok | Trifarian War Camp `ogn-294-298` | 2 | - |  |
| ok | Valley of Idols `unl-218-219` | 2 | - |  |
| ok | Veiled Temple `sfd-221-221` | 2 | - |  |
| ok | Vilemaw's Lair `ogn-295-298` | 2 | - |  |
| ok | Void Gate `ogn-296-298` | 2 | - | errata text |
| ok | Zaun Warrens `ogn-298-298` | 2 | - |  |

### Units (94)

| Status | Card | Decks | Plays / game | Note |
|---|---|---|---|---|
| ok | Akali, Deadly Weapon `ven-021-166` | 1 | 0.07 |  |
| ok | Ambessa, The Wolf `ven-084-166` | 1 | 0.02 |  |
| fixed B6 | Aspiring Engineer `sfd-061-221` | 1 | 0.05 | could not return Patched Porobot from the trash |
| ok | Astral Heron `ven-044-166` | 1 | 0.04 | community rulings match; errata text |
| ok | Azir, Sovereign `sfd-177-221` | 1 | 0.07 | community rulings match |
| fixed B1 | Baron Nashor `unl-147-219` | 1 | 0.00 | at Hunters' Circle: listed at [9], charged [10], rolled back with exactly 9 runes; community rulings match otherwise |
| ok | Bedeviling Stranger `rad-107-167` | 3 | 0.25 | cosmetic: with no enemy unit at the chosen battlefield an empty trigger stays on the chain (community: removed) |
| ok | Bewitching Spirit `unl-121-219` | 1 | 0.09 |  |
| ok | Bilgewater Tracker `rad-003-167` | 3 | 0.14 |  |
| ok | Blitzcrank, Impassive `ogn-067-298` | 1 | 0.06 |  |
| ok | Carrion Dredger `unl-153-219` | 2 | 0.13 |  |
| ok | Cemetery Attendant `ogn-165-298` | 1 | 0.02 |  |
| ok | Clockwork Keeper `ogn-044-298` | 1 | 0.10 | errata text |
| ok | Elnuk Herd `rad-081-167` | 2 | 0.08 | errata text ("a friendly unit": it can choose itself); community ruling matches |
| ok | Ember Monk `ogn-167-298` | 2 | 0.09 |  |
| ok | Evelynn, Entrancing `unl-141-219` | 4 | 0.25 |  |
| ok | Ezreal, Prodigy `sfd-149-221` | 2 | 0.15 | community rulings match |
| ok | Faithful Manufactor `ogn-211-298` | 1 | 0.05 |  |
| ok | Ferrous Forerunner `sfd-021-221` | 4 | 0.11 |  |
| ok | Fiora, Victorious `ogn-232-298` | 2 | 0.12 |  |
| ok | Fiora, Worthy `sfd-180-221` | 1 | 0.02 |  |
| ok | First Mate `ogn-132-298` | 4 | 0.20 |  |
| ok | Fizz, Trickster `sfd-140-221` | 3 | 0.20 | errata text ("Then recycle it"); probe |
| ok | Gem Jammer `sfd-007-221` | 2 | 0.12 |  |
| ok | Grim Apothecary `unl-021-219` | 2 | 0.07 |  |
| ok | Gutter Guardian `rad-103-167` | 1 | 0.07 |  |
| ok | Harnessed Dragon `ogn-234-298` | 1 | 0.02 |  |
| ok | Hunting Dog `rad-119-167` | 1 | 0.02 |  |
| ok | Inferna `unl-002-219` | 2 | 0.09 |  |
| fixed B11 | Irelia, Fervent `sfd-057-221` | 4 | 0.24 | a Quick-Draw attach did not count as choosing her; community rulings match otherwise |
| ok | Irresistible Faefolk `unl-112-219` | 3 | 0.22 | community rulings match |
| ok | Janna, Savior `sfd-053-221` | 1 | 0.03 | errata text ("up to one enemy unit"); probe |
| ok | Jayce, Man of Progress `sfd-084-221` | 1 | 0.05 |  |
| ok | Jhin, Murderous Artist `unl-022-219` | 1 | 0.07 |  |
| ok | K'Sante, Courageous `rad-086-167` | 1 | 0.04 |  |
| ok | Kai'Sa, Survivor `ogn-039-298` | 4 | 0.23 |  |
| ok | Kayle, Justified `ven-134-166` | 1 | 0.04 |  |
| ok | Kennen, Keeper of Balance `ven-135-166` | 1 | 0.02 |  |
| fixed B8 | Kennen, Storm of Shuriken `ven-113-166` | 1 | 0.10 | a spell with its own dearer Flow was charged the printed Flow, not "its cost"; community rulings match otherwise |
| ok | Kha'Zix, Mutating Horror `unl-143-219` | 1 | 0.09 | community rulings match (the "if" is checked once, when he attacks or defends) |
| ok | Kinkou Initiate `unl-097-219` | 2 | 0.10 |  |
| ok | Lecturing Yordle `ogn-087-298` | 1 | 0.04 |  |
| ok | Lillia, Fae Fawn `unl-082-219` | 1 | 0.08 |  |
| ok | Lonely Poro `sfd-036-221` | 3 | 0.32 |  |
| ok | Master Yi, Tempered `unl-113-219` | 1 | 0.07 |  |
| ok | Mister Root `unl-127-219` | 1 | 0.03 |  |
| ok | Momentary Companion `rad-095-167` | 1 | 0.02 |  |
| ok | Mordekaiser, Dominating `rad-137-167` | 1 | 0.01 | community rulings match (discard paid as the trigger goes on the chain; not usable with an empty hand) |
| ok | Mordekaiser, Twice Slain `rad-020-167` | 1 | 0.04 | community rulings 1-4 match (probe: he can kill a unit that is dying in the same cleanup) |
| ok | Nasus, Ascended `ven-046-166` | 1 | 0.08 |  |
| ok | Nidalee, Cat Form `unl-114-219` | 2 | 0.09 |  |
| ok | Noxus Hopeful `ogn-012-298` | 3 | 0.20 |  |
| ok | Orianna, Exquisite `rad-042-167` | 2 | 0.11 |  |
| fixed B6 | Ornn, Blacksmith `sfd-058-221` | 1 | 0.08 | could not reveal and draw Patched Porobot |
| fixed B6 | Patched Porobot `ven-058-166` | 1 | 0.10 | is a gear (CR 178.3) for Ornn's Forge, Ornn and Aspiring Engineer |
| ok | Pit Crew `ogn-091-298` | 1 | 0.09 |  |
| ok | Pit Rookie `ogn-136-298` | 4 | 0.28 |  |
| ok | Plundering Poro `sfd-069-221` | 1 | 0.10 |  |
| ok | Poppy, Paragon `unl-116-219` | 1 | 0.02 |  |
| ok | Pyke, Dockside Butcher `unl-028-219` | 1 | 0.03 |  |
| ok | Pyke, Returned `unl-145-219` | 2 | 0.14 |  |
| ok | Ravenbloom Student `ogn-103-298` | 2 | 0.22 |  |
| ok | Reckless Innovator `rad-105-167` | 1 | 0.04 |  |
| ok | Rek'Sai, Breacher `sfd-029-221` | 2 | 0.10 |  |
| ok | Rengar, Pouncing `sfd-025-221` | 1 | 0.05 |  |
| ok | Rengar, Trophy Hunter `unl-120-219` | 6 | 0.32 | errata text (Ambush to a battlefield with enemy units) |
| ok | Rengar, Unseen `unl-024-219` | 1 | 0.06 |  |
| fixed B9 | Rift Herald `unl-179-219` | 1 | 0.03 | its Deathknell forced the play of a unit from hand; community ruling 2 (Ambush does not change "to your base") matches |
| ok | Ruin Runner `sfd-105-221` | 3 | 0.04 |  |
| ok | Safety Inspector `unl-164-219` | 1 | 0.02 |  |
| ok | Scuttle Crab `unl-053-219` | 6 | 0.53 |  |
| ok | Sea Monkey `sfd-098-221` | 1 | 0.08 |  |
| ok | Sett, Kingpin `ogn-240-298` | 1 | 0.07 |  |
| ok | Shen, Kinkou `ogn-241-298` | 1 | 0.04 |  |
| ok | Shimmering Swimmer `rad-014-167` | 1 | 0.06 |  |
| ok | Skystrike Squadron `rad-075-167` | 1 | 0.04 |  |
| ok | Spectral Matron `ogn-226-298` | 1 | 0.04 |  |
| ok | Stalwart Goatherd `rad-083-167` | 1 | 0.01 |  |
| ok | Steel Paws `ven-043-166` | 1 | 0.14 |  |
| ok | Tail-Cloaked Matriarch `ven-104-166` | 1 | 0.06 |  |
| ok | Teemo, Scout `ogn-197-298` | 1 | 0.03 |  |
| ok | The Empyrean `rad-060-167` | 2 | 0.08 | community ruling matches (no Show Off, no draw; Power cost 0 still draws 2) |
| ok | Thousand-Tailed Watcher `ogn-116-298` | 5 | 0.19 |  |
| ok | Tideturner `ogn-199-298` | 3 | 0.16 | errata text ("a unit you control at another location") |
| ok | Tornado Warrior `ven-099-166` | 1 | 0.08 |  |
| ok | Traveling Merchant `ogn-185-298` | 2 | 0.13 |  |
| ok | Trifarian Captain `rad-129-167` | 4 | 0.26 |  |
| ok | Undertitan `sfd-175-221` | 1 | 0.03 |  |
| ok | Vanguard Captain `ogn-218-298` | 1 | 0.04 |  |
| ok | Vex, Apathetic `unl-150-219` | 6 | 0.38 | community rulings match |
| ok | Vi, Peacekeeper `unl-176-219` | 2 | 0.10 |  |
| ok | Viktor, Leader `ogn-246-298` | 1 | 0.08 |  |
| ok | Vilemaw `unl-060-219` | 1 | 0.01 |  |
| ok | Zed, Without a Sound `ven-112-166` | 1 | 0.02 |  |

### Spells (64)

| Status | Card | Decks | Plays / game | Note |
|---|---|---|---|---|
| ok | Alpha Strike `unl-192-219` | 1 | 0.01 | community rulings match |
| ok | An Offer You Can't Refuse `rad-101-167` | 1 | 0.03 |  |
| fixed B5 | Arise! `sfd-198-221` | 1 | 0.07 | same; errata text ("up to two") |
| ok | Back Off `unl-042-219` | 4 | 0.29 |  |
| ok | Battle Preparations `rad-032-167` | 4 | 0.37 |  |
| fixed B14 | Bellows Breath `sfd-080-221` | 5 | 0.70 | two enemy Deflect units picked together with Power for one undid the play; that set is now refused (Jonathon: "yes refuse it") |
| ok | Block `ogn-057-298` | 1 | 0.05 |  |
| ok | Blood Money `sfd-162-221` | 1 | 0.06 |  |
| ok | Call to Glory `ogn-207-298` | 2 | 0.21 | N2: spending a buff also waives the Deflect of an enemy target (nobody pumps an enemy unit) |
| ok | Charm `ogn-043-298` | 6 | 0.64 |  |
| ok | Consult the Past `ogn-083-298` | 2 | 0.33 |  |
| ok | Cull the Weak `ogn-209-298` | 2 | 0.23 |  |
| ok | Deadly Flourish `unl-073-219` | 2 | 0.10 |  |
| ok | Deathgrip `sfd-163-221` | 1 | 0.06 | errata text; CR 359.3.e.14.b (no Might if the kill is replaced, still draws) |
| fixed B2 | Defiant Dance `sfd-196-221` | 1 | 0.18 | listed when its second unit could only be a Deflect unit that could not be paid for |
| ok | Defy `ogn-045-298` | 9 | 0.51 |  |
| ok | Discipline `ogn-058-298` | 8 | 1.22 |  |
| ok | En Garde `ogn-046-298` | 2 | 0.13 |  |
| fixed B2 | Falling Star `ogn-029-298` | 4 | 0.39 | listed with power for one Deflect when both "Deal 3" had to choose the Deflect unit |
| ok | Find Your Center `ogn-047-298` | 2 | 0.32 |  |
| ok | Flash `ogs-011-024` | 1 | 0.05 | community rulings match |
| ok | Grim Resolve `unl-095-219` | 1 | 0.08 |  |
| fixed B5 | Guards! `sfd-154-221` | 1 | 0.14 | its Sand Soldier could be sent to Rockfall Path and was lost; errata text |
| ok | Gust `ogn-169-298` | 4 | 0.36 | community rulings match |
| ok | Hard Bargain `sfd-136-221` | 2 | 0.02 |  |
| ok | Hextech Ray `ogn-009-298` | 1 | 0.16 |  |
| ok | Hidden Blade `ogn-213-298` | 3 | 0.38 | community rulings match; CR 359.3.e.14: no draw if the target is gone, draw if the kill is replaced |
| fixed B4 | Hold 'Em `rad-070-167` | 1 | 0.09 | the [2] less was lost once the unit played to a battlefield had moved or died |
| ok | Hunker Down `rad-034-167` | 2 | 0.29 |  |
| ok | Imperial Decree `ogn-221-298` | 2 | 0.12 |  |
| ok | Life from Stone `rad-029-167` | 2 | 0.24 | community ruling matches (exhausting as a cost is not choosing) |
| fixed B8 | Lightning Rush `ven-156-166` | 1 | 0.30 | from the trash with Kennen it cost its printed Flow [2][A] instead of [1] |
| ok | Not So Fast `sfd-045-221` | 5 | 0.03 |  |
| ok | Onslaught `ven-081-166` | 1 | 0.03 |  |
| ok | Punch First `sfd-097-221` | 6 | 0.73 |  |
| fixed B2 | Rampage `ven-083-166` | 6 | 0.15 | same: the enemy unit is the second target |
| ok | Realm of Death `rad-144-167` | 1 | 0.05 |  |
| ok | Rebuke `ogn-172-298` | 1 | 0.04 |  |
| ok | Repulse `unl-106-219` | 1 | 0.01 |  |
| ok | Retreat `ogn-104-298` | 1 | 0.19 |  |
| ok | Ride the Wind `ogn-173-298` | 2 | 0.11 |  |
| ok | Riposte `sfd-206-221` | 1 | 0.02 |  |
| ok | Sabotage `ogn-156-298` | 2 | 0.14 |  |
| ok | Sacrifice `unl-173-219` | 1 | 0.04 | community rulings match (cost not refunded; Deathknell first) |
| ok | Salvage `ogn-224-298` | 1 | 0.06 | errata text ("up to one gear") |
| ok | Shadow's Call `unl-165-219` | 1 | 0.04 |  |
| ok | Showstopper, Sett `ogn-270-298` | 1 | 0.10 |  |
| ok | Shuriken Flip `ven-140-166` | 1 | 0.18 |  |
| ok | Singularity `ogn-105-298` | 3 | 0.04 |  |
| ok | Sky Splitter `ogn-014-298` | 1 | 0.08 |  |
| ok | Smoke Screen `ogn-093-298` | 1 | 0.09 |  |
| ok | Smoke and Mirrors `unl-083-219` | 1 | 0.14 |  |
| fixed B5 | Sprite Burst `unl-069-219` | 1 | 0.05 | same (Sprite tokens) |
| fixed B2 | Star-Crossed `unl-128-219` | 4 | 0.17 | same: the enemy unit is the second target; community rulings match otherwise |
| ok | Stupefy `ogn-095-298` | 5 | 0.88 |  |
| fixed B2, B14 | Switcheroo `sfd-145-221` | 4 | 0.29 | at Sandswept Tomb a pair was offered that could not be paid for; a pair of two Deflect units is refused when only one can be paid; community rulings 1-4 match (the swap is a +/- of the difference, as the engine does) |
| ok | Temporal Breach `ven-066-166` | 3 | 0.41 | community rulings 1-11 match (incl. Rockfall Path: the unit stays banished) |
| fixed B7 | Thrill of the Hunt `unl-184-219` | 1 | 0.09 | Rockfall Path was offered as the battlefield; the unit then stayed banished; community ruling (no second conquer) matches |
| ok | Time Warp `ogn-122-298` | 3 | 0.03 | community ruling matches |
| ok | Twilight Shroud `ven-031-166` | 4 | 0.44 |  |
| ok | Unchecked Power `ogn-123-298` | 1 | 0.04 |  |
| fixed B2 | Void Assault `unl-202-219` | 1 | 0.07 | listed when the only enemy unit (its second target) had Deflect that could not be paid for |
| ok | Void Seeker `ogn-024-298` | 1 | 0.03 |  |
| ok | Wages of Pain `sfd-070-221` | 2 | 0.25 |  |

### Gear (30)

| Status | Card | Decks | Plays / game | Note |
|---|---|---|---|---|
| ok | B.F. Sword `sfd-161-221` | 1 | 0.05 |  |
| ok | Boots of Swiftness `sfd-133-221` | 4 | 0.10 |  |
| ok | Brutalizer `sfd-042-221` | 3 | 0.23 |  |
| fixed B11 | Cloth Armor `sfd-064-221` | 2 | 0.10 | same |
| ok | Concert Poster `rad-116-167` | 1 | 0.07 |  |
| ok | Doran's Shield `sfd-033-221` | 1 | 0.09 |  |
| ok | Edge of Night `sfd-139-221` | 5 | 0.19 | errata text ("a unit you control here") |
| ok | Energy Conduit `ogn-098-298` | 1 | 0.02 |  |
| ok | Eye of the Herald `sfd-153-221` | 1 | 0.08 |  |
| fixed B3 | Frigid Jewel `unl-074-219` | 2 | 0.15 | "your second card each turn" fired on the third draw when the Jewel arrived after the first two |
| ok | Guardian Angel `sfd-051-221` | 3 | 0.16 |  |
| ok | Hand Hammer `ven-027-166` | 1 | 0.05 |  |
| ok | Invigorating Bloom `rad-035-167` | 1 | 0.02 |  |
| fixed B11 | Long Sword `sfd-022-221` | 3 | 0.13 | Quick-Draw: the unit was picked on resolution; it is a target chosen as the trigger goes on the chain (Jonathon: "fix") |
| ok | Mask of Foresight `ogn-060-298` | 1 | 0.03 |  |
| ok | Pack of Wonders `ogn-181-298` | 1 | 0.07 | errata text ("facedown card") |
| ok | Pillaged Armory `rad-073-167` | 2 | 0.17 |  |
| ok | Poro Snax `sfd-046-221` | 1 | 0.10 |  |
| ok | Portable Portal `rad-087-167` | 1 | 0.02 |  |
| ok | Seal of Discord `ogn-204-298` | 1 | 0.09 |  |
| ok | Seal of Focus `ogn-081-298` | 1 | 0.12 |  |
| ok | Shepherd's Heirloom `unl-158-219` | 1 | 0.07 |  |
| ok | Soul Sword `unl-039-219` | 1 | 0.09 |  |
| ok | Sprite Fountain `unl-078-219` | 4 | 0.22 |  |
| fixed B11 | Sterak's Gage `sfd-056-221` | 3 | 0.10 | same |
| ok | The Ball `rad-146-167` | 1 | 0.06 | community rulings match ("here" is read on resolution; an opponent's move does not trigger it) |
| ok | The Good Stuff `rad-106-167` | 5 | 0.16 |  |
| ok | The List `unl-138-219` | 1 | 0.07 |  |
| ok | Treasure Trove `ogn-186-298` | 1 | 0.02 |  |
| fixed B5 | Vanguard Armory `sfd-168-221` | 1 | 0.01 | its Recruits could be sent to Rockfall Path and were lost |

### Runes (6)

| Status | Card | Decks | Plays / game | Note |
|---|---|---|---|---|
| ok | Body Rune `rad-r04` | 6 | - | built in (exhaust for [1], recycle for its Power) |
| ok | Calm Rune `rad-r02` | 9 | - | built in (exhaust for [1], recycle for its Power) |
| ok | Chaos Rune `rad-r05` | 6 | - | built in (exhaust for [1], recycle for its Power) |
| ok | Fury Rune `rad-r01` | 5 | - | built in (exhaust for [1], recycle for its Power) |
| ok | Mind Rune `rad-r03` | 7 | - | built in (exhaust for [1], recycle for its Power) |
| ok | Order Rune `rad-r06` | 7 | - | built in (exhaust for [1], recycle for its Power) |


## Not covered

- **The net's own games.** The GPU was off limits, so frequencies come from bot and random play. Lines only a
  trained net finds were not exercised beyond what the hunter reached.
- **Cards outside the 20 lists**, and the pool cards' interactions with them.
- **When a choice is made** (on the chain or on resolution) was checked card by card only where a ruling exists: B11,
  B12 and B13 came from that. A sweep of the resolution-time choices in the pool cards' scripts found no other that
  should be a target; the keyword abilities built into the engine were not swept beyond Quick-Draw.
- **The Core Rules text past rule 358** could only be read for the rules that changed in 1.5; the rest of this audit
  leans on the repo's own rule notes for those.
- **The browser client.** Its tests pass (`tests/ui`, except `art.test.ts`, which needs `sharp`); no game was played
  by hand.
- **The Python tests** were not run: no Python or schema file changed, and this audit was not to go near the
  inference ports.
- **2v2.**

## Running the tools again

```bash
# enumeration against payment, 12 processes, then the table
for k in $(seq 0 11); do nice -n 19 node --import tsx tools/audit-rollbacks.ts --games 6000 --seed 1000 --part $k/12 --out /tmp/hunt & done; wait
node --import tsx tools/audit-rollbacks.ts --merge /tmp/hunt
# did a change alter the course of games? run on both versions, compare the hashes by game
node --import tsx tools/audit-rollbacks.ts --games 3000 --seed 700000 --sample 0 --trace /tmp/trace.jsonl --out /tmp/t
# given games only (a game is fixed by its seed)
node --import tsx tools/audit-rollbacks.ts --seeds 6196,1674 --out /tmp/one
# what every ability did
node --import tsx tools/audit-effects.ts --games 8000 --out /tmp/fx
```
