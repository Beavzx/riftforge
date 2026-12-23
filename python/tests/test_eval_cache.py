"""selfplay.evalCache (2026-12-23): config key only.
Absent from resolved.json unless set (a run that does not name it resolves exactly as before), and type-checked."""
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from riftzero.config import load_config, resolve  # noqa: E402

def test_eval_cache(tmp_path):
    """selfplay.evalCache: absent from resolved.json unless set; the other selfplay keys are written as before."""
    cfg_file = ROOT / "config" / "train-epyc-3.yaml"
    base = {"run": {"runsDir": str(tmp_path)}}
    r = resolve(load_config(cfg_file, base))
    assert r["selfplay"] == {"recordAux": True, "recordHidden": True, "evalCache": 4096}   # on in epyc-3 since restart 1b
    s = resolve(load_config(cfg_file, {**base, "selfplay": {"evalCache": 0}}))
    assert s["selfplay"] == {"recordAux": True, "recordHidden": True}
    plain = ROOT / "config" / "train.yaml"
    assert "selfplay" not in resolve(load_config(plain, base))
    assert resolve(load_config(plain, {**base, "selfplay": {"evalCache": 512}}))["selfplay"] == {"evalCache": 512}
    for bad in (-1, True, 1.5, "4096"):
        with pytest.raises(ValueError, match="evalCache"):
            resolve(load_config(cfg_file, {**base, "selfplay": {"evalCache": bad}}))
