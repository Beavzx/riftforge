"""Offline scoring for the epyc-3 A/B harness (docs/ai/epyc-3-spec.md §5.4).

    python -m riftzero.score --bundle <ab-bundle> --ckpt <bundle>/live.pt --name live      # score one checkpoint
    python -m riftzero.score summary --ab-dir <bundle>/ab [--arms config/ab-arms.yaml]       # compare arms, apply rules

Per position of the bundle's unseen test set (whole held-out games no checkpoint trained on) and of a fixed sample of
its training positions (the in-window side of the memorising gap): value v against the outcome z, policy
cross-entropy / KL against the search policy, top-choice agreement (argmax of the net = argmax of the search policy, on
positions with at least two options), aux-head outputs against the shard v2 labels, and |v - v_slot-swapped|. Results:
<out>/<name>.npz (per position) and <out>/arms/<name>.json (summary).

`summary` compares every arm with its reference (baseline, or the arm it was built on) on the same positions, with a
by-game bootstrap of the paired difference (games are resampled, not positions: positions of a game share z), applies
the adoption rules A-E of §5.4 / §4.4, checks the harness (the baseline arm must land inside live.pt's bootstrap
interval on value corr and policy CE, else no arm is trusted) and writes <ab-dir>/summary.md and summary.json.
"""
from __future__ import annotations

import argparse
import json
import math
import struct
import sys
import time
from pathlib import Path

import numpy as np

from .dataset import SHARD_MAGIC, Record, make_batch, read_shard
from .wire import parse_obs

STAGES = ((0, 4), (4, 8), (8, 12), (12, 999))
AUX_N = 6
TRAILER_HEAD = struct.Struct("<HHIIHBBff")   # shard v2 trailer: trailerVersion nAux flags gameId ply oppKind turn v0 priorKL
GAME_ID_SEGMENTED = 1 << 40                  # game ids rebuilt by segment_games (records without a trailer)


# ---------------------------------------------------------------------------------------------------------------------
# reading shards (v1 or v2) with the trailer fields the harness needs
# ---------------------------------------------------------------------------------------------------------------------

def _attach_trailers(path: Path, recs: list[Record]) -> None:
    """Fill aux / flags / game_id / ply / opp_kind / turn on records read by a reader that does not parse the shard v2
    trailer (spec §5.1: v1 record + u16 trailerVersion, u16 nAux, u32 flags, u32 gameId, u16 ply, u8 oppKind, u8 turn,
    f32 v0, f32 priorKL, f32 aux[nAux]). v1 shards get None everywhere (aux masked)."""
    data = path.read_bytes()
    version = struct.unpack_from("<4I", data, 0)[1] if len(data) >= 16 else 1
    off, i = 16, 0
    while off + 4 <= len(data) and i < len(recs):
        (rec,) = struct.unpack_from("<I", data, off)
        end = off + 4 + rec
        k = off + 4
        (ob,) = struct.unpack_from("<I", data, k)
        k += 4 + ob
        _z, _q, n_a = struct.unpack_from("<ffI", data, k)
        k += 12 + 4 * n_a
        r = recs[i]
        r.aux, r.flags, r.game_id, r.ply, r.opp_kind, r.turn = None, 0, None, None, None, None
        if version >= 2 and end - k >= TRAILER_HEAD.size:
            _tv, n_aux, flags, gid, ply, opp, turn, _v0, _kl = TRAILER_HEAD.unpack_from(data, k)
            r.flags, r.game_id, r.ply, r.opp_kind, r.turn = int(flags), int(gid), int(ply), int(opp), int(turn)
            if n_aux and end - k >= TRAILER_HEAD.size + 4 * n_aux:
                r.aux = np.frombuffer(data, "<f4", count=n_aux, offset=k + TRAILER_HEAD.size).astype(np.float32)
        off, i = end, i + 1


def read_records(path, expect_hash: int | None = None) -> list[Record]:
    """dataset.read_shard plus the trailer fields. Uses the epyc-3 reader's fields when it provides them (attribute
    `aux` on its records); otherwise parses the trailer here."""
    path = Path(path)
    recs = read_shard(path, expect_hash)
    if recs and not hasattr(recs[0], "aux"):
        _attach_trailers(path, recs)
    return recs


def rec_aux(r) -> tuple[np.ndarray | None, int]:
    aux, flags = getattr(r, "aux", None), int(getattr(r, "flags", 0) or 0)
    if aux is not None and len(aux) >= AUX_N and flags & 1:
        return np.asarray(aux[:AUX_N], np.float32), flags
    return None, flags


def ensure_aux(nb: dict, recs: list) -> dict:
    """Add aux (B, 6) / aux_mask (B,) / flags (B,) to a make_batch batch where the reader did not (the epyc-3
    make_batch adds aux and aux_mask, not flags)."""
    if "aux" in nb and "aux_mask" in nb:
        if "flags" not in nb:
            nb["flags"] = np.array([int(getattr(r, "flags", 0) or 0) for r in recs], np.int64)
        return nb
    B = len(recs)
    aux = np.full((B, AUX_N), np.nan, np.float32)
    mask = np.zeros(B, bool)
    flags = np.zeros(B, np.int64)
    for i, r in enumerate(recs):
        a, f = rec_aux(r)
        flags[i] = f
        if a is not None:
            aux[i], mask[i] = a, True
    nb["aux"], nb["aux_mask"], nb["flags"] = aux, mask, flags
    return nb


