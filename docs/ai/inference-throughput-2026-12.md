# Inference throughput on the 3060 Ti (job N5 / RA, 2026-12-23)

Status: **protocol** (committed before the first counted measurement; the findings replace this line when they exist).

## 0. Protocol

**Question.** Which changes give the most self-play games per hour on the one RTX 3060 Ti for the same answers (or
answers within the noise bf16 already has between two batchings of the same position)?

**What I may touch.** CPU only. The GPU is read through `~/nvml-595.99` (counters) and the servers' own stats files.
GPU numbers come from a benchmark script the coordinator runs while the run is stopped.

**Seen before this protocol was written** (so these are not predictions): one 5-second `pmon` sample at 10:20 UTC
(trainer in 2 of 5 samples), the servers' stats files (reserved 880-960 MB, allocated 111 MB, free 415 MB), the eval
log (an eval takes about 2 h 10 min and the next starts 10-25 min later, or 20 s later after restart 1).

**Arms and predictions.**

| # | Measurement | Where | Prediction | Reading rule |
|---|---|---|---|---|
| P1 | Forward time of 100 batches of 116 archived positions drawn at random against 100 drawn inside one length band (four bands at the quartiles of the entity count), fp32, one thread, the live checkpoint | CPU, a proxy for the GPU | random / banded = 1.15 to 1.28, best guess 1.22 | under 1.10: the bands are dropped |
| P2 | Forward time against padded rows (B fixed at 116; rows 60 to 105) and against B (rows fixed) | CPU proxy | linear in rows with a fixed part under 15% of a 116 x 99 batch; the option rows (nA) cost under 5% | fixed part over 40%: padding matters less than batch count; say so |
| P3 | The trainer's share of the card's time, `pmon` over 5 minutes | GPU counters | 2 to 6% | over 15%: a trainer change is on the list |
| P4 | Self-play positions per hour while an eval runs against the gaps between evals, 22 December (before restart 1; the gaps after it are 20 s) | `metrics.jsonl`, `launch.log` | 3 to 10% lower during an eval | under 2%: evals are not worth rescheduling for speed |
| P5 | One inference server process with a backend that costs nothing, fed archived frames by closed-loop clients: requests per second it can parse, batch and answer | CPU, real (not a proxy: this is the server's own Python) | 4,000 to 6,000 a second per process | under 3,000: the server's Python is a limit at today's 1,850 a second per server once the card is faster, and fewer servers is not an option without a faster batcher |
| P6 | Noise of the answers between two random batchings of the same 2,000 positions: bf16 autocast and fp32 | CPU proxy (the CPU's bf16 kernels are not the GPU's) | bf16: largest value difference 5e-3 to 3e-2, top move differs on 0.1 to 1% of positions; fp32: under 1e-5 and none | bf16 over 1e-3 between two random batchings: the brief's gate (1e-3 on 10,000 positions) cannot be met by today's server either; the gate becomes "banded against random is no worse than random against random", with fp32 as the exact check |

**Stop outcome.** P1 under 1.10 ends the length bands. If P5 cannot be measured because the box's load makes two
repeats differ by more than 20%, it is reported as unmeasured.

**Development data.** Positions come from the 40 newest files of `~/shard-archive/epyc-3` at the time of each run; the
checkpoint is `~/ckpt-archive/epyc-3/step_282000.pt`. Shard positions are the roots of recorded decisions; live
requests are search leaves a few moves further on. That difference is not measured here.
