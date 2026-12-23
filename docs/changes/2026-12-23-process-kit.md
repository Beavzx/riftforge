## 2026-12-23: the process kit's scripts (job J6b; branch `feat/process-kit-scripts`; nothing installed, the run untouched)

Seven tools around the run; how to use each is in `docs/process-kit.md`. No engine, encoder, training or dashboard
file changes. The cron lines are written to `scripts/cron/riftforge.cron` for Jonathon to install; no script
installs them.

- **`tools/digest.py`** writes a markdown page and a JSON file about a run, with an `alarms` list. Alarm codes:
  `drift`, `engine_error`, `rate_low`, `status_stale`, `not_running`, `workers_down`, `ckpt_stale`, `guard_missing`,
  `thermal`, `eval_code`, `disk_low`, `side_job`, `nightly`, `nightly_missing`, `transcripts`, `digest`. It reads
  only; on epyc-3 it takes 1.7 s (1.0 s of it a pause between two readings of `/proc`), 0.75 CPU-seconds and 55 MB
  (one run, 2026-12-23 00:43 UTC, 369 eval files). The eval readings and the drift alarm are
  `python/riftzero/dashboard.py`'s own functions (`read_evals`, `read_events`, `read_starts`, `read_eval_files`,
  `panel_summary`, `drift_summary`); a test pins that those names exist.
  - The rate alarm is on positions written per hour (`positions_seen` in `metrics.jsonl`), not games per hour: the
    run has no cheap per-game time series. Positions per game depend on the opponent mix.
  - An eval that ran another commit than the start line is an alarm only if a file outside `docs/`, `reports/`,
    `research_notes/` and `*.md` differs. Today: start line 2963a4f, evals from step 270,750 ran d074c95, the
    difference is `CLAUDE.md`; it is a line under "What changed".
  - Side jobs are grouped by the worktree their processes run in; caps come from
    `~/riftforge-evidence/side-jobs/caps.json` (default 6). That file does not exist yet, so today's digest alarms on
    every job over 6 busy processes or 7 cores.
- **`scripts/premerge.sh <branch>`**: merge check, `tsc`, the suite in four parts, pytest, 900 fuzz games,
  `perf-golden` against the merge base, the identity goldens, the leak test, the schema hashes; one table; logs in
  `~/riftforge-evidence/<date>/premerge-<branch>/`. It works in its own temporary worktrees, at nice 19, with the
  GPU hidden from every check. Exit code 0 only if every check passed; 1 for a failure of the branch's; 2 when the
  only failures are also at the merge base (`FAIL(base)`: the same `tsc` errors, the same failing test files, or a
  fuzz signature that the same seed shows there); 3 when a check was left out or could not run. `perf-golden` and
  the schema regeneration are answered "same inputs" when the branch changes none of the files they read.
- **`scripts/keep-evidence.sh <job> <paths>`** copies to `~/riftforge-evidence/<UTC date>/<job>/`, writes
  `SHA256SUMS` and a `MANIFEST.txt` line, and refuses to overwrite a kept file with other content.
- **`scripts/shard-archive.sh`**: one pass of `~/shard-archive/loop.sh`'s rules (hard links, 7 days, nothing linked
  under 300 GB free), without the loop's 8-day end.
- **`scripts/start-pinned.sh --commit <c> -- <start.sh options>`** puts a worktree (`~/riftforge-run`) on a named
  commit, links `.venv`, `node_modules` and `runs` from the main checkout into it and starts the run from there. The
  run directory does not move. `.gitignore`: `/runs/` and `.venv/` became `/runs` and `.venv`, so those links are
  ignored too.
- **`scripts/nightly-hunt.sh`** and **`tools/nightly-signatures.py`**: 1,000 fuzz games and 1,000 games of
  `tools/audit-rollbacks.ts` on that night's seeds, six at a time at nice 19, results under
  `~/riftforge-evidence/nightly/`, a ledger of signatures seen. A signature not in the ledger (or, for the fuzzer, in
  the repository's repro files and run records) reaches the digest as an alarm with its repro seed. The hunt's first
  night is a baseline and reports nothing as new. Without `tools/audit-rollbacks.ts` (it is on
  `audit/engine-cards-2026-12`) the hunt is reported as skipped and the fuzz still runs.
- **`tools/changelog.py`** and **`docs/changes/`**: a branch adds `docs/changes/<date>-<name>.md`; `assemble` rewrites
  the block between two marker lines at the end of this file. Everything above the first marker is left byte for
  byte. This section is the first fragment.

**Tests.** `python/tests/test_digest.py` (21 tests: a run directory built to trip each alarm, and a healthy one),
`test_nightly_signatures.py` (3), `test_changelog.py` (8, one of which merges two branches that each add a fragment
in a scratch repository: no conflict).

**Run by hand, 2026-12-23** (what each printed is in the job's report):
- The digest on epyc-3, read-only.
- `keep-evidence.sh` on scratch files: first copy, a repeat, a changed source (refused, exit 2), a missing path.
- `shard-archive.sh` on scratch folders (link, prune, the free-space floor, the lock), then one pass over the live
  run's 8,148 shards into a scratch archive on the same disk: 0.35 s; the scratch archive was removed.
- `start-pinned.sh` with the mock backend in a scratch runs directory on port 48190: 4 games; the start line and an
  in-process eval carry the pinned commit; a second start, an edited worktree and a missing commit are refused.
- `nightly-hunt.sh` at full size from a scratch checkout of `audit/engine-cards-2026-12` (ce2bbfa), 6 processes:
  8 min 55 s; 1,000 fuzz games in 339 s with one known soft signature (`long-game`, 14 games), 1,000 hunt games in
  18.8 process-minutes with no signature. Also the skip paths: no hunt tool, and a stale thermal guard.
- `premerge.sh` on a scratch branch built to fail, and on this branch (table in the job's report).

**Not verified.**
- No cron line has run from cron.
- The pinned start with the torch backend, on a real restart, and the thermal guard stopping a pinned run.
- A new hunt signature from a live night: the hunt found none in 1,000 games. The parser was run on an earlier real
  report of 6,000 games (20 signatures; the 12 with a dumped state got their seed) and on synthetic reports.
- `premerge.sh`'s `tools/perf-identity.sh` step: that tool is not on `main` yet, so only the "not present" path ran.
- The digest's `rate_low`, `engine_error`, `drift`, `thermal`, `disk_low` and `nightly` alarms on the live run: none
  of those conditions holds today, so they are tested on built run directories only.

**Found on the way** (neither is this branch's; both are for whoever owns the area):
- `npx tsc -p .` is not clean on `main` as checked out on the EPYC: three files import `sharp`
  (`tests/ui/art.test.ts`, `tools/bundle.ts`, `tools/fake-images.ts`) and it is not in `node_modules` or
  `package.json`. `tests/ui/art.test.ts` fails for the same reason. So the gate's best result today is exit code 2.
- The gate's fuzz, seed 362263 (`node --import tsx tools/fuzz.ts --games 1 --seed 362263`): a soft signature with no
  record in `tests/fuzz-repros`, `legal-rollback: listed activate rolled back: cannot pay A`, card Orb of Regret.
  The repro (132 actions) is in `~/riftforge-evidence/2026-12-23/j6b-gate-first-run/`.
