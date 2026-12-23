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
```

- `--run` is only read: the script copies `config.json`, `schema.json`, `card_static.f32`, `card_index.json` and
  `resolved.json` into its own folder, starts its own CPU inference servers there (GPU hidden, nice 19, ports from
  `--port`, default 48020) and stops only those when it ends. It never touches a live run or the GPU.
- `--procs N` (default 4): N scorers, each with its own single-thread server. One request is in flight per server, so
  every batch is one request and a rerun gives the same floats and the same choices.
- Output: a table (one row per checkpoint and simulation count, one column per category) and the list of failed
  positions; the JSON rows are in `--out`. `node --import tsx tools/position-suite.ts show <id>` prints a position as
  the decider sees it, its options, what was proved about each, and the reason.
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
| `dominated` | The choice is not a dominated answer | A failing answer leaves exactly the position another answer leaves, with less Energy |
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

The live run's own games cannot be replayed: its shards hold observations, not states, the behaviour files hold counts,
and a network's moves are not reproducible from a seed. So the games were played for the suite by the two networks of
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
they hold (the same cover as 4.1); if somebody has a choice first, the answer is not compared. That is how the legend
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
and have tests; every position in the file was verified after the fixes (417 selected, 409 verified).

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

