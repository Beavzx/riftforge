# onnxruntime-web 1.31.1 (vendored)

Copied from the npm package `onnxruntime-web` (Microsoft, MIT License: https://github.com/microsoft/onnxruntime/blob/main/LICENSE)
so the site can be built without fetching it: `package.json`, `dist/*.mjs` and `dist/ort-wasm-simd-threaded.wasm`.
tools/bundle.ts resolves `onnxruntime-web` imports here (through this `package.json`'s `exports`), not from node_modules.
Refresh after an npm upgrade: `tools/vendor-ort.sh`.

MIT License, Copyright (c) Microsoft Corporation.
