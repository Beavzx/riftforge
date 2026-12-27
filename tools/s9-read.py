#!/usr/bin/env python3
"""S9: the tables of the value study after A1 (docs/ai/value-s9-protocol.md). Numbers and by-game 95% intervals only.

    PYTHONPATH=python python tools/s9-read.py tables <bundle> > tables.md     # everything scored so far
    PYTHONPATH=python python tools/s9-read.py early  <bundle>                 # the early check (exit 3: stop)

Reads three sets of scores in J3's bundle, all made by the same CPU scorer (riftzero.probe) on the same positions:
  probe-s9   this study's arms (trained by riftzero.abshare into ab-s9; seed 9, CPU, 32-bit floats)
  probe-gpu  J3's GPU set (seed 1, bf16): A1_vsf025, A3_vsf025_q05, D1_reuse3_vsf0125, baseline and their snapshots
  probe      J3's stopped CPU run (seed 1, 32-bit floats): baseline, A1's snapshot at 15/16 of the day
"""
import json
import sys
from pathlib import Path

import numpy as np

from riftzero.probe_read import B, Ratio, calib, fa, f4, fd, pct, se2, table, weight_move

A1, Q, H, F = "S9_A1", "S9_A1_q05", "S9_vsf0125", "S9_vsf05"
ARMS = [(Q, "A1 + valueTargetQ 0.5"), (H, "valueSampleFrac 0.125"), (F, "valueSampleFrac 0.5")]
SNAPS = ("00661", "02644", "05288", "07932", "09915")
SETS = ("test", "late")
FLOOR = 0.005          # rule N: the smallest gain worth a restart (protocol section 5)
VALID_BAR = 0.011      # validity: |S9 A1 minus J3's GPU A1| pooled (protocol section 4)
EFFECT_BAR = -0.019    # validity: S9 A1 minus the GPU baseline pooled (half of A1's -0.0372)


def pooled(b_a, a, b_r, r, metric="v", sets=SETS, seed=7001):
    """(value of a, value of r, a - r, interval, games) on the positions of `sets` together, paired by game."""
    keys, xa, xr = [], [], []
    for i, s in enumerate(sets):
        if not (b_a.has(a, s) and b_r.has(r, s)):
            return None
        m = b_a.meta(s)
        A, R = b_a.score(a, s), b_r.score(r, s)
        keys.append(m["key"] + (i << 60))
        xa.append(se2(m, A) if metric == "v" else A["ce"].astype(np.float64))
        xr.append(se2(m, R) if metric == "v" else R["ce"].astype(np.float64))
    q = Ratio(np.concatenate(keys), None, seed)
    ea, ba = q.of(np.concatenate(xa)); er, br = q.of(np.concatenate(xr))
    return ea, er, ea - er, pct(ba - br), q.games


def cell(x):
    return "-" if x is None else fd(x[2], x[3])


def three(b_a, a, b_r, r, metric="v"):
    return [cell(pooled(b_a, a, b_r, r, metric, (s,))) for s in SETS] + [cell(pooled(b_a, a, b_r, r, metric))]


def level(b, n, s, metric="v"):
    if not b.has(n, s):
        return "-"
    m = b.meta(s)
    q = Ratio(m["key"], None, 7002)
    sc = b.score(n, s)
    return f4(q.of(se2(m, sc) if metric == "v" else sc["ce"].astype(np.float64))[0])


def cmd_early(bundle: str) -> int:
    """The S9 A1's first snapshot against the first snapshot of J3's CPU A1 (the same arm, 32-bit floats on the CPU,
    another seed). Stop when their unseen value errors are more than 0.010 apart or the weights moved less than half or
    more than twice as far from init.pt."""
    bs = B(bundle, "ab-s9", "probe-s9")
    a, r = f"{A1}@f{SNAPS[0]}", f"J3cpu_A1@f{SNAPS[0]}"
    out = {"a": a, "ref": r}
    w = weight_move(bs, bs.ab / "ckpt" / f"{a}.pt", bs.dir / "ab" / "ckpt" / f"A1_vsf025@f{SNAPS[0]}.pt")
    out["weights"] = w
    ok_w = 0.5 <= w["ratio"] <= 2.0
    ok_v = None
    x = pooled(bs, a, bs, r, "v", ("test",)) if (bs.has(a, "test") and bs.has(r, "test")) else None
    if x is not None:
        out.update(v_mse_a=x[0], v_mse_ref=x[1], v_mse_diff=x[2], v_mse_diff_ci=x[3], games=x[4])
        ok_v = abs(x[2]) <= 0.010
    out["checks"] = {"weight move ratio in [0.5, 2]": bool(ok_w), "|unseen value error apart| <= 0.010": ok_v}
    out["pass"] = bool(ok_w and ok_v is not False)
    out["complete"] = ok_v is not None
    (bs.ab / "early-check.json").write_text(json.dumps(out, indent=1, default=float))
    print(f"[early] {a} against {r}: weights moved {w['arm_from_init']:.3f} against {w['live_from_init']:.3f} from init "
          f"(ratio {w['ratio']:.2f})" + (f"; unseen value error {f4(x[0])} against {f4(x[1])}, apart {fd(x[2], x[3])}" if x else
                                         "; value error not scored yet") + f"; {'PASS' if out['pass'] else 'FAIL: stop'}", flush=True)
    return 0 if out["pass"] else 3


