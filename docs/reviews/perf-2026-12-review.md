# Independent review of `perf/engine-2026-12` (job J1)

Written 23 December 2026 on the EPYC, beside epyc-3. The reviewer is a Claude agent that did not write the branch
and was asked to show that it changes a game. Reviewed: `perf/engine-2026-12` at d176b22 (14 commits on d074c95) and
its account, `docs/perf-2026-12.md`. The protocol and the prediction were committed before any game was played on
the branch (`docs/reviews/perf-2026-12-protocol.md`, commits 3ff9d59 and 3a5aed7).

## 1. Answer

**I could not make it change a game.** On seeds the author never used, a worker on the branch plays exactly the
games `main` plays: 664 golden games and 80 training games are equal row for row (373,061 simulations, 18,126 real steps and 2,254
recorded positions in the training games), under the fast loader, with every kept id list checked against the real
keys, and with every state frozen (no write caught). The fuzzer gives the same summary on 900 games. Beyond the
brief, 49 games of 2v2 and 56 games through the eval tool are equal, and a shadow run that recomputed every
remembered value the old way each time it was served found no difference in 9,265 tests, 664 golden games and 7
training games. With the audit branch and the author's one patch it composes: 664 golden games and 80 training
games equal to baselines recorded on the audit tip alone, the test suite passes with the id-list check on, and the
launcher runs with the fast loader on the mock backend. I see no reason to hold the restart.

Three things came out of the review that are not about a wrong game:

1. **Five of the ten steps had no test of their own.** What 4.3, 4.4, 4.5, 4.8 and 4.9 remember was guarded only by
   whole-game identity, and for 4.5 by the card tests. Of 23 planted faults, four that remove an invalidation in
   4.4 and 4.9 passed the branch's own tests and 27 golden games (section 5). Two test files now guard them
   (section 6).
2. **The "read-only" scopes are not read-only.** The trigger scan runs inside one and writes `g.timestamp` and the
   trigger queue, and card scripts write bookkeeping from inside it (`ex.usage`, `ex.turnFacts`, counters of their
   own in `ex.counts`). None of the values the branch remembers reads any of those fields, so nothing is wrong
   today. It is now a requirement, and nothing enforces it (finding F2).
3. **`nvidia-smi` does not work on this box** (driver 595.99.02 loaded, libraries 595.112.07 since an unattended
   upgrade on 5 December). CUDA itself starts: the inference servers started on 22 December have the new library
   loaded and run. The GPU's load cannot be read after the restart; the runbook uses other signals (section 8).

## 2. What was run

**Trees.** Each is an export of one commit (`git archive`), so nothing written during the review could reach the
code under test. `src` tree ids are in the evidence folder (`trees.txt`).

| Name | Commit | `src` tree | What it is |
|---|---|---|---|
| main | d074c95 | d178e25 | the branch's base, plus `tools/perf-identity.sh` and `tools/perf-selfplay.ts` from the branch (its first commit adds only tool files). `main` at 138a254 has the same `src`, `tools/perf-golden.*`, `tools/fuzz*`, `decks`, `data` and `config` (`git diff`: empty) |
| perf | d176b22 | 9cba174 | the branch tip |
| audit | aff84c3 | 4c80f67 | `audit/engine-cards-2026-12`, plus the same two tool files |
| int | 5600fc6 | b8aca61 | `main` 138a254 + the audit tip + the branch tip + the author's stand-in patch (section 7) |

**Seeds.** The branch's document uses golden offsets 0 and 5000, identity `--seed 1` (games 0 to 39, and 0 to 7 with
the real network), warm-up games from 900000 and fuzzer seed 4242. This review used none of them:

- `tools/perf-golden.sh` with `GOLDEN_OFFSET=310000 RIFTFORGE_SCHEMA=2 RIFTFORGE_KNOWN=1`: 64 self-play games (rng
  seeds 319000 to 319063, game seeds 311000 to 311063) and 600 engine fuzz games (specs 360000 to 360599).
- `tools/perf-identity.sh` with `SEED=20261223 N=80 FROM=0`, hash evaluator, `RIFTFORGE_SCHEMA=2`, and a copy of
  `runs/epyc-3/resolved.json` taken at 01:50 UTC on 23 December (sha256 cc443bfc…; the 20 deck files copied beside
  it and compared with d074c95 and the audit tip: identical). The 80 games: 77 self-play and 3 against SearchAI, all
  20 decks, 79 finished and one at the turn limit.
- Fuzzer: `tools/fuzz.ts --games 900 --seed 771223 --workers 6`.

**How a result was read.** Every arm was run in `record` mode and compared with the baseline by a script of the
reviewer's (`compare.mjs`): every field of every row but the timing has to be equal (the hash, and with it the
status, the winner, turns, actions, decisions, positions, simulations and real steps). The baselines were recorded
under `tsx`, as the live workers run today.

**Limits kept.** Seven processes per stage plus one for the reviewer's own tests, all at nice 19, no GPU, no
inference server (the hash evaluator runs in process), one stage at a time under
`flock ~/riftforge-evidence/heavy-slot.lock`, the thermal guard's log checked before each stage and every five
minutes (`ddr5_max` stayed between 65 and 68 from 01:46 to 06:40 UTC, 294 readings). Three short test runs of the
reviewer's own spawned child processes (the eval-panel test file twice, the eval tool once) and went above eight
processes for under three minutes each.

## 3. Result for each claim

