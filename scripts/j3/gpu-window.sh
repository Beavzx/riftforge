#!/usr/bin/env bash
# J3: the GPU window (docs/ai/value-s8-protocol.md section 11). The live run is paused and this job has the box's one
# GPU for a fixed number of hours. It trains S8 arms on the GPU (the live trainer's own arithmetic: bf16, TF32) into
# <bundle>/ab-gpu, runs the probe scoring on the idle CPU cores, and leaves the GPU free at a hard stop.
#
#   setsid nohup scripts/j3/gpu-window.sh <bundle> > <W>/master.out 2>&1 &      (W = ~/riftforge-evidence/2026-12-24-gpu-window)
#
# It does nothing until <W>/GO exists (first line of GO: the hours it may hold the GPU, default 11.5, never over 12).
# Then it waits while any other process of this user has the GPU open (the live trainer, its inference servers,
# another job's benchmark), smokes the CUDA path on a 70-file slice, and runs:
#   GPU, up to two arms at a time (one if the card's memory says so), from one queue in this order:
#     baseline | B2, A1, NH_blitz4, E1, NQ_quarter_games, NQ_blitz4, NQ_quarter_positions, C1, A2, C2, A3?, D1?, B1
#     (A3 and D1 by the protocol's trim rule on this set; an arm is not started if it cannot finish before the stop)
#     the baseline alone first: its first snapshot against the live checkpoint of the same step (stop if it fails);
#     the finished baseline within 0.005 of live.pt on unseen value error (stop if it is not)
#   CPU (the live run is paused, so up to 3 scoring processes of 24 threads): the `late` set, P1 on live.pt, P2 / P3 /
#     T0 for the CPU run's finished arms, and every GPU arm as it finishes (into <bundle>/probe-gpu)
# Hard stop: at the deadline every process of this script is killed; when no process of this session has the GPU open,
# <W>/DONE is written (also when it ends early). Stop it by hand: touch <W>/STOP.
# J3_FAKE_GPU=1: the same order of work on the CPU (tests; the tiny bundle of the harness tests).
set -u
B=$(cd "${1:?bundle dir}" && pwd)
CODE=$(cd "$(dirname "$0")/../.." && pwd)
W=${W:-$HOME/riftforge-evidence/2026-12-24-gpu-window}
EVCPU=${EVCPU:-$HOME/riftforge-evidence/2026-12-23/j3-value}
RUN=${RUN:-$HOME/riftforge/runs/epyc-3}; ARCH=${ARCH:-$HOME/shard-archive/epyc-3}
MINI=${MINI:-$EVCPU/dev/mini}
FAKE=${J3_FAKE_GPU:-}
PT=${PT:-24}          # threads of one CPU scoring process
POOL=${POOL:-3}       # CPU scoring processes at a time
AB=$B/ab-gpu; PG=$B/probe-gpu
mkdir -p "$W/jobs" "$W/logs" "$AB/logs" "$PG/scores" "$B/probe/meta" "$B/probe/scores"
[ -e "$PG/meta" ] || ln -s ../probe/meta "$PG/meta"      # one meta per set for both score directories (same files, same order)
SID=$(ps -o sid= -p $$ | tr -d ' ')
PYPAT='riftzero\.(abtrain|score|probe)'
S8=$CODE/config/ab-arms-s8.yaml; BLITZ=$CODE/config/ab-arms-s8-blitz.yaml
say() { echo "[$(date -u +%m-%dT%H:%M:%SZ)] $*" | tee -a "$W/run.log"; }
if [ -n "$FAKE" ]; then export CUDA_VISIBLE_DEVICES=""; CPUFLAG=--cpu; else unset CUDA_VISIBLE_DEVICES; CPUFLAG=""; fi
gpy() { OMP_NUM_THREADS=8 MKL_NUM_THREADS=8 PYTHONPATH="$CODE/python" nice -n 10 "$CODE/.venv/bin/python" "$@"; }                       # may use the GPU
cpy() { local t=$1; shift; CUDA_VISIBLE_DEVICES="" OMP_NUM_THREADS=$t MKL_NUM_THREADS=$t PYTHONPATH="$CODE/python" nice -n 19 "$CODE/.venv/bin/python" "$@"; }   # never does

