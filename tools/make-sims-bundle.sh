#!/usr/bin/env bash
# On the training box: pack one checkpoint of a run, plus what an inference server and train-eval need, for
# scripts/sims-match.sh on another machine.
#
#   tools/make-sims-bundle.sh runs/epyc-2 9751 [out-dir]      # → ~/handoff/sims-match-<step>.tar
set -euo pipefail
cd "$(dirname "$0")/.."
RUN=${1:?run dir}; STEP=${2:?step}; OUT=${3:-$HOME/handoff}
[ -f "$RUN/ckpt/step_$STEP.pt" ] || { echo "no $RUN/ckpt/step_$STEP.pt"; exit 1; }
NAME=sims-match-$STEP; T=$(mktemp -d); D=$T/$NAME
mkdir -p "$D/ckpt" "$OUT"
cp "$RUN"/{resolved.json,config.json,schema.json,card_index.json,card_static.f32} "$D/"
cp "$RUN/ckpt/step_$STEP.pt" "$D/ckpt/latest.pt"; cp "$D/ckpt/latest.pt" "$D/ckpt/best.pt"; echo "$STEP" > "$D/ckpt/step.txt"
python3 - "$D/resolved.json" "$NAME" <<'EOF'
import json, sys
p = sys.argv[1]; d = json.load(open(p))
d["runName"] = sys.argv[2]
d["eval"]["dealSeed"] = d["eval"].get("dealSeed", 1)
json.dump(d, open(p, "w"), indent=1)
EOF
tar -C "$T" -cf "$OUT/$NAME.tar" "$NAME"; rm -rf "$T"
ls -la "$OUT/$NAME.tar"
