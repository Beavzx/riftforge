#!/usr/bin/env bash
# S9: the value study after A1, unattended (docs/ai/value-s9-protocol.md is the protocol; this script is its order of work).
#   setsid nohup scripts/s9/run-s9.sh <bundle> > ~/riftforge-evidence/2026-12-27-s9-value/logs/master.out 2>&1 &
# from the FROZEN checkout (the code under test does not change while arms run). Everything is CPU, idle priority, at
# most 16 busy threads, under the heavy slot. Phases, each skipped when its outputs exist:
#   golden   on J3's mini bundle: two arms alone (riftzero.abtrain) and the three together (riftzero.abshare), 30 steps,
#            the same threads: the weights must be equal bit for bit, or nothing runs
#   train    the arms together on the same batches (one window in memory), THREADS threads each; meanwhile, on one
#            thread: the early check on the first snapshot (stop if it fails), then the snapshots on the test set
#   score    every finished arm on test, late and the in-window set; its 15/16 snapshot on test and late; what is left
#   tables   tools/s9-read.py tables
# Stop it: touch $EV/STOP (the watcher ends every process within a minute). Status: $EV/logs/run.log.
set -u
B=$(cd "${1:?bundle dir}" && pwd)
CODE=$(cd "$(dirname "$0")/../.." && pwd)
source "$CODE/scripts/s9/lib.sh"
SID=$(ps -o sid= -p $$ | tr -d ' ')
trap 'kill_all' EXIT   # no arm outlives this script: without the watcher nothing would pause it when the memory runs hot
AB=${AB:-$B/ab-s9}; PR=${PR:-$B/probe-s9}; ARMSF=$CODE/config/ab-arms-s9.yaml
ARMS=${ARMS:-S9_A1,S9_A1_q05,S9_vsf0125}
MINI=${MINI:-$HOME/riftforge-evidence/2026-12-23/j3-value/dev/mini}
mkdir -p "$AB/logs" "$PR"
NTRAIN=$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))["files"]["train"]))' "$B/manifest.json")
SNAP=$(( (NTRAIN + 15) / 16 ))
PHASES=${PHASES:-"golden train score tables"}
IFS=, read -r -a ARM_LIST <<<"$ARMS"
say "run-s9: bundle $B, code $CODE ($(cat "$CODE/COMMIT" 2>/dev/null || git -C "$CODE" rev-parse --short HEAD)), arms $ARMS, $THREADS threads each, snapshot every $SNAP files, phases: $PHASES"
[ -e "$EV/STOPPED" ] && { say "a STOPPED file exists ($EV/STOPPED): remove it to run again"; exit 1; }
take_slot
until thermal_ok 74; do say "waiting for the thermal guard: $(tail -1 "$HOME/thermal-guard.log" | cut -c1-100)"; sleep 120; done

