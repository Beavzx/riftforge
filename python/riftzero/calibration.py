"""Calibration of the network's value to a win probability, per game stage (tools/calibrate-nn.py is the CLI).

The value head (and the search value built on it) is over-confident: a raw 75% wins clearly less often. The coach shows
win% to a player, so the number has to mean what it says. This module

  1. reads shards the checkpoint was NOT trained on, cuts them into games and scores every position with the checkpoint
     (`extract_rows`; the only part that needs torch),
  2. fits, per turn bucket (the trainer's held-out STAGES), p(win) = sigmoid(a + b * logit(p_raw)) with
     p_raw = (v + 1) / 2 on one part of the GAMES and tests it on the other part (`fit_source`),
  3. measures how much of the signal is the deck matchup alone (`matchup_report`),
  4. writes data/nn-calibration.json (`build_calibration`), which src/ai/coach/nn-calibration.ts loads.

Everything except `extract_rows` is numpy only.

Labels: y = 1 win, 0 loss, 0.5 for a game that hit the turn cap (scored as a draw). Positions of one game share the
result, so every split and every confidence interval is by game, never by position.
"""
from __future__ import annotations

import hashlib
import json
import math
import time
from pathlib import Path

import numpy as np

from .dataset import read_shard
from .wire import parse_obs

FORMAT = "riftforge-nn-calibration"
FORMAT_VERSION = 1
# turn buckets [lo, hi): the same as python/riftzero/train.py STAGES (tested); hi 999 = open-ended, null in the JSON
STAGES = ((0, 4), (4, 8), (8, 12), (12, 999))
EPS = 1e-3            # p_raw is clipped to [EPS, 1 - EPS] before the logit (tanh saturates at exactly +-1)
TURN_SCALE = 30       # obs.ts: global `turn` = min(turn, 30) / 30
ROW_KEYS = ("v", "z", "q", "turn", "player", "first", "my_legend", "opp_legend", "game", "shard")


# ---------------------------------------------------------------- small maths
def sigmoid(x):
    return 1.0 / (1.0 + np.exp(-np.asarray(x, np.float64)))


def raw_prob(v):
    """Network value in [-1, 1] -> uncalibrated win probability."""
    return (np.asarray(v, np.float64) + 1.0) / 2.0


def value_logit(v, eps: float = EPS):
    p = np.clip(raw_prob(v), eps, 1.0 - eps)
    return np.log(p / (1.0 - p))


def labels(z):
    """Outcome target z -> win label: 1 win, 0 loss, 0.5 turn-cap draw (z is timeoutShaping x point difference there)."""
    z = np.asarray(z, np.float64)
    return np.where(z > 0.5, 1.0, np.where(z < -0.5, 0.0, 0.5))


def stage_tag(lo: int, hi: int) -> str:
    return f"t{lo}_{hi}" if hi < 999 else f"t{lo}p"


def stage_index(turn) -> np.ndarray:
    """Index into STAGES for each turn (turns past the last bound fall in the last, open-ended stage)."""
    t = np.asarray(turn)
    out = np.full(t.shape, len(STAGES) - 1, np.int64)
    for i, (lo, hi) in enumerate(STAGES):
        out[(t >= lo) & (t < hi)] = i
    return out


def fit_platt(x, y, symmetric: bool = False, l2: float = 1e-6, iters: int = 100) -> tuple[float, float]:
    """Logistic regression y ~ sigmoid(a + b x) by Newton's method; y may be soft (0.5 for a draw).
    `symmetric` fixes a = 0, so that the calibrated numbers of the two seats still sum to 1."""
    x, y = np.asarray(x, np.float64), np.asarray(y, np.float64)
    if x.size == 0:
        return 0.0, 1.0
    a, b = 0.0, 1.0
    for _ in range(iters):
        p = sigmoid(a + b * x)
        w = np.maximum(p * (1 - p), 1e-12)
        ga, gb = float(np.sum(p - y)), float(np.sum((p - y) * x)) + l2 * (b - 1.0)
        haa, hab, hbb = float(np.sum(w)), float(np.sum(w * x)), float(np.sum(w * x * x)) + l2
        if symmetric:
            da, db = 0.0, gb / hbb
        else:
            det = haa * hbb - hab * hab
            if abs(det) < 1e-18:
                break
            da, db = (hbb * ga - hab * gb) / det, (haa * gb - hab * ga) / det
        a, b = a - da, b - db
        if abs(da) + abs(db) < 1e-10:
            break
    return float(a), float(b)


