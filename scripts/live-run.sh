#!/usr/bin/env bash
# Prints the name of the live run (scripts/lib/box.sh live_run): $RIFTFORGE_RUN, else the first word of
# <main checkout>/runs/LIVE, else epyc-3. For cron lines and by hand:
#   python3 tools/digest.py --run "runs/$(scripts/live-run.sh)"
#   scripts/live-run.sh --set epyc-4      # write runs/LIVE (the switch-over step; nothing else reads or writes it)
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
. "$here/scripts/lib/box.sh"
if [ "${1:-}" = --set ]; then
  name=${2:?--set needs a run name}
  main=$(main_checkout "$here")
  [ -d "$main/runs/$name" ] || { echo "no run directory $main/runs/$name" >&2; exit 1; }
  echo "$name" > "$main/runs/LIVE.tmp" && mv "$main/runs/LIVE.tmp" "$main/runs/LIVE"
fi
live_run "$here"
