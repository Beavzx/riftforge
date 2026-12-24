"""Tables from the J3 probe scores (riftzero.probe) and the S8 arms: numbers and intervals only, no verdicts.

    python -m riftzero.probe_read early   --bundle B [--snap baseline@f00640]   # the early validity check (exit 3 = stop)
    python -m riftzero.probe_read curves  --bundle B        # T0: the baseline's snapshots against the live run's checkpoints
    python -m riftzero.probe_read free    --bundle B        # what the shards already say: the playing net's value, the search value
    python -m riftzero.probe_read arms    --bundle B        # T1: every arm against the baseline on test and late
    python -m riftzero.probe_read p1      --bundle B        # which input group carries the memory
    python -m riftzero.probe_read p2      --bundle B        # dose: error against how often a game was drawn
    python -m riftzero.probe_read p3      --bundle B        # harm: the gap and the unseen error across the arms
    python -m riftzero.probe_read armgames --bundle B       # per-game CSVs of riftzero.score's own arm scores (B/ab/per-game)
    python -m riftzero.probe_read trim    --bundle B        # which stage-2 arms the written trim rules keep
    python -m riftzero.probe_read rep     --bundle B        # R: the same arm trained on the CPU and on the GPU
    python -m riftzero.probe_read all     --bundle B        # every table that has its inputs, into B/probe/tables/*.md
    (--ab ab-gpu --probe probe-gpu reads the GPU window's set)

Definitions (docs/ai/value-s8-protocol.md fixes them before any counted number):
  value error      mean (v - z)^2 over positions, z the game's result from the side to act
  by-game interval games are resampled (2,000 draws), never positions: the positions of a game share z
  in-window        the set twW: positions of the fixed training-file sample twS written in the last 12 hours before
                   live.pt (every one of them is in the 2M-position window when the arm ends)
  unseen, same age the set testW: positions of the test set written in the same hours
  gap              in-window value error minus unseen same-age value error (negative: the net does better on games it
                   trained on)
"""
from __future__ import annotations

import argparse
import csv
import json
import sys
from pathlib import Path

import numpy as np

from .probe import BLANKS, WINDOW_H, game_keys, load_sets

REPS = 2000
STAGE_BINS = ((0, 4), (4, 8), (8, 12), (12, 999))


# ---------------------------------------------------------------------------------------------------------------------
# loading and the bootstrap
# ---------------------------------------------------------------------------------------------------------------------

class B:
    def __init__(self, bundle: str | Path, ab: str = "ab", probe: str = "probe"):
        """`ab` / `probe`: the arms' directory and the probe scores' directory inside the bundle (the GPU window's set
        is ab-gpu / probe-gpu). The sets are the bundle's own in both cases."""
        self.dir = Path(bundle).resolve()
        self.ab, self.pdir = self.dir / ab, self.dir / probe
        self.man = json.loads((self.dir / "manifest.json").read_text())
        self.sets = load_sets(self.dir)
        self.t_live = float(self.man["t_live"])
        self._meta: dict = {}

    def _mask(self, s: str) -> tuple[str, np.ndarray] | None:
        """twW / testW are the last WINDOW_H hours of their parent set, in the parent's order."""
        parent = self.sets.get(s, {}).get("parent")
        if not parent:
            return None
        pm = self.meta(parent)
        return parent, (pm["age_h"] >= 0) & (pm["age_h"] < WINDOW_H)

    def meta(self, s: str) -> dict:
        if s not in self._meta:
            f = self.pdir / "meta" / f"{s}.npz"
            if f.exists():
                m = dict(np.load(f))
                m["key"] = game_keys(m)
                m["mtime"] = np.asarray(self.sets[s]["mtime"], np.float64)[m["file_index"]]
                m["age_h"] = (self.t_live - m["mtime"]) / 3600.0
                self._meta[s] = m
            else:                    # twW / testW never scored themselves: the parent's rows (same files, same order)
                pk = self._mask(s)
                if pk is None:
                    raise FileNotFoundError(2, "no meta", str(f))
                self._meta[s] = {k: v[pk[1]] for k, v in self.meta(pk[0]).items()}
        return self._meta[s]

    def _file(self, name: str, s: str, blank: str) -> Path:
        return self.pdir / "scores" / name / f"{s}.{blank}.npz"

    def has(self, name: str, s: str, blank: str = "none") -> bool:
        if self._file(name, s, blank).exists():
            return True
        parent = self.sets.get(s, {}).get("parent")
        return bool(parent) and self._file(name, parent, blank).exists()

    def score(self, name: str, s: str, blank: str = "none") -> dict:
        n = len(self.meta(s)["z"])
        if self._file(name, s, blank).exists():
            sc = dict(np.load(self._file(name, s, blank)))
        else:                        # the parent's scores, cut to the same rows
            parent, mask = self._mask(s)
            full = dict(np.load(self._file(name, parent, blank)))
            sc = {k: (v[mask] if getattr(v, "ndim", 0) == 1 and len(v) == len(mask) else v) for k, v in full.items()}
        if len(sc["v"]) != n:
            raise SystemExit(f"[probe_read] {name} {s}.{blank}: {len(sc['v'])} scores for {n} positions")
        return sc

    def names(self) -> list[str]:
        return sorted(p.name for p in (self.pdir / "scores").glob("*") if p.is_dir())


def gsum(key: np.ndarray, x: np.ndarray, sel: np.ndarray | None = None) -> tuple[np.ndarray, np.ndarray]:
    """(unique games, per-game sum of x) over the selected positions."""
    if sel is not None:
        key, x = key[sel], x[sel]
    ug, inv = np.unique(key, return_inverse=True)
    return ug, np.bincount(inv, x.astype(np.float64), len(ug))


