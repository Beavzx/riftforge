# The process kit (job J6b, 2026-12-23)

Seven small tools that replace habits which lost work before (agent work plan of 2026-12-22, sections 2.2 and J6).
Nothing here changes the engine, the net, training or the dashboard, and nothing is installed: the cron lines are in
`scripts/cron/riftforge.cron` for Jonathon to install.

| Tool | What it is for | Replaces |
|---|---|---|
| `tools/digest.py` | One page and one JSON file about the run each morning, with an `alarms` list | Nobody reading the drift alarm; an agent reading a healthy run every morning |
| `scripts/premerge.sh <branch>` | The same checks for every branch, one table, exit code 0 only if all pass | Each agent choosing which checks to run |
| `scripts/keep-evidence.sh <job> <paths>` | Results to `~/riftforge-evidence/<date>/<job>/` with checksums | Results under `/tmp` |
| `scripts/shard-archive.sh` | One pass of the 7-day shard archive, for cron | `~/shard-archive/loop.sh`, which ends on 30 December |
| `scripts/start-pinned.sh --commit <c>` | The run executes a named commit from its own worktree | The run executing `main`'s working tree, so `main` cannot take merges |
| `scripts/nightly-hunt.sh` | 1,000 fuzz games and 1,000 rollback-hunt games a night on new seeds | Finding undone plays only when a training game trips on one |
| `tools/changelog.py` + `docs/changes/` | One changelog file per branch, assembled on `main` | Every pair of branches conflicting in `docs/CHANGELOG.md` |

## 1. The digest

```bash
python3 tools/digest.py --run runs/epyc-3                                        # print the page, write nothing
python3 tools/digest.py --run runs/epyc-3 --out-dir ~/riftforge-evidence/digest  # what cron runs
```

With `--out-dir` it writes `latest.md`, `latest.json`, a dated copy of both, one line in `history.jsonl`, and
`state.json` (the sizes of the agent transcripts, so the next digest can say how much was written since). Exit code 0
means no alarms, 10 means alarms. A triage agent is worth starting only when `alarms` in `latest.json` is not empty.

**Cost** (measured on epyc-3, 2026-12-23, 369 eval files, 21 days of metrics): 1.7 s wall, of which 1.0 s is the
pause between two readings of `/proc`; 0.75 CPU-seconds; 55 MB. It reads the last 8 days of `metrics.jsonl` from the
end of the file, the last 24 h of the thermal guard's log, `status.json`, `events.jsonl`, `elo.csv`, the eval files,
the error files, and file sizes. It never opens `runs/<name>/workers/*.jsonl` or a shard.

