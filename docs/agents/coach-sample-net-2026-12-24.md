# Game review: net:16 (home-rek-sai) (Void Burrower) vs net (pool-fiora) (Grand Duelist)

Result: you lost, 5-8 on turn 15. Reviewed from net:16 (home-rek-sai)'s side by the trained net (epyc-3 step 307161, 96 simulations per decision, on cpu), 61 decisions analysed (61 s).

How to read the numbers:

- A win chance is the net's search value from your seat: your chance to win if both players play on the way this net plays. It uses only what you could see; the opponent's hand and both decks' order are resampled inside the search.
- Checked against results: on 2140 self-play games the net had not trained on, the 96-simulation search value was within 6.4 points of the actual win rate in every 10% band, so it is shown uncorrected.
- "Before" is the search's value of the position: an average over the moves the net's policy considers, so a good move usually scores a little above it and "after" can be higher than "before".
- Cost = the win chance after the net's move minus the win chance after yours, both from the same amount of search. The net's choice also follows its policy, so an option listed below it can show a slightly higher number (cost 0 for you then).
- Search noise: searching the same decision again with other random numbers changed a cost by 0.3 points in the median and 4.0 at the 90th percentile, and a win chance by 0.8 / 2.6 (40 decisions at 96 simulations, epyc-2 step 19250). Costs below 4.0 points are marked "within search noise".
- "Policy before search" is the weight the net's policy head puts on a move from one look at the position, before any simulation (all options sum to 100%). The win chances come from the search; a move the policy rates low and the search rates high is one the net itself only finds by looking ahead.
- The opponent's cards in a "net's line" are guesses (sampled from their decklist), and so is any card you draw in it. The net says how good a move is, not why: the labels only describe what a move does.
- Caution: the win% calibration was fitted on epyc-3 step 258000 (2026-12-21); the net used here is epyc-3 step 307161. Refit with tools/calibrate-nn.py for exact numbers.

## Overview

- Moves that were the net's choice: 47/61; in its top three: 58/61
- Moves costing under 0.5%: 49/61
- Average estimated cost per decision: 0.5%
- Decisions costing more than 5%: 3; more than 10%: 0

Win chance at the start of your turns: T2 44%, T4 49%, T6 32%, T8 22%, T10 24%, T12 42%, T14 1%

## Biggest mistakes

### 1. Turn 0, mulligan: "Mulligan: choose up to 2 cards to replace" (cost 6.8%)

