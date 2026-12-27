# Shared by the process-kit scripts (source it; bash).
#
# thermal_ok: house rule 2 for side work on the EPYC. Succeeds when the thermal guard's newest line
# (~/thermal-guard.log, one a minute) is under 3 minutes old and DDR5 is under 74 °C; prints the reason and fails
# otherwise. A machine without that log has no guard to consult (the home PC): succeeds and says so.
# Env: THERMAL_LOG (default ~/thermal-guard.log), THERMAL_DDR5_MAX (default 74), THERMAL_NOW (epoch seconds, tests).
thermal_ok() {
  local log=${THERMAL_LOG:-$HOME/thermal-guard.log} max=${THERMAL_DDR5_MAX:-74} line ts ddr now age
  if [ ! -f "$log" ]; then echo "thermal: no guard log at $log (not the EPYC?); not checked"; return 0; fi
  line=$(tail -n 1 "$log")
  ts=$(date -d "${line%% *}" +%s 2>/dev/null || echo 0)
  ddr=$(sed -n 's/.*ddr5_max=\([0-9]*\).*/\1/p' <<<"$line")
  now=${THERMAL_NOW:-$(date +%s)}
  age=$(( now - ts ))
  if [ "$age" -gt 180 ]; then echo "thermal: the guard's newest line is ${age}s old (limit 180): the guard is not running"; return 1; fi
  if [ -z "$ddr" ] || [ "$ddr" -ge "$max" ]; then echo "thermal: ddr5_max=${ddr:-?} is not under $max"; return 1; fi
  echo "thermal: ok (ddr5_max=$ddr, guard line ${age}s old)"
}

# main_checkout: the repository's main working tree (the first entry of `git worktree list`), from any worktree.
main_checkout() { git -C "${1:-.}" worktree list --porcelain | sed -n '1s/^worktree //p'; }

# live_run [checkout]: the name of the run the box's cron jobs and default --run arguments follow, so that a switch to
# a new run is one step and not an edit of every script (schema v3 review, S6). In order: $RIFTFORGE_RUN; the first
# word of <main checkout>/runs/LIVE (an untracked one-line file, written at a switch-over: TRAINING.md section 13);
# epyc-3, the run every one of these scripts named before the file existed.
live_run() {
  local main name=""
  if [ -n "${RIFTFORGE_RUN:-}" ]; then echo "$RIFTFORGE_RUN"; return 0; fi
  main=$(main_checkout "${1:-.}" 2>/dev/null)
  if [ -n "$main" ] && [ -f "$main/runs/LIVE" ]; then read -r name _ < "$main/runs/LIVE" || true; fi
  case "$name" in ""|*/*|.*) name=epyc-3 ;; esac
  echo "$name"
}
# run_schema <run dir>: the encoder schema that run was started with (resolved.json's encoder.schema; 1 when the file
# or the key is missing, as the launcher's own default).
run_schema() {
  python3 -c 'import json, sys
try: print(int((json.load(open(sys.argv[1] + "/resolved.json")).get("encoder") or {}).get("schema", 1)))
except Exception: print(1)' "$1"
}
