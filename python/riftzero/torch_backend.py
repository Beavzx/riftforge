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

Faster ways of running the net (docs/ai/inference-throughput-2026-12.md section 10; both off by default, and a slot's
fp32 model is loaded, swapped and looked up exactly as before either way):
  inference.dtype: fp16w    each slot's model also exists as a copy in fp16 and the forward pass runs on that copy
             WITHOUT autocast. Autocast switches off torch's fused encoder-layer path; plain fp16 weights keep it
             (measured on the 3060 Ti, 2026-12-24: 1.24 times the evaluations a second of bf16 autocast, and nearer
             to fp32 than bf16 autocast is). fp16 can overflow where bf16 cannot (its largest number is 65,504), so
             every batch's answers are checked: a value or a legal option's logit that is not finite makes the batch
             run again on the fp32 model the way it ran before the option (`fp16Fallbacks` in the stats file).
             Overflow is not the only way fp16 can drift as the weights change, so one batch in
             inference.fp16CheckEvery (default 1000; 0 = never) is also run on the fp32 model in plain fp32 and the
             difference of the values is kept: `fp16Check` in the stats file = batches compared, mean and largest
             |value difference| since the server started (on the 3060 Ti at step 306,000: mean 8e-4, largest 0.018).
             The fp16 answer is still the one sent.
  inference.compile: true   the forward pass runs through torch.compile(model, dynamic=True). A reloaded checkpoint is a
             new module with the same code and shapes and uses the compiled code already there (no new compile: tested,
             and `compiles` in the stats file counts the graphs compiled so far). The batch shapes that need a graph of
             their own (one request, one option, with and without the hidden-card head) are compiled at start-up, on
             made-up requests, before the server listens.

