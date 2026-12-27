# Training a Riftbound AI with Riftforge

Everything is driven by one config file and five commands: **setup → smoke → start → status → stop**. The run keeps
itself going (restarts crashed workers, publishes checkpoints, runs evaluation matches) until you stop it. Starting it
again resumes where it stopped.

```
scripts/setup.sh                 # once
scripts/smoke.sh                 # 2-3 minutes: proves the whole pipeline works on your machine
scripts/start.sh                 # the real run (config/train.yaml) — leave it running
scripts/status.sh --watch        # in a second terminal
scripts/stop.sh                  # clean stop (or Ctrl-C in the start terminal)
```

All of these are thin wrappers around `python -m riftzero.<command>` (the logic lives in `python/riftzero/`), so
they behave the same on Linux, WSL2 and Windows. Windows-native equivalents are `scripts\*.ps1`.

---

## 0. On Windows: use WSL2 (recommended, supported route)

CUDA works inside WSL2 through the normal **Windows** NVIDIA driver. Native Windows is best-effort only (the `.ps1`
scripts exist, but WSL2 is what is tested).

1. **Put the project inside the WSL filesystem**, not on `C:`. In an Ubuntu (WSL) terminal:
   ```bash
   mkdir -p ~/riftforge && cd ~/riftforge
   unzip /mnt/c/Users/<you>/Downloads/riftforge.zip -d .     # or git clone ...
   ```
   Work in `~/riftforge`, **not** `/mnt/c/...`: file I/O on `/mnt/c` is very slow, and `npm install`, the training
   shards and the checkpoints all suffer from it. `setup.sh` warns you if the repo is under `/mnt/`.
2. **GPU check**: run `nvidia-smi` inside WSL. It must list the RTX 5070 Ti. It comes from the Windows driver, so
   **never install a Linux NVIDIA driver inside WSL**. If it fails, update the driver on Windows, then run
   `wsl --shutdown` in PowerShell and reopen Ubuntu.
3. **Give WSL enough CPU and RAM**: create or edit `%UserProfile%\.wslconfig` on Windows:
   ```ini
   [wsl2]
   memory=24GB
   processors=16
   ```
   then `wsl --shutdown` and reopen. WSL's default memory cap is too small for 14 workers plus the replay buffer.
4. **Prerequisites inside Ubuntu**: `sudo apt-get update && sudo apt-get install -y python3 python3-venv unzip`, and
   Node 22: `curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs`.
5. **Editor / Claude Code**: from the repo folder in WSL run `code .`. VS Code opens through the *WSL* extension, so
   its terminal, Claude Code and all tools run inside WSL next to the files.
6. **TensorBoard** started in WSL (`.venv/bin/tensorboard --logdir runs`) is reachable from the Windows browser at
   <http://localhost:6006>. WSL forwards localhost.

## 1. Setup (once)

```bash
scripts/setup.sh
```
It checks Node ≥ 22 and runs `npm install`. It creates `.venv`, or recreates it if it's broken (for example created
before `python3-venv` was installed). It installs PyTorch from the CUDA 12.8 index, in the range pinned in
`python/requirements.txt` (`torch>=2.7.1,<2.11`). RTX 50-series (Blackwell, `sm_120`) needs CUDA 12.8+ builds, so a CPU or
older-CUDA torch already in the venv is replaced. It also installs numpy, pyyaml, tensorboard and onnx. Then it
checks that each GPU's architecture is supported by the installed build *before* running a bf16 matmul on it, and on
WSL it checks the points above. **If CUDA is not usable, setup fails** with a fix hint. Re-running it is safe.

## 2. Smoke test (2–3 minutes)

```bash
scripts/smoke.sh
```
It runs `config/smoke.yaml` on a free port: a tiny model, 2 workers and 8 simulations per move, for about 150 seconds.
Then it checks that games finished and shards were written and read back. It also checks that the trainer took
steps **on CUDA** and published checkpoints, that the inference servers run **on CUDA** and hot-reloaded a trained
checkpoint, and that an eval match ran. Every line should say `PASS`. If not, read `runs/smoke/logs/*.log`.
(`scripts/smoke.sh --backend mock` tests the plumbing without the GPU. `--runs-dir /tmp/x` puts the throwaway run
elsewhere.)

The trainer and the inference server **refuse to run on the CPU** (instead of quietly crawling along) unless you set
`train.allowCpu: true` / `inference.allowCpu: true`.

## 3. Start the real run

```bash
scripts/start.sh                                   # config/train.yaml (home PC profile)
scripts/start.sh --config config/train-epyc.yaml   # the 128-core box
scripts/start.sh --set search.fullSims=32 --name home-2   # any config value can be overridden
```
Keep the terminal open (or run inside `tmux`). Startup order: schema export, trainer (writes checkpoint 0),
inference server, workers. Everything for a run lives in `runs/<name>/`:

| path | what |
|---|---|
| `logs/` | launch, trainer, server, eval and per-worker logs |
| `ckpt/` | `step_N.pt`, `latest.pt` (what self-play uses), `best.pt`, `eval.pt` (the checkpoint being evaluated), `anchor.pt` + `anchor.json` (the frozen eval opponent, only with `eval.anchor`) |
| `shards/` | self-play training data (`.rfs`); old files are deleted past `train.keepShardFiles` |
| `metrics.jsonl`, `tb/` | trainer metrics (TensorBoard: `.venv/bin/tensorboard --logdir runs`) |
| `elo.csv`, `eval/` | evaluation matches |
| `status.json`, `workers/`, `servers/` | live counters (what `status.sh` shows); `workers/wNNN-opponents.jsonl`: one line per game against a fixed opponent |
| `errors/` | games where the engine threw (discarded; repro seeds for bug reports) |

### Fixed opponents in self-play (`selfplay.opponents`)

Pure self-play can learn to beat itself while getting worse against everything else (on epyc-1 the net kept beating
its previous checkpoints while its eval score against the rules bot fell 40% → 27.5% → 17.5%). To counter that, a
share of the training games can put the net against a fixed opponent:

```yaml
selfplay:
  opponents:
    weights: { self: 0.85, best: 0.05, bot: 0.05, searchai: 0.05 }   # share of games; default: self only
    searchAiOptions: {}       # SearchAI options for `searchai` games (same shape as eval.searchAi), e.g. { turnNodes: 130 }
```
or on the command line: `scripts/start.sh --set selfplay.opponents.weights.bot=0.1` (90% self-play, 10% vs the bot).

| key | meaning |
|---|---|
| `weights.self` | the current net on both seats: the normal self-play game |
| `weights.best` | the net against the best checkpoint (`ckpt/best.pt`, inference slot 1; the latest net until the first eval). The opponent searches like the self-play net (same `search` settings, root noise, playout cap) and records nothing |
| `weights.bot` | the net against the engine's rules bot (as in eval) |
| `weights.searchai` | the net against the hand-built SearchAI (as in eval), with `searchAiOptions` |

- Weights are relative and normalised. Leave out `self` and it gets what the others leave of 1.0; kinds left out
  get 0. Unknown kinds, negative weights or a zero total stop the launcher. The launch log prints the mix.
- Without the section (or with `self` alone) the workers play exactly as before: no extra random numbers are drawn,
  so same seed, same games (checked by `tools/perf-golden.sh`).
- In a game against a fixed opponent the net sits in one seat, chosen at random, and only its own decisions become
  training positions (z from its side). Caps, forced moves and rollback masking are as in self-play. These games
  count in the games/positions totals but not in the self-play deck win rates and matchup matrix.
- Each such game appends `{t, opp, seat, result, turns, ms}` (`result`: win, loss, draw, timeout or error; `t` in
  Unix seconds) to `workers/wNNN-opponents.jsonl`.
- Cost: a bot or SearchAI opponent decides much faster than a search, but the game only yields the net's half of the
  positions. See docs/CHANGELOG.md (2026-11-28, opponent pool) for measured costs.

## 4. Watch it

```bash
scripts/status.sh --watch
scripts/dashboard.sh             # live web dashboard: open http://localhost:8050 (also from Windows when run in WSL)
```
The dashboard answers three questions, in this order, each chapter opening with its finding as the title:
is the AI getting stronger (the eval scores), is training healthy (one status, the trainer's figures, the losses, the
machine), and which decks win (self-play win rates by deck and by matchup). The figures refresh every 30 s, the charts
and deck tables every 5 minutes; a tab in the background stops asking.
It only reads files, so starting or stopping it never affects training. For a remote box, forward the
port instead of exposing it: `ssh -L 8050:localhost:8050 <host>`, then open http://localhost:8050 locally.
It is light on the box (measured on epyc-3, 2026-12-23): the 30-second answer costs the server about 3 ms of CPU
and under 2 KB on the wire, the 5-minute one about 55 ms and 56 KB. The one slow thing is the first read of the
workers' behaviour files after it starts (about 40 s of one core for a three-week run, in the background; the deck
chapter says how far it has got).
What to look at:
- **The status at the top** is one of "All good", "Needs attention" (with one sentence per fault under it) or "Run
  stopped". Red, act now: the launcher stopped the run itself (the status file's reason starts "ABORT": the trainer
  exited, a worker kept crashing, the servers passed their restart limit; the reason is shown); its status file is
  over 2 minutes old; an engine error in the last 6 h; no trainer log row for 30 minutes; a temperature at its limit;
  the thermal guard not running, or its own LIMIT line. Amber, worth a look: an engine error in the last 24 h;
  workers or inference servers down; a temperature within 5 °C of its limit; stale sensor readings; a drift alarm on
  a line of the eval line-up; no eval result for three times the usual gap between evals (and over 6 h). Errors older
  than a day are only counted, further down. A run that is not running reads "Run stopped", with the launcher's
  reason in the health chapter's title ("STOP file", "trainer finished"): its old errors, its drift alarm and its idle
  workers are history, and its last rates are not shown as current. It is red only if the launcher stopped it itself
  or a temperature is at its limit now. If the page stops getting answers it says so and names the time of the data
  it still shows; if only the 5-minute parts fail, it says that the charts and deck tables are old.