# ---------------------------------------------------------------------------------------------------------------------
# what a position is: turn, decision kind, matchup, seat, points (from the frame and the schema names)
# ---------------------------------------------------------------------------------------------------------------------

class Cols:
    def __init__(self, raw: dict):
        g = {n: i for i, n in enumerate(raw["global"]["names"])}
        e = {n: i for i, n in enumerate(raw["entity"]["names"])}
        self.turn, self.first, self.vs = g.get("turn"), g.get("iAmFirst"), g.get("victoryScore")
        self.my_pts, self.opp_pts = g.get("me:points"), g.get("opp:points")
        self.legend_zone, self.owner_me = e.get("zone:legendZone"), e.get("ownerMe")
        skip = {"inStep", "min", "max", "nOptions"}
        self.dk_names = [n[3:] for n in raw["action"]["names"] if n.startswith("dk:") and n[3:] not in skip]
        self.dk_cols = [g.get(f"pending:{k}") for k in self.dk_names]


def position_info(o, z: float, c: Cols) -> dict:
    g = o.global_
    turn = int(round(float(g[c.turn]) * 30)) if c.turn is not None else 0
    seat = 0 if (c.first is not None and g[c.first] > 0.5) else 1
    mine = int(round(float(g[c.my_pts]) * 12)) if c.my_pts is not None else 0
    theirs = int(round(float(g[c.opp_pts]) * 12)) if c.opp_pts is not None else 0
    vs = int(round(float(g[c.vs]) * 12)) if c.vs is not None else 8
    my_leg = opp_leg = -1
    if c.legend_zone is not None and c.owner_me is not None and o.n_e:
        rows = np.nonzero(o.entities[:, c.legend_zone] > 0.5)[0]
        for r in rows:
            if o.entities[r, c.owner_me] > 0.5 and my_leg < 0:
                my_leg = int(o.card_idx[r])
            elif o.entities[r, c.owner_me] <= 0.5 and opp_leg < 0:
                opp_leg = int(o.card_idx[r])
    dk = -1
    for k, col in enumerate(c.dk_cols):
        if col is not None and g[col] > 0.5:
            dk = k
            break
    pts = (mine, theirs) if seat == 0 else (theirs, mine)
    legs = (my_leg, opp_leg) if seat == 0 else (opp_leg, my_leg)
    winner = None if z == 0 else (seat if z > 0 else 1 - seat)
    return {"turn": turn, "seat": seat, "pts": pts, "legs": legs, "winner": winner, "vs": max(1, vs), "dk": dk,
            "matchup": (my_leg + 1) * 65536 + (opp_leg + 1), "z": float(z)}


def segment_games(infos: list[dict]) -> list[int]:
    """Game index (0, 1, ...) of each position of one shard file, in file order (design B §2.1). A shard holds whole
    games in order; a new game starts where the turn falls, the winner's seat changes, the legend pair changes or a
    seat's points fall."""
    out, gi, prev = [], -1, None
    for p in infos:
        new = prev is None or p["turn"] < prev["turn"] or p["winner"] != prev["winner"] or p["legs"] != prev["legs"] \
            or p["pts"][0] < prev["pts"][0] or p["pts"][1] < prev["pts"][1]
        if new:
            gi += 1
        out.append(gi)
        prev = p
    return out


class TestSet:
    """Records plus per-position metadata, game ids included (the v2 trailer's gameId when present, else rebuilt by
    segment_games per file)."""

    def __init__(self, files: list[Path], schema_raw: dict, expect_hash: int | None, max_positions: int = 0,
                 sample_seed: int | None = None):
        c = Cols(schema_raw)
        self.recs: list = []
        meta = {k: [] for k in ("turn", "dk", "matchup", "game", "z", "has_aux")}
        aux_t, next_seg = [], 0
        for f in files:
            recs = read_records(f, expect_hash)
            if not recs:
                continue
            infos = [position_info(parse_obs(r.frame), r.z, c) for r in recs]
            seg = segment_games(infos)
            for r, info, s in zip(recs, infos, seg):
                gid = getattr(r, "game_id", None)   # the epyc-3 reader gives v1 records game_id -1
                meta["game"].append(int(gid) if gid is not None and gid >= 0 else GAME_ID_SEGMENTED + next_seg + s)
                for k in ("turn", "dk", "matchup", "z"):
                    meta[k].append(info[k])
                a, _f = rec_aux(r)
                meta["has_aux"].append(a is not None)
                aux_t.append(a if a is not None else np.full(AUX_N, np.nan, np.float32))
            next_seg += (seg[-1] + 1) if seg else 0
            self.recs.extend(recs)
        idx = np.arange(len(self.recs))
        if max_positions and len(idx) > max_positions:   # a fixed sample of whole games
            rng = np.random.default_rng(sample_seed or 0)
            games = np.array(meta["game"])
            ug = rng.permutation(np.unique(games))
            keep, n = [], 0
            for g in ug:
                m = np.nonzero(games == g)[0]
                keep.append(m)
                n += len(m)
                if n >= max_positions:
                    break
            idx = np.sort(np.concatenate(keep))
            self.recs = [self.recs[i] for i in idx]
        self.meta = {k: np.asarray(v)[idx] if len(v) else np.asarray(v) for k, v in meta.items()}
        self.meta["aux_true"] = np.stack(aux_t)[idx] if aux_t else np.zeros((0, AUX_N), np.float32)
        self.meta["z"] = self.meta["z"].astype(np.float32)

    def __len__(self) -> int:
        return len(self.recs)

    def card_presence(self, cards: list[int]) -> np.ndarray:
        """Positions with any entity row of one of `cards` (card index)."""
        s = set(int(x) for x in cards)
        return np.array([bool(s.intersection(parse_obs(r.frame).card_idx.tolist())) for r in self.recs], bool)

    def card_counts(self) -> dict[int, int]:
        cnt: dict[int, int] = {}
        for r in self.recs:
            for c in set(parse_obs(r.frame).card_idx.tolist()):
                cnt[c] = cnt.get(c, 0) + 1
        return cnt


