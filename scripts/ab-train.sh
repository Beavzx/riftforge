#!/usr/bin/env bash
# Offline A/B of epyc-3's trainer switches on an epyc-2 bundle (docs/ai/epyc-3-spec.md §5.4; handoff:
# docs/runs/home-e3-ab-2026-11-30.md). Home PC, RTX 5070 Ti. Results after every arm, so a partial night still counts.
#
#   scripts/ab-train.sh <bundle-dir> [--arms config/ab-arms.yaml] [--stages "A B C D E"] [--only arm1,arm2]
#   OVERNIGHT=1 scripts/ab-train.sh <bundle-dir>          # run in tmux session `ab` and return
#   AB_CPU=1 scripts/ab-train.sh ...                      # on the CPU: the GPU is hidden from every arm and scoring pass
#                                                         # (CUDA_VISIBLE_DEVICES=""), so this is safe beside a live run
#                                                         # on the same card. Slow: hours per arm on a day of games
#
# 1. scores live.pt (the reference) on the bundle's unseen test set; 2. trains and scores every stage-A arm from
# init.pt; 3. `python -m riftzero.score summary` (validity check, rule A, writes ab/best_a.txt); 4. stages B-E on the
# best rule-A arm; 5. final summary in <bundle>/ab/summary.md. An arm already scored (ab/<arm>.npz) is skipped.
# Stage B needs a bundle made with --backfill-aux; stage E needs schema-v2.json + card_static-v2.f32 in the bundle.
set -euo pipefail
cd "$(dirname "$0")/.."
B=${1:?bundle dir}; shift
ARMS=config/ab-arms.yaml; STAGES="A B C D E"; ONLY=""
while [ $# -gt 0 ]; do
  case "$1" in --arms) ARMS=$2; shift 2;; --stages) STAGES=$2; shift 2;; --only) ONLY=$2; shift 2;; *) echo "unknown option $1"; exit 1;; esac
done
PY=.venv/bin/python; [ -x "$PY" ] || PY=python3
export PYTHONPATH="$(pwd)/python${PYTHONPATH:+:$PYTHONPATH}"
if [ -n "${OVERNIGHT:-}" ]; then
  tmux has-session -t ab 2>/dev/null && { echo "tmux session 'ab' already exists"; exit 1; }
  tmux new -d -s ab "scripts/ab-train.sh '$B' --arms '$ARMS' --stages '$STAGES' ${ONLY:+--only '$ONLY'}; echo; echo 'finished; summary in $B/ab/summary.md'; exec bash"
  echo "started in tmux session 'ab' (attach: tmux attach -t ab)"; exit 0
fi
for f in init.pt live.pt config.json schema.json card_static.f32 shards/train shards/test; do [ -e "$B/$f" ] || { echo "missing $B/$f"; exit 1; }; done
if [ -z "${FORCE:-}" ] && pgrep -af 'riftzero.(train|launch|abtrain)|selfplay/worker' | grep -v pgrep >/dev/null; then
  echo "a training run or another A/B is active on this machine; stop it first (FORCE=1 to override)"; exit 1; fi
CPU=""
# AB_CPU=1: --cpu alone only allows the CPU when torch sees no GPU (abtrain and score pick cuda:0 whenever one is
# visible), so hide the GPU: an arm must never land on a card a live run is using
if [ -n "${AB_CPU:-}" ]; then CPU=--cpu; export CUDA_VISIBLE_DEVICES=""
else "$PY" -c 'import torch, sys; sys.exit(0 if torch.cuda.is_available() else 1)' || { echo "CUDA not available to torch (scripts/setup.sh)"; exit 1; }; fi
B=$(cd "$B" && pwd)
AB="$B/ab"; mkdir -p "$AB/logs"
log() { echo "[$(date +%H:%M)] $*" | tee -a "$AB/logs/ab-train.log"; }
arms_of() {   # arm names of one stage, in file order
  "$PY" - "$ARMS" "$1" <<'EOF'
import sys, yaml
arms = (yaml.safe_load(open(sys.argv[1])) or {}).get("arms") or {}
print(" ".join(n for n, a in arms.items() if str((a or {}).get("stage", "A")) == sys.argv[2]))
EOF
}
summary() { "$PY" -m riftzero.score summary --ab-dir "$AB" 2>&1 | tee -a "$AB/logs/ab-train.log"; }
BACKFILLED=$("$PY" -c 'import json,sys; print(int(bool(json.load(open(sys.argv[1])).get("backfill_aux"))))' "$B/manifest.json" 2>/dev/null || echo 0)

if [ ! -f "$AB/live.npz" ]; then
  log "scoring live.pt (reference) ..."
  "$PY" -m riftzero.score --bundle "$B" --ckpt "$B/live.pt" --name live --out "$AB" $CPU > "$AB/logs/live.log" 2>&1 \
    || { log "scoring live.pt failed: $AB/logs/live.log"; tail -5 "$AB/logs/live.log"; exit 1; }
  tail -1 "$AB/logs/live.log" | tee -a "$AB/logs/ab-train.log"
fi
for S in $STAGES; do
  if [ "$S" = B ] && [ "$BACKFILLED" != 1 ]; then log "stage B skipped: the bundle has no aux labels (tools/make-ab-bundle.sh --backfill-aux)"; continue; fi
  if [ "$S" = E ] && [ ! -f "$B/schema-v2.json" ]; then log "stage E skipped: no schema-v2.json / card_static-v2.f32 in the bundle"; continue; fi
  for ARM in $(arms_of "$S"); do
    if [ -n "$ONLY" ] && [[ ",$ONLY," != *",$ARM,"* ]]; then continue; fi
    [ -f "$AB/$ARM.npz" ] && { log "$ARM: done already"; continue; }
    log "$ARM (stage $S) ..."
    T0=$(date +%s)
    if "$PY" -m riftzero.abtrain --bundle "$B" --arms "$ARMS" --arm "$ARM" --out "$AB" $CPU > "$AB/logs/$ARM.log" 2>&1; then
      log "$(tail -1 "$AB/logs/$ARM.log" | sed 's/^\[abtrain\] //') ($(( ($(date +%s) - T0) / 60 )) min)"
    else
      log "$ARM failed: $AB/logs/$ARM.log"; tail -5 "$AB/logs/$ARM.log" | tee -a "$AB/logs/ab-train.log"
    fi
  done
  [ -f "$AB/baseline.npz" ] && summary
done
log "all stages done; summary: $AB/summary.md"