**The alarms** (each has a `code`; the script's header has the full list):

| Code | Fires when |
|---|---|
| `drift` | The dashboard's drift alarm is on for an opponent of the newest eval. The digest calls `riftzero.dashboard.drift_summary`: there is one implementation |
| `engine_error` | A line in `runs/<name>/errors/*.jsonl` from the last 24 h; the text carries the repro seed, decks and first player |
| `rate_low` | Positions written in the last 24 h are more than 10% under the median of the last 7 days (2-hour bins) |
| `status_stale`, `not_running`, `workers_down`, `ckpt_stale` | `status.json` older than 5 minutes; state not `running`; fewer workers alive than configured; no new checkpoint for 45 minutes |
| `guard_missing`, `thermal` | The guard's newest line is over 3 minutes old or its sensor block is stale; a sensor came within 5 °C of its limit in 24 h, or the guard printed a warning |
| `eval_code` | An eval since the run's last start ran another commit than the start line, or uncommitted changes. If the two commits differ only in `docs/`, `reports/`, `research_notes/` or `*.md` files it is a line under "What changed", not an alarm |
| `disk_low` | Under 300 GB free on the run's filesystem |
| `side_job` | A side job has more busy processes than its cap, or uses more cores than cap + 1, or is busy and not at nice 19 |
| `nightly`, `nightly_missing` | The nightly job found a failure signature never seen before (with its repro seed), or failed; it has reported before but not in the last 36 h |
| `transcripts` | More megabytes of agent transcript since the last digest than `--transcript-alarm-mb` (default 40) |
| `digest` | A section of the digest itself failed; the other sections still report |

**Two things that differ from the brief, on purpose.**

- *The rate alarm is on positions per hour, not games per hour.* The run keeps no cheap record of when each self-play
  game ended: the per-game files are the workers' telemetry (1.6 GB), which the digest must not read. The trainer's
  `positions_seen` in `metrics.jsonl` is the measure the work plan's own table of side-job cost uses. Its weakness:
  positions per game depend on the opponent mix, so a change of mix moves the number without a change of speed. The
  page also prints games per hour since the start and the launcher's current figure, from `status.json`.
- *A docs-only difference between the start line and an eval is not an alarm.* Today the start line says 2963a4f and
  the evals since step 270,750 ran d074c95; the two differ in `CLAUDE.md` only. As an alarm this would fire every
  morning until the next restart and start a triage agent each time. With a pinned run (section 5) it cannot happen.

**Side jobs and their caps.** A side job is a set of busy processes of this user, outside the run's process tree,
whose working directory is in a worktree of the repository (it is named after that worktree's branch) or whose
command line names `tsx` or `riftzero` (named after its folder). The digest cannot know the cap a brief gave a job, so
caps are read from `~/riftforge-evidence/side-jobs/caps.json`:

```json
{ "default": 6, "perf/engine-2026-12": 8, "audit/engine-cards-2026-12": 12 }
```

A job without an entry gets the default, 6 (house rule 2: more than 6 processes is a heavy step). Whoever starts a
job with a higher cap adds a line. "Busy" is more than a tenth of a core over one second; a process with several
threads counts once, which is why cores are compared as well (the fuzzer's `--workers 4` is one process using four
cores).

**Tests:** `python/tests/test_digest.py` builds a run directory that trips each alarm in turn and a healthy one that
trips none; the drift case replays epyc-3's evals to step 122,000.

## 2. The pre-merge gate

```bash
scripts/premerge.sh feat/my-branch --detach        # in the background; the table lands in summary.md
scripts/premerge.sh feat/my-branch                 # in the foreground
scripts/premerge.sh feat/engine-fix --engine-change   # the branch changes engine behaviour on purpose
```

It makes its own detached worktrees of the branch tip and of the merge base with `main` (under
`~/riftforge-premerge`, removed afterwards), so it can run while the branch's own worktree is being edited and it
never touches `~/riftforge`. The table and one log per check go to
`~/riftforge-evidence/<date>/premerge-<branch>/`.

| Check | Passes when |
|---|---|
| `merge` | `git merge-tree` finds no conflict with `main` (nothing is merged) |
| `tsc` | `npx tsc -p .` is clean. On errors it is run at the merge base too: `FAIL(base)` means every error is there as well |
| `suite-1` to `suite-4` | The same test files as `npm test`, in four parts. The failing files of a part are rerun at the merge base: `FAIL(base)` means every one of them fails there too |
| `pytest` | `python -m pytest python/tests` |
| `fuzz` | 900 games on a fresh seed: no hard failure signature and none the tree has no record of. One that fails this is replayed on its seed at the merge base: `FAIL(base)` when it shows there too |
| `perf-golden` | Every engine and self-play game hash is the same as at the merge base. `--engine-change` reports the count of changed hashes instead of failing. The recording of a commit is kept in `~/riftforge-evidence/premerge-baselines/` and used again |
| `identity` | Every `*identity*` / `*golden*` test and every test that reads a golden fixture; `tools/perf-identity.sh` when both trees have it |
| `leak` | `tests/ai/encode/leak.test.ts` |
| `schema` | Regenerating the schema changes no committed file, and both schema hashes are the merge base's. `--schema-change` accepts a new hash |
| `changelog` | A note only: whether the branch adds a fragment |

Exit code 0: every check passed. 1: a check failed because of the branch. 2: the only failures are `FAIL(base)`,
ones the merge base has too, which need fixing on `main`. 3: nothing failed, but a check was left out (`--only`,
`--skip`) or could not run (the thermal guard missing or DDR5 at 74 °C or more).

**`main` fails two checks today, so the best any branch can get is exit code 2.** `tests/ui/art.test.ts`,
`tools/bundle.ts` and `tools/fake-images.ts` import `sharp`, which is in neither `package.json` nor `node_modules`
on the EPYC: `tsc` reports three errors and `suite-4` one failing file. The gate shows both as `FAIL(base)`.

The gate's first full run on this branch also found something in the engine that no record had: fuzz seed 362263
ends in `legal-rollback: listed activate rolled back: cannot pay A` with Orb of Regret (a listed ability whose
payment fails, the "Rollbacks" case of `CLAUDE.md`; a soft signature, the game goes on). This branch changes no engine
file, so the same seed shows it at the merge base: `FAIL(base)`. The repro file is
`~/riftforge-evidence/2026-12-23/j6b-gate-first-run/premerge-feat-process-kit-scripts/fuzz/tests/fuzz-repros/56c3b75161.json`.

Every check runs with the GPU hidden (`CUDA_VISIBLE_DEVICES=""`), so a Python test cannot land on the live run's
card; `PREMERGE_GPU=1` lifts that.

`perf-golden` and the schema regeneration are answered "same inputs" without running when the branch changes no file
under `src/`, `data/`, `decks/` or `tests/fixtures/`, no `.ts` or `.sh` under `tools/`, nor `package.json` or
`tsconfig.json`: those are all the files the two tools read, so the hashes cannot differ. `--full` runs them anyway.

**Time, on 4 processes at nice 19 beside the live run (2026-12-23, one run of each):** `tsc` 25 s (twice when it
has errors to compare); the suite 110 s, 18 s, 509 s and 117 s for its four parts (9,583 tests); pytest 108 s; the
fuzz 410 s; identity 66 s; leak 16 s: 24 minutes in all for a branch with the same engine inputs as its merge base.
`perf-golden` adds 13 minutes for each of its two passes (64 self-play and 600 engine games): 26 when the baseline
has to be recorded, 13 with a kept one. The table of the gate's run on this branch is
`~/riftforge-evidence/2026-12-23/premerge-feat-process-kit-scripts/summary.md`. The script is one shell function,
so editing `scripts/premerge.sh` while a gate runs does not change that run.

By default the branch tip is tested, and `perf-golden` compares it with the merge base, as the brief asks. When
`main` has moved since the branch was cut, the merge result is another tree: `--merged` tests that one (main with the
branch merged in, uncommitted, in the temporary worktree), with `main` as the baseline.

## 3. Keeping evidence

```bash
scripts/keep-evidence.sh pool-ladder-258000 /tmp/.../ladder-results/ summary.md
```

Copies files and folders to `~/riftforge-evidence/<UTC date>/<job>/`, writes `SHA256SUMS` (verify with
`sha256sum -c SHA256SUMS` in that folder) and adds a line to `MANIFEST.txt` (when, host, folder, commit, sources).
A file already kept with the same content is skipped; one already kept with other content stops the script before
anything is copied (exit code 2). Evidence is never overwritten.

## 4. The shard archive

`scripts/shard-archive.sh` is one pass of what `~/shard-archive/loop.sh` does every ten minutes: hard-link every
`*.rfs` of `runs/epyc-3/shards` into `~/shard-archive/epyc-3`, delete links whose shard is more than 7 days old, and
link nothing while under 300 GB is free (it says so and exits 1; the digest has its own `disk_low` alarm). It has no
8-day end, and a lock file keeps two passes apart. One pass over the live run's 8,148 shards took 0.35 s; a pass with
nothing new, 0.16 s. When the cron line goes in, stop the old loop (`pkill -f shard-archive/loop.sh`); until then the
two do the same thing and do not harm each other.

Since 2026-12-27 the pass follows **the live run** instead of naming epyc-3: the first word of `runs/LIVE`
(`scripts/live-run.sh`; epyc-3 while the file is missing; `RIFTFORGE_RUN` overrides). It links that run's shards into
`~/shard-archive/<run>` and prunes, by the same day rule, every other run's archive folder beside it, so a stopped
run's archive empties itself. `scripts/ckpt-archive.sh` (the checkpoint archive, in place of
`~/ckpt-archive/archive.sh`), `scripts/nightly-hunt.sh` (schema and config of the live run),
`scripts/position-suite.sh` (default `--run`) and the digest's cron line follow the same pointer; the pre-merge
gate's `perf-identity` takes the schema from the run directory it is given. The dashboard needs nothing: without
`--run` it shows the newest running run.

## 5. The pinned run

Today the run executes `~/riftforge`'s working tree, so a commit on `main` changes the next eval's code (the reason
the measurement deploy added the code version to every eval file). A pinned run executes a named commit from a
worktree of its own:

```bash
# at a planned restart, in tmux window `launcher`:
scripts/stop.sh --run runs/epyc-3
scripts/start-pinned.sh --commit <commit on main> -- --config config/train-epyc-3.yaml
```

- The worktree is `~/riftforge-run` (`--worktree` to change), detached at that commit. The script links `.venv`,
  `node_modules` and `runs` from the main checkout into it, so **the run directory stays `~/riftforge/runs/epyc-3`**:
  the dashboard, `scripts/status.sh`, `scripts/stop.sh`, the thermal guard (`cd ~/riftforge; scripts/stop.sh --run
  runs/...`), both archives and the digest keep working with no change, and `train.initFrom` / `eval.anchor`, which
  are paths under `runs/`, still resolve.
- The config is read from the worktree: it is pinned with the code. To change either, commit on `main`, stop the run,
  and start again with the new commit. `main` itself can take merges at any time.
- The start line in `events.jsonl` and every eval file carry the pinned commit, with no branch name (the worktree is
  detached), so the digest's `eval_code` alarm goes quiet for good.
- It refuses when the commit does not exist, when the worktree has edits to tracked files, when a python or node
  process is still running from the worktree, and when `package.json` at the commit differs from the main checkout's
  (the linked `node_modules` would not match).
- To go back to the old way: `scripts/stop.sh`, then `scripts/start.sh --config ...` from `~/riftforge` as before.

**Tested** with the mock backend in a scratch runs directory (no GPU, port 48190): pinned at `main`, 2 workers,
40 s: 4 games and 4 shards; the start line reads `start: code d074c95`, `dirty: false`, no branch; `resolved.json`'s
`repoRoot` is the worktree and its `runDir` the scratch runs folder. A second start while the first was up was
refused. An edit to a tracked file in the worktree was refused. Moving the pin to 2963a4f resumed the same run
directory with `start: code 2963a4f`, and a two-game in-process eval run from the worktree wrote that commit into its
eval file. **Not tested:** the torch backend, a real restart of epyc-3, and the thermal guard stopping a pinned run
(read from its code: it calls `scripts/stop.sh --run` on the run directory, which has not moved).

## 6. The nightly fuzz and rollback hunt

`scripts/nightly-hunt.sh` plays `tools/fuzz.ts --games 1000` and then `tools/audit-rollbacks.ts --games 1000` in
six parts, at nice 19, on seeds no night has used ((days since 1970 − 20000) × 10000: 8,100,000 on 2026-12-23). It
reads the checkout it lives in and writes only under `~/riftforge-evidence/nightly/`:

- `<date>/` : that night's logs, the fuzzer's repros, the hunt's report and state files (deleted after 30 days);
- `latest.json` : what the digest reads;
- `seen-signatures.json` : every failure signature seen so far;
- `new/<date>/` : the repro or state file of each new signature (kept).

A fuzz signature is new if it is neither in the ledger nor in the repository's own records
(`tests/fuzz-repros/*.json` and `_runs.json`). A hunt signature is `<kind>|<the tool's key>`, kind = `immediate`,
`impossible`, `deadEnd`, `realRollback` or `error`. **The first night the hunt ever runs is the baseline**: its
signatures are recorded and none is reported, because there is nothing to compare them with. From the second night a
signature not in the ledger goes into the digest's alarms with its repro seed (the seed of the state the tool
dumped; a `realRollback` or an error without a dump gets the night's seed range instead).

It does not start when the thermal guard is missing or DDR5 is at 74 °C or more, or while another night is running;
the report then carries the reason. **`tools/audit-rollbacks.ts` is on branch `audit/engine-cards-2026-12` until
that merges**: while it is absent the hunt is reported as skipped with that reason and the fuzz still runs.

## 7. Changelog fragments

`docs/changes/README.md` has the rule: a branch adds `docs/changes/<date>-<name>.md` and leaves
`docs/CHANGELOG.md` alone; after a merge, on `main`, `python3 tools/changelog.py assemble` rewrites the block between
the two marker lines at the end of the changelog. The changelog above the first marker is as it was written by hand
and is not touched (a test compares it byte for byte). Another test merges two branches that each add a fragment in
a scratch repository: no conflict.

Branches cut before this (the six of 21 to 22 December) still append to `docs/CHANGELOG.md` and will still conflict
with each other there once; text they add after the closing marker is left where it is.

## 8. Cron

`scripts/cron/riftforge.cron` has the three lines (archive every 10 minutes, nightly hunt at 04:40, digest at 06:30)
with a comment each and the command to install them. The box's clock is Europe/London: the times are UTC in winter
and an hour earlier in UTC during summer time.