- **Is the AI getting stronger?** The opponents of the newest eval (the line-up), the leading one first: the deck
  panel if the run has one, then the frozen nets, then SearchAI and the rules bot; `best` leads only in a run where
  it never moves (an exploiter run). The title is the leading line's level in Elo ("+32 Elo on all 20 decks since
  step 199,500"), or "level, within noise" while its 95% range still includes 50%. For each opponent: the average of
  its last 17 evals (fewer while the series is young) with the games behind it and its 95% range (a Wilson interval on
  the pooled games; paired deals make the true range a little narrower), both also in Elo, and the newest eval alone
  with its wins, losses and range. Under each figure the two are drawn on one scale: bar and dot for the average,
  thin line and ring for the newest eval. A fixed-deal line that now plays fewer games (epyc-3's four-deck line: 80
  games, then the first 40 of them) is scored on the games every eval has.
  - **The chart** has one line per opponent (the average of the last 17 evals) and a dot per eval; the leading line's
    dots carry their 95% range. Buttons choose the steps shown: since the leading series began, the last 100,000
    steps, the whole run (from its first step or marker; a line begins where its comparable series begins, so an
    opponent whose deals changed has no dots before the change); the loss charts follow the same choice. Change markers are numbered flags on the chart
    (markers that fall close together share one flag) and are listed under it.
  - **Trend**: a straight line through the leading series' last 60 evals (it needs 8), weighted by games, given in Elo
    per 10,000 steps with its 95% range: "climbing" from 2 standard errors, "probably climbing" from 1, "no clear
    trend" within 1 either way. The standard error takes every game as independent.
  - **Next eval**: the eval in progress (games played, time left from the measured cost per opponent), or the step of
    the next one and when the trainer gets there. An eval counts as in progress only while the run is running and the
    launcher's status says one is (an eval cut short leaves an unfinished progress file behind).
- **The drift alarm** asks one question of each line: are the evals since the newest change marker in `events.jsonl`
  running below the 17 evals before it? Each eval adds (level before − its score) / (noise of one eval) − 0.5 to a
  running total that cannot go below 0; the alarm is on while the total is above 5. The noise of one eval is
  estimated from the differences between successive evals before the marker, scaled by the games per eval. A series
  needs 8 evals before a change marker to have a level, and every new change marker starts the count again from the
  level reached by then, so log a marker for every change. On epyc-3's own evals against frozen epyc-2 it comes on at
  step 122,000, after the pool grew to eight decks at step 102,276, and again at step 222,500 after the practice
  weights (190,910), and under no other marker. It is a prompt to look: simulated at 120 games an eval, it comes on
  with no real change in about 7% of 20-eval stretches and 27% of 100-eval stretches; a real drop of 5 points turns it
  on within 20 evals 93% of the time, a drop of 2.5 points 47%. On the page: an alarm is an amber item in the status,
  a sentence under that opponent's figure, and "drift alarm on" in the chart's tooltip; the line under the chart says
  which lines are quiet and which have no level to compare with yet.
