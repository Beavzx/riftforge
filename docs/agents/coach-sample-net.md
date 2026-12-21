# Coach sample output: the trained net as the evaluator

Generated on the EPYC box (CPU only, the GPU belongs to the training run) with:

```
node --import tsx tools/review.ts --sim 25 --decks decks/home-vex.json,decks/home-mordekaiser.json --you bot --opp ai --save-record game25.json
node --import tsx tools/review.ts game25.json --player 0 --net step_19250.pt --device cpu --sims 96 --procs 2 --concurrent 2
```

"You" is the heuristic rules bot (src/engine/bot.ts) piloting Vex; the opponent is SearchAI on Mordekaiser; both lists
are the ones the net trained with. The judge is epyc-2 step 19,250 at 96 simulations per decision (the budget the
search value was checked at; the default on a GPU is 800). 172 s on the busy box. The markdown is reproduced unedited.
The heuristic evaluation's sample is `coach-sample.md`.

---

# Game review: You (home-vex) (Gloomist) vs Opponent (home-mordekaiser) (Iron Revenant)

Result: you lost, 5-8 on turn 14. Reviewed from You (home-vex)'s side by the trained net (epyc-2 step 19250, 96 simulations per decision, on cpu), 40 decisions analysed (172 s).

How to read the numbers:

- A win chance is the net's search value from your seat: your chance to win if both players play on the way this net plays. It uses only what you could see; the opponent's hand and both decks' order are resampled inside the search.
- Checked against results: on 1404 self-play games the net had not trained on, the 96-simulation search value was within 2.9 points of the actual win rate in every 10% band, so it is shown uncorrected.
- "Before" is the search's value of the position: an average over the moves the net's policy considers, so a good move usually scores a little above it and "after" can be higher than "before".
- Cost = the win chance after the net's move minus the win chance after yours, both from the same amount of search. The net's choice also follows its policy, so an option listed below it can show a slightly higher number (cost 0 for you then).
- Search noise: searching the same decision again with other random numbers changed a cost by 0.3 points in the median and 4.0 at the 90th percentile, and a win chance by 0.8 / 2.6 (40 decisions at 96 simulations, epyc-2 step 19250). Costs below 4.0 points are marked "within search noise".
- Turns 0-3 (marked *): there the two decklists and who goes first predict the result as well as the net does (Brier 0.224 against 0.225 on the test games), so a win chance is mostly the matchup, not the position. Costs still compare moves in the same position. In the net's own games Vex won 68% against Mordekaiser (363 games), and the player going first won 59% (here: you).
- The opponent's cards in a "net's line" are guesses (sampled from their decklist), and so is any card you draw in it. The net says how good a move is, not why: the labels only describe what a move does.

## Overview

- Moves that were the net's choice: 16/40; in its top three: 35/40
- Moves costing under 0.5%: 25/40
- Average estimated cost per decision: 3.0%
- Decisions costing more than 5%: 5; more than 10%: 4

Win chance at the start of your turns: T1 68%*, T3 52%*, T5 46%, T7 6%, T9 4%, T11 24%, T13 7%

## Biggest mistakes

### 1. Turn 4, chainResponse: "Respond to the chain or pass" (cost 30.1%)

