#!/usr/bin/env bash
# The pre-merge gate: one set of checks for every branch, one summary table, exit code 0 only if every check passed.
#
#   scripts/premerge.sh <branch> [--engine-change] [--schema-change] [--full] [--merged] [--only a,b] [--skip a,b]
#                                [--keep] [--detach]
#
# It never touches the checkout it is started from, or the branch: it makes its own detached worktrees of the branch
# tip and of the merge base with main under $PREMERGE_TMP (default ~/riftforge-premerge), links node_modules and .venv
# from the main checkout, runs the checks there and removes the worktrees afterwards (--keep leaves them).
# Logs and the table go to ~/riftforge-evidence/<UTC date>/premerge-<branch>/ (summary.md, one log per check).
#
# Checks, in this order (names for --only / --skip):
#   merge        the branch merges into main without conflicts (git merge-tree; nothing is merged)
#   tsc          npx tsc -p . (on errors it is run at the merge base as well: FAIL(base) when every error is there too)
#   suite-1..4   the test suite in four parts, the same files as `npm test`: 1 = rules, basics, conformance, puzzles,
#                riftjudge; 2 = cards; 3 = ai; 4 = everything else. A part that fails is rerun file by file at the
#                merge base, so the table says whether the failure is the branch's or was there before it.
#   pytest       python -m pytest python/tests
#   fuzz         tools/fuzz.ts, 900 games on a seed of its own: no hard failure signature and no signature the tree
#                has no record of. A signature that fails this is replayed on its seed at the merge base: FAIL(base)
#                when the merge base shows it too (the seed found it; the branch did not make it).
#   perf-golden  tools/perf-golden.sh: recorded at the merge base, checked at the tip (every engine and self-play game
#                hash identical). The recording of a commit is kept in ~/riftforge-evidence/premerge-baselines and
#                used again (the games are deterministic); --full records it afresh. A branch that changes engine behaviour on purpose passes --engine-change: the check
#                then reports how many hashes changed and does not fail on them.
#   identity     every identity or golden test in the tree (tests/**/*identity*.test.ts, *golden*.test.ts and test
#                files that read a *golden* fixture), and tools/perf-identity.sh when both the merge base and the tip
#                have it (needs PREMERGE_RUN, a run directory with resolved.json)
#   leak         tests/ai/encode/leak.test.ts
#   schema       tools/encode-schema.ts regenerates exactly the committed python/riftnet schema and card tables, and
#                the schema hashes (v1 and v2) are those of the merge base; a branch that changes the encoder on
#                purpose passes --schema-change (old checkpoints then no longer load)
#   changelog    a note, never a failure: whether the branch adds docs/changes/<date>-<name>.md
#
# perf-golden and the schema regeneration are skipped as "same inputs" when no file under src/, data/, decks/ or
# tests/fixtures/, no TypeScript or shell file under tools/, nor package.json or tsconfig.json, differs between the
# merge base and the tip (the hashes cannot differ then); --full runs them anyway.
# --merged tests the merge result (main with the branch merged in, uncommitted, in the temporary worktree) instead of
# the branch tip; the baseline of perf-golden and schema is then main.
# --detach starts the gate in the background (setsid) and returns; the table appears in summary.md.
#
# Limits: J processes at a time (default 4), everything at nice 19, a time limit on every check, and no GPU (it is
# hidden from every check: CUDA_VISIBLE_DEVICES=""). On the EPYC it does not start a heavy check while the thermal
# guard is missing or DDR5 is at 74 °C or more (house rule 2).
# Env: J, FUZZ_GAMES (900), FUZZ_SEED, SP / EG (perf-golden's game counts: 64 / 600), PREMERGE_TMP, PREMERGE_RUN,
#      EVIDENCE_ROOT, MAIN_BRANCH (main), PREMERGE_GPU=1 (let the checks see the GPU).
# Exit code: 0 every check passed; 1 a check failed because of the branch; 2 the only failures are ones the merge
# base has too (FAIL(base): tsc errors, failing test files or fuzz signatures that are the same there); 3 nothing failed but a check
# was left out or could not run.
set -uo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
. "$here/scripts/lib/box.sh"
# bash reads a script while it runs it: the whole gate is one function, so editing this file during a run (a gate
# takes most of an hour) cannot change that run
gate() {
branch=""; only=""; skip=""; full=0; engine_change=0; schema_change=0; merged=0; keep=0; detach=0
args=("$@")
while [ $# -gt 0 ]; do
  case "$1" in
    --only) only=",$2,"; shift 2 ;;
    --skip) skip=",$2,"; shift 2 ;;
    --full) full=1; shift ;;
    --engine-change) engine_change=1; shift ;;
    --schema-change) schema_change=1; shift ;;
    --merged) merged=1; shift ;;
    --keep) keep=1; shift ;;
    --detach) detach=1; shift ;;
    -h|--help) awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    -*) echo "unknown option $1" >&2; exit 64 ;;
    *) [ -z "$branch" ] || { echo "one branch at a time" >&2; exit 64; }; branch=$1; shift ;;
  esac