- **Is training healthy?** The trainer's step (with steps per hour and how far the learning-rate schedule has run),
  games per hour (the last full clock hour, with the last 48 hours as a small line; from the behaviour telemetry, or
  the launcher's one-minute rate without it), positions trained on, and the learning rate. Then the losses, the
  machine and the workers, below.
- **Value loss and policy loss** each show three numbers, named as the trainer's log names them: **training
  positions** (the trainer's own batches, the mean of its last 40 log rows), **unseen held-out games** (`held_*`)
  and **new positions before training** (`fresh_*`), the last two the mean of the last 8 checkpoints, so all three
  cover the same 2,000 steps. The charts draw the same three lines over the steps chosen above.
- **Machine and workers**: DIMM, CPU and M.2 temperatures as bars that fill towards the guard's limits (DDR5 80, CPU
  90, M.2 78 °C; amber within 5 °C, red at the limit), each with the highest reading of the last 24 hours marked;
  whether the thermal guard is alive; workers alive and restarts; inference servers answering and the GPU memory
  left; engine errors since this launch and in the whole run; rollbacks and timeouts since this launch. The readings
  come from the newest lines of `~/thermal-guard.log` (written every minute by `~/thermal-guard.sh`; another path
  with `scripts/dashboard.sh --thermal-log <path>`). The guard counts as alive while its newest line is under
  3 minutes old, the sensors as stale when their reading is over 5 minutes old. No log file: the page says so and
  nothing else changes (the home PC has no guard).
- **Which decks win?** From this run's own games only: the workers' behaviour telemetry
  (`workers/wNNN-behaviour.jsonl`, `telemetry.behaviour`) for self-play, the eval files for the panel. Nothing on the
  page reads the collected replays (docs/data-sources.md: no win-rate or matchup table may be built from those).
  - **The window**: the last 24 hours, the last 7 days, since the newest change marker, or the whole run, counted in
    whole clock hours (so "24 hours" is 23 to 24, and "since the last change" starts at the first full hour after
    it). A stopped run opens on the first window that has games.
  - **Each deck**: its win rate in self-play, both seats the same net, over its games against the other decks
    (mirrors are left out; a draw or timeout is half a win; errored games don't count), with its 95% range and its
    games; the same going first and going second, for the games that record who went first (since 2026-12-22); and,
    in a run with `eval.panel`, the net's score with that deck against the frozen panel net over the last 7 days of
    evals. The two columns answer different questions: self-play says which deck wins when the same net plays both
    sides, the eval column says whether the net has got better with that deck (50% = no better than the frozen net).
  - **Every matchup**: the row deck's win rate against the column deck, gold where it wins more and blue where it
    loses more, decks ordered by win rate. Hover or tap a cell for its games, its range and how often the row deck
    went first (of the games that record it). The outlined squares on the diagonal are the mirrors: hover for the
    first player's score. Choosing a deck (its row, a cell, or the list) lists its matchups from best to worst with their ranges.
  - **Greyed out**: a deck, a matchup or a first/second split with fewer than 50 games in the window gets no rate.
  - A run without behaviour telemetry shows the whole run only, from the workers' stats files
    (`scripts/status.sh --matchups` prints the same pairings).
- **No longer on the page** (2026-12-23): the rules-bot and default-SearchAI lines of older line-ups (their rows are
  still in `elo.csv`), the deal-by-deal sign test, "beats previous checkpoint", the training games against fixed
  opponents (`scripts/status.sh`, `tools/opp-trend.py`), the behaviour charts (`tools/behaviour-trend.py --run
  runs/<name>`), policy entropy and the throughput chart (both in `metrics.jsonl` and TensorBoard).
- **Unseen held-out games** (`held_v_mse` in metrics.jsonl, logged at each checkpoint on positions from held-out
  games, see `train.holdoutEvery`) is the honest value number. Outcome randomness alone leaves about 0.67; around
  1.0 means the value head has learnt nothing. The training `loss_value` sits far lower because the net partly
  remembers games it trained on, and with `train.valueTargetQ` > 0 it is measured against the blended target
  (1 − q) z + q · search value, so it drops at that change and can't be compared across it. The held-out loss is
  always scored against z. With a frozen set (`train.holdoutFreeze`) its policy targets come from old nets, so
  `held_pi_ce` rises as the net outgrows them and shows no policy progress; use `fresh_pi_ce` for that.
- **Which files are unseen (the hold-out ledger).** One shard file in `train.holdoutEvery` is picked by a hash of its
  name and held out of training, once `train.holdoutAfterPositions` new positions have arrived after a trainer start
  (files before that train, whatever their hash). A picked file stays out for good: after a restart the trainer does
  not load it again. The files it held out when they were new and has kept out since are listed in every checkpoint
  (`state["held_shards"]`, stamped with the sample count in `held_shards_at`); a checkpoint written by a trainer from
  before the ledger makes the stamp stale, and the list is then dropped. These are the only shard files to call
  unseen. The trainer log says at each start how many hash-picked files it left out and how many the ledger holds.
  Until this fix (2026-12-21) every restart pushed the held-out files on disk back into training, so for older
  stretches only files written after the last trainer start (plus about 2.5 h) were never trained on;
  `tools/make-ab-bundle.sh` applies exactly that rule and prints how many of its test files the ledger vouches for.
- **New positions before training** (`fresh_*` in metrics.jsonl, only with `train.freshCheck: true`; the line of
  that name on the loss charts): a random `train.freshCheckFrac` of each batch of new positions (at most
  `train.freshCheckMaxPerRefresh` per 10 s refresh) is scored by the published net before it trains on them, and the
  numbers are logged at each checkpoint (`fresh_pi_ce`, `fresh_v_mse`, `fresh_v_corr`, by game stage, and `fresh_n`
  positions). The policy targets are current, so `fresh_pi_ce` shows policy progress the frozen set can't. The check
  changes nothing in training (own random generator, no gradient). The positions are the newest games, not a fixed
  set, so read the trend, not single readings.
- **Value tilt** (`fresh_v_bias*`, only with `train.freshBias: true` on top of `freshCheck`): on the same new
  positions, the value minus the game result, averaged over self-play rows only (rows of games against a fixed
  opponent are left out), overall (`fresh_v_bias`) and by game stage (`fresh_v_bias_t0_4` is turns 0-3, then `t4_8`,
  `t8_12`, `t12p`); `fresh_sp_n` is the number of rows. Value and result are both from the side to act, so a positive
  number means the value reads the side to act as better off than the results say. A reading only.
- **`train.valueSelfPlayOnly`** (off). Games against a fixed opponent (SearchAI, the rules bot, `best`) are recorded
  from the net's seat only, and the net wins most of them, so their results teach the value that the side to act is
  winning. With the switch on, those rows (shard v2 flag `FLAG_FIXED_OPP`, so it needs `selfplay.recordAux`) are left
  out of the value loss and stay in the policy loss. Their squared errors count as 0 and the sum is still divided by
  the full batch size, so every other row weighs exactly what it did. The training `loss_value` therefore steps down
  by about the share of rows left out (`value_rows` in metrics.jsonl is the share that counted): that step is not an
  improvement. Judge it by `fresh_v_bias_t0_4` and the unseen-game value correlation. The auxiliary and hidden-card
  losses are not affected.
- **Weight averaging** (`train.emaDecay`, 0 = off; 0.999 suggested): the published net (`latest.pt` and every other
  checkpoint file self-play, evals, export and `initFrom` read) is an exponential moving average of the weights, not
  the last optimiser step; the optimiser keeps training the raw weights. Checkpoint keys: `model` = the average,
  `model_raw` = the trained weights, `ema` = `{decay, updates}`. The held-out and fresh numbers are for the published
  average, with `held_raw_*` / `fresh_raw_*` for the raw weights. Turning it on at a restart starts the average from
  the current weights; turning it off resumes the raw weights.
- **policy entropy** (`policy_entropy` in metrics.jsonl; not on the page) should fall slowly. If it drops to about 0
  in the first hours, the run has collapsed: lower `train.lr`.
- **reuse** sits near `train.maxSampleReuse` (4) when the trainer is waiting for self-play, which is normal.
- **timeouts** are a high share of games early (the caps are 60 turns, annealing to 40) and should fall as play
  becomes purposeful.
- **Training games vs fixed opponents** (only with `selfplay.opponents`, see section 3; printed by
  `scripts/status.sh`, not on the page): for each fixed opponent, the net's win rate over the last 6 hours and the
  last 24 hours with its 95% range (Wilson), wins-losses-draws, games, timeouts and turns per game. Draws and
  timeouts count as half a win, like the eval score; errored games are left out. Thousands of games a day, so it
  reacts far sooner than the 40-game evals: a falling rate against the bot or SearchAI is the forgetting this is
  meant to stop.
- **skipped_steps** (in metrics.jsonl) counts training steps skipped for a non-finite loss or gradient. A few are
  harmless. 10 in a row stop the trainer **without** publishing those weights (the last good `latest.pt` stays).


**Change markers (`runs/<name>/events.jsonl`).** When you change a running run's setup (config, code, restart) or
something goes wrong, append one JSON line to the run's `events.jsonl`. The dashboard draws each one as a numbered
flag on the strength chart, lists it under the chart, and keeps the full text in "Every change to the run" at the
foot of the page, so a later jump in a curve can be matched to its cause:
```
{"t": 1795889820, "step": 45875, "label": "15% fixed opponents, value target 0.75z+0.25q", "kind": "change"}
```
- `t`: Unix seconds. `step`: the trainer step it applies from (the newest `step` in metrics.jsonl, or the step a
  restart resumed at). `label`: what changed, in full; the table shows it as written.
- `short` (optional): the few words the chart and the list under it show. Without it the page takes the label's first
  clause (up to " (", ": " or ";") and cuts it at 44 characters, so start a label with the change's name:
  "Even practice (decks.weights removed, ...)" shows as "Even practice".
- `kind`: `change` (grey marker) or `incident` (red, for crashes and outages). Anything else counts as a change.
- The newest marker of either kind is where the deck tables' "since the last change" window starts; the drift alarm
  compares the evals before and after the newest `change` marker. So a restart that changes nothing still wants its
  line.
- When you turn on or change `train.valueTargetQ`, put "value target" in the label: the note under the value-loss
  chart names the step of the newest such line as the point from which the training loss is scored against the
  blended target (it can't be compared across that step).
- One way to append the current step:
  ```bash
  R=runs/epyc-1; S=$(tail -1 $R/metrics.jsonl | python3 -c 'import json,sys; print(json.load(sys.stdin)["step"])')
  echo "{\"t\": $(date +%s), \"step\": $S, \"label\": \"lr 3e-4 -> 2e-4\", \"kind\": \"change\"}" >> $R/events.jsonl
  ```
- A missing or empty file means no markers. Lines without a label, and lines that aren't JSON, are skipped.
- The launcher adds one line by itself at every start, `kind: "start"`: the step it resumes at and the code it starts
  from (`code`: the checkout's `commit` and `branch`, `dirty` when tracked files differ from the commit, then also a
  hash of the diff and the changed files). The dashboard keeps these apart from your markers. Every eval file
  (`eval/step-N.json`) has the same `code` block, read when that eval starts: a run executes its working tree, so an
  edit or a checkout between two evals changes the next eval, and comparing the two blocks shows it.

Evals are played in **pairs**: both games of a pair use the same decks, shuffle and first player, with the seats
swapped, so the net plays each side of the same deal once. Luck of the matchup and the draw then cancels within a pair
instead of swamping a 16-game result. Timeouts are counted separately in `elo.csv` (they still score as draws).

Each eval plays one fixed checkpoint: the launcher copies `step_N.pt` to `ckpt/eval.pt`, waits until the inference
servers have loaded it (slot 2), and only then starts the matches. The `elo.csv` row for step N is therefore exactly
step N's weights, even though the trainer keeps publishing newer checkpoints meanwhile. Gating promotes that same
file.

**Eval opponents (`eval.opponents`, games each in `eval.gamesByOpponent`).** Every name is checked when the config is
loaded and again by `tools/train-eval.ts` before the first game, so a typo fails at once, not hours in:

| name | what |
|---|---|
| `searchai` | the hand-built SearchAI (`src/ai`), options from `eval.searchAi` |
| `searchai:strong` | SearchAI with a wider turn planner and reply simulation: about +74 Elo over `searchai`, about 3.6x its time per decision |
| `searchai:<m>x` | SearchAI with m times its engine-step budgets (e.g. `searchai:4x`; not stronger: the planner is width-limited) |
| `bot` | the engine's rules bot |
| `best` | the same net search with `best.pt` (slot 1): "beats the previous checkpoint?" |
| `epyc2` (alias `anchor`) | a **frozen** network, `ckpt/anchor.pt` served from slot 3, with the same eval search as the net. Needs `eval.anchor` |
| `panel` | a second **frozen** network, `ckpt/panel.pt` served from slot 4, same eval search, on the rotating deck panel. Needs `eval.panel.net` |
| `raw`, `net:<sims>` | side experiments: the evaluated net itself with no search / N simulations |

`eval.anchor: <path>` (epyc-3: the surgered epyc-2 final checkpoint) is copied by the launcher **once** to
`ckpt/anchor.pt` and never rewritten while the run lives: restarting with a different file is refused (delete
`ckpt/anchor.pt` on purpose to change it, and mark the new series in `events.jsonl`). The file must have the run's
encoder schema (checked at launch). An eval that includes the anchor waits until every inference server reports slot 3
loaded, and `tools/train-eval.ts` refuses a server without slot 3 (an older server would otherwise answer from another
slot and turn the anchor match into a mirror). `eval.atStart: true` also evaluates step 0 (the `initFrom` weights)
once at the start of a run: with the anchor it is a mirror match and the check that the start weights are what you
think they are.

**The deck panel (`eval.panel`, off unless set).** The fixed deals above are the same games at every eval, which is
what a continuous line needs, but 40 deals cannot cover a pool of 20 decks. The panel is a rotating schedule:

```yaml
eval:
  opponents: [panel, epyc2, "searchai:strong"]
  gamesByOpponent: { panel: 120, epyc2: 40, "searchai:strong": 40 }
  panel:
    net: ~/ckpt-archive/epyc-3/step_199500.pt   # the frozen net `panel` plays: copied once to ckpt/panel.pt (slot 4)
    opponents: [panel, "searchai:strong"]       # who plays the panel's deals; everyone else keeps eval.decks + dealSeed
    # decks: { pool: [...] }                    # the panel's decks; default: the training pool (decks.pool)
```
- The panel's deals are an endless list. Each *cycle* holds every pairing of the decks once, mirrors included (20
  decks: 210 deals), in an order reshuffled per cycle. A deal is two games with the seats swapped, so the net plays both
  decks of the pairing and goes first in one of the two games. Which deck sits in seat 0 and who goes first are drawn
  per pairing for two cycles at a time and the second cycle swaps the decks, so over two cycles the net has played each
  deck of each pairing once going first and once going second.
- Each eval plays the next slice: 120 games are 60 deals, so a cycle takes three and a half evals. Where an eval starts
  is `panel.next` of the run's newest earlier eval file (0 for the first). A failed eval uses up no slice, a rerun of a
  step replays that step's slice, and `--panel-from N` picks any slice by hand. An opponent with fewer games plays the
  first deals of the slice.
- To check the panel itself, play the frozen net against itself over one whole cycle (it must read 50%, within
  about 5 points at 420 games), into a scratch folder so the run's eval files are not touched:
  `node --import tsx tools/train-eval.ts --run runs/epyc-3 --step 199500 --opponents panel --slot panel --games 420
  --panel-from 0 --procs 8 --scratch <dir> --out <dir>/mirror.json`. It shares the live inference servers.
- The eval file records the slice (`panel: {from, deals, next, cycle, decks, opponents, net}`; `net` is the frozen
  net's source, sha256 and step). Every result carries `schedule` (`fixed` or `panel`), `byDeck` (the net's deck →
  wins, losses, draws) and per game `deck`, `vs`, `first` (1 = the net went first) and, for panel games, `deal` (the
  deal's number in the list). Two evals played the same deal only when that number matches, so do not compare panel
  games of different evals by `k`.
- `eval.panel.net` follows the anchor's rules: copied once, never rewritten, refused if the file differs or has
  another encoder schema, and an eval waits until every server reports slot 4 loaded. **It is an eval opponent only.**
  Self-play asks the servers for slots 0 and 1 and has no name for the others (`selfplay.opponents.weights` accepts
  self, best, bot and searchai), so neither frozen net can become a training opponent.
- Each loaded slot costs a server one model on the GPU: about 21 MB for epyc-3's medium net (19.6 MB of weights and a
  1.8 MB card table), so about 86 MB over four servers for the panel net. `inference.loadBest: false` leaves `best.pt`
  unloaded and gives one slot back; it is refused while training or evals play `best`, and anything else that asks for
  slot 1 (the coach defaults to it) then gets an error. Each server's stats file (`servers/s<port>.json`, key `gpuMem`,
  printed by `scripts/status.sh`) reports its own and the card's memory through PyTorch, which works when
  `nvidia-smi` does not.

**Encoder schema (`encoder.schema`, 1 or 2).** The launcher sets `RIFTFORGE_SCHEMA` for every child process from it
(default 1, the schema of epyc-1 and epyc-2). A run keeps its schema for life: checkpoints and shards of one schema
don't load in the other. Running a tool by hand on a schema-2 run needs the variable too, e.g.
`RIFTFORGE_SCHEMA=2 node --import tsx tools/train-eval.ts --run runs/epyc-3 ...` (train-eval refuses otherwise).

If an inference server crashes (e.g. a CUDA out-of-memory error it couldn't recover from by splitting the batch),
the launcher restarts it and the workers reconnect on their own. Only more than `inference.maxServerRestarts` (5)
crashes in 10 minutes stop the run.

## 5. Stop / resume

Ctrl-C in the start terminal, or `scripts/stop.sh` from anywhere. Workers stop, the trainer saves a final checkpoint,
and everything exits within about a minute. Run `scripts/start.sh` again with the same config/name to resume from
`latest.pt` and the shards on disk. Use a new `run.name` for a fresh run.

**Using the PC while training (pause / gaming mode):** `scripts/stop.sh` frees the CPU and GPU completely (about a
minute's in-flight games are lost, nothing else). `scripts/start.sh` resumes. To keep training at a lower speed while
you use the PC, resume with fewer workers: `scripts/start.sh --workers 8` (about half speed, half the CPU free), then
stop and `scripts/start.sh` again for full speed. Tested: the trainer step and the deck statistics carry over. If the encoder schema changes
(an engine/encoder update that changes features), the trainer refuses to resume and tells you to start a new run.

## 6. First run on the home PC: is scaling up worth it?

Goal: in 1–3 days, find out whether the network is clearly learning, before moving to the EPYC box.

1. `scripts/smoke.sh` should be all `PASS`.
2. `scripts/start.sh` with the defaults: 4 meta decks (Azir, Vex, Rek'Sai, Kai'Sa), small model, 64/16
   simulations, `env: factored`.
3. After about 30 minutes the trainer starts stepping (it waits for 10,000 positions). Evals run every 3 checkpoints,
   about every 2–3 hours.
4. **Decision after 24–72 h**, from the `vs searchai` rows of `elo.csv` (or the status history line):
   - **Elo vs SearchAI is climbing steadily** (e.g. −600 → −300 → −100 over the first day or two): the setup works
     and is compute-bound. The EPYC box will get there roughly 7–10× faster. Scale up.
   - **It has crossed 0** (beats SearchAI): stronger than the existing AI on these decks. Scale up and widen the deck
     pool.
   - **Flat for 12+ hours after the first eval**, or `loss_value` stuck at about 1.0: don't scale yet. Check
     `errors/`, lower `train.lr` (1e-4), raise `search.fullSims` (96), and ask Claude to look at `metrics.jsonl` and
     `elo.csv`.
5. Every eval is only 16 games per opponent, so a single row is noisy (±150 Elo). Judge the trend across several
   evals, not one result.

## 7. Fine-tune a matchup

To practise one matchup (your deck against what your friend plays), start a *new* run from the best general model:

```yaml
# config/matchup.yaml  (copy config/train.yaml, then change:)
run: { name: matchup-vex }
decks: { mode: matchup, me: decks/my-deck.json, opponents: [02-vex.json] }
train: { initFrom: runs/home-1/ckpt/best.pt, lr: 1.0e-4, warmupSteps: 100, minPositions: 5000 }
```
`scripts/start.sh --config config/matchup.yaml`. Deck files are the meta-deck JSON format or a bare `DeckList`
(`legend`, `champion`, `main`, `runes`, `battlefields`). Overnight is usually enough to specialise.

## 8. Export and use the network

```bash
scripts/export.sh --run runs/home-1 --which best     # → runs/home-1/export/riftnet-best.onnx (+ schema files)
```
**Game reviews with the net** (details: `docs/agents/coach.md`): one command starts an inference server for a
checkpoint, reviews the game and stops the server again.
```bash
node --import tsx tools/review.ts game.json --net runs/<run or bundle>          # GPU, 800 simulations per decision
node --import tsx tools/review.ts game.json --net path/to/step_N.pt --device cpu --sims 96
```
For a game played on the website use `tools/review-last.ts` instead (same options, `docs/agents/coach.md`, "review-last"):
it replays the record on the website's engine (`~/riftforge-site`) and stops if the replay diverges, opens with the net's
own self-play record with the deck (`--run runs/<run>`), and adds ten play-outs of the same deal.
```
node --import tsx tools/review-last.ts game.json --net ~/ckpt-archive/epyc-3/step_N.pt --run runs/epyc-3
```
Without `--net` (or `--server [host:]port` for a server that is already up) the review uses the hand-tuned
evaluation as before. Win chances are calibrated with `data/nn-calibration.json` (refit per checkpoint:
`docs/ai/nn-calibration.md`); `tools/coach-noise.ts` measures how much a cost moves between two searches.

Other tools use the net through `src/ai/selfplay/nn-evaluator.ts` (`NNCoach.connect({ port })` →
`analyse(state, player)`: every option ranked with value, visits and the improved policy). It talks to an inference
server, so run one for the checkpoint you want:
```bash
PYTHONPATH=python .venv/bin/python -m riftzero.infer_server --run runs/home-1 --port 47000
```
(slot 1 = `best.pt`). The ONNX file is for running the net without Python later (e.g. in the browser game). Export uses the newer
`torch.export`-based exporter (`dynamo=True`) and falls back to the older TorchScript one. If `onnxruntime` is
installed (`.venv/bin/pip install onnxruntime`), the exported file's outputs are compared with PyTorch's. *Not yet
run on a real checkpoint: try it once after the first run, and report any error.*

## 9. Throughput and resources (estimates)

Measured in the development sandbox (a shared 2-vCPU cloud VM, mock network): **about 13 ms of engine work per
search simulation**. 87% of that is the rules engine itself (`getLegalActions` + `applyAction`), not the search or
the network. A self-play game has about 160 decisions. With the default playout cap (25% × 64 sims, 75% × 16 sims =
28 on average) that is about 4,500 simulations, or about 60 s of CPU per game on that VM.

| | home PC: 9800X3D + 1× 5070 Ti | EPYC 9754 + 2–4× 5070 Ti |
|---|---|---|
| per-core engine speed vs sandbox | ~1.3–1.5× (Zen 5, high clock, V-Cache) | ~0.9× |
| self-play workers | 14 (16 threads − 2) ≈ 10 core-equivalents (SMT) | 120 |
| search | 64 / 16 sims | 96 / 24 sims |
| games / hour | ~800–1,000 | ~4,000–5,000 |
| training positions / day | ~0.8–1.0 M | ~4–5 M |
| trainer steps / day (reuse 4) | ~12–15 k (batch 256) | ~16–20 k (batch 1024) |
| GPU inference load | ~1–1.5 k evals/s (GPU mostly idle) | ~8–10 k evals/s (2 servers per GPU) |
| RAM | ~10 GB (6 GB replay window + workers) | ~70–80 GB (2 M-position window) |
| disk | ~15 GB shards (capped by keepShardFiles) + <1 GB checkpoints | ~85 GB shards + a few GB checkpoints |

**Measured on the home PC (2026-11-26, 11-minute rehearsal of `config/train.yaml`, untrained net):** 553 games/hour,
about 18,700 positions/hour (≈0.45 M/day), so roughly 7 k trainer steps/day at reuse 4. GPU 10–45% busy, average
inference batch 12, 5–7 GB VRAM. That's about half the estimate above: early random-ish games are long, and the
figure should rise as play gets purposeful. The CPU is the bottleneck, as expected.

Each position is about 30 KB on disk and in RAM. The bottleneck on both machines is the CPU (the engine), not the
GPU. To go faster: more workers, a lower `search.fastSims`, or engine speed-ups (caching the legal-action lists,
cheaper state clones).

### Engine speed, December 2026 (`docs/perf-2026-12.md`)

The engine and the search were sped up without changing any game (same seed, same net: same actions and the same
training targets; branch `perf/engine-2026-12`). Measured on the EPYC beside the live run, a worker plays the same
games 1.83 times as fast when started with the fast loader and 1.66 times as fast started with `tsx`. Two settings
go with it:

```yaml
harness:
  tsLoader: fast        # default tsx. The launcher starts workers, evals and the schema export with tools/ts-fast.mjs:
                        # tsx's transform without the keepNames wrapper around every function. Needs Node 22.15+.
selfplay:
  concurrentGames: 6    # was 4: a faster worker waits on the inference server for a larger share of its time
```

- `tsLoader` is not part of `resolved.json` (the Node side does not read it) and changes no game
  (`tests/ai/selfplay/ts-fast.test.ts`). The launch log says when it is on. To go back, remove the line.
- `concurrentGames`: a worker's main thread works on one game while the others wait for their evaluations. With the
  faster engine four games no longer keep it busy: on the benchmark, four games in flight give 1.40 times the
  evaluations per second and six give 1.69 times (eight not measurably more). That holds for the live run only if the
  inference servers answer as fast under the higher load, which was not measured; this GPU was 88% busy at 8,600
  evaluations a second on 2026-11-27, and six games per worker would ask for about 8,400.
- After a restart with these, check: games per second in `status.json`; the workers' CPU use (about 90% of a core
  each before; well below that means they are waiting on the servers); `avgBatch` in `runs/<run>/servers/s*.json`
  (about 47 before) and the GPU's load.
- For engine work: objects are added to and removed from `g.objects` only through `newObject()`, `dropObject()` and
  `withProbeObject()`, and an objects map is never copied by object spread, `Object.fromEntries` or
  `structuredClone`. Two tests guard this (`tests/rules/object-lists.test.ts`,
  `tests/ai/selfplay/objects-map-shape.test.ts`); the doc says why each matters for speed.

## 10. Troubleshooting

| symptom | fix |
|---|---|
| smoke/trainer/server: `CUDA is not available to PyTorch` | `nvidia-smi` inside WSL; after a Windows driver update run `wsl --shutdown`; then `scripts/setup.sh` (it replaces a CPU torch) |
| `inference server error: ...` in errors/ | that request's batch failed (logged in `logs/server-*.log`); the game is dropped and the run continues |
| `SCHEMA MISMATCH` in a worker log | workers and model use different encoder versions. Use a new run name, or don't mix code versions |
| `port 47000 is in use` | another run is still active (`scripts/status.sh`), or set `inference.basePort` |
| `no kernel image is available` / sm_120 warning | your torch build predates Blackwell: reinstall from the cu128 index |
| out of GPU memory | lower `inference.memoryFraction` / `inference.maxBatch` / `train.batchSize`, or a smaller `model.size` |
| WSL killed / out of RAM | raise `memory=` in `.wslconfig`; lower `train.replayPositions` or `selfplay.workers` |
| a worker keeps restarting | `runs/<name>/logs/worker-NNN.log`; engine errors go to `errors/` (the game is dropped, the run continues) |
| very slow everything on WSL | the repo is under `/mnt/c`: move it to `~/riftforge` |
| eval takes hours | lower `eval.gamesPerOpponent` / `eval.gamesByOpponent`, drop `bot` from `eval.opponents`, or set `eval.searchAi` budgets lower |
| `unknown eval opponent` | a typo in `eval.opponents` / `--opponents`; the valid names are in section 4 |
| `has no anchor slot` in eval.log | the inference server predates slot 3; update the checkout and restart the run |
| `inference servers did not load eval.pt ... and anchor.pt (slot 3)` | `logs/server-*.log`: the anchor failed to load (wrong schema?) |
| `eval.anchor ... differs from the installed` | the anchor is fixed for a run; see section 4 (Eval opponents) |
| `uses encoder schema 2 but this process encodes schema 1` | set `RIFTFORGE_SCHEMA=2` when running tools by hand on a schema-2 run |

## 11. epyc-3 switch-over on the EPYC (runbook)

Replaces epyc-2 with epyc-3 (`docs/ai/epyc-3-spec.md` §7). A checklist for the session on the EPYC, in order; tick
each box. Everything runs in `~/riftforge`, inside tmux session `train`. Heavy one-off commands run under `nice -n 19`.
Jonathon picks the time. About 30 minutes of work plus waiting for epyc-2's eval.

**Before the day**
- [ ] `e3/integration` has the gates of spec §9 green (it is merged into `main` in step 4, after epyc-2 has stopped:
      never change the `~/riftforge` checkout under a running run). The home-PC trial was dropped (CHANGELOG 2026-12-01
      late). In its place a CPU dry run of this config ran on 2026-12-02 (review; scratch run dir, 6 workers, 16 sims,
      surgered copy of step 46,750): launcher, anchor install, surgery guard, trainer steps on v2 shards with the
      hidden-card trailer, 4 slots on the servers, hot reload, and the step-0 eval vs `epyc2` all ran with 0 errors. The
      GPU path (bf16 on CUDA, memory beside 4 servers) is first exercised at the launch itself.
- [ ] `config/train-epyc-3.yaml` reviewed. Its `env:` block must equal what epyc-2 runs at the switch (since step
      38,892: `legendPayment`, `autoAcceptFree`, `hideIdleAdds`, `dedupOptions` on, `equipGuard` off):
      `diff <(sed -n '/^env:/,/^$/p' config/train-epyc-2.yaml) <(sed -n '/^env:/,/^$/p' config/train-epyc-3.yaml)` shows
      only comment differences (or none). The slim launch (7b426ed) also keeps epyc-2's opponent mix and `fastNoise: true`.
- [ ] What is on at launch, besides schema v2 and the surgered net: the seen-card memory is recorded in every game
      (schema v2 processes start it; its `kn:*` columns are in the frame), shard trailer v2 carries the aux labels and
      the hidden-card labels (`recordAux`, `recordHidden`), the aux and hidden-card heads exist with loss weight 0.
      Off at launch (staged switches, spec §7.4): `search.knownCards`, `train.auxWeight(s)`, `train.hidWeight`, the
      decoupled-head keys, `bfSwapProb`, `cardIdDropout`.

**1. Thermal guard and machine state**
- [ ] `tmux list-windows -t train` lists `guard`, and `tail -1 ~/thermal-guard.log` is under 3 minutes old with
      `ddr5_max` below 80. If not: start `bash ~/thermal-guard.sh` in window `guard` first. Never run at full load
      without it (CLAUDE.md, the 2026-11-27 crash).
- [ ] `df -h ~` shows at least 200 GB free (epyc-3 keeps ~110 GB of shards; epyc-2's stay on disk for a rollback).
- [ ] Nothing else heavy running: `uptime` load near epyc-2's usual level; the tmux `eval` window idle.

**2. Let epyc-2's current eval finish**
- [ ] `S=$(cat runs/epyc-2/ckpt/eval_step.txt); tail -1 runs/epyc-2/eval/progress-$S.jsonl` ends with `"done": true`
      and `runs/epyc-2/eval/step-$S.json` exists (or the dashboard says "Next eval at step ...", not "The eval of
      step ... is running"). Stopping
      mid-eval loses that eval.

**3. Stop epyc-2**
- [ ] `scripts/stop.sh --run runs/epyc-2` (waits for the final checkpoint; prints `stopped.`).
- [ ] `pgrep -af 'riftzero|selfplay' | grep -v riftzero.dashboard` prints nothing. Orphans (an old smoke run's trainer,
      server or workers) must go before the start: `kill <pid>`, then check again. Only ever stop a run with
      `scripts/stop.sh` (or Ctrl-C in window `launcher`): closing the tmux window or killing the launcher sends it a
      hang-up it does not handle, and its trainer, servers and workers (each in its own session) keep running.
- [ ] Stop the dashboard in window `dashboard` (Ctrl-C); it restarts on epyc-3 in step 8.
- [ ] Note the final checkpoint: `N=$(ls runs/epyc-2/ckpt/step_*.pt | sed 's/.*step_//; s/\.pt//' | sort -n | tail -1); echo $N`
      (`latest.pt` is the same weights). Write N down: it goes into the surgery and the change markers.
- [ ] Marker in epyc-2's own log: `echo "{\"t\": $(date +%s), \"step\": $N, \"label\": \"epyc-2 stopped for epyc-3 (surgery from step $N)\", \"kind\": \"change\"}" >> runs/epyc-2/events.jsonl`

**4. Update the checkout**
- [ ] `git status` (branch `main`, only the usual untracked files), then `git merge --ff-only e3/integration` (the
      branch is local, in the `~/riftforge-e3` worktree; it is not on origin, so `git pull` would not bring it. It
      already contains `main`, so this is a fast-forward; if it is refused, stop and ask). No new npm packages: skip
      `npm install`.
- [ ] `nice -n 19 npx tsc -p .` (only the 3 known `sharp` errors).
- [ ] `ls runs/epyc-3/ckpt 2>/dev/null` is empty or missing: epyc-3 starts fresh (a `latest.pt` there would be resumed).

**5. Schema v2 for the new run**
- [ ] `RIFTFORGE_SCHEMA=2 node --import tsx tools/train-schema.ts --out runs/epyc-3` (the launcher repeats it; it is
      needed now for the surgery).
- [ ] `python3 -c "import json; a=json.load(open('runs/epyc-2/schema.json')); b=json.load(open('runs/epyc-3/schema.json')); print(a['schemaHash'], b['schemaHash'])"`:
      two different hashes (the second is v2).

**6. Surgery from epyc-2's final checkpoint** (CPU, under a minute)
- [ ] `mkdir -p runs/epyc-3/init && PYTHONPATH=python nice -n 19 .venv/bin/python -m riftzero.surgery --from runs/epyc-2/ckpt/step_$N.pt --old-schema runs/epyc-2/schema.json --new-schema runs/epyc-3/schema.json --out runs/epyc-3/init/epyc2-final-v2.pt`
      It refuses unless the old layouts are a prefix of the new ones and its exactness check (level 2 on 32 fixture
      positions) passes. Stop here if it refuses. Add `--frames runs/epyc-2/holdout/*.rfs --max-frames 2000` for the
      check on real positions (about 4 minutes on the idle-ish box; rehearsed 2026-12-02 on a copy of step 46,750:
      2,032 positions bit-identical). It builds the aux head (`--aux 6`) and the hidden-card head (`--hid 2`,
      the default) at their initial values. Rehearsed 2026-12-02 on a copy of step 42,500 (schema v2 3747784266, with
      `--frames runs/epyc-2/holdout/*.rfs --max-frames 2000`): 2,032 positions bit-identical.
- [ ] `PYTHONPATH=python nice -n 19 .venv/bin/python -m pytest python/tests/test_epyc3_surgery.py -q`: level 2 on 2,000
      positions with the real checkpoint (`runs/epyc-2/ckpt/latest.pt`). Must pass.
- [ ] `sha256sum runs/epyc-3/init/epyc2-final-v2.pt` noted (the launcher logs the same hash when it installs the anchor).

**7. Start epyc-3** (window `launcher`)
- [ ] `scripts/start.sh --config config/train-epyc-3.yaml`. Both `train.initFrom` and `eval.anchor` point at the surgered
      file. `runs/epyc-3/logs/launch.log` must show, in order: `encoder schema <hash> (RIFTFORGE_SCHEMA=2)`,
      `anchor: copied ... -> ckpt/anchor.pt (sha256 <same hash>)`, `anchor: step 0, surgered from ... (step N)`, the
      trainer's first checkpoint, the servers, 120 workers, then `evaluating step 0 vs epyc2 (80), searchai (40),
      searchai:strong (20), bot (20)` (eval.atStart) once the servers report slots 2 and 3 loaded.
- [ ] `grep -h "slot" runs/epyc-3/logs/server-*.log` shows `slot 3 <- anchor.pt` on all 4 servers.

**8. Dashboard and change marker**
- [ ] Window `dashboard`: the same command as before with `--run runs/epyc-3` (bound to the tailscale IP as before).
- [ ] `H=$(python3 -c "import json; print(json.load(open('runs/epyc-3/schema.json'))['schemaHash'])"); echo "{\"t\": $(date +%s), \"step\": 0, \"label\": \"epyc-3 start: schema v2 $H (incl. seen-card memory), surgered from epyc-2 step $N; new eval series (epyc2 80, searchai 40, searchai:strong 20, bot 20; no best); opponents, fastNoise and filters as epyc-2; hidden-card labels recorded, heads at weight 0\", \"kind\": \"change\"}" >> runs/epyc-3/events.jsonl`

**9. First readings** (spec §7.3; stop and fix on any failure, or roll back)
- [ ] 0–30 min: `ls runs/epyc-3/errors/` empty; worker logs without errors; `scripts/status.sh` shows games finishing.
- [ ] 0–2 h: games/h at least 90% of epyc-2's last 12 h (dashboard throughput; more than 20% down: roll back and profile
      the encoder); frame bytes per position ~42 KB (`ls -l runs/epyc-3/shards | head`: file size / positions).
- [ ] Step-0 eval (about 2 h after the start): **`epyc2` 32–48 of 80** (a mirror: anything outside is a failed
      surgery, spec §3.4, so stop and check); `searchai` near epyc-2's last eval on these deals.
- [ ] 0–2 h (still epyc-2's exact weights, same settings): training-game win rates vs SearchAI and the bot unchanged
      within noise from epyc-2's last 12 h (the new columns start at zero weight); a drop means something else changed:
      stop and diff the configs.
- [ ] First shards: trailer version 2 with flag 32 (hidden-card labels) on most records
      (`PYTHONPATH=python .venv/bin/python -c "from riftzero.dataset import *"` and read one shard, or the trainer log);
      `kn:*` columns non-zero in most frames.
- [ ] First checkpoints: `fresh_pi_ce` / `fresh_v_mse` (mean of the first 8 checkpoints) within 0.02 of epyc-2's last values, read at the stop (not the old 1.012 / 0.579, which predates the stage-2 filters: steps 42,000–46,850 average 0.873 / 0.586 over 21 checkpoints, single checkpoints 0.859–0.877 / 0.563–0.606),
      else lower `train.lr` to 1e-4 (trainer restart).
- [ ] Days 1–2: score vs `epyc2` above 50% and rising; `tools/opp-trend.py --since <launch>` SearchAI trend at least
      epyc-2's +6 Elo/h. Days 1–3: `entitiesTruncated` unchanged, trainer RSS at most 95 GB.
- [ ] If the first two evals take more than 2.6 h, set `eval.everyCheckpoints: 8`.
- [ ] After launch: update CLAUDE.md's status block (epyc-3 running, epyc-2 stopped at step N) and docs/CHANGELOG.md's
      epyc-3 section (launch readings).

**Rollback**
- *Within epyc-3*: every staged switch (spec §7.4) is one config key: revert it and restart the component it belongs
  to (workers: `scripts/stop.sh --run runs/epyc-3` then `scripts/start.sh --config config/train-epyc-3.yaml`; it
  resumes). Mark it in `events.jsonl`.
- *To epyc-2*, when the anchor score is below 45% after 24 h of training, the SearchAI trend is negative over 24 h,
  or errors keep coming: wait for or cut the running eval, `scripts/stop.sh --run runs/epyc-3`, the `pgrep` check of
  step 3, then `scripts/start.sh --config config/train-epyc-2.yaml` from the same main checkout. Schema 1 is the
  default, so epyc-2 resumes from `runs/epyc-2/ckpt/latest.pt` and refills its window from its own shards (epyc-3
  only read its checkpoint). Point the dashboard back at `runs/epyc-2`, add an `incident` marker to both runs'
  `events.jsonl`, and note it in the CHANGELOG. Keep `runs/epyc-3` for the post-mortem.

## 12. Around the run: digest, pre-merge gate, pinned start, nightly hunt

`docs/process-kit.md` has the details; the cron lines are in `scripts/cron/riftforge.cron` (not installed by any script).

The cron jobs and the scripts' default `--run` follow **the live run**: the first word of `runs/LIVE` (an untracked
one-line file; `scripts/live-run.sh` prints it, `scripts/live-run.sh --set <run>` writes it; epyc-3 while the file is
missing). A switch to a new run changes that file, not the crontab.

```bash
python3 tools/digest.py --run runs/$(scripts/live-run.sh)   # the morning page with its `alarms` list (reads only)
scripts/premerge.sh <branch> --detach                     # every check a branch needs before it merges; one table
scripts/keep-evidence.sh <job> <paths>                    # results to ~/riftforge-evidence/<date>/<job>/ with checksums
scripts/start-pinned.sh --commit <c> -- --config config/train-epyc-3.yaml   # the run executes commit <c> from ~/riftforge-run
scripts/nightly-hunt.sh                                   # 1,000 fuzz + 1,000 rollback-hunt games on tonight's seeds
python3 tools/changelog.py new <name>                     # a changelog fragment for this branch (docs/changes/)
```

With a pinned start the run directory stays `runs/<name>` in the main checkout (the worktree links to it), so every
command in sections 4 and 5 works as before, and `main` can take merges while the run is up.

## 13. epyc-4 switch-over on the EPYC (schema v3; runbook)

Replaces epyc-3 with **epyc-4**: the same run carried on with encoder schema v3 (`docs/ai/schema-v3-spec.md`; review
`reports/Schema v3 pre-launch review 2026-12-24.md`). A checklist for the session on the EPYC, in order; tick each
box. Everything runs in `~/riftforge`, inside tmux session `train`; heavy one-off commands under `nice -n 19`.
Jonathon picks the time. About 40 minutes from the stop to the start (15 of them the two surgeries and their checks),
then the readings.

What changes, and nothing else: the encoder (70 global and 35 entity columns appended; hash **1099228691**), the net
(two zero side layers `glob_x2` / `ent_x2`; at step 0 it answers exactly as epyc-3's last checkpoint), the run name,
an empty replay window, a fresh optimizer behind a 1,000-step warm-up **at the learning rate epyc-3 had reached**, and
one more eval line (`anchor`, epyc-3's final net). Opponents, filters, search, inference, model size, the value
sampling and every other trainer switch are epyc-3's. Rehearsed on CPU on 2026-12-27 (changelog of that date):
both surgeries bit-identical, the launcher, trainer, servers, workers and the step-0 eval on a scratch run.
**First exercised at the launch itself:** bf16 on the card, memory of the four servers beside the trainer with the
wider frames, real throughput.

**Before the day**
- [ ] `v3/launch` is `main` plus schema v3 and has the pre-merge gate green (`scripts/premerge.sh v3/launch`). If
      `main` has moved since: merge `main` into `v3/launch` in a worktree and run the gate again. If `src/engine` or
      `src/cards` moved, first `node --import tsx tools/schema-golden.ts --rerecord --ref <main's commit>` in a
      scratch worktree of that commit (review B2), then `node --import tsx --test tests/ai/encode/*.test.ts`.
      The branch is merged into `main` in step 4, after epyc-3 has stopped: never change the `~/riftforge` checkout
      under a running run (it executes the working tree: the next eval would start on the new code).
- [ ] epyc-3's `train.valueSampleFrac` gate has been read (28 Dec about 20:20 UTC; `config/train-epyc-3.yaml`).
      `config/train-epyc-4.yaml` must have epyc-3's final value (0.25 today); step 5 checks it.
- [ ] Disk: a week of v3 shards in `~/shard-archive/epyc-4` is about 1.6 TB (187,000 positions an hour x 51 kB),
      against 939 GB for epyc-3's week and 656 GB free on 27 December. With the 7-day rule the archive reaches the
      300 GB floor about day 4 and stops linking (it says so in `~/shard-archive/cron.log`; nothing breaks). So the
      cron line of `scripts/cron/riftforge.cron` keeps 5 days (about 1.15 TB; 380 GB left free at the fullest, on
      day 5). Freeing space instead (the old runs' directories) and going back to 7 is a one-word edit of the crontab.

**1. Thermal guard and machine state**
- [ ] `tmux list-windows -t train` lists `guard`, and `tail -1 ~/thermal-guard.log` is under 3 minutes old with
      `ddr5_max` below 74. If not: start `bash ~/thermal-guard.sh` in window `guard` first.
- [ ] `df -h ~` shows at least 400 GB free (epyc-4 keeps about 86 GB of shards; epyc-3's stay for a rollback).
- [ ] Nothing else heavy running (`uptime` near epyc-3's usual 130; no side job holding the GPU: `nvidia-smi`).

**2. Read epyc-3's figures, then let its eval finish**
- [ ] `mkdir -p ~/riftforge-evidence/$(date -u +%F) && nice -n 19 .venv/bin/python tools/state.py --run runs/epyc-3 --out ~/riftforge-evidence/$(date -u +%F)/epyc-3-at-stop.md`
      and write down from its sections 1 and 2 (the values of 27 December 14:19 UTC in brackets): games an hour since
      the last start [5,802]; positions an hour [187,008] and steps an hour [1,096] over 24 h; timeouts and errors
      [41 and 0 in 104,395 games]; `fresh_v_mse` and `fresh_pi_ce` means [0.547 and 0.603, 79 readings, steps 358,300
      to 377,800]; `panel` [64.9%, 545-295, 7 evals] and `searchai:strong` [93.2%, 261-19]. These are the "before"
      of step 11. Bytes per recorded position: about 41,100 (a shard file 8.65 MB).
- [ ] `S=$(cat runs/epyc-3/ckpt/eval_step.txt); tail -1 runs/epyc-3/eval/progress-$S.jsonl` ends with `"done": true`
      (or the dashboard says "Next eval at step ..."). Stopping mid-eval loses that eval.

**3. Stop epyc-3**
- [ ] `scripts/stop.sh --run runs/epyc-3` (waits for the final checkpoint; prints `stopped.`).
- [ ] `pgrep -af 'riftzero|selfplay' | grep -v riftzero.dashboard` prints nothing. Only ever stop a run with
      `scripts/stop.sh` (or Ctrl-C in window `launcher`). The dashboard stays up: it follows the newest running run.
- [ ] `N=$(ls runs/epyc-3/ckpt/step_*.pt | sed 's/.*step_//; s/\.pt//' | sort -n | tail -1); echo $N; cat runs/epyc-3/ckpt/step.txt`
      (the two agree: the stop writes a final checkpoint). Write N down.
- [ ] `echo "{\"t\": $(date +%s), \"step\": $N, \"label\": \"epyc-3 stopped for epyc-4 (schema v3, surgery from step $N)\", \"kind\": \"change\"}" >> runs/epyc-3/events.jsonl`

**4. Update the checkout**
- [ ] `git status` (branch `main`, only the usual untracked files), then `git merge --ff-only v3/launch` (the branch
      is local; if it is refused, `main` moved: stop and do "Before the day" first). No new npm packages.
- [ ] `nice -n 19 npx tsc -p .` (only the 3 known `sharp` errors).
- [ ] `ls runs/epyc-4/ckpt 2>/dev/null` is empty or missing (a `latest.pt` there would be resumed).

**5. The carried settings and the learning rate**
- [ ] `.venv/bin/python tools/run-carry.py --from-run runs/epyc-3 --config config/train-epyc-4.yaml`
      compares the config with what epyc-3 really ran (its `config.json` and the last row of its `metrics.jsonl`).
      - Exit 0, "learning rate: OK" and "every other key equals epyc-3's": go on. This is the expected case when
        epyc-3 stopped at step 400,000 or later (its cosine is then at its floor, 3.0e-5, and the config holds that).
      - Exit 2, "learning rate: DIFFERENT" (epyc-3 stopped before step 400,000): run it again with `--write`. It
        sets `train.lr` to epyc-3's last rate, a cosine over the steps epyc-3 had left, and the same 3.0e-5 floor.
        Then `git commit -am "epyc-4: learning-rate keys at epyc-3's stop (step $N)"`.
      - Exit 1, a line "DIFFERENT <key>": epyc-3 was restarted with a switch this file does not have (the value
        sampling, if its gate failed). Put epyc-3's value into `config/train-epyc-4.yaml`, commit, run it again.
- [ ] `PYTHONPATH=python .venv/bin/python -m pytest python/tests/test_epyc4_launch.py python/tests/test_epyc3_launch.py -q` passes.

**6. Schema v3 for the new run**
- [ ] `RIFTFORGE_SCHEMA=3 node --import tsx tools/train-schema.ts --out runs/epyc-4` prints
      `{"schemaHash":1099228691,"global":257,"entity":171,"action":153,...,"version":3,...}`.
- [ ] `cmp runs/epyc-3/card_static.f32 runs/epyc-4/card_static.f32` is silent (the same card table).

**7. Surgery, two files** (CPU; about 10 minutes for the first with its 5,000 real positions, 1 for the second)
- [ ] ```bash
      SUR="env CUDA_VISIBLE_DEVICES= OMP_NUM_THREADS=16 PYTHONPATH=python nice -n 19 .venv/bin/python -m riftzero.surgery --old-schema runs/epyc-3/schema.json --new-schema runs/epyc-4/schema.json --require-exact"
      $SUR --from runs/epyc-3/ckpt/step_$N.pt --out runs/epyc-4/init/epyc3-final-v3.pt \
           --frames $(ls runs/epyc-3/shards/*.rfs | tail -20) --max-frames 5000
      $SUR --from ~/ckpt-archive/epyc-3/step_199500.pt --out runs/epyc-4/init/panel-step199500-v3.pt
      ```
      Each prints `exactness level 2: <n> positions: bit-identical; max |value diff| 0, max |logit diff| 0, argmax
      equal -> PASS (bit-identical)` and ends `stage 2; aux 6, hid 2; bit-identical on <n> positions` (5,032 and 32).
      With `--require-exact` anything short of bit-identical is `REFUSED` and no file is written: stop there.
- [ ] `CUDA_VISIBLE_DEVICES= RIFTFORGE_V3_CKPT=runs/epyc-3/ckpt/step_$N.pt PYTHONPATH=python nice -n 19 .venv/bin/python -m pytest python/tests/test_schema_v3_surgery.py -q -s`:
      6 passed, and its two "level 2" lines say bit-identical (the run's hold-out frames, and positions encoded by
      both encoders).
- [ ] `sha256sum runs/epyc-4/init/*.pt` noted (the launcher logs the first 12 digits when it installs each file).

**8. Exactness on the card** (a minute or two; the card is free now)
- [ ] ```bash
      PYTHONPATH=python .venv/bin/python tools/surgery-device-check.py --from runs/epyc-3/ckpt/step_$N.pt \
          --old-schema runs/epyc-3/schema.json --new-schema runs/epyc-4/schema.json \
          --frames $(ls runs/epyc-3/shards/*.rfs | tail -4) --max-frames 512 --device cuda:0 --amp bf16 \
          --out-check runs/epyc-4/init/epyc3-final-v3.pt
      ```
      Expect "bit-identical" twice (new columns at zero, and at random values) and "weights equal the rebuilt
      surgery's". If it is not identical on the card, the pass mark is epyc-3's for this level
      (`docs/ai/epyc-3-spec.md` section 3.4): value difference at most 2e-3 and the same best option wherever the top
      two logits are 1e-2 apart. Above 2e-3 in value: stop.

**9. Start epyc-4** (window `launcher`)
- [ ] `scripts/start.sh --config config/train-epyc-4.yaml`. `runs/epyc-4/logs/launch.log` must show, in order:
      `encoder schema {"schemaHash":1099228691,...,"version":3,...} (RIFTFORGE_SCHEMA=3)`; `anchor: copied ... ->
      ckpt/anchor.pt (sha256 ...), slot 3`; `anchor: step 0, surgered from ... (step N)`; `panel: copied ... ->
      ckpt/panel.pt (sha256 ...), slot 4`; `panel: step 0, surgered from ... (step 199500)`; the trainer's first
      checkpoint; `4 inference server(s) up`; 120 workers; `evaluating step 0 vs panel (120), anchor (40),
      searchai:strong (40)`.
- [ ] `runs/epyc-4/logs/trainer.log`: `surgery guard passed: side layers zero, fixture check exact`, `initialised
      from ... optimizer reset`, `weight averaging on: decay 0.999, average starts from the current weights`.
- [ ] `grep -h "slot" runs/epyc-4/logs/server-*.log` shows slots 0 to 4 loaded on all 4 servers.

**10. The live-run pointer, cron, markers**
- [ ] `scripts/live-run.sh --set epyc-4` (prints `epyc-4`). The shard archive, the checkpoint archive, the nightly
      hunt (schema 3, `config/train-epyc-4.yaml`), the digest and `scripts/position-suite.sh` follow it.
- [ ] The crontab, once (the command of `scripts/cron/riftforge.cron`'s header; it keeps every line that is not one
      of these jobs and replaces `~/ckpt-archive/archive.sh`, which names epyc-3 inside the script):
      `( crontab -l | grep -v -e ckpt-archive/archive.sh -e riftforge/scripts/ -e tools/digest.py; grep -v -e '^#' -e '^$' ~/riftforge/scripts/cron/riftforge.cron ) | crontab -`
      then `crontab -l` shows four lines: `scripts/ckpt-archive.sh`, `KEEP_DAYS=5 ... scripts/shard-archive.sh`,
      `scripts/nightly-hunt.sh`, `tools/digest.py --run runs/$(scripts/live-run.sh)`; and no `ckpt-archive/archive.sh`.
      After 10 minutes `tail -2 ~/shard-archive/cron.log` says `epyc-4 linked ...; epyc-3: pruned ...`.
- [ ] The dashboard (window `dashboard`, started without `--run`) shows epyc-4 by itself; reload the page.
- [ ] The marker, which also starts the new eval series on the charts:
      `echo "{\"t\": $(date +%s), \"step\": 0, \"label\": \"epyc-4 start: schema v3 1099228691 (70 global and 35 entity columns: chain items, timed modifiers, prompt words, restricted resources, per-turn counters, declared card facts), surgered from epyc-3 step $N; learning rate carried on at $(grep -m1 '^  lr:' config/train-epyc-4.yaml | awk '{print $2}'), fresh optimizer, empty replay window; new eval series (panel 120 and searchai:strong 40 as epyc-3, from the first slice of the same schedule; anchor 40 = frozen epyc-3 step $N on the panel's deals)\", \"kind\": \"change\"}" >> runs/epyc-4/events.jsonl`

**11. First readings** ("before" = step 2's figures; stop and fix on a failure, or roll back)

The eval series. `panel` and `searchai:strong` are epyc-3's lines continued: the same frozen opponent (surgered, so
it plays as before), the same 210-deal cycle of the 20 decks, 60 deals an eval, starting again at deal 0 (a new run
has no earlier eval file). Seven evals in a row are exactly two cycles, so **epyc-4's first seven evals compare with
epyc-3's last seven** (step 2's figure) deal for deal in the pairings; one eval alone is 2/7 of a cycle and swings
with its decks. `anchor` is new: frozen epyc-3 step N on the same deals, 50% at step 0 by construction, and the line
that shows what epyc-4 gains over the net it started from. The marker of step 10 starts the series on the charts.

- [ ] First 10 minutes: `ls runs/epyc-4/errors/` empty; `scripts/status.sh` shows 120 workers and games finishing;
      `nvidia-smi` memory near epyc-3's (a model is about 107 kB larger, a 256-position batch about 7 MB);
      `failedBatches` 0 and `oomSplits` 0 in `runs/epyc-4/servers/*.json` (an out-of-memory there is the wider
      frame: lower `inference.maxBatch` to 232 and restart).
- [ ] First shards (`ls -l runs/epyc-4/shards | head`): file size / positions about 51,000 bytes (+24%; near
      41,000 means the workers are not on schema 3).
- [ ] First 2 hours, until the trainer has its 200,000 positions (about 1.1 h in) the weights are exactly epyc-3's:
      games an hour within 3% of before (5,802 on 27 December; the encoder adds under 1%). Under 90% for an hour
      with `avgBatch` unchanged: profile a worker before going on. Under 80%: roll back. Training-game results
      against SearchAI (`scripts/status.sh`) as epyc-3's last 12 h: a drop before the first training step is plumbing.
- [ ] The step-0 eval (about 2.5 h): `panel` within about 9 points of before (120 games; 64.9% on 27 December) and
      `searchai:strong` near before (93.2%): **this is the play-level check of both surgeries** (two different nets,
      both surgered, must score as their v2 selves did). `anchor` 14 to 26 of 40 (a mirror: plumbing only).
- [ ] First checkpoints (from about 1.3 h): `fresh_v_mse` and `fresh_pi_ce`, mean of the first 8 readings, within
      0.03 and 0.02 of before (0.547 and 0.603 on 27 December). Worse by more than 0.05 after 24 h: roll back and
      look at the learning rate first. `lr` in `metrics.jsonl` climbs to the configured rate by step 1,000 and never
      passes it.
- [ ] `PYTHONPATH=python .venv/bin/python -c "import torch; m=torch.load('runs/epyc-4/ckpt/latest.pt', map_location='cpu', weights_only=False); sd=m.get('model_raw') or m['model']; print({k: float(sd[k].norm()) for k in ('glob_x2.weight','ent_x2.weight')})"`:
      non-zero from the first checkpoint and growing over days (still zero: the new layers are not in the optimizer).
- [ ] Days 1-2: trainer memory about 105 GB once the window is full (about 11 h); `anchor` near 50% at first, then
      rising (epyc-3's first three evals against its own anchor read 43.8%, 46.3%, 50.0% of 80); below 45% over a
      full day's evals: roll back. `panel` not lower than before over 6 evals. `held_*` is a new frozen set of v3
      frames: not comparable with epyc-3's line.
- [ ] If the first two evals take more than 3 h each, drop `anchor` to 20 games (`eval.gamesByOpponent`), not the panel.
- [ ] After the launch: CLAUDE.md's status block (epyc-4 running, epyc-3 stopped at step N), `docs/CHANGELOG.md`
      (launch readings), `TRAINING_FILTERS` unchanged (the `env:` block is epyc-3's).

**Rollback** (about 15 minutes; nothing is lost but the time)

```bash
scripts/stop.sh --run runs/epyc-4
pgrep -af 'riftzero|selfplay' | grep -v riftzero.dashboard          # nothing
echo "{\"t\": $(date +%s), \"step\": $N, \"label\": \"epyc-4 (schema v3) stopped; epyc-3 resumed\", \"kind\": \"incident\"}" >> runs/epyc-3/events.jsonl
scripts/live-run.sh --set epyc-3
tmux send-keys -t train:launcher "scripts/start.sh --config config/train-epyc-3.yaml" Enter
```

No `git reset` is needed: the merged tree runs a schema-2 process as before (the gate's `perf-golden` and
`perf-identity` checks). epyc-3 resumes from its own `latest.pt` at step N and refills its window from its own shard
files, which nothing deletes while it is stopped. Roll back for: engine or worker errors that repeat, a trainer that
aborts twice, games an hour under 80%, the fresh losses or the anchor line as above. Not for a single eval. Keep
`runs/epyc-4` for the post-mortem and add an `incident` marker to its `events.jsonl` too.

**What a v3 net needs elsewhere** (none of it blocks the training launch; review section 4)
- The website: its branch needs the v3 encoder, `src/engine/facts.ts` and the four `declareFact` lines. Since the
  hash covers the declarations, a page built without them gets another schema hash and its net-against-bundle check
  refuses the v3 net (before, it would have run it with those columns at zero). Its view also has to keep
  `__inExtraTurn` and the public memo facts, or `turn:extra`, `cf:memo0` and `tag:hit*` stay zero on the page.
- The coach: `nn-calibration-v3.json` fitted on epyc-4 (`tools/calibrate-nn.py`), `tools/review-last.ts --schema 3`,
  and `data/coach-net-noise.json` measured again. Until then the net coach refuses a v3 net by its hash check;
  reviews keep using epyc-3's nets under schema 2, which this checkout still runs unchanged.
