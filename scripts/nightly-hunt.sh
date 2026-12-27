#!/usr/bin/env bash
# Nightly, at idle priority: tools/fuzz.ts and tools/audit-rollbacks.ts on seeds no night has used, and a report of
# the failure signatures never seen before. For cron; the digest (tools/digest.py) turns a new signature into an alarm
# with its repro seed.
#
#   scripts/nightly-hunt.sh [--games 1000] [--hunt-games 1000] [--procs 6] [--seed N]
#
# - Seeds: (days since 1970 - 20000) * 10000, so each UTC night has its own 10,000 seeds (2026-12-23 starts at
#   8,100,000), away from the hand-run fuzz seeds below 1,000,000.
# - It reads the checkout it lives in and writes nothing there: results go to $NIGHTLY_ROOT/<UTC date>/
#   (default ~/riftforge-evidence/nightly), the newest report to $NIGHTLY_ROOT/latest.json, the signatures seen so far
#   to $NIGHTLY_ROOT/seen-signatures.json, the state files of new signatures to $NIGHTLY_ROOT/new/<date>/ (kept; the
#   nightly folders are deleted after 30 days).
# - At most --procs busy threads at a time (fuzz worker threads, then hunt processes), all at nice 19. The fuzz stops
#   by itself after 40 minutes, each hunt process after 60.
# - It does not start when the thermal guard is missing or DDR5 is at 74 °C or more (house rule 2), or when another
#   night is still running; the report then says why ("skipped").
# - tools/audit-rollbacks.ts is on branch audit/engine-cards-2026-12 until that merges: while it is absent the hunt
#   is reported as skipped with that reason and the fuzz still runs.
# Env: NIGHTLY_ROOT; RIFTFORGE_SCHEMA and HUNT_CONFIG for the hunt, by default those of the live run (scripts/lib/box.sh
# live_run: $RIFTFORGE_RUN, else runs/LIVE, else epyc-3): the schema its resolved.json names and config/train-<run>.yaml
# (without the run directory, the schema the config file names; without config/train-<run>.yaml, epyc-3's config).
set -uo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
. "$here/scripts/lib/box.sh"
games=1000; hgames=1000; procs=6; seed=""
while [ $# -gt 0 ]; do
  case "$1" in
    --games) games=$2; shift 2 ;;
    --hunt-games) hgames=$2; shift 2 ;;
    --procs) procs=$2; shift 2 ;;
    --seed) seed=$2; shift 2 ;;
    -h|--help) awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) echo "unknown option $1" >&2; exit 64 ;;
  esac
done
root=${NIGHTLY_ROOT:-$HOME/riftforge-evidence/nightly}
day=$(date -u +%F)
[ -n "$seed" ] || seed=$(( ($(date -u +%s) / 86400 - 20000) * 10000 ))
night="$root/$day"
mkdir -p "$root"
exec 9> "$root/.lock"
flock -n 9 || { echo "$(date -u +%FT%TZ) another nightly run holds $root/.lock; not starting"; exit 0; }
PY=python3; [ -x "$here/.venv/bin/python" ] && PY="$here/.venv/bin/python"
report() { nice -n 19 "$PY" "$here/tools/nightly-signatures.py" --night "$night" --ledger "$root/seen-signatures.json" \
             --repros "$here/tests/fuzz-repros" --out "$root/latest.json" --meta "commit=$(git -C "$here" rev-parse --short HEAD 2>/dev/null)" "$@"; }
mkdir -p "$night"
echo "$(date -u +%FT%TZ) nightly hunt: $games fuzz games and $hgames hunt games from seed $seed, $procs at a time, code $(git -C "$here" rev-parse --short HEAD 2>/dev/null) in $here"
if ! why=$(thermal_ok); then
  echo "skipped: $why"
  report --meta "skipped=$why"; exit 0
fi
echo "$why"
cd "$here"