def cmd_tables(bundle: str) -> int:
    bs, bg, bc = B(bundle, "ab-s9", "probe-s9"), B(bundle, "ab-gpu", "probe-gpu"), B(bundle)
    n_t, n_l = len(np.unique(bg.meta("test")["key"])), len(np.unique(bg.meta("late")["key"]))
    print("# S9 tables: the value after A1 (made by tools/s9-read.py; numbers only)\n")
    print(f"Test: {n_t} games, {len(bg.meta('test')['z'])} positions (written up to live.pt). Late: {n_l} games, "
          f"{len(bg.meta('late')['z'])} positions (the 24 h after live.pt). Pooled: both. Unseen games only. Every net scored by "
          "the same CPU scorer in 32-bit floats. Differences are row minus reference with a by-game 95% bootstrap interval "
          "(paired on the same positions); negative is better.\n")
    have = [a for a, _ in ARMS if bs.has(a, "test")]
    if not bs.has(A1, "test"):
        print("The S9 A1 is not scored yet.")
        return 0

    print("## A. Levels\n")
    rows = []
    for lab, b, n in ([("S9 A1 (seed 9, CPU)", bs, A1)] + [(f"S9 {d}", bs, a) for a, d in ARMS if a in have] +
                      [("J3 GPU A1 (seed 1, bf16)", bg, "A1_vsf025"), ("J3 GPU A3 = A1 + valueTargetQ 0.5", bg, "A3_vsf025_q05"),
                       ("J3 GPU D1 = reuse 3, valueSampleFrac 0.125", bg, "D1_reuse3_vsf0125"), ("J3 GPU baseline (valueSampleFrac 1)", bg, "baseline"),
                       ("J3 CPU baseline", bc, "baseline"), ("live.pt (step 282,000)", bg, "live")]):
        rows.append([lab, level(b, n, "test"), level(b, n, "late"), level(b, n, "test", "ce"), level(b, n, "late", "ce")])
    print(table(["net", "value error, test", "value error, late", "policy loss, test", "policy loss, late"], rows))

    print("\n## B. Run-to-run spread: the same arm trained twice\n")
    pairs = [("S9 A1 minus J3 GPU A1, end of the day (other seed, other device)", bs, A1, bg, "A1_vsf025"),
             ("S9 A1 minus J3 GPU A1, at 15/16 (other seed, other device)", bs, f"{A1}@f09915", bg, "A1_vsf025@f09915"),
             ("S9 A1 minus J3 CPU A1, at 15/16 (other seed, same device)", bs, f"{A1}@f09915", bc, "A1_vsf025@f09915"),
             ("J3 GPU A1 minus J3 CPU A1, at 15/16 (same seed, other device)", bg, "A1_vsf025@f09915", bc, "A1_vsf025@f09915"),
             ("J3 GPU baseline minus J3 CPU baseline, end (same seed, other device)", bg, "baseline", bc, "baseline")]
    rows, spread = [], []
    for lab, b_a, a, b_r, r in pairs:
        p = pooled(b_a, a, b_r, r)
        rows.append([lab] + three(b_a, a, b_r, r) + [cell(pooled(b_a, a, b_r, r, "ce"))])
        if p is not None:
            spread.append((abs(p[2]), lab))
    print(table(["pair", "value error, test", "value error, late", "value error, pooled", "policy loss, pooled"], rows))
    S = max(spread)[0] if spread else float("nan")
    new = [x for x in spread if x[1].startswith("S9 A1")]
    print(f"\nSpread S (protocol section 5: the largest pooled |difference| above) = **{S:.4f}** ({max(spread)[1]}). "
          f"The largest among the pairs with the S9 A1 in them: {max(new)[0]:.4f}." if new else f"\nSpread S = {S:.4f}.")
    bar = max(S, FLOOR)
    print(f"Rule N's bar = the larger of S and {FLOOR} = **{bar:.4f}**.")

    print("\n## C. Validity of the S9 A1\n")
    v1, v2, v3 = pooled(bs, A1, bg, "A1_vsf025"), pooled(bs, A1, bg, "baseline"), pooled(bs, A1, bc, "baseline")
    rows = [["S9 A1 minus J3 GPU A1"] + three(bs, A1, bg, "A1_vsf025") + [f"|pooled| at most {VALID_BAR}",
                                                                         "-" if v1 is None else ("pass" if abs(v1[2]) <= VALID_BAR else "FAIL")],
            ["S9 A1 minus J3 GPU baseline (A1's effect; J3: -0.0372 pooled)"] + three(bs, A1, bg, "baseline") +
            [f"pooled at most {EFFECT_BAR}, interval below 0", "-" if v2 is None else ("pass" if v2[2] <= EFFECT_BAR and v2[3][1] < 0 else "FAIL")],
            ["S9 A1 minus J3 CPU baseline (J3's CPU A1 at 15/16: -0.0327 pooled)"] + three(bs, A1, bc, "baseline") + ["reported", "-"]]
    print(table(["what", "value error, test", "value error, late", "value error, pooled", "bar", "result"], rows))
    ec = bs.ab / "early-check.json"
    if ec.exists():
        e = json.loads(ec.read_text())
        print(f"\nEarly check ({e['a']} against {e['ref']}): weights moved {e['weights']['arm_from_init']:.3f} against "
              f"{e['weights']['live_from_init']:.3f} from init.pt (ratio {e['weights']['ratio']:.2f})"
              + (f"; unseen value error {f4(e['v_mse_a'])} against {f4(e['v_mse_ref'])}, apart {fd(e['v_mse_diff'], tuple(e['v_mse_diff_ci']))}"
                 if "v_mse_diff" in e else "") + f": {'pass' if e['pass'] else 'FAIL'}.")

    print("\n## D. Arms against the S9 A1 (paired: same seed, same batches, same device)\n")
    rows = []
    for a, d in ARMS:
        if a in have:
            rows.append([d] + three(bs, a, bs, A1) + three(bs, a, bs, A1, "ce"))
    print(table(["arm", "value error, test", "value error, late", "value error, pooled", "policy loss, test", "policy loss, late",
                 "policy loss, pooled"], rows) if rows else "No arm scored yet.")

    print("\n## E. Arms against J3's GPU A1 (not paired in training: other seed, other device)\n")
    rows = []
    for a, d in ARMS:
        if a in have:
            rows.append([d] + three(bs, a, bg, "A1_vsf025") + [cell(pooled(bs, a, bg, "A1_vsf025", "ce"))])
    print(table(["arm", "value error, test", "value error, late", "value error, pooled", "policy loss, pooled"], rows) if rows else "No arm scored yet.")

    print("\n## F. The same contrasts in J3's GPU set (seed 1), and across the two sets\n")
    rows = [["J3 GPU A3 minus J3 GPU A1 (A1 + valueTargetQ 0.5 against A1)"] + three(bg, "A3_vsf025_q05", bg, "A1_vsf025") + [cell(pooled(bg, "A3_vsf025_q05", bg, "A1_vsf025", "ce"))],
            ["J3 GPU D1 minus J3 GPU A1 (reuse 3 with 0.125 against A1)"] + three(bg, "D1_reuse3_vsf0125", bg, "A1_vsf025") + [cell(pooled(bg, "D1_reuse3_vsf0125", bg, "A1_vsf025", "ce"))]]
    if Q in have:
        rows.append(["S9 A1 + valueTargetQ 0.5 minus J3 GPU A3 (the same arm twice)"] + three(bs, Q, bg, "A3_vsf025_q05") + [cell(pooled(bs, Q, bg, "A3_vsf025_q05", "ce"))])
    if H in have:
        rows.append(["S9 valueSampleFrac 0.125 minus S9 A1 + valueTargetQ 0.5"] + three(bs, H, bs, Q) + [cell(pooled(bs, H, bs, Q, "ce"))] if Q in have else
                    ["S9 valueSampleFrac 0.125 minus J3 GPU D1"] + three(bs, H, bg, "D1_reuse3_vsf0125") + ["-"])
    print(table(["pair", "value error, test", "value error, late", "value error, pooled", "policy loss, pooled"], rows))

    print("\n## G. Along the day: unseen value error on the test set at each scored snapshot\n")
    rows = []
    for k in SNAPS + ("end",):
        nm = lambda a: a if k == "end" else f"{a}@f{k}"   # noqa: E731
        row = ["end" if k == "end" else f"{int(k) / 10573:.2f}"]
        for b, a in ((bg, "baseline"), (bg, "A1_vsf025"), (bc, "A1_vsf025"), (bs, A1), (bs, Q), (bs, H), (bs, F)):
            row.append(level(b, nm(a), "test"))
        x = pooled(bs, nm(Q), bs, nm(A1), "v", ("test",)) if bs.has(nm(Q), "test") and bs.has(nm(A1), "test") else None
        y = pooled(bs, nm(H), bs, nm(A1), "v", ("test",)) if bs.has(nm(H), "test") and bs.has(nm(A1), "test") else None
        rows.append(row + [cell(x), cell(y)])
    print(table(["share of the day's files", "J3 GPU baseline", "J3 GPU A1", "J3 CPU A1", "S9 A1", "S9 A1 + Q 0.5", "S9 0.125", "S9 0.5",
                 "A1 + Q 0.5 minus S9 A1", "0.125 minus S9 A1"], rows))

    print("\n## H. What each net still recognises of the games it trained on, and its calibration\n")
    print("In-window: positions of every 24th training file written in the last 12 h before live.pt (still in the window when an "
          "arm ends). Unseen, same age: test positions of the same 12 h. Gap = in-window minus unseen (negative: better on games "
          "it trained on). Calibration: slope of the result on the value over all test positions (1 = neither over- nor "
          "under-confident).\n")
    rows = []
    for lab, b, n in ([("J3 GPU baseline", bg, "baseline"), ("J3 GPU A1", bg, "A1_vsf025"), ("J3 GPU A3", bg, "A3_vsf025_q05"), ("S9 A1", bs, A1)] +
                      [(f"S9 {d}", bs, a) for a, d in ARMS if a in have]):
        if not (b.has(n, "twW") and b.has(n, "test")):
            continue
        mi, mu, mt = b.meta("twW"), b.meta("testW"), b.meta("test")
        qi, qu, qt = Ratio(mi["key"], None, 4002), Ratio(mu["key"], None, 4003), Ratio(mt["key"], None, 4001)
        ei, bi = qi.of(se2(mi, b.score(n, "twW"))); eu, bu = qu.of(se2(mu, b.score(n, "testW")))
        slope, bslope, gain, bgain = calib(mt, b.score(n, "test"), qt)
        rows.append([lab, fa(ei, pct(bi)), fa(eu, pct(bu)), f"{ei - eu:+.4f}", fa(slope, pct(bslope)), fa(gain, pct(bgain))])
    print(table(["net", "in-window value error", "unseen value error, same age", "gap", "calibration slope", "error a rescaling removes"], rows)
          if rows else "Not scored yet.")

    print("\n## I. Rule N, applied to the numbers above (protocol section 5)\n")
    rows = []
    for a, d in ARMS:
        if a not in have:
            continue
        p, l, c = pooled(bs, a, bs, A1), pooled(bs, a, bs, A1, "v", ("late",)), pooled(bs, a, bs, A1, "ce")
        if p is None or l is None or c is None:
            continue
        r1, r2 = p[2] <= -bar, p[3][1] < 0
        r3 = "same sign" if l[2] < 0 else ("other sign, interval clear of zero: unstable" if l[3][0] > 0 else "other sign, interval includes zero")
        r4 = c[2] <= 0.003
        g = pooled(bs, a, bg, "A1_vsf025")
        rows.append([d, cell(p), f"{'yes' if r1 else 'no'} (bar {bar:.4f})", "yes" if r2 else "no", f"{cell(l)}: {r3}", f"{cell(c)}: {'yes' if r4 else 'no'}",
                     cell(g), "**met**" if (r1 and r2 and l[2] < 0 and r4) else "not met"])
    print(table(["arm", "pooled, minus S9 A1", "gain at least the bar", "interval below 0", "late", "policy not higher by more than 0.003",
                 "pooled, minus J3 GPU A1", "rule N"], rows) if rows else "No arm scored yet.")
    return 0


if __name__ == "__main__":
    cmd, bundle = sys.argv[1], sys.argv[2]
    sys.exit(cmd_early(bundle) if cmd == "early" else cmd_tables(bundle))
