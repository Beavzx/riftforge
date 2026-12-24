#!/usr/bin/env bash
# On the training box: pack an offline A/B bundle of a run for scripts/ab-train.sh on the home PC (epyc-3 spec §5.4,
# docs/runs/home-e3-ab-2026-11-30.md). Read-only on the run directory.
#
#   tools/make-ab-bundle.sh runs/epyc-2 [--train-hours 5] [--pre-hours 2] [--live-step N] [--backfill-aux]
#                           [--out ~/handoff] [--no-tar] [--compress] [--dry-run] [--start-margin-hours 2.5]
#                           [--shards-dir DIR] [--link] [--frozen-apart]
#
# --link: hard-link the shard files into the bundle instead of copying them (same file system; a shard file is never
# rewritten, the run only deletes old ones, so a link is as good as a copy and costs no disk or time). Falls back to a
# copy where a link is refused.
# --frozen-apart: the frozen held-out set goes to shards/frozen/ (manifest files.frozen) instead of into the test set,
# so the test set is only the ledger's files: games of the same days as the training games (the frozen set is the
# four-deck games of 2 December).
# The manifest also records each file's modification time (mtime: when the game file arrived), which a copy loses.
#
# --shards-dir DIR: take the shard files from DIR instead of <run>/shards (same file names and modification times: a
# hard-link archive of the run's shards, for a span longer than train.keepShardFiles keeps). Checkpoints, the trainer
# log, the ledger and the frozen set still come from the run.
# Contents of <out>/ab-<run>-<live step>/ (then tarred to <out>/ab-<run>-<live step>.tar[.zst]):
#   live.pt          the newest checkpoint (or --live-step): the reference the baseline arm must reproduce
#   init.pt          the newest checkpoint written at least --train-hours before live.pt: every arm starts here
#   shards/train/    shard files written between init.pt and live.pt (what the live trainer learnt from in between)
#   shards/pre/      --pre-hours of shard files before init.pt (positions the live window held at init.pt)
#   shards/test/     hash-held-out shard files (crc32(name) % train.holdoutEvery == 0) that no checkpoint trained on, and
#                    the frozen held-out set (holdout/): whole unseen games. Which hash-picked files count as unseen:
#                    1. the ones in the live checkpoint's hold-out ledger (state "held_shards", python/riftzero/train.py
#                       held_ledger): the trainer held them out when they were new and has kept them out since;
#                    2. of the rest, only files written at least --start-margin-hours after the LAST trainer start
#                       (logs/trainer.log "===== start"). A file that was on disk at a trainer start is not used: a
#                       trainer from before the ledger (fix of 2026-12-21) pushed the held-out files on disk into the
#                       replay window at every start (the leak in dataset.py is_holdout) and left no record of which.
#                       A file that arrived within the margin after a start was trained on as well (the trainer holds
#                       files out only after holdoutAfterPositions).
#                    Hash-picked files that fail both stay training data (train / pre, by their time)
#   config.json resolved.json schema.json card_index.json card_static.f32, manifest.json (file lists in arrival order,
#   sha256 of the checkpoints, counts), and schema-v2.json + card_static-v2.f32 from this checkout's python/riftnet/
#   when they exist (the v2 static card table for the text-embedding arms)
# --backfill-aux writes every shard as shard v2 with approximate aux labels (tools/backfill-aux.py) instead of copying.
# Size: ~36 KB per position (epyc-2: ~111k positions/h, so 5 h of training shards is ~20 GB); --compress uses zstd.
set -euo pipefail
cd "$(dirname "$0")/.."
RUN=${1:?run dir}; shift
TRAIN_H=5; PRE_H=2; LIVE=""; BACKFILL=""; OUT="$HOME/handoff"; TAR=1; ZST=""; DRY=""; MARGIN=2.5; SHARDS=""; LINK=""; FZ_APART=""
while [ $# -gt 0 ]; do
  case "$1" in
    --train-hours) TRAIN_H=$2; shift 2;; --pre-hours) PRE_H=$2; shift 2;; --live-step) LIVE=$2; shift 2;;
    --backfill-aux) BACKFILL=1; shift;; --out) OUT=$2; shift 2;; --no-tar) TAR=""; shift;; --compress) ZST=1; shift;;
    --dry-run) DRY=1; shift;; --start-margin-hours) MARGIN=$2; shift 2;; --shards-dir) SHARDS=$2; shift 2;;
    --link) LINK=1; shift;; --frozen-apart) FZ_APART=1; shift;;
    *) echo "unknown option $1"; exit 1;;
  esac
