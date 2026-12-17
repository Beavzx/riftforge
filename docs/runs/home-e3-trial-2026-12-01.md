# Home PC: epyc-3 GPU trial (handoff for Claude Code on the home PC)

**For:** a Claude Code session on Jonathon's home PC (WSL2, `~/riftforge`, RTX 5070 Ti, 9800X3D).
**From:** the Claude session on the EPYC, which is running `epyc-2`. Don't touch the EPYC.

## What and why

`epyc-3` is built (branch `feat/epyc-3`, spec `docs/ai/epyc-3-spec.md`) and passes every test the EPYC can run. Its
inference servers and trainer have never run on a GPU, and the EPYC's GPU is full with `epyc-2`. This trial runs
`config/home-e3-trial.yaml` for about 6 hours. It answers five questions:

1. **No errors:** 0 engine or encoder errors with schema v2 (`runs/home-e3-trial/errors/` stays empty).
2. **The transplant works on the GPU:** the step-0 eval against `epyc2` (the frozen copy of the same net) is a
   mirror, so 3–7 of 10. Anything else means the surgery or the anchor slot is wrong.
3. **Same strength at the start:** the first `fresh_v_mse` / `fresh_pi_ce` in `metrics.jsonl` are within about 0.02
   of epyc-2's (0.579 / 1.012).
4. **The trainer steps on v2 batches:** `loss_aux` appears in `metrics.jsonl`, and the step count grows.
5. **GPU memory** with all four slots loaded (latest, best, eval, anchor): one `nvidia-smi` reading during an eval.

The bundle already holds the transplanted net. epyc-2 step 26,500 was copied into schema v2 on the EPYC, and the
check was bit-identical (32 positions, max value and logit difference 0).

## Steps

1. **Check nothing else is running.** `pgrep -af 'riftzero|selfplay|gen-bot-games|train-eval'` must print nothing.
   If it doesn't, ask Jonathon. If the edges match (`tmux` session `sims`) is still running, **stop here**: the trial
   needs the whole PC. Wait until it has finished.
2. **Switch to the epyc-3 branch:**
   ```bash
   cd ~/riftforge && git fetch && git checkout feat/epyc-3 && git pull
   npm install
   nice -n 19 npx tsc -p .     # only "Cannot find module 'sharp'" errors are acceptable, if any
   ```
3. **Get the bundle** (20 MB): `scp simulation-server:handoff/e3-trial-26500.tar /tmp/`, or ask Jonathon to have it
   sent over Tailscale. Unpack: `mkdir -p runs && tar -C runs -xf /tmp/e3-trial-26500.tar`, which gives
   `runs/home-e3-trial/` with `schema.json`, the card files and `init/epyc2-final-v2.pt`.
4. **Start** in a tmux session `trial`:
   ```bash
   tmux new -d -s trial "scripts/start.sh --config config/home-e3-trial.yaml --duration 21600; exec bash"
   ```
   The launcher sets `RIFTFORGE_SCHEMA=2` for every process, installs the anchor in slot 3, and evaluates step 0
   first (`eval.atStart`).
5. **Check after ~15 minutes:**
   - `tmux capture-pane -pt trial | tail -20` should show the schema line with `"schemaHash":965422224`, 14 workers
     started, and "evaluating step 0 vs epyc2 (10), searchai (10)".
   - `ls runs/home-e3-trial/errors/` should be empty.
   - On a failure, read `runs/home-e3-trial/logs/*.log`. Fix only local problems (paths, venv, CUDA). Don't change
     `src/`, `python/` or `tools/`; stop with `scripts/stop.sh --run runs/home-e3-trial` and tell Jonathon what failed.
6. **During the step-0 eval,** run `nvidia-smi` once and note the memory used per process.

## When it ends (6 hours, or stop it early with `scripts/stop.sh --run runs/home-e3-trial`)

Give Jonathon a short report for the EPYC session:
- the step-0 eval result vs `epyc2` and vs `searchai` (`runs/home-e3-trial/eval/step-0.json`, or the launcher pane);
- any later evals;
- `tail -3 runs/home-e3-trial/metrics.jsonl`, or just the `step`, `loss`, `loss_aux`, `fresh_*` and `held_*` values;
- the number of files in `runs/home-e3-trial/errors/`, and the first error if there is one;
- the `nvidia-smi` reading from step 6;
- games per hour from `scripts/status.sh --run runs/home-e3-trial` (or the dashboard).

Then switch back: `git checkout main`. Keep `runs/home-e3-trial` until the EPYC session says it can go. It's a
trial, not a run to keep, but its logs may be needed.

## Rules

- **Read-only on git.** Don't commit or push from the home PC.
- **Keep the outputs local.** Never copy `runs/` into the repo.
- **Don't touch RiftAtlas.** Never read `~/.config/riftatlas/` or replay folders.
- **Windows mustn't sleep or restart** during the trial; WSL stops with it.
