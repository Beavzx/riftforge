"""Job J3 (2026-12-23): the readings added to the offline harness for the S8 run, and the probe scorer.

- abtrain --snap-files / --dose-log change nothing about the training: the trained weights are the same with them on
  or off, also on the capped cold-start path of the window (train.perPositionCap); the dose log adds up;
- tools/make-ab-bundle.sh --link --frozen-apart: hard links, the frozen set apart from the test set, arrival times in
  the manifest;
- riftzero.probe: fixed sets, the unblanked pass equals riftzero.score's numbers, a blank changes only what it names,
  per-game tables add up.
CPU only, synthetic schema and shards."""
from __future__ import annotations

import csv
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest

torch = pytest.importorskip("torch")

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import test_train_epyc3 as E  # noqa: E402

ARMS = """defaults: {start: resume, sampling: stream}
arms:
  baseline: {stage: 1}
  A1: {stage: 1, rule: S, train: {valueSampleFrac: 0.25}}
  B2: {stage: 1, keepGames: 0.5}
"""


def weights(bundle: Path, arm: str) -> str:
    sd = torch.load(bundle / "ab" / "ckpt" / f"{arm}.pt", map_location="cpu", weights_only=False)["model"]
    h = hashlib.sha256()
    for k in sorted(sd):
        h.update(k.encode()); h.update(sd[k].cpu().numpy().tobytes())
    return h.hexdigest()


def with_manifest(bundle: Path) -> Path:
    files = {p: sorted(f.name for f in (bundle / "shards" / p).glob("*.rfs")) for p in ("pre", "train", "test")}
    (bundle / "manifest.json").write_text(json.dumps({"files": files, "t_live": 0.0}))
    return bundle


@pytest.mark.parametrize("cap", [0, 2])
def test_readings_do_not_change_the_training(tmp_path, monkeypatch, cap):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    src = E.make_bundle(tmp_path / "src", backfill=True)
    cfg = json.loads((src / "config.json").read_text())
    cfg["train"]["perPositionCap"] = cap           # 2: the window is below capacity, so every draw goes through the cap
    (src / "config.json").write_text(json.dumps(cfg))
    arms = tmp_path / "arms.yaml"
    arms.write_text(ARMS)
    got = {}
    for tag, extra in (("off", ()), ("on", ("--dose-log", "--snap-files", "2"))):
        b = tmp_path / tag
        shutil.copytree(src, b)
        for a in ("baseline", "A1", "B2"):
            E._abtrain(b, arms, a, *extra)
        got[tag] = {a: weights(b, a) for a in ("baseline", "A1", "B2")}
    assert got["on"] == got["off"]
    on = tmp_path / "on" / "ab"
    for a in ("baseline", "B2"):
        d, j = np.load(on / "dose" / f"{a}.npz"), json.loads((on / "dose" / f"{a}.json").read_text())
        assert int(d["draws"].sum()) == j["samples"] == j["steps"] * j["batch"]
        assert int(d["positions"].sum()) == j["pushed_positions"]
        assert (d["first_step"][d["draws"] > 0] >= d["push_step"][d["draws"] > 0]).all()
        assert (d["last_step"] >= d["first_step"]).all() and (d["first_step"][d["draws"] == 0] == -1).all()
        assert len(j["files"]["train"]) == 6 and set(d["part"].tolist()) == {0, 1}
        if cap:
            assert (d["draws"] <= cap * d["positions"]).all()
    snaps = sorted(p.name for p in (on / "ckpt").glob("baseline@f*.pt"))
    assert snaps == ["baseline@f00002.pt", "baseline@f00004.pt"]          # not after the last file: that is the arm itself
    info = json.loads((on / "arms" / "baseline.json").read_text())
    assert [s["files"] for s in info["snapshots"]] == [2, 4] and info["snapshots"][0]["steps"] < info["steps"]
    ck = torch.load(on / "ckpt" / snaps[0], map_location="cpu", weights_only=False)
    assert ck["ab"]["snapshot"] and ck["step"] == 3 + info["snapshots"][0]["steps"]
    assert not (tmp_path / "off" / "ab" / "dose").exists()