# ---------------------------------------------------------------------------------------------------------------------
# scoring a model
# ---------------------------------------------------------------------------------------------------------------------

def score_model(model, ts: TestSet, max_entities, dev, amp, hide_cols=None, bfswap=None, unknown_cards=None,
                batch: int = 256) -> dict:
    """Per-position arrays for `model` on `ts`: v, ce, kl, top1, multi (>= 2 options and a policy target), and when
    available aux (N, 6) and v_swap / swappable. `unknown_cards`: card indices whose identity embedding is replaced by
    the unknown row (1) for this scoring only, the static lookup keeping the true index (held-out-card test, §4.4)."""
    import copy

    import torch
    import torch.nn.functional as Fn

    from .model import batch_to_torch, forward_batch
    from .train import batch_extras_to_torch, forward_train, model_has_aux, swapped_copy

    m = model
    if unknown_cards:
        m = copy.deepcopy(model)
        with torch.no_grad():
            w = m.card_emb.weight
            for cidx in unknown_cards:
                w[int(cidx)] = w[1]
    has_aux = model_has_aux(m)
    out = {k: [] for k in ("v", "ce", "kl", "top1", "multi", "aux", "v_swap", "swappable")}
    was = m.training
    m.eval()
    try:
        with torch.no_grad(), torch.autocast(dev.type, dtype=amp, enabled=amp is not None):
            for i in range(0, len(ts.recs), batch):
                recs = ts.recs[i:i + batch]
                nb = make_batch(recs, max_entities, hide_cols)
                t = batch_extras_to_torch(nb, batch_to_torch(nb, dev), dev)
                v, lg, a = forward_train(m, t, has_aux)
                lp = Fn.log_softmax(lg.float(), dim=-1).masked_fill(~t["action_mask"], 0.0)
                pi = t["pi"]
                ce = -(pi * lp).sum(-1)
                ent = -(pi * torch.where(pi > 0, pi.clamp_min(1e-30).log(), torch.zeros_like(pi))).sum(-1)
                nopt = t["action_mask"].sum(-1)
                multi = (nopt >= 2) & (pi.sum(-1) > 0)
                top1 = lg.float().masked_fill(~t["action_mask"], float("-inf")).argmax(-1) == pi.argmax(-1)
                out["v"].append(v.float().cpu().numpy()); out["ce"].append(ce.cpu().numpy())
                out["kl"].append((ce - ent).cpu().numpy()); out["top1"].append((top1 & multi).cpu().numpy())
                out["multi"].append(multi.cpu().numpy())
                if has_aux and a is not None:
                    out["aux"].append(a.float().cpu().numpy())
                if bfswap is not None:
                    c, sel = swapped_copy(nb, bfswap)
                    v2 = v
                    if sel.any():
                        v2, _ = forward_batch(m, batch_to_torch(c, dev))
                    out["v_swap"].append(v2.float().cpu().numpy()); out["swappable"].append(sel)
    finally:
        m.train(was)
    return {k: np.concatenate(v) for k, v in out.items() if v}


# ---------------------------------------------------------------------------------------------------------------------
# metrics and the by-game bootstrap
# ---------------------------------------------------------------------------------------------------------------------

STAT_COLS = ("n", "v", "z", "vv", "zz", "vz", "se", "ce", "kl", "top1", "multi")


def stats_matrix(v, z, ce, kl, top1, multi) -> np.ndarray:
    v, z = v.astype(np.float64), z.astype(np.float64)
    return np.stack([np.ones_like(v), v, z, v * v, z * z, v * z, (v - z) ** 2, ce.astype(np.float64), kl.astype(np.float64),
                     top1.astype(np.float64), multi.astype(np.float64)], 1)


def metrics_from_sums(S: np.ndarray) -> dict:
    """S (..., len(STAT_COLS)) -> value corr / mse, policy CE / KL, top-choice agreement."""
    n, sv, sz, svv, szz, svz, sse, sce, skl, st, sm = (S[..., i] for i in range(len(STAT_COLS)))
    with np.errstate(invalid="ignore", divide="ignore"):
        den = np.sqrt(np.maximum(n * svv - sv * sv, 0) * np.maximum(n * szz - sz * sz, 0))
        corr = np.where(den > 0, (n * svz - sv * sz) / np.where(den > 0, den, 1), 0.0)
        return {"v_corr": corr, "v_mse": sse / np.maximum(n, 1), "pi_ce": sce / np.maximum(n, 1),
                "pi_kl": skl / np.maximum(n, 1), "top1": st / np.maximum(sm, 1), "n": n}


