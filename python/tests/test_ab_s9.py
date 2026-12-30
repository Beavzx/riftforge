"""Job S9 (2026-12-27): the arm key `seed` and the shared run (riftzero.abshare).

- `seed` set to the bundle's own seed changes nothing; another seed trains another net (other batches, other
  card-identity dropout draws);
- arms trained together by riftzero.abshare (one window, the same batches) end with the weights, the snapshots and the
  dose log they have when each is trained alone by riftzero.abtrain;
- arms that would not draw the same batches are refused.
CPU only, synthetic schema and shards."""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pytest

torch = pytest.importorskip("torch")

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import test_train_epyc3 as E  # noqa: E402
from test_ab_j3 import weights  # noqa: E402

ARMS = """defaults: {start: resume, sampling: stream}
arms:
  baseline: {stage: 1}
  same: {stage: 1, seed: 4}
  A1: {stage: 1, seed: 9, train: {valueSampleFrac: 0.25}}
  A1_again: {stage: 1, seed: 9, train: {valueSampleFrac: 0.25}}
  A1_other: {stage: 1, seed: 10, train: {valueSampleFrac: 0.25}}
  Q: {stage: 1, seed: 9, ref: A1, train: {valueSampleFrac: 0.25, valueTargetQ: 0.5}}
  H: {stage: 1, seed: 9, ref: A1, train: {valueSampleFrac: 0.125}}
  thin: {stage: 1, seed: 9, keepGames: 0.5}
"""


def snap_weights(d: Path, arm: str) -> dict:
    import hashlib
    out = {}
    for p in sorted((d / "ckpt").glob(f"{arm}@f*.pt")):
        ck = torch.load(p, map_location="cpu", weights_only=False)
        h = hashlib.sha256()
        for k in sorted(ck["model"]):
            h.update(k.encode()); h.update(ck["model"][k].cpu().numpy().tobytes())
        out[p.name] = (h.hexdigest(), ck["step"], ck["ab"]["steps"], ck["ab"]["positions"])
    return out


def bundle_with_dropout(d: Path, cap: int = 0) -> Path:
    b = E.make_bundle(d, backfill=True)
    cfg = json.loads((b / "config.json").read_text())
    cfg["model"]["cardIdDropout"] = 0.1          # as epyc-3: the dropout draws are part of what a seed decides
    cfg["train"]["perPositionCap"] = cap
    (b / "config.json").write_text(json.dumps(cfg))
    return b


def test_seed_key(tmp_path, monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    b = bundle_with_dropout(tmp_path / "b")
    assert json.loads((b / "config.json").read_text())["run"]["seed"] == 4
    arms = tmp_path / "arms.yaml"
    arms.write_text(ARMS)
    for a in ("baseline", "same", "A1", "A1_again", "A1_other"):
        E._abtrain(b, arms, a)
    w = {a: weights(b, a) for a in ("baseline", "same", "A1", "A1_again", "A1_other")}
    assert w["same"] == w["baseline"]            # the bundle's own seed, named: nothing changes
    assert w["A1_again"] == w["A1"]              # one seed, one net
    assert w["A1_other"] != w["A1"]              # another seed, another net
    arms.write_text(ARMS + "  bad: {stage: 1, seed: -1}\n")
    with pytest.raises(SystemExit, match="seed must be"):
        E._abtrain(b, arms, "bad")


@pytest.mark.parametrize("cap", [0, 2])
def test_shared_run_trains_the_same_weights(tmp_path, monkeypatch, cap):
    from riftzero import abshare
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    monkeypatch.setenv("OMP_NUM_THREADS", "1")
    monkeypatch.setenv("MKL_NUM_THREADS", "1")
    b = bundle_with_dropout(tmp_path / "b", cap)
    arms = tmp_path / "arms.yaml"
    arms.write_text(ARMS)
    names = ("A1", "Q", "H")
    for a in names:                               # each arm alone (one thread, as _abtrain sets)
        E._abtrain(b, arms, a, "--dose-log", "--snap-files", "2")
    shared = tmp_path / "shared"
    threads = torch.get_num_threads()
    try:
        rc = abshare.main(["--bundle", str(b), "--arms", str(arms), "--only", ",".join(names), "--out", str(shared), "--threads", "1",
                           "--dose-log", "--snap-files", "2", "--train-sample", "60", "--log-every", "5"])
    finally:
        torch.set_num_threads(threads)
    assert rc == 0
    for a in names:
        alone = torch.load(b / "ab" / "ckpt" / f"{a}.pt", map_location="cpu", weights_only=False)
        both = torch.load(shared / "ckpt" / f"{a}.pt", map_location="cpu", weights_only=False)
        assert sorted(alone["model"]) == sorted(both["model"])
        for k in alone["model"]:
            assert torch.equal(alone["model"][k], both["model"][k]), (a, k)
        assert (alone["step"], alone["ab"]["steps"], alone["ab"]["samples"], alone["ab"]["positions"]) == \
               (both["step"], both["ab"]["steps"], both["ab"]["samples"], both["ab"]["positions"])
        sa, sb = snap_weights(b / "ab", a), snap_weights(shared, a)
        assert sa == sb and len(sa) == 2
        ia, ib = (json.loads((d / "arms" / f"{a}.json").read_text()) for d in (b / "ab", shared))
        assert ia["summary"]["test"]["v_mse"] == ib["summary"]["test"]["v_mse"]
        assert ia["summary"]["test"]["pi_ce"] == ib["summary"]["test"]["pi_ce"]
        assert [s["files"] for s in ib["snapshots"]] == [2, 4]
    assert len({weights(b, a) for a in names}) == 3   # the three arms are three nets
    da, db = np.load(b / "ab" / "dose" / "A1.npz"), np.load(shared / "dose" / "A1.npz")
    assert sorted(da.files) == sorted(db.files)
    for k in da.files:
        assert np.array_equal(da[k], db[k]), k
    assert not (shared / "dose" / "Q.npz").exists()   # one dose log: the arms drew the same positions
    assert not (shared / "ckpt" / "feeder.pt").exists()


def test_shared_run_refuses_arms_with_other_batches(tmp_path, monkeypatch):
    from riftzero import abshare
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    b = bundle_with_dropout(tmp_path / "b")
    arms = tmp_path / "arms.yaml"
    arms.write_text(ARMS)
    for pair in ("A1,A1_other", "A1,thin", "A1,baseline"):
        with pytest.raises(SystemExit, match="cannot share batches"):
            abshare.main(["--bundle", str(b), "--arms", str(arms), "--only", pair, "--out", str(tmp_path / "x"), "--threads", "1"])
