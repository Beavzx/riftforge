# The review after a game, in the page (idea N3)

Branch `feat/site-review`, from `site-next-1217`. Brief: job N3 of `reports/Ideas beyond the plan 2026-12-23.md`.

## 0. Written before the first study game was played (2026-12-23 10:55)

The stop check asks: on 10 games (one seat at 24 simulations with the self-play noise, the other the site's bot at 96),
do the three largest swings of the bot's estimate contain at least half of the three costliest decisions of a
400-simulation review of the weak seat?

- **Overlap I expect: 13 or 14 of 30 (about 45%), so close to the line and possibly under it.** A swing here is the
  stretch between two bot decisions that holds at least one real decision of the weak seat; most stretches are a whole
  turn of that seat. Three stretches picked at random would hold about a fifth of the decisions. The estimate moves with
  the cards drawn and with the search's own noise as well as with the moves, and the costliest decisions of a 24-simulation
  player are often small (a few points), so I expect the list to find the large ones and miss the rest.
- **Games with a proven fact: 5 of 10.** In a game the weak seat wins, its last turn usually holds a decision from which
  the win is certain. In a game it loses, a proof needs the bot to win with no card from its hand, which is rarer.
- **The prover in the page:** I expect it inside a few seconds a game at 400 steps a proof and 12,000 a game.

Definitions fixed here, before the games: "swing" = change of (1 − the bot's estimate) between two consecutive bot
decisions, the last one being the result; listed = the three largest in absolute size among the stretches that hold a
real decision of the reviewed seat. "Costliest" = the three decisions with the largest cost above zero, cost = the win
estimate of the 400-simulation search's choice minus that of the move played (searched on its own when the search gave
it under 80% of the choice's simulations), first sub-choice of each engine decision. A costly decision counts as found
when it lies in one of the three listed stretches. I also print the same count for the three largest drops only; the
page uses the absolute-size list whatever that second number says.

## 1. What the page does now

After a game against the Hard bot (the trained net), the game-over panel has a button, **Review this game**. It opens a
panel over the board with four parts and two buttons.

1. **The graph.** Your chance of winning by the bot's own estimate, one point for each decision the bot made, then the
   result. The number is the one the game log already shows beside each bot move ("Trained net: 61% to win"), turned
   round to your side. Turn numbers run along the bottom and your turns are shaded. Pointing at the graph reads off the
   nearest point.
2. **The three largest swings.** A swing is the change of that estimate between two consecutive bot decisions. The list
   takes the three largest changes, up or down, among the stretches that hold at least one real decision of yours. Each
   card shows the two numbers, the cards you drew in between (and how many the bot drew), the log lines of the stretch,
   and every decision of yours inside it with:
   - **the policy's weight** on the move you played and on its top option: one evaluation of the network from your
     seat, seeing only what you saw;
   - **a search from your seat** (96 simulations, the bot's own search with everything you could not see re-dealt): the
     move it chose with its win estimate, and the estimate of your move. Up to six decisions a swing are searched, the
     ones the policy rated lowest first. A move the search gave few simulations is searched on its own, so both
     numbers rest on a like number of simulations.
   A swing of 7 points or less carries a line saying so: that is the size the estimate moves by itself (section 3).
3. **Proven by the engine.** For your decisions of the last three turns, the position suite's prover (copied from
   `tools/position-suite/solve.ts` on main to `src/ai/review/solve.ts`) looks for three facts:
   - *a certain win this turn was available at this decision*, with the proof's line, and what the game then did
     (you won that turn; or a later decision of the turn provably had no certain win left; or that was not settled; or
     the turn ended without it);
   - *from this decision the bot wins whatever you play* (the first such decision of a game you lost);
   - *at your decision before that one, a way to survive for certain was available*, with its line (only when both
     decisions have the same horizon, so the two proofs speak about the same stretch).
   A proof that does not finish inside its budget shows nothing. Each certificate is checked a second way before it is
   shown: a plain search of the game's real deal must not contradict it.
4. **Play it again from here.** On every swing, every decision and every proven fact. The game starts again at that
   decision with the same deal (same seed and the same actions up to there, so every hidden card is where it was)
   against a fresh bot. That game gets its own review, with a button back to the first game's.

**Copy for Claude** puts a compact text on the clipboard (Save as file where the clipboard is blocked): the result, your
decklist, the estimate by turn, the swings with their numbers, the proofs, and the game log as your seat was shown it.
The seats are called "Player" and "Bot"; no name anybody typed is in it.

## 2. The rules it keeps

- **Numbers and proofs only.** The panel never says a move was a mistake, and never states a rule of play. A certain win
  that was not taken is worded as "a certain win was available". The panel says, in its own words, that a swing also holds
  the cards drawn and the search's noise, and that the move played may still have won later.
- **The bot learns nothing new.** The review starts when the game has a winner. It then takes over the game's AI worker
  (`LocalSession.releaseAi`); the review message (`review` in `src/ai/host.ts`) is handled by `AiHost.review`, which
  shares the loaded network and touches no seat's AI. A game started from a reviewed position gets a new worker and a new
  bot that is sent its own seat's view and nothing else (tests/ui/review-session.test.ts counts every message).
- **Nothing hidden from your seat is added.** The graph uses the estimates the bot already made. The policy evaluation
  encodes your seat's view (`encodeObservation`, the leak-tested encoder). The search re-deals what your seat could not
  see (`determinize`), as the bot does from its seat. The proofs cover every card the bot could hold and use none it
  does hold. The log in the export is `getView(final state, your seat).state.log`, line for line
  (tests/ai/review/timeline.test.ts checks that no card your seat never saw is in the export).
- **Play is not slowed.** Everything runs in the AI worker after the game. With no usable Worker it runs on the page
  after the game, between frames, and what is left of it is stopped when a new game starts from a reviewed position.
- **A game started from a reviewed position is not uploaded** to the game-log database (`watchHardGame`): the player
  has seen the hidden cards, so it is practice, not a game to learn the bot's strength from. Its record carries
  `resumed: { at }`.

## 3. The stop check (step 1 of the brief)

Ten games through the page's own code path (`LocalSession` → `AiClient` → `AiHost` → `NeuralAI`, onnxruntime on one CPU
thread; `tools/review-study.ts play`), net epyc-3 step 258,000, ten different pairings of the 20 pool decks, the weak
seat alternating. Strong seat: the site's bot, 96 simulations, no noise. Weak seat: the same net at 24 simulations with
the self-play Gumbel noise. The weak seat won 3 of the 10. Then `tools/review-study.ts ref`: every real decision of the
weak seat (698 in all) searched from that seat at 400 simulations.

