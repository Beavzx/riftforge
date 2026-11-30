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
ones; train.freshCheck scores new positions before they are trained on (FreshScores, fresh_* in metrics.jsonl).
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
from .dataset import BadStepGuard, Prefetcher, ReplayWindow, make_batch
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
                    CE.append((-(b["pi"] * lp).sum(-1)).cpu()); V.append(v.float().cpu()); Z.append(b["z"].cpu())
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


def summarize_scores(V, Z, CE, T, prefix: str = "held_", stages: bool = True) -> dict:
    """{prefix}v_mse / v_corr / pi_ce / n, and with `stages` the value corr and mse by game stage (STAGES)."""
    out = {f"{prefix}v_mse": float(((V - Z) ** 2).mean()), f"{prefix}v_corr": _corr(V, Z), f"{prefix}pi_ce": float(CE.mean()),
           f"{prefix}n": len(V)}
    if stages and T is not None:   # by game stage (review 2026-11-29: the overall number hides an early game with almost no signal)
        for lo, hi in STAGES:
            m = (T >= lo) & (T < hi)
            if int(m.sum()) >= 100:
                tag = f"t{lo}_{hi}" if hi < 999 else f"t{lo}p"
                out[f"{prefix}v_corr_{tag}"] = _corr(V[m], Z[m])
                out[f"{prefix}v_mse_{tag}"] = float(((V[m] - Z[m]) ** 2).mean())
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

    def add(self, pub, raw=None) -> None:
        if pub is None:
            return
        self.parts.append(pub)
        if raw is not None:
            self.raw.append((raw[0], raw[2]))

    def n(self) -> int:
        return sum(len(p[0]) for p in self.parts)

    def summary(self) -> dict | None:
        if self.n() < self.min_n:
            return None
        V, Z, CE = (torch.cat([p[i] for p in self.parts]) for i in range(3))
        T = torch.cat([p[3] for p in self.parts]) if all(p[3] is not None for p in self.parts) else None
        out = summarize_scores(V, Z, CE, T, prefix="fresh_")
        if self.raw and sum(len(r[0]) for r in self.raw) == len(V):
            RV, RCE = torch.cat([r[0] for r in self.raw]), torch.cat([r[1] for r in self.raw])
            out.update({"fresh_raw_v_mse": float(((RV - Z) ** 2).mean()), "fresh_raw_v_corr": _corr(RV, Z),
                        "fresh_raw_pi_ce": float(RCE.mean())})
        self.parts, self.raw = [], []
        return out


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