| Claim in `docs/perf-2026-12.md` | Check on fresh seeds | Result |
|---|---|---|
| Golden games identical (600 fuzz games: the whole state, the events, the legal actions and both views after every action; 64 self-play games: every recorded position) | perf against main, 664 games: 83,239 engine actions, 114,923 simulations, 4,999 recorded positions | **pass**: all 664 rows equal |
| Training games identical through the worker's path (every real step's whole state, every shard byte, the telemetry line) | perf under the fast loader against main under `tsx`, 80 games: 373,061 simulations, 9,343 decisions, 18,126 real steps, 2,254 recorded positions | **pass**: all 80 rows equal |
| The same with `RIFTFORGE_CHECK_OBJECT_IDS=1` (every kept id list checked against the real keys on each use) | the 80 identity games under `tsx`, and the 664 golden games | **pass**: all 80 and all 664 rows equal; no list ever differed from the real keys |
| The same with every state frozen (`FREEZE=1`) | the 80 identity games (0 to 20, 21 to 41, 42 to 79) | **pass**: all 80 games, in three runs: `frozen states: 0 writes caught, 0 real steps whose state was not frozen` each time, and every row equal |
| Fuzzer unchanged | 900 games, seed 771223, main and perf | **pass**: the same summary on both: 892 finished, 127,314 actions, the one known soft signature (a game past the turn limit, 8 games), 0 new repros |
| The launcher runs with `harness.tsLoader: fast` and without the GPU | `python -m riftzero.launch --config config/smoke.yaml --backend mock --set harness.tsLoader=fast`, 100 s, scratch runs directory, port 48030 | **pass**: 30 games in 100 s with 0 errors and 0 rollbacks (19,809 simulations), an eval against the bot ran, the launcher exited 0, its log says `Node children load TypeScript with tools/ts-fast.mjs` and the workers' command lines show the loader. The same on the integration tree (27 games, 0 errors, port 48032). Afterwards no process of either run was alive and no port from 48030 to 48039 was open |
| Composes with the audit branch after one patch | int against baselines recorded on the audit tip alone: 664 golden games, 80 identity games (plain and with the id-list check), the test suite with the check on, the fuzzer | **pass**: all 664 golden rows and all 80 identity rows equal (the identity games also with the id-list check on); suite and fuzzer in section 7 |
| 1.83 times as fast | not measured here (the brief was identity). One unplanned reading: the 80 identity games took 1,711 s on main under `tsx` and 880 s on the branch under the fast loader, seven processes each, one run, not interleaved | not a finding either way |

Beyond the brief, to look where the author's checks and the fresh seeds do not reach:

| Extra check | What it covers | Result |
|---|---|---|
| Shadow recomputation (section 4.2) | every value the branch remembers is recomputed the old way each time it is served and compared, in every state the test suite and the golden games reach | **pass**: no difference in 9,265 tests, 664 golden games and 7 training games (counts in section 4.2) |
| 2v2 | 49 engine games with four players, random legal actions, the state, the events, the legal actions and all four views hashed after every action; main against perf. Neither the fuzz games nor self-play play 2v2 | **pass**: all 49 rows equal (21,006 actions; 40 games finished, 9 stopped at the 600-action cap) |
| The eval tool's own game path | `tools/train-eval.ts --backend inproc-hash`, 14 games against each of bot, searchai, searchai:strong and best, main under `tsx` against perf under the fast loader | **pass**: the two outputs are equal in every per-game row (decks, who went first, result, turns) for all 56 games |

## 4. What the branch remembers or shares, what would make it stale, and the test

"Remembered" means: computed once and served again later, where `main` computed it again or copied it. For each,
the state change that would make the value wrong, and the test that makes that change. Tests marked **new** were
written for this review (section 6).

