#!/usr/bin/env python3
"""GPU inference benchmark for the live net (job N5; docs/ai/inference-throughput-2026-12.md has the reading rule).

Run it ONLY while the run is stopped (between `riftzero.stop` and `scripts/start.sh` of a restart). About 10 minutes:

    cd ~/riftforge && .venv/bin/python tools/gpu-infer-bench.py                 # everything, prints one table
    .venv/bin/python tools/gpu-infer-bench.py --check-only                      # only say who holds the GPU
    .venv/bin/python tools/gpu-infer-bench.py --skip compile,multi              # leave sections out (names below)
    CUDA_VISIBLE_DEVICES="" .venv/bin/python tools/gpu-infer-bench.py --device cpu --quick   # plumbing test, no GPU

It REFUSES to start (exit 3) when anything holds the GPU, when a riftzero trainer or inference server that could use
the GPU is alive, or when the run named by --run is running; it checks again before every section and stops at once if
the run comes back. It never writes under the run directory.

What it measures, with real archived positions (the newest files of --shards), the newest archived checkpoint and the
run's own inference settings (dtype, TF32, as python/riftzero/torch_backend.py sets them):

  size     evaluations a second against batch size, random batches (the live path: bf16 autocast)
  bands    the same with each batch drawn inside one length band (inference.route: length / inference.lengthSplit)
  evalmix  the cost of the small forward passes an eval adds to every batch (requests for other model slots)
  dtype    bf16 autocast (live) against fp16 autocast, fp32 with TF32, fp32 strict, and bf16 / fp16 weights without
           autocast (these take torch's fused encoder path, which autocast switches off)
  noise    how far the answers of each path are from fp32 strict on --positions positions, and how far two random
           batchings of the same positions are from each other on the live path (the noise the run already has)
  multi    1, 2, 4 and 6 processes on the card at once (4 x 116 is today's shape), random and banded, total throughput,
           and an eval's small passes on every server against on one server (eval.servers: 1);
           unlike the sections above, each process also pads its batches on the CPU, as a server's forward thread does
  compile  torch.compile on the live path (in a child process with a time limit, so it cannot eat the window)
  backend  the server's own backend (python/riftzero/torch_backend.py) as the run would use it, one fresh process an
           arm: today's settings, inference.dtype fp16w, inference.compile, and both. Per arm: evaluations a second,
           start-up time, graphs compiled at start-up, while serving and after a checkpoint reload, the first batch
           after the reload, memory, fp16 fallbacks and the fp16 check's readings, and the answers against fp32 strict.
           `--only backend` takes about 5 minutes.

Output: the table on stdout, and the same plus every number as JSON in --out (default
~/riftforge-evidence/<today>/n5-inference/).
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SECTIONS = ("size", "bands", "evalmix", "dtype", "noise", "multi", "compile", "backend")
NVSMI_DIR = Path.home() / "nvml-595.99"


# ----------------------------------------------------------------------------------------------------- the guard
def gpu_holders(run_dir: Path) -> list[str]:
    """Reasons not to touch the GPU now (empty = clear)."""
    why: list[str] = []
    me = {os.getpid(), os.getppid()}
    unreadable = 0
    for pid in os.listdir("/proc"):
        if not pid.isdigit() or int(pid) in me:
            continue
        try:
            cmd = open(f"/proc/{pid}/cmdline", "rb").read().replace(b"\0", b" ").decode(errors="replace").strip()
        except OSError:
            continue
        if "gpu-infer-bench" in cmd:
            continue   # this benchmark's own children
        holds = False
        try:
            for fd in os.listdir(f"/proc/{pid}/fd"):
                try:
                    t = os.readlink(f"/proc/{pid}/fd/{fd}")
                except OSError:
                    continue
                if re.match(r"/dev/nvidia(\d+|-uvm)$", t):
                    holds = True
                    break
        except OSError:
            unreadable += 1
        if holds:
            why.append(f"pid {pid} has the GPU open: {cmd[:110]}")
            continue
        if re.search(r"riftzero\.(train|infer_server|abtrain|smoke|torch_check)\b", cmd):
            try:
                env = open(f"/proc/{pid}/environ", "rb").read().split(b"\0")
                hidden = b"CUDA_VISIBLE_DEVICES=" in env
            except OSError:
                hidden = False
            if not hidden and "--backend mock" not in cmd:
                why.append(f"pid {pid} is a riftzero process that can use the GPU: {cmd[:110]}")
    smi = NVSMI_DIR / "usr/bin/nvidia-smi"
    if smi.exists():
        try:
            out = subprocess.run([str(smi), "--query-compute-apps=pid,used_memory", "--format=csv,noheader"], capture_output=True, text=True, timeout=15,
                                 env=dict(os.environ, LD_LIBRARY_PATH=str(NVSMI_DIR / "usr/lib/x86_64-linux-gnu"))).stdout
            for line in out.strip().splitlines():
                p = line.split(",")[0].strip()
                if p.isdigit() and int(p) not in me and not any(f"pid {p} " in w for w in why):
                    try:
                        cmd = open(f"/proc/{p}/cmdline", "rb").read().replace(b"\0", b" ").decode(errors="replace")
                    except OSError:
                        cmd = "?"
                    if "gpu-infer-bench" not in cmd:
                        why.append(f"pid {p} is on the GPU ({line.split(',')[1].strip()}): {cmd[:90]}")
        except Exception as e:  # noqa: BLE001
            why.append(f"could not ask nvidia-smi who is on the GPU ({e!r}); refusing to guess")
    try:
        st = json.loads((run_dir / "status.json").read_text())
        if st.get("state") == "running" and time.time() - float(st.get("updated", 0)) < 120:
            why.append(f"{run_dir.name} is running (status.json updated {time.time() - float(st['updated']):.0f} s ago)")
    except (OSError, ValueError):
        pass
    try:
        pid = int((run_dir / "run.pid").read_text().strip())
        os.kill(pid, 0)
        if not any("is running" in w for w in why):
            why.append(f"{run_dir.name}'s launcher (pid {pid}) is alive")
    except (OSError, ValueError):
        pass
    return why


def say(msg: str) -> None:
    print(f"[bench {dt.datetime.now().strftime('%H:%M:%S')}] {msg}", flush=True)


# ------------------------------------------------------------------------------------------------------ the data
def newest_ckpt(d: Path) -> Path:
    best = max(d.glob("step_*.pt"), key=lambda p: int(p.stem.split("_")[1]))
    return best


def load_frames(shards: Path, n: int) -> list[bytes]:
    from riftzero.dataset import read_shard
    names = sorted((x for x in os.listdir(shards) if x.endswith(".rfs")), key=lambda x: int(x.split("-")[1]))
    frames: list[bytes] = []
    for name in reversed(names):
        frames.extend(bytes(r.frame) for r in read_shard(shards / name))
        if len(frames) >= n:
            break
    return frames[:n]


def load_positions(shards: Path, n: int):
    from riftzero.wire import parse_obs
    return [parse_obs(f) for f in load_frames(shards, n)]


def write_frames(path: Path, frames: list[bytes]) -> None:
    import struct
    with open(path, "wb") as fh:
        for f in frames:
            fh.write(struct.pack("<I", len(f))); fh.write(f)


def read_frames(path: Path) -> list[bytes]:
    import struct
    data = Path(path).read_bytes()
    out, off = [], 0
    while off < len(data):
        (n,) = struct.unpack_from("<I", data, off)
        out.append(data[off + 4:off + 4 + n]); off += 4 + n
    return out


class Data:
    def __init__(self, obs, seed: int = 1):
        import numpy as np
        self.obs = obs
        self.ne = np.array([o.n_e for o in obs])
        self.rng = np.random.default_rng(seed)

    def thresholds(self, k: int):
        """k - 1 cuts into bands of equal work (rows + 1 per position), as the workers cut (client.ts lengthThresholds)"""
        import numpy as np
        hist = np.bincount(np.minimum(self.ne, 255), minlength=256).astype(float) * (np.arange(256) + 1)
        total, out, cum, n = hist.sum(), [], 0.0, 0
        for j in range(1, k):
            want = total * j / k
            while n < 256 and cum + hist[n] <= want:
                cum += hist[n]; n += 1
            if n < 256 and cum + hist[n] - want < want - cum:
                cum += hist[n]; n += 1
            out.append(n)
        return np.array(out, dtype=int)

    def batches(self, B: int, bands: int = 1, only: list[int] | None = None, cover: bool = False):
        """Index batches of B. bands = 1: random. bands = k: each batch inside one of k length bands (band i of `only`,
        default all, in turn). cover: every position exactly once (the last batch of a band may be short)."""
        import numpy as np
        if bands <= 1:
            perm = self.rng.permutation(len(self.obs))
            pools = [perm]
        else:
            band = np.searchsorted(self.thresholds(bands), self.ne, side="right")
            pools = [self.rng.permutation(np.nonzero(band == j)[0]) for j in (only if only is not None else range(bands))]
        per = []
        for p in pools:
            if cover:
                per.append([p[i:i + B] for i in range(0, len(p), B)])
            else:
                per.append([p[i * B:(i + 1) * B] for i in range(len(p) // B)] or [p])
        out = []
        for i in range(max(len(x) for x in per)):   # interleave the bands, as servers of different bands take turns
            out += [x[i] for x in per if i < len(x)]
        return out

    def collate(self, idx):
        from riftzero.dataset import collate_obs
        b = collate_obs([self.obs[j] for j in idx])
        b.pop("n_actions")
        return b


# ---------------------------------------------------------------------------------------------------- the paths
class Path_:
    """One way of running the net. kind: 'amp' (autocast with `dtype`, the live path when dtype is the run's),
    'fp32' (tf32 on or off), 'weights' (the model itself in `dtype`, no autocast)."""

    def __init__(self, name, model, device, kind, dtype=None, tf32=True, compiled=None):
        import torch
        self.name, self.device, self.kind, self.dtype, self.tf32 = name, device, kind, dtype, tf32
        if kind == "weights":
            import copy
            model = copy.deepcopy(model).to(dtype)
        self.model = compiled if compiled is not None else model
        self.torch = torch

    def to_device(self, b):
        torch = self.torch
        t = {k: torch.from_numpy(v).to(self.device, non_blocking=True) for k, v in b.items()}
        if self.kind == "weights":
            for k in ("global", "entities", "actions", "ptr_val"):
                t[k] = t[k].to(self.dtype)
        return t

    def run(self, b):
        """-> (value, logits) as float32 CPU tensors (this waits for the GPU, as the server does)"""
        torch = self.torch
        from riftzero.model import forward_batch
        if self.device.type == "cuda":
            torch.backends.cuda.matmul.allow_tf32 = self.tf32
            torch.backends.cudnn.allow_tf32 = self.tf32
        t = self.to_device(b)
        with torch.inference_mode():
            if self.kind == "amp":
                with torch.autocast(self.device.type, dtype=self.dtype):
                    v, lg = forward_batch(self.model, t)
            else:
                v, lg = forward_batch(self.model, t)
            return v.float().cpu(), lg.float().cpu()


def make_paths(model, device, live_dtype: str, which=None):
    import torch
    D = {"bf16": torch.bfloat16, "fp16": torch.float16}
    spec = {
        "live": lambda: Path_(f"{live_dtype} autocast (live)", model, device, "amp" if live_dtype in D else "fp32", D.get(live_dtype)),
        "fp16amp": lambda: Path_("fp16 autocast", model, device, "amp", torch.float16),
        "bf16amp": lambda: Path_("bf16 autocast", model, device, "amp", torch.bfloat16),
        "tf32": lambda: Path_("fp32 + TF32", model, device, "fp32", tf32=True),
        "fp32": lambda: Path_("fp32 strict", model, device, "fp32", tf32=False),
        "bf16w": lambda: Path_("bf16 weights, no autocast", model, device, "weights", torch.bfloat16),
        "fp16w": lambda: Path_("fp16 weights, no autocast", model, device, "weights", torch.float16),
    }
    return {k: spec[k] for k in (which or spec)}


def throughput(path: Path_, batches, seconds: float, warm: int = 6):
    """Loop over pre-collated batches for `seconds`. -> dict(evals/s, ms per forward, forwards, peak memory MB)"""
    torch = path.torch
    cuda = path.device.type == "cuda"
    for b in batches[:warm]:
        path.run(b)
    if cuda:   # this arm's own peak: without emptying the cache, "reserved" would carry over from the arms before it
        torch.cuda.synchronize(); torch.cuda.empty_cache(); torch.cuda.reset_peak_memory_stats()
    n = f = 0
    t0 = time.perf_counter()
    while True:
        for b in batches:
            path.run(b)
            n += b["global"].shape[0]; f += 1
            if time.perf_counter() - t0 >= seconds:
                break
        else:
            continue
        break
    dt_ = time.perf_counter() - t0
    out = {"evals_s": n / dt_, "ms_forward": dt_ / f * 1000, "forwards": f,
           "rows": float(sum(b["entities"].shape[1] * b["global"].shape[0] for b in batches) / sum(b["global"].shape[0] for b in batches))}
    if cuda:
        out["peak_alloc_mb"] = torch.cuda.max_memory_allocated() / 2**20
        out["peak_reserved_mb"] = torch.cuda.max_memory_reserved() / 2**20
    return out


def answers(path: Path_, data: Data, idx_batches):
    import numpy as np
    n = len(data.obs)
    v = np.zeros(n, np.float32); top = np.zeros(n, np.int64); gap = np.ones(n, np.float32); pol = [None] * n
    for ix in idx_batches:
        value, logits = path.run(data.collate(ix))
        value, logits = value.numpy(), logits.numpy()
        for r, j in enumerate(ix):
            lg = logits[r, : data.obs[j].n_a].astype(np.float64)
            e = np.exp(lg - lg.max()); p = e / e.sum()
            v[j] = value[r]; top[j] = int(p.argmax()); pol[j] = p
            if len(p) > 1:
                s = np.sort(p); gap[j] = s[-1] - s[-2]
    return v, top, pol, gap


def compare(a, b):
    import numpy as np
    dv = np.abs(a[0] - b[0])
    dp = np.array([np.abs(x - y).max() for x, y in zip(a[2], b[2])])
    flips = a[1] != b[1]
    return {"dv_mean": float(dv.mean()), "dv_p99": float(np.quantile(dv, 0.99)), "dv_max": float(dv.max()), "dp_mean": float(dp.mean()),
            "dp_max": float(dp.max()), "flips": int(flips.sum()), "flips_clear": int((flips & (np.minimum(a[3], b[3]) > 0.02)).sum()), "n": int(len(dv))}


# ------------------------------------------------------------------------------------------------- child process
def child_main(a):
    """One process of a `multi` arm (or the compile arm): load, warm up, wait for the start time, count, report."""
    import torch
    sys.path.insert(0, str(ROOT / "python"))
    from riftzero.model import build_from_checkpoint
    from riftzero.schema import load_schema
    device = torch.device("cuda:0" if a.device == "cuda" else "cpu")
    if a.device == "cpu":
        torch.set_num_threads(1)
    schema = load_schema(a.run)
    ck = torch.load(a.ckpt, map_location="cpu", weights_only=False)
    model = build_from_checkpoint(ck, schema.card_static).to(device).eval()
    data = Data(load_positions(a.shards, a.positions), seed=100 + a.child_seed)
    only = [int(x) for x in a.child_only.split(",")] if a.child_only else None
    # like a server's forward thread, a child pads each batch (collate_obs, CPU) and then runs it
    idx = data.batches(a.child_batch, a.child_bands, only)[:60]
    batches = [data.collate(ix) for ix in idx[:12]]
    compiled, compile_s = None, 0.0
    if a.child_compile:
        t0 = time.perf_counter()
        compiled = torch.compile(model, dynamic=True)
        p = make_paths(model, device, a.dtype, ["live"])["live"](); p.model = compiled
        for b in batches[:12]:   # the first calls compile; several shapes so that it settles on a dynamic kernel
            p.run(b)
        compile_s = time.perf_counter() - t0
    else:
        p = make_paths(model, device, a.dtype, ["live"])["live"]()
    for b in batches[:6]:
        p.run(b)
    ready = Path(a.child_ready)
    ready.write_text("ready")
    go = Path(a.child_go)
    while not go.exists():
        time.sleep(0.02)
    t_start, dur = (float(x) for x in go.read_text().split())
    while time.time() < t_start:
        time.sleep(0.001)
    if device.type == "cuda":
        torch.cuda.reset_peak_memory_stats()
    n = f = 0
    t0 = time.time()
    done = False
    x_n, x_size = (int(v) for v in a.child_extra.split("x")) if a.child_extra else (0, 0)
    small = data.batches(x_size)[:64] if x_n else []
    extra = c = 0
    while not done:
        for ix in idx:
            p.run(data.collate(ix))
            n += len(ix); f += 1
            for j in range(x_n):   # an eval's requests for other model slots: one small forward pass each
                sx = small[(c * x_n + j) % len(small)]
                p.run(data.collate(sx)); extra += len(sx)
            c += 1
            if time.time() - t0 >= dur:
                done = True
                break
    el = time.time() - t0
    out = {"evals": n, "extra_evals": extra, "forwards": f, "elapsed": el, "compile_s": compile_s,
           "rows": float(sum(int(data.ne[ix].max()) * len(ix) for ix in idx) / sum(len(ix) for ix in idx))}
    if device.type == "cuda":
        out["peak_reserved_mb"] = torch.cuda.max_memory_reserved() / 2**20
        free, total = torch.cuda.mem_get_info()
        out["card_used_mb"] = (total - free) / 2**20
    print("CHILD " + json.dumps(out), flush=True)


def backend_child(a):
    """One arm of the `backend` section: the server's own TorchBackend with the given inference settings, in a process
    of its own. Prints one "CHILD {json}" line and writes its answers on the shared positions to an .npz file."""
    import numpy as np
    import torch
    sys.path.insert(0, str(ROOT / "python"))
    from riftzero.schema import load_schema
    from riftzero.torch_backend import TorchBackend, compiled_graphs
    from riftzero.wire import parse_obs
    spec = json.loads(a.child_backend)
    cuda = a.device == "cuda"
    if not cuda:
        torch.set_num_threads(4)
    work = Path(spec["dir"])
    schema = load_schema(work)
    obs = [parse_obs(f) for f in read_frames(work / "frames.bin")]
    data = Data(obs, seed=7)
    idx = data.batches(116, 4)[:60]                      # throughput: a length band each, in turn
    cover = Data(obs, seed=8).batches(116, cover=True)   # answers: every position once, random batches
    inf = {"gpus": [0], "allowCpu": not cuda, "loadBest": False, "memoryFraction": 0, **spec["inference"]}
    g0 = compiled_graphs() or 0
    t0 = time.time()
    be = TorchBackend(work, schema, {"inference": inf}, 0 if cuda else None)
    start_s = time.time() - t0
    g1 = compiled_graphs() or 0
    for ix in idx[:6]:
        be.infer([obs[j] for j in ix])
    if cuda:
        torch.cuda.synchronize(); torch.cuda.empty_cache(); torch.cuda.reset_peak_memory_stats()
    n = f = 0
    t0 = time.time()
    done = False
    while not done:
        for ix in idx:
            be.infer([obs[j] for j in ix])
            n += len(ix); f += 1
            if time.time() - t0 >= spec["seconds"]:
                done = True
                break
    el = time.time() - t0
    out = {"evals_s": n / el, "forwards": f, "start_s": start_s, "graphs_at_start": g1 - g0}
    if cuda:
        out["peak_alloc_mb"] = torch.cuda.max_memory_allocated() / 2**20
        out["peak_reserved_mb"] = torch.cuda.max_memory_reserved() / 2**20
        free, total = torch.cuda.mem_get_info()
        out["card_used_mb"] = (total - free) / 2**20
    # the answers, and the odd shapes a server meets (one request, a few, one option)
    val = np.zeros(len(obs), np.float32); lg = [None] * len(obs)
    for ix in cover:
        for r, j in zip(be.infer([obs[j] for j in ix]), ix):
            val[j] = r[0]; lg[j] = np.asarray(r[1], np.float32)
    one = [i for i, o in enumerate(obs) if o.n_a == 1][:5]
    for ix in ([0], [1, 2, 3], one[:1] or [4], one or [5, 6]):
        be.infer([obs[j] for j in ix])
    g2 = compiled_graphs() or 0
    # a publish: the backend loads the checkpoint again as a new module; time the first batch on it
    old = be.models[0]
    be.mtimes.clear(); be.maybe_reload()
    t0 = time.time(); be.infer([obs[j] for j in idx[0]])
    if cuda:
        torch.cuda.synchronize()
    first_ms = (time.time() - t0) * 1000
    t0 = time.time(); be.infer([obs[j] for j in idx[0]]); usual_ms = (time.time() - t0) * 1000
    g3 = compiled_graphs() or 0
    out.update(compiled_while_serving=g2 - g1, compiled_after_reload=g3 - g2, reloaded=be.models[0] is not old,
               first_batch_after_reload_ms=first_ms, usual_batch_ms=usual_ms, stats=be.stats())
    np.savez(work / f"answers-{spec['key']}.npz", value=val, logits=np.concatenate(lg), n_a=np.array([len(x) for x in lg]))
    print("CHILD " + json.dumps(out), flush=True)


def run_children(a, tmp: Path, specs: list[dict], seconds: float, startup_timeout: float = 240.0):
    """specs: one dict per process (batch, bands, only, compile). -> list of child reports (or raises)."""
    go = tmp / f"go-{time.time_ns()}"
    procs, readies = [], []
    for i, s in enumerate(specs):
        ready = tmp / f"ready-{time.time_ns()}-{i}"
        cmd = [sys.executable, str(Path(__file__).resolve()), "--child", "--device", a.device, "--run", str(a.run), "--ckpt", str(a.ckpt),
               "--shards", str(a.shards), "--positions", str(min(a.positions, 4000)), "--dtype", a.dtype,
               "--child-batch", str(s["batch"]), "--child-bands", str(s.get("bands", 1)), "--child-only", ",".join(map(str, s.get("only") or [])),
               "--child-seed", str(i), "--child-ready", str(ready), "--child-go", str(go), "--child-extra", s.get("extra", "")] + (["--child-compile"] if s.get("compile") else [])
        procs.append(subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=os.environ.copy()))
        readies.append(ready)
    t0 = time.time()
    try:
        while not all(r.exists() for r in readies):
            for p in procs:
                if p.poll() is not None:
                    raise RuntimeError(f"a child exited during start-up: {p.stderr.read()[-400:]}")
            if time.time() - t0 > startup_timeout:
                raise RuntimeError(f"children not ready after {startup_timeout:.0f} s")
            time.sleep(0.1)
        go.write_text(f"{time.time() + 1.0} {seconds}")
        out = []
        for p in procs:
            so, se = p.communicate(timeout=seconds + 120)
            line = [x for x in so.splitlines() if x.startswith("CHILD ")]
            if not line:
                raise RuntimeError(f"a child gave no result: {se[-400:]}")
            out.append(json.loads(line[-1][6:]))
        return out
    finally:
        for p in procs:
            if p.poll() is None:
                p.kill()


# ----------------------------------------------------------------------------------------------------- the bench
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--run", type=Path, default=Path.home() / "riftforge" / "runs" / "epyc-3", help="read only: schema, card table, inference settings")
    ap.add_argument("--ckpt", type=Path, default=None, help="default: the newest step_N.pt of ~/ckpt-archive/<run name>")
    ap.add_argument("--shards", type=Path, default=None, help="default: ~/shard-archive/<run name>")
    ap.add_argument("--positions", type=int, default=10000)
    ap.add_argument("--seconds", type=float, default=3.0, help="per single-process arm")
    ap.add_argument("--multi-seconds", type=float, default=8.0)
    ap.add_argument("--compile-timeout", type=float, default=200.0)
    ap.add_argument("--skip", default="", help=f"comma list of sections to leave out: {', '.join(SECTIONS)}")
    ap.add_argument("--only", default="", help="comma list of sections to run")
    ap.add_argument("--device", choices=["cuda", "cpu"], default="cuda")
    ap.add_argument("--dtype", default=None, help="default: the run's inference.dtype")
    ap.add_argument("--quick", action="store_true", help="tiny arms (a plumbing test)")
    ap.add_argument("--check-only", action="store_true")
    ap.add_argument("--out", type=Path, default=None)
    # child-process arguments (internal)
    ap.add_argument("--child", action="store_true", help=argparse.SUPPRESS)
    for name, typ, d in (("batch", int, 116), ("bands", int, 1), ("only", str, ""), ("seed", int, 0), ("ready", str, ""), ("go", str, ""), ("extra", str, "")):
        ap.add_argument(f"--child-{name}", type=typ, default=d, help=argparse.SUPPRESS)
    ap.add_argument("--child-compile", action="store_true", help=argparse.SUPPRESS)
    ap.add_argument("--child-backend", default="", help=argparse.SUPPRESS)
    a = ap.parse_args()
    a.run = a.run.expanduser().resolve()
    name = a.run.name
    a.shards = (a.shards or Path.home() / "shard-archive" / name).expanduser()
    a.ckpt = (a.ckpt or newest_ckpt(Path.home() / "ckpt-archive" / name)).expanduser()
    inf = json.loads((a.run / "config.json").read_text())["inference"]
    a.dtype = a.dtype or inf.get("dtype", "bf16")
    if a.device == "cpu":
        os.environ["CUDA_VISIBLE_DEVICES"] = ""
    if a.child_backend:
        return backend_child(a)
    if a.child:
        return child_main(a)

    why = gpu_holders(a.run)
    if a.check_only or (why and a.device == "cuda"):
        if why:
            print("The GPU is NOT free; this benchmark will not start:" if a.device == "cuda" else "(--device cpu: these do not matter)")
            for w in why[:12]:
                print("  - " + w)
            if len(why) > 12:
                print(f"  ... and {len(why) - 12} more")
            print("Stop the run first (python -m riftzero.stop --run <dir>), wait for its processes to exit, then run this again.")
        else:
            print("The GPU is free: no process holds it, no riftzero process that could use it is alive, the run is not running.")
        if a.check_only:
            return 3 if why else 0
        if a.device == "cuda":
            return 3

    sections = [s for s in SECTIONS if s not in a.skip.split(",")] if not a.only else [s for s in SECTIONS if s in a.only.split(",")]
    if a.quick:
        a.seconds, a.multi_seconds, a.positions = 0.4, 1.0, min(a.positions, 480)
    sys.path.insert(0, str(ROOT / "python"))
    import numpy as np
    import torch
    from riftzero.model import build_from_checkpoint
    from riftzero.schema import load_schema

    if a.device == "cuda" and not torch.cuda.is_available():
        print("CUDA is not available to torch here; nothing measured.")
        return 2
    device = torch.device("cuda:0" if a.device == "cuda" else "cpu")
    if a.device == "cpu":
        torch.set_num_threads(4)
    t_all = time.time()
    out_dir = (a.out or Path.home() / "riftforge-evidence" / dt.date.today().isoformat() / "n5-inference").expanduser()
    out_dir.mkdir(parents=True, exist_ok=True)
    tmp = out_dir / f".bench-tmp-{os.getpid()}"
    tmp.mkdir(exist_ok=True)
    R: dict = {"when": dt.datetime.now(dt.timezone.utc).isoformat(), "device": a.device, "torch": torch.__version__, "ckpt": str(a.ckpt),
               "dtype": a.dtype, "positions": a.positions, "sections": sections, "failed": {}}
    if a.device == "cuda":
        R["gpu"] = torch.cuda.get_device_name(0)
        free, total = torch.cuda.mem_get_info()
        R["card_free_mb_at_start"], R["card_total_mb"] = free / 2**20, total / 2**20
    say(f"loading {a.positions} positions from {a.shards} and {a.ckpt.name}")
    schema = load_schema(a.run)
    ck = torch.load(a.ckpt, map_location="cpu", weights_only=False)
    model = build_from_checkpoint(ck, schema.card_static).to(device).eval()
    R["step"] = int(ck.get("step", 0)); R["model"] = {k: ck["model_cfg"].get(k) for k in ("size", "d_model", "layers", "heads", "ff")}
    data = Data(load_positions(a.shards, a.positions))
    R["positions"] = len(data.obs)
    R["rows_mean"] = float(data.ne.mean()); R["thresholds4"] = data.thresholds(4).tolist()
    paths = make_paths(model, device, a.dtype)
    live = paths["live"]()
    lines: list[str] = []

    def emit(s: str = ""):
        lines.append(s)
        print(s, flush=True)

    def guard_again():
        w = gpu_holders(a.run)
        if w and a.device == "cuda":
            say("STOPPING: the GPU is no longer free: " + w[0])
            finish(partial=True)
            sys.exit(4)

    def finish(partial=False):
        R["minutes"] = (time.time() - t_all) / 60
        R["partial"] = partial
        stamp = dt.datetime.now().strftime("%H%M%S")
        (out_dir / f"gpu-bench-{stamp}.json").write_text(json.dumps(R, indent=1))
        (out_dir / f"gpu-bench-{stamp}.txt").write_text("\n".join(lines) + "\n")
        import shutil
        shutil.rmtree(tmp, ignore_errors=True)
        say(f"{'PARTIAL ' if partial else ''}results in {out_dir}/gpu-bench-{stamp}.txt and .json ({R['minutes']:.1f} min)")

    def arm(key: str, fn):
        try:
            return fn()
        except Exception as e:  # noqa: BLE001  (one arm failing must not lose the others)
            R["failed"][key] = repr(e)[:300]
            if a.device == "cuda":
                torch.cuda.empty_cache()
            return None

    emit(f"GPU inference benchmark: {R.get('gpu', 'CPU (plumbing test: the numbers mean nothing)')}, torch {torch.__version__}, step {R['step']} "
         f"({R['model']['size']}: d {R['model']['d_model']}, {R['model']['layers']} layers), {len(data.obs)} positions, "
         f"{data.ne.mean():.1f} entity rows a position, live path = {a.dtype} autocast")
    f1 = lambda x, w=8: f"{x:{w}.0f}"

    # ---- size
    sizes = [1, 4, 16, 58, 116, 232, 464] if not a.quick else [4, 116]
    if "size" in sections:
        guard_again(); say("size: batch size sweep, random batches, live path")
        R["size"] = {}
        emit("\n[size] random batches, live path                     evals/s   ms/forward   padded rows   peak MB (alloc / reserved)")
        for B in sizes:
            r = arm(f"size_{B}", lambda: throughput(live, [data.collate(ix) for ix in data.batches(B)[: max(8, 2000 // B)]], a.seconds))
            if r:
                R["size"][B] = r
                emit(f"  batch {B:>4}                                         {f1(r['evals_s'])}   {r['ms_forward']:10.2f}   {r['rows']:11.1f}   "
                     f"{r.get('peak_alloc_mb', 0):6.0f} / {r.get('peak_reserved_mb', 0):.0f}")
        s = R["size"]
        if 4 in s and 116 in s:   # ms = fixed + per-position x B, from two points
            per = (s[116]["ms_forward"] - s[4]["ms_forward"]) / 112
            R["size_fit"] = {"fixed_ms": s[4]["ms_forward"] - 4 * per, "per_position_ms": per}
            emit(f"  a forward costs about {R['size_fit']['fixed_ms']:.2f} ms + {per * 1000:.1f} us a position (from batch 4 and 116)")

    # ---- bands
    if "bands" in sections:
        guard_again(); say("bands: batches inside one length band against random batches")
        R["bands"] = {}
        emit("\n[bands] live path                                      evals/s   ms/forward   padded rows   against random")
        for B, k in ([(116, 1), (116, 2), (116, 4), (116, 8), (232, 1), (232, 2), (232, 4), (464, 1), (464, 4), (58, 1), (58, 4), (58, 8)] if not a.quick else [(116, 1), (116, 4)]):
            r = arm(f"bands_{B}_{k}", lambda: throughput(live, [data.collate(ix) for ix in data.batches(B, k)[: max(16, 4000 // B)]], a.seconds))
            if r:
                R["bands"][f"{B}x{k}"] = r
                base = R["bands"].get(f"{B}x1")
                emit(f"  batch {B:>4}, {'random       ' if k == 1 else f'{k} length bands'}                      {f1(r['evals_s'])}   {r['ms_forward']:10.2f}   {r['rows']:11.1f}   "
                     + (f"x{r['evals_s'] / base['evals_s']:.3f}  (rows x{base['rows'] / r['rows']:.3f})" if base and k > 1 else ""))

    # ---- evalmix
    if "evalmix" in sections:
        guard_again(); say("evalmix: what an eval's small forward passes cost")
        R["evalmix"] = {}
        emit("\n[evalmix] one cycle of a server, live path            self-play evals/s   all evals/s   ms/cycle")
        plain = [data.collate(ix) for ix in data.batches(116)[:24]]
        small = [data.collate(ix) for ix in data.batches(3)[:48]]

        def cycles(extra: int, big: int = 116):
            bigs = plain if big == 116 else [data.collate(ix) for ix in data.batches(big)[:24]]
            for b in bigs[:4] + small[:4]:
                live.run(b)
            n = sp = c = 0
            t0 = time.perf_counter()
            while time.perf_counter() - t0 < a.seconds:
                b = bigs[c % len(bigs)]
                live.run(b); sp += b["global"].shape[0]; n += b["global"].shape[0]
                for j in range(extra):
                    s_ = small[(c * extra + j) % len(small)]
                    live.run(s_); n += s_["global"].shape[0]
                c += 1
            el = time.perf_counter() - t0
            return {"selfplay_evals_s": sp / el, "evals_s": n / el, "ms_cycle": el / c * 1000}
        for label, extra, big in (("116 self-play requests alone", 0, 116), ("110 + one forward of 3 (one other slot)", 1, 110), ("110 + two forwards of 3 (two other slots)", 2, 110),
                                  ("110 + three forwards of 3", 3, 110)):
            r = arm(f"evalmix_{extra}", lambda: cycles(extra, big))
            if r:
                R["evalmix"][extra] = r
                base = R["evalmix"].get(0)
                emit(f"  {label:<44}  {f1(r['selfplay_evals_s'], 12)}      {f1(r['evals_s'], 8)}   {r['ms_cycle']:8.2f}"
                     + (f"   self-play x{r['selfplay_evals_s'] / base['selfplay_evals_s']:.3f}" if base and extra else ""))

    # ---- dtype
    made: dict = {"live": live}

    def path_of(key):
        if key not in made:
            made[key] = paths[key]()
        return made[key]
    dkeys = ["live", "fp16amp", "tf32", "fp32", "bf16w", "fp16w"] if a.dtype == "bf16" else ["live", "bf16amp", "fp16amp", "tf32", "fp32", "bf16w", "fp16w"]
    if a.device == "cpu":
        dkeys = [k for k in dkeys if k not in ("fp16amp", "fp16w")] if a.quick else dkeys
    if "dtype" in sections:
        guard_again(); say("dtype: number formats and the fused encoder path")
        R["dtype"] = {}
        emit("\n[dtype] 4 length bands                                 batch 116 evals/s   batch 232 evals/s   against live   peak reserved MB")
        b116 = [data.collate(ix) for ix in data.batches(116, 4)[:32]]
        b232 = [data.collate(ix) for ix in data.batches(232, 4)[:16]]
        for k in dkeys:
            r1 = arm(f"dtype_{k}_116", lambda: throughput(path_of(k), b116, a.seconds))
            r2 = arm(f"dtype_{k}_232", lambda: throughput(path_of(k), b232, a.seconds)) if r1 else None
            if r1 and r2:
                R["dtype"][k] = {"116": r1, "232": r2, "name": made[k].name}
                base = R["dtype"].get("live")
                emit(f"  {made[k].name:<34}                   {f1(r1['evals_s'], 10)}          {f1(r2['evals_s'], 10)}         "
                     + (f"x{r1['evals_s'] / base['116']['evals_s']:.3f}" if base else "      ") + f"         {r1.get('peak_reserved_mb', 0):.0f}")

    # ---- noise
    if "noise" in sections:
        guard_again(); say(f"noise: answers on {len(data.obs)} positions against fp32 strict")
        R["noise"] = {}
        emit("\n[noise] value in [-1, 1]; policy = largest change of one option's probability; 'clear' = the two best options more than 0.02 apart")
        emit("                                                        value |d|: mean      p99      max    policy: mean      max    top move differs (clear)")
        r1 = data.batches(116, cover=True); r2 = data.batches(116, cover=True); bd = data.batches(116, 4, cover=True)
        ref = arm("noise_ref", lambda: answers(path_of("fp32"), data, r1))
        A: dict = {}

        def row(label, key, x, y):
            if x is None or y is None:
                return
            c = compare(x, y); R["noise"][key] = c
            emit(f"  {label:<52}  {c['dv_mean']:9.2e} {c['dv_p99']:8.2e} {c['dv_max']:8.2e}   {c['dp_mean']:9.2e} {c['dp_max']:8.2e}    {c['flips']:5d} ({c['flips_clear']}) of {c['n']}")
        A["live_r1"] = arm("noise_live_r1", lambda: answers(live, data, r1))
        A["live_r2"] = arm("noise_live_r2", lambda: answers(live, data, r2))
        A["live_bd"] = arm("noise_live_bd", lambda: answers(live, data, bd))
        A["ref_bd"] = arm("noise_ref_bd", lambda: answers(path_of("fp32"), data, bd))
        row("live, random batching vs another random batching", "live_null", A["live_r1"], A["live_r2"])
        row("live, 4 length bands vs random batching", "live_banded", A["live_bd"], A["live_r1"])
        row("fp32 strict, 4 length bands vs random batching", "fp32_banded", A["ref_bd"], ref)
        row("live (random) vs fp32 strict", "live_vs_fp32", A["live_r1"], ref)
        row("live (4 length bands) vs fp32 strict", "live_banded_vs_fp32", A["live_bd"], ref)
        for k in dkeys:
            if k in ("live", "fp32"):
                continue
            x = arm(f"noise_{k}", lambda: answers(path_of(k), data, r1))
            row(f"{paths[k]().name if k not in made else made[k].name} vs fp32 strict", f"{k}_vs_fp32", x, ref)

    made.clear()   # free the copies before other processes share the card (`live` itself goes in the multi section)
    if a.device == "cuda":
        torch.cuda.empty_cache()

    # ---- multi
    if "multi" in sections:
        guard_again(); say("multi: several processes on the card at once (each loads the model and pads its own batches; about 20 s an arm)")
        R["multi"] = {}
        emit("\n[multi] processes x batch, live path, each process pads its batches as a server does")
        emit("                                                      total evals/s   against 4 x 116 random   padded rows   card memory used MB")
        del live, model
        if a.device == "cuda":
            torch.cuda.empty_cache()
        arms = [("4 x 116 random (today)", "4x116r", [dict(batch=116)] * 4),
                ("4 x 116, a length band each (route: length)", "4x116b", [dict(batch=116, bands=4, only=[i]) for i in range(4)]),
                ("2 x 232 random", "2x232r", [dict(batch=232)] * 2),
                ("2 x 232, a length band each", "2x232b", [dict(batch=232, bands=2, only=[i]) for i in range(2)]),
                ("2 x 116, two bands each (route + lengthSplit 2)", "2x116b", [dict(batch=116, bands=4, only=[0, 1]), dict(batch=116, bands=4, only=[2, 3])]),
                ("1 x 464 random", "1x464r", [dict(batch=464)]),
                ("1 x 116, four bands in turn (lengthSplit 4)", "1x116b", [dict(batch=116, bands=4)]),
                ("1 x 232, two bands in turn (lengthSplit 2)", "1x232b", [dict(batch=232, bands=2)]),
                ("6 x 77, a length band each", "6x77b", [dict(batch=77, bands=6, only=[i]) for i in range(6)]),
                ("4 x (110 + 3 + 3): an eval on every server (today)", "4x110e", [dict(batch=110, extra="2x3")] * 4),
                ("3 x 116 + 1 x (110 + 12 + 12): eval.servers 1", "3x116+e", [dict(batch=116)] * 3 + [dict(batch=110, extra="2x12")])]
        if a.quick:
            arms = arms[:2] + arms[5:6] + arms[-2:]
        for label, key, specs in arms:
            guard_again()
            rs = arm(f"multi_{key}", lambda: run_children(a, tmp, specs, a.multi_seconds))
            if rs:
                tot = sum(r["evals"] / r["elapsed"] for r in rs)   # the big batches only: an eval's small passes are not counted
                R["multi"][key] = {"evals_s": tot, "extra_evals_s": sum(r.get("extra_evals", 0) / r["elapsed"] for r in rs), "per_process": rs, "rows": float(np.mean([r["rows"] for r in rs])),
                                   "card_used_mb": max(r.get("card_used_mb", 0) for r in rs)}
                base = R["multi"].get("4x116r")
                ex = R["multi"][key]["extra_evals_s"]
                emit(f"  {label:<50}  {f1(tot, 10)}   " + (f"x{tot / base['evals_s']:.3f}" if base else "      ").ljust(22)
                     + f"   {R['multi'][key]['rows']:11.1f}   {R['multi'][key]['card_used_mb']:8.0f}" + (f"   (+ {ex:.0f} eval requests/s served)" if ex else ""))

    # ---- compile
    if "compile" in sections:
        guard_again(); say(f"compile: torch.compile(dynamic=True) on the live path, in a child with a {a.compile_timeout:.0f} s limit")
        emit("\n[compile] 1 process, batch 116, 4 length bands in turn  evals/s   against the same uncompiled   compile + first calls (s)")
        plain = arm("compile_plain", lambda: run_children(a, tmp, [dict(batch=116, bands=4)], a.multi_seconds))
        comp = arm("compile_on", lambda: run_children(a, tmp, [dict(batch=116, bands=4, compile=True)], a.multi_seconds, startup_timeout=a.compile_timeout))
        if plain:
            p_ = plain[0]["evals"] / plain[0]["elapsed"]
            emit(f"  uncompiled                                            {f1(p_)}")
            R["compile"] = {"plain": p_}
            if comp:
                c_ = comp[0]["evals"] / comp[0]["elapsed"]
                R["compile"].update(compiled=c_, compile_s=comp[0]["compile_s"])
                emit(f"  torch.compile(model, dynamic=True)                    {f1(c_)}   x{c_ / p_:.3f}                         {comp[0]['compile_s']:.0f}")
            else:
                emit(f"  torch.compile: no result ({R['failed'].get('compile_on', '?')[:120]})")

    # ---- backend
    if "backend" in sections:
        guard_again(); say("backend: the server's own backend with today's settings, fp16w, compile, and both (a fresh process each)")
        if a.device == "cuda":
            torch.cuda.empty_cache()
        work = tmp / "backend"
        (work / "ckpt").mkdir(parents=True, exist_ok=True)
        for f in ("schema.json", "card_static.f32", "card_index.json"):
            if (a.run / f).exists() and not (work / f).exists():
                (work / f).symlink_to((a.run / f).resolve())
        if not (work / "ckpt" / "latest.pt").exists():
            (work / "ckpt" / "latest.pt").symlink_to(a.ckpt.resolve())
        frames = load_frames(a.shards, len(data.obs))
        write_frames(work / "frames.bin", frames)
        from riftzero.wire import parse_obs
        bdata = Data([parse_obs(f) for f in frames], seed=8)
        cover = bdata.batches(116, cover=True)           # the children's batches (same seed, same positions)
        strict = Path_("fp32 strict", build_from_checkpoint(ck, schema.card_static).to(device).eval(), device, "fp32", tf32=False)
        ref = arm("backend_ref", lambda: answers(strict, bdata, cover))
        del strict
        if a.device == "cuda":
            torch.cuda.empty_cache()
        R["backend"] = {}
        arms_b = [("today (" + a.dtype + " autocast)", "today", {"dtype": a.dtype}),
                  ("inference.dtype: fp16w", "fp16w", {"dtype": "fp16w", "fp16CheckEvery": 20}),
                  ("inference.compile: true", "compile", {"dtype": a.dtype, "compile": True}),
                  ("fp16w + compile", "both", {"dtype": "fp16w", "fp16CheckEvery": 20, "compile": True})]
        if a.device == "cpu":
            for x in arms_b:
                x[2].update(cpuAutocast=True)
        for label, key, infk in arms_b:
            guard_again()
            spec = {"dir": str(work), "key": key, "seconds": a.multi_seconds, "inference": infk}

            def one():
                cmd = [sys.executable, str(Path(__file__).resolve()), "--device", a.device, "--run", str(a.run), "--ckpt", str(a.ckpt),
                       "--shards", str(a.shards), "--child-backend", json.dumps(spec)]
                p = subprocess.run(cmd, capture_output=True, text=True, timeout=a.compile_timeout + 240, env=os.environ.copy())
                line = [x for x in p.stdout.splitlines() if x.startswith("CHILD ")]
                if not line:
                    raise RuntimeError(f"no result: {p.stderr[-400:]}")
                r = json.loads(line[-1][6:])
                z = np.load(work / f"answers-{key}.npz")
                off = np.concatenate([[0], np.cumsum(z["n_a"])])
                v = z["value"]; top = np.zeros(len(v), np.int64); gap = np.ones(len(v), np.float32); pol = [None] * len(v)
                for j in range(len(v)):
                    lgj = z["logits"][off[j]:off[j + 1]].astype(np.float64)
                    e = np.exp(lgj - lgj.max()); pj = e / e.sum()
                    top[j] = int(pj.argmax()); pol[j] = pj
                    if len(pj) > 1:
                        srt = np.sort(pj); gap[j] = srt[-1] - srt[-2]
                if ref is not None:
                    r["vs_fp32"] = compare((v, top, pol, gap), ref)
                return r
            r = arm(f"backend_{key}", one)
            if r:
                R["backend"][key] = dict(r, label=label)
        B_ = R["backend"]
        if B_:
            base = B_.get("today")
            emit("\n[backend] the server's backend, batch 116 in 4 length bands, one fresh process an arm")
            emit("                              evals/s  against today  start-up s  graphs: start / serving / after reload  first batch after reload ms (usual)  peak MB alloc / reserved")
            for key, r in B_.items():
                emit(f"  {r['label']:<26}  {f1(r['evals_s'], 7)}  " + (f"x{r['evals_s'] / base['evals_s']:.3f}" if base else "").ljust(13)
                     + f"  {r['start_s']:9.0f}   {r['graphs_at_start']:5d} / {r['compiled_while_serving']} / {r['compiled_after_reload']}".ljust(42)
                     + f"  {r['first_batch_after_reload_ms']:8.1f} ({r['usual_batch_ms']:.1f})".ljust(36)
                     + f"  {r.get('peak_alloc_mb', 0):.0f} / {r.get('peak_reserved_mb', 0):.0f}")
            emit("  answers against fp32 strict       value |d|: mean      p99      max    policy: mean      max    top move differs (clear)    fp16: fallbacks; check batches, mean, max")
            for key, r in B_.items():
                c = r.get("vs_fp32")
                if not c:
                    continue
                st = r.get("stats") or {}
                fc = st.get("fp16Check") or {}
                emit(f"  {r['label']:<26}        {c['dv_mean']:9.2e} {c['dv_p99']:8.2e} {c['dv_max']:8.2e}   {c['dp_mean']:9.2e} {c['dp_max']:8.2e}    {c['flips']:5d} ({c['flips_clear']}) of {c['n']}"
                     + (f"      {st.get('fp16Fallbacks')}; {fc.get('batches')}, {fc.get('meanDv', 0):.1e}, {fc.get('maxDv', 0):.1e}" if "fp16Fallbacks" in st else ""))

    if R["failed"]:
        emit("\nArms that failed (the rest of the table stands):")
        for k, v in R["failed"].items():
            emit(f"  {k}: {v[:200]}")
    emit("\nReading rule: docs/ai/inference-throughput-2026-12.md, section 'Reading the benchmark'.")
    finish()
    return 0


if __name__ == "__main__":
    sys.exit(main())