def test_dose_log_needs_stream_sampling(tmp_path, monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    b = E.make_bundle(tmp_path / "b", backfill=True)
    arms = tmp_path / "arms.yaml"
    arms.write_text("defaults: {start: resume, sampling: uniform}\narms:\n  baseline: {stage: 1}\n")
    with pytest.raises(SystemExit, match="stream sampling"):
        E._abtrain(b, arms, "baseline", "--dose-log")


def test_bundle_links_and_keeps_the_frozen_set_apart(tmp_path):
    from test_holdout_ledger import _fake_run
    run, names, now = _fake_run(tmp_path, [30], None)
    (run / "holdout").mkdir(exist_ok=True)
    some = sorted((run / "shards").glob("*.rfs"))[0]
    shutil.copyfile(some, run / "holdout" / "00001-w999-1-00001.rfs")
    cmd = ["bash", str(ROOT / "tools" / "make-ab-bundle.sh"), str(run), "--train-hours", "2", "--pre-hours", "2", "--no-tar",
           "--start-margin-hours", "1"]
    r = subprocess.run([*cmd, "--out", str(tmp_path / "plain")], capture_output=True, text=True, cwd=ROOT)
    assert r.returncode == 0, r.stdout + r.stderr
    r = subprocess.run([*cmd, "--out", str(tmp_path / "linked"), "--link", "--frozen-apart"], capture_output=True, text=True, cwd=ROOT)
    assert r.returncode == 0, r.stdout + r.stderr
    a = json.loads((tmp_path / "plain" / "ab-fake-300" / "manifest.json").read_text())
    b = json.loads((tmp_path / "linked" / "ab-fake-300" / "manifest.json").read_text())
    assert "frozen-00001-w999-1-00001.rfs" in a["files"]["test"] and "frozen" not in a["files"]
    assert b["files"]["frozen"] == ["frozen-00001-w999-1-00001.rfs"] and not any(n.startswith("frozen-") for n in b["files"]["test"])
    assert b["files"]["train"] == a["files"]["train"] and b["files"]["pre"] == a["files"]["pre"]
    assert b["files"]["test"] == [n for n in a["files"]["test"] if not n.startswith("frozen-")]
    assert b["linked"] is True and a["linked"] is False
    d = tmp_path / "linked" / "ab-fake-300" / "shards"
    t = dict(names)
    for part in ("train", "pre", "test"):
        assert len(b["mtime"][part]) == len(b["files"][part])
        for n, mt in zip(b["files"][part], b["mtime"][part]):
            assert os.path.samefile(d / part / n, run / "shards" / n) and abs(mt - t[n]) < 2
    assert (d / "frozen" / "frozen-00001-w999-1-00001.rfs").exists()


def test_probe_scores_sets_and_blanks(tmp_path, monkeypatch, capsys):
    from riftzero import probe, score
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    b = with_manifest(E.make_bundle(tmp_path / "b", backfill=True))
    with pytest.raises(SystemExit, match="sets"):
        probe.main(["score", "--bundle", str(b), "--ckpt", str(b / "live.pt"), "--name", "live"])
    probe.main(["sets", "--bundle", str(b)])
    sets = json.loads((b / "probe" / "sets.json").read_text())
    man = json.loads((b / "manifest.json").read_text())
    assert sets["test"]["files"] == man["files"]["test"] and sets["tw"]["files"] == [man["files"]["train"][3]]
    assert sets["twS"]["files"] == [man["files"]["train"][3]] and sets["pw"]["files"] == [] and sets["frozen"]["files"] == []
    assert sets["twW"]["parent"] == "twS" and sets["testW"]["parent"] == "test"
    with pytest.raises(SystemExit, match="fixed"):
        probe.main(["sets", "--bundle", str(b)])
    probe.main(["score", "--bundle", str(b), "--ckpt", str(b / "live.pt"), "--name", "live", "--sets", "test,tw",
                "--blank", "none,kn,cardid,allid,bf,legend,hand", "--threads", "1", "--batch", "7"])
    score.main(["--bundle", str(b), "--ckpt", str(b / "live.pt"), "--name", "live", "--cpu", "--train-sample", "0"])
    ref = score.load_scores(b / "ab", "live")["test"]
    sc = lambda blank, s="test": np.load(b / "probe" / "scores" / "live" / f"{s}.{blank}.npz")   # noqa: E731
    meta = np.load(b / "probe" / "meta" / "test.npz")
    # the unblanked pass is riftzero.score's pass (same positions, same order)
    np.testing.assert_allclose(sc("none")["v"], ref["v"], atol=2e-5)
    np.testing.assert_allclose(sc("none")["ce"], ref["ce"], atol=2e-5)
    np.testing.assert_array_equal(meta["z"], ref["meta_z"])
    assert int(sc("none")["rows_changed"]) == 0
    # a blank changes the value where it names rows the frames have, and nothing where it names none
    assert int(sc("allid")["rows_changed"]) > int(sc("legend")["rows_changed"]) > 0 and int(sc("bf")["rows_changed"]) > 0
    for blank in ("allid", "legend", "bf", "cardid"):
        assert np.abs(sc(blank)["v"] - sc("none")["v"]).max() > 1e-6, blank
    for blank in ("kn", "hand"):                  # the synthetic schema has no kn:* columns and no hand rows
        assert int(sc(blank)["rows_changed"]) == 0
        np.testing.assert_allclose(sc(blank)["v"], sc("none")["v"], atol=1e-6)
    # which positions S8's thinning arms keep: about half, whole games for B2
    tw = np.load(b / "probe" / "meta" / "tw.npz")
    assert 0 < tw["kept_B1"].sum() < len(tw["z"])
    for g in np.unique(tw["game_id"]):
        assert len(set(tw["kept_B2"][tw["game_id"] == g].tolist())) == 1
    # per-game tables add up to the per-position scores; a second scoring call does nothing
    probe.main(["pergame", "--bundle", str(b)])
    rows = list(csv.DictReader(open(b / "probe" / "pergame" / "live.test.none.csv")))
    assert sum(int(r["positions"]) for r in rows) == len(meta["z"])
    assert sum(float(r["sum_sq_err"]) for r in rows) == pytest.approx(float(((sc("none")["v"] - meta["z"]) ** 2).sum()), rel=1e-4)
    assert len(rows) == len({(int(f), int(g)) for f, g in zip(meta["file_index"], meta["game_id"])})
    assert all(r["z_first_player"] in ("-1", "0", "1") for r in rows)
    capsys.readouterr()
    probe.main(["score", "--bundle", str(b), "--ckpt", str(b / "live.pt"), "--name", "live", "--sets", "test", "--blank", "none,kn"])
    assert "done already" in capsys.readouterr().out