| # | Step | What is remembered or shared | For how long, keyed by | What would make it stale | Test that makes that change |
|---|---|---|---|---|---|
| R1 | 4.2 | A compiled cloner per key list (`util.ts sigsByLength`) | the process; the exact key list | Nothing in a game: it is a function of the key list alone. It is wrong only if the compiled copy differs from the loop | `tests/rules/clone.test.ts` (both paths on real states, key order, `undefined`, shared sub-objects) |
| R2 | 4.3 | The keep-score object is handed to `planWith` without a copy | one read-only scope (the memo existed on `main`; the copy is what went) | A caller that writes to it | None of its own. Only `planWith` reads it (checked by reading). The shadow run compares the rune order with `main`'s comparator on every plan |
| R3 | 4.4 | An object's ability list (`chars.ts abilitiesMemo`) | one scope of one state, and only while nothing is being computed | The state changes while the scope is open, or the list survives into another scope; a caller that writes to the shared array | **new** `tests/rules/scope-memo.test.ts`: a Legion ability appears in the next scope after a hand edit; in every state of 24 real games the served list equals the one computed outside any scope; legal enumeration on the frozen lists |
| R4 | 4.4 | `mayHaveGrantedAbilities` (`mayGrantMemo`) | one scope, also while something is being computed (it reads plain state) | as R3 | **new**, same file: follows a granting modifier added between scopes; equal to the recomputed answer in every state |
| R5 | 4.4 | The play rules that grant a keyword or a keyword cost (`playGrants`' notes) | one scope | as R3; and a change to what `playGrants`' inner `consider` acts on without the same change to the filter of the notes | **new**, same file: Rek'Sai's Accelerate follows the board between scopes; noted answers equal un-noted ones for every hand, champion-zone, trash and rune card in every state |
| R6 | 4.4 | The cost modifiers on the board (`costMods`' notes) | one scope, and only while no static can grant an ability | as R5; and a board that starts to grant abilities | **new**, same file: Eager Apprentice comes and goes between scopes; noted answers equal un-noted ones in every state |
| R7 | 4.4 | `getScript`'s answer per card id (`registry.ts resolved`) | the process | A script or an alias registered or removed afterwards | **new**, same file: a miss, then register, alias, register again, `unregisterPrefix` |
| R8 | 4.4 | The two rune abilities are one object each for every rune | the process | Anything that writes to an ability object | **new**, same file: both are frozen, then five real games are played |
| R9 | 4.5 | What a script's abilities can trigger on (`events.ts triggerIdx`: events, zones, `plainDeps`, `grantStatic`) | the process; the script object | The script's ability list is edited after first use; a new dependency kind that reads a characteristic (both lists name `mighty` and `custom` only) | **new**, same file: the dependency kinds are pinned to five and both lists must name the two that are not plain. The pass-over itself: section 5 |
| R10 | 4.5 | "The board grants no abilities", read once per trigger scan | one scan | The board starts granting during the scan. The scan writes only `g.timestamp`, the queue and script bookkeeping (finding F2) | The shadow run compares every pass-over with the full listing |
| R11 | 4.6 | Entries and records of `ex.hid` are the previous state's objects when unchanged; `entryMembers` remembers what an entry was built from | the line of states; the entry array | An entry or record edited in place; a state copied some other way (its entries are not noted and take the full comparison) | `tests/rules/hidden-track.test.ts` (previous implementation kept and compared after every step; the previous state's text unchanged); `FREEZE=1` |
| R12 | 4.6 | `cloneState` and the determiniser carry `ex.hid` and `ex.known` by reference | the line of states | A write into either record | the same test; `FREEZE=1` |
| R13 | 4.7 | The list of object ids per objects map (`state.ts idLists`) | the objects map; `g.nextObj` and a global count of removals | An object added without `newObject`, removed without `dropObject`, or a stand-in outside `withProbeObject` | `tests/rules/object-lists.test.ts` (every state of real games; a source scan of `src/engine`, `src/cards`, `src/ai`); `RIFTFORGE_CHECK_OBJECT_IDS=1` |
| R14 | 4.8 | The list of static abilities, when it was plain to build (`staticsMemo`) | one scope | as R3; and a list that needed a characteristic or a script test (it is then not kept) | **new**, same file: an anthem put on the board between scopes; `chars` in a scope equals `chars` outside in every state |
| R15 | 4.8 | A parsed keyword text is one shared pair (`keywords.ts SPLIT`); an object without modifiers gets one shared empty list; attachment lists are read without a copy | the process / one call | A caller that writes to one | **new**, same file: the pairs are frozen, then real games are played. The other two are private to `chars.ts` and typed read-only |
| R16 | 4.9 | "This action was validated": the engine's check is skipped | one call | The action was validated against another state than the one it is applied to | **new** `tests/ai/selfplay/validated-step.test.ts`: the root's options applied to a dealt world in which the action is not valid are refused with the engine's own message |
| R17 | 4.10 | A simulation state carries the `ex.hid` of an earlier state | the simulation | A view is made of it; a simulation state becomes a state of the real game | `tests/ai/selfplay/sim-states.test.ts`; the identity hash covers `ex.hid` of every real state |

Two caches that `main` already had sit on the same paths and were not changed in kind: `abilitySources` and the
attachment index (both keyed by the state object, `g.timestamp` and `g.nextObj`).

### 4.1 Reading the diff

All 1,710 lines of `git diff d074c95...d176b22 -- src` were read. What was checked by reading, step by step:

- **4.2.** The compiled cloner writes the same keys in the same order, registers the copy before it descends (so
  cycles and shared sub-objects behave as in the loop) and leaves key lists with digits or `__proto__` to the loop.
- **4.3.** For a cost of nothing, `planWith` on `main` returns `{ plan: { exhaust: [], recycle: [], other: undefined },
  recycles: 0, exhausts: 0 }`; the shortcut returns the same object shape, `other` key included. The sort sees the
  same comparison results on indices as it did on ids, so the order is the same whatever the comparator's quality.
- **4.4.** `playGrants`' inner `consider` returns at once for every ability the notes leave out, and so does
  `costMods`'. The cost-modifier notes are only taken while `mayHaveGrantedAbilities` is false, which is what makes
  `allAbilities` equal to the memoised list. No caller of `activeAbilities` or `allAbilities` writes to the array it
  gets (17 call sites in `src`, all `for … of`, `find`, `some` or a spread).
- **4.5.** A source is passed over only where its abilities are exactly its script's (no granting or copying
  modifier, no static on the board that can grant) and listing them would read plain state only. Effect text of
  attached gear is listed under the gear, so the gear's own script decides. `anyGrantStatics` and the zone test of
  `triggerSources` are the old predicates read from the table.
- **4.6.** The new `trackHidden` gives the old record in each of its branches: an unchanged zone keeps its entry or
  gets the counter plus one when an event names a member; an emptied zone keeps its counter; new zones are added in
  the same order. Nothing but `trackHidden` and `aliasView` reads `ex.hid`.
- **4.7.** Every replaced loop skips an id whose object is gone, or hands the id to a function that does
  (`canMoveUnit`, `hiddenFrom`). Direct writes to an objects map outside the three functions: none in `src/engine`,
  `src/cards`, `src/ai`. `hidden-ids.ts aliasView` builds a new map for a view; `src/ui/mock.ts` and `gallery.ts`
  write to their own mock and view states.
- **4.8.** `collectStatics` has two callers and both are computing when they call, so `main`'s memo never stored;
  the author's statement is right. A plain list is built without evaluating anything, so no nested call can change
  `staticsPlain` under it.
- **4.9.** Every `pick` that returns an action returns it through `finish`, which validates against the node's own
  state. `fc.node === s.node` holds only for the state's own option list.
- **4.10.** `sim` is set by `determinize` and carried by `step` and `applyAction`; `root` sets it false. `trackKnown`
  still runs in simulations, so the seen-card inputs of a leaf are as before.

### 4.2 Shadow recomputation and the scope survey

Reading says the remembered values are right if a scope's state does not change in a way they depend on. To test
that in every state the tests and games reach, and not only through game hashes, a scratch copy of the branch got
an instrument (`shadow/shadow.patch` in the evidence folder; never merged). With `SHADOW_LOG` set, each remembered
value is recomputed the old way at the moment it is served and compared: the ability list, the two note lists,
`mayHaveGrantedAbilities`, the kept statics list, every trigger pass-over (against the full listing), `getScript`,
the rune order and the ready-rune order against `main`'s comparators, the zero-cost plan against `planWith`,
`trackHidden` against `main`'s implementation, validation where it is skipped, and whether a view or a checkpoint
is ever made of a simulation state. With `PURITY_LOG` set, the state is fingerprinted before and after each
outermost read-only scope, and what changed inside is listed with its caller.

**Shadow results.** No remembered value ever differed from its recomputation:

