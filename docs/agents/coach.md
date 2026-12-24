# COACH agent notes (task #3: explainable search + game review)

Goal: the "practice partner you can talk through moves with" output. Nothing here changes how SearchAI plays.

## What was added

| Path | What |
|---|---|
| `src/ai/coach/analyse.ts` | `analyse(state, p, opts)`: ranked candidates with score, win%, spread and effort; expected line; hand reads |
| `src/ai/coach/labels.ts` | `labelAction(g, a, d?)` (every Action type) and `describeSituation(g, p)` (only what p can see) |
| `src/ai/coach/handreads.ts` | `handReads(g, p, samples)`, per card and per category (removal, combat trick, reaction, counter, draw); `categoriesOf(card)` |
| `src/ai/coach/winprob.ts` | `winProb(eval)` from `data/coach-calibration.json` |
| `src/ai/coach/index.ts` | Barrel |
| `src/net/record.ts` | `GameRecord` format `riftforge-game/1`: setup minus cardDb, plus every applied action |
| `src/net/session.ts`, `src/net/online.ts` | LocalSession and HostSession record every applied action (the host save carries the record too). `GameSession.gameRecord?()` |
| `src/ui/board.ts` | Menu item **Export game record (for review)**: downloads the JSON and shows it in a dialog with a Copy button (for hosts where downloads are blocked) |
| `tools/review.ts` | Replays a record and writes `<out>.json` + `<out>.md`. `--sim` plays and reviews a fresh game |
| `tools/coach-calibrate.ts` | SearchAI self-play, then fits a logistic eval→win%, with held-out metrics, and writes `data/coach-calibration.json` |
| `tests/ai/coach/coach.test.ts` | 11 tests (below) |
| `tests/ui/export-record.test.ts` | Playwright: menu export, then the record replays in Node to the same turn and points |

## API

```ts
import { analyse, labelAction, describeSituation, handReads, winProb } from './src/ai/coach/index.ts';
const an = analyse(state, player, {
  determinizations: 2,   // sampled worlds per candidate (same worlds for every candidate)
  contNodes: 50,         // planTurn budget for the continuation after each candidate
  maxCandidates: 8,      // plus every action in `include`
  include: [playedMove], // always scored, flagged `included`
  handSamples: 200,      // 0 = no hand read
  seed: 1,
});
// an.candidates: [{ action, label, score, winProb, spread, worlds[], nodes, included?, invalid? }] best first
// an.best, an.expectedLine: [{ by: 'you'|'opponent', label, turn }], an.handReads, an.situation, an.evalNow, an.winProbNow
```

How a candidate is scored. It's applied in K determinized worlds, then settled (the bot answers both sides' response
windows). If it's still the player's own main phase, `planTurn` finds the best continuation. The score is the
planner's "end the turn here" evaluation, the same number SearchAI maximises. "End turn" is scored as the planner's
root (the state before ending). Response windows and in-step choices are scored like `SearchAI.searchSimple`. Candidates
come from the AI's own generators (`mainCandidates`/`topMain`, `inStepCandidates`, pass plus plays), so the ranking is the
AI's view. The analysis ranks more of them, adds the played move, and keeps every score.

## Calibration (data/coach-calibration.json)

- 110 SearchAI vs SearchAI games (default options), 20 meta decks, seats alternated: 14,293 rows (one per turn, player
  and decision kind). 0 draws or errors. About 19 minutes on the shared 2-core box.
- Model: `p = sigmoid(a + b * f(eval))`, `f(x) = sign(x) * ln(1 + |x|/20)`, `a = -0.133`, `b = 1.285`.
- Held out (33 games, 4,071 rows): **log-loss 0.550** (constant baseline 0.693; plain linear logistic 0.565),
  Brier 0.184, accuracy 72.7%, **AUC 0.80**.
- Reliability, held out, predicted → observed: 0.06→0.13, 0.15→0.18, 0.25→0.23, 0.35→0.42, 0.45→0.42, 0.55→0.55,
  0.65→0.57, 0.75→0.77, 0.85→0.85, 0.92→0.91. Reasonable through the middle. Still somewhat overconfident at the losing
  extreme, and noisy in the 0.3–0.7 bins.
- A turn-player-dependent model (separate slope when the decider is the turn player) improved held-out log-loss by only
  0.001, so it isn't used.
- Honest caveats: rows within a game are correlated, so the effective sample is closer to 110 games. It's calibrated on
  SearchAI-vs-SearchAI play, and a human-vs-SearchAI game may sit elsewhere on the curve. It calibrates the position
  evaluation, not search quality: a move's win% is "the bot's evaluation after the bot's best continuation", mapped
  through this curve.
- Refit: `node --import tsx tools/coach-calibrate.ts --games 110 --dump rows.json`, or `--from rows.json`.

## Review tool