def save_checkpoint(run_dir: Path, model, opt, sched, state: dict, keep: int, ema: WeightEMA | None = None) -> None:
    """Checkpoint keys: "model" = the weights to serve (what infer_server, export, initFrom and build_from_checkpoint
    load); with weight averaging on that is the average, "model_raw" holds the trained weights the optimizer state
    belongs to and "ema" = {"decay", "updates"}. Without it the file is as before (no "model_raw" / "ema")."""
    d = ckpt_dir(run_dir)
    step = state["step"]
    ck = {"model": (ema.model if ema is not None else model).state_dict(), "model_cfg": model.cfg,
          "schema_hash": model.cfg["schema_hash"], "step": step,
          "optimizer": opt.state_dict(), "scheduler": sched.state_dict(), "state": state, "time": time.time()}
    if ema is not None:
        ck["model_raw"] = model.state_dict()
        ck["ema"] = {"decay": ema.decay, "updates": ema.updates}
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
            print(f"[train] initialised from {init_from} (step {ck.get('step')}); optimizer reset", flush=True)
        else:
            model = RiftNet(model_config(schema, mc.get("size", "small"), **{k: mc.get(k) for k in ("d_model", "layers", "heads", "ff")}), schema.card_static)
        ck = None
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
    opt = torch.optim.AdamW(model.parameters(), lr=float(tc["lr"]), weight_decay=float(tc["weightDecay"]), betas=(0.9, 0.99))
    sched = torch.optim.lr_scheduler.LambdaLR(opt, lr_lambda(tc))
    if ck is not None and "optimizer" in ck and latest.exists():
        opt.load_state_dict(ck["optimizer"])
        sched.load_state_dict(ck["scheduler"])
        # the checkpoint's optimizer carries the lr / weight decay it was started with: the config wins on resume
        lr0, wd0 = float(tc["lr"]), float(tc["weightDecay"])
        old = (sched.base_lrs[0], opt.param_groups[0]["weight_decay"])
        sched.base_lrs = [lr0 for _ in opt.param_groups]
        for g in opt.param_groups:
            g["initial_lr"], g["weight_decay"] = lr0, wd0
            g["lr"] = lr0 * lr_lambda(tc)(sched.last_epoch)
        if old != (lr0, wd0):
            print(f"[train] config overrides checkpoint optimizer: lr {old[0]:g} -> {lr0:g}, weight decay {old[1]:g} -> {wd0:g}", flush=True)
    fwd_model = torch.compile(model) if tc.get("compile") else model

    if not latest.exists():
        save_checkpoint(run_dir, model, opt, sched, state, int(tc["keepCheckpoints"]), ema)
        promote_best(run_dir, 0)
        print("[train] wrote initial checkpoint step 0 (latest + best)", flush=True)

    window = ReplayWindow(run_dir / "shards", int(tc["replayPositions"]), schema.schema_hash, seed=int(cfg["run"]["seed"]),
                          preseen=set(state.get("seen_shards", [])), holdout_every=int(tc.get("holdoutEvery", 0)),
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
    pre = Prefetcher(window, int(tc["batchSize"]), schema.max_entities, min_len=int(tc["minPositions"]), hide_cols=hide_cols)
    guard = BadStepGuard(int(tc.get("maxBadSteps", 10)))
    fresh_acc = FreshScores() if tc.get("freshCheck") else None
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
    vw, clip = float(tc["valueWeight"]), float(tc["gradClip"])
    qmix = float(tc.get("valueTargetQ", 0.0))
    if qmix:
        print(f"[train] value target = {1 - qmix:g} z + {qmix:g} q", flush=True)
    last_refresh, last_log_t, last_log_samples = 0.0, time.time(), state["samples"]
    acc = {"loss": 0.0, "pi": 0.0, "v": 0.0, "ent": 0.0, "n": 0}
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
                last_refresh = now
                if fresh_acc is not None:   # score the new positions now, before the next optimiser step can train on them
                    with pre.lock:
                        recs, window.fresh = window.fresh, []
                    sc = score_records_multi([pub_model] + ([model] if ema is not None else []), recs, schema.max_entities,
                                             dev, amp, hide_cols, turn_col) if recs else None
                    if sc:
                        fresh_acc.add(sc[0], sc[1] if ema is not None else None)
            if len(window) < int(tc["minPositions"]) or state["samples"] - state["reuse_s0"] + bs > reuse * max(1, window.total_positions):
                time.sleep(1.0)
                continue
            nb = pre.get()          # raises if the prefetch thread died; None = not ready yet (re-check STOP)
            if nb is None:
                continue
            oom = None
            try:
                b = batch_to_torch(nb, dev)
                model.train()
                with torch.autocast(dev.type, dtype=amp, enabled=amp is not None):
                    value, logits = forward_batch(fwd_model, b)
                logp = Fn.log_softmax(logits.float(), dim=-1).masked_fill(~b["action_mask"], 0.0)
                loss_pi = -(b["pi"] * logp).sum(-1).mean()
                # value target: the game outcome z, optionally blended with the root search value q (Lc0 q_ratio;
                # lower-variance than z alone). Held-out scoring always uses z: the real outcome is what we predict.
                zt = b["z"] if qmix == 0 else (1 - qmix) * b["z"] + qmix * b["q"]
                loss_v = Fn.mse_loss(value.float(), zt)
                loss = loss_pi + vw * loss_v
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
                b = value = logits = logp = loss_pi = loss_v = loss = None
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
            step = state["step"]
            if step % int(tc["logEverySteps"]) == 0:
                dt = time.time() - last_log_t
                row = {"t": time.time(), "step": step, "loss": acc["loss"] / acc["n"], "loss_policy": acc["pi"] / acc["n"],
                       "loss_value": acc["v"] / acc["n"], "policy_entropy": acc["ent"] / acc["n"], "lr": sched.get_last_lr()[0],
                       "buffer": len(window), "positions_seen": window.total_positions, "samples": state["samples"],
                       "samples_per_s": (state["samples"] - last_log_samples) / max(1e-6, dt),
                       "reuse": (state["samples"] - state["reuse_s0"]) / max(1, window.total_positions), "skipped_steps": guard.total,
                       "grad_norm": float(gn), "device": str(dev), **held, **fresh}
                metrics.write(json.dumps(row) + "\n"); metrics.flush()
                if tb:
                    for k, v in row.items():
                        if k not in ("t", "step", "device", "held_n", "fresh_n"):
                            tb.add_scalar(f"train/{k}", v, step)
                print(f"[train] step {step} loss {row['loss']:.4f} (pi {row['loss_policy']:.4f} v {row['loss_value']:.4f}) "
                      f"buffer {len(window)} reuse {row['reuse']:.2f}", flush=True)
                acc = {"loss": 0.0, "pi": 0.0, "v": 0.0, "ent": 0.0, "n": 0}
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
                if fresh_acc is not None:
                    fresh_new = fresh_acc.summary()
                    if fresh_new:
                        fresh = fresh_new
                        print(f"[train] new positions before training ({fresh['fresh_n']}): value mse {fresh['fresh_v_mse']:.3f} "
                              f"(corr {fresh['fresh_v_corr']:.2f}), policy CE {fresh['fresh_pi_ce']:.3f}"
                              + (f"; raw weights: value mse {fresh['fresh_raw_v_mse']:.3f}, policy CE {fresh['fresh_raw_pi_ce']:.3f}"
                                 if "fresh_raw_v_mse" in fresh else ""), flush=True)
                if held:
                    print(f"[train] held-out games ({held['held_n']} positions): value mse {held['held_v_mse']:.3f} "
                          f"(corr {held['held_v_corr']:.2f}), policy CE {held['held_pi_ce']:.3f}"
                          + (f"; raw weights: value mse {held['held_raw_v_mse']:.3f}, policy CE {held['held_raw_pi_ce']:.3f}"
                             if "held_raw_v_mse" in held else ""), flush=True)
                    stages = [(k[len("held_v_corr_"):], v) for k, v in held.items() if k.startswith("held_v_corr_")]
                    if stages:
                        print("[train] held-out value corr by turn: " + ", ".join(f"{k} {v:.2f}" for k, v in stages), flush=True)
                save_checkpoint(run_dir, model, opt, sched, state, int(tc["keepCheckpoints"]), ema)
                window.prune_files(int(tc.get("keepShardFiles", 0)))
            if max_steps and steps_this_run >= max_steps:
                break
    finally:
        pre.close()
        if publish:
            save_checkpoint(run_dir, model, opt, sched, state, int(tc["keepCheckpoints"]), ema)
            print(f"[train] stopped at step {state['step']} (checkpoint saved)", flush=True)
        metrics.close()
        if tb:
            tb.close()


if __name__ == "__main__":
    main()
