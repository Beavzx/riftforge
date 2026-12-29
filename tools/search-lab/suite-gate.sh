#!/usr/bin/env bash
# SEARCH LAB: the position suite as a gate for search settings (docs/ai/search-targets-2026-12.md section 3).
#
#   tools/search-lab/suite-gate.sh <work dir> <checkpoint> <first port> <pairs> <name>=<search json> [<name>=<json> ...]
#
# For every named setting ('{}' = today's eval search): the dominated category at 96 simulations over search seeds
# 1..SEEDS (default 12), and forced-win + avoid-loss over seeds 1..WSEEDS (default 2), `--subset all`. One set of CPU
# servers for the whole run; a setting and seed already scored are skipped. Read with suite-tally.ts.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd); cd "$ROOT"
DIR=$1; CKPT=$2; PORT=$3; PAIRS=$4; shift 4
SEEDS=${SEEDS:-12}; WSEEDS=${WSEEDS:-2}
export RIFTFORGE_SCHEMA=${RIFTFORGE_SCHEMA:-2}   # the search-arm re-test of 2026-12-29 sets 3 (epyc-4)
tools/search-lab/servers.sh start "$DIR" "$CKPT" "$PORT" "$PAIRS" 1 ${LAB_RUN:+"$LAB_RUN"} || exit 1
trap 'tools/search-lab/servers.sh stop "$DIR"' EXIT
mkdir -p "$DIR/rows"
score() {  # name json category seed
  local name=$1 json=$2 cat=$3 seed=$4 tag
  tag=$( [ "$cat" = dominated ] && echo dom || echo win )
  [ -e "$DIR/rows/$name.$tag.$seed.$((PAIRS - 1)).json" ] && return 0
  local pids=()
  for ((k = 0; k < PAIRS; k++)); do
    node --import "${LAB_LOADER:-tsx}" tools/position-suite.ts score --run "$DIR/bundle" --port $((PORT + k)) --slot 0 --label "$name" --shard "$k/$PAIRS" \
      --subset all --category "$cat" --sims 96 --seed "$seed" --caps-step "${CAPS_STEP:-280500}" --search "$json" --out "$DIR/rows/$name.$tag.$seed.$k.json.tmp" 2>> "$DIR/logs/score.log" &
    pids+=($!)
  done
  for p in "${pids[@]}"; do wait "$p" || { echo "a scorer failed ($name $cat $seed): $DIR/logs/score.log"; exit 1; }; done
  for ((k = 0; k < PAIRS; k++)); do mv "$DIR/rows/$name.$tag.$seed.$k.json.tmp" "$DIR/rows/$name.$tag.$seed.$k.json"; done
}
for ((s = 1; s <= SEEDS; s++)); do
  for spec in "$@"; do score "${spec%%=*}" "${spec#*=}" dominated "$s"; done
  if [ "$s" -le "$WSEEDS" ]; then for spec in "$@"; do score "${spec%%=*}" "${spec#*=}" forced-win,avoid-loss "$s"; done; fi
  echo "$(date -Is) seed $s done"
done
echo "$(date -Is) suite gate done"