done
# the interpreter: RIFTFORGE_PYTHON if set, else this checkout's .venv, else python3. It needs torch to read the hold-out
# ledger from the live checkpoint; without torch the ledger is ignored (a note on stderr) and only the time rule is used
PY=${RIFTFORGE_PYTHON:-.venv/bin/python}; [ -x "$PY" ] || PY=python3
RUN=$(cd "$RUN" && pwd)
NAME=$(basename "$RUN")
if [ -n "$SHARDS" ]; then SHARDS=$(cd "${SHARDS/#\~/$HOME}" && pwd); else SHARDS="$RUN/shards"; fi
mkdir -p "$OUT"
PLAN=$(mktemp)
trap 'rm -f "$PLAN"' EXIT
# selection (python: mtimes, the held-out hash, trainer starts)
"$PY" - "$RUN" "$TRAIN_H" "$PRE_H" "$LIVE" "$MARGIN" "$SHARDS" > "$PLAN" <<'EOF'
import json, os, re, sys, time, zlib
from pathlib import Path
run, train_h, pre_h, live_arg, margin = Path(sys.argv[1]), float(sys.argv[2]), float(sys.argv[3]), sys.argv[4], float(sys.argv[5])
shards_dir = Path(sys.argv[6])
cfg = json.loads((run / "config.json").read_text())
every = int(cfg["train"].get("holdoutEvery", 0) or 0)
ck = {int(m.group(1)): p for p in (run / "ckpt").glob("step_*.pt") if (m := re.fullmatch(r"step_(\d+)\.pt", p.name))}
if not ck:
    sys.exit("no checkpoints in ckpt/")
live = int(live_arg) if live_arg else max(ck)
if live not in ck:
    sys.exit(f"no ckpt/step_{live}.pt")
t_live = ck[live].stat().st_mtime
older = [(p.stat().st_mtime, s) for s, p in ck.items() if p.stat().st_mtime <= t_live - train_h * 3600]
if not older:
    sys.exit(f"no checkpoint {train_h} h older than step {live} (keepCheckpoints too small? use --train-hours)")
t_init, init = max(older)
starts = []
log = run / "logs" / "trainer.log"
if log.exists():
    for line in log.read_text(errors="replace").splitlines():
        m = re.match(r"===== start (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)", line)
        if m:
            starts.append(time.mktime(time.strptime(m.group(1), "%Y-%m-%d %H:%M:%S")))
def ledger_of(path):
    """The checkpoint's hold-out ledger (train.py held_ledger: state["held_shards"], valid only while its stamp
    "held_shards_at" equals the state's sample count), or None."""
    try:
        import torch
        st = torch.load(path, map_location="cpu", weights_only=False).get("state") or {}
    except Exception as e:   # no torch here, or not a checkpoint: fall back to the time rule alone
        print(f"note: no hold-out ledger read from {path.name} ({type(e).__name__}: {e})", file=sys.stderr)
        return None
    if "held_shards" not in st or st.get("held_shards_at") != st.get("samples"):
        return None
    return set(st["held_shards"])
ledger = ledger_of(ck[live])
def held(name, t):
    if not every or zlib.crc32(name.encode()) % every:
        return False
    if ledger is not None and name in ledger:
        return True    # the trainer's own record: held out when new, never in the window since
    # no record: unseen only if no trainer start could have trained on it (it was not on disk at any start, and did not
    # arrive in the margin after one, while the trainer was not holding files out yet)
    return not any(t < s + margin * 3600 for s in starts)
files = sorted(((p.stat().st_mtime, p.name) for p in shards_dir.glob("*.rfs")))
plan = {"train": [], "pre": [], "test": [], "frozen": []}
mtime = {n: t for t, n in files}
for t, n in files:
    if held(n, t):
        if t <= t_live:
            plan["test"].append(n)
    elif t_init < t <= t_live:
        plan["train"].append(n)
    elif t_init - pre_h * 3600 < t <= t_init:
        plan["pre"].append(n)
fz = run / "holdout"
if fz.exists():
    seen = set(plan["test"])
    for p in sorted(fz.glob("*.rfs")):
        orig = p.name.split("-", 1)[1] if "-" in p.name else p.name
        if orig not in seen:
            plan["frozen"].append(p.name)
print(json.dumps({"live": live, "init": init, "t_live": t_live, "t_init": t_init, "starts": starts, "shards_dir": str(shards_dir),
                  "ledger": None if ledger is None else len(ledger),
                  "test_from_ledger": sum(1 for n in plan["test"] if ledger is not None and n in ledger),
                  "mtime": {k: [mtime[n] for n in plan[k]] for k in ("train", "pre", "test")}, **plan}))