Situation:
```
Turn 4 (opponent's turn), phase action, deciding: chainResponse - "Respond to the chain or pass".
Points: you 1, opponent 0. Runes in play: you 2 (0 ready), opponent 2.
Your hand: Defy, Switcheroo, Bedeviling Stranger. Opponent hand: 4 cards. Decks: you 33, opponent 33.
Base units: you Vex 4 (exhausted); opponent Rek'Sai 3.
Battlefield 1 (Bandle Tree): you control. You: Tideturner 2 (exhausted). Opponent: none; facedown: your Edge of Night, your Pyke.
Battlefield 2 (Minefield): uncontrolled. You: none. Opponent: none.
Chain (top last): their Falling Star.
```
- Win chance before your move: 75%. Without search the net's value head said 65%: looking ahead changed the picture
- You played: **Pass** (win chance after: 50%; ranked 3 of 3 by the net)
- Net preferred: **Play Edge of Night (from facedown) to Battlefield 1 (Bandle Tree)** (80%)
- Net's ranking (win chance after the move, simulations behind it):
  - 1. 80% Play Edge of Night (from facedown) to Battlefield 1 (Bandle Tree) (40 sims, net's choice)
  - 2. 78% Play Pyke (from facedown) to Battlefield 1 (Bandle Tree) (40 sims)
  - 3. 50% Pass (40 sims, played)
- Net's line after its move (one sampled world, 12 simulations per move):
  - T4 you: Play Edge of Night (from facedown) to Battlefield 1 (Bandle Tree)
  - T4 you: Play Pyke (from facedown) to Battlefield 1 (Bandle Tree)
  - T4 opp: Move Rek'Sai to Battlefield 1 (Bandle Tree) (sampled)
  - T4 opp: Assign combat damage: 1 to Tideturner, 3 to Pyke (sampled)
  - T4 opp: Play Rek'Sai to base (sampled)
  - T4 opp: End turn (sampled)
- Opponent's 4-card hand (from their decklist): removal 61%, reaction 39%, draw 46%. Most likely cards: Carrion Dredger 36%, Rengar 34%, Gem Jammer 32%, Realm of Death 31%, Long Sword 28%.

### 2. Turn 11, chooseTargets: "You may choose a unit you control at another location to swap with" (cost 27.0%)

Situation:
```
Turn 11 (your turn), phase action, deciding: chooseTargets - "You may choose a unit you control at another location to swap with".
Points: you 4, opponent 6. Runes in play: you 7 (3 ready), opponent 3.
Your hand: Defy, Defy, Baron Nashor, The Good Stuff. Opponent hand: 4 cards. Decks: you 25, opponent 28.
Base units: you Tideturner 2 (exhausted); opponent Fiora 3 (exhausted).
Battlefield 1 (Bandle Tree): you control. You: Bedeviling Stranger 4. Opponent: none.
Battlefield 2 (Minefield): opponent controls. You: none. Opponent: Rengar 4 (exhausted, stunned).
```
- Win chance before your move: 26%
- You played: **Target: none** (win chance after: 16%; ranked 2 of 2 by the net)
- Net preferred: **Target: Bedeviling Stranger @Bandle Tree** (43%)
- Net's ranking (win chance after the move, simulations behind it):
  - 1. 43% Target: Bedeviling Stranger @Bandle Tree (48 sims, net's choice)
  - 2. 16% Target: none (48 sims, played)
- Net's line after its move (one sampled world, 12 simulations per move):
  - T11 you: Target: Bedeviling Stranger @Bandle Tree
  - T11 you: Move Bedeviling Stranger to Battlefield 2 (Minefield)
  - T11 you: Play The Good Stuff to Battlefield 1 (Bandle Tree)
  - T11 you: Choose cards: Baron Nashor
  - T11 you: Hide Evelynn facedown at Battlefield 2 (Minefield) (card drawn in this sample)
  - T11 you: End turn
  - T12 opp: Play Rengar to base (sampled)
  - T12 opp: Choose (Pay 1 F for Accelerate (enter ready)?): Yes (sampled)
  - T12 opp: Choose cards: Vanguard Captain (sampled)
  - T12 opp: Move Rengar and Fiora to Battlefield 2 (Minefield) (sampled)
  - T12 opp: Choose (Fiora, Worthy: pay [C] to ready the unit that became Mighty?): No (sampled)
  - T12 you: Play Evelynn (from facedown) to Battlefield 2 (Minefield) (card drawn in this sample)
- Opponent's 4-card hand (from their decklist): removal 60%, reaction 55%, draw 57%. Most likely cards: Carrion Dredger 38%, Sacrifice 37%, Gem Jammer 34%, Realm of Death 30%, Ferrous Forerunner 27%.

### 3. Turn 11, mainAction: "Your turn: play cards, move units, or end your turn" (cost 16.0%)

Situation:
```
Turn 11 (your turn), phase action, deciding: mainAction - "Your turn: play cards, move units, or end your turn".
Points: you 4, opponent 6. Runes in play: you 8 (8 ready), opponent 3.
Your hand: Defy, Defy, Baron Nashor, Back Off, The Good Stuff. Opponent hand: 4 cards. Decks: you 26, opponent 28.
Base units: you none; opponent Fiora 3 (exhausted).
Battlefield 1 (Bandle Tree): you control. You: Bedeviling Stranger 4. Opponent: none.
Battlefield 2 (Minefield): opponent controls. You: none. Opponent: Rengar 4 (exhausted).
```
- Win chance before your move: 24%
- You played: **Play Back Off** (win chance after: 18%; ranked 3 of 6 by the net)
- Net preferred: **Play The Good Stuff to Battlefield 2 (Minefield)** (34%)
- Net's ranking (win chance after the move, simulations behind it):
  - 1. 34% Play The Good Stuff to Battlefield 2 (Minefield) (31 sims, net's choice)
  - 2. 33% Play The Good Stuff to Battlefield 1 (Bandle Tree) (31 sims)
  - 3. 18% Play Back Off (31 sims, played)
  - 4. 16% Hide Back Off facedown at Battlefield 1 (Bandle Tree) (5 sims)
  - 5. 11% Move Bedeviling Stranger to base (5 sims)
  - 6. 8% End turn (5 sims)
- Net's line after its move (one sampled world, 12 simulations per move):
  - T11 you: Play The Good Stuff to Battlefield 2 (Minefield)
  - T11 you: Choose cards: Defy
  - T11 you: Play Irelia to base (card drawn in this sample)
  - T11 you: Hide Teemo facedown at Battlefield 1 (Bandle Tree) (card drawn in this sample)
  - T11 you: Hide Back Off facedown at Battlefield 1 (Bandle Tree)
  - T11 you: End turn
  - T12 you: Play Teemo (from facedown) to Battlefield 1 (Bandle Tree) (card drawn in this sample)
  - T12 opp: Move Rengar to Battlefield 1 (Bandle Tree) (sampled)
  - T12 opp: Choose (Fiora, Worthy: pay [C] to ready the unit that became Mighty?): Yes (sampled)
  - T12 opp: Activate Iron Revenant: Add A (units or gear only) (sampled)
  - T12 opp: Choose cards: Long Sword (sampled)
  - T12 you: Play Back Off (from facedown)
- Opponent's 4-card hand (from their decklist): removal 63%, reaction 55%, draw 56%. Most likely cards: Carrion Dredger 39%, Gem Jammer 35%, Sacrifice 35%, Trifarian Captain 30%, Realm of Death 29%.

### 4. Turn 5, mainAction: "Your turn: play cards, move units, or end your turn" (cost 15.9%)

Situation:
```
Turn 5 (your turn), phase action, deciding: mainAction - "Your turn: play cards, move units, or end your turn".
Points: you 1, opponent 1. Runes in play: you 4 (4 ready), opponent 2.
Your hand: Defy, Switcheroo, Bedeviling Stranger, Defy. Opponent hand: 3 cards. Decks: you 32, opponent 33.
Base units: you Vex 4; opponent Fiora 3 (exhausted).
Battlefield 1 (Bandle Tree): opponent controls. You: none. Opponent: Rek'Sai 3 (exhausted).
Battlefield 2 (Minefield): uncontrolled. You: none. Opponent: none.
```
- Win chance before your move: 46%
- You played: **Move Vex to Battlefield 2 (Minefield)** (win chance after: 36%; ranked 3 of 4 by the net)
- Net preferred: **Move Vex to Battlefield 1 (Bandle Tree)** (51%)
- Net's ranking (win chance after the move, simulations behind it):
  - 1. 51% Move Vex to Battlefield 1 (Bandle Tree) (36 sims, net's choice)
  - 2. 47% Play Bedeviling Stranger to base (36 sims)
  - 3. 36% Move Vex to Battlefield 2 (Minefield) (36 sims, played)
  - 4. 23% End turn (12 sims)
- Net's line after its move (one sampled world, 12 simulations per move):
  - T5 you: Move Vex to Battlefield 1 (Bandle Tree)
  - T5 you: Play Bedeviling Stranger to base
  - T5 you: Target: Bandle Tree @Bandle Tree
  - T5 opp: Activate Iron Revenant: Add A (units or gear only) (sampled)
  - T5 you: End turn
  - T6 opp: Move Fiora to Battlefield 2 (Minefield) (sampled)
  - T6 opp: Play Long Sword to base (sampled)
  - T6 opp: Choose (Fiora, Worthy: pay [C] to ready the unit that became Mighty?): No (sampled)
  - T6 opp: End turn (sampled)
- Opponent's 3-card hand (from their decklist): removal 57%, reaction 45%, draw 37%. Most likely cards: Realm of Death 28%, Sacrifice 28%, Rengar 24%, Long Sword 24%, Gem Jammer 21%.

### 5. Turn 3, mainAction: "Your turn: play cards, move units, or end your turn" (cost 7.4%)

Situation:
```
Turn 3 (your turn), phase action, deciding: mainAction - "Your turn: play cards, move units, or end your turn".
Points: you 1, opponent 0. Runes in play: you 3 (0 ready), opponent 3.
Your hand: Defy, Pyke, Switcheroo, Bedeviling Stranger. Opponent hand: 4 cards. Decks: you 33, opponent 34.
Base units: you Vex 4 (exhausted); opponent Rek'Sai 3 (exhausted).
Battlefield 1 (Bandle Tree): you control. You: Tideturner 2 (exhausted). Opponent: none; facedown: your Edge of Night.
Battlefield 2 (Minefield): uncontrolled. You: none. Opponent: none.
```
- Win chance before your move: 60%* (mostly the matchup at this stage)
- You played: **Hide Pyke facedown at Battlefield 1 (Bandle Tree)** (win chance after: 56%; ranked 3 of 4 by the net)
- Net preferred: **End turn** (64%)
- Net's ranking (win chance after the move, simulations behind it):
  - 1. 64% End turn (36 sims, net's choice)
  - 2. 60% Hide Bedeviling Stranger facedown at Battlefield 1 (Bandle Tree) (36 sims)
  - 3. 56% Hide Pyke facedown at Battlefield 1 (Bandle Tree) (36 sims, played)
  - 4. 55% Hide Switcheroo facedown at Battlefield 1 (Bandle Tree) (12 sims)
- Net's line after its move (one sampled world, 12 simulations per move):
  - T3 you: End turn
  - T4 opp: Play Kai'Sa to base (sampled)
  - T4 opp: Choose (Pay 1 F for Accelerate (enter ready)?): Yes (sampled)
  - T4 opp: Move Kai'Sa to Battlefield 2 (Minefield) (sampled)
  - T4 you: Play Edge of Night (from facedown) to Battlefield 1 (Bandle Tree)
  - T4 opp: Trigger order: Kai'Sa: When I conquer, draw 1. (sampled)
  - T4 opp: Activate Iron Revenant: Add A (units or gear only) (sampled)
  - T4 opp: Choose cards: Carrion Dredger (sampled)
- Opponent's 4-card hand (from their decklist): removal 69%, reaction 48%, draw 49%. Most likely cards: Rengar 35%, Sacrifice 32%, Gem Jammer 28%, Long Sword 28%, Realm of Death 26%.

## All analysed decisions

| Turn | Decision | You played | Net preferred | Before | After | Rank | Cost |
|---|---|---|---|---|---|---|---|
| 0* | mulligan | Mulligan (set aside): none | Mulligan (set aside): Defy | 69% | 68% | 7/11 | 2.8% (noise) |
| 1* | mainAction | Play Tideturner to base | (same) | 68% | 69% | 1/2 |  |
| 3* | mainAction | Move Tideturner to Battlefield 1 (Bandle Tree) | Play Vex (champion) to base | 52% | 65% | 3/7 |  |
| 3* | mainAction | Play Vex (champion) to base | Hide Pyke facedown at Battlefield 1 (Bandle Tree) | 49% | 61% | 3/12 |  |
| 3* | mainAction | Hide Edge of Night facedown at Battlefield 1 (Bandle Tree) | End turn | 55% | 60% | 4/5 | 3.1% (noise) |
| 3* | mainAction | Hide Pyke facedown at Battlefield 1 (Bandle Tree) | End turn | 60% | 56% | 3/4 | 7.4% |
| 4 | chainResponse | Pass | Play Edge of Night (from facedown) to Battlefield 1 (Bandle Tree) | 75% | 50% | 3/3 | 30.1% |
| 5 | mainAction | Move Vex to Battlefield 2 (Minefield) | Move Vex to Battlefield 1 (Bandle Tree) | 46% | 36% | 3/4 | 15.9% |
| 5 | mainAction | Play Bedeviling Stranger to base | Hide Bedeviling Stranger facedown at Battlefield 2 (Minefield) | 25% | 28% | 4/5 |  |
| 5 | chooseTargets | Target: Minefield @Minefield | (same) | 29% | 29% | 1/2 |  |
| 5 | mainAction | Hide Switcheroo facedown at Battlefield 2 (Minefield) | (same) | 31% | 34% | 1/2 |  |
| 7 | mainAction | End turn | Move Bedeviling Stranger to Battlefield 2 (Minefield) | 6% | 11% | 3/3 |  |
| 9 | mainAction | Play Edge of Night to base | (same) | 4% | 10% | 1/4 |  |
| 9 | mainAction | Activate Edge of Night: Equip | (same) | 11% | 13% | 1/4 |  |
| 9 | mainAction | Move Bedeviling Stranger to Battlefield 1 (Bandle Tree) | (same) | 11% | 12% | 1/3 |  |
| 11 | optional | Choose (Exhaust Gloomist to draw 1?): Yes | (same) | 24% | 26% | 1/2 |  |
| 11 | mainAction | Play Back Off | Play The Good Stuff to Battlefield 2 (Minefield) | 24% | 18% | 3/6 | 16.0% |
| 11 | chooseTargets | Target: Rengar @Minefield | Target: Fiora (base) | 15% | 14% | 2/3 | 4.6% |
| 11 | chainResponse | Pass | (same) | 14% | 14% | 1/2 |  |
| 11 | mainAction | Play Tideturner to base | Play The Good Stuff to Battlefield 1 (Bandle Tree) | 18% | 25% | 3/7 |  |
| 11 | chooseTargets | Target: none | Target: Bedeviling Stranger @Bandle Tree | 26% | 16% | 2/2 | 27.0% |
| 11 | mainAction | Play The Good Stuff to Battlefield 1 (Bandle Tree) | Play The Good Stuff to Battlefield 2 (Minefield) | 13% | 14% | 2/4 | 1.0% (noise) |
| 11 | chooseCards | Choose cards: Defy | Choose cards: Baron Nashor | 8% | 8% | 2/2 |  |
| 11 | mainAction | Hide Block facedown at Battlefield 1 (Bandle Tree) | Hide Bedeviling Stranger facedown at Battlefield 1 (Bandle Tree) | 10% | 12% | 2/4 |  |
| 11 | mainAction | Hide Bedeviling Stranger facedown at Battlefield 1 (Bandle Tree) | (same) | 12% | 13% | 1/3 |  |
| 11 | mainAction | End turn | (same) | 11% | 11% | 1/2 |  |
| 13 | orderTriggers | Trigger order: Gloomist: Draw 1 | Trigger order: The Good Stuff: When you hold here, return this to its owner's hand. | 30% | 30% | 2/2 | 0.8% (noise) |
| 13 | optional | Choose (Exhaust Gloomist to draw 1?): Yes | (same) | 30% | 30% | 1/2 |  |
| 13 | chainResponse | Pass | (same) | 30% | 30% | 1/3 |  |
| 13 | chainResponse | Pass | Play Bedeviling Stranger (from facedown) to Battlefield 1 (Bandle Tree) | 11% | 10% | 2/3 | 4.0% |
| 13 | chainResponse | Pass | (same) | 13% | 12% | 1/3 |  |
| 13 | mainAction | Play Vex to base | Play Discipline | 7% | 6% | 7/11 | 3.1% (noise) |
| 13 | mainAction | Play Bedeviling Stranger (from facedown) to Battlefield 1 (Bandle Tree) | Play Discipline | 7% | 8% | 2/7 | 0.7% (noise) |
| 13 | chainResponse | Pass | Play Discipline | 7% | 9% | 2/3 |  |
| 13 | mainAction | Play Discipline | (same) | 5% | 6% | 1/6 |  |
| 13 | chooseTargets | Target: Vex (base) | Target: Bedeviling Stranger @Bandle Tree | 7% | 6% | 3/7 | 2.2% (noise) |
| 13 | chainResponse | Pass | (same) | 6% | 6% | 1/2 |  |
| 13 | mainAction | Play Block (from facedown) | Move Tideturner to Battlefield 2 (Minefield) | 4% | 4% | 2/5 |  |
| 13 | chooseTargets | Target: Bedeviling Stranger @Bandle Tree | (same) | 3% | 3% | 1/2 |  |
| 13 | mainAction | End turn | Move Tideturner to Battlefield 2 (Minefield) | 2% | lost | 4/4 | 1.6% (noise) |

## Talking it through

Paste this file (or one mistake section) into a chat with Claude and ask, for example: "Why might the net prefer its move here?", "What was I missing about their hand?", or "Is there a pattern in my mistakes?". The review gives the net's numbers and its line, not its reasons, so treat any explanation as a hypothesis to test against the line.
