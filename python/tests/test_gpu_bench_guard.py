"""tools/gpu-infer-bench.py refuses to start while the run is running (the part of its guard that can be tested
without a GPU: the run's status file and launcher pid; the /proc and nvidia-smi checks are read-only and depend on
the machine)."""
import importlib.util
import json
import os
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def load():
    spec = importlib.util.spec_from_file_location("gpu_infer_bench", ROOT / "tools" / "gpu-infer-bench.py")
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def test_guard_sees_a_running_run(tmp_path, monkeypatch):
    m = load()
    monkeypatch.setattr(m, "NVSMI_DIR", tmp_path / "no-nvidia-smi-here")
    run = tmp_path / "runs" / "x"
    run.mkdir(parents=True)
    mine = lambda: [w for w in m.gpu_holders(run) if w.startswith("x ") or "x's launcher" in w]
    assert mine() == []
    (run / "status.json").write_text(json.dumps({"state": "running", "updated": time.time()}))
    assert any("x is running" in w for w in mine())
    (run / "status.json").write_text(json.dumps({"state": "running", "updated": time.time() - 3600}))   # a stale file
    assert mine() == []
    (run / "status.json").write_text(json.dumps({"state": "stopped", "updated": time.time()}))
    assert mine() == []
    sleeper = subprocess.Popen(["sleep", "30"])
    try:
        (run / "run.pid").write_text(str(sleeper.pid))
        assert any("launcher" in w for w in mine())
    finally:
        sleeper.kill()
        sleeper.wait()
    (run / "run.pid").write_text("999999999")
    assert mine() == []


def test_check_only_exit_code(tmp_path):
    """--check-only: exit 3 with the reasons when the run is running; it never loads torch or touches a GPU."""
    run = tmp_path / "runs" / "x"
    run.mkdir(parents=True)
    (run / "config.json").write_text(json.dumps({"inference": {"dtype": "bf16"}}))
    (run / "status.json").write_text(json.dumps({"state": "running", "updated": time.time()}))
    ck = tmp_path / "step_1.pt"
    ck.write_bytes(b"")
    r = subprocess.run([sys.executable, str(ROOT / "tools" / "gpu-infer-bench.py"), "--check-only", "--run", str(run), "--ckpt", str(ck),
                        "--shards", str(tmp_path)], capture_output=True, text=True, env=dict(os.environ, CUDA_VISIBLE_DEVICES=""))
    assert r.returncode == 3 and "x is running" in r.stdout and "will not start" in r.stdout
