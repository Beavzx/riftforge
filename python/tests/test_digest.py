"""tools/digest.py: every alarm fires on a run directory built to trip it and stays quiet on a healthy one.

The run directory is synthetic (status.json, metrics.jsonl, events.jsonl, elo.csv, eval files, an errors folder, a
thermal guard log); the drift alarm case replays epyc-3's own evals up to step 122,000 (the fixture the dashboard's
tests use), where the dashboard's alarm is known to be on."""
from __future__ import annotations

import csv
import importlib.util
import json
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))
_spec = importlib.util.spec_from_file_location("riftforge_digest", ROOT / "tools" / "digest.py")
digest = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(digest)

from riftzero.elo import FIELDS  # noqa: E402

NOW = 1_800_000_000.0
FX = json.loads((ROOT / "python" / "tests" / "fixtures" / "epyc3-evals.json").read_text())


@pytest.fixture(autouse=True)
def _no_disk_alarm(monkeypatch):
    monkeypatch.setattr(digest, "DISK_MIN_GB", 0)      # the test machine's free space is not under test


def guard_line(t: float, ddr: int = 66, cpu: int = 67, m2: int = 39, extra: str = "", sensors_age: float = 40) -> str:
    iso = lambda x: datetime.fromtimestamp(x, tz=timezone.utc).isoformat(timespec="seconds")   # noqa: E731
    return f"{iso(t)} sensors@{iso(t - sensors_age)} ddr5_max={ddr} cpu={cpu} m2={m2}{' ' + extra if extra else ''}\n"


