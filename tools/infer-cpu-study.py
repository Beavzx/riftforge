#!/usr/bin/env python3
"""CPU study for docs/ai/inference-throughput-2026-12.md (job N5). Never touches a GPU: it hides them before torch loads.

    CUDA_VISIBLE_DEVICES="" nice -n 19 .venv/bin/python tools/infer-cpu-study.py <what> [--ckpt F] [--shards DIR] [--files 40]

  padding   padded rows of a batch by batch size: random batches, length bands (2, 3, 4, 6, 8), one sorted queue split in k
  rows      P1 + P2: forward time of random against banded batches of 116, and against rows / batch size / option rows
  noise     P6: how far the answers move between two batchings of the same positions (bf16 autocast, fp32)

Positions are the recorded decisions of the newest shard files; the checkpoint is a live one. Timings are thread CPU
time on one thread with the arms interleaved (the box is busy, so wall time would measure the neighbours).
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

os.environ["CUDA_VISIBLE_DEVICES"] = ""
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "python"))

import numpy as np  # noqa: E402
import torch  # noqa: E402

from riftzero.dataset import collate_obs, read_shard  # noqa: E402
from riftzero.model import build_from_checkpoint, forward_batch  # noqa: E402
from riftzero.wire import parse_obs  # noqa: E402


def load_obs(shards: Path, files: int, limit: int = 0):
    names = sorted((n for n in os.listdir(shards) if n.endswith(".rfs")), key=lambda n: int(n.split("-")[1]))[-files:]
    obs = []
    for n in names:
        obs.extend(parse_obs(r.frame) for r in read_shard(shards / n))
    return obs[:limit] if limit else obs


def load_model(ckpt: Path, run: Path):
    from riftzero.schema import load_schema
    schema = load_schema(run)
    ck = torch.load(ckpt, map_location="cpu", weights_only=False)
    return build_from_checkpoint(ck, schema.card_static).eval(), int(ck.get("step", 0))


def bands_of(ne: np.ndarray, k: int) -> np.ndarray:
    """k - 1 thresholds that cut the positions into k bands of equal work (rows + 1 per position), as
    src/ai/selfplay/client.ts lengthThresholds does; band of n = number of thresholds <= n."""
    hist = np.bincount(np.minimum(ne, 255), minlength=256).astype(float) * (np.arange(256) + 1)
    total, out, cum, n = hist.sum(), [], 0.0, 0
    for j in range(1, k):
        want = total * j / k
        while n < 256 and cum + hist[n] <= want:
            cum += hist[n]; n += 1
        if n < 256 and cum + hist[n] - want < want - cum:
            cum += hist[n]; n += 1
        out.append(n)
    return np.array(out, dtype=int)


def padded_rows(ne: np.ndarray, idx_batches) -> tuple[float, float]:
    """(mean real rows per position, mean padded rows per position) over the batches."""
    real = sum(int(ne[b].sum()) for b in idx_batches)
    pad = sum(int(ne[b].max()) * len(b) for b in idx_batches)
    n = sum(len(b) for b in idx_batches)
    return real / n, pad / n


def cmd_padding(a):
    obs = load_obs(a.shards, a.files)
    ne = np.array([o.n_e for o in obs]); na = np.array([o.n_a for o in obs])
    rng = np.random.default_rng(1)
    q = lambda v: [int(x) for x in np.quantile(v, [0.1, 0.25, 0.5, 0.75, 0.9, 1.0])]
    print(f"{len(obs)} positions from the {a.files} newest files of {a.shards}")
    print(f"entity rows: mean {ne.mean():.1f}, p10/p25/p50/p75/p90/max {q(ne)};  options: mean {na.mean():.1f}, {q(na)}")
    res = {"n": len(obs), "ne_mean": float(ne.mean()), "na_mean": float(na.mean())}
    print("\nPadded entity rows per position (the transformer reads 1 + this many tokens per position). pad% = padded / real - 1")
    print(f"{'batch':>6} | {'random':>14} | " + " | ".join(f"{k} bands".rjust(14) for k in (2, 3, 4, 6, 8)) + " | " + " | ".join(f"queue/{k}".rjust(14) for k in (2, 4)))
    for B in (16, 32, 58, 116, 232, 464):
        cells = []
        perm = rng.permutation(len(obs))
        nb = len(obs) // B
        _, p = padded_rows(ne, [perm[i * B:(i + 1) * B] for i in range(nb)])
        cells.append(p); res[f"random_{B}"] = p
        for k in (2, 3, 4, 6, 8):
            th = bands_of(ne, k); band = np.searchsorted(th, ne, side="right")
            batches = []
            for j in range(k):   # each band's server batches B positions of its own stream
                ix = rng.permutation(np.nonzero(band == j)[0])
                batches += [ix[i * B:(i + 1) * B] for i in range(len(ix) // B)]
            _, p = padded_rows(ne, batches); cells.append(p); res[f"bands{k}_{B}"] = p
        for k in (2, 4):   # one server takes k*B waiting requests, sorts them by length and runs k forwards of B
            batches = []
            for i in range(len(obs) // (k * B)):
                ix = perm[i * k * B:(i + 1) * k * B]; ix = ix[np.argsort(ne[ix], kind="stable")]
                batches += [ix[j * B:(j + 1) * B] for j in range(k)]
            _, p = padded_rows(ne, batches) if batches else (0, float("nan")); cells.append(p); res[f"queue{k}_{B}"] = p
        print(f"{B:>6} | " + " | ".join(f"{c:6.1f} ({(c / ne.mean() - 1) * 100:4.0f}%)" for c in cells))
    th4 = bands_of(ne, 4)
    print(f"\nfour-band thresholds (equal work: rows + 1 per position): {th4.tolist()}  -> shares of the requests "
          f"{[round(float((np.searchsorted(th4, ne, side='right') == j).mean()), 3) for j in range(4)]}")
    # option rows: padded to the batch's largest option count
    perm = rng.permutation(len(obs)); B = 116
    pa = np.mean([na[perm[i * B:(i + 1) * B]].max() for i in range(len(obs) // B)])
    print(f"option rows in a random batch of 116: mean {na.mean():.1f} real, padded to {pa:.1f}")
    res["na_pad_116"] = float(pa); res["thresholds4"] = th4.tolist()
    if a.out:
        Path(a.out).write_text(json.dumps(res, indent=1))


def tensors(obs):
    b = collate_obs(obs)
    return {k: torch.from_numpy(v) for k, v in b.items() if k != "n_actions"}


def timed(model, t, reps=1):
    best = 1e9
    for _ in range(reps):
        t0 = time.thread_time()
        with torch.inference_mode():
            forward_batch(model, t)
        best = min(best, time.thread_time() - t0)
    return best


def cmd_rows(a):
    torch.set_num_threads(1)
    obs = load_obs(a.shards, a.files)
    model, step = load_model(a.ckpt, a.run)
    ne = np.array([o.n_e for o in obs]); na = np.array([o.n_a for o in obs])
    rng = np.random.default_rng(2)
    B, N = 116, a.batches
    th = bands_of(ne, 4); band = np.searchsorted(th, ne, side="right")
    rand = [rng.choice(len(obs), B, replace=False) for _ in range(N)]
    # banded arm: batch i comes from band i % 4, so each band weighs as it does on four servers
    by = [np.nonzero(band == j)[0] for j in range(4)]
    banded = [rng.choice(by[i % 4], B, replace=False) for i in range(N)]
    print(f"step {step}; {len(obs)} positions; fp32, one thread; {N} batches of {B} per arm, interleaved; thread CPU time")
    tr = tb = 0.0; rr = rb = 0
    timed(model, tensors([obs[i] for i in rand[0]]))   # warm-up
    per = []
    for i in range(N):
        for arm, ix in (("r", rand[i]), ("b", banded[i])):
            t = tensors([obs[j] for j in ix])
            dt = timed(model, t)
            rows = int(ne[ix].max())
            per.append((arm, rows, int(na[ix].max()), dt))
            if arm == "r":
                tr += dt; rr += rows
            else:
                tb += dt; rb += rows
    print(f"P1  random: {tr / N * 1000:.1f} ms a batch, padded to {rr / N:.1f} rows;  banded: {tb / N * 1000:.1f} ms, {rb / N:.1f} rows")
    print(f"P1  time random / banded = {tr / tb:.3f}   (rows random / banded = {rr / rb:.3f})")
    # halves, as a repeat
    h = N // 2
    r1 = sum(p[3] for p in per[:2 * h] if p[0] == "r") / sum(p[3] for p in per[:2 * h] if p[0] == "b")
    r2 = sum(p[3] for p in per[2 * h:] if p[0] == "r") / sum(p[3] for p in per[2 * h:] if p[0] == "b")
    print(f"P1  first half {r1:.3f}, second half {r2:.3f}")
    # P2: least squares of time on (1, rows + 1, padded options) over all 2N batches
    X = np.array([[1.0, p[1] + 1, p[2]] for p in per]); y = np.array([p[3] for p in per]) * 1000
    coef, *_ = np.linalg.lstsq(X, y, rcond=None)
    fit = X @ coef
    print(f"P2  ms per batch of {B} = {coef[0]:.1f} + {coef[1]:.3f} x tokens + {coef[2]:.3f} x padded options   (R2 {1 - ((y - fit) ** 2).sum() / ((y - y.mean()) ** 2).sum():.3f})")
    print(f"P2  at 100 tokens and 30 padded options: fixed {coef[0] / (coef[0] + coef[1] * 100 + coef[2] * 30) * 100:.0f}%, "
          f"tokens {coef[1] * 100 / (coef[0] + coef[1] * 100 + coef[2] * 30) * 100:.0f}%, options {coef[2] * 30 / (coef[0] + coef[1] * 100 + coef[2] * 30) * 100:.0f}%")
    # P2b: time against batch size, positions drawn at random
    print("P2b batch size -> ms per position (random batches, 8 each):")
    for b in (1, 4, 16, 58, 116, 232):
        ts, n = 0.0, 0
        for _ in range(8 if b > 4 else 24):
            ix = rng.choice(len(obs), b, replace=False)
            ts += timed(model, tensors([obs[j] for j in ix])); n += b
        print(f"      {b:>4}: {ts / n * 1000:.2f} ms a position")
    if a.out:
        Path(a.out).write_text(json.dumps({"step": step, "ratio": tr / tb, "rows_ratio": rr / rb, "coef": coef.tolist(), "per": per}))


def answers(model, obs, batches, amp):
    v = np.zeros(len(obs), np.float32); top = np.zeros(len(obs), np.int64); pol = [None] * len(obs)
    for ix in batches:
        t = tensors([obs[j] for j in ix])
        with torch.inference_mode(), torch.autocast("cpu", dtype=torch.bfloat16, enabled=amp):
            value, logits = forward_batch(model, t)
        value = value.float().numpy(); logits = logits.float().numpy()
        for r, j in enumerate(ix):
            lg = logits[r, : obs[j].n_a]
            v[j] = value[r]; top[j] = int(lg.argmax())
            e = np.exp(lg - lg.max()); pol[j] = e / e.sum()
    return v, top, pol


def compare(name, A, B, obs):
    dv = np.abs(A[0] - B[0])
    multi = np.array([o.n_a > 1 for o in obs])
    flips = int(((A[1] != B[1]) & multi).sum())
    dp = np.array([np.abs(a - b).max() for a, b in zip(A[2], B[2])])
    # a flip only matters when the two best options are not a near tie
    gap = [float(np.sort(a)[-1] - np.sort(a)[-2]) if len(a) > 1 else 1.0 for a in A[2]]
    big = int(sum(1 for i in range(len(obs)) if A[1][i] != B[1][i] and gap[i] > 0.02))
    print(f"{name:<34} value: mean |d| {dv.mean():.2e}, p99 {np.quantile(dv, 0.99):.2e}, max {dv.max():.2e};  "
          f"policy: max |dp| mean {dp.mean():.2e}, max {dp.max():.2e};  top move differs {flips}/{int(multi.sum())} "
          f"({big} with the top two more than 0.02 apart)")
    return {"name": name, "dv_mean": float(dv.mean()), "dv_p99": float(np.quantile(dv, 0.99)), "dv_max": float(dv.max()),
            "dp_mean": float(dp.mean()), "dp_max": float(dp.max()), "flips": flips, "multi": int(multi.sum()), "flips_clear": big}


def cmd_noise(a):
    torch.set_num_threads(a.threads)
    obs = load_obs(a.shards, a.files, a.positions)
    model, step = load_model(a.ckpt, a.run)
    ne = np.array([o.n_e for o in obs])
    rng = np.random.default_rng(3)
    B = 116
    split = lambda perm: [perm[i:i + B] for i in range(0, len(perm), B)]
    r1, r2 = split(rng.permutation(len(obs))), split(rng.permutation(len(obs)))
    th = bands_of(ne, 4); band = np.searchsorted(th, ne, side="right")
    banded = []
    for j in range(4):
        banded += split(rng.permutation(np.nonzero(band == j)[0]))
    single = [np.array([i]) for i in range(len(obs))]
    print(f"step {step}; {len(obs)} positions; batches of {B}; CPU kernels (a proxy for the GPU's)")
    out = []
    f1 = answers(model, obs, r1, False); f2 = answers(model, obs, r2, False); fb = answers(model, obs, banded, False)
    fs = answers(model, obs, single, False)
    out.append(compare("fp32  random vs random", f1, f2, obs))
    out.append(compare("fp32  banded vs random", fb, f1, obs))
    out.append(compare("fp32  alone (no padding) vs random", fs, f1, obs))
    b1 = answers(model, obs, r1, True); b2 = answers(model, obs, r2, True); bb = answers(model, obs, banded, True)
    out.append(compare("bf16  random vs random", b1, b2, obs))
    out.append(compare("bf16  banded vs random", bb, b1, obs))
    out.append(compare("bf16  random vs fp32", b1, f1, obs))
    out.append(compare("bf16  banded vs fp32", bb, f1, obs))
    if a.out:
        Path(a.out).write_text(json.dumps(out, indent=1))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("what", choices=["padding", "rows", "noise"])
    ap.add_argument("--shards", type=Path, default=Path.home() / "shard-archive" / "epyc-3")
    ap.add_argument("--run", type=Path, default=Path.home() / "riftforge" / "runs" / "epyc-3", help="for schema.json and the card table (read only)")
    ap.add_argument("--ckpt", type=Path, default=Path.home() / "ckpt-archive" / "epyc-3" / "step_282000.pt")
    ap.add_argument("--files", type=int, default=40)
    ap.add_argument("--batches", type=int, default=100)
    ap.add_argument("--positions", type=int, default=2000)
    ap.add_argument("--threads", type=int, default=1)
    ap.add_argument("--out", default=None)
    a = ap.parse_args()
    {"padding": cmd_padding, "rows": cmd_rows, "noise": cmd_noise}[a.what](a)


if __name__ == "__main__":
    main()
