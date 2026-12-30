"""One arm of the epyc-3 offline A/B (docs/ai/epyc-3-spec.md §5.4, docs/runs/home-e3-ab-2026-11-30.md).

    python -m riftzero.abtrain --bundle <ab-bundle> --arms config/ab-arms.yaml --arm <name> [--base <arm>]

Trains one arm from the bundle's init.pt on the bundle's training shards with the live trainer's own pieces
(train.LossOpts / compute_losses, build_optimizer, WeightEMA, BfSwap, the replay window and make_batch), saves
<bundle>/ab/ckpt/<arm>.pt (a normal checkpoint: the inference server and tools/train-eval.ts can play it) and scores it
(riftzero.score) into <bundle>/ab/<arm>.npz + ab/arms/<arm>.json.

Start (`start:` in the arm or its defaults):
  resume    (default) continue exactly as the live trainer did after init.pt: raw weights, AdamW state (remapped by
            parameter name when the arm changes the groups or adds a head), scheduler position, EMA average. This is
            what lets the baseline arm reproduce live.pt (the validity check); an initFrom start would reset the
            optimizer, rerun the warm-up and restart the average, which live.pt never did.
  initFrom  as train.initFrom: the published weights, a fresh optimizer and schedule, a fresh average.
Sampling (`sampling:`):
  stream    (default) the live loop: the window starts with the bundle's pre-window shards (positions the live
            window held at init.pt), training shards arrive in order, and a step is taken whenever samples <=
            maxSampleReuse x positions arrived (the live trainer's pacing rule); each batch is drawn uniformly from the
            current window.
  live      as stream, but each batch slot is a new (training-shard) position with probability arrived /
            train.replayPositions, as in the live window (2M positions, mostly older ones), else a pre-window position:
            new positions are sampled as often as the live trainer sampled them. Use with a large --pre-hours.
  uniform   design B's static set: every training position loaded first, reuse x N / batch steps.
Arm keys: train / model (overrides of the bundle's config), base (an arm, or @bestA = the best rule-A arm from
ab/best_a.txt or --base), rule (A-E, or S / T for the review of 2026-12-21's step S8: riftzero.score RULES), static
(v1 | v2 | v2-notext: the v2 static card table of the bundle, with or without the text-embedding columns; needs the
epyc-3 model's side projection), heldOutCards (k: card indices whose identity embedding is replaced by the unknown row
when scoring, §4.4 check 4), start, sampling, and:
  ref            the arm this one is compared with, without inheriting its settings (base does both)
  keepPositions  f in (0, 1]: of every game keep a random f of its positions (S8 arm B1: fewer lessons per game)
  keepGames      f in (0, 1]: keep a random f of the games, with all their positions (S8 arm B2: fewer games)
  valueOnlyRows  k > 0, with keepGames < 1: a game that keepGames drops still gives k of its positions (chosen at
                 random) as value-only rows: the observation and the result, an all-zero policy target and the policy
                 flag cleared, as selfplay.opponents.bestValueTargets writes them. The kept games are the same games
                 as without the key. This stands in for extra independent game results that cost almost nothing (the
                 "blitz games" idea N1 of reports/Ideas beyond the plan 2026-12-23.md), with search-played games as
                 the stand-in. Use train.policyLossValidRows: true with it, so the rows do not thin the policy loss.
                 meanGamePositions (default 32.3, the bundle's test set) sizes the window for the kept share.
  seed           the run seed for this arm (default: the bundle's run.seed). One number seeds everything random in
                 an arm: which positions fill each batch (the window's sampler), the card-identity dropout draws and
                 the fresh module weights (torch's generator on the training device), the battlefield-slot swaps, the
                 valueSampleFrac choice of rows and the thinning keys. Two arms with different seeds are two separately
                 trained nets (job S9, 2026-12-27: J3's replicates shared the seed and landed 0.0000 apart). Scoring
                 does not read it: the training sample and the held-out cards stay the bundle's for every arm.
The two thinning keys apply to the pre-window and the training shards, never to the test set, and are decided per
game from (run seed, shard file name, game id), so an arm is reproducible. They need the shard v2 game ids
(selfplay.recordAux). With stream sampling the window's capacity is scaled by the kept share, so the window spans the
same hours of play as the live one and the cold-start cap (perPositionCap) stays out of play as it is in the baseline.
Steps follow positions (maxSampleReuse x positions arrived), so an arm that keeps half the positions takes half the
steps: B1 and B2 keep the same share and so get the same budget, up to the luck of which games are drawn.

The hidden-card loss (train.hidWeight > 0, as epyc-3 runs since 2026-12-04) is trained here as in the live trainer:
batches carry the hidden-card targets and the head's term is in the loss. Before 2026-12-21 it was not wired in, so
an arm on a bundle whose config had hidWeight > 0 stopped at its first step, and every epyc-3 arm had to set
hidWeight 0, which is not what the live trainer does.

Two readings that change nothing about the training (job J3, 2026-12-23; the weights are the same with them on or off):
  --snap-files N   after every N training shard files (and the steps they allow), save the published weights as
                   <out>/ckpt/<arm>@f<files>.pt. The baseline's snapshots are compared with the live run's own
                   checkpoints at the same step (the early validity check, hours before the arm ends), and every
                   arm's give its curve over the day.
  --dose-log       count how often each game's positions were drawn into a batch (stream sampling only) and write
                   <out>/dose/<arm>.npz: per game its part (0 pre-window, 1 training), file index, game id, positions kept,
                   draws, the first and last step that drew it, and where it entered the window (probe P2).
"""
from __future__ import annotations

