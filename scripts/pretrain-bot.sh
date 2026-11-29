#!/usr/bin/env bash
# Supervised start on bot games (docs/ai/supervised-start.md).
#   scripts/pretrain-bot.sh [procs]      # default: all cores but 2
# Starts `procs` game generators (60% bot-vs-bot, 20% SearchAI-vs-bot, 20% SearchAI-vs-SearchAI) and the trainer.
# Stop with Ctrl-C (stops everything). Re-running resumes the trainer from its latest checkpoint.
set -euo pipefail
cd "$(dirname "$0")/.."
CFG=config/pretrain-bot.yaml
RD=runs/pretrain-bot
PY=.venv/bin/python; [ -x "$PY" ] || PY=python3
N=${1:-$(( $(nproc) - 2 ))}
export PYTHONPATH="$(pwd)/python${PYTHONPATH:+:$PYTHONPATH}"
"$PY" -c "from riftzero.config import load_config, write_resolved; write_resolved(load_config('$CFG'))"
[ -f "$RD/schema.json" ] || node --import tsx tools/train-schema.ts --out "$RD"
mkdir -p "$RD/logs" "$RD/shards"
pids=()
trap 'kill "${pids[@]}" 2>/dev/null; wait; exit 0' INT TERM
for i in $(seq 0 $((N - 1))); do
  case $(( i % 5 )) in 0|1|2) A=bot,bot;; 3) A=searchai,bot;; 4) A=searchai,searchai;; esac
  nice -n 5 node --import tsx tools/gen-bot-games.ts --like "$RD" --out "$RD/shards" --games 100000000 --agents "$A" \
    --id "$i" --seed "$RANDOM" > "$RD/logs/gen-$i.log" 2>&1 &
  pids+=($!)
done
echo "$N generators started; trainer log: $RD/logs/trainer.log"
"$PY" -m riftzero.train --run "$RD" 2>&1 | tee -a "$RD/logs/trainer.log" &
pids+=($!)
wait
