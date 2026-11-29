#!/usr/bin/env bash
# Supervised-start experiment on SearchAI games (docs/ai/supervised-start.md). Overnight, on the home PC:
#
#   git pull && scripts/pretrain-bot.sh --overnight      # checks, then runs in tmux session `pretrain` for 10 h
#
#   scripts/pretrain-bot.sh [procs]       # run in the foreground until Ctrl-C (default procs: all cores but 2)
#   HOURS=6 scripts/pretrain-bot.sh       # stop by itself after 6 h
#   MIX="searchai,searchai searchai,bot"  # agent pairs cycled over the generators (default: SearchAI vs SearchAI only;
#                                         # 2026-11-29: the net already beats the rules bot ~85%, so bot games would
#                                         # teach a weaker player's habits)
#
# When it stops (time limit or Ctrl-C) it writes runs/pretrain-bot/summary.txt: games, positions, steps and the
# held-out value trend by game stage. Re-running resumes the trainer from its latest checkpoint.
set -euo pipefail
cd "$(dirname "$0")/.."
CFG=config/pretrain-bot.yaml
RD=runs/pretrain-bot
PY=.venv/bin/python; [ -x "$PY" ] || PY=python3

if [ "${1:-}" = "--overnight" ]; then
  shift
  # pre-flight: nothing else training, enough RAM and disk, the code tests pass
  if pgrep -af 'riftzero.train|selfplay/worker|gen-bot-games' | grep -v pgrep >/dev/null; then
    echo "something is already training ($(pgrep -f 'riftzero.train|selfplay/worker|gen-bot-games' | wc -l) processes), e.g.:"
    pgrep -af 'riftzero.train|selfplay/worker|gen-bot-games' | grep -v pgrep | head -3 | cut -c1-150; exit 1
  fi
  mem=$(free -g | awk '/^Mem:/ {print $7}'); disk=$(df -BG --output=avail . | tail -1 | tr -dc 0-9)
  echo "available RAM ${mem} GB (needs ~25), free disk ${disk} GB (needs ~30)"
  [ "$mem" -ge 25 ] || { echo "not enough RAM: lower train.replayPositions in $CFG"; exit 1; }
  [ "$disk" -ge 30 ] || { echo "not enough disk: lower train.keepShardFiles in $CFG"; exit 1; }
  npx tsx --test tests/ai/selfplay/gen-bot-games.test.ts >/tmp/pretrain-check.log 2>&1 || { echo "generator test failed: /tmp/pretrain-check.log"; exit 1; }
  "$PY" -c 'import torch, sys; sys.exit(0 if torch.cuda.is_available() else 1)' || { echo "CUDA not available to torch (scripts/setup.sh)"; exit 1; }
  tmux has-session -t pretrain 2>/dev/null && { echo "tmux session 'pretrain' already exists"; exit 1; }
  tmux new -d -s pretrain "HOURS=${HOURS:-10} MIX='${MIX:-}' scripts/pretrain-bot.sh $*; echo; echo 'finished; summary in $RD/summary.txt'; exec bash"
  echo "started in tmux session 'pretrain' for ${HOURS:-10} h (attach: tmux attach -t pretrain; stop early: Ctrl-C there)"
  exit 0
fi

N=${1:-$(( $(nproc) - 2 ))}
export PYTHONPATH="$(pwd)/python${PYTHONPATH:+:$PYTHONPATH}"
"$PY" -c "from riftzero.config import load_config, write_resolved; write_resolved(load_config('$CFG'))"
[ -f "$RD/schema.json" ] || node --import tsx tools/train-schema.ts --out "$RD"
mkdir -p "$RD/logs" "$RD/shards"
rm -f "$RD/STOP"
read -r -a PAIRS <<< "${MIX:-searchai,searchai}"
[ ${#PAIRS[@]} -gt 0 ] || PAIRS=(searchai,searchai)
pids=()

summary() {
  {
    echo "pretrain-bot summary, $(date -Is)"
    "$PY" - "$RD" <<'PYEOF'
import glob, os, re, sys
rd = sys.argv[1]
g = p = 0
for f in glob.glob(os.path.join(rd, "logs", "gen-*.log")):
    last = [m for m in (re.match(r"\[gen \d+\] (\d+)/\d+ games, (\d+) positions", l) for l in open(f)) if m]
    if last:
        g += int(last[-1].group(1)); p += int(last[-1].group(2))
print(f"games {g}, positions {p} (generator progress lines, every 50 games each)")
PYEOF
    echo "trainer: $(grep '^\[train\] step' "$RD/logs/trainer.log" | tail -1)"
    echo "held-out value by game stage (corr; turns 0-4 / 4-8 / 8-12 / 12+), every 4th reading:"
    grep -E "held-out (games|value corr)" "$RD/logs/trainer.log" | paste - - | awk 'NR % 4 == 1' | cut -c1-230
    echo "last:"; grep -E "held-out (games|value corr)" "$RD/logs/trainer.log" | tail -2
    echo "compare: epyc-2 (self-play) step 4,500: held-out corr 0.62; by stage 0.33 / 0.51 / 0.63 / 0.73"
  } > "$RD/summary.txt" 2>&1
  cat "$RD/summary.txt"
}
stop() {
  trap - INT TERM
  kill "${pids[@]:0:$N}" 2>/dev/null || true          # generators
  touch "$RD/STOP"                                    # the trainer saves a final checkpoint and exits
  for _ in $(seq 1 120); do kill -0 "$TRAINER" 2>/dev/null || break; sleep 1; done
  kill "$TRAINER" 2>/dev/null || true; wait 2>/dev/null || true
  rm -f "$RD/STOP"; summary; exit 0
}
trap stop INT TERM

for i in $(seq 0 $((N - 1))); do
  A=${PAIRS[$(( i % ${#PAIRS[@]} ))]}
  nice -n 5 node --import tsx tools/gen-bot-games.ts --like "$RD" --out "$RD/shards" --games 100000000 --agents "$A" \
    --id "$i" --seed "$RANDOM" --gamesPerShard 8 > "$RD/logs/gen-$i.log" 2>&1 &
  pids+=($!)
done
echo "$N generators started (${PAIRS[*]}); trainer log: $RD/logs/trainer.log"
"$PY" -m riftzero.train --run "$RD" >> "$RD/logs/trainer.log" 2>&1 &
TRAINER=$!; pids+=($TRAINER)
if [ -n "${HOURS:-}" ]; then
  ( sleep "$(( ${HOURS%.*} * 3600 ))"; kill -TERM $$ ) &
  echo "will stop by itself after ${HOURS} h"
fi
wait "${pids[@]}" || true
summary
