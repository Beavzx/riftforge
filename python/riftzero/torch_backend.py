"""Torch inference backend for infer_server.py: slot 0 = latest.pt, slot 1 = best.pt, slot 2 = eval.pt (the pinned
checkpoint an evaluation plays), slot 3 = anchor.pt (a frozen eval opponent, epyc-3), slot 4 = panel.pt (a second
frozen eval opponent, eval.panel.net), each reloaded when its file changes. Refuses to run on CPU unless
inference.allowCpu.

Slots are strict: a request for a slot with no model is an error (SlotNotLoaded) answered to the client, never served
by another slot's weights. Two legacy fallbacks are kept because existing paths rely on them: slot 1 (best.pt) and
slot 2 (eval.pt) are served by slot 0 *while their file does not exist* (sims-match / A/B bundles ship latest.pt [+
best.pt] but no eval.pt, and train-eval.ts asks for slot 2 whenever a server offers 3 slots). A slot whose file exists
but is not loaded yet (written after the last reload, e.g. best.pt right after latest.pt at a run's start) is loaded
on demand. The anchor and panel slots have no fallback. Advertised slots: 5 when panel.pt is loaded, else 4 when
anchor.pt is, else 3 (as before).

GPU memory. Each loaded slot is one model on the card: its weights in fp32 plus its own copy of the static card
table (epyc-3's medium net: 4.9M parameters = 19.6 MB, table 1.8 MB, so about 21 MB a slot per server; all inside
the server's inference.memoryFraction cap). inference.loadBest: false (default true) leaves best.pt unloaded for a
run whose training and evals never play `best`, which gives a slot's memory back: a request for slot 1 is then an
error, not latest's answer. `gpu_mem()` reports the process's and the card's memory for the stats file (it does not
need NVML, so it works when nvidia-smi does not).

Hidden-card head (search.hidDeal): when a request of the batch has OBS_FLAG_HID and the slot's model has the head, the
forward pass also returns the head's logits, and each flagged request gets its rows as a third element (nE*2 floats);
other requests get None. Value and logits are the same computation either way."""
from __future__ import annotations

import os
import threading
import time
from pathlib import Path

import numpy as np
import torch

from .checkpoints import SLOT_ANCHOR, SLOT_BEST, SLOT_FILES, SLOT_PANEL, SlotNotLoaded, ckpt_dir
from .dataset import collate_obs
from .model import build_from_checkpoint, forward_batch

DTYPES = {"bf16": torch.bfloat16, "fp16": torch.float16, "fp32": None}


