# Inference throughput on the 3060 Ti (job N5 / RA, 2026-12-23)

Branch `feat/inference-throughput` (from main 93b44c8). Nothing here is switched on.
Evidence (scripts, raw output): `~/riftforge-evidence/2026-12-23/n5-inference/` and `.../2026-12-24/n5-inference/`.

**Update, 24 December.** The coordinator ran the GPU benchmark (12:59 to 13:05 UTC, step 306,000). **Section 10 has
the measured ranking, what was built from it (`inference.dtype: fp16w`, `inference.compile`), and what the next GPU
window has to check.** Sections 1 to 9 are the report of 23 December, written before any GPU number existed, and are
left as they were except where a line says "corrected".

Words: an **evaluation** is one network request. **Rows** are an observation's entity rows; a batch is padded to its
longest observation, so the network reads padded rows. *Measured* means measured here, on the machine named;
*proxy* means measured on CPU as a stand-in for the GPU; *estimate* and *argued* mean not measured.

## 1. The answer (23 December; the measured ranking is section 10.1)

**No change can be ranked by GPU gain yet: nothing was measured on the GPU.** The job was not allowed to start a CUDA
process, so every GPU number waits for `tools/gpu-infer-bench.py` (section 5), about 10 minutes while the run is
stopped. What follows is ranked by what is measured on CPU or read from the live run, with the missing GPU number
named in each row.