def calibrated(v, a: float, b: float, eps: float = EPS):
    return sigmoid(a + b * value_logit(v, eps))


def metrics(p, y) -> dict:
    """Brier score, log loss (cross-entropy against a possibly soft label), and the calibration slope of y on p."""
    p, y = np.asarray(p, np.float64), np.asarray(y, np.float64)
    if p.size == 0:
        return {"n": 0}
    pc = np.clip(p, 1e-6, 1 - 1e-6)
    out = {"n": int(p.size), "brier": float(np.mean((p - y) ** 2)),
           "logLoss": float(np.mean(-(y * np.log(pc) + (1 - y) * np.log(1 - pc)))),
           "meanPredicted": float(p.mean()), "meanActual": float(y.mean())}
    # least-squares slope of the result on the prediction: 1 = calibrated, below 1 = over-confident
    out["slope"] = float(np.cov(p, y, bias=True)[0, 1] / p.var()) if p.var() > 1e-12 else None
    return out


def reliability(p, y, bins: int = 10) -> list[dict]:
    """Predicted against actual win rate in equal-width bins of the prediction (empty bins are left out)."""
    p, y = np.asarray(p, np.float64), np.asarray(y, np.float64)
    idx = np.minimum((p * bins).astype(np.int64), bins - 1)
    rows = []
    for k in range(bins):
        m = idx == k
        if m.any():
            rows.append({"lo": k / bins, "hi": (k + 1) / bins, "n": int(m.sum()), "predicted": float(p[m].mean()), "actual": float(y[m].mean())})
    return rows


def ece(rel: list[dict]) -> float:
    n = sum(r["n"] for r in rel)
    return float(sum(r["n"] * abs(r["predicted"] - r["actual"]) for r in rel) / max(1, n))


# ---------------------------------------------------------------- games
def split_games(game, test_frac: float = 0.5, seed: int = 1) -> np.ndarray:
    """Boolean mask over positions: True = test. Whole games go to one side."""
    ids = np.unique(np.asarray(game))
    rng = np.random.default_rng(seed)
    test_ids = ids[rng.permutation(ids.size)[: int(round(ids.size * test_frac))]]
    return np.isin(game, test_ids)


def two_sided(game, player) -> np.ndarray:
    """True for positions of games recorded from both seats: self-play. A game against a fixed opponent (best / bot /
    SearchAI) is recorded from the net's seat only, and its result says more about the opponent than the position."""
    game, player = np.asarray(game), np.asarray(player)
    n = int(game.max()) + 1 if game.size else 0
    seen = np.zeros((n, 2), bool)
    seen[game, np.clip(player, 0, 1)] = True
    return seen.all(1)[game]


def segment_games(turn, player, first, my_legend, opp_legend, z) -> np.ndarray:
    """Game index of each record of ONE shard file. A worker writes its games one after the other, each game's
    positions in the order they were played, with no game id. A new game starts where the turn goes back, or where
    anything that is constant within a game changes: the two legends, who went first, the result (all taken from seat
    0's side, since both seats record in self-play)."""
    turn, player = np.asarray(turn), np.asarray(player)
    p0 = player == 0
    leg0 = np.where(p0, my_legend, opp_legend)
    leg1 = np.where(p0, opp_legend, my_legend)
    first0 = np.where(p0, first, 1 - np.asarray(first))
    z0 = np.where(p0, z, -np.asarray(z, np.float64))
    new = np.zeros(turn.shape, bool)
    if turn.size:
        new[1:] = (turn[1:] < turn[:-1]) | (leg0[1:] != leg0[:-1]) | (leg1[1:] != leg1[:-1]) | (first0[1:] != first0[:-1]) \
            | (np.abs(z0[1:] - z0[:-1]) > 1e-6)
    return np.cumsum(new)


