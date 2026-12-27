"""Batched inference server for the Node self-play workers.

    python -m riftzero.infer_server --run runs/<name> --port 47000 [--gpu 0] [--backend torch|mock]

Protocol: see wire.py. Requests from all connections are pooled and evaluated in dynamic batches (up to
inference.maxBatch, waiting at most inference.batchTimeoutMs for a batch to fill). A request with OBS_FLAG_HID (wire.py;
search.hidDeal) also gets the hidden-card head's logits in the result's extra block when the slot's model has the head
(backend.infer returns (value, logits, extra-or-None) for it). Model slots: 0 = latest checkpoint,
1 = best checkpoint, 2 = the pinned eval checkpoint, 3 = the frozen anchor (ckpt/anchor.pt, only when the run has one),
4 = the frozen panel net (ckpt/panel.pt, likewise). Slots 3 and 4 are for evals: no self-play code asks for them.
A request for a slot with no model is answered with an error frame (SlotNotLoaded); only best/eval fall back to latest
while their file does not exist (torch_backend.py). The stats file (servers/s<port>.json) also carries the backend's
GPU memory reading (`gpuMem`, torch backend on CUDA). The torch backend reloads
newer checkpoints every inference.reloadEverySec, so workers never need restarting when the trainer publishes weights.

Failures are contained per batch: a CUDA out-of-memory error is retried on halves of the batch (down to single
requests), and so is the NVML assert PyTorch's CUDA allocator raises in place of it on a box whose NVML cannot start
(is_nvml_alloc_assert; stats `oomSplits` counts every split, `nvmlSplits` those of them that were the assert); any
other failure answers each affected request with an RFE1 error frame (the client rejects just that
request) and the server keeps serving. Only MAX_CONSECUTIVE_FAILURES failed batches in a row (a poisoned CUDA context)
make it exit — the launcher then restarts it. A request for an unloaded slot is the client's error and does not count.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import struct
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from .checkpoints import SlotNotLoaded
from .schema import load_schema
from .wire import (ACK_OK, ACK_PROTO_MISMATCH, ACK_SCHEMA_MISMATCH, HELLO_MAGIC, PROTO_VERSION, pack_ack, pack_error,
                   pack_result, parse_obs, with_length)

MAX_CONSECUTIVE_FAILURES = 50
LEN_HIST_HALF_LIFE = 10.0   # seconds (inference.route: length; see Server.len_hist)


def is_oom(e: BaseException) -> bool:
    """CUDA out of memory, including cuBLAS/cuDNN failing to allocate a handle or workspace (epyc-1 2026-11-28 00:50:
    `CUBLAS_STATUS_ALLOC_FAILED when calling cublasCreate(handle)` was not retried and failed ~3,600 games in 40 s),
    and the allocator's NVML assert that stands for an out-of-memory where NVML cannot start (is_nvml_alloc_assert).
    The trainer asks this too (train.py: an out-of-memory batch or probe is skipped instead of ending the run)."""
    msg = str(e).lower()
    return ("out of memory" in msg or "status_alloc_failed" in msg or type(e).__name__ == "OutOfMemoryError"
            or is_nvml_alloc_assert(e))


def is_nvml_alloc_assert(e: BaseException) -> bool:
    """PyTorch's CUDA caching allocator failing its NVML assert: `RuntimeError: NVML_SUCCESS ==
    DriverAPI::get()->nvmlInit_v2_() INTERNAL ASSERT FAILED at ".../c10/cuda/CUDACachingAllocator.cpp":1124`.
    The allocator starts NVML only once an allocation has failed (it wants the other processes' memory use for the
    out-of-memory message), so where NVML cannot start (this box: kernel module 595.99.02, user libraries 595.112.07)
    an out-of-memory arrives as this assert instead of torch.cuda.OutOfMemoryError (epyc-3 2026-12-26 06:54 UTC: one
    batch of 228 on port 47000 failed with it, not retried). Narrow on purpose: a RuntimeError naming both the NVML
    init call and the allocator's file; any other internal assert stays a failed batch."""
    if not isinstance(e, RuntimeError):
        return False
    msg = str(e)
    return "nvmlInit" in msg and "CUDACachingAllocator" in msg and "INTERNAL ASSERT FAILED" in msg


def length_groups(group: list, split: int, min_rows: int) -> list[list]:
    """inference.lengthSplit: one slot's requests as up to `split` lists of similar length (sorted by entity rows, cut
    into equal counts, at least `min_rows` requests each). A batch is padded to its longest observation, so forward
    passes of similar length read fewer padding rows. split <= 1, or too few requests for two parts: [group] itself."""
    k = min(split, len(group) // max(1, min_rows))
    if k <= 1:
        return [group]
    order = sorted(group, key=lambda it: it[0].n_e)   # stable: equal lengths keep their arrival order
    n = len(order)
    return [order[i * n // k:(i + 1) * n // k] for i in range(k)]


class Server:
    def __init__(self, backend, schema_hash: int, max_batch: int, timeout_ms: float, reload_every: float, stats_path: Path | None,
                 length_split: int = 1, length_split_min: int = 24, length_hist: bool = False):
        self.backend = backend
        # inference.route: length: a decaying histogram of the requests' entity rows (index = rows) for the stats file;
        # the workers cut their length bands at the sum of the servers' histograms (client.ts readServerLengths). None = off
        self.len_hist = [0.0] * 256 if length_hist else None
        # inference.lengthSplit (default 1 = off: one forward pass per slot of a batch, as before)
        self.length_split = max(1, int(length_split))
        self.length_split_min = max(1, int(length_split_min))
        self.schema_hash = schema_hash
        # every GPU forward runs on this one thread: each thread that runs a CUDA matmul creates its own cuBLAS handle and
        # workspace outside the memoryFraction cap, and the default pool adds threads whenever a reload holds the idle one
        self.gpu_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="infer-gpu")
        self.max_batch = max_batch
        self.timeout = timeout_ms / 1000.0
        self.reload_every = reload_every
        self.queue: asyncio.Queue = asyncio.Queue()
        self.stats = {"requests": 0, "batches": 0, "clients": 0, "rejected": 0, "started": time.time(), "pid": os.getpid(),
                      "failedBatches": 0, "failedRequests": 0, "oomSplits": 0, "nvmlSplits": 0}
        self.consecutive_failures = 0
        self.stats_path = stats_path

    async def handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        try:
            hello = await self._read_frame(reader)
            magic, version, shash, client_id = struct.unpack_from("<4I", hello, 0)
            if magic != HELLO_MAGIC or version != PROTO_VERSION:
                writer.write(with_length(pack_ack(ACK_PROTO_MISMATCH, self.schema_hash, self.backend.n_slots)))
                await writer.drain(); writer.close(); self.stats["rejected"] += 1
                print(f"[infer] rejected client {client_id}: protocol {version} != {PROTO_VERSION}", flush=True)
                return
            if shash != self.schema_hash:
                writer.write(with_length(pack_ack(ACK_SCHEMA_MISMATCH, self.schema_hash, self.backend.n_slots)))
                await writer.drain(); writer.close(); self.stats["rejected"] += 1
                print(f"[infer] REJECTED client {client_id}: SCHEMA MISMATCH worker {shash} != model {self.schema_hash}", flush=True)
                return
            writer.write(with_length(pack_ack(ACK_OK, self.schema_hash, self.backend.n_slots)))
            self.stats["clients"] += 1
            while True:
                frame = await self._read_frame(reader)
                await self.queue.put((parse_obs(frame), writer))
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            try:
                writer.close()
            except Exception:
                pass

    @staticmethod
    async def _read_frame(reader: asyncio.StreamReader) -> bytes:
        (n,) = struct.unpack("<I", await reader.readexactly(4))
        return await reader.readexactly(n)

    async def batcher(self):
        loop = asyncio.get_running_loop()
        while True:
            items = [await self.queue.get()]
            deadline = loop.time() + self.timeout
            while len(items) < self.max_batch:
                left = deadline - loop.time()
                if left <= 0:
                    break
                try:
                    items.append(await asyncio.wait_for(self.queue.get(), left))
                except asyncio.TimeoutError:
                    break
            while len(items) < self.max_batch and not self.queue.empty():
                items.append(self.queue.get_nowait())
            by_slot: dict[int, list] = {}
            for it in items:
                by_slot.setdefault(it[0].slot, []).append(it)
            for slot, group in (by_slot.items() if self.length_split <= 1 else
                                [(slot, part) for slot, g in by_slot.items()
                                 for part in length_groups(g, self.length_split, self.length_split_min)]):
                obs = [g[0] for g in group]
                self.stats["forwards"] = self.stats.get("forwards", 0) + 1
                self.stats["rows"] = self.stats.get("rows", 0) + sum(o.n_e for o in obs)
                self.stats["paddedRows"] = self.stats.get("paddedRows", 0) + len(obs) * max(o.n_e for o in obs)
                if self.len_hist is not None:
                    for o in obs:
                        self.len_hist[o.n_e if o.n_e < 255 else 255] += 1.0
                try:
                    results = await self._infer(obs, loop)
                    self.consecutive_failures = 0
                except Exception as e:  # contain it: answer these requests with errors, keep serving
                    self.stats["failedBatches"] += 1
                    self.stats["failedRequests"] += len(obs)
                    if isinstance(e, SlotNotLoaded):   # a client asking for a slot nobody loaded: not a sick server
                        self.stats["badSlotRequests"] = self.stats.get("badSlotRequests", 0) + len(obs)
                    else:
                        self.consecutive_failures += 1
                    print(f"[infer] batch of {len(obs)} (slot {slot}) failed ({self.consecutive_failures} in a row): {e!r}", flush=True)
                    msg = f"{type(e).__name__}: {e}"
                    for o, w in group:
                        try:
                            w.write(with_length(pack_error(o.tag, msg)))
                        except Exception:
                            pass
                    if self.consecutive_failures >= MAX_CONSECUTIVE_FAILURES:
                        raise RuntimeError(f"{self.consecutive_failures} consecutive failed batches; exiting so the launcher restarts the server") from e
                    continue
                for (o, w), res in zip(group, results):
                    try:
                        w.write(with_length(pack_result(o.tag, res[0], res[1], res[2] if len(res) > 2 else None)))
                    except Exception:
                        pass
            self.stats["requests"] += len(items)
            self.stats["batches"] += 1

    async def _infer(self, obs: list, loop):
        """backend.infer, retrying CUDA out-of-memory (or the allocator's NVML assert that stands for it) on halves of
        the batch. Each request's answer is the backend's answer for that request, in the batch's order."""
        try:
            if self.backend.name == "mock":
                return self.backend.infer(obs)
            return await loop.run_in_executor(self.gpu_pool, self.backend.infer, obs)
        except Exception as e:
            if not is_oom(e) or len(obs) <= 1:
                raise
            nvml = is_nvml_alloc_assert(e)
            self.stats["oomSplits"] += 1
            if nvml:
                self.stats["nvmlSplits"] += 1
            getattr(self.backend, "on_oom", lambda: None)()
            mid = len(obs) // 2
            why = "out of memory (the allocator's NVML assert)" if nvml else "out of memory"
            print(f"[infer] {why} on a batch of {len(obs)}; retrying as {mid} + {len(obs) - mid}", flush=True)
            return (await self._infer(obs[:mid], loop)) + (await self._infer(obs[mid:], loop))

    async def reloader(self):
        loop = asyncio.get_running_loop()
        while True:
            await asyncio.sleep(self.reload_every)
            try:
                await loop.run_in_executor(None, self.backend.maybe_reload)
            except Exception as e:  # keep serving the old weights
                print(f"[infer] reload failed: {e}", flush=True)

    async def gpu_mem(self) -> dict | None:
        """The backend's GPU memory reading, taken on the GPU thread (between batches), or None."""
        fn = getattr(self.backend, "gpu_mem", None)
        if fn is None:
            return None
        try:
            return await asyncio.get_running_loop().run_in_executor(self.gpu_pool, fn)
        except Exception:  # noqa: BLE001  (a reading only)
            return None

    async def stats_writer(self, every: float = 5.0):
        while True:
            await asyncio.sleep(every)
            if self.stats_path:
                s = dict(self.stats, updated=time.time(), avgBatch=self.stats["requests"] / max(1, self.stats["batches"]),
                         backend=self.backend.name, step=getattr(self.backend, "step", 0),
                         device=str(getattr(self.backend, "device", "?")),
                         slotSteps={str(k): v for k, v in getattr(self.backend, "slot_steps", {}).items()})
                if self.len_hist is not None:   # half of a count is gone after LEN_HIST_HALF_LIFE seconds
                    k = 0.5 ** (every / LEN_HIST_HALF_LIFE)
                    self.len_hist = [x * k for x in self.len_hist]
                    s["lenHist"] = [round(x, 1) for x in self.len_hist]
                more = getattr(self.backend, "stats", None)   # the backend's own readings (fast paths); usually none
                if callable(more):
                    s.update(more())
                mem = await self.gpu_mem()
                if mem:
                    s["gpuMem"] = mem
                tmp = self.stats_path.with_suffix(".tmp")
                tmp.write_text(json.dumps(s))
                os.replace(tmp, self.stats_path)


def make_backend(kind: str, run_dir: Path, schema, cfg: dict, gpu: int | None, args=None):
    if kind == "mock":
        from .mock_backend import MockBackend
        return MockBackend(slot_value=bool(getattr(args, "mock_slot_value", False)), fail_first=int(getattr(args, "mock_fail_first", 0) or 0),
                           oom_above=int(getattr(args, "mock_oom_above", 0) or 0), run_dir=run_dir,
                           hid=bool(getattr(args, "mock_hid", False)))
    from .torch_backend import TorchBackend  # imports torch
    return TorchBackend(run_dir, schema, cfg, gpu)


async def amain(args):
    run_dir = Path(args.run).resolve()
    schema = load_schema(run_dir)
    cfg = json.loads((run_dir / "config.json").read_text())
    inf = cfg["inference"]
    backend = make_backend(args.backend or inf["backend"], run_dir, schema, cfg, args.gpu, args)
    (run_dir / "servers").mkdir(exist_ok=True)
    srv = Server(backend, schema.schema_hash, int(inf["maxBatch"]), float(inf["batchTimeoutMs"]), float(inf["reloadEverySec"]),
                 run_dir / "servers" / f"s{args.port}.json",
                 length_split=int(inf.get("lengthSplit", 1) or 1), length_split_min=int(inf.get("lengthSplitMin", 24) or 24),
                 length_hist=inf.get("route") == "length")
    server = await asyncio.start_server(srv.handle, args.host or inf["host"], args.port)
    print(f"[infer] {backend.name} backend serving schema {schema.schema_hash} on {args.host or inf['host']}:{args.port}", flush=True)
    async with server:
        await asyncio.gather(server.serve_forever(), srv.batcher(), srv.reloader(), srv.stats_writer(args.stats_every))


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", required=True)
    ap.add_argument("--port", type=int, required=True)
    ap.add_argument("--host", default=None)
    ap.add_argument("--gpu", type=int, default=None)
    ap.add_argument("--backend", choices=["torch", "mock"], default=None)
    ap.add_argument("--stats-every", type=float, default=5.0)
    ap.add_argument("--mock-slot-value", action="store_true", help=argparse.SUPPRESS)
    ap.add_argument("--mock-fail-first", type=int, default=0, help=argparse.SUPPRESS)
    ap.add_argument("--mock-oom-above", type=int, default=0, help=argparse.SUPPRESS)
    ap.add_argument("--mock-hid", action="store_true", help=argparse.SUPPRESS)
    args = ap.parse_args(argv)
    try:
        asyncio.run(amain(args))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    sys.exit(main())
