"""epyc-4 (schema v3, carried on from epyc-3): the run config and tools/run-carry.py (TRAINING.md section 13).

    PYTHONPATH=python .venv/bin/python -m pytest python/tests/test_epyc4_launch.py -q
"""
from __future__ import annotations

import importlib.util
import json
import shutil
import tempfile
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from riftzero.config import DEFAULTS, load_config, resolve  # noqa: E402

spec = importlib.util.spec_from_file_location("run_carry", ROOT / "tools" / "run-carry.py")
RC = importlib.util.module_from_spec(spec)
spec.loader.exec_module(RC)

E3, E4 = ROOT / "config" / "train-epyc-3.yaml", ROOT / "config" / "train-epyc-4.yaml"

# Keys epyc-4 changed at a restart after its launch (each its own restart, gate in the config comment): their
# launch-day values. These tests check the launch config, so they put these back first.
# None: the key was absent at launch.
AFTER_LAUNCH = {
    "train.valueTargetQ": 0.25,  # restart 4a (S9, docs/ai/value-s9-read.md): 0.25 -> 0.5
    "search.sameWorlds": None,  # restart 4b (J11, docs/ai/search-arm-2026-12-29.md): the search arm
    "search.spendBudget": None,
    "search.qShrink": None,
}


def launch_text() -> str:
    text = E4.read_text()
    for key, value in AFTER_LAUNCH.items():
        name = key.split(".")[-1]
        lines = [l for l in text.split("\n") if l.strip().startswith(name + ":")]
        assert len(lines) == 1, key
        indent = lines[0][: len(lines[0]) - len(lines[0].lstrip())]
        if value is None:
            text = text.replace(lines[0] + "\n", "")
        else:
            text = text.replace(lines[0], f"{indent}{name}: {value}")
    return text


def test_epyc4_config_is_epyc3s_with_only_the_carried_on_keys_changed():
    c3 = load_config(E3)
    launch = Path(tempfile.mkdtemp()) / "train-epyc-4.yaml"
    launch.write_text(launch_text())
    c4 = load_config(launch)
    for key, value in AFTER_LAUNCH.items():
        assert RC.flat(load_config(E4))[key] != value, f"{key} is back at its launch value: drop it from AFTER_LAUNCH"
    r = resolve(c4)
    assert r["runName"] == "epyc-4" and r["encoder"] == {"schema": 3}
    f3, f4 = RC.flat(c3), RC.flat(c4)
    changed = {k for k in set(f3) | set(f4) if f3.get(k) != f4.get(k)}
    assert changed <= set(RC.ALLOWED), f"keys that differ from epyc-3's config and are not carried-on keys: {sorted(changed - set(RC.ALLOWED))}"
    # the things the review asked to be equal, by name
    for block in ("env", "search", "evalSearch", "inference", "model", "selfplay", "decks", "telemetry", "harness"):
        assert c4[block] == c3[block], block
    assert c4["train"]["valueSampleFrac"] == c3["train"]["valueSampleFrac"]
    # B1: the learning rate carried on, the turn cap where epyc-3's anneal ended
    t = c4["train"]
    assert t["warmupSteps"] == 1000 and t["lr"] * t["minLrFrac"] == pytest.approx(3.0e-5, rel=1e-6)
    assert t["lr"] <= 6.5e-5, "the learning rate must not go back up towards epyc-3's first 3.0e-4"
    assert c4["caps"]["maxTurns"] == 40 and not c4["caps"].get("maxTurnsAnneal")
    assert r["caps"]["maxTurns"] == 40
    # the start and the frozen nets: all surgered v3 files inside the new run
    assert t["initFrom"] == c4["eval"]["anchor"] == "runs/epyc-4/init/epyc3-final-v3.pt"
    assert c4["eval"]["panel"]["net"] == "runs/epyc-4/init/panel-step199500-v3.pt"
    # the line-up: epyc-3's, plus 40 games against the anchor on the panel's deals
    assert r["eval"]["opponents"] == ["panel", "anchor", "searchai:strong"]
    assert r["eval"]["gamesByOpponent"] == {"panel": 120, "anchor": 40, "searchai:strong": 40}
    assert r["eval"]["panel"]["opponents"] == ["panel", "anchor", "searchai:strong"]
    assert c4["eval"]["atStart"] is True and c4["eval"]["dealSeed"] == c3["eval"]["dealSeed"] and c4["run"]["seed"] == c3["run"]["seed"]


def test_the_learning_rate_never_exceeds_the_rate_epyc3_had_reached():
    torch = pytest.importorskip("torch")  # noqa: F841  (train.py imports it)
    from riftzero.train import lr_lambda
    t = load_config(E4)["train"]
    f = lr_lambda(t)
    rates = [t["lr"] * f(s) for s in (0, 1, 500, 999, 1000, 1001, 5000, 22000, 100000, 400000, 2000000)]
    assert max(rates) <= t["lr"] * (1 + 1e-9) and rates[0] < rates[2] < rates[4]
    assert all(r == pytest.approx(3.0e-5, rel=1e-6) for r in rates[4:]), "at the floor from the end of the warm-up on"


OLD = {"lr": 3.0e-4, "warmupSteps": 1000, "schedule": "cosine", "totalSteps": 400000, "minLrFrac": 0.1}