Situation:
```
Turn 0 (opponent's turn), phase setup, deciding: mulligan - "Mulligan: choose up to 2 cards to replace".
Points: you 0, opponent 0. Runes in play: you 0 (0 ready), opponent 0.
Your hand: Trifarian Captain, Falling Star, Noxus Hopeful, Grim Apothecary. Opponent hand: 4 cards. Decks: you 35, opponent 35.
Base units: you none; opponent none.
Battlefield 1 (Valley of Idols): uncontrolled. You: none. Opponent: none.
Battlefield 2 (The Candlelit Sanctum): uncontrolled. You: none. Opponent: none.
```
- Win chance before your move: 30%
- You played: **Mulligan (set aside): Falling Star and Noxus Hopeful** (win chance after: 29%; ranked 8 of 11 by the net)
- Net preferred: **Mulligan (set aside): Trifarian Captain and Grim Apothecary** (35%)
- Policy before search: 1% on your move, 34% on the net's (11 options)
- Net's ranking (win chance after the move, simulations behind it):
  - 1. 35% Mulligan (set aside): Trifarian Captain and Grim Apothecary (26 sims, net's choice)
  - 2. 30% Mulligan (set aside): Trifarian Captain and Falling Star (26 sims)
  - 3. 30% Mulligan (set aside): none (14 sims)
  - 4. 29% Mulligan (set aside): Noxus Hopeful (6 sims)
  - 5. 29% Mulligan (set aside): Trifarian Captain and Noxus Hopeful (6 sims)
  - 6. 28% Mulligan (set aside): Trifarian Captain (6 sims)
  - 8. 29% Mulligan (set aside): Falling Star and Noxus Hopeful (26 sims, played)
  - 4 more options ranked lower
- Net's line after its move (one sampled world, 12 simulations per move):
  - T0 you: Mulligan (set aside): Trifarian Captain and Grim Apothecary
  - T1 opp: Play Pit Rookie to base (sampled)
  - T1 opp: End turn (sampled)
- Opponent's 4-card hand (from their decklist): removal 53%, combatTrick 57%, reaction 34%, counter 19%, draw 40%. Most likely cards: Sea Monkey 32%, Shepherd's Heirloom 32%, Rift Herald 29%, Punch First 28%, Pillaged Armory 27%.

### 2. Turn 8, mainAction: "Your turn: play cards, move units, or end your turn" (cost 5.4%)

Situation:
```
Turn 8 (your turn), phase action, deciding: mainAction - "Your turn: play cards, move units, or end your turn".
Points: you 3, opponent 1. Runes in play: you 7 (2 ready), opponent 7.
Your hand: Trifarian Captain, Bilgewater Tracker. Opponent hand: 4 cards. Decks: you 30, opponent 31.
Base units: you Carrion Dredger 1 (exhausted); opponent Skystrike Squadron 4 (exhausted).
Battlefield 1 (Valley of Idols): uncontrolled. You: none. Opponent: none.
Battlefield 2 (The Candlelit Sanctum): you control. You: Inferna 1 (exhausted). Opponent: none.
```
- Win chance before your move: 28%
- You played: **Activate Long Sword: Equip** (win chance after: 23%; ranked 2 of 4 by the net)
- Net preferred: **Play Trifarian Captain to base** (29%)
- Policy before search: 15% on your move, 80% on the net's (4 options)
- Net's ranking (win chance after the move, simulations behind it):
  - 1. 29% Play Trifarian Captain to base (36 sims, net's choice)
  - 2. 23% Activate Long Sword: Equip (36 sims, played)
  - 3. 23% End turn (12 sims)
  - 4. 17% Play Trifarian Captain to Battlefield 2 (The Candlelit Sanctum) (12 sims)
- Net's line after its move (one sampled world, 12 simulations per move):
  - T8 you: Play Trifarian Captain to base
  - T8 you: Choose cards: Rengar
  - T8 you: End turn
  - T9 opp: Play Rift Herald to base (sampled)
  - T9 opp: Move Skystrike Squadron to Battlefield 2 (The Candlelit Sanctum) (sampled)
  - T9 opp: Choose cards: Skystrike Squadron (sampled)
  - T9 opp: End turn (sampled)
- Opponent's 4-card hand (from their decklist): removal 55%, combatTrick 66%, reaction 45%, counter 19%, draw 30%. Most likely cards: Shepherd's Heirloom 34%, Punch First 31%, Call to Glory 30%, Pillaged Armory 30%, Sea Monkey 28%.

### 3. Turn 6, mainAction: "Your turn: play cards, move units, or end your turn" (cost 5.2%)

Situation:
```
Turn 6 (your turn), phase action, deciding: mainAction - "Your turn: play cards, move units, or end your turn".
Points: you 1, opponent 0. Runes in play: you 6 (6 ready), opponent 6.
Your hand: Trifarian Captain, Grim Apothecary, Noxus Hopeful, Inferna, Long Sword. Opponent hand: 5 cards. Decks: you 32, opponent 32.
Base units: you Faithful Manufactor 2; opponent Kinkou Initiate 3 (exhausted).
Battlefield 1 (Valley of Idols): uncontrolled. You: none. Opponent: none.
Battlefield 2 (The Candlelit Sanctum): uncontrolled. You: none. Opponent: none.
```
- Win chance before your move: 32%
- You played: **Play Grim Apothecary to base** (win chance after: 31%; ranked 4 of 8 by the net)
- Net preferred: **Play Trifarian Captain to base** (36%)
- Policy before search: 29% on your move, 10% on the net's; its highest was 38% on Move Faithful Manufactor to Battlefield 1 (Valley of Idols) (8 options)
- Net's ranking (win chance after the move, simulations behind it):
  - 1. 36% Play Trifarian Captain to base (28 sims, net's choice)
  - 2. 32% Move Faithful Manufactor to Battlefield 1 (Valley of Idols) (28 sims)
  - 3. 33% Play Inferna to base (12 sims)
  - 4. 31% Play Grim Apothecary to base (28 sims, played)
  - 5. 32% Play Long Sword to base (4 sims)
  - 6. 30% Play Noxus Hopeful to base (4 sims)
  - 2 more options ranked lower
- Net's line after its move (one sampled world, 12 simulations per move):
  - T6 you: Play Trifarian Captain to base
  - T6 you: Play Long Sword to base
  - T6 you: Choose cards: Faithful Manufactor (base)
  - T6 you: Choose cards: Hunting Dog
  - T6 you: Play Noxus Hopeful to base
  - T6 you: Move Faithful Manufactor to Battlefield 1 (Valley of Idols)
  - T6 you: Choose (Void Burrower: exhaust me to reveal the top 2 cards of your Main Deck?): No
  - T6 you: End turn
  - T7 opp: Play Pillaged Armory to Battlefield 1 (Valley of Idols) (sampled)
  - T7 opp: Play Skystrike Squadron to base (sampled)
  - T7 opp: Choose (Return a friendly gear to its owner's hand to reduce my cost by [2]?): Yes (sampled)
  - T7 opp: Play Pillaged Armory to Battlefield 2 (The Candlelit Sanctum) (sampled)
- Opponent's 5-card hand (from their decklist): removal 60%, combatTrick 70%, reaction 43%, counter 25%, draw 32%. Most likely cards: Shepherd's Heirloom 40%, Punch First 38%, Sea Monkey 36%, Rift Herald 33%, Pillaged Armory 32%.

### 4. Turn 10, mainAction: "Your turn: play cards, move units, or end your turn" (cost 3.3%, within search noise)

Situation:
```
Turn 10 (your turn), phase action, deciding: mainAction - "Your turn: play cards, move units, or end your turn".
Points: you 4, opponent 2. Runes in play: you 6 (3 ready), opponent 4.
Your hand: Bilgewater Tracker, Shimmering Swimmer. Opponent hand: 2 cards. Decks: you 27, opponent 30.
Base units: you Bird 1 (exhausted); opponent Vi 5 (exhausted).
Battlefield 1 (Valley of Idols): you control. You: Trifarian Captain 1 (exhausted). Opponent: none.
Battlefield 2 (The Candlelit Sanctum): opponent controls. You: none. Opponent: Skystrike Squadron 11 (exhausted).
```
- Win chance before your move: 25%
- You played: **Play Bilgewater Tracker to base** (win chance after: 23%; ranked 2 of 6 by the net)
- Net preferred: **Play Shimmering Swimmer to base** (27%)
- Policy before search: 24% on your move, 69% on the net's (6 options)
- Net's ranking (win chance after the move, simulations behind it):
  - 1. 27% Play Shimmering Swimmer to base (31 sims, net's choice)
  - 2. 23% Play Bilgewater Tracker to base (31 sims, played)
  - 3. 21% Activate Long Sword: Equip (15 sims)
  - 4. 18% Play Bilgewater Tracker to Battlefield 1 (Valley of Idols) (5 sims)
  - 5. 18% Play Shimmering Swimmer to Battlefield 1 (Valley of Idols) (5 sims)
  - 6. 12% End turn (5 sims)
- Net's line after its move (one sampled world, 12 simulations per move):
  - T10 you: Play Shimmering Swimmer to base
  - T10 you: Choose (Kill a friendly unit or gear as an additional cost?): Yes
  - T10 you: Choose cards: Trifarian Captain @Valley of Idols
  - T10 you: Target: Skystrike Squadron @The Candlelit Sanctum
  - T10 you: Choose (Shimmering Swimmer: When you play me, if you paid the additional co...): No
  - T10 you: End turn
  - T11 opp: Move Skystrike Squadron to base (sampled)
  - T11 opp: Play Shepherd's Heirloom to base (sampled)
  - T11 opp: Activate Shepherd's Heirloom: Equip (sampled)
  - T11 opp: Target: Vi (base) (sampled)
  - T11 opp: Move Vi to Battlefield 1 (Valley of Idols) (sampled)
  - T11 opp: End turn (sampled)
- Opponent's 2-card hand (from their decklist): removal 34%, combatTrick 28%, reaction 16%, counter 6%, draw 14%. Most likely cards: Sea Monkey 20%, Pillaged Armory 17%, Shepherd's Heirloom 17%, First Mate 14%, Harnessed Dragon 14%.

### 5. Turn 6, orderTriggers: "Order your triggered abilities (first chosen goes on the chain first, resolves last) (1 of 2)" (cost 2.8%, within search noise)

Situation:
```
Turn 6 (your turn), phase action, deciding: orderTriggers - "Order your triggered abilities (first chosen goes on the chain first, resolves last) (1 of 2)".
Points: you 2, opponent 0. Runes in play: you 6 (1 ready), opponent 6.
Your hand: Trifarian Captain, Inferna, Long Sword. Opponent hand: 5 cards. Decks: you 32, opponent 32.
Base units: you Grim Apothecary 3 (exhausted), Noxus Hopeful 4 (exhausted); opponent Kinkou Initiate 3 (exhausted).
Battlefield 1 (Valley of Idols): uncontrolled. You: none. Opponent: none.
Battlefield 2 (The Candlelit Sanctum): you control. You: Faithful Manufactor 2 (exhausted). Opponent: none.
```
- Win chance before your move: 26%
- You played: **Trigger order: Void Burrower: When you conquer, you may exhaust me to reveal the top 2 ... banish one, then play it. Recycle the rest.** (win chance after: 25%; ranked 2 of 2 by the net)
- Net preferred: **Trigger order: The Candlelit Sanctum: Look at the top two cards; recycle any; reorder the rest** (28%)
- Policy before search: 51% on your move, 49% on the net's (2 options)
- Net's ranking (win chance after the move, simulations behind it):
  - 1. 28% Trigger order: The Candlelit Sanctum: Look at the top two cards; recycle any; reorder the rest (48 sims, net's choice)
  - 2. 25% Trigger order: Void Burrower: When you conquer, you may exhaust me to reveal the top 2 ... banish one, then play it. Recycle the rest. (48 sims, played)
- Net's line after its move (one sampled world, 12 simulations per move):
  - T6 you: Trigger order: The Candlelit Sanctum: Look at the top two cards; recycle any; reorder the rest
  - T6 you: Choose (Void Burrower: exhaust me to reveal the top 2 cards of your Main Deck?): Yes
  - T6 you: Choose cards: Concert Poster and Noxus Hopeful
  - T6 you: End turn
  - T7 opp: Play Shepherd's Heirloom to base (sampled)
  - T7 opp: Activate Shepherd's Heirloom: Equip (sampled)
  - T7 opp: Choose (Exhaust Grand Duelist to channel 1 rune exhausted?): Yes (sampled)
  - T7 opp: Play Sea Monkey to base (sampled)
  - T7 opp: Choose (Pay [1] as an additional cost?): Yes (sampled)
  - T7 opp: Move Kinkou Initiate to Battlefield 2 (The Candlelit Sanctum) (sampled)
- Opponent's 5-card hand (from their decklist): removal 66%, combatTrick 65%, reaction 42%, counter 26%, draw 38%. Most likely cards: Sea Monkey 46%, Shepherd's Heirloom 40%, Punch First 38%, Pillaged Armory 35%, Rift Herald 35%.

## All analysed decisions

| Turn | Decision | You played | Net preferred | Before | After | Rank | Cost |
|---|---|---|---|---|---|---|---|
| 0 | mulligan | Mulligan (set aside): Falling Star and Noxus Hopeful | Mulligan (set aside): Trifarian Captain and Grim Apothecary | 30% | 29% | 8/11 | 6.8% |
| 2 | mainAction | Play Rek'Sai (champion) to base | (same) | 44% | 45% | 1/6 |  |
| 4 | mainAction | Play Faithful Manufactor to base | (same) | 49% | 54% | 1/9 |  |
| 4 | optional | Choose (Pay [1][C] for Accelerate (Recruit token enters ready)?): No | (same) | 42% | 42% | 1/2 |  |
| 4 | mainAction | Move Rek'Sai to Battlefield 1 (Valley of Idols) | (same) | 43% | 44% | 1/7 |  |
| 4 | showdownAction | Pass (no more showdown actions) | (same) | 39% | 39% | 1/2 |  |
| 4 | optional | Choose (Void Burrower: exhaust me to reveal the top 2 cards of your Main Deck?): Yes | Choose (Void Burrower: exhaust me to reveal the top 2 cards of your Main Deck?): No | 41% | 42% | 2/2 |  |
| 4 | chainResponse | Pass | (same) | 36% | 36% | 1/2 |  |
| 4 | mainAction | Play Cull the Weak | (same) | 41% | 46% | 1/8 |  |
| 4 | chooseCards | Choose cards: Recruit (base) | (same) | 40% | 42% | 1/3 |  |
| 6 | mainAction | Play Grim Apothecary to base | Play Trifarian Captain to base | 32% | 31% | 4/8 | 5.2% |
| 6 | mainAction | Play Noxus Hopeful to base | Move Faithful Manufactor to Battlefield 1 (Valley of Idols) | 30% | 33% | 3/7 | 0.8% (noise) |
| 6 | mainAction | Move Faithful Manufactor to Battlefield 2 (The Candlelit Sanctum) | Move Faithful Manufactor to Battlefield 1 (Valley of Idols) | 33% | 31% | 3/3 | 2.2% (noise) |
| 6 | orderTriggers | Trigger order: Void Burrower: When you conquer, you may exhaust me to reveal the top 2 ... banish one, then play it. Recycle the rest. | Trigger order: The Candlelit Sanctum: Look at the top two cards; recycle any; reorder the rest | 26% | 25% | 2/2 | 2.8% (noise) |
| 6 | optional | Choose (Void Burrower: exhaust me to reveal the top 2 cards of your Main Deck?): Yes | (same) | 29% | 31% | 1/2 |  |
| 6 | chooseCards | Choose cards: Falling Star | Choose cards: Falling Star and Trifarian Captain | 26% | 30% | 3/4 | 0.7% (noise) |
| 8 | mainAction | Play Long Sword to base | Move Grim Apothecary to Battlefield 1 (Valley of Idols) | 22% | 22% | 2/11 | 1.2% (noise) |
| 8 | chooseCards | Choose cards: Grim Apothecary (base) | Choose cards: Noxus Hopeful (base) | 21% | 20% | 2/2 | 1.6% (noise) |
| 8 | mainAction | Move Grim Apothecary and Noxus Hopeful to Battlefield 2 (The Candlelit Sanctum) | Play Trifarian Captain to base | 20% | 22% | 2/10 |  |
| 8 | showdownAction | Play Inferna to Battlefield 2 (The Candlelit Sanctum) | (same) | 20% | 21% | 1/2 |  |
| 8 | assignDamage | Assign combat damage: 3 to Kinkou Initiate, 9 to Rift Herald | Assign combat damage: 5 to Kinkou Initiate, 7 to Rift Herald | 22% | 22% | 2/2 | 1.4% (noise) |
| 8 | orderTriggers | Trigger order: The Candlelit Sanctum: Look at the top two cards; recycle any; reorder the rest | (same) | 20% | 21% | 1/2 |  |
| 8 | optional | Choose (Void Burrower: exhaust me to reveal the top 2 cards of your Main Deck?): Yes | (same) | 20% | 21% | 1/2 |  |
| 8 | chooseCards | Choose cards: Carrion Dredger | (same) | 24% | 24% | 1/3 |  |
| 8 | chooseDestination | Destination: Base | (same) | 23% | 23% | 1/2 |  |
| 8 | chooseCards | Choose cards: Inferna and Rengar | (same) | 24% | 27% | 1/4 |  |
| 8 | mainAction | Activate Long Sword: Equip | Play Trifarian Captain to base | 28% | 23% | 2/4 | 5.4% |
| 8 | chooseTargets | Target: Carrion Dredger (base) | (same) | 26% | 30% | 1/2 |  |
| 8 | mainAction | Play Trifarian Captain to base | (same) | 28% | 28% | 1/3 |  |
| 8 | chooseCards | Choose cards: Rengar | (same) | 27% | 28% | 1/3 |  |
| 10 | mainAction | Move Carrion Dredger to Battlefield 2 (The Candlelit Sanctum) | (same) | 24% | 25% | 1/10 |  |
| 10 | showdownAction | Play Rengar to Battlefield 2 (The Candlelit Sanctum) | (same) | 22% | 22% | 1/3 |  |
| 10 | mainAction | Move Trifarian Captain to Battlefield 1 (Valley of Idols) | (same) | 20% | 21% | 1/6 |  |
| 10 | optional | Choose (Void Burrower: exhaust me to reveal the top 2 cards of your Main Deck?): Yes | (same) | 22% | 22% | 1/2 |  |
| 10 | chooseCards | Choose cards: Cull the Weak | (same) | 32% | 34% | 1/3 |  |
| 10 | mainAction | Play Bilgewater Tracker to base | Play Shimmering Swimmer to base | 25% | 23% | 2/6 | 3.3% (noise) |
| 10 | chooseTargets | Target: Trifarian Captain @Valley of Idols and Bilgewater Tracker (base) | Target: Skystrike Squadron @The Candlelit Sanctum and Bilgewater Tracker (base) | 23% | 28% | 4/16 | 2.2% (noise) |
| 10 | mainAction | End turn | (same) | 29% | 30% | 1/2 |  |
| 12 | mainAction | Activate Long Sword: Equip | (same) | 42% | 43% | 1/10 |  |
| 12 | chooseTargets | Target: Bilgewater Tracker (base) | (same) | 44% | 50% | 1/2 |  |
| 12 | mainAction | Move Bilgewater Tracker to Battlefield 2 (The Candlelit Sanctum) | (same) | 41% | 52% | 1/9 |  |
| 12 | mainAction | Activate Long Sword: Equip | (same) | 12% | 12% | 1/6 |  |
| 12 | mainAction | Play Carrion Dredger to base | (same) | 10% | 15% | 1/5 |  |
| 12 | mainAction | Play Shimmering Swimmer to base | (same) | 13% | 13% | 1/4 |  |
| 12 | optional | Choose (Kill a friendly unit or gear as an additional cost?): Yes | (same) | 12% | 17% | 1/2 |  |
| 12 | chooseCards | Choose cards: Carrion Dredger (base) | (same) | 17% | 19% | 1/3 |  |
| 12 | chooseTargets | Target: Vi @Valley of Idols | (same) | 19% | 20% | 1/4 |  |
| 12 | mainAction | Move Bird to Battlefield 1 (Valley of Idols) | (same) | 19% | 19% | 1/3 |  |
| 12 | mainAction | End turn | (same) | 9% | 9% | 1/2 |  |
| 14 | mainAction | Move Bird to Battlefield 2 (The Candlelit Sanctum) | (same) | 1% | 1% | 1/5 |  |
| 14 | orderTriggers | Trigger order: The Candlelit Sanctum: Look at the top two cards; recycle any; reorder the rest | (same) | 1% | 1% | 1/2 |  |
| 14 | optional | Choose (Void Burrower: exhaust me to reveal the top 2 cards of your Main Deck?): Yes | (same) | 1% | 1% | 1/2 |  |
| 14 | chooseCards | Choose cards: Bilgewater Tracker | (same) | 1% | 1% | 1/3 |  |
| 14 | chooseDestination | Destination: Base | (same) | 1% | 1% | 1/2 |  |
| 14 | chooseTargets | Target: Vi (base) and Mordekaiser (base) | (same) | 1% | 1% | 1/16 |  |
| 14 | chooseCards | Choose cards: Concert Poster and Rengar | (same) | 1% | 1% | 1/4 |  |
| 14 | mainAction | Play Trifarian Captain to base | (same) | 1% | 1% | 1/4 |  |
| 14 | chooseCards | Choose cards: Shimmering Swimmer | (same) | 1% | 1% | 1/2 |  |
| 14 | mainAction | Play Shimmering Swimmer to base | (same) | 0% | 0% | 1/4 |  |
| 14 | optional | Choose (Kill a friendly unit or gear as an additional cost?): No | (same) | 0% | 0% | 1/2 |  |
| 14 | mainAction | End turn | (same) | 0% | 0% | 1/2 |  |

## Talking it through

Paste this file (or one mistake section) into a chat with Claude and ask, for example: "Why might the net prefer its move here?", "What was I missing about their hand?", or "Is there a pattern in my mistakes?". The review gives the net's numbers and its line, not its reasons, so treat any explanation as a hypothesis to test against the line.
