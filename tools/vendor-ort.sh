#!/usr/bin/env bash
# Refresh vendor/onnxruntime-web from node_modules (after `npm install` of a new onnxruntime-web version). The site build
# (tools/bundle.ts) uses the vendored copy, so the claude.ai chat can build without npm access to onnxruntime-web.
set -euo pipefail
cd "$(dirname "$0")/.."
P=node_modules/onnxruntime-web; V=vendor/onnxruntime-web
[ -f "$P/package.json" ] || { echo "no $P (npm install first)"; exit 1; }
rm -rf "$V/dist"; mkdir -p "$V/dist"
cp "$P/package.json" "$V/"; cp "$P"/dist/*.mjs "$P/dist/ort-wasm-simd-threaded.wasm" "$V/dist/"
sed -i "s/^# onnxruntime-web .* (vendored)/# onnxruntime-web $(node -p "require('./$P/package.json').version") (vendored)/" "$V/NOTICE.md"
du -sh "$V"
