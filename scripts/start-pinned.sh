#!/usr/bin/env bash
# Start a run from its own worktree at a named commit, so `main` can take merges while the run is up.
#
#   scripts/start-pinned.sh --commit <commit> [--worktree DIR] [--runs-dir DIR] [--dry-run] -- <scripts/start.sh options>
#   scripts/start-pinned.sh --commit 2963a4f -- --config config/train-epyc-3.yaml
#
# What it does:
#   1. Resolves <commit> (a hash, tag or branch) to a commit and puts the worktree (default ~/riftforge-run) on it,
#      detached: `git worktree add --detach` the first time, `git checkout --detach` after that.
#   2. Links three things the run needs and git does not carry into the worktree: `.venv` and `node_modules` from the
#      main checkout, and `runs` -> the main checkout's runs folder (or --runs-dir). The run directory therefore stays
#      where it is (~/riftforge/runs/<name>): the dashboard, scripts/status.sh, scripts/stop.sh, the thermal guard,
#      the shard and checkpoint archives and the digest keep working unchanged, and paths in the config that start
#      with runs/ (train.initFrom, eval.anchor) still resolve.
#   3. Runs <worktree>/scripts/start.sh with the options after `--`. The config is read from the worktree, so the
#      config is pinned with the code: to change either, commit and start again with the new commit.
#
# The launcher's start line in events.jsonl and every eval file then carry the pinned commit (python/riftzero/version.py
# and tools/train-eval.ts read the git state of the tree they run from), whatever happens on main.
#
# It refuses to move the worktree when: the commit does not exist; the worktree has changes to tracked files; a process
# is still running from it (stop the run first: scripts/stop.sh --run runs/<name>); package.json at the commit differs
# from the main checkout's (the linked node_modules would not match; override with PINNED_ALLOW_DEPS_DIFF=1).
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
. "$here/scripts/lib/box.sh"
commit=""; wt="$HOME/riftforge-run"; runs=""; dry=0
while [ $# -gt 0 ]; do
  case "$1" in
    --commit) commit=$2; shift 2 ;;
    --worktree) wt=$2; shift 2 ;;
    --runs-dir) runs=$2; shift 2 ;;
    --dry-run) dry=1; shift ;;
    --) shift; break ;;
    -h|--help) awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) echo "unknown option $1 (launcher options go after --)" >&2; exit 64 ;;
  esac
done
[ -n "$commit" ] || { echo "--commit is required: a run is pinned to a named commit" >&2; exit 64; }
main=$(main_checkout "$here")
[ -n "$runs" ] || runs="$main/runs"
sha=$(git -C "$here" rev-parse --verify --quiet "$commit^{commit}") || { echo "no such commit: $commit" >&2; exit 1; }
mkdir -p "$(dirname "$wt")"
wt=$(cd "$(dirname "$wt")" && pwd)/$(basename "$wt")
[ "$wt" != "$main" ] || { echo "the pinned worktree cannot be the main checkout ($main)" >&2; exit 64; }
[ "$dry" = 1 ] || runs=$(mkdir -p "$runs" && cd "$runs" && pwd)

if [ "${PINNED_ALLOW_DEPS_DIFF:-0}" != 1 ] && ! diff -q <(git -C "$here" show "$sha:package.json") "$main/package.json" >/dev/null; then
  echo "package.json at $commit differs from $main/package.json: the linked node_modules may not match (PINNED_ALLOW_DEPS_DIFF=1 to go on)" >&2; exit 1
fi

if [ -e "$wt" ]; then
  git -C "$wt" rev-parse --show-toplevel >/dev/null 2>&1 || { echo "$wt exists and is not a git worktree" >&2; exit 1; }
  [ "$(cd "$(git -C "$wt" rev-parse --show-toplevel)" && pwd)" = "$wt" ] || { echo "$wt is inside another checkout, not a worktree of its own" >&2; exit 1; }
  if [ -n "$(git -C "$wt" status --porcelain --untracked-files=no)" ]; then
    echo "$wt has changes to tracked files; a pinned run executes a commit, not edits:" >&2
    git -C "$wt" status --short --untracked-files=no | head -10 >&2; exit 1
  fi
  # anything still executing from the worktree (its launcher, workers, servers, trainer or an eval)?
  # (by command line, and python / node processes whose working directory is in it: the launcher is started as
  # `.venv/bin/python -m riftzero.launch` from the worktree, so its command line does not name the path)
  busy=$( { pgrep -u "$(id -u)" -af "$wt/" || true
            for p in /proc/[0-9]*; do
              c=$(readlink "$p/cwd" 2>/dev/null) || continue
              case "$c" in "$wt"|"$wt"/*) ;; *) continue ;; esac
              case "$(cat "$p/comm" 2>/dev/null)" in python*|node) echo "${p#/proc/} $(tr '\0' ' ' < "$p/cmdline" | cut -c1-160)" ;; esac
            done; } | grep -v -e "start-pinned.sh" -e "pgrep" | sort -u -k1,1n || true)
  if [ -n "$busy" ]; then
    echo "processes are still running from $wt; stop the run first (scripts/stop.sh --run runs/<name>):" >&2
    echo "$busy" | head -5 | cut -c1-200 >&2; exit 1
  fi
  [ "$dry" = 1 ] || git -C "$wt" checkout --quiet --detach "$sha"
else
  [ "$dry" = 1 ] || git -C "$here" worktree add --quiet --detach "$wt" "$sha"
fi

if [ "$dry" = 1 ]; then
  echo "dry run: would put $wt on $(git -C "$here" log -1 --format='%h %s' "$sha" | cut -c1-100)"
  echo "dry run: would link .venv, node_modules from $main and runs -> $runs, then run: $wt/scripts/start.sh $*"
  exit 0
fi

link() {   # link <name> <target>: a symlink in the worktree; an existing link elsewhere or a real folder is an error
  local name=$1 target=$2
  if [ -L "$wt/$name" ]; then
    [ "$(readlink -f "$wt/$name")" = "$(readlink -f "$target")" ] || { echo "$wt/$name points at $(readlink "$wt/$name"), not $target; remove it to change" >&2; exit 1; }
  elif [ -e "$wt/$name" ]; then echo "$wt/$name exists and is not a link" >&2; exit 1
  else ln -s "$target" "$wt/$name"; fi
}
[ -d "$main/node_modules" ] || { echo "no node_modules in $main (run scripts/setup.sh there)" >&2; exit 1; }
link node_modules "$main/node_modules"
if [ -d "$main/.venv" ]; then link .venv "$main/.venv"; else echo "note: no .venv in $main; scripts/start.sh will use python3"; fi
link runs "$runs"

got=$(git -C "$wt" rev-parse HEAD)
[ "$got" = "$sha" ] || { echo "$wt is on $got, not $sha" >&2; exit 1; }
echo "pinned: $wt is on $(git -C "$wt" log -1 --format='%h (%cd) %s' --date=format:'%Y-%m-%d %H:%M' | cut -c1-120)"
echo "pinned: runs -> $runs; starting $wt/scripts/start.sh $*"
exec "$wt/scripts/start.sh" "$@"
