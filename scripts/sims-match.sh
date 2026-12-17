#!/usr/bin/env bash
# How strong is the net at play-time search budgets? (Fable review 2026-11-29, finding 3.) The net at each budget plays
# SearchAI on the same fixed, seat-swapped deals, so the budgets compare deal by deal. Results after each budget, so a
# partial run is still useful.
#
#   scripts/sims-match.sh <bundle-dir> [sims list] [games] [procs]
#   scripts/sims-match.sh runs/sims-match-9751 "96 200 400 800" 100      # defaults
#   OVERNIGHT=1 scripts/sims-match.sh ...      # run in tmux session `sims` and return
#   scripts/sims-match.sh runs/sims-match-9751 "32 32m8 96m8"            # NmM: N sims with maxConsidered M (default 16)
#   scripts/sims-match.sh runs/sims-match-9751 "96 96c 800 800c"         # a trailing c: the net searches with
#                                                                         # search.edgeKeys card (src/ai/selfplay/edge-keys.ts);
#                                                                         # k: card keys without prior-fill (edgePriorFill false)
#                                                                         # o: search.obsKeys (src/ai/selfplay/obs-keys.ts)
#                                                                         # w: search.knownCards (worlds keep the cards the net knows)
#   scripts/sims-match.sh runs/sims-match-9751 "96 96h50 96h100"         # hNN: the net searches with search.hidDeal NN/100
#                                                                         # (weighted deal from the hidden-card head; needs a
#                                                                         # checkpoint with a trained head; src/ai/selfplay/hid-deal.ts)
#
# <bundle-dir> is a run directory with resolved.json, config.json, schema.json, card_index.json, card_static.f32 and
# ckpt/{latest,best}.pt (made on the EPYC by tools/make-sims-bundle.sh). Writes <bundle>/sims-<N>.json (or
# sims-<N>m<M>.json, sims-<N>c.json, sims-<N>k.json, sims-<N>o.json, sims-<N>h<NN>.json) per budget and <bundle>/summary.txt. A plain N row is compared deal by deal with
# the 96-sim row (or the first plain row); an NmM row with the plain N row when there is one; a ...c or ...k row with
# the same budget without the suffix; an ...hNN row with the same row without hNN.
set -euo pipefail
cd "$(dirname "$0")/.."
B=${1:?bundle dir}; SIMS=${2:-96 200 400 800}; GAMES=${3:-100}; PROCS=${4:-$(( $(nproc) - 2 ))}
PORT=${PORT:-47100}
PY=.venv/bin/python; [ -x "$PY" ] || PY=python3
export PYTHONPATH="$(pwd)/python${PYTHONPATH:+:$PYTHONPATH}"

if [ -n "${OVERNIGHT:-}" ]; then
  tmux has-session -t sims 2>/dev/null && { echo "tmux session 'sims' already exists"; exit 1; }
  tmux new -d -s sims "OVERNIGHT= scripts/sims-match.sh '$B' '$SIMS' '$GAMES' '$PROCS'; echo; echo 'finished; summary in $B/summary.txt'; exec bash"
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
import glob, json, math, os, re, sys
b = sys.argv[1]; rows = []
for f in glob.glob(os.path.join(b, "sims-*.json")):
    mt = re.fullmatch(r"sims-(\d+)(?:m(\d+))?([ckow])?(?:h(\d+))?\.json", os.path.basename(f))
    if not mt: continue
    n, m, c, hd = int(mt[1]), int(mt[2]) if mt[2] else None, {"c": 1, "k": 2, "o": 3, "w": 4}.get(mt[3], 0), int(mt[4]) if mt[4] else 0
    rows.append(((n, m or 0, c, hd), (f"{n}m{m}" if m else str(n)) + ("", "c", "k", "o", "w")[c] + (f"h{hd}" if hd else ""), json.load(open(f))["results"][0]))