METRICS = ("v_corr", "v_mse", "pi_ce", "pi_kl", "top1")


def game_sums(stats: np.ndarray, game: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    ug, inv = np.unique(game, return_inverse=True)
    S = np.zeros((len(ug), stats.shape[1]))
    np.add.at(S, inv, stats)
    return S, ug


def bootstrap_weights(n_games: int, reps: int, seed: int) -> np.ndarray:
    rng = np.random.default_rng(seed)
    return rng.multinomial(n_games, np.full(n_games, 1.0 / n_games), size=reps).astype(np.float64)


def ci(x: np.ndarray, lo: float = 2.5, hi: float = 97.5) -> list[float]:
    x = x[np.isfinite(x)]
    return [float(np.percentile(x, lo)), float(np.percentile(x, hi))] if len(x) else [float("nan"), float("nan")]


def compare(meta_game: np.ndarray, sa: dict, sb: dict | None, sel: np.ndarray | None = None, reps: int = 1000,
            seed: int = 12345) -> dict:
    """Metrics of A (and of B, and A - B paired on the same positions) with by-game bootstrap intervals."""
    sel = np.ones(len(meta_game), bool) if sel is None else sel
    if sel.sum() == 0:
        return {}
    game = meta_game[sel]

    def st(s):
        return stats_matrix(s["v"][sel], s["z"][sel], s["ce"][sel], s["kl"][sel], s["top1"][sel], s["multi"][sel])
    Sa, _ = game_sums(st(sa), game)
    W = bootstrap_weights(len(Sa), reps, seed)
    ma, ba = metrics_from_sums(Sa.sum(0)), metrics_from_sums(W @ Sa)
    out = {"n": int(sel.sum()), "games": int(len(Sa))}
    for k in METRICS:
        out[k] = {"a": float(ma[k]), "a_ci": ci(ba[k])}
    if sb is not None:
        Sb, _ = game_sums(st(sb), game)
        mb, bb = metrics_from_sums(Sb.sum(0)), metrics_from_sums(W @ Sb)
        for k in METRICS:
            out[k].update({"b": float(mb[k]), "b_ci": ci(bb[k]), "diff": float(ma[k] - mb[k]), "diff_ci": ci(ba[k] - bb[k])})
    return out


def matchup_adjusted_corr(v, z, matchup) -> float:
    """Value corr with each matchup's mean removed from v and z (the part the deck pair alone does not explain)."""
    v, z = v.astype(np.float64).copy(), z.astype(np.float64).copy()
    for m in np.unique(matchup):
        k = matchup == m
        v[k] -= v[k].mean(); z[k] -= z[k].mean()
    d = np.sqrt((v * v).sum() * (z * z).sum())
    return float((v * z).sum() / d) if d > 0 else 0.0


def summarize(sc: dict, meta: dict) -> dict:
    """Point metrics of one scored set: overall, by stage, by decision kind, matchup-adjusted, aux R^2, swap."""
    from .train import AUX_NAMES, aux_r2
    z = meta["z"]
    S = stats_matrix(sc["v"], z, sc["ce"], sc["kl"], sc["top1"], sc["multi"])
    m = {k: float(v) for k, v in metrics_from_sums(S.sum(0)).items()}
    m["v_corr_matchup"] = matchup_adjusted_corr(sc["v"], z, meta["matchup"])
    for lo, hi in STAGES:
        k = (meta["turn"] >= lo) & (meta["turn"] < hi)
        if k.sum() >= 50:
            tag = f"t{lo}_{hi}" if hi < 999 else f"t{lo}p"
            mm = metrics_from_sums(S[k].sum(0))
            for x in ("v_corr", "v_mse", "top1", "pi_kl"):
                m[f"{x}_{tag}"] = float(mm[x])
    by_dk = {}
    for d in np.unique(meta["dk"]):
        k = meta["dk"] == d
        if k.sum() >= 50:
            mm = metrics_from_sums(S[k].sum(0))
            by_dk[str(int(d))] = {"n": int(k.sum()), "top1": float(mm["top1"]), "pi_kl": float(mm["pi_kl"])}
    m["by_dk"] = by_dk
    if "aux" in sc and len(sc["aux"]) == len(z):
        m.update(aux_r2(sc["aux"], meta["aux_true"], meta["has_aux"].astype(bool), prefix="aux_r2_", min_n=50))
    if "v_swap" in sc:
        s = sc["swappable"].astype(bool)
        m["bfswap_absdiff"] = float(np.abs(sc["v"] - sc["v_swap"])[s].mean()) if s.any() else 0.0
        m["bfswap_n"] = int(s.sum())
    m["aux_names"] = list(AUX_NAMES)
    return m


# ---------------------------------------------------------------------------------------------------------------------
# bundle helpers and the CLI
# ---------------------------------------------------------------------------------------------------------------------

def bundle_files(bundle: Path, part: str) -> list[Path]:
    """Shard files of one part of a bundle (shards/<part>/), in the manifest's order when it lists them."""
    d = bundle / "shards" / part
    man = bundle / "manifest.json"
    if man.exists():
        names = (json.loads(man.read_text()).get("files") or {}).get(part)
        if names:
            return [d / n for n in names if (d / n).exists()]
    return sorted(d.glob("*.rfs"))


def hide_cols_of(cfg: dict, schema) -> list[int]:
    if not (cfg.get("env") or {}).get("hideRuneActions"):
        return []
    return [schema.index("action", n) for n in ("ability:runeExhaust", "ability:runeRecycle")]


def held_out_cards(ts: TestSet, k: int, seed: int, card_static: np.ndarray, static_names: list[str],
                   min_frac: float = 0.02) -> list[int]:
    """k card indices for the held-out-card test, chosen by a seeded draw among main-deck cards (unit, spell, gear)
    that appear in at least `min_frac` of the test positions. Deterministic for a given test set."""
    if k <= 0 or not len(ts):
        return []
    cnt = ts.card_counts()
    types = [static_names.index(t) for t in ("type:Unit", "type:Spell", "type:Gear") if t in static_names]
    cands = []
    for cidx, n in sorted(cnt.items()):
        if cidx < 2 or n < min_frac * len(ts) or cidx >= len(card_static):
            continue
        if types and not any(card_static[cidx, t] > 0.5 for t in types):
            continue
        cands.append(cidx)
    rng = np.random.default_rng(seed)
    return sorted(int(x) for x in rng.choice(cands, size=min(k, len(cands)), replace=False)) if cands else []


def save_scores(out_dir: Path, name: str, scores: dict, extra_json: dict) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "arms").mkdir(exist_ok=True)
    flat = {}
    for part, d in scores.items():   # part: test / train / hoc ...
        for k, v in d.items():
            flat[f"{part}__{k}"] = v
    tmp = out_dir / f".{name}.npz.tmp.npz"
    np.savez_compressed(tmp, **flat)
    tmp.replace(out_dir / f"{name}.npz")
    (out_dir / "arms" / f"{name}.json").write_text(json.dumps(extra_json, indent=1, default=float))


