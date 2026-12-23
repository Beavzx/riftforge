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
