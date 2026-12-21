"""The offline harness for step S8 of the 2026-12-21 review (python/riftzero/abtrain.py, score.py, config/ab-arms-s8.yaml):

- thin_records: S8's arms B1 (a random half of the positions of every game) and B2 (half the games, all their
  positions); reproducible, order kept, the same share on average;
- arm keys: `ref` compares without inheriting; keepPositions / keepGames validated;
- the harness end to end on a small bundle: B1 and B2 take about half the baseline's steps and are compared with each
  other; the window is scaled with the kept share;
- the hidden-card loss is trained in the harness (an epyc-3 bundle has train.hidWeight 0.2: before, its first step
  raised), and the E1 arm (hidWeight 0) leaves the head alone;
- rules S and T, and the validity gap on unseen value error;
- the arms file itself: the review's ten arms, each one change, no deck weights;
- tools/make-ab-bundle.sh --shards-dir.
CPU only, synthetic schema and shards."""
from __future__ import annotations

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
import test_train_options as T  # noqa: E402
from riftzero.abtrain import keep_fraction, load_arms, resolve_arm, thin_records  # noqa: E402
from riftzero.dataset import Record  # noqa: E402
from riftzero.score import RULES, VALIDITY_V_MSE, apply_rule  # noqa: E402

S8 = ROOT / "config" / "ab-arms-s8.yaml"


# ---------------------------------------------------------------------------------------------------------------------
# thin_records
# ---------------------------------------------------------------------------------------------------------------------

def games(sizes: list[int], first_id: int = 100) -> list[Record]:
    """Records of whole games in order; z = position number within the file, q = the game's id."""
    out, k = [], 0
    for g, n in enumerate(sizes):
        for _ in range(n):
            out.append(Record(frame=b"", z=float(k), q=float(first_id + g), pi=np.zeros(1, np.float32), game_id=first_id + g))
            k += 1
    return out


def by_game(recs) -> dict[int, list[int]]:
    out: dict[int, list[int]] = {}
    for r in recs:
        out.setdefault(r.game_id, []).append(int(r.z))
    return out


def test_keep_games_keeps_whole_games():
    rng = np.random.default_rng(0)
    sizes = [int(x) for x in rng.integers(10, 60, size=400)]
    recs = games(sizes)
    kept = thin_records(recs, "w001-1-00001.rfs", 7, keep_games=0.5)
    full, got = by_game(recs), by_game(kept)
    assert all(got[g] == full[g] for g in got)                            # a kept game keeps every position, in order
    assert 0.42 < len(got) / len(full) < 0.58                              # about half the games ...
    assert 0.40 < len(kept) / len(recs) < 0.60                             # ... and so about half the positions
    assert [r.z for r in kept] == sorted(r.z for r in kept)
    # reproducible; another file or seed draws other games; the order the files are read in plays no part
    assert [r.z for r in thin_records(recs, "w001-1-00001.rfs", 7, keep_games=0.5)] == [r.z for r in kept]
    assert by_game(thin_records(recs, "w002-1-00001.rfs", 7, keep_games=0.5)).keys() != got.keys()
    assert by_game(thin_records(recs, "w001-1-00001.rfs", 8, keep_games=0.5)).keys() != got.keys()