# ---- fuzz: FUZZ_OUT sends its repros and report to the night's folder; the repository's known repros are copied in
# first so a signature that already has one is not minimised again
fz="$night/fuzz"; mkdir -p "$fz/tests/fuzz-repros" "$fz/docs"
find "$here/tests/fuzz-repros" -maxdepth 1 -name '*.json' ! -name '_*' -exec cp {} "$fz/tests/fuzz-repros/" \; 2>/dev/null
rm -f "$fz/tests/fuzz-repros/_runs.json"
FUZZ_OUT="$fz" timeout 45m nice -n 19 node --import tsx tools/fuzz.ts --games "$games" --seed "$seed" --workers "$procs" --minutes 40 > "$fz/fuzz.log" 2>&1
frc=$?
tail -n 3 "$fz/fuzz.log" | cut -c1-200
fmeta=(--meta "fuzz.exit=$frc" --meta "fuzz.asked=$games")
[ -s "$fz/tests/fuzz-repros/_runs.json" ] || fmeta+=(--meta "fuzz.status=failed" --meta "fuzz.reason=no run record written (exit $frc): see $fz/fuzz.log")

# ---- the rollback hunt
hu="$night/hunt"; hmeta=()
if [ -f tools/audit-rollbacks.ts ]; then
  mkdir -p "$hu"
  # the hunt plays the live run's game: its schema and its config (env filters, caps, deck pool)
  lrun=$(live_run "$here"); lmain=$(main_checkout "$here")
  hschema=${RIFTFORGE_SCHEMA:-}; hconfig=${HUNT_CONFIG:-}
  if [ -z "$hconfig" ]; then hconfig=config/train-$lrun.yaml; [ -f "$hconfig" ] || hconfig=config/train-epyc-3.yaml; fi
  if [ -z "$hschema" ]; then
    if [ -f "$lmain/runs/$lrun/resolved.json" ]; then hschema=$(run_schema "$lmain/runs/$lrun")
    else hschema=$(sed -n '/^encoder:/,/^[^ #]/s/^  schema: *\([0-9][0-9]*\).*/\1/p' "$hconfig" | head -n 1); hschema=${hschema:-1}; fi
  fi
  echo "hunt: run $lrun, schema $hschema, $hconfig"
  for ((i = 0; i < procs; i++)); do
    RIFTFORGE_SCHEMA=$hschema timeout 60m nice -n 19 node --import tsx tools/audit-rollbacks.ts --games "$hgames" --seed "$seed" \
      --part "$i/$procs" --out "$hu" --config "$hconfig" > "$hu/part-$i.log" 2>&1 &
  done
  wait
  nice -n 19 node --import tsx tools/audit-rollbacks.ts --merge "$hu" > "$hu/merge.log" 2>&1 || echo "hunt: the merge step failed (see $hu/merge.log)"
  head -n 2 "$hu/merge.log" | cut -c1-200
  hmeta=(--meta "hunt.seed=$seed" --meta "hunt.asked=$hgames")
  [ -s "$hu/report.json" ] || hmeta+=(--meta "hunt.status=failed" --meta "hunt.reason=no report.json: see $hu/part-*.log")
else
  echo "hunt: skipped, tools/audit-rollbacks.ts is not in this checkout (branch audit/engine-cards-2026-12 is not merged yet)"
  hmeta=(--meta "hunt.status=skipped" --meta "hunt.reason=tools/audit-rollbacks.ts is not in this checkout (branch audit/engine-cards-2026-12 is not merged yet)")
fi

report "${fmeta[@]}" "${hmeta[@]}"
# keep the files of new signatures beyond the 30 days
"$PY" - "$root/latest.json" "$root/new/$day" <<'PYEOF'
import json, shutil, sys
from pathlib import Path
r = json.loads(Path(sys.argv[1]).read_text())
for s in r.get("new") or []:
    if s.get("file") and Path(s["file"]).is_file():
        Path(sys.argv[2]).mkdir(parents=True, exist_ok=True)
        shutil.copy2(s["file"], Path(sys.argv[2]) / f"{s['tool']}-{s['hash']}-{Path(s['file']).name}")
PYEOF
find "$root" -mindepth 1 -maxdepth 1 -type d -name '20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]' -mtime +30 -exec rm -rf {} +
echo "$(date -u +%FT%TZ) nightly hunt done: $root/latest.json"
