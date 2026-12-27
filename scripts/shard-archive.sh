#!/usr/bin/env bash
# One pass of the rolling hard-link archive of a run's shards, for cron (every 10 minutes). The rules are those of
# ~/shard-archive/loop.sh (review step S1), without its 8-day end:
#   - every *.rfs of the run's shards folder is hard-linked into the archive (no copy: a link costs no space until the
#     trainer drops the shard from its window; a file already linked is left alone);
#   - links whose shard was written more than 7 days ago are deleted;
#   - under 300 GB free, nothing new is linked (the pass still prunes), it says so and exits 1.
# The archive must be on the same filesystem as the run (hard links). Two passes never overlap (a lock file).
# The run is the live one (scripts/lib/box.sh live_run: $RIFTFORGE_RUN, else runs/LIVE, else epyc-3), so one cron line
# follows a switch to a new run: each run has its own archive folder, and a pass also prunes the other runs' folders
# beside it by the same 7-day rule (a stopped run's archive empties itself in a week; nothing is ever linked there).
# Env: SHARDS (default ~/riftforge/runs/<live run>/shards), ARCHIVE (default ~/shard-archive/<live run>), KEEP_DAYS (7),
#      MIN_FREE_GB (300), RIFTFORGE_RUN.
set -uo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
. "$here/scripts/lib/box.sh"
RUN_NAME=$(live_run "$here")
S=${SHARDS:-$HOME/riftforge/runs/$RUN_NAME/shards}; D=${ARCHIVE:-$HOME/shard-archive/$RUN_NAME}
KEEP_DAYS=${KEEP_DAYS:-7}; MIN_FREE_GB=${MIN_FREE_GB:-300}
stamp() { date -u +%FT%TZ; }
[ -d "$S" ] || { echo "$(stamp) no shards folder at $S"; exit 1; }
mkdir -p "$D"
exec 9> "$D/.archive.lock"
flock -n 9 || { echo "$(stamp) another pass is still running"; exit 0; }
free=$(df --output=avail -BG "$D" | tail -1 | tr -dc 0-9)
before=$(find "$D" -maxdepth 1 -name '*.rfs' | wc -l)
if [ "$free" -ge "$MIN_FREE_GB" ]; then
  # --update=none: never replace a link that is already there (the shard files are written once)
  find "$S" -maxdepth 1 -name '*.rfs' -print0 | xargs -0 -r nice -n 19 cp -l --update=none -t "$D" 2>/dev/null
fi
after=$(find "$D" -maxdepth 1 -name '*.rfs' | wc -l)
pruned=$(find "$D" -maxdepth 1 -name '*.rfs' -mtime +"$KEEP_DAYS" -print -delete | wc -l)
# the other runs' archives beside this one (folders that hold a pass's lock file): prune only
others=""
for o in "$(dirname "$D")"/*/; do
  o=${o%/}
  [ -d "$o" ] && [ "$o" != "${D%/}" ] && [ -f "$o/.archive.lock" ] || continue
  n=$(find "$o" -maxdepth 1 -name '*.rfs' -mtime +"$KEEP_DAYS" -print -delete | wc -l)
  [ "$n" -gt 0 ] && others="$others; $(basename "$o"): pruned $n"
done
if [ "$free" -lt "$MIN_FREE_GB" ]; then
  echo "$(stamp) $RUN_NAME stopped: under ${MIN_FREE_GB} GB free (${free} GB): nothing linked, $pruned pruned, $((after - pruned)) in the archive$others"
  exit 1
fi
echo "$(stamp) $RUN_NAME linked $((after - before)), pruned $pruned (older than $KEEP_DAYS days), $((after - pruned)) in the archive, ${free} GB free$others"