probe_score() {   # probe_score <threads> <ckpt> <name> <sets>: skipped per set when the scores exist
  local t=$1 ck=$2 name=$3 s todo=()
  for s in ${4//,/ }; do [ -f "$PR/scores/$name/$s.none.npz" ] || todo+=("$s"); done
  [ ${#todo[@]} = 0 ] && return 0
  [ -f "$ck" ] || { say "probe score $name: no checkpoint $ck"; return 1; }
  py "$t" -m riftzero.probe score --bundle "$B" --ckpt "$ck" --name "$name" --sets "$(IFS=,; echo "${todo[*]}")" --out "$PR" >> "$EV/logs/probe-$name.log" 2>&1 \
    || { say "probe score $name ${todo[*]} FAILED ($EV/logs/probe-$name.log)"; return 1; }
}
snap_of() { printf '%s/ckpt/%s@f%05d.pt' "$AB" "$1" $(( $2 * SNAP )); }
tables() { py 2 "$CODE/tools/s9-read.py" tables "$B" > "$EV/tables-$(date -u +%m%dT%H%M).md" 2>> "$EV/logs/run.log" && cp "$(ls -t "$EV"/tables-*.md | head -1)" "$EV/tables.md"; }

phase_golden() {
  local G=$EV/golden
  if [ -f "$G/result.txt" ]; then say "golden: done already: $(cat "$G/result.txt")"; grep -q '^EQUAL' "$G/result.txt"; return; fi
  [ -d "$MINI" ] || { stop_job "golden: no mini bundle $MINI"; return 1; }
  rm -rf "$G"; mkdir -p "$G"
  local a pids=()
  for a in S9_A1 S9_A1_q05; do
    py "$THREADS" -m riftzero.abtrain --bundle "$MINI" --arms "$ARMSF" --arm "$a" --cpu --out "$G/alone" --max-steps 30 --no-score \
      --snap-files 10 --log-every 10 > "$G/alone-$a.log" 2>&1 &
    pids+=($!)
  done
  wait "${pids[@]}"
  py 1 -m riftzero.abshare --bundle "$MINI" --arms "$ARMSF" --only "$ARMS" --out "$G/shared" --threads "$THREADS" --max-steps 30 --no-score \
    --snap-files 10 --log-every 10 > "$G/shared.log" 2>&1
  py 1 - "$G" > "$G/result.txt" 2>&1 <<'PY'
import sys, torch
from pathlib import Path
g = Path(sys.argv[1]); bad = []; n = 0
for p in sorted((g / "alone" / "ckpt").glob("*.pt")):
    q = g / "shared" / "ckpt" / p.name
    if not q.exists():
        bad.append(f"{p.name}: missing in the shared run"); continue
    a = torch.load(p, map_location="cpu", weights_only=False); b = torch.load(q, map_location="cpu", weights_only=False)
    diff = [k for k in a["model"] if not torch.equal(a["model"][k], b["model"][k])]
    if diff or a["step"] != b["step"] or sorted(a["model"]) != sorted(b["model"]):
        bad.append(f"{p.name}: {len(diff)} tensors differ")
    n += 1
print(("EQUAL" if not bad and n >= 2 else "DIFFERENT") + f": {n} checkpoints compared (two arms alone against the same arms in the shared run)" + ("; " + "; ".join(bad) if bad else ""))
PY
  say "golden: $(cat "$G/result.txt")"
  grep -q '^EQUAL' "$G/result.txt" || { stop_job "golden: the shared run does not train the weights the arm trains alone"; return 1; }
}

early() {   # exit 3 of the tool is a failed check and stops the job; any other error is reported and the job goes on
  py 1 "$CODE/tools/s9-read.py" early "$B" >> "$EV/logs/run.log" 2>&1; local rc=$?
  if [ $rc = 3 ]; then stop_job "the early check failed (see $AB/early-check.json): the harness does not train A1 as J3's CPU run did"; return 1; fi
  [ $rc = 0 ] || say "early check: the tool ended with code $rc (not a failed check; see the lines above in run.log)"
  return 0
}

side() {   # on one thread while the arms train: the early check, then the snapshots on the test set
  local first; first=$(snap_of S9_A1 1)
  while [ ! -f "$first" ]; do { [ -e "$EV/STOPPED" ] || [ -e "$EV/train-ended" ]; } && return 0; sleep 60; done
  early || return 1          # the weights' part, at once
  probe_score 1 "$B/ab/ckpt/A1_vsf025@f$(printf %05d "$SNAP").pt" "J3cpu_A1@f$(printf %05d "$SNAP")" test
  probe_score 1 "$first" "S9_A1@f$(printf %05d "$SNAP")" test
  early || return 1          # with the unseen value error
  say "early check: done ($(python3 -c 'import json,sys; e=json.load(open(sys.argv[1])); print("pass" if e["pass"] else "FAIL", "complete" if e["complete"] else "weights only")' "$AB/early-check.json" 2>/dev/null))"
  local k a f
  for k in 4 8 12; do
    for a in "${ARM_LIST[@]}"; do
      f=$(snap_of "$a" "$k")
      while [ ! -f "$f" ]; do { [ -e "$EV/STOPPED" ] || [ -e "$EV/train-ended" ]; } && return 0; sleep 60; done
      [ -e "$EV/train-ended" ] && return 0
      probe_score 1 "$f" "$(basename "$f" .pt)" test
    done
  done
}

phase_train() {
  rm -f "$EV/train-ended"
  local missing=0 a
  for a in "${ARM_LIST[@]}"; do [ -f "$AB/ckpt/$a.pt" ] || missing=1; done
  if [ $missing = 0 ]; then say "train: every arm has its checkpoint already"; touch "$EV/train-ended"; return 0; fi
  say "train: $ARMS together ($THREADS threads each)"
  local t0; t0=$(date +%s)
  py 1 -m riftzero.abshare --bundle "$B" --arms "$ARMSF" --only "$ARMS" --out "$AB" --threads "$THREADS" --snap-files "$SNAP" \
    --dose-log --log-every 250 --no-score > "$AB/logs/feeder.log" 2>&1 & local pt=$!
  side & local ps=$!
  watch_until $pt || { touch "$EV/train-ended"; return 1; }
  wait $pt; local rc=$?
  touch "$EV/train-ended"
  say "train: ended with code $rc after $(( ($(date +%s) - t0) / 60 )) min: $(tail -1 "$AB/logs/feeder.log" | cut -c1-200)"
  watch_until $ps || return 1
  for a in "${ARM_LIST[@]}"; do
    [ -f "$AB/ckpt/$a.pt" ] && say "$a: $(grep 'steps on' "$AB/logs/$a.log" | tail -1 | sed 's/^\[abtrain\] //')" || say "$a: NO final checkpoint ($AB/logs/$a.log: $(tail -1 "$AB/logs/$a.log" | cut -c1-200))"
  done
  [ -f "$AB/ckpt/S9_A1.pt" ] || { stop_job "the S9 A1 did not finish: there is nothing to read the arms against"; return 1; }
}

phase_score() {
  local a pids=()
  for a in "${ARM_LIST[@]}"; do
    ( [ -f "$AB/ckpt/$a.pt" ] || exit 0
      probe_score "$THREADS" "$AB/ckpt/$a.pt" "$a" test,late,twW
      f=$(snap_of "$a" 15); probe_score "$THREADS" "$f" "$(basename "$f" .pt)" test,late
      for k in 4 8 12; do f=$(snap_of "$a" "$k"); probe_score "$THREADS" "$f" "$(basename "$f" .pt)" test; done ) & pids+=($!)
  done
  watch_until "${pids[@]}" || return 1
}

phase_tables() { tables; say "tables: $EV/tables.md"; }

for ph in $PHASES; do
  [ -e "$EV/STOPPED" ] && break
  say "phase $ph: start"
  "phase_$ph" || { say "phase $ph: ended with an error or a stop"; break; }
  say "phase $ph: done"
done
say "run-s9: finished ($( [ -e "$EV/STOPPED" ] && echo "STOPPED: $(tail -1 "$EV/STOPPED")" || echo "all phases ran" ))"
