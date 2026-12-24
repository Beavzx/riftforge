## 2026-12-23: inference options for the one GPU (job N5): length bands, eval on one server, bf16 on CPU; all off

Branch `feat/inference-throughput`. Findings, the GPU benchmark and its reading rule, and the deploy order:
`docs/ai/inference-throughput-2026-12.md`. Nothing here is switched on in any config file.

- **`inference.route: length`** (absent / `worker` = off). Each self-play worker connects to every inference server and
  sends a request to the server of its length band (`src/ai/selfplay/client.ts` `LengthRouter`), so a server's batches
  hold observations of similar length. A batch is padded to its longest observation: a random batch of 116 archived
  positions is padded from 71.5 entity rows to 98.7 (38% more), four bands leave 79.0 (10%). The request bytes are the
  plain client's (tested), only which requests share a forward pass changes. Bands are parts of equal work (rows + 1
  per request), cut at the whole run's current mix of lengths: with the option on, each server keeps a decaying
  histogram of the lengths it sees in its stats file (`lenHist`, half-life 10 s) and each worker reads the servers'
  files every 5 s (`readServerLengths`). Fallbacks: `inference.routeBands` (fixed thresholds), else the worker's own
  recent counts. A routed worker keeps to its own server for its first 10 minutes (`inference.routeHoldSec`, default
  600): after a restart every game starts at once, the lengths move together, and bands cut then put most requests on
  one server (measured on CPU). Worker stats gain `routeSent`, `routeBands`, `routeShared`, `routeHolding` when routed.
- **`inference.lengthSplit: N`** (absent / 1 = off; `inference.lengthSplitMin`, default 24). The server sorts each
  slot's requests of a batch by length and runs them as up to N forward passes (`infer_server.py` `length_groups`).
  The server-side form of the same idea, for a run with fewer servers than bands wanted.
- **`eval.servers: N`** (absent = every server). A sharded eval's processes use only the first N servers
  (`tools/train-eval.ts` `evalPorts`). An eval's requests name other model slots and a server runs one forward pass per
  slot of a batch; on one server they share fewer, fuller passes and the other servers' batches stay whole.
- **`inference.cpuAutocast: true`** (absent = fp32 on CPU, as before). A CPU server computes under bf16 autocast, as
  the GPU servers do. Measured on one thread of the EPYC 9754 (AVX512-BF16), step 282,000: 13.0 ms a position against
  20.0 at batch 14 (1.54x); values move by bf16's rounding (mean 0.006, largest 0.13 on 10,000 positions).
- **`inference.dtype: fp16w`** (2026-12-24). Each slot's model carries a copy in fp16 and the forward pass runs on
  the copy without autocast, which keeps torch's fused encoder path (measured on the 3060 Ti: 1.24 times the
  evaluations a second of bf16 autocast, and nearer to fp32: mean value difference 8.1e-4 against 4.8e-3). An answer
  that is not finite sends the batch to the fp32 model the old way (`fp16Fallbacks`); one batch in
  `inference.fp16CheckEvery` (default 1000) is also run in plain fp32 and the difference kept (`fp16Check`).
- **`inference.compile: true`** (2026-12-24). The forward pass runs through `torch.compile(model, dynamic=True)`
  (measured: 1.185 times). The twelve graphs a server needs are compiled at start-up on made-up requests; a
  reloaded checkpoint is a new module that uses the compiled code already there (`compiles` in the stats file must
  not move after start-up). `inference.dtype` is now checked (bf16, fp16, fp32, fp16w).
- **Always on, reading only:** the server's stats file gains `forwards`, `rows` and `paddedRows` (entity rows asked
  for, and rows after padding), so the live padding can be read before and after a change.
- **Tools:** `tools/gpu-infer-bench.py` (the GPU benchmark for a restart window: refuses to start while anything holds
  the GPU or the run is running), `tools/infer-cpu-study.py` (padding table, CPU timing, answer noise),
  `tools/infer-loadtest.py` (how many requests a second one server process can carry), `tools/infer-route-e2e.sh`
  (workers and CPU servers, routed against not).
- **Off is off:** golden records written on main (93b44c8) before the change: the server's batching and the bytes it
  writes for 300 requests on three slots, `resolved.json` of the four configs, and the bytes a client sends
  (`python/tests/test_infer_golden.py`, `tests/ai/selfplay/client-golden.test.ts`).
- **Benchmark:** `tools/gpu-infer-bench.py` ran on the GPU on 2026-12-24 (results and reading in the write-up's
  section 10). Its "peak reserved" column was wrong in that run (it carried the cache over between arms) and is
  fixed. New section `backend`: the server's own backend with today's settings, fp16w, compile and both.
- **Not verified:** fp16w and compile through the server's code on the GPU (`--only backend`, about 5 minutes).