def load_scores(out_dir: Path, name: str) -> dict:
    f = np.load(out_dir / f"{name}.npz", allow_pickle=False)
    out: dict = {}
    for k in f.files:
        part, key = k.split("__", 1)
        out.setdefault(part, {})[key] = f[k]
    return out


def score_checkpoint_sets(model, bundle: Path, cfg: dict, schema, dev, amp, train_sample: int, bfswap=None,
                          hoc: list[int] | None = None, sets: dict | None = None) -> tuple[dict, dict, dict]:
    """Score `model` on the bundle's test set and training sample. Returns (scores per part, summaries, sets)."""
    hide = hide_cols_of(cfg, schema)
    seed = int(cfg["run"]["seed"])
    if sets is None:
        sets = {"test": TestSet(bundle_files(bundle, "test"), schema.raw, schema.schema_hash)}
        if train_sample > 0:
            sets["train"] = TestSet(bundle_files(bundle, "train"), schema.raw, schema.schema_hash, max_positions=train_sample,
                                    sample_seed=seed + 7)
    scores, summ = {}, {}
    for part, ts in sets.items():
        if not len(ts):
            continue
        sc = score_model(model, ts, schema.max_entities, dev, amp, hide, bfswap if part == "test" else None)
        scores[part] = {**sc, **{f"meta_{k}": v for k, v in ts.meta.items()}}
        summ[part] = summarize(sc, ts.meta)
    if hoc and "test" in sets and len(sets["test"]):
        ts = sets["test"]
        has = ts.card_presence(hoc)
        sc = score_model(model, ts, schema.max_entities, dev, amp, hide, None, unknown_cards=hoc)
        scores["hoc"] = {**sc, "meta_has": has}
        summ["hoc"] = {"cards": hoc, "n": int(has.sum()),
                       **{k: v for k, v in summarize({x: y[has] for x, y in sc.items()},
                                                     {x: y[has] for x, y in ts.meta.items()}).items()
                          if k in ("v_corr", "v_mse", "pi_ce", "pi_kl", "top1")}} if has.sum() >= 10 else {"cards": hoc, "n": int(has.sum())}
    return scores, summ, sets


def _device(allow_cpu: bool):
    import torch
    if torch.cuda.is_available():
        return torch.device("cuda:0")
    if not allow_cpu:
        raise SystemExit("[score] CUDA is not available (pass --cpu to score on the CPU)")
    return torch.device("cpu")


def cmd_score(args) -> None:
    import torch

    from .model import build_from_checkpoint
    from .schema import load_schema
    from .train import AMP, BfSwap
    bundle = Path(args.bundle)
    cfg = json.loads((bundle / "config.json").read_text())
    schema = load_schema(bundle)
    dev = _device(args.cpu)
    amp = AMP.get(cfg["train"].get("ampDtype", "bf16")) if dev.type == "cuda" else None
    ck = torch.load(args.ckpt, map_location="cpu", weights_only=False)
    model = build_from_checkpoint(ck, schema.card_static).to(dev)
    bfswap = BfSwap(schema.raw)
    t0 = time.time()
    scores, summ, _ = score_checkpoint_sets(model, bundle, cfg, schema, dev, amp, args.train_sample, bfswap if bfswap.ok else None)
    save_scores(Path(args.out), args.name, scores, {"arm": args.name, "ckpt": str(args.ckpt), "step": ck.get("step"),
                                                    "score_sec": time.time() - t0, "summary": summ, "reference": True})
    t = summ.get("test", {})
    print(f"[score] {args.name}: test n {int(t.get('n', 0))} value corr {t.get('v_corr', float('nan')):.4f} "
          f"mse {t.get('v_mse', float('nan')):.4f} policy CE {t.get('pi_ce', float('nan')):.4f} top1 {t.get('top1', float('nan')):.4f}",
          flush=True)


