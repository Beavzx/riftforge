"""riftzero.dashboard: the /api/data document from a run directory (the status at the top, the strength figures, the
trainer's figures and losses, the temperatures), the files it reads incrementally, and the HTTP server.
The deck tables are in test_dashboard_decks.py, the eval panel and the drift alarm in test_dashboard_panel.py."""
import gzip
import json
import os
import random
import sys
import threading
import time
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import riftzero.dashboard as dash  # noqa: E402
from riftzero.dashboard import collect, make_handler  # noqa: E402
from riftzero.elo import FIELDS, elo_from_score, wilson  # noqa: E402


def elo_row(step, opp, w, l, d=0, t=1, best=""):
    n = w + l + d
    s = (w + 0.5 * d) / n
    row = dict(zip(FIELDS, [str(t), str(step), opp, str(n), str(w), str(l), str(d), "0", "0", f"{s:.4f}", f"{elo_from_score(s, n):.1f}", "-50", "50", str(best), "False"]))
    return ",".join(row[f] for f in FIELDS)


def write_elo(rd: Path, rows: list[str]) -> None:
    (rd / "elo.csv").write_text(",".join(FIELDS) + "\n" + "".join(r + "\n" for r in rows))


def fake_run(rd: Path) -> Path:
    (rd / "workers").mkdir(parents=True)
    (rd / "eval").mkdir()
    (rd / "config.json").write_text(json.dumps({"train": {"ckptEverySteps": 500, "minPositions": 10000, "totalSteps": 400000, "schedule": "cosine"},
                                                "eval": {"everyCheckpoints": 3, "gamesPerOpponent": 16}, "model": {"size": "small"}}))
    (rd / "resolved.json").write_text(json.dumps({"decks": {"pool": ["/x/decks/home-azir.json", "/x/decks/home-vex.json"]},
                                                  "opponents": {"weights": {"self": 0.95, "searchai": 0.05}}}))
    (rd / "status.json").write_text(json.dumps({"state": "running", "updated": time.time(), "started": 5.0, "uptimeSec": 60, "workers": 14,
                                                "workersAlive": 14, "workerRestarts": 1, "gamesPerSec": 0.2, "latestStep": 40,
                                                "selfplay": {"games": 3, "positions": 120, "timeouts": 1, "errors": 0, "rollbacks": 2}}))
    (rd / "run.pid").write_text("1")
    now = time.time()
    lines = [json.dumps({"t": now - 300 + 60 * i, "step": 10 * i, "loss": 2.0, "loss_policy": 1.2, "loss_value": 0.9, "policy_entropy": 1.4,
                         "lr": 3e-4, "positions_seen": 1000 + i, "reuse": 1.5, "extra": "ignored"}) for i in range(5)]
    (rd / "metrics.jsonl").write_text("\n".join(lines) + "\n{partial line")
    (rd / "workers" / "w000.json").write_text(json.dumps({"matchups": {"home-azir vs home-vex": [3, 1, 0]}}))
    (rd / "workers" / "w001.json").write_text(json.dumps({"matchups": {"home-azir vs home-vex": [1, 1, 1]}}))
    write_elo(rd, [elo_row(1500, "searchai", 2, 14, t=1000)])
    (rd / "eval" / "step-1500.json").write_text(json.dumps({"step": 1500, "time": 1000, "results": [
        {"opponent": "searchai", "wins": 2, "losses": 14, "draws": 0, "byMatchup": {"home-azir vs home-vex": [1, 7, 0], "home-vex vs home-azir": [1, 7, 0]}}]}))
    return rd


# ---------------------------------------------------------------------------------------------------------------------
# the document
# ---------------------------------------------------------------------------------------------------------------------

def test_collect_document_fast_and_slow(tmp_path):
    rd = fake_run(tmp_path / "home-1")
    d = collect(rd, thermal_log=tmp_path / "no-guard.log", wait=True)
    json.dumps(d)   # serialisable
    assert d["run"] == "home-1" and d["running"] is True and d["status"]["state"] == "running"
    assert d["attention"] == {"level": "ok", "items": []}
    t = d["training"]
    assert (t["step"], t["lr"], t["positions"], t["workers"], t["workersAlive"], t["workerRestarts"]) == (40, 3e-4, 1004, 14, 14, 1)   # the partial last line is skipped
    assert t["gamesPerHour"] == pytest.approx(720) and t["totalSteps"] == 400000 and t["lrSchedule"] == "cosine"
    assert t["launch"] == {"t": 5.0, "games": 3, "timeouts": 1, "errors": 0, "rollbacks": 2}
    assert t["loss"]["training"] == {"step": 40, "value": 0.9, "policy": 1.2} and t["loss"]["heldOut"] is None and t["loss"]["fresh"] is None
    s = d["strength"]
    assert s["lineup"] == ["searchai"] and s["main"] == "searchai" and s["latestStep"] == 1500 and s["poolDecks"] == 2 and s["panel"] is None
    assert s["series"]["searchai"]["latest"]["wins"] == 2 and s["series"]["searchai"]["name"] == "SearchAI"
    # the slow parts: the chart series, the change markers, the loss lines, the deck tables, the code, the setup
    h = d["history"]
    assert h["latestStep"] == 1500 and h["series"]["searchai"]["points"][0][:5] == [1500, 1, 16, 2, 14] and h["events"] == []
    assert h["loss"]["step"] == [0, 10, 20, 30, 40] and h["loss"]["vTrain"] == [0.9] * 5 and h["loss"]["vHeld"] == [None] * 5
    assert d["decks"]["source"] == "stats" and d["decks"]["windows"][0]["key"] == "all"       # no behaviour telemetry: the stats files
    assert d["config"] == {"modelSize": "small", "decks": 2, "evalEverySteps": 1500, "opponents": {"self": 0.95, "searchai": 0.05}}
    assert d["code"] == {"start": None, "eval": None, "differs": False}
    # the 30-second document leaves the slow parts out and nothing else
    fast = collect(rd, thermal_log=tmp_path / "no-guard.log", slow=False)
    json.dumps(fast)
    assert set(d) - set(fast) == {"history", "decks", "code", "config"}
    assert fast["strength"] == s and fast["training"]["step"] == 40


def test_collect_on_a_run_that_has_not_started(tmp_path):
    rd = tmp_path / "empty"
    rd.mkdir()
    d = collect(rd, thermal_log=tmp_path / "no-guard.log", wait=True)
    json.dumps(d)
    assert d["status"] is None and d["running"] is False and d["attention"] == {"level": "stopped", "items": []}
    assert d["strength"]["main"] is None and d["strength"]["lineup"] == [] and d["history"]["series"] == {}
    assert d["training"]["step"] is None and d["training"]["loss"]["training"] is None
    assert d["decks"]["state"] == "none" and d["decks"]["windows"] == [] and d["evalSchedule"]["nextStep"] == 1500


# ---------------------------------------------------------------------------------------------------------------------
# append-only files are read by their new bytes
# ---------------------------------------------------------------------------------------------------------------------