| Run on the instrumented copy | Comparisons made | Differences |
|---|---|---|
| The rules and cards suites (3,041 and 6,224 tests pass, 1 known todo; 124 test processes) | 3,886,075 ability lists; 493,768 cost-modifier and 458,794 play-rule note lists; 3,039,455 `mayHaveGrantedAbilities`; 1,418,965 statics lists; 452,210 trigger pass-overs; 696,835 rune orders, 258,788 ready-rune orders, 388,346 zero-cost plans; 88,946 `trackHidden` records; 127.6 million `getScript` answers | 0 |
| The 664 fresh golden games (rows equal to `main`'s baseline) | 136.0 million ability lists; 5.9 million cost-modifier and 10.2 million play-rule note lists; 51.1 million `mayHaveGrantedAbilities`; 27.1 million statics lists; 9.75 million trigger pass-overs; 7.9 million rune orders, 4.1 million ready-rune orders, 2.7 million zero-cost plans; 180,468 `trackHidden` records; 309,890 skipped validations run after all; 295,890 simulation steps without the view record and 174,116 views, none of a simulation state | 0 |
| Identity games 0 to 6 of the fresh seed, fast loader (rows equal to `main`'s baseline) | 48.3 million ability lists; 3.0 million and 3.5 million note lists; 22.6 million `mayHaveGrantedAbilities`; 10.7 million statics lists; 7.0 million trigger pass-overs; 208,535 skipped validations run after all; 206,797 simulation steps without the view record, never followed by a checkpoint | 0 |

The instrumented copy plays the same games: its golden and identity rows equal `main`'s baseline, so the instrument
does not disturb what it measures.

**What is written inside a read-only scope.** Outermost scopes were fingerprinted before and after (every one in
the first two runs, a sample in the other two); a write that is taken back before the scope ends does not show.

| Run | Scopes | With a write | What was written, and where |
|---|---|---|---|
| Rules, conformance, basics and puzzle suites (3,041 tests) | 772,364 | 2,308 | all inside the trigger scan (`collectTriggers`): `g.timestamp` and the trigger queue (2,208), `g.timestamp` alone (39), and with them a script counter `ex.counts["B4:mv:mfCaptain:…"]` (58), `ex.counts["b6:playedPermToBf:…"]` (1), `ex.usage["B8:…"]` (2) |
| 12 fuzz games of the fresh golden set (games 30 to 41) | 67,282 | 348 | all inside the trigger scan: `g.timestamp` and the queue (342), `g.timestamp` alone (2), `ex.turnFacts` (4) |
| Cards and Rift Judge suites (6,224 tests), one scope in two | 434,826 of 869,686 | 2,788 | all inside the trigger scan: `g.timestamp` and the queue (2,615), `g.timestamp` alone (69), script bookkeeping in `ex.usage`, `ex.counts` or `ex.turnFacts` (104) |
| 7 self-play and 28 fuzz games of the fresh golden set, one scope in three | 306,315 of 918,955 | 1,695 | all inside the trigger scan: `g.timestamp` and the queue (1,617), `g.timestamp` alone (49), script bookkeeping in `ex.counts`, `ex.usage` or `ex.turnFacts` (29) |

No scope outside the trigger scan left a write behind: legal listing, validation, rule checks, the encoder's
scope in the self-play games, cleanup's read loops. Finding F2 says what follows from the writes inside the scan.

## 5. Planted faults

Twenty-three one-line faults were planted in copies of the branch, each removing an invalidation, dropping a
condition or keeping a value too long, plus one copy with no fault. Each was run against the branch's own four test
files (13 tests), the reviewer's two new files, and 27 games of the fresh golden set compared with `main`'s
baseline; the four trigger-scan faults also against the cards and rules suites.

| Step | Planted fault | The branch's 13 tests | The 9 new tests | 27 golden games | Cards and rules suites |
|---|---|---|---|---|---|
| 4.2 | the compiled cloner does not register the copy (shared sub-objects are copied twice) | **yes** (2 tests) | no | no |  |
| 4.3 | the rune tie-break (keep the last rune of a domain) is reversed | no | no | **yes** (3 of 27) |  |
| 4.3 | the zero-cost shortcut does not ask for the keep score | no | no | no |  |
| 4.4 | ability lists are not dropped when a scope ends | **yes** (1 test) | **yes** (2 tests) | **yes** (26 of 27) |  |
| 4.4 | `mayHaveGrantedAbilities` is not dropped when a scope ends | no | **yes** (2 tests) | no |  |
| 4.4 | the play-rule and cost-modifier notes are not dropped when a scope ends | no | **yes** (3 tests) | no |  |
| 4.4 | `registerScript` does not clear `getScript`'s remembered answers | no | **yes** (1 test) | no |  |
| 4.4 | cost-modifier notes are taken although a static could grant abilities | no | no | no |  |
| 4.4 | notes are served while a characteristic is being computed | no | no | no |  |
| 4.4 | ability lists are stored and served while a characteristic is being computed | no | no | no |  |
| 4.5 | the trigger pass-over ignores a granting or copying modifier on the object | no | no | no | no |
| 4.5 | the trigger pass-over ignores that the board can grant abilities | no | no | no | no |
| 4.5 | the trigger pass-over ignores `plainDeps` | no | no | no | no |
| 4.5 | of an ability that listens to several events only the first is recorded | no | no | no | **yes** (87 and 1 tests) |
| 4.6 | an unchanged zone is not re-aliased when an event names a member | **yes** (1 test) | no | **yes** (8 of 27) |  |
| 4.6 | the counter of a shared entry is raised in place | **yes** (2 tests) | no | **yes** (8 of 27) |  |
| 4.7 | the id list is not retired when `g.nextObj` advances | **yes** (2 tests) | **yes** (3 tests) | **yes** (9 of 27) |  |
| 4.7 | `dropObject` does not retire the id lists | **yes** (3 tests) | **yes** (1 test) | no |  |
| 4.7 | `withProbeObject` does not retire the id lists when it adds the stand-in | **yes** (1 test) | no | no |  |
| 4.8 | the kept statics list is not dropped when a scope ends | no | **yes** (2 tests) | **yes** (6 of 27) |  |
| 4.8 | the statics list is kept even when it was not plain to build | no | no | no |  |
| 4.9 | every action from the factored layer is passed as validated | no | **yes** (1 test) | no |  |
| 4.10 | the root of the real game is marked as a simulation state | **yes** (1 test) | no | no |  |

The copy with no fault passes everything. Read by row:

- **Caught by the branch's own tests (8):** every fault in 4.2, 4.6, 4.7 and 4.10, and ability lists kept past
  their scope (through the search test of `sim-states.test.ts`).
- **Caught only by the new tests (4):** `mayHaveGrantedAbilities` and the notes kept past their scope, `getScript`
  not cleared, every action passed as validated. A fifth, the statics list kept past its scope, is caught by the new
  tests and by 6 golden games, and by none of the branch's tests.
- **Caught only by the card and rules suites (1):** the event-list fault of 4.5 (87 card tests and one rules test).
  The pass-over has no test of its own; the cards are its test.
- **Caught by nothing (8):** finding F3. A ninth copy with both pass-over conditions removed at once was run by hand
  against two test files: three Relentless Pursuit tests fail.
- **What two full training games see.** Seven of the faults were also run on identity games 3 and 71 of the fresh
  seed (a self-play game of 25 turns and a SearchAI game of 11): only the root marked as a simulation state is
  noticed (both games). The notes kept past their scope were then run on all 80 identity games: 21 differ from `main`'s baseline.

So a small set of games is a weak detector for some of these faults, and the right reading of "all identical" in
section 3 is by its size: 664 golden games and 80 training games, with the shadow run of section 4.2 as the direct
check that no remembered value was ever served wrong.

## 6. Findings and tests added

None of these is a wrong game. Each says what was found, what it rests on, and what was done or is suggested.

**F1. Four planted faults in steps 4.4 and 4.9 passed everything the branch ships.** `mayHaveGrantedAbilities`
kept past its scope, the notes kept past their scope, `getScript`'s answers not cleared on registration, and every
action passed as validated: each passes the branch's four test files and 27 golden games (section 5). Two full training games notice none of the four; the full set of 80 does notice the notes (21 games differ), the only one of the four that was run on it.
Steps 4.3, 4.4, 4.5, 4.8 and 4.9 came with no test file; their guard was whole-game identity, and the card tests for
4.5. *Done:* two test files (below). With them, every planted fault that removes an invalidation is caught.

**F2. The read-only scopes are written to, and from now on that matters more.** `main` remembered characteristics
inside a scope. The branch also remembers ability lists, the statics list, the two note lists and
`mayHaveGrantedAbilities` there. What is written inside a scope today:

- `scanTriggers` (the scope of `events.ts collectTriggers`) advances `g.timestamp` for every trigger it queues and
  pushes to the trigger queue.
- Card scripts write bookkeeping from inside the scan: five `listen(...)` abilities in `batch-B8.ts` (Orianna
  rad-068-167, sfd-199-221, Chem-Baroness sfd-201-221 and the battlefields rad-163-167 and ven-161-166) write
  `ex.usage` or `ex.turnFacts`; so do Chem-Baroness's `add` matcher, three matchers that call
  `firstThisTurn`, and matchers of two older batches that keep counters of their own in `ex.counts`
  (`B4:mv:mfCaptain:…`, `b6:playedPermToBf:…`). A sixth listener, Neeko's, sets a legend aside, but it is a delayed ability and runs after the
  scope has ended.
- `Ctx.grantedRepeatCost` puts `grantedRepeat` on a chain item and takes it off again around a cost-modifier walk.

The survey of section 4.2 fingerprinted 1,580,787 scopes (two test suites, 40 fuzz games and 7 self-play games) and
found a write in 7,139 of them, every one inside the trigger scan and every one to these fields. None of the remembered values reads `g.timestamp`, the queue, `ex.usage`, `ex.turnFacts`, `ex.counts` or a
chain item's choices: an ability list depends on the script, the object's modifiers and attachment, `ex.playedThisTurn`,
the player's XP, `empowered`, and, for the three `custom` dependencies in the card pool, the XP, the hand size and
the cards played this turn. So nothing is stale today. *Suggested, for the author:* one sentence in
`ARCHITECTURE.md` (a matcher, a condition or a rule test may write `ex.usage`, `ex.turnFacts` and its own keys of
`ex.counts`, and nothing else), and the survey as a check mode beside `RIFTFORGE_CHECK_OBJECT_IDS` (the patch is
`shadow/shadow.patch`: `purityRun` in `chars.ts`). It was not added here, because it would change `src` after the
identity checks.

**F3. Eight cautions in the branch cannot be told from their absence by any test or game.** Removing any one of them
changes no test result and none of the 27 golden games (section 5): the keep-score read in the zero-cost shortcut
(4.3); no cost-modifier notes on a board that can grant abilities, no notes and no ability lists served while a
characteristic is being computed (4.4); the trigger pass-over's three conditions, each alone (4.5); the statics list
kept only when it was plain to build (4.8). They are all on the safe side: the branch remembers less than it could.
Why no test tells them apart:

- Six of them guard the memo rule of `docs/perf-2026-12.md` section 8 (a value may depend on which object was asked
  first, on a board whose statics depend on each other). That needs a dependency that reads a characteristic. No
  card has one: `dep.mighty()` is used by no script, and the three `custom` tests read plain state.
- The pass-over's "no granting modifier on the object" is implied by "the board grants nothing" (an object with a
  granting modifier makes `mayHaveGrantedAbilities` true), and no static in the pool grants a triggered ability (the
  three that grant anything grant an activated one). With both conditions removed together, three Relentless Pursuit
  tests fail (`tests/cards/B2/spells.test.ts`, `tests/riftjudge/r7801.test.ts`), so the pair is guarded.

*Done:* the dependency kinds are pinned by a test, so a new kind cannot become "plain" by default. *Not done:* a
board built from invented cards to make the memo rule bite; it would test the engine's recursion guards more than
this branch.

**F4. Two comments say more than is true.** `chars.ts`: "Like script abilities, nothing writes to them" (the shared
rune abilities), and `events.ts`: "a script's ability list does not change after it is registered". The lists do
not change, but dynamic cost modifiers write to their own ability object every time they are asked
(`dsl.ts selfCostDyn` and `costModDyn` set `ab.energy` and `ab.power` inside `applies`). The notes are safe with
that: `consider` calls `applies` and reads the numbers at once, exactly as the old walk did. Worth a word where the
notes are taken, so that nobody later copies the numbers into the note.

**F5. The stand-in patch for the audit branch is right** (section 7).

**F6. `nvidia-smi` fails on this box** ("Driver/library version mismatch": module 595.99.02 loaded, libraries
595.112.07 installed by unattended-upgrade on 5 December; a module package for kernel 6.8.0-155 arrived on 10
December while 6.8.0-151 is running). Not this branch's doing and not a blocker: the servers started on 22 December
map `libcuda.so.595.112.07` and serve from `cuda:0`. It does mean the GPU's load cannot be read after the restart,
and that a further unattended upgrade could one day stop a restart on a box that must not reboot. The runbook checks
for it. *Suggested, for the coordinator:* hold the `nvidia` and `linux-modules-nvidia` packages
(`apt-mark hold`), which needs Jonathon's yes because it is a system change.

**F7. Small.** `src/ui/gallery.ts` (line 106) adds objects to a view's objects map directly. It is a development
page, not a worker's path, and the source scan of `tests/rules/object-lists.test.ts` covers `src/engine`,
`src/cards` and `src/ai` only. 23 test files delete objects from a state by hand; the loops' skip rule covers that
and the suite passes with the id-list check on.

### Tests added (branch `review/perf-2026-12`)

| File | Tests | What they pin |
|---|---|---|
| `tests/rules/scope-memo.test.ts` | 8 | A state edited between two scopes: the ability list follows a Legion dependency, the cost-modifier notes follow Eager Apprentice, the play-rule notes follow Rek'Sai, `mayHaveGrantedAbilities` follows a granting modifier, the statics list follows an anthem. In every state of 24 real games over all 20 pool decks (3,757 states on the branch): 66,982 ability lists, 138,028 noted answers and every board object's characteristics, asked twice inside one scope, equal what a call outside any scope computes; cost modifiers were at work in 337 of those states, keyword-granting play rules in 87, a board that can grant abilities in 631. 936 legal enumerations run on frozen ability lists. The two shared rune abilities and the shared keyword pairs are frozen and five games played. `getScript` follows `registerScript`, `aliasPrinting` and `unregisterPrefix`. The dependency kinds are exactly five and both lists of non-plain kinds name `mighty` and `custom` |
| `tests/ai/selfplay/validated-step.test.ts` | 1 | 273 dealt worlds stepped with the real root's options end in the same state as with their own options; 273 actions that are not valid in the world they are applied to are refused by the engine's validation ("waiting for player") |

Both files pass on the branch, on the integration branch and type-check (`npx tsc -p .`). They take 15 and 6
seconds.

## 7. Meeting the audit branch

**The branch.** `integration/perf-audit-2026-12` is `main` (138a254), a merge of `audit/engine-cards-2026-12` at
aff84c3, a merge of `perf/engine-2026-12` at d176b22, and the author's stand-in patch as a commit of its own
(5600fc6); this review's tests and document were merged afterwards and change nothing under `src` (tree b8aca61
before and after). The only textual conflict in either merge is `docs/CHANGELOG.md` (both sides kept). Its `src`
is exactly the two branches' changes and the patch: the diff against each tip was compared line by line with the
other branch's own diff, and the only lines outside it are the patch's.

