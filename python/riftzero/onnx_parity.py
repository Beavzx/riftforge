"""Evaluator parity for the browser bot: PyTorch vs the page's OnnxEvaluator (tools/neural-parity.ts) on the same frames.

    python -m riftzero.onnx_parity shards  --run runs/<name> --n 200 --out frames.bin
        sample positions from the run's newest shards (length-prefixed RFO1 frames)
    python -m riftzero.onnx_parity compare --run runs/<name> --which step_N --frames frames.bin --results onnx.bin
        PyTorch (CPU, fp32, batch of one through collate_obs, exactly like the inference server) on every frame,
        compared with the RFR1 results of the TypeScript OnnxEvaluator. Fails above --tol (default 1e-4).
Read-only on the run directory.
"""
from __future__ import annotations

import argparse
import random
import struct
import sys
from pathlib import Path

import numpy as np
import torch

from .checkpoints import ckpt_dir
from .dataset import collate_obs, read_shard
from .model import batch_to_torch, build_from_checkpoint, forward_batch
from .schema import load_schema
from .wire import parse_obs, parse_result


def read_frames(path: str | Path) -> list[bytes]:
    data = Path(path).read_bytes()
    out, k = [], 0
    while k + 4 <= len(data):
        (n,) = struct.unpack_from("<I", data, k)
        out.append(data[k + 4:k + 4 + n])
        k += 4 + n
    return out


def cmd_shards(a) -> None:
    run = Path(a.run)
    schema = load_schema(run)
    files = sorted((run / "shards").glob("*.rfs"), key=lambda p: p.stat().st_mtime)[-a.files:]
    rng = random.Random(a.seed)
    recs = []
    for f in files:
        recs += read_shard(f, schema.schema_hash)
    pick = rng.sample(recs, min(a.n, len(recs)))
    with open(a.out, "wb") as fh:
        for r in pick:
            fh.write(struct.pack("<I", len(r.frame)) + bytes(r.frame))
    print(f"shards: {len(pick)} positions from {len(files)} shards -> {a.out}")


def cmd_compare(a) -> None:
    run = Path(a.run)
    schema = load_schema(run)
    src = ckpt_dir(run) / (a.which if a.which.endswith(".pt") else f"{a.which}.pt")
    ck = torch.load(src, map_location="cpu", weights_only=False)
    model = build_from_checkpoint(ck, schema.card_static).eval()
    frames, results = read_frames(a.frames), read_frames(a.results)
    if len(frames) != len(results):
        raise SystemExit(f"{len(frames)} frames but {len(results)} results")
    dv = dl = 0.0
    same_argmax = 0
    for f, r in zip(frames, results):
        o = parse_obs(f)
        b = batch_to_torch(collate_obs([o]), "cpu")
        with torch.no_grad():
            v, lg = forward_batch(model, b)
        tv, tl = float(v[0]), lg[0, : o.n_a].numpy()
        _, ov, ol, _ = parse_result(r)
        dv = max(dv, abs(tv - ov))
        dl = max(dl, float(np.abs(tl - ol).max()))
        same_argmax += int(np.argmax(tl) == np.argmax(ol))
    print(f"compare: {len(frames)} positions  max |value diff| {dv:.2e}  max |logit diff| {dl:.2e}  "
          f"same argmax {same_argmax}/{len(frames)}")
    if dv > a.tol or dl > a.tol:
        sys.exit(1)


def main(argv=None) -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("shards")
    s.add_argument("--run", required=True); s.add_argument("--n", type=int, default=200)
    s.add_argument("--files", type=int, default=4); s.add_argument("--seed", type=int, default=1)
    s.add_argument("--out", required=True)
    c = sub.add_parser("compare")
    c.add_argument("--run", required=True); c.add_argument("--which", required=True)
    c.add_argument("--frames", required=True); c.add_argument("--results", required=True)
    c.add_argument("--tol", type=float, default=1e-4)
    a = ap.parse_args(argv)
    torch.set_num_threads(2)
    {"shards": cmd_shards, "compare": cmd_compare}[a.cmd](a)


if __name__ == "__main__":
    main()