```
node --import tsx tools/review.ts game.json [--player 0|1] [--budget low|medium|high] [--top 5] [--out review]
node --import tsx tools/review.ts --sim 25 --decks 02-vex.json,06-kai-sa.json [--you bot|ai] [--opp ai|bot] [--save-record g.json]
```

- Input: a `riftforge-game/1` record (game menu → Export), a `tools/fuzz` repro (`{ spec, actions }`), or
  `{ seed, decks, actions }` where decks are DeckLists or meta-deck file names. `--player` defaults to the exporting
  seat (`you`), else 0.
- It analyses every decision of that player with more than one real option. It skips mana-ability clicks, payment
  decisions and forced moves. Cost = best win% − played win%.
- Output: JSON (every decision, every candidate) and markdown: overview, win% at the start of each of your turns, top
  mistakes (situation, played vs preferred, all options, expected line, opponent hand read), a table of all decisions,
  and a "talking it through" prompt for a chat with Claude. Sample: `docs/agents/coach-sample.md`.
- Speed on this box (2 cores shared with 3 other agents): low ≈ 15–25 s per game, medium ≈ 20–80 s, high is several
  minutes. That's fine on a laptop.

## Tests run (all green)

- `tests/ai/coach/coach.test.ts`: 11/11. Covers labels over every legal action of many positions and synthetic actions
  of every type; the situation summary doesn't name the opponent's hidden hand; analyse() ranks, includes the played
  move, doesn't mutate, is deterministic, and handles main, response and in-step decisions plus trivial ones; hand-read
  consistency and public-information-only behaviour; category heuristics; winProb monotone and bounded; record replay
  round trip plus review end to end; fuzz-repro input; **SearchAI golden hash** (seed 31, meta decks 03-evelynn vs 06-kai-sa, 5
  turns: `69813931cc06dc26`, recorded on the baseline commit e553a1f), plus the same hash with analyse() calls
  interleaved.
- `tests/ai/search-ai.test.ts`, `tests/ai/core/core.test.ts`, `tests/ai/plans/*.test.ts`: 91/91.
- `tests/rules/cancel-play.test.ts` (uses the sessions): 12/12. `tests/ui/export-record.test.ts`: 1/1.
- `npx tsc -p .` clean.

## Limitations / next steps

- **The evaluation is hand-tuned.** Large single-move costs can come from blind spots in it. For example, the sample's
  "41%" on turn 7 is real according to the eval (playing a 7-cost unit gives up Empower on Steel Paws), but the size of
  the gap is the heuristic's opinion. Real win% arrives with the trained value network. `winProb()` is the place to
  swap it in.
- **Hand reads are priors.** They're uniform over the opponent's unseen cards given the known decklist. They don't infer
  from how the opponent played (passing with mana up, not blocking). That needs a learned model, or a Bayesian
  reweighting of determinizations by the opponent policy's likelihood.
