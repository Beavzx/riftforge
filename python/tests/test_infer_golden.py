"""Golden records for the inference options of job N5 (docs/ai/inference-throughput-2026-12.md), written on main
(93b44c8) BEFORE the options existed: with every option off, the server batches the same requests into the same
forward passes and writes the same bytes, and the configs resolve to the same resolved.json.

    RECORD_INFER_GOLDEN=1 pytest python/tests/test_infer_golden.py     # rewrites the fixture (only ever done on main)
"""
import asyncio
import hashlib
import json
import os
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from riftzero.config import load_config, resolve  # noqa: E402
from riftzero.infer_server import Server  # noqa: E402
from riftzero.wire import Obs  # noqa: E402

FIXTURE = Path(__file__).parent / "fixtures" / "infer_golden.json"
CONFIGS = ("train.yaml", "train-epyc.yaml", "train-epyc-2.yaml", "train-epyc-3.yaml")
N5_INFERENCE_KEYS = ("route", "routeBands", "lengthSplit", "lengthSplitMin", "cpuAutocast")


def make_requests(n: int = 300, seed: int = 5) -> list[Obs]:
    """Deterministic requests of varying length on slots 0 (most), 2 and 4, as a server sees them during an eval."""
    rng = np.random.default_rng(seed)
    out = []
    for i in range(n):
        n_e, n_a = int(rng.integers(40, 108)), int(rng.integers(1, 30))
        slot = 0 if rng.random() < 0.9 else (2 if rng.random() < 0.5 else 4)
        out.append(Obs(tag=(slot << 24) | (i + 1), player=i % 2, n_e=n_e, n_a=n_a,
                       global_=rng.random(8, dtype=np.float32), entities=rng.random((n_e, 6), dtype=np.float32),
                       card_idx=rng.integers(2, 900, n_e).astype(np.int32), actions=rng.random((n_a, 5), dtype=np.float32),
                       ptr_idx=rng.integers(-1, n_e, (n_a, 3)).astype(np.int32), ptr_role=rng.integers(0, 4, (n_a, 3)).astype(np.int32),
                       ptr_val=rng.random((n_a, 3), dtype=np.float32)))
    return out


class Recording:
    """A backend that answers from the request alone and records which requests shared a forward pass."""
    name = "mock"
    n_slots = 5

    def __init__(self):
        self.batches: list[list[int]] = []

    def infer(self, batch):
        self.batches.append([o.tag for o in batch])
        return [(float(np.tanh(o.entities.sum() - o.n_e / 2)), (o.actions.sum(axis=1) + o.slot).astype(np.float32)) for o in batch]

    def maybe_reload(self):
        pass


class Writer:
    def __init__(self):
        self.buf = bytearray()

    def write(self, b):
        self.buf += b


def run_server(reqs, max_batch=64, n_writers=7, **server_kw):
    """Queue every request, then let the batcher drain the queue. -> (the batches as tag lists, bytes per writer)"""
    async def go():
        be = Recording()
        srv = Server(be, 1234, max_batch, 150.0, 3600.0, None, **server_kw)
        writers = [Writer() for _ in range(n_writers)]
        for i, o in enumerate(reqs):
            srv.queue.put_nowait((o, writers[i % n_writers]))
        task = asyncio.ensure_future(srv.batcher())
        while srv.stats["requests"] < len(reqs):
            await asyncio.sleep(0.01)
            if task.done():
                task.result()
        task.cancel()
        return be.batches, [bytes(w.buf) for w in writers], dict(srv.stats)
    return asyncio.run(go())


def digest_run(batches, bufs) -> dict:
    return {"forwards": len(batches), "batches_sha": hashlib.sha256(json.dumps(batches).encode()).hexdigest(),
            "first": batches[0][:6], "sizes": [len(b) for b in batches][:12],
            "bytes_sha": [hashlib.sha256(b).hexdigest() for b in bufs]}


def resolved_sha(name: str, tmp: Path) -> str:
    cfg = load_config(ROOT / "config" / name, {"run": {"runsDir": str(tmp)}})
    for k in N5_INFERENCE_KEYS:      # a config file may switch an option on; the record is of the same file with them off
        cfg["inference"].pop(k, None)
    cfg["eval"].pop("servers", None)
    r = resolve(cfg)
    s = json.dumps(r, sort_keys=True).replace(str(tmp), "<runs>").replace(str(ROOT), "<root>")
    return hashlib.sha256(s.encode()).hexdigest()


def current(tmp: Path) -> dict:
    batches, bufs, _ = run_server(make_requests())
    return {"server": digest_run(batches, bufs), "resolved": {n: resolved_sha(n, tmp) for n in CONFIGS if (ROOT / "config" / n).exists()}}


def test_golden(tmp_path):
    now = current(tmp_path)
    if os.environ.get("RECORD_INFER_GOLDEN"):
        FIXTURE.write_text(json.dumps(now, indent=1) + "\n")
    want = json.loads(FIXTURE.read_text())
    assert now["server"] == want["server"]
    for name, sha in want["resolved"].items():
        assert now["resolved"][name] == sha, f"{name} resolves differently with the options off"
