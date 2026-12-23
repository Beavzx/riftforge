#!/usr/bin/env bash
# Keep a job's results where they outlive the session: copy files or folders to
# ~/riftforge-evidence/<UTC date>/<job>/ and write their checksums.
#
#   scripts/keep-evidence.sh <job> <path> [<path> ...]
#
# - Nothing already kept is ever overwritten. A file that is already there with the same content is skipped; one that
#   is there with other content stops the script with exit code 2 before anything is changed (use another job name).
# - SHA256SUMS in the destination lists every file kept there (verify with: cd <dest> && sha256sum -c SHA256SUMS).
# - MANIFEST.txt gets one line per call: when, from which host and folder, the git commit there, and the sources.
# Env: EVIDENCE_ROOT (default ~/riftforge-evidence), EVIDENCE_DATE (default today, UTC).
# Prints the destination on the last line.
set -euo pipefail
[ $# -ge 2 ] || { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; exit 64; }
job=$1; shift
[[ "$job" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "job name '$job': letters, digits, dot, dash and underscore only" >&2; exit 64; }
root=${EVIDENCE_ROOT:-$HOME/riftforge-evidence}
dest="$root/${EVIDENCE_DATE:-$(date -u +%F)}/$job"
for p in "$@"; do [ -e "$p" ] || { echo "not found: $p" >&2; exit 1; }; done

# every file to copy, as "<source file>\t<path relative to the destination>"
list=$(mktemp); trap 'rm -f "$list"' EXIT
for p in "$@"; do
  p=${p%/}; base=$(basename "$p")
  if [ -d "$p" ]; then (cd "$p" && find . -type f -printf '%P\n') | while IFS= read -r f; do printf '%s\t%s\n' "$p/$f" "$base/$f"; done
  else printf '%s\t%s\n' "$p" "$base"; fi
done > "$list"
if [ "$(cut -f2 "$list" | sort | uniq -d | wc -l)" -gt 0 ]; then
  echo "two sources would land on the same name: $(cut -f2 "$list" | sort | uniq -d | head -3 | tr '\n' ' ')" >&2; exit 64
fi

# refuse before touching anything if a kept file would change
clash=0
while IFS=$'\t' read -r src rel; do
  if [ -e "$dest/$rel" ] && ! cmp -s "$src" "$dest/$rel"; then echo "already kept with other content: $dest/$rel" >&2; clash=1; fi
done < "$list"
[ "$clash" = 0 ] || { echo "nothing copied: evidence is never overwritten (use another job name)" >&2; exit 2; }

mkdir -p "$dest"
find "$dest" -name "*.tmp-keep" -delete   # left by an interrupted call
copied=0; same=0
while IFS=$'\t' read -r src rel; do
  if [ -e "$dest/$rel" ]; then same=$((same + 1)); continue; fi
  mkdir -p "$(dirname "$dest/$rel")"
  nice -n 19 cp -p "$src" "$dest/$rel.tmp-keep" && mv "$dest/$rel.tmp-keep" "$dest/$rel"
  cmp -s "$src" "$dest/$rel" || { echo "copy differs from its source (the file changed while it was copied?): $src" >&2; exit 3; }
  copied=$((copied + 1))
done < "$list"

commit=$(git rev-parse --short HEAD 2>/dev/null || echo "no git")
printf '%s\thost=%s\tcwd=%s\tcommit=%s\tsources=%s\n' "$(date -u +%FT%TZ)" "$(hostname)" "$PWD" "$commit" "$*" >> "$dest/MANIFEST.txt"
(cd "$dest" && find . -type f ! -name SHA256SUMS ! -name SHA256SUMS.tmp ! -name MANIFEST.txt -printf '%P\0' | sort -z | xargs -0 -r nice -n 19 sha256sum > SHA256SUMS.tmp && mv SHA256SUMS.tmp SHA256SUMS)
(cd "$dest" && sha256sum --quiet -c SHA256SUMS) || { echo "checksum verification failed in $dest" >&2; exit 3; }
echo "kept $copied file(s), $same already there; $(wc -l < "$dest/SHA256SUMS") file(s) and $(du -sh "$dest" | cut -f1) in all"
echo "$dest"
