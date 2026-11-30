# Home PC, night of 2026-11-30: card-keyed search edges match (handoff for Claude Code on the home PC)

**For:** a Claude Code session on Jonathon's home PC (WSL2, `~/riftforge`, RTX 5070 Ti, 9800X3D).
**From:** the Claude session on the EPYC, which is running `epyc-2`. Don't touch the EPYC.

## What and why

The search shares its statistics between simulations that guessed different hidden cards. It keys tree edges by
engine object id, and every simulation re-deals the opponent's hidden cards. The audit measured that 43% of
simulations at 96 sims (68% at 800) pass through statistics that belong to another card or decision. A plausible
symptom shows in live telemetry: the net attacks battlefields holding an opposing facedown card 0.71 times a game and
conquers 14% (SearchAI: 0.34 a game, 26%).

`search.edgeKeys: card` (on `main`, off by default) keys hidden objects by card instead. It has two variants:
- **`c`: card keys with prior-fill.** Unpriced options get the net's priors. Mixing drops to 0%, but the search is
  shallower (mean path 2.9 vs 3.6 edges).
- **`k`: card keys without prior-fill.** Mixing drops to 26.5% (only unpriced options), with nearly full depth (3.5).

This match measures which, if any, plays better, at the training budget (96) and the coach budget (800).

- **Net:** epyc-2 step 25,750 (EMA weights). **Opponent:** SearchAI. **Deals:** 100 fixed, seat-swapped.
- Each `c` / `k` row is compared deal by deal with the plain row at the same budget. Only the net's search changes.

| Rows | Rough time (from last night's match) |
|---|---|
| `96`, `96c`, `96k` | ~20 min each |
| `800`, `800c`, `800k` | ~2.5–3 h each |

About 9 hours in all. Results are written after each row, so a partial night still answers the 96-sim question.

## Steps

1. **Pull.** `cd ~/riftforge && git checkout main && git pull`. You need commit d7a3810 or later: `grep -c edgeKeys
   tools/train-eval.ts` should print a non-zero count. If the coach branch is still checked out from an earlier
   handoff, switching back to `main` is fine; nothing should be running.
2. **Check nothing else is running.** `pgrep -af 'riftzero|selfplay|gen-bot-games|train-eval'` must be empty. If it
   isn't, ask Jonathon. Close any old tmux session `sims` with `tmux kill-session -t sims`.
3. **Get the bundle** (150 MB): `~/handoff/sims-match-25750.tar` on the EPYC.
   - `scp simulation-server:handoff/sims-match-25750.tar /tmp/`, or ask Jonathon to have it sent over Tailscale.
   - Unpack: `mkdir -p runs && tar -C runs -xf /tmp/sims-match-25750.tar`, which gives `runs/sims-match-25750/`.
4. **Start.**
   ```bash
   OVERNIGHT=1 scripts/sims-match.sh runs/sims-match-25750 "96 96c 96k 800 800c 800k" 100
   ```
5. **Check after ~10 minutes.** `tmux capture-pane -pt sims | tail` should show `[HH:MM] sims 96 ...`. On failure,
   read `runs/sims-match-25750/logs/sims-<row>.log`, fix only local problems, and rerun (finished rows are skipped).
   Don't change `src/` or `tools/`; tell Jonathon if a code change looks needed.

## In the morning

`cat runs/sims-match-25750/summary.txt` and give it to Jonathon, who passes it to the EPYC session.

**Reading it:** two runs of the same setup already differ on about 25 of 100 deals. Only a clear imbalance like
+20 / −8 is a real effect.

## Rules

- **Read-only on git.** Don't commit or push from the home PC.
- **Keep the outputs local.** Never copy `runs/` into the repo.
- **Don't touch RiftAtlas.** Never read `~/.config/riftatlas/` or replay folders.
