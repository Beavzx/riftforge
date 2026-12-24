## 2026-12-24: schema v3 pre-launch review (job R3; branches `review/schema-v3` and `review/schema-v3-on-restart2`; nothing deployed)

Independent review of `feat/schema-v3` (3a249b3) before it goes live. The write-up, with the runbook draft, is
`reports/Schema v3 pre-launch review 2026-12-24.md` (not in git); evidence in `~/riftforge-evidence/2026-12-24/r3/`.
CPU only; the live run was stopped and not touched.

- **Verdict:** go, once two things are settled. (1) v3 is a new run, not a restart of epyc-3 (a run keeps its schema;
  the trainer refuses the old `latest.pt`), and a copied config would warm the learning rate back up to 3.0e-4 from
  epyc-3's 6.45e-5 and put the turn cap back to 60. (2) `feat/schema-v3` does not merge cleanly onto the restart-2
  tree (7fd5dd7) and three of its test files fail there; `review/schema-v3-on-restart2` is the repaired merge.
- **No leak, no inexact surgery found.** New `tests/ai/encode/leak-v3-pool.test.ts`: on the golden's net-played games
  of all 20 decks the v3 frame does not change under two re-deals (98 of 105 v3 columns live in a checked frame), and
  every v3 column equals the value encoded from the player's `getView` state, except the five read from `g.ex.memo`
  (`turn:extra`, `cf:memo*`, `tag:hit*`), which the view strips and which rest on a declaration that the fact is public.
  The surgery of epyc-3's last checkpoint (step 307,161) is bit-identical on 5,000 positions of the shard archive.
- **`tools/schema-golden.ts --rerecord [--ref <commit>]`:** after an engine change, keep the golden's games, cut each
  at the first recorded action the engine refuses, play the cut games on with a seeded random policy, record the v2
  frames again. On `review/schema-v3-on-restart2` the fixture is re-recorded on src identical to 7fd5dd7 (13 of 45
  games cut, 3,870 positions). `--record` could not do it: it replays the same position-suite games.
- **Trainer fix (`python/riftzero/train.py`):** with `emaDecay > 0` and `hidWeight > 0`, a checkpoint that found 100
  to 511 held-out positions raised `KeyError: 'held_n'` and ended the trainer (the launcher then aborts the run). No
  run had started from step 0 with both on. Found by a CPU dry run of a schema-v3 run. Test:
  `test_hidden_head.py::test_a_young_held_out_set_does_not_end_the_trainer`.
- **`tests/ai/encode/declared-facts.test.ts`:** pins the declared-facts registry. The schema hash covers column names
  only, so a changed declaration changes what `cf:*` means with the hash unchanged.
- **On the restart-2 merge only:** `rad-070-167` declares `playedToBf:{controller}`, the engine's count its discount
  reads since the engine audit (the branch declared the script's tracker key, which is now only one of three ways the
  discount comes on). No schema or hash change.
- **`tools/surgery-device-check.py`:** the surgery's exactness check on a chosen device and autocast type (the GPU
  bf16 level the prototype could not run). Tested on CPU, fp32 and bf16: bit-identical on 512 archive positions.
- **Found, not fixed, not v3:** `determinize()` re-deals an opponent's facedown card the player may look at this turn
  (`src/ai/determinize.ts` `shownTo()` does not ask the `seeFacedown` rule): 9 of 4,504 observations of the golden
  games. `python/tests/test_holdout_ledger.py::test_bundle_trusts_the_ledger_and_only_a_valid_one` fails on untouched
  7fd5dd7 as well.
- **Gates on `review/schema-v3-on-restart2`:** tsc (the 3 known `sharp` errors); full suite 9,699 tests, 9,696 pass,
  1 fail (`tests/ui/art.test.ts`), 1 todo, 1 skipped; pytest 332 passed, 3 skipped, 1 failed (the ledger test above);
  fuzz 200 games seed 1 under `RIFTFORGE_SCHEMA=3`: 0 new repros; `perf-golden.sh check` against the audit's baseline:
  664 of 664; `perf-identity.sh` under schema 2 against untouched 7fd5dd7: 40 of 40 games identical.
