#!/usr/bin/env bash
# PERF: interleaved A/B of two checkouts on the same fixed workload (docs/perf-2026-12.md).
#
#   tools/perf-ab.sh <old tree> <new tree> <out dir> selfplay [perf-selfplay.ts arguments …]
#   tools/perf-ab.sh <old tree> <new tree> <out dir> engine <from> <to>
#   tools/perf-ab.sh <old tree> <new tree> <out dir> golden-selfplay <from> <to>
#
#   selfplay         tools/perf-selfplay.ts in each tree with the given arguments (the run dir, games, lanes, backend …);
#                    measured: wall time and the process's CPU time for the games. The script is copied into both trees
#                    first (it only uses the worker's own entry points), so the workload is the same code on both sides.
#   engine           tools/perf-golden.ts engine <from> <to> in each tree: fuzz games without search; measured: the summed
#                    play time of the games (ms field: playFuzzGame only, not the hashing)
#   golden-selfplay  tools/perf-golden.ts selfplay <from> <to>: the default-config self-play games (uniform evaluator)
#
# Env: R (pairs, default 6), NICE (default 19), RIFTFORGE_SCHEMA (passed through; 2 for epyc-3),
#      OLD_LOADER / NEW_LOADER (tsx, default; or fast = the tree's tools/ts-fast.mjs, copied in if the tree lacks it):
#      the same tree twice with different loaders measures the loader alone.
# Order per pair alternates (old new, new old, …) so slow drift on a busy box cancels. Every run's per-game hashes must
# be equal between the trees (a difference fails the script: the change altered a game). Prints, for each measure, the
# ratio old/new (above 1 = the new tree is faster) as the geometric mean of the R paired ratios with a 95% range (t
# distribution on the log ratios), and writes <out dir>/ab.json.
set -euo pipefail
old=$(cd "$1" && pwd); new=$(cd "$2" && pwd); out=$3; mode=$4; shift 4
R=${R:-6}; NICE=${NICE:-19}
mkdir -p "$out"; out=$(cd "$out" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
if [ "$mode" = selfplay ]; then
  for t in "$old" "$new"; do [ "$t/tools/perf-selfplay.ts" -ef "$here/perf-selfplay.ts" ] || cp "$here/perf-selfplay.ts" "$t/tools/perf-selfplay.ts"; done
fi
loader() {   # loader <tree> <tsx|fast> -> the --import argument
  if [ "$2" = fast ]; then
    [ -f "$1/tools/ts-fast.mjs" ] || cp "$here/ts-fast.mjs" "$1/tools/ts-fast.mjs"
    echo ./tools/ts-fast.mjs
  else echo tsx; fi
}
run() {   # run <tree> <tag> <loader>
  local tree=$1 tag=$2 imp
  imp=$(loader "$tree" "$3")
  case "$mode" in
    selfplay) (cd "$tree" && nice -n "$NICE" node --import "$imp" tools/perf-selfplay.ts "${ARGS[@]}" --out "$out/$tag.games.jsonl" > "$out/$tag.summary.json") ;;
    engine) (cd "$tree" && nice -n "$NICE" node --import "$imp" tools/perf-golden.ts engine "${ARGS[@]}" > "$out/$tag.games.jsonl") ;;
    golden-selfplay) (cd "$tree" && nice -n "$NICE" node --import "$imp" tools/perf-golden.ts selfplay "${ARGS[@]}" > "$out/$tag.games.jsonl") ;;
    *) echo "mode $mode?" >&2; exit 2 ;;
  esac
}
ARGS=("$@")
for ((r = 0; r < R; r++)); do
  if ((r % 2 == 0)); then order=(old new); else order=(new old); fi
  for side in "${order[@]}"; do
    tree=$old; ld=${OLD_LOADER:-tsx}
    if [ "$side" = new ]; then tree=$new; ld=${NEW_LOADER:-tsx}; fi
    run "$tree" "$side-$r" "$ld"
    echo "pair $r $side done" >&2
  done
done
node -e '
  const fs = require("fs"); const [out, R, mode] = [process.argv[1], Number(process.argv[2]), process.argv[3]];
  const games = f => fs.readFileSync(f, "utf8").trim().split("\n").map(JSON.parse);
  const key = g => (g.mode ?? "sp") + ":" + g.i;
  const T = [0, 12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086];
  const ratios = { wall: [], cpu: [] }; let bad = 0, nGames = 0;
  for (let r = 0; r < R; r++) {
    const a = games(`${out}/old-${r}.games.jsonl`), b = games(`${out}/new-${r}.games.jsonl`);
    const hb = new Map(b.map(g => [key(g), g.hash]));
    if (a.length !== b.length) { bad++; console.log(`pair ${r}: ${a.length} vs ${b.length} games`); }
    for (const g of a) if (hb.get(key(g)) !== g.hash) { bad++; if (bad <= 10) console.log(`MISMATCH pair ${r} game ${key(g)}: ${g.hash} vs ${hb.get(key(g))}`); }
    nGames = a.length;
    if (mode === "selfplay") {
      const sa = JSON.parse(fs.readFileSync(`${out}/old-${r}.summary.json`, "utf8").trim().split("\n").pop());
      const sb = JSON.parse(fs.readFileSync(`${out}/new-${r}.summary.json`, "utf8").trim().split("\n").pop());
      ratios.wall.push(sa.wallMs / sb.wallMs); ratios.cpu.push(sa.cpuMs / sb.cpuMs);
      console.log(`pair ${r}: old ${sa.wallMs} ms wall / ${sa.cpuMs} ms cpu (${sa.gamesPerSec} games/s), new ${sb.wallMs} / ${sb.cpuMs} (${sb.gamesPerSec} games/s), ratio wall ${(sa.wallMs / sb.wallMs).toFixed(3)} cpu ${(sa.cpuMs / sb.cpuMs).toFixed(3)}`);
    } else {
      const ms = l => l.reduce((s, g) => s + g.ms, 0);
      ratios.wall.push(ms(a) / ms(b));
      console.log(`pair ${r}: old ${ms(a)} ms, new ${ms(b)} ms, ratio ${(ms(a) / ms(b)).toFixed(3)}`);
    }
  }
  const res = { mode, pairs: R, games: nGames, identical: bad === 0 };
  for (const k of Object.keys(ratios)) {
    const x = ratios[k].map(Math.log); if (!x.length) continue;
    const m = x.reduce((s, v) => s + v, 0) / x.length;
    const sd = x.length > 1 ? Math.sqrt(x.reduce((s, v) => s + (v - m) ** 2, 0) / (x.length - 1)) : 0;
    const h = x.length > 1 ? (T[x.length - 1] ?? 1.96) * sd / Math.sqrt(x.length) : NaN;
    res[k] = { ratio: +Math.exp(m).toFixed(4), lo: +Math.exp(m - h).toFixed(4), hi: +Math.exp(m + h).toFixed(4), pairs: ratios[k].map(v => +v.toFixed(4)) };
    console.log(`${mode === "selfplay" ? k + " time" : "play time"}: old/new = ${res[k].ratio} (95% range ${res[k].lo} to ${res[k].hi}, ${x.length} pairs)`);
  }
  console.log(bad ? `FAIL: ${bad} hash mismatches: the trees did not play the same games` : `games identical in every pair (${nGames} games each)`);
  fs.writeFileSync(`${out}/ab.json`, JSON.stringify(res, null, 1));
  process.exit(bad ? 1 : 0);' "$out" "$R" "$mode"