Hidden-card head (search.hidDeal): when a request of the batch has OBS_FLAG_HID and the slot's model has the head, the
forward pass also returns the head's logits, and each flagged request gets its rows as a third element (nE*2 floats);
other requests get None. Value and logits are the same computation either way."""
from __future__ import annotations

import copy
import os
import threading
import time
from pathlib import Path

import numpy as np
import torch

from .checkpoints import SLOT_ANCHOR, SLOT_BEST, SLOT_FILES, SLOT_PANEL, SlotNotLoaded, ckpt_dir
from .dataset import collate_obs
from .model import build_from_checkpoint, forward_batch

DTYPES = {"bf16": torch.bfloat16, "fp16": torch.float16, "fp32": None, "fp16w": None}
FAST_ATTR = "_riftzero_fast"   # a slot's model carries its fast twin (fp16 copy and / or compiled wrapper) under this name
FLOAT_INPUTS = ("global", "entities", "actions", "ptr_val")


def compiled_graphs() -> int | None:
    """How many graphs torch.compile has compiled in this process (None if torch does not say)."""
    try:
        from torch._dynamo.utils import counters
        return int(counters["stats"].get("unique_graphs", 0))
    except Exception:  # noqa: BLE001  (a reading only; the counter is not a public interface)
        return None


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
        # inference.dtype: fp16w / inference.compile (module doc); both absent = no model has a fast twin, as before
        self.half = inf.get("dtype", "bf16") == "fp16w"
        self.compile = bool(inf.get("compile", False))
        if self.half and self.device.type == "cuda":
            self.amp = torch.bfloat16   # what a batch falls back to: the path the run had before the option
        self.fallbacks = 0              # fp16w: batches run again on the fp32 model (an answer was not finite)
        self.check_every = int(inf.get("fp16CheckEvery", 1000) or 0) if self.half else 0
        self.fast_batches = 0
        self.check = {"batches": 0, "positions": 0, "sumDv": 0.0, "maxDv": 0.0}
        self.compile_sec = 0.0
        if self.compile:
            from torch import _dynamo
            # one request, one option and the hidden-card head each need a graph of their own (8 shapes in all, the
            # default limit exactly); past the limit torch runs the model uncompiled without saying so
            _dynamo.config.recompile_limit = max(32, int(getattr(_dynamo.config, "recompile_limit", 8)))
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
        if self.compile:
            self.warm_up()

    def stats(self) -> dict:
        """Readings for the server's stats file; empty unless one of the fast paths is on."""
        out: dict = {}
        if self.half:
            out["fp16Fallbacks"] = self.fallbacks
            if self.check_every:
                c = self.check
                out["fp16Check"] = {"batches": c["batches"], "meanDv": round(c["sumDv"] / max(1, c["positions"]), 6),
                                    "maxDv": round(c["maxDv"], 6)}
        if self.compile:
            out["compiles"] = compiled_graphs()
            out["compileSec"] = round(self.compile_sec, 1)
        return out

    def warm_up(self) -> None:
        """inference.compile: compile every graph the server will need before it serves, on made-up requests: a batch
        of several requests with several options, of one request, with one option, and both, each with and without the
        hidden-card head when the model has one. Otherwise the first such batch of a run waits for a compile."""
        from .wire import OBS_FLAG_HID, Obs
        sc = self.schema
        model = self.models.get(0)
        if model is None:
            return
        rng = np.random.default_rng(0)

        def fake(n_e: int, n_a: int, hid: bool) -> Obs:
            return Obs(tag=1, player=0, n_e=n_e, n_a=n_a, global_=rng.normal(size=sc.G).astype(np.float32),
                       entities=rng.normal(size=(n_e, sc.F)).astype(np.float32), card_idx=np.full(n_e, 2, np.int32),
                       actions=rng.normal(size=(n_a, sc.A)).astype(np.float32),
                       ptr_idx=rng.integers(-1, n_e, (n_a, sc.P)).astype(np.int32),
                       ptr_role=rng.integers(0, sc.n_roles, (n_a, sc.P)).astype(np.int32),
                       ptr_val=rng.normal(size=(n_a, sc.P)).astype(np.float32), flags=OBS_FLAG_HID if hid else 0)
        t0 = time.time()
        hids = (False, True) if getattr(model, "hid_head", None) is not None else (False,)
        for hid in hids:
            for n_req, n_a in ((3, 4), (1, 4), (3, 1), (1, 1), (5, 6)):
                self.infer([fake(7 + 3 * i, n_a if i == 0 else max(1, n_a - 1), hid) for i in range(n_req)])
        self.compile_sec = time.time() - t0
        print(f"[infer] compiled the forward pass in {self.compile_sec:.0f} s ({compiled_graphs()} graphs)", flush=True)

    def _fast_twin(self, m: torch.nn.Module) -> None:
        """Give a freshly loaded model its fast twin (inference.dtype fp16w: a copy in fp16; inference.compile: the
        compiled wrapper of the model or of that copy). The twin hangs on the model itself, so the pair is swapped,
        looked up and dropped as one object, exactly like the model before."""
        if not (self.half or self.compile):
            return
        f = copy.deepcopy(m).half() if self.half else m
        if self.compile:
            f = torch.compile(f, dynamic=True)   # lazy: the first call compiles, or finds the code already compiled
        object.__setattr__(m, FAST_ATTR, f)       # not a submodule: the model's state dict stays the checkpoint's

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
        self._fast_twin(m)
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
            old = self.models.get(slot)
            self.models[slot] = m          # atomic reference swap; in-flight batches finish on the old model
            if old is not None:            # a compiled twin points back at its model: undo the loop so both are freed
                old.__dict__.pop(FAST_ATTR, None)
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

    def _fast_forward(self, fast, t: dict, b: dict, need_hid: bool):
        """The batch on the model's fast twin -> (value, logits, hid or None) as float32 numpy arrays, or None when
        fp16 gave an answer that is not finite (the caller then runs the batch the old way)."""
        if self.half:
            t = {k: (v.half() if k in FLOAT_INPUTS else v) for k, v in t.items()}
        with torch.autocast(self.device.type, dtype=self.amp, enabled=self.amp is not None and not self.half):
            out = forward_batch(fast, t, return_hid=True) if need_hid else forward_batch(fast, t)
        value = out[0].float().cpu().numpy()
        logits = out[1].float().cpu().numpy()
        if self.half and not (np.isfinite(value).all() and np.isfinite(logits[b["action_mask"]]).all()):
            return None
        return value, logits, (out[2].float().cpu().numpy() if need_hid else None)

    def _strict_fp32_values(self, model, t: dict) -> np.ndarray:
        """The values of a batch from the fp32 model in plain fp32 (no autocast, and on CUDA no TF32 for this one
        forward pass: TF32's own rounding is about as large as the fp16 difference being measured)."""
        cuda = self.device.type == "cuda"
        if cuda:
            torch.backends.cuda.matmul.allow_tf32 = False
        try:
            return forward_batch(model, t)[0].float().cpu().numpy()
        finally:
            if cuda:
                torch.backends.cuda.matmul.allow_tf32 = True

    @torch.inference_mode()
    def infer(self, batch):
        model = self.model_for(batch[0].slot)
        b = collate_obs(batch)
        t = {k: torch.from_numpy(v).to(self.device, non_blocking=True) for k, v in b.items() if k != "n_actions"}
        want = [o.want_hid for o in batch]
        need_hid = any(want) and getattr(model, "hid_head", None) is not None
        fast = model.__dict__.get(FAST_ATTR)   # None unless inference.dtype fp16w or inference.compile
        if fast is not None:
            got = self._fast_forward(fast, t, b, need_hid)
            if got is not None:
                value, logits, hid = got
                self.fast_batches += 1
                if self.check_every and self.fast_batches % self.check_every == 0:   # fp16 against plain fp32
                    ref = self._strict_fp32_values(model, t)
                    dv = np.abs(ref - value)
                    c = self.check
                    c["batches"] += 1; c["positions"] += len(batch); c["sumDv"] += float(dv.sum())
                    c["maxDv"] = max(c["maxDv"], float(dv.max()))
                if not need_hid:
                    return [(float(value[i]), logits[i, : o.n_a]) for i, o in enumerate(batch)]
                return [(float(value[i]), logits[i, : o.n_a], hid[i, : o.n_e].reshape(-1) if want[i] else None)
                        for i, o in enumerate(batch)]
            self.fallbacks += 1
            if self.fallbacks <= 5 or self.fallbacks % 1000 == 0:
                print(f"[infer] fp16 gave an answer that is not finite on a batch of {len(batch)} (slot {batch[0].slot}); "
                      f"ran it on the fp32 model instead ({self.fallbacks} so far)", flush=True)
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