def record_meta(frame: bytes, cols: dict) -> tuple[int, int, int, int, int]:
    """(turn, player, iAmFirst, my legend card row, opponent's legend card row) of one observation frame."""
    o = parse_obs(frame)
    leg = o.entities[:, cols["legendZone"]] > 0.5
    mine = o.entities[:, cols["ownerMe"]] > 0.5
    my = o.card_idx[leg & mine]
    opp = o.card_idx[leg & ~mine]
    return (int(round(float(o.global_[cols["turn"]]) * TURN_SCALE)), int(o.player), int(round(float(o.global_[cols["iAmFirst"]]))),
            int(my[0]) if my.size else -1, int(opp[0]) if opp.size else -1)


def schema_cols(schema) -> dict:
    return {"turn": schema.index("global", "turn"), "iAmFirst": schema.index("global", "iAmFirst"),
            "legendZone": schema.index("entity", "zone:legendZone"), "ownerMe": schema.index("entity", "ownerMe")}


def extract_rows(files: list[Path], schema, model=None, hide_cols: list[int] | None = None, threads: int = 8, batch: int = 128,
                 log=print, device: str = "cpu") -> dict[str, np.ndarray]:
    """Score every position of `files` with `model` (a RiftNet; fp32, on `device`) and return flat arrays (ROW_KEYS).
    `model` None leaves v = NaN (tests, or a look at the shards alone). Files that vanish (the run prunes old shards)
    or do not match the schema are skipped."""
    cols = schema_cols(schema)
    out: dict[str, list] = {k: [] for k in ROW_KEYS}
    torch = fwd = None
    if model is not None:
        import torch as _torch
        from .dataset import make_batch
        from .model import batch_to_torch, forward_batch
        torch = _torch
        torch.set_num_threads(max(1, min(8, int(threads))))
        dev = torch.device(device)
        model.to(dev).eval()

        def fwd(recs):
            vs = []
            with torch.no_grad():
                for i in range(0, len(recs), batch):
                    b = batch_to_torch(make_batch(recs[i:i + batch], schema.max_entities, hide_cols), dev)
                    vs.append(forward_batch(model, b)[0].float().cpu().numpy())
            return np.concatenate(vs) if vs else np.zeros(0, np.float32)
    game0, t0 = 0, time.time()
    for fi, path in enumerate(files):
        try:
            recs = read_shard(path, schema.schema_hash)
        except (OSError, ValueError) as e:
            log(f"[calibrate] skipping {Path(path).name}: {e}")
            continue
        if not recs:
            continue
        meta = np.array([record_meta(r.frame, cols) for r in recs], np.int64)
        z = np.array([r.z for r in recs], np.float32)
        g = segment_games(meta[:, 0], meta[:, 1], meta[:, 2], meta[:, 3], meta[:, 4], z)
        out["v"].append(fwd(recs) if fwd else np.full(len(recs), np.nan, np.float32))
        out["z"].append(z)
        out["q"].append(np.array([r.q for r in recs], np.float32))
        for k, c in (("turn", 0), ("player", 1), ("first", 2), ("my_legend", 3), ("opp_legend", 4)):
            out[k].append(meta[:, c])
        out["game"].append(g + game0)
        out["shard"].append(np.full(len(recs), fi, np.int64))
        game0 += int(g[-1]) + 1
        if (fi + 1) % 10 == 0 or fi + 1 == len(files):
            n = sum(len(a) for a in out["z"])
            log(f"[calibrate] {fi + 1}/{len(files)} files, {game0} games, {n} positions, {n / max(1e-9, time.time() - t0):.0f} positions/s")
    return {k: (np.concatenate(v) if v else np.zeros(0)) for k, v in out.items()}


