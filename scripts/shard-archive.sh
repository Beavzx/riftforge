#!/usr/bin/env bash
# One pass of the rolling hard-link archive of a run's shards, for cron (every 10 minutes). The rules are those of
# ~/shard-archive/loop.sh (review step S1), without its 8-day end:
#   - every *.rfs of the run's shards folder is hard-linked into the archive (no copy: a link costs no space until the
#     trainer drops the shard from its window; a file already linked is left alone);
#   - links whose shard was written more than 7 days ago are deleted;
#   - under 300 GB free, nothing new is linked (the pass still prunes), it says so and exits 1.
# The archive must be on the same filesystem as the run (hard links). Two passes never overlap (a lock file).
# Env: SHARDS (default ~/riftforge/runs/epyc-3/shards), ARCHIVE (default ~/shard-archive/epyc-3), KEEP_DAYS (7),
#      MIN_FREE_GB (300).
set -uo pipefail
S=${SHARDS:-$HOME/riftforge/runs/epyc-3/shards}; D=${ARCHIVE:-$HOME/shard-archive/epyc-3}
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
if [ "$free" -lt "$MIN_FREE_GB" ]; then
  echo "$(stamp) stopped: under ${MIN_FREE_GB} GB free (${free} GB): nothing linked, $pruned pruned, $((after - pruned)) in the archive"
  exit 1
fi
echo "$(stamp) linked $((after - before)), pruned $pruned (older than $KEEP_DAYS days), $((after - pruned)) in the archive, ${free} GB free"
