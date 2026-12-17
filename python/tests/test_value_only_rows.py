"""Value-only rows (selfplay.opponents.bestValueTargets): an all-zero policy target. With train.policyLossValidRows the
policy CE is averaged over the rows that have a target; held-out / fresh scoring skips them (exploit-1 diagnosis)."""
import sys
from pathlib import Path

import pytest
import torch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from riftzero.config import load_config, resolve  # noqa: E402
from riftzero.train import LossOpts, compute_losses, summarize_scores  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]


def _batch(pi):
    pi = torch.tensor(pi, dtype=torch.float32)
    return {"pi": pi, "action_mask": torch.ones_like(pi, dtype=torch.bool), "z": torch.tensor([1.0, -1.0, 1.0]),
            "q": torch.zeros(3)}


def test_policy_loss_over_valid_rows_only():
    torch.manual_seed(0)
    logits, value = torch.randn(3, 4), torch.zeros(3)
    full = _batch([[0.5, 0.5, 0, 0], [0, 0, 1.0, 0], [0.25, 0.25, 0.25, 0.25]])
    with_empty = _batch([[0.5, 0.5, 0, 0], [0, 0, 0, 0], [0.25, 0.25, 0.25, 0.25]])
    off, on = LossOpts({"valueWeight": 1.0}), LossOpts({"valueWeight": 1.0, "policyLossValidRows": True})
    # every row has a target: the switch changes nothing
    assert torch.allclose(compute_losses(value, logits, None, full, off)["pi"], compute_losses(value, logits, None, full, on)["pi"])
    # an empty row: off = diluted by the batch size, on = the mean over the two rows that have a target
    ce = -(with_empty["pi"] * torch.log_softmax(logits, -1)).sum(-1)
    assert torch.allclose(compute_losses(value, logits, None, with_empty, off)["pi"], ce.sum() / 3)
    assert torch.allclose(compute_losses(value, logits, None, with_empty, on)["pi"], ce.sum() / 2)
    # the value loss still uses every row
    assert torch.allclose(compute_losses(value, logits, None, with_empty, on)["v"], torch.tensor(1.0))


def test_held_out_policy_ce_skips_rows_without_target():
    V, Z = torch.zeros(4), torch.tensor([1.0, -1.0, 1.0, -1.0])
    CE = torch.tensor([1.0, float("nan"), 3.0, float("nan")])
    s = summarize_scores(V, Z, CE, None, stages=False)
    assert s["held_pi_ce"] == pytest.approx(2.0) and s["held_v_mse"] == pytest.approx(1.0) and s["held_n"] == 4


def test_best_value_targets_needs_valid_rows_loss():
    cfg = load_config(ROOT / "config" / "exploit-1.yaml")
    cfg["selfplay"]["opponents"]["bestValueTargets"] = True
    cfg["train"]["policyLossValidRows"] = False
    with pytest.raises(ValueError, match="policyLossValidRows"):
        resolve(cfg)
    cfg["train"]["policyLossValidRows"] = True
    assert resolve(cfg)["opponents"]["bestValueTargets"] is True
    e3 = resolve(load_config(ROOT / "config" / "train-epyc-3.yaml"))
    assert "bestValueTargets" not in e3["opponents"]
