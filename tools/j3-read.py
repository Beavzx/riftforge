#!/usr/bin/env python3
"""J3: the read's table (docs/ai/value-s8-read.md). Every GPU arm on the test set and on test + late pooled, against the
GPU baseline and against the CPU baseline, with the replicate spread; the arms judged against another arm; A1 at 15/16
of the day in both sets. Numbers and by-game 95% intervals; reads <bundle>/probe and <bundle>/probe-gpu.

    PYTHONPATH=python python tools/j3-read.py <bundle> > read-table.md
"""
import json, sys
from pathlib import Path
import numpy as np
from riftzero.probe_read import B, Ratio, pct, se2, fd, f4, table

bundle = sys.argv[1]
bc, bg = B(bundle), B(bundle, "ab-gpu", "probe-gpu")
SETS = ("test", "late")


def pooled(b_a, a, b_r, r, metric, sets=SETS):
    """(value of a, value of r, a - r, interval) on the positions of `sets` together, paired by game."""
    keys, xa, xr = [], [], []
    for i, s in enumerate(sets):
        if not (b_a.has(a, s) and b_r.has(r, s)):
            return None
        m = bg.meta(s)
        A, R = b_a.score(a, s), b_r.score(r, s)
        keys.append(m["key"] + (i << 60))
        xa.append(se2(m, A) if metric == "v" else A["ce"].astype(np.float64))
        xr.append(se2(m, R) if metric == "v" else R["ce"].astype(np.float64))
    q = Ratio(np.concatenate(keys), None, 7001)
    ea, ba = q.of(np.concatenate(xa)); er, br = q.of(np.concatenate(xr))
    return ea, er, ea - er, pct(ba - br), q.games


def cell(x):
    return "-" if x is None else fd(x[2], x[3])


arms = ["A1_vsf025", "Nrep_A1", "A2_q05", "A3_vsf025_q05", "D1_reuse3_vsf0125", "B1_half_positions", "B2_half_games",
        "C1_lr3e5", "C2_lr2e4", "E1_hid0", "NQ_quarter_games", "NQ_quarter_positions", "NQ_blitz4", "NH_blitz4",
        "Nrep_baseline", "Nfp32_baseline"]
print("## A. Unseen value error: every GPU arm against the GPU baseline and against the CPU baseline\n")
n_t = len(np.unique(bg.meta("test")["key"])); n_l = len(np.unique(bg.meta("late")["key"]))
print(f"Test: {n_t} games, {len(bg.meta('test')['z'])} positions (written up to live.pt). Late: {n_l} games, {len(bg.meta('late')['z'])} positions "
      "(the 24 h after live.pt). Pooled: both. All scored by the CPU scorer in 32-bit floats. Arm minus baseline, by-game 95% interval.\n")
rows = []
for a in ["live", "baseline"] + arms:
    b_a = bg
    t = pooled(b_a, a, bg, "baseline", "v", ("test",)); l = pooled(b_a, a, bg, "baseline", "v", ("late",)); p = pooled(b_a, a, bg, "baseline", "v")
    tc = pooled(b_a, a, bc, "baseline", "v", ("test",)); pc = pooled(b_a, a, bc, "baseline", "v")
    rows.append([a, f4(t[0]) if t else "-", f4(l[0]) if l else "-", "-" if a == "baseline" else cell(t), "-" if a == "baseline" else cell(l),
                 "-" if a == "baseline" else cell(p), cell(tc), cell(pc)])
t = pooled(bc, "baseline", bg, "baseline", "v", ("test",)); l = pooled(bc, "baseline", bg, "baseline", "v", ("late",)); p = pooled(bc, "baseline", bg, "baseline", "v")
rows.append(["CPU baseline", f4(t[0]), f4(l[0]), cell(t), cell(l), cell(p), "-", "-"])
print(table(["net", "value error, test", "value error, late", "test: minus GPU baseline", "late: minus GPU baseline", "pooled: minus GPU baseline",
             "test: minus CPU baseline", "pooled: minus CPU baseline"], rows))