# ---------------------------------------------------------------------------------------------------------------------
# summary: rules A-E and the validity check
# ---------------------------------------------------------------------------------------------------------------------

RULES = {
    "A": "decoupled heads: top-choice agreement +2 points or more on unseen games, unseen value corr not below the "
         "reference by > 0.005, 96-sim match vs baseline >= 45%",
    "B": "aux targets: unseen value corr +0.01 or more (by-game interval above 0), policy CE not worse by > 0.005",
    "C": "slot swap: unseen value corr +0.005 or more, mean |v - v_swapped| at most half the reference's, policy CE "
         "not worse by > 0.005",
    "D": "card-ID dropout: unseen value corr not below the reference by > 0.003, policy CE not above by > 0.003",
    "E": "text embeddings (§4.4 check 4): on positions with a held-out card, value corr / policy CE with the text "
         "columns vs without (both with card-ID dropout); text helps if an interval excludes 0 in its favour",
    # the review of 2026-12-21, step S8 (config/ab-arms-s8.yaml), written before any arm ran
    "S": "S8 value rule: unseen value error (MSE) lower than the reference by 0.010 or more, the by-game interval of "
         "the difference wholly below 0, policy CE not higher by more than 0.003",
    "T": "S8 policy rule: unseen policy CE lower than the reference by 0.005 or more, and value error not above the "
         "reference's (the by-game interval of the difference reaches 0 or below)",
}
VALIDITY_V_MSE = 0.005   # S8: the baseline arm's unseen value error must be within this of live.pt's


def _match(ab_dir: Path, a: str, b: str, kind: str) -> dict | None:
    f = ab_dir / "matches" / f"{a}-vs-{b}-{kind}.json"
    if not f.exists():
        return None
    r = json.loads(f.read_text())["results"][0]
    played = r["wins"] + r["losses"] + r["draws"]
    return {"wins": r["wins"], "losses": r["losses"], "draws": r["draws"], "games": played,
            "score": (r["wins"] + 0.5 * r["draws"]) / max(1, played)}


def apply_rule(rule: str, cmp: dict, arm_s: dict, ref_s: dict, match96: dict | None, hoc_cmp: dict | None) -> dict:
    """Pass / fail of one adoption rule; `offline` = the part decidable without a match."""
    def d(k):
        return cmp[k]["diff"], cmp[k]["diff_ci"]
    out: dict = {"rule": rule}
    if rule == "A":
        t, _ = d("top1"); v, vci = d("v_corr")
        out["checks"] = {"top1 +0.02": t >= 0.02, "v_corr >= -0.005": v >= -0.005}
        out["notes"] = [] if vci[0] >= -0.005 else [f"value corr interval reaches {vci[0]:+.4f}"]
        if match96 is not None:
            out["checks"]["96-sim match >= 45%"] = match96["score"] >= 0.45
        else:
            out["notes"].append("96-sim match pending (scripts/ab-match.sh)")
    elif rule == "B":
        v, vci = d("v_corr"); c, _ = d("pi_ce")
        out["checks"] = {"v_corr +0.01": v >= 0.01, "v_corr interval > 0": vci[0] > 0, "pi_ce <= +0.005": c <= 0.005}
    elif rule == "C":
        v, _ = d("v_corr"); c, _ = d("pi_ce")
        a, r = arm_s.get("bfswap_absdiff"), ref_s.get("bfswap_absdiff")
        out["checks"] = {"v_corr +0.005": v >= 0.005, "pi_ce <= +0.005": c <= 0.005,
                         "|v - v_swap| halved": (a is not None and r is not None and a <= 0.5 * r)}
    elif rule == "D":
        v, _ = d("v_corr"); c, _ = d("pi_ce")
        out["checks"] = {"v_corr >= -0.003": v >= -0.003, "pi_ce <= +0.003": c <= 0.003}
    elif rule == "S":
        v, vci = d("v_mse"); c, _ = d("pi_ce")
        out["checks"] = {"v_mse -0.010": v <= -0.010, "v_mse interval < 0": vci[1] < 0, "pi_ce <= +0.003": c <= 0.003}
    elif rule == "T":
        c, _ = d("pi_ce"); v, vci = d("v_mse")
        out["checks"] = {"pi_ce -0.005": c <= -0.005, "v_mse not above the reference": vci[0] <= 0}
    elif rule == "E":
        if not hoc_cmp:
            out["checks"] = {}
            out["notes"] = ["no positions with held-out cards"]
        else:
            v, vci = hoc_cmp["v_corr"]["diff"], hoc_cmp["v_corr"]["diff_ci"]
            c, cci = hoc_cmp["pi_ce"]["diff"], hoc_cmp["pi_ce"]["diff_ci"]
            out["checks"] = {"text helps (value corr or policy CE interval excludes 0)": vci[0] > 0 or cci[1] < 0}
            out["notes"] = [f"held-out-card positions: value corr {v:+.4f} [{vci[0]:+.4f}, {vci[1]:+.4f}], "
                            f"policy CE {c:+.4f} [{cci[0]:+.4f}, {cci[1]:+.4f}]"]
    out["pass"] = bool(out["checks"]) and all(out["checks"].values())
    return out


