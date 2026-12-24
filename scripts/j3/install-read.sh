#!/usr/bin/env bash
# J3: write READ.sh (prints the summary and every table from what is on disk) and RAW-OUTPUT.md (where the raw per-game
# output is and what its columns mean, for a reader who ran nothing) beside the bundle.
#   scripts/j3/install-read.sh <bundle> [<code checkout>]
set -euo pipefail
B=$(cd "${1:?bundle dir}" && pwd)
CODE=$(cd "${2:-$(dirname "$0")/../..}" && pwd)
EV=${EV:-$HOME/riftforge-evidence/2026-12-23/j3-value}
TOP=$(dirname "$B")
cat > "$TOP/READ.sh" <<SH
#!/usr/bin/env bash
# Prints the state of the S8 run, the arms file's summary table as riftzero.score writes it, and the probe tables.
# Reads what is on disk (safe while arms run; takes a minute or two). Numbers only: the verdict is a reader's.
export CUDA_VISIBLE_DEVICES="" PYTHONPATH="$CODE/python"
PY="nice -n 19 $CODE/.venv/bin/python"
B="$B"; EV="$EV"
echo "== run log (last 30 lines): \$EV/logs/run.log"; tail -n 30 "\$EV/logs/run.log"
[ -e "\$EV/STOPPED" ] && { echo "== STOPPED:"; cat "\$EV/STOPPED"; }
for f in "\$B"/ab/logs/*.log; do a=\$(basename "\$f" .log); [ -f "\$B/ab/\$a.npz" ] || echo "== in progress: \$a: \$(tail -n 1 "\$f" | cut -c1-200)"; done
if [ -f "\$B/ab/baseline.npz" ]; then
  OMP_NUM_THREADS=2 \$PY -m riftzero.score summary --ab-dir "\$B/ab" > /dev/null && cat "\$B/ab/summary.md"
  [ -f "\$B/ab/early-check.json" ] && { echo "== early check"; cat "\$B/ab/early-check.json"; echo; }
  [ -f "\$B/ab/stage2-trim.json" ] && { echo "== stage 2 trim"; cat "\$B/ab/stage2-trim.json"; echo; }
fi
OMP_NUM_THREADS=2 \$PY -m riftzero.probe_read all --bundle "\$B"
OMP_NUM_THREADS=2 \$PY -m riftzero.probe_read armgames --bundle "\$B"
OMP_NUM_THREADS=2 \$PY -m riftzero.probe pergame --bundle "\$B"
SH
chmod +x "$TOP/READ.sh"
cat > "$TOP/RAW-OUTPUT.md" <<MD
# S8 run: where the raw output is

Bundle: \`$B\`. Rules: \`config/ab-arms-s8.yaml\` (its header, written 2026-12-21). Nothing in this file is a result.

Value error = mean of (value - result)^2 over positions; the result is +1 / 0 / -1 from the side to act. The positions
of a game share the result, so intervals must resample games, not positions.

## riftzero.score's own scores (the tool the arms file names)

- \`ab/<arm>.npz\`: per position of the unseen test set, in one fixed order for every arm: \`test__v\` (the value),
  \`test__ce\` (policy cross-entropy against the search policy), \`test__kl\`, \`test__top1\`, \`test__multi\` (the position had at
  least two options and a policy target), \`test__meta_z\` (the result), \`test__meta_game\` (the tool's game key),
  \`test__meta_turn\`, \`test__meta_matchup\`. \`live.npz\` is the live checkpoint the baseline arm must reproduce.
- \`ab/per-game/<arm>.csv\`: the same summed per game: \`game, positions, sum_sq_err, sum_v, sum_z, sum_vv, sum_zz, sum_vz,
  sum_policy_ce, sum_policy_kl, top1_hits, multi_option_positions\`. Value error of a set of games = sum(sum_sq_err) /
  sum(positions); policy CE = sum(sum_policy_ce) / sum(positions). Rows are the same games in every arm's file.
  The tool's game key is the game id alone (no id occurs in two files of this test set: every row is one game).
- \`ab/arms/<arm>.json\`: the arm's settings, steps, positions, training seconds, the tool's point summary.
- \`ab/summary.md\`, \`ab/summary.json\`: the tool's table (\`python -m riftzero.score summary --ab-dir ab\`).
- \`ab/logs/<arm>.log\`: the training log. \`ab/early-check.json\`, \`ab/stage2-trim.json\`: the two scripted decisions.
- \`ab/dose/<arm>.npz\` + \`.json\`: per game of the pre-window and training files: draws, positions, where it entered.
- \`ab/ckpt/<arm>.pt\` and \`<arm>@f<files>.pt\`: the arm's final weights and its snapshots along the day.

## The probe scorer's scores (a game = one shard file's game id)

- \`probe/sets.json\`: the files of each set (\`test\`, \`testW\`, \`tw\`, \`twS\`, \`twW\`, \`pw\`, \`frozen\`, \`late\`) with arrival times.
- \`probe/meta/<set>.npz\`: per position: \`file_index, game_id, ply, turn, seat, z, q\` (search value), \`v0\` (the playing
  net's value before its search), \`matchup, kept_B1, kept_B2\` (whether arms B1 / B2 trained on the position).
- \`probe/scores/<net>/<set>.<blank>.npz\`: per position, same order as the meta: \`v, ce, top1, multi\`; \`rows_changed\`.
  \`<net>\` is an arm, \`live\`, \`init\`, \`live@<step>\` (a live checkpoint) or \`<arm>@f<files>\` (a snapshot).
- \`probe/pergame/<net>.<set>.<blank>.csv\`: summed per game: \`game, file_index, file_mtime, positions, z_first_player,
  sum_sq_err, sum_v, sum_z, sum_policy_ce, top1_hits, multi_option_positions\`.
- \`probe/tables/*.md\`: the tables \`python -m riftzero.probe_read all\` prints (numbers and intervals, no verdicts).

## To print everything

\`$TOP/READ.sh\`
MD
echo "wrote $TOP/READ.sh and $TOP/RAW-OUTPUT.md"