**The patch, judged.** The audit's `canPlayUnitTokenAt` (`src/engine/actions.ts`) put a stand-in object into
`g.objects` under the id `__tokenProbe`, asked the `cantPlayToken` rule about it and deleted it again. The patch
does the same through `withProbeObject`, which retires the kept id lists when the stand-in goes in and again when
it goes out. It is right, and it should stay:

- Without it the source scan of `tests/rules/object-lists.test.ts` fails on the merged code (reproduced: 3 of 4
  pass, the scan fails). With it all four pass.
- Without it nothing else was seen to differ: the audit's two Rockfall Path tests
  (`tests/cards/audit/rockfall-path.test.ts`) pass with and without the patch, also with the id-list check on. The
  stand-in sits in `setAside`, which no board scan lists, and the one rule that asks about it (Rockfall Path) reads
  it by id. So the patch is hygiene, as the author says, and it keeps the guard test meaningful.
- `withProbeObject` throws if a stand-in of that id already exists, where the audit's code would have overwritten
  it. That cannot happen today: the rule does not call back into `canPlayUnitTokenAt`.
- One property that is older than both branches: inside one read-only scope a second stand-in with the same id
  would be served the first one's memoised characteristics. It is not reachable: `canPlayUnitTokenAt` is called
  only from `unitTokenLocations` while an effect resolves, where every rule check opens a scope of its own, and the
  rule decides from the printed type unless a type-changing effect is in play.