gpu_holders() {   # pids of this user's processes that have an NVIDIA device open; "mine" = only those of this session
  local p s
  for p in /proc/[0-9]*; do
    ls -l "$p/fd" 2>/dev/null | grep -q '/dev/nvidia' || continue
    s=$(ps -o sid= -p "${p#/proc/}" 2>/dev/null | tr -d ' ')
    if [ "${1:-}" = mine ]; then [ "$s" = "$SID" ] && echo "${p#/proc/}"; else [ "$s" != "$SID" ] && echo "${p#/proc/}"; fi
  done
}
thermal_ok() {
  local line ts age ddr
  line=$(tail -1 "$HOME/thermal-guard.log" 2>/dev/null) || return 1
  ts=${line%% *}; age=$(( $(date +%s) - $(date -d "$ts" +%s 2>/dev/null || echo 0) ))
  ddr=$(grep -o 'ddr5_max=[0-9]*' <<<"$line" | cut -d= -f2)
  [ "$age" -le 180 ] && [ "${ddr:-99}" -lt "${1:-74}" ]
}
mem_avail() { awk '/MemAvailable/ {print int($2/1048576)}' /proc/meminfo; }
# the live trainer or one of its inference servers: of ANY run in the main checkout's runs/ (was epyc-3 by name; a
# window held after the switch to another run would not have seen that run come back)
live_back() { pgrep -f "riftzero\.(train|infer_server) --run $HOME/riftforge/runs/[^ /]+( |\$)" > /dev/null; }
stopped() { [ -e "$W/GPU_STOP" ] || [ -e "$W/STOP" ]; }
gpu_stop() { touch "$W/GPU_STOP"; pkill -TERM -s "$SID" -f 'riftzero\.abtrain' 2>/dev/null; return 0; }   # a check failed: no GPU arm goes on
finish() {   # everything of this script ends; DONE once no process of this session has the GPU open
  local why=$1 n=0
  say "ending: $why"
  touch "$W/GPU_STOP" "$W/POOL_END"
  pkill -CONT -s "$SID" -f "$PYPAT" 2>/dev/null; pkill -TERM -s "$SID" -f "$PYPAT" 2>/dev/null
  sleep 15; pkill -KILL -s "$SID" -f "$PYPAT" 2>/dev/null
  while [ -n "$(gpu_holders mine)" ] && [ $n -lt 30 ]; do sleep 2; n=$((n+1)); done
  local left; left=$(gpu_holders mine | tr '\n' ' ')
  { echo "$(date -u +%FT%TZ) $why"; echo "GPU held by this job's processes: ${left:-none}"
    echo "GPU arms scored: $(ls "$AB"/*.npz 2>/dev/null | xargs -r -n1 basename | sed 's/\.npz$//' | tr '\n' ' ')"; } > "$W/DONE"
  say "DONE written (GPU held by this job: ${left:-none})"
}

# ---------------------------------------------------------------------------------------------------------------------
say "gpu-window: bundle $B, code $CODE ($(git -C "$CODE" rev-parse --short HEAD 2>/dev/null)), waiting for $W/GO"
while [ ! -e "$W/GO" ]; do [ -e "$W/STOP" ] && { say "STOP before GO"; exit 0; }; sleep 20; done
HOURS=$(head -1 "$W/GO" | grep -Eo '^[0-9]+(\.[0-9]+)?' || true); HOURS=${HOURS:-11.5}
HOURS=$(python3 -c "import sys; print(min(12.0, float(sys.argv[1])))" "$HOURS")
START=$(date +%s); DEADLINE=$(python3 -c "import sys; print(int(float(sys.argv[1]) + float(sys.argv[2]) * 3600))" "$START" "$HOURS")
say "GO: the GPU is this job's for $HOURS h, hard stop at $(date -u -d @"$DEADLINE" +%m-%dT%H:%MZ)"
trap 'pkill -KILL -s "$SID" -f "$PYPAT" 2>/dev/null' EXIT
left() { echo $(( DEADLINE - $(date +%s) )); }

