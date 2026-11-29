# Home PC, night of 2026-11-29: search-budget match (handoff for Claude Code on the home PC)

**For:** a Claude Code session on Jonathon's home PC (WSL2, `~/riftforge`, RTX 5070 Ti, 9800X3D).
**From:** the Claude session on the EPYC, which is running `epyc-2`. Don't touch the EPYC.

## What and why

Find out how strong epyc-2's net is at the search budgets you'd play it at. The Fable review
(`reports/` on the EPYC, finding 3) calls this probably the largest free gain, and nobody has measured it.

- Evals use 96 simulations per decision. On fixed weights, 192 sims beat 96 sims 60–40.
- The practice partner and the coach aren't limited to 96.
- Tonight: the net from epyc-2 step 9,751 plays SearchAI at 96, 200, 400 and 800 simulations, 100 games each.
- Every budget plays the same seat-swapped deals, so the budgets compare deal by deal.
- Results are written after each budget, so a partial night still answers most of the question.

It replaces the supervised start (`scripts/pretrain-bot.sh`). Don't run that tonight.

## Steps

1. **Pull the code.** `cd ~/riftforge && git pull`. You need commit "sims-match" or later: `scripts/sims-match.sh`
   must exist.
2. **Check nothing else is running.**
   - `pgrep -af 'riftzero|selfplay|gen-bot-games|train-eval'` must be empty.
   - If it isn't, ask Jonathon before killing anything.
3. **Get the checkpoint bundle** (115 MB). It's on the EPYC at `~/handoff/sims-match-9751.tar`.
   - First try: `scp simulation-server:handoff/sims-match-9751.tar /tmp/`.
   - If ssh from WSL to the EPYC isn't set up, ask Jonathon. He can ask the EPYC session to send it over Tailscale
     (Taildrop). Then on Windows it lands in Downloads, and in WSL you'd copy it from
     `/mnt/c/Users/<user>/Downloads/`.
4. **Unpack and start.**
   ```bash
   mkdir -p runs && tar -C runs -xf /tmp/sims-match-9751.tar      # → runs/sims-match-9751/
   OVERNIGHT=1 scripts/sims-match.sh runs/sims-match-9751          # tmux session `sims`; defaults: 96 200 400 800 sims, 100 games
   ```
   - The script rewrites the EPYC paths in `resolved.json` for this machine.
   - It starts its own inference server on port 47100 and checks CUDA.
   - It refuses to run if a training run is active.
   - It uses all cores but 2.
5. **Check after ~10 minutes.**
   - `tmux capture-pane -pt sims | tail` should show `[HH:MM] sims 96 ...`.
   - `runs/sims-match-9751/logs/sims-96.log` should show eval progress lines.
   - On failure: read the log, fix what's local (paths, venv, CUDA), and rerun. Budgets already finished are skipped.
   - Don't change `tools/train-eval.ts` or the engine. If the fix needs a code change, stop and tell Jonathon.

## Expected timing (rough; measure)

- Each budget costs roughly twice the one before. 96 sims might take ~30–45 minutes on 14 processes, so 800 sims
  might take 4+ hours. All four should take about 8–10 hours.
- If 800 won't finish by morning, that's fine: the summary covers what finished.
- To add a budget later: `scripts/sims-match.sh runs/sims-match-9751 "1600"`.

## In the morning

`cat runs/sims-match-9751/summary.txt` and give it to Jonathon, who passes it to the EPYC session.

Per budget it shows:
- W–L, score with a 95% interval, and Elo vs SearchAI;
- average game length and time taken;
- deals flipped vs 96 sims (`+won that 96 lost / -lost that 96 won`).

**Reading it:**
- The 96-sim row should be close to epyc-2's evals: about 59% vs SearchAI at step 7,235 and 8,750. A big gap from
  that means something is off in the setup, not a weaker net.
- If 400–800 sims gains +10 points or more, the play/coach budget should be set high. The hidden-card tree-edge fix
  (Fable finding 3) also moves up.

## Rules

- **Read-only on git.** Don't commit or push from the home PC tonight. The EPYC session owns `main` and is running a
  training run from it.
- **Keep the outputs local.** Never copy `runs/` into the repo.
- **Don't touch RiftAtlas.** Never read `~/.config/riftatlas/` or replay folders.