**The audit's `payable` check** (`game.ts`) tries an answer on a copy of the play in progress from inside validation
and legal listing, so inside a read-only scope of another state. Everything the speed pass keeps per scope is tied
to the scope's state object (`memoOwner === g` on every read and write) and `withCharsMemo` puts all seven
variables back when an inner scope ends; outside a scope of the copy nothing is stored for it. With 4.9 a search
runs that trial once per answer where it ran it twice.

**Does the audit change a function whose result the speed pass remembers?** No. It touches no line of `chars.ts`,
`events.ts`, `payment.ts`, `state.ts`, `hidden-ids.ts`, `known.ts`, `util.ts` or `registry.ts`. In `play.ts` it
changes target choice, affordability and activation; `costMods`, its `consider` and the notes are untouched.

**Results** (integration tree against baselines recorded on the audit tip alone; the audit changes rules, so its
80 identity games are other games than `main`'s: 55 of the 80 and 54 of the 664 golden games differ between the two baselines):

| Check on the integration tree (5600fc6) | Size | Result |
|---|---|---|
| `tools/perf-golden.sh`, fresh offset | 664 games: 83,060 engine actions, 114,219 simulations, 4,994 recorded positions | **pass**: all 664 rows equal |
| `tools/perf-identity.sh`, fresh seed, fast loader | 80 games: 374,608 simulations, 17,860 real steps, 2,262 recorded positions | **pass**: all 80 rows equal |
| The same with `RIFTFORGE_CHECK_OBJECT_IDS=1`, under `tsx` | the same 80 games | **pass**: all 80 rows equal |
| Test suite with the id-list check on (exported tree, 7 at a time) | rules, basics, conformance, puzzles: 3,041 of 3,041. Cards and Rift Judge: 6,265 of 6,266 with the known todo (RJ#906). AI, fuzz, smoke: 315 of 317; the two that fail need a git checkout (`tests/ai/selfplay/eval-panel.test.ts`), and that file passes 11 of 11 in the integration worktree with the check on | **pass** |
| Fuzzer, 900 games, seed 771223, on the audit tip and on the integration tree | both: 892 finished, 127,308 actions, the one known soft signature (a game past the turn limit, 8 games), 0 new repros | **pass**: the same summary |
| The first 21 identity games with every state frozen (`FREEZE=1`), fast loader | 90,235 simulations, 4,314 real steps, 541 recorded positions | **pass**: `0 writes caught, 0 real steps whose state was not frozen`; all 21 rows equal |
| The reviewer's two new test files and `tests/rules/object-lists.test.ts` in the integration worktree | 8 + 1 + 4 tests | **pass** |

Not run on the integration tree: the golden games with the id-list check on, the shadow instrument, and frozen
states beyond those 21 games. The launcher was (section 3).

## 8. Restart runbook

The coordinator does the restart. Nothing below was done by this review.

**What to deploy.** `integration/perf-2026-12` is `main` with the branch and this review's tests merged; its `src`
is byte for byte the tree checked in section 3 (9cba174). `main` moved from 138a254 to d7874d3 while the review
ran (the dashboard, the process kit and the position suite; nothing under `src`, `decks` or `config`), and the
integration branches were brought up to it, so `git merge --ff-only integration/perf-2026-12` in `~/riftforge`
puts it on `main`. If `main` has moved again, merge instead; the only conflict so far has been
`docs/CHANGELOG.md` (keep both sides), and `git rev-parse HEAD:src` must still print 9cba174…. If the audit goes out at the same restart, use
`integration/perf-audit-2026-12` (section 7) instead; its `src` is b8aca61….

**Before.** Figures of the live run on 23 December at 02:33 UTC, step 276,550 (from `runs/epyc-3/status.json`,
`metrics.jsonl` and `servers/s*.json`; this review's seven processes were running at nice 19 during the last hour):

| Figure | Value | Window |
|---|---|---|
| Games an hour | 3,273 | the 24.4 hours since the restart of 22 December 02:09 (79,926 games; 0 errors, 39 rollbacks, 42 at the turn limit) |
| `gamesPerSec` in `status.json` | 1.01 | as shown at 02:33 |
| Positions written an hour | 104,785 / 105,101 / 102,244 | last 24 / 6 / 2 hours |
| Trainer steps an hour | 614 / 616 / 599 | last 24 / 6 / 2 hours |
| Evaluations a second | 4,868 | the same 24.4 hours; 5,654 requests a second over 20 seconds at 02:41 |
| Evaluations per game, positions per game | 5,354 and 32.5 | the same 24.4 hours |
| CPU per worker, all threads | 1.05 cores | 12 workers over 30 seconds at 02:34 |
| `avgBatch` per server | 45.5 to 47.4 | since the servers started; 26 to 29 over 20 seconds at 02:41 |
| GPU memory | 1,415 MB free of 7,842 | `gpuMem` in `servers/s*.json` at 02:41 |
| Worker memory | 347 MB each (20 sampled) | 02:42; 340 GB of the box's 503 GB available |

**Checks before stopping.**

1. `pgrep -af 'perf-golden|perf-selfplay|fuzz.ts'` is empty (this review's runs have ended) and
   `~/riftforge-evidence/heavy-slot.lock` is free: `flock -n ~/riftforge-evidence/heavy-slot.lock true`.
2. No eval is running: `evalRunning` is false in `runs/epyc-3/status.json`.
3. Nothing of NVIDIA's changed since the last good start: `grep -i nvidia /var/log/apt/history.log | tail -3`
   shows nothing newer than 10 December, and `cat /proc/driver/nvidia/version` still says 595.99.02. The box takes
   unattended upgrades, the libraries are already one release ahead of the loaded module, and there is no reboot
   to fall back on. `nvidia-smi` fails today ("Driver/library version mismatch"); that is the known state and did
   not stop the start of 22 December.
4. `tail -1 ~/thermal-guard.log` is under three minutes old; the guard window is running.
5. Node is 22.15 or newer (`node --version`; the box has 22.23.5). On an older Node the schema export fails at
   start-up with a message that says so.

**The change.** Two keys in `config/train-epyc-3.yaml`, nothing else:

```yaml
selfplay:
  concurrentGames: 6      # was 4
harness:
  botRollbackFix: true
  tsLoader: fast          # new; the default is tsx
```

Neither changes a game. `tsLoader` is not part of `resolved.json`. `concurrentGames` changes how many games a
worker keeps in flight, not how any of them is played.

**The restart**, as the earlier ones were done (`runs/epyc-3/restart-fixes.sh` is the pattern):

```bash
cd ~/riftforge
git rev-parse HEAD > /tmp/before-perf.commit                      # for the rollback
scripts/stop.sh --run runs/epyc-3
sleep 15; ps -eo args | grep -E "[r]iftzero\.(launch|train|infer_server)"   # must print nothing
git merge --ff-only integration/perf-2026-12
# edit the two keys, commit the config
N=$(python3 -c "import json;print(json.load(open('runs/epyc-3/status.json'))['latestStep'])")
echo "{\"t\": $(date +%s), \"step\": $N, \"label\": \"restart: perf/engine-2026-12 (same games), harness.tsLoader fast, selfplay.concurrentGames 4 -> 6\", \"kind\": \"incident\"}" >> runs/epyc-3/events.jsonl
tmux send-keys -t train:launcher "scripts/start.sh --config config/train-epyc-3.yaml" Enter
```

**The first ten minutes.**

- The launcher log says `Node children load TypeScript with tools/ts-fast.mjs (harness.tsLoader: fast)`, the schema
  export succeeds with the schema hash unchanged (3747784266), four servers come up on `cuda:0`, 120 workers are
  alive.
- `runs/epyc-3/errors` gets nothing new; `selfplay.errors` in `status.json` stays 0.

**The first two hours.** A worker process spends its first minutes being compiled, so read rates from minute 10 on.

| Watch | Now | Expect | It means |
|---|---|---|---|
| `gamesPerSec` in `status.json` | 1.01 | about 1.6 to 1.7 if the servers keep up (the author's 1.69, range 1.57 to 1.83, is for evaluations a second on a benchmark with a stand-in for the wait) | below 1.3: the servers are the limit, see the last row |
| Evaluations a second (`selfplay.evals` over time, or the sum of the servers' `requests`) | 4,868 | about 8,200 | on 27 November this card was 88% busy at 8,600 |
| CPU per worker (`ps -o %cpu` on the worker processes, or `/proc/<pid>/stat` over 30 s) | 1.05 cores with helper threads | about the same or higher | well below 0.9: workers are waiting for answers. More games in flight will then not help; `concurrentGames: 5` or 4 at the next restart loses nothing |
| `avgBatch`, `rejected`, `failedBatches`, `oomSplits` in `servers/s*.json` | 46; 0; 0; 0 | a larger batch (720 requests in flight against 480); the three counters stay 0 | any of the three above 0: roll back the `concurrentGames` change first |
| `gpuMem` in `servers/s*.json` | 1,415 MB free | about the same (batches are small) | `nvidia-smi` cannot be used |
| Trainer steps an hour and `reuse` in `metrics.jsonl` | 614; 1.50 | steps rise with the positions if the GPU has room (the trainer waits for data today: `reuse` sits at its cap). If the servers take the GPU, steps do not rise and `reuse` falls below 1.5 | Neither is a fault. The learning-rate curve is in steps, so more steps an hour reach step 400,000 before 31 December |
| Evaluations per game and positions per game | 5,354 and 32.5 | the same within a few percent: the games are the same games | a clear shift is the one sign here of a changed game; stop and tell the author |
| Errors, rollbacks, games at the turn limit | 0, 39 and 42 in 79,926 games | the same rates | |
| `~/thermal-guard.log` | `ddr5_max` 66 to 68 | workers are busier, so a little warmer; the guard acts at its own threshold | |
| The first eval after the restart | panel 54.7%, epyc2 64.7%, searchai:strong 91.2% over the last 8 evals (the work plan's figures) | inside the usual scatter of single evals | evals also run on the new engine and loader |

**Rollback** (about 15 minutes, as for any restart):

```bash
cd ~/riftforge
scripts/stop.sh --run runs/epyc-3
git reset --hard "$(cat /tmp/before-perf.commit)"     # or git revert of the merge and of the config commit
tmux send-keys -t train:launcher "scripts/start.sh --config config/train-epyc-3.yaml" Enter
```

To take back only the loader or only the games in flight, set `harness.tsLoader: tsx` or
`selfplay.concurrentGames: 4` and restart; the engine changes need neither. Checkpoints, shards and the replay
buffer are untouched by any of this: no encoder feature changed, and the schema hash is the same.

**Afterwards.** Games an hour before (3,273 over 24.4 hours) and after, over a window of at least six hours, go to
Jonathon. If the workers' CPU share falls well below 0.9 the servers are the limit, which is the trigger for the
work plan's reserve job RA.

## 9. What was not verified

- **Speed.** No timing rounds were run. The 1.83 and the per-step table are the author's.
- **The GPU path.** Nothing here touched the GPU, the torch backend or the live inference servers. Whether the one
  card serves 1.4 to 1.7 times the evaluations is the open question of the restart, as the author says.
- **A live game cannot be replayed** (batched GPU floats depend on what shares the batch). What was checked is the
  code path with an evaluator that answers a position the same way every time.
- **The real network.** The author's 8 games with step 258,000 on CPU servers were not repeated: the hash evaluator
  reaches the same engine, filter, search and shard code, and a server on this box would have competed with the
  live run for CPU.
- **Per-commit identity.** The fresh-seed checks were run on the branch tip, not on each of the ten commits.
  Leaving one commit out would need its own check.
- **Frozen states on the integration tree** were run on 21 of the 80 games. The audit's `payable` check runs the
  engine on a copy inside validation; the frozen run covers it only as far as those games reach it.
- **The website.** `site-next-1217` conflicts with this branch in three hunks (the author's note); not merged, not
  tested. The browser's behaviour when `new Function` is refused was not tried.
- **The home PC, Node older than 22.15, 2v2 beyond 49 random games.**
- **Boards with statics that depend on each other** (the memo rule). No card makes one; none was built.
- **The planted faults are 23 of many possible.** They cover each remembered value's invalidation and each
  condition, once. A fault of another shape may pass where these were caught.

## 10. Prediction and outcome

| Predicted before the first game on the branch | Outcome |
|---|---|
| No mismatch on the branch on fresh seeds: 95% | No mismatch |
| No mismatch on the integration tree with the author's patch: 88% | No mismatch |
| At least one remembered value whose invalidation can be removed without a test failing: 70% | Four (section 5), until the new tests |
| The commit most likely to be wrong: 4.4, the ability lists and notes per scope | Not wrong. It is where three of the four unguarded invalidations and three of the eight untestable cautions were |
| Second: 4.7, the kept id list | Not wrong, and the best guarded: every planted fault in it is caught by the branch's own test file |
| The identity instruments catch an id list that is never retired, and a note served across scopes | The first: yes, 9 of 27 golden games. The second: not by 27 golden games and not by two training games; by the full 80 training games, yes (21 differ) |
| At least one planted fault in the rarer paths is caught by no game and only by a unit test, or by none | Yes: the event-list fault of 4.5 is caught by 88 card and rules tests and by no golden game; eight are caught by nothing (finding F3) |