def make_run(tmp: Path, *, rate=100_000.0, last_day_rate=None, status=None, guard=True) -> tuple[Path, Path]:
    """A healthy run: 9 days of metrics at `rate` positions/h (the last 24 h at `last_day_rate` if given), a fresh
    status.json, a start line, a guard log with a line a minute for 25 h."""
    rd = tmp / "runs" / "t-1"
    (rd / "eval").mkdir(parents=True)
    (rd / "errors").mkdir()
    (rd / "ckpt").mkdir()
    (rd / "ckpt" / "step_1000.pt").write_bytes(b"x")
    import os
    os.utime(rd / "ckpt" / "step_1000.pt", (NOW - 600, NOW - 600))
    pos, rows = 0.0, []
    t = NOW - 9 * 86400
    while t <= NOW:
        r = last_day_rate if last_day_rate is not None and t > NOW - 86400 else rate
        pos += r * 600 / 3600
        rows.append({"t": t, "step": int((t - NOW) / 60) + 20000, "positions_seen": int(pos), "loss_value": 0.25,
                     "loss_policy": 0.7, "held_v_mse": 0.55, "held_v_corr": 0.67, "held_pi_ce": 1.0, "held_n": 16384,
                     "fresh_v_mse": 0.58, "fresh_v_corr": 0.65, "fresh_pi_ce": 0.69, "fresh_n": 10000,
                     "fresh_v_bias": 0.02, "fresh_sp_n": 9000})
        t += 600
    (rd / "metrics.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
    st = {"state": "running", "reason": "", "updated": NOW - 5, "started": NOW - 3 * 86400, "uptimeSec": 3 * 86400,
          "run": "t-1", "workersAlive": 4, "workers": 4, "workerRestarts": 0, "gamesPerSec": 1.0,
          "selfplay": {"games": 250000, "timeouts": 3, "errors": 0, "rollbacks": 2}, "latestStep": 20000,
          "evalRunning": False, "lastEvalStep": 19500}
    st.update(status or {})
    (rd / "status.json").write_text(json.dumps(st))
    (rd / "run.pid").write_text(json.dumps({"pid": 2 ** 22 + 12345, "started": NOW - 3 * 86400}))
    (rd / "events.jsonl").write_text(json.dumps({"t": NOW - 3 * 86400, "step": 100, "kind": "start", "label": "start: code 2963a4f (main)",
                                                 "code": {"commit": "2963a4fc7637f028d8a6d8c4cea8cfe4aeffdec3", "branch": "main", "dirty": False}}) + "\n")
    log = tmp / "thermal-guard.log"
    if guard:
        log.write_text("".join(guard_line(NOW - 60 * i - 20) for i in range(25 * 60, -1, -1)))
    return rd, log


def run_digest(tmp: Path, rd: Path, log: Path, **kw) -> dict:
    args = dict(rd=rd, repo=ROOT, now=NOW, thermal_log=log, caps_file=tmp / "caps.json", transcripts=tmp / "transcripts",
                nightly_dir=tmp / "nightly", state={}, history=[], procs=False)
    args.update(kw)
    return digest.build(**args)


def codes(d: dict) -> list[str]:
    return [a["code"] for a in d["alarms"]]


def write_elo(rd: Path, rows: list[dict]) -> None:
    with open(rd / "elo.csv", "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=FIELDS)
        w.writeheader()
        w.writerows(rows)


def elo_row(step: int, opp: str, w: int, l: int, d: int = 0, t: float = NOW - 3600) -> dict:
    n = w + l + d
    return {"time": int(t * 1000), "step": step, "opponent": opp, "games": n, "wins": w, "losses": l, "draws": d,
            "timeouts": 0, "errors": 0, "score": (w + 0.5 * d) / n, "elo_diff": 0, "elo_lo": 0, "elo_hi": 0,
            "best_step": 0, "promoted": False}


# ---------------------------------------------------------------------------------------------------------------------

def test_the_dashboard_readers_the_digest_uses_exist():
    """The eval readings are the dashboard's (one drift alarm, not two). A dashboard change that drops one of these
    names must also change tools/digest.py."""
    import riftzero.dashboard as dash
    for name in ("read_evals", "read_events", "read_starts", "read_eval_files", "panel_summary", "drift_summary"):
        assert callable(getattr(dash, name)), name


def test_a_healthy_run_has_no_alarms_and_the_page_names_its_windows(tmp_path):
    rd, log = make_run(tmp_path)
    d = run_digest(tmp_path, rd, log)
    assert d["alarms"] == []
    assert d["rate"]["last24"] == pytest.approx(100_000, rel=0.01) and d["rate"]["median7d"] == pytest.approx(100_000, rel=0.01)
    assert d["rate"]["bins"] >= 80
    assert d["thermal"]["max24h"]["ddr5"]["c"] == 66 and d["thermal"]["running"]
    md = digest.markdown(d)
    assert "## Alarms (0)" in md and "None." in md
    assert "positions/h** over the 24 h" in md and "2-hour bins" in md
    assert "Unseen games, frozen held-out set (n=16,384)" in md and "Training batches" in md
    json.dumps(d, default=str)       # the JSON form serialises


@pytest.mark.parametrize("status,code", [({"updated": NOW - 1200}, "status_stale"), ({"state": "stopped", "reason": "ABORT: x"}, "not_running"),
                                         ({"workersAlive": 3}, "workers_down")])
def test_status_alarms(tmp_path, status, code):
    rd, log = make_run(tmp_path, status=status)
    assert codes(run_digest(tmp_path, rd, log)) == [code]


def test_no_status_file(tmp_path):
    rd, log = make_run(tmp_path)
    (rd / "status.json").unlink()
    assert "status_stale" in codes(run_digest(tmp_path, rd, log))


def test_checkpoint_stale(tmp_path):
    import os
    rd, log = make_run(tmp_path)
    os.utime(rd / "ckpt" / "step_1000.pt", (NOW - 3600, NOW - 3600))
    assert codes(run_digest(tmp_path, rd, log)) == ["ckpt_stale"]


def test_rate_alarm_at_more_than_ten_percent_under_the_seven_day_median(tmp_path):
    rd, log = make_run(tmp_path, last_day_rate=85_000)
    d = run_digest(tmp_path, rd, log)
    assert codes(d) == ["rate_low"]
    a = d["alarms"][0]
    assert a["detail"]["drop"] == pytest.approx(0.15, abs=0.01) and "7-day median 100,000" in a["text"]
    rd2, log2 = make_run(tmp_path / "b", last_day_rate=93_000)          # 7% under: inside the allowance
    assert codes(run_digest(tmp_path / "b", rd2, log2)) == []


def test_rate_skips_a_bin_where_the_counter_went_backwards():
    rows = [{"t": NOW - 86400 * 3 + 600 * i, "positions_seen": 1000 * i} for i in range(3 * 144 + 1)]
    assert digest.rate_reading(rows, NOW)["bins"] == 36                 # three days of two-hour bins
    for r in rows[200:]:
        r["positions_seen"] -= 150_000                                  # a counter reset
    out = digest.rate_reading(rows, NOW)
    assert out["median7d"] == pytest.approx(6000, rel=0.01) and out["bins"] == 35   # the bin with the reset is left out


def test_engine_error_in_24_hours_carries_its_repro_seed(tmp_path):
    rd, log = make_run(tmp_path)
    old = {"t": int((NOW - 5 * 86400) * 1000), "status": "error", "error": "old one", "repro": {"seed": 1, "decks": ["a", "b"], "firstPlayer": 0}}
    new = {"t": int((NOW - 3600) * 1000), "status": "error", "error": "no legal options for chooseTargets (all rolled back)",
           "repro": {"seed": 2138721753, "decks": ["pool-viktor", "home-vex"], "firstPlayer": 1}, "stateFile": "w96-state-1.json"}
    (rd / "errors" / "w96.jsonl").write_text(json.dumps(old) + "\n" + json.dumps(new) + "\n")
    d = run_digest(tmp_path, rd, log)
    assert codes(d) == ["engine_error"] and d["errors"]["total"] == 2
    assert "2138721753" in d["alarms"][0]["text"] and "pool-viktor" in d["alarms"][0]["text"]


def test_guard_missing_and_thermal(tmp_path):
    rd, log = make_run(tmp_path, guard=False)
    assert codes(run_digest(tmp_path, rd, log)) == ["guard_missing"]                       # no log at all
    log.write_text(guard_line(NOW - 400))
    assert codes(run_digest(tmp_path, rd, log)) == ["guard_missing"]                       # the guard stopped writing
    log.write_text(guard_line(NOW - 30, sensors_age=900))
    assert codes(run_digest(tmp_path, rd, log)) == ["guard_missing"]                       # it runs blind
    log.write_text(guard_line(NOW - 7200, ddr=76) + guard_line(NOW - 30))
    d = run_digest(tmp_path, rd, log)
    assert codes(d) == ["thermal"] and "ddr5 reached 76" in d["alarms"][0]["text"]
    log.write_text(guard_line(NOW - 30, extra="WARNING: sensor log is 301s old"))
    assert "thermal" in codes(run_digest(tmp_path, rd, log))
    log.write_text(guard_line(NOW - 2 * 86400, ddr=79) + guard_line(NOW - 30))             # hot two days ago: not today's alarm
    assert codes(run_digest(tmp_path, rd, log)) == []


def test_disk_low(tmp_path, monkeypatch):
    rd, log = make_run(tmp_path)
    monkeypatch.setattr(digest, "DISK_MIN_GB", 10 ** 9)
    assert codes(run_digest(tmp_path, rd, log)) == ["disk_low"]


def _eval_file(rd: Path, step: int, commit: str, t: float, dirty: bool = False) -> None:
    (rd / "eval" / f"step-{step}.json").write_text(json.dumps({
        "step": step, "time": int(t * 1000), "code": {"commit": commit, "branch": "main", "dirty": dirty},
        "results": [{"opponent": "bot", "wins": 10, "losses": 10, "draws": 0}]}))


def test_eval_that_ran_other_code_than_the_start_line(tmp_path):
    start, docs_only = "2963a4fc7637f028d8a6d8c4cea8cfe4aeffdec3", "d074c95754888e7cf8ca934d3579d6809194063b"
    have = subprocess.run(["git", "-C", str(ROOT), "cat-file", "-e", docs_only], capture_output=True).returncode == 0
    rd, log = make_run(tmp_path)
    write_elo(rd, [elo_row(19000, "bot", 10, 10), elo_row(19500, "bot", 10, 10)])
    _eval_file(rd, 19000, start, NOW - 7200)
    _eval_file(rd, 19500, start, NOW - 3600)
    assert codes(run_digest(tmp_path, rd, log)) == []                    # the same commit: nothing to say
    if have:                                                             # d074c95 changes CLAUDE.md only: a note, no alarm
        _eval_file(rd, 19500, docs_only, NOW - 3600)
        d = run_digest(tmp_path, rd, log)
        assert codes(d) == [] and d["code"]["others"][0]["files"] == ["CLAUDE.md"] and not d["code"]["others"][0]["isCode"]
        assert "differ only in CLAUDE.md" in digest.markdown(d)
        b110847 = "b110847"                                              # scripts/ab-train.sh changed between it and 2963a4f
        full = subprocess.run(["git", "-C", str(ROOT), "rev-parse", b110847], capture_output=True, text=True).stdout.strip()
        if full:
            _eval_file(rd, 19500, full, NOW - 3600)
            d = run_digest(tmp_path, rd, log)
            assert codes(d) == ["eval_code"] and "code or config file(s) differ" in d["alarms"][0]["text"]
    _eval_file(rd, 19500, "0" * 40, NOW - 3600)                          # a commit git does not know: cannot be shown harmless
    d = run_digest(tmp_path, rd, log)
    assert codes(d) == ["eval_code"] and "could not be read" in d["alarms"][0]["text"]
    _eval_file(rd, 19500, start, NOW - 3600, dirty=True)                 # the start commit with uncommitted changes
    assert codes(run_digest(tmp_path, rd, log)) == ["eval_code"]
    _eval_file(rd, 19500, "0" * 40, NOW - 4 * 86400)                     # written before the newest start: another launch
    assert codes(run_digest(tmp_path, rd, log)) == []


def test_drift_alarm_is_the_dashboards(tmp_path):
    """epyc-3's four-deck evals up to step 122,000: the dashboard's alarm is on there (test_dashboard_panel.py)."""
    rd, log = make_run(tmp_path)
    rows = []
    for opp in ("epyc2", "searchai"):
        rows += [elo_row(s, opp, w, l, dd) for s, w, l, dd in FX["evals"][opp] if s <= 122000]
    write_elo(rd, sorted(rows, key=lambda r: r["step"]))
    with open(rd / "events.jsonl", "a") as f:
        for c in FX["changes"]:
            if c["step"] <= 122000:
                f.write(json.dumps(c) + "\n")
    d = run_digest(tmp_path, rd, log)
    assert "drift" in codes(d)
    a = next(x for x in d["alarms"] if x["code"] == "drift")
    assert a["detail"]["opponent"] == "epyc2" and "step 102276" in a["text"] and "CUSUM" in a["text"]
    row = next(o for o in d["evals"]["opponents"] if o["opponent"] == "epyc2")
    assert row["alarm"] and row["step"] == 122000 and row["rollEvals"] == 17
    assert "**ON**" in digest.markdown(d)


def test_nightly_new_signature_and_a_missing_report(tmp_path):
    rd, log = make_run(tmp_path)
    nd = tmp_path / "nightly"
    nd.mkdir()
    rep = {"finished": NOW - 3 * 3600, "fuzz": {"status": "ran", "games": 1000, "seed": 8100000, "signatures": 2},
           "hunter": {"status": "skipped", "reason": "tools/audit-rollbacks.ts is not in this checkout"},
           "new": [{"tool": "fuzz", "hash": "abc123", "kind": "exception", "sig": "exception|boom|", "seed": 8100417, "file": "x.json"}]}
    (nd / "latest.json").write_text(json.dumps(rep))
    d = run_digest(tmp_path, rd, log)
    assert codes(d) == ["nightly"] and "repro seed 8100417" in d["alarms"][0]["text"] and "abc123" in d["alarms"][0]["text"]
    assert "not in this checkout" in digest.markdown(d)
    rep["new"] = []
    (nd / "latest.json").write_text(json.dumps(rep))
    assert codes(run_digest(tmp_path, rd, log)) == []
    rep["finished"] = NOW - 30 * 3600                                    # yesterday's report: its signatures were shown then
    rep["new"] = [{"tool": "fuzz", "hash": "abc123", "kind": "exception", "sig": "s", "seed": 1}]
    (nd / "latest.json").write_text(json.dumps(rep))
    assert codes(run_digest(tmp_path, rd, log)) == []
    rep["finished"] = NOW - 40 * 3600
    (nd / "latest.json").write_text(json.dumps(rep))
    assert codes(run_digest(tmp_path, rd, log)) == ["nightly_missing"]


def test_transcript_megabytes_since_the_last_digest(tmp_path):
    rd, log = make_run(tmp_path)
    td = tmp_path / "transcripts"
    (td / "s1" / "subagents").mkdir(parents=True)
    (td / "s1.jsonl").write_bytes(b"x" * 3_000_000)
    (td / "s1" / "subagents" / "agent-abc.jsonl").write_bytes(b"x" * 2_000_000)
    (td / "s1" / "subagents" / "agent-abc.meta.json").write_text(json.dumps({"description": "Speed pass"}))
    d = run_digest(tmp_path, rd, log, now=time.time())                   # no state: an overcount, and never an alarm
    assert not d["transcripts"]["exact"] and d["transcripts"]["writtenMB"] == pytest.approx(5.0)
    assert "transcripts" not in codes(d)
    state = {"transcripts": [{"t": NOW - 86400, "sizes": {"s1.jsonl": 2_500_000}}]}
    d = run_digest(tmp_path, rd, log, state=state, transcript_alarm_mb=40)
    assert d["transcripts"]["exact"] and d["transcripts"]["writtenMB"] == pytest.approx(2.5)
    assert [j["job"] for j in d["transcripts"]["byJob"]] == ["agent-abc: Speed pass", "session s1"]
    assert codes(d) == []
    assert codes(run_digest(tmp_path, rd, log, state=state, transcript_alarm_mb=2)) == ["transcripts"]


def test_side_job_over_its_cap(tmp_path):
    """A busy process whose command line names riftforge, outside the run's tree: counted, and over a cap of 0."""
    rd, log = make_run(tmp_path)
    work = tmp_path / "side"
    work.mkdir()
    p = subprocess.Popen([sys.executable, "-c", "import sys\nwhile True: pass", "riftforge-side-job-test"], cwd=work)
    try:
        time.sleep(0.3)
        sj = digest.side_jobs(rd, ROOT, tmp_path / "caps.json", interval=0.5)
        mine = [j for j in sj["jobs"] if j["cwd"] == str(work)]
        assert len(mine) == 1 and mine[0]["busy"] == 1 and mine[0]["cap"] == digest.DEFAULT_CAP and not mine[0]["over"]
        (tmp_path / "caps.json").write_text(json.dumps({"default": 0}))
        sj = digest.side_jobs(rd, ROOT, tmp_path / "caps.json", interval=0.5)
        assert [j["over"] for j in sj["jobs"] if j["cwd"] == str(work)] == [True]
    finally:
        p.kill()
        p.wait()


def test_a_broken_section_is_an_alarm_not_a_crash(tmp_path, monkeypatch):
    rd, log = make_run(tmp_path)
    monkeypatch.setattr(digest, "eval_readings", lambda *a, **k: 1 / 0)
    d = run_digest(tmp_path, rd, log)
    assert codes(d) == ["digest"] and "evals section failed" in d["alarms"][0]["text"]
    digest.markdown(d)


def test_main_writes_the_page_the_json_the_history_and_exit_codes(tmp_path, capsys):
    rd, log = make_run(tmp_path)
    out = tmp_path / "out"
    base = ["--run", str(rd), "--out-dir", str(out), "--thermal-log", str(log), "--now", str(NOW), "--no-procs",
            "--transcripts", str(tmp_path / "none"), "--nightly-dir", str(tmp_path / "none"), "--caps", str(tmp_path / "caps.json")]
    # the real disk of the test machine is not under test: main() uses the module constant patched by the fixture
    assert digest.main(base) == 0
    assert "## Alarms (0)" in capsys.readouterr().out
    assert json.loads((out / "latest.json").read_text())["alarms"] == []
    assert (out / "latest.md").read_text().startswith("# Riftforge digest: t-1")
    assert len(list(out.glob("digest-*.md"))) == 1 and len((out / "history.jsonl").read_text().splitlines()) == 1
    (rd / "status.json").write_text(json.dumps({"state": "stopped", "updated": NOW - 5}))
    assert digest.main(base + ["--print", "none"]) == 10
    lines = [json.loads(x) for x in (out / "history.jsonl").read_text().splitlines()]
    assert lines[1]["alarms"] == ["not_running"]
    assert "transcripts" in json.loads((out / "state.json").read_text())


def test_a_page_that_cannot_be_written_still_gives_the_alarms(tmp_path, monkeypatch, capsys):
    rd, log = make_run(tmp_path)
    monkeypatch.setattr(digest, "markdown", lambda d: 1 / 0)
    out = tmp_path / "out"
    rc = digest.main(["--run", str(rd), "--out-dir", str(out), "--thermal-log", str(log), "--now", str(NOW), "--no-procs",
                      "--transcripts", str(tmp_path / "none"), "--nightly-dir", str(tmp_path / "none")])
    assert rc == 10 and "page could not be written" in capsys.readouterr().out
    assert [a["code"] for a in json.loads((out / "latest.json").read_text())["alarms"]] == ["digest"]


def test_status_without_uptime_does_not_break_the_page(tmp_path):
    rd, log = make_run(tmp_path, status={"uptimeSec": None, "gamesPerSec": None})
    d = run_digest(tmp_path, rd, log)
    assert "(?/h over ?)" in digest.markdown(d)