import argparse
import copy
import json
import math
import sys
import time
import zlib
from pathlib import Path

import numpy as np
import torch

from .config import deep_merge
from .dataset import BadStepGuard, ReplayWindow, hid_cols_of, make_batch
from .model import RiftNet, batch_to_torch
from .schema import load_schema
from .score import (bundle_files, ensure_aux, held_out_cards, hide_cols_of, read_records, save_scores,
                    score_checkpoint_sets)
from .train import (AMP, BfSwap, LossOpts, WeightEMA, apply_lr_config, apply_model_opts, batch_extras_to_torch,
                    build_optimizer, ckpt_layout_names, compute_losses, forward_train, layout_mults, layout_names,
                    load_optimizer_state, lr_lambda, make_window, model_has_aux, model_has_hid, per_position_cap)

ARM_KEYS = {"train", "model", "base", "rule", "static", "heldOutCards", "start", "sampling", "stage", "note", "trainSample",
            "ref", "keepPositions", "keepGames", "valueOnlyRows", "meanGamePositions", "seed"}
FLAG_POLICY = 2   # shard v2 trailer: the record has a policy target (dataset.py)
NEW_MODULES = ("glob_x", "ent_x", "act_x", "static_x", "glob_x2", "ent_x2", "aux_head", "hid_head")   # may be missing from init.pt (*_x2: schema v3's stage)


# ---------------------------------------------------------------------------------------------------------------------
# arms file
# ---------------------------------------------------------------------------------------------------------------------

def load_arms(path: str | Path) -> dict:
    import yaml
    raw = yaml.safe_load(Path(path).read_text()) or {}
    arms = raw.get("arms") or {}
    if isinstance(arms, list):
        arms = {a["name"]: {k: v for k, v in a.items() if k != "name"} for a in arms}
    for n, a in arms.items():
        bad = set(a or {}) - ARM_KEYS
        if bad:
            raise SystemExit(f"[abtrain] arm {n}: unknown keys {sorted(bad)} (use {sorted(ARM_KEYS)})")
    return {"defaults": raw.get("defaults") or {}, "arms": {n: (a or {}) for n, a in arms.items()}}


def resolve_arm(arms: dict, name: str, best_a: str | None, _seen: tuple = ()) -> dict:
    """The arm's settings: defaults <- its base arm (recursively) <- its own keys. `rule`, `stage` and `heldOutCards`
    are not inherited. Returns the merged spec plus `reference_arm` (the arm it is compared with)."""
    if name not in arms["arms"]:
        raise SystemExit(f"[abtrain] no arm {name!r} in the arms file (have {', '.join(arms['arms'])})")
    if name in _seen:
        raise SystemExit(f"[abtrain] arm bases loop: {' -> '.join(_seen + (name,))}")
    a = arms["arms"][name]
    base = a.get("base")
    if base == "@bestA":
        if not best_a:
            raise SystemExit(f"[abtrain] arm {name} is built on the best rule-A arm: run stage A and "
                             "`python -m riftzero.score summary` first (writes ab/best_a.txt), or pass --base")
        base = best_a
    spec = resolve_arm(arms, base, best_a, _seen + (name,)) if base else deep_merge({}, arms["defaults"])
    for k in ("rule", "stage", "heldOutCards", "reference_arm", "ref"):
        spec.pop(k, None)
    spec = deep_merge(spec, {k: v for k, v in a.items() if k != "base"})
    ref = a.get("ref")
    if ref is not None and ref not in arms["arms"]:
        raise SystemExit(f"[abtrain] arm {name}: ref {ref!r} is not an arm of the file")
    spec["reference_arm"] = ref or (base if base else (None if name == "baseline" else "baseline"))
    return spec


def keep_fraction(spec: dict, key: str) -> float:
    f = spec.get(key, 1.0)
    if isinstance(f, bool) or not isinstance(f, (int, float)) or not 0.0 < f <= 1.0:
        raise SystemExit(f"[abtrain] {key} must be a number in (0, 1] (got {f!r})")
    return float(f)


def value_only(r):
    """The record as a value-only row: same observation and result, no policy target."""
    import dataclasses
    return dataclasses.replace(r, pi=np.zeros_like(r.pi), flags=int(r.flags or 0) & ~FLAG_POLICY)


