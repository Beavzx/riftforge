#!/usr/bin/env bash
# PERF: several checkouts (or one checkout under two loaders) on the same fixed self-play workload, in interleaved
# rounds (docs/perf-2026-12.md). tools/perf-ab.sh compares two trees; this compares a whole series of commits at once:
# each round runs every configuration once, so one round gives a paired sample for every pair of configurations.
#
#   tools/perf-rounds.sh <out dir> <rounds> <name>=<tree>[@tsx|@fast][,<arg>,<arg>…] … -- [perf-selfplay.ts arguments …]
#   node tools/perf-rounds-report.mjs <out dir> [<out dir> …] [--pair a,b …]
#
#   e.g.  RIFTFORGE_SCHEMA=2 tools/perf-rounds.sh /tmp/ab 6 base=/tmp/base new=.@fast -- \
#           --run /tmp/run --backend hash --lanes 1 --from 0 --games 3 --warmup 3
#
# A configuration is a checkout and the loader its worker runs under: tsx (default) or fast (tools/ts-fast.mjs, copied
# into the tree if it lacks it), plus optional perf-selfplay.ts arguments of its own, comma-separated (they take
# precedence over the common ones: `new6=.@fast,--lanes,6`). tools/perf-selfplay.ts is copied into every tree first
# (it only uses the worker's own entry points), so the workload is the same code everywhere.
# Order: round r starts at configuration (r × STRIDE) mod n and goes forwards on even rounds, backwards on odd ones, so
# every configuration takes every place and slow drift on a busy box cancels. Several lanes can run at once on
# different out dirs (give each a different START so their orders differ); the report merges them.
# Env: START (number of the first round, default 0), STRIDE (default 1), NICE (default 19), RIFTFORGE_SCHEMA (passed
# through; 2 for epyc-3).
set -euo pipefail
out=$1; R=$2; shift 2
cfgs=()
while [ $# -gt 0 ] && [ "$1" != -- ]; do cfgs+=("$1"); shift; done
[ "${1:-}" = -- ] && shift
ARGS=("$@")
n=${#cfgs[@]}
[ "$n" -ge 2 ] || { echo "give at least two configurations: name=tree[@loader]" >&2; exit 2; }
START=${START:-0}; STRIDE=${STRIDE:-1}; NICE=${NICE:-19}
mkdir -p "$out"; out=$(cd "$out" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
names=(); trees=(); loaders=(); extras=()
for c in "${cfgs[@]}"; do
  name=${c%%=*}; rest=${c#*=}; loader=tsx; extra=
  case "$rest" in *,*) extra=${rest#*,}; rest=${rest%%,*} ;; esac
  case "$rest" in *@fast) loader=fast; rest=${rest%@fast} ;; *@tsx) rest=${rest%@tsx} ;; esac
  tree=$(cd "$rest" && pwd)
  names+=("$name"); trees+=("$tree"); loaders+=("$loader"); extras+=("$extra")
  # (copied by rename, so a worker starting in another lane never reads half a file)
  cmp -s "$here/perf-selfplay.ts" "$tree/tools/perf-selfplay.ts" || { cp "$here/perf-selfplay.ts" "$tree/tools/.perf-selfplay.$$.tmp" && mv -f "$tree/tools/.perf-selfplay.$$.tmp" "$tree/tools/perf-selfplay.ts"; }
  if [ "$loader" = fast ] && [ ! -f "$tree/tools/ts-fast.mjs" ]; then cp "$here/ts-fast.mjs" "$tree/tools/.ts-fast.$$.tmp" && mv -f "$tree/tools/.ts-fast.$$.tmp" "$tree/tools/ts-fast.mjs"; fi
done
printf '%s\n' "${names[@]}" > "$out/configs.txt"
for ((r = START; r < START + R; r++)); do
  for ((k = 0; k < n; k++)); do
    if ((r % 2 == 0)); then i=$(( (r * STRIDE + k) % n )); else i=$(( ((r * STRIDE - k) % n + n) % n )); fi
    name=${names[$i]}; tree=${trees[$i]}; imp=tsx
    [ "${loaders[$i]}" = fast ] && imp=./tools/ts-fast.mjs
    own=(); [ -n "${extras[$i]}" ] && IFS=, read -r -a own <<< "${extras[$i]}"
    (cd "$tree" && nice -n "$NICE" node --import "$imp" tools/perf-selfplay.ts "${own[@]}" "${ARGS[@]}" --out "$out/r$r.$name.games.jsonl" > "$out/r$r.$name.summary.tmp")
    mv "$out/r$r.$name.summary.tmp" "$out/r$r.$name.summary.json"
    echo "round $r: $name done ($(date +%H:%M:%S))" >&2
  done
done
