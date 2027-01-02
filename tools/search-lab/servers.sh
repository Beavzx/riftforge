#!/usr/bin/env bash
# SEARCH LAB (job J11, docs/ai/search-targets-2026-12.md): private CPU inference servers for the lab's tools.
#
#   tools/search-lab/servers.sh start <dir> <checkpoint.pt> <first port> <servers> [threads per server] [run dir]
#   tools/search-lab/servers.sh stop <dir>
#
# <dir>/bundle gets a private copy of the run's config.json, schema.json, card_static.f32, card_index.json and
# resolved.json (the run directory is only read; default ~/riftforge/runs/epyc-3) and a link to the checkpoint in
# slot 0. The servers run with the GPU hidden (CUDA_VISIBLE_DEVICES=""), at nice 19, and `stop` ends only the pids
# written to <dir>/server.pids. A second checkpoint for slot 1: CKPT_B=<file>.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
CMD=${1:?start|stop}; DIR=${2:?dir}
PY=$ROOT/.venv/bin/python
if [ "$CMD" = stop ]; then
  [ -f "$DIR/server.pids" ] || exit 0
  while read -r p; do kill "$p" 2>/dev/null || true; done < "$DIR/server.pids"
  # wait until they are gone: the next step may start servers on the same ports at once (on 2026-12-23 it did not
  # wait, every second step of a pipeline found its port in use and was skipped)
  for ((t = 0; t < 60; t++)); do
    alive=0; while read -r p; do kill -0 "$p" 2>/dev/null && alive=1; done < "$DIR/server.pids"
    [ "$alive" = 0 ] && break; sleep 0.5
  done
  rm -f "$DIR/server.pids"; exit 0
fi
CKPT=${3:?checkpoint}; PORT=${4:?first port}; N=${5:?servers}; THREADS=${6:-1}; RUN=${7:-$HOME/riftforge/runs/epyc-3}
[ "$PORT" -ge 48180 ] && [ $((PORT + N - 1)) -le 48199 ] || { echo "ports 48180-48199 only"; exit 2; }
# every port must be free before anything in <dir> is touched: a start that fails here must not empty the pid list of
# servers an earlier start left running in the same <dir> (on 2026-12-24 that leaked five servers)
for ((k = 0; k < N; k++)); do
  P=$((PORT + k))
  for ((t = 0; t < 30; t++)); do (exec 3<>"/dev/tcp/127.0.0.1/$P") 2>/dev/null || break; sleep 1; done
  if (exec 3<>"/dev/tcp/127.0.0.1/$P") 2>/dev/null; then echo "port $P is in use"; exit 1; fi
done
[ ! -s "$DIR/server.pids" ] || { echo "$DIR/server.pids lists running servers: stop them first"; exit 1; }
B=$DIR/bundle
mkdir -p "$B/ckpt" "$DIR/logs"
for f in config.json schema.json card_static.f32 card_index.json resolved.json; do cp "$RUN/$f" "$B/$f"; done
ln -sf "$(realpath "$CKPT")" "$B/ckpt/latest.pt"
[ -z "${CKPT_B:-}" ] || ln -sf "$(realpath "$CKPT_B")" "$B/ckpt/best.pt"
"$PY" - "$B" "$PORT" "$N" <<'PYEOF'
import json, sys
b, port, n = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
c = json.load(open(f"{b}/config.json"))
c["inference"].update({"basePort": port, "gpus": [], "serversPerGpu": 1, "maxBatch": 64, "batchTimeoutMs": 0.0, "reloadEverySec": 86400,
                       "memoryFraction": 0, "allowCpu": True, "loadBest": True})
json.dump(c, open(f"{b}/config.json", "w"), indent=1)
r = json.load(open(f"{b}/resolved.json"))
r["runDir"] = b
r["servers"] = {"host": "127.0.0.1", "ports": [port + i for i in range(n)]}
json.dump(r, open(f"{b}/resolved.json", "w"), indent=1)
PYEOF
: > "$DIR/server.pids"
for ((k = 0; k < N; k++)); do
  P=$((PORT + k))
  CUDA_VISIBLE_DEVICES="" OMP_NUM_THREADS=$THREADS MKL_NUM_THREADS=$THREADS OPENBLAS_NUM_THREADS=$THREADS PYTHONPATH="$ROOT/python" \
    setsid nice -n 19 "$PY" -m riftzero.infer_server --run "$B" --port "$P" --host 127.0.0.1 --backend torch > "$DIR/logs/server-$P.log" 2>&1 &
  echo $! >> "$DIR/server.pids"
done
for ((k = 0; k < N; k++)); do
  P=$((PORT + k))
  for ((t = 0; t < 180; t++)); do grep -q "serving schema" "$DIR/logs/server-$P.log" 2>/dev/null && break; sleep 1; done
  grep -q "serving schema" "$DIR/logs/server-$P.log" || { echo "server on port $P did not start: $DIR/logs/server-$P.log"; tail -n 5 "$DIR/logs/server-$P.log"; exit 1; }
done
echo "servers up: ports $PORT..$((PORT + N - 1)), $THREADS thread(s) each, bundle $B"
