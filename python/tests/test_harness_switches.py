"""Harness switches of 2026-11-30 (pipeline audit): config pass-through with defaults that leave resolved.json as it
was (eval.rngPerGame, telemetry.behaviour, harness.botRollbackFix), and tools/behaviour-trend.py on worker output."""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from riftzero.config import load_config, resolve  # noqa: E402


def test_switches_default_off_and_absent_from_resolved_config():
    # configs that don't set the switches (train-epyc-2.yaml turns them on since the 2026-11-30 restart)
    for name in ("train.yaml", "smoke.yaml"):
        r = resolve(load_config(ROOT / "config" / name))
        assert "rngPerGame" not in r["eval"] and "telemetry" not in r and "harness" not in r, name


def test_epyc2_runs_audit_stage_1():
    r = resolve(load_config(ROOT / "config" / "train-epyc-2.yaml"))
    assert r["eval"]["rngPerGame"] is True and r["telemetry"] == {"behaviour": True} and r["harness"] == {"botRollbackFix": True}
    assert "searchai:strong" in r["eval"]["opponents"]
    # stage 2 (2026-12-01): the four never-worse move filters are on; equipGuard stays off (it hides sometimes-right Equips)
    assert all(r["env"].get(k) for k in ("legendPayment", "autoAcceptFree", "hideIdleAdds", "dedupOptions"))
    assert not r["env"].get("equipGuard")


def test_switches_reach_resolved_config():
    cfg = load_config(ROOT / "config" / "train-epyc-2.yaml",
                      {"eval": {"rngPerGame": True, "opponents": ["searchai", "searchai:4x"]},
                       "telemetry": {"behaviour": True}, "harness": {"botRollbackFix": True}})
    r = resolve(cfg)
    assert r["eval"]["rngPerGame"] is True
    assert r["eval"]["opponents"] == ["searchai", "searchai:4x"]
    assert r["eval"]["dealSeed"] == 1
    assert r["telemetry"] == {"behaviour": True}
    assert r["harness"] == {"botRollbackFix": True}


def seat(who, deck, fd=(0, 0, 0, 0), dfd=(0, 0, 0, 0), equips=0, turns=6, gloom=None, adds=None, res=0, un=0, leave=0, emptied=0):
    return {"deck": deck, "who": who, "result": "win", "turns": turns,
            "attacks": {"fd": list(fd), "def": list(dfd), "empty": [1, 1, 1, 1]}, "equips": equips,
            "runesByTurn": [2, 3, 4, 5, 6, 7][:turns], "leaveHeld6": leave, "leaveHeld6Emptied": emptied,
            "may": {"Gloomist": gloom} if gloom else {}, "adds": adds or {}, "runeAdds": 0, "addRes": res, "addUnspent": un}


def test_behaviour_trend_reads_worker_lines(tmp_path):
    w = tmp_path / "workers"
    w.mkdir()
    t0 = 1_796_000_000
    lines = [
        {"t": t0, "opp": "searchai", "netSeat": 0, "status": "ok", "winner": 0, "turns": 12,
         "seats": [seat("nn", "home-vex", fd=(2, 0, 1, 0), gloom=[4, 3], leave=1, emptied=1),
                   seat("searchai", "home-azir", fd=(1, 1, 1, 1), equips=3)]},
        {"t": t0 + 5 * 3600, "opp": "self", "netSeat": None, "status": "ok", "winner": 1, "turns": 12,
         "seats": [seat("nn", "home-mordekaiser", adds={"Iron Revenant": 2}, res=2, un=1),
                   seat("nn", "home-azir", equips=6, dfd=(4, 2, 2, 2))]},
        {"t": t0 + 6 * 3600, "opp": "self", "status": "error", "seats": []},
    ]
    (w / "w000-behaviour.jsonl").write_text("".join(json.dumps(x) + "\n" for x in lines) + "not json\n")
    out = subprocess.run([sys.executable, str(ROOT / "tools" / "behaviour-trend.py"), "--run", str(tmp_path), "--bin", "4"],
                         capture_output=True, text=True, check=True).stdout
    assert "4 seat-games" in out
    body = out.splitlines()
    bins = [ln for ln in body[2:] if ln[:2].isdigit()]
    assert len(bins) == 2, out                        # two 4-hour bins with net seats
    assert bins[0].split()[2:5] == ["1", "2.00", "0%"]   # 1 net seat, 2 facedown moves per seat-game, none conquered
    assert "75%   (4)" in bins[0]                          # Gloomist 3 of 4
    assert bins[1].split()[-2:] == ["1.00", "50%"]         # 1 Add per seat-game; 1 of the 2 resources unspent
    assert any(ln.startswith("searchai") for ln in body)
    assert any(ln.startswith("home-azir") for ln in body)
    empty = subprocess.run([sys.executable, str(ROOT / "tools" / "behaviour-trend.py"), "--run", str(tmp_path / "none")],
                           capture_output=True, text=True, check=True).stdout
    assert "no behaviour telemetry" in empty


