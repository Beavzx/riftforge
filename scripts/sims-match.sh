#!/usr/bin/env bash
# How strong is the net at play-time search budgets? (Fable review 2026-11-29, finding 3.) The net at each budget plays
# SearchAI on the same fixed, seat-swapped deals, so the budgets compare deal by deal. Results after each budget, so a
# partial run is still useful.
#
#   scripts/sims-match.sh <bundle-dir> [sims list] [games] [procs]
#   scripts/sims-match.sh runs/sims-match-9751 "96 200 400 800" 100      # defaults
#   OVERNIGHT=1 scripts/sims-match.sh ...      # run in tmux session `sims` and return
#
# <bundle-dir> is a run directory with resolved.json, config.json, schema.json, card_index.json, card_static.f32 and
# ckpt/{latest,best}.pt (made on the EPYC by tools/make-sims-bundle.sh). Writes <bundle>/sims-<N>.json per budget
# and <bundle>/summary.txt.
set -euo pipefail
cd "$(dirname "$0")/.."
B=${1:?bundle dir}; SIMS=${2:-96 200 400 800}; GAMES=${3:-100}; PROCS=${4:-$(( $(nproc) - 2 ))}
PORT=${PORT:-47100}
PY=.venv/bin/python; [ -x "$PY" ] || PY=python3
export PYTHONPATH="$(pwd)/python${PYTHONPATH:+:$PYTHONPATH}"

if [ -n "${OVERNIGHT:-}" ]; then
  tmux has-session -t sims 2>/dev/null && { echo "tmux session 'sims' already exists"; exit 1; }
  tmux new -d -s sims "scripts/sims-match.sh '$B' '$SIMS' '$GAMES' '$PROCS'; echo; echo 'finished; summary in $B/summary.txt'; exec bash"
  echo "started in tmux session 'sims' (attach: tmux attach -t sims)"; exit 0
fi

for f in resolved.json config.json schema.json card_static.f32 ckpt/latest.pt; do [ -e "$B/$f" ] || { echo "missing $B/$f"; exit 1; }; done
if [ -z "${FORCE:-}" ] && pgrep -af 'riftzero.(train|launch)|selfplay/worker' | grep -v pgrep >/dev/null; then echo "a training run is active on this machine; stop it first"; exit 1; fi
"$PY" -c 'import torch, sys; sys.exit(0 if torch.cuda.is_available() else 1)' || { echo "CUDA not available to torch (scripts/setup.sh)"; exit 1; }
# this machine's paths and server address; the deals stay fixed (eval.dealSeed)
B=$(cd "$B" && pwd)
"$PY" - "$B" "$PORT" "$(pwd)" <<'EOF'
import json, sys
p = f"{sys.argv[1]}/resolved.json"; d = json.load(open(p))
old = d["repoRoot"]
def fix(x):
    if isinstance(x, str): return sys.argv[3] + x[len(old):] if x.startswith(old) else x
    if isinstance(x, list): return [fix(v) for v in x]
    if isinstance(x, dict): return {k: fix(v) for k, v in x.items()}
    return x
d = fix(d); d["repoRoot"] = sys.argv[3]; d["runDir"] = sys.argv[1]
d["servers"] = {"host": "127.0.0.1", "ports": [int(sys.argv[2])]}
d["eval"].setdefault("dealSeed", 1)
json.dump(d, open(p, "w"), indent=1)
EOF
STEP=$(cat "$B/ckpt/step.txt" 2>/dev/null || echo 0)
mkdir -p "$B/logs"
"$PY" -m riftzero.infer_server --run "$B" --port "$PORT" --gpu 0 --backend torch > "$B/logs/server.log" 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null || true' EXIT
for _ in $(seq 1 120); do (exec 3<>/dev/tcp/127.0.0.1/$PORT) 2>/dev/null && break; kill -0 $SERVER || { echo "server died:"; tail -5 "$B/logs/server.log"; exit 1; }; sleep 1; done
echo "server up on $PORT; step $STEP; budgets: $SIMS; $GAMES games each vs SearchAI; $PROCS processes"

summary() {
  "$PY" - "$B" <<'EOF' | tee "$B/summary.txt"
import glob, json, math, os, sys
b = sys.argv[1]; rows = []
for f in glob.glob(os.path.join(b, "sims-*.json")):
    n = int(os.path.basename(f)[5:-5]); r = json.load(open(f))["results"][0]; rows.append((n, r))
rows.sort()
step = open(os.path.join(b, "ckpt", "step.txt")).read().strip() if os.path.exists(os.path.join(b, "ckpt", "step.txt")) else "?"
print(f"net step {step} at each search budget vs SearchAI, same seat-swapped deals (eval.dealSeed)")
base = {g["k"]: g["result"] for g in rows[0][1].get("perGame", [])} if rows else {}
for n, r in rows:
    w, l, d = r["wins"], r["losses"], r["draws"]; m = w + l + d; p = (w + 0.5 * d) / max(1, m)
    z = 1.96; c = (p + z * z / (2 * m)) / (1 + z * z / m); h = z * math.sqrt(p * (1 - p) / m + z * z / (4 * m * m)) / (1 + z * z / m)
    elo = 400 * math.log10(p / (1 - p)) if 0 < p < 1 else float("nan")
    pg = {g["k"]: g["result"] for g in r.get("perGame", [])}
    flips = (sum(1 for k, v in pg.items() if v == "W" and base.get(k) == "L"), sum(1 for k, v in pg.items() if v == "L" and base.get(k) == "W"))
    print(f"  {n:5d} sims: {w}-{l}-{d}  {100 * p:5.1f}% (95% {100 * (c - h):.0f}-{100 * (c + h):.0f}%)  {elo:+.0f} Elo"
          f"  avg turns {r['avgTurns']:.1f}  {r['sec'] / 60:.0f} min"
          + (f"  vs {rows[0][0]} sims, same deals: +{flips[0]} / -{flips[1]}" if n != rows[0][0] else ""))
EOF
}
for S in $SIMS; do
  [ -f "$B/sims-$S.json" ] && { echo "sims $S: done already"; continue; }
  echo "[$(date +%H:%M)] sims $S ..."
  nice -n 5 node --import tsx tools/train-eval.ts --run "$B" --step "$STEP" --opponents searchai --games "$GAMES" --mine-sims "$S" \
    --slot best --port "$PORT" --procs "$PROCS" --scratch "$B/logs" --out "$B/sims-$S.json" > "$B/logs/sims-$S.log" 2>&1 \
    || { echo "sims $S failed: $B/logs/sims-$S.log"; tail -5 "$B/logs/sims-$S.log"; continue; }
  summary
done
echo "[$(date +%H:%M)] all budgets done"
