#!/usr/bin/env bash
# Score one or more checkpoints on the position suite (docs/ai/position-suite.md): positions whose answer the engine
# proved. Minutes instead of the hours a match takes; run it before a search, filter or training change goes live.
#
#   scripts/position-suite.sh --ckpt ~/ckpt-archive/epyc-3/step_258000.pt                    # the fast subset, raw + 96 sims
#   scripts/position-suite.sh --ckpt A.pt --ckpt B.pt --subset all --sims 0,96,400           # two nets, everything
#   scripts/position-suite.sh --ckpt A.pt --search '{"cScale":0.1,"qRescale":true}'          # a search setting
#   scripts/position-suite.sh --ckpt A.pt --env '{"autoPassOwnChain":true}'                  # a move filter
#   scripts/position-suite.sh --ckpt A.pt --evaluator negvalue                               # a deliberately broken net
#
#   --run DIR      where config.json, schema.json, card_static.f32, card_index.json and resolved.json come from
#                  (default the live run, scripts/live-run.sh: runs/epyc-3 until runs/LIVE says otherwise; only read)
#   --procs N      processes (default 4): each is one scorer with its own single-thread CPU inference server, so every
#                  batch is one request and a rerun gives the same choices
#   --port P       first of N ports (default 48020)
#   --out DIR      results (default /tmp/position-suite-<time>): one JSON per checkpoint and process, report.md
#   --label NAME   one per --ckpt, in order (default: the file name)
#   everything else (--subset --sims --category --ids --seed --search --env --evaluator --suite) goes to
#   tools/position-suite.ts score.
# Nothing here touches the GPU or a live run: the servers are started with the GPU hidden, at nice 19, on their own
# ports, from a private copy of the run's files, and only the servers this script started are stopped (by pid).
set -euo pipefail
# paths given on the command line are the caller's: relative ones are taken from where the script was called
CALLER=$(pwd)
abs() { case "$1" in /*) printf '%s' "$1" ;; *) printf '%s' "$CALLER/$1" ;; esac; }
cd "$(dirname "$0")/.."
ROOT=$(pwd)
. scripts/lib/box.sh
RUN=runs/$(live_run "$ROOT"); PROCS=4; PORT=48020; OUT=""; CKPTS=(); LABELS=(); PASS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --ckpt) CKPTS+=("$(abs "$2")"); shift 2 ;;
    --label) LABELS+=("$2"); shift 2 ;;
    --run) RUN=$(abs "$2"); shift 2 ;;
    --procs) PROCS=$2; shift 2 ;;
    --port) PORT=$2; shift 2 ;;
    --out) OUT=$(abs "$2"); shift 2 ;;
    --suite) PASS+=("$1" "$(abs "$2")"); shift 2 ;;
    --subset|--sims|--category|--ids|--seed|--search|--env|--evaluator) PASS+=("$1" "$2"); shift 2 ;;
    *) echo "unknown argument $1 (see the header of scripts/position-suite.sh)"; exit 2 ;;
  esac
done
[ ${#CKPTS[@]} -gt 0 ] || { echo "give at least one --ckpt"; exit 2; }
[ ${#CKPTS[@]} -le 5 ] || { echo "at most 5 checkpoints at once (one inference slot each)"; exit 2; }
# the defaults of this script, unless given: the fast subset, the raw policy and the eval search's 96 simulations
case " ${PASS[*]:-} " in *" --subset "*) ;; *) PASS+=(--subset fast) ;; esac
case " ${PASS[*]:-} " in *" --sims "*) ;; *) PASS+=(--sims 0,96) ;; esac
OUT=${OUT:-/tmp/position-suite-$(date +%Y%m%d-%H%M%S)}
PY=.venv/bin/python; [ -x "$PY" ] || PY=python3
B=$OUT/bundle
mkdir -p "$B/ckpt" "$B/servers" "$OUT/logs"
for f in config.json schema.json card_static.f32 card_index.json resolved.json; do
  [ -e "$RUN/$f" ] || { echo "missing $RUN/$f"; exit 1; }
  cp "$RUN/$f" "$B/$f"
done
# one inference slot per checkpoint: 0 latest.pt, 1 best.pt, 2 eval.pt, 3 anchor.pt, 4 panel.pt
SLOTFILES=(latest.pt best.pt eval.pt anchor.pt panel.pt)
for i in "${!CKPTS[@]}"; do
  [ -e "${CKPTS[$i]}" ] || { echo "no checkpoint ${CKPTS[$i]}"; exit 1; }
  ln -sf "$(realpath "${CKPTS[$i]}")" "$B/ckpt/${SLOTFILES[$i]}"
  [ -n "${LABELS[$i]:-}" ] || LABELS[$i]=$(basename "${CKPTS[$i]}" .pt)
done
"$PY" - "$B" "$PORT" "$PROCS" <<'EOF'
import json, sys
b, port, procs = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
c = json.load(open(f"{b}/config.json"))
c["inference"].update({"basePort": port, "gpus": [], "serversPerGpu": 1, "maxBatch": 64, "batchTimeoutMs": 0.0, "reloadEverySec": 86400,
                       "memoryFraction": 0, "allowCpu": True, "loadBest": True})
json.dump(c, open(f"{b}/config.json", "w"), indent=1)
r = json.load(open(f"{b}/resolved.json"))
r["runDir"] = b
r["servers"] = {"host": "127.0.0.1", "ports": [port + i for i in range(procs)]}
json.dump(r, open(f"{b}/resolved.json", "w"), indent=1)
EOF
SCHEMA=$("$PY" -c "import json,sys; print(json.load(open(sys.argv[1])).get('encoder',{}).get('schema',1))" "$B/resolved.json")
export RIFTFORGE_SCHEMA=$SCHEMA

PIDS=()
# stop this script's servers and wait until they are gone, so their ports are free for whatever runs next
cleanup() {
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && wait "$p" 2>/dev/null || true; done
}
trap cleanup EXIT
T0=$(date +%s)
for ((k = 0; k < PROCS; k++)); do
  P=$((PORT + k))
  # a port may still be closing (a run that just ended): give it a few seconds before giving up
  for ((t = 0; t < 20; t++)); do (exec 3<>"/dev/tcp/127.0.0.1/$P") 2>/dev/null || break; sleep 1; done
  if (exec 3<>"/dev/tcp/127.0.0.1/$P") 2>/dev/null; then echo "port $P is in use: pick another --port"; exit 1; fi
  CUDA_VISIBLE_DEVICES="" OMP_NUM_THREADS=1 MKL_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 PYTHONPATH="$ROOT/python" \
    nice -n 19 "$PY" -m riftzero.infer_server --run "$B" --port "$P" --host 127.0.0.1 --backend torch > "$OUT/logs/server-$P.log" 2>&1 &
  PIDS+=($!)
done
for ((k = 0; k < PROCS; k++)); do
  P=$((PORT + k))
  for ((t = 0; t < 180; t++)); do grep -q "serving schema" "$OUT/logs/server-$P.log" 2>/dev/null && break; sleep 1; done
  grep -q "serving schema" "$OUT/logs/server-$P.log" || { echo "the inference server on port $P did not start: $OUT/logs/server-$P.log"; tail -n 5 "$OUT/logs/server-$P.log"; exit 1; }
done
T1=$(date +%s)
FILES=()
for i in "${!CKPTS[@]}"; do
  JOBS=()
  for ((k = 0; k < PROCS; k++)); do
    F="$OUT/${LABELS[$i]}-$k.json"; FILES+=("$F")
    nice -n 19 node --import tsx tools/position-suite.ts score --run "$B" --port $((PORT + k)) --slot "$i" --label "${LABELS[$i]}" \
      --shard "$k/$PROCS" --out "$F" "${PASS[@]}" 2>> "$OUT/logs/score-${LABELS[$i]}-$k.log" &
    JOBS+=($!)
  done
  for j in "${JOBS[@]}"; do wait "$j" || { echo "a scorer failed: see $OUT/logs/"; exit 1; }; done
done
T2=$(date +%s)
node --import tsx tools/position-suite.ts report "${FILES[@]}" --fails --md "$OUT/report.md"
echo
echo "servers up in $((T1 - T0))s, scoring $((T2 - T1))s with $PROCS processes; results in $OUT"
