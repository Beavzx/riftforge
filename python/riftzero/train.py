"""Trainer: learns from the self-play shards, publishes checkpoints the inference servers hot-reload.

    python -m riftzero.train --run runs/<name>

Loop: refresh the replay window from runs/<name>/shards → sample a minibatch → loss = policy cross-entropy against
the search policy + valueWeight × MSE(value, z) → AdamW step. A step is only taken while the number of samples trained
stays below train.maxSampleReuse × positions generated (so the trainer can't overfit a small buffer while self-play
catches up). Checkpoints every train.ckptEverySteps; resumes from ckpt/latest.pt; stops cleanly (final checkpoint) on
SIGINT/SIGTERM or when runs/<name>/STOP appears, and on errors (try/finally).
Safety: refuses to run without CUDA unless train.allowCpu; a non-finite loss or gradient skips the step, and
train.maxBadSteps (10) in a row stop the trainer without publishing a checkpoint; fp16 uses a GradScaler.
Options (off by default): train.emaDecay > 0 publishes a moving average of the weights (WeightEMA) instead of the raw
ones; train.freshCheck scores new positions before they are trained on (FreshScores, fresh_* in metrics.jsonl);
train.freshBias adds the value's mean signed error on self-play rows to that check (fresh_v_bias*).
epyc-3 options (docs/ai/epyc-3-spec.md §5.2-5.3; each off at its default, which reproduces the trainer above exactly):
train.valueLrMult / auxLrMult (own AdamW groups for the value / aux heads), valueSampleFrac (value loss on a seeded
random part of each batch), valueSelfPlayOnly (rows of games against a fixed opponent, shard v2 flag FLAG_FIXED_OPP,
are left out of the value loss and stay in the policy loss), auxWeight x auxWeights (aux targets of shard v2, masked
rows ignored; auxUseBackfilled),
bfSwapProb (battlefield-slot swap augmentation, BfSwap), perPositionCap (cold-start reuse cap in the replay window),
model.cardIdDropout (set on an epyc-3 model), hidWeight (hidden-card head: per-copy BCE against the opponent's true
hidden cards from shard trailer v2, a training target only, never an input or a search signal; hid_loss, held_hid).
initFrom of a surgered checkpoint runs surgery_guard before step 0.
"""
from __future__ import annotations

import argparse
import copy
import json
import math
import os
import signal
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as Fn

from .checkpoints import ckpt_dir, list_steps, promote_best
from .dataset import BadStepGuard, Prefetcher, ReplayWindow, hid_cols_of, make_batch
from .model import RiftNet, batch_to_torch, count_params, forward_batch, model_config
from .schema import load_schema
from .infer_server import is_oom

MAX_OOM_IN_ROW = 30   # ~13 min of back-off: a real leak, not a transient peak

AMP = {"bf16": torch.bfloat16, "fp16": torch.float16, "fp32": None}


def lr_lambda(tc: dict):
    warm, total, sched, floor = int(tc["warmupSteps"]), int(tc["totalSteps"]), tc["schedule"], float(tc["minLrFrac"])

    def f(step: int) -> float:
        if step < warm:
            return (step + 1) / max(1, warm)
        if sched == "constant":
            return 1.0
        t = min(1.0, (step - warm) / max(1, total - warm))
        return floor + (1 - floor) * 0.5 * (1 + math.cos(math.pi * t))
    return f


STAGES = ((0, 4), (4, 8), (8, 12), (12, 999))   # turn buckets for the held-out value, by game stage


def score_records_multi(models, recs, max_entities, dev, amp, hide_cols=None, turn_col=None) -> list | None:
    """Forward `recs` through each of `models` with no gradient (eval mode, restored afterwards; each batch is collated
    once) and return per model the per-position tensors (value, z, policy cross-entropy, turn or None), or None on a
    CUDA out-of-memory."""
    out = [([], [], [], []) for _ in models]
    was = [m.training for m in models]
    for m in models:
        m.eval()
    try:
        with torch.no_grad(), torch.autocast(dev.type, dtype=amp, enabled=amp is not None):
            for i in range(0, len(recs), 256):
                b = batch_to_torch(make_batch(recs[i:i + 256], max_entities, hide_cols), dev)
                for model, (V, Z, CE, T) in zip(models, out):
                    v, lg = forward_batch(model, b)
                    lp = Fn.log_softmax(lg.float(), dim=-1).masked_fill(~b["action_mask"], 0.0)
                    ce = (-(b["pi"] * lp).sum(-1)).masked_fill(b["pi"].sum(-1) <= 0, float("nan"))   # no target: not scored
                    CE.append(ce.cpu()); V.append(v.float().cpu()); Z.append(b["z"].cpu())
                    if turn_col is not None:
                        T.append((b["global"][:, turn_col].float() * 30).round().cpu())   # obs.ts: turn clipped at 30, /30
    except Exception as e:
        if not is_oom(e):
            raise
        return None
    finally:
        for m, w in zip(models, was):
            m.train(w)
    return [(torch.cat(V), torch.cat(Z), torch.cat(CE), (torch.cat(T) if T else None)) for V, Z, CE, T in out]


def score_records(model, recs, max_entities, dev, amp, hide_cols=None, turn_col=None):
    """score_records_multi for one model: (value, z, policy cross-entropy, turn or None), or None on out-of-memory."""
    s = score_records_multi([model], recs, max_entities, dev, amp, hide_cols, turn_col)
    return None if s is None else s[0]


def _corr(v, z) -> float:
    return float(torch.corrcoef(torch.stack([v, z]))[0, 1]) if len(v) > 2 and v.std() > 0 and z.std() > 0 else 0.0


def summarize_scores(V, Z, CE, T, prefix: str = "held_", stages: bool = True, sp=None) -> dict:
    """{prefix}v_mse / v_corr / pi_ce / n, and with `stages` the value corr and mse by game stage (STAGES).
    `sp` (train.freshBias; a bool tensor, True = a self-play row): also the value's mean signed error v - z on those
    rows, {prefix}v_bias overall and {prefix}v_bias_<stage> by game stage, and {prefix}sp_n. Both are from the side to
    act, so a positive number means the value reads the side to act as better off than the results say."""
    out = {f"{prefix}v_mse": float(((V - Z) ** 2).mean()), f"{prefix}v_corr": _corr(V, Z), f"{prefix}pi_ce": float(CE.float().nanmean()),
           f"{prefix}n": len(V)}
    if stages and T is not None:   # by game stage (review 2026-11-29: the overall number hides an early game with almost no signal)
        for lo, hi in STAGES:
            m = (T >= lo) & (T < hi)
            if int(m.sum()) >= 100:
                tag = f"t{lo}_{hi}" if hi < 999 else f"t{lo}p"
                out[f"{prefix}v_corr_{tag}"] = _corr(V[m], Z[m])
                out[f"{prefix}v_mse_{tag}"] = float(((V[m] - Z[m]) ** 2).mean())
    if sp is not None:
        sp = sp.bool()
        out[f"{prefix}sp_n"] = int(sp.sum())
        if int(sp.sum()) >= 100:
            out[f"{prefix}v_bias"] = float((V[sp] - Z[sp]).mean())
        if T is not None:
            for lo, hi in STAGES:
                m = sp & (T >= lo) & (T < hi)
                if int(m.sum()) >= 100:
                    out[f"{prefix}v_bias_" + (f"t{lo}_{hi}" if hi < 999 else f"t{lo}p")] = float((V[m] - Z[m]).mean())
    return out


def held_out_score(model, recs, max_entities, dev, amp, hide_cols=None, turn_col=None) -> dict | None:
    """Loss on held-out games (whole shard files that never entered the replay window): the honest value / policy
    loss. The training loss is measured on positions the net has already trained on, and can fall by memorising games."""
    if len(recs) < 512:
        return None
    s = score_records(model, recs, max_entities, dev, amp, hide_cols, turn_col)
    return None if s is None else summarize_scores(*s)


RAW_KEYS = ("v_mse", "v_corr", "pi_ce")   # with weight averaging on, the raw weights' numbers are logged too (held_raw_*)


class FreshScores:
    """Prequential check (train.freshCheck): new positions scored by the published net when they arrive, before it has
    trained on them. Unlike the frozen held-out set, the policy targets are current, so policy progress shows. Scores
    accumulate until `summary()` is asked for at a checkpoint with at least `min_n` positions; then they reset."""

    def __init__(self, min_n: int = 512):
        self.min_n = min_n
        self.parts: list = []      # (V, Z, CE, T) of the published net
        self.raw: list = []        # (V, CE) of the raw weights (weight averaging only)
        self.sp: list = []         # train.freshBias: per part, which rows are self-play rows (bool tensor)

    def add(self, pub, raw=None, sp=None) -> None:
        if pub is None:
            return
        self.parts.append(pub)
        if raw is not None:
            self.raw.append((raw[0], raw[2]))
        if sp is not None:
            self.sp.append(sp)

    def n(self) -> int:
        return sum(len(p[0]) for p in self.parts)

    def summary(self) -> dict | None:
        if self.n() < self.min_n:
            return None
        V, Z, CE = (torch.cat([p[i] for p in self.parts]) for i in range(3))
        T = torch.cat([p[3] for p in self.parts]) if all(p[3] is not None for p in self.parts) else None
        sp = torch.cat(self.sp) if self.sp and sum(len(x) for x in self.sp) == len(V) else None
        out = summarize_scores(V, Z, CE, T, prefix="fresh_") if sp is None else summarize_scores(V, Z, CE, T, prefix="fresh_", sp=sp)
        if self.raw and sum(len(r[0]) for r in self.raw) == len(V):
            RV, RCE = torch.cat([r[0] for r in self.raw]), torch.cat([r[1] for r in self.raw])
            out.update({"fresh_raw_v_mse": float(((RV - Z) ** 2).mean()), "fresh_raw_v_corr": _corr(RV, Z),
                        "fresh_raw_pi_ce": float(RCE.float().nanmean())})
        self.parts, self.raw, self.sp = [], [], []
        return out


