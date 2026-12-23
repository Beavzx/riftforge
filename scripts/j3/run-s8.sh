#!/usr/bin/env bash
# J3: the S8 run, unattended (docs/ai/value-s8-protocol.md is the protocol; this script is its order of work).
#   setsid nohup scripts/j3/run-s8.sh <bundle> > ~/riftforge-evidence/2026-12-23/j3-value/logs/master.out 2>&1 &
# from the FROZEN checkout (the code under test does not change while arms run). Everything is CPU, idle priority,
# at most 24 threads (two lines of 12), under the heavy slot. Phases, each skipped when its outputs exist:
#   ref      riftzero.score live.pt (the arms file's reference); the probe's fixed sets; init.pt and live.pt on the test set
#   stage1   line A: baseline, then B1, B2.  line B (after the early check): A1, A2.
#            early check: the baseline's first snapshot against the live run's checkpoint of the same step: stop if it fails
#            validity: the finished baseline within 0.005 of live.pt on unseen value error: stop if it is not
#   probes1  P1 (live.pt, every blank), P2 (baseline on the training sample), P3 (stage-1 arms), T0 (snapshots)
#   blitz    the simulated blitz arms of config/ab-arms-s8-blitz.yaml (protocol section 10): line A: NH_blitz4,
#            NQ_quarter_positions.  line B: NQ_quarter_games, NQ_blitz4
#   stage2   line A: E1, C1, A3 (if the trim rule keeps it).  line B: C2, D1 (if kept)
#   probes2  P3 for stage 2, the held-out games written since live.pt (`late`), every table again
# Stop it: touch $EV/STOP (the watcher ends every process within a minute). Status: $EV/logs/run.log.
set -u
B=$(cd "${1:?bundle dir}" && pwd)
CODE=$(cd "$(dirname "$0")/../.." && pwd)
source "$CODE/scripts/j3/lib.sh"
SID=$(ps -o sid= -p $$ | tr -d ' ')
trap 'kill_all' EXIT   # no arm outlives this script: without the watcher nothing would pause it when the memory runs hot
RUN=${RUN:-$HOME/riftforge/runs/epyc-3}; ARCH=${ARCH:-$HOME/shard-archive/epyc-3}
AB=$B/ab; mkdir -p "$AB/logs"
NTRAIN=$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))["files"]["train"]))' "$B/manifest.json")
INIT=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["init_step"])' "$B/manifest.json")
SNAP=$(( (NTRAIN + 15) / 16 ))
PHASES=${PHASES:-"ref stage1 probes1 blitz stage2 probes2"}
say "run-s8: bundle $B, code $CODE ($(git -C "$CODE" rev-parse --short HEAD)), $NTRAIN training files, snapshot every $SNAP, phases: $PHASES"
[ -e "$EV/STOPPED" ] && { say "a STOPPED file exists ($EV/STOPPED): remove it to run again"; exit 1; }
take_slot
until thermal_ok 74; do say "waiting for the thermal guard: $(tail -1 "$HOME/thermal-guard.log" | cut -c1-100)"; sleep 120; done

probe_score() {   # probe_score <threads> <ckpt> <name> <sets> [blanks]
  py "$1" -m riftzero.probe score --bundle "$B" --ckpt "$2" --name "$3" --sets "$4" --blank "${5:-none}" >> "$EV/logs/probe-$3.log" 2>&1 \
    || { say "probe score $3 $4 FAILED ($EV/logs/probe-$3.log)"; return 1; }
}
nearest_live() {   # nearest_live <step>: the linked live checkpoint nearest to it
  python3 - "$B/live-ckpts" "$1" <<'PY'
import os, re, sys
steps = sorted(int(m.group(1)) for f in os.listdir(sys.argv[1]) if (m := re.fullmatch(r"step_(\d+)\.pt", f)))
print(min(steps, key=lambda s: abs(s - int(sys.argv[2]))))
PY
}
step_of() { py 1 -c 'import sys, torch; print(int(torch.load(sys.argv[1], map_location="cpu", weights_only=False)["step"]))' "$1"; }
tables() { py 2 -m riftzero.probe_read all --bundle "$B" > "$EV/tables-$(date -u +%m%dT%H%M).md" 2>> "$EV/logs/run.log"; py 2 -m riftzero.probe_read armgames --bundle "$B" >> "$EV/logs/run.log" 2>&1; py 2 -m riftzero.probe pergame --bundle "$B" >> "$EV/logs/run.log" 2>&1; }