def weights(n_games: int, seed: int, reps: int = REPS) -> np.ndarray:
    rng = np.random.default_rng(seed)
    return rng.multinomial(n_games, np.full(n_games, 1.0 / n_games), size=reps).astype(np.float64)


def pct(x: np.ndarray) -> tuple[float, float]:
    x = x[np.isfinite(x)]
    return (float(np.percentile(x, 2.5)), float(np.percentile(x, 97.5))) if len(x) else (float("nan"), float("nan"))


class Ratio:
    """A mean over positions with a by-game bootstrap: sum(num) / sum(den) per resample. Several numerators on the same
    games share the resamples, so their differences are paired."""

    def __init__(self, key: np.ndarray, sel: np.ndarray | None, seed: int):
        self.key, self.sel = key, sel
        self.ug, self.n = gsum(key, np.ones(len(key)), sel)
        self.W = weights(len(self.ug), seed) if len(self.ug) else np.zeros((REPS, 0))
        self.den = self.W @ self.n

    def of(self, x: np.ndarray) -> tuple[float, np.ndarray]:
        """(point value, bootstrap values) of the position mean of x."""
        if not len(self.ug):
            return float("nan"), np.full(REPS, np.nan)
        _, s = gsum(self.key, x, self.sel)
        return float(s.sum() / self.n.sum()), (self.W @ s) / np.maximum(self.den, 1e-9)

    @property
    def games(self) -> int:
        return int(len(self.ug))

    @property
    def positions(self) -> int:
        return int(self.n.sum())


def se2(meta: dict, sc: dict) -> np.ndarray:
    return (sc["v"].astype(np.float64) - meta["z"].astype(np.float64)) ** 2


def f4(x: float) -> str:
    return "nan" if not np.isfinite(x) else f"{x:.4f}"


def fd(x: float, ci: tuple[float, float]) -> str:
    return f"{x:+.4f} [{ci[0]:+.4f}, {ci[1]:+.4f}]"


def fa(x: float, ci: tuple[float, float]) -> str:
    return f"{x:.4f} [{ci[0]:.4f}, {ci[1]:.4f}]"


def table(head: list[str], rows: list[list]) -> str:
    out = ["| " + " | ".join(head) + " |", "|" + "---|" * len(head)]
    out += ["| " + " | ".join(str(c) for c in r) + " |" for r in rows]
    return "\n".join(out)


# ---------------------------------------------------------------------------------------------------------------------
# T0: the baseline's trajectory against the live run's, and the early check
# ---------------------------------------------------------------------------------------------------------------------

def snapshots(b: B, arm: str = "baseline") -> list[tuple[int, str]]:
    out = []
    for n in b.names():
        if n.startswith(arm + "@f") and b.has(n, "test"):
            j = json.loads((b.pdir / "scores" / n / "ckpt.json").read_text())
            out.append((int(j["step"]), n))
    return sorted(out)


def live_at(b: B, step: int) -> tuple[int, str] | None:
    """The scored live checkpoint nearest to `step`."""
    best = None
    for n in b.names():
        if n.startswith("live@") and b.has(n, "test"):
            s = int(n.split("@", 1)[1])
            if best is None or abs(s - step) < abs(best[0] - step):
                best = (s, n)
    return best


def pair_row(b: B, a: str, r: str, s: str = "test") -> dict:
    """a against r on the same positions of set s: value error and policy CE, paired by game."""
    m = b.meta(s)
    A, R = b.score(a, s), b.score(r, s)
    q = Ratio(m["key"], None, 12345)
    va, ba = q.of(se2(m, A)); vr, br = q.of(se2(m, R))
    ca, bca = q.of(A["ce"]); cr, bcr = q.of(R["ce"])
    rms = float(np.sqrt(np.mean((A["v"].astype(np.float64) - R["v"].astype(np.float64)) ** 2)))
    return {"a": a, "ref": r, "games": q.games, "positions": q.positions, "v_mse_a": va, "v_mse_ref": vr, "v_mse_diff": va - vr,
            "v_mse_diff_ci": pct(ba - br), "pi_ce_a": ca, "pi_ce_ref": cr, "pi_ce_diff": ca - cr, "pi_ce_diff_ci": pct(bca - bcr),
            "rms_v_apart": rms}


def weight_move(b: B, snap_ckpt: Path, live_ckpt: Path) -> dict:
    """How far the published weights moved from init.pt: the arm's snapshot and the live checkpoint of the same step."""
    import torch
    sd = lambda p: torch.load(p, map_location="cpu", weights_only=False)["model"]   # noqa: E731
    i, a, l = sd(b.dir / "init.pt"), sd(snap_ckpt), sd(live_ckpt)
    keys = [k for k in i if k in a and k in l and i[k].dtype.is_floating_point]
    n = lambda x, y: float(np.sqrt(sum(float(((x[k].double() - y[k].double()) ** 2).sum()) for k in keys)))   # noqa: E731
    da, dl, dal = n(a, i), n(l, i), n(a, l)
    return {"arm_from_init": da, "live_from_init": dl, "ratio": da / dl if dl > 0 else float("nan"), "arm_from_live": dal}