def thin_records(recs: list, file_name: str, seed: int, keep_positions: float = 1.0, keep_games: float = 1.0,
                 value_only_rows: int = 0) -> list:
    """S8's sampling arms on one shard file's records (whole games, in order). keep_games f: each game stays with
    probability f, all its positions with it. keep_positions f: of each game of n positions a random round(f n) stay
    (f n rounded up or down at random, so the kept share is f on average), in their order. Decided from (seed, file
    name) and the game's id, never from the order files are read in. Both at 1 return the list itself.
    value_only_rows k > 0: a game keep_games drops gives min(k, n) of its positions as value-only rows (value_only);
    which games are kept does not change (the keep decision is the game generator's first draw either way)."""
    if keep_positions >= 1.0 and keep_games >= 1.0:
        return recs
    if any(getattr(r, "game_id", None) is None or r.game_id < 0 for r in recs):
        raise SystemExit(f"[abtrain] keepPositions / keepGames need the shard v2 game ids ({file_name} has records without one: "
                         "selfplay.recordAux)")
    games: dict[int, list[int]] = {}
    for i, r in enumerate(recs):
        games.setdefault(int(r.game_id), []).append(i)
    keep: list[int] = []
    vo: set[int] = set()
    for gid, idx in games.items():
        rng = np.random.default_rng([int(seed), zlib.crc32(file_name.encode()), gid & 0xFFFFFFFF, 0x4B454550])
        if keep_games < 1.0 and rng.random() >= keep_games:
            if value_only_rows > 0:
                pick = sorted(rng.choice(idx, size=min(int(value_only_rows), len(idx)), replace=False).tolist())
                keep.extend(pick)
                vo.update(pick)
            continue
        if keep_positions < 1.0:
            x = keep_positions * len(idx)
            k = int(math.floor(x)) + (1 if rng.random() < x - math.floor(x) else 0)
            idx = sorted(rng.choice(idx, size=k, replace=False).tolist()) if k > 0 else []
        keep.extend(idx)
    keep.sort()
    return [value_only(recs[i]) if i in vo else recs[i] for i in keep]


# ---------------------------------------------------------------------------------------------------------------------
# model
# ---------------------------------------------------------------------------------------------------------------------

def static_table(bundle: Path, schema, which: str) -> tuple[np.ndarray, int]:
    """(card table, its width) for `static`: v1 = the run's table; v2 / v2-notext = the bundle's schema-v2 table (v1
    columns first, checked equal), the latter with textEmb:* columns zeroed."""
    if which in (None, "v1"):
        return schema.card_static, schema.static_dim
    if which not in ("v2", "v2-notext"):
        raise SystemExit(f"[abtrain] static: {which!r} (use v1, v2, v2-notext)")
    sp, tp = bundle / "schema-v2.json", bundle / "card_static-v2.f32"
    if not sp.exists() or not tp.exists():
        raise SystemExit(f"[abtrain] static {which} needs {sp.name} and {tp.name} in the bundle "
                         "(tools/make-ab-bundle.sh copies them from a checkout with WP1/WP2's v2 card table)")
    raw = json.loads(sp.read_text())
    names = list(raw["cards"]["staticNames"])
    rows, dim = int(raw["cards"]["nRows"]), int(raw["cards"]["staticDim"])
    t = np.fromfile(tp, "<f4").reshape(rows, dim).copy()
    S0 = schema.static_dim
    if rows != schema.card_rows or names[:S0] != list(schema.raw["cards"]["staticNames"]):
        raise SystemExit("[abtrain] the v2 card table is not an extension of the bundle's v1 table (rows or names differ)")
    if not np.array_equal(t[:, :S0], schema.card_static):
        n = int((t[:, :S0] != schema.card_static).any(1).sum())
        print(f"[abtrain] WARNING: {n} card rows differ from the v1 table in the v1 columns", flush=True)
    if which == "v2-notext":
        cols = [i for i, n in enumerate(names) if n.startswith("textEmb:")]
        if not cols:
            raise SystemExit("[abtrain] static v2-notext: the v2 table has no textEmb:* columns")
        t[:, cols] = 0.0
    return t, dim


def load_init(model, sd: dict) -> list[str]:
    """Copy init.pt's tensors into `model` by name. Missing keys may only belong to the epyc-3 modules (side
    projections, aux head: they keep their zero / fresh initialisation). Returns the missing keys."""
    res = model.load_state_dict(sd, strict=False)
    bad = [k for k in res.missing_keys if k.split(".")[0] not in NEW_MODULES]
    if bad or res.unexpected_keys:
        raise SystemExit(f"[abtrain] init.pt does not fit the arm's model: missing {bad}, unexpected {list(res.unexpected_keys)}")
    return list(res.missing_keys)


def build_model(ck: dict, spec: dict, schema, table: np.ndarray, sdim: int, start: str):
    """The arm's model from init.pt: the checkpoint's config plus the arm's aux head / static width."""
    mc = spec.get("model") or {}
    cfg = dict(ck["model_cfg"])
    if int(mc.get("aux", 0) or 0) and not cfg.get("aux"):
        cfg["aux"] = int(mc["aux"])
    if int(mc.get("hid", 0) or 0) and not cfg.get("hid"):   # the hidden-card head (its loss is not wired into abtrain)
        cfg["hid"] = int(mc["hid"])
    if sdim != int(cfg["static_dim"]):
        bd = dict(cfg.get("base_dims") or {"G": cfg["G"], "F": cfg["F"], "A": cfg["A"], "S": cfg["static_dim"]})
        cfg["base_dims"], cfg["static_dim"] = bd, sdim
    model = RiftNet(cfg, table)
    if cfg.get("aux") and getattr(model, "aux_head", None) is None:
        raise SystemExit("[abtrain] model.aux needs the epyc-3 model (aux head)")
    if sdim != schema.static_dim and not hasattr(model, "side_layers"):
        raise SystemExit("[abtrain] a v2 static table needs the epyc-3 model (side projections)")
    sd = ck["model_raw"] if (start == "resume" and "model_raw" in ck) else ck["model"]
    missing = load_init(model, sd)
    apply_model_opts(model, mc)
    return model, missing


# ---------------------------------------------------------------------------------------------------------------------
# the dose log: how often each game was drawn (probe P2)
# ---------------------------------------------------------------------------------------------------------------------