def test_appended_reads_new_lines_and_notices_another_file(tmp_path):
    p = tmp_path / "log.jsonl"
    src = dash._Appended(p)
    assert src.read() == (False, [])                                   # no file yet
    p.write_text('{"a": 1}\n{"a": 2}\n{"a": 3')
    assert src.read() == (False, [b'{"a": 1}', b'{"a": 2}'])           # the line being written waits for its newline
    assert src.read() == (False, [])
    with open(p, "a") as f:
        f.write('}\n{"a": 4}\n')
    assert src.read() == (False, [b'{"a": 3}', b'{"a": 4}'])           # only the new bytes, the half line completed
    # shorter than what was read: another file
    p.write_text('{"b": 1}\n')
    assert src.read() == (True, [b'{"b": 1}'])
    # rewritten in place and longer (same inode): the end already read no longer matches
    p.write_text('{"c": 1}\n{"c": 2}\n{"c": 3}\n')
    assert src.read() == (True, [b'{"c": 1}', b'{"c": 2}', b'{"c": 3}'])
    # replaced by a new file of the same length
    q = tmp_path / "new.jsonl"
    q.write_text('{"d": 1}\n{"d": 2}\n{"d": 3}\n')
    os.replace(q, p)
    assert src.read() == (True, [b'{"d": 1}', b'{"d": 2}', b'{"d": 3}'])
    p.unlink()
    assert src.read() == (True, []) and src.read() == (False, [])      # gone: what was read is void, once


def test_metrics_rows_grow_with_the_file(tmp_path):
    p = tmp_path / "metrics.jsonl"
    m = dash._Metrics(p)
    assert m.read() == []
    p.write_text("".join(json.dumps({"step": i, "loss_value": 0.5, "junk": [1] * 50}) + "\n" for i in range(3)) + '{"step": 3')
    rows = m.read()
    assert [r["step"] for r in rows] == [0, 1, 2] and set(rows[0]) == set(dash.METRIC_KEYS)      # only the keys the page uses
    with open(p, "a") as f:
        f.write(', "loss_value": 0.4}\nnot json\n' + json.dumps({"step": 4}) + "\n")
    assert [r["step"] for r in m.read()] == [0, 1, 2, 3, 4] and m.read()[3]["loss_value"] == 0.4
    p.write_text(json.dumps({"step": 100}) + "\n")                     # a new run in the same place
    assert [r["step"] for r in m.read()] == [100]


def test_a_number_that_is_not_finite_never_reaches_the_page(tmp_path):
    """JSON has no NaN: a diverged loss in metrics.jsonl must not make the whole answer unreadable for the browser."""
    assert dash._r(float("nan")) is None and dash._r(float("inf")) is None and dash._r(None) is None and dash._r(0.123456) == 0.1235
    p = tmp_path / "metrics.jsonl"
    p.write_text('{"step": 50, "loss_value": NaN, "loss_policy": 0.7, "lr": Infinity}\n{"step": 100, "loss_value": 0.5, "loss_policy": 0.7, "lr": 1e-4}\n')
    rows = dash._Metrics(p).read()
    assert rows[0]["loss_value"] is None and rows[0]["lr"] is None and rows[1]["loss_value"] == 0.5
    assert dash.loss_summary(rows)["training"]["value"] == 0.5 and dash.loss_series(rows)["vTrain"] == [None, 0.5]
    body = dash.dumps({"a": float("nan"), "b": [1.5, float("-inf"), {"c": float("inf")}], "d": "NaN", "e": None})
    assert json.loads(body) == {"a": None, "b": [1.5, None, {"c": None}], "d": "NaN", "e": None} and b"NaN," not in body
    assert dash.dumps({"x": 1.25}) == b'{"x":1.25}'
    rd = fake_run(tmp_path / "home-1")
    with open(rd / "metrics.jsonl", "a") as f:
        f.write(' x}\n{"t": 5.0, "step": 60, "loss_value": NaN, "loss_policy": NaN, "lr": NaN, "positions_seen": 2000}\n')
    doc = json.loads(dash.dumps(collect(rd, tmp_path / "no-guard.log", wait=True)))       # parses: no bare NaN in it
    assert doc["training"]["step"] == 60 and doc["training"]["lr"] is None


def test_steps_per_hour():
    rows = [{"t": 1000.0 + 240 * i, "step": 50 * i} for i in range(40)]
    assert dash.steps_per_hour(rows) == pytest.approx(750)             # 50 steps every 240 s, over the last hour of rows
    assert dash.steps_per_hour(rows[:1]) is None and dash.steps_per_hour([]) is None
    assert dash.steps_per_hour([{"t": 0.0, "step": 0}, {"t": 7200.0, "step": 100}]) is None      # nothing within the last hour


# ---------------------------------------------------------------------------------------------------------------------
# the server
# ---------------------------------------------------------------------------------------------------------------------

def test_server_serves_page_and_data(tmp_path):
    rd = fake_run(tmp_path / "home-1")
    srv = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(rd, tmp_path / "no-guard.log"))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        base = f"http://127.0.0.1:{srv.server_address[1]}"
        page = urllib.request.urlopen(base + "/").read().decode()
        assert "<title>Riftforge training</title>" in page
        data = json.loads(urllib.request.urlopen(base + "/api/data").read())
        assert data["run"] == "home-1" and data["fixed"] is True and "history" in data and "decks" in data
        fast = json.loads(urllib.request.urlopen(base + "/api/data?fast=1").read())
        assert fast["run"] == "home-1" and "history" not in fast and "decks" not in fast and fast["runs"][0]["name"] == "home-1"
        # a client that accepts gzip gets it
        req = urllib.request.Request(base + "/api/data", headers={"Accept-Encoding": "gzip"})
        with urllib.request.urlopen(req) as r:
            assert r.headers["Content-Encoding"] == "gzip"
            assert json.loads(gzip.decompress(r.read()))["run"] == "home-1"
        try:
            urllib.request.urlopen(base + "/etc/passwd")
            raise AssertionError("expected 404")
        except urllib.error.HTTPError as e:
            assert e.code == 404
        # a request that fails inside answers 500 with the reason (the page keeps its last data and asks again)
        (rd / "elo.csv").write_text(",".join(FIELDS) + "\n" + elo_row(1500, "searchai", 2, 14, t=1000) + "\n" + elo_row(3000, "searchai", 9, 7, t=2000) + "\n")
        real = dash.strength_summary
        dash.strength_summary = lambda *a, **k: 1 / 0
        try:
            urllib.request.urlopen(base + "/api/data?fast=1")
            raise AssertionError("expected 500")
        except urllib.error.HTTPError as e:
            assert e.code == 500 and "ZeroDivisionError" in e.reason
        finally:
            dash.strength_summary = real
        assert json.loads(urllib.request.urlopen(base + "/api/data?fast=1").read())["strength"]["latestStep"] == 3000
    finally:
        srv.shutdown()
        srv.server_close()


