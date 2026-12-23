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

**Amended 2026-12-23 11:20, with the ten games played and before any reference review was compared with a swing
list** (three of the ten reference reviews had finished; `compare` had not been run). The games showed that about one
bot estimate in ten is made without a search: the network's value alone, at a decision inside a play whose replay the
bot could not rebuild from its view, or before the first turn (`mode: 'policy'` in the estimate). Between two bot
decisions with no decision of the other seat in between, the estimate moved by 6.1 points or less nine times in ten
when both ends were searched (346 stretches) and by 14.5 when an end was not (85 stretches). So the page's line and its
swings use the searched estimates only, and the stop check is read on that definition. The count under the first
definition (every estimate) is printed beside it.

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

| Game | Decks (weak seat first) | Weak seat | Decisions | The three listed swings (points, decisions inside) | The three costliest decisions (points; * = inside a listed swing) | Found |
|---|---|---|---|---|---|---|
| 7001 | Azir v Viktor | won | 117 | +18 (18), +13 (6), +1 (19) | 5, 2*, 2 | 1 |
| 7002 | Vex v Ornn | lost | 86 | +40 (6), −38 (2), −32 (1) | 12, 11*, 10 | 1 |
| 7003 | Rek'Sai v Fiora | lost | 49 | −17 (10), −10 (2), +9 (13) | 18, 9*, 6* | 2 |
| 7004 | Mordekaiser v Kha'Zix | won | 58 | +21 (5), +13 (4), +11 (4) | 3*, 2, 1 | 1 |
| 7005 | Akali v Evelynn | lost | 38 | −13 (1), −12 (6), −6 (2) | 6*, 3, 2 | 1 |
| 7006 | Ezreal v Irelia | lost | 27 | −3 (3), −2 (1), −2 (2) | 2*, 1, 1* | 2 |
| 7007 | Kai'Sa v Kennen | won | 110 | +4 (5), +2 (2), +1 (1) | 2, 1*, 1* | 2 |
| 7008 | Lillia v Master Yi | lost | 88 | +34 (10), +22 (10), −18 (8) | 27, 9*, 9* | 2 |
| 7009 | Nasus v Orianna | lost | 89 | −32 (4), −24 (4), +21 (1) | 16*, 12, 9 | 1 |
| 7010 | Rengar v Sett | lost | 36 | −11 (3), −4 (4), +4 (3) | 4*, 3*, 1 | 2 |

**Result: 15 of 30 (50%).** The line was "at least half", so by the brief's reading rule all five parts ship. It is
exactly on the line, and what is beside it matters more than the count:

- **Against chance.** The listed stretches hold 160 of the 698 decisions, so a decision picked at random would be
  inside one 24% of the time. The list does about twice that.
- **The first definition** (every estimate, searched or not): 16 of 30. **The three largest drops only:** 11 of 30.
- **The costliest decision of each game** was inside a listed swing in 5 games of 10. Of the 15 decisions that cost 8
  points or more, 7 were. The largest of all (27 points, game 7008, turn 9) was not: its stretch moved by 11 points,
  fifth of sixteen in that game.
- **Direction.** Of the 164 costly decisions that lie in a stretch, the stretch went down for the weak seat in 74
  (45%). A swing is where the bot's estimate moved, not where the reviewed seat lost value: the coordinator's
  expectation "the swings find the large errors and miss the small ones" is not what the ten games show. The page's
  wording was already "a swing holds your moves, the cards drawn and the search's noise"; it stays that way, and the
  numbers that speak about a move are the ones on each decision (the search from your seat).
- **My prediction** was 13 or 14 of 30; it came out one or two higher.
- **How far the estimate moves on its own** (same games): between two searched bot decisions with no decision of the
  weak seat in between, 0.7 points in the median, 6.1 at the 90th percentile (346 stretches); 14.5 when an end is an
  estimate made without a search (85). With a weak-seat decision in between: 1.5 in the median, 12.9 at the 90th
  percentile (224). A listed swing of 6 points or less says so in the panel.
