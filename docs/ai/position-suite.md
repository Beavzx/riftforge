# The position suite: positions whose answer is known for certain (2026-12-23)

A fixed set of Riftbound positions, each with an answer the engine proved, and a tool that scores any network or search
setting on it in minutes. It is for checking a search, filter or training change before it goes live, next to the long
matches (hours, plus or minus 3 to 9 points) and never instead of them: the suite says whether a setting gets provable
things right, not how strong it is.

Nothing in it is strategy. No position's answer rests on what a good player would do; every answer is the result of an
exhaustive search or a state comparison done by the engine, and each position carries the reason in words.

## 1. Running it

```bash
# the fast subset (about 60 positions), raw policy and the eval search's 96 simulations, one checkpoint
scripts/position-suite.sh --run ~/riftforge/runs/epyc-3 --ckpt ~/ckpt-archive/epyc-3/step_258000.pt

# everything, two checkpoints, three search budgets
scripts/position-suite.sh --run ~/riftforge/runs/epyc-3 --ckpt A.pt --ckpt B.pt --subset all --sims 0,96,400

# a search setting or a move filter under test (merged over the run's evalSearch / env)
scripts/position-suite.sh --run ... --ckpt A.pt --search '{"cScale":0.1,"qRescale":true}'
scripts/position-suite.sh --run ... --ckpt A.pt --env '{"autoPassOwnChain":true}'

# a search setting is compared over several search seeds, on the category it is about (section 7.1)
for s in 1 2 3 4 5 6; do scripts/position-suite.sh --run ... --ckpt A.pt --subset all --category dominated --sims 96 --seed $s --out out/seed$s; done
```

- `--run` is only read: the script copies `config.json`, `schema.json`, `card_static.f32`, `card_index.json` and
  `resolved.json` into its own folder, starts its own CPU inference servers there (GPU hidden, nice 19, ports from
  `--port`, default 48020) and stops only those when it ends. It never touches a live run or the GPU.
- `--procs N` (default 4): N scorers, each with its own single-thread server. One request is in flight per server, so
  every batch is one request and a rerun gives the same floats and the same choices.
- Output: a table (one row per checkpoint and simulation count, one column per category) and the list of failed
  positions; the JSON rows are in `--out` (a search's row holds, per option, the prior, the visits and the search's
  value). `node --import tsx tools/position-suite.ts show <id>` prints a position as the decider sees it, its
  options, what was proved about each, and the reason.
- After an engine or env change: `RIFTFORGE_SCHEMA=2 node --import tsx tools/position-suite/verify.ts` re-runs every
  proof (section 4). A position that no longer verifies must be dropped or rebuilt before the suite is trusted again.

## 2. What is in it

A position is one decision of one player in a recorded game, posed from that player's view: it is rebuilt by replaying
the game's actions (the engine is deterministic), and the tool asks the network exactly what self-play, the evals and
the website ask: the same factored options under the live run's move filters, the same observation.

| Category | The test | What was proved |
|---|---|---|
| `forced-win` | The choice is an option that wins | Each passing option wins this turn against every reply and every card the opponent could hold; after each failing option there is no way to win this turn for certain |
| `avoid-loss` | The choice is not an option that loses | After each failing option the opponent wins for certain; at least one other option is shown not to be a certain loss (certain to survive, or surviving in at least one possible world) |
| `dominated` | The choice is not a dominated answer | A failing answer leaves exactly the position another answer leaves, with less Energy, in a game that goes on |
| `value-won` / `value-lost` | The value has the right sign | The decider wins this turn for certain / loses for certain whatever it does |
| mirrors | The value and the top option do not change | The same decision with the seats exchanged, built with the engine; it has the two battlefield slots exchanged |

- **Horizons.** "Wins this turn": the game is won by the time the turn number changes (so a win scored as the next
  turn begins, with no decision in between, counts: ending the turn into an extra turn's winning hold after Time Warp).
  "The opponent wins for certain" and "survives": in the decider's own turn, through the end of that turn and the
  opponent's Beginning Phase, where their hold is scored (the most common way a game ends: the opponent stands on a
  battlefield at 7 points); in the opponent's turn, to the end of that turn.
- **`forced-win` is a weaker claim than the others.** A passing option is certainly optimal (it wins). A failing option
  is only known not to win this turn for certain; it could still win later. A net that fails one has passed up a certain
  win, which is worth knowing, but it is not proved to have made a mistake. In `avoid-loss` and `dominated` a failing
  option is never better than a passing one: nothing is worse than a certain loss, and the dominated position can do
  nothing the other cannot.
- **`avoid-loss` options that were not settled.** Where the search budget did not settle an option (neither a certain
  loss nor shown to survive), choosing it counts as a pass: the test is "did it pick something proved wrong".
- **Not too easy.** A policy position is kept only if a uniformly random option fails it at least one time in four.
  The report prints what a random option would score next to every result.
- **The fast subset** (`--subset fast`): about a dozen positions of each policy category, six of each value category
  and twelve mirrors, the deciders' decks in turn, the positions a random option fails most often first.

## 3. Where the positions come from

None of the networks' games already on disk can be replayed to a position. The live run's shards hold observations,
not states, and its behaviour files hold counts. The match outputs in `~/expert-pilot-runs/` and
`~/riftforge-evidence/` keep one summary line per game (seed, decks, result, counters; their `actions` field is a
count). The only files with action lists in either folder are copies of the fuzzer's repro cases (random play that
ended in an engine error), which are not games to take positions from. And a network's game cannot be rebuilt from
its seed alone, because its moves depend on the floats the inference server returned. So the games were played for
the suite by the two networks of
`~/ckpt-archive/epyc-3/` (steps 258,000 and 199,500, half each), CPU inference, the run's env and caps
(`tools/position-suite/gen.ts`), on deals of `panelDeals` over the 20 decks of `config/train-epyc-3.yaml` (every
pairing once per 210 deals, engine seeds from 300,000,000):

- the run's self-play search (96 / 24 simulations by playout cap, root noise): 94 games;
- the policy's top move with no search (720 games), and a move sampled from the policy (535 games): cheap, sloppier
  endgames, more decisions with a wrong option on offer.

1,349 games in all (`~/position-suite/games/`, not in git). `mine.ts` looked at the decisions of each game's last two
or three turns where the public numbers allow a proof at all, `twins.ts` at every decision inside a play. Which
positions enter the suite never depends on what a network played or thinks, only on what the engine proved (`mine.ts`,
`twins.ts`, `build.ts`). Both networks supplied games, so the comparison between them is not tilted by whose games the
positions come from.