def test_server_follows_runs_root_and_picks_by_name(tmp_path):
    root = tmp_path / "runs"
    old, live = fake_run(root / "epyc-3"), fake_run(root / "exploit-1")
    (root / "notes").mkdir()                                   # no status.json: not a run
    (old / "run.pid").unlink(missing_ok=True)
    os.utime(old / "status.json", (2e9, 2e9))                  # the stopped run was updated last: still not the default
    srv = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(None, tmp_path / "no-guard.log", runs_root=root))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        base = f"http://127.0.0.1:{srv.server_address[1]}/api/data"
        get = lambda q="": json.loads(urllib.request.urlopen(base + q).read())   # noqa: E731
        d = get("?fast=1")
        assert d["run"] == "exploit-1"                         # the running run
        assert [r["name"] for r in d["runs"]] == ["epyc-3", "exploit-1"] and [r["running"] for r in d["runs"]] == [False, True]
        assert get("?run=epyc-3&fast=1")["run"] == "epyc-3"
        assert get("?run=../../etc&fast=1")["run"] == "exploit-1"     # only names of run directories are accepted
        assert get("?run=notes&fast=1")["run"] == "exploit-1"
    finally:
        srv.shutdown()
        srv.server_close()


def test_eval_schedule_running_eta_weighted_by_measured_opponent_cost(tmp_path):
    """A running eval's ETA uses each opponent's seconds per game from the previous eval's progress lines (best games
    cost twice the others here), and the next eval is the newest evaluated step + every."""
    from riftzero.dashboard import eval_schedule
    rd = tmp_path / "run"
    (rd / "eval").mkdir(parents=True)
    (rd / "ckpt").mkdir()
    cfg = {"train": {"ckptEverySteps": 500}, "eval": {"everyCheckpoints": 12}}
    # finished eval at step 6000: one shard, searchai 10 s/game, best 20 s/game, bot 10 s/game
    t0 = 1000.0
    rows = [{"t": t0, "start": True, "games": 2, "opponents": ["searchai", "best", "bot"], "procs": 1}]
    t = t0
    for opp, c in (("searchai", 10), ("best", 20), ("bot", 10)):
        for k in range(2):
            t += c
            rows.append({"t": t, "game": True, "opp": opp, "k": k, "shard": 0})
    rows.append({"t": t, "done": True})
    (rd / "eval" / "progress-6000.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
    (rd / "ckpt" / "eval_step.txt").write_text("12000")
    # running eval at step 12000: started 40 s ago, both searchai games done (2 × 10 of 80 weighted units)
    now = time.time()
    run = [{"t": now - 40, "start": True, "games": 2, "opponents": ["searchai", "best", "bot"], "procs": 1},
           {"t": now - 30, "game": True, "opp": "searchai", "k": 0, "shard": 0},
           {"t": now - 20, "game": True, "opp": "searchai", "k": 1, "shard": 0}]
    (rd / "eval" / "progress-12000.jsonl").write_text("".join(json.dumps(r) + "\n" for r in run))
    metrics = [{"t": now - 3600, "step": 10000}, {"t": now, "step": 12400}]
    s = eval_schedule(rd, cfg, [], metrics)
    r = s["running"]
    assert r["step"] == 12000 and r["done"] == 2 and r["total"] == 6 and r["weighted"]
    # 20 of 80 weighted units done in 40 s → 120 s left (a plain game count would say 80 s)
    assert abs(r["eta"] - 120) < 2
    assert s["nextStep"] == 18000 and s["lastDuration"] == 80
    assert abs(s["stepsPerHour"] - 2400) < 1 and abs(s["startsIn"] - (18000 - 12400) / 2400 * 3600) < 2
    # only the newest progress files are opened, however long the run: an older unfinished file is not "running"
    for step in range(500, 5000, 500):
        (rd / "eval" / f"progress-{step}.jsonl").write_text(json.dumps({"t": now - 60, "start": True, "games": 2, "opponents": ["bot"]}) + "\n")
    assert eval_schedule(rd, cfg, [], metrics)["running"]["step"] == 12000
    # a run that is stopped, or whose launcher says no eval is running (its process died), has no eval "running",
    # whatever the unfinished progress file says
    assert "running" not in eval_schedule(rd, cfg, [], metrics, live=False) and eval_schedule(rd, cfg, [], metrics, live=True)["running"]["step"] == 12000
    # the eval finished: no running eval, the next one is due
    with open(rd / "eval" / "progress-12000.jsonl", "a") as f:
        f.write(json.dumps({"t": now, "done": True}) + "\n")
    s = eval_schedule(rd, cfg, [], metrics)
    assert "running" not in s and s["nextStep"] == 18000 and s["lastDuration"] == pytest.approx(40)


def test_opponent_stats_windows_score_and_interval(tmp_path):
    """scripts/status.sh: training games vs fixed opponents (workers/wNNN-opponents.jsonl): per opponent over the last
    6 h and 24 h, draws and timeouts count half, errors are left out, older lines are ignored, every worker's file is
    summed."""
    from riftzero.status import jsonl_since, opponent_stats
    rd = tmp_path / "run"
    (rd / "workers").mkdir(parents=True)
    now, h = 1_000_000.0, 3600.0

    def line(t, opp, result, turns=20, seat=0):
        return json.dumps({"t": t, "opp": opp, "seat": seat, "result": result, "turns": turns, "ms": 1000})
    w0 = [line(now - 30 * h, "bot", "win"),                                       # older than 24 h: ignored
          line(now - 20 * h, "bot", "loss"), line(now - 20 * h, "bot", "loss"),   # in the 24 h window only
          line(now - 2 * h, "bot", "win", turns=10), line(now - 1 * h, "bot", "timeout", turns=61),
          line(now - 1 * h, "searchai", "loss"), line(now - 0.5 * h, "bot", "error")]
    w1 = [line(now - 12 * h, "best", "draw"), line(now - 3 * h, "bot", "win", turns=30, seat=1)]
    (rd / "workers" / "w000-opponents.jsonl").write_text("\n".join(w0) + "\n" + '{"t": 999999, "opp": "bo')   # line being written
    (rd / "workers" / "w001-opponents.jsonl").write_text("\n".join(w1) + "\n")
    (rd / "workers" / "w000.json").write_text("{}")             # the worker stats file is not an opponents file
    s = opponent_stats(rd, now=now)
    assert s["windows"] == [6, 24] and list(s["byOpponent"]) == ["best", "bot", "searchai"]
    b6, b24 = s["byOpponent"]["bot"]["6"], s["byOpponent"]["bot"]["24"]
    assert (b6["wins"], b6["losses"], b6["draws"], b6["timeouts"], b6["errors"], b6["games"]) == (2, 0, 1, 1, 1, 3)
    assert abs(b6["rate"] - 2.5 / 3) < 1e-9 and abs(b6["avgTurns"] - (10 + 61 + 30) / 3) < 1e-9
    assert (b6["lo"], b6["hi"]) == wilson(2.5 / 3, 3) and 0 < b6["lo"] < b6["rate"] < b6["hi"] <= 1
    assert (b24["wins"], b24["losses"], b24["draws"], b24["games"]) == (2, 2, 1, 5) and abs(b24["rate"] - 0.5) < 1e-9
    assert s["byOpponent"]["best"]["6"]["games"] == 0 and s["byOpponent"]["best"]["6"]["rate"] is None
    assert s["byOpponent"]["best"]["24"]["rate"] == 0.5
    assert s["byOpponent"]["searchai"]["6"]["rate"] == 0.0 and s["byOpponent"]["searchai"]["6"]["hi"] > 0.3
    big = rd / "workers" / "w002-opponents.jsonl"
    big.write_text("".join(line(now - 48 * h + i * 60, "bot", "win") + "\n" for i in range(3000)))
    want = [r for r in map(json.loads, big.read_text().splitlines()) if r["t"] >= now - 24 * h]
    assert jsonl_since(big, now - 24 * h, block=777) == want and len(want) > 1000
    assert opponent_stats(tmp_path / "missing", now=now)["byOpponent"] == {}


# ---------------------------------------------------------------------------------------------------------------------
# change markers and the thermal guard
# ---------------------------------------------------------------------------------------------------------------------

def test_short_labels():
    from riftzero.dashboard import short_label
    assert short_label("epyc-3 start: schema v2 3747784266, surgered from epyc-2 step 47988") == "epyc-3 start"
    assert short_label("search.knownCards on (paired match +16 Elo, -13..+44); hid-deal code merged, off") == "search.knownCards on"
    assert short_label("restart at 15:28 after the crash") == "restart at 15:28 after the crash"          # a time is not a clause
    assert short_label("Even practice (decks.weights removed, 1632d74) and training opponents") == "Even practice"
    long = short_label("Rules bot / SearchAI weigh 'choose a player' by lookahead (fc0563a, no eval deck has the cards)")
    assert long == "Rules bot / SearchAI weigh 'choose a player'…" and len(long) <= dash.SHORT_LABEL + 1
    assert short_label("Viktor, Ornn, Fiora, Kha'Zix added to the training pool (evals stay)") == "Viktor, Ornn, Fiora, Kha'Zix added to the…"
    assert short_label("x" * 80) == "x" * 44 + "…" and short_label("lr 3e-4 -> 2e-4") == "lr 3e-4 -> 2e-4"


def test_read_events_sorted_tolerant_and_in_collect(tmp_path):
    """runs/<name>/events.jsonl: change markers. Missing file = none; lines without a label or not JSON are skipped;
    an unknown kind counts as a change; sorted by step (no step last), then time; each has a short label."""
    from riftzero.dashboard import read_events
    rd = fake_run(tmp_path / "home-1")
    assert read_events(rd) == [] and collect(rd, tmp_path / "x.log", wait=True)["history"]["events"] == []
    lines = [{"t": 300.0, "step": 900, "label": "Restart: two engine fixes", "kind": "change"},
             {"t": 200.0, "step": 900, "label": "Crash: OOM", "kind": "incident", "short": "Out of memory"},
             {"t": 100.0, "step": 50, "label": " lr 3e-4 -> 2e-4 ", "kind": "tweak"},
             {"t": 50.0, "label": "no step"},
             {"t": 60.0, "step": 70, "label": ""},            # no label: skipped
             {"t": 70.0, "step": "x", "label": "bad step"},   # step not a number: kept, without a step
             {"t": 10.0, "step": 0, "kind": "start", "label": "start: code abc (main)", "code": {"commit": "abc"}}]   # the launcher's own
    (rd / "events.jsonl").write_text("".join(json.dumps(r) + "\n" for r in lines) + "not json\n" + '{"t": 1, "st')
    ev = read_events(rd)
    assert [e["label"] for e in ev] == ["lr 3e-4 -> 2e-4", "Crash: OOM", "Restart: two engine fixes", "no step", "bad step"]
    assert ev[0] == {"t": 100.0, "step": 50, "label": "lr 3e-4 -> 2e-4", "short": "lr 3e-4 -> 2e-4", "kind": "change"}
    assert ev[1]["kind"] == "incident" and ev[1]["short"] == "Out of memory" and ev[2]["short"] == "Restart"
    assert ev[3]["step"] is None and ev[4]["step"] is None
    d = collect(rd, tmp_path / "x.log", wait=True)
    assert d["history"]["events"] == ev and d["code"]["start"]["code"] == {"commit": "abc"}
    assert dash._last_marker(ev)["label"] == "Restart: two engine fixes" and dash._last_marker([]) is None


def _guard_line(t: float, sensors_age: float, ddr="60", cpu="65", m2="39", extra="") -> str:
    from datetime import datetime, timezone
    def iso(x):
        return datetime.fromtimestamp(x, timezone.utc).isoformat(timespec="seconds")
    return f"{iso(t)} sensors@{iso(t - sensors_age)} ddr5_max={ddr} cpu={cpu} m2={m2}{(' ' + extra) if extra else ''}\n"


def test_read_health_fresh_stale_missing_and_the_days_peak(tmp_path):
    """The temperatures from ~/thermal-guard.log: newest line, colour level per sensor against the guard's limits
    (DDR5 80, CPU 90, M.2 78; amber within 5 °C), "running" only if the newest line is under 3 minutes old, and each
    sensor's highest reading of the 24 hours up to the newest line."""
    from riftzero.dashboard import read_health
    now = 1_795_890_000.0
    log = tmp_path / "thermal-guard.log"
    missing = read_health(tmp_path / "nope.log", now=now)
    assert missing["exists"] is False and "temps" not in missing and missing["path"].endswith("nope.log")
    assert missing["limits"] == {"ddr5": 80, "cpu": 90, "m2": 78}
    log.write_text("garbage\n")
    assert read_health(log, now=now)["exists"] is True and "guardT" not in read_health(log, now=now)
    # fresh: the newest line counts; a half-written last line is skipped; the peak looks back a day and no further
    log.write_text(_guard_line(now - 30 * 3600, 60, ddr="79", cpu="88") + _guard_line(now - 5 * 3600, 60, ddr="71", cpu="64", m2="44")
                   + _guard_line(now - 600, 60, ddr="66") + _guard_line(now - 30, 58) + "2026-11-28T18:2")
    h = read_health(log, now=now)
    assert h["running"] and not h["sensorsStale"] and h["alert"] is None
    assert abs(h["guardAge"] - 30) < 1e-6 and abs(h["sensorsAge"] - 88) < 1e-6
    assert {k: (v["c"], v["level"], v["peak"]) for k, v in h["temps"].items()} == {"ddr5": (60, "ok", 71), "cpu": (65, "ok", 65), "m2": (39, "ok", 44)}
    # levels: warn within 5 °C of the limit, crit at it; 0 / blank = unknown (the guard found no sensor)
    log.write_text(_guard_line(now - 30, 58, ddr="76", cpu="90", m2="0"))
    t = read_health(log, now=now)["temps"]
    assert (t["ddr5"]["level"], t["cpu"]["level"], t["m2"]["level"], t["m2"]["c"], t["m2"]["peak"]) == ("warn", "crit", "unknown", None, None)
    log.write_text(_guard_line(now - 30, 58, cpu=""))
    assert read_health(log, now=now)["temps"]["cpu"] == {"c": None, "limit": 90, "level": "unknown", "peak": None}
    # guard stopped: the newest line is 10 minutes old
    log.write_text(_guard_line(now - 600, 58))
    h = read_health(log, now=now)
    assert h["running"] is False and h["sensorsStale"] is True
    # guard running but the sensor log is old: its WARNING line follows the plain one, with the same guard time
    line = _guard_line(now - 20, 400)
    log.write_text(line + _guard_line(now - 20, 400, extra="WARNING: sensor log is 400s old"))
    h = read_health(log, now=now)
    assert h["running"] and h["sensorsStale"] and h["alert"] == "WARNING: sensor log is 400s old"
    # collect passes the configured path through
    rd = fake_run(tmp_path / "home-1")
    assert collect(rd, thermal_log=log, slow=False)["health"]["path"] == str(log)
    assert collect(rd, thermal_log=tmp_path / "nope.log", slow=False)["health"]["exists"] is False


# ---------------------------------------------------------------------------------------------------------------------
# losses: training positions next to unseen games
# ---------------------------------------------------------------------------------------------------------------------

def test_loss_summary_training_held_out_and_new_positions():
    """Three figures side by side, over the same stretch of steps: the trainer's batches (smoothed over its last 40
    rows), the frozen held-out games and the new positions before training (each the mean of the last 8 checkpoint
    readings, which the log repeats on the rows between checkpoints)."""
    from riftzero.dashboard import loss_summary
    assert loss_summary([]) == {"training": None, "heldOut": None, "fresh": None, "valueTargetQ": 0.0, "qSinceStep": None}
    rows = []
    for ck in range(12):                                   # a checkpoint every 5 rows; its readings repeat until the next
        for j in range(5):
            step = 50 * (5 * ck + j)
            rows.append({"step": step, "loss_value": 0.30, "loss_policy": 0.70, "held_v_mse": 0.60 - 0.01 * ck, "held_v_corr": 0.6,
                         "held_pi_ce": 1.0 + 0.01 * ck, "held_n": 16384, "fresh_v_mse": 0.58 + (0.02 if ck % 2 else -0.02),
                         "fresh_v_corr": 0.62, "fresh_pi_ce": 0.69, "fresh_n": 10000 + ck})
    rows[0].update(held_v_mse=None, held_pi_ce=None, fresh_v_mse=None)      # before the first checkpoint: no reading
    s = loss_summary(rows)
    assert s["training"] == {"step": 2950, "value": 0.3, "policy": 0.7}
    h, f = s["heldOut"], s["fresh"]
    # the last 8 checkpoints are ck 4..11: held-out 0.56 down to 0.49
    assert h["checks"] == 8 and h["value"] == pytest.approx(0.525) and h["policy"] == pytest.approx(1.075) and h["fromStep"] == 50 * 20
    assert h["latest"] == {"step": 50 * 55, "value": 0.49, "corr": 0.6, "policy": 1.11, "positions": 16384}
    assert f["value"] == pytest.approx(0.58) and f["latest"]["value"] == 0.6 and f["latest"]["positions"] == 10011    # the noisy line averages out
    # fewer checkpoints than 8: all of them
    assert loss_summary(rows[:12])["heldOut"]["checks"] == 3 and loss_summary(rows[:1])["heldOut"] is None
    # the training figure is the plain mean of the last 40 rows: the same 2,000 steps as the eight checkpoint readings
    ramp = [{"step": 50 * i, "loss_value": float(i), "loss_policy": 2.0 * i} for i in range(100)]
    assert loss_summary(ramp)["training"] == {"step": 4950, "value": 79.5, "policy": 159.0}
    # a run whose log has no such readings is not walked to its start on every request: the last 2,000 rows are looked at
    old = [{"step": 0, "loss_value": 0.5, "held_v_mse": 0.7, "held_pi_ce": 1.0}] + [{"step": 50 * i, "loss_value": 0.5} for i in range(1, dash.LOSS_SCAN + 5)]
    assert loss_summary(old)["heldOut"] is None and loss_summary(old[:dash.LOSS_SCAN])["heldOut"]["value"] == 0.7
    # train.valueTargetQ: the training loss is against an easier target; the step it started comes from the newest marker naming it
    events = [{"step": 30, "label": "value target 0.9z+0.1q"}, {"step": 45, "label": "Value target 0.75 z + 0.25 q"}, {"step": 48, "label": "lr change"}]
    assert loss_summary(rows, 0.25, events)["qSinceStep"] == 45 and loss_summary(rows, 0.25, events)["valueTargetQ"] == 0.25
    assert loss_summary(rows, 0.25, [])["qSinceStep"] is None and loss_summary(rows, 0.0, events)["qSinceStep"] is None


def test_loss_series_buckets_the_whole_run():
    from riftzero.dashboard import loss_series
    assert loss_series([]) == {"step": [], "vTrain": [], "vHeld": [], "vFresh": [], "pTrain": [], "pHeld": [], "pFresh": []}
    rows = [{"step": 50 * i, "loss_value": 1.0 - i / 1000, "loss_policy": 2.0, "held_v_mse": 0.5 if i >= 500 else None, "fresh_v_mse": None,
             "held_pi_ce": None, "fresh_pi_ce": 0.7} for i in range(1000)]
    s = loss_series(rows, max_points=100)
    assert len(s["step"]) == 100 and all(len(v) == 100 for v in s.values())
    assert s["step"][0] == 225 and s["step"][-1] == 49725 and s["step"] == sorted(s["step"])             # the mean step of each bucket's rows
    assert s["vTrain"][0] == pytest.approx(1.0 - 4.5 / 1000) and s["vTrain"][-1] == pytest.approx(1.0 - 994.5 / 1000)   # bucket means
    assert s["vHeld"][:50] == [None] * 50 and s["vHeld"][50:] == [0.5] * 50 and s["vFresh"] == [None] * 100 and s["pFresh"] == [0.7] * 100
    short = loss_series(rows[:7], max_points=100)
    assert short["step"] == [0, 50, 100, 150, 200, 250, 300]                # fewer rows than buckets: one each


# ---------------------------------------------------------------------------------------------------------------------
# strength: the line-up's averages, the trend
# ---------------------------------------------------------------------------------------------------------------------

def test_eval_trend_slope_in_elo_per_10k_steps():
    from riftzero.dashboard import eval_trend
    assert eval_trend([(1500 * i, 0.5, 120) for i in range(7)]) is None                      # needs 8 evals
    assert eval_trend([(3000, 0.5, 120)] * 10) is None                                       # all at one step: no slope
    flat = eval_trend([(1500 * i, 0.55, 120) for i in range(20)])
    assert flat["eloPer10k"] == pytest.approx(0.0) and flat["z"] == pytest.approx(0.0) and flat["lo"] < 0 < flat["hi"]
    assert (flat["evals"], flat["games"], flat["fromStep"], flat["toStep"]) == (20, 2400, 0, 28500)
    # one point of score per 10,000 steps at 50% is 400 / ln(10) * 0.01 / 0.25 = 6.95 Elo per 10,000 steps
    up = eval_trend([(1500 * i, 0.5 + 0.01 * (1500 * i - 14250) / 10000, 120) for i in range(20)])
    assert up["eloPer10k"] == pytest.approx(6.949, abs=0.01) and up["z"] > 0 and up["lo"] < up["eloPer10k"] < up["hi"]
    down = eval_trend([(s, 1 - x, n) for s, x, n in [(1500 * i, 0.5 + 0.01 * (1500 * i - 14250) / 10000, 120) for i in range(20)]])
    assert down["eloPer10k"] == pytest.approx(-up["eloPer10k"]) and down["z"] == pytest.approx(-up["z"])
    # only the last 60 evals count, and more evals narrow the range
    long = [(1500 * i, 0.6, 120) for i in range(200)]
    assert eval_trend(long)["evals"] == 60 and eval_trend(long)["fromStep"] == 1500 * 140
    assert eval_trend(long)["hi"] < flat["hi"] / 3
    # the standard error is right for independent games: over many flat series, z has a spread of about 1
    rng = random.Random(5)
    zs = []
    for _ in range(400):
        pts = [(1500 * i, sum(rng.random() < 0.55 for _ in range(120)) / 120, 120) for i in range(30)]
        zs.append(eval_trend(pts)["z"])
    sd = (sum(z * z for z in zs) / len(zs)) ** 0.5
    assert 0.85 < sd < 1.15, sd
    assert sum(abs(z) > 1.96 for z in zs) / len(zs) < 0.10


def _eval_files(rd: Path, step: int, t_ms: int, fixed: dict, panel: dict | None = None) -> None:
    """One eval file: `fixed` = {opponent: results string by game number}, `panel` = {opponent: (wins, losses)}."""
    results = [{"opponent": o, "games": len(r), "wins": r.count("W"), "losses": r.count("L"), "draws": r.count("D"), "errors": 0,
                "perGame": [{"k": k, "result": x, "turns": 9} for k, x in enumerate(r)]} for o, r in fixed.items()]
    doc: dict = {"step": step, "time": t_ms, "results": results}
    if panel:
        for o, (w, l) in panel.items():
            games = [{"k": k, "result": "W" if k < w else "L", "turns": 9, "deck": "home-azir", "vs": "home-vex", "first": k % 2, "deal": k // 2} for k in range(w + l)]
            results.append({"opponent": o, "games": w + l, "wins": w, "losses": l, "draws": 0, "errors": 0, "schedule": "panel", "perGame": games})
        doc["panel"] = {"from": 0, "deals": 2, "next": 2, "cycle": 3, "decks": ["home-azir", "home-vex", "pool-ezreal"], "opponents": list(panel),
                        "net": {"sha256": "aaa", "step": 199500}}
    (rd / "eval").mkdir(parents=True, exist_ok=True)
    (rd / "eval" / f"step-{step}.json").write_text(json.dumps(doc))


def test_strength_summary_line_up_averages_and_series(tmp_path):
    """The newest eval's opponents, the panel first: each with the average of its last 17 evals (pooled games, 95%
    range, Elo), the newest eval alone, the trend and the drift state; and the chart series behind them."""
    from riftzero.dashboard import read_eval_files, read_evals, strength_summary
    rd = tmp_path / "run"
    rows = []
    for i in range(20):                                 # the old line-up: epyc2 on 8 fixed deals, the bot
        step, t = 1500 * (i + 1), 3_600_000 * 2 * (i + 1)
        _eval_files(rd, step, t, {"epyc2": "WLWL" + "WWWW", "bot": "WWWW"})
        rows += [elo_row(step, "epyc2", 6, 2, t=t), elo_row(step, "bot", 4, 0, t=t)]
    for i in range(20, 23):                             # the new line-up: the panel, epyc2 on its first 4 deals, strong SearchAI
        step, t = 1500 * (i + 1), 3_600_000 * 2 * (i + 1)
        _eval_files(rd, step, t, {"epyc2": "WLLW"}, {"panel": (7, 5), "searchai:strong": (4, 0)})
        rows += [elo_row(step, "panel", 7, 5, t=t), elo_row(step, "epyc2", 2, 2, t=t), elo_row(step, "searchai:strong", 4, 0, t=t)]
    write_elo(rd, rows)
    events = [{"t": 1.0, "step": 30001, "label": "new line-up", "short": "new line-up", "kind": "change"}]
    summary, series = strength_summary(read_evals(rd), events, read_eval_files(rd), pool_decks=3, eval_decks=2)
    assert summary["lineup"] == ["panel", "epyc2", "searchai:strong"] and summary["main"] == "panel"       # the bot is no longer evaluated
    assert summary["latestStep"] == 34500 and summary["latestT"] == 7200 * 23 and summary["evalGapH"] == 2.0
    assert summary["panel"] == {"netStep": 199500, "decks": 3} and summary["poolDecks"] == 3
    p = summary["series"]["panel"]
    assert (p["name"], p["short"], p["schedule"], p["decks"], p["common"]) == ("its frozen step-199,500 self", "frozen self", "panel", 3, None)
    lo, hi = wilson(21 / 36, 36)
    assert p["avg"] == {"evals": 3, "games": 36, "rate": round(21 / 36, 4), "lo": round(lo, 4), "hi": round(hi, 4),
                        "elo": round(elo_from_score(21 / 36, 36), 1), "eloLo": p["avg"]["eloLo"], "eloHi": p["avg"]["eloHi"], "fromStep": 31500}
    assert p["avg"]["eloLo"] < p["avg"]["elo"] < p["avg"]["eloHi"]
    assert p["latest"] == {"step": 34500, "t": 7200 * 23, "games": 12, "wins": 7, "losses": 5, "draws": 0, "rate": round(7 / 12, 4),
                           "lo": round(wilson(7 / 12, 12)[0], 4), "hi": round(wilson(7 / 12, 12)[1], 4)}
    assert p["trend"] is None and p["drift"] == {"state": "none", "evals": 3}                           # three evals: no trend, no reference
    # epyc2 now plays the first 4 of its 8 deals: every earlier eval is scored on those 4 games (2 wins of 4), not on elo.csv's 6 of 8
    e = summary["series"]["epyc2"]
    assert (e["name"], e["decks"], e["common"], e["schedule"]) == ("epyc-2's final net", 2, 4, "fixed")
    assert e["avg"]["evals"] == 17 and e["avg"]["games"] == 68 and e["avg"]["rate"] == 0.5 and e["avg"]["elo"] == 0.0
    assert e["trend"]["evals"] == 23 and e["trend"]["eloPer10k"] == pytest.approx(0.0, abs=0.01)
    assert e["drift"]["state"] == "ok" and e["drift"]["marker"] == 30001 and e["drift"]["refEvals"] == 17 and e["drift"]["sinceEvals"] == 3
    assert [pt[:6] for pt in series["epyc2"]["points"][:2]] == [[1500, 7200, 4, 2, 2, 0.5], [3000, 14400, 4, 2, 2, 0.5]]
    assert len(series["epyc2"]["points"]) == 23 and series["epyc2"]["common"] == 4
    pt = series["panel"]["points"][-1]
    assert pt == [34500, 7200 * 23, 12, 7, 5, round(7 / 12, 4), p["latest"]["lo"], p["latest"]["hi"], round(21 / 36, 4), 0]
    assert summary["series"]["searchai:strong"]["avg"]["rate"] == 1.0 and summary["series"]["searchai:strong"]["avg"]["hi"] == 1.0
    assert set(series) == {"panel", "epyc2", "searchai:strong"}
    json.dumps([summary, series])
    assert strength_summary([], [], []) == ({"lineup": [], "main": None, "latestStep": None, "latestT": None, "evalGapH": None, "panel": None,
                                            "poolDecks": 0, "series": {}}, {})


def test_opponent_names():
    from riftzero.dashboard import opponent_name
    assert opponent_name("panel", 199500) == "its frozen step-199,500 self" and opponent_name("panel") == "the frozen panel net"
    assert opponent_name("epyc2") == "epyc-2's final net" and opponent_name("searchai:strong") == "strong SearchAI"
    assert opponent_name("best", None, {95258}) == "the frozen step-95,258 net"          # an exploiter run: the target never moves
    assert opponent_name("best", None, {0}) == "the frozen target net"                   # frozen, but the run's records don't say which step
    assert opponent_name("best", None, {1500, 3000}) == "the previous checkpoint" and opponent_name("best", None, {None}) == "the previous checkpoint"
    assert opponent_name("mystery") == "mystery"
    from riftzero.dashboard import opponent_short
    assert opponent_short("panel") == "frozen self" and opponent_short("epyc2") == "epyc-2" and opponent_short("mystery") == "mystery"
    assert opponent_short("best", {95258}) == "frozen target" and opponent_short("best", {1500, 3000}) == "previous checkpoint"


def test_line_up_order_a_frozen_best_leads_a_moving_one_trails(tmp_path):
    """Which line is the headline: the panel, then the frozen nets, then SearchAI and the bot. `best` leads only when it
    is a fixed target (an exploiter run); as the previous checkpoint it is a moving opponent and comes last."""
    from riftzero.dashboard import read_evals, strength_summary
    rd = tmp_path / "old"
    rd.mkdir()
    write_elo(rd, [elo_row(1500, o, 5, 5, t=1000, best=0 if s == 1500 else 1500) for s in (1500,) for o in ("best", "searchai", "bot")]
              + [elo_row(3000, o, 6, 4, t=2000, best=1500) for o in ("best", "searchai", "bot")])
    summary, _ = strength_summary(read_evals(rd), [], [])
    assert summary["lineup"] == ["searchai", "bot", "best"] and summary["series"]["best"]["name"] == "the previous checkpoint"
    ex = tmp_path / "exploit"
    ex.mkdir()
    write_elo(ex, [elo_row(s, o, 5, 5, t=s, best=95258) for s in (1500, 3000) for o in ("best", "searchai", "bot")])
    summary, _ = strength_summary(read_evals(ex), [], [])
    assert summary["lineup"] == ["best", "searchai", "bot"] and summary["series"]["best"]["name"] == "the frozen step-95,258 net"
    assert summary["series"]["best"]["short"] == "frozen target"


def test_strength_is_worked_out_again_only_when_the_eval_records_change(tmp_path, monkeypatch):
    rd = fake_run(tmp_path / "home-1")
    calls = []
    real = dash.strength_summary
    monkeypatch.setattr(dash, "strength_summary", lambda *a, **k: (calls.append(1), real(*a, **k))[1])
    collect(rd, tmp_path / "x.log", slow=False)
    collect(rd, tmp_path / "x.log", slow=False)
    assert len(calls) == 1
    write_elo(rd, [elo_row(1500, "searchai", 2, 14, t=1000), elo_row(3000, "searchai", 9, 7, t=2000)])
    d = collect(rd, tmp_path / "x.log", slow=False)
    assert len(calls) == 2 and d["strength"]["latestStep"] == 3000
    (rd / "events.jsonl").write_text(json.dumps({"t": 5.0, "step": 2000, "label": "a change", "kind": "change"}) + "\n")
    collect(rd, tmp_path / "x.log", slow=False)
    assert len(calls) == 3


# ---------------------------------------------------------------------------------------------------------------------
# the one status at the top
# ---------------------------------------------------------------------------------------------------------------------

NOW = 1_800_000_000.0


def _attention(**over):
    base = dict(
        run="epyc-3", running=True, now=NOW,
        status={"state": "running", "updated": NOW - 5},
        health={"exists": True, "running": True, "sensorsStale": False, "guardAge": 30.0, "sensorsAge": 80.0, "alert": None,
                "temps": {"ddr5": {"c": 66, "limit": 80, "level": "ok"}, "cpu": {"c": 69, "limit": 90, "level": "ok"}, "m2": {"c": 39, "limit": 78, "level": "ok"}}},
        training={"stepT": NOW - 200, "workers": 120, "workersAlive": 120},
        errors={"total": 7, "last6h": 0, "last24h": 0, "newestT": NOW - 9 * 86400},
        servers={"count": 4, "alive": 4},
        strength={"lineup": ["panel"], "evalGapH": 2.4, "latestT": NOW - 3600,
                  "series": {"panel": {"name": "its frozen step-199,500 self", "drift": {"state": "none", "evals": 9}}}})
    base.update(over)
    return dash.attention(**base)


def test_attention_all_good_and_stopped():
    assert _attention() == {"level": "ok", "items": []}            # old engine errors (9 days ago) are not attention
    stopped = _attention(running=False, status={"state": "stopped", "reason": "STOP file", "updated": NOW - 86400})
    assert stopped == {"level": "stopped", "items": []}             # a stopped run's stale files and idle workers are not faults
    assert _attention(running=False, status=None)["level"] == "stopped"
    assert _attention(running=False, status={"state": "stopped", "reason": "trainer finished"})["level"] == "stopped"
    # the launcher stopping the run itself is what it writes as state "stopped" with a reason that starts "ABORT" (launch.py abort())
    err = _attention(running=False, status={"state": "stopped", "reason": "ABORT: trainer exited with code 1", "updated": NOW - 60})
    assert err == {"level": "crit", "items": [{"level": "crit", "text": "The launcher stopped the run itself: trainer exited with code 1."}]}
    assert _attention(running=False, status={"state": "error", "reason": ""})["items"][0]["text"] == "The launcher stopped the run itself."
    # a stopped run's records are history: its drift alarm, its last engine errors and its missing eval are not faults now
    drift = {"state": "alarm", "marker": 190910, "label": "x", "refMean": 0.635, "refEvals": 17, "sinceEvals": 21, "sinceMean": 0.588,
             "diff": -0.047, "z": -3.1, "alarmStep": 222500, "cusum": 6.2, "limit": 5.0}
    old = _attention(running=False, status={"state": "stopped", "reason": "STOP file"}, errors={"total": 3, "last6h": 2, "last24h": 3, "newestT": NOW - 60},
                     training={"stepT": NOW - 9000, "workers": 120, "workersAlive": 0}, servers={"count": 4, "alive": 0},
                     strength={"lineup": ["epyc2"], "evalGapH": 2.4, "latestT": NOW - 9 * 86400, "series": {"epyc2": {"name": "epyc-2's final net", "drift": drift}}})
    assert old == {"level": "stopped", "items": []}
    # the machine's temperatures are about now, whichever run is shown: at a limit is red, near one is listed
    hot = {"exists": True, "running": True, "sensorsStale": False, "guardAge": 30.0, "sensorsAge": 80.0, "alert": None,
           "temps": {"ddr5": {"c": 80, "limit": 80, "level": "crit"}, "cpu": {"c": 86, "limit": 90, "level": "warn"}}}
    a = _attention(running=False, status={"state": "stopped", "reason": "STOP file"}, health=hot)
    assert a["level"] == "crit" and [it["level"] for it in a["items"]] == ["crit", "warn"]
    near = _attention(running=False, status={"state": "stopped", "reason": "STOP file"}, health={**hot, "temps": {"cpu": hot["temps"]["cpu"]}})
    assert near["level"] == "stopped" and near["items"][0]["text"] == "CPU temperature 86 °C is within 5 °C of its 90 °C limit."


def test_attention_act_now():
    one = lambda **o: _attention(**o)   # noqa: E731
    a = one(status={"state": "running", "updated": NOW - 600})
    assert a["level"] == "crit" and "status file is 10 min old" in a["items"][0]["text"]
    a = one(training={"stepT": NOW - 45 * 60, "workers": 120, "workersAlive": 120})
    assert a["level"] == "crit" and a["items"][0]["text"] == "The trainer has not logged a step for 45 min."
    assert one(training={"stepT": NOW - 20 * 60, "workers": 120, "workersAlive": 120})["level"] == "ok"      # a restart takes a while
    a = one(errors={"total": 9, "last6h": 2, "last24h": 2, "newestT": NOW - 60})
    assert a["level"] == "crit" and a["items"][0]["text"] == "2 self-play games hit an engine error in the last 6 hours (runs/epyc-3/errors/)."
    health = {"exists": True, "running": True, "sensorsStale": False, "guardAge": 30.0, "sensorsAge": 80.0, "alert": "LIMIT CROSSED: ddr5 81 >= 80",
              "temps": {"ddr5": {"c": 81, "limit": 80, "level": "crit"}, "cpu": {"c": 86, "limit": 90, "level": "warn"}, "m2": {"c": 39, "limit": 78, "level": "ok"}}}
    a = one(health=health)
    assert a["level"] == "crit" and [it["level"] for it in a["items"]] == ["crit", "crit", "warn"]
    assert a["items"][0]["text"] == "DIMM temperature 81 °C is at its 80 °C limit." and a["items"][1]["text"].startswith("Thermal guard: LIMIT CROSSED")
    assert a["items"][2]["text"] == "CPU temperature 86 °C is within 5 °C of its 90 °C limit."
    # the guard is the safety net at full load: not running is act-now, but only while the run is
    dead = {**health, "running": False, "guardAge": 900.0, "alert": None, "temps": {}}
    a = one(health=dead)
    assert a["level"] == "crit" and a["items"][0]["text"].startswith("The thermal guard has not written for 15 min.")
    assert _attention(health=dead, running=False, status={"state": "stopped"}) == {"level": "stopped", "items": []}
    assert one(health={"exists": False, "path": "x", "limits": {}})["level"] == "ok"                      # no guard on this machine (the home PC)


def test_attention_worth_a_look():
    a = _attention(errors={"total": 9, "last6h": 0, "last24h": 3, "newestT": NOW - 10 * 3600})
    assert a["level"] == "warn" and a["items"][0]["text"] == "3 self-play games hit an engine error in the last 24 hours (runs/epyc-3/errors/)."
    a = _attention(training={"stepT": NOW - 200, "workers": 120, "workersAlive": 117})
    assert a["level"] == "warn" and a["items"][0]["text"] == "3 of 120 self-play workers are down."
    assert _attention(training={"stepT": NOW - 200, "workers": 120, "workersAlive": 119})["items"][0]["text"] == "1 of 120 self-play workers is down."
    a = _attention(servers={"count": 4, "alive": 3})
    assert a["level"] == "warn" and a["items"][0]["text"] == "1 of 4 inference servers has not reported for 2 minutes."
    stale = {"exists": True, "running": True, "sensorsStale": True, "guardAge": 20.0, "sensorsAge": 400.0, "alert": "WARNING: sensor log is 400s old", "temps": {}}
    a = _attention(health=stale)
    assert a["level"] == "warn" and a["items"][0]["text"] == "The thermal guard is running but its sensor readings are 6 min old."
    drift = {"state": "alarm", "marker": 190910, "label": "Practice weights", "refMean": 0.635, "refEvals": 17, "sinceEvals": 21, "sinceMean": 0.588,
             "diff": -0.047, "z": -3.1, "alarmStep": 222500, "cusum": 6.2, "limit": 5.0}
    a = _attention(strength={"lineup": ["epyc2"], "evalGapH": 2.4, "latestT": NOW - 3600, "series": {"epyc2": {"name": "epyc-2's final net", "drift": drift}}})
    assert a["level"] == "warn" and a["items"][0]["text"] == ("Drift alarm on the evals against epyc-2's final net: the 21 since the change at step 190,910 "
                                                               "average 58.8%, against 63.5% in the 17 before it.")
    # no eval result for more than three usual gaps (and more than 6 hours)
    late = {"lineup": [], "evalGapH": 2.4, "latestT": NOW - 8 * 3600, "series": {}}
    a = _attention(strength=late)
    assert a["level"] == "warn" and a["items"][0]["text"] == "No eval result for 8 h 0 min; they usually arrive every 2.4 hours."
    assert _attention(strength={**late, "latestT": NOW - 5 * 3600})["level"] == "ok"
    assert _attention(strength={**late, "evalGapH": 0.5, "latestT": NOW - 5 * 3600})["level"] == "ok"       # short gaps: still 6 hours
    assert _attention(strength=late, running=False, status={"state": "stopped"})["level"] == "stopped"
    # act-now items come first
    both = _attention(training={"stepT": NOW - 200, "workers": 120, "workersAlive": 117}, errors={"total": 1, "last6h": 1, "last24h": 1, "newestT": NOW - 5})
    assert both["level"] == "crit" and [it["level"] for it in both["items"]] == ["crit", "warn"]


def test_errors_and_servers_summary(tmp_path):
    from riftzero.dashboard import errors_summary, servers_summary
    rd = tmp_path / "run"
    assert errors_summary(rd, NOW) == {"total": 0, "last6h": 0, "last24h": 0, "newestT": None}
    assert servers_summary(rd, NOW) == {"count": 0, "alive": 0, "avgBatch": None, "gpuMem": None}
    (rd / "errors").mkdir(parents=True)
    (rd / "errors" / "w1.jsonl").write_text(json.dumps({"t": (NOW - 10 * 3600) * 1000, "status": "error"}) + "\n")     # workers write ms
    (rd / "errors" / "w2.jsonl").write_text(json.dumps({"t": NOW - 60, "status": "error"}) + "\n" + json.dumps({"t": NOW - 3 * 86400}) + "\n")
    (rd / "errors" / "w2-state-1.json").write_text("{}")                # a saved game state is not an error line
    e = errors_summary(rd, NOW)
    assert (e["total"], e["last6h"], e["last24h"]) == (3, 1, 2) and e["newestT"] == pytest.approx(NOW - 60)
    (rd / "servers").mkdir()
    (rd / "servers" / "s47000.json").write_text(json.dumps({"updated": NOW - 5, "avgBatch": 40.0, "gpuMem": {"freeMB": 1400.0, "totalMB": 7800.0}}))
    (rd / "servers" / "s47001.json").write_text(json.dumps({"updated": NOW - 900, "avgBatch": 50.0}))
    assert servers_summary(rd, NOW) == {"count": 2, "alive": 1, "avgBatch": 45.0, "gpuMem": {"freeMB": 1400.0, "totalMB": 7800.0}}