- **The policy's weight is a poor screen for cost** (measured while deciding which decisions to search): the three
  decisions a game with the lowest weight on the move played held 4 of the 30 costliest; the six lowest, 8; the nine
  lowest, 13. Several of the costliest moves were the policy's own top option. So the panel searches up to ten decisions
  a swing (most stretches whole) instead of the six the policy rated lowest.

Files: `~/riftforge-evidence/2026-12-23/n3-site-review/study/` (`g*.json` the games, `g*.ref*.json` the reference
reviews, `compare.txt`, `policy-screen.json`, the three run scripts).

## 4. The prover in the page

- Budget: 400 engine steps and 2.5 s a proof, 12,000 steps and 15 s a game (`REVIEW_DEFAULTS` in
  `src/ai/review/types.ts`). Order: the certain loss first (from the last decision backwards, in a lost game), then the
  turn you won in (backwards from its last decision), then the other turns of the last three (forwards, looking for a
  win that was not taken; a later decision of such a turn that did not settle gets a second proof of 1,600 steps).
- On the ten study games, in Node on the box (loaded, nice 19): a fact was proved in 7 games of 10 (8 facts: 4 certain
  wins, 3 of them in the turn the weak seat won and one, in game 7007 on turn 17, in a turn the game did not end in;
  4 "the bot wins from here" in lost games; no "way to survive"). I had predicted 5 of 10. Time 0 to 15.1 s a game
  (median 4.8 s), 0 to about 3,500 steps; 52 decisions checked, 27 proofs unfinished. Without the time limit game 7001 took
  114 s (15 ms a step on its board), which is why the limit exists. No certificate was contradicted by the second,
  plain search of the real deal.
- In the page's worker (headless Chromium on the box beside the live run, three full games with the bot at 16
  simulations): the proofs took 4.1, 6.3 and 9.5 s (748 to 1,417 steps, 3 to 6 decisions checked, one fact each). The
  whole review of those games (proofs, then 4 to 9 searched decisions) was done 26, 50 and 69 s after the panel opened;
  the graph and the swings are there at once.
- The brief's stop rule was "does not finish inside its budget on more than half the games: ship without it". With
  the time limit it finishes on all ten by construction; the measure that matters is how many proofs settle.
  About half the proofs settle (27 unfinished against 52 decisions checked on the ten games), and they gave a fact in 7 games of 10. It ships.
- What the prover's "certain" covers is section 9 of `docs/ai/position-suite.md` on main, unchanged: both players' moves
  come from the factored action layer (bare rune abilities hidden, identical options merged); a bot reply that needs two
  particular unseen cards at the same moment is covered only when a dealt world holds both; horizons are short.
- One change to the copied file: `SolveCtx.deadline` (a proof past it is "unknown"). Main's hand-built positions give the
  same verdicts here, option by option (tests/ai/review/solve.test.ts, 5 tests).

## 5. Ten reviews read by a second agent

A fresh agent was given the ten review texts without their game logs
(about 68 KB; the texts as rewritten afterwards are in
`~/riftforge-evidence/2026-12-23/n3-site-review/reviews/without-log/`) and nothing else, and asked to class
every sentence as a number of the net, an engine proof, a record of the game or the fixed legend, and to list anything
that states a rule of play, advice or a verdict.

- **Rules, advice, verdicts: none.** About 33 sentence patterns, all in the four classes. No sentence was removed.
- It listed as borderline: the legend's "a certain win that was not taken" (reworded: "that a certain win was
  available is a fact about that position"); the search sentence, which is "better was" in numbers (kept: it is the
  number the brief asks for); the missed-win fact of game 7007 (kept: it is the proof, and it now says what was and
  was not proved after it).