EOF
read -r LIVE_STEP INIT_STEP NTR NPRE NTEST NFZ < <("$PY" -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["live"], d["init"], len(d["train"]), len(d["pre"]), len(d["test"]), len(d["frozen"]))' "$PLAN")
BYTES=$("$PY" -c 'import json,os,sys; d=json.load(open(sys.argv[1])); r=sys.argv[2]; s=sys.argv[3]; print(sum(os.path.getsize(f"{s}/{n}") for k in ("train","pre","test") for n in d[k]) + sum(os.path.getsize(f"{r}/holdout/{n}") for n in d["frozen"]))' "$PLAN" "$RUN" "$SHARDS")
LEDGER=$("$PY" -c 'import json,sys; d=json.load(open(sys.argv[1])); print("no hold-out ledger in the live checkpoint: unseen files by the time rule only" if d["ledger"] is None else "%d of the test files are in the hold-out ledger (%d names)" % (d["test_from_ledger"], d["ledger"]))' "$PLAN")
echo "run $NAME: init step $INIT_STEP -> live step $LIVE_STEP; shard files: train $NTR, pre $NPRE, test $NTEST (+ frozen $NFZ); $(( BYTES / 1000000 )) MB"
echo "  $LEDGER"
[ -n "$DRY" ] && exit 0
[ "$NTR" -gt 0 ] || { echo "no training shards between init and live"; exit 1; }
[ "$NTEST" -gt 0 ] || [ "$NFZ" -gt 0 ] || { echo "no held-out test files"; exit 1; }
B="$OUT/ab-$NAME-$LIVE_STEP"
[ -e "$B" ] && { echo "$B exists"; exit 1; }
mkdir -p "$B/shards/train" "$B/shards/pre" "$B/shards/test"
[ -n "$FZ_APART" ] && mkdir -p "$B/shards/frozen"
cp "$RUN/ckpt/step_$INIT_STEP.pt" "$B/init.pt"; cp "$RUN/ckpt/step_$LIVE_STEP.pt" "$B/live.pt"
for f in config.json resolved.json schema.json card_index.json card_static.f32; do [ -e "$RUN/$f" ] && cp "$RUN/$f" "$B/"; done
[ -e python/riftnet/schema-v2.json ] && [ -e python/riftnet/card_table-v2.f32 ] && {
  cp python/riftnet/schema-v2.json "$B/schema-v2.json"; cp python/riftnet/card_table-v2.f32 "$B/card_static-v2.f32"; }
"$PY" - "$PLAN" "$RUN" "$B" "${BACKFILL:-}" "${LINK:-}" "${FZ_APART:-}" <<'EOF'
import hashlib, json, os, shutil, subprocess, sys, time
from pathlib import Path
plan, run, b, backfill = json.load(open(sys.argv[1])), Path(sys.argv[2]), Path(sys.argv[3]), bool(sys.argv[4])
link, fz_apart = bool(sys.argv[5]), bool(sys.argv[6])
if fz_apart:
    names = {"train": plan["train"], "pre": plan["pre"], "test": plan["test"], "frozen": [f"frozen-{n}" for n in plan["frozen"]]}
else:
    names = {"train": plan["train"], "pre": plan["pre"], "test": plan["test"] + [f"frozen-{n}" for n in plan["frozen"]]}
src = lambda part, n: run / "holdout" / n[len("frozen-"):] if n.startswith("frozen-") else Path(plan["shards_dir"]) / n
def put(a, z):
    if link:
        try:
            os.link(a, z)
            return
        except OSError:
            pass
    shutil.copyfile(a, z)
for part, ns in names.items():
    for n in ns:
        put(src(part, n), b / "shards" / part / n)
if backfill:   # rewrite each part as shard v2 with approximate aux labels; game ids unique across the bundle
    gid = 0
    for part in ("pre", "train", "test"):
        d, tmp = b / "shards" / part, b / "shards" / f".{part}.v2"
        r = subprocess.run([sys.executable, "tools/backfill-aux.py", "--schema", str(b / "schema.json"), "--out", str(tmp),
                            "--game-id-base", str(gid), str(d)], check=True, capture_output=True, text=True,
                           env={**os.environ, "PYTHONPATH": "python"})
        print(r.stdout.strip())
        gid += int(r.stdout.split(" games")[0].rsplit(" ", 1)[1]) + 1
        shutil.rmtree(d); tmp.rename(d)
sha = lambda p: hashlib.sha256(p.read_bytes()).hexdigest()
try:
    commit = subprocess.run(["git", "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
except OSError:
    commit = ""
man = {"run": run.name, "made": time.strftime("%Y-%m-%d %H:%M:%S"), "commit": commit, "live_step": plan["live"],
       "init_step": plan["init"], "t_live": plan["t_live"], "t_init": plan["t_init"], "trainer_starts": plan["starts"],
       "holdout_ledger": plan["ledger"], "test_from_ledger": plan["test_from_ledger"], "shards_dir": plan["shards_dir"],
       "backfill_aux": backfill, "files": names, "mtime": plan.get("mtime"), "linked": link, "sha256": {"init.pt": sha(b / "init.pt"), "live.pt": sha(b / "live.pt")}}
(b / "manifest.json").write_text(json.dumps(man, indent=1))
EOF
echo "bundle: $B"
if [ -n "$TAR" ]; then
  if [ -n "$ZST" ]; then tar -C "$OUT" -I 'zstd -T0 -3' -cf "$B.tar.zst" "$(basename "$B")" && rm -rf "$B" && ls -la "$B.tar.zst"
  else tar -C "$OUT" -cf "$B.tar" "$(basename "$B")" && rm -rf "$B" && ls -la "$B.tar"; fi
fi