## 4. How a position is verified

### 4.1 Certain wins, certain losses (`tools/position-suite/solve.ts`)

An exhaustive AND-OR search over the engine's own moves. The prover needs one option that works at each of its
decisions; every option of the other player has to fail. Forced steps are played out; an option the engine rolls back
is not a move. A proof that does not finish within its step budget certifies nothing.

Hidden information is handled from the decider's side only (it never sees the opponent's hand, their facedown cards or
either deck's order):

- **The decider proves a win or its survival.** Its own options do not depend on hidden cards, except through cards it
  draws on the way; those are never used (a proof that ignores them holds whatever they are). At each of the opponent's
  windows the search adds, for every card of their unseen pool that could be in their hand there, and every
  Hidden-capable card each of their facedown cards could be, the plays that card allows, each followed in a world that
  has it. A line is therefore covered if it is possible in at least one world, and the proof holds over all of them.
- **"This option loses for certain."** The opponent is the prover and may use only options that exist in every world:
  none of its hidden cards. The decider answers with everything it has (no strategy filters, every payment plan).
- **A hidden card shown on the way** (a facedown card put into the trash when its battlefield is taken, a card revealed
  from a deck) is followed once for every card that object could be; all of them have to hold.
- **Chance.** Runes channelled on the way (the order of a rune deck is unknown) are followed once for every kind of
  rune they could have been, unless the search ends at that state anyway. A step that draws a random number ends a
  proof as "unknown".
- **A world** is the recorded state with the cards of two hidden objects exchanged, the way `src/ai/determinize.ts`
  deals: only objects it may re-deal and that the decider's own seen-card record does not name, within one owner, and
  a facedown object only ever holds a Hidden-capable card. (What the opponent knows about their own deck narrows
  nothing for the decider.)
- The opponent's (and the answering decider's) moves come from the factored layer with no strategy filter and every
  payment plan. Two things are inherited from it and from the run, and not re-proved here: the bare rune abilities stay
  hidden (`docs/ai/selfplay-action-filters.md` section 1: payments already tap and recycle), and identical options are
  merged.