def cmd_early(b: B, a) -> int:
    """The early validity check. Stop (exit 3) when the snapshot is more than 0.010 from the live checkpoint of the same
    step on unseen value error, or its weights moved less than half or more than twice as far from init.pt."""
    snaps = snapshots(b)
    if a.snap:
        snaps = [s for s in snaps if s[1] == a.snap]
    if not snaps:
        raise SystemExit("[probe_read] no scored baseline snapshot")
    step, name = snaps[0]
    lv = live_at(b, step)
    if lv is None:
        raise SystemExit("[probe_read] no scored live checkpoint")
    r = pair_row(b, name, lv[1])
    r["snapshot_step"], r["live_step"] = step, lv[0]
    if b.has("init", "test"):
        ri = pair_row(b, name, "init"); rl = pair_row(b, lv[1], "init")
        r["v_mse_init"] = ri["v_mse_ref"]
        r["rms_v_arm_from_init"], r["rms_v_live_from_init"] = ri["rms_v_apart"], rl["rms_v_apart"]
    r["weights"] = weight_move(b, b.ab / "ckpt" / f"{name}.pt", b.dir / "live-ckpts" / f"step_{lv[0]}.pt")
    ok_v = abs(r["v_mse_diff"]) <= 0.010
    ok_w = 0.5 <= r["weights"]["ratio"] <= 2.0
    r["checks"] = {"|unseen value error apart| <= 0.010": bool(ok_v), "weight move ratio in [0.5, 2]": bool(ok_w)}
    r["pass"] = bool(ok_v and ok_w)
    (b.ab / "early-check.json").write_text(json.dumps(r, indent=1, default=float))
    print(f"[early] {name} (step {step}) against live step {lv[0]} on {r['games']} unseen games: value error {f4(r['v_mse_a'])} "
          f"against {f4(r['v_mse_ref'])}, apart {fd(r['v_mse_diff'], r['v_mse_diff_ci'])}; policy CE apart "
          f"{fd(r['pi_ce_diff'], r['pi_ce_diff_ci'])}; weights moved {r['weights']['arm_from_init']:.3f} against "
          f"{r['weights']['live_from_init']:.3f} from init (ratio {r['weights']['ratio']:.2f}); "
          f"{'PASS' if r['pass'] else 'FAIL: stop'}", flush=True)
    return 0 if r["pass"] else 3


def t_curves(b: B) -> str:
    rows = []
    for arm in sorted({n.split("@f")[0] for n in b.names() if "@f" in n}, key=lambda x: (x != "baseline", x)):
        for step, name in snapshots(b, arm):
            lv = live_at(b, step) if arm == "baseline" else None
            m = b.meta("test")
            q = Ratio(m["key"], None, 12345)
            A = b.score(name, "test")
            va, ba = q.of(se2(m, A)); ca, bca = q.of(A["ce"])
            row = [arm, name.split("@f")[1], step, fa(va, pct(ba)), fa(ca, pct(bca))]
            if lv is not None:
                r = pair_row(b, name, lv[1])
                row += [lv[0], f4(r["v_mse_ref"]), fd(r["v_mse_diff"], r["v_mse_diff_ci"]), fd(r["pi_ce_diff"], r["pi_ce_diff_ci"])]
            else:
                row += ["-", "-", "-", "-"]
            rows.append(row)
    m = b.meta("test")
    head = ["arm", "after training files", "step", "unseen value error", "unseen policy CE", "live checkpoint (step)",
            "its unseen value error", "arm minus live: value error", "arm minus live: policy CE"]
    return (f"## T0. Snapshots during training, on the unseen test games ({len(np.unique(m['key']))} games, {len(m['z'])} positions)\n\n"
            "The baseline arm's snapshots beside the live run's own checkpoint of the nearest step (the harness must follow "
            "the live trainer); other arms: their curve over the day.\n\n" + table(head, rows) + "\n")


# ---------------------------------------------------------------------------------------------------------------------
# free readings: what the shards already hold
# ---------------------------------------------------------------------------------------------------------------------

def t_free(b: B) -> str:
    out = ["## F. What the game files already say (no scoring by an arm)\n",
           "`v0` is the value the net that played the game gave the position before its search (no net has trained on a "
           "game it is still playing, so every game is unseen to v0); `q` is the search's value. Both against the result z.\n"]
    rows = []
    for s in ("test", "tw", "late", "frozen"):
        if s not in b.sets or not (b.pdir / "meta" / f"{s}.npz").exists():
            continue
        m = b.meta(s)
        ok = np.isfinite(m["v0"])
        q = Ratio(m["key"], ok, 777)
        z = m["z"].astype(np.float64)
        e0, b0 = q.of((m["v0"].astype(np.float64) - z) ** 2)
        eq, bq = q.of((m["q"].astype(np.float64) - z) ** 2)
        row = [s, q.games, q.positions, fa(e0, pct(b0)), fa(eq, pct(bq))]
        for name in ("init", "live"):
            if b.has(name, s):
                e, bb = q.of(se2(m, b.score(name, s)))
                row += [fa(e, pct(bb)), fd(e - e0, pct(bb - b0))]
            else:
                row += ["-", "-"]
        rows.append(row)
    out.append(table(["set", "games", "positions", "playing net's value v0", "search value q", "init.pt", "init.pt minus v0",
                      "live.pt", "live.pt minus v0"], rows))
    # by the hour of arrival, test and tw side by side (v0 only: is the held-out sample like the games trained on?)
    rows = []
    if all((b.pdir / "meta" / f"{s}.npz").exists() for s in ("test", "tw")):
        mt, mw = b.meta("test"), b.meta("tw")
        for lo in range(0, 24, 4):
            row = [f"{lo}-{lo + 4} h"]
            for m in (mt, mw):
                sel = (m["age_h"] >= lo) & (m["age_h"] < lo + 4) & np.isfinite(m["v0"])
                q = Ratio(m["key"], sel, 778 + lo)
                e, bb = q.of((m["v0"].astype(np.float64) - m["z"].astype(np.float64)) ** 2)
                row += [q.games, fa(e, pct(bb))]
            rows.append(row)
        out += ["", "The playing net's value error by when the game was written (hours before live.pt): held-out test games "
                "beside the training-file sample `tw`.\n",
                table(["written", "test games", "test: v0 error", "tw games", "tw: v0 error"], rows)]
    return "\n".join(out) + "\n"


