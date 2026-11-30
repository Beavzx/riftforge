# Home PC, 2026-11-30: root-candidate match (handoff for Claude Code on the home PC)

**For:** a Claude Code session on Jonathon's home PC (WSL2, `~/riftforge`, RTX 5070 Ti, 9800X3D).
**From:** the Claude session on the EPYC, which is running `epyc-2`. Don't touch the EPYC.

## What and why

Last night's search-budget match (`runs/sims-match-9751/summary.txt`) found that only 800 sims clearly beats 96 sims.

Reviewing it turned up a possible cheap gain in how the search splits its budget (`src/ai/selfplay/mcts.ts:206-218`):

- The search starts with `maxConsidered` = 16 candidate moves and halves them over 4 rounds.
- At 96 sims, the first round gives each of the 16 candidates **1** simulation. Eight are then dropped after a single look, and 8 of the 96 sims go unused.
- At 32 sims (the website's default), that first round uses half the budget.

With 8 candidates, each one gets 4 simulations in the first round, at the same total cost. This match measures whether that plays better.

- **Same net (step 9,751), same 100 deals** as last night.
- Each new row is compared deal by deal with the plain row at the same budget.
- Only the net's search changes. SearchAI is unchanged.

| Budget | What it is | Compared with | Rough time |
|---|---|---|---|
| `32` | 32 sims, 16 candidates: the website's default, never measured | the 96-sim row | ~7 min |
| `96m8` | 96 sims, 8 candidates | `96` (done last night) | ~20 min |
| `32m8` | 32 sims, 8 candidates | `32` | ~7 min |
| `32m4` | 32 sims, 4 candidates | `32` | ~7 min |
| `96m4` | 96 sims, 4 candidates | `96` | ~20 min |
| `400m8` | 400 sims, 8 candidates | `400` (done last night) | ~80 min |

About 2.5 hours in all. Results are written after each row, so stopping early still answers most of it.

## Steps

1. **Pull.** `cd ~/riftforge && git pull`. You need the commit "sims-match: NmM budgets (maxConsidered)" or later. Check with `grep -c mine-considered tools/train-eval.ts`, which should print 3.
2. **Check nothing else is running.**
   - `pgrep -af 'riftzero|selfplay|gen-bot-games|train-eval'` must be empty.
   - If it isn't, ask Jonathon before killing anything.
3. **Reuse last night's bundle.** `runs/sims-match-9751/` already has the checkpoint and the 96–800 rows. Don't unpack the tar again, or you'll lose those rows.
4. **Start.**
   ```bash
   OVERNIGHT=1 scripts/sims-match.sh runs/sims-match-9751 "32 96m8 32m8 32m4 96m4 400m8"
   ```
   - The script runs in tmux session `sims`. If that session still exists from last night, close it first with `tmux kill-session -t sims`.
   - Rows already done are skipped.
5. **Check after ~10 minutes.**
   - `tmux capture-pane -pt sims | tail` should show `[HH:MM] sims 32 ...`, then a summary.
   - On failure, read `runs/sims-match-9751/logs/sims-<row>.log`.
   - Fix local problems (paths, venv, CUDA) and rerun.
   - Don't change `tools/train-eval.ts`, `src/ai/selfplay/` or the engine. If the fix needs a code change, stop and tell Jonathon.

## When it finishes

`cat runs/sims-match-9751/summary.txt` and give it to Jonathon, who passes it to the EPYC session.

The new rows end with `vs 32 sims` or `vs 96 sims`. `+a / -b` are deals the new row won that the plain row lost, and the reverse.

**Reading it:**
- Two runs of the same setup already differ on about 25 of 100 deals, from search randomness alone. Only an imbalance like +20 / −8 or stronger is a real effect; +14 / −11 is noise.
- `32` vs `96` shows what the website gives up by searching less.
- If `m8` or `m4` beats the plain row clearly, the EPYC session will recheck it on fresh deals. It would then change the website bot, the coach, and possibly training. Nothing changes on the home PC.

## Rules

- **Read-only on git.** Don't commit or push from the home PC. The EPYC session owns `main`.
- **Keep the outputs local.** Never copy `runs/` into the repo.
- **Don't touch RiftAtlas.** Never read `~/.config/riftatlas/` or replay folders.
- **PC load.** The match uses all cores but 2 at low priority (nice 5). Jonathon can still use the PC, but games will feel slower while it runs.