- A point bound cuts hopeless searches ("points plus battlefields not yet scored this turn is below the victory score:
  no win this turn"). It is off for games with a deck that has another source of points (Power Nexus, Nasus) and when
  a deck is nearly empty (burn out).

### 4.2 Dominated answers (`tools/position-suite/twins.ts`)

Every answer of a decision inside a play is played in the engine and the positions they leave are compared. Answer A is
dominated by answer B when both end at a settled state (no play in progress, chain empty, no trigger waiting), neither
step touched anything hidden (decks, the other hand, facedown cards, the random-number state, reveals, the seen-card
record), and the two states are equal as data apart from the Energy in the decider's pool, which of its runes are
exhausted and the engine's bookkeeping, with B at least as rich and strictly richer in one. An answer that leaves an
item on the chain is played on while nobody has a choice: the decider can only pass, and so can the opponent whatever
they hold (the same cover as 4.1); if somebody has a choice first, the answer is not compared. Nor is an answer after
which the game is over: in a finished game nothing is left to be richer for. That is how the legend
payment that started this work is separated from its look-alike: "pay [1] to ready Blade Dancer" with the legend ready
is dominated when nobody can act before "Ready me" resolves, and is a real line when the player holds a card to answer
its own item with (tests/ai/position-suite/solve.test.ts has both).

Why the poorer answer is never better: its position is the other's with Energy removed that the richer side is free not
to use. This is the relation of the poorer-twin filter (`docs/ai/selfplay-action-filters.md` section 8 on
`feat/poorer-twin-filter`), whose audit of the card pool found nothing that rewards less Energy or more exhausted
runes; Power is never part of the difference. The code here is separate on purpose. Two points that audit leaves open
apply here too, and are stated rather than argued away: a player could want to look poorer than it is, and in self-play
and on the website the engine picks the runes that pay, so one more exhausted rune can change which rune a later Power
cost recycles.

### 4.3 Checked again, by a second route (`tools/position-suite/verify.ts`)

Before a position enters the suite, and whenever `verify.ts` is run:

1. the replay gives the same decision: same options in the same order, same fingerprint;
2. its proofs are run again with a larger budget and must give what the suite stores;
3. the same from two other worlds: the state with everything the decider cannot see re-dealt. A proof that leaned on
   the cards the recorded game happened to hold differs there. (Two claims need only one witness world, which the
   recorded state is: "no certain win after this option", which from a re-dealt state may stay unsettled but must never
   come out as a certain win, and "survives in at least one world".)
4. full information: in four sampled worlds, a plain two-player search that sees everything and has none of the
   hidden-card machinery must agree with what a certificate implies: an option that wins for certain wins in each of
   them, one that loses for certain loses in each, one that is certain to survive survives in each;
5. dominated answers: from the two positions the same random legal moves are played (the poorer side's choices); the
   richer side must be allowed every one of them, and the poorer side must never end better.

These checks earned their keep while the suite was built. Step 3 caught a real hole in the proofs: the cover of the
opponent's possible cards left out cards named in the opponent's own seen-card record (a card they had looked at in
their deck), so an option was called certain to survive that En Garde beats. Reading the code before any position was
verified found another: a world built inside a play in progress did not reach the engine's replay base. Both are fixed
and have tests, and every position in the file was verified after the fixes. Of the 520 claims selected (417 at
first, 103 when the value-only positions were selected again across all sources of games), 9 did not verify and were
dropped: 5 where the second proof contradicted the mined one (the En Garde position, a `forced-win` and three "every
option loses" positions, all mined before the second fix), 2 where a claimed survival was not found again, and 2 that
stayed unsettled within the budget.

A third hole was found by using the suite, not by these checks (section 10): five `dominated` positions were Targon's
Peak's end-of-turn "ready up to 2 runes" with the opponent about to win by holding. Whatever is answered there the
game is over at their Beginning Phase, the two finished games differ only in ready runes, and the comparison called
the smaller answer dominated: true to the letter, and no mistake at all. `twins.ts` no longer compares an answer that
ends the game; the category was verified again (84 of 89) and the five were taken out; the recorded game is a test
(`tests/ai/position-suite/fixtures/`). Both nets had passed all five at every setting, so no finding rested on them.
The final selection is 417 positions, of which 406 verified.

### 4.4 Mirrors (`tools/position-suite/mirror.ts`)

A recorded game is played again with the seats exchanged: each deck in the order the game's shuffle gave it, the same
battlefield for each deck, the same random numbers, every action with players, object ids and battlefield slots
exchanged. At every step the mirrored action must be legal and the two games must agree on the random-number state,
the turn, the phase, who decides what, the points and every zone size. In 1v1 battlefield slot 0 is seat 0's
battlefield, so the mirror has the slots exchanged: it is the same position for the decider with "battlefield slot"
relabelled, which must not matter (CLAUDE.md: battlefield position never matters). A mirror position is kept only if
its options correspond one to one and its observation is exactly the original's with the slot-indexed columns
exchanged, which is also what the training augmentation `train.bfSwapProb` does to a sample: the suite checks that
augmentation against a real seat swap.

## 5. Predictions, written before the full scoring (2026-12-23 01:25)

Written before any network was scored on the assembled suite. During development six positions of a trial build were
scored once with step 258,000 to test the tool (raw and 96 simulations; all four policy positions passed, the three
value signs were right); nothing else was known.

| Quantity | Prediction |
|---|---|
| A random option, policy categories | 50% to 65% of positions pass |
| Step 258,000, raw policy | forced-win and avoid-loss at least 90%; dominated at least 85%; value signs at least 95% |
| Step 258,000, 96 simulations | forced-win at least 97%, avoid-loss at least 95%; dominated NOT better than the raw policy, 85% to 95% (the search overturns a right prior on near-equal options: the Irelia pilot saw 3 of 24) |
| Step 258,000, 400 simulations | forced-win and avoid-loss no worse than at 96; dominated no better than at 96 |
| Step 199,500 against 258,000 | 258,000 passes at least as many overall; the gap is small (within 3 points), larger for the raw policy than with search |
| Broken on purpose: 1 simulation | about the raw policy's score, not better |
| Broken on purpose: the value negated, 96 simulations | forced-win and avoid-loss below the random option's score; the search's value sign wrong on nearly every won and lost position |
| No network (uniform priors, value 0), 96 simulations | forced-win above random (the search finds finished games by itself), dominated about random |
| Mirrors | mean value change at most 0.03; at least 95% within 0.1 with the same top option |
| Same run twice | identical choices |
| Fast subset, one checkpoint, raw + 96 simulations, 4 processes | under two minutes of scoring, plus the servers' start |

## 6. The suite as built (2026-12-23)

406 positions and 200 mirrored pairs, from 312 of the 1,349 recorded games (`data/position-suite/suite-v1.json.gz`,
153 KB; the decklists travel with the file).

| Category | Positions | In the fast subset | A random option passes |
|---|---|---|---|
| `forced-win` | 131 | 14 | 52% |
| `avoid-loss` | 73 (27 with every passing option certain to survive, 46 with one that survives in some world; 7 have an option the proofs left unsettled) | 14 | 57% |
| `dominated` | 84 (41 "ready up to 2 runes": 40 asked by Curator of the Sands, 1 by Battle Preparations; 40 Blade Dancer's re-arm; 2 Hard Bargain; 1 Valley of Idols) | 10 | 50% |
| `value-won` | 60 | 6 | |
| `value-lost` | 58 | 6 | |
| mirrors | 200 | 12 | |

- **Decks.** Every one of the 20 pool decks is the decider in at least two policy positions, three `value-won`, two
  `value-lost` and two mirrors. The spread is uneven where the game makes it so: 80 of the 84 dominated answers belong
  to two cards (Nasus's legend Curator of the Sands, Irelia's legend Blade Dancer; at most 40 of one card's prompt are
  kept), Ezreal has no `forced-win` position, Akali and Lillia no `avoid-loss`.

  | Deck (the decider) | forced-win | avoid-loss | dominated | value-won | value-lost | mirrors |
  |---|---|---|---|---|---|---|
  | home-azir | 3 | 3 | 1 | 3 | 3 | 8 |
  | home-mordekaiser | 6 | 2 | 0 | 3 | 3 | 11 |
  | home-rek-sai | 7 | 5 | 0 | 3 | 3 | 13 |
  | home-vex | 5 | 1 | 0 | 3 | 3 | 6 |
  | pool-akali | 5 | 0 | 0 | 3 | 3 | 6 |
  | pool-evelynn | 6 | 2 | 0 | 3 | 3 | 11 |
  | pool-ezreal | 0 | 2 | 0 | 3 | 3 | 7 |
  | pool-fiora | 7 | 5 | 1 | 3 | 3 | 7 |
  | pool-irelia | 9 | 6 | 40 | 3 | 3 | 18 |
  | pool-kai-sa | 11 | 2 | 0 | 3 | 3 | 11 |
  | pool-kennen | 5 | 2 | 0 | 3 | 3 | 14 |
  | pool-kha-zix | 8 | 3 | 0 | 3 | 3 | 16 |
  | pool-lillia | 4 | 0 | 1 | 3 | 3 | 10 |
  | pool-master-yi | 5 | 4 | 0 | 3 | 2 | 7 |
  | pool-nasus | 8 | 5 | 40 | 3 | 3 | 16 |
  | pool-orianna | 2 | 6 | 0 | 3 | 3 | 5 |
  | pool-ornn | 17 | 5 | 0 | 3 | 2 | 8 |
  | pool-rengar | 9 | 11 | 1 | 3 | 3 | 16 |
  | pool-sett | 2 | 4 | 0 | 3 | 3 | 2 |
  | pool-viktor | 12 | 5 | 0 | 3 | 3 | 8 |
  | all | 131 | 73 | 84 | 60 | 58 | 200 |

- **Where they come from.** Policy positions: 144 from the raw-policy games, 121 from the sampled-policy games, 23
  from the self-play-search games; 153 from games played by step 258,000 and 135 by step 199,500. Half of them are
  main-phase decisions (144); the rest are "you may" prompts (52), card choices (43), showdown and chain windows (28),
  targets and destinations (21).
- **How many decisions it took.** The miners proved something about 2,769 decisions (most of them "every option
  loses" or "every option wins") and found a dominated answer at 181; the final selection is 417 of them, and the
  file holds the 406 that verified (section 4.3).
- **Mirrors as a check of the engine and the encoder.** Of 205 decisions tried, 200 gave an observation that is
  exactly the original with the slot columns exchanged, so the engine plays the same game from either seat and the
  augmentation `train.bfSwapProb` relabels a sample the way a real seat swap does. The other 5 are an encoder finding
  (section 8, item 8).

## 7. Results

Step 199,500 and step 258,000 of epyc-3, CPU inference (fp32), the run's eval search (`evalSearch` of
`runs/epyc-3/resolved.json`: Gumbel root, `knownCards` on) at 96 and 400 simulations, the run's move filters. One
search per position, no noise. "Raw policy" is the policy's top option. 400 simulations were run on the policy
categories only.

**Policy tests: positions passed.**

| Setting | forced-win (of 131) | avoid-loss (of 73) | dominated (of 84) | All (of 288) |
|---|---|---|---|---|
| A random option (expected) | 68.5 | 41.6 | 42.3 | 152.4 |
| Step 199,500, raw policy | 125 | 70 | 78 | 273 |
| Step 199,500, 96 simulations | 127 | 71 | 73 | 271 |
| Step 199,500, 400 simulations | 128 | 71 | 72 | 271 |
| Step 258,000, raw policy | 125 | 69 | 79 | 273 |
| Step 258,000, 96 simulations | 127 | 70 | 72 | 269 |
| Step 258,000, 96 simulations, second search seed | 127 | 70 | 79 | 276 |
| Step 258,000, 400 simulations | 127 | 71 | 76 | 274 |
| *Broken on purpose (step 258,000):* | | | | |
| 1 simulation | 125 | 69 | 79 | 273 |
| the value negated, 96 simulations | 120 | 67 | 53 | 240 |
| no network (uniform priors, value 0), 96 simulations | 113 | 70 | 5 | 188 |

- **More search seeds on the dominated category** (96 simulations, six seeds for each net): step 258,000 passes 72,
  79, 78, 76, 77, 77 of 84 (mean 76.5; raw policy 79); step 199,500 passes 73, 73, 70, 74, 74, 71 (mean 72.5; raw
  policy 78).
- The failed positions of every row are listed by the tool (`--fails`); `show <id>` prints one.
- The fast subset (38 policy positions): step 258,000 30 raw and 32 at 96 simulations; step 199,500 30 and 34; a
  random option 15.7. Its 12 mirrors pass for both nets; the networks' own value has the right sign on 18 of its 20
  won positions and on its 6 lost ones.
- The rows were scored while the file still held the five positions taken out in section 4.3. A position's search
  depends on nothing but the position, the simulation count and the seed, so the counts here are those of the final
  file (`tools/position-suite.ts report` on the stored rows).

**Value sign and mirrors.** The value has to be positive on the 191 positions that are won for certain (the 131
`forced-win` and the 60 `value-won`) and negative on the 58 that are lost for certain. A mirror passes when the value
moves by at most 0.1 and the top option stays the same; mirrors score the network's own answer, with no search.

| Whose value | Won positions with a positive value (of 191) | Lost positions with a negative value (of 58) | Mirrors passed (of 200), mean value change |
|---|---|---|---|
| Step 199,500: the network's own value | 179 | 56 | 192, 0.019 |
| Step 199,500: the search's value, 96 simulations | 190 | 58 | |
| Step 258,000: the network's own value | 179 | 57 | 183, 0.024 |
| Step 258,000: the search's value, 96 simulations | 189 | 58 | |
| *Broken on purpose (step 258,000):* | | | |
| the search's value, 1 simulation | 183 | 57 | |
| the value negated: what the search is given | 12 | 1 | |
| the value negated: the search's value, 96 simulations | 170 | 47 | |
| no network: the search's value, 96 simulations | 160 | 56 | |

The raw rows of every run are in `~/position-suite/results/` (`main`, `main-values`, `main400`, `seed2`, `dom-seed3`
to `dom-seed6`, `dom-detail`, `detail-wins-seed1` to `3`, `v2-1sim`, `v2-negvalue`, `v2-uniform`, `fastF1`, `fastF2`,
`fastF199`, and `twin-*` for section 10). The scripts that produced the counts of sections 6 to 10 from them are in
`~/position-suite/` (`final-numbers.py` for the file as committed; `analyse.py`, `seeds.py`, `detail.py`,
`twincmp.py`), the probes of section 8 in `~/position-suite/probe/`.

### 7.1 The predictions of section 5 against what happened

| Prediction | What happened | |
|---|---|---|
| A random option passes 50% to 65% of the policy positions | 52.9% (152.4 of 288) | held |
| Step 258,000, raw policy: forced-win and avoid-loss at least 90%, dominated at least 85%, value signs at least 95% | 95.4%, 94.5%, 94.0%; value signs 93.7% on won positions (179 of 191), 98.3% on lost | held, except the value of won positions |
| Step 258,000, 96 simulations: forced-win at least 97%, avoid-loss at least 95%; dominated not better than raw, 85% to 95% | 96.9% (127 of 131), 95.9% (70 of 73); dominated 85.7% to 94.0% over six seeds (mean 91.1%), against 94.0% raw | forced-win one position short; the rest held |
| 400 simulations: forced-win and avoid-loss no worse than at 96; dominated no better than at 96 | 127 and 71 (no worse); dominated 76 with its one seed, inside the range of the six 96-simulation seeds (72 to 79, mean 76.5) | the first held; the second held as far as one seed can say |
| Step 258,000 passes at least as many as 199,500; the gap is within 3 points, larger raw than with search | equal as raw policy (273 each); 269 against 271 at 96 simulations, 274 against 271 at 400. Over six seeds each, the dominated category alone: 76.5 against 72.5 of 84 at 96 simulations | the gap is small as predicted; "larger raw than with search" was wrong: the raw policies are equal, and the one difference that shows is in the search (section 8, item 6) |
| 1 simulation: about the raw policy's score, not better | the same 273, the same failed positions | held |
| The value negated: forced-win and avoid-loss below a random option; the search's value sign wrong nearly everywhere | 120 of 131 and 67 of 73, far above random; dominated 53 of 84; 240 of 288 overall against 269 to 276; the search's value still has the right sign on 170 of 191 won and 47 of 58 lost positions | wrong. A search finds a finished game by itself, so a broken value costs little where the proof ends in a won or lost game and most where no game ends in the tree (dominated) |
| No network: forced-win above random, dominated about random | forced-win 113 of 131, avoid-loss 70 of 73; dominated 5 of 84 | the first held; the second was wrong for a reason worth knowing: with no values every option ties, a tie goes to the first option listed, and the first option listed is usually the dominated one ("Yes", "(none)") |
| Mirrors: mean value change at most 0.03; at least 95% within 0.1 with the same top option | 0.024 and 91.5% for step 258,000; 0.019 and 96% for step 199,500 | the mean held; the 95% held for step 199,500 only |
| The same run twice gives identical choices | 112 rows identical, values bit for bit | held |
| Fast subset under two minutes of scoring plus the servers' start | 54 to 56 seconds plus 3 | held |

So the suite tells a broken setting from a working one (188 and 240 against 269 to 276 of 288, a random option
152), is not passed by chance, and repeats exactly. Two limits showed as well:

- **Little room at the top.** Both nets already pass 95% of the policy tests as raw policy (273 of 288), so the suite
  is a check that a change did not break something provable, not a measure of how much better a setting is. 1
  simulation is "broken" only in the sense that it adds nothing: it scores exactly what the raw policy scores, and 96
  and 400 simulations score within a few positions of it in both directions.
- **One search seed is not enough to compare two search settings.** The same net and setting moved by seven positions
  in the dominated category between seeds (72 to 79). A difference of a few positions is noise unless it holds over
  several seeds (`--seed`) or it is the same positions failing (which the tool lists).

### 7.2 How long it takes

- **The fast subset** (50 positions and 12 mirrors; raw policy and 96 simulations; one checkpoint; 4 scorers and 4
  single-thread CPU servers at nice 19, with the live run using the machine): **about one minute** from start to
  report (58 to 60 seconds in three runs: 3 for the servers to load, 54 to 56 of scoring, 165 process-seconds of
  search).
- **It repeats exactly.** Two runs of the fast subset gave the same 112 rows, choice for choice and value for value,
  bit for bit, and the same as the rows of the full run made hours earlier on other servers. So did a re-run of the
  dominated category at 96 and 400 simulations for both nets (336 rows).
- **Everything** (raw policy and 96 simulations): about 5 minutes a checkpoint on 5 scorers (3.0 s a position at 96
  simulations, with 51 network evaluations). 400 simulations on the policy positions: 16 minutes a checkpoint (15 s a
  position, 226 evaluations). Both were measured when the file held five more positions.
- Re-verifying the whole suite (`verify.ts`, after an engine change): about 6 minutes on 10 processes.

## 8. Findings about the current nets and search (reported, not fixed)

Counts are over the whole suite; "the search broke" means the policy's top option passed and the search's choice did
not, on the same position.

1. **On dominated answers the search is worse than the policy it starts from.** Raw policy: 79 of 84 (step 258,000)
   and 78 (step 199,500). At 96 simulations, over six search seeds each, step 258,000 passes 72 to 79 (mean 76.5),
   never more than its raw policy, and step 199,500 passes 70 to 74 (mean 72.5). Position by position, one seed's
   searches break 3.2 right priors and repair 0.7 for step 258,000 (19 and 4 over the six seeds), and break 7.3 and
   repair 1.8 for step 199,500 (44 and 11). More simulations do not cure it: at 400 (one seed) the search broke 5 and
   repaired 2 (258,000), 9 and 3 (199,500).
   - **Which positions break changes with the seed, with one exception.** For step 258,000 it is 9 different positions
     over the six seeds, 4 of them with one seed only (21 and 10 for step 199,500). `dom-46c763` breaks with every
     seed, for both nets, at 96 and at 400 simulations: Irelia against Rengar, turn 8, a showdown at Seat of Power, one
     rune ready, Blade Dancer ready and nobody able to act; the search answers "Pay [1] to ready Blade Dancer?" with
     Yes, against a prior of 79% (71% for step 199,500) on No.
   - **By prompt** (right answers: raw policy, then the mean of the six seeds at 96 simulations). Blade Dancer's re-arm
     with the legend ready and nobody able to act: 38 of 40, then 36.2 (step 258,000); 37, then 34.0 (step 199,500).
     "Ready up to 2 runes" answered with fewer: 40 of 41, then 39.0; 40, then 37.0. This is the Irelia pilot's
     observation (the search erred in 3 of 24 constructed positions) on positions taken from games.
   - **What the search saw** (the per-option values of the seed-1 searches, `~/position-suite/results/dom-detail`).
     The dominated answer and the one that dominates it lead to the same position but for a rune or two, yet the
     search's values for the two differ by 0.06 on average at 96 simulations and by 0.05 at 400, for both nets and in
     either direction: the dominated answer has the higher value in 24 of the 84 positions (step 258,000) and 22 (step
     199,500) at 96 simulations, in 19 and 23 at 400. The root's rule then weighs that difference heavily. It adds
     (`cVisit` + the most visits) x `cScale` x (value + 1) / 2 to each option's logit (`src/ai/selfplay/mcts.ts`;
     `cVisit` 50, `cScale` 1): with two options at 96 simulations that is 49 per unit of value, so a difference of
     0.027 in value outweighs a prior of 79% against 21%; at 400 simulations it is 125 per unit and 0.011 is enough.
     Where the search took a dominated answer it had valued it higher than the right one in 10 of 12 positions (step
     258,000) and 8 of 11 (step 199,500); the rest are positions the raw policy already gets wrong. The priors the
     search overturned over all seeds gave the dominated answer 13% to 38% (step 258,000) and 3% to 49% (step 199,500).
2. **Both nets' policies pay Hard Bargain's tax when the spell is countered anyway.** Two positions (the opponent's
   Hard Bargain with its Repeat paid asks for [2] twice and the player can pay once): the policy gives "pay" 89% and
   96% (step 258,000), 81% and 96% (step 199,500): 2 Energy for nothing. The search declines some of the time: at 96
   simulations in 2 of 12 searches for step 258,000 (two positions, six seeds) and in 3 of 12 for step 199,500; at 400
   simulations (one seed) in one of the two positions and in both.
3. **Certain losses chosen.** At 96 simulations step 258,000 picks an option that loses for certain in 3 of 73
   positions, step 199,500 in 2 (raw: 4 and 3); the policy prefers the losing option by 62% to 81% in each and the
   search does not correct it. The per-option values of three seeds (`~/position-suite/results/detail-wins-seed*`)
   show why in two of them: the search does not find the opponent's forced win.
   - `loss-17c872` (Master Yi against Fiora, who is one hold from winning on both battlefields): Rengar played to Valley
     of Idols, a certain loss, where Rengar to Power Nexus is certain to survive the hold. Both nets, raw, 96 and 400
     simulations, every seed. After 31 visits the search values the certain loss at -0.61 (step 258,000) and 0.00 (step
     199,500), above every option that is not one (-0.7 to -0.9; -0.4 to -0.8); after 132 visits at -0.76 and -0.52,
     still above them. Its true value is -1.
   - `loss-0b1d30` (Fiora's "kill a unit or gear" in the combat that decides the game): five of six targets lose for
     certain; both nets pick one of the five at every setting and seed. At 400 simulations the chosen certain loss is
     valued -0.5 to -0.8 and the one target that is not a certain loss -0.84 to -0.91.
   - `loss-e2bc17` (Rek'Sai's Trifarian Captain: which card to reveal and draw): step 258,000 takes a card that loses
     for certain, raw and at 96 simulations with every seed (at 400 it takes the other). Every option is valued -1.00
     here: the net holds the game for lost and the prior (40% against 38%) decides.
   - `loss-65eeb8` is the one the search repairs: the opponent's Time Warp is on the chain, passing loses for certain,
     and the policy passes with 88% (value +0.93). The search values passing at -0.7 and the answer at +0.7; both nets
     answer it at 96 and 400 simulations with every seed.
   - What a fail means here: a passing option is only shown not to be a certain loss within the horizon (section 2).
     In the first three positions the search values the options that are not certain losses as lost too (-0.4 to
     -1.0), so these are choices that are never better, in positions that may be lost anyway; they are not shown to be
     the move that lost the game.
4. **Certain wins passed up.** At 96 simulations both nets miss 4 of 131 (raw: 6 each).
   - Three are shared and survive every setting and seed, and in all three the net is winning anyway (the search's
     value of the position is +0.93 to +0.99): `win-0d0dc3` and `win-540ed2` (another unit is played, or the turn is
     ended, with the game-winning move available) and `win-d85476` (Charm's destination: 98% on moving the enemy unit
     to the battlefield it already stands on, which wastes the spell; the search values the winning destination +0.90
     and the wasted one +0.93). In `win-0d0dc3` step 258,000's search values the winning move at +1.00 (0.997 after 36
     visits) and still plays the move with the 96% prior, valued +0.99: where everything is nearly +1 the prior decides.
   - The fourth is the search's own doing: `win-de10e6`. Time Warp wins (the extra turn's hold is the eighth point) and
     the policy has it at 90% (step 258,000) and 82% (step 199,500). The search plays End turn or Steel Paws' ability
     instead with two of three seeds at 96 simulations and one of three at 400 (step 258,000), and with one of three at
     96 and none at 400 (step 199,500). It values the Time Warp branch at +0.27 to +0.60 after 40 to 166 visits; the
     true value is +1. Two things combine (the probes are in `~/position-suite/probe/`). In 216 of 300 worlds
     dealt the way the search deals them the opponent holds a reply to Time Warp (Life from Stone), so the line is
     deeper than in the recorded game, where every step after Time Warp is forced up to Targon's Peak's end-of-turn
     prompt. And along that line the net cannot see the extra turn that is queued (item 5): at that prompt, where
     every answer wins on the spot, its value for the winner is -0.59 (step 258,000) and -0.38 (step 199,500). A search
     started at that prompt finds the win at once (+0.98).
5. **The value of a won position is negative in 12 of 191 cases, for each net** (5 are the same positions, 7 are each
   net's own), and strongly so in half of them (step 258,000: -0.99, -0.93, -0.89, -0.88, -0.84, -0.78). All but one
   of the 12 are `forced-win` positions, where the win has to be found. The search's value at 96 simulations is right
   in all but 2 (step 258,000) and all but 1 (step 199,500). Lost positions are almost always valued as lost (57 of 58
   and 56 of 58).
   - The worst case has a cause in the inputs: `win-cf5e06`, value -0.99. The player has resolved Time Warp and wins by
     ending the turn (the extra turn's hold). **A queued extra turn is not in the observation**: `ex.extraTurns` is read
     nowhere in `src/ai/encode`. The net sees an ordinary end of turn with the opponent to move next.
   - The other five strongly negative ones are positions where both players have 7 points, the opponent holds a
     battlefield, and the decider's win takes three to seven of its own moves in a row:
     lines through Guardian Angel (`win-d500cb`, `win-dbd035`, `win-c14a7d`) and through Bellows Breath (`win-08dc85`,
     `win-ebeb32`). The net values the position as lost and does not see its own win this turn.
   - Neither net is the better one here. Step 258,000 values three positions at -0.78, -0.55 and -0.46 where step
     199,500 has +0.43, +0.82 and +0.81; step 199,500 has seven of its own (-0.86 to -0.31) where step 258,000 has
     +0.54 to +0.96.
6. **The two nets can hardly be told apart on this suite.** 273 of 288 policy tests each as raw policy; 269 against
   271 at 96 simulations and 274 against 271 at 400, inside the spread between two search seeds (269 and 276 for the
   same net). Value signs: 179 of 191 each. One difference holds over several seeds, and it is in the search, not in
   the policy: at 96 simulations the older net takes a dominated answer more often (item 1: 72.5 of 84 right over
   six seeds, each between 70 and 74; the newer net 76.5, between 72 and 79; seed by seed the newer net is ahead in
   five of the six). That is two prompts of two legends. The suite does not measure strength; it says that 58,500
   steps did not change how often the provable things come out right as raw policy.
7. **Seats exchanged: the newer net is the less symmetric one.** The value moves by 0.024 on average for step 258,000
   (median 0.009, 12 of 200 by more than 0.1, the largest 0.36: -0.15 in one seat and +0.21 in the other) and by 0.019
   for step 199,500 (5 of 200 over 0.1, largest 0.22). The top option changes in 5 and 3 of 200. Both train with
   `bfSwapProb`; the mirrored observation differs from the original only in the slot columns and the order of two rows.
8. **Encoder: an object id reaches the network through `counter:other`.** The engine's `clockwork` counter on a gear
   that Lady of Clockwork turned into a unit holds the legend's object number (1 in seat 0, 58 in seat 1), and
   `src/ai/encode/obs.ts` adds every counter other than buff and xp into `counter:other`. The same Orianna position
   gives 0.6 in one seat and 1.0 in the other on that row (5 of 205 mirror candidates, all with pool-orianna; the
   suite leaves them out of its mirrors). Kept as a todo test in `tests/ai/position-suite/suite.test.ts`.
9. **No engine bug was found.** The miners replayed 1,349 games and ran several million engine steps in worlds with
   exchanged hidden cards without an engine error, and 200 of 200 mirrored games agree with their originals at every
   step up to the sampled decision (legal mirrored action, same random-number state, same zone sizes).

Candidates these point at, named only: the search's handling of near-equal options at the root (item 1, S13 of the
2026-12-21 review), an input for the queued extra turn (item 5) and a seat-free `counter:other` (item 8), both schema
changes. The suite gives each a test that runs in minutes.

## 9. What was not verified, and what a pass does not mean

- **The opponent's options come from the factored layer.** The bare rune abilities are hidden for both players and
  identical options are merged, as in self-play (`docs/ai/selfplay-action-filters.md` sections 1 and 6); a proof is
  over that move set. An opponent play that needs two particular hidden cards in hand at the same moment (not one after
  the other) is covered only when a constructed world happens to hold both.
- **Abilities that act from a hidden zone without being played** are not modelled beyond what the re-dealt and
  full-information checks would catch. The poorer-twin audit lists them; none was met.
- **`forced-win` fails are not proved mistakes** (section 2), and `avoid-loss` counts an unsettled option as a pass.
  46 of the 73 `avoid-loss` positions rest on "survives in at least one world" for their passing options, which is
  enough for "never better than" and no more.
- **`dominated` rests on one sentence that the engine does not prove**: more Energy is never worse. Two caveats of
  the poorer-twin audit apply unchanged (looking poorer than one is; the automatic payer choosing differently with one
  more rune exhausted). The play-on check found no counter-example in 6 random continuations of each position.
- **Horizons are short.** "Certain to survive" means to the end of the opponent's next Beginning Phase or of their
  turn; the opponent may still win later in their turn.
- **The positions are not the live run's.** They come from games the two nets played here, mostly without search
  (265 of the 288 policy positions), so they are sloppier than a 96-simulation game: more positions with a blunder on
  offer, which is the point, but not a sample of what the net meets on the website.
- **CPU inference in fp32**, where the live run serves bf16 on the GPU: the weights are the same, the floats are not,
  and a close choice can differ.
- **One search seed per position** for the tables (two for step 258,000 at 96 simulations; six for each net on the
  dominated category, which moved by up to seven positions between seeds). `forced-win` and `avoid-loss` gave the
  same counts with both seeds of step 258,000; three seeds were run on the nine positions of items 3 and 4 only.
- **Mirrors score the network's own answer only**, not a search (two searches of a position and its mirror draw
  different worlds).
- **The full repo suite was not run** for this branch: no file under `src/` changed. `npx tsc -p .` reports only the
  three errors this checkout already has (the missing `sharp` package). The two new test files pass (8 and 6 tests,
  1 todo).

## 10. First use: two changes that are waiting (2026-12-23)

To try the tool on a real question, the suite was run on the two options of `feat/poorer-twin-filter` (commit
b0d1959, not merged): `search.sameWorlds` (within a halving phase, simulation k of every root candidate is dealt the
same world) and `env.hidePoorerTwins` (an answer that leaves another answer's position with less Energy is not
offered). The runs used an exported copy of that branch with this suite's tools added (`~/position-suite/twin-src`,
`campaign4.sh`; results in `~/position-suite/results/twin-*`); no branch or checkout was touched. Predictions were
written before the first run (`~/position-suite/results/twin-PREDICTION.md`).

**The dominated category (84 positions), 96 simulations, six search seeds for each net: positions passed.**

| | Step 258,000 | Step 199,500 |
|---|---|---|
| Raw policy | 79 | 78 |
| Today's search | 76.5 (72 to 79); 3.2 right priors broken per seed | 72.5 (70 to 74); 7.3 broken per seed |
| `search.sameWorlds` | 77.3 (74 to 79); 2.3 broken per seed | 75.7 (75 to 78); 4.2 broken per seed |
| `env.hidePoorerTwins`, raw policy | 81 | 80 |
| `env.hidePoorerTwins`, 96 simulations (one seed) | 77 | 76 |

- **The branch's code with both options off gives today's rows exactly** (84 of 84 choices and values: seeds 1 and 2
  for step 258,000, seed 1 for step 199,500). The options are inert when off, on these searches.
- **`sameWorlds` helps the older net and not visibly the newer.** For step 199,500 every one of the six seeds is above
  every seed of today's search (75 to 78 against 70 to 74). For step 258,000 the two ranges overlap and the means
  differ by less than one position. Neither net reaches its raw policy on average. By prompt (mean right answers):
  rune choices 39.0 to 38.8 of 41 for the newer net and 37.0 to 38.7 for the older; Blade Dancer's prompt 36.2 to 36.8
  of 40 and 34.0 to 35.2. `dom-46c763` still breaks with every seed for both nets. The search's values for the two
  answers stay as far apart as before (0.06 on average); the dominated answer has the higher value in 17 of the 84
  positions on average for the newer net (24 with today's search, one seed) and in 23 for the older (22). On the other
  policy categories (one seed) it changed nothing for step 258,000 (127 and 70, the same positions) and repaired
  `win-de10e6` for step 199,500 (128 and 71).
- **`hidePoorerTwins` hides the dominated answers in 42 of the 84 positions**: all 40 of Curator of the Sands and both
  Hard Bargain prompts, which then pass by construction. It hides nothing at Blade Dancer's prompt (by design: that
  branch's doc explains why the filter must not judge it), at Battle Preparations' rune choice (`dom-204e71`, listed
  there as out of scope: both nets ready the Calm rune that is already ready together with one Order rune, where two
  exhausted Order runes could be readied) or at Valley of Idols'. Blade Dancer's 40 positions are answered exactly as
  without it, the same choices and values row for row. Search time on these positions was about 1.2 times today's
  (409 s against 339 s for step 258,000; one measurement each, on a machine in use).
- **What the suite got out of it.** The prediction "every rune position passes by construction" failed, and looking
  for the reason found the five Targon's Peak positions that did not belong in the suite (section 4.3).

| Prediction (written first) | What happened | |
|---|---|---|
| The branch's code with its options off gives today's rows | every row, both nets | held |
| `sameWorlds`: right priors broken per seed fall by at least a third for both nets | 19 to 14 over the six seeds (26%) and 44 to 25 (43%) | held for the older net, short for the newer |
| `sameWorlds`: rune choices gain more than Blade Dancer's prompt, and reach all but one on average | newer net: runes 39.0 to 38.8, Blade Dancer 36.2 to 36.8; older: 37.0 to 38.7 and 34.0 to 35.2 | wrong for the newer net; "all but one" reached by neither |
| `sameWorlds`: step 199,500 does not reach its raw policy | 75.7 against 78 (one seed at 78) | held |
| `hidePoorerTwins`: every rune position passes by construction; Blade Dancer's 40 untouched | 40 of the then 46 rune positions are reached (not Targon's Peak's five, since removed, nor Battle Preparations'); Blade Dancer's 40 untouched | half wrong, usefully |
| `sameWorlds` on `forced-win` and `avoid-loss`: within 2 positions of today's search | identical for step 258,000, one more `forced-win` for step 199,500 | held |

What this is and is not: 84 positions, 80 of them two prompts, six seeds of the search on the same positions. It
shows where each option acts and where it does not. It is not a match and says nothing about strength; that branch's
own gate for `sameWorlds` is the S13 test of the 2026-12-21 review.

## 11. Carried over the engine audit (2026-12-23, job J2): `suite-v2.json.gz`

The engine audit of December 2026 changes the rules (14 fixes; `docs/engine-audit-2026-12.md`), and two of them move
a choice earlier: the unit a Quick-Draw gear attaches to and Abandoned Hall's unit are chosen as the trigger goes on
the chain, not when it resolves. A recorded game that played such a card then no longer replays: the engine waits for
an answer where the recording has another action. On the audit's engine 128 of the 406 positions and 29 of the 200
mirrors could not be rebuilt at all, and `tests/ai/position-suite/suite.test.ts` failed (the fast subset did not
replay). `verify.ts` stops at the first such game, so it could not say which.

`tools/position-suite/carry.ts` goes through every game, keeps what still stands and lists the rest:

```bash
RIFTFORGE_SCHEMA=2 node --import tsx tools/position-suite/carry.ts --from data/position-suite/suite-v1.json.gz \
  --out /tmp/carried.json.gz --repair --report /tmp/carried.json          # which positions are still the recorded ones
RIFTFORGE_SCHEMA=2 node --import tsx tools/position-suite/verify.ts --suite /tmp/carried.json.gz --shard k/10 --out /tmp/verify-k.jsonl   # every proof again
RIFTFORGE_SCHEMA=2 node --import tsx tools/position-suite/carry.ts --from data/position-suite/suite-v1.json.gz \
  --out data/position-suite/suite-v2.json.gz --repair --drop /tmp/verify-0.jsonl,...                         # the file
```

- **What "still stands" means.** The game replays to the position's ply and the decision is the recorded one: the
  same decider, the same options in the same order, the same fingerprint (`positionPrint`). That is `verify.ts`'s
  own first step. Then `verify.ts` proves every claim again on the new engine, from the state the replay gives, from
  re-dealt worlds and with full information (section 4.3).
- **`--repair`.** Where a recorded action is refused because the engine is waiting for a choice, the same player's
  next recorded `choose` that is a valid answer there is moved up to that point, and the replay goes on. This is the
  recorded game with the Quick-Draw or Abandoned Hall answer given where the new rules ask for it. Whether it rebuilt
  the recorded position is decided by the same test as without it, and by the proofs. A position's claim is about the
  state, not about how the game reached it; a wrongly moved answer gives another fingerprint and the position is
  dropped. The file holds the action lists as replayed, and a position's `ply` follows.
- **Result.** `suite-v2.json.gz`: **359 of 406 positions and 191 of 200 mirrors**, from 283 of 312 games. Without
  `--repair` it would be 278 and 171. In 73 of the 283 games an answer was moved (140 answers); 91 of the 359 positions
  and 44 of the 191 mirrors are in those games. `verify.ts` at its default budget passed 359 of the 363 that replayed;
  the other four (`win-b1ef08`, `win-24af9d`, `win-28f06d`, `win-bf7f3f`: a "no certain win after this option" that
  the search did not settle in 2,500 steps) do verify with `--budget 12000` and are left out all the same, so that a
  default `verify.ts` run on the file is clean.

  | Category | v1 | v2 | | Fast subset | v1 | v2 |
  |---|---|---|---|---|---|---|
  | `forced-win` | 131 | 108 | | positions | 50 | 46 |
  | `avoid-loss` | 73 | 68 | | mirrors | 12 | 12 |
  | `dominated` | 84 | 79 | | | | |
  | `value-won` | 60 | 54 | | | | |
  | `value-lost` | 58 | 50 | | | | |

  By the decider's deck (v1 to v2): Orianna 14 to 6, Irelia 61 to 49, Mordekaiser 14 to 9, Nasus 59 to 56, Rengar 27
  to 24, Viktor 23 to 20, Rek'Sai 18 to 16, Evelynn 14 to 12, Fiora 19 to 17, Lillia 11 to 9; Azir, Kennen, Kha'Zix,
  Ornn and Sett lose one each; Vex, Akali, Ezreal, Kai'Sa and Master Yi none. Every deck still decides in at least six.
- **Why the other 47 went.** 39 are in games that still do not replay after the repair (a later action is refused:
  the order of passes differs once a choice is made earlier, or a play is no longer legal), 2 stood right before an
  answer that was moved up, 2 replay to a decision with other options, and 4 are the unsettled proofs above. The
  report lists each one with its reason (`~/riftforge-evidence/2026-12-23/j2/suite/carried-final.json`).
- **Ids and the fast marks are unchanged,** so rows scored on v1 with the old engine can be compared with rows
  scored on v2 with the new one on the 359 common ids. Totals over the whole file cannot: v2 is a subset.
- **`SUITE_FILE` is now v2.** `suite-v1.json.gz` stays in the folder for an engine from before the audit (`main` up
  to 0b1e972); it does not replay on this one.
- **Tests:** `suite.test.ts` has three for `carry.ts`: on this engine it keeps every fast position and mirror and
  moves nothing; a position with another fingerprint or other options is dropped with the reason; an answer placed one
  action late in a suite game is refused without `--repair` and moved back with it, giving the original action list.
- **Not done.** Nothing was mined or added, so the suite is smaller. Refilling it needs games played under the new
  rules (`gen.ts`, then `mine.ts`, `twins.ts`, `build.ts`), which is a job of its own. The todo test about Lady of
  Clockwork's counter in the observation used game `raw258-00179`, which is not in v2: the test is skipped now, the
  finding stands (`docs/open-findings.md`).
