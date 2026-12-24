# Home PC, 2026-11-30: first real coach review with the trained net (handoff for Claude Code on the home PC)

**For:** a Claude Code session on Jonathon's home PC (WSL2, `~/riftforge`, RTX 5070 Ti, 9800X3D).
**From:** the Claude session on the EPYC, which is running `epyc-2`. Don't touch the EPYC.

## What and why

Branch `feat/nn-coach` wires the trained net into the coach (`tools/review.ts --net`). Win chances are calibrated
(`data/nn-calibration.json`), and each decision is searched at 800 simulations on a GPU. At that budget the net plays
about 18 points stronger than at 96 (sims match, 2026-11-29). Everything has been tested on CPU only. This is its
first run on a GPU, reviewing two real games Jonathon played against the net on the website.

The questions:
1. Does it run end to end on the GPU, and how long does a review take?
2. Do the reviews read sensibly? Jonathon won both games; the EPYC session's notes on them follow below.
3. Does the net judge its own play as cheap? A game the net played itself, reviewed from its own seat, should show
   small costs. Large ones mean something is wrong.

## Steps

1. **Switch to the branch.** Nothing else should be running (`pgrep -af 'riftzero|selfplay|train-eval'` empty).
   ```bash
   cd ~/riftforge && git fetch && git checkout feat/nn-coach && git pull
   nice -n 19 npx tsc -p .          # must be clean
   ```
2. **Get the bundle** (150 MB): `~/handoff/coach-review-24000.tar` on the EPYC.
   - `scp simulation-server:handoff/coach-review-24000.tar /tmp/`, or ask Jonathon to have it sent over Tailscale.
   - Unpack: `mkdir -p runs && tar -C runs -xf /tmp/coach-review-24000.tar`. That gives `runs/coach-24000/`: epyc-2's
     step 24,000 (the first checkpoint with weight averaging) and `games/game1.json`, `games/game2.json`.
3. **Review Jonathon's two games** (his seat is the record's `you`, seat 0):
   ```bash
   mkdir -p runs/coach-24000/reviews
   time node --import tsx tools/review.ts runs/coach-24000/games/game1.json --net runs/coach-24000 --device gpu --out runs/coach-24000/reviews/game1
   time node --import tsx tools/review.ts runs/coach-24000/games/game2.json --net runs/coach-24000 --device gpu --out runs/coach-24000/reviews/game2
   ```
   - The tool warns that the calibration was fitted for step 19,250. That's expected, and the schema is the same.
   - Watch `nvidia-smi` once during a review: is the GPU busy, or is the CPU the limit?
4. **The net reviewing itself:**
   ```bash
   node --import tsx tools/net-game.ts --net runs/coach-24000 --seats net:96,searchai --decks decks/home-vex.json,decks/home-azir.json --seed 7 --out runs/coach-24000/games/net-self.json
   node --import tsx tools/review.ts runs/coach-24000/games/net-self.json --player 0 --net runs/coach-24000 --device gpu --out runs/coach-24000/reviews/net-self
   ```
5. **On a failure,** read the error and fix only what's local (paths, venv, CUDA). Don't change `src/` or `tools/`;
   tell Jonathon what failed.

## What to send back

- `runs/coach-24000/reviews/*.md`: Jonathon sends them to the EPYC session over Tailscale.
- A few lines with the wall time per review, GPU use, the number of decisions reviewed, and anything that looked
  wrong.

**For orientation,** the EPYC session's own earlier look at these games, with a 96-sim net and no calibration:
- **Game 1 (Rek'Sai vs the net's Mordekaiser):** the net was at 70–78% until Jonathon's Sanctum conquest on turn 6,
  then about 29%.
- **Game 2 (Azir mirror):** the turning point was the net's Azir dying on Jonathon's turn 5 (51% → 14%). It also
  played Hidden Blade three times on Sand Soldier tokens, which is debatable rather than a clear mistake.

The new review is from Jonathon's seat, so it judges his moves. A good sign is if it finds his strong plays around
those moments, and his costly moves elsewhere.

## Rules

- **Read-only on git.** Don't commit or push from the home PC.
- **Keep the outputs local.** Never copy `runs/` into the repo. The game records contain player labels.
- **Don't touch RiftAtlas.** Never read `~/.config/riftatlas/` or replay folders.