def _fmt(cell: dict, k: str, diff: bool = True) -> str:
    x = cell.get(k) or {}
    if not x:
        return "-"
    if diff and "diff" in x:
        return f"{x['a']:.4f} ({x['diff']:+.4f} [{x['diff_ci'][0]:+.4f}, {x['diff_ci'][1]:+.4f}])"
    return f"{x['a']:.4f} [{x['a_ci'][0]:.4f}, {x['a_ci'][1]:.4f}]"


def load_arm_infos(ab_dir: Path) -> dict:
    out = {}
    for f in sorted((ab_dir / "arms").glob("*.json")):
        j = json.loads(f.read_text())
        if (ab_dir / f"{f.stem}.npz").exists():
            out[f.stem] = j
    return out


def run_summary(ab_dir: Path, baseline: str = "baseline", live: str = "live", reps: int = 1000) -> dict:
    """Compare every arm with its reference; validity check; rules. Writes summary.md / summary.json."""
    infos = load_arm_infos(ab_dir)
    if baseline not in infos:
        raise SystemExit(f"[score] no {baseline} arm in {ab_dir}")
    sc = {n: load_scores(ab_dir, n) for n in infos}
    base = sc[baseline]["test"]
    game = base["meta_game"]
    zref = base["meta_z"]
    res: dict = {"arms": {}, "validity": None, "best_a": baseline}
    for n, s in sc.items():
        if "test" not in s or len(s["test"]["v"]) != len(zref) or not np.array_equal(s["test"]["meta_z"], zref):
            res["arms"][n] = {"error": "scored on a different test set"}
            continue
    # validity: baseline inside live.pt's bootstrap interval on value corr and policy CE
    if live in sc and "error" not in res["arms"].get(live, {}):
        L = dict(sc[live]["test"], z=zref)
        B = dict(base, z=zref)
        c = compare(game, L, B, reps=reps)
        ok = {k: c[k]["a_ci"][0] <= c[k]["b"] <= c[k]["a_ci"][1] for k in ("v_corr", "pi_ce")}
        gap = c["v_mse"]["b"] - c["v_mse"]["a"]   # S8's own bar, reported beside the interval check (not part of `pass`)
        res["validity"] = {"pass": all(ok.values()), "checks": ok, "live": {k: c[k]["a"] for k in METRICS},
                           "live_ci": {k: c[k]["a_ci"] for k in METRICS}, "baseline": {k: c[k]["b"] for k in METRICS},
                           "diff_ci": {k: c[k]["diff_ci"] for k in METRICS},
                           "v_mse_gap": gap, "v_mse_within": abs(gap) <= VALIDITY_V_MSE}
    for n, info in infos.items():
        if n == live or "error" in res["arms"].get(n, {}):
            continue
        ref = info.get("reference_arm") or (None if n == baseline else baseline)
        if ref is not None and ref not in sc:
            res["arms"][n] = {"error": f"reference arm {ref} not scored"}
            continue
        A = dict(sc[n]["test"], z=zref)
        R = dict(sc[ref]["test"], z=zref) if ref else None
        cmp = compare(game, A, R, reps=reps)
        row = {"ref": ref, "rule": info.get("rule"), "steps": info.get("steps"), "train_sec": info.get("train_sec"),
               "test": cmp, "summary": (info.get("summary") or {}).get("test", {})}
        if "train" in sc[n]:
            tr = sc[n]["train"]
            row["train_v_corr"] = float(metrics_from_sums(stats_matrix(tr["v"], tr["meta_z"], tr["ce"], tr["kl"], tr["top1"],
                                                                         tr["multi"]).sum(0))["v_corr"])
            row["memorising_gap"] = row["train_v_corr"] - cmp["v_corr"]["a"]
        if "hoc" in sc[n] and ref and "hoc" in sc[ref]:
            has = sc[n]["hoc"]["meta_has"].astype(bool)
            if has.sum() >= 10:
                row["hoc"] = compare(game, dict(sc[n]["hoc"], z=zref), dict(sc[ref]["hoc"], z=zref), sel=has, reps=reps)
        if ref and info.get("rule"):
            m96 = _match(ab_dir, n, baseline, "96") if info.get("rule") == "A" else None
            row["decision"] = apply_rule(info["rule"], cmp, row["summary"], (infos[ref].get("summary") or {}).get("test", {}),
                                         m96, row.get("hoc"))
            m_raw = _match(ab_dir, n, baseline, "raw")
            if m96 or m_raw:
                row["matches"] = {"96": m96, "raw": m_raw}
        res["arms"][n] = row
    # best arm of rule A: passes its offline checks (and the match when played), most top-choice agreement
    cands = [(r["test"]["top1"]["diff"], n) for n, r in res["arms"].items()
             if (r.get("decision") or {}).get("rule") == "A" and r["decision"]["pass"]]
    res["best_a"] = max(cands)[1] if cands else baseline
    (ab_dir / "summary.json").write_text(json.dumps(res, indent=1, default=float))
    (ab_dir / "summary.md").write_text(render_md(res, baseline, live))
    (ab_dir / "best_a.txt").write_text(res["best_a"] + "\n")
    return res