if [ -z "$FAKE" ]; then
  n=0
  while h=$(gpu_holders | tr '\n' ' '); [ -n "$h" ]; do
    [ $(( n % 6 )) = 0 ] && say "the GPU is open in other processes ($(for p in $h; do ps -o comm= -p "$p" 2>/dev/null; done | sort | uniq -c | tr '\n' ' ')): waiting"
    n=$((n+1)); sleep 10
    [ "$(left)" -lt 3600 ] && { finish "the GPU never came free"; exit 1; }
    [ -e "$W/STOP" ] && { finish "STOP file"; exit 1; }
  done
  gpy -c 'import torch, sys
if not torch.cuda.is_available(): sys.exit("CUDA is not available to torch")
f, t = torch.cuda.mem_get_info(0); print(f"{torch.cuda.get_device_name(0)}: {f / 2**30:.2f} of {t / 2**30:.2f} GiB free, torch {torch.__version__}")' > "$W/logs/cuda.txt" 2>&1 \
    || { finish "CUDA check failed: $(tail -1 "$W/logs/cuda.txt")"; exit 1; }
  say "cuda: $(tail -1 "$W/logs/cuda.txt")"
  # the CUDA training path on a 70-file slice of the bundle: fail here, not twenty minutes into the baseline
  if [ -d "$MINI" ]; then
    rm -rf "$W/smoke"
    if gpy -m riftzero.abtrain --bundle "$MINI" --arms "$S8" --arm baseline --out "$W/smoke" --max-steps 40 --no-score --dose-log --log-every 10 > "$W/logs/smoke.log" 2>&1; then
      say "cuda smoke: $(grep -o 'on cuda[^,]*' "$W/logs/smoke.log" | head -1); $(grep 'step 40' "$W/logs/smoke.log" | grep -o '[0-9.]* steps/s')"
    else finish "the CUDA smoke failed: $(tail -2 "$W/logs/smoke.log" | tr '\n' ' ' | cut -c1-300)"; exit 1; fi
  fi
fi