phase_ref() {
  if [ ! -f "$AB/live.npz" ]; then
    say "ref: scoring live.pt (riftzero.score, the arms file's reference)"
    py "$THREADS" -m riftzero.score --bundle "$B" --ckpt "$B/live.pt" --name live --out "$AB" --cpu --train-sample 0 > "$AB/logs/live.log" 2>&1 \
      || { stop_job "scoring live.pt failed ($AB/logs/live.log)"; return 1; }
    say "ref: $(tail -1 "$AB/logs/live.log")"
  fi
  [ -f "$B/probe/sets.json" ] || py 1 -m riftzero.probe sets --bundle "$B" >> "$EV/logs/run.log" 2>&1
  probe_score "$THREADS" "$B/init.pt" init test & local p1=$!
  probe_score "$THREADS" "$B/live.pt" live test & local p2=$!
  wait $p1 $p2
}

early_check() {   # the baseline's first snapshot against the live checkpoint of the same step
  local snap; snap=$(printf '%s/ckpt/baseline@f%05d.pt' "$AB" "$SNAP")
  if [ -f "$AB/early-check.json" ]; then say "early check: done already"; grep -q '"pass": true' "$AB/early-check.json"; return; fi
  while [ ! -f "$snap" ]; do
    [ -e "$EV/STOPPED" ] && return 1
    arm_done baseline && [ ! -f "$snap" ] && { say "early check: no snapshot $snap"; return 1; }
    sleep 30
  done
  local s ls; s=$(step_of "$snap"); ls=$(nearest_live "$s")
  say "early check: $(basename "$snap") at step $s against live step $ls"
  probe_score 6 "$snap" "$(basename "$snap" .pt)" test & local p1=$!
  probe_score 6 "$B/live-ckpts/step_$ls.pt" "live@$ls" test & local p2=$!
  wait $p1 $p2
  py 2 -m riftzero.probe_read early --bundle "$B" >> "$EV/logs/run.log" 2>&1
}

line_a1() {
  run_arm baseline || { stop_job "the baseline arm failed"; return 1; }
  summary
  if ! python3 -c 'import json,sys; v=json.load(open(sys.argv[1]))["validity"]; sys.exit(0 if v and v["v_mse_within"] else 3)' "$AB/summary.json"; then
    stop_job "validity: the baseline is not within 0.005 of live.pt on unseen value error (see $AB/summary.md): the harness is wrong, no arm counts"
    return 1
  fi
  say "validity: the baseline is within 0.005 of live.pt on unseen value error"
  run_arm B1_half_positions; run_arm B2_half_games
}
line_b1() { run_arm A1_vsf025; run_arm A2_q05; }

phase_stage1() {
  line_a1 & local pa=$!
  early_check & local pe=$!
  watch_until $pe || return 1
  if ! wait $pe; then stop_job "the early check failed (see $AB/early-check.json): the harness does not follow the live trainer"; return 1; fi
  say "early check passed: starting line B"
  line_b1 & local pb=$!
  watch_until $pa $pb || return 1
  summary
}

snap_scores() {   # snap_scores <threads> <arm>: every 4th snapshot of the arm on the test set; for the baseline also the live checkpoints
  local t=$1 arm=$2 k f s ls
  for k in 4 8 12; do
    f=$(printf '%s/ckpt/%s@f%05d.pt' "$AB" "$arm" $(( k * SNAP )))
    [ -f "$f" ] || continue
    probe_score "$t" "$f" "$(basename "$f" .pt)" test
    if [ "$arm" = baseline ]; then s=$(step_of "$f"); ls=$(nearest_live "$s"); probe_score "$t" "$B/live-ckpts/step_$ls.pt" "live@$ls" test; fi
  done
}

