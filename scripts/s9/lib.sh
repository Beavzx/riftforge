# Shared by the S9 run script (docs/ai/value-s9-protocol.md). Sourced, not run. J3's scripts/j3/lib.sh with S9's limits:
#   - CPU only: the GPU is hidden from everything started here (it is the live run's);
#   - at most 16 threads, all at nice 19;
#   - one heavy step on the box at a time: the caller holds ~/riftforge-evidence/heavy-slot.lock on fd 9 (take_slot);
#   - the watcher (watch_until) pauses every process of this session while the memory modules are hot (74 C; the brief's
#     limit is 80) or the sensor log is stale, gives the slot to any job waiting for it, and stops the job when the
#     memory available falls under 60 GB or the disk under 60 GB. The live run comes first.
set -u
export CUDA_VISIBLE_DEVICES=""
LOCK=${LOCK:-$HOME/riftforge-evidence/heavy-slot.lock}
EV=${EV:-$HOME/riftforge-evidence/2026-12-27-s9-value}
VENV=${VENV:-$HOME/riftforge/.venv}
THREADS=${THREADS:-5}
MIN_AVAIL_GB=${MIN_AVAIL_GB:-60}
PYPAT='riftzero\.(abshare|abtrain|score|probe)|multiprocessing|s9-read'
mkdir -p "$EV/logs"
say() { echo "[$(date -u +%m-%dT%H:%M:%SZ)] $*" | tee -a "$EV/logs/run.log"; }

py() {   # py <threads> <module args...>: one idle-priority CPU python of the frozen code
  local t=$1; shift
  OMP_NUM_THREADS=$t MKL_NUM_THREADS=$t PYTHONPATH="$CODE/python" nice -n 19 "$VENV/bin/python" "$@"
}

thermal_ok() {   # the guard's newest line: under 3 minutes old and the memory modules below the given reading
  local line ts age ddr
  line=$(tail -1 "$HOME/thermal-guard.log" 2>/dev/null) || return 1
  ts=${line%% *}
  age=$(( $(date +%s) - $(date -d "$ts" +%s 2>/dev/null || echo 0) ))
  ddr=$(grep -o 'ddr5_max=[0-9]*' <<<"$line" | cut -d= -f2)
  [ "$age" -le 180 ] && [ "${ddr:-99}" -lt "${1:-74}" ]
}

slot_waiters() {   # jobs blocked on the heavy slot (/proc/locks marks a blocked request with "->")
  local ino; ino=$(stat -c %i "$LOCK")
  grep -- '->' /proc/locks 2>/dev/null | grep -c ":$ino " || true
}

take_slot() {
  exec 9>>"$LOCK"
  if ! flock -n 9; then say "the heavy slot is held: waiting"; flock 9; fi
  SLOT_SINCE=$(date +%s)
  say "heavy slot taken"
}

pause_all() { pkill -STOP -s "$SID" -f "$PYPAT" 2>/dev/null || true; }
resume_all() { pkill -CONT -s "$SID" -f "$PYPAT" 2>/dev/null || true; }
kill_all() { pkill -CONT -s "$SID" -f "$PYPAT" 2>/dev/null; pkill -TERM -s "$SID" -f "$PYPAT" 2>/dev/null || true; }

stop_job() {   # stop_job <reason>: everything of this session ends and nothing later starts
  say "STOP: $*"
  echo "$(date -u +%FT%TZ) $*" >> "$EV/STOPPED"
  kill_all
}

watch_once() {   # one pass of the watcher; returns 1 once the job is stopped
  [ -e "$EV/STOPPED" ] && return 1
  [ -e "$EV/STOP" ] && { stop_job "stop file $EV/STOP"; return 1; }
  local avail free
  avail=$(awk '/MemAvailable/ {print int($2/1048576)}' /proc/meminfo)
  free=$(df -BG --output=avail "$HOME" | tail -1 | tr -dc 0-9)
  if [ "$avail" -lt "$MIN_AVAIL_GB" ]; then stop_job "memory available ${avail} GB < ${MIN_AVAIL_GB} GB"; return 1; fi
  if [ "$free" -lt 60 ]; then stop_job "disk free ${free} GB < 60 GB"; return 1; fi
  if ! thermal_ok 74; then
    if [ "${HOT:-0}" = 0 ]; then HOT=1; HOT_SINCE=$(date +%s); pause_all; say "paused: $(tail -1 "$HOME/thermal-guard.log" | cut -c1-120)"; fi
    if [ $(( $(date +%s) - HOT_SINCE )) -gt 7200 ]; then stop_job "hot or blind for 2 hours"; return 1; fi
  elif [ "${HOT:-0}" = 1 ] && thermal_ok 71; then
    HOT=0; resume_all; say "resumed: $(tail -1 "$HOME/thermal-guard.log" | grep -o 'ddr5_max=[0-9]*')"
  fi
  # another job waits for the slot: sleep, let it run alone, take the slot back when it is done
  if [ "${HOT:-0}" = 0 ] && [ "$(slot_waiters)" -gt 0 ] && [ $(( $(date +%s) - SLOT_SINCE )) -ge 600 ]; then
    pause_all; say "yielding the heavy slot to a waiting job (arms asleep)"
    flock -u 9; sleep 20; flock 9; SLOT_SINCE=$(date +%s)
    resume_all; say "heavy slot back: arms resumed"
  fi
  return 0
}

watch_until() {   # watch_until <pid>...: watch while any of the pids lives; 1 if the job was stopped
  while :; do
    local alive=0 p
    for p in "$@"; do kill -0 "$p" 2>/dev/null && alive=1; done
    [ $alive = 0 ] && break
    watch_once || return 1
    sleep 60
  done
  [ ! -e "$EV/STOPPED" ]
}