def concat_rows(parts: list[dict]) -> dict[str, np.ndarray]:
    """Join row sets from several extractions (game and file ids are shifted so they stay distinct)."""
    out: dict[str, list] = {k: [] for k in ROW_KEYS}
    g0 = f0 = 0
    for r in parts:
        if not len(r["z"]):
            continue
        for k in ROW_KEYS:
            out[k].append(np.asarray(r[k]) + (g0 if k == "game" else f0 if k == "shard" else 0))
        g0 += int(np.max(r["game"])) + 1
        f0 += int(np.max(r["shard"])) + 1
    return {k: (np.concatenate(v) if v else np.zeros(0)) for k, v in out.items()}


# ---------------------------------------------------------------- fitting one source (value head or search value)
def _round(x, nd=4):
    if isinstance(x, dict):
        return {k: _round(v, nd) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [_round(v, nd) for v in x]
    if isinstance(x, (float, np.floating)):
        return None if not math.isfinite(float(x)) else round(float(x), nd)
    if isinstance(x, np.integer):
        return int(x)
    return x


def bootstrap_ci(x, y, game, symmetric: bool, n_boot: int, seed: int) -> tuple[list[float], list[float]] | None:
    """95% intervals of (a, b) from a bootstrap over whole games."""
    if n_boot <= 0 or x.size == 0:
        return None
    order = np.argsort(game, kind="stable")
    xs, ys, gs = x[order], y[order], game[order]
    ids, start, count = np.unique(gs, return_index=True, return_counts=True)
    rng = np.random.default_rng(seed)
    fits = []
    for _ in range(n_boot):
        pick = rng.integers(0, ids.size, ids.size)
        idx = np.concatenate([np.arange(start[i], start[i] + count[i]) for i in pick])
        fits.append(fit_platt(xs[idx], ys[idx], symmetric))
    fa, fb = np.array(fits).T
    return ([float(np.percentile(fa, 2.5)), float(np.percentile(fa, 97.5))], [float(np.percentile(fb, 2.5)), float(np.percentile(fb, 97.5))])


def fit_source(val, z, turn, game, test_mask, symmetric: bool = False, n_boot: int = 200, seed: int = 1, min_fit: int = 200) -> dict:
    """Fit the per-stage calibration of one value source on the fit games and score it on the test games.

    `symmetric` False (default) fits an intercept too: the value is always that of the player about to act, and the
    value head is a few points optimistic for that player (measured on epyc-2: mean raw 57% against 52% actual), which a
    slope alone cannot remove. True fixes a = 0, so that p(v) + p(-v) = 1.

    Returns {"stages": [{lo, hi, a, b, aCi, bCi, fit: {...}, test: {raw, calibrated, reliabilityRaw, reliabilityCalibrated}}],
             "all": the same test block over every stage (each position calibrated with its own stage),
             "global": one (a, b) for all turns, as a comparison}.
    A stage with fewer than `min_fit` fit positions takes the parameters of the all-turns fit (`pooled: true`)."""
    val, turn, game = np.asarray(val, np.float64), np.asarray(turn), np.asarray(game)
    y, x, st = labels(z), value_logit(val), stage_index(turn)
    fit_m, test_m = ~test_mask, test_mask
    ga, gb = fit_platt(x[fit_m], y[fit_m], symmetric)
    p_raw = raw_prob(val)
    p_cal = np.full(val.shape, np.nan)
    stages = []
    for i, (lo, hi) in enumerate(STAGES):
        m = st == i
        mf, mt = m & fit_m, m & test_m
        pooled = int(mf.sum()) < min_fit
        a, b = (ga, gb) if pooled else fit_platt(x[mf], y[mf], symmetric)
        p_cal[m] = sigmoid(a + b * x[m])
        ci = None if pooled else bootstrap_ci(x[mf], y[mf], game[mf], symmetric, n_boot, seed + i)
        stages.append({
            "lo": lo, "hi": None if hi >= 999 else hi, "tag": stage_tag(lo, hi), "a": a, "b": b, "pooled": pooled,
            "aCi": ci[0] if ci else None, "bCi": ci[1] if ci else None,
            "fit": {"positions": int(mf.sum()), "games": int(np.unique(game[mf]).size)},
            "test": _test_block(p_raw[mt], p_cal[mt], y[mt], game[mt]),
        })
    return {"symmetric": symmetric, "stages": stages,
            "all": _test_block(p_raw[test_m], p_cal[test_m], y[test_m], game[test_m]),
            "global": {"a": ga, "b": gb, "test": metrics(sigmoid(ga + gb * x[test_m]), y[test_m])}}


def identity_fit(fit: dict) -> dict:
    """The same fit report with the parameters replaced by "leave the value as it is" (a = 0, b = 1): for a source whose
    fitted calibration does not beat the raw value on the test games. The fitted parameters stay visible as `fitted`."""
    def ident(t: dict) -> dict:
        return {**t, "calibrated": dict(t["raw"]), "reliabilityCalibrated": list(t["reliabilityRaw"])}
    stages = [{**s, "a": 0.0, "b": 1.0, "aCi": None, "bCi": None, "fitted": {"a": s["a"], "b": s["b"], "bCi": s["bCi"]}, "test": ident(s["test"])}
              for s in fit["stages"]]
    return {**fit, "identity": True, "symmetric": True, "stages": stages, "all": ident(fit["all"]), "fittedAll": fit["all"]["calibrated"]}


def _test_block(p_raw, p_cal, y, game) -> dict:
    rr, rc = reliability(p_raw, y), reliability(p_cal, y)
    return {"positions": int(y.size), "games": int(np.unique(game).size), "base": metrics(np.full(y.shape, 0.5), y),
            "raw": {**metrics(p_raw, y), "ece": ece(rr)}, "calibrated": {**metrics(p_cal, y), "ece": ece(rc)},
            "reliabilityRaw": rr, "reliabilityCalibrated": rc}


# ---------------------------------------------------------------- the deck matchup alone
def cell_rate(cell, y, game, player, prior: float = 2.0) -> dict[int, dict]:
    """Mean result per cell over GAME SEATS (one row per game and recorded seat, not per position), shrunk towards 50%
    by `prior` pseudo-results each way. With both seats of every game recorded (self-play), the rate of deck A against
    deck B is one minus the rate of B against A, and a mirror is 50%, without any special case."""
    cell, y, game, player = (np.asarray(a) for a in (cell, y, game, player))
    _, first = np.unique(game.astype(np.int64) * 2 + np.clip(player, 0, 1), return_index=True)
    out: dict[int, dict] = {}
    for c in np.unique(cell[first]):
        m = cell[first] == c
        n = int(m.sum())
        out[int(c)] = {"p": float((y[first][m].sum() + prior) / (n + 2 * prior)), "n": n}
    return out


def cell_prob(table: dict, cell) -> np.ndarray:
    return np.array([table.get(int(c), {"p": 0.5})["p"] for c in np.asarray(cell)], np.float64)


def matchup_cell(my_legend, opp_legend, first=None) -> np.ndarray:
    """One integer per (my legend, opponent's legend[, I go first])."""
    c = (np.asarray(my_legend).astype(np.int64) + 2) * 100000 + (np.asarray(opp_legend).astype(np.int64) + 2)
    return c if first is None else c * 2 + np.asarray(first).astype(np.int64)


def matchup_report(rows: dict, p_cal, test_mask) -> list[dict]:
    """Per stage, on the test games: how well a predictor that knows only the two decks does (and one that also knows
    who went first), next to the calibrated net; the share of the net's skill (Brier improvement over a flat 50%) the
    matchup alone reaches; and how much of the variance of the net's raw value lies between matchups (and between
    matchups split by who went first)."""
    fit_m = ~test_mask
    y, st, v = labels(rows["z"]), stage_index(rows["turn"]), raw_prob(rows["v"])
    cell = matchup_cell(rows["my_legend"], rows["opp_legend"])
    cell_f = matchup_cell(rows["my_legend"], rows["opp_legend"], rows["first"])
    pm = cell_prob(cell_rate(cell[fit_m], y[fit_m], rows["game"][fit_m], rows["player"][fit_m]), cell)
    pf = cell_prob(cell_rate(cell_f[fit_m], y[fit_m], rows["game"][fit_m], rows["player"][fit_m]), cell_f)
    out = []
    for i, (lo, hi) in enumerate(list(STAGES) + [(0, 999)]):
        m = test_mask & ((st == i) if i < len(STAGES) else np.ones(st.shape, bool))
        if int(m.sum()) < 50:
            continue
        base, mu, mf, net = (metrics(p, y[m]) for p in (np.full(int(m.sum()), 0.5), pm[m], pf[m], p_cal[m]))
        gain = lambda q: base["brier"] - q["brier"]
        vv = v[m]
        tot = float(vv.var())
        between_of = lambda cc: sum(float((cc == c).sum()) * (float(vv[cc == c].mean()) - float(vv.mean())) ** 2 for c in np.unique(cc)) / vv.size
        between, between_f = between_of(cell[m]), between_of(cell_f[m])
        corr = float(np.corrcoef(value_logit(rows["v"][m]), np.log(pm[m] / (1 - pm[m])))[0, 1]) if pm[m].std() > 0 and vv.std() > 0 else None
        out.append({"lo": lo, "hi": None if hi >= 999 else hi, "tag": "all" if i >= len(STAGES) else stage_tag(lo, hi), "positions": int(m.sum()),
                    "brierBase": base["brier"], "brierMatchup": mu["brier"], "brierMatchupFirst": mf["brier"], "brierNet": net["brier"],
                    "logLossBase": base["logLoss"], "logLossMatchup": mu["logLoss"], "logLossMatchupFirst": mf["logLoss"], "logLossNet": net["logLoss"],
                    "skillShare": (gain(mu) / gain(net)) if gain(net) > 1e-9 else None,
                    "skillShareWithFirst": (gain(mf) / gain(net)) if gain(net) > 1e-9 else None,
                    "valueVarianceShare": between / tot if tot > 1e-12 else None,
                    "valueVarianceShareWithFirst": between_f / tot if tot > 1e-12 else None, "corrValueMatchup": corr})
    return out


# ---------------------------------------------------------------- the JSON the coach loads
def stage_params(fit: dict) -> list[dict]:
    return [{"lo": s["lo"], "hi": s["hi"], "a": s["a"], "b": s["b"], "aCi": s["aCi"], "bCi": s["bCi"], "pooled": s["pooled"],
             "fitPositions": s["fit"]["positions"], "fitGames": s["fit"]["games"], **({"fitted": s["fitted"]} if "fitted" in s else {})}
            for s in fit["stages"]]


def build_calibration(*, schema_hash: int, checkpoint: dict, date: str, sources: dict, matchup: dict | None, data: dict, notes: list[str]) -> dict:
    """The document written to data/nn-calibration.json. `sources`: name -> {"sims", "description", "fit": fit_source()}."""
    out_sources = {}
    for name, s in sources.items():
        f = s["fit"]
        out_sources[name] = {
            "sims": s["sims"], "description": s["description"], "symmetric": f["symmetric"], "identity": bool(f.get("identity", False)),
            "stages": stage_params(f),
            "test": {"all": {k: f["all"][k] for k in ("positions", "games", "base", "raw", "calibrated", "reliabilityRaw", "reliabilityCalibrated")},
                     "byStage": {st["tag"]: st["test"] for st in f["stages"]},
                     "oneFitForAllTurns": f["global"]},
        }
    doc = _round({
        "format": FORMAT, "version": FORMAT_VERSION, "schemaHash": int(schema_hash), "checkpoint": checkpoint, "date": date,
        "model": "winProb = sigmoid(a + b * logit(clip((value + 1) / 2, eps, 1 - eps))), a and b from the stage whose [lo, hi) holds the turn (hi null = open)",
        "eps": EPS, "sources": out_sources, "matchup": matchup, "data": data, "notes": notes,
    }, 5)
    doc["selfCheck"] = self_check(doc)
    return doc


def apply_doc(doc: dict, value: float, turn: int, source: str = "value") -> float:
    """Calibrated win probability from a calibration document: the reference for the TypeScript loader."""
    stages = doc["sources"][source]["stages"]
    st = next((s for s in stages if turn >= s["lo"] and (s["hi"] is None or turn < s["hi"])), stages[-1])
    return float(calibrated(max(-1.0, min(1.0, value)), st["a"], st["b"], doc["eps"]))


def self_check(doc: dict) -> list[dict]:
    """A few (value, turn) -> winProb rows computed here from the ROUNDED parameters in the file. The TypeScript loader's
    test recomputes them: both sides must read the file the same way."""
    out = []
    for source in doc["sources"]:
        for turn in (0, 3, 4, 7, 8, 11, 12, 30):
            for value in (-1.0, -0.6, -0.1, 0.0, 0.25, 0.5, 0.9, 1.0):
                out.append({"source": source, "turn": turn, "value": value, "winProb": round(apply_doc(doc, value, turn, source), 9)})
    return out


def sha256_file(path: str | Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def write_json(path: str | Path, doc: dict) -> None:
    Path(path).write_text(json.dumps(doc, indent=1) + "\n")


# ---------------------------------------------------------------- text report
def _pct(x) -> str:
    return "  -  " if x is None else f"{100 * x:5.1f}"


def reliability_text(raw: list[dict], cal: list[dict]) -> str:
    """Two tables side by side would hide that the bins differ: the calibrated numbers fall in other bins. So one table
    per prediction, same columns."""
    def tab(rows, name):
        lines = [f"  {name}", "    bin        n   predicted  actual  gap"]
        for r in rows:
            lines.append(f"    {int(r['lo'] * 100):3d}-{int(r['hi'] * 100):3d}% {r['n']:6d}   {_pct(r['predicted'])}%   {_pct(r['actual'])}%  {100 * (r['actual'] - r['predicted']):+5.1f}")
        return "\n".join(lines)
    return tab(raw, "before (raw)") + "\n" + tab(cal, "after (calibrated)")


def source_text(name: str, fit: dict) -> str:
    out = [f"== {name}: calibration by stage (fit games -> test games) ==",
           "stage    a      [95% CI]          b     [95% CI]       fit pos/games   test pos/games | Brier raw -> cal | log loss raw -> cal | slope raw -> cal | ECE raw -> cal | mean predicted raw -> cal / actual"]
    ci = lambda c: f"[{c[0]:+.2f}, {c[1]:+.2f}]" if c and c[0] != c[1] else "      -       "
    sl = lambda m: "  -  " if m.get("slope") is None else f"{m['slope']:.2f}"
    for s in fit["stages"] + [{"tag": "all", "test": fit["all"]}]:
        t = s["test"]
        if not t["positions"]:
            continue
        r, c = t["raw"], t["calibrated"]
        par = (f"{s['a']:+.3f} {ci(s['aCi']):15s}  {s['b']:.3f} {ci(s['bCi']):15s} {s['fit']['positions']:7d}/{s['fit']['games']:<5d}" if "a" in s
               else " " * 59)
        out.append(f"{s['tag']:7s} {par}  {t['positions']:7d}/{t['games']:<5d} |"
                   f" {r['brier']:.4f} -> {c['brier']:.4f} | {r['logLoss']:.4f} -> {c['logLoss']:.4f}   | {sl(r)} -> {sl(c)}    | {r['ece']:.3f} -> {c['ece']:.3f} |"
                   f" {_pct(r['meanPredicted'])}% -> {_pct(c['meanPredicted'])}% / {_pct(c['meanActual'])}%")
    g = fit["global"]
    out.append(f"one fit for all turns: a {g['a']:+.3f} b {g['b']:.3f} -> test Brier {g['test']['brier']:.4f}, log loss {g['test']['logLoss']:.4f}")
    for s in fit["stages"]:
        if s["test"]["positions"]:
            out.append(f"-- reliability, {s['tag']} (test games) --\n" + reliability_text(s["test"]["reliabilityRaw"], s["test"]["reliabilityCalibrated"]))
    out.append("-- reliability, all turns (test games) --\n" + reliability_text(fit["all"]["reliabilityRaw"], fit["all"]["reliabilityCalibrated"]))
    return "\n".join(out)


def apply_fit(fit: dict, val, turn) -> np.ndarray:
    """Calibrated probability of each value with its own stage's parameters."""
    st = stage_index(turn)
    a = np.array([s["a"] for s in fit["stages"]])[st]
    b = np.array([s["b"] for s in fit["stages"]])[st]
    return sigmoid(a + b * value_logit(val))


def check_text(name: str, fit: dict, val, z, turn, game) -> str:
    """How fitted parameters do on games that took no part in the fit at all (another set of rows)."""
    y, st, p_raw, p_cal = labels(z), stage_index(turn), raw_prob(val), apply_fit(fit, val, turn)
    out = [f"== check on {name}: the fitted parameters on games from another source ==",
           "stage   positions/games | Brier raw -> cal | log loss raw -> cal | slope raw -> cal | ECE raw -> cal | mean predicted raw -> cal / actual"]
    sl = lambda m: "  -  " if m.get("slope") is None else f"{m['slope']:.2f}"
    for i, (lo, hi) in enumerate(list(STAGES) + [(0, 999)]):
        m = (st == i) if i < len(STAGES) else np.ones(st.shape, bool)
        if int(m.sum()) < 50:
            continue
        t = _test_block(p_raw[m], p_cal[m], y[m], np.asarray(game)[m])
        r, c = t["raw"], t["calibrated"]
        out.append(f"{'all' if i >= len(STAGES) else stage_tag(lo, hi):7s} {t['positions']:7d}/{t['games']:<5d}  | {r['brier']:.4f} -> {c['brier']:.4f} | {r['logLoss']:.4f} -> {c['logLoss']:.4f}   |"
                   f" {sl(r)} -> {sl(c)}    | {r['ece']:.3f} -> {c['ece']:.3f} | {_pct(r['meanPredicted'])}% -> {_pct(c['meanPredicted'])}% / {_pct(c['meanActual'])}%")
        if i >= len(STAGES):
            out.append("-- reliability, all turns --\n" + reliability_text(t["reliabilityRaw"], t["reliabilityCalibrated"]))
    return "\n".join(out)


def first_player_rate(first, z, game, player) -> dict:
    """Win rate of the player who went first, over game seats."""
    first, y = np.asarray(first), labels(z)
    _, idx = np.unique(np.asarray(game).astype(np.int64) * 2 + np.clip(np.asarray(player), 0, 1), return_index=True)
    m = first[idx] == 1
    return {"winRate": float(y[idx][m].mean()) if m.any() else None, "games": int(m.sum())}


def matchup_text(rep: list[dict]) -> str:
    out = ["== the deck matchup alone (test games; predictor = result rate of the deck pair on the fit games) ==",
           "stage   positions | Brier: 50%   decks  decks+first  net(cal) | log loss: 50%   decks  decks+first  net(cal) | share of net skill: decks (decks+first) | variance of the raw value between matchups (split by first) | corr(value, matchup)"]
    for r in rep:
        c = "-" if r["corrValueMatchup"] is None else f"{r['corrValueMatchup']:.2f}"
        out.append(f"{r['tag']:7s} {r['positions']:8d} |      {r['brierBase']:.4f}  {r['brierMatchup']:.4f}    {r['brierMatchupFirst']:.4f}     {r['brierNet']:.4f} |"
                   f"        {r['logLossBase']:.4f}  {r['logLossMatchup']:.4f}    {r['logLossMatchupFirst']:.4f}     {r['logLossNet']:.4f} |"
                   f"        {_pct(r['skillShare'])}%  ({_pct(r['skillShareWithFirst'])}%)             |            {_pct(r['valueVarianceShare'])}%  ({_pct(r['valueVarianceShareWithFirst'])}%)                       | {c}")
    return "\n".join(out)