rows.sort(key=lambda x: x[0])
pg_of = lambda r: {g["k"]: g["result"] for g in r.get("perGame", [])}
plain = {key[0]: (label, r) for key, label, r in rows if key[1] == 0 and key[2] == 0 and key[3] == 0}
by_key = {key: (label, r) for key, label, r in rows}
ref0 = plain.get(96) or (next(iter(plain.values())) if plain else None)
step = open(os.path.join(b, "ckpt", "step.txt")).read().strip() if os.path.exists(os.path.join(b, "ckpt", "step.txt")) else "?"
print(f"net step {step} at each search budget vs SearchAI, same seat-swapped deals (eval.dealSeed)")
for (n, mc, cc, hd), label, r in rows:
    w, l, d = r["wins"], r["losses"], r["draws"]; m = w + l + d; p = (w + 0.5 * d) / max(1, m)
    z = 1.96; c = (p + z * z / (2 * m)) / (1 + z * z / m); h = z * math.sqrt(p * (1 - p) / m + z * z / (4 * m * m)) / (1 + z * z / m)
    elo = 400 * math.log10(p / (1 - p)) if 0 < p < 1 else float("nan")
    ref = by_key.get((n, mc, cc, 0)) if hd else by_key.get((n, mc, 0, 0)) if cc else plain.get(n) if mc else ref0
    pg = pg_of(r); base = pg_of(ref[1]) if ref else {}
    flips = (sum(1 for k, v in pg.items() if v == "W" and base.get(k) == "L"), sum(1 for k, v in pg.items() if v == "L" and base.get(k) == "W"))
    tag = f"{n} sims" + (f" m{mc}" if mc else "") + ("", " card", " card-nofill", " obs", " known")[cc] + (f" hid{hd / 100:g}" if hd else "")
    hs = r.get("hidSearches")
    print(f"  {tag:>16}: {w}-{l}-{d}  {100 * p:5.1f}% (95% {100 * (c - h):.0f}-{100 * (c + h):.0f}%)  {elo:+.0f} Elo"
          f"  avg turns {r['avgTurns']:.1f}  {r['sec'] / 60:.0f} min"
          + (f"  vs {ref[0]} sims, same deals: +{flips[0]} / -{flips[1]}" if ref and ref[0] != label else "")
          + (f"  [hidDeal: {hs[1]} of {hs[0]} searches weighted]" if hs else ""))
EOF
}
for S in $SIMS; do
  [[ $S =~ ^([0-9]+)(m([0-9]+))?([ckow])?(h([0-9]+))?$ ]] || { echo "bad budget '$S' (want N or NmM, optionally + c, k, o or w, then optionally hNN)"; exit 1; }
  N=${BASH_REMATCH[1]}; M=${BASH_REMATCH[3]}; C=${BASH_REMATCH[4]}; H=${BASH_REMATCH[6]}
  [ -n "$H" ] && [ "$H" -gt 100 ] && { echo "bad budget '$S': hNN takes 0-100 (search.hidDeal NN/100)"; exit 1; }
  [ -f "$B/sims-$S.json" ] && { echo "sims $S: done already"; continue; }
  echo "[$(date +%H:%M)] sims $S ..."
  nice -n 5 node --import tsx tools/train-eval.ts --run "$B" --step "$STEP" --opponents searchai --games "$GAMES" --mine-sims "$N" \
    ${M:+--mine-considered "$M"} $([ "$C" = c ] || [ "$C" = k ] && echo "--mine-edge-keys card --mine-edge-prior-fill $([ "$C" = k ] && echo 0 || echo 1)") \
    $([ "$C" = o ] && echo "--mine-obs-keys 1") \
    $([ "$C" = w ] && echo "--mine-known-cards 1") \
    $([ -n "$H" ] && echo "--mine-hid-deal $(awk "BEGIN{print $H/100}")") \
    --slot best --port "$PORT" --procs "$PROCS" --scratch "$B/logs" --out "$B/sims-$S.json" > "$B/logs/sims-$S.log" 2>&1 \
    || { echo "sims $S failed: $B/logs/sims-$S.log"; tail -5 "$B/logs/sims-$S.log"; continue; }
  summary
done
echo "[$(date +%H:%M)] all budgets done"
