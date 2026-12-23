"""tools/nightly-signatures.py: a signature is new once, the repository's own fuzz records count as seen, and the
first night of the rollback hunt is a baseline."""
from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location("nightly_signatures", ROOT / "tools" / "nightly-signatures.py")
ns = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ns)


def night_with(tmp: Path, name: str, fuzz_sigs: list[dict], hunt: dict | None = None, dumps: list[dict] | None = None) -> Path:
    night = tmp / name
    fr = night / "fuzz" / "tests" / "fuzz-repros"
    fr.mkdir(parents=True)
    (fr / "_runs.json").write_text(json.dumps([{"date": "x", "seed": 8100000, "games": 1000, "seconds": 300, "signatures": fuzz_sigs}]))
    for s in fuzz_sigs:
        if not s.get("soft"):
            (fr / f"{s['hash']}.json").write_text("{}")
    if hunt is not None:
        (night / "hunt" / "states").mkdir(parents=True)
        (night / "hunt" / "report.json").write_text(json.dumps(hunt))
        for i, d in enumerate(dumps or []):
            (night / "hunt" / "states" / f"{d['kind']}-{i}.json").write_text(json.dumps({**d, "state": {"big": "x" * 9000}}))
    return night


def run(tmp: Path, night: Path, repros: Path, *meta: str) -> dict:
    args = ["--night", str(night), "--ledger", str(tmp / "seen.json"), "--repros", str(repros), "--out", str(tmp / "latest.json")]
    for m in meta:
        args += ["--meta", m]
    assert ns.main(args) == 0
    return json.loads((tmp / "latest.json").read_text())


def test_fuzz_signatures_are_new_once_and_repository_records_count_as_seen(tmp_path):
    repros = tmp_path / "repo-repros"
    repros.mkdir()
    (repros / "aaaa000001.json").write_text("{}")                                             # a repro file in the repository
    (repros / "_runs.json").write_text(json.dumps([{"signatures": [{"hash": "79376ab89a"}]}]))   # long-game, seen in a past run
    sigs = [{"hash": "79376ab89a", "sig": "long-game|game exceeded N turns|", "kind": "long-game", "soft": True, "games": 7, "seeds": [8100020]},
            {"hash": "aaaa000001", "sig": "exception|old|", "kind": "exception", "soft": False, "games": 1, "seeds": [8100030]},
            {"hash": "bbbb000002", "sig": "exception|brand new|", "kind": "exception", "soft": False, "games": 2, "seeds": [8100417, 8100500]}]
    r = run(tmp_path, night_with(tmp_path, "n1", sigs), repros, "fuzz.asked=1000", "commit=abc1234")
    assert r["fuzz"]["status"] == "ran" and r["fuzz"]["games"] == 1000 and r["fuzz"]["signatures"] == 3 and r["fuzz"]["hard"] == 2
    assert r["fuzz"]["asked"] == 1000 and r["commit"] == "abc1234"
    assert [(s["hash"], s["seed"], s["tool"]) for s in r["new"]] == [("bbbb000002", 8100417, "fuzz")]
    assert r["new"][0]["file"].endswith("bbbb000002.json")
    assert r["hunt"]["status"] == "not run" and r["hunter"] == r["hunt"]
    r = run(tmp_path, night_with(tmp_path, "n2", sigs), repros)                               # the next night: seen
    assert r["new"] == [] and r["fuzz"]["new"] == 0


def test_the_first_hunt_is_a_baseline_and_later_signatures_are_new_with_their_seed(tmp_path):
    repros = tmp_path / "none"
    hunt = {"games": 1000, "ended": 990, "immediate": {"Card A|playCard|cannot pay": {"n": 3, "games": 2}},
            "impossible": {}, "deadEnd": {"Card B|playCard|chooseTargets|Choose N|no target": {"n": 9, "games": 4}},
            "realRollbacks": {"Card A|playCard|cannot pay": 2}, "errors": {}}
    r = run(tmp_path, night_with(tmp_path, "n1", [], hunt), repros)
    # the real-game rollback of Card A is the `immediate` entry again: one signature, not two
    assert r["hunt"]["status"] == "ran" and r["hunt"]["signatures"] == 2 and r["hunt"]["baseline"] == 2 and r["new"] == []
    hunt2 = json.loads(json.dumps(hunt))
    hunt2["realRollbacks"]["choose|choose|cannot pay N"] = 3
    hunt2["impossible"]["Card C|activate#0|no legal target"] = {"n": 1, "games": 1}
    hunt2["errors"]["walk threw: Card D: boom at N"] = 1
    dumps = [{"kind": "impossible", "key": "Card C|activate#0|no legal target", "action": {}, "meta": {"seed": 8101234, "decks": ["a", "b"]}},
             {"kind": "throw", "key": "Card D|boom at N", "action": {}, "meta": {"seed": 8105678}}]
    r = run(tmp_path, night_with(tmp_path, "n2", [], hunt2, dumps), repros, "hunt.seed=8100000", "hunt.asked=1000")
    assert r["hunt"]["baseline"] is None and r["hunt"]["new"] == 3 and r["hunt"]["errors"] == 1
    new = {s["kind"]: s for s in r["new"]}
    assert new["impossible"]["seed"] == 8101234 and new["impossible"]["sig"] == "impossible|Card C|activate#0|no legal target"
    assert new["error"]["seed"] == 8105678 and new["error"]["file"].endswith(".json")
    assert new["realRollback"]["seed"] is None and new["realRollback"]["seedRange"] == [8100000, 8100999]
    assert run(tmp_path, night_with(tmp_path, "n3", [], hunt2, dumps), repros)["new"] == []


def test_a_skipped_hunt_and_a_failed_fuzz_are_reported_as_such(tmp_path):
    night = tmp_path / "n1"
    night.mkdir()
    r = run(tmp_path, night, tmp_path / "none", "hunt.status=skipped", "hunt.reason=tools/audit-rollbacks.ts is not in this checkout",
            "fuzz.status=failed", "fuzz.reason=no run record written")
    assert r["hunter"] == {"status": "skipped", "reason": "tools/audit-rollbacks.ts is not in this checkout"}
    assert r["fuzz"]["status"] == "failed" and r["new"] == []
    assert "hunt" not in json.loads((tmp_path / "seen.json").read_text())     # a skipped hunt does not use up the baseline night
    assert json.loads((night / "result.json").read_text()) == r