- It found 14 things that were unclear or wrong on their face, and these were fixed before the texts in the evidence
  folder were written again: a swing's "points" now is the difference of the two rounded numbers beside it; "chose the
  same move" is "chose the move you played"; a proof says which decision it is about (turn, points, prompt) and that
  its line is your moves; battlefields are numbered from 1 in proof lines as elsewhere; the legend no longer says
  "exhaustive" without the budget, names the bot's moves among what a swing holds, says which number of "points 1-2" is
  yours and why the search's choice is not always the move with the highest estimate; "nothing was proved" says why;
  a decision that was not searched says so; "Yordle, Heart of the Tempest" is "Kennen, Heart of the Tempest" (the
  legend's tag that names its champion); "+1 points".
- Not changed: a move label that the game itself cuts short inside the quotes.
- The reader saw the texts before these fixes; the rewritten texts were not read a second time.

## 6. What was tested

- `tests/ai/review/timeline.test.ts` (12): on two of the study games (a won and a lost one): the record replays to its
  result with and without the seen-card memory and under other seat names; the graph is the bot's estimates turned
  round, then the result; the decisions are real choices of the reviewed seat; the swings listed are the three largest
  changes among the stretches with a decision of that seat, recomputed in the test from the raw estimates; the export
  names no player, holds no card the seat was not shown, repeats the seat's log line for line and has no verdict word
  outside the log; the proof of the won game's last turn; a record cut short.
- `tests/ai/review/solve.test.ts` (5): the prover against main's hand-built positions.
- `tests/ui/review-session.test.ts` (1, no browser): estimates kept; a resumed session equals the replayed position
  (every zone, the random-number state, the log); the second game's record replays; the AI client is handed over only
  after the game; every message a bot host received is counted (init / decide / observe with its own seat's view; the
  review message only after the game had a winner; the second game's bot gets nothing but its set-up before its first
  decision).
- `tests/ui/review-panel.test.ts` (3, Playwright on the built page with the real worker and network): the panel after a
  game; the numbers arriving while the page's own thread stays responsive; the export without the name; no overflow
  at 390 px; play again from a swing (same seed, right position, not uploaded, a way back to the first review); the
  review with Workers blocked; no review button in hotseat.
- The whole `tests/ui` folder: 98 tests, 90 pass, 2 fail, 4 skipped, 2 todo (run one file at a time on
  ports 48210-48219, `RIFTFORGE_TEST_PORTS`). The two failures are both in `tests/ui/interactions.test.ts`, which
  plays a game from a random seed: "several units move together" (the move bar covers a unit in some positions) and
  "Might breakdown" (named as flaky in the CHANGELOG of 2026-12-17). On this branch the first failed in 3 of 7 runs
  of that file and the second in 3 of 7; on the unchanged `site-next-1217` the first failed in 2 of 10 and the second in
  7 of 10.
  Neither touches code this branch changed.

## 7. What was not verified

- **No person has used it.** The games in the screenshots have the rules bot in the human seat. Whether the three
  swings are where Jonathon would want to look is the question the brief ends on.
- **The stop check's weak seat is a 24-simulation net, not a person.** Its costly decisions are a net's kind of error.
- **The 400-simulation reference is itself noisy** (one seed a decision; review-last measured how far a cost moves on
  a second run, and that was not repeated here).
- **The swing sizes, the 6-point "moves on its own" figure and the overlap come from the same ten games.**
- **Speed on Jonathon's PC was not measured.** In headless Chromium on the box the review of a full game took about a
  minute beside the live run; the page shows the graph and the swings at once and fills the rest in.
- **The Hard bot at 200 to 800 simulations** was not run through the review (the estimates come from the same field).
- **Online games and best-of-three matches** have no review (a best-of-three game against the bot does, game by game;
  not exercised in a test).
- **The review is kept in memory only.** Reloading the page loses it; the game record and the log are kept as before.
- **The full repository test suite was not run** (the engine and the cards are untouched). Run: the files listed in
  section 6, the whole `tests/ui` folder, and `tests/net`, `tests/ai/session-bot`, `fairness`, `worker-protocol`, `bot-decks`,
  `tests/ai/neural` and `tests/ai/encode/leak` (52 tests, 51 pass; `tests/ai/neural/view-parity` fails the same way on
  the unchanged `site-next-1217`).

## 8. Not done, and why

- **A board view of the reviewed position without starting a game.** "Play it again from here" opens the position on
  the real board; a read-only board would need a second kind of session.
- **The estimates in the uploaded game document.** The upload already carries the log with the "% to win" lines. Adding
  the estimates as a field would let the box draw the same graph for logged games; it changes the document other tools
  read, so it is left as a question.
- **A list of the decisions the policy rated lowest over the whole game.** It would be one evaluation a decision (about
  four seconds a game in the page). It is a different list from the brief's and J8 owns the coach's numbers.
