#!/usr/bin/env bash
# End-to-end check of inference.route: length on CPU, with real self-play requests (job N5).
#   tools/infer-route-e2e.sh [--run runs/epyc-3] [--ckpt step_N.pt] [--port 48225] [--servers 3] [--games 16] [--warmup 45] [--seconds 240] [--out DIR] [--fp32]
# --fp32: the servers compute in fp32 (slower: with more games per worker the servers become the limit and batches grow);
# default: bf16 autocast on CPU (inference.cpuAutocast).
# N CPU inference servers (one thread each, the given checkpoint) and N self-play workers play twice for --seconds:
# first each worker on its own server (today), then every worker routing by length. It prints, per arm, the servers'
# requests, forward passes, real and padded entity rows per request, and where the routed requests went.
# Never touches a GPU (CUDA_VISIBLE_DEVICES is empty for every process); everything runs at nice 19; the run directory
# is only read (a bundle is copied to --out).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd); cd "$ROOT"
# bash reads a script while it runs it: the whole run is one function, so editing this file during a run (it happened,
# and cost a run its summary) cannot change that run
main() {
RUN=$HOME/riftforge/runs/epyc-3; CKPT=; PORT=48225; N=3; GAMES=16; SECS=240; OUT=; AUTOCAST=1; WARM=45
while [ $# -gt 0 ]; do case "$1" in
  --run) RUN=$2; shift 2;; --ckpt) CKPT=$2; shift 2;; --port) PORT=$2; shift 2;; --servers) N=$2; shift 2;;
  --games) GAMES=$2; shift 2;; --seconds) SECS=$2; shift 2;; --out) OUT=$2; shift 2;; --fp32) AUTOCAST=0; shift;; --warmup) WARM=$2; shift 2;; *) echo "unknown argument $1"; exit 2;; esac; done
CKPT=${CKPT:-$(ls "$HOME/ckpt-archive/$(basename "$RUN")"/step_*.pt | sort -t_ -k2 -n | tail -1)}
OUT=${OUT:-$HOME/riftforge-evidence/$(date +%F)/n5-inference/route-e2e-$(date +%H%M%S)}
PY=.venv/bin/python; B=$OUT/bundle
mkdir -p "$B/ckpt" "$B/servers" "$B/workers" "$OUT/logs"
for f in config.json schema.json card_static.f32 card_index.json resolved.json; do cp "$RUN/$f" "$B/$f"; done
ln -sf "$(realpath "$CKPT")" "$B/ckpt/latest.pt"
export CUDA_VISIBLE_DEVICES="" OMP_NUM_THREADS=1 MKL_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 PYTHONPATH="$ROOT/python"
resolved() {   # $1 = "" or "length"
  "$PY" - "$B" "$PORT" "$N" "$GAMES" "$1" "$AUTOCAST" <<'EOF'
import json, sys
b, port, n, games, route, autocast = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]), sys.argv[5], sys.argv[6] == "1"
c = json.load(open(f"{b}/config.json"))
c["inference"].update({"basePort": port, "gpus": [], "serversPerGpu": 1, "reloadEverySec": 86400, "memoryFraction": 0, "allowCpu": True,
                       "cpuAutocast": autocast, "loadBest": False,
                       # as the launcher's config.json has it when the YAML sets inference.route: the servers then count the
                       # lengths they see (stats `lenHist`); a worker that does not route ignores the counts
                       "route": "length"})
