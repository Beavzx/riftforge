#!/usr/bin/env python3
"""How many requests a second can one inference server process parse, batch, collate and answer? (job N5, P5)

    CUDA_VISIBLE_DEVICES="" nice -n 19 .venv/bin/python tools/infer-loadtest.py --port 48224 [--conns 30] [--depth 6]
        [--gens 4] [--seconds 20] [--forward-ms 0] [--length-split 1] [--max-batch 512] [--timeout-ms 2]

It starts the real Server (python/riftzero/infer_server.py) in this process with a backend that does the server's own
CPU work (collate_obs, slicing the answers) and no network: the forward pass is `--forward-ms` of sleep with the GIL
released (0 = none), which is what a GPU forward is to the Python side. `--gens` generator processes hold `--conns`
connections between them, each with `--depth` requests in flight (a worker with 6 games), and send archived frames.
Prints requests/s, batches/s, mean batch, and the CPU seconds each server thread used per 1,000 requests.
Never touches a GPU.
"""
from __future__ import annotations

import argparse
import asyncio
import multiprocessing as mp
import os
import struct
import sys
import time
from pathlib import Path

os.environ["CUDA_VISIBLE_DEVICES"] = ""
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "python"))

import numpy as np  # noqa: E402

from riftzero.dataset import collate_obs, read_shard  # noqa: E402
from riftzero.infer_server import Server  # noqa: E402
from riftzero.wire import HELLO_MAGIC, PROTO_VERSION, with_length  # noqa: E402


class NullBackend:
    """The torch backend's CPU work without the network."""
    name = "null"
    n_slots = 3
    step = 0
    device = "none"
    slot_steps: dict = {}

    def __init__(self, forward_ms: float):
        self.forward = forward_ms / 1000.0
        self.zeros = np.zeros(512, np.float32)

    def infer(self, batch):
        b = collate_obs(batch)
        if self.forward > 0:
            time.sleep(self.forward)
        return [(0.0, self.zeros[: o.n_a]) for o in batch]

    def maybe_reload(self):
        pass


def load_frames(shards: Path, files: int) -> list[bytes]:
    names = sorted((n for n in os.listdir(shards) if n.endswith(".rfs")), key=lambda n: int(n.split("-")[1]))[-files:]
    out = []
    for n in names:
        out.extend(r.frame for r in read_shard(shards / n))
    return out


def generator(port: int, conns: int, depth: int, frames: list[bytes], seed: int, stop_at: float, q):
    async def one(k: int):
        rng = np.random.default_rng(seed * 1000 + k)
        reader, writer = await asyncio.open_connection("127.0.0.1", port)
        shash = struct.unpack_from("<I", frames[0], 8)[0]
        writer.write(with_length(struct.pack("<4I", HELLO_MAGIC, PROTO_VERSION, shash, 9000 + k)))
        (n,) = struct.unpack("<I", await reader.readexactly(4)); await reader.readexactly(n)
        done = 0
        send = lambda: writer.write(with_length(frames[int(rng.integers(len(frames)))]))
        for _ in range(depth):
            send()
        try:
            while time.time() < stop_at:
                (n,) = struct.unpack("<I", await reader.readexactly(4)); await reader.readexactly(n)
                done += 1
                send()
            writer.close()
        except (asyncio.IncompleteReadError, ConnectionError):
            pass   # the server stopped first
        return done

    async def go():
        return sum(await asyncio.gather(*(one(k) for k in range(conns))))
    q.put(asyncio.run(go()))


def thread_cpu() -> dict[str, float]:
    out = {}
    tck = os.sysconf("SC_CLK_TCK")
    for tid in os.listdir("/proc/self/task"):
        try:
            name = "main" if int(tid) == os.getpid() else "other"
            f = open(f"/proc/self/task/{tid}/stat").read().rsplit(")", 1)[1].split()
            out[name] = out.get(name, 0.0) + (int(f[11]) + int(f[12])) / tck
        except OSError:
            pass
    return out


async def serve(a, frames):
    srv = Server(NullBackend(a.forward_ms), struct.unpack_from("<I", frames[0], 8)[0], a.max_batch, a.timeout_ms, 3600.0, None,
                 **({"length_split": a.length_split} if a.length_split > 1 else {}))
    server = await asyncio.start_server(srv.handle, "127.0.0.1", a.port)
    task = asyncio.ensure_future(srv.batcher())
    stop_at = time.time() + a.seconds + 3
    q = mp.get_context("fork").Queue()
    per = [a.conns // a.gens + (1 if i < a.conns % a.gens else 0) for i in range(a.gens)]
    procs = [mp.get_context("fork").Process(target=generator, args=(a.port, per[i], a.depth, frames, i, stop_at, q)) for i in range(a.gens)]
    for p in procs:
        p.start()
    await asyncio.sleep(3)   # warm-up
    r0, b0, c0, t0 = srv.stats["requests"], srv.stats["batches"], thread_cpu(), time.time()
    f0, pr0, rw0 = srv.stats.get("forwards", 0), srv.stats.get("paddedRows", 0), srv.stats.get("rows", 0)
    await asyncio.sleep(a.seconds - 1)
    r1, b1, c1, t1 = srv.stats["requests"], srv.stats["batches"], thread_cpu(), time.time()
    f1, pr1, rw1 = srv.stats.get("forwards", 0), srv.stats.get("paddedRows", 0), srv.stats.get("rows", 0)
    n, dt = r1 - r0, t1 - t0
    main = c1.get("main", 0) - c0.get("main", 0)
    gpu = c1.get("other", 0) - c0.get("other", 0)
    print(f"conns {a.conns} x depth {a.depth}, forward {a.forward_ms} ms, lengthSplit {a.length_split}: "
          f"{n / dt:7.0f} requests/s, {(b1 - b0) / dt:5.1f} batches/s, mean batch {n / max(1, b1 - b0):5.1f}"
          + (f", forwards/batch {(f1 - f0) / max(1, b1 - b0):.2f}, padded rows/request {(pr1 - pr0) / max(1, n):.1f} (real {(rw1 - rw0) / max(1, n):.1f})" if f1 else "")
          + f" | CPU per 1,000 requests: main thread {main / n * 1000 * 1000:.0f} ms, forward thread {gpu / n * 1000 * 1000:.0f} ms"
          f" | main thread busy {main / dt * 100:.0f}%, forward thread busy {gpu / dt * 100:.0f}%", flush=True)
    for p in procs:
        p.terminate()
    os._exit(0)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, required=True)
    ap.add_argument("--shards", type=Path, default=Path.home() / "shard-archive" / "epyc-3")
    ap.add_argument("--files", type=int, default=12)
    ap.add_argument("--conns", type=int, default=30)
    ap.add_argument("--depth", type=int, default=6)
    ap.add_argument("--gens", type=int, default=4)
    ap.add_argument("--seconds", type=float, default=20)
    ap.add_argument("--forward-ms", type=float, default=0.0)
    ap.add_argument("--max-batch", type=int, default=512)
    ap.add_argument("--timeout-ms", type=float, default=2.0)
    ap.add_argument("--length-split", type=int, default=1)
    a = ap.parse_args()
    frames = load_frames(a.shards, a.files)
    asyncio.run(serve(a, frames))


if __name__ == "__main__":
    main()
