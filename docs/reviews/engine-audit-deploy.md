# The engine audit: integration and deploy gate (job J2, 2026-12-23)

Branch `deploy/audit-2026-12`, tip 6a65487 before this document's last commits (they touch `docs/` only), `src` tree
4aa813f. It is `main` 0b1e972 (restart 1, the speed pass) with, merged in: `integration/perf-audit-2026-12` (c9a61b6:
the audit `audit/engine-cards-2026-12` at aff84c3 and J1's `canPlayUnitTokenAt` patch 5600fc6), what this gate found
and fixed, `fix/counter-object-ids` (f5f9343) and the two commits of restart 1b (93b44c8). Not merged into `main`,
nothing restarted, the live run untouched. All runs are under `~/riftforge-evidence/2026-12-23/j2/`.

## Answer

**The branch is ready to deploy as restart 2**, with no config key to change. `scripts/premerge.sh` on its tip ends
with exit code 2: every check passes except the two that fail on `main` as well (the `sharp` import). It was not
ready as it arrived: the gate's first round stopped on four things, and the branch now carries their fixes.

| Found by the gate | What it was | Now |
|---|---|---|
| The hunter, fresh seeds (1 game in 6,000) | Rampage's optional [C] was offered when the enemy unit's Deflect left nothing to pay it with; "yes" undid the play. The general cause: a script's optional additional cost was checked against the play's cost without the Deflect of the chosen targets | fixed in `src/engine/play.ts`, test fails without it; the hunter is all zero on 12,000 games |
| The gate's fuzz (also on `main`) | a crash: Emperor's Dais making its token for a battlefield that had left play. The card is in no pool deck | fixed in `playUnitTokens`, repro filed |
| The suites | `tests/ai/position-suite/suite.test.ts` failed on the branch: 128 of the suite's 406 positions could not be rebuilt under the new rules. The gate reported it as `FAIL(base)` | the suite is carried over: 359 positions, every claim proved again (`suite-v2`) |
| pytest (`main`'s) | the epyc-3 config test still pinned `concurrentGames` 4 | follows restart 1 (`main`'s own fix, merged) |

What changes for the net: about a third of bot games take another course under the new rules (993 of 3,000),
almost all of it two choices that now come earlier (Quick-Draw's unit, Abandoned Hall's unit), and the winner differs
in 49 of the 3,000. On the worker's own game path with a stand-in evaluator, decisions per game go from 112.7 to
113.2. Nothing listed is undone on the tip in 12,000 hunter games; on `main`'s engine the same games list the
sources named in section 6.3.

Also on the branch, asked for along the way: Jonathon's Blade Dancer ruling pinned (the engine agreed already); the
Orb of Regret fuzz repro filed as fixed by the audit's B2; a rollback log for the self-play workers; J10's counter
fix; the two commits of restart 1b.

## 1. Protocol (committed before the first counted run, 0bfb39a)

**Question.** Is the tip safe to train on, and what changes for the net?

**Code under test.** The `src` tree b8aca61 (the same tree J1 checked as `integration/perf-audit-2026-12`), frozen
from this commit on; later commits on the branch touch `docs/` only.

**Runs, seeds, and the rule for reading each.** Development seeds so far: trace and hunter 555000 to 555039 (timing
only, not counted).

| Run | Size, seed | Passes when | Stop |
|---|---|---|---|
| `scripts/premerge.sh deploy/audit-2026-12 --engine-change`, `PREMERGE_RUN=runs/epyc-3` | the kit's sizes (900 fuzz games on its own seed, 664 golden games, 40 identity games) | exit code 0, or 2 with only the two known `sharp` failures of `main` | any `FAIL` that is the branch's |
| Fuzzer on the tip | 1,200 games, seed 4,471,223, 4 workers | no hard signature and no soft one without a record | a new repro |
| Hunter (`tools/audit-rollbacks.ts`) on the tip | 6,000 games, seed 4,000,000, 12 parts, default sample and budget | immediate 0, impossible 0, dead ends 0, and 0 undone actions picked by the policy | any of them above 0 |
| Games changed (`--trace`, `--sample 0`) | 3,000 games, seed 2,300,000, on seven trees: `main` 0b1e972, c7ccb65 (B1 to B10), 8003fa4 (B11), 3723278 (B14), bd761f2 (B12), ce2bbfa (B13), the tip. The tip's copy of the tool in every tree | the tip's hashes equal ce2bbfa's on all 3,000 (the speed pass and the patch change no game) | a game that differs between ce2bbfa and the tip |
| Self-play with a stand-in evaluator (`tools/perf-identity.sh record`, hash evaluator, epyc-3's `resolved.json`, schema 2, fast loader) | 200 games, seed 20261223, on `main` and on the tip | 0 games with a status other than `ok` or the turn limit; decisions per game reported for both | an engine error |
| Golden baselines on the tip | `tools/perf-golden.sh record` (664 games) and the 200 identity games above | recorded, with the `src` tree's hash in the file name | - |

**Predictions.**

- Premerge: exit code 2 (`tsc` and `suite-4` as `FAIL(base)`, the `sharp` import); perf-golden "changed as declared",
  50 to 60 of 664 hashes (J1 counted 54 between the two baselines); the fuzz check clean now that seed 362263's
  signature has a record on the branch.
- Hunter: all zero (the audit's own 12,000 games were).
- Games changed, of 3,000: B1 to B10 together 80 to 130; B11 600 to 720 (the audit: 666); B14 0 to 5 (1); B12 40 to
  90 (62); B13 220 to 320 (269); ce2bbfa to the tip 0.
- Self-play: decisions per game on the tip within +2% of `main` (one more choice where a Quick-Draw gear is played,
  fewer backed-out plays); positions per game the same within 2%.

**What I expect each fix to do to its deck's panel line** (the panel plays about 6 games per deck per eval, about 60
a day; one deck's line has a binomial range of about ±13 points on a day and ±5 on a week). The frozen opponent plays
under the new rules too.

| Fix | Deck | Direction | Visible? |
|---|---|---|---|
| B11 Quick-Draw's unit is a target | Irelia (Irelia, Fervent gets +1), others with Long Sword, Sterak's Gage, Cloth Armor | up for Irelia, if anything; the prompt is in a new place for both sides | too small to see at 60 games a day |
| B13 Abandoned Hall | Orianna, Lillia, Irelia | none expected (the same choice, earlier) | too small to see |
| B6 Patched Porobot is a gear | Ornn | up ([1] less at the Forge, Ornn and the Engineer can fetch it; 22% of its bot games changed) | the one I would look for: a few points over a week, not on a day |
| B12 Lady of Clockwork | Orianna | down a little (the earlier gear stops being a unit sooner) | too small to see |
| B10 Ruined Monastery, empty hand | Rek'Sai, Mordekaiser | up a little (a rune for nothing when the hand is empty) | too small to see |
| B1 Baron Nashor at Hunters' Circle | Vex | up a little | too small to see |
| B9, B2, B5, B7, B14, B8, B4, B3 | Fiora and others | none | too small to see |

**"The instrument cannot answer this".** If the trace differs between two runs of the same tree (it must be
deterministic), the games-changed table is void. Checked first on the development seeds: two runs of 40 games on the
tip gave the same hashes as each other, and 7 of 40 differ from `main`.

**Second round (added 2026-12-23 09:25 UTC, before its runs).** The first round stopped on its own rules: the hunter
found a listed choice that undoes a play (Rampage), the gate's fuzz found a crash (Emperor's Dais, on `main` too), a
Python test failed (`main`'s, since restart 1), and the position suite's test failed on the branch. The engine got
two fixes, the self-play harness a rollback log, the suite was carried over, and the `src` tree under test became
905f191. Every run of the table was made again on it with the same seeds, plus: the hunter on 6,000 further games
(seed 4,100,000) and on `main`'s engine (seed 4,000,000, to list what is undone under today's live rules); the trace
on the final tip against ce2bbfa; the self-play games with `tools/perf-selfplay.ts --rollbacks`. Predictions: the two
fixes change 0 to 3 of the 3,000 trace games; the hunter is all zero on the tip on both sets.

**Third round (2026-12-23 10:40 UTC).** The coordinator asked for two more things on the branch: J10's
`fix/counter-object-ids` (f5f9343) and the two commits `main` gains at restart 1b (`selfplay.evalCache`, 93b44c8). Both
are merged; the `src` tree is 4aa813f, and the gate, the trace, the hunter, the fuzzer and the baselines were run
again on it. The self-play games with the rollback log (section 6.4) are from the second round's tree; the third
round's 200 identity games are beside them.

## 2. Jonathon's answers against the branch

His words as the coordinating session relayed them, against what `docs/rulings.md` records and what was built:

| | His words | Built as | Test |
|---|---|---|---|
| Q1 Lady of Clockwork | "at once" | B12, bd761f2: the earlier gear is a plain gear as the new choice is made | `tests/cards/audit/lady-of-clockwork.test.ts` |
| Q2 Abandoned Hall | "on the chain" | B13, ce2bbfa: the unit is a target chosen as the trigger goes on the chain | `abandoned-hall.test.ts` |
| Q3 a set of targets that can't be paid for | "yes refuse it" | B14, 3723278: not listed, not accepted, the choice stays open | `unpayable-sets.test.ts` |
| Q4 Quick-Draw | "fix" | B11, 8003fa4: the unit is a target chosen as the trigger goes on the chain | `quick-draw.test.ts` |
| the two fixes that rest on a reading (Ruined Monastery with an empty hand, Rift Herald's play can be declined) | "fine" | B10 44628ad and B9 de11a6a stay | `ruined-monastery.test.ts`, `rift-herald.test.ts` |

No mismatch.

**Blade Dancer (ruling of 2026-12-23).** "When Irelia pays [1] and 'ready me' goes on the chain, she may respond with a
spell on a friendly unit plus the legend's [A], and the legend comes back ready." The engine did exactly this before
the ruling, on `main` as on this branch; nothing was changed. `tests/cards/audit/blade-dancer.test.ts` pins it in four
tests: the [1] is offered on a conquer with the legend ready, is paid as "Ready me" goes on the chain, and the
conquering player has priority; a Reaction spell on a friendly unit in response triggers the first ability, which
exhausts the legend and recycles a rune for the [A]; after the chain the unit and the legend are both ready;
declining the [1] puts nothing on the chain; and the same line is reachable through `FactoredEnv` with
`TRAINING_FILTERS` (it is offered to the net: `autoPassOwnChain` is off). Recorded in `docs/rulings.md`.

## 3. Fuzz seed 362263: Orb of Regret, "listed activate rolled back: cannot pay A"

**It was a bug on `main`, and this branch already fixes its general cause.** The state (132 actions): player 0 has
Orb of Regret ("[T]: Give a unit -1 [S] this turn") ready, 2 energy and no rune in play; the only unit on the board
is the opponent's Legion Marauder, which has Deflect. Choosing it costs [A] more, and a Power can only come from
recycling a rune. `canActivate` (`src/engine/play.ts`) checked that the ability has a target and that its own cost
([T]) can be paid, not that some mandatory target can be paid for. So the activation was listed, accepted and undone.

The audit's B2 (879c172) is the general fix: an ability with a mandatory target is listed only if `payableChoices`
finds a way to fill its target groups at a total the player can pay, Deflect included (CR 355.16), and while
choosing, a target that can't be paid for is not offered. On this branch the same state lists only `endTurn`. The
audit's own tests of this cause are the Heart of the Tempest and Voidreaver cases of
`tests/cards/audit/enumeration-vs-payment.test.ts`; the fuzz repro is now `tests/fuzz-repros/56c3b75161.json`, filed
as fixed, which `tests/fuzz/regressions.test.ts` replays (it fails on `main` 0b1e972: checked with `reproFails`).

Left out of that check on purpose by the audit, and still so: abilities that choose a mode first (one card in the
whole pool, Pack of Wonders, whose modes take the player's own cards) and Equip (friendly units only). Neither can
meet Deflect.

## 4. Recorded fixtures that were re-recorded, and why

| File | Commit | Why |
|---|---|---|
| `tests/ai/encode/fixtures/v1-main.bin`, `v1-positions.json.gz` (the encoder exactness fixture: 48 recorded games on the four home lists, 2,000 positions) | c860067 | B10: a conquer of Ruined Monastery with an empty hand asks a question the recording has no answer for. 44 games are action for action the same; the 4 that differ have a Rek'Sai or Mordekaiser list |
| the same two files | 718023e | B11: the Quick-Draw choice comes as the trigger goes on the chain; 19 of the 48 games play a Quick-Draw gear (Long Sword in the Rek'Sai and Mordekaiser lists) |
| `tests/ai/selfplay/fixtures/determinize-golden.json` | 718023e | 8 of its positions are reached by a game that now runs differently (`UPDATE_GOLDEN`) |
| `tests/ai/selfplay/bot-rollback.test.ts` (not a recorded file: the test's own fixtures) | eefeb66 | the plays it used to get an undone action from are no longer listed (B2), so the fixtures now make their undone action on purpose |

Three existing tests were edited, three lines each, to follow a ruling: `tests/cards/B2/equipment.test.ts`
(`chooseTargets` where it was `chooseCards`, B11), `tests/cards/B8/battlefields-more.test.ts` (B13),
`tests/riftjudge/r7801.test.ts` (B2: the play is not listed where it used to be listed and undone).

No file under `src/ai`, `data/` or `python/` differs from `main`: `data/card-effect-features.json` is unchanged
and the schema hash is the merge base's (the gate's `schema` check, section 5). Both re-recordings were made with an
unchanged encoder ("never re-record after an encoder change" holds).

## 5. The website's engine

`~/riftforge-site` (`site-next-1217`, 0fbbd89; read only) has none of the 14 fixes and not the patch: no fix commit is
an ancestor of it, and of the lines each fix adds under `src` at most one is found in the site's tree (a line the
fix shares with older code).

| Fix | In the site's engine | Files it touches under `src` |
|---|---|---|
| B1 Baron Nashor at Hunters' Circle | no | `engine/play.ts` |
| B2 a later target that can't be paid for | no | `engine/play.ts` |
| B3 Frigid Jewel | no | `cards/helpers/B2.ts` |
| B4 Hold 'Em | no | `cards/scripts/batch-B6.ts` |
| B5 unit tokens and Rockfall Path | no | `cards/helpers/B3.ts`, `engine/actions.ts`, `engine/context.ts` |
| B6 Patched Porobot is a gear | no | `cards/helpers/B7.ts`, `cards/scripts/batch-B8.ts` |
| B7 Thrill of the Hunt | no | `cards/scripts/batch-B7.ts` |
| B8 Kennen's Flow | no | `engine/play.ts` |
| B9 Rift Herald | no | `cards/scripts/batch-B7.ts` |
| B10 Ruined Monastery | no | `cards/scripts/batch-B8.ts` |
| B11 Quick-Draw | no | `engine/builtin.ts` |
| B12 Lady of Clockwork | no | `cards/dsl.ts`, `cards/scripts/batch-B8.ts`, `engine/abilities.ts`, `engine/chain.ts` |
| B13 Abandoned Hall | no | `cards/scripts/batch-B8.ts`, `engine/chain.ts`, `engine/play.ts` |
| B14 unpayable sets of targets | no | `engine/ask.ts`, `engine/game.ts`, `engine/legal.ts`, `engine/play.ts` |
| J1's `canPlayUnitTokenAt` patch | no (it needs the speed pass) | `engine/actions.ts` |

A trial merge (`git merge-tree`, nothing written) of `site-next-1217` with the audit alone (aff84c3) conflicts in
`src/cards/scripts/batch-B7.ts` and `docs/CHANGELOG.md`; with this branch (the audit and the speed pass) also in
`src/engine/hidden-ids.ts`, `known.ts` and `payment.ts`, the speed pass's three known hunks. **A net trained after
restart 2 meets Quick-Draw's and Abandoned Hall's choice in another place than the site's engine asks it,** so the
audit should be ported to the site before the page gets a checkpoint from after the restart. Until then the page's
step-258,000 net and the site's engine agree with each other (both the old rules).

## 6. Results on the final tip (6a65487, `src` 4aa813f)

### 6.1 `scripts/premerge.sh deploy/audit-2026-12 --engine-change`

Run on tip 6a65487 against `main` 0b1e972, 4 processes, 2026-12-23 10:42 to 11:36 UTC
(`~/riftforge-evidence/2026-12-23/premerge-deploy-audit-2026-12/summary.md`). **Exit code 2: the only failures are the
two `main` has too** (`tests/ui/art.test.ts` imports `sharp`, which is not installed on this box).

| Check | Result | Detail |
|---|---|---|
| merge | PASS | no conflicts; `main` is 0 commits past the merge base |
| tsc | FAIL(base) | the 3 `sharp` errors, all at the merge base too |
| suite-1 | PASS | 64 files, 7,858 tests, 7,857 pass, 0 fail (1 todo, RJ#906) |
| suite-2 | PASS | 77 files, 1,465 tests, all pass |
| suite-3 | PASS | 52 files, 309 tests, 308 pass, 0 fail (1 skipped: the Lady of Clockwork observation test, whose game is not in suite-v2) |
| suite-4 | FAIL(base) | 10 files, 52 tests, 1 fail: `tests/ui/art.test.ts`, which fails at the merge base too. Read in the log: it is the only failing test |
| pytest | PASS | 314 passed, 3 skipped |
| fuzz | PASS | 900 games from seed 28364: 1 signature, 0 hard, 0 not seen before |
| perf-golden | PASS, changed as declared | 78 of 664 hashes differ from `main` (the audit, the two fixes of this job, and the counter fix, which its author measured at 20 of 664 on its own) |
| identity | PASS, changed as declared | 4 test files, 27 tests, all pass; of the 40 worker-path games 22 differ from `main` |
| leak | PASS | 3 of 3 |
| schema | PASS | v1 2349895024 and v2 3747784266 unchanged; regenerating changes no committed file |
| changelog | note | three fragments: this job's, the counter fix's, the eval cache's |

Three things about the gate itself, found on the way:

- **`FAIL(base)` is decided per test file, not per test.** In the first round `suite-3` was reported `FAIL(base)`
  although three tests of `tests/ai/position-suite/suite.test.ts` failed on the branch and passed on `main`: `main`'s
  only failing test in that file is a todo, which the reporter prints with the same mark. The branch's failures were
  real (the suite's recorded games did not replay under the new rules) and are fixed by the carried suite.
- **`pytest` has no comparison with the merge base.** `python/tests/test_epyc3_launch.py::test_epyc3_configs` fails on
  `main` since restart 1's config commit (it pinned `selfplay.concurrentGames` to epyc-2's 4); the gate printed a plain
  `FAIL`. The test follows the config on this branch.
- **The gate inherits `RIFTFORGE_SCHEMA` from its caller.** One of this job's scripts exported it as 2 and twelve tests
  of `suite-3` then failed at the tip and at the merge base alike. That run is kept aside
  (`~/riftforge-evidence/2026-12-23/j2/r3/premerge-with-schema2-env/`) and is not the verdict; the table above is from a
  run without the variable.

### 6.2 Games changed (the same 3,000 games on every tree; rules bot with probability 0.7 per seat, else random; seed 2,300,000)

| From | To | Games whose course changed | Winner differs | Mostly with | The audit's own count (other seeds) |
|---|---|---|---|---|---|
| `main` 0b1e972 | c7ccb65 (B1 to B10) | 107 (3.57%) | 7 | Ornn 66 of its 311 games | 67 + 10 + 9 + 8 + 5 + 2 + 2, counted one fix at a time |
| c7ccb65 | 8003fa4 (B11 Quick-Draw) | 749 (24.97%) | 30 | Ornn 227 of 311, Akali 206 of 291, Orianna 178 of 292, Mordekaiser 126 of 285 | 666 (22.2%) |
| 8003fa4 | 3723278 (B14 unpayable sets) | 0 | 0 | | 1 |
| 3723278 | bd761f2 (B12 Lady of Clockwork) | 73 (2.43%) | 0 | Orianna 73 of 292 | 62 |
| bd761f2 | ce2bbfa (B13 Abandoned Hall) | 266 (8.87%) | 12 | Lillia 109 of 308, Orianna 93 of 292, Irelia 91 of 287 | 269 |
| ce2bbfa | the first tip (`src` b8aca61: the speed pass and J1's patch on top) | 0 | 0 | | |
| ce2bbfa | the second round's tip (`src` 905f191: plus the two fixes of this job) | 0 | 0 | | |
| ce2bbfa | the final tip (`src` 4aa813f: plus the counter fix and the eval cache) | 0 | 0 | | |
| `main` | the final tip | **993 (33.1%)** | 49 (1.6%) | Ornn 237 of 311, Orianna 231 of 292, Akali 213 of 291, Lillia 141 of 308 | |

Steps per game are 143.5 on `main` and 143.4 on the tip, turns 13.80 and 13.82, 20 games without a winner on both. A
game counts as changed when anything in it differs (an action offered, a prompt, a cost, an event); for B11 and B13
that is mostly the same choice asked earlier.

### 6.3 The hunter (`tools/audit-rollbacks.ts`: every listed play, ability and hide tried on the side, its whole decision tree walked)

| Run | Games | Listed actions walked | Undone at once | Impossible to complete | An offered choice undoes the play | Undone picks by the policy |
|---|---|---|---|---|---|---|
| First tip (`src` b8aca61), seed 4,000,000 | 6,000 | 926,445 | 0 | 0 | **1 game, 2 offers: Rampage, "Pay [C] as an additional cost?" then "cannot pay 3 A B"** | 1 |
| **Final tip** (`src` 4aa813f), seed 4,000,000: the same 6,000 games | 6,000 | 926,449 | 0 | 0 | 0 | 0 |
| **Final tip**, seed 4,100,000: 6,000 other games | 6,000 | 924,677 | 0 | 0 | 0 | 0 |
| `main` 0b1e972 (today's live rules), seed 4,000,000 | 6,000 | 927,180 | 36 listed plays in 14 games | 2 in 1 game | 17 offers in 12 games | 28 |

**What is undone on `main`'s engine in those 6,000 games, by card** (all of it gone on the final tip):

| Card | Deck | What happens | Listed or offered | Games | Picked by the bot or random policy |
|---|---|---|---|---|---|
| Baron Nashor at Hunters' Circle | Vex | listed for [9], charged [10]: "cannot pay 10 C C C" (B1) | 18 plays | 9 | 15 |
| Falling Star | Mordekaiser, Rek'Sai, Akali, Kai'Sa | listed with Power for one Deflect where two are owed (B2) | 14 plays | 5 | 1 |
| Defiant Dance | Irelia | listed with two Deflect units and Power for one (B2) | 6 plays | 2 | 6 |
| Heart of the Tempest (a legend's ability) | Kennen | a target with Deflect offered that can't be paid for (B2) | 8 offers | 5 | the 6 undone in-step choices are not named by card in the tool's table |
| Bellows Breath | Ezreal, Kai'Sa, Nasus, Orianna, Viktor | a set of targets with more Deflect than can be paid (B14) | 5 offers | 4 | |
| Voidreaver (a legend's ability) | Kha'Zix | as Heart of the Tempest (B2) | 2 offers | 2 | |
| Rampage | Evelynn, Fiora, Kha'Zix, Master Yi, Rengar, Sett | the optional [C] offered on top of a Deflect that takes the last Power (this job's fix) | 2 offers | 1 | 1 |

So under today's rules a listed play or an offered answer is undone in about 26 of 6,000 bot games, and a policy
that wants the play picks it again at every decision where it is listed: 15 of the 28 undone picks are Baron Nashor.

### 6.4 Self-play on the worker's own game path with a stand-in evaluator

`tools/perf-selfplay.ts` with epyc-3's `resolved.json` (the run's filters, search, caps, opponent mix, labels and
telemetry), schema 2, the hash evaluator (a fixed pseudo-random function of the position, no network), the fast
loader, 200 games, seed 20261223, `--rollbacks`.

| | `main` 0b1e972 | The second round's tip (`src` 905f191) |
|---|---|---|
| Games, errors, at the turn limit | 200, 0, 1 | 200, 0, 1 |
| Decisions per game | 112.73 | 113.16 (+0.4%) |
| Recorded positions per game | 27.86 | 28.23 (+1.3%) |
| Engine actions per game, turns per game | 218.3 and 17.21 | 217.0 and 17.29 |
| Simulations per game | 4,565 | 4,600 |
| Games with an undone pick | 0 | 0 |
| The same game, step for step, on both | 61 of 200 | |

The second round's tip is the audit, the two fixes of this job and the rollback log; the counter fix came after.

The stand-in plays nothing like the net (its games are a fifth shorter in decisions than the live run's 132), so
these figures say that the path runs and what direction the counts move, not what the live run will show.

**The final tip (`src` 4aa813f), the same 200 seeds** (`tools/perf-identity.sh record`): 200 games, 0 errors, 1 at
the turn limit, 113.83 decisions and 28.39 recorded positions per game (+1.0% and +1.9% on `main`). 24 games differ
from the second round's tip, all 24 with the Orianna list (it is in 25 of the 200): the counter fix changes what the
evaluator is shown in a game with a clockwork gear, and a stand-in that hashes its input then answers differently.
The other 176 are identical, step for step.

**The rollback log changes no game.** 24 of the 200 games were played again on `main` as it is, without the logging
code, and compared with the rows played on `main` plus the six logging files: all 24 identical, every step and every
recorded position (`tools/perf-identity.sh check`). `tests/ai/selfplay/bot-rollback.test.ts` compares a game's
result field for field with and without the callback, on a game that has an undone pick.

### 6.5 The fuzzer on the tip

`tools/fuzz.ts`, 1,200 games, seed 4,471,223, random decks from the whole card pool: 1,192 finished, 168,936
actions, **0 new repros**, one signature, the known soft one (a game past the turn limit, 8 games). The gate's own 900
games (seed 28364) gave the same single signature. In the first round the gate's fuzz had found the Emperor's Dais
crash (seed 927638), now fixed and filed.

### 6.6 The position suite

`data/position-suite/suite-v2.json.gz`: 359 of 406 positions and 191 of 200 mirrors carried, every kept claim proved
again on this engine by `verify.ts` (359 of 363 at its default budget; the four others at a budget of 12,000 and left
out). How, and what was lost by deck and category: `docs/ai/position-suite.md` section 11.

## 7. Where the live run's undone picks come from

**The run's records cannot name the card, and the count is not a rate.** A worker keeps one number, `rollbacks` in
`runs/epyc-3/workers/wNNN.json`, and adds a game's undone picks to it when the game ends. The per-game behaviour line
has no rollback field (`telemetry.ts` skips an undone step), the shards hold positions, and a live game cannot be
replayed (its moves depend on batched GPU floats). What the records do show:

- **All 24 undone picks between restart 1 and restart 1b are one worker's, from one hour.** At 10:08 UTC on 23
  December, 12,765 games after restart 1, worker 116 had 24 and the other 119 workers 0 (`workers/w*.json`). The
  run's count was 0 in the first 2,313 games (about 07:50), 24 at 6,893 games (08:52), and still 24 at 12,765 games
  (10:08), while worker 116 went on to finish 174 games before restart 1b. Since restart 1b (11:46) no worker has any
  in 7,424 games (13:30).
- **So it is not a state a worker gets into, and not a rate.** A worker stuck in a bad state would have kept adding;
  this one added 24 inside an hour and none in the three hours after, with the same process, the same cache and the
  same opponent mix. The picture fits one game (or two) in which the same undone option was picked again and again:
  the harness masks an undone option for that decision only, and the play is listed again at the next decision of the
  turn. A restart does not clear anything: stretches of 6,000 games without one are what a few such games in 100,000
  look like (63 picks in about 107,000 games since 22 December; at 12 to 24 a game that is three to five games). The 12
  that arrived in the last 100 minutes before restart 1 are the same shape.
- **Not the SearchAI lane in particular, as far as the records go.** Of the 46 games worker 116 finished between
  07:50 and 08:52, 5 were against SearchAI and 41 self-play; nothing marks which one it was.
- **Which game:** a worker adds a game's undone picks when the game ends, so the second at which `rollbacks` in
  `status.json` jumped, matched against `t` in `workers/w116-behaviour.jsonl`, names the game and its two decks. The
  coordinator has that time series; this job does not. The candidates are the 46 lines of that file between 07:50
  and 08:52 UTC; five of them have the Vex list, which holds the one play that accounts for more than half of the
  undone picks in the hunter's games on today's rules (below).

**Which cards and prompts can be undone under the rules the live run plays today** (`main`'s engine, the same 6,000
hunter games; the policy is the rules bot and random moves, not the net, but the side walks try every listed action
whatever the policy does): the table in section 6.3. Every line of it is gone on the tip.

**The stand-in self-play games** (section 6.4) met none in 200 games on either engine: on the worker's path these
states are rare, as the live count says.

**What the branch adds so that the question has an answer next time:** `workers/wNNN-rollbacks.jsonl`, one line per
game with an undone pick: per pick the turn, the seat and its deck, the decision's kind and prompt, the card of the
play in progress, the picked option's key and the engine's reason. It needs no config key and changes no game
(section 6.4 and `tests/ai/selfplay/bot-rollback.test.ts`). After restart 2 the expected content of those files is
nothing; a line is an engine find with its card named.

## 8. Golden baselines of the final tip (`src` 4aa813f)

In `~/riftforge-evidence/2026-12-23/j2/baselines/` (`SHA256SUMS` beside them):

| File | What | Check a later tree against it with |
|---|---|---|
| `perf-golden-src-4aa813f-sp64-eg600.jsonl` | `tools/perf-golden.sh record`: 600 engine fuzz games and 64 self-play games | `tools/perf-golden.sh check <file>` |
| `perf-identity-src-4aa813f-n200-seed20261223-schema2.jsonl` | 200 worker-path games (the seeds of section 6.4), every step and every recorded position hashed | `RUN=<a folder with epyc-3's resolved.json> N=200 SEED=20261223 LOADER=fast RIFTFORGE_SCHEMA=2 tools/perf-identity.sh check <file>` |
| `perf-identity-main-0b1e972-n200-seed20261223-schema2.jsonl` | the same 200 games on `main` 0b1e972 (the rules before the audit), for the record | |

The golden recording is 64 self-play and 600 engine games (475 s wall on 6 processes). A copy is in
`~/riftforge-evidence/premerge-baselines/` under the branch tip's commit, where `scripts/premerge.sh` looks for the
merge base's recording: if `main` is fast-forwarded to this tip, the next branch's gate finds it and does not record
again. The recordings of the first two rounds' trees (`src` b8aca61, 905f191) were not kept as baselines.

## 9. Restart-2 runbook

The coordinator does the restart, no earlier than 2026-12-25 07:20 UTC. Nothing below was done by this job.

**What to deploy.** `deploy/audit-2026-12` holds `main` 0b1e972 and the two commits of restart 1b (93b44c8), so it
fast-forwards from `main` whether or not restart 1b has been merged by then: in `~/riftforge`,
`git merge --ff-only deploy/audit-2026-12`. (If restart 1b was not done, this brings `selfplay.evalCache: 4096` with
it; take that key out of `config/train-epyc-3.yaml` first if it is not wanted.) Afterwards `git rev-parse HEAD:src` must print
4aa813fb347d57876bdb182dccc2c82896ddb0a4. If `main` has moved, merge instead; the one conflict to expect is
`docs/CHANGELOG.md` (keep both sides). If `main` has commits under `src` other than restart 1b's, this gate does not cover the merge:
run `scripts/premerge.sh deploy/audit-2026-12 --engine-change --merged` first. After the merge, on `main`:
`python3 tools/changelog.py assemble` and commit.

**Keys to change: none.** `config/train-epyc-3.yaml` on the branch is `main`'s file as restart 1b leaves it. The rules are in the code; the
schema hash is unchanged (3747784266), so checkpoints, shards and the replay buffer carry on as they are. The
rollback log has no key: it is on, and it writes only when a pick is undone.

**Before: figures to record at the restart.** The values here were read on 23 December between 08:52 and 10:08 UTC
(`status.json`, `metrics.jsonl`, `servers/s*.json`, `eval/step-*.json`, `workers/w*.json`); read them again just before
stopping: the run will have had two more days, and restart 1b (11:46 UTC on 23 December, `selfplay.evalCache`
4096) came after most of these readings, so games an hour and evaluations per game will have moved.

| Figure | Value on 23 December | Window |
|---|---|---|
| Games an hour | 4,472 | the 1.56 hours after restart 1 (6,998 games) |
| Decisions per game, positions per game | 132.2 and 32.35 | the same 6,998 games |
| Evaluations per game, simulations per decision | 5,630 and 40.3 | the same |
| Positions written an hour, trainer steps an hour | 138,399 and 839 | the last 1.5 hours; 118,257 and 693 over 6 hours, which include the hours before restart 1 |
| Errors, games at the turn limit | 0 and 7 | 12,765 games since restart 1 (to 10:08) |
| Undone picks (`rollbacks`) | 24, all of them worker 116's | the same 12,765 games; 39 in the 79,926 games before restart 1 |
| `fresh_pi_ce` (policy loss on unseen games) | 0.6912, standard deviation of one reading 0.0067 | 308 readings over 24 hours to 08:50 |
| `fresh_v_mse` (value error on unseen games) | 0.587, standard deviation 0.024 | the same 308 readings |
| Panel (20 decks against the frozen step-199,500 net) | 791-649, 54.9% of 1,440 | the 12 evals from step 261,628 to 278,250 |
| The same evals against frozen epyc-2, and `searchai:strong` | 323-157 (67.3% of 480) and 444-36 (92.5% of 480) | the same 12 evals |
| Panel line of the decks a fix touches | Ornn 26-44 (37.1%), Irelia 41-33 (55.4%), Orianna 47-29 (61.8%), Lillia 36-37 (49.3%), Rek'Sai 39-34 (53.4%), Mordekaiser 33-35 (48.5%), Vex 49-21 (70.0%), Fiora 41-27 (60.3%), Sett 40-32 (55.6%) | the same 12 evals: 68 to 77 games a deck, so about ±12 points each |
| `avgBatch` per server; `rejected`, `failedBatches`, `oomSplits` | 115 to 118; 0, 0, 0 | since the servers started at restart 1 |

**Checks before stopping.**

1. Nothing of this job is running and the heavy slot is free: `pgrep -af 'audit-rollbacks|perf-golden|perf-selfplay|fuzz.ts|premerge'`
   is empty and `flock -n ~/riftforge-evidence/heavy-slot.lock true` succeeds.
2. No eval is running: `evalRunning` is false in `runs/epyc-3/status.json`.
3. The NVIDIA module and libraries are as at the last good start (J1's check 3: `cat /proc/driver/nvidia/version`
   says 595.99.02 and `grep -i nvidia /var/log/apt/history.log | tail -3` shows nothing newer than 10 December).
4. `tail -1 ~/thermal-guard.log` is under three minutes old.
5. `git -C ~/riftforge status --short` is empty and `git rev-parse HEAD` is 0b1e972… (or what `main` is by then).

**The restart.**

```bash
cd ~/riftforge
git rev-parse HEAD > ~/riftforge-evidence/restart2-prev-head.txt        # for the rollback
scripts/stop.sh --run runs/epyc-3
sleep 15; ps -eo args | grep -E "[r]iftzero\.(launch|train|infer_server)"   # must print nothing
git merge --ff-only deploy/audit-2026-12
test "$(git rev-parse HEAD:src)" = 4aa813fb347d57876bdb182dccc2c82896ddb0a4 || echo "STOP: not the gated src tree"
N=$(python3 -c "import json;print(json.load(open('runs/epyc-3/status.json'))['latestStep'])")
echo "{\"t\": $(date +%s), \"step\": $N, \"label\": \"Restart 2: THE RULES CHANGED (engine audit, deploy/audit-2026-12, $(git rev-parse --short HEAD)): 16 engine fixes and the counter fix. Quick-Draw's unit and Abandoned Hall's unit are chosen as the trigger goes on the chain; Patched Porobot is a gear; Lady of Clockwork's earlier gear stops being a unit at once; Ruined Monastery channels with an empty hand; Baron Nashor pays [9] at Hunters' Circle; plays, abilities, target sets and optional costs that cannot be paid are no longer offered; the clockwork and replaced counters read 1 (they held an object number: an input change for Orianna, no schema change). Self-play, the frozen panel opponent, epyc2 and searchai all play the new rules from here. No config key changed, schema hash unchanged. New: workers/wNNN-rollbacks.jsonl\", \"kind\": \"change\"}" >> runs/epyc-3/events.jsonl
tmux send-keys -t train:launcher "scripts/start.sh --config config/train-epyc-3.yaml" Enter
```

**The first ten minutes.** The launcher log names the new commit in its `start:` line, the schema export succeeds
with hash 3747784266, four servers come up on `cuda:0`, 120 workers are alive, and `runs/epyc-3/errors` gets nothing new.

**The first two hours.** Read rates from minute 10 on.

| Watch | Before | Expect | It means |
|---|---|---|---|
| `selfplay.errors` in `status.json`, new lines in `runs/epyc-3/errors/` | 0 in 12,765 games since restart 1 | 0 | One error: read the line (it has the decks and the seed, and a state file if the game was stuck) and tell the coordinator. Three with the same first line in the first 10,000 games: roll back |
| `selfplay.rollbacks`, and `ls runs/epyc-3/workers/*-rollbacks.jsonl` | 24 in 12,765 games, one worker | 0, and no such file | Any line is a find, not an emergency: it names the card, the prompt and the engine's reason. Send it to whoever owns the engine; the hunter's seeds did not reach it |
| Decisions per game | 132.2 | 132 to 135 (the stand-in self-play games of section 6: 112.7 on `main`'s engine, 113.2 and 113.8 on the branch) | A shift of more than 5% either way: something other than the listed fixes changed a game; stop and look |
| Positions per game | 32.35 | the same within 3% | as above |
| Games an hour | 4,472 | the same within 3%: the audit's payability checks were inside the speed pass's 664 identity games and J1 saw no cost; this job did not time them | below 4,000 for two hours with the servers' `avgBatch` unchanged: tell the coordinator; it is not a reason to roll back |
| Games at the turn limit | 7 in 12,765 | the same rate (about 1 in 2,000) | |
| `fresh_pi_ce` in `metrics.jsonl` | 0.691 over 24 hours, single readings between 0.676 and 0.707 | a rise in the first hours, because the Quick-Draw and Abandoned Hall choices come in a new place in about a quarter and a tenth of games and the net has never seen them there. My guess is 0.70 to 0.72 at the peak, back under 0.70 within two days as the buffer (2,000,000 positions, about 15 hours of play) turns over | Still above 0.72 after 48 hours: the net is not learning the new prompts; look at the policy loss by decision kind before anything else changes. Do not change anything else for 48 hours (the work plan's rule for this restart) |
| `fresh_v_mse` | 0.587, readings between 0.52 and 0.64 | no visible change | |
| `held_v_mse`, `held_pi_ce` | 0.548 and 1.015 at step 280,900 | no step: the held-out games are old-rule games, read by the same net | A step here would mean the restart changed something in the trainer; it should not |
| The first eval | panel 54.9%, epyc2 67.3%, `searchai:strong` 92.5% over 12 evals | inside the scatter of single evals (a 120-game panel eval has a range of about ±9 points). Both sides play the new rules | The series before and after the marker are not the same game: do not read a step at the marker as strength |
| `~/thermal-guard.log` | `ddr5_max` 59 to 66 | the same | |

**The panel lines to read afterwards, and for how long.** Ornn (B6), Irelia (B11, B13), Orianna (B12, B13, and the
counter fix: the net's input for a clockwork gear changes from the legend's object number to 1), Lillia
(B13), Rek'Sai and Mordekaiser (B10), Vex (B1), Sett (the Rampage fix). Seven days each: about 450 games a deck, a
range of about ±5 points. A single day's line (about 64 games) cannot show any of the predicted effects (section 1).

**Rollback** (about 15 minutes):

```bash
cd ~/riftforge
scripts/stop.sh --run runs/epyc-3
git reset --hard "$(cat ~/riftforge-evidence/restart2-prev-head.txt)"
echo "{\"t\": $(date +%s), \"step\": $(python3 -c "import json;print(json.load(open('runs/epyc-3/status.json'))['latestStep'])"), \"label\": \"Restart 2 rolled back: the old rules again\", \"kind\": \"incident\"}" >> runs/epyc-3/events.jsonl
tmux send-keys -t train:launcher "scripts/start.sh --config config/train-epyc-3.yaml" Enter
```

Roll back for: engine errors as in the table; workers that restart or die; a start that fails. Not for a rise in
`fresh_pi_ce`, a rollback line, or a panel eval. After a rollback the buffer holds some new-rule positions; they have
the same schema and leave it within about 15 hours.

**Afterwards.**

- The golden baselines of this tree are in `~/riftforge-evidence/2026-12-23/j2/baselines/` (section 8). The gate
  keeps its own under `~/riftforge-evidence/premerge-baselines/` by commit: the first branch gated after the merge
  records one for the new `main` unless the file of this job is copied there under the merge commit's name.
- `scripts/nightly-hunt.sh` starts running the hunter the night after the merge (it skips it while
  `tools/audit-rollbacks.ts` is not on `main`).
- The website's engine has none of this (section 5). Port the audit before the page gets a net from after restart 2.
- The position suite is `suite-v2` from here (359 positions). Scores of a checkpoint on the whole file are not
  comparable across the restart; rows on the common ids are.

## 10. What was not verified

- **The live net's play under the new rules.** Every game here was played by the rules bot, random moves or a
  stand-in evaluator. How the net's policy loss moves when the two choices come earlier is a guess (section 9).
- **Speed.** Nothing was timed. The 200 stand-in games took 24 minutes on `main`'s engine and 26 on the second
  round's tip, on 8 processes at different times of the same morning: no large cost shows, and that is not a
  measurement.
- **The GPU path and the launcher.** No server, trainer or launcher was started; nothing touched the GPU.
- **The repair of recorded games** (`carry.ts --repair`) is accepted on a fingerprint and on the proofs, not on a
  second engine: the old engine was not replayed beside the new one move by move.
- **The counter fix** was merged and gated here, not reviewed: its author's claims (132 recorded Orianna games
  replay to the recorded result) were not rerun. The merge conflict in Lady of Clockwork was resolved by this job and
  is covered by both sides' tests (`counter-values.test.ts`, `lady-of-clockwork.test.ts`).
- **`selfplay.evalCache`** (restart 1b) came in as `main`'s commits; the gate's suites and identity games ran with
  them, nothing more.
- **Which game of worker 116** made the 24 undone picks, and with which card.
- **The website**: the gap table is from reading the two trees; nothing was merged or run there.
- **The hunter's reach.** It tries every listed play, ability and hide in the states that bot and random games reach.
  The Rampage case appeared once in 6,000 such games after the audit's own 12,000 had not met it; another of that
  rarity may remain. The rollback log is there to name it if the net finds it.
- **Per-commit gating.** The gate ran on the tip, not on each of the 45 commits.

## 11. Predictions and outcomes

| Predicted before the runs (section 1) | Outcome |
|---|---|
| Premerge exit code 2, the two `sharp` failures only | Yes on the final tip. Not in the first round: a Python test of `main`'s, a hard fuzz signature of `main`'s, and three failures of the branch's own that the gate filed under `FAIL(base)` |
| perf-golden changed as declared, 50 to 60 of 664 | 78 of 664 (with the counter fix, which its author put at 20, and this job's two fixes) |
| The fuzz check clean | First round: no, a crash on a fresh seed (also on `main`). Final tip: clean on the gate's 900 games; and 1,200 further games: 0 new repros |
| Hunter all zero | First round: no. One game in 6,000 had an offered choice that undid the play, and the bot picked it once. After the fix: all zero on the same 6,000 games and on 6,000 others |
| Games changed: B1 to B10 together 80 to 130; B11 600 to 720; B14 0 to 5; B12 40 to 90; B13 220 to 320; ce2bbfa to the tip 0 | 107; **749** (above my range: a quarter of games, not a fifth); 0; 73; 266; 0 |
| Decisions per game within +2% of `main`, positions the same within 2% | +0.4% and +1.3% (200 stand-in games each) |
| Second round: the two new fixes change 0 to 3 of 3,000 trace games | 0 |
| Each fix's effect on its deck's panel line: too small to see at 60 games a day | not testable before the restart; the lines to read and for how long are in section 9 |
