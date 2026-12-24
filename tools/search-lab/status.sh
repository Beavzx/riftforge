#!/usr/bin/env bash
# SEARCH LAB: where a detached lab run stands. Reads only.   tools/search-lab/status.sh [evidence dir]
E=${1:-$HOME/riftforge-evidence/2026-12-23/j11-search}
echo "now $(date -u +%H:%M) UTC; lab processes: $(pgrep -f "$E" | wc -l)"
for f in "$E"/logs/pipeline-*.log "$E"/logs/match*.log; do [ -e "$f" ] && { echo "== $(basename "$f")"; grep -E "^20.*(stage|finished|done)|not ok|fatal|ERROR|thermal|in use" "$f" | cut -c1-110 | tail -n 6; }; done
echo "games: dev $(cat "$E"/games/dev-*.jsonl 2>/dev/null | wc -l)/60, counted $(cat "$E"/games/cnt-*.jsonl 2>/dev/null | wc -l)/180"
for d in dev cnt; do
  [ -d "$E/$d" ] || continue
  echo "== $d: positions $(cat "$E/$d/pos.jsonl" 2>/dev/null | wc -l)"
  for k in flat base null neg grid1 grid2 grid3 ref768 fix; do
    n=$(cat "$E/$d/$k"-[0-9].jsonl 2>/dev/null | wc -l); [ "$n" -gt 0 ] && echo "   $k: $n rows"
  done
done
for m in "$E"/match*/; do [ -d "$m" ] && echo "== $(basename "$m"): $(cat "$m"/games-*.jsonl 2>/dev/null | wc -l) games"; done
exit 0
