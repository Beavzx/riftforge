#!/usr/bin/env bash
# SEARCH LAB: run a command under the box's thermal rule (work plan block H, item 2). Before the start and every five
# minutes: the last line of ~/thermal-guard.log must be under 3 minutes old with ddr5_max below 74; if not, the
# command's process group is stopped and this script exits 75. Everything runs at nice 19.
#   tools/search-lab/guarded.sh <log file> <command...>
set -uo pipefail
LOG=${1:?log}; shift
ok() {
  local line ts age d
  line=$(tail -1 "$HOME/thermal-guard.log" 2>/dev/null) || return 1
  ts=$(printf '%s' "$line" | awk '{print $1}')
  age=$(( $(date +%s) - $(date -d "$ts" +%s 2>/dev/null || echo 0) ))
  d=$(printf '%s' "$line" | sed -n 's/.*ddr5_max=\([0-9]*\).*/\1/p')
  [ "$age" -lt 180 ] && [ -n "$d" ] && [ "$d" -lt 74 ]
}
ok || { sleep 70; ok; } || { echo "$(date -Is) thermal guard not ok: not started" >> "$LOG"; exit 75; }
setsid nice -n 19 "$@" >> "$LOG" 2>&1 &
PID=$!
while kill -0 "$PID" 2>/dev/null; do
  for ((i = 0; i < 300; i++)); do kill -0 "$PID" 2>/dev/null || break; sleep 1; done
  kill -0 "$PID" 2>/dev/null || break
  ok || { sleep 70; ok; } || { echo "$(date -Is) thermal guard not ok: stopping" >> "$LOG"; kill -TERM -- "-$PID" 2>/dev/null; exit 75; }
done
wait "$PID"