done
[ -n "$branch" ] || { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0" | head -n 4; exit 64; }
J=${J:-4}; FUZZ_GAMES=${FUZZ_GAMES:-900}; MAIN_BRANCH=${MAIN_BRANCH:-main}
# no check may land on the live run's card (8 GB, shared by the trainer and the inference servers): the GPU is hidden
# from everything the gate starts unless PREMERGE_GPU=1
[ "${PREMERGE_GPU:-0}" = 1 ] || export CUDA_VISIBLE_DEVICES=""
main=$(main_checkout "$here")
tip_sha=$(git -C "$here" rev-parse --verify --quiet "$branch^{commit}") || { echo "no such branch or commit: $branch" >&2; exit 64; }
main_sha=$(git -C "$here" rev-parse --verify --quiet "$MAIN_BRANCH^{commit}") || { echo "no branch $MAIN_BRANCH" >&2; exit 64; }
base_sha=$(git -C "$here" merge-base "$main_sha" "$tip_sha") || { echo "$branch has no common commit with $MAIN_BRANCH" >&2; exit 64; }
safe=$(tr -c 'A-Za-z0-9._-' '-' <<<"$branch" | sed 's/-*$//')
out="${EVIDENCE_ROOT:-$HOME/riftforge-evidence}/$(date -u +%F)/premerge-$safe"
mkdir -p "$out"

if [ "$detach" = 1 ]; then
  rest=(); for a in "${args[@]}"; do [ "$a" = --detach ] || rest+=("$a"); done
  setsid nohup "$0" "${rest[@]}" > "$out/run.log" 2>&1 < /dev/null &
  echo "detached (pid $!): the table will be in $out/summary.md, progress in $out/run.log"
  exit 0
fi

tmp="${PREMERGE_TMP:-$HOME/riftforge-premerge}/$safe-$$"
tip="$tmp/tip"; base="$tmp/base"
[ "$merged" = 1 ] && ref_sha=$main_sha || ref_sha=$base_sha       # what the tree under test is compared with
refname=$([ "$merged" = 1 ] && echo "$MAIN_BRANCH" || echo "the merge base")
names=(); stats=(); secs=(); notes=()
record() { names+=("$1"); stats+=("$2"); secs+=("$3"); notes+=("$4"); printf '%s  %-12s %-9s %5ss  %s\n' "$(date -u +%T)" "$1" "$2" "$3" "$4"; }
wanted() { [[ -z "$only" || "$only" == *",$1,"* ]] && [[ "$skip" != *",$1,"* ]]; }
cleanup() {
  [ "$keep" = 1 ] && { echo "kept: $tmp"; return; }
  for w in "$tip" "$base"; do [ -d "$w" ] && git -C "$here" worktree remove --force "$w" >/dev/null 2>&1; done
  rm -rf "$tmp"; git -C "$here" worktree prune >/dev/null 2>&1
  rmdir "$(dirname "$tmp")" 2>/dev/null || true
}
trap cleanup EXIT
trap 'echo "interrupted"; [ -n "$child" ] && kill -TERM "$child" 2>/dev/null; exit 130' INT TERM

tree() {   # tree <dir> <sha>: a detached worktree with the main checkout's node_modules and .venv
  [ -d "$1" ] && return 0
  mkdir -p "$(dirname "$1")"
  git -C "$here" worktree add --quiet --detach "$1" "$2" || return 1
  ln -s "$main/node_modules" "$1/node_modules"
  [ -d "$main/.venv" ] && ln -s "$main/.venv" "$1/.venv"
  return 0
}
base_tree() { tree "$base" "$ref_sha"; }   # the tree the branch is compared with: the merge base, or main with --merged
PYBIN() { if [ -x "$tip/.venv/bin/python" ]; then echo "$tip/.venv/bin/python"; else echo python3; fi; }
# run <name> <minutes> <dir> <command...>: the command at nice 19 with a time limit, output to $out/<name>.log
# It runs in the background and is waited for, so an interrupt of the gate is acted on at once: the trap ends the
# check (timeout passes the signal to everything the check started) and the worktrees are removed.
child=""
run() {
  local name=$1 tmo=$2 dir=$3 rc; shift 3
  ( cd "$dir" && exec timeout "${tmo}m" nice -n 19 "$@" ) >> "$out/$name.log" 2>&1 &
  child=$!; wait "$child"; rc=$?; child=""
  return "$rc"
}
last() { grep -v '^\s*$' "$out/$1.log" 2>/dev/null | tail -n 1 | cut -c1-110; }
heavy_ok() { local why; why=$(thermal_ok) || { record "$1" "NOT RUN" 0 "$why"; return 1; }; return 0; }
changed_inputs() { ! git -C "$here" diff --quiet "$ref_sha" "$tested_sha" -- src data decks 'tools/*.ts' 'tools/*.mjs' 'tools/*.sh' tests/fixtures package.json tsconfig.json 2>/dev/null; }

echo "premerge: $branch ($(git -C "$here" log -1 --format=%h "$tip_sha")) against $MAIN_BRANCH ($(git -C "$here" log -1 --format=%h "$main_sha")), merge base $(git -C "$here" log -1 --format=%h "$base_sha"); J=$J; logs in $out"
rm -f "$out"/*.log.tmp; for f in "$out"/*.log; do [ -e "$f" ] && [ "$(basename "$f")" != run.log ] && rm -f "$f"; done

# ---- merge
t0=$(date +%s)
behind=$(git -C "$here" rev-list --count "$base_sha..$main_sha")
ahead=$(git -C "$here" rev-list --count "$base_sha..$tip_sha")
merge_ok=1
if wanted merge; then
  if git -C "$here" merge-tree --write-tree --name-only "$main_sha" "$tip_sha" > "$out/merge.log" 2>&1; then
    note="no conflicts; $ahead commit(s) on the branch, $MAIN_BRANCH is $behind commit(s) past the merge base"
    [ "$behind" -gt 0 ] && [ "$merged" = 0 ] && note="$note (the checks below test the branch tip, not the merge result: --merged does)"
    record merge PASS $(( $(date +%s) - t0 )) "$note"
  else
    merge_ok=0
    record merge FAIL $(( $(date +%s) - t0 )) "conflicts in: $(sed -n '2,$p' "$out/merge.log" | grep -v '^$' | grep -v -e '^Auto-merging' -e '^CONFLICT' | head -6 | tr '\n' ' ')"
  fi
else record merge SKIPPED 0 "left out"; fi

# ---- the tree under test
tested_sha=$tip_sha
setup_ok=1
if [ "$merged" = 1 ]; then
  if [ "$merge_ok" = 1 ] && tree "$tip" "$main_sha" && git -C "$tip" merge --quiet --no-commit --no-ff "$tip_sha" >> "$out/merge.log" 2>&1; then
    tested_sha=$(git -C "$tip" write-tree)
  else setup_ok=0; fi
else
  tree "$tip" "$tip_sha" || setup_ok=0
fi
if [ "$setup_ok" = 0 ]; then
  for n in tsc suite-1 suite-2 suite-3 suite-4 pytest fuzz perf-golden identity leak schema; do record "$n" "NOT RUN" 0 "the tree under test could not be made"; done
else

# ---- tsc
if wanted tsc; then
  t0=$(date +%s)
  if run tsc 20 "$tip" npx tsc -p .; then record tsc PASS $(( $(date +%s) - t0 )) "clean"
  else
    # the same errors at the baseline? (compared without line numbers, which move when a file is edited)
    errs() { grep 'error TS' "$1" 2>/dev/null | sed -E 's/\([0-9]+,[0-9]+\)//' | sort -u; }
    n=$(grep -c 'error TS' "$out/tsc.log"); st=FAIL; note="$n error(s); first: $(grep -m1 'error TS' "$out/tsc.log" | cut -c1-90)"
    if [ "$n" -gt 0 ] && base_tree; then
      run tsc-base 20 "$base" npx tsc -p .
      new=$(comm -23 <(errs "$out/tsc.log") <(errs "$out/tsc-base.log") | wc -l)
      if [ "$new" = 0 ]; then st="FAIL(base)"; note="$n error(s), all of them at $refname too; first: $(grep -m1 'error TS' "$out/tsc.log" | cut -c1-90)"
      else note="$n error(s), $new of them not at $refname; first new: $(comm -23 <(errs "$out/tsc.log") <(errs "$out/tsc-base.log") | head -n 1 | cut -c1-90)"; fi
    fi
    record tsc "$st" $(( $(date +%s) - t0 )) "$note"
  fi
else record tsc SKIPPED 0 "left out"; fi

# ---- the suite in four parts
mapfile -t all_tests < <(cd "$tip" && find tests -name '*.test.ts' | sort)
part_of() { case "$1" in tests/rules/*|tests/basics/*|tests/conformance/*|tests/puzzles/*|tests/riftjudge/*) echo 1 ;; tests/cards/*) echo 2 ;; tests/ai/*) echo 3 ;; *) echo 4 ;; esac; }
counts() { local f=$1 k; for k in tests pass fail; do printf '%s %s, ' "$k" "$(grep -E "^(ℹ|#) $k [0-9]+" "$f" | tail -n 1 | grep -o '[0-9]*$' || echo '?')"; done | sed 's/, $//'; }
for p in 1 2 3 4; do
  name="suite-$p"
  if ! wanted "$name"; then record "$name" SKIPPED 0 "left out"; continue; fi
  files=(); for f in "${all_tests[@]}"; do [ "$(part_of "$f")" = "$p" ] && files+=("$f"); done
  [ "${#files[@]}" -gt 0 ] || { record "$name" PASS 0 "no test files in this part"; continue; }
  heavy_ok "$name" || continue
  t0=$(date +%s)
  if run "$name" 60 "$tip" node --import tsx --test --test-reporter=spec --test-concurrency="$J" "${files[@]}"; then
    record "$name" PASS $(( $(date +%s) - t0 )) "${#files[@]} files; $(counts "$out/$name.log")"
  else
    rc=$?
    # the reporter names the place of every failing test as <file>:<line>:<column>
    mapfile -t bad < <(grep -o -E 'tests/[A-Za-z0-9_./-]+\.test\.ts:[0-9]+:[0-9]+' "$out/$name.log" | sed 's/:[0-9]*:[0-9]*$//' | sort -u | head -n 25)
    note="${#files[@]} files; $(counts "$out/$name.log")"
    [ "$rc" = 124 ] && note="$note; stopped at the 60-minute limit"
    st=FAIL
    if [ "${#bad[@]}" -gt 0 ] && base_tree; then
      # the same files at the baseline: a failure that is there too is not the branch's
      there=(); for f in "${bad[@]}"; do [ -f "$base/$f" ] && there+=("$f"); done
      also=0
      if [ "${#there[@]}" -gt 0 ]; then
        run "$name-base" 30 "$base" node --import tsx --test --test-reporter=spec --test-concurrency="$J" "${there[@]}"
        for f in "${there[@]}"; do grep -q -E "$f:[0-9]+:[0-9]+" "$out/$name-base.log" && also=$((also + 1)); done
      fi
      note="$note; failing: ${bad[*]:0:4}$([ "${#bad[@]}" -gt 4 ] && echo ' ...'); $also of ${#bad[@]} failing file(s) also fail at $refname"
      [ "$also" = "${#bad[@]}" ] && st="FAIL(base)"
    fi
    record "$name" "$st" $(( $(date +%s) - t0 )) "$note"
  fi
done

# ---- pytest
if wanted pytest; then
  t0=$(date +%s)
  if PYTHONPATH="$tip/python" run pytest 30 "$tip" "$(PYBIN)" -m pytest python/tests -q -p no:cacheprovider; then record pytest PASS $(( $(date +%s) - t0 )) "$(last pytest)"
  else record pytest FAIL $(( $(date +%s) - t0 )) "$(last pytest)"; fi
else record pytest SKIPPED 0 "left out"; fi

# ---- fuzz: results go to the log folder, with the tree's known repros copied in so they are not minimised again
if wanted fuzz && heavy_ok fuzz; then
  t0=$(date +%s)
  fo="$out/fuzz"; rm -rf "$fo"; mkdir -p "$fo/tests/fuzz-repros" "$fo/docs"
  find "$tip/tests/fuzz-repros" -maxdepth 1 -name '*.json' ! -name '_*' -exec cp {} "$fo/tests/fuzz-repros/" \; 2>/dev/null
  seedarg=(); [ -n "${FUZZ_SEED:-}" ] && seedarg=(--seed "$FUZZ_SEED")
  FUZZ_OUT="$fo" run fuzz 50 "$tip" node --import tsx tools/fuzz.ts --games "$FUZZ_GAMES" --workers "$J" --minutes 45 "${seedarg[@]}"; rc=$?
  # a signature counts against the run when it is hard, or when the tree has no record of it (no repro file, and in
  # no past run of tests/fuzz-repros/_runs.json)
  verdict=$("$(PYBIN)" - "$fo/tests/fuzz-repros/_runs.json" "$FUZZ_GAMES" "$tip/tests/fuzz-repros" <<'PYEOF'
import json, sys
from pathlib import Path
try:
    r = json.load(open(sys.argv[1]))[-1]
except Exception as e:
    print(f"FAIL|no run record ({type(e).__name__})|"); sys.exit()
repo = Path(sys.argv[3])
known = {p.stem for p in repo.glob("*.json") if not p.name.startswith("_")}
try:
    for run in json.load(open(repo / "_runs.json")):
        known.update(s["hash"] for s in run.get("signatures", []))
except Exception:
    pass
bad = [s for s in r["signatures"] if not s.get("soft") or s["hash"] not in known]
want = int(sys.argv[2])
bits = [f"{r['games']} games from seed {r['seed']}, {len(r['signatures'])} signature(s), {sum(1 for s in r['signatures'] if not s.get('soft'))} hard, {sum(1 for s in r['signatures'] if s['hash'] not in known)} not seen before"]
short = r["games"] < 0.98 * want
if short:
    bits.append(f"only {r['games']} of {want} games played before the time limit")
for s in bad[:3]:
    bits.append(f"{s['hash']} {'' if s.get('soft') else 'HARD '}{s['sig'][:70]} [{', '.join(s.get('cards', [])[:2])}] (seed {s['seeds'][0]})")
print(("FAIL|" if bad or short else "PASS|") + "; ".join(bits) + "|" + ("" if short else ",".join(f"{s['hash']}:{s['seeds'][0]}" for s in bad[:6])))
PYEOF
)
  st=${verdict%%|*}; rest=${verdict#*|}; note=${rest%|*}; replay=${rest##*|}
  grep -q 'worker [0-9]* crashed' "$out/fuzz.log" && { st=FAIL; note="a fuzz worker crashed; $note"; replay=""; }
  [ "$rc" = 0 ] || { st=FAIL; note="exit code $rc; $note"; replay=""; }
  if [ "$st" = FAIL ] && [ -n "$replay" ] && base_tree; then
    # the same seeds on the baseline's engine: a signature that is there too was found by this seed, not made by the branch
    fb="$out/fuzz-base"; rm -rf "$fb"; mkdir -p "$fb/tests/fuzz-repros" "$fb/docs"; also=0; n=0
    for hs in ${replay//,/ }; do
      n=$((n + 1))
      FUZZ_OUT="$fb" run fuzz-base 10 "$base" node --import tsx tools/fuzz.ts --games 1 --seed "${hs#*:}" --workers 1 --minutes 8 --minimize-ms 1000
      grep -q "\"hash\": \"${hs%%:*}\"" "$fb/tests/fuzz-repros/_runs.json" 2>/dev/null && also=$((also + 1))
    done
    note="$note; replayed at $refname: $also of $n signature(s) are there too"
    [ "$also" = "$n" ] && st="FAIL(base)"
  fi
  record fuzz "$st" $(( $(date +%s) - t0 )) "$note"
elif ! wanted fuzz; then record fuzz SKIPPED 0 "left out"; fi

# ---- perf-golden: recorded at the baseline, checked on the tree under test
if ! wanted perf-golden; then record perf-golden SKIPPED 0 "left out"
elif [ "$full" = 0 ] && ! changed_inputs; then record perf-golden PASS 0 "same inputs: no file under src/, data/, decks/, tests/fixtures/, no .ts or .sh under tools/, nor package.json or tsconfig.json, differs from $refname (--full runs it)"
elif heavy_ok perf-golden; then
  t0=$(date +%s)
  kept="${EVIDENCE_ROOT:-$HOME/riftforge-evidence}/premerge-baselines/perf-golden-$ref_sha-sp${SP:-64}-eg${EG:-600}.jsonl"
  from="recorded now"
  if [ "$full" = 0 ] && [ -s "$kept" ]; then cp "$kept" "$out/perf-golden-baseline.jsonl"; from="recorded $(date -u -r "$kept" +'%F %H:%M') UTC, kept"; rec=0
  elif ! base_tree || ! [ -f "$base/tools/perf-golden.sh" ]; then rec=2
  else J=$J run perf-golden 60 "$base" tools/perf-golden.sh record "$out/perf-golden-baseline.jsonl"; rec=$?
    [ "$rec" = 0 ] && mkdir -p "$(dirname "$kept")" && cp "$out/perf-golden-baseline.jsonl" "$kept.tmp" && mv "$kept.tmp" "$kept"; fi
  if [ "$rec" = 2 ]; then record perf-golden "NOT RUN" 0 "tools/perf-golden.sh is not in the baseline tree"
  elif [ "$rec" != 0 ]; then record perf-golden FAIL $(( $(date +%s) - t0 )) "recording at $refname failed: $(last perf-golden)"
  else
    J=$J run perf-golden 60 "$tip" tools/perf-golden.sh check "$out/perf-golden-baseline.jsonl"; rc=$?
    res=$(last perf-golden)
    if [ "$rc" = 0 ]; then record perf-golden PASS $(( $(date +%s) - t0 )) "$res (against $refname; baseline $from)"
    elif [ "$engine_change" = 1 ] && grep -q '^FAIL: [0-9]* mismatches' "$out/perf-golden.log"; then record perf-golden PASS $(( $(date +%s) - t0 )) "CHANGED as declared (--engine-change): $res"
    else record perf-golden FAIL $(( $(date +%s) - t0 )) "$res (against $refname; a branch that changes engine behaviour on purpose passes --engine-change)"; fi
  fi
fi

# ---- identity goldens
if wanted identity; then
  t0=$(date +%s)
  mapfile -t idt < <(cd "$tip" && { find tests -name '*.test.ts' | grep -i -E 'identity|golden'; grep -l -E "golden[A-Za-z0-9_.-]*['\"]" -r tests --include='*.test.ts'; } | sort -u)
  st=PASS; note="${#idt[@]} test file(s)"
  if [ "${#idt[@]}" -gt 0 ]; then
    run identity 40 "$tip" node --import tsx --test --test-reporter=spec --test-concurrency="$J" "${idt[@]}" || st=FAIL
    note="$note: $(counts "$out/identity.log")"
  fi
  if [ -f "$tip/tools/perf-identity.sh" ]; then
    prun=${PREMERGE_RUN:-}
    base_tree
    if ! [ -f "$base/tools/perf-identity.sh" ]; then note="$note; perf-identity.sh is new on this branch (nothing to compare with)"
    elif [ -z "$prun" ] || ! [ -f "$prun/resolved.json" ]; then note="$note; perf-identity.sh NOT RUN (set PREMERGE_RUN to a run directory with resolved.json)"; [ "$st" = PASS ] && st="NOT RUN"
    elif ! heavy_ok identity; then st="NOT RUN"
    else
      # the run's resolved config and schema files only, copied: nothing is read from or written to the live run
      pr="$out/perf-identity-run"; rm -rf "$pr"; mkdir -p "$pr"
      for f in resolved.json config.json schema.json card_index.json card_static.f32; do [ -f "$prun/$f" ] && cp "$prun/$f" "$pr/"; done
      # the schema of the run whose config the games are played with (was a fixed 2, epyc-3's)
      pschema=${RIFTFORGE_SCHEMA:-$(run_schema "$pr")}
      if RUN="$pr" J=$J RIFTFORGE_SCHEMA=$pschema run identity 40 "$base" tools/perf-identity.sh record "$out/perf-identity-baseline.jsonl" \
         && RUN="$pr" J=$J RIFTFORGE_SCHEMA=$pschema run identity 40 "$tip" tools/perf-identity.sh check "$out/perf-identity-baseline.jsonl"; then
        note="$note; perf-identity.sh: $(last identity)"
      elif [ "$engine_change" = 1 ]; then note="$note; perf-identity.sh CHANGED as declared (--engine-change): $(last identity)"
      else st=FAIL; note="$note; perf-identity.sh: $(last identity)"; fi
    fi
  fi
  record identity "$st" $(( $(date +%s) - t0 )) "$note"
else record identity SKIPPED 0 "left out"; fi

# ---- the leak test
if wanted leak; then
  t0=$(date +%s)
  if ! [ -f "$tip/tests/ai/encode/leak.test.ts" ]; then record leak FAIL 0 "tests/ai/encode/leak.test.ts is missing"
  elif run leak 20 "$tip" node --import tsx --test --test-reporter=spec tests/ai/encode/leak.test.ts; then record leak PASS $(( $(date +%s) - t0 )) "$(counts "$out/leak.log")"
  else record leak FAIL $(( $(date +%s) - t0 )) "$(counts "$out/leak.log")"; fi
else record leak SKIPPED 0 "left out"; fi

# ---- the schema: the committed files are what the encoder generates, and the hashes are the baseline's
if wanted schema; then
  t0=$(date +%s)
  hash_of() { git -C "$here" show "$1:$2" 2>/dev/null | sed -n 's/.*"schemaHash": *\([0-9]*\).*/\1/p' | head -n 1; }
  tip_hash() { sed -n 's/.*"schemaHash": *\([0-9]*\).*/\1/p' "$tip/$1" 2>/dev/null | head -n 1; }
  st=PASS; note=""
  for f in python/riftnet/schema.json python/riftnet/schema-v2.json; do
    a=$(hash_of "$ref_sha" "$f"); b=$(tip_hash "$f"); v=$([ "$f" = python/riftnet/schema.json ] && echo v1 || echo v2)
    if [ "$a" = "$b" ]; then note="$note$v $b unchanged; "
    elif [ "$schema_change" = 1 ]; then note="$note$v CHANGED as declared (--schema-change) ${a:-none} -> ${b:-none}; "
    else st=FAIL; note="$note$v hash CHANGED ${a:-none} -> ${b:-none} (old checkpoints will not load; --schema-change if meant); "; fi
  done
  if [ "$full" = 0 ] && ! changed_inputs; then note="${note}regeneration skipped: same inputs as $refname"
  elif run schema 20 "$tip" node --import tsx tools/encode-schema.ts; then
    dirty=$(git -C "$tip" diff --name-only -- python/riftnet data/encode-card-index.json | tr '\n' ' ')
    if [ -z "$dirty" ]; then note="${note}regenerating changes no committed file"
    else st=FAIL; note="${note}STALE: tools/encode-schema.ts rewrites $dirty(commit the regenerated files)"; git -C "$tip" checkout --quiet -- python/riftnet data/encode-card-index.json 2>/dev/null; fi
  else st=FAIL; note="${note}tools/encode-schema.ts failed: $(last schema)"; fi
  record schema "$st" $(( $(date +%s) - t0 )) "$note"
else record schema SKIPPED 0 "left out"; fi

fi   # setup_ok

# ---- changelog (a note)
frag=$(git -C "$here" diff --name-only --diff-filter=A "$base_sha" "$tip_sha" -- docs/changes | grep -v README | tr '\n' ' ')
if [ -n "$frag" ]; then record changelog NOTE 0 "fragment(s): $frag"
elif ! git -C "$here" diff --quiet "$base_sha" "$tip_sha" -- docs/CHANGELOG.md; then record changelog NOTE 0 "the branch edits docs/CHANGELOG.md directly (new entries go in docs/changes/<date>-<name>.md: no merge conflicts)"
else record changelog NOTE 0 "no changelog entry on the branch (docs/changes/<date>-<name>.md)"; fi

# ---- the table
fail=0; basefail=0; incomplete=0
for s in "${stats[@]}"; do case "$s" in PASS|NOTE) ;; "FAIL(base)") basefail=1 ;; FAIL*) fail=1 ;; *) incomplete=1 ;; esac; done
if [ "$fail" = 1 ]; then verdict="FAIL"
elif [ "$basefail" = 1 ]; then verdict="FAIL(base): the only failures are ones $refname has too (not this branch's; they need fixing on $MAIN_BRANCH)"
elif [ "$incomplete" = 1 ]; then verdict="INCOMPLETE (nothing failed; a check was left out or could not run)"
else verdict="PASS"; fi
{
  echo "# Pre-merge gate: \`$branch\`"
  echo
  echo "Tested: $([ "$merged" = 1 ] && echo "$MAIN_BRANCH $(git -C "$here" log -1 --format=%h "$main_sha") with the branch merged in (uncommitted)" || echo "the branch tip $(git -C "$here" log -1 --format=%h "$tip_sha")"); $MAIN_BRANCH $(git -C "$here" log -1 --format=%h "$main_sha"); merge base $(git -C "$here" log -1 --format=%h "$base_sha"). $(date -u +'%F %H:%M') UTC on $(hostname), $J processes."
  echo
  echo "| Check | Result | Seconds | Detail |"
  echo "|---|---|---|---|"
  for i in "${!names[@]}"; do echo "| ${names[$i]} | ${stats[$i]} | ${secs[$i]} | ${notes[$i]//|/\/} |"; done
  echo
  echo "**$verdict**"
} > "$out/summary.md"
echo
cat "$out/summary.md"
echo
echo "logs: $out"
[ "$fail" = 1 ] && exit 1
[ "$basefail" = 1 ] && exit 2
[ "$incomplete" = 1 ] && exit 3
exit 0
}
gate "$@"