def render_md(res: dict, baseline: str, live: str) -> str:
    L = ["# epyc-3 offline A/B summary", "", f"Written {time.strftime('%Y-%m-%d %H:%M')}. Differences are arm - reference on "
         "the same unseen positions, with 95% by-game bootstrap intervals.", ""]
    v = res.get("validity")
    if v is None:
        L += [f"**Validity check: not run** (no `{live}` scores; `python -m riftzero.score --ckpt <bundle>/live.pt --name {live}`).", ""]
    else:
        L += [f"**Validity check: {'PASS' if v['pass'] else 'FAIL: no arm is trusted'}** ({baseline} inside {live}.pt's interval: "
              + ", ".join(f"{k} {'yes' if ok else 'no'}" for k, ok in v["checks"].items()) + ")", "",
              "| | value corr | value MSE | policy CE | policy KL | top-1 agreement |", "|---|---|---|---|---|---|",
              f"| {live} | " + " | ".join(f"{v['live'][k]:.4f} [{v['live_ci'][k][0]:.4f}, {v['live_ci'][k][1]:.4f}]" for k in METRICS) + " |",
              f"| {baseline} | " + " | ".join(f"{v['baseline'][k]:.4f}" for k in METRICS) + " |", ""]
        if "v_mse_gap" in v:
            L += [f"Unseen value error, {baseline} minus {live}: {v['v_mse_gap']:+.4f} "
                  f"({'within' if v['v_mse_within'] else 'OUTSIDE'} the {VALIDITY_V_MSE} that step S8 of the 2026-12-21 review asks for).", ""]
    L += ["## Arms", "", "| arm | ref | rule | steps | value corr | value MSE | policy CE | top-1 agreement | in-window corr (gap) | |v-v_swap| | decision |",
          "|---|---|---|---|---|---|---|---|---|---|---|"]
    for n, r in res["arms"].items():
        if "error" in r:
            L.append(f"| {n} | | | | {r['error']} | | | | | | |")
            continue
        t = r["test"]
        dec = r.get("decision")
        ds = "-" if not dec else ("PASS" if dec["pass"] else "fail") + ": " + ", ".join(f"{k} {'ok' if ok else 'no'}" for k, ok in dec["checks"].items())
        if dec and dec.get("notes"):
            ds += "; " + "; ".join(dec["notes"])
        gap = f"{r['train_v_corr']:.4f} ({r['memorising_gap']:+.4f})" if "train_v_corr" in r else "-"
        sw = r["summary"].get("bfswap_absdiff")
        L.append(f"| {n} | {r['ref'] or '-'} | {r.get('rule') or '-'} | {r.get('steps') or '-'} | {_fmt(t, 'v_corr')} | {_fmt(t, 'v_mse')} | "
                 f"{_fmt(t, 'pi_ce')} | {_fmt(t, 'top1')} | {gap} | {'-' if sw is None else f'{sw:.4f}'} | {ds} |")
    L += ["", f"Best arm of rule A: **{res['best_a']}** (stage B-E arms are built on it).", "", "## Rules", ""]
    L += [f"- **{k}**: {v}" for k, v in RULES.items()]
    mt = [(n, r["matches"]) for n, r in res["arms"].items() if r.get("matches")]
    if mt:
        L += ["", "## Matches vs baseline (arm's score)", ""]
        for n, m in mt:
            L.append(f"- {n}: " + ", ".join(f"{k} {x['wins']}-{x['losses']}-{x['draws']} ({100 * x['score']:.1f}%)" for k, x in m.items() if x))
    return "\n".join(L) + "\n"


def main(argv=None) -> None:
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv and argv[0] == "summary":
        ap = argparse.ArgumentParser(prog="riftzero.score summary")
        ap.add_argument("--ab-dir", required=True)
        ap.add_argument("--baseline", default="baseline")
        ap.add_argument("--live", default="live")
        ap.add_argument("--reps", type=int, default=1000)
        a = ap.parse_args(argv[1:])
        res = run_summary(Path(a.ab_dir), a.baseline, a.live, a.reps)
        v = res.get("validity")
        print(f"[score] summary: {Path(a.ab_dir) / 'summary.md'}; validity "
              f"{'not run' if v is None else ('PASS' if v['pass'] else 'FAIL')}; best rule-A arm {res['best_a']}", flush=True)
        return
    ap = argparse.ArgumentParser(prog="riftzero.score")
    ap.add_argument("--bundle", required=True)
    ap.add_argument("--ckpt", required=True)
    ap.add_argument("--name", required=True)
    ap.add_argument("--out", default=None, help="default <bundle>/ab")
    ap.add_argument("--train-sample", type=int, default=20000, help="training positions scored for the memorising gap")
    ap.add_argument("--cpu", action="store_true", help="allow scoring on the CPU")
    a = ap.parse_args(argv)
    a.out = a.out or str(Path(a.bundle) / "ab")
    cmd_score(a)


if __name__ == "__main__":
    main()