# ---------------------------------------------------------------------------------------------------------------------
# P1: which inputs carry the memory
# ---------------------------------------------------------------------------------------------------------------------

def gap_parts(b: B, name: str, blank: str, kept: str | None = None):
    """Ratios and bootstraps of one net and blank: in-window (twW), unseen same age (testW)."""
    mi, mu = b.meta("twW"), b.meta("testW")
    qi = Ratio(mi["key"], mi[kept] if kept else None, 2001)
    qu = Ratio(mu["key"], None, 2002)
    ei, bi = qi.of(se2(mi, b.score(name, "twW", blank)))
    eu, bu = qu.of(se2(mu, b.score(name, "testW", blank)))
    return qi, qu, ei, bi, eu, bu


def t_p1(b: B, name: str = "live") -> str:
    blanks = [x for x in BLANKS if b.has(name, "twW", x) and b.has(name, "testW", x)]
    if "none" not in blanks:
        return ""
    qi, qu, ei0, bi0, eu0, bu0 = gap_parts(b, name, "none")
    gap0, bgap0 = ei0 - eu0, bi0 - bu0
    mi, mu = b.meta("twW"), b.meta("testW")
    rows = []
    for x in blanks:
        _, _, ei, bi, eu, bu = gap_parts(b, name, x)
        gap, bgap = ei - eu, bi - bu
        si, su = b.score(name, "twW", x), b.score(name, "testW", x)
        ch = (int(si["rows_changed"]) + int(su["rows_changed"])) / max(1, len(mi["z"]) + len(mu["z"]))
        row = [x, f"{ch:.2f}", f4(ei), f4(eu), fd(gap, pct(bgap))]
        if x == "none":
            row += ["-", "-", "-"]
        else:
            closed, bclosed = 1 - gap / gap0, 1 - bgap / bgap0
            row += [fd(eu - eu0, pct(bu - bu0)), fd(gap - gap0, pct(bgap - bgap0)), f"{100 * closed:.0f}% [{100 * pct(bclosed)[0]:.0f}%, {100 * pct(bclosed)[1]:.0f}%]"]
        rows.append(row)
    out = [f"## P1. Which input group carries the memory ({name}.pt)\n",
           f"In-window (`twW`): {qi.games} games / {qi.positions} positions of the training-file sample twS written in the last {WINDOW_H:g} h "
           f"before live.pt. Unseen, same age (`testW`): {qu.games} games / {qu.positions} positions of the test set. Each blank is applied to "
           "both. `entity rows changed` is per position, over all positions of both sets.\n",
           table(["blank", "entity rows changed", "in-window value error", "unseen value error", "gap (in-window minus unseen)",
                  "unseen error: blank minus none", "gap: blank minus none", "share of the gap closed"], rows)]
    # by stage of the game, unblanked
    rows = []
    si, su = b.score(name, "twW"), b.score(name, "testW")
    for lo, hi in STAGE_BINS:
        ki = (mi["turn"] >= lo) & (mi["turn"] < hi); ku = (mu["turn"] >= lo) & (mu["turn"] < hi)
        ri, ru = Ratio(mi["key"], ki, 2100 + lo), Ratio(mu["key"], ku, 2200 + lo)
        a, ba = ri.of(se2(mi, si)); u, bu = ru.of(se2(mu, su))
        rows.append([f"{lo}-{hi - 1}" if hi < 999 else f"{lo}+", ri.positions, ru.positions, fa(a, pct(ba)), fa(u, pct(bu)), fd(a - u, pct(ba - bu))])
    out += ["", "The same gap by the turn of the position (no blank).\n",
            table(["turn", "in-window positions", "unseen positions", "in-window value error", "unseen value error", "gap"], rows)]
    return "\n".join(out) + "\n"


# ---------------------------------------------------------------------------------------------------------------------
# P2: dose
# ---------------------------------------------------------------------------------------------------------------------

def dose_table(b: B, arm: str, s: str = "tw") -> dict | None:
    """Per game of set s (training files): draws, positions, when it entered and whether it is still in the window."""
    dz, dj = b.ab / "dose" / f"{arm}.npz", b.ab / "dose" / f"{arm}.json"
    if not dz.exists() or s not in b.sets:
        return None
    d, j = dict(np.load(dz)), json.loads(dj.read_text())
    part = 1 if b.sets[s]["part"] == "train" else 0
    idx_of = {n: i for i, n in enumerate(j["files"]["train" if part else "pre"])}
    row_of = {(int(f), int(g) & 0xFFFFFFFF): i for i, (p, f, g) in enumerate(zip(d["part"], d["file_index"], d["game_id"])) if p == part}
    m = b.meta(s)
    files = b.sets[s]["files"]
    ug, first = np.unique(m["key"], return_index=True)
    rows = np.array([row_of.get((idx_of.get(files[int(m["file_index"][i])], -1), int(m["game_id"][i]) & 0xFFFFFFFF), -1) for i in first])
    ok = rows >= 0
    r = rows[ok]
    total, cap = int(j["pushed_positions"]), int(j["window_capacity"])
    end_pos = d["push_pos"][r] + d["positions"][r]
    return {"game": ug[ok], "draws": d["draws"][r].astype(np.float64), "positions": d["positions"][r].astype(np.float64),
            "in_window": end_pos > total - cap, "left_ago_pos": np.maximum(0, (total - cap) - end_pos), "last_step": d["last_step"][r],
            "steps": int(j["steps"]), "missing": int((~ok).sum()), "vsf": float(j.get("value_sample_frac", 1.0)), "batch": int(j["batch"])}


