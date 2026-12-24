#!/usr/bin/env bash
# J3: cut the S8 bundle from the shard archive (hard links: no copy), keep the frozen set apart from the test set, and
# link the live run's own checkpoints between init.pt and live.pt beside it (the baseline arm is compared with them
# while it trains). Read-only on the run and the archive.
#   scripts/j3/cut-bundle.sh [--pre-hours 21] [--live-step N] [--dry-run]
# Writes ~/ab-bundles/s8-<live step>/ab-epyc-3-<live step>/ and prints its path.
set -euo pipefail
cd "$(dirname "$0")/../.."
RUN=${RUN:-$HOME/riftforge/runs/epyc-3}; ARCH=${ARCH:-$HOME/shard-archive/epyc-3}
PRE=21; LIVE=""; DRY=""
while [ $# -gt 0 ]; do case "$1" in --pre-hours) PRE=$2; shift 2;; --live-step) LIVE=$2; shift 2;; --dry-run) DRY=--dry-run; shift;; *) echo "unknown $1"; exit 1;; esac; done
export CUDA_VISIBLE_DEVICES=""
[ -n "$LIVE" ] || LIVE=$(cat "$RUN/ckpt/step.txt")
OUT=$HOME/ab-bundles/s8-$LIVE
nice -n 19 tools/make-ab-bundle.sh "$RUN" --train-hours 24 --pre-hours "$PRE" --live-step "$LIVE" --shards-dir "$ARCH" \
  --out "$OUT" --no-tar --link --frozen-apart $DRY
[ -n "$DRY" ] && exit 0
B=$OUT/ab-epyc-3-$LIVE
mkdir -p "$B/live-ckpts"
INIT=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["init_step"])' "$B/manifest.json")
n=0
for f in "$RUN"/ckpt/step_*.pt; do
  s=${f##*step_}; s=${s%.pt}
  if [ "$s" -ge "$INIT" ] && [ "$s" -le "$LIVE" ]; then ln "$f" "$B/live-ckpts/step_$s.pt" 2>/dev/null || cp "$f" "$B/live-ckpts/step_$s.pt"; n=$((n+1)); fi
done
echo "live checkpoints linked: $n (steps $INIT..$LIVE)"
echo "bundle: $B"
