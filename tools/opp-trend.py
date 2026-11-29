#!/usr/bin/env python3
"""Win rate of the training games against the fixed opponents (SearchAI, rules bot, best), over time.

Self-play mixes in ~185 games/h against SearchAI alone (runs/<run>/workers/w*-opponents.jsonl), many more than an eval
plays, so this trend is the main progress measure; evals are the sanity check (Fable review 2026-11-29). Training games
use exploration noise and fast moves, so their level sits below eval scores; compare the trend, not the level.

    python3 tools/opp-trend.py --run runs/epyc-2 [--bin 4] [--since 13:43 | --since 1795959835]

Prints wins/games per bin and a logistic fit (slope in Elo per hour, with z) for each opponent, over all games and over
games after --since (e.g. a restart that changed settings; the first 15 minutes after it are skipped).
"""
import argparse, glob, json, math, os, time
from datetime import datetime

import numpy as np


def load(run):
    rows = []
    for f in glob.glob(os.path.join(run, "workers", "*-opponents.jsonl")):
        for line in open(f):
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if r.get("result") in ("win", "loss"):
                rows.append(r)
    rows.sort(key=lambda r: r["t"])
    return rows


def fit(rows):
    """Logistic regression win ~ a + b·hours. Returns (n, mean, Elo/h, z)."""
    if len(rows) < 30:
        return len(rows), float("nan"), float("nan"), float("nan")
    x = np.array([r["t"] / 3600 for r in rows]); x -= x.mean()
    y = np.array([r["result"] == "win" for r in rows], float)
    X = np.stack([np.ones_like(x), x], 1); w = np.zeros(2)
    for _ in range(50):
        p = 1 / (1 + np.exp(-X @ w)); H = X.T @ (X * (p * (1 - p))[:, None])
        w += np.linalg.solve(H + 1e-9 * np.eye(2), X.T @ (y - p))
    se = math.sqrt(np.linalg.inv(H)[1, 1])
    return len(y), y.mean(), w[1] * 400 / math.log(10), w[1] / se


def parse_since(s):
    if s is None:
        return None
    if ":" in s:
        h, m = map(int, s.split(":"))
        d = datetime.now().replace(hour=h, minute=m, second=0, microsecond=0)
        return d.timestamp() if d.timestamp() <= time.time() else d.timestamp() - 86400
    return float(s)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", default="runs/epyc-2")
    ap.add_argument("--bin", type=float, default=4.0, help="hours per bin")
    ap.add_argument("--since", help="HH:MM today (or yesterday if later than now) or a unix time")
    a = ap.parse_args()
    rows = load(a.run)
    if not rows:
        print("no opponent games logged"); return
    since = parse_since(a.since)
    t0 = rows[0]["t"]
    for opp in sorted({r["opp"] for r in rows}):
        rs = [r for r in rows if r["opp"] == opp]
        bins = {}
        for r in rs:
            b = bins.setdefault(int((r["t"] - t0) // (a.bin * 3600)), [0, 0])
            b[0] += r["result"] == "win"; b[1] += 1
        print(f"{opp}:")
        print("  " + "  ".join(f"{datetime.fromtimestamp(t0 + k * a.bin * 3600):%d %H:%M} {w}/{n} {100 * w / n:.0f}%"
                               for k, (w, n) in sorted(bins.items())))
        for label, sel in (("all", rs), (f"since {a.since}", [r for r in rs if since and r["t"] >= since + 900])):
            if label.startswith("since") and since is None:
                continue
            n, m, elo, z = fit(sel)
            print(f"  {label:14s} n {n:5d}  win {100 * m:5.1f}%  trend {elo:+6.1f} Elo/h  (z {z:+.1f})")


if __name__ == "__main__":
    main()