class DoseWindow(ReplayWindow):
    """ReplayWindow that also knows which game sits in each slot and counts the draws per game. `_push` and `sample`
    do exactly what the parent's do, in the same order and with the same generator calls, so an arm trains on the same
    batches with the log on or off (python/tests/test_ab_j3.py checks the weights)."""

    def __init__(self, *a, **kw):
        super().__init__(*a, **kw)
        self.slot_game = np.full(self.capacity, -1, np.int32)
        self.pending: np.ndarray | None = None      # game index of each record of the next _push
        self.draws = np.zeros(0, np.int64)          # per game: draws, first / last step that drew it (-1: never)
        self.first = np.zeros(0, np.int64)
        self.last = np.zeros(0, np.int64)
        self.step = 0                               # the caller sets it before sample()

    def grow(self, n_games: int) -> None:
        k = n_games - len(self.draws)
        if k > 0:
            self.draws = np.concatenate([self.draws, np.zeros(k, np.int64)])
            self.first = np.concatenate([self.first, np.full(k, -1, np.int64)])
            self.last = np.concatenate([self.last, np.full(k, -1, np.int64)])

    def _push(self, recs: list) -> None:
        keys = self.pending
        if keys is None or len(keys) != len(recs):
            raise RuntimeError("DoseWindow._push: set `pending` (one game index per record) first")
        cap = self.capacity
        for r, k in zip(recs, keys.tolist()):
            if len(self.buf) < cap:
                self.slot_game[len(self.buf)] = k
                self.buf.append(r)
            else:
                if len(self.uses):
                    self.uses[self._head] = 0
                self.slot_game[self._head] = k
                self.buf[self._head] = r
                self._head = (self._head + 1) % cap
        self.pending = None

    def sample(self, batch_size: int):
        idx = self.rng.integers(0, len(self.buf), size=batch_size)
        if self.per_position_cap <= 0 or len(self.buf) >= self.capacity:
            picked = idx
        else:
            got = self._capped(idx, batch_size)
            if got is None:
                return None
            picked = np.asarray(got, np.int64)
        g = self.slot_game[picked]
        np.add.at(self.draws, g, 1)
        never = g[self.first[g] < 0]
        self.first[never] = self.step
        self.last[g] = self.step
        return [self.buf[i] for i in picked.tolist()]


def game_indices(recs: list, next_index: int) -> tuple[np.ndarray, list[tuple[int, int]]]:
    """Game index of each record of one shard file (whole games in order; a game id is unique within a file), counting
    on from `next_index`; and (game id, positions) per new game."""
    out = np.zeros(len(recs), np.int32)
    seen: dict[int, int] = {}
    games: list[tuple[int, int]] = []
    for i, r in enumerate(recs):
        gid = int(getattr(r, "game_id", -1) or 0)
        k = seen.get(gid)
        if k is None:
            k = seen[gid] = len(games)
            games.append((gid, 0))
        games[k] = (gid, games[k][1] + 1)
        out[i] = next_index + k
    return out, games


# ---------------------------------------------------------------------------------------------------------------------
# training
# ---------------------------------------------------------------------------------------------------------------------

def arm_seed(spec: dict, cfg: dict) -> int:
    s = spec.get("seed", cfg["run"]["seed"])
    if isinstance(s, bool) or not isinstance(s, int) or s < 0:
        raise SystemExit(f"[abtrain] seed must be a whole number >= 0 (got {s!r})")
    return int(s)


