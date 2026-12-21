"""Checkpoint files of a run (runs/<name>/ckpt/). No torch import at module level.

  step_<N>.pt   full checkpoint (model + optimizer + scheduler + counters), kept for the last train.keepCheckpoints.
                "model" is always the weights to serve; with weight averaging (train.emaDecay > 0) that is the average,
                and "model_raw" holds the trained weights (the optimizer's), "ema" = {decay, updates}
  latest.pt     copy of the newest step_<N>.pt (what inference slot 0 serves)
  best.pt       the best model so far (eval gating; equals the first checkpoint until gating promotes another)
  eval.pt       the checkpoint being evaluated, pinned (inference slot 2) so an eval plays one fixed set of weights
                while the trainer keeps publishing latest.pt; eval_step.txt holds its step
  step.txt      newest step number (workers read it for cap annealing)
  anchor.pt     a frozen eval opponent (inference slot 3, eval opponent `epyc2`/`anchor`): copied once from
                eval.anchor at run start by install_anchor() and never rewritten
  panel.pt      a second frozen eval opponent (inference slot 4, eval opponent `panel`): copied once from
                eval.panel.net, same rules. Slots 3 and 4 are eval-only: self-play asks for slots 0 and 1, so neither
                frozen net can be a training opponent
All writes go to a temporary name first and are renamed into place, so readers never see half a file.
"""
from __future__ import annotations

import hashlib
import os
import re
import shutil
from pathlib import Path

# inference slots: (slot, file in ckpt/). Slot 3 is the anchor (spec §3.5), slot 4 the panel net (eval.panel);
# client.ts mirrors the numbers.
SLOT_LATEST, SLOT_BEST, SLOT_EVAL, SLOT_ANCHOR, SLOT_PANEL = 0, 1, 2, 3, 4
SLOT_FILES = ((SLOT_LATEST, "latest.pt"), (SLOT_BEST, "best.pt"), (SLOT_EVAL, "eval.pt"), (SLOT_ANCHOR, "anchor.pt"),
              (SLOT_PANEL, "panel.pt"))
ANCHOR_FILE = "anchor.pt"
PANEL_FILE = "panel.pt"


class SlotNotLoaded(LookupError):
    """A request named an inference slot that has no model loaded (answered with an error frame, never with another
    slot's weights: an anchor match must not silently become a mirror match)."""


def ckpt_dir(run_dir: str | Path) -> Path:
    d = Path(run_dir) / "ckpt"
    d.mkdir(parents=True, exist_ok=True)
    return d


def list_steps(run_dir: str | Path) -> list[int]:
    out = []
    for p in ckpt_dir(run_dir).glob("step_*.pt"):
        m = re.match(r"step_(\d+)\.pt$", p.name)
        if m:
            out.append(int(m.group(1)))
    return sorted(out)


def atomic_copy(src: Path, dst: Path) -> None:
    tmp = dst.with_name(dst.name + ".tmp")
    shutil.copyfile(src, tmp)
    os.replace(tmp, dst)


def pin_eval(run_dir: str | Path, step: int) -> None:
    """Copy step_<step>.pt to eval.pt (served as slot 2) for an evaluation of exactly that checkpoint."""
    d = ckpt_dir(run_dir)
    atomic_copy(d / f"step_{step}.pt", d / "eval.pt")
    (d / "eval_step.txt").write_text(str(step))


def eval_step(run_dir: str | Path) -> int | None:
    p = ckpt_dir(run_dir) / "eval_step.txt"
    return int(p.read_text().strip()) if p.exists() else None


def has_weights(run_dir: str | Path, step: int) -> bool:
    d = ckpt_dir(run_dir)
    return (eval_step(run_dir) == step and (d / "eval.pt").exists()) or (d / f"step_{step}.pt").exists()


def promote_best(run_dir: str | Path, step: int) -> bool:
    """Make the weights of `step` the best model. Prefers the pinned eval.pt when it holds that step (those are the
    weights that were evaluated), else step_<step>.pt. Returns False (and changes nothing) if neither exists any more."""
    d = ckpt_dir(run_dir)
    src = None
    if eval_step(run_dir) == step and (d / "eval.pt").exists():
        src = d / "eval.pt"
    elif (d / f"step_{step}.pt").exists():
        src = d / f"step_{step}.pt"
    if src is None:
        print(f"[ckpt] weights of step {step} are gone (pruned); best.pt not changed", flush=True)
        return False
    atomic_copy(src, d / "best.pt")
    (d / "best_step.txt").write_text(str(step))
    return True


def best_step(run_dir: str | Path) -> int | None:
    p = ckpt_dir(run_dir) / "best_step.txt"
    return int(p.read_text().strip()) if p.exists() else None


def _sha256(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def install_frozen(run_dir: str | Path, src: str | Path, fname: str = ANCHOR_FILE, key: str = "eval.anchor") -> Path:
    """Copy a frozen eval checkpoint to ckpt/<fname> once (anchor.pt = slot 3, panel.pt = slot 4). Never rewritten: an
    existing file with the same bytes is kept as it is (no mtime change, so servers do not reload it); one with other
    bytes is an error (a run's frozen opponent must not change; remove the file by hand to change it deliberately)."""
    src = Path(src)
    if not src.is_file():
        raise FileNotFoundError(f"{key}: {src} does not exist")
    dst = ckpt_dir(run_dir) / fname
    if dst.exists():
        if _sha256(dst) != _sha256(src):
            raise RuntimeError(f"{dst} exists and differs from {key} {src}; a run's frozen eval opponent never changes "
                               f"(delete ckpt/{fname} by hand to replace it deliberately)")
        return dst
    atomic_copy(src, dst)
    return dst


def install_anchor(run_dir: str | Path, src: str | Path) -> Path:
    """install_frozen for the anchor: ckpt/anchor.pt, inference slot 3."""
    return install_frozen(run_dir, src, ANCHOR_FILE, "eval.anchor")