print("\n## B. Unseen policy loss: every GPU arm against the GPU baseline\n")
rows = []
for a in ["live"] + arms:
    t = pooled(bg, a, bg, "baseline", "ce", ("test",)); l = pooled(bg, a, bg, "baseline", "ce", ("late",)); p = pooled(bg, a, bg, "baseline", "ce")
    rows.append([a, f4(t[0]) if t else "-", cell(t), cell(l), cell(p)])
print(table(["net", "policy loss, test", "test: minus GPU baseline", "late: minus GPU baseline", "pooled: minus GPU baseline"], rows))
print("\n## C. Arms judged against another arm (GPU set)\n")
rows = []
for a, r in (("B2_half_games", "B1_half_positions"), ("D1_reuse3_vsf0125", "A1_vsf025"), ("A3_vsf025_q05", "A1_vsf025"), ("A3_vsf025_q05", "A2_q05"),
             ("NH_blitz4", "B2_half_games"), ("NQ_blitz4", "NQ_quarter_games"), ("NQ_quarter_positions", "NQ_quarter_games"),
             ("Nrep_A1", "A1_vsf025"), ("Nrep_A1", "Nrep_baseline"), ("A1_vsf025", "Nrep_baseline"), ("Nrep_A1", "baseline")):
    row = [a, r]
    for metric in ("v", "ce"):
        row += [cell(pooled(bg, a, bg, r, metric, ("test",))), cell(pooled(bg, a, bg, r, metric, ("late",))), cell(pooled(bg, a, bg, r, metric))]
    rows.append(row)
print(table(["arm", "against", "value error, test", "value error, late", "value error, pooled", "policy loss, test", "policy loss, late", "policy loss, pooled"], rows))
print("\n## D. A1 at 15/16 of the day, in both sets (the CPU run was stopped before A1 finished; its last snapshot survives)\n")
rows = []
for label, b in (("CPU run (32-bit floats)", bc), ("GPU run (bf16)", bg)):
    if b.has("A1_vsf025@f09915", "test") and b.has("baseline@f09915", "test"):
        row = [label]
        for sets in (("test",), ("late",), SETS):
            x = pooled(b, "A1_vsf025@f09915", b, "baseline@f09915", "v", sets)
            row += [f"{f4(x[0])} / {f4(x[1])}", cell(x)] if x else ["-", "-"]
        rows.append(row)
print(table(["set", "test: A1 / baseline", "test: A1 minus baseline", "late: A1 / baseline", "late: A1 minus baseline", "pooled: A1 / baseline", "pooled: A1 minus baseline"], rows))
for b_a, b_r, lab in ((bg, bc, "A1 snapshot, GPU minus CPU"), ):
    if bg.has("A1_vsf025@f09915", "test") and bc.has("A1_vsf025@f09915", "test"):
        x = [pooled(bg, "A1_vsf025@f09915", bc, "A1_vsf025@f09915", "v", s) for s in (("test",), ("late",), SETS)]
        y = [pooled(bg, "baseline@f09915", bc, "baseline@f09915", "v", s) for s in (("test",), ("late",), SETS)]
        print(f"\nThe same snapshot in the two runs (GPU minus CPU, unseen value error): A1 test {cell(x[0])}, late {cell(x[1])}, pooled {cell(x[2])}; "
              f"baseline test {cell(y[0])}, late {cell(y[1])}, pooled {cell(y[2])}.")
print("\n## E. Snapshots along the day (GPU set, test set)\n")
rows = []
for a in ("baseline", "A1_vsf025", "C1_lr3e5"):
    for k in ("00661", "02644", "05288", "07932", "09915"):
        n = f"{a}@f{k}"
        if bg.has(n, "test"):
            m = bg.meta("test"); q = Ratio(m["key"], None, 7002)
            e, _ = q.of(se2(m, bg.score(n, "test"))); c, _ = q.of(bg.score(n, "test")["ce"].astype(np.float64))
            rows.append([a, f"{int(k) / 10573:.2f}", f4(e), f4(c)])
    if bg.has(a, "test"):
        m = bg.meta("test"); q = Ratio(m["key"], None, 7002)
        e, _ = q.of(se2(m, bg.score(a, "test"))); c, _ = q.of(bg.score(a, "test")["ce"].astype(np.float64))
        rows.append([a, "1.00", f4(e), f4(c)])
print(table(["arm", "share of the day's files", "unseen value error", "unseen policy loss"], rows))
