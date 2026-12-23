# Review of `perf/engine-2026-12`: protocol (job J1)

Written 2026-12-23 before any game was played for this review. The reviewer did not write the branch.

## Question

Does a self-play worker on `perf/engine-2026-12` (d176b22) play exactly the games `main` plays? One game hash that
differs is a "no".

## Trees

Exported with `git archive`, so nothing written during the review can reach them. `src` tree ids are in
`~/riftforge-evidence/2026-12-23/perf-review/trees.txt`.

| Name | Commit | Notes |
|---|---|---|
| main | d074c95 | plus `tools/perf-identity.sh` and `tools/perf-selfplay.ts` from the branch (its first commit, d43f1e2, adds only tool files). `main` at 138a254 has the same `src`, `tools/perf-golden.*`, `tools/fuzz*`, `decks`, `data`, `config` (compared with `git diff`: empty) |
| perf | d176b22 | the branch tip |
| audit | aff84c3 | `audit/engine-cards-2026-12`, plus the same two tool files |
| int | to be built | `main` 138a254 + the audit tip + the branch tip + the author's `canPlayUnitTokenAt` patch. Its `src` is frozen (tree id recorded) before its first check |

## Instruments and seeds

Seeds the branch's document uses: golden offsets 0 and 5000; identity `--seed 1`, games 0 to 39 (and 0 to 7 with the
real network), warm-up games 900000 and up; fuzzer seed 4242. This review uses none of them.

| Instrument | Setting | Games |
|---|---|---|
| `tools/perf-golden.sh` | `GOLDEN_OFFSET=310000 RIFTFORGE_SCHEMA=2 RIFTFORGE_KNOWN=1` (self-play rng 319000 to 319063, game seeds 311000 to 311063, fuzz specs 360000 to 360599) | 64 self-play + 600 engine fuzz |
| `tools/perf-identity.sh` | `SEED=20261223 N=80 FROM=0`, `RUN` = a copy of `runs/epyc-3/resolved.json` taken 2026-12-23 01:50 UTC (sha256 cc443bfc… before the deck paths were pointed at a frozen copy of the 20 deck files), `RIFTFORGE_SCHEMA=2`, hash evaluator | 80 training games |
| fuzzer | `tools/fuzz.ts --games 900 --seed 771223 --workers 6` | 900 |

Every arm is run in `record` mode and compared with the baseline by `compare.mjs` (the reviewer's, in the evidence
folder): every field of every row but the timing must be equal. The baseline is recorded under `tsx`.

Arms on the branch, in this order: golden; identity under the fast loader (as it would be deployed); identity and
golden with `RIFTFORGE_CHECK_OBJECT_IDS=1` under `tsx`; identity with `FREEZE=1` (games 0 to 39 first, because a
frozen run is about seven times slower; 40 to 79 if the time allows). Then the same baselines on the audit tip and the
same arms on the integration tree.

All runs: at most 7 processes in a stage plus one for the reviewer's own tests, nice 19, no GPU, hash evaluator in
process (no inference server), under `flock ~/riftforge-evidence/heavy-slot.lock`, thermal guard checked before each
stage and every 5 minutes (stop if the log is older than 3 minutes or `ddr5_max` is 74 or more).

## Reading rule

| Outcome | Meaning | What follows |
|---|---|---|
| Every row equal in every arm | The claim holds on these seeds | The review reports pass per claim, with the remembered values and their guards |
| Any row differs on the branch | The branch changes a game | Stop. Report the seed and the first step that differs. No deploy |
| A row differs only on the integration tree | The composition changes a game | Stop the integration; the branch alone is reported separately |
| `FREEZE=1` reports a caught write or an unfrozen step | Something writes to a state that was handed over | Fail for 4.6 and the shared records, whatever the hashes say |
| The baseline cannot be reproduced on `main` itself (a second recording of a few games differs) | The instrument cannot answer the question | Stop and say so |

A planted fault comes before the verdict: a copy of the branch with one invalidation removed must be caught by an
instrument or a test, otherwise "all equal" says little about that remembered value.

## Prediction

A first version of this section was committed (3ff9d59) from the branch's document alone, before the diff was read;
only the baseline recording on `main` was started on it. This is the final version, written after reading
`git diff d074c95...d176b22 -- src` (1,710 lines) and committed before any game was played on the branch.

- No mismatch on the branch on fresh seeds: 95%.
- No mismatch on the integration tree with the author's patch: 88%.
- At least one remembered value whose invalidation can be removed without a test failing: 70%.
- **The commit most likely to be wrong: 4.4 (4a72e84), ability lists and the play-rule and cost-modifier notes per
  read-only scope.** Reading it, I could not find a fault: `consider` returns at once for every ability the notes
  leave out, and the cost-modifier notes are only taken while no static can grant an ability, which is what makes
  `allAbilities` equal to the memoised list. It is still my pick, for three reasons. (1) It remembers the most:
  the ability list of every object, the two note lists, `mayHaveGrantedAbilities`, and `getScript`'s answers for the
  life of the process. (2) Its argument is the longest: it needs every scope to be read-only for these values, and
  the scopes are not strictly read-only (`scanTriggers` advances `g.timestamp` and fills the trigger queue inside
  one; `grantedRepeatCost` edits a chain item and puts it back). `main` remembered characteristics in the same
  scopes, but it rebuilt ability lists on every call. (3) The notes repeat a condition that lives in another function
  (`playGrants`' and `costMods`' `consider`): a later change to one and not the other, such as a merge with a branch
  that touches them, would pass every textual check.
- Second: 4.7 (b9a9999), the kept id list, for its breadth (17 files) and because it turns "nobody writes to
  `g.objects` directly" from a habit into a requirement. Two guards exist (the source scan and the check mode).
- For the integration tree: the audit's `canPlayUnitTokenAt` stand-in inside a read-only scope (a second stand-in
  with the same id in one scope would be served the first one's memoised characteristics; that part is `main`'s
  memo, not this branch's), and any audit change inside a function whose result this branch now remembers.
- What I expect the planted faults to show: the identity instruments catch a kept id list that is never retired and a
  cost-modifier note that is served across scopes; at least one planted fault in the rarer paths (the trigger pass-over
  on a board that grants abilities, or the hidden-zone record after a cancel) is caught by no golden or identity game
  and only by a unit test, or by none.