json.dump(c, open(f"{b}/config.json", "w"), indent=1)
r = json.load(open(f"{b}/resolved.json"))
r["runDir"] = b
r["workers"].update({"count": n, "concurrentGames": games, "statsEverySec": 5})
# routeHoldSec 0: route from the first request (a run holds each worker on its own server for its first 10 minutes)
r["servers"] = {"host": "127.0.0.1", "ports": [port + i for i in range(n)], **({"route": "length", "routeHoldSec": 0} if route else {})}
r["opponents"] = {"weights": {"self": 1.0, "best": 0.0, "bot": 0.0, "searchai": 0.0}, "searchAiOptions": {}}
json.dump(r, open(f"{b}/resolved.json", "w"), indent=1)
EOF
}
resolved ""
export RIFTFORGE_SCHEMA=$("$PY" -c "import json,sys; print(json.load(open(sys.argv[1])).get('encoder',{}).get('schema',1))" "$B/resolved.json")
PIDS=(); WPIDS=()
cleanup() { for p in "${WPIDS[@]:-}" "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done; wait 2>/dev/null || true; }
trap cleanup EXIT
for ((k = 0; k < N; k++)); do
  nice -n 19 "$PY" -m riftzero.infer_server --run "$B" --port $((PORT + k)) --host 127.0.0.1 --backend torch --stats-every 2 > "$OUT/logs/server-$((PORT + k)).log" 2>&1 &
  PIDS+=($!)
done
for ((k = 0; k < N; k++)); do
  for ((t = 0; t < 180; t++)); do grep -q "serving schema" "$OUT/logs/server-$((PORT + k)).log" 2>/dev/null && break; sleep 1; done
  grep -q "serving schema" "$OUT/logs/server-$((PORT + k)).log" || { echo "server $((PORT + k)) did not start"; tail -5 "$OUT/logs/server-$((PORT + k)).log"; exit 1; }
done
snap() { "$PY" - "$B" "$PORT" "$N" <<'EOF'
import json, sys
b, port, n = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
print(json.dumps([json.load(open(f"{b}/servers/s{port + i}.json")) for i in range(n)]))
EOF
}
for ARM in worker length; do
  resolved "$([ $ARM = length ] && echo length || true)"
  rm -f "$B"/workers/w*.json
  WPIDS=()
  for ((k = 0; k < N; k++)); do
    nice -n 19 node --import tsx src/ai/selfplay/worker.ts --run "$B" --id "$k" --port $((PORT + k)) > "$OUT/logs/worker-$ARM-$k.log" 2>&1 &
    WPIDS+=($!)
  done
  sleep "$WARM"; snap > "$OUT/$ARM-0.json"     # warm-up: games started, the routed workers have their bands. Every game
                                               # starts at once, so the mix of lengths is not a run's until games have ended
  sleep "$SECS"; snap > "$OUT/$ARM-1.json"
  cat "$B"/workers/w00*.json > "$OUT/$ARM-workers.jsonl" 2>/dev/null || true
  for p in "${WPIDS[@]}"; do kill "$p" 2>/dev/null || true; done
  for p in "${WPIDS[@]}"; do wait "$p" 2>/dev/null || true; done
  sleep 5
done
"$PY" - "$OUT" "$SECS" "$WARM" <<'EOF' | tee "$OUT/result.txt"
import json, sys
out, secs, warm = sys.argv[1], float(sys.argv[2]), sys.argv[3]
print(f"inference.route end to end on CPU ({secs:.0f} s an arm after {warm} s of warm-up); per server and in all")
res = {}
for arm in ("worker", "length"):
    a, b = (json.load(open(f"{out}/{arm}-{i}.json")) for i in (0, 1))
    tot = {k: 0 for k in ("requests", "batches", "forwards", "rows", "paddedRows")}
    per = []
    for x, y in zip(a, b):
        d = {k: y.get(k, 0) - x.get(k, 0) for k in tot}
        for k in tot:
            tot[k] += d[k]
        per.append(d)
    res[arm] = tot
    f = lambda d: (f"{d['requests']:7d} requests, {d['requests'] / max(1, d['forwards']):5.1f} a forward pass, real rows {d['rows'] / max(1, d['requests']):5.1f}, "
                   f"padded rows {d['paddedRows'] / max(1, d['requests']):5.1f} (+{(d['paddedRows'] / max(1, d['rows']) - 1) * 100:4.1f}%)")
    print(f"route: {arm}")
    for i, d in enumerate(per):
        print(f"   server {i}: {f(d)}")
    print(f"   all:      {f(tot)}   {tot['requests'] / secs:6.1f} requests/s")
    try:
        for line in open(f"{out}/{arm}-workers.jsonl").read().replace("}{", "}\n{").splitlines():
            w = json.loads(line)
            print(f"   worker {w['id']}: games {w['games']}, errors {w['errors']}, evals {w['evals']}" + (f", sent {w['routeSent']}, bands {w['routeBands']}{' (the servers counts)' if w.get('routeShared') else ' (its own counts)'}" if "routeSent" in w else ""))
    except OSError:
        pass
w, l = res["worker"], res["length"]
print(f"padded rows per request: {w['paddedRows'] / w['requests']:.1f} -> {l['paddedRows'] / l['requests']:.1f} "
      f"(x{(w['paddedRows'] / w['requests']) / (l['paddedRows'] / l['requests']):.3f} fewer);  requests/s x{l['requests'] / w['requests']:.3f}")
EOF
}
main "$@"
