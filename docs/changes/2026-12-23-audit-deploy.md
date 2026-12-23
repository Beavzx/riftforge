## 2026-12-23: the engine audit made ready to deploy (job J2; branch `deploy/audit-2026-12`; not merged, nothing restarted)

`deploy/audit-2026-12` is `main` 0b1e972 (restart 1) with the engine audit (`audit/engine-cards-2026-12`, aff84c3: 14
fixes, the section of 2026-12-22 above) and J1's `canPlayUnitTokenAt` patch merged in, plus what the gate found. It
fast-forwards from `main`. The gate's numbers, the tables and the restart-2 runbook are in
`docs/reviews/engine-audit-deploy.md`.

- **Also merged in, at the coordinator's request:** `fix/counter-object-ids` (J10, f5f9343: the `clockwork` and
  `replaced` counters hold 1 and the reference is in `g.ex.memo`; its own fragment is
  `2026-12-23-counter-object-ids.md`) and the two commits of restart 1b (`selfplay.evalCache`, 9f9fdc5 and 93b44c8).
  One conflict each: Lady of Clockwork in `src/cards/scripts/batch-B8.ts` (the audit's "at once" timing kept, with
  the counter fix's `clockworkBy` in place of the object number) and `python/tests/test_epyc3_launch.py` (`main`'s
  version kept).
- **Two engine fixes found by the gate, each with a test that fails without it.**
  - *An optional additional cost is offered only if it can be paid on top of the chosen targets' Deflect*
    (`src/engine/play.ts`, `offerAdditional`). Rampage's "you may pay [C]" was asked against the play's cost without
    the Deflect of the enemy unit already chosen; with Power for one of the two, "yes" undid the whole play ("cannot
    pay 3 A B"). After the targets the check now uses the total that is charged, as the rule costs, Accelerate and
    Repeat already did (CR 355.16). Found by the hunter on fresh seeds (seed 4002183: one game in 6,000, and the bot
    picked it). Test: `tests/cards/audit/enumeration-vs-payment.test.ts`.
  - *A unit token for a battlefield that is no longer in play is not created* (`src/cards/helpers/B3.ts`,
    `playUnitTokens`). Fuzz seed 927638, on `main` too: Emperor's Dais resolved its Sand Soldier with the battlefield's
    index -1 and the engine threw. The card is in no pool deck. Repro `tests/fuzz-repros/6669f8209a.json`.
- **Fuzz seed 362263 (Orb of Regret, "listed activate rolled back: cannot pay A")** is fixed by the audit's B2
  (879c172): an ability is listed only if some mandatory target can be paid for, Deflect included. The repro is filed
  as fixed (`tests/fuzz-repros/56c3b75161.json`; it fails on `main`).
- **Blade Dancer, Jonathon's ruling of 2026-12-23** (`docs/rulings.md`): the engine agreed already; pinned by
  `tests/cards/audit/blade-dancer.test.ts` (four tests, one through `FactoredEnv` with the self-play filters).
- **The rollback log.** Every self-play game with an undone pick appends one line to
  `runs/<name>/workers/wNNN-rollbacks.jsonl`: per pick the turn, seat, deck, the decision's kind and prompt, the card
  of the play in progress, the option's key and the engine's reason (`RollbackError.reason`). `playGame` takes
  `onRollback`, which reads only: `GameResult` is unchanged and so is every identity hash
  (`tests/ai/selfplay/bot-rollback.test.ts` compares the result with and without it). No config key; a healthy
  engine writes nothing. `tools/perf-selfplay.ts --rollbacks <file>` does the same for the identity games. Before
  this the run kept one counter per worker, and nobody could say which card the count came from.
- **The position suite is carried over the rule changes** (`tools/position-suite/carry.ts`,
  `data/position-suite/suite-v2.json.gz`, `docs/ai/position-suite.md` section 11): 359 of 406 positions and 191 of
  200 mirrors still stand, every kept claim proved again on this engine. `SUITE_FILE` is v2; ids and fast marks are
  unchanged. Scores over the whole file are not comparable across the restart; rows on the 359 common ids are.
- **`python/tests/test_epyc3_launch.py`** follows restart 1 (`selfplay.concurrentGames` 6). It has failed on `main`
  since 0b1e972.
- **For whoever merges:** `scripts/premerge.sh` compares failing test FILES with the merge base, not failing tests.
  `tests/ai/position-suite/suite.test.ts` has a todo test that prints as failing on `main`, so three real failures
  of this branch in that file were reported as `FAIL(base)`. Read the log of a `FAIL(base)` suite part before
  trusting it.
