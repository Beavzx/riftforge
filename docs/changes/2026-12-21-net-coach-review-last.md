## 2026-12-21: the net coach on one branch; `review-last` (branch `feat/review-last`, plan step S6)

- **`nn-coach-review` merged** (10 commits; it was 19 behind `main`). One conflict, this file. Coach tests 28 of 28 under
  schema 1 and under schema 2 on the merged tree.
- **Fix: a reviewed game now carries the seen-card memory.** `tools/review.ts` and `tools/coach-noise.ts` replayed a record
  with `createGame` alone and never called `startKnownTracking()`, so under schema 2 the net was asked with every `kn:*`
  input at 0. A mulligan alone makes those inputs non-zero for the rest of the game (the cards put back are known to be at
  the bottom of the deck): in 16 generated azir-vex games a seat that took one had them set at 58 to 98 of its 59 to 99
  decisions. Both tools now start the game through `startGame()` (`tools/review.ts`: `createGame`, then the record where
  `KNOWN_TRACKING` is on, as `src/ai/selfplay/game.ts` does). Schema 1 and the heuristic review are unchanged (its hash
  test still passes). Test: `tests/ai/coach/known-review.test.ts` (3, schema 2; from a schema-1 run it re-runs itself in a
  child process): the first state has the record, every reviewed decision reaches the net with exactly the observation
  self-play encodes there, and coach-noise's positions carry the same record. Without the fix all three fail.
- **Fix: a private battlefield pick stays private in search (`src/ai/determinize.ts`).** With `battlefieldSelection:
  'choose'` (every website game) the picks are hidden and simultaneous. The engine asks seat 0 first and keeps the answer
  only in the replay unit (`ex.unit.actions`) until seat 1 has chosen, and a set-aside battlefield object's id says which
  card it is (the objects are made in decklist order). `determinize()` copied those actions unchanged, so every world a
  search sampled for seat 1's pick replayed seat 0's true pick: 300 of 300 worlds in the new test. Now, while a player's own
  pick is pending, each earlier pick of another player is drawn uniformly from that player's three battlefields (the first
  one in the coach's canonical `publicState`). No other state is touched and no extra random number is drawn, so self-play
  and evals (which use `'random'`) deal exactly as before: the determinise, edge-key and hid-deal goldens pass unchanged.
  The engine is not changed; this also closes the CLAUDE.md note about `ex.unit` for the search side. Test:
  `tests/ai/coach/battlefield-pick-leak.test.ts` (5): seat 1 sees the same game whatever seat 0 picked; sampled worlds
  hold each of seat 0's battlefields in 60 to 140 of 300; `publicState`, `analyseNet` and `tools/review` from seat 1 are
  identical for two different picks of seat 0. Three of the five fail without the fix.