def test_keep_positions_keeps_a_share_of_every_game():
    rng = np.random.default_rng(1)
    sizes = [int(x) for x in rng.integers(1, 60, size=400)]
    recs = games(sizes)
    kept = thin_records(recs, "w001-1-00001.rfs", 7, keep_positions=0.5)
    full, got = by_game(recs), by_game(kept)
    for g, pos in full.items():
        k = len(got.get(g, []))
        assert k in (len(pos) // 2, (len(pos) + 1) // 2), (g, len(pos), k)   # half, rounded up or down
        assert got.get(g, []) == sorted(got.get(g, [])) and set(got.get(g, [])) <= set(pos)
    assert len(kept) / len(recs) == pytest.approx(0.5, abs=0.02)             # odd games round up or down at random
    assert any(len(got.get(g, [])) * 2 < len(p) for g, p in full.items()) and any(len(got.get(g, [])) * 2 > len(p) for g, p in full.items())
    # not always the same half: positions kept differ from game to game
    assert len({tuple(i - p[0] for i in got[g]) for g, p in full.items() if len(p) == 20 and g in got}) > 1
    # both keys together: a quarter; a share of 1 is the list itself
    both = thin_records(recs, "w001-1-00001.rfs", 7, keep_positions=0.5, keep_games=0.5)
    assert 0.18 < len(both) / len(recs) < 0.32
    assert thin_records(recs, "x.rfs", 7) is recs and thin_records(recs, "x.rfs", 7, 1.0, 1.0) is recs


def test_thinning_needs_game_ids_and_valid_shares():
    v1 = [Record(frame=b"", z=0.0, q=0.0, pi=np.zeros(1, np.float32))]       # a version-1 record: game_id -1
    with pytest.raises(SystemExit, match="need the shard v2 game ids"):
        thin_records(v1, "a.rfs", 1, keep_games=0.5)
    assert thin_records(v1, "a.rfs", 1) is v1
    assert keep_fraction({}, "keepGames") == 1.0 and keep_fraction({"keepGames": 0.5}, "keepGames") == 0.5
    for bad in (0, -0.5, 1.5, "half", True):
        with pytest.raises(SystemExit, match="keepPositions must be a number in"):
            keep_fraction({"keepPositions": bad}, "keepPositions")


# ---------------------------------------------------------------------------------------------------------------------
# arms
# ---------------------------------------------------------------------------------------------------------------------

def test_ref_compares_without_inheriting():
    arms = {"defaults": {"start": "resume"}, "arms": {
        "baseline": {}, "B1": {"keepPositions": 0.5}, "B2": {"keepGames": 0.5, "ref": "B1"},
        "A1": {"train": {"valueSampleFrac": 0.25}}, "D1": {"train": {"maxSampleReuse": 3}, "ref": "A1", "rule": "T"},
        "child": {"base": "B2", "train": {"lr": 1}}, "bad": {"ref": "nope"}}}
    b2 = resolve_arm(arms, "B2", None)
    assert b2["reference_arm"] == "B1" and b2["keepGames"] == 0.5 and "keepPositions" not in b2   # compared with B1, not built on it
    d1 = resolve_arm(arms, "D1", None)
    assert d1["reference_arm"] == "A1" and d1["train"] == {"maxSampleReuse": 3} and d1["rule"] == "T"
    assert resolve_arm(arms, "B1", None)["reference_arm"] == "baseline"
    # an arm built on B2 inherits its settings but not its `ref`
    c = resolve_arm(arms, "child", None)
    assert c["keepGames"] == 0.5 and c["reference_arm"] == "B2" and "ref" not in {k for k in c if k == "ref" and c[k] == "B1"}
    with pytest.raises(SystemExit, match="ref 'nope' is not an arm"):
        resolve_arm(arms, "bad", None)


def test_s8_arms_file_is_the_reviews_table():
    arms = load_arms(S8)
    a = arms["arms"]
    assert list(a) == ["baseline", "A1_vsf025", "A2_q05", "B1_half_positions", "B2_half_games", "A3_vsf025_q05", "C1_lr3e5",
                       "C2_lr2e4", "E1_hid0", "D1_reuse3_vsf0125"]
    spec = {n: resolve_arm(arms, n, None) for n in a}
    one = lambda n: {k: v for k, v in spec[n].items() if k in ("train", "keepPositions", "keepGames")}   # noqa: E731
    assert one("baseline") == {}                                                     # A0: nothing changed
    assert one("A1_vsf025") == {"train": {"valueSampleFrac": 0.25}}
    assert one("A2_q05") == {"train": {"valueTargetQ": 0.5}}
    assert one("B1_half_positions") == {"keepPositions": 0.5} and one("B2_half_games") == {"keepGames": 0.5}
    assert one("A3_vsf025_q05") == {"train": {"valueSampleFrac": 0.25, "valueTargetQ": 0.5}}
    assert one("C1_lr3e5") == {"train": {"schedule": "constant", "lr": 3.0e-5}}
    assert one("C2_lr2e4") == {"train": {"schedule": "constant", "lr": 2.0e-4}}
    assert one("E1_hid0") == {"train": {"hidWeight": 0.0}}
    assert one("D1_reuse3_vsf0125") == {"train": {"maxSampleReuse": 3, "valueSampleFrac": 0.125}}
    # every arm continues as the live trainer did and replays the games in order
    assert all(s["start"] == "resume" and s["sampling"] == "stream" for s in spec.values())
    # who is compared with whom, and by which rule
    assert {n: s["reference_arm"] for n, s in spec.items()} == {
        "baseline": None, "A1_vsf025": "baseline", "A2_q05": "baseline", "B1_half_positions": "baseline", "B2_half_games": "B1_half_positions",
        "A3_vsf025_q05": "baseline", "C1_lr3e5": "baseline", "C2_lr2e4": "baseline", "E1_hid0": "baseline", "D1_reuse3_vsf0125": "A1_vsf025"}
    assert {n: s.get("rule") for n, s in spec.items() if s.get("rule")} == {
        "A1_vsf025": "S", "A2_q05": "S", "A3_vsf025_q05": "S", "E1_hid0": "S", "D1_reuse3_vsf0125": "T"}
    # the first five run first (scripts/ab-train.sh --stages 1), the rest in stage 2
    assert [n for n, x in a.items() if str(x["stage"]) == "1"] == list(a)[:5] and all(str(x["stage"]) == "2" for x in list(a.values())[5:])
    # nothing about which decks are practised: no deck weights, no deck keys at all (Jonathon, 2026-12-21: even practice).
    # The file has arms and defaults only, an arm can only carry the harness's own keys, and those have no deck setting
    import yaml
    from riftzero.abtrain import ARM_KEYS
    raw = yaml.safe_load(S8.read_text())
    assert set(raw) == {"defaults", "arms"} and set(raw["defaults"]) == {"start", "sampling"}
    assert all(set(x) <= ARM_KEYS for x in raw["arms"].values()) and not any("deck" in k.lower() for k in ARM_KEYS)
    assert not any("deck" in k.lower() or k == "weights" for s in spec.values() for sec in ("train", "model") for k in (s.get(sec) or {}))
    # the settings the arms change are trainer keys the defaults know
    from riftzero.config import DEFAULTS
    assert all(k in DEFAULTS["train"] for s in spec.values() for k in (s.get("train") or {}))


def _cmp(v_mse, v_ci, pi_ce, pi_ci=(0.0, 0.0)):
    return {"v_mse": {"diff": v_mse, "diff_ci": list(v_ci)}, "pi_ce": {"diff": pi_ce, "diff_ci": list(pi_ci)}}


def test_rules_s_and_t():
    assert VALIDITY_V_MSE == 0.005 and "0.010" in RULES["S"] and "0.005" in RULES["T"]
    ok = apply_rule("S", _cmp(-0.012, (-0.02, -0.004), 0.002), {}, {}, None, None)
    assert ok["pass"] and all(ok["checks"].values()) and set(ok["checks"]) == {"v_mse -0.010", "v_mse interval < 0", "pi_ce <= +0.003"}
    assert not apply_rule("S", _cmp(-0.009, (-0.02, -0.001), 0.0), {}, {}, None, None)["pass"]      # not 0.010 better
    assert not apply_rule("S", _cmp(-0.012, (-0.03, 0.001), 0.0), {}, {}, None, None)["pass"]       # interval reaches 0
    assert not apply_rule("S", _cmp(-0.012, (-0.02, -0.004), 0.004), {}, {}, None, None)["pass"]    # policy worse by > 0.003
    t = apply_rule("T", _cmp(0.001, (-0.002, 0.004), -0.006), {}, {}, None, None)
    assert t["pass"] and set(t["checks"]) == {"pi_ce -0.005", "v_mse not above the reference"}
    assert not apply_rule("T", _cmp(0.001, (-0.002, 0.004), -0.004), {}, {}, None, None)["pass"]    # policy not 0.005 better
    assert not apply_rule("T", _cmp(0.006, (0.001, 0.011), -0.006), {}, {}, None, None)["pass"]     # value clearly worse


# ---------------------------------------------------------------------------------------------------------------------
# the harness end to end: B1 and B2
# ---------------------------------------------------------------------------------------------------------------------

ARMS_B = """
defaults: {start: resume, sampling: stream}
arms:
  baseline: {stage: 1}
  B1: {stage: 1, keepPositions: 0.5}
  B2: {stage: 1, keepGames: 0.5, ref: B1}
  A1: {stage: 1, rule: S, train: {valueSampleFrac: 0.25}}
"""


@pytest.mark.skipif(not E.HAS_WP3, reason="needs tools/backfill-aux.py's shard v2 game ids (epyc-3 model)")
def test_harness_runs_the_sampling_arms(tmp_path, monkeypatch, capsys):
    from riftzero import score
    from riftzero.score import bundle_files, read_records
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    bundle = E.make_bundle(tmp_path / "bundle", backfill=True)             # shard v2: every record has its game id
    arms = tmp_path / "arms.yaml"
    arms.write_text(ARMS_B)
    score.main(["--bundle", str(bundle), "--ckpt", str(bundle / "live.pt"), "--name", "live", "--cpu", "--train-sample", "60"])
    for a in ("baseline", "B1", "B2", "A1"):
        E._abtrain(bundle, arms, a)
    out = capsys.readouterr().out
    ab = bundle / "ab"
    info = {a: json.loads((ab / "arms" / f"{a}.json").read_text()) for a in ("baseline", "B1", "B2", "A1")}
    n_train = sum(len(read_records(f)) for f in bundle_files(bundle, "train"))
    n_all = n_train + sum(len(read_records(f)) for f in bundle_files(bundle, "pre"))
    assert info["baseline"]["positions"] == n_train and "thinned" not in info["baseline"]
    for a, key in (("B1", "keepPositions"), ("B2", "keepGames")):
        th = info[a]["thinned"]
        assert th[key] == 0.5 and th["read"] == n_all                       # the pre-window is thinned too
        assert 0.3 < th["kept"] / th["read"] < 0.7
        assert info[a]["positions"] < 0.75 * n_train                        # fewer positions arrive ...
        assert info[a]["steps"] == int(1.5 * info[a]["positions"] // 16)    # ... and the steps follow them (the live pacing rule)
        assert info[a]["steps"] < info["baseline"]["steps"]
    assert "B1: kept" in out and "keeping 0.5 of the games" in out
    # the unseen test set is never thinned: every arm is scored on the same positions
    n_test = sum(len(read_records(f)) for f in bundle_files(bundle, "test"))
    for a in ("baseline", "B1", "B2", "A1"):
        assert len(score.load_scores(ab, a)["test"]["v"]) == n_test
    res = score.run_summary(ab, reps=200)
    assert res["arms"]["B2"]["ref"] == "B1" and res["arms"]["B1"]["ref"] == "baseline"
    assert "decision" not in res["arms"]["B2"] and res["arms"]["A1"]["decision"]["rule"] == "S"
    assert set(res["arms"]["A1"]["decision"]["checks"]) == {"v_mse -0.010", "v_mse interval < 0", "pi_ce <= +0.003"}
    # the validity block reports S8's own bar beside the interval check
    v = res["validity"]
    assert set(v["checks"]) == {"v_corr", "pi_ce"} and v["v_mse_within"] == (abs(v["v_mse_gap"]) <= 0.005)
    assert v["v_mse_gap"] == pytest.approx(v["baseline"]["v_mse"] - v["live"]["v_mse"])
    assert "Unseen value error, baseline minus live" in (ab / "summary.md").read_text() and "S8 value rule" in (ab / "summary.md").read_text()


# ---------------------------------------------------------------------------------------------------------------------
# the hidden-card loss in the harness
# ---------------------------------------------------------------------------------------------------------------------

def _hid_bundle(tmp_path: Path) -> Path:
    """A bundle whose config trains the hidden-card head (train.hidWeight 0.5, model.hid 2), like an epyc-3 bundle: a
    short real trainer run gives init.pt / live.pt; its shards (trailer v2 with hidden-card labels) are split up."""
    from test_hidden_head import _hid_run
    rd = _hid_run(tmp_path, "run", {"hidWeight": 0.5, "holdoutEvery": 0})
    T.run_trainer(rd, 3)
    b = tmp_path / "bundle"
    for part in ("pre", "train", "test"):
        (b / "shards" / part).mkdir(parents=True)
    files = sorted((rd / "shards").glob("*.rfs"))
    for i, f in enumerate(files):
        shutil.copyfile(f, b / "shards" / ("pre" if i < 10 else "train" if i < 50 else "test") / f.name)
    for f in ("config.json", "schema.json", "card_static.f32"):
        shutil.copyfile(rd / f, b / f)
    shutil.copyfile(rd / "ckpt" / "latest.pt", b / "init.pt")
    shutil.copyfile(rd / "ckpt" / "latest.pt", b / "live.pt")
    return b


def test_hidden_card_loss_is_trained_in_the_harness(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    bundle = _hid_bundle(tmp_path)
    cfg = json.loads((bundle / "config.json").read_text())
    assert cfg["train"]["hidWeight"] == 0.5 and cfg["model"]["hid"] == 2
    arms = tmp_path / "arms.yaml"
    arms.write_text("defaults: {start: resume, sampling: stream}\narms:\n  baseline: {}\n  E1: {rule: S, train: {hidWeight: 0.0}}\n")
    # before 2026-12-21 this raised at the first step: "train.hidWeight > 0 but the batches carry no hidden-card targets"
    E._abtrain(bundle, arms, "baseline", "--max-steps", "12")
    assert "hidden-card loss x0.5" in capsys.readouterr().out
    E._abtrain(bundle, arms, "E1", "--max-steps", "12")
    init = torch.load(bundle / "init.pt", weights_only=False)
    base = torch.load(bundle / "ab" / "ckpt" / "baseline.pt", weights_only=False)
    e1 = torch.load(bundle / "ab" / "ckpt" / "E1.pt", weights_only=False)
    assert base["ab"]["steps"] == e1["ab"]["steps"] == 12
    head = [k for k in init["model"] if k.startswith("hid_head.")]
    assert head

    def moved(ck):
        return sum(float((ck["model"][k] - init["model"][k]).abs().sum()) for k in head)
    assert moved(base) > 0                                  # the baseline keeps training the head, as the live trainer does
    assert moved(e1) == 0                                   # E1: no hidden-card term, so no gradient reaches the head
    trunk = [k for k in init["model"] if not k.startswith("hid_head.")]
    assert any(not torch.equal(base["model"][k], e1["model"][k]) for k in trunk)   # and the rest of the net trains differently
    # both arms are scored (the scoring forward does not need the head's labels)
    for a in ("baseline", "E1"):
        assert (bundle / "ab" / f"{a}.npz").exists()


# ---------------------------------------------------------------------------------------------------------------------
# tools/make-ab-bundle.sh --shards-dir
# ---------------------------------------------------------------------------------------------------------------------

@pytest.mark.skipif(shutil.which("bash") is None, reason="needs bash")
def test_bundle_from_a_shard_archive(tmp_path):
    """The run keeps only its newest shard files; the archive (hard links: same names, same times) has the whole span."""
    from test_holdout_ledger import _fake_run
    run, names, now = _fake_run(tmp_path, [30], None)
    archive = tmp_path / "archive"
    archive.mkdir()
    for n, _t in names:
        os.link(run / "shards" / n, archive / n)
    for n, t in names:                                         # the run pruned everything older than an hour
        if t < now - 1.0 * 3600 - 1:
            (run / "shards" / n).unlink()
    cmd = ["bash", str(ROOT / "tools" / "make-ab-bundle.sh"), str(run), "--train-hours", "2", "--pre-hours", "2", "--no-tar",
           "--start-margin-hours", "1"]
    short = subprocess.run([*cmd, "--out", str(tmp_path / "short")], capture_output=True, text=True, cwd=ROOT)
    assert short.returncode == 0, short.stdout + short.stderr
    full = subprocess.run([*cmd, "--out", str(tmp_path / "full"), "--shards-dir", str(archive)], capture_output=True, text=True, cwd=ROOT)
    assert full.returncode == 0, full.stdout + full.stderr
    a = json.loads((tmp_path / "short" / "ab-fake-300" / "manifest.json").read_text())
    b = json.loads((tmp_path / "full" / "ab-fake-300" / "manifest.json").read_text())
    assert b["shards_dir"] == str(archive) and a["shards_dir"] == str(run / "shards")
    assert a["files"]["pre"] == [] and len(b["files"]["pre"]) >= 1                       # the pre-window is only in the archive
    assert set(a["files"]["train"]) < set(b["files"]["train"]) and set(a["files"]["test"]) <= set(b["files"]["test"])
    in_window = {n for n, t in names if now - 4.2 * 3600 < t <= now}
    got = set(b["files"]["train"]) | set(b["files"]["pre"]) | set(b["files"]["test"])
    assert got <= {n for n, _ in names} and in_window <= got | {n for n, t in names if t <= now - 2.2 * 3600 and n in set(b["files"]["test"])}
    for part in ("train", "pre", "test"):
        assert all((tmp_path / "full" / "ab-fake-300" / "shards" / part / n).exists() for n in b["files"][part])


def test_ab_cpu_hides_the_gpu():
    """AB_CPU=1 must keep every arm off the GPU: --cpu alone only *allows* the CPU when torch sees no GPU, and beside a
    live run the visible GPU is the live run's. The script is read, not run (running it would start an arm)."""
    sh = (ROOT / "scripts" / "ab-train.sh").read_text()
    line = next(x for x in sh.splitlines() if x.startswith('if [ -n "${AB_CPU:-}" ]'))
    assert "CPU=--cpu" in line and 'export CUDA_VISIBLE_DEVICES=""' in line
    # ... before anything is scored or trained
    assert sh.index(line) < sh.index("riftzero.score --bundle") < sh.index("riftzero.abtrain --bundle")
    # the reason it is needed: both entry points take cuda:0 whenever torch can see one
    ab = (ROOT / "python" / "riftzero" / "abtrain.py").read_text()
    sc = (ROOT / "python" / "riftzero" / "score.py").read_text()
    assert 'if torch.cuda.is_available():\n        dev = torch.device("cuda:0")' in ab
    assert 'if torch.cuda.is_available():\n        return torch.device("cuda:0")' in sc
    # and the S8 instructions use it
    runs = [x for x in S8.read_text().splitlines() if "scripts/ab-train.sh" in x and "FORCE=1" in x]
    assert len(runs) == 2 and all("AB_CPU=1" in x for x in runs)