def selfplay_rows(recs) -> "torch.Tensor":
    """Which records are self-play rows: the shard v2 trailer flag FLAG_FIXED_OPP is clear (a version-1 record has no
    flags and counts as self-play)."""
    return torch.tensor([(int(r.flags or 0) & FLAG_FIXED_OPP) == 0 for r in recs], dtype=torch.bool)


class WeightEMA:
    """Exponential moving average of the model weights (train.emaDecay > 0): updated after every optimiser step, and
    the copy that is published (checkpoint key "model"); the optimiser keeps training the raw weights ("model_raw").

    Until 1 / (1 - decay) updates have been made since the average was started, it is the plain mean of the weights
    since then (decay_k = min(decay, k / (k + 1))): a fresh run is not held back by its random initial weights, and
    switching it on mid-run starts from the current weights. Buffers are copied, not averaged (RiftNet's only buffer,
    the static card table, is constant)."""

    def __init__(self, model: torch.nn.Module, decay: float, updates: int = 0):
        self.decay, self.updates = float(decay), int(updates)
        self.model = copy.deepcopy(model)
        self.model.requires_grad_(False)

    @torch.no_grad()
    def update(self, model: torch.nn.Module) -> None:
        self.updates += 1
        d = min(self.decay, self.updates / (self.updates + 1))
        for e, p in zip(self.model.parameters(), model.parameters()):
            e.lerp_(p.detach(), 1.0 - d)      # e = d e + (1 - d) p
        for e, b in zip(self.model.buffers(), model.buffers()):
            e.copy_(b)


# ---------------------------------------------------------------------------------------------------------------------
# epyc-3 trainer options (docs/ai/epyc-3-spec.md §5.2-5.4). Every key at its default leaves the loss, the optimizer,
# the checkpoints and metrics.jsonl exactly as before (python/tests/test_train_epyc3.py).
# ---------------------------------------------------------------------------------------------------------------------

AUX_NAMES = ("fdiff", "pts2_me", "pts2_opp", "pts4_me", "pts4_opp", "turnsLeft")   # model aux head / shard v2 aux[6]
AUX_GROUPS = {"pts2": ("pts2_me", "pts2_opp"), "pts4": ("pts4_me", "pts4_opp")}
FLAG_AUX_VALID, FLAG_BACKFILLED, FLAG_FIXED_OPP = 1, 4, 8                            # shard v2 trailer flags (dataset.py)


class LossOpts:
    """The loss terms of a training step, from the `train` config section.

    loss = policy CE + valueWeight x value MSE [on a seeded random valueSampleFrac of the batch, divided by the full batch
    size] + auxWeight x sum_k auxWeights[k] x MSE_k (aux targets, rows whose aux-valid flag is set; `pts2` / `pts4`
    name both sides). The aux term is off unless auxWeight > 0.

    valueSelfPlayOnly (default off; review 2026-12-21, step R2): rows of games against a fixed opponent (the rules bot,
    SearchAI, `best`: trailer flag FLAG_FIXED_OPP) are left out of the value term. Those games are recorded from the
    net's seat only and the net wins most of them, so their outcomes teach the value "the side to act is winning".
    Their squared errors are multiplied by 0 and the sum is still divided by the full batch size, so every other row
    weighs exactly what it did; the policy term, the aux term and the hidden-card term are untouched. `loss_value` in
    metrics.jsonl is then that smaller sum (`value_rows` = the share of rows that counted)."""

    def __init__(self, tc: dict):
        self.value_weight = float(tc["valueWeight"])
        self.qmix = float(tc.get("valueTargetQ", 0.0))
        # policyLossValidRows: average the policy CE over the rows that have a policy target (pi sums > 0) instead of the
        # whole batch, so value-only rows (selfplay.opponents.bestValueTargets) don't dilute the policy gradient
        self.pi_valid_rows = bool(tc.get("policyLossValidRows", False))
        self.value_sample_frac = float(tc.get("valueSampleFrac", 1.0))
        if not 0.0 < self.value_sample_frac <= 1.0:
            raise SystemExit(f"[train] train.valueSampleFrac must be in (0, 1] (got {self.value_sample_frac})")
        vso = tc.get("valueSelfPlayOnly", False)
        if not isinstance(vso, bool):
            raise SystemExit(f"[train] train.valueSelfPlayOnly must be true or false (got {vso!r})")
        self.value_selfplay_only = vso
        self.aux_weight = float(tc.get("auxWeight", 0.0) or 0.0)
        if self.aux_weight < 0 or not math.isfinite(self.aux_weight):
            raise SystemExit(f"[train] train.auxWeight must be >= 0 (got {self.aux_weight})")
        w = np.zeros(len(AUX_NAMES), np.float32)
        for k, v in (tc.get("auxWeights") or {}).items():
            names = AUX_GROUPS.get(k, (k,))
            if any(n not in AUX_NAMES for n in names):
                raise SystemExit(f"[train] train.auxWeights: unknown target {k!r} (use {', '.join(AUX_NAMES)}, pts2, pts4)")
            if isinstance(v, bool) or not isinstance(v, (int, float)) or v < 0 or not math.isfinite(v):
                raise SystemExit(f"[train] train.auxWeights.{k} must be a number >= 0 (got {v!r})")
            for n in names:
                w[AUX_NAMES.index(n)] = float(v)
        if self.aux_weight > 0 and not w.any():
            raise SystemExit("[train] train.auxWeight > 0 needs train.auxWeights (e.g. {fdiff: 1, pts2: 0.5, pts4: 0.5})")
        self.aux_w = torch.from_numpy(w) if self.aux_weight > 0 else None
        self.aux_use_backfilled = bool(tc.get("auxUseBackfilled", True))
        # hidden-card head (Jonathon's ruling 2026-12-01: the opponent's true hidden cards are only the answer the head is
        # graded against, never an input; not used in search). 0 = off: the batches, the forward and the loss are as before
        self.hid_weight = float(tc.get("hidWeight", 0.0) or 0.0)
        if self.hid_weight < 0 or not math.isfinite(self.hid_weight):
            raise SystemExit(f"[train] train.hidWeight must be >= 0 (got {self.hid_weight})")

    @property
    def aux_on(self) -> bool:
        return self.aux_w is not None

    @property
    def hid_on(self) -> bool:
        return self.hid_weight > 0


def model_has_aux(model) -> bool:
    m = getattr(model, "_orig_mod", model)   # torch.compile wrapper
    return int((getattr(m, "cfg", {}) or {}).get("aux", 0) or 0) > 0 and getattr(m, "aux_head", None) is not None


def model_has_hid(model) -> bool:
    m = getattr(model, "_orig_mod", model)
    return int((getattr(m, "cfg", {}) or {}).get("hid", 0) or 0) > 0 and getattr(m, "hid_head", None) is not None


def forward_train(model, t: dict, need_aux: bool, need_hid: bool = False):
    """(value, logits, aux or None), plus hid (B, nE, 2) or None when need_hid. With the aux and hidden-card terms off
    this is exactly forward_batch (the model is not asked for its extra heads, so a model without them trains as before)."""
    if need_hid:
        out = forward_batch(model, t, return_aux=need_aux, return_hid=True)
        return (out[0], out[1], out[2] if need_aux else None, out[-1])
    if not need_aux:
        value, logits = forward_batch(model, t)
        return value, logits, None
    return forward_batch(model, t, return_aux=True)   # (value, logits, aux (B, 6) in AUX_NAMES order; WP3 model.py)


def hid_loss(hid: torch.Tensor, b: dict) -> tuple[torch.Tensor | None, float]:
    """Per-copy binary cross-entropy of the hidden-card head (outputs hid (B, nE, 2) logits) on the target rows of the
    batch (dataset.hid_targets: opponent unseen rows of records with a valid label): sigmoid(logit_k) = probability that
    one unseen copy of the row's card is in the opponent's hand (k 0) / facedown (k 1); target min(n_k, n') / n', weight
    n' (the row's unseen copies, capped at 3); normalised by the summed weight. Returns (loss or None when the batch has no
    target row, summed weight)."""
    rm = b["hid_rowmask"].bool() & b["hid_mask"].bool().unsqueeze(-1)
    n = torch.where(rm, b["hid_n"].float(), torch.zeros((), device=hid.device))
    wsum = float(n.sum())
    if wsum <= 0:
        return None, 0.0
    t = torch.minimum(b["hid"].float(), n.unsqueeze(-1)) / n.clamp(min=1.0).unsqueeze(-1)
    bce = Fn.binary_cross_entropy_with_logits(hid.float(), t, reduction="none")   # (B, nE, 2)
    loss = (bce * n.unsqueeze(-1)).sum() / (wsum * hid.shape[-1])
    return loss, wsum


