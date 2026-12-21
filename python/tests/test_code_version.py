"""Records of which code a run is on (review 2026-12-21, R1 item 5): the launcher appends a "start" line with the
checkout's git state to events.jsonl at every start (riftzero/version.py), the eval tool writes the same fields into
every eval file (tools/train-eval.ts codeVersion; tests/ai/selfplay/eval-panel.test.ts), and the dashboard keeps the
start lines apart from the hand-written change markers."""
from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from riftzero import launch  # noqa: E402
from riftzero.config import load_config  # noqa: E402
from riftzero.dashboard import read_events, read_starts  # noqa: E402
from riftzero.version import code_label, code_version  # noqa: E402

needs_git = pytest.mark.skipif(shutil.which("git") is None, reason="needs git")


def _git(d: Path, *a: str) -> str:
    return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", *a], cwd=d,
                          check=True, capture_output=True, text=True).stdout


@needs_git
def test_code_version(tmp_path):
    assert code_version(tmp_path) == {} and code_label({}) == "unknown"          # not a git checkout
    _git(tmp_path, "init", "-q", "-b", "main")
    (tmp_path / "a.txt").write_text("one\n")
    _git(tmp_path, "add", "a.txt")
    _git(tmp_path, "commit", "-q", "-m", "first")
    head = _git(tmp_path, "rev-parse", "HEAD").strip()
    v = code_version(tmp_path)
    assert v == {"commit": head, "branch": "main", "dirty": False} and code_label(v) == f"{head[:7]} (main)"
    (tmp_path / "untracked.txt").write_text("x")                                  # untracked files are not looked at
    assert code_version(tmp_path) == v
    (tmp_path / "a.txt").write_text("two\n")
    d = code_version(tmp_path)
    assert d["commit"] == head and d["dirty"] is True and d["changed"] == ["a.txt"]
    # the same hash the eval tool computes: sha1 of `git diff HEAD`
    assert d["diff"] == hashlib.sha1(_git(tmp_path, "diff", "HEAD").encode()).hexdigest()
    assert code_label(d) == f"{head[:7]} + uncommitted changes {d['diff'][:7]} (main)"
    (tmp_path / "a.txt").write_text("three\n")
    assert code_version(tmp_path)["diff"] != d["diff"]
    assert not (tmp_path / ".git" / "index.lock").exists()
    # a detached checkout has no branch
    _git(tmp_path, "checkout", "-q", "--detach")
    assert "branch" not in code_version(tmp_path)


@needs_git
def test_this_checkout():
    v = code_version()
    assert v["commit"] == subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True).stdout.strip()
    assert isinstance(v["dirty"], bool)


def test_launcher_records_every_start(tmp_path):
    cfg = load_config(ROOT / "config" / "smoke.yaml", {"run": {"runsDir": str(tmp_path / "runs")}, "inference": {"backend": "mock"}})
    L = launch.Launcher(cfg, SimpleNamespace(config="config/smoke.yaml", duration=None))
    L.logs.mkdir(parents=True, exist_ok=True)
    ev = L.record_start()
    assert ev["kind"] == "start" and ev["step"] == 0 and ev["config"] == "config/smoke.yaml" and ev["backend"] == "mock"
    assert ev["label"] == f"start: code {code_label(ev['code'])}"
    # a resume: the step it starts from is the newest checkpoint
    (L.rd / "ckpt").mkdir()
    for s in (250, 258505):
        (L.rd / "ckpt" / f"step_{s}.pt").write_bytes(b"x")
    assert L.record_start()["step"] == 258505
    lines = [json.loads(x) for x in (L.rd / "events.jsonl").read_text().splitlines()]
    assert [x["kind"] for x in lines] == ["start", "start"] and [x["step"] for x in lines] == [0, 258505]
    assert lines[1]["code"] == ev["code"] and lines[1]["t"] >= lines[0]["t"]
    # hand-written markers in the same file are untouched, and the dashboard keeps the two kinds apart
    with open(L.rd / "events.jsonl", "a") as f:
        f.write(json.dumps({"t": 5.0, "step": 100, "label": "lr 3e-4 -> 2e-4", "kind": "change"}) + "\n")
    assert [e["label"] for e in read_events(L.rd)] == ["lr 3e-4 -> 2e-4"]
    starts = read_starts(L.rd)
    assert [s["step"] for s in starts] == [0, 258505] and starts[0]["code"] == ev["code"]
    assert read_starts(tmp_path / "nothing") == []