| # | Change | Gain | Standing | Risk | Built |
|---|---|---|---|---|---|
| 1 | **Length bands**: `inference.route: length`. A worker sends each request to the server of its length band | 1.23 times fewer tokens per evaluation (*measured*, 61,992 archived positions: 97.0 to 79.1). On one CPU thread the same batches ran 1.33 times faster (*proxy*). On the GPU: benchmark rows `bands` and `multi` | The padding is measured; whether the card's time follows the rows is not | Low. Same request bytes (tested). Every worker now depends on every server. Unbalanced while all games are young, so a worker starts routing 10 minutes after it starts (section 4.1) | Yes, off |
| 2 | **An eval's requests on one server**: `eval.servers: 1` | The card serves a tenth to a seventh fewer requests for the same busy time while an eval's net-against-net games run (*measured* from the run, three windows, section 3.3), and evals now run back to back. If the cause is the small extra forward passes an eval adds to every batch of every server, one server instead of four takes most of that back: 5 to 8% of the card (*estimate*). Benchmark rows `4 x (110 + 3 + 3)` and `3 x 116 + 1 x (110 + 12 + 12)` | The loss is measured; its cause and the fix are not | Low (same games, same weights) | Yes, off |
| 3 | **Fewer evals** | An eval took 11.9% of self-play while it ran on 22 December (*measured*, 22.1 h against 2.6 h), about 910 self-play games per eval of 200 | Measured before restart 1 | A question for Jonathon (section 8) | Config key |
| 4 | **Two servers instead of four** with `inference.lengthSplit: 2` | Unknown: benchmark rows `2 x ...` against `4 x ...`. Frees about 2.1 GB of the card (*measured* footprint: 1,052 to 1,132 MiB a server) | One server process cannot carry the run: it tops out at 8,300 requests a second with a forward pass that costs nothing (*measured*, CPU). Two can | Medium: larger batches, a different operating point | The option yes, off |
| 5 | **Number format and path**: fp16 autocast, weights in bf16 / fp16 without autocast (torch's fused encoder path), `torch.compile` | Unknown: benchmark sections `dtype`, `noise`, `compile` | Autocast switches the fused path off in torch 2.10 (read in the installed source). fp16 autocast is a config key today; the others need a small build | Medium: answers move; the gate is the `noise` table | No (benchmark arms only) |
| 6 | Trainer's share of the card | None: it has a kernel running 1.8% of the time (*measured*, 300 one-second samples) | Closed | | |
| 7 | Batch cap and batching wait | None (*argued*, section 3.6): the cap of 512 is never reached (mean batch 77 to 116), and the 2 ms wait is time other servers use | Closed | | |
| 8 | Sorting inside a batch | None (*argued*): padding is to the batch's longest observation whatever the order | Closed | | |

**What limits the run now** (*measured*, section 2):

- **After restart 1b (evalCache, 11:46 UTC) the card is still about 92% busy and the workers about 93%**
  (36 minutes, an eval running). Both are near their limits, so a change on the card gives back only part of its gain as games, and the rest as GPU load.
- **The workers are near their limit because of the other jobs on the box.** At 08:49 the workers were 76% busy at
  6,983 simulations a second (13.1 ms of CPU a simulation). At 11:41 they were 94% busy at about 6,800 (16.6 ms).
  In between, agent jobs came to hold 34 cores at nice 19 (28 other jobs, 6 this job) on top of the run's 123, on 128
  physical cores. Nice 19 does not protect a worker from a neighbour on the same core's second thread. The cores by
  owner are measured; that they are the cause is inferred from two readings three hours apart.
- On a quiet box the ceiling for everything on this page together was about 1.31 times the games (*estimate*,
  1 / 0.76). evalCache has used part of it: 14.7% of the requests are now answered from the workers' memory.

So the order I would act in: merge the branch with everything off (it adds the padding counters). At the next
restart's stop, run the benchmark, then start with `inference.route: length` and `eval.servers: 1` if rules R1 and R2
of section 6 say so. Judge the result by the card's side (padded rows, GPU load at the same evaluations a second) as
well as by games, because the workers may be the limit that hour.

A side result, measured: **CPU inference is 1.54 times faster under bf16 autocast** on this CPU
(`inference.cpuAutocast`, built, off; section 4.4). That is for the agents' CPU matches and the position suite, not
for the live run.

## 2. What the card and the run are doing (readings, 23 December)

All read-only: `~/nvml-595.99` `nvidia-smi`, the servers' stats files, `/proc`.

| Reading | Value | Window |
|---|---|---|
| GPU busy | mean 94.9% (10th percentile 91) | 334 one-second samples, 10:25 to 10:31 UTC |
| GPU busy, longer | mean 93.2% | 231 samples 20 s apart, 10:24 to 11:41 |
| Memory in use | 7,427 to 7,527 MiB of 8,192 | same |
| Power | mean 162 W | same |
| Share of the card's time: trainer | 1.8% (a kernel running in 32 of 300 samples) | `pmon`, 300 s from 10:20 |
| Share of the card's time: each server | 20.1, 23.9, 22.9, 24.0% | same |
| Memory by process | trainer 3,036 MiB; servers 1,052 to 1,132 MiB each | 10:20 |
| A server's own tensors / what its allocator holds | 111 MB / 880 to 980 MB (cap 1,176 MB) | stats files |
| Free on the card | 415 MB at 10:20, 315 MB at 11:24 | stats files |
| Out-of-memory events | none in the run's server or trainer logs | whole run |
| Requests a second, all servers | 6,687 (self-play 6,507) | 10:24 to 11:41, an eval running throughout |
| Mean batch; batches a second per server | 98; 17.1 | same |
| Worker CPU | 94.4% | 20 s at 11:41 |
| Server process CPU | 117% each (two threads) | same |
| Cores in use | the run 123, other agents' jobs 28, this job 6 (128 physical cores) | 15 s at 11:42 |

**After restart 1b** (11:46 UTC, `selfplay.evalCache` 4096, main 93b44c8; a new eval started at 11:47):

| Reading | Value | Window |
|---|---|---|
| Requests served a second | 5,969 (self-play 5,581; eval 388) | 11:56 to 12:32, an eval running throughout |
| Requests answered from the workers' memory | 961 a second, 14.7% of what the search asked | same |
| Simulations a second; games an hour | 6,572; 4,419 | same |
| GPU busy; power; memory | mean 91.8% (108 samples); 150 W; 7,011 MiB and rising (free 1,461 MB after the restart, 831 MB at 12:17) | same |
| Worker CPU; cores in use | 93% (36 samples); the run 125, other agents' jobs 36, this job 6 | same |

Reading it: four servers and the trainer are five CUDA contexts on one card, and without NVIDIA's MPS the card runs
one context at a time (NVIDIA's MPS documentation: "a serially scheduled time-slice on the whole GPU"). The servers
have the card 91% of the time between them, the trainer 2%.

## 3. Measurements

Predictions were committed before the runs (section 9). The benchmark for the GPU is section 5.

### 3.1 Padding (measured)

61,992 recorded positions from the 240 newest files of `~/shard-archive/epyc-3` (`tools/infer-cpu-study.py padding`).
Entity rows: mean 71.7; 10th, 50th, 90th percentile 58, 72, 85; most 106. Bands are parts of equal work (rows + 1
per request), as the workers cut them; four bands cut at 67, 74 and 81 rows and get 30, 25, 24 and 21% of the
requests.

| Batch | Random | 2 bands | 3 bands | 4 bands | 6 bands | 8 bands | One queue sorted, 2 parts | 4 parts |
|---|---|---|---|---|---|---|---|---|
| 16 | 89.2 (24%) | 81.4 | 78.7 | 77.0 (7%) | 75.4 | 74.5 | 81.8 | 77.3 |
| 58 | 93.9 (31%) | 83.5 | 80.0 | 77.8 (9%) | 75.8 | 74.9 | 84.0 | 78.4 |
| 116 | 96.0 (34%) | 84.3 (18%) | 80.5 (12%) | **78.1 (9%)** | 76.0 (6%) | 75.0 (5%) | 85.0 (19%) | 78.9 (10%) |
| 232 | 97.9 (37%) | 85.1 | 80.9 | 78.4 (9%) | 76.2 | 75.1 | 85.9 | 79.2 |
| 464 | 99.5 (39%) | 85.7 | 81.5 | 78.6 (10%) | 76.3 | 75.2 | 86.7 | 79.6 |

Padded rows per position, and in brackets how far above the real 71.7. The last two columns are
`inference.lengthSplit`: one server sorts what is waiting (2 or 4 times the batch size) and runs it in parts.

- A smaller sample moves the "random" column by a few rows (40 files at 10:26: 98.7; 40 files at 11:35: 94.1),
  because it depends on the longest of 116 draws. The banded columns barely move.
- The option rows are padded far more, 4.9 real to 29.7 in a batch of 116, and it does not matter: on CPU the fitted
  cost of the padded options is about a seventh of a batch's time (a rough fit), and bands do not change it.
- These are recorded decisions (search roots). Live requests are search leaves a few moves further on, and they are
  about as long: 73.5 and 71.6 rows a request in the two arms of the 40-minute CPU run of section 4.1 (*measured*,
  real self-play requests, 320,000 of them), against 71.7 for the recorded positions. **The live number comes free
  with the branch**: the servers' stats files gain `rows` and `paddedRows`,
  always on, so `paddedRows / rows` can be read before any option is switched on.

### 3.2 Does time follow the rows? (CPU proxy)

`tools/infer-cpu-study.py rows`: step 282,000, fp32, one thread, 100 batches of 116 per arm, the arms interleaved,
thread CPU time, the box under load.

| | ms a batch | Padded rows |
|---|---|---|
| Random | 3,319 | 98.1 |
| Inside one of four bands | 2,499 | 78.8 |
| Ratio | **1.328** (halves: 1.319, 1.336) | 1.245 |

Prediction 1.15 to 1.28: the result is above it. The kill line was 1.10, so the bands stand. Time grew faster than
the rows, which on one loaded CPU thread is probably the cache (a batch's activations no longer fit), and is one
reason this is a weak stand-in for the GPU: on CPU the time per position also *rose* with the batch size (17.6 ms
alone, 30.8 ms at 116), which a GPU does not do. The GPU's own ratio is the benchmark's `bands` section.

### 3.3 What an eval costs self-play (measured from the run)

Before restart 1 (`eval-cost.py`: shard creation times against the eval windows of `launch.log`, 22 December 05:09 to
23 December 07:17, 120 s trimmed at each edge):

| | Hours | Self-play games/h |
|---|---|---|
| Eval running (11 evals) | 22.13 | 3,286 |
| Gaps between evals (10 gaps) | 2.61 | 3,729 |
| | | **11.9% lower** during an eval |

- First 30 minutes of an eval (the net-against-net games): 3,119 games/h. Last 30 minutes (the SearchAI games):
  3,603. So the net-against-net games are what costs.
- An eval of 200 games took 2.05 h on average and cost about 910 self-play games. Evals ran 89% of the time, so
  about a tenth of all self-play.
- That was when the workers were the limit. Since restart 1 the gaps are 20 s, so the same comparison cannot be
  made. What can be read (`rates.jsonl`, 5-minute bins): as the eval of step 281,250 wound down, its requests fell
  from 274 to 67 a second and self-play evaluations rose from 6,224 to 6,983 a second (10:24 against 11:39). That is
  3 to 4 self-play evaluations gained per eval request lost. It is one eval and the box's other load changed over
  the same hour, so it is a pointer and not a measurement.
- A cleaner reading, three windows of the same day (`restart-1b-reading.py`):

  | Window (UTC) | Eval requests/s | All requests served/s | GPU busy | Served per 1% busy |
  |---|---|---|---|---|
  | 10:24 to 10:50, eval busy | 247 | 6,423 | 93.6% | 68.6 |
  | 11:24 to 11:45, eval winding down | 70 | 7,019 | 92.8% | 75.6 |
  | 11:56 to 12:32, new eval busy, evalCache on | 388 | 5,969 | 91.8% | 65.0 |

  With an eval's net-against-net games running, the card serves a tenth to a seventh fewer requests for the same
  busy time (9% fewer at 247 eval requests a second, 14% fewer at 388). The eval's requests are 4 to 6.5% of
  the requests, so each costs the card about as much as three to four self-play requests. Not controlled: evalCache came on
  between the second and third windows (it removes repeated requests, which should not change what a request
  costs), and the box's other load changed.
- Why an eval request could cost more than one self-play request: a server runs one forward pass per model slot of a
  batch (`infer_server.py`, `by_slot`), so during an eval every batch of every server carries two or three extra
  passes of a few requests each. The benchmark measures that (`evalmix`, and two rows of `multi`).

### 3.4 The server's own Python (measured, CPU; not a proxy)

`tools/infer-loadtest.py`: the real `Server` with a backend that pads the batch (`collate_obs`) and slices the
answers but runs no network; 30 connections with 6 requests in flight each, archived frames, nice 19, 15 s.

| Forward pass | Requests/s | Mean batch | Main thread | Forward thread |
|---|---|---|---|---|
| Free | 8,225 | 151 | 75% busy | 25% |
| 15 ms asleep | 4,521 | 149 | 41% | 13% |
| 40 ms asleep | 2,526 | 149 | 25% | 8% |
| Free, 120 connections | 8,314 | 490 | 77% | 25% |

- 92 ms of main-thread CPU and 30 ms of forward-thread CPU per 1,000 requests. Prediction 4,000 to 6,000 a second:
  the result is above it.
- So the servers' Python is not the limit at today's 1,700 a second per server, and two servers could carry the run.
  One could not: 8,300 a second is its ceiling with a free forward pass, and the run asks for 6,700 to 7,400.
- The forward thread's 30 µs a request is the padding of the batch on the CPU. In a batch of 116 that is 3.5 ms
  during which that server's context submits nothing. With four servers another one has the card; with one server
  the card would idle. The benchmark's `multi` rows include this work for that reason.

### 3.5 Do the answers move? (CPU proxy; the GPU's table is the benchmark's `noise` section)

10,000 positions, batches of 116 (`tools/infer-cpu-study.py noise`):

| Compared | Value: mean / largest difference | Top move differs |
|---|---|---|
| fp32: banded against random batches | 7e-12 / 6e-8 | 0 of 10,000 |
| fp32: random against another random batching | 0 / 0 | 0 |
| bf16 autocast: banded against random | 0 / 0 | 0 |
| bf16 autocast: random against another random batching | 0 / 0 | 0 |
| bf16 autocast against fp32 | 5.6e-3 / 0.126 | 66 (2 with the two best more than 0.02 apart) |

- RA's gate (same top move and outputs within 1e-3 on 10,000 positions) **passes on CPU** for the banded batches, in
  fp32 and in bf16.
- My prediction was wrong: I expected bf16 answers to move between two batchings (5e-3 to 3e-2). On the CPU's
  kernels a position's answer does not depend on its batch at all. Whether the GPU's kernels behave the same is the
  first two rows of the benchmark's `noise` table. If the live path there differs between two *random* batchings,
  that is noise the run already has, and it is the yardstick for the banded row.

### 3.6 Candidates closed without a measurement

- **Batch cap** (`inference.maxBatch` 512): a server has at most 180 self-play requests in flight (30 workers of 6
  games) plus an eval's, and its mean batch is 77 to 116. The cap never binds. With length routing a server can be
  sent more than 512 at once; the cap then splits the queue, which is harmless.
- **Batching wait** (`inference.batchTimeoutMs` 2): the batcher takes the first request, then collects for 2 ms.
  With the card full, requests pile up during the previous forward pass, and the 2 ms is time in which the other
  three servers have the card. At most 2 of a 58 ms cycle would be saved if the card were idle then, and it is not.
- **Sorting within a batch**: the pad is to the longest observation of the batch; order changes nothing.
- **The padding mask**: it cannot be dropped while a batch holds two lengths, and its cost is part of every forward
  pass measured. The fused encoder path (benchmark, `dtype`) handles it inside one call.
- **CUDA graphs** (`torch.compile(mode="reduce-overhead")`): PyTorch's documentation says the mode "reduces the
  overhead of python with CUDA graphs, useful for small batches" at "the cost of more memory usage", and the
  default recompile limit is 8. Every batch here has its own size, row count and option count, and the card has
  0.3 GB free. Not benchmarked. The benchmark runs `torch.compile(model, dynamic=True)` in the default mode instead.
- **The trainer**: 1.8% of the card's time. Its steps are capped by `train.maxSampleReuse` and it sleeps a second
  when over the cap (`train.py`). Its 3,036 MiB are memory, not time.
- **ONNX Runtime / TensorRT**: `onnxruntime` is installed (CPU build), TensorRT is not. A new runtime means new
  packages against CUDA 12.8 and a rebuild at every checkpoint (every 250 steps). Not started; worth a job only if
  the benchmark shows the card's time is in the kernels (section 6, rule R6).
- **MPS** (NVIDIA's Multi-Process Service, which lets contexts overlap on the card): the control binary is not in
  the unpacked 595.99 package, and NVIDIA's documentation says a fatal fault is reported to every client. Not
  available today. The benchmark's one-process rows show what removing the time slices could be worth.

### 3.7 Memory

- The servers' own tensors are 111 MB each; their allocators hold 880 to 980 MB of a 1,176 MB cap
  (`inference.memoryFraction` 0.15). The difference is cached blocks from batches of many shapes.
- If all four servers grew to their caps, the card would be over by about 0.6 GB (4 x 1,176 + 4 contexts of about
  170 MB + the trainer's 3,036 MiB, against 7,842 MB). Free memory fell from 415 to 315 MB during this job's four
  hours as one server's cache grew by 80 MB.
- **The risk is a slow step, not a crash**: an out-of-memory forward pass is retried on halves after
  `empty_cache()` (`infer_server.py` `_infer`), the trainer skips the step and frees its cache (`train.py`), and
  neither has happened in this run's logs. I would not change anything for it now.
- Length bands make each server's shapes more alike, which should shrink the caches (*argued*, not measured). The
  benchmark prints peak memory per arm; rule R7 says what cap that supports.

## 4. What is built (all off by default)

Tests: `python/tests/test_infer_golden.py`, `test_infer_options.py`, `test_gpu_bench_guard.py`;
`tests/ai/selfplay/client-golden.test.ts`, `length-route.test.ts`; all pass at the branch tip, and `tsc` is clean
but for the `sharp` module that this machine's `node_modules` does not have. The full suites were run once on the
branch, at commit fd52214 (before the hold of section 4.1 was added):
TypeScript 9,634 of 9,637 (the three are two TODO tests and `tests/ui/art.test.ts`, which needs `sharp`; none is in
this branch's files), Python 323 passed, 3 skipped. The merge gate (`scripts/premerge.sh feat/inference-throughput`)
was started on commit b10d5cf at 13:01 UTC; its table is
`~/riftforge-evidence/2026-12-23/premerge-feat-inference-throughput/summary.md` and is not read in this document.

**Off is off.** The golden records were written on main before any option existed: which requests share a forward
pass and the bytes the server writes (300 requests on slots 0, 2 and 4), the `resolved.json` of four configs, and the
bytes a client sends. One thing is not optional: the server's stats file gains three counters (`forwards`, `rows`,
`paddedRows`).

### 4.1 `inference.route: length`

- `src/ai/selfplay/client.ts` `LengthRouter`: one `InferenceClient` per server; `evaluate` picks the client from the
  observation's entity rows. `worker.ts` uses it when `resolved.json` has `servers.route: "length"`. Evals
  (`tools/train-eval.ts`) are not routed.
- **Where the bands are cut**, in order of preference: `inference.routeBands` (fixed thresholds); the run's current
  mix of lengths, which each server counts in its stats file (`lenHist`, half-life 10 s) and each worker reads every
  5 s (`readServerLengths`), so that all workers cut at the same places; the worker's own recent counts.
- Bands are parts of equal work (rows + 1 per request), not of equal request count, so each server gets the same
  share of the card's work.
- **What went wrong on the way, and what it means for a restart.** The first version cut each worker's bands from
  its own counts and recomputed them every 4,096 requests. In the CPU end-to-end run every game starts at once, the
  lengths grow together, and the stale cuts sent 85% of the requests to one of three servers: throughput fell to
  0.53 and 0.57 of the unrouted arm (two runs). With the servers' shared counts it was 0.93, with 18, 38 and 44% of
  the requests per server. On CPU each server is its own thread, so imbalance is lost capacity. On the GPU the
  servers share one card, so an overloaded band means a larger batch on that server and not an idle card (*argued*).
- **The hold.** Because of that, a routed worker keeps to its own server for its first 10 minutes
  (`inference.routeHoldSec`, default 600; `routeHolding` in the worker's stats): after a restart the run behaves
  exactly as unrouted until the games are at different stages. So read the routing 20 to 30 minutes after a restart,
  not sooner. A worker the launcher restarts later holds for 10 minutes too, which costs nothing.
- **Steady state** (games at every stage, as in the run): three CPU servers and three workers of 16 games, 25 minutes
  of warm-up, then 15 minutes measured per arm, 55 and 61 games finished (`tools/infer-route-e2e.sh --warmup 1500
  --seconds 900`; *measured*, CPU, real self-play requests):

  | | Requests | Per forward pass | Real rows | Padded rows | Requests per server |
  |---|---|---|---|---|---|
  | Each worker on its own server | 156,654 | 5.3 | 73.5 | 85.1 (+15.7%) | 33 / 32 / 34% |
  | Routed by length | 163,126 | 4.1 | 71.6 | 76.0 (+6.2%) | 37 / 33 / 30% |

  The bands balance (every worker cut at 72 or 73 and 81 rows, from the servers' counts), no request failed, and the
  padding fell by 1.12 times at these small batches, as the table of section 3.1 says it should for three bands.
  Requests a second rose 1.04 times; on CPU with batches of 4 that is all it can show.
- A server that dies takes one connection from every worker, so all 120 exit with code 3 and are restarted by the
  launcher, where today 30 are. The launcher restarts the server as before.

### 4.2 `inference.lengthSplit: N` (and `lengthSplitMin`, default 24)

`infer_server.py` `length_groups`: within a batch, each slot's requests are sorted by length and run as up to N
forward passes of equal count, when there are at least `lengthSplitMin` per part. Same answers per request (tested:
identical answer frames per connection, in another order). For two servers that should still give four bands.

### 4.3 `eval.servers: N`

`tools/train-eval.ts` `evalPorts`: the eval's 16 processes connect to the first N servers only. With 1, three servers
never see another slot, and the eval's requests share passes of about 12 instead of about 3. With length routing,
server 0 is the short band's, the lightest one. The eval itself may take a little longer (its requests wait for a
busier server); its wall time was 2 h 08 to 2 h 15 today, and is in `launch.log`.

### 4.4 `inference.cpuAutocast: true`

`torch_backend.py`: a CPU server computes under bf16 autocast (only when `inference.dtype` is bf16). One thread,
step 282,000, positions from the archive:

| Batch | fp32 | bf16 autocast | |
|---|---|---|---|
| 1 | 21.6 ms a position | 13.0 | 1.66x |
| 14 | 20.0 | 12.9 | 1.54x |
| 58 | 23.9 | 15.1 | 1.58x |

The CPU has AVX512-BF16. The answers move as far from fp32 as section 3.5's last row. A match that must compare with
older CPU matches should keep it off.

## 5. The GPU benchmark

`tools/gpu-infer-bench.py`. It has run end to end on CPU only (`--device cpu --quick`).

```bash
# the run is stopped (python -m riftzero.stop --run runs/epyc-3) and its processes have exited
cd <a checkout of this branch>
.venv/bin/python tools/gpu-infer-bench.py --check-only     # who holds the GPU; exit 0 = free
.venv/bin/python tools/gpu-infer-bench.py                  # about 10 minutes; table on stdout
#   --skip compile     saves up to 4 minutes        --skip multi     saves about 5
```

- **It refuses to start** (exit 3) when any process has the GPU device open, when `nvidia-smi` lists a process on
  it, when a riftzero trainer or inference server that could use the GPU is alive (one started with
  `CUDA_VISIBLE_DEVICES=""` or the mock backend does not count), or when `runs/epyc-3` is running. It checks again
  before every section and stops (exit 4, partial results saved) if the run comes back. Checked against the live run
  today with `--check-only`: it named the trainer, the four servers and the run.
- It reads the run directory (schema, card table, `inference.dtype`) and writes only to
  `~/riftforge-evidence/<date>/n5-inference/gpu-bench-<time>.txt` and `.json`.
- Data: the newest positions of `~/shard-archive/epyc-3` (10,000), the newest `~/ckpt-archive/epyc-3/step_N.pt`.
- A failed arm is listed at the end and the rest of the table stands.

Sections: `size` (batch 1 to 464, random), `bands` (random against 2, 4, 8 bands at four batch sizes), `evalmix` (one
server's cycle with an eval's small passes), `dtype` (six ways of running the net), `noise` (answers against fp32
strict), `multi` (several processes at once, each padding its own batches as a server does), `compile`.

## 6. Reading the benchmark

Write the number down before reading the rule's verdict. My expectation is in brackets; it is a guess.

**R0. Is the card the limit, and by how much?** `[multi]` row `4 x 116 random (today)` = **T4**. The live run did
6,700 evaluations a second during an eval and 7,400 at its best (section 2). [T4: 8,000 to 10,000.]
- T4 within 15% of the live figure: the live servers deliver what the card can do in this shape. Go on.
- T4 more than 1.3 times the live figure: a quarter of the card is lost outside the forward pass (the eval's small
  passes, the trainer's bursts, the servers' Python). R2 and R3 matter more than R1.

**R1. Length bands.** `[multi]` `4 x 116, a length band each` divided by T4. [1.15 to 1.25.]
- 1.10 or more: deploy `inference.route: length`.
- 1.05 to 1.10: deploy it only with another change in the same restart.
- Under 1.05: leave it off. The card's time does not follow the rows; say so in the changelog.
- Check with `[bands]`: batch 116, 4 bands against random should agree within 0.05. If `[bands]` is high and
  `[multi]` is not, the time slices hide it, and R3 decides.

**R2. The eval's small passes.** `[multi]` `4 x (110 + 3 + 3)` divided by T4 = what an eval on every server leaves of
self-play; `3 x 116 + 1 x (110 + 12 + 12)` divided by T4 = with `eval.servers: 1`. [0.85 to 0.93, and 0.95 to 0.99.]
- The second is 0.04 or more above the first: set `eval.servers: 1`.
- Both above 0.96: the eval's cost is not on the card (it is the 16 processes' CPU); `eval.servers` changes nothing.

**R3. How many servers.** Take the best of `4 x 116 banded`, `2 x 232 banded`, `2 x 116, two bands each`,
`6 x 77 banded`. [The two-server rows 1.0 to 1.2 times the four-server row.]
- A two-server row beats `4 x 116 banded` by 1.08 or more: `inference.serversPerGpu: 2`, with
  `inference.lengthSplit: 2` if the winner is `2 x 116, two bands each`. It also frees about 2 GB.
- `6 x 77` beats it by 1.05 or more **and** its "card memory used" plus 3,300 MB for the trainer is under 7,500:
  `serversPerGpu: 6` is possible. Otherwise not.
- The `1 x ...` rows are for information: one server process cannot carry the run (section 3.4). If the best
  one-process row beats the best multi-process row by 1.2 or more, the time slices cost that much, and the next job
  is MPS, one GPU process fed by several socket processes, or the card's time-slice length (`nvidia-smi
  compute-policy --set-timeslice`; it reads "Default" today; a driver setting this job did not touch).

**R4. Batch size.** `[size]`: evaluations a second at 232 over 116. [1.05 to 1.20.]
- 1.10 or more and the workers below 90% busy: larger batches pay. `selfplay.concurrentGames: 8` is the config key
  (20 minutes, keep the better).
- The fitted line under the table gives a forward pass's fixed cost. Over 3 ms: the small passes of R2 are dear.

**R5. Number format.** `[dtype]` against the live row, with `[noise]`. [fp16 autocast 0.95 to 1.05; weights without
autocast 1.05 to 1.25; fp32 0.4 to 0.7.]
- A row counts only if its `vs fp32 strict` line in `[noise]` is no worse than the live path's line in every column.
- fp16 autocast 1.10 or more and it counts: `inference.dtype: fp16` (a config key today).
- A "weights, no autocast" row 1.15 or more and it counts: worth a build (a backend option), then RA's paired
  match, because it changes every answer by a little.

**R6. `torch.compile`.** [1.0 to 1.2, compile 40 to 120 s.]
- 1.15 or more with under 90 s of compile: worth a build (the compiled module has to survive a checkpoint reload).
- Otherwise drop it. If R5 and R6 are both under 1.10 and R0 says the card is the limit, the kernels are what they
  are in PyTorch: that is the case for an exported runtime (section 3.6).

**R7. Memory** (corrected 24 December: the rule as first written used "peak reserved" of the `[size]` table, and
in the benchmark's first version that figure carried the allocator's cache over from the arms before it, so it was
not a batch's own need. The script now empties the cache before each arm. Section 10.3 has the reading.)
- A batch needs its `peak alloc` in `[size]`, and a server that keeps meeting such batches settles at the
  `peak reserved` of a fresh process (`[multi]`, per process in the JSON; `[backend]`).
- `inference.memoryFraction` x 7,842 MB has to stay above the peak alloc of the largest batch a server can be sent,
  or that batch fails and is retried as halves every time.

**R8. The answers.** `[noise]`, first three lines.
- "4 length bands vs random" no larger than "random vs another random batching" in every column, or both zero:
  the bands do not change the answers. That is RA's gate.
- The banded line larger: compare "live (4 length bands) vs fp32 strict" with "live (random) vs fp32 strict".
  Within 10% of each other: still inside the noise the run has. Not within: stop, do not deploy the bands, report.

**R9. `inference.dtype: fp16w`** (`[backend]`, section 10.4). Switch it on only if all four hold:
- its evaluations a second are 1.15 times the "today" row's or more [1.20 to 1.25];
- its "answers against fp32 strict" line is no larger than today's line in every column [it was smaller in every
  column in `[dtype]` / `[noise]` on 24 December];
- fallbacks 0;
- the fp16 check's mean under 2e-3 and its largest under 0.05 [8e-4 and 0.02].

**R10. `inference.compile: true`** (`[backend]`). Switch it on only if all hold:
- 1.10 times today's row or more [1.15 to 1.20];
- graphs compiled while serving 0, and after the reload 0. Anything else means a batch waited for a compile;
- the first batch after the reload within 3 times the usual batch;
- start-up under 180 s (the launcher gives a server 600 s to listen);
- peak reserved no more than 300 MB above today's row;
- its answers line within 1.25 times today's line in the two "mean" columns (compiled bf16 is the same arithmetic
  rounded in other places; it should sit where the live path sits).

**Both together.** If "fp16w + compile" passes R9 and R10 and beats the better single row by 1.08 or more, use both;
otherwise the better single row. [My guess: the fused path leaves the compiler little, so fp16w alone.]

## 7. Deploy order

Each step is one restart by the coordinator. The golden tests cover "off"; nothing below is on in a config file.

0. **Done today:** after the evalCache restart the GPU is about 92% busy and the workers about 93% (section 2). The
   card is still a limit, so the steps below stand. Repeat the reading before step 2: workers above 92% with the GPU
   below 85% would mean inference is no longer the limit.
1. **Merge the branch with everything off** at any restart. It changes nothing but the three stats counters. Then
   read `paddedRows / rows` from `runs/epyc-3/servers/s4700*.json`: the live padding, expected about 1.34.
2. **At the next restart's stop, run the benchmark** (10 minutes) and read it by section 6.
3. **Start with what it supports**, in `config/train-epyc-3.yaml`:
   ```yaml
   inference:
     route: length        # R1
   eval:
     servers: 1           # R2
   ```
   Read after 20 to 30 minutes, not sooner (for its first 10 minutes a worker does not route: section 4.1):
   - `paddedRows / rows` per server: expected 1.05 to 1.15 (was about 1.34). Above 1.25: the routing is not working;
     look at `routeHolding`, `routeShared` and `routeBands` in `runs/epyc-3/workers/w000.json` (after 10 minutes
     `routeHolding` is false, `routeShared` true, and every worker shows the same bands, give or take a row).
   - `requests` per server over the same minutes: expected within 20 to 30% of each other, the short band highest
     in count.
   - Evaluations a second, GPU load, worker CPU against step 0's reading. More evaluations, or the same number at a
     lower GPU load, is the gain.
   - **Roll back** (remove the two keys, restart) if servers log failed batches or workers restart, or if evaluations
     a second are more than 3% *lower* at the same worker CPU. "No more evaluations" alone is not a reason when the
     workers are at their limit: then the gain shows as GPU load.
4. Only if R3 says so: `serversPerGpu: 2` and `lengthSplit: 2`, as its own restart, read the same way.
5. R5 and R6 are builds, not switches. (24 December: both are built, section 10; restart 2b carries
   `inference.route: length`, `eval.servers: 1` and, by section 10.3, `inference.maxBatch: 256`.)

## 8. Not verified, and one question

- **Nothing on the GPU.** Not the bands' gain, not the eval's small passes, not the server count, not memory per
  batch, not whether bf16 answers depend on the batch on CUDA.
- The benchmark has never run on CUDA. Its guard has been run against the live run (`--check-only`) and against a
  fake run directory (tests); its `--device cuda` path has not been executed.
- The routed workers at the run's scale: 120 workers, four servers, batches of 100. The steady-state check was three
  workers and three CPU servers with batches of 4 to 5 (section 4.1).
- That the other jobs on the box are what took the workers from 76% to 94% busy: the two readings are three hours
  apart and the eval's phase differs too. The cores in use by owner are measured; the cause is inferred.
- The post-restart cost of an eval (section 3.3) is one eval, uncontrolled.

**Question for Jonathon (one line):** evals now run back to back and take about a tenth of self-play: keep an eval
every 6 checkpoints / make it every 12 (about +5% games, half the eval points) / keep 6 but drop the 40 `epyc2`
games (the ideas report's kill list; smaller saving)?

## 9. The protocol (committed before the first counted measurement: commit 640f31d)

| # | Measurement | Prediction | Result |
|---|---|---|---|
| P1 | CPU time, 100 random batches of 116 against 100 inside one of four length bands | 1.15 to 1.28 | **1.328**: above the range; the bands stand (kill line 1.10) |
| P2 | Time against rows, batch size and option rows | linear in rows, fixed part under 15%, options under 5% | Not linear on CPU: time grew faster than rows (fitted fixed part negative, R² 0.91), options about 14%. A poor stand-in for the GPU on this point |
| P3 | Trainer's share of the card's time | 2 to 6% | **1.8%**: just under the range; nothing to gain |
| P4 | Self-play during an eval against the gaps, 22 December | 3 to 10% lower | **11.9% lower**: above the range |
| P5 | Requests a second one server process can carry, free forward pass | 4,000 to 6,000 | **8,225 to 8,314**: above the range |
| P6 | Answers between two batchings | bf16: 5e-3 to 3e-2; fp32: under 1e-5 | **Both zero on CPU**: wrong for bf16; the GPU's answer is the benchmark's |

Seen before the protocol was written, so not predictions: one 5-second `pmon` sample, the servers' stats files, the
eval log's timings.

## 10. 24 December: the GPU's numbers, and the two faster paths

### 10.1 The measured ranking

`~/riftforge-evidence/2026-12-24/n5-inference/gpu-bench-130516.txt` (RTX 3060 Ti alone on the card, torch 2.10,
step 306,000, 10,000 archived positions, 5.4 minutes). All *measured* on the GPU; "x" is evaluations a second
against the row named.

| # | Change | Measured | Rule | State |
|---|---|---|---|---|
| 1 | `inference.dtype: fp16w` (fp16 weights, no autocast) | x1.239 against bf16 autocast (batch 116, banded, one process). Nearer to fp32 than the live path in every column: mean value difference 8.1e-4 against 4.8e-3, top move differs on 11 of 10,000 against 52 | R5 | **Built** (10.4); the server's own path waits for the next GPU window (R9) |
| 2 | `inference.compile: true` | x1.185 against the same uncompiled; 31 s to compile | R6 | **Built** (10.5); waits for R10 |
| 3 | `inference.route: length` | x1.180 with four processes (9,530 to 11,247 a second); x1.167 in one process; rows x1.21 fewer | R1 | Built on 23 December; restart 2b |
| 4 | `eval.servers: 1` | Self-play gets 0.807 of the card with an eval's small passes on every server and 0.946 with them on one: x1.17 while an eval's net games run | R2 | Built on 23 December; restart 2b |
| 5 | Two or six servers | None beats four banded servers (best two-server row x0.98, six x0.93) | R3 | Keep four |
| 6 | Batches of 232 instead of 116 | x1.086 | R4 | No change |
| 7 | fp16 autocast | x1.011 | R5 | No change |
| 8 | bf16 weights, no autocast | x1.244, but further from fp32 than the live path (mean 6.7e-3, 63 top moves) | R5 | Not built |

What the table explains:
- **A forward pass costs 3.5 ms before its first position, then 72 µs a position** (fitted from batch 4 and 116).
  A batch of 1 takes 3.56 ms and a batch of 116 takes 11.9 ms. That fixed part is why an eval's passes of three
  requests are so dear (three of them halve a server's self-play), and it is what fp16w and the compiler cut: both
  remove work that does not depend on the batch.
- **The card can do more than the live run gets from it**: four processes did 9,530 a second, the run 6,700 to
  7,400 (R0: 1.29 to 1.42 times). The eval's small passes are most of that gap (rows 4 above).
- **The answers do depend on the batch on CUDA**, a little: two random batchings of the same positions differ by
  1.1e-5 on average (largest 0.012, one top move in 10,000). Banded against random: 3.9e-5, largest 0.044, two top
  moves, none with the two best options more than 0.02 apart. Both are a hundred times smaller than the live
  path's distance from fp32 (4.8e-3), which is identical for banded and random batches. My CPU result of zero
  (section 3.5) did not carry over.

### 10.2 My reading rule R7 was wrong

The coordinator's R7 gave a floor of 0.73 for `inference.memoryFraction`. The fault is mine, in two places: the
`[size]` table's "peak reserved" kept the allocator's cache from the arms before it (the script reset the peak but
not the cache), and the rule multiplied that number. Section 6 is corrected and the script fixed.

### 10.3 What `memoryFraction` needs (the coordinator's question)

From the same run. "Tensors" is `peak alloc` of `[size]` (a batch's own need); "settles at" is the peak reserved of a
fresh process that served only such batches for 8 s (`[multi]`, per process).

| Batch | Tensors | A fresh server settles at |
|---|---|---|
| 116, random lengths | 419 MB | 578 to 1,130 MB |
| 116, one length band | | 380 to 758 MB |
| 232, random | 613 MB | 1,096 to 1,882 MB |
| 232, one band | | 788 to 1,174 MB |
| 464, random | 1,554 MB | 2,148 MB |

- **Today's 0.15 (1,176 MB) is right for today's batches** (mean 77 to 116): the tensors fit three times over, and
  the cap only makes the allocator reuse its cache (the live servers sit at 880 to 980 MB).
- **Length bands lower the need** (380 to 758 MB against 578 to 1,130): one more reason to route.
- **A batch of 464 cannot fit under 0.15**: 1,554 MB of tensors against a cap of 1,176. It would fail and be
  retried as halves every time. Unrouted, a server is never sent that many (at most 180 self-play requests plus an
  eval's). Routed, it can be, when the bands are out of balance.
- **So with `inference.route: length`, set `inference.maxBatch: 256`** instead of raising the fraction. A batch of
  232 is also the card's best size (10,599 a second against 9,918 at 464), so the cap costs nothing. *Argued* from
  these numbers; not run.

### 10.4 `inference.dtype: fp16w`

`python/riftzero/torch_backend.py`. Each slot's fp32 model is loaded, swapped and looked up exactly as before, and
carries a copy of itself in fp16. A batch's float inputs are cast to fp16 and run on the copy without autocast, which
is what lets torch's fused encoder-layer path run. This is the benchmark's "fp16 weights, no autocast" row with
nothing changed in the arithmetic: softmax, LayerNorm and the value's tanh are in fp16 there too, and the row's
noise was measured with them so.

I did not move those back to fp32. Inside the encoder they are part of the fused call, so fp32 there would mean
leaving the path that gives the gain; and the measured answers do not ask for it. What the option has instead:

- **A check on every batch.** A value, or a legal option's logit, that is not finite sends the whole batch to the
  fp32 model the way it ran before the option (bf16 autocast on the GPU). `fp16Fallbacks` in the stats file counts
  them. fp16's largest number is 65,504, where bf16 has fp32's range.
- **A running comparison.** One batch in `inference.fp16CheckEvery` (default 1,000; 0 = never) is also run in plain
  fp32 (no autocast, TF32 off for that pass) and the difference of the values is kept: `fp16Check` in the stats
  file = batches compared, mean and largest difference since the server started. The fp16 answer is still the one
  sent. This is there because the weights keep changing and the benchmark saw one checkpoint. Cost: one fp32 pass
  per 1,000 batches.

Why the running comparison and not only the overflow check (*measured*, CPU, fp32, step 306,000, 696 positions):
the largest number between two encoder layers is 363, the largest root-mean-square of a token 59, the largest after
a feed-forward's first layer 18. 363 is above 256, the square root of fp16's largest number, so a kernel that
squared it in fp16 would overflow. Neither the CPU's nor the GPU's kernels do (the answers are close on both), but
it is their doing, not headroom in the format.

Answers against plain fp32 through the server's own backend, **on CPU** (3,000 positions, batches of 116; the CPU's
fp16 kernels are not the GPU's):

| Path | Value: mean / largest | Policy: mean / largest | Top move differs |
|---|---|---|---|
| bf16 autocast (the live path's format) | 6.7e-3 / 0.093 | 2.7e-3 / 0.046 | 19 (1 clear) |
| fp16w | 9.3e-4 / 0.016 | 3.8e-4 / 0.006 | 6 (0 clear) |
| compile, fp32 | 5e-7 / 6e-6 | 2e-7 / 2e-6 | 2 (0 clear) |
| compile, bf16 autocast | 6.5e-3 / 0.122 | 2.7e-3 / 0.036 | 23 (0 clear) |
| compile, fp16w | 8.5e-4 / 0.014 | 3.7e-4 / 0.007 | 7 (0 clear) |

So on CPU as on the GPU, fp16 weights sit about seven times nearer to fp32 than bf16 autocast does. No fallback
happened in any run.

### 10.5 `inference.compile: true`

The forward pass runs through `torch.compile(model, dynamic=True)` (default mode: no CUDA graphs, section 3.6).

- **Reloads.** A published checkpoint is loaded as a new module and swapped in as before. It needs no new compile: a
  module of the same class and shapes uses the code already there, with its own weights (in torch 2.10 the weights
  are inputs of the compiled code, not part of it; `torch._dynamo.config.inline_inbuilt_nn_modules` is on).
  *Measured* on CPU with the live net: 0 graphs compiled after a reload; and the test loads different weights and
  checks that the answers are the new weights'. `compiles` in the stats file counts
  the graphs compiled so far; **if it rises after a publish, a batch waited for a compile**.
- **Batch shapes.** Batch size, rows and options all vary, and one compiled graph serves every size of two or more.
  A batch of one request, a batch whose longest option list is one, and a request for the hidden-card head each
  need a graph of their own: 12 graphs in all (*measured*, CPU). They are compiled at start-up on made-up
  requests, before the server listens (65 s on CPU for the live net; the benchmark measured 31 s on the GPU for
  the first of them). After start-up, 30 batches of real shapes plus the odd ones compiled nothing.
- **torch's limit.** PyTorch's documentation gives `torch._dynamo.config.recompile_limit` a default of 8, the
  twelve graphs are more than that allows for one function, and past the limit the function runs uncompiled. The
  backend raises the limit to 32 for the server process.
- **With fp16w** it compiles the fp16 copy. Whether that adds anything on the GPU is not known.
- **Memory on the card: not known.** The compiler itself needs CPU memory and time in each server at start-up.

### 10.6 What the next GPU window has to check

```bash
.venv/bin/python tools/gpu-infer-bench.py --only backend     # about 5 minutes; refuses while anything holds the GPU
```

It runs the server's own backend in four fresh processes (today's settings, fp16w, compile, both) and prints, per
arm: evaluations a second, start-up time, graphs compiled at start / while serving / after a reload, the first
batch after the reload, memory, fp16 fallbacks and the check's readings, and the answers against fp32 strict on the
same 10,000 positions. Read it by R9 and R10. It has run on CPU only.

Only the GPU can say:
- the speed of either path through the server's code (the `[dtype]` and `[compile]` rows of 24 December were a bare
  forward pass, without the server's padding, slicing and checks);
- that a reload compiles nothing on CUDA, and what the first batch after it costs;
- the compiler's memory on the card and its start-up time with four servers compiling at once;
- the two together;
- the fallback path on CUDA (bf16 autocast). It runs only when fp16 gives an answer that is not finite, which the
  benchmark cannot provoke; the logic is tested on CPU with weights made too large for fp16.

After a deploy, in `runs/epyc-3/servers/s4700*.json`: `fp16Fallbacks` stays 0, `fp16Check.meanDv` stays under 2e-3
(over 5e-3 it is worse than the path it replaced: switch it off), `compiles` does not move after start-up.