def compute_losses(value, logits, aux, b: dict, lo: LossOpts, gen: torch.Generator | None = None, hid=None) -> dict:
    """The training loss of one batch (outside autocast, as the trainer always did). Returns loss, pi, v, logp and
    aux (None when the term is off or no row of the batch has aux labels: the term is then skipped)."""
    logp = Fn.log_softmax(logits.float(), dim=-1).masked_fill(~b["action_mask"], 0.0)
    ce = -(b["pi"] * logp).sum(-1)
    if lo.pi_valid_rows:
        has = (b["pi"].sum(-1) > 0).float()
        loss_pi = (ce * has).sum() / has.sum().clamp(min=1.0)
    else:
        loss_pi = ce.mean()
    # value target: the game outcome z, optionally blended with the root search value q (Lc0 q_ratio;
    # lower-variance than z alone). Held-out scoring always uses z: the real outcome is what we predict.
    zt = b["z"] if lo.qmix == 0 else (1 - lo.qmix) * b["z"] + lo.qmix * b["q"]
    vmask = None
    keep = None   # valueSelfPlayOnly: 1 for rows that count in the value term, 0 for fixed-opponent rows
    if lo.value_selfplay_only:
        if "flags" not in b:
            raise SystemExit("[train] train.valueSelfPlayOnly needs the trailer flags in the batch (make_batch(flags=True); "
                             "shard v2 records, selfplay.recordAux)")
        keep = ((b["flags"].long() & FLAG_FIXED_OPP) == 0).to(value.device, torch.float32)
    if lo.value_sample_frac >= 1.0 and keep is None:
        loss_v = Fn.mse_loss(value.float(), zt)
    else:   # value (and aux) loss on a random part of the batch, divided by the full batch size
        n = value.shape[0]
        w = keep
        if lo.value_sample_frac < 1.0:
            vmask = (torch.rand(n, generator=gen) < lo.value_sample_frac).to(value.device, torch.float32)
            w = vmask if keep is None else vmask * keep
        loss_v = (((value.float() - zt) ** 2) * w).sum() / n
    loss = loss_pi + lo.value_weight * loss_v
    out = {"loss": loss, "pi": loss_pi, "v": loss_v, "logp": logp, "aux": None, "hid": None}
    if keep is not None:
        out["v_rows"] = float(keep.mean())
    if lo.aux_on:
        if "aux" not in b or "aux_mask" not in b:
            raise SystemExit("[train] train.auxWeight > 0 but the batches carry no aux labels (needs shard v2 and the "
                             "epyc-3 dataset reader: selfplay.recordAux, or tools/backfill-aux.py)")
        if aux is None:
            raise SystemExit("[train] train.auxWeight > 0 but the model has no aux head (model.aux: 6)")
        am = b["aux_mask"].bool()
        if not lo.aux_use_backfilled and "flags" not in b:
            raise SystemExit("[train] train.auxUseBackfilled: false needs the trailer flags in the batch (offline harness only)")
        if not lo.aux_use_backfilled:
            am = am & ((b["flags"].long() & FLAG_BACKFILLED) == 0)
        n_valid = int(am.sum())
        if n_valid > 0:
            # masked rows contribute exactly 0 (their labels may be NaN)
            d = torch.where(am.unsqueeze(-1), aux.float() - torch.nan_to_num(b["aux"].float()), torch.zeros((), device=aux.device))
            se = d * d
            if vmask is not None:
                se = se * vmask.unsqueeze(-1)
            mse_k = se.sum(0) / n_valid
            loss_aux = (mse_k * lo.aux_w.to(mse_k.device)).sum()
            out["aux"] = loss_aux
            out["loss"] = loss + lo.aux_weight * loss_aux
    if lo.hid_on:
        if "hid" not in b or "hid_rowmask" not in b:
            raise SystemExit("[train] train.hidWeight > 0 but the batches carry no hidden-card targets (needs selfplay.recordHidden "
                             "shards and make_batch(hid_cols=...))")
        if hid is None:
            raise SystemExit("[train] train.hidWeight > 0 but the model has no hidden-card head (model.hid: 2)")
        loss_hid, _w = hid_loss(hid, b)
        if loss_hid is not None:
            out["hid"] = loss_hid
            out["loss"] = out["loss"] + lo.hid_weight * loss_hid
    return out


def batch_extras_to_torch(nb: dict, t: dict, device) -> dict:
    """The epyc-3 batch fields batch_to_torch does not move (aux labels, their mask, the trailer flags and the
    hidden-card targets)."""
    for k in ("aux", "aux_mask", "flags", "hid", "hid_n", "hid_rowmask", "hid_mask"):
        if k in nb and k not in t:
            t[k] = torch.from_numpy(np.ascontiguousarray(nb[k])).to(device, non_blocking=True)
    return t


# --- optimizer parameter groups (train.valueLrMult / train.auxLrMult) ---

def opt_layout(model, tc: dict) -> list | None:
    """[(group, lr multiplier, parameter names)] or None for today's single group (every multiplier 1, so a run's
    checkpoints resume unchanged). The value head and the aux head get their own groups when their multiplier != 1."""
    vm, am = float(tc.get("valueLrMult", 1.0)), float(tc.get("auxLrMult", 1.0))
    for k, v in (("valueLrMult", vm), ("auxLrMult", am)):
        if not v > 0 or not math.isfinite(v):
            raise SystemExit(f"[train] train.{k} must be > 0 (got {v})")
    if vm == 1.0 and am == 1.0:
        return None
    mult = {"base": 1.0, "value": vm, "aux": am}
    groups: dict[str, list[str]] = {"base": [], "value": [], "aux": []}
    for n, _ in model.named_parameters():
        k = "value" if n.startswith("value_head.") else "aux" if n.startswith("aux_head.") else "base"
        groups["base" if mult[k] == 1.0 else k].append(n)
    return [(k, mult[k], groups[k]) for k in ("base", "value", "aux") if groups[k]]


def layout_names(model, layout: list | None) -> list[list[str]]:
    return [[n for n, _ in model.named_parameters()]] if layout is None else [list(names) for _, _, names in layout]


def layout_mults(layout: list | None) -> list[float]:
    return [1.0] if layout is None else [float(m) for _, m, _ in layout]


def build_optimizer(model, tc: dict):
    """AdamW exactly as before when every multiplier is 1; else one group per multiplier. Returns (opt, layout)."""
    lr, wd = float(tc["lr"]), float(tc["weightDecay"])
    layout = opt_layout(model, tc)
    if layout is None:
        return torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=wd, betas=(0.9, 0.99)), None
    P = dict(model.named_parameters())
    groups = [{"params": [P[n] for n in names], "lr": lr * m} for _, m, names in layout]
    return torch.optim.AdamW(groups, lr=lr, weight_decay=wd, betas=(0.9, 0.99)), layout


def ckpt_layout_names(ck: dict, model) -> list[list[str]]:
    """Parameter names per optimizer group of a checkpoint: stored when it had several groups, else the single group
    in the order of its state dict (RiftNet has no persistent buffers, so that is its parameter order)."""
    if ck.get("opt_layout"):
        return [list(g[2]) for g in ck["opt_layout"]]
    bufs = {n for n, _ in model.named_buffers()}
    return [[k for k in (ck.get("model_raw") or ck["model"]).keys() if k not in bufs]]


def load_optimizer_state(opt, sd: dict, model, old_names: list[list[str]], new_names: list[list[str]]) -> str:
    """Load an optimizer state dict, remapping the per-parameter Adam state by name when the group layout changed (a
    multiplier switched on or off at a restart, or a model with new heads). Parameters without a matching state start
    fresh. Returns "same", "remapped" or "fresh" (the stored state did not match its own layout: nothing loaded)."""
    if old_names == new_names:
        opt.load_state_dict(sd)
        return "same"
    n_old = sum(len(g["params"]) for g in sd["param_groups"])
    if n_old != sum(len(g) for g in old_names):
        return "fresh"
    old_idx = {n: i for i, n in enumerate(n for g in old_names for n in g)}
    params = dict(model.named_parameters())
    cur = opt.state_dict()
    state, j = {}, 0
    for g in new_names:
        for n in g:
            st = sd["state"].get(old_idx.get(n, -1))
            if st is not None and tuple(st["exp_avg"].shape) == tuple(params[n].shape):
                state[j] = st
            j += 1
    cur["state"] = state
    opt.load_state_dict(cur)
    return "remapped"