- **Fix: the coach's search keeps the cards the player knows.** epyc-3 trains and evaluates with `search.knownCards: true`
  (read from `runs/epyc-3/resolved.json`, `search` and `evalSearch`); `NNCoach` searched with `DEFAULT_SEARCH`, which
  leaves it off, so its sampled worlds re-dealt cards the `kn:*` inputs call known. `NNCoach` now sets `knownCards` to
  `KNOWN_TRACKING` unless the caller gives a value (schema 1: off, as before). No other setting of the coach's search
  differs from the run's `evalSearch` (compared field by field on 2026-12-21). Test: a fourth case in
  `known-review.test.ts` (every world of a search keeps seat 0's known bottom card; fails without the fix).
- **Fix: a move that names another copy of the same hand card is scored.** The net's option list keeps one copy of each
  identical hand card (`env.dedupOptions`); a record names the copy the player clicked. `analyseNet` matched "choose"
  answers by object id, so such a move came out as "not in the net's option list" (one decision of the first
  website game reviewed). `towards()` / `pathTo()` in `src/ai/coach/analyse.ts` now also match by card. Test: a new case in
  `nn-review.test.ts` (an opening hand with two Soul Swords: either copy, alone or with another card, gets the same
  rank and cost; fails without the fix).
- **`determinize` keeps the cards a player is looking at, on an engine that records open looks.** The website's engine
  (branch `site-next-1217`, `src/engine/looks.ts`) keeps a look open until its effect ends and lists it in `ex.looks`; its
  own `determinize` keeps those cards in place. `review-last` runs this checkout's `determinize` on that engine, so
  `shownTo()` now reads `ex.looks` too (same rule: the looker's own look, card still in that deck, same epoch).
  `resampledIds()` uses the same function. This checkout's engine never writes `ex.looks`, so nothing changes here: the
  determinise, edge-key and hid-deal goldens pass. Test: `tests/ai/coach/open-looks.test.ts` (2, with a made-up record
  in the website engine's format).
- **The trust line (`tools/coach-trust.ts`).** Reads the run's self-play telemetry (`runs/<run>/workers/*-behaviour.jsonl`,
  read only, backwards from the end of each file) and gives the net's own record with the reviewed deck against the
  rest of the pool, its rank among the pool decks, and its record in the matchup, with the game counts and the window
  (default: the 72 hours before the newest game). Mirrors and games against fixed opponents are left out. It then picks
  how the review shows numbers: **ranks and relative costs instead of win percentages** when the upper end of the 95%
  interval of the deck's win rate is below 35% (`ranksBelow`), or of the matchup's below 25% (`ranksBelowMatchup`), and
  also when there is nothing to check a percentage against (no telemetry, a deck outside the pool, under 200 games).
  These three numbers are my choice, not a measurement: `--numbers percent|ranks` overrides them. The text describes the
  judge and never says what to play (a test greps for verdict words). On 2026-12-21 21:35 UTC, 72 h, 201,589 self-play
  games: Ezreal 23% of 37,036 (20th of 20; the others 42% to 69%), Ezreal against Vex 14% of 1,703.
  Test: `tests/ai/coach/coach-trust.test.ts` (5, generated telemetry).
- **"Was it winnable" (`tools/coach-playout.ts`).** `playOut()` lets the net play both seats on from a state of the
  recorded game, as in an eval game (training env and filters, no noise, turn cap 40), with its own search seed per
  play-out. `playGame` gets an optional `start` state for this (`src/ai/selfplay/game.ts`; absent = a new game, exactly
  as before). `openingOf()` reads a seat's mulligan and first three turns off a list of actions by card name, leaving out
  plays the engine undid or the player cancelled. The play-outs run on the true deal (the real order of both decks);
  the net is never shown a hidden card (it searches worlds it deals itself). Test: `tests/ai/coach/coach-playout.test.ts` (4).
- **`review-last`: one command for a finished website game** (`tools/review-last.ts`, `tools/coach-review-last.ts`;
  `docs/agents/coach.md`, "review-last").
  `node --import tsx tools/review-last.ts game.json --net <checkpoint> --run runs/epyc-3` replays the record, searches
  every decision of the human's seat at 800 simulations over several processes, plays the deal out ten times, and writes
  `<record>.review.md` (for the player) and `.json` (every number). It refuses to write inside the repository.
  - *The engine the game was played on.* A record replays exactly only on its own engine build, and website games are
    played on `site-next-1217` (`~/riftforge-site`), not on `main`. The launcher starts the tool with
    `tools/engine-root.mjs`, a Node resolve hook that loads `src/engine` and `src/cards` from that checkout (read only);
    the coach, the search and the encoder stay this checkout's. `--engine <dir> | here` overrides. This is a stand-in for
    the plan's "merge main into site-next-1217", which this branch may not do; after that merge the hook loads the same
    files it would load anyway.
  - *Divergence.* `replayRecord` stops the review (exit 3, nothing written, no server started) on a move by the wrong
    seat, a move the engine refuses, a game that ends early or late, or a final winner, turn or points other than the
    recorded ones. A record carries no engine version: the first website game reviewed replays to its recorded result on
    `main`'s engine too, so the result check alone cannot tell the two engines apart. The review therefore names the checkout,
    branch and commit it used and warns on uncommitted engine changes or engine commits newer than the game.
  - *What is not reviewed:* forced moves, payment choices, and plays the engine undid or the player cancelled (the
    website records those as actions; `tools/review.ts` still reviews them).
  - *Numbers.* With win percentages: the win chance after each of the two moves and the gap. Without (the trust line
    decides): the move's rank among the net's options and the size of the cost next to the largest cost of the game,
    in words. The same order in both: biggest cost first. Costs below the search noise are counted, not listed.
  - *Measured on the EPYC, CPU only, nice 19, epyc-3 live* (2 servers of 4 torch threads, 7 worker processes, step
    258,000, one 188-action website game, 67 decisions): 338 s and 332 s for the decisions at 800 simulations
    (56,452 simulations), 929 s for ten play-outs at 96, 1,281 s in all; a second complete run with the defaults took
    304 + 813 = 1,130 s and gave the identical review (same seeds: 67 of 67 net moves, every cost, all ten play-outs). With one server and 8 workers the same decisions
    took 1.6 times as long at 200 simulations (132 s against 84 s): CPU inference is the limit. Not measured: a GPU, or
    the live inference servers (plan decision D9; this branch was told not to use them).
  - *The same game reviewed twice* (`--seed 1`, `--compare`): the net's move was the same at 58 of 67 decisions (87%;
    S6's acceptance bar is 90%), and all nine that changed cost 2.3 points or less in either review. The cost of the
    move played changed by 0.0 points in the median and 2.7 at the 90th percentile. `data/coach-net-noise.json` now
    carries that as its 800-simulation entry (it was 0.7 points from 14 decisions of epyc-2 step 19,250), so a review
    lists a difference from 2.7 points up. The three largest costs were the same decisions in both reviews (17.8 / 14.9,
    12.4 / 11.5, 9.8 / 9.6 points); two further down were not (7.7 / 1.8 and 6.5 / 1.1).
  - Tests: `review-last.test.ts` (8), `review-last-cli.test.ts` (4: the hook on a marked copy of the engine, the command
    end to end with the mock backend on that copy and with servers already running, the refusals).
- **Win-percentage calibration refitted on 20-deck games** (`data/nn-calibration-v2.json`, epyc-3 step 258,000;
  `docs/ai/nn-calibration.md`, last section; `docs/ai/nn-calibration-report-2026-12-21.txt`). The existing tool did it
  unchanged. Data: the 658 shard files step 258,000's trainer had not loaded, 4,279 self-play games (150,627 positions),
  2,139 to fit and 2,140 to test. On the test games: the 96-simulation search value is still used as it is (Brier
  0.1410, log loss 0.4245; fitting changes the log loss by 0.0006), and its worst 10% band is off by 6.4 points (75.1%
  predicted, 68.6% actual), against 2.9 for epyc-2. The value head gets slopes 0.945 / 0.785 / 0.783 / 0.831 (log loss
  0.4525 → 0.4440). The refit changes little: the step-64,500 file gives log loss 0.4450 on the same test games. What it
  fixes is the description: the file names the checkpoint in use and knows all 20 legends. The per-pairing matchup
  rates in it rest on about 11 games each, which is why `review-last` reads telemetry for those. Three `nn-review` test
  expectations that encoded the four-deck file were adjusted (games behind a matchup, the deck used as "outside the
  pool", how far a 75% is pulled in). Not checked: 800-simulation search values against results.
- **Fix (same day, found by reviewing more games): the telemetry reader could loop for ever.** `linesBackwards` in
  `tools/coach-trust.ts` reads each behaviour file from its end in 1 MiB pieces. When a piece began exactly at a
  newline it called `Buffer.lastIndexOf` with a negative offset, which counts from the end of the buffer, found the
  same newline again and started the piece over: the review hung at the trust line with a full core, and because the
  loop never returned to Node's event loop it did not react to SIGTERM either. With lines of about 1,050 bytes and
  some 300 pieces read per review, that is roughly one review in four at the run's current file sizes. It hit the
  eleventh review run against the live run's telemetry (ten before it finished). No number was ever wrong: the reader either
  finished correctly or did not finish. Fixed with a guard; test: every line is read exactly once for reads of 1 to 64
  bytes at every alignment (fails without the fix).
- **`review-last` defaults.** A record this checkout's own tools made (`source: "sim"`: `tools/net-game.ts`,
  `tools/review.ts --sim`) is replayed on this checkout's engine without `--engine here`. When the server runs on a
  CPU the defaults are the layout measured above (2 servers, 7 workers, 8 decisions in flight each). A replay that
  diverges also names the engine checkout that was used. A longer batch wait in the CPU server was tried and dropped
  (200 simulations, same layout: 80 s at the 0.2 ms default, 71 s at 2 ms, 74 s at 6 ms).
- **S6's acceptance tests, as far as CPU inference allows** (2026-12-21, epyc-3 step 258,000; none run on a GPU or on
  the run's servers).
  - *(a) The same game reviewed twice at 800 simulations gives the same choice at 90% of decisions:* **87%** (58 of
    67), one website game. Not met, by two decisions; the nine that changed cost 2.3 points or less.
  - *(b) Rules bot, SearchAI and the net reviewed from their own seats: the average cost per decision falls in that
    order:* run at a fifth of the size and a quarter of the budget (4 games each instead of 20, 200 simulations
    instead of 800; `home-azir` in seat 0 against SearchAI's `home-vex`, seeds 1-4, `tools/net-game.ts`, this
    checkout's engine). **Not met as written:** bot 1.97 points per decision (163 decisions), SearchAI 2.91 (268), net
    0.26 (236). The bot is lost by turn 9 (its mean win chance before a decision is 11%; 75 of its decisions come at
    about 0%, where no move costs anything), so the plain average rewards losing early. Where the game is still open
    (win chance before the decision at least 20%) the order holds: bot 5.94 (36 decisions), SearchAI 4.53 (147), net
    0.26 (236); and so does the share of decisions that are the net's first choice: 43%, 50%, 90%. Consequence for the
    plan's "your own improvement" numbers (section 6.1): use the share of matching decisions, or the cost in open
    positions; the average cost per decision is lower in a game that is lost early.
  - *(c) Self-play drops by less than 5% during a review:* only for a CPU review at nice 19 (15 busy threads): 50.3
    games a minute during it against 51.9 in the 70 minutes before, in which lighter jobs of the same session ran.
    The test the plan means, a review on the run's own inference servers, was not run.
- **Not done, and why.** `nn-coach-review` is merged into this branch, not into `main`, and `main` is not merged into
  `site-next-1217` (this branch was told to touch neither); the resolve hook stands in for the second merge. The review
  takes a record file: fetching the newest game from the site's database is handled elsewhere. CLAUDE.md still says the
  battlefield-pick leak is open and that the coach uses the hand-tuned evaluation; this branch does not edit CLAUDE.md.
