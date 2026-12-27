"""Several arms of an arms file trained on the same batches, with one replay window in memory (job S9, 2026-12-27).

    python -m riftzero.abshare --bundle <ab-bundle> --arms config/ab-arms-s9.yaml --only A,B,C --out <dir> --threads 5
                               [--snap-files N] [--dose-log] [--log-every N] [--train-sample N] [--max-steps N] [--no-score]

Why: an arm of riftzero.abtrain keeps the whole 2,000,000-position window in memory (about 70 GB on an epyc-3 bundle).
Arms that share a seed and differ only in how the loss is computed draw the very same batches, so one process (the
feeder) keeps the window and makes each batch once, and one process per arm trains on it. Memory is one window, not one
per arm; each arm has its own threads.

What is the same as `abtrain --arm X` run alone, bit for bit when the arm has the same number of threads
(python/tests/test_ab_s9.py checks the weights, the snapshots and the dose log):
  - the feeder runs abtrain.train_arm's own data side (the files, the pacing rule, the window's sampler, make_batch,
    the battlefield-slot swap), with the first arm's settings; the arms must agree on everything that side reads
    (checked at the start: seed, batch size, reuse, window, per-position cap, swap probability, which extra columns a
    batch carries, no thinning, stream sampling);
  - each arm process runs train_arm's own training side from its own torch generator, seeded as alone, so its
    card-identity dropout draws and its valueSampleFrac rows are the ones it would draw alone.
Each arm writes what abtrain writes (<out>/ckpt/<arm>.pt, its snapshots, <out>/<arm>.npz, <out>/arms/<arm>.json) and
logs to <out>/logs/<arm>.log. The feeder writes the dose log (one for all arms: they drew the same positions) as
<out>/dose/<first arm>.npz and logs to stdout.

An arm process that dies is dropped and the others go on; the exit code is then 1. CPU only: the GPU is never asked for.
"""
from __future__ import annotations

import argparse
import json
import multiprocessing as mp
import os
import sys
from pathlib import Path

os.environ["CUDA_VISIBLE_DEVICES"] = ""   # before torch: the card is the live run's


def batch_side(spec: dict, cfg: dict) -> dict:
    """Everything the data side of train_arm reads: two arms can share batches only if this is equal."""
    from .abtrain import arm_seed
    from .config import deep_merge
    from .train import LossOpts, per_position_cap
    c = deep_merge(cfg, {"train": spec.get("train") or {}, "model": spec.get("model") or {}})
    tc = c["train"]
    lo = LossOpts(tc)
    return {"seed": arm_seed(spec, c), "start": spec.get("start", "resume"), "sampling": spec.get("sampling", "stream"),
            "static": spec.get("static"), "batchSize": int(tc["batchSize"]), "maxSampleReuse": float(tc["maxSampleReuse"]),
            "replayPositions": int(tc["replayPositions"]), "perPositionCap": int(per_position_cap(tc)),
            "bfSwapProb": float(tc.get("bfSwapProb", 0.0) or 0.0), "aux_on": bool(lo.aux_on), "hid_on": bool(lo.hid_on),
            "value_selfplay_only": bool(lo.value_selfplay_only),
            "keepPositions": float(spec.get("keepPositions", 1.0)), "keepGames": float(spec.get("keepGames", 1.0)),
            "valueOnlyRows": int(spec.get("valueOnlyRows", 0) or 0), "hide": json.dumps(c.get("env") or {}, sort_keys=True)}


class Arm:
    """One arm's end of the feed. A send to a process that has died drops the arm; the others go on."""

    def __init__(self, name: str, proc, conn):
        self.name, self.proc, self.conn, self.dead = name, proc, conn, False

    def send(self, msg) -> None:
        if self.dead:
            return
        try:
            self.conn.send(msg)
        except (BrokenPipeError, ConnectionResetError, OSError) as e:
            self.dead = True
            print(f"[abshare] arm {self.name} is gone ({type(e).__name__}): dropped, the others go on", flush=True)