def train_arm(bundle: Path, name: str, spec: dict, out: Path, dev, max_steps: int | None = None,
              log_every: int = 200, snap_files: int = 0, dose_log: bool = False, feed=None, tee=None) -> dict:
    """`feed` / `tee` split one arm's loop over two processes (riftzero.abshare: several arms on the same batches,
    one window in memory instead of one per arm). With neither this is the whole arm, as before.
      tee   a list of connections: this process is the feeder. It keeps the window and makes every batch exactly as
            the arm alone would (same files, same pacing, same generator calls) and sends each batch to every
            connection in place of training on it. Nothing is trained or saved here but the dose log.
      feed  a connection: this process is one arm of a shared run. It builds no window and reads no training file;
            every batch comes from the connection and is trained on exactly as the arm alone would."""
    if feed is not None and tee is not None:
        raise SystemExit("[abtrain] feed and tee are the two ends of a shared run: one process cannot be both")
    cfg = json.loads((bundle / "config.json").read_text())
    cfg = deep_merge(cfg, {"train": spec.get("train") or {}, "model": spec.get("model") or {}})
    tc, mc = cfg["train"], cfg["model"]
    seed = arm_seed(spec, cfg)   # the training's seed; the scorer keeps the bundle's (the same sample for every arm)
    schema = load_schema(bundle)
    table, sdim = static_table(bundle, schema, spec.get("static"))
    start, sampling = spec.get("start", "resume"), spec.get("sampling", "stream")
    if start not in ("resume", "initFrom") or sampling not in ("stream", "live", "uniform"):
        raise SystemExit(f"[abtrain] start {start!r} / sampling {sampling!r} (use resume|initFrom, stream|live|uniform)")
    torch.manual_seed(seed)
    ck = torch.load(bundle / "init.pt", map_location="cpu", weights_only=False)
    if int(ck["schema_hash"]) != schema.schema_hash:
        raise SystemExit(f"[abtrain] init.pt schema {ck['schema_hash']} != bundle schema {schema.schema_hash}")
    model, missing = build_model(ck, {**spec, "model": mc}, schema, table, sdim, start)
    lo = LossOpts(tc)
    if lo.aux_on and not model_has_aux(model):
        raise SystemExit("[abtrain] train.auxWeight > 0 needs model.aux: 6")
    if lo.hid_on and not model_has_hid(model):
        raise SystemExit("[abtrain] train.hidWeight > 0 needs a model with the hidden-card head (model.hid: 2)")
    hid_cols = hid_cols_of(schema) if lo.hid_on else None   # batches carry the hidden-card targets, as in the live trainer
    keep_pos, keep_games = keep_fraction(spec, "keepPositions"), keep_fraction(spec, "keepGames")
    kept_share = keep_pos * keep_games
    vo_rows = spec.get("valueOnlyRows", 0) or 0
    if isinstance(vo_rows, bool) or not isinstance(vo_rows, int) or vo_rows < 0:
        raise SystemExit(f"[abtrain] valueOnlyRows must be a whole number >= 0 (got {vo_rows!r})")
    if vo_rows:
        if keep_games >= 1.0 or keep_pos < 1.0:
            raise SystemExit("[abtrain] valueOnlyRows needs keepGames < 1 and no keepPositions (the rows come from the games keepGames drops)")
        if not lo.pi_valid_rows:
            raise SystemExit("[abtrain] valueOnlyRows needs train.policyLossValidRows: true (value-only rows must not thin the policy loss)")
        kept_share = keep_games + (1.0 - keep_games) * min(1.0, vo_rows / float(spec.get("meanGamePositions", 32.3)))
    model.to(dev)
    amp = AMP.get(tc.get("ampDtype", "bf16")) if dev.type == "cuda" else None
    scaler = torch.amp.GradScaler("cuda", enabled=(amp is torch.float16))

    ema_decay = float(tc.get("emaDecay", 0.0) or 0.0)
    ema = None
    if ema_decay:
        resumed_avg = start == "resume" and "model_raw" in ck
        ema = WeightEMA(model, ema_decay, int((ck.get("ema") or {}).get("updates", 0)) if resumed_avg else 0)
        if resumed_avg:
            ema.model.load_state_dict(ck["model"], strict=False)
    opt, layout = build_optimizer(model, tc)
    sched = torch.optim.lr_scheduler.LambdaLR(opt, lr_lambda(tc))
    how = "fresh"
    if start == "resume" and ck.get("optimizer"):
        how = load_optimizer_state(opt, ck["optimizer"], model, ckpt_layout_names(ck, model), layout_names(model, layout))
        sched.load_state_dict(ck["scheduler"])
        apply_lr_config(opt, sched, tc, layout_mults(layout))
    print(f"[abtrain] {name}: start {start} (optimizer {how}{'; new: ' + ', '.join(sorted({k.split('.')[0] for k in missing})) if missing else ''}), "
          f"sampling {sampling}, reuse {float(tc['maxSampleReuse']):g}, lr {float(tc['lr']):g}, value weight {lo.value_weight:g}, "
          f"groups {'1' if layout is None else ', '.join(f'{k} x{m:g}' for k, m, _ in layout)}, on {dev}"
          + (f", hidden-card loss x{lo.hid_weight:g}" if lo.hid_on else "")
          + (f", keeping {keep_pos:g} of each game's positions" if keep_pos < 1 else "")
          + (f", keeping {keep_games:g} of the games" if keep_games < 1 else "")
          + (f", {vo_rows} value-only rows from each of the other games" if vo_rows else ""), flush=True)

    hide = hide_cols_of(cfg, schema)
    bs, reuse, clip = int(tc["batchSize"]), float(tc["maxSampleReuse"]), float(tc["gradClip"])
    bf_prob = float(tc.get("bfSwapProb", 0.0) or 0.0)
    bfswap = BfSwap(schema.raw)
    bf_rng = np.random.default_rng([seed, 0x42465357])
    vs_gen = torch.Generator().manual_seed(seed * 1_000_003 + 0x5653) if lo.value_sample_frac < 1.0 else None
    # the live window's capacity (stream: older positions drop out as in the run); uniform keeps every position
    wtc = tc if sampling == "stream" else {**tc, "replayPositions": 1 << 40}
    if sampling == "stream" and kept_share < 1.0:
        # a thinned arm: the window holds the same hours of play as the live one, not the same number of positions
        wtc = {**tc, "replayPositions": max(int(tc["batchSize"]), int(round(int(tc["replayPositions"]) * kept_share)))}
    if feed is not None and (sampling != "stream" or dose_log):
        raise SystemExit("[abtrain] an arm of a shared run uses stream sampling, and the feeder keeps the dose log")
    if dose_log:
        if sampling != "stream":
            raise SystemExit("[abtrain] --dose-log needs stream sampling")
        kw = {"per_position_cap": per_position_cap(wtc)} if per_position_cap(wtc) > 0 else {}
        window = DoseWindow(bundle / "shards" / ".none", int(wtc["replayPositions"]), schema.schema_hash, seed=seed, **kw)
    else:
        window = make_window(bundle / "shards" / ".none", wtc, schema.schema_hash, seed=seed)
    thinned = {"read": 0, "kept": 0}
    # the dose log's game table: one row per game of the pre-window and the training shards, in the order pushed
    dose = {k: [] for k in ("part", "file", "game_id", "positions", "push_pos", "push_step")} if dose_log else None
    dose_files: dict[str, list[str]] = {"pre": [], "train": []}
    pushed = {"n": 0}

    def load(f, part: str = "train") -> list:
        recs = read_records(f, schema.schema_hash)
        kept = thin_records(recs, Path(f).name, seed, keep_pos, keep_games, vo_rows)
        thinned["read"] += len(recs)
        thinned["kept"] += len(kept)
        if dose is not None:
            fi = len(dose_files[part])
            dose_files[part].append(Path(f).name)
            keys, games = game_indices(kept, len(dose["game_id"]))
            at = pushed["n"]
            for gid, n in games:
                dose["part"].append(0 if part == "pre" else 1); dose["file"].append(fi); dose["game_id"].append(gid)
                dose["positions"].append(n); dose["push_pos"].append(at); dose["push_step"].append(steps)
                at += n
            pushed["n"] += len(kept)
            window.grow(len(dose["game_id"]))
            window.pending = keys
        return kept
    steps = 0
    pre_recs: list = []
    for f in (bundle_files(bundle, "pre") if feed is None else ()):
        recs = load(f, "pre")
        if sampling == "live":
            pre_recs.extend(recs)
        else:
            window._push(recs)
    # live: the live window held replayPositions positions, of which only the `arrived` new ones are in the training
    # shards; a batch slot is a new position with probability arrived / replayPositions, else an older one (here: the
    # pre-window, which stands in for the rest of the live window)
    live_cap = max(1, int(tc["replayPositions"]))
    mix_rng = np.random.default_rng([seed, 0x4C495645])
    new_recs: list = []

    def draw(n: int):
        if sampling != "live":
            return window.sample(n)
        if not pre_recs:
            return [new_recs[i] for i in mix_rng.integers(0, len(new_recs), size=n)]
        is_new = mix_rng.random(n) < min(1.0, len(new_recs) / live_cap)
        out = [None] * n
        for k in range(n):
            src = new_recs if is_new[k] else pre_recs
            out[k] = src[int(mix_rng.integers(0, len(src)))]
        return out
    files = bundle_files(bundle, "train") if feed is None else []
    if not files and feed is None:
        raise SystemExit(f"[abtrain] no training shards in {bundle / 'shards' / 'train'}")
    guard = BadStepGuard(int(tc.get("maxBadSteps", 10)))
    steps = samples = arrived = 0
    t0 = time.time()
    acc = {"loss": 0.0, "pi": 0.0, "v": 0.0, "aux": 0.0, "n": 0}

    def step_once() -> bool:
        """One step; False when the window cannot give a batch now (perPositionCap: every record at its cap)."""
        nonlocal steps, samples
        if dose is not None:
            window.step = steps
        recs = draw(bs)
        if recs is None:
            return False
        nb = make_batch(recs, schema.max_entities, hide, hid_cols, flags=True) if lo.value_selfplay_only else \
            make_batch(recs, schema.max_entities, hide, hid_cols)
        if lo.aux_on:
            ensure_aux(nb, recs)
        if bf_prob > 0:
            bfswap.apply(nb, bf_rng.random(len(recs)) < bf_prob)
        if tee is not None:   # the feeder: the batch goes to every arm of the shared run; nothing is trained here
            for c in tee:
                c.send(("batch", nb, arrived))
            samples += bs
            steps += 1
            if steps % log_every == 0:
                print(f"[abtrain] {name}: batch {steps} sent, positions {arrived} window {len(window)} "
                      f"{steps / max(1e-6, time.time() - t0):.2f} batches/s", flush=True)
            return True
        return learn(nb)

    def learn(nb: dict) -> bool:
        """One training step on a finished batch (True always: the batch counts whether or not the step was taken)."""
        nonlocal steps, samples
        b = batch_to_torch(nb, dev)
        if lo.aux_on or lo.hid_on or lo.value_selfplay_only:
            batch_extras_to_torch(nb, b, dev)
        model.train()
        hid = None
        with torch.autocast(dev.type, dtype=amp, enabled=amp is not None):
            if lo.hid_on:
                value, logits, aux, hid = forward_train(model, b, lo.aux_on, True)
            else:
                value, logits, aux = forward_train(model, b, lo.aux_on)
        L = compute_losses(value, logits, aux, b, lo, vs_gen, hid=hid)
        opt.zero_grad(set_to_none=True)
        samples += bs   # a skipped batch still counts against the reuse budget (no infinite loop on bad data)
        if not bool(torch.isfinite(L["loss"])):
            if guard.bad():
                raise SystemExit(f"[abtrain] {name}: {guard.in_row} non-finite losses in a row")
            return True
        scaler.scale(L["loss"]).backward()
        scaler.unscale_(opt)
        gn = torch.nn.utils.clip_grad_norm_(model.parameters(), clip)
        if not torch.isfinite(gn) and not scaler.is_enabled():
            opt.zero_grad(set_to_none=True)
            if guard.bad():
                raise SystemExit(f"[abtrain] {name}: repeated non-finite gradients")
            return True
        scaler.step(opt); scaler.update(); sched.step(); guard.good()
        if ema is not None:
            ema.update(model)
        steps += 1
        acc["loss"] += L["loss"].item(); acc["pi"] += L["pi"].item(); acc["v"] += L["v"].item(); acc["n"] += 1
        if L["aux"] is not None:
            acc["aux"] += L["aux"].item()
        if steps % log_every == 0:
            n = max(1, acc["n"])
            print(f"[abtrain] {name}: step {steps} loss {acc['loss'] / n:.4f} (pi {acc['pi'] / n:.4f} v {acc['v'] / n:.4f}"
                  + (f" aux {acc['aux'] / n:.4f}" if lo.aux_on else "") + f") positions {arrived} window "
                  f"{len(window) if sampling != 'live' else len(pre_recs) + len(new_recs)} "
                  f"{steps / max(1e-6, time.time() - t0):.1f} steps/s", flush=True)
            acc.update(loss=0.0, pi=0.0, v=0.0, aux=0.0, n=0)
        return True

    def done() -> bool:
        return max_steps is not None and steps >= max_steps

    snaps: list[dict] = []

    def snapshot(n_files: int) -> None:
        """The published weights as they are now (a reading: nothing of the training state is touched)."""
        if tee is not None:
            for c in tee:
                c.send(("snap", n_files))
            return
        pub_now = ema.model if ema is not None else model
        (out / "ckpt").mkdir(parents=True, exist_ok=True)
        tag = f"{name}@f{n_files:05d}"
        tmp_s = out / "ckpt" / f".{tag}.pt.tmp"
        torch.save({"model": pub_now.state_dict(), "model_cfg": pub_now.cfg, "schema_hash": schema.schema_hash,
                    "step": int(ck.get("step", 0) or 0) + steps, "time": time.time(),
                    "ab": {"arm": name, "steps": steps, "samples": samples, "positions": arrived, "files": n_files,
                           "init_step": ck.get("step"), "snapshot": True}}, tmp_s)
        tmp_s.replace(out / "ckpt" / f"{tag}.pt")
        snaps.append({"files": n_files, "steps": steps, "positions": arrived, "sec": time.time() - t0})
        print(f"[abtrain] {name}: snapshot {tag}.pt at step {steps} ({arrived} positions, {(time.time() - t0) / 60:.1f} min)", flush=True)

    if feed is not None:
        while True:   # the feeder decides the pacing, the snapshots and the end
            msg = feed.recv()
            if msg[0] == "batch":
                arrived = int(msg[2])
                learn(msg[1])
            elif msg[0] == "snap":
                snapshot(int(msg[1]))
            elif msg[0] == "end":
                arrived = int(msg[1])
                break
            else:
                raise SystemExit(f"[abtrain] {name}: unknown message {msg[0]!r} from the feeder")
    elif sampling == "uniform":
        for f in files:
            recs = load(f)
            window._push(recs)
            arrived += len(recs)
        while samples + bs <= reuse * arrived and not done():
            if not step_once():
                break
    else:
        for fi, f in enumerate(files):
            recs = load(f)
            if sampling == "live":
                new_recs.extend(recs)
            else:
                window._push(recs)
            arrived += len(recs)
            while samples + bs <= reuse * arrived and not done():
                if not step_once():   # capped out: wait for the next shard, as the live Prefetcher waits
                    break
            if done():
                break
            if snap_files > 0 and (fi + 1) % snap_files == 0 and fi + 1 < len(files):
                snapshot(fi + 1)
    train_sec = time.time() - t0
    pub = ema.model if ema is not None else model
    out.mkdir(parents=True, exist_ok=True)
    (out / "ckpt").mkdir(exist_ok=True)
    if tee is not None:
        for c in tee:
            c.send(("end", arrived))
        print(f"[abtrain] {name}: {steps} batches on {arrived} positions ({samples / max(1, arrived):.2f} samples per position) "
              f"sent in {train_sec / 60:.1f} min", flush=True)
    ck_out = {"model": pub.state_dict(), "model_cfg": pub.cfg, "schema_hash": schema.schema_hash,
              "step": int(ck.get("step", 0) or 0) + steps, "time": time.time(),
              "ab": {"arm": name, "spec": spec, "steps": steps, "samples": samples, "positions": arrived,
                     "init_step": ck.get("step"), "start": start, "sampling": sampling}}
    if "card_table_sha256" in ck and sdim == schema.static_dim:
        ck_out["card_table_sha256"] = ck["card_table_sha256"]
    if tee is None:
        tmp = out / "ckpt" / f".{name}.pt.tmp"
        torch.save(ck_out, tmp)
        tmp.replace(out / "ckpt" / f"{name}.pt")
        print(f"[abtrain] {name}: {steps} steps on {arrived} positions ({samples / max(1, arrived):.2f} samples per position) "
              f"in {train_sec / 60:.1f} min", flush=True)
    if dose is not None:
        (out / "dose").mkdir(parents=True, exist_ok=True)
        tmp_d = out / "dose" / f".{name}.tmp.npz"
        np.savez_compressed(tmp_d, part=np.asarray(dose["part"], np.int8), file_index=np.asarray(dose["file"], np.int32),
                            game_id=np.asarray(dose["game_id"], np.int64), positions=np.asarray(dose["positions"], np.int32),
                            push_pos=np.asarray(dose["push_pos"], np.int64), push_step=np.asarray(dose["push_step"], np.int64),
                            draws=window.draws, first_step=window.first, last_step=window.last)
        tmp_d.replace(out / "dose" / f"{name}.npz")
        (out / "dose" / f"{name}.json").write_text(json.dumps({
            "arm": name, "steps": steps, "samples": samples, "batch": bs, "window_capacity": int(wtc["replayPositions"]),
            "pushed_positions": pushed["n"], "value_sample_frac": lo.value_sample_frac, "files": dose_files}, indent=0))
        print(f"[abtrain] {name}: dose log {out / 'dose' / (name + '.npz')} ({len(dose['game_id'])} games, "
              f"{int(window.draws.sum())} draws)", flush=True)
    if kept_share < 1.0:
        print(f"[abtrain] {name}: kept {thinned['kept']} of {thinned['read']} positions read "
              f"({thinned['kept'] / max(1, thinned['read']):.4f}; window {int(wtc['replayPositions'])})", flush=True)
    return {"model": pub, "schema": schema, "cfg": cfg, "steps": steps, "samples": samples, "positions": arrived,
            "train_sec": train_sec, "amp": amp, "bfswap": bfswap if bfswap.ok else None, "snapshots": snaps,
            "thinned": dict(thinned, keepPositions=keep_pos, keepGames=keep_games, valueOnlyRows=vo_rows) if kept_share < 1.0 else None}