def apply_lr_config(opt, sched, tc: dict, mults: list[float]) -> tuple:
    """The config's lr / weight decay win over a resumed optimizer's (per group: lr x its multiplier). Returns the old
    (base lr, weight decay) of the first group, for the log line."""
    lr0, wd0 = float(tc["lr"]), float(tc["weightDecay"])
    old = (sched.base_lrs[0], opt.param_groups[0]["weight_decay"])
    sched.base_lrs = [lr0 * m for m in mults]
    f = lr_lambda(tc)(sched.last_epoch)
    for g, m in zip(opt.param_groups, mults):
        g["initial_lr"], g["weight_decay"] = lr0 * m, wd0
        g["lr"] = lr0 * m * f
    if len(getattr(sched, "_last_lr", [])) != len(opt.param_groups):
        sched._last_lr = [g["lr"] for g in opt.param_groups]
    return old


# --- model options (WP3's model; set from the run config, which wins over a checkpoint's model_cfg) ---

def apply_model_opts(model, mc: dict) -> None:
    """model.cardIdDropout: training-mode identity dropout inside RiftNet.forward (WP3). A model attribute, not a
    model_cfg key, so a restart can turn it on for a resumed run; checkpoints are unchanged by it."""
    r = float(mc.get("cardIdDropout", 0.0) or 0.0)
    if not 0.0 <= r <= 1.0:
        raise SystemExit(f"[train] model.cardIdDropout must be in [0, 1] (got {r})")
    if hasattr(model, "card_id_dropout"):
        model.card_id_dropout = r
    elif r > 0:
        raise SystemExit("[train] model.cardIdDropout > 0 needs the epyc-3 model (RiftNet.card_id_dropout)")


# --- battlefield-slot swap (train.bfSwapProb) ---

class BfSwap:
    """Relabel the two battlefield slots of a sample (spec §5.3, design B §2.7 / §3.3). In 1v1 slot 0 is seat 0's
    battlefield and slot 1 seat 1's, so which slot is "mine" depends only on the seat; the slots are interchangeable.
    A physical swap of the two battlefields in the game state changes the encoding (src/ai/encode/obs.ts, actions.ts):
      - slot-indexed columns: global bf{i}:* and showdown:bf{i}, entity loc:bf{i}, action dest:bf{i};
      - the battlefield-card rows are added first, in slot order, so they trade places. The net is equivariant to the
        order of entity rows except through the `order` column (pointers name rows, not positions), so swapping the two
        rows' `order` values gives the same input as moving the rows;
      - the slot index as a number: choose:value of options that are a battlefield (chooseBattlefield / chooseShowdown
        answers, ids "0" / "1") and of move options whose value is their destination slot.
    Not relabelled (left as recorded): choose:pos (an option's position in its list), the order of the option rows.
    Targets (pi, z, q) and masks are never touched. The swap is a transposition of the first two existing slots, so it
    is its own inverse; a sample with fewer than two battlefields is left unchanged.
    Column lists come from schema.json names; a `bfSlotColumns` entry in the schema ({global, entity, action}: one
    list of column names or indices per slot, aligned) replaces the name-derived lists when present."""

    def __init__(self, raw: dict):
        gn, en, an = raw["global"]["names"], raw["entity"]["names"], raw["action"]["names"]
        nslot = int(raw.get("maxBattlefields", 4))
        gi, ei, ai = ({n: i for i, n in enumerate(x)} for x in (gn, en, an))

        def aligned(idx: dict, names_of_slot) -> list[list[int]]:
            # one column list per slot; a feature is kept only if every slot has it
            out = [[] for _ in range(nslot)]
            for names in names_of_slot:
                cols = [idx.get(n) for n in names]
                if all(c is not None for c in cols):
                    for i, c in enumerate(cols):
                        out[i].append(c)
            return out
        g_feats = [[f"bf{i}:" + n[len("bf0:"):] for i in range(nslot)] for n in gn if n.startswith("bf0:")]
        g_feats.append([f"showdown:bf{i}" for i in range(nslot)])
        g_cols = aligned(gi, g_feats)
        e_cols = aligned(ei, [[f"loc:bf{i}" for i in range(nslot)]])
        a_cols = aligned(ai, [[f"dest:bf{i}" for i in range(nslot)]])
        given = raw.get("bfSlotColumns")
        if given:
            def cols(kind, idx, dflt):
                return [[c if isinstance(c, int) else idx[c] for c in slot] for slot in given[kind]] if kind in given else dflt
            g_cols, e_cols, a_cols = cols("global", gi, g_cols), cols("entity", ei, e_cols), cols("action", ai, a_cols)
            nslot = len(g_cols)
        self.nslot = nslot
        self.exists = [gi.get(f"bf{i}:exists") for i in range(nslot)]
        self.bf_card, self.order = ei.get("bf:card"), ei.get("order")
        self.has_value, self.value = ai.get("choose:hasValue"), ai.get("choose:value")
        self.dk_bf = [ai[k] for k in ("dk:chooseBattlefield", "dk:chooseShowdown") if k in ai]
        self.ok = nslot >= 2 and all(x is not None for x in self.exists) and self.bf_card is not None \
            and self.order is not None and len(g_cols[0]) > 0 and len({len(c) for c in g_cols}) == 1
        self.g_cols = [np.asarray(c, np.int64) for c in g_cols]
        self.e_cols = [np.asarray(c, np.int64) for c in e_cols]
        self.a_cols = [np.asarray(c, np.int64) for c in a_cols]

    def _plan(self, b: dict, s: int):
        g = b["global"][s]
        ex = [i for i in range(self.nslot) if g[self.exists[i]] > 0.5]
        if len(ex) < 2:
            return None
        rows = np.nonzero((b["entities"][s, :, self.bf_card] > 0.5) & b["entity_mask"][s])[0]
        if len(rows) != len(ex):   # battlefield rows not as obs.ts writes them: leave the sample alone
            return None
        return ex[0], ex[1], rows[0], rows[1]

    def swappable(self, b: dict) -> np.ndarray:
        if not self.ok:
            return np.zeros(b["global"].shape[0], bool)
        return np.array([self._plan(b, s) is not None for s in range(b["global"].shape[0])], bool)

    def apply(self, b: dict, sel: np.ndarray) -> int:
        """Swap the samples where `sel` is True, in place on a numpy batch (dataset.make_batch). Returns how many."""
        if not self.ok:
            return 0
        G, E, A = b["global"], b["entities"], b["actions"]
        n = 0
        for s in np.nonzero(sel)[0]:
            p = self._plan(b, s)
            if p is None:
                continue
            i, j, ri, rj = p
            if self.has_value is not None and self.value is not None:   # numbers naming a slot, decided before columns move
                hv = (A[s, :, self.has_value] > 0.5) & b["action_mask"][s]
                val = A[s, :, self.value]
                vi, vj = np.float32(min(i, 10) / 10), np.float32(min(j, 10) / 10)
                is_bf = np.zeros_like(hv)
                for c in self.dk_bf:
                    is_bf |= A[s, :, c] > 0.5
                di = (A[s][:, self.a_cols[i]] > 0.5).any(-1) if len(self.a_cols[i]) else np.zeros_like(hv)
                dj = (A[s][:, self.a_cols[j]] > 0.5).any(-1) if len(self.a_cols[j]) else np.zeros_like(hv)
                to_j = hv & (val == vi) & (is_bf | di)
                to_i = hv & (val == vj) & (is_bf | dj)
                A[s, to_j, self.value] = vj
                A[s, to_i, self.value] = vi
            gi, gj = self.g_cols[i], self.g_cols[j]
            G[s, gi], G[s, gj] = G[s, gj].copy(), G[s, gi].copy()
            if len(self.e_cols[i]):
                ci, cj = self.e_cols[i], self.e_cols[j]
                E[s][:, ci], E[s][:, cj] = E[s][:, cj].copy(), E[s][:, ci].copy()
            o = self.order
            E[s, ri, o], E[s, rj, o] = E[s, rj, o], E[s, ri, o]
            if len(self.a_cols[i]):
                ci, cj = self.a_cols[i], self.a_cols[j]
                A[s][:, ci], A[s][:, cj] = A[s][:, cj].copy(), A[s][:, ci].copy()
            n += 1
        return n


def swapped_copy(b: dict, bfswap: BfSwap) -> tuple[dict, np.ndarray]:
    """A copy of a numpy batch with every swappable sample swapped, and the mask of those samples."""
    c = {k: (v.copy() if isinstance(v, np.ndarray) else v) for k, v in b.items()}
    sel = bfswap.swappable(c)
    bfswap.apply(c, sel)
    return c, sel


def aux_r2(pred: np.ndarray, true: np.ndarray, mask: np.ndarray, prefix: str = "aux_r2_", min_n: int = 100) -> dict:
    """R^2 of each aux output against its label over rows with valid labels."""
    out = {}
    if int(mask.sum()) < min_n:
        return out
    p, t = pred[mask].astype(np.float64), true[mask].astype(np.float64)
    for k, n in enumerate(AUX_NAMES):
        sst = ((t[:, k] - t[:, k].mean()) ** 2).sum()
        out[prefix + n] = float(1 - ((p[:, k] - t[:, k]) ** 2).sum() / sst) if sst > 0 else 0.0
    return out


