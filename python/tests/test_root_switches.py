"""search.sameWorlds / search.spendBudget / search.qShrink (2026-12-23, src/ai/selfplay/mcts.ts): config keys only.
Absent from resolved.json unless set (so a run that does not name them resolves exactly as before), inherited by
evalSearch, and type-checked."""
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from riftzero.config import load_config, resolve  # noqa: E402

KEYS = ("sameWorlds", "spendBudget", "qShrink")


def test_absent_unless_set(tmp_path):
    cfg_file = ROOT / "config" / "train-epyc-3.yaml"
    base = {"run": {"runsDir": str(tmp_path)}}
    r = resolve(load_config(cfg_file, base))
    for k in KEYS:
        assert k not in r["search"] and k not in r["evalSearch"]
    s = resolve(load_config(cfg_file, {**base, "search": {"sameWorlds": True, "spendBudget": True, "qShrink": 2}}))
    for sc in (s["search"], s["evalSearch"]):                    # evalSearch inherits them
        assert sc["sameWorlds"] is True and sc["spendBudget"] is True and sc["qShrink"] == 2
    e = resolve(load_config(cfg_file, {**base, "evalSearch": {"qShrink": 0.5}}))
    assert "qShrink" not in e["search"] and e["evalSearch"]["qShrink"] == 0.5
    # nothing else in the resolved search moves when they are set
    for k in r["search"]:
        assert s["search"][k] == r["search"][k]


def test_types(tmp_path):
    cfg_file = ROOT / "config" / "train-epyc-3.yaml"
    base = {"run": {"runsDir": str(tmp_path)}}
    for key in ("sameWorlds", "spendBudget"):
        for bad in (1, "true", 0.5, None):
            with pytest.raises(ValueError, match=key):
                resolve(load_config(cfg_file, {**base, "search": {key: bad}}))
    for bad in (-1, True, "2", float("nan"), None):
        with pytest.raises(ValueError, match="qShrink"):
            resolve(load_config(cfg_file, {**base, "evalSearch": {"qShrink": bad}}))


def test_eval_cache(tmp_path):
    """selfplay.evalCache: absent from resolved.json unless set; the other selfplay keys are written as before."""
    cfg_file = ROOT / "config" / "train-epyc-3.yaml"
    base = {"run": {"runsDir": str(tmp_path)}}
    r = resolve(load_config(cfg_file, base))
    assert r["selfplay"] == {"recordAux": True, "recordHidden": True}
    s = resolve(load_config(cfg_file, {**base, "selfplay": {"evalCache": 4096}}))
    assert s["selfplay"] == {"recordAux": True, "recordHidden": True, "evalCache": 4096}
    plain = ROOT / "config" / "train.yaml"
    assert "selfplay" not in resolve(load_config(plain, base))
    assert resolve(load_config(plain, {**base, "selfplay": {"evalCache": 512}}))["selfplay"] == {"evalCache": 512}
    for bad in (-1, True, 1.5, "4096"):
        with pytest.raises(ValueError, match="evalCache"):
            resolve(load_config(cfg_file, {**base, "selfplay": {"evalCache": bad}}))
