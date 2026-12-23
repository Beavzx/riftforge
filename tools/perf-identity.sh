#!/usr/bin/env bash
# PERF: self-play identity check: the same seeds and the same evaluator must give the same games and the same training
# data. Complements tools/perf-golden.sh (engine fuzz games + default-config self-play) with the worker's own game
# path under a real run's resolved.json (env filters, schema, seen-card memory, opponent mix, aux / hidden labels,
# behaviour telemetry): tools/perf-selfplay.ts --deep hashes every step of the real game (option key + whole engine
# state), every recorded position's shard bytes and the telemetry line.
#
#   tools/perf-identity.sh record <out.jsonl>        # on the unmodified tree
#   tools/perf-identity.sh check  <baseline.jsonl>   # after a change: every game's hash must match
#
# Env: RUN (run directory with resolved.json; required), N (games, default 40), FROM (first game, default 0),
#      J (parallel processes, default 8), BACKEND (hash, default; or server), PORTS (server: comma-separated ports of
#      CPU inference servers with inference.maxBatch 1), LOADER (tsx, default; or fast = tools/ts-fast.mjs),
#      SEED (default 1), RIFTFORGE_SCHEMA (passed through: 2 for epyc-3), NICE (default 19),
#      FREEZE=1 (check only: every state is deep-frozen as soon as it exists, perf-selfplay.ts --freeze; the games must
#      still be identical, which shows nothing on the self-play path writes to a state it was given).
set -euo pipefail
cd "$(dirname "$0")/.."
mode=$1; file=$2
: "${RUN:?set RUN to a run directory (resolved.json)}"
N=${N:-40}; FROM=${FROM:-0}; J=${J:-8}; BACKEND=${BACKEND:-hash}; SEED=${SEED:-1}; NICE=${NICE:-19}
loader=tsx; [ "${LOADER:-tsx}" = fast ] && loader=./tools/ts-fast.mjs
extra=(); [ "$BACKEND" = server ] && extra=(--ports "${PORTS:?set PORTS for BACKEND=server}")
[ "${FREEZE:-0}" = 1 ] && extra+=(--freeze)
tmp=$(mktemp -d)
step=$(( (N + J - 1) / J )); pids=()
t0=$(date +%s)
for ((a = FROM; a < FROM + N; a += step)); do
  n=$(( a + step <= FROM + N ? step : FROM + N - a ))
  nice -n "$NICE" node --import "$loader" tools/perf-selfplay.ts --run "$RUN" --from "$a" --games "$n" --lanes 1 --seed "$SEED" \
    --backend "$BACKEND" "${extra[@]}" --deep --out "$tmp/g$a.jsonl" > "$tmp/s$a.json" &
  pids+=($!)
done
fail=0; for p in "${pids[@]}"; do wait "$p" || fail=1; done
[ "$fail" = 0 ] || { echo "a perf-selfplay process failed"; exit 2; }
if [ "${FREEZE:-0}" = 1 ]; then
  cat "$tmp"/s*.json | node -e '
    const rows = require("fs").readFileSync(0, "utf8").trim().split("\n").map(JSON.parse);
    const sum = k => rows.reduce((s, r) => s + (r[k] ?? 0), 0);
    console.log(`frozen states: ${sum("freezeErrors")} writes caught, ${sum("unfrozenSteps")} real steps whose state was not frozen (both must be 0)`);
    process.exit(sum("freezeErrors") || sum("unfrozenSteps") || rows.some(r => !r.freeze) ? 1 : 0);' || { echo "FAIL: the frozen-state check"; exit 1; }
fi
cat "$tmp"/g*.jsonl | node -e '
  const rows = require("fs").readFileSync(0, "utf8").trim().split("\n").map(JSON.parse).sort((a, b) => a.i - b.i);
  for (const r of rows) { const { ms, ...rest } = r; console.log(JSON.stringify(rest)); }' > "$tmp/all.jsonl"
node -e '
  const rows = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").map(JSON.parse);
  const sum = k => rows.reduce((s, r) => s + (r[k] ?? 0), 0);
  console.log(`${rows.length} games (${rows.filter(r => r.status !== "ok").length} not ok), ${sum("sims")} simulations, ${sum("decisions")} decisions, ${sum("steps")} real steps, ${sum("positions")} recorded positions, ${process.argv[2]} s wall`);' "$tmp/all.jsonl" $(( $(date +%s) - t0 ))
if [ "$mode" = record ]; then cp "$tmp/all.jsonl" "$file"; echo "baseline written: $file"
else
  node -e '
    const fs = require("fs"); const load = f => new Map(fs.readFileSync(f, "utf8").trim().split("\n").map(JSON.parse).map(r => [r.i, r]));
    const a = load(process.argv[1]), b = load(process.argv[2]); let bad = 0, n = 0;
    for (const [i, r] of b) { const s = a.get(i); if (!s) continue; n++; if (s.hash !== r.hash) { bad++; if (bad <= 10) console.log("MISMATCH game", i, JSON.stringify(s).slice(0, 200), "now", JSON.stringify(r).slice(0, 200)); } }
    if (n !== b.size) { console.log(`only ${n} of ${b.size} games are in the baseline`); bad++; }
    console.log(bad ? `FAIL: ${bad} mismatches` : `OK: all ${n} self-play games identical (every step, every recorded position)`); process.exit(bad ? 1 : 0);' "$file" "$tmp/all.jsonl"
fi
rm -rf "$tmp"