def _arm_main(conn, argv: list[str], log: str, threads: int) -> None:
    """An arm process: abtrain's own main, fed by the feeder."""
    sys.stdout = sys.stderr = open(log, "a", buffering=1)
    import torch
    torch.set_num_threads(int(threads))
    from . import abtrain
    abtrain.main(argv, feed=conn)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="riftzero.abshare")
    ap.add_argument("--bundle", required=True)
    ap.add_argument("--arms", required=True)
    ap.add_argument("--only", required=True, help="the arms to train together, comma-separated")
    ap.add_argument("--out", default=None, help="default <bundle>/ab")
    ap.add_argument("--threads", type=int, required=True, help="threads of each arm process (the feeder uses one more)")
    ap.add_argument("--max-steps", type=int, default=None)
    ap.add_argument("--train-sample", type=int, default=0)
    ap.add_argument("--no-score", action="store_true")
    ap.add_argument("--log-every", type=int, default=200)
    ap.add_argument("--snap-files", type=int, default=0)
    ap.add_argument("--dose-log", action="store_true")
    a = ap.parse_args(argv)
    import torch

    from . import abtrain
    bundle = Path(a.bundle).resolve()
    out = Path(a.out).resolve() if a.out else bundle / "ab"
    names = [n for n in a.only.split(",") if n]
    if len(set(names)) != len(names) or not names:
        raise SystemExit("[abshare] --only: one or more different arms")
    arms = abtrain.load_arms(a.arms)
    best = (out / "best_a.txt").read_text().strip() if (out / "best_a.txt").exists() else None
    specs = {n: abtrain.resolve_arm(arms, n, best) for n in names}
    cfg = json.loads((bundle / "config.json").read_text())
    sides = {n: batch_side(specs[n], cfg) for n in names}
    first = sides[names[0]]
    for n in names[1:]:
        diff = {k: (first[k], sides[n][k]) for k in first if sides[n][k] != first[k]}
        if diff:
            raise SystemExit(f"[abshare] {n} cannot share batches with {names[0]}: {diff}")
    if first["sampling"] != "stream" or first["keepPositions"] < 1.0 or first["keepGames"] < 1.0 or first["static"] not in (None, "v1"):
        raise SystemExit("[abshare] shared arms use stream sampling, no thinning and the bundle's own card table")
    (out / "logs").mkdir(parents=True, exist_ok=True)
    torch.set_num_threads(1)                       # the feeder itself: one thread
    os.environ["OMP_NUM_THREADS"] = os.environ["MKL_NUM_THREADS"] = str(int(a.threads))   # inherited by the arm processes
    ctx = mp.get_context("spawn")
    feeds: list[Arm] = []
    for n in names:
        child_argv = ["--bundle", str(bundle), "--arms", str(a.arms), "--arm", n, "--out", str(out), "--cpu",
                      "--train-sample", str(a.train_sample), "--log-every", str(a.log_every)] + (["--no-score"] if a.no_score else [])
        recv, send = ctx.Pipe(duplex=False)
        p = ctx.Process(target=_arm_main, args=(recv, child_argv, str(out / "logs" / f"{n}.log"), a.threads), name=f"arm-{n}")
        p.start()
        recv.close()
        feeds.append(Arm(n, p, send))
    print(f"[abshare] {len(names)} arms on the same batches ({', '.join(names)}), {a.threads} threads each, seed {first['seed']}; "
          f"logs in {out / 'logs'}", flush=True)
    try:
        abtrain.train_arm(bundle, names[0], specs[names[0]], out, torch.device("cpu"), a.max_steps, a.log_every, a.snap_files,
                          a.dose_log, tee=feeds)
    finally:
        for f in feeds:
            try:
                f.conn.close()
            except OSError:
                pass
    bad = []
    for f in feeds:
        f.proc.join()
        if f.proc.exitcode != 0 or f.dead:
            bad.append(f"{f.name} (exit {f.proc.exitcode})")
    print(f"[abshare] done: {len(names) - len(bad)} of {len(names)} arms finished" + (f"; FAILED: {', '.join(bad)}" if bad else ""), flush=True)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
