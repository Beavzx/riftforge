#!/usr/bin/env bash
# NEURAL-BOT: put a trained checkpoint into the website ("Hard — trained net"): export it to ONNX, check it against
# PyTorch on positions encoded by this checkout's encoder, and copy it to assets/ai/ (riftnet.onnx + riftnet.json with
# the step, schema hash and the run's deck pool). Then rebuild the site: npm run bundle.
#
#   scripts/export-web.sh [--run runs/epyc-2] [--which step_12000 | best-searchai | latest] [--positions 200]
#
# --which best-searchai picks the checkpoint with the best SearchAI score in <run>/eval/step-*.json (gating may be off,
# so best.pt need not be the strongest); its .pt must still exist in <run>/ckpt. The checkpoint and the run files the
# exporter reads are copied to a temp dir first, so training's checkpoint pruning can't remove them mid-export. Read-only
# on the run directory. Runs on the CPU (CUDA_VISIBLE_DEVICES= ): the GPU is left to training.
set -euo pipefail
export OMP_NUM_THREADS=${OMP_NUM_THREADS:-4}   # torch on the CPU: stay modest beside a training run
cd "$(dirname "$0")/.."
REPO=$(pwd)
RUN=runs/epyc-2; WHICH=best-searchai; N=200
while [ $# -gt 0 ]; do
  case "$1" in
    --run) RUN=$2; shift 2;; --which) WHICH=$2; shift 2;; --positions) N=$2; shift 2;;
    *) echo "unknown option $1" >&2; exit 2;;
  esac
done
PY=.venv/bin/python; [ -x "$PY" ] || PY=$(git rev-parse --path-format=absolute --git-common-dir)/../.venv/bin/python; [ -x "$PY" ] || PY=python3
[ -d "$RUN" ] || { echo "no run directory $RUN" >&2; exit 1; }
RUN=$(cd "$RUN" && pwd)
if [ "$WHICH" = best-searchai ]; then
  WHICH=$("$PY" - "$RUN" <<'PY'
import json, sys, pathlib
run = pathlib.Path(sys.argv[1]); best = None
for f in run.glob("eval/step-*.json"):
    j = json.loads(f.read_text())
    for r in j.get("results", []):
        if r.get("opponent") == "searchai" and (run / "ckpt" / f"step_{j['step']}.pt").exists():
            k = (r["score"], r["games"], j["step"])
            if best is None or k > best[0]: best = (k, j["step"])
if not best: sys.exit("no SearchAI eval with a checkpoint still on disk")
print(f"step_{best[1]}")
PY
)
  echo "[export-web] best SearchAI eval with a checkpoint on disk: $WHICH"
elif [ "$WHICH" = latest ]; then
  WHICH=$(ls "$RUN"/ckpt/step_*.pt | sed 's/.*step_\([0-9]*\)\.pt/\1/' | sort -n | tail -1); WHICH=step_$WHICH
fi
WHICH=${WHICH%.pt}
TMP=$(mktemp -d "${TMPDIR:-/tmp}/export-web.XXXXXX"); trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/run/ckpt"
cp "$RUN"/{config.json,schema.json,card_static.f32,card_index.json,resolved.json} "$TMP/run/"
cp "$RUN/ckpt/$WHICH.pt" "$TMP/run/ckpt/"
echo "[export-web] exporting $RUN/ckpt/$WHICH.pt (copied to $TMP)"
CUDA_VISIBLE_DEVICES= PYTHONPATH="$REPO/python" nice -n 19 "$PY" -m riftzero.export --run "$TMP/run" --which "$WHICH" --out "$TMP/riftnet.onnx" 2>&1 | grep '^\[export\]'
# the model must match this checkout's encoder
ENC=$(node --import tsx -e "import('./src/ai/encode/wire.ts').then(m => console.log(m.schemaHash()))")
RUNHASH=$("$PY" -c "import json,sys; print(json.load(open(sys.argv[1]))['schemaHash'])" "$TMP/riftnet.json")
[ "$ENC" = "$RUNHASH" ] || { echo "[export-web] schemaHash mismatch: model $RUNHASH, encoder $ENC — this checkout's encoder differs from the run's" >&2; exit 1; }
# parity: the page's OnnxEvaluator (onnxruntime-node) vs PyTorch on positions from this checkout's engine + encoder
nice -n 19 node --import tsx tools/neural-parity.ts gen --out "$TMP/frames.bin" --n "$N" --seed 1 >/dev/null
nice -n 19 node --import tsx tools/neural-parity.ts onnx --model "$TMP/riftnet.onnx" --frames "$TMP/frames.bin" --out "$TMP/onnx.bin"
CUDA_VISIBLE_DEVICES= PYTHONPATH="$REPO/python" nice -n 19 "$PY" -m riftzero.onnx_parity compare --run "$TMP/run" --which "$WHICH" --frames "$TMP/frames.bin" --results "$TMP/onnx.bin"
# install: model + metadata (step, schema hash, run, deck pool); the pool's deck files must be in decks/
mkdir -p assets/ai decks
"$PY" - "$TMP/riftnet.json" "$TMP/run/resolved.json" "$RUN" "$WHICH" assets/ai/riftnet.json <<'PY'
import json, sys, pathlib, shutil
meta, resolved, run, which, out = sys.argv[1:]
m = json.loads(pathlib.Path(meta).read_text()); r = json.loads(pathlib.Path(resolved).read_text())
pool = []
for p in r["decks"]["pool"]:
    src = pathlib.Path(p); dst = pathlib.Path("decks") / src.name
    if not dst.exists():
        if not src.exists(): sys.exit(f"deck {src} of the run's pool is missing")
        shutil.copyfile(src, dst); print(f"[export-web] copied {src} -> {dst}")
    pool.append(f"decks/{src.name}")
import os
m.update({"run": pathlib.Path(run).name, "checkpoint": f"{pathlib.Path(run).name}/ckpt/{which}.pt", "pool": pool,
          "encoderSchema": int(os.environ.get("RIFTFORGE_SCHEMA") or 1)})   # tools/bundle.ts builds the encoder at this schema
pathlib.Path(out).write_text(json.dumps(m, indent=1))
PY
cp "$TMP/riftnet.onnx" assets/ai/riftnet.onnx
echo "[export-web] installed assets/ai/riftnet.onnx ($(du -h assets/ai/riftnet.onnx | cut -f1)) + riftnet.json for $WHICH. Next: npm run bundle"