def held_extras(model, recs, max_entities, dev, amp, hide_cols, bfswap: BfSwap | None, aux: bool) -> dict:
    """Checkpoint-time readings of the epyc-3 options on the held-out set: held_bfswap_absdiff (mean |v - v_swapped|
    over two-battlefield positions) and held_aux_r2_<target>. Empty when nothing applies."""
    from .dataset import make_batch
    if len(recs) < 512 or (bfswap is None and not aux):
        return {}
    diffs, P, T, M = [], [], [], []
    was = model.training
    model.eval()
    try:
        with torch.no_grad(), torch.autocast(dev.type, dtype=amp, enabled=amp is not None):
            for i in range(0, len(recs), 256):
                nb = make_batch(recs[i:i + 256], max_entities, hide_cols)
                t = batch_extras_to_torch(nb, batch_to_torch(nb, dev), dev)
                v, _lg, a = forward_train(model, t, aux)
                if bfswap is not None:
                    c, sel = swapped_copy(nb, bfswap)
                    if sel.any():
                        v2, _ = forward_batch(model, batch_to_torch(c, dev))
                        diffs.append((v.float() - v2.float()).abs().cpu().numpy()[sel])
                if aux and a is not None and "aux" in nb:
                    P.append(a.float().cpu().numpy()); T.append(nb["aux"]); M.append(nb["aux_mask"].astype(bool))
    except Exception as e:
        if not is_oom(e):
            raise
        return {}
    finally:
        model.train(was)
    out = {}
    if diffs:
        out["held_bfswap_absdiff"] = float(np.concatenate(diffs).mean())
    if P:
        out.update(aux_r2(np.concatenate(P), np.concatenate(T), np.concatenate(M), prefix="held_aux_r2_"))
    return out


def held_hid(model, recs, max_entities, dev, amp, hide_cols, hid_cols, min_n: int = 100) -> dict:
    """Checkpoint-time readout of the hidden-card head on the held-out set (train.hidWeight > 0): held_hid_bce (the
    training loss), and per position with a label the predicted vs true number of the opponent's hidden hand cards that
    the unseen rows cover (sum over rows of sigmoid(logit_hand) x n' vs min(nHand, n')): held_hid_hand_pred,
    held_hid_hand_true, held_hid_hand_mae. Empty when fewer than `min_n` positions have a label."""
    if len(recs) < min_n:
        return {}
    L, W, P, T = [], [], [], []
    was = model.training
    model.eval()
    try:
        with torch.no_grad(), torch.autocast(dev.type, dtype=amp, enabled=amp is not None):
            for i in range(0, len(recs), 256):
                nb = make_batch(recs[i:i + 256], max_entities, hide_cols, hid_cols)
                if not nb["hid_mask"].any():
                    continue
                t = batch_extras_to_torch(nb, batch_to_torch(nb, dev), dev)
                _v, _lg, _a, h = forward_train(model, t, False, True)
                loss, w = hid_loss(h, t)
                if loss is not None:
                    L.append(float(loss) * w); W.append(w)
                rm = nb["hid_rowmask"] & nb["hid_mask"][:, None]
                n = np.where(rm, nb["hid_n"], 0.0)
                p = torch.sigmoid(h[..., 0].float()).cpu().numpy()
                sel = nb["hid_mask"]
                P.append((p * n).sum(1)[sel]); T.append(np.minimum(nb["hid"][..., 0], n).sum(1)[sel])
    except Exception as e:
        if not is_oom(e):
            raise
        return {}
    finally:
        model.train(was)
    if not W or sum(len(x) for x in P) < min_n:
        return {}
    pred, true = np.concatenate(P), np.concatenate(T)
    return {"held_hid_bce": sum(L) / sum(W), "held_hid_hand_pred": float(pred.mean()), "held_hid_hand_true": float(true.mean()),
            "held_hid_hand_mae": float(np.abs(pred - true).mean()), "held_hid_n": int(len(pred))}


# --- run-time surgery guard (spec §3.3) ---

def surgery_guard(ck: dict, model) -> str:
    """At an initFrom of a surgered checkpoint (key "surgery", python -m riftzero.surgery): riftzero.surgery.guard checks
    that every side-projection weight (`*_x`) is zero and that the stored fixture check reproduces exactly on CPU fp32.
    Raises SystemExit otherwise, so checkpoint 0 is never written from a tampered or mis-built file. Returns a log line
    ("" without a surgery key). `model` must hold the checkpoint's weights and the run's static card table."""
    if not ck.get("surgery"):
        return ""
    try:
        from .surgery import guard
    except ImportError as e:
        raise SystemExit("[train] initFrom: the checkpoint is surgered but this checkout has no riftzero.surgery (WP3)") from e
    try:
        guard(model, ck)
    except Exception as e:   # SurgeryError, or a model without the side layers the record implies
        raise SystemExit(f"[train] initFrom: surgered checkpoint refused, checkpoint 0 not written: {e}") from e
    sg = ck["surgery"]
    return (f"[train] surgery guard passed: side layers zero, fixture check exact (from {sg.get('from', '?')}, "
            f"step {sg.get('from_step', '?')})")


def table_sha256(schema) -> str | None:
    """The run's static card table hash (WP3 schema.Schema.table_sha256, spec §4.5), when this checkout has it."""
    return getattr(schema, "table_sha256", None)


def warn_table(ck: dict, schema, what: str) -> None:
    """Warn (never refuse) when a checkpoint was trained against other static card values than the run's table."""
    have, want = ck.get("card_table_sha256"), table_sha256(schema)
    if have and want and have != want:
        print(f"[train] WARNING: {what} was trained with another static card table (sha256 {have[:12]}...) than this "
              f"run's ({want[:12]}...): static card features changed without a schema change", flush=True)


def per_position_cap(tc: dict) -> int:
    cap = tc.get("perPositionCap", 0) or 0
    if isinstance(cap, bool) or not isinstance(cap, (int, float)) or cap < 0 or int(cap) != cap:
        raise SystemExit(f"[train] train.perPositionCap must be a whole number >= 0 (got {cap!r}); 0 = off")
    return int(cap)


def make_window(shard_dir, tc: dict, schema_hash, **kw) -> ReplayWindow:
    """The replay window, with train.perPositionCap (> 0: while the window is below capacity a record already sampled
    that many times is skipped and resampled; dataset.ReplayWindow(per_position_cap=...), spec §5.2) passed only when
    on, so the default constructs exactly today's window."""
    cap = per_position_cap(tc)
    if cap > 0:
        kw["per_position_cap"] = cap
    try:
        return ReplayWindow(shard_dir, int(tc["replayPositions"]), schema_hash, **kw)
    except TypeError as e:
        if cap > 0 and "per_position_cap" in str(e):
            raise SystemExit("[train] train.perPositionCap needs the epyc-3 replay window (dataset.ReplayWindow "
                             "per_position_cap); this checkout's dataset.py does not have it") from e
        raise


def held_ledger(state: dict) -> set[str] | None:
    """The hold-out ledger of a checkpoint's state (`held_shards`: the shard files dataset.ReplayWindow held out when
    they were new and has kept out of the window ever since), or None when the state has none or it cannot be trusted.
    save_checkpoint stamps the ledger with the sample count it was saved at (`held_shards_at`). A trainer from before
    the ledger existed carries both keys along unchanged while it trains on, and that trainer pushes held-out files
    back into its window at every start: after such a spell the stamp no longer matches `samples`, and the list is
    dropped (those files may have been trained on). tools/make-ab-bundle.sh applies the same rule."""
    if "held_shards" not in state:
        return None
    if state.get("held_shards_at") != state.get("samples"):
        return None
    return set(state["held_shards"])