# ---- the CPU scoring pool: jobs are files in $W/jobs, taken in name order --------------------------------------------------------
job() { local name=$1; shift; printf '%s\n' "$*" > "$W/jobs/$(date +%s%N)-$name.job"; }
ps1() {   # ps1 <probe dir> <ckpt> <name> <sets> [blanks]: one CPU scoring pass
  cpy "$PT" -m riftzero.probe score --bundle "$B" --ckpt "$2" --name "$3" --sets "$4" --blank "${5:-none}" --out "$1" --threads "$PT"
}
nearest_live() { ls "$B/live-ckpts" | sed 's/step_//; s/\.pt//' | awk -v s="$1" 'BEGIN{b=-1} {d=$1-s; if(d<0)d=-d; if(b<0||d<bd){b=$1;bd=d}} END{print b}'; }
step_of() { cpy 1 -c 'import sys, torch; print(int(torch.load(sys.argv[1], map_location="cpu", weights_only=False)["step"]))' "$1"; }
t0_pair() {   # t0_pair <snapshot ckpt>: the CPU baseline's snapshot and the live checkpoint of the same step, on the test set
  local s ls; ps1 "$B/probe" "$1" "$(basename "$1" .pt)" test
  s=$(step_of "$1"); ls=$(nearest_live "$s"); ps1 "$B/probe" "$B/live-ckpts/step_$ls.pt" "live@$ls" test
}
pool_worker() {
  local f
  while :; do
    [ -e "$W/POOL_END" ] && break
    f=$(ls "$W/jobs"/*.job 2>/dev/null | head -1)
    if [ -z "$f" ]; then { [ -e "$W/GPU_ENDED" ] || stopped; } && break; sleep 15; continue; fi
    mv "$f" "$f.run.$1" 2>/dev/null || continue
    say "pool $1: $(basename "$f" .job | cut -d- -f2-)"
    ( eval "$(cat "$f.run.$1")" ) >> "$W/logs/pool-$1.log" 2>&1 || say "pool $1: FAILED $(basename "$f" .job | cut -d- -f2-) (see logs/pool-$1.log)"
    mv "$f.run.$1" "$f.done"
  done
}
has_late() { grep -q '"late"' "$B/probe/sets.json" 2>/dev/null; }
late_and_metas() {   # the `late` set, then one pass that writes the sets' meta before the pool starts (two writers of one meta would clash)
  if ! has_late; then
    cpy 2 -m riftzero.probe late --bundle "$B" --run "$RUN" --shards-dir "$ARCH" --until "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["t_live"] + 24 * 3600)' "$B/manifest.json")" >> "$W/logs/late.log" 2>&1 \
      && say "late: $(tail -1 "$W/logs/late.log")" || say "late: not added ($(tail -1 "$W/logs/late.log" | cut -c1-200))"
  fi
  local sets=twW,testW; has_late && sets=twW,testW,late
  cpy 48 -m riftzero.probe score --bundle "$B" --ckpt "$B/live.pt" --name live --sets "$sets" --blank none --threads 48 >> "$W/logs/metas.log" 2>&1 \
    || say "metas: the first scoring pass failed (see logs/metas.log)"
  say "metas: $(ls "$B/probe/meta" | tr '\n' ' ')"
}
cpu_set_jobs() {   # what the CPU run's probes phase would do for the arms it has finished (written where that phase looks: nothing is done twice)
  local P=$B/probe C=$B/ab/ckpt a f k late=""
  has_late && late=,late
  job p1-live "ps1 '$P' '$B/live.pt' live twW,testW none,kn,cardid,cardid_text,allid,bf,hand,unseen,legend,grave,board"
  [ -n "$late" ] && job late-init "ps1 '$P' '$B/init.pt' init late"
  if [ -f "$C/baseline.pt" ] && [ -f "$B/ab/baseline.npz" ]; then
    job p3-baseline "ps1 '$P' '$C/baseline.pt' baseline 'test,twW$late'"
    for a in A1_vsf025 A2_q05 B1_half_positions B2_half_games; do
      [ -f "$C/$a.pt" ] && [ -f "$B/ab/$a.npz" ] && job "p3-$a" "ps1 '$P' '$C/$a.pt' '$a' 'test,twW$late'"
    done
    for k in 4 8 12; do
      f=$(printf '%s/baseline@f%05d.pt' "$C" $(( k * SNAP )))
      [ -f "$f" ] && job "t0-$k" "t0_pair '$f'"
    done
    job p2-baseline "ps1 '$P' '$C/baseline.pt' baseline pw,tw"
  fi
}
garm_probe() {   # a finished GPU arm into probe-gpu (CPU scorer, 32-bit, like every other score)
  local a=$1 sets=test,twW
  case "$a" in N*) sets=test;; esac
  has_late && sets=$sets,late
  job "g-$a" "ps1 '$PG' '$AB/ckpt/$a.pt' '$a' '$sets'"
}

# ---- the GPU queue ---------------------------------------------------------------------------------------------------------------
RATE_FILE=$W/rate; echo "${RATE0:-3.0}" > "$RATE_FILE"      # steps a second of one arm, from the newest log; a guess until measured
steps_of() { case "$1" in D1_*) echo 32200;; B1_*|B2_*) echo 8050;; NH_*) echo 8550;; NQ_quarter_*) echo 4030;; NQ_blitz4) echo 5500;; *) echo 16100;; esac; }
ram_of() { case "$1" in B1_*|B2_*|NH_*) echo 55;; NQ_*) echo 38;; *) echo 97;; esac; }
file_of() { case "$1" in N*) echo "$BLITZ";; *) echo "$S8";; esac; }
garm() {
  local a=$1 need t0 rate est
  [ -f "$AB/$a.npz" ] && { say "$a: done already"; return 0; }
  stopped && return 1
  rate=$(cat "$RATE_FILE"); est=$(python3 -c "import sys; print(int(float(sys.argv[1]) * float(sys.argv[3]) / max(0.05, float(sys.argv[2])) + float(sys.argv[4])))" "$(steps_of "$a")" "$rate" "${STEPS_SCALE:-1}" "${ARM_OVERHEAD:-600}")
  if [ "$est" -gt $(( $(left) - 300 )) ]; then say "$a: not started (about $(( est / 60 )) min at $rate steps/s, $(( $(left) / 60 )) min left)"; echo "$a" >> "$W/not-started"; return 0; fi
  need=$(ram_of "$a")
  until [ "$(mem_avail)" -ge $(( need + 40 )) ]; do say "$a: waiting for memory ($(mem_avail) GB available, needs $need + 40)"; sleep 120; stopped && return 1; [ "$(left)" -lt "$est" ] && return 0; done
  say "$a: start (about $(( est / 60 )) min at $rate steps/s)"; t0=$(date +%s)
  if gpy -m riftzero.abtrain --bundle "$B" --arms "$(file_of "$a")" --arm "$a" --out "$AB" $CPUFLAG --train-sample 0 --snap-files "$SNAP" --dose-log --log-every 250 > "$AB/logs/$a.log" 2>&1; then
    say "$a: $(tail -1 "$AB/logs/$a.log" | sed 's/^\[abtrain\] //') ($(( ($(date +%s) - t0) / 60 )) min wall)"
    grep -o '[0-9.]* steps/s' "$AB/logs/$a.log" | tail -1 | cut -d' ' -f1 > "$RATE_FILE.new" && [ -s "$RATE_FILE.new" ] && mv "$RATE_FILE.new" "$RATE_FILE"
    garm_probe "$a"
  else
    stopped || say "$a: FAILED ($AB/logs/$a.log): $(tail -2 "$AB/logs/$a.log" | tr '\n' ' ' | cut -c1-300)"
    return 1
  fi
}
gsummary() { cpy 2 -m riftzero.score summary --ab-dir "$AB" >> "$W/run.log" 2>&1; cp "$AB/summary.md" "$W/summary-$(date -u +%m%dT%H%M).md" 2>/dev/null; }
wait_scored() { local a; for a in "$@"; do until [ -f "$AB/$a.npz" ] || stopped || grep -qx "$a" "$W/not-started" 2>/dev/null || [ "$(left)" -lt 900 ]; do sleep 30; done; done; }
kept() {   # the protocol's stage-2 trim on this set's own summary
  wait_scored A1_vsf025 A2_q05
  [ -f "$AB/A1_vsf025.npz" ] && [ -f "$AB/A2_q05.npz" ] || { say "$1: its trim needs A1 and A2 of this set, which are not scored: not run"; return 1; }
  ( flock 8; gsummary; cpy 1 -m riftzero.probe_read trim --bundle "$B" --ab ab-gpu > "$AB/stage2-trim.json" 2>> "$W/run.log" ) 8>"$W/.summary.lock"
  python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["why"].get(sys.argv[2], "")); sys.exit(0 if d["run"].get(sys.argv[2]) else 1)' "$AB/stage2-trim.json" "$1" | sed "s/^/[trim] $1: /" | tee -a "$W/run.log"
  return "${PIPESTATUS[0]}"
}
QUEUE=(B2_half_games A1_vsf025 NH_blitz4 E1_hid0 NQ_quarter_games NQ_blitz4 NQ_quarter_positions C1_lr3e5 A2_q05 C2_lr2e4 A3_vsf025_q05 D1_reuse3_vsf0125 B1_half_positions)
printf '%s\n' "${QUEUE[@]}" > "$W/queue"
pop() { ( flock 7; a=$(head -1 "$W/queue"); [ -n "$a" ] && sed -i 1d "$W/queue"; echo "$a" ) 7>"$W/.queue.lock"; }
gline() {
  local a
  while a=$(pop); [ -n "$a" ]; do
    stopped && break
    case "$a" in A3_*|D1_*) kept "$a" || { say "$a: trimmed or not decidable"; continue; };; esac
    garm "$a"
  done
  say "gpu line $1: queue empty or stopped"
}
early_check() {
  local snap; snap=$(printf '%s/ckpt/baseline@f%05d.pt' "$AB" "$SNAP")
  until [ -f "$snap" ]; do stopped && return 1; [ -f "$AB/baseline.npz" ] && return 1; sleep 10; done
  local s ls; s=$(step_of "$snap"); ls=$(nearest_live "$s")
  say "early check: $(basename "$snap") at step $s against live step $ls"
  cpy 48 -m riftzero.probe score --bundle "$B" --ckpt "$snap" --name "$(basename "$snap" .pt)" --sets test --out "$PG" --threads 48 >> "$W/logs/early.log" 2>&1 & local p1=$!
  [ -f "$B/probe/scores/live@$ls/test.none.npz" ] || cpy 48 -m riftzero.probe score --bundle "$B" --ckpt "$B/live-ckpts/step_$ls.pt" --name "live@$ls" --sets test --threads 48 >> "$W/logs/early.log" 2>&1
  wait $p1
  link_live
  cpy 2 -m riftzero.probe_read early --bundle "$B" --ab ab-gpu --probe probe-gpu >> "$W/run.log" 2>&1
}
link_live() { local d; for d in "$B"/probe/scores/live* "$B"/probe/scores/init; do [ -d "$d" ] && [ ! -e "$PG/scores/$(basename "$d")" ] && ln -s "../../probe/scores/$(basename "$d")" "$PG/scores/$(basename "$d")" 2>/dev/null; done; return 0; }
covered() { local a; for a in baseline B2_half_games E1_hid0 C1_lr3e5 C2_lr2e4 NH_blitz4 NQ_quarter_games NQ_blitz4 NQ_quarter_positions; do [ -f "$AB/$a.npz" ] || return 1; done; }
handover() {   # the CPU run's later phases (blitz, stage 2) are this window's work: once it is all scored here, the CPU run stops when it gets to them
  [ -e "$W/HANDED" ] && return 0
  grep -q 'phase blitz: start' "$EVCPU/logs/run.log" 2>/dev/null || return 1
  covered || return 1
  touch "$EVCPU/STOP" "$W/HANDED"
  say "handover: the CPU run reached its blitz phase and this window has scored those arms and stage 2's: $EVCPU/STOP written (the CPU run ends there)"
}
gpu_phase() {
  if [ ! -f "$AB/live.npz" ]; then
    gpy -m riftzero.score --bundle "$B" --ckpt "$B/live.pt" --name live --out "$AB" $CPUFLAG --train-sample 0 > "$AB/logs/live.log" 2>&1 \
      || { say "scoring live.pt on the GPU failed: $(tail -2 "$AB/logs/live.log" | tr '\n' ' ' | cut -c1-300)"; touch "$W/GPU_STOP"; return 1; }
    say "ref (GPU): $(tail -1 "$AB/logs/live.log")"
  fi
  ( garm baseline && [ -f "$AB/baseline.npz" ] || { say "the GPU baseline failed or was not run: no GPU arm counts"; touch "$W/GPU_STOP"; exit 1; }
    gsummary
    if python3 -c 'import json,sys; v=json.load(open(sys.argv[1]))["validity"]; sys.exit(0 if v and v["v_mse_within"] else 3)' "$AB/summary.json"; then
      say "validity (GPU set): the baseline is within 0.005 of live.pt on unseen value error"
    else say "validity (GPU set) FAILED: the GPU baseline is not within 0.005 of live.pt (see $AB/summary.md): the GPU arms stop"; gpu_stop; exit 1; fi
    gline 1 ) & local pa=$!
  if early_check; then say "early check (GPU set) passed"; else stopped || say "early check (GPU set) FAILED (see $AB/early-check.json): the GPU arms stop"; gpu_stop; wait $pa; return 1; fi
  local two=1
  if [ -z "$FAKE" ]; then
    # stdout only, and the last line only: on this box torch warns "Can't initialize NVML" on stderr (driver and library
    # versions differ), and on 2026-12-24 that warning was read as the numbers (the decision came out the same by luck)
    gpy -W ignore -c 'import torch; f, t = torch.cuda.mem_get_info(0); print(f"{(t - f) / 2**30:.2f} {f / 2**30:.2f}")' > "$W/logs/vram.txt" 2> "$W/logs/vram.err"
    read -r used free < <(grep -E '^[0-9.]+ [0-9.]+$' "$W/logs/vram.txt" | tail -1) || true
    say "GPU memory with one arm training: ${used:-?} GiB used, ${free:-?} GiB free (the reading itself takes about 0.3)"
    python3 -c "import sys; u, f = float(sys.argv[1]), float(sys.argv[2]); sys.exit(0 if f >= u + 0.8 else 1)" "${used:-9}" "${free:-0}" || two=0
  fi
  if [ $two = 1 ]; then say "a second arm fits: two GPU lines"; gline 2 & local pb=$!; wait $pa $pb; else say "no room for a second arm: one GPU line"; wait $pa; gline 2; fi
}

# ---- run ---------------------------------------------------------------------------------------------------------------------------
SNAP=$(python3 -c 'import json,sys; print((len(json.load(open(sys.argv[1]))["files"]["train"]) + 15) // 16)' "$B/manifest.json")
gpu_phase & GP=$!
( late_and_metas; link_live; cpu_set_jobs; for i in $(seq 1 "$POOL"); do pool_worker "$i" & done; wait ) & PP=$!
HOT=0; WHY=""
while kill -0 $GP 2>/dev/null; do
  if [ -e "$W/STOP" ]; then WHY="STOP file"; break; fi
  if [ "$(left)" -le 0 ]; then WHY="hard stop: the window's $HOURS h are over"; break; fi
  if [ "$(mem_avail)" -lt 20 ]; then WHY="memory available under 20 GB"; break; fi
  if ! thermal_ok 74; then [ $HOT = 0 ] && { HOT=1; pkill -STOP -s "$SID" -f "$PYPAT"; say "paused: $(tail -1 "$HOME/thermal-guard.log" | cut -c1-110)"; }
  elif [ $HOT = 1 ] && thermal_ok 71; then HOT=0; pkill -CONT -s "$SID" -f "$PYPAT"; say "resumed"; fi
  if [ -z "$FAKE" ] && live_back; then sleep 20; live_back && { WHY="the live run is back: this job leaves the GPU"; break; }; fi
  handover
  sleep 20
done
touch "$W/GPU_ENDED"
if [ -n "$WHY" ]; then
  finish "$WHY"
else
  # the GPU arms are done before the stop: free the GPU now, let the CPU scoring finish (it ends when the live run is back or at the stop)
  n=0; while [ -n "$(gpu_holders mine)" ] && [ $n -lt 30 ]; do sleep 2; n=$((n+1)); done
  { echo "$(date -u +%FT%TZ) the GPU queue is finished"; echo "GPU held by this job's processes: $(gpu_holders mine | tr '\n' ' ')"
    echo "GPU arms scored: $(ls "$AB"/*.npz 2>/dev/null | xargs -r -n1 basename | sed 's/\.npz$//' | tr '\n' ' ')"
    echo "not started (no time): $(tr '\n' ' ' < "$W/not-started" 2>/dev/null)"; echo "GPU arms stopped by a check: $( [ -e "$W/GPU_STOP" ] && echo yes, see run.log || echo no )"; echo "CPU scoring may still run (it never touches the GPU and ends when the live run is back)"; } > "$W/DONE"
  say "DONE written: the GPU is free; CPU scoring continues"
  while kill -0 $PP 2>/dev/null; do
    if [ -e "$W/STOP" ] || [ "$(left)" -le 0 ] || { [ -z "$FAKE" ] && live_back; }; then say "CPU scoring ends here (stop, deadline or the live run is back)"; touch "$W/POOL_END"; pkill -TERM -s "$SID" -f "$PYPAT"; break; fi
    handover
    sleep 20
  done
fi
wait $PP 2>/dev/null
# what is on disk now, as tables (a few CPU seconds)
[ -f "$AB/baseline.npz" ] && { gsummary; link_live
  cpy 2 -m riftzero.probe_read all --bundle "$B" --ab ab-gpu --probe probe-gpu > "$W/tables-gpu.md" 2>> "$W/run.log"
  cpy 2 -m riftzero.probe_read rep --bundle "$B" > "$W/tables-rep.md" 2>> "$W/run.log"
  cpy 2 -m riftzero.probe_read armgames --bundle "$B" --ab ab-gpu --probe probe-gpu >> "$W/run.log" 2>&1
  cpy 2 -m riftzero.probe pergame --bundle "$B" --probe probe-gpu >> "$W/run.log" 2>&1; }
cpy 2 -m riftzero.probe_read all --bundle "$B" > "$W/tables-cpu.md" 2>> "$W/run.log"
cpy 2 -m riftzero.probe pergame --bundle "$B" >> "$W/run.log" 2>&1
say "gpu-window: finished ($(head -1 "$W/DONE" 2>/dev/null))"
# after the window: if this set covers the CPU run's later phases, wait for the CPU run to reach them and stop it there
# (a shell loop, no load); then the last scores the CPU set lacks (its own arms on `late`), at 2 processes of 12 threads
if covered; then
  n=0
  until handover || ! pgrep -f "run-s8.sh $B" > /dev/null || [ $n -gt 4320 ]; do sleep 30; n=$((n+1)); done
  if [ -e "$W/HANDED" ]; then
    sleep 120; PT=12
    if has_late; then
      ( for a in baseline A1_vsf025 B1_half_positions; do [ -f "$B/ab/$a.npz" ] && ps1 "$B/probe" "$B/ab/ckpt/$a.pt" "$a" test,twW,late; done ) >> "$W/logs/tail.log" 2>&1 &
      ( for a in A2_q05 B2_half_games; do [ -f "$B/ab/$a.npz" ] && ps1 "$B/probe" "$B/ab/ckpt/$a.pt" "$a" test,twW,late; done ) >> "$W/logs/tail.log" 2>&1 &
      wait
    fi
    cpy 2 -m riftzero.score summary --ab-dir "$B/ab" >> "$W/run.log" 2>&1
    cpy 2 -m riftzero.probe_read all --bundle "$B" > "$W/tables-cpu.md" 2>> "$W/run.log"
    cpy 2 -m riftzero.probe_read rep --bundle "$B" > "$W/tables-rep.md" 2>> "$W/run.log"
    cpy 2 -m riftzero.probe_read armgames --bundle "$B" >> "$W/run.log" 2>&1; cpy 2 -m riftzero.probe pergame --bundle "$B" >> "$W/run.log" 2>&1
    say "handover: the CPU set's last scores and tables are written ($W/tables-cpu.md, tables-rep.md)"
  fi
else
  say "this window did not score every arm of the CPU run's later phases: the CPU run is left to go on"
fi