phase_probes1() {
  ( probe_score "$THREADS" "$B/live.pt" live twW,testW none,kn,cardid,cardid_text,allid,bf,hand,unseen,legend,grave,board
    for a in A1_vsf025 A2_q05 B1_half_positions B2_half_games; do [ -f "$AB/ckpt/$a.pt" ] && probe_score "$THREADS" "$AB/ckpt/$a.pt" "$a" test,twW none; done ) & local p1=$!
  ( probe_score "$THREADS" "$AB/ckpt/baseline.pt" baseline test,tw,twW,pw none
    snap_scores "$THREADS" baseline ) & local p2=$!
  watch_until $p1 $p2 || return 1
  tables
}

phase_blitz() {
  local af=$CODE/config/ab-arms-s8-blitz.yaml
  arm_done B2_half_games || say "blitz: B2_half_games is not scored: NH_blitz4 will have no reference in the summary"
  ( run_arm NH_blitz4 "$af"; run_arm NQ_quarter_positions "$af" ) & local pa=$!
  ( run_arm NQ_quarter_games "$af"; run_arm NQ_blitz4 "$af" ) & local pb=$!
  watch_until $pa $pb || return 1
  summary
  tables
}

phase_stage2() {
  local keep; keep=$(py 1 -m riftzero.probe_read trim --bundle "$B") || { stop_job "no trim decision (stage 1 summary missing)"; return 1; }
  echo "$keep" > "$AB/stage2-trim.json"; say "stage 2 trim: $(echo "$keep" | tr -d '\n' | cut -c1-600)"
  kept() { python3 -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1]))["run"].get(sys.argv[2]) else 1)' "$AB/stage2-trim.json" "$1"; }
  ( run_arm E1_hid0; run_arm C1_lr3e5; if kept A3_vsf025_q05; then run_arm A3_vsf025_q05; fi ) & local pa=$!
  ( run_arm C2_lr2e4; if kept D1_reuse3_vsf0125; then run_arm D1_reuse3_vsf0125; fi ) & local pb=$!
  watch_until $pa $pb || return 1
  summary
}

phase_probes2() {
  local until; until=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["t_live"] + 24 * 3600)' "$B/manifest.json")
  [ -d "$B/shards/late" ] || py 1 -m riftzero.probe late --bundle "$B" --run "$RUN" --shards-dir "$ARCH" --until "$until" >> "$EV/logs/run.log" 2>&1
  local arms=() a
  for a in baseline A1_vsf025 A2_q05 B1_half_positions B2_half_games E1_hid0 C1_lr3e5 C2_lr2e4 A3_vsf025_q05 D1_reuse3_vsf0125; do
    [ -f "$AB/ckpt/$a.pt" ] && arms+=("$a")
  done
  ( probe_score "$THREADS" "$B/live.pt" live late; probe_score "$THREADS" "$B/init.pt" init late
    for a in "${arms[@]:0:5}"; do probe_score "$THREADS" "$AB/ckpt/$a.pt" "$a" test,twW,late; done
    for a in NQ_quarter_games NQ_quarter_positions; do [ -f "$AB/ckpt/$a.pt" ] && probe_score "$THREADS" "$AB/ckpt/$a.pt" "$a" test,late; done ) & local p1=$!
  ( for a in "${arms[@]:5}"; do probe_score "$THREADS" "$AB/ckpt/$a.pt" "$a" test,twW,late; done
    for a in NQ_blitz4 NH_blitz4; do [ -f "$AB/ckpt/$a.pt" ] && probe_score "$THREADS" "$AB/ckpt/$a.pt" "$a" test,late; done
    for a in A1_vsf025 C1_lr3e5; do [ -f "$AB/ckpt/$a.pt" ] && snap_scores "$THREADS" "$a"; done ) & local p2=$!
  watch_until $p1 $p2 || return 1
  tables
}

for ph in $PHASES; do
  [ -e "$EV/STOPPED" ] && break
  say "phase $ph: start"
  "phase_$ph" || { say "phase $ph: ended with an error or a stop"; break; }
  say "phase $ph: done"
done
say "run-s8: finished ($( [ -e "$EV/STOPPED" ] && echo "STOPPED: $(tail -1 "$EV/STOPPED")" || echo "all phases ran" ))"