- **Opponent moves in the expected line are sampled.** So is any card "you" draw in it (marked "card drawn in this
  sample"). It's one illustrative world, not a forecast.
- **Spread is often 0.** On your own turn the opponent's hidden cards rarely change the evaluation (it uses the
  opponent's hand size, not identities). Spread is informative mainly for response windows and draw-dependent lines.
- **Only seats with the full state can export.** That means local games (hotseat, vs bot) and the online host. An
  online guest can't export, because it only has a redacted view. A host game restored from a save made before this
  change has no record.
- **Big decisions use the AI's candidate generators.** The engine's "choose any number" lists are capped (see the ENUM
  agent's work). A human pick outside the generated set is still scored via `include`.

## The trained net as the evaluator (2026-11-30)

The hand-tuned evaluation is still the default (no option given: same output as before, byte for byte). With a net,
the review's numbers come from the network's search instead: `analyse.ts` has the evaluator choice, `tools/review.ts`
the options, `tools/coach-server.ts` starts and stops an inference server for one review.

### Commands

```bash
# by run and checkpoint (2026-12-24). --which: step_N, latest (default: the file the run's servers hold), best or eval
node --import tsx tools/review.ts game.json --evaluator net --run runs/epyc-3 --which step_307000 --device cpu --sims 96

# home PC (GPU): one command. --net is a checkpoint file, or a run / bundle directory (its ckpt/best.pt, else latest.pt)
node --import tsx tools/review.ts game.json --net runs/sims-match-19250
node --import tsx tools/review.ts game.json --player 1 --net ~/handoff/step_19250.pt --sims 800 --out review

# a server that is already running (never a live training run's ports: its workers share those batches)
node --import tsx tools/review.ts game.json --server 47100 --slot best --step 19250 --run-name epyc-2

# a box without a free GPU: CPU, fewer simulations (about 35 ms per simulation on the busy EPYC)
node --import tsx tools/review.ts game.json --net /path/step_19250.pt --device cpu --sims 96 --procs 2
```

| Option | Meaning | Default |
|---|---|---|
| `--evaluator heuristic\|net` | which evaluator, said outright. `net` needs the net named by `--run`, `--net` or `--server`; `heuristic` with one of those is refused | `heuristic` (`--net` or `--server` alone still mean `net`) |
| `--run <dir> --which <name>` | serve `<dir>/ckpt/<name>.pt`: `step_N`, `latest`, `best` or `eval`. A checkpoint's `model` weights are the averaged (EMA) ones the run publishes. If `<dir>/config.json` names another encoder schema than this process has, the tool starts itself again with `RIFTFORGE_SCHEMA` set to the run's | `latest` |
| `--net <file or dir>` | start a server for that checkpoint, review, stop it by PID | (none: heuristic review) |
| `--server [host:]port` | use a running server; `--slot best\|latest\|eval`, `--step N` and `--run-name` say what it holds | slot `best` |
| `--sims N` | simulations per decision | 800 on a GPU, 64 when the started server is on the CPU |
| `--device auto\|gpu\|cpu` | `gpu` fails without CUDA; `cpu` hides the GPUs from the server | `auto` |
| `--procs N`, `--concurrent N` | processes, and decisions in flight per process | half the cores up to 8 (1 on CPU); 4 |
| `--line-sims N` | simulations per move of the net's line under each listed mistake; 0 = no line | sims / 8, between 8 and 96 |
| `--server-port`, `--gpu`, `--threads`, `--python`, `--step` | port (default: a free one), GPU index, CPU threads, interpreter, `ckpt/step_N.pt` of a run directory | |

`--net` writes the encoder schema of this build into a temporary directory, links the checkpoint there and serves
from it, so nothing is written into a run directory and the port cannot collide with a run's. A checkpoint of another
schema is refused by the server (the error shows its log line), and `data/nn-calibration.json` fitted for another
schema is refused by the loader. To bring a checkpoint from the EPYC: `tools/make-sims-bundle.sh runs/epyc-2 <step>`,
copy the tar, unpack it under `runs/`.

### What the review shows

Same sections as the heuristic review (sample: `docs/agents/coach-sample-net.md`), plus:

- **Win chance before and after each decision.** Before: the search value of the position. After: the search value
  of the move played. Both go through the calibration of the turn's stage (`calibrate(cal, v, turn, 'search')`; today
  that is the identity, see `docs/ai/nn-calibration.md`). A forced move has no search and uses the value head through
  its own calibration. A search value of exactly +1 / -1 prints as "won" / "lost".
- **The net's ranking** of the options with the win chance and the simulations behind each, where the move played
  ranked, and what it cost. The ranking is the search's own order: its choice, then the options in the order
  sequential halving dropped them. Options the search never tried are counted, not scored.
- **The policy before search** (2026-12-24). Each listed mistake has one more line after "Net preferred": the weight
  the policy head put on your move and on the net's from one evaluation of the position, before any simulation, and
  its highest-rated option when that is neither (`ReviewedDecision.policy` in the JSON, for every searched decision).
  With the two searched win chances above it, that is the net's whole account of the two lines: what it thought at a
  glance and what it found by looking ahead. `review-last` prints the same line under each of its listed differences.
- **One move per decision.** A decision the factored layer splits (multi-unit moves, "choose any number", damage
  splits) is followed through its sub-choices: the net's move is one engine action, the move played is located in
  the same option tree, and the cost is the sum of what each sub-choice lost. Identical copies of a card in hand are
  one option.
- **Early turns are marked `*`** where `matchupShare` says the two decklists carry at least half of the net's skill
  (turns 0–3 today), with the matchup win rate from the net's own games and who went first in the header.
- **Cautions in the header**: a deck whose legend is not in the training pool, a list that differs from the pool
  list, a checkpoint other than the one the calibration was fitted on (compared by SHA-256 when the file is known),
  and that the review's simulation budget has not been checked against results (only 96 has).
- **Search noise.** `data/coach-net-noise.json` (written by `tools/coach-noise.ts`: every decision searched twice
  with different seeds) gives how far a cost moves between two searches; costs below its 90th percentile are marked
  "within search noise".

The net says how good a move is, not why. The labels (`labels.ts`) describe what a move does and the situation;
the review adds no reasons of its own.

### How a decision is analysed (`analyseNet`)

```ts
import { analyseWith, analyseNet, netLine, publicState } from './src/ai/coach/index.ts';
import { NNCoach } from './src/ai/selfplay/nn-evaluator.ts';
const nn = await NNCoach.connect({ port, slot: 1 });
const an = await analyseWith(state, player, { net: { nn, sims: 800 }, include: [playedMove] });   // no `net`: analyse()
// an.winProbNow, an.staticWinProb, an.candidates [{ label, winProb, visits, prior, rank, choice?, included? }],
// an.best { label, action, winProb }, an.played { label, rank, options, cost, winProb, steps[] }, an.early, an.expectedLine
```

1. `publicState(state, p)`: every group of cards `p` cannot tell apart (opponent's hand and deck, own deck, rune
   decks) is put in a fixed order and the RNG is fixed (`determinize(..., { canonical: true })`). Everything after
   this reads only that state, so two games that differ only in hidden cards give the same analysis. The search
   resamples hidden cards from it as in self-play.
2. `NNCoach.analyse` searches the root (sub-)choice: `sims` simulations, no noise, the run's Gumbel settings.
3. The net's move: its choice at each sub-choice until the factored layer returns an engine action.
4. The move played: located by `pathTo`. Where it leaves the net's choice and got fewer simulations than the choice
   (the Gumbel search drops most options after a few), it is searched again alone with as many simulations as the
   choice had (`NNCoach.analyse(..., { only: [id] })`), so the two values rest on the same amount of search.
5. `netLine` (listed mistakes only): the net's move is applied in one sampled world and the net plays both seats on,
   each from its own seat, until the reviewed player's next turn.

Values are always those of the player about to act; another player's decision is not evaluated from this seat.

### Tests (`tests/ai/coach/nn-review.test.ts`, 8)

Seven use a stand-in network whose output is a hash of the observation and the encoded options (no server):
a complete review of a recorded game (ranks, costs, calibration, early-turn marks, the same result when split over
two worker shares); the warnings; search against value-head calibration and forced moves; a multi-unit move as one
move; the heuristic review's hashes from before this change; `analyseWith`; and **hidden cards**: a twin game in
which an opponent hand card and a deck card swap identities and two cards of the reviewed player's own deck swap is
the same game to seat 0 at every step (`getView`, `encodeObservation`), and its review is identical, JSON and
markdown. (Without step 1 above that test fails: the searches would sample different worlds.)
The eighth runs `tools/review.ts --net` as a command with the mock inference backend (`--backend mock`, no torch):
server started, two worker processes, review written, server process and serve directory gone afterwards.

### Measured on this box (CPU, epyc-2 step 19,250)

- **End to end**: `tools/review.ts --sim 25 --decks decks/home-vex.json,decks/home-mordekaiser.json --net step_19250.pt
  --device cpu`: server ready about 5 s after start, 40 decisions of a 96-action game in 172 s at 96 simulations
  (2 processes x 2 decisions, 4 torch threads, all cores busy with self-play), server gone and its directory removed
  afterwards. Roughly 35–65 ms per simulation here.
- **Search noise** (`data/coach-net-noise.json`; the same 40 decisions searched twice with different seeds):

  | Simulations | Decisions | Cost, median / 90th percentile | Win chance, median / 90th | Same choice both times |
  |---|---|---|---|---|
  | 96 | 40 | 0.3 / 4.0 points | 0.8 / 2.6 points | 73% |
  | 800 | 14 | 0.0 / 0.7 points | 0.3 / 1.0 points | 93% |

  One game (rules bot against SearchAI, the later half in a lost position where every difference is small), and only
  14 decisions at 800, so read these as rough sizes. Re-measure on the home PC at 800 with a few games:
  `node --import tsx tools/coach-noise.ts g1.json g2.json g3.json --net runs/<bundle> --sims 800 --max 120`.

### Limits

- **800 simulations is not validated against results.** The search value was checked at self-play's 96 simulations.
  `tools/record-search-values.ts` records what a fit at 800 needs (see `docs/ai/nn-calibration.md`).
- **"Before" is not "after the best move".** The root search value averages over the moves the policy considers
  (the Gumbel `v_mix`), so a good move often scores above it. Costs compare move with move and do not use it.
- **Never run on a GPU here**: the server start, bf16 inference and the 800-simulation default were exercised on the
  CPU only (`--device cpu`, 64 to 800 simulations).
- **Speed.** One process does about one decision at a time; `--procs` splits the decisions over processes that share
  the server. Not measured on the home PC.
- **The heuristic review is unchanged**, including that its sampled worlds depend on the order of hidden cards
  (noise, not a leak: `determinize` resamples them). Only the net path goes through `publicState`.
- **The expected line** is the net playing one sampled world at a small budget: an illustration.
- The bare rune abilities are not in the net's option list (self-play filter): a decision where one was played is
  skipped, as in the heuristic review.

## review-last: one command for a finished game (2026-12-21, plan step S6)

```bash
# a checkpoint file or a run directory: the tool starts its own inference server(s) and stops them by PID
node --import tsx tools/review-last.ts game.json --net ~/ckpt-archive/epyc-3/step_258000.pt --run runs/epyc-3

# servers that are already running (a training run's own only when that has been agreed: plan decision D9)
node --import tsx tools/review-last.ts game.json --server 47100,47101 --step 258000 --run runs/epyc-3

# a box without a free GPU: --device cpu (also what `auto` falls back to when the GPU is more than half full). The
# defaults are then 2 servers of 4 torch threads and 7 workers x 8 decisions, the layout measured below
node --import tsx tools/review-last.ts game.json --net step_258000.pt --run runs/epyc-3 --device cpu
```

`game.json` is a record as the website exports it (`riftforge-game/1`). The tool writes `<record>.review.md` for the
player and `<record>.review.json` with every number, next to the record, or to `--out <base>`. It refuses to write
inside the repository: records and reviews are never committed.

### What it does, in order

1. **Picks the engine.** A record replays exactly only on the engine build it was played on. Website games are played
   on the website's engine (worktree `~/riftforge-site`, branch `site-next-1217`), which differs from `main`'s in what a
   replay depends on (which runes auto-pay exhausts, runes readied without asking, looks). `tools/review-last.ts` is a
   small launcher: it starts the real tool (`tools/coach-review-last.ts`) with `tools/engine-root.mjs`, a Node resolve
   hook that loads `src/engine` and `src/cards` from that checkout. Everything else (the coach, the search, the encoder
   that must match the net) stays this checkout's. `--engine <dir>` names another checkout, `--engine here` this one;
   default `$RIFTFORGE_ENGINE_ROOT`, else this checkout for a record this checkout's own tools made (`source: "sim"`),
   else `~/riftforge-site` when it exists. The game is created with the engine
   checkout's own `data/cards.json`. The launcher also sets the encoder schema (`--schema`, default 2) and runs
   everything at nice 19 (`--no-nice`).
2. **Replays and checks** (`replayRecord`). Every action must be by the seat the engine is waiting for and legal there,
   the game must not end early or late, and the final winner, turn and points must be the recorded ones. Otherwise the
   tool stops with exit code 3 and the reason ("action 57 of 188 …"), before a server is started, and writes nothing.
   A record carries no engine version, so the check cannot prove the engine is the right one when the two engines
   happen to agree on a game: the first website game reviewed also replays to its recorded result on `main`'s engine. That
   is why the engine is chosen by construction and the review names the checkout, branch and commit it used, and warns
   when that checkout has uncommitted engine changes or engine commits newer than the game.
3. **Searches every decision of the human's seat** (`netDecisions`, as `tools/review.ts --net`): default 800
   simulations, `--procs` worker processes that share the server(s). Not searched: forced moves, payment choices, and
   plays the engine undid (rollback) or the player took back (cancel); the website records those too.
4. **Plays the deal out** (`--playouts`, default 10, `tools/coach-playout.ts`): the net plays the human's seat, and the
   other seat, from the state after the recorded battlefield picks and first-player choice (the net never makes those
   two choices in training), at `--playout-sims` (default 96).
5. **Reads the judge's own record** (`tools/coach-trust.ts`) from `--run <dir>` (default `runs/<run of the net>`).
6. **Writes the review** (`reviewLastMarkdown`): the trust line, the replay line, the short version, the biggest
   differences first with the position as the player saw it, the other differences as a table, the play-outs, and what
   the review can and cannot tell. `--render review.json --numbers percent|ranks` writes the markdown again from a saved
   review without searching.

Two more modes, for checking the tool rather than a game: `--seed N` reviews with another series of search seeds, and
`--compare a.json b.json [--write-noise data/coach-net-noise.json]` says how far two reviews of the same game agree
(same net move, how far a cost moved) and can store that as the search-noise entry for the budget. After a new
measurement, `--render review.json --refresh-noise` applies it to a saved review. `tools/coach-noise.ts` measures the
same thing in one process and on this checkout's engine; it was not run on this net.

### The numbers a review shows

- **A difference** is a decision where the player's move was not the net's choice and the cost is at least the search's
  own noise (`data/coach-net-noise.json`, the 90th percentile at the nearest budget; never under half a point).
  Smaller ones are counted, not listed.
- **Win percentages** (`--numbers percent`, and `auto` when the net's own record with the deck is in the pool's range):
  the win chance after the net's move and after the player's, and the gap in points. Ordered by the gap.
- **Ranks and relative costs** (`--numbers ranks`, and `auto` when the net does badly with the deck or has no record
  with it): where the move came in the net's ranking, and the size of the cost next to the largest cost of the same
  game, in coarse words ("about half the size of the largest"), with one anchor: how many times the search noise the
  largest was. No win percentage appears in that part of the review. Same order as with percentages: the net's own
  count of the cost, biggest first. (A first version ordered by the share of the net's own winning chances a move gave
  up, `cost / win chance after the net's move`. On the first game reviewed that put a choice in a lost position
  first, 2.4% against 0.9%: a ratio of two numbers near the noise. The JSON still carries it as `relative`.)
- **A pattern** is the same choice of the net at two or more decisions, with the turns, and whether the player made
  that move later in the same turn (a difference of order) or never in that turn (a move left out). This is read off
  the record; it is not a rule about any card.

### Tests (generated games only)

`tests/ai/coach/review-last.test.ts` (8: the replay check and each way it must stop, voided plays, the differences,
both number modes, twice-reviewed agreement), `review-last-cli.test.ts` (4: the resolve hook on a marked copy of the
engine, the command end to end with the mock backend on that copy, with servers that are already running, the
refusals), `coach-trust.test.ts` (6),
`coach-playout.test.ts` (4), `battlefield-pick-leak.test.ts` (5), `known-review.test.ts` (4, schema 2),
`open-looks.test.ts` (2).

### Measured (2026-12-21, EPYC, CPU inference only, nice 19, epyc-3 running)

One 188-action website game, 67 decisions of the human's seat, epyc-3 step 258,000, website engine.

| What | Result |
|---|---|
| Decisions at 800 simulations (2 CPU servers of 4 torch threads, 7 workers x 8 decisions in flight) | 338, 332, 322 and 304 s (four runs), 56,452 simulations |
| Ten play-outs at 96 simulations, both seats | 929 s and 813 s (one search at a time per game: the slow part on a CPU) |
| Whole review | 1,281 s and 1,130 s (21 and 19 min); without play-outs 348 s |
| The same command twice (same checkpoint, same seeds) | the same review: 67 of 67 net moves, every cost and all ten play-outs identical |
| The same decisions at 200 simulations, 1 server and 8 workers / 2 servers and 6 workers / 3 servers and 4 workers | 132 s / 84 s / 100 s |
| The same game searched twice (`--seed 0`, `--seed 1`, `--compare`) | same net move at 58 of 67 decisions (87%); cost of the move played: median change 0.0 points, 90th percentile 2.7; win chance 0.7 / 2.2 |
| epyc-3's self-play during the review (its telemetry, games finished per minute) | 50.3 over 22:10-22:35 against 51.9 over the 70 minutes before (lighter jobs of the same session ran in those) |
| The same game with epyc-3 step 199,500 instead of 258,000 (same tool, 800 simulations) | same net move at 56 of 67 decisions, same "your move was the net's or not" at 60; the win chance before a decision differed by 8 points in the median, 30 at the 90th percentile, 42 at most (at the start of the player's turns 5 to 11: 18-28% against 26-67%) |

Not measured: a GPU server, the run's own inference servers, or any website game but this one. S6's bar for "the same
choice when reviewed twice" is 90%; this measured 87%, and the nine decisions that changed all cost 2.3 points or less.
The last row is why the trust line exists: which moves the net would make changes little between two checkpoints
58,500 steps apart, while the win percentage it puts on the same position can change by 40 points.

### Limits of review-last

- **It measures agreement with one net.** The trust line says how that net does with the deck; it cannot say whether
  a move the net ranks lower is worse.
- **800 simulations is still not checked against results** (as for `tools/review.ts`); the calibration is of the
  96-simulation search value.
- **Play-outs are the net against itself** at 96 simulations a side, ten games: a wide interval, and not the opponent
  that was faced.
- **The engine hook is a stand-in for a merge.** It keeps working only while this checkout's AI layer and the other
  checkout's engine fit together (today they differ in one place that matters, open looks, which `determinize` handles).
  A module the AI layer imports from `src/engine` that the other checkout lacks fails at load with the missing path.
  Since 2026-12-24 the hook carries stand-ins for two helpers `main`'s engine gained on 2026-12-23 and the website's
  engine does not have (`objectIds`, `objectList`; the `FALLBACKS` table in `tools/engine-root-hooks.mjs`): after the
  merge with `main` every review on `~/riftforge-site` failed at load without them. The next helper the AI layer
  imports from a newer engine needs its line there, or the website branch needs `main`'s engine.
- **A record names no engine build**, so the tool cannot detect a wrong engine that happens to reach the same result.
- **No reasons.** The review says what the net preferred and how much, not why (plan section 7, item 6).

## The net as the evaluator, on a branch from `main` (`feat/coach-net`, 2026-12-24)

`feat/coach-net` is `main` (93b44c8) with `feat/review-last` merged in (everything above: `analyseNet`, `review --net`,
`review-last`, the calibration), plus what this section lists. `feat/review-last` had been 30 commits away from `main`;
the one conflict was the changelog, whose last section is now `docs/changes/2026-12-21-net-coach-review-last.md`.

### What was added

| Path | What |
|---|---|
| `tools/review.ts` | `--evaluator heuristic\|net` and `--run <dir> --which step_N\|latest\|best\|eval` (`evaluatorChoice`); a run whose `config.json` names another encoder schema is served by starting the tool again under it. `ReviewedDecision.policy` and the "Policy before search" line (`policyOf`) |
| `tools/coach-review-last.ts` | the same policy line under each listed difference, in percent mode only |
| `src/ai/coach/analyse.ts` | `netPosition(state, p, net)`: `analyseNet`'s `winProbNow` / `staticWinProb` / `source` for a position, without analysing a move |
| `tools/coach-heldout.ts` | new games, both coaches' win chance at every quiet decision, scores (`play`, `report`) |
| `tools/net-game.ts` | `RecordingEnv` follows `playGame` when it goes back to an earlier state; the record keeps `manualPay` |
| `tools/engine-root-hooks.mjs` | stand-ins for `objectIds` / `objectList` on an engine that does not export them |
| `tests/ai/coach/coach-net.test.ts` (8), `coach-net-known.test.ts` (2, schema 2) | below |
| `docs/ai/coach-net-heldout.md` | the comparison with the heuristic: the prediction, the tables, what it does not show |
| `docs/agents/coach-sample-net-2026-12-24.md` | a review as the command below writes it (epyc-3 step 307,161, CPU, 96 simulations, 61 s) |

### The command

```bash
node --import tsx tools/review.ts game.json --evaluator net --run runs/epyc-3 --which step_307161 --device cpu --sims 96
```

- No evaluator option: the hand-tuned review, as before (the hash test of the heuristic review still passes).
- `--which` names a file of the run's `ckpt/` directory. `step_N.pt` holds the weights to serve in its `model` entry:
  the averaged (EMA) weights the trainer publishes, the same weights as `latest.pt` at the time (checked on
  2026-12-24 for step 307,161 against the paused run's `latest.pt`: same step, and `model` and `model_raw` equal
  tensor for tensor; the two files are not the same bytes). Without `--which` the tool serves `latest.pt`.
- The server is the one `--net` starts (`tools/coach-server.ts`): its own temporary directory with the checkpoint
  linked into it, a free port, stopped by PID. Nothing is written into the run directory.
- On this box always pass `--device cpu` while the GPU belongs to another job: `auto` asks `nvidia-smi` how full the
  card is and uses the GPU when that says under half, or when it cannot be asked.
- Measured on the EPYC (CPU, nice 19, 96 simulations, 3 processes, one server of 4 threads, beside 48 other inference
  threads): a 205-action game, 61 decisions, 61 s. `review-last` on the website game of 2026-12-18, on the website's
  engine, same net: 67 decisions in 43 s (7 processes, 2 servers).

### The seen-card memory, checked

The brief's question was whether a reviewed position reaches the net with the `kn:*` inputs self-play builds.
`known-review.test.ts` (2026-12-21) holds the review against a replica of how a self-play game starts.
`coach-net-known.test.ts` uses self-play itself: `playTrainingGame`, the function a worker calls for every training
game, with the training env and filters. Every training row it records carries the observation the net was given.
The same game is replayed from its record as `tools/review.ts` replays one (`startGame`, then every action), reduced
to what the player knows (`publicState`, the first thing `analyseNet` does) and encoded. The two observations are
equal array for array at every recorded decision of both seats (two games, 100+ rows, more than a third of them with
a seen-card input that is not 0). The second test holds the coach's search to the run's switches (`knownCards`, Gumbel,
16 considered).

Writing that test found that a record made by `tools/net-game.ts` did not replay when `playGame` had backed out of a
play (an action applied, then the game returned to the state before it): the backed-out actions stayed in the record.
`RecordingEnv` now keeps the path to the current state. `playNetGame` already refused to return such a record, so
none was ever reviewed; the games were lost instead.

### Is the net's win chance better than the heuristic's? (2026-12-24)

Written up in `docs/ai/coach-net-heldout.md`, with the prediction made before the first row; the tool's whole output is
`docs/ai/coach-net-heldout-report.md`. In short:

- 240 new games on seeds 9,100,000 to 9,100,239 (80 net against net, 80 net against SearchAI, 40 SearchAI against
  SearchAI, 40 net at 96 simulations against the net at 16), the 20 pool decks, epyc-3 step 307,161, played on
  2026-12-24 after the checkpoint was written and outside the run: no checkpoint has trained on them. 34,576 rows,
  one whenever the turn, player or decision kind changes at a quiet decision; 18,692 of them have more than one
  option and are searched (96 simulations), which is what a review analyses.
- Both coaches were asked for the win chance of the position as it stands, each as its review prints it
  (`analyse().winProbNow`; `analyseNet().winProbNow`, through `netPosition`).

| Searched rows | Games | Rows | Brier: heuristic | Brier: net | net − heuristic (95%, whole games resampled) | AUC: heuristic | AUC: net |
|---|---|---|---|---|---|---|---|
| all | 240 | 18,692 | 0.180 | 0.114 | -0.066 (-0.080 to -0.051) | 0.816 | 0.921 |
| net against net | 80 | 6,829 | 0.172 | 0.110 | -0.062 (-0.089 to -0.034) | 0.835 | 0.928 |
| net against SearchAI | 80 | 5,862 | 0.205 | 0.104 | -0.100 (-0.123 to -0.076) | 0.766 | 0.935 |
| SearchAI against SearchAI | 40 | 2,618 | 0.169 | 0.172 | +0.003 (-0.030 to +0.044) | 0.834 | 0.834 |
| net against the net at 16 simulations | 40 | 3,383 | 0.164 | 0.097 | -0.067 (-0.091 to -0.043) | 0.850 | 0.945 |
| turns 0-3 | 240 | 1,306 | 0.260 | 0.244 | -0.017 (-0.040 to +0.009) | 0.520 | 0.646 |
| turns 4-7 | 240 | 5,057 | 0.251 | 0.154 | -0.097 (-0.119 to -0.074) | 0.637 | 0.857 |
| turns 8-11 | 240 | 7,266 | 0.152 | 0.096 | -0.056 (-0.073 to -0.039) | 0.869 | 0.944 |
| turns 12+ | 196 | 5,063 | 0.129 | 0.068 | -0.062 (-0.083 to -0.038) | 0.908 | 0.972 |

- Reliability on the searched rows: the heuristic's 10% bands are off by 6.9 points on average, the net's by 2.0.
  A position the heuristic calls 25% was won 39% of the time; one it calls 35%, 49%.
- Lost positions on the searched rows: where the heuristic said 20% or less (11.6% on average, 4,298 rows) the
  player won 17.4%, so it was too sure of the loss by 5.9 points, most of it on turns 4-7 (17% said, 35% won) and
  in the net's games against SearchAI. Where the net said 20% or less (6.4%, 4,807 rows) the player won 5.1%.
- The heuristic is not clearly ahead anywhere; the SearchAI mirror is a tie.
- **A win chance assumes both seats play on as this net does.** Where SearchAI stood at 80% or more by the net's
  count (216 rows in 16 games) it won 27% of the time: its opponent beat it 78 times in 80. A reader weaker than the
  net should read a good position the same way. Costs compare two moves in one position and are not affected.
- Not shown: that the net's *costs* predict what is lost (J8, F-057); anything at 800 or 64 simulations; games with a
  person in a seat; a calibration fitted on this checkpoint (the file is step 258,000's).

The default of `tools/review.ts` stays the hand-tuned evaluation (it needs no checkpoint and no server). With a
checkpoint at hand the evidence is for `--evaluator net`. Whether to make that the default is left to the coordinator
and Jonathon.

### Tests

- `tests/ai/coach/coach-net.test.ts` (8): `evaluatorChoice` (defaults, each way to name a net, each refusal); the
  policy weights of a review are its rows' own priors and each listed difference prints them after "Net preferred",
  with the review's four sections unchanged; `netPosition` equals `analyseNet`'s `winProbNow`, `evalNow`,
  `staticWinProb` and `source` at every third decision of a game, and `heuristicPosition` equals `analyse`'s; the
  held-out schedule (240 games: 80 / 80 / 40 / 40, seats and first player balanced, the 20 pool decks); the scores on
  rows with known answers (AUC with ties, bands, both tails, the paired resampling); the row rule; a game played,
  saved, scored and reported end to end with the stand-in net; and the command itself with the mock backend
  (`--evaluator net --run <dir> --which step_7` from a schema-1 process on a schema-2 run, the server stopped by PID,
  a missing checkpoint refused before anything starts, no option and `--evaluator heuristic` giving the hand-tuned
  review).
- `tests/ai/coach/coach-net-known.test.ts` (2, schema 2; re-runs itself in a child process from schema 1): above.
- `tests/ai/coach/net-game.test.ts` (+1): `RecordingEnv` after a return to an earlier state.
- `tests/ai/coach/review-last-cli.test.ts` (+1): an engine without `objectIds` / `objectList` still carries the AI
  layer. `review-last.test.ts`: the policy line appears once per listed difference in percent mode and never in
  ranks mode.
- The coach folder, `tests/ai/selfplay/nn-coach.test.ts`, `record-search-values.test.ts` and
  `tests/ai/encode/leak.test.ts` together: see the pre-merge table in the changelog fragment.

### What is left

- **J8's question is untouched**: whether a stated cost predicts what is lost. This job checked the win chance of a
  position, not the gap between two moves.
- **The review's default budgets are unchecked**: 800 simulations on a GPU, 64 on the CPU. The comparison and the
  calibration are at 96.
- **`data/nn-calibration-v2.json` is step 258,000's.** A review with a later checkpoint prints the caution. Refitting
  needs the run's hold-out shards (`tools/calibrate-nn.py`), which this job was told not to read.
- **`data/coach-net-noise.json` is from epyc-2** (and one website game at 800). The "within search noise" mark of
  `tools/review.ts` at 96 simulations uses the epyc-2 figure (4.0 points at the 90th percentile).
- **No GPU run.** Everything here ran on the CPU, by instruction.
- **`CLAUDE.md` still says** the coach's win chance is the calibrated heuristic, that step 3 is open, and that the
  battlefield-pick leak is open for search. This branch does not edit `CLAUDE.md`. The closing conditions of
  `docs/open-findings.md` F-010 and F-062 name a merge of `feat/review-last`; this branch contains it.
- **The website's engine and `main`'s have drifted.** `review-last` works on `~/riftforge-site` again through two
  stand-ins in the hook; the durable fix is `main`'s engine on the website branch.
- **The page does not pass the bot's seen-card memory** (CLAUDE.md's note on the website). That is the page's own
  path, not this tool's: a record reviewed here is replayed with the memory on.
