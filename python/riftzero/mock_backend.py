"""Mock inference backend (numpy only): uniform priors, constant value. Used for plumbing tests and dry runs.

Test hooks (infer_server --mock-slot-value / --mock-fail-first / --mock-oom-above):
  slot_value   value = slot × 0.1 instead of 0 (lets a test see which slot answered)
  fail_first   the first N infer() calls raise RuntimeError
  oom_above    batches larger than this raise a CUDA-style "out of memory" error (tests the split-and-retry path)
  hid          the mock has a hidden-card head: requests with OBS_FLAG_HID get extra = mock_hid_logits(obs) (nE*2
               floats, a function of each row's card index); without it they get none (a model without the head)

Slots: 0, 1 and 2 always answer (the mock has no files); slot 3 (the anchor) answers only when the run has
ckpt/anchor.pt (or `anchor=True`) and slot 4 (the panel net) only with ckpt/panel.pt (or `panel=True`), as in the
torch backend. Any other slot is an error (SlotNotLoaded), never another slot's answer. Advertised slots: 5 with the
panel net, else 4 with the anchor, else 3.
"""
from __future__ import annotations

from pathlib import Path

import numpy as np

from .checkpoints import ANCHOR_FILE, PANEL_FILE, SLOT_ANCHOR, SLOT_PANEL, SlotNotLoaded
from .wire import Obs


def mock_hid_logits(o: Obs) -> np.ndarray:
    """The mock head's logits (nE*2, row-major): hand ((idx % 5) - 2), facedown ((idx % 3) - 1) of each row's card index."""
    idx = o.card_idx.astype(np.int64)
    return np.stack([(idx % 5) - 2.0, (idx % 3) - 1.0], axis=1).astype(np.float32).reshape(-1)


class MockBackend:
    name = "mock"
    device = "mock"

    def __init__(self, value: float = 0.0, noise: float = 0.0, seed: int = 0, slot_value: bool = False,
                 fail_first: int = 0, oom_above: int = 0, run_dir: str | Path | None = None, anchor: bool | None = None,
                 hid: bool = False, panel: bool | None = None):
        self.value = value
        self.noise = noise
        self.rng = np.random.default_rng(seed)
        self.step = 0
        self.run_dir = Path(run_dir) if run_dir is not None else None
        self.anchor_forced = anchor
        self.panel_forced = panel
        self.slot_steps: dict[int, int] = {0: 0, 1: 0, 2: 0}
        self.maybe_reload()
        self.slot_value = slot_value
        self.fail_left = fail_first
        self.oom_above = oom_above
        self.hid = hid
        self.calls = 0

    @property
    def n_slots(self) -> int:
        return 5 if SLOT_PANEL in self.slot_steps else 4 if SLOT_ANCHOR in self.slot_steps else 3

    def infer(self, batch: list[Obs]) -> list[tuple]:
        self.calls += 1
        slot = batch[0].slot
        if slot not in self.slot_steps:
            raise SlotNotLoaded(f"slot {slot} has no model loaded (mock backend; slots {sorted(self.slot_steps)})"
                                + (" (no ckpt/anchor.pt: set eval.anchor)" if slot == SLOT_ANCHOR else
                                   " (no ckpt/panel.pt: set eval.panel.net)" if slot == SLOT_PANEL else ""))
        if self.fail_left > 0:
            self.fail_left -= 1
            raise RuntimeError("mock backend: injected failure")
        if self.oom_above and len(batch) > self.oom_above:
            raise RuntimeError(f"CUDA out of memory. Tried to allocate (mock, batch {len(batch)} > {self.oom_above})")
        out = []
        for o in batch:
            logits = np.zeros(o.n_a, np.float32)
            if self.noise:
                logits += self.rng.normal(0, self.noise, o.n_a).astype(np.float32)
            v = o.slot * 0.1 if self.slot_value else self.value
            out.append((v, logits, mock_hid_logits(o)) if self.hid and o.want_hid else (v, logits))
        return out

    def on_oom(self) -> None:
        pass

    def maybe_reload(self) -> None:
        for slot, fname, forced in ((SLOT_ANCHOR, ANCHOR_FILE, self.anchor_forced), (SLOT_PANEL, PANEL_FILE, self.panel_forced)):
            has = forced if forced is not None else bool(self.run_dir is not None and (self.run_dir / "ckpt" / fname).exists())
            if has:
                self.slot_steps.setdefault(slot, 0)
