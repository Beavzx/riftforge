#!/usr/bin/env bash
# Paired games between two A/B arms (docs/ai/epyc-3-spec.md §5.4, rule A: "96-sim match vs baseline >= 45%").
# Same fixed, seat-swapped deals for both matches, through tools/train-eval.ts:
#   raw   both nets play their policy's top move (0 simulations): minutes; the sensitive one for policy gains
#   96    both search 96 simulations per decision (evalSearch): ~1-1.5 h for 200 games
#
#   scripts/ab-match.sh <bundle-dir> <armA> [armB=baseline] [games=200] [procs=nproc-2]
#   KINDS="raw" scripts/ab-match.sh ...         # only the raw-policy match
# Writes <bundle>/ab/matches/<A>-vs-<B>-{raw,96}.json (armA's results; `python -m riftzero.score summary` reads them).
# Arms with a v2 static table (stage E) cannot play: the server loads the bundle's v1 card table.
set -euo pipefail
cd "$(dirname "$0")/.."
B=${1:?bundle dir}; A=${2:?arm A}; R=${3:-baseline}; GAMES=${4:-200}; PROCS=${5:-$(( $(nproc) - 2 ))}
KINDS=${KINDS:-raw 96}; PORT=${PORT:-47110}
PY=.venv/bin/python; [ -x "$PY" ] || PY=python3
export PYTHONPATH="$(pwd)/python${PYTHONPATH:+:$PYTHONPATH}"
B=$(cd "$B" && pwd); AB="$B/ab"
for f in "$AB/ckpt/$A.pt" "$AB/ckpt/$R.pt" "$B/resolved.json" "$B/schema.json" "$B/card_static.f32"; do [ -e "$f" ] || { echo "missing $f"; exit 1; }; done
if [ -z "${FORCE:-}" ] && pgrep -af 'riftzero.(train|launch|abtrain)|selfplay/worker' | grep -v pgrep >/dev/null; then
  echo "a training run or an A/B arm is running on this machine; wait for it (FORCE=1 to override)"; exit 1; fi
"$PY" -c 'import torch, sys; sys.exit(0 if torch.cuda.is_available() else 1)' || { echo "CUDA not available to torch"; exit 1; }
M="$AB/match/$A-vs-$R"; mkdir -p "$M/ckpt" "$M/logs" "$AB/matches"
for f in config.json schema.json card_index.json card_static.f32; do [ -e "$B/$f" ] && cp "$B/$f" "$M/"; done
# mine = the eval slot (eval.pt = arm A), opponent `best` = slot 1 (best.pt = arm B)
cp "$AB/ckpt/$A.pt" "$M/ckpt/eval.pt"; cp "$AB/ckpt/$A.pt" "$M/ckpt/latest.pt"; cp "$AB/ckpt/$R.pt" "$M/ckpt/best.pt"
STEP=$("$PY" -c 'import json,sys; print(json.load(open(sys.argv[1])).get("live_step", 0))' "$B/manifest.json" 2>/dev/null || echo 0)
echo "$STEP" > "$M/ckpt/step.txt"; echo "$STEP" > "$M/ckpt/eval_step.txt"
resolved() {   # this machine's paths, one server, fixed deals; $1 = simulations per decision for both sides
  "$PY" - "$B/resolved.json" "$M/resolved.json" "$M" "$PORT" "$(pwd)" "$1" <<'EOF'
import json, sys
src, dst, run, port, repo, sims = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), sys.argv[5], int(sys.argv[6])
d = json.load(open(src)); old = d["repoRoot"]
def fix(x):
    if isinstance(x, str): return repo + x[len(old):] if x.startswith(old) else x
    if isinstance(x, list): return [fix(v) for v in x]
    if isinstance(x, dict): return {k: fix(v) for k, v in x.items()}
    return x
d = fix(d); d["repoRoot"] = repo; d["runDir"] = run; d["runName"] = run.rsplit("/", 1)[-1]
d["servers"] = {"host": "127.0.0.1", "ports": [port]}
d["eval"]["dealSeed"] = d["eval"].get("dealSeed") or 1
d["evalSearch"] = {**d["evalSearch"], "fullSims": sims, "fastSims": sims, "fullProb": 1.0}
json.dump(d, open(dst, "w"), indent=1)
EOF
}
resolved 96
"$PY" -m riftzero.infer_server --run "$M" --port "$PORT" --gpu 0 --backend torch > "$M/logs/server.log" 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null || true' EXIT
for _ in $(seq 1 120); do (exec 3<>/dev/tcp/127.0.0.1/$PORT) 2>/dev/null && break; kill -0 $SERVER || { echo "server died:"; tail -5 "$M/logs/server.log"; exit 1; }; sleep 1; done
for K in $KINDS; do
  OUTF="$AB/matches/$A-vs-$R-$K.json"
  [ -f "$OUTF" ] && { echo "$K: done already ($OUTF)"; continue; }
  if [ "$K" = raw ]; then resolved 0; else resolved "$K"; fi
  echo "[$(date +%H:%M)] $A vs $R, $K: $GAMES games ..."
  nice -n 5 node --import tsx tools/train-eval.ts --run "$M" --step "$STEP" --opponents best --games "$GAMES" \
    --port "$PORT" --procs "$PROCS" --scratch "$M/logs" --out "$OUTF" > "$M/logs/$K.log" 2>&1 \
    || { echo "$K failed: $M/logs/$K.log"; tail -5 "$M/logs/$K.log"; continue; }
  "$PY" - "$OUTF" <<'EOF'
import json, math, sys
r = json.load(open(sys.argv[1]))["results"][0]; m = r["wins"] + r["losses"] + r["draws"]; p = (r["wins"] + 0.5 * r["draws"]) / max(1, m)
h = 1.96 * math.sqrt(p * (1 - p) / max(1, m))
print(f"  {r['wins']}-{r['losses']}-{r['draws']}: {100 * p:.1f}% (95% {100 * (p - h):.0f}-{100 * (p + h):.0f}%), {r['sec'] / 60:.0f} min")
EOF
done
"$PY" -m riftzero.score summary --ab-dir "$AB" > /dev/null 2>&1 || true
echo "matches in $AB/matches; summary: $AB/summary.md"