def test_exploit_1_config():
    """exploit-1: every game vs the frozen best.pt at full strength; best never promoted; otherwise epyc-3's switches."""
    r = resolve(load_config(ROOT / "config" / "exploit-1.yaml"))
    e3 = resolve(load_config(ROOT / "config" / "train-epyc-3.yaml"))
    assert r["opponents"]["weights"] == {"self": 0.0, "best": 1.0, "bot": 0.0, "searchai": 0.0}
    assert r["opponents"]["bestFull"] is True and "bestFull" not in e3["opponents"]
    cfg = load_config(ROOT / "config" / "exploit-1.yaml")
    assert cfg["eval"]["gating"]["enabled"] and cfg["eval"]["gating"]["threshold"] > 1
    assert "best" in cfg["eval"]["opponents"] and cfg["train"]["initFrom"] == "runs/exploit-1/init/frozen.pt"
    c3 = load_config(ROOT / "config" / "train-epyc-3.yaml")
    assert cfg["env"] == c3["env"] and cfg["search"] == c3["search"] and cfg["model"] == c3["model"]
    assert cfg["decks"]["pool"] == c3["decks"]["pool"][:4] and cfg["encoder"] == c3["encoder"]   # epyc-3's pool then
    for k in ("bfSwapProb", "hidWeight", "valueTargetQ", "emaDecay", "batchSize"):
        assert cfg["train"][k] == c3["train"][k], k


def test_exploit_2_config():
    """exploit-2 = exploit-1 + value targets from both seats (bestValueTargets, policyLossValidRows); nothing else."""
    c1, c2 = load_config(ROOT / "config" / "exploit-1.yaml"), load_config(ROOT / "config" / "exploit-2.yaml")
    r2 = resolve(c2)
    assert r2["opponents"]["bestValueTargets"] is True and r2["opponents"]["bestFull"] is True
    assert c2["train"]["policyLossValidRows"] is True and c2["train"]["initFrom"] == "runs/exploit-2/init/frozen.pt"
    for k in ("env", "search", "model", "decks", "encoder", "caps", "eval", "target", "inference"):
        assert c1[k] == c2[k], k
    t1 = {k: v for k, v in c1["train"].items() if k not in ("initFrom", "policyLossValidRows")}
    t2 = {k: v for k, v in c2["train"].items() if k not in ("initFrom", "policyLossValidRows")}
    assert t1 == t2
    o1 = {k: v for k, v in c1["selfplay"]["opponents"].items() if k != "bestValueTargets"}
    o2 = {k: v for k, v in c2["selfplay"]["opponents"].items() if k != "bestValueTargets"}
    assert o1 == o2 and c2["run"]["name"] == "exploit-2"


def test_ts_loader_switch_changes_only_the_node_command():
    """harness.tsLoader (2026-12 perf pass): "tsx" by default, "fast" = tools/ts-fast.mjs; never part of resolved.json
    (the Node side does not read it), and an unknown value is refused."""
    import pytest

    from riftzero.config import ts_loader
    from riftzero.launch import Launcher

    base = load_config(ROOT / "config" / "train.yaml")
    assert ts_loader(base) == "tsx"
    fast = load_config(ROOT / "config" / "train.yaml", {"harness": {"tsLoader": "fast"}})
    assert ts_loader(fast) == "fast"
    assert resolve(fast) == resolve(base)
    with pytest.raises(ValueError):
        ts_loader(load_config(ROOT / "config" / "train.yaml", {"harness": {"tsLoader": "bun"}}))

    def cmd(loader):
        launcher = Launcher.__new__(Launcher)       # node_cmd only reads these two
        launcher.node, launcher.ts_loader = "node", loader
        return launcher.node_cmd("src/ai/selfplay/worker.ts", "--id", 3)

    assert cmd("tsx")[:3] == ["node", "--import", "tsx"]
    c = cmd("fast")
    assert c[1] == "--import" and c[2].startswith("file://") and c[2].endswith("/tools/ts-fast.mjs")
    assert c[3:] == cmd("tsx")[3:] and c[-2:] == ["--id", "3"]
    assert (ROOT / "tools" / "ts-fast.mjs").is_file()
