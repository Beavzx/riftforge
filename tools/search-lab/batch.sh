#!/usr/bin/env bash
# SEARCH LAB: one sharded step of the lab on its own CPU servers.
#
#   tools/search-lab/batch.sh <work dir> <checkpoint> <first port> <pairs> <tool> <tool args...>
#
# Starts <pairs> single-thread inference servers (servers.sh), runs <pairs> copies of
#   node --import tsx <tool> <tool args> --run <work dir>/bundle --port <its server> --shard i/<pairs>
# with every "%S" in the arguments replaced by the shard number, waits for them and stops the servers. <pairs> x 2
# processes in all. Meant to be started through guarded.sh (thermal rule), and through
# `flock ~/riftforge-evidence/heavy-slot.lock` when <pairs> is 4 (more than 6 processes).
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd); cd "$ROOT"
DIR=$1; CKPT=$2; PORT=$3; PAIRS=$4; TOOL=$5; shift 5
export RIFTFORGE_SCHEMA=${RIFTFORGE_SCHEMA:-2}   # the search-arm re-test of 2026-12-29 sets 3 (epyc-4)
tools/search-lab/servers.sh start "$DIR" "$CKPT" "$PORT" "$PAIRS" "${LAB_THREADS:-1}" ${LAB_RUN:+"$LAB_RUN"} || exit 1   # LAB_RUN: the run directory the bundle is copied from (default: servers.sh's)
trap 'tools/search-lab/servers.sh stop "$DIR"' EXIT
PIDS=()
for ((k = 0; k < PAIRS; k++)); do
  ARGS=(); for a in "$@"; do ARGS+=("${a//%S/$k}"); done
  node --import "${LAB_LOADER:-tsx}" "$TOOL" "${ARGS[@]}" --run "$DIR/bundle" --port $((PORT + k)) --shard "$k/$PAIRS" &
  PIDS+=($!)
done
RC=0; for p in "${PIDS[@]}"; do wait "$p" || RC=1; done
echo "$(date -Is) batch done (rc $RC): $TOOL $*"
exit $RC