def fe_slope(dose: np.ndarray, err: np.ndarray, n: np.ndarray, grp: np.ndarray, W: np.ndarray | None = None):
    """Position-weighted slope of a game's mean squared error on its draws per position, within groups (group means
    removed: games of one shard file arrived together and sat in the window for the same steps, so within a file the
    draws differ by the luck of the sampler only). With W (reps x games): the same slope per resample of games."""
    ug, inv = np.unique(grp, return_inverse=True)
    G = len(ug)

    def one(w):
        sw = np.bincount(inv, w, G)
        md = np.bincount(inv, w * dose, G) / np.maximum(sw, 1e-12)
        me = np.bincount(inv, w * err, G) / np.maximum(sw, 1e-12)
        x, y = dose - md[inv], err - me[inv]
        den = (w * x * x).sum()
        return (w * x * y).sum() / den if den > 0 else np.nan
    pt = one(n)
    if W is None:
        return pt, None
    return pt, np.array([one(n * w) for w in W])


def t_p2(b: B, arm: str = "baseline") -> str:
    if not b.has(arm, "tw") or not b.has(arm, "test"):
        return ""
    dt = dose_table(b, arm)
    if dt is None:
        return ""
    m, mu = b.meta("tw"), b.meta("test")
    sc, su = b.score(arm, "tw"), b.score(arm, "test")
    ug, sse = gsum(m["key"], se2(m, sc))
    _, npos = gsum(m["key"], np.ones(len(m["key"])))
    _, age = gsum(m["key"], m["age_h"]); age = age / npos
    _, fidx = gsum(m["key"], m["file_index"].astype(np.float64)); fidx = np.round(fidx / npos).astype(np.int64)
    pos = {g: i for i, g in enumerate(ug)}
    ii = np.array([pos[g] for g in dt["game"]])
    sse, npos, age, fidx = sse[ii], npos[ii], age[ii], fidx[ii]
    err, dose, inw = sse / npos, dt["draws"] / np.maximum(dt["positions"], 1), dt["in_window"]
    G = len(err)
    W = weights(G, 3001)
    out = [f"## P2. Dose: value error against how often a game was drawn ({arm} arm, its final net)\n",
           f"{G} games of the training-file sample `tw` ({int(npos.sum())} positions; {dt['missing']} games not found in the dose log). "
           f"The arm took {dt['steps']} steps of {dt['batch']} draws. `draws per position` = times any position of the game was drawn "
           "into a batch, divided by its positions" + (f" (the value saw a random {dt['vsf']:g} of the draws)" if dt["vsf"] < 1 else "")
           + f". In the window when the arm ended: {int(inw.sum())} games; left it before the end: {int((~inw).sum())}.\n"]
    # A: by arrival time, beside unseen games of the same hours
    rows = []
    for lo in range(0, 24, 2):
        k = (age >= lo) & (age < lo + 2)
        if not k.any():
            continue
        e = (sse[k].sum() / npos[k].sum()); be = (W[:, k] @ sse[k]) / np.maximum(W[:, k] @ npos[k], 1e-9)
        d_mean = float((dose[k] * npos[k]).sum() / npos[k].sum())
        ku = (mu["age_h"] >= lo) & (mu["age_h"] < lo + 2)
        qu = Ratio(mu["key"], ku, 3100 + lo)
        u, bu = qu.of(se2(mu, su))
        rows.append([f"{lo}-{lo + 2} h", int(k.sum()), f"{100 * inw[k].mean():.0f}%", f"{d_mean:.2f}", fa(e, pct(be)), qu.games,
                     fa(u, pct(bu)), fd(e - u, pct(be - bu))])
    out += ["**A. By when the game was written (hours before the arm's last training game).** Dose and age move together here.\n",
            table(["written", "trained games", "still in the window", "draws per position", "value error, trained games",
                   "unseen games", "value error, unseen games", "trained minus unseen"], rows)]
    # B: within a shard file (the unconfounded reading)
    rows = []
    for label, k in (("in the window at the end", inw), ("left the window", ~inw), ("all", np.ones(G, bool))):
        if k.sum() < 50:
            continue
        s_pt, s_b = fe_slope(dose[k], err[k], npos[k], fidx[k], W[:, k][:400])
        # thirds of the draws within the file
        ugf, inv = np.unique(fidx[k], return_inverse=True)
        rank = np.zeros(k.sum())
        d_k = dose[k]
        for g in range(len(ugf)):
            j = np.nonzero(inv == g)[0]
            if len(j) >= 3:
                o = np.argsort(d_k[j], kind="stable")
                rank[j[o]] = (np.arange(len(j)) + 0.5) / len(j)
            else:
                rank[j] = np.nan
        lo3, hi3 = rank < 1 / 3, rank > 2 / 3
        Wk = W[:, k]
        e_lo = sse[k][lo3].sum() / npos[k][lo3].sum(); e_hi = sse[k][hi3].sum() / npos[k][hi3].sum()
        b_lo = (Wk[:, lo3] @ sse[k][lo3]) / np.maximum(Wk[:, lo3] @ npos[k][lo3], 1e-9)
        b_hi = (Wk[:, hi3] @ sse[k][hi3]) / np.maximum(Wk[:, hi3] @ npos[k][hi3], 1e-9)
        d_lo = float((d_k[lo3] * npos[k][lo3]).sum() / npos[k][lo3].sum()); d_hi = float((d_k[hi3] * npos[k][hi3]).sum() / npos[k][hi3].sum())
        rows.append([label, int(k.sum()), f"{float((d_k * npos[k]).sum() / npos[k].sum()):.2f}", f"{float(np.std(d_k)):.2f}",
                     fd(s_pt, pct(s_b)), f"{d_lo:.2f} / {d_hi:.2f}", f4(e_lo), f4(e_hi), fd(e_hi - e_lo, pct(b_hi - b_lo))])
    out += ["", "**B. Within a shard file.** The games of one file arrived together, so among them the draws differ only by the "
            "sampler's luck. Slope: change of a game's value error per extra draw per position (position-weighted, file means "
            "removed; 400 by-game resamples). Thirds: the least-drawn and the most-drawn third of the games of each file.\n",
            table(["games", "n", "mean draws per position", "sd across games", "slope per draw per position",
                   "draws per position: low / high third", "value error, low third", "value error, high third", "high minus low"], rows)]
    # C: forgetting
    rows = []
    k_all = ~inw
    if k_all.sum() >= 50:
        ago = dt["left_ago_pos"] / 1e5
        edges = [0, 2, 4, 6, 8, 99]
        for lo, hi in zip(edges[:-1], edges[1:]):
            k = k_all & (ago >= lo) & (ago < hi)
            if k.sum() < 30:
                continue
            e = sse[k].sum() / npos[k].sum(); be = (W[:, k] @ sse[k]) / np.maximum(W[:, k] @ npos[k], 1e-9)
            rows.append([f"{lo * 100}k-{hi * 100}k" if hi < 99 else f"{lo * 100}k+", int(k.sum()),
                         f"{float((dose[k] * npos[k]).sum() / npos[k].sum()):.2f}", fa(e, pct(be))])
        out += ["", "**C. After a game leaves the window** (by how many newer positions had pushed it out when the arm ended).\n",
                table(["positions since it left", "games", "draws per position", "value error"], rows)]
    return "\n".join(out) + "\n"