class TorchBackend:
    name = "torch"
    SLOT_FILES = SLOT_FILES
    LEGACY_FALLBACK = {1: 0, 2: 0}   # slot -> slot that answers while the slot's file does not exist (see module doc)
    ON_DEMAND_EVERY = 5.0             # seconds between on-demand load attempts of one missing slot

    def __init__(self, run_dir: Path, schema, cfg: dict, gpu: int | None):
        inf = cfg["inference"]
        self.schema = schema
        self.dir = ckpt_dir(run_dir)
        if torch.cuda.is_available():
            self.device = torch.device(f"cuda:{gpu if gpu is not None else inf['gpus'][0]}")
            frac = float(inf.get("memoryFraction") or 0)
            if 0 < frac < 1:
                torch.cuda.set_per_process_memory_fraction(frac, self.device)
            torch.backends.cuda.matmul.allow_tf32 = True
        else:
            if not inf.get("allowCpu", False):
                raise RuntimeError("CUDA is not available to PyTorch (check nvidia-smi and that torch is a CUDA 12.8+ build; "
                                   "re-run scripts/setup.sh). Set inference.allowCpu: true to serve on CPU deliberately.")
            self.device = torch.device("cpu")
            print("[infer] WARNING: serving on CPU (inference.allowCpu is set)", flush=True)
        self.amp = DTYPES.get(inf.get("dtype", "bf16")) if self.device.type == "cuda" else None
        # inference.cpuAutocast (default absent / false: a CPU server computes in fp32, as before): bf16 autocast on CPU
        # too. On a CPU with AVX512-BF16 (the EPYC 9754) one thread then evaluates about 1.5x as many positions a second
        # (docs/ai/inference-throughput-2026-12.md); the answers move by bf16's rounding, as the GPU servers' do
        if self.device.type == "cpu" and inf.get("cpuAutocast") and inf.get("dtype", "bf16") == "bf16":
            self.amp = torch.bfloat16
        # inference.loadBest: false = best.pt is never loaded (a run that never plays `best`; config.py checks that)
        self.skip: set[int] = {SLOT_BEST} if inf.get("loadBest", True) is False else set()
        self.models: dict[int, torch.nn.Module] = {}
        self.mtimes: dict[str, float] = {}
        self.slot_steps: dict[int, int] = {}
        self.step = 0
        self._reload_lock = threading.Lock()
        self._tried: dict[int, float] = {}     # slot -> time of the last on-demand load attempt
        self._fallback_said: set[int] = set()
        self._table_warned: set[str] = set()
        t0 = time.time()
        while not (self.dir / "latest.pt").exists():
            if time.time() - t0 > 600:
                raise RuntimeError(f"no checkpoint appeared in {self.dir} within 10 minutes (is the trainer running?)")
            time.sleep(1)
        self.maybe_reload()

    @property
    def n_slots(self) -> int:
        return 5 if SLOT_PANEL in self.models else 4 if SLOT_ANCHOR in self.models else 3

    def gpu_mem(self) -> dict | None:
        """MB of GPU memory: this process's tensors (allocated) and what its allocator holds (reserved), and the whole
        card's free / total. None on CPU or if the driver call fails. Read through torch, so it needs no NVML."""
        if self.device.type != "cuda":
            return None
        try:
            free, total = torch.cuda.mem_get_info(self.device)
            mb = 1 << 20
            return {"allocatedMB": round(torch.cuda.memory_allocated(self.device) / mb, 1),
                    "reservedMB": round(torch.cuda.memory_reserved(self.device) / mb, 1),
                    "freeMB": round(free / mb, 1), "totalMB": round(total / mb, 1)}
        except Exception:  # noqa: BLE001  (a reading, never a reason to stop serving)
            return None

    def _load(self, path: Path):
        ck = torch.load(path, map_location="cpu", weights_only=False)
        if int(ck.get("schema_hash", -1)) != self.schema.schema_hash:
            raise RuntimeError(f"{path.name}: model schema {ck.get('schema_hash')} != run schema {self.schema.schema_hash}")
        th = ck.get("card_table_sha256")
        if th and th != self.schema.table_sha256 and path.name not in self._table_warned:
            self._table_warned.add(path.name)   # warn, not refuse (spec §4.5): static values changed under the same schema
            print(f"[infer] WARNING: {path.name} was trained with another static card table (sha256 {th[:12]}… != "
                  f"run {self.schema.table_sha256[:12]}…)", flush=True)
        m = build_from_checkpoint(ck, self.schema.card_static).to(self.device).eval()
        return m, int(ck.get("step", 0))

    def maybe_reload(self) -> None:
        with self._reload_lock:   # the reloader thread and an on-demand load in infer() never load the same file twice
            self._reload()

    def _reload(self) -> None:
        for slot, fname in self.SLOT_FILES:
            p = self.dir / fname
            if slot in self.skip or not p.exists():
                continue
            mt = p.stat().st_mtime
            if self.mtimes.get(fname) == mt:
                continue
            m, step = self._load(p)
            self.models[slot] = m          # atomic reference swap; in-flight batches finish on the old model
            self.mtimes[fname] = mt
            self.slot_steps[slot] = step
            if slot == 0:
                self.step = step
            print(f"[infer] slot {slot} <- {fname} (step {step})", flush=True)

    def on_oom(self) -> None:
        if self.device.type == "cuda":
            torch.cuda.empty_cache()

    def model_for(self, slot: int):
        """The model that answers `slot` (strict; see the module doc for the two legacy fallbacks)."""
        model = self.models.get(slot)
        if model is not None:
            return model
        fname = dict(self.SLOT_FILES).get(slot)
        if fname is None:
            raise SlotNotLoaded(f"slot {slot} does not exist (slots: {', '.join(f'{s} {f}' for s, f in self.SLOT_FILES)})")
        if slot in self.skip:   # no fallback: a `best` game must not silently be played by latest
            raise SlotNotLoaded(f"slot {slot} ({fname}) is switched off on this server (inference.loadBest: false)")
        path = self.dir / fname
        if path.exists():
            now = time.time()
            if now - self._tried.get(slot, 0.0) >= self.ON_DEMAND_EVERY:   # written after the last reload: load it now
                self._tried[slot] = now
                try:
                    self.maybe_reload()
                except Exception as e:  # noqa: BLE001  (reported below as the slot's error)
                    print(f"[infer] on-demand load of {fname} failed: {e}", flush=True)
            model = self.models.get(slot)
            if model is not None:
                return model
            raise SlotNotLoaded(f"slot {slot} ({fname}) is not loaded (the file exists but did not load; see the server log)")
        fb = self.LEGACY_FALLBACK.get(slot)
        if fb is not None and fb in self.models:
            if slot not in self._fallback_said:
                self._fallback_said.add(slot)
                print(f"[infer] slot {slot} requested but ckpt/{fname} does not exist: slot {fb} answers it (legacy fallback)",
                      flush=True)
            return self.models[fb]
        raise SlotNotLoaded(f"slot {slot} ({fname}) has no model loaded: ckpt/{fname} does not exist"
                            + (" (set eval.anchor in the run config)" if slot == SLOT_ANCHOR else
                               " (set eval.panel.net in the run config)" if slot == SLOT_PANEL else ""))

    @torch.inference_mode()
    def infer(self, batch):
        model = self.model_for(batch[0].slot)
        b = collate_obs(batch)
        t = {k: torch.from_numpy(v).to(self.device, non_blocking=True) for k, v in b.items() if k != "n_actions"}
        want = [o.want_hid for o in batch]
        need_hid = any(want) and getattr(model, "hid_head", None) is not None
        with torch.autocast(self.device.type, dtype=self.amp, enabled=self.amp is not None):
            if need_hid:
                value, logits, hid = forward_batch(model, t, return_hid=True)
            else:
                value, logits = forward_batch(model, t)
        value = value.float().cpu().numpy()
        logits = logits.float().cpu().numpy()
        if not need_hid:
            return [(float(value[i]), logits[i, : o.n_a]) for i, o in enumerate(batch)]
        hid = hid.float().cpu().numpy()
        return [(float(value[i]), logits[i, : o.n_a], hid[i, : o.n_e].reshape(-1) if want[i] else None)
                for i, o in enumerate(batch)]
