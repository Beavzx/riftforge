## 2026-12-24: E1 — the Bounty Hunter rollback is the audit's fix (pinned for the whole pool); shard files load in a total order

Two findings of the pre-merge gate of `feat/inference-throughput` (2026-12-24 13:40 UTC), and one of the
`~/riftforge-obs` worktree. No engine file changed.

### 1. Fuzz seed 790212: Bounty Hunter, "listed activate rolled back: cannot pay A"

- **It was a bug on `main` (93b44c8) and the engine audit already fixes its cause** (879c172, in `feat/obs-keys`
  7fd5dd7). The state, 155 actions in: player 1's legend Bounty Hunter ("[T]: Give a unit [Ganking] this turn.") is
  ready, the only unit on the board is the opponent's Pouty Poro (Deflect), player 1 has no rune in play and an empty
  pool. Choosing the Poro costs [A] more and nothing can pay it. On `main` `getLegalActions` lists the activation and
  `applyAction` undoes it; on 7fd5dd7 the same state (same hash of the state's JSON on both trees) lists only
  `endTurn`, and `validateAction` refuses the activation.
- Cause, as in `docs/reviews/engine-audit-deploy.md` section 3 (Orb of Regret, seed 362263, the same signature
  `56c3b75161`): `canActivate` (`src/engine/play.ts`) checked that a target exists and that the ability's own cost can
  be paid, not that some mandatory target can be paid for; and the target choice of an activation ignored Deflect.
  The audit made both ask `payableChoices` (CR 355.16, 809). No ruling is touched and no card has a rule of its own.
- **Other cards of the same shape.** With the audit's two changes to activations taken out, a sweep of every card
  with an activated ability that takes a target fails for 17 cards: Iridescent Avian, Pitiless Stalker, Riven, Tools
  of Empire, Soul's Reflection, Matriarch of War, Heart of the Tempest, Arena Kingpin, Xerath, Blood Rose, Divining
  Shells, Voidreaver, Heart of Dark Ice, Iron Ballista, Caitlyn, Orb of Regret, Bounty Hunter. With them in, none.
- Tests (new):
  - `tests/cards/audit/listed-activations-payable.test.ts`: that sweep, kept as a test. 42 cards, each where its
    ability can be used, on four boards where the enemy units have Deflect (one of them Deflect 2), with five amounts
    to pay with: 1,360 states, 563 listed activations, each walked through every choice it offers; none may roll back,
    at once or behind a choice. And the state of seed 790212 built directly: not listed with nothing to pay; with a
    friendly unit that one is chosen without a prompt; with one rune the activation is listed, the rune is recycled for
    the [A], and the Poro has Ganking after the chain.
  - `tests/fuzz-repros/56c3b75161-bounty-hunter.json`: the fuzzer's own record of seed 790212, filed as fixed, so
    `tests/fuzz/regressions.test.ts` replays it (it fails on `main`). The file has its own name because the signature,
    and so the hash, is the one of the Orb of Regret record.
- Note for the gate: a signature with a record in `tests/fuzz-repros` counts as "seen before" whatever the record's
  status, so a signature filed as fixed that comes back (this one, on any card) would pass the fuzz check as long as
  it is soft. Not changed here.

### 2. Five trainer tests that failed under load: the order the replay window loads shard files in

- **Cause: the trainer, not the tests' arithmetic.** `ReplayWindow.refresh()` (`python/riftzero/dataset.py`) sorted the
  new shard files by mtime and nothing else. A file's mtime is the kernel's tick clock (1 ms on the EPYC,
  `CONFIG_HZ=1000`), so files written close together can share one, and Python's sort then leaves them in the order
  the directory lists them: on ext4 an order by a hash of the names, not the order written. The window is a list in
  load order and a batch is drawn by index, so two runs on byte-identical shard files trained on different batches from
  step 1 whenever two files had shared a tick in one of them.
- **Proof that this is what the gate saw:** the step-1 numbers in the gate's log are reproduced to the last digit by
  swapping two neighbouring files in the load order of the tests' own run: files 2 and 3 for
  `test_trainer_off_is_identical_and_on_trains` (loss_value 0.9656676650047302, grad_norm 1.6584666967391968), files
  23 and 24 for `test_trainer_logs_fresh_bias_only_when_asked` (loss_value 0.9577893018722534, grad_norm
  1.7398055791854858). The differences were never rounding: they were one or two different rows in a batch of 32.
- **Why load:** the tests write a shard every 1.23 ms or more (measured at 3.1 GHz), longer than a tick, so normally no
  two share an mtime (0 of 12,000 files on a quiet box, and none with 24 busy loops pinned to the test's own 4 CPUs).
  What does it is the tick clock itself standing still, and that came in bursts while other heavy jobs were starting
  on the box, not with the load average as such:
  - 17:30-17:38 UTC, load average rising from 50 to 210: file stamps up to 6.5 ms stale (1.9 ms is the most a working
    tick allows), and 10 of 4,800 freshly written test shards shared an mtime; 3 of those 80 directories would have
    loaded out of written order.
  - 17:38-17:50, load average 210 falling to 155: the unfixed tests passed 30 runs of 30; from 17:44, 0 of 21,600
    files tied and no stall in 200 s.
  So the tests pass when rerun, alone or not, unless a burst falls on the 75 ms in which a test writes its shards. What
  the kernel was doing in the bursts was not identified (not the once-a-minute `ipmitool` cron job: three of those
  passed without a stall).
- **Fix:** the order is now total: mtime, then name (`_arrival` in `dataset.py`, used by `refresh()` and
  `prune_files()`). `tools/make-ab-bundle.sh` already listed a bundle's files in exactly that order. Where no two new
  files share an mtime nothing changes.
- **What it means for runs.** The trainer was nondeterministic in this one respect: the same shard files could load in
  a different order in another directory or on another filesystem. A live run is not affected in any way that matters
  (of the 8,213 shard files of epyc-3 on disk today none shares an mtime with another; and a live run's refresh times
  are not reproducible anyway). It does matter for anything that reruns a trainer on fixed files and compares: the
  tests, and an A/B bundle on another machine. The live trainer picks the change up at its next restart from a tree
  that has it; nothing needs doing.
- Tests (new): `test_riftzero.py::test_shard_files_with_the_same_mtime_load_in_name_order_whatever_the_directory_order`
  (window and pruning, with a directory that lists its files backwards) and
  `test_train_options.py::test_shards_written_in_one_tick_train_the_same` (the real trainer: every file in one tick,
  and eight files a tick, give the weights and metrics of the plain run). Both fail on the trainer of 7fd5dd7.
- Proof on the five tests: with shard mtimes rounded down to a 10 ms or 2 ms grid as they are written (what a kernel
  with a coarser tick does; a pytest plugin outside the tree, tests and trainer untouched) the trainer of 7fd5dd7 fails
  exactly these five, 4 runs of 4; the fixed one passes 4 of 4 without load and 3 of 3 under 24 busy loops pinned to 4
  CPUs at nice 19, and 2 of 2 under that load with the kernel's own stamps.

### 3. `test_holdout_ledger.py::test_bundle_trusts_the_ledger_and_only_a_valid_one` in a worktree without `.venv`

- Cause: `tools/make-ab-bundle.sh` runs `.venv/bin/python` of its own checkout and otherwise `python3`.
  `~/riftforge-obs` has no `.venv` link, the system `python3` has no torch, and without torch the script cannot read
  the hold-out ledger from the checkpoint: it says so on stderr and uses the time rule alone, so the three files the
  ledger vouches for were missing from the test set. Reproduced in a fresh worktree of 7fd5dd7 without the link.
- Fix: the script takes its interpreter from `RIFTFORGE_PYTHON` when set (else as before), and the test passes its own
  interpreter. The other scripts under `scripts/` choose the same way and will also use the system `python3` in that
  worktree: `ln -s ~/riftforge/.venv ~/riftforge-obs/.venv` is still the thing to do there.