def test_carry_lr_before_and_after_the_old_schedules_end():
    torch = pytest.importorskip("torch")  # noqa: F841
    from riftzero.train import lr_lambda
    old = lr_lambda(OLD)
    # stopped before the end: a cosine from the rate reached to the same floor at the same total step
    n = 377800
    L = OLD["lr"] * old(n)
    w = RC.carry_lr(OLD, n, L, 1000)
    assert w["schedule"] == "cosine" and w["lr"] == L and w["totalSteps"] == 22200 and w["lr"] * w["minLrFrac"] == pytest.approx(3.0e-5)
    new = lr_lambda({**OLD, **w})
    rates = [w["lr"] * new(s) for s in range(0, 30000, 50)]
    assert max(rates) <= L * (1 + 1e-9)
    after = rates[20:]                                # from the end of the warm-up on
    assert all(a >= b - 1e-15 for a, b in zip(after, after[1:])), "never back up"
    assert rates[-1] == pytest.approx(3.0e-5) and w["lr"] * new(22200) == pytest.approx(3.0e-5)
    # within 0.05% of the floor (the last ~1,900 steps of this cosine) counts as at the floor
    assert RC.carry_lr(OLD, 399700, OLD["lr"] * old(399700), 1000)["schedule"] == "constant"
    # a schedule with fewer steps left than the new warm-up is not made shorter than the warm-up
    short = {**OLD, "totalSteps": 10000}
    w = RC.carry_lr(short, 9500, OLD["lr"] * lr_lambda(short)(9500), 1000)
    assert w["schedule"] == "cosine" and w["totalSteps"] == 1001
    # at or past the end: the floor, constant
    for n in (400000, 400001, 512345):
        w = RC.carry_lr(OLD, n, OLD["lr"] * old(n), 1000)
        assert w == {"lr": pytest.approx(3.0e-5), "schedule": "constant", "totalSteps": 400000, "minLrFrac": 1.0}
    assert RC.lr_keys_match({"lr": 3.0e-5, "schedule": "constant", "totalSteps": 1, "minLrFrac": 0.5}, w)
    assert not RC.lr_keys_match({"lr": 3.0e-4, "schedule": "constant", "totalSteps": 400000, "minLrFrac": 1.0}, w)


def fake_run(tmp_path: Path, step: int, lr: float, **train) -> Path:
    rd = tmp_path / "runs" / "epyc-3"
    rd.mkdir(parents=True)
    cfg = load_config(E3)
    cfg["train"].update(train)
    (rd / "config.json").write_text(json.dumps(cfg))
    (rd / "metrics.jsonl").write_text(json.dumps({"step": step - 50, "lr": lr * 1.01}) + "\n" + json.dumps({"step": step, "lr": lr}) + "\n{\"step\": 9")
    return rd


def test_run_carry_checks_and_writes(tmp_path, capsys):
    cfg = tmp_path / "train-epyc-4.yaml"
    cfg.write_text(launch_text())
    # epyc-3 past the end of its schedule, config as on main: nothing to do
    rd = fake_run(tmp_path, 401250, 3.0e-5)
    assert RC.main(["--from-run", str(rd), "--config", str(cfg)]) == 0
    out = capsys.readouterr().out
    assert "learning rate: OK" in out and "every other key equals epyc-3's" in out and "DIFFERENT" not in out
    # epyc-3 stopped earlier: the keys differ (2), --write sets them and only them, then it is clean
    shutil.rmtree(tmp_path / "runs")
    rd = fake_run(tmp_path, 377800, 3.2057e-5)
    assert RC.main(["--from-run", str(rd), "--config", str(cfg)]) == 2
    before = cfg.read_text().split("\n")
    assert RC.main(["--from-run", str(rd), "--config", str(cfg), "--write"]) == 0
    after = cfg.read_text().split("\n")
    diff = [(a, b) for a, b in zip(before, after) if a != b]
    assert len(before) == len(after) and len(diff) == 4 and all(a.split(":")[0] == b.split(":")[0] for a, b in diff)
    t = load_config(cfg)["train"]
    assert (t["schedule"], t["totalSteps"]) == ("cosine", 22200) and t["lr"] == pytest.approx(3.2057e-5) and t["lr"] * t["minLrFrac"] == pytest.approx(3.0e-5, rel=1e-3)
    assert RC.main(["--from-run", str(rd), "--config", str(cfg)]) == 0
    capsys.readouterr()
    # epyc-3 flipped a switch at a restart after this file was written: named, exit 1
    shutil.rmtree(tmp_path / "runs")
    rd = fake_run(tmp_path, 377800, 3.2057e-5, valueSampleFrac=1.0)
    assert RC.main(["--from-run", str(rd), "--config", str(cfg)]) == 1
    assert "DIFFERENT           train.valueSampleFrac: epyc-3 runs 1.0, train-epyc-4.yaml has 0.25" in capsys.readouterr().out


def test_defaults_do_not_hide_a_key_the_new_config_drops():
    # run-carry compares merged configs: a key present in one file and absent in the other still shows unless both
    # resolve to the default. The turn-cap anneal is the one key epyc-4 drops; its default must be "none".
    assert not DEFAULTS["caps"].get("maxTurnsAnneal")