def save_checkpoint(run_dir: Path, model, opt, sched, state: dict, keep: int, ema: WeightEMA | None = None,
                    extra: dict | None = None) -> None:
    """Checkpoint keys: "model" = the weights to serve (what infer_server, export, initFrom and build_from_checkpoint
    load); with weight averaging on that is the average, "model_raw" holds the trained weights the optimizer state
    belongs to and "ema" = {"decay", "updates"}. Without it the file is as before (no "model_raw" / "ema").
    A state with a hold-out ledger (`held_shards`) is stamped with its sample count (`held_shards_at`, see
    held_ledger)."""
    d = ckpt_dir(run_dir)
    step = state["step"]
    if "held_shards" in state:
        state["held_shards_at"] = state["samples"]
    ck = {"model": (ema.model if ema is not None else model).state_dict(), "model_cfg": model.cfg,
          "schema_hash": model.cfg["schema_hash"], "step": step,
          "optimizer": opt.state_dict(), "scheduler": sched.state_dict(), "state": state, "time": time.time()}
    if ema is not None:
        ck["model_raw"] = model.state_dict()
        ck["ema"] = {"decay": ema.decay, "updates": ema.updates}
    if extra:   # e.g. "opt_layout" when the optimizer has several groups (absent with every multiplier at 1)
        ck.update(extra)
    tmp = d / f"step_{step}.pt.tmp"
    torch.save(ck, tmp)
    os.replace(tmp, d / f"step_{step}.pt")
    tmp2 = d / "latest.pt.tmp"
    torch.save(ck, tmp2)
    os.replace(tmp2, d / "latest.pt")
    (d / "step.txt").write_text(str(step))
    (d / "seen_shards.json").write_text(json.dumps(sorted(state.get("seen_shards", []))))
    for s in list_steps(run_dir)[:-keep] if keep > 0 else []:
        try:
            (d / f"step_{s}.pt").unlink()
        except OSError:
            pass


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", required=True)
    ap.add_argument("--max-steps", type=int, default=None, help="stop after this many steps (smoke tests)")
    args = ap.parse_args(argv)
    run_dir = Path(args.run).resolve()
    cfg = json.loads((run_dir / "config.json").read_text())
    tc, mc = cfg["train"], cfg["model"]
    schema = load_schema(run_dir)
    dev = torch.device(f"cuda:{tc['gpu']}" if torch.cuda.is_available() else "cpu")
    if dev.type == "cpu":
        if not tc.get("allowCpu", False):
            raise SystemExit("[train] CUDA is not available to PyTorch. Check `nvidia-smi` (inside WSL) and that torch is a CUDA 12.8+ "
                             "build: .venv/bin/python -c 'import torch; print(torch.__version__, torch.version.cuda, torch.cuda.is_available())'. "
                             "Re-run scripts/setup.sh to repair it. To deliberately train on CPU set train.allowCpu: true.")
        print("[train] WARNING: training on CPU (train.allowCpu is set)", flush=True)
    else:
        torch.backends.cuda.matmul.allow_tf32 = True
        torch.backends.cudnn.allow_tf32 = True
    amp = AMP.get(tc.get("ampDtype", "bf16")) if dev.type == "cuda" else None
    # fp16 autocast needs loss scaling (small gradients underflow otherwise); bf16/fp32 don't
    scaler = torch.amp.GradScaler("cuda", enabled=(amp is torch.float16))
    torch.manual_seed(int(cfg["run"]["seed"]))

    d = ckpt_dir(run_dir)
    latest = d / "latest.pt"
    init_from = tc.get("initFrom")
    state = {"step": 0, "samples": 0, "positions_seen": 0, "seen_shards": []}
    ema_decay = float(tc.get("emaDecay", 0.0) or 0.0)
    if not 0.0 <= ema_decay < 1.0:
        raise SystemExit(f"[train] train.emaDecay must be in [0, 1) (got {ema_decay}); 0 = off")
    ema_sd, ema_updates = None, 0   # the average stored in the checkpoint being resumed, if any
    if latest.exists():
        ck = torch.load(latest, map_location="cpu", weights_only=False)
        if int(ck["schema_hash"]) != schema.schema_hash:
            raise SystemExit(f"[train] checkpoint schema {ck['schema_hash']} != run schema {schema.schema_hash}: the encoder changed. "
                             f"Start a new run (run.name) — or initFrom an old run only after re-checking compatibility.")
        model = RiftNet(ck["model_cfg"], schema.card_static)
        warn_table(ck, schema, "ckpt/latest.pt")
        if "model_raw" in ck:   # written with weight averaging on: "model" is the average, "model_raw" what was trained
            model.load_state_dict(ck["model_raw"])
            ema_sd, ema_updates = ck["model"], int((ck.get("ema") or {}).get("updates", 0))
            if not ema_decay:
                print("[train] the checkpoint has averaged weights but train.emaDecay is 0: training continues from the raw "
                      "weights, and those are published from now on", flush=True)
        else:
            model.load_state_dict(ck["model"])
        state.update(ck.get("state", {}))
        print(f"[train] resumed from step {state['step']}", flush=True)
    else:
        if init_from:
            ck = torch.load(init_from, map_location="cpu", weights_only=False)
            if int(ck["schema_hash"]) != schema.schema_hash:
                raise SystemExit(f"[train] initFrom {init_from}: schema {ck['schema_hash']} != run schema {schema.schema_hash}")
            model = RiftNet(ck["model_cfg"], schema.card_static)
            model.load_state_dict(ck["model"])   # the served weights (the average, if that run had weight averaging on)
            warn_table(ck, schema, f"initFrom {init_from}")
            msg = surgery_guard(ck, model)       # a surgered epyc-2 net (spec §3.3): refuse before checkpoint 0 exists
            if msg:
                print(msg, flush=True)
            print(f"[train] initialised from {init_from} (step {ck.get('step')}); optimizer reset", flush=True)
        else:
            model = RiftNet(model_config(schema, mc.get("size", "small"), **{k: mc.get(k) for k in ("d_model", "layers", "heads", "ff")},
                                         **({"aux": int(mc["aux"])} if mc.get("aux") else {}),
                                         **({"hid": int(mc["hid"])} if mc.get("hid") else {})), schema.card_static)
        ck = None
    apply_model_opts(model, mc)
    lo = LossOpts(tc)
    if lo.aux_on and not model_has_aux(model):
        raise SystemExit("[train] train.auxWeight > 0 but the model has no aux head (model.aux: 6, epyc-3 model)")
    if lo.hid_on and not model_has_hid(model):
        raise SystemExit("[train] train.hidWeight > 0 but the model has no hidden-card head (model.hid: 2, epyc-3 model)")
    model.to(dev)
    ema = None
    if ema_decay:   # weight averaging: the average is what gets published; the optimizer trains the raw weights
        ema = WeightEMA(model, ema_decay, ema_updates if ema_sd is not None else 0)
        if ema_sd is not None:
            ema.model.load_state_dict(ema_sd)
        print(f"[train] weight averaging on: decay {ema_decay:g}, "
              + (f"continuing the stored average ({ema.updates} updates)" if ema_sd is not None else "average starts from the current weights"),
              flush=True)
    print(f"[train] model {model.cfg['size']} d={model.cfg['d_model']} L={model.cfg['layers']} params={count_params(model)/1e6:.2f}M on {dev}", flush=True)
    # one AdamW group as before; value / aux heads get their own groups only when their lr multiplier != 1
    opt, layout = build_optimizer(model, tc)
    mults = layout_mults(layout)
    # extra checkpoint keys: the static table hash (spec §4.5) when the schema provides it, the group layout with groups
    ck_extra = {**({"card_table_sha256": table_sha256(schema)} if table_sha256(schema) else {}),
                **({"opt_layout": [list(g) for g in layout]} if layout is not None else {})} or None
    if layout is not None:
        print("[train] optimizer groups: " + ", ".join(f"{k} lr x{m:g} ({len(n)} tensors)" for k, m, n in layout), flush=True)
    sched = torch.optim.lr_scheduler.LambdaLR(opt, lr_lambda(tc))
    if ck is not None and "optimizer" in ck and latest.exists():
        how = load_optimizer_state(opt, ck["optimizer"], model, ckpt_layout_names(ck, model), layout_names(model, layout))
        if how != "same":
            print(f"[train] optimizer groups changed since the checkpoint: Adam state {how} by parameter name", flush=True)
        sched.load_state_dict(ck["scheduler"])
        # the checkpoint's optimizer carries the lr / weight decay it was started with: the config wins on resume
        lr0, wd0 = float(tc["lr"]), float(tc["weightDecay"])
        old = apply_lr_config(opt, sched, tc, mults)
        if old != (lr0, wd0):
            print(f"[train] config overrides checkpoint optimizer: lr {old[0]:g} -> {lr0:g}, weight decay {old[1]:g} -> {wd0:g}", flush=True)
    fwd_model = torch.compile(model) if tc.get("compile") else model

    if not latest.exists():
        save_checkpoint(run_dir, model, opt, sched, state, int(tc["keepCheckpoints"]), ema, ck_extra)
        promote_best(run_dir, 0)
        print("[train] wrote initial checkpoint step 0 (latest + best)", flush=True)

    # hold-out ledger: the files held out so far stay out of the window across this restart (dataset.ReplayWindow)
    holdout_every = int(tc.get("holdoutEvery", 0))
    ledger = held_ledger(state) if holdout_every > 0 else None
    if "held_shards" in state and ledger is None:   # never carry a list forward that this process does not vouch for
        why = ("train.holdoutEvery is 0: every file trains" if holdout_every <= 0 else
               f"it was saved at {state.get('held_shards_at')} samples and the checkpoint is at {state.get('samples')} "
               "(a trainer without the ledger ran in between)")
        print(f"[train] hold-out ledger dropped ({why}); its {len(state['held_shards'])} files are no longer counted as "
              "unseen", flush=True)
        state.pop("held_shards", None)
        state.pop("held_shards_at", None)
    window = make_window(run_dir / "shards", tc, schema.schema_hash, seed=int(cfg["run"]["seed"]),
                         preseen=set(state.get("seen_shards", [])), holdout_every=holdout_every,
                         held_names=ledger,
                         holdout_keep=int(tc.get("holdoutKeep", 4096)),
                         frozen_dir=(run_dir / "holdout") if tc.get("holdoutFreeze") else None,
                         holdout_after=int(tc.get("holdoutAfterPositions", 0)),
                         fresh_frac=float(tc.get("freshCheckFrac", 0.25)) if tc.get("freshCheck") else 0.0,
                         fresh_cap=int(tc.get("freshCheckMaxPerRefresh", 512)))
    window.total_positions = int(state.get("positions_seen", 0))
    # options self-play no longer offers (env.hideRuneActions): also hidden in older shards still in the window
    turn_col = schema.index("global", "turn")
    hide_cols = [schema.index("action", n) for n in ("ability:runeExhaust", "ability:runeRecycle")] if cfg["env"].get("hideRuneActions") else []
    if hide_cols:
        print(f"[train] hiding bare rune options in training batches (action columns {hide_cols})", flush=True)
    hid_cols = hid_cols_of(schema) if lo.hid_on else None   # train.hidWeight > 0: batches carry the hidden-card targets
    if lo.value_selfplay_only and not (cfg.get("selfplay") or {}).get("recordAux"):
        raise SystemExit("[train] train.valueSelfPlayOnly needs selfplay.recordAux: a version-1 shard has no flag that says "
                         "which rows come from games against a fixed opponent")
    # batches carry the trailer flags only with valueSelfPlayOnly on (off: the Prefetcher is constructed as before)
    pre = Prefetcher(window, int(tc["batchSize"]), schema.max_entities, min_len=int(tc["minPositions"]), hide_cols=hide_cols,
                     hid_cols=hid_cols, **({"flags": True} if lo.value_selfplay_only else {}))
    guard = BadStepGuard(int(tc.get("maxBadSteps", 10)))
    fresh_acc = FreshScores() if tc.get("freshCheck") else None
    # train.freshBias (off): the fresh check also logs the value's mean signed error on self-play rows (fresh_v_bias*),
    # the reading valueSelfPlayOnly is judged by. Needs freshCheck; changes nothing in training
    fresh_bias = tc.get("freshBias", False)
    if not isinstance(fresh_bias, bool):
        raise SystemExit(f"[train] train.freshBias must be true or false (got {fresh_bias!r})")
    if fresh_bias and fresh_acc is None:
        raise SystemExit("[train] train.freshBias needs train.freshCheck: true (it is a reading on the fresh check's positions)")
    pub_model = ema.model if ema is not None else model   # the weights self-play gets

    tb = None
    try:
        from torch.utils.tensorboard import SummaryWriter
        tb = SummaryWriter(str(run_dir / "tb"))
    except Exception:
        print("[train] tensorboard not available; logging to metrics.jsonl only", flush=True)
    metrics = open(run_dir / "metrics.jsonl", "a", encoding="utf-8")

    stop = {"flag": False}

    def on_signal(*_):
        stop["flag"] = True
    signal.signal(signal.SIGINT, on_signal)
    try:
        signal.signal(signal.SIGTERM, on_signal)
    except (AttributeError, ValueError):
        pass

    bs, reuse = int(tc["batchSize"]), float(tc["maxSampleReuse"])
    # samples allowed = reuse x positions, counted from where maxSampleReuse last changed (`reuse_s0` = the samples that
    # do not count): lowering it mid-run then trains at the new rate on new data instead of idling until positions catch up
    if float(state.get("reuse_cfg", -1)) != reuse:   # new run, older checkpoint, or a changed setting
        s0 = max(0, int(state["samples"] - reuse * int(state.get("positions_seen", 0))))
        if s0 > 0:
            print(f"[train] maxSampleReuse {state.get('reuse_cfg', '?')} -> {reuse:g}: reuse budget restarts from here", flush=True)
        state["reuse_cfg"], state["reuse_s0"] = reuse, s0
    clip = float(tc["gradClip"])
    qmix = lo.qmix
    if qmix:
        print(f"[train] value target = {1 - qmix:g} z + {qmix:g} q", flush=True)
    seed = int(cfg["run"]["seed"])
    # valueSampleFrac < 1: the value / aux loss on a seeded random part of each batch (its own generator: the sample
    # stream and everything else are unchanged)
    vs_gen = torch.Generator().manual_seed(seed * 1_000_003 + 0x5653) if lo.value_sample_frac < 1.0 else None
    if lo.value_sample_frac < 1.0:
        print(f"[train] value loss on a random {lo.value_sample_frac:g} of each batch", flush=True)
    if lo.value_selfplay_only:
        print("[train] value loss on self-play rows only: rows of games against a fixed opponent (FLAG_FIXED_OPP) are left "
              "out of it and stay in the policy loss", flush=True)
    if lo.aux_on:
        print(f"[train] aux loss: weight {lo.aux_weight:g} x " + ", ".join(f"{n} {w:g}" for n, w in zip(AUX_NAMES, lo.aux_w.tolist()) if w)
              + ("" if lo.aux_use_backfilled else " (back-filled labels ignored)"), flush=True)
    bf_prob = float(tc.get("bfSwapProb", 0.0) or 0.0)
    if not 0.0 <= bf_prob <= 1.0:
        raise SystemExit(f"[train] train.bfSwapProb must be in [0, 1] (got {bf_prob})")
    bfswap = BfSwap(schema.raw) if bf_prob > 0 else None
    if bfswap is not None and not bfswap.ok:
        raise SystemExit("[train] train.bfSwapProb > 0 but the schema has no battlefield-slot columns to swap")
    bf_rng = np.random.default_rng([seed, 0x42465357]) if bfswap is not None else None
    if bfswap is not None:
        print(f"[train] battlefield-slot swap on a random {bf_prob:g} of two-battlefield samples", flush=True)
    if per_position_cap(tc):
        print(f"[train] a position is sampled at most {per_position_cap(tc)} times while the window fills", flush=True)
    last_refresh, last_log_t, last_log_samples = 0.0, time.time(), state["samples"]
    first_refresh = True
    acc = {"loss": 0.0, "pi": 0.0, "v": 0.0, "ent": 0.0, "n": 0, "aux": 0.0, "n_aux": 0, "hid": 0.0, "n_hid": 0, "v_rows": 0.0}
    max_steps = args.max_steps
    steps_this_run = 0
    oom_in_row = 0
    held: dict = {}
    fresh: dict = {}   # train.freshCheck: the newest prequential measurement, repeated on every row like `held`
    print(f"[train] waiting for {tc['minPositions']} positions before training", flush=True)
    publish = True   # final checkpoint on exit (not after a non-finite abort: those weights must not reach self-play)
    try:
        while not stop["flag"] and not (run_dir / "STOP").exists():
            now = time.time()
            if now - last_refresh > 10:
                with pre.lock:
                    window.refresh()
                state["positions_seen"] = window.total_positions
                state["seen_shards"] = sorted(window.seen)
                if holdout_every > 0:
                    state["held_shards"] = sorted(window.held_names)
                    if first_refresh:   # what the restart did with the hash-picked files already on disk
                        print(f"[train] hold-out: {window.kept_out} hash-picked shard files from before this start stay out of "
                              f"training; {len(window.held_names)} files in the ledger (held out when new, never trained on)",
                              flush=True)
                first_refresh = False
                last_refresh = now
                if fresh_acc is not None:   # score the new positions now, before the next optimiser step can train on them
                    with pre.lock:
                        recs, window.fresh = window.fresh, []
                    sc = score_records_multi([pub_model] + ([model] if ema is not None else []), recs, schema.max_entities,
                                             dev, amp, hide_cols, turn_col) if recs else None
                    if sc and fresh_bias:
                        fresh_acc.add(sc[0], sc[1] if ema is not None else None, sp=selfplay_rows(recs))
                    elif sc:
                        fresh_acc.add(sc[0], sc[1] if ema is not None else None)
            if len(window) < int(tc["minPositions"]) or state["samples"] - state["reuse_s0"] + bs > reuse * max(1, window.total_positions):
                time.sleep(1.0)
                continue
            nb = pre.get()          # raises if the prefetch thread died; None = not ready yet (re-check STOP)
            if nb is None:
                continue
            if bfswap is not None:   # augmentation on the main thread, its own rng: the sample stream is unchanged
                bfswap.apply(nb, bf_rng.random(nb["global"].shape[0]) < bf_prob)
            oom = None
            try:
                b = batch_to_torch(nb, dev)
                if lo.aux_on or lo.hid_on or lo.value_selfplay_only:
                    batch_extras_to_torch(nb, b, dev)
                model.train()
                hid = None
                with torch.autocast(dev.type, dtype=amp, enabled=amp is not None):
                    if lo.hid_on:
                        value, logits, aux, hid = forward_train(fwd_model, b, lo.aux_on, True)
                    else:
                        value, logits, aux = forward_train(fwd_model, b, lo.aux_on)
                L = compute_losses(value, logits, aux, b, lo, vs_gen, hid=hid)
                loss, loss_pi, loss_v, logp, loss_aux, loss_hid = L["loss"], L["pi"], L["v"], L["logp"], L["aux"], L["hid"]
                opt.zero_grad(set_to_none=True)
                finite = bool(torch.isfinite(loss))
                if finite:
                    scaler.scale(loss).backward()
            except Exception as e:
                # the trainer shares the card with the inference servers: a transient out-of-memory (epyc-1 2026-11-28
                # 03:33, during an eval) skips this batch instead of ending the run. Weights are untouched (no step yet).
                if not is_oom(e):
                    raise
                oom = str(e).splitlines()[0][:160]
            if oom is not None:   # cleanup outside the except block: the traceback holds the forward's activations
                oom_in_row += 1
                b = value = logits = aux = hid = L = logp = loss_pi = loss_v = loss_aux = loss_hid = loss = None
                opt.zero_grad(set_to_none=True)
                if dev.type == "cuda":
                    torch.cuda.empty_cache()
                print(f"[train] CUDA out of memory; batch skipped ({oom_in_row} in a row): {oom}", flush=True)
                if oom_in_row >= MAX_OOM_IN_ROW:
                    raise SystemExit(f"[train] {oom_in_row} out-of-memory batches in a row: stopping (checkpoint saved).")
                time.sleep(min(30.0, 2.0 * oom_in_row))
                continue
            oom_in_row = 0
            if not finite:
                print(f"[train] non-finite loss (policy {loss_pi.item()}, value {loss_v.item()}); batch skipped "
                      f"({guard.in_row + 1} in a row)", flush=True)
                if guard.bad():
                    publish = False
                    raise SystemExit(f"[train] {guard.in_row} non-finite steps in a row: stopping WITHOUT publishing a checkpoint. "
                                     "Last good weights: ckpt/latest.pt. Check metrics.jsonl / recent shards.")
                continue
            scaler.unscale_(opt)
            gn = torch.nn.utils.clip_grad_norm_(model.parameters(), clip)
            if not torch.isfinite(gn) and not scaler.is_enabled():
                opt.zero_grad(set_to_none=True)
                print(f"[train] non-finite gradient norm; step skipped ({guard.in_row + 1} in a row)", flush=True)
                if guard.bad():
                    publish = False
                    raise SystemExit("[train] repeated non-finite gradients: stopping WITHOUT publishing a checkpoint.")
                continue
            scaler.step(opt)        # with fp16 the scaler itself skips steps with inf/nan gradients
            scaler.update()
            sched.step()
            guard.good()
            if ema is not None:
                ema.update(model)
            state["step"] += 1
            state["samples"] += bs
            steps_this_run += 1
            with torch.no_grad():
                p = logp.exp()
                ent = -(p * logp).sum(-1).mean()
            acc["loss"] += loss.item(); acc["pi"] += loss_pi.item(); acc["v"] += loss_v.item(); acc["ent"] += ent.item(); acc["n"] += 1
            if loss_aux is not None:
                acc["aux"] += loss_aux.item(); acc["n_aux"] += 1
            if loss_hid is not None:
                acc["hid"] += loss_hid.item(); acc["n_hid"] += 1
            if lo.value_selfplay_only:
                acc["v_rows"] += L["v_rows"]
            step = state["step"]
            if step % int(tc["logEverySteps"]) == 0:
                dt = time.time() - last_log_t
                row = {"t": time.time(), "step": step, "loss": acc["loss"] / acc["n"], "loss_policy": acc["pi"] / acc["n"],
                       "loss_value": acc["v"] / acc["n"], "policy_entropy": acc["ent"] / acc["n"], "lr": sched.get_last_lr()[0],
                       "buffer": len(window), "positions_seen": window.total_positions, "samples": state["samples"],
                       "samples_per_s": (state["samples"] - last_log_samples) / max(1e-6, dt),
                       "reuse": (state["samples"] - state["reuse_s0"]) / max(1, window.total_positions), "skipped_steps": guard.total,
                       "grad_norm": float(gn), "device": str(dev), **held, **fresh}
                if lo.aux_on:   # epyc-3 keys appear only with their option on, so default metrics rows are as before
                    row["loss_aux"] = acc["aux"] / acc["n_aux"] if acc["n_aux"] else None
                if lo.hid_on:
                    row["loss_hid"] = acc["hid"] / acc["n_hid"] if acc["n_hid"] else None
                if lo.value_selfplay_only:   # the share of rows in the value loss (the rest: fixed-opponent games)
                    row["value_rows"] = acc["v_rows"] / acc["n"]
                metrics.write(json.dumps(row) + "\n"); metrics.flush()
                if tb:
                    for k, v in row.items():
                        if k not in ("t", "step", "device", "held_n", "fresh_n") and v is not None:
                            tb.add_scalar(f"train/{k}", v, step)
                print(f"[train] step {step} loss {row['loss']:.4f} (pi {row['loss_policy']:.4f} v {row['loss_value']:.4f}) "
                      f"buffer {len(window)} reuse {row['reuse']:.2f}", flush=True)
                acc = {"loss": 0.0, "pi": 0.0, "v": 0.0, "ent": 0.0, "n": 0, "aux": 0.0, "n_aux": 0, "hid": 0.0, "n_hid": 0, "v_rows": 0.0}
                last_log_t, last_log_samples = time.time(), state["samples"]
            if step % int(tc["ckptEverySteps"]) == 0:
                with pre.lock:
                    recs = list(window.held)
                if ema is None:
                    held = held_out_score(model, recs, schema.max_entities, dev, amp, hide_cols, turn_col) or held
                else:   # the published weights are the average; the raw ones are logged for contrast (held_raw_*)
                    sc = score_records_multi([pub_model, model], recs, schema.max_entities, dev, amp, hide_cols, turn_col) \
                        if len(recs) >= 512 else None
                    if sc:
                        raw = summarize_scores(*sc[1], prefix="held_raw_", stages=False)
                        held = {**summarize_scores(*sc[0]), **{f"held_raw_{k}": raw[f"held_raw_{k}"] for k in RAW_KEYS}}
                # the extra readings only join a base reading (held_n ...): with weight averaging on the base needs 512
                # held-out positions and held_hid only 100, so a young run's checkpoint with 100-511 of them used to
                # make `held` a dict without held_n and the print below raised KeyError, ending the trainer (review R3,
                # 2026-12-24: found by a CPU dry run of a fresh schema-v3 run with emaDecay and hidWeight on)
                if "held_n" in held and (bfswap is not None or lo.aux_on):   # held_bfswap_absdiff, held_aux_r2_* on the published weights
                    held = {**held, **held_extras(pub_model, recs, schema.max_entities, dev, amp, hide_cols, bfswap,
                                                  lo.aux_on and model_has_aux(pub_model))}
                if "held_n" in held and lo.hid_on and model_has_hid(pub_model):   # held_hid_*: the hidden-card head on the published weights
                    held = {**held, **held_hid(pub_model, recs, schema.max_entities, dev, amp, hide_cols, hid_cols)}
                if fresh_acc is not None:
                    fresh_new = fresh_acc.summary()
                    if fresh_new:
                        fresh = fresh_new
                        print(f"[train] new positions before training ({fresh['fresh_n']}): value mse {fresh['fresh_v_mse']:.3f} "
                              f"(corr {fresh['fresh_v_corr']:.2f}), policy CE {fresh['fresh_pi_ce']:.3f}"
                              + (f"; raw weights: value mse {fresh['fresh_raw_v_mse']:.3f}, policy CE {fresh['fresh_raw_pi_ce']:.3f}"
                                 if "fresh_raw_v_mse" in fresh else "")
                              + (f"; value minus result on self-play rows {fresh['fresh_v_bias']:+.3f}"
                                 + (f" (turns 0-3: {fresh['fresh_v_bias_t0_4']:+.3f})" if "fresh_v_bias_t0_4" in fresh else "")
                                 if "fresh_v_bias" in fresh else ""), flush=True)
                if held:
                    print(f"[train] held-out games ({held['held_n']} positions): value mse {held['held_v_mse']:.3f} "
                          f"(corr {held['held_v_corr']:.2f}), policy CE {held['held_pi_ce']:.3f}"
                          + (f"; raw weights: value mse {held['held_raw_v_mse']:.3f}, policy CE {held['held_raw_pi_ce']:.3f}"
                             if "held_raw_v_mse" in held else ""), flush=True)
                    stages = [(k[len("held_v_corr_"):], v) for k, v in held.items() if k.startswith("held_v_corr_")]
                    if stages:
                        print("[train] held-out value corr by turn: " + ", ".join(f"{k} {v:.2f}" for k, v in stages), flush=True)
                save_checkpoint(run_dir, model, opt, sched, state, int(tc["keepCheckpoints"]), ema, ck_extra)
                window.prune_files(int(tc.get("keepShardFiles", 0)))
            if max_steps and steps_this_run >= max_steps:
                break
    finally:
        pre.close()
        if publish:
            save_checkpoint(run_dir, model, opt, sched, state, int(tc["keepCheckpoints"]), ema, ck_extra)
            print(f"[train] stopped at step {state['step']} (checkpoint saved)", flush=True)
        metrics.close()
        if tb:
            tb.close()


if __name__ == "__main__":
    main()