# ---------------------------------------------------------------------------------------------------------------------
# P3: harm across the arms
# ---------------------------------------------------------------------------------------------------------------------

def arms_scored(b: B, need_set: str | None = "twW") -> list[str]:
    arms = [p.stem for p in sorted((b.ab / "arms").glob("*.json")) if (b.ab / f"{p.stem}.npz").exists()]
    arms = [a for a in arms if a != "live"]
    order = {"baseline": 0}
    arms.sort(key=lambda a: (order.get(a, 1), a))
    return [a for a in arms if need_set is None or (b.has(a, need_set) and b.has(a, "test"))]


def calib(m: dict, sc: dict, q: Ratio) -> tuple[float, np.ndarray, float, np.ndarray]:
    """Slope of the result on the value (z = a + b v over positions) and what the best straight-line rescaling of v
    would take off the value error, with their by-game bootstraps."""
    v, z = sc["v"].astype(np.float64), m["z"].astype(np.float64)
    S = {k: q.of(x) for k, x in (("v", v), ("z", z), ("vv", v * v), ("zz", z * z), ("vz", v * z))}

    def f(i):
        g = lambda k: S[k][i]   # noqa: E731
        cov, var = g("vz") - g("v") * g("z"), g("vv") - g("v") ** 2
        slope = cov / np.maximum(var, 1e-12)
        mse = g("vv") - 2 * g("vz") + g("zz")
        mse_fit = (g("zz") - g("z") ** 2) - cov ** 2 / np.maximum(var, 1e-12)
        return slope, mse - mse_fit
    s0, g0 = f(0)
    s1, g1 = f(1)
    return float(s0), s1, float(g0), g1


def t_p3(b: B) -> str:
    arms = arms_scored(b)
    if "baseline" not in arms:
        return ""
    names = (["live"] if b.has("live", "twW") and b.has("live", "test") else []) + arms
    mu = b.meta("test")
    qall = Ratio(mu["key"], None, 4001)
    base_all, bbase_all = qall.of(se2(mu, b.score("baseline", "test")))
    _, _, bi0, bbi0, bu0, bbu0 = gap_parts(b, "baseline", "none")
    rows, pts = [], []
    for a in names:
        kept = {"B1_half_positions": "kept_B1", "B2_half_games": "kept_B2"}.get(a)
        qi, qu, ei, bi, eu, bu = gap_parts(b, a, "none", kept)
        ea, ba = qall.of(se2(mu, b.score(a, "test")))
        slope, bslope, gain, bgain = calib(mu, b.score(a, "test"), qall)
        gap, bgap = ei - eu, bi - bu
        row = [a, f"{qi.games} / {qi.positions}", fa(ei, pct(bi)), fa(eu, pct(bu)), fd(gap, pct(bgap)), fa(ea, pct(ba))]
        if a in ("baseline", "live"):
            row += ["-", "-"]
        else:
            # the gap's change against the baseline: unseen side paired; in-window side paired unless the arm dropped positions
            dgap = (bi - bbi0 if kept is None else bi - bbi0) - (bu - bbu0)
            row += [fd(ea - base_all, pct(ba - bbase_all)), fd(gap - (bi0 - bu0), pct(dgap))]
            pts.append((gap, ea))
        row += [fa(slope, pct(bslope)), fa(gain, pct(bgain))]
        rows.append(row)
    out = ["## P3. Harm: the gap and the unseen value error, arm by arm (each arm's final net)\n",
           f"In-window and unseen-same-age as in P1 (last {WINDOW_H:g} h; for B1 and B2 only the positions the arm kept, so their "
           f"in-window games and intervals are not paired with the baseline's). `unseen, all` is the whole test set ({qall.games} "
           "games). Calibration: slope of the result on the value over unseen positions (1 = neither over- nor under-confident) "
           "and the value error a straight-line rescaling of the value would remove.\n",
           table(["net", "in-window games / positions", "in-window value error", "unseen value error, same age", "gap",
                  "unseen value error, all", "unseen, all: arm minus baseline", "gap: arm minus baseline",
                  "calibration slope", "error a rescaling removes"], rows)]
    if len(pts) >= 3:
        g, e = np.array([p[0] for p in pts]), np.array([p[1] for p in pts])
        rg, re = np.argsort(np.argsort(g)), np.argsort(np.argsort(e))
        out += ["", f"Across the {len(pts)} arms other than the baseline: correlation of the gap with the unseen value error "
                f"{np.corrcoef(g, e)[0, 1]:+.2f} (Pearson), {np.corrcoef(rg, re)[0, 1]:+.2f} (rank). A gap nearer 0 is a smaller gap, "
                "so a positive correlation says: arms that memorise less (gap nearer 0) have the higher unseen error; a "
                "negative one says they have the lower."]
    return "\n".join(out) + "\n"