def main(argv=None, feed=None) -> None:
    """`feed`: this process is one arm of a shared run (riftzero.abshare); see train_arm."""
    ap = argparse.ArgumentParser(prog="riftzero.abtrain")
    ap.add_argument("--bundle", required=True)
    ap.add_argument("--arms", default="config/ab-arms.yaml")
    ap.add_argument("--arm", required=True)
    ap.add_argument("--base", default=None, help="the best rule-A arm (default: <out>/best_a.txt)")
    ap.add_argument("--out", default=None, help="default <bundle>/ab")
    ap.add_argument("--cpu", action="store_true", help="allow training on the CPU (tests, dry runs)")
    ap.add_argument("--max-steps", type=int, default=None, help="stop after this many steps (tests)")
    ap.add_argument("--train-sample", type=int, default=20000, help="training positions scored for the memorising gap")
    ap.add_argument("--no-score", action="store_true")
    ap.add_argument("--log-every", type=int, default=200)
    ap.add_argument("--snap-files", type=int, default=0, help="save the published weights after every N training shard files")
    ap.add_argument("--dose-log", action="store_true", help="count the draws per game into <out>/dose/<arm>.npz")
    a = ap.parse_args(argv)
    bundle = Path(a.bundle).resolve()
    out = Path(a.out).resolve() if a.out else bundle / "ab"
    arms = load_arms(a.arms)
    best = a.base or ((out / "best_a.txt").read_text().strip() if (out / "best_a.txt").exists() else None)
    spec = resolve_arm(arms, a.arm, best)
    if torch.cuda.is_available():
        dev = torch.device("cuda:0")
        torch.backends.cuda.matmul.allow_tf32 = True
        torch.backends.cudnn.allow_tf32 = True
    elif a.cpu:
        dev = torch.device("cpu")
    else:
        raise SystemExit("[abtrain] CUDA is not available to torch (pass --cpu for a CPU dry run)")
    r = train_arm(bundle, a.arm, spec, out, dev, a.max_steps, a.log_every, a.snap_files, a.dose_log, feed=feed)
    info = {"arm": a.arm, "rule": spec.get("rule"), "reference_arm": spec.get("reference_arm"), "spec": spec,
            "steps": r["steps"], "samples": r["samples"], "positions": r["positions"], "train_sec": r["train_sec"],
            **({"snapshots": r["snapshots"]} if r.get("snapshots") else {}),
            **({"thinned": r["thinned"]} if r.get("thinned") else {})}
    if not a.no_score:
        t0 = time.time()
        k = int(spec.get("heldOutCards", 0) or 0)
        sets = None
        hoc = None
        if k:
            from .score import TestSet
            sets = {"test": TestSet(bundle_files(bundle, "test"), r["schema"].raw, r["schema"].schema_hash)}
            tbl, _ = static_table(bundle, r["schema"], spec.get("static"))
            hoc = held_out_cards(sets["test"], k, int(r["cfg"]["run"]["seed"]), tbl,
                                 list(r["schema"].raw["cards"].get("staticNames", [])))
            n_train = int(spec.get("trainSample", a.train_sample))
            if n_train:
                sets["train"] = TestSet(bundle_files(bundle, "train"), r["schema"].raw, r["schema"].schema_hash,
                                        max_positions=n_train, sample_seed=int(r["cfg"]["run"]["seed"]) + 7)
        scores, summ, _ = score_checkpoint_sets(r["model"], bundle, r["cfg"], r["schema"], dev, r["amp"],
                                                int(spec.get("trainSample", a.train_sample)), r["bfswap"], hoc, sets)
        info.update(summary=summ, score_sec=time.time() - t0, held_out_cards=hoc)
        save_scores(out, a.arm, scores, info)
        t = summ.get("test", {})
        print(f"[abtrain] {a.arm}: unseen value corr {t.get('v_corr', float('nan')):.4f} mse {t.get('v_mse', float('nan')):.4f} "
              f"policy CE {t.get('pi_ce', float('nan')):.4f} top-1 {t.get('top1', float('nan')):.4f}", flush=True)
    else:
        (out / "arms").mkdir(parents=True, exist_ok=True)
        (out / "arms" / f"{a.arm}.unscored.json").write_text(json.dumps(info, indent=1, default=float))


if __name__ == "__main__":
    main()
