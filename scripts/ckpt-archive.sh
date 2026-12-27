#!/usr/bin/env bash
# One pass of the checkpoint archive, for cron (every 10 minutes): copies the live run's checkpoints at multiples of
# EVERY steps (default 1,500: the eval steps) out of the trainer's rolling window into ~/ckpt-archive/<run>/.
# The rules are those of ~/ckpt-archive/archive.sh (in the crontab since 2026-12-07 at Jonathon's request), which
# names epyc-3 inside the script; this one follows the live run (scripts/lib/box.sh live_run: $RIFTFORGE_RUN, else
# runs/LIVE, else epyc-3), so it replaces that crontab line at a switch to a new run and needs no edit at the next.
# Nothing is ever deleted here, and nothing is written into the run.
# Env: CKPTS (default ~/riftforge/runs/<live run>/ckpt), ARCHIVE (default ~/ckpt-archive/<live run>), EVERY (1500),
#      RIFTFORGE_RUN.
set -uo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
. "$here/scripts/lib/box.sh"
RUN_NAME=$(live_run "$here")
C=${CKPTS:-$HOME/riftforge/runs/$RUN_NAME/ckpt}; A=${ARCHIVE:-$HOME/ckpt-archive/$RUN_NAME}; EVERY=${EVERY:-1500}
[ -d "$C" ] || { echo "$(date -u +%FT%TZ) no checkpoint folder at $C"; exit 1; }
mkdir -p "$A"
exec 9> "$A/.archive.lock"
flock -n 9 || exit 0
for f in "$C"/step_*.pt; do
  [ -e "$f" ] || continue
  s=$(basename "$f" .pt); s=${s#step_}
  case "$s" in ''|*[!0-9]*) continue ;; esac
  [ $((10#$s % EVERY)) -eq 0 ] || continue
  [ -f "$A/step_$s.pt" ] && continue
  nice -n 19 cp "$f" "$A/step_$s.pt.tmp" && mv "$A/step_$s.pt.tmp" "$A/step_$s.pt" && echo "$(date -u +%FT%TZ) $RUN_NAME step_$s.pt archived"
done