def t_arms(b: B) -> str:
    """Every arm against the baseline on the unseen sets, from the probe's own scores (a game = one file's game id)."""
    arms = [a for a in arms_scored(b, need_set=None) if b.has(a, "test")]
    if "baseline" not in arms:
        return ""
    sets = [s for s in ("test", "late") if s in b.sets and b.has("baseline", s)]
    out = ["## T1. Every arm against the baseline on unseen games (the probe's scores; a game = one shard file's game id)\n",
           "`test`: held-out games written up to live.pt (the set the arms file's rules are read on). `late`: held-out games "
           "written after live.pt, newer than every arm's last training game. Differences are arm minus baseline on the same "
           "positions, with by-game 95% intervals.\n"]
    for metric, label in (("v", "value error"), ("ce", "policy CE")):
        rows = []
        for a in (["live"] if b.has("live", "test") else []) + arms:
            row = [a]
            pooled = []
            for s in sets:
                if not b.has(a, s):
                    row += ["-", "-"]
                    continue
                m = b.meta(s)
                q = Ratio(m["key"], None, 5001)
                A, R = b.score(a, s), b.score("baseline", s)
                xa, xr = (se2(m, A), se2(m, R)) if metric == "v" else (A["ce"], R["ce"])
                ea, ba = q.of(xa); er, br = q.of(xr)
                row += [f4(ea), "-" if a == "baseline" else fd(ea - er, pct(ba - br))]
                pooled.append((m, xa, xr))
            if len(sets) == 2 and len(pooled) == 2 and a != "baseline":
                key = np.concatenate([pooled[0][0]["key"], pooled[1][0]["key"] + (1 << 62)])
                q = Ratio(key, None, 5002)
                ea, ba = q.of(np.concatenate([pooled[0][1], pooled[1][1]])); er, br = q.of(np.concatenate([pooled[0][2], pooled[1][2]]))
                row += [fd(ea - er, pct(ba - br))]
            elif len(sets) == 2:
                row += ["-"]
            rows.append(row)
        head = ["net"]
        for s in sets:
            m = b.meta(s)
            head += [f"{label}, {s} ({len(np.unique(m['key']))} games)", f"{s}: minus baseline"]
        if len(sets) == 2:
            head += ["test + late: minus baseline"]
        out += [table(head, rows), ""]
    # arms the arms files judge against another arm (B2 against B1, D1 against A1, the simulated blitz arms)
    rows = []
    for a in arms:
        ref = json.loads((b.ab / "arms" / f"{a}.json").read_text()).get("reference_arm")
        if not ref or ref == "baseline" or not b.has(ref, "test"):
            continue
        row = [a, ref]
        for s in sets:
            if not (b.has(a, s) and b.has(ref, s)):
                row += ["-", "-"]
                continue
            m = b.meta(s)
            q = Ratio(m["key"], None, 5003)
            A, R = b.score(a, s), b.score(ref, s)
            ea, ba = q.of(se2(m, A)); er, br = q.of(se2(m, R))
            ca, bca = q.of(A["ce"]); cr, bcr = q.of(R["ce"])
            row += [fd(ea - er, pct(ba - br)), fd(ca - cr, pct(bca - bcr))]
        rows.append(row)
    if rows:
        head = ["arm", "against"]
        for s in sets:
            head += [f"value error, {s}: arm minus the other", f"policy CE, {s}: arm minus the other"]
        out += ["Arms that are judged against another arm, not against the baseline:\n", table(head, rows), ""]
    return "\n".join(out) + "\n"


def t_rep(bc: B, bg: B) -> str:
    """The same arm trained twice: on the CPU in 32-bit floats (bc) and on the GPU in the live trainer's own mixed
    precision (bg). Same data, same batches, different rounding: how far apart two runs of one arm land."""
    rows = []
    sets = [s for s in ("test", "late") if s in bc.sets]
    both = [a for a in arms_scored(bc, need_set=None) if (bg.ab / f"{a}.npz").exists()]
    for a in both:
        row = [a]
        for s in sets:
            if not (bc.has(a, s) and bg.has(a, s)):
                row += ["-", "-", "-"]
                continue
            m = bc.meta(s)
            q = Ratio(m["key"], None, 6001)
            C, G = bc.score(a, s), bg.score(a, s)
            ec, bcb = q.of(se2(m, C)); eg, bgb = q.of(se2(m, G))
            cc, bcc = q.of(C["ce"]); cg, bgc = q.of(G["ce"])
            row += [f"{f4(ec)} / {f4(eg)}", fd(eg - ec, pct(bgb - bcb)), fd(cg - cc, pct(bgc - bcc))]
        rows.append(row)
    if not rows:
        return ""
    head = ["arm"]
    for s in sets:
        head += [f"value error, {s}: CPU run / GPU run", f"{s}: GPU minus CPU, value error", f"{s}: GPU minus CPU, policy CE"]
    out = ["## R. The same arm trained twice (CPU run, GPU run)\n",
           "Both runs start from init.pt and draw the same batches; they differ in arithmetic only (32-bit floats on the CPU, "
           "the live trainer's bf16 mixed precision on the GPU). Both are scored by the same CPU scorer. The by-game interval "
           "covers which test games were drawn, not what a third run would do: the differences in this table are themselves "
           "the sample of run-to-run spread.\n", table(head, rows), ""]
    # each arm's difference from its own run's baseline, side by side
    rows = []
    if "baseline" in both:
        for a in both:
            if a == "baseline":
                continue
            row = [a]
            for s in sets:
                if not all(x.has(n, s) for x in (bc, bg) for n in (a, "baseline")):
                    row += ["-", "-"]
                    continue
                m = bc.meta(s)
                q = Ratio(m["key"], None, 6002)
                for x in (bc, bg):
                    ea, ba = q.of(se2(m, x.score(a, s))); er, br = q.of(se2(m, x.score("baseline", s)))
                    row += [fd(ea - er, pct(ba - br))]
            rows.append(row)
        head = ["arm"]
        for s in sets:
            head += [f"{s}: arm minus baseline, CPU run", f"{s}: arm minus baseline, GPU run"]
        out += ["Unseen value error, each arm against the baseline of its own run:\n", table(head, rows), ""]
    return "\n".join(out) + "\n"


# ---------------------------------------------------------------------------------------------------------------------
# riftzero.score's own per-game output, and the stage-2 trim
# ---------------------------------------------------------------------------------------------------------------------

def cmd_armgames(b: B, a) -> int:
    from .score import load_scores
    ab = b.ab
    out = ab / "per-game"
    out.mkdir(exist_ok=True)
    n = 0
    for f in sorted(ab.glob("*.npz")):
        t = load_scores(ab, f.stem).get("test")
        if t is None:
            continue
        game, z, v = t["meta_game"], t["meta_z"].astype(np.float64), t["v"].astype(np.float64)
        ug, inv = np.unique(game, return_inverse=True)
        cnt = np.bincount(inv, minlength=len(ug))
        col = lambda x: np.bincount(inv, x.astype(np.float64), len(ug))   # noqa: E731
        with open(out / f"{f.stem}.csv", "w", newline="") as fh:
            w = csv.writer(fh)
            w.writerow(["game", "positions", "sum_sq_err", "sum_v", "sum_z", "sum_vv", "sum_zz", "sum_vz", "sum_policy_ce",
                        "sum_policy_kl", "top1_hits", "multi_option_positions"])
            cols = [col((v - z) ** 2), col(v), col(z), col(v * v), col(z * z), col(v * z), col(t["ce"]), col(t["kl"]),
                    col(t["top1"]), col(t["multi"])]
            for i in range(len(ug)):
                w.writerow([int(ug[i]), int(cnt[i])] + [f"{c[i]:.6f}" for c in cols])
        n += 1
    print(f"[probe_read] {n} per-game tables in {out} (riftzero.score's own test scores; game = the tool's game key)", flush=True)
    return 0


def trim(b: B) -> dict:
    """Stage 2 as the protocol's trim rules keep it, from summary.json (stage 1 scored)."""
    s = json.loads((b.ab / "summary.json").read_text())["arms"]
    d = lambda arm, k: s[arm]["test"][k]["diff"]   # noqa: E731
    run = {"C1_lr3e5": True, "C2_lr2e4": True, "E1_hid0": True}
    why = {}
    a1v, a2v, a1p = d("A1_vsf025", "v_mse"), d("A2_q05", "v_mse"), d("A1_vsf025", "pi_ce")
    run["A3_vsf025_q05"] = bool(a1v <= -0.005 or a2v <= -0.005)
    why["A3_vsf025_q05"] = f"A1 value error {a1v:+.4f}, A2 {a2v:+.4f} against the baseline (runs when either is -0.005 or lower)"
    run["D1_reuse3_vsf0125"] = bool(a1v <= 0.005 and a1p <= 0.003)
    why["D1_reuse3_vsf0125"] = f"A1 value error {a1v:+.4f} (<= +0.005) and policy CE {a1p:+.4f} (<= +0.003) against the baseline"
    return {"run": run, "why": why}


# ---------------------------------------------------------------------------------------------------------------------

def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="riftzero.probe_read")
    ap.add_argument("cmd", choices=["early", "curves", "free", "arms", "p1", "p2", "p3", "rep", "armgames", "trim", "all"])
    ap.add_argument("--ab", default="ab", help="the arms' directory inside the bundle (ab-gpu for the GPU window's set)")
    ap.add_argument("--probe", default="probe", help="the probe scores' directory inside the bundle (probe-gpu)")
    ap.add_argument("--bundle", required=True)
    ap.add_argument("--snap", default=None)
    ap.add_argument("--net", default="live", help="p1: the scored net")
    ap.add_argument("--arm", default="baseline", help="p2: the arm whose dose log is read")
    a = ap.parse_args(argv)
    b = B(a.bundle, a.ab, a.probe)
    if a.cmd == "rep":
        text = t_rep(B(a.bundle), B(a.bundle, "ab-gpu", "probe-gpu"))
        (b.dir / "probe-gpu" / "tables").mkdir(parents=True, exist_ok=True)
        (b.dir / "probe-gpu" / "tables" / "rep.md").write_text(text)
        print(text)
        return 0
    if a.cmd == "early":
        return cmd_early(b, a)
    if a.cmd == "armgames":
        return cmd_armgames(b, a)
    if a.cmd == "trim":
        print(json.dumps(trim(b), indent=1))
        return 0
    todo = {"curves": lambda: t_curves(b), "free": lambda: t_free(b), "arms": lambda: t_arms(b), "p1": lambda: t_p1(b, a.net), "p2": lambda: t_p2(b, a.arm),
            "p3": lambda: t_p3(b)}
    out = b.pdir / "tables"
    out.mkdir(parents=True, exist_ok=True)
    for k in (todo if a.cmd == "all" else [a.cmd]):
        try:
            text = todo[k]()
        except FileNotFoundError as e:
            text = ""
            print(f"[probe_read] {k}: inputs missing ({e.filename})", file=sys.stderr)
        if text:
            (out / f"{k}.md").write_text(text)
            print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
