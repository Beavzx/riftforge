"""The dashboard's readings of the eval files (2026-12-21): the deck panel's scores by deck (eval games only), the
rolling 17-eval average with its drift alarm, and the code version. Since the redesign of 2026-12-23 the page shows
them as the strength chapter's lines and figures (test_dashboard.py) and as the deck table's eval column
(test_dashboard_decks.py); the readings themselves are unchanged.

The alarm is checked against epyc-3's own history (python/tests/fixtures/epyc3-evals.json: every eval up to step
257,000 and the run's change markers). The strategy review of 2026-12-21 says a drift alarm on the four-deck evals
would have fired around step 122,000, after the pool grew to eight decks at step 102,276."""
from __future__ import annotations

import json
import random
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

import riftzero.dashboard as dash  # noqa: E402
from riftzero.dashboard import (DRIFT_LIMIT, DRIFT_MIN_REF, DRIFT_SLACK, DRIFT_WINDOW, code_summary, collect,  # noqa: E402
                                drift_series, drift_summary, panel_summary, read_eval_files)
from riftzero.elo import FIELDS, elo_from_score  # noqa: E402

FX = json.loads((ROOT / "python" / "tests" / "fixtures" / "epyc3-evals.json").read_text())


def fx_points(opp: str) -> list[tuple]:
    return [(s, (w + 0.5 * d) / (w + l + d), w + l + d) for s, w, l, d in FX["evals"][opp]]


# ---------------------------------------------------------------------------------------------------------------------
# the drift alarm on epyc-3's own evals
# ---------------------------------------------------------------------------------------------------------------------

def test_parameters_are_the_reviews():
    assert (DRIFT_WINDOW, DRIFT_SLACK, DRIFT_LIMIT, DRIFT_MIN_REF) == (17, 0.5, 5.0, 8)


def test_alarm_fires_on_epyc3_history_where_the_review_says():
    r = drift_series(fx_points("epyc2"), FX["changes"])
    # the first alarm of the run: under the eight-deck marker, at step 122,000 (the review: "around step 122,000")
    first = r["past"][0]
    assert first["marker"] == 102276 and 119000 <= first["step"] <= 125000
    assert first["step"] == 122000
    assert first["ref"] == pytest.approx(0.668, abs=0.002)             # the 17 evals before the marker
    assert "Viktor" in first["label"]
    # no alarm in the 100,000 steps before it, while the net was improving (markers at 16,275 to 96,398)
    assert len(r["past"]) == 1
    by_step = {p["step"]: p for p in r["points"]}
    assert not any(p["alarm"] for p in r["points"] if p["step"] <= 120500)
    assert by_step[122000]["alarm"] and by_step[122000]["cusum"] > DRIFT_LIMIT
    # the marker in force at the newest eval is the practice weights (190,910; the 258,505 marker has no eval yet):
    # the alarm came on at step 222,500 and has cleared since (the score came back as the learning rate fell)
    assert r["ref"]["marker"] == 190910 and r["ref"]["evals"] == 17 and r["ref"]["mean"] == pytest.approx(0.635, abs=0.002)
    assert r["alarmStep"] == 222500 and r["alarm"] is False and r["cusum"] < 2
    assert r["since"]["evals"] == 44 and r["since"]["diff"] == pytest.approx(-0.0185, abs=0.001)
    assert -2 < r["since"]["z"] < -1
    # the rolling average is the mean of the last 17 evals
    last17 = fx_points("epyc2")[-17:]
    assert r["points"][-1]["roll"] == pytest.approx(sum(x for _, x, _ in last17) / 17) and r["points"][-1]["rollN"] == 17
    assert r["points"][0]["rollN"] == 1 and r["points"][0]["cusum"] is None      # no reference before the first usable marker


def test_other_epyc3_series():
    sa = drift_series(fx_points("searchai"), FX["changes"])
    assert [(a["marker"], a["step"]) for a in sa["past"]] == [(102276, 132500)]
    strong = drift_series(fx_points("searchai:strong"), FX["changes"])
    assert [(a["marker"], a["step"]) for a in strong["past"]] == [(141263, 167000)]
    assert sa["ref"]["marker"] == strong["ref"]["marker"] == 190910


# ---------------------------------------------------------------------------------------------------------------------
# the alarm on made-up series
# ---------------------------------------------------------------------------------------------------------------------

def series(scores, n=80, step=1500):
    return [(step * i, x, n) for i, x in enumerate(scores)]


def noisy(rng, p, n, k):
    return [sum(1 for _ in range(n) if rng.random() < p) / n for _ in range(k)]


def test_needs_a_reference_and_restarts_at_each_marker():
    rng = random.Random(1)
    flat = noisy(rng, 0.6, 80, 30)
    assert drift_series(series(flat), [])["ref"] is None                                   # no change marker: nothing to compare
    assert drift_series(series(flat), [{"step": 1500 * 5, "label": "early"}])["ref"] is None   # 6 evals before it: too few
    r = drift_series(series(flat), [{"step": 1500 * 7, "label": "ok"}])
    assert r["ref"]["evals"] == 8 and r["ref"]["marker"] == 10500 and r["ref"]["label"] == "ok"
    assert r["points"][7]["cusum"] is None and r["points"][8]["cusum"] is not None       # the marker's own eval is "before"
    # a drop of 8 points right after the marker at eval 20; a second marker at eval 40 starts again from the new level
    rng = random.Random(2)
    scores = noisy(rng, 0.62, 80, 21) + noisy(rng, 0.54, 80, 40)
    one = drift_series(series(scores), [{"step": 1500 * 20, "label": "a"}])
    assert one["alarm"] and 1500 * 21 <= one["alarmStep"] <= 1500 * 32 and one["past"] == []
    two = drift_series(series(scores), [{"step": 1500 * 20, "label": "a"}, {"step": 1500 * 40, "label": "b"}])
    assert two["past"] == [{"step": one["alarmStep"], "marker": 30000, "label": "a", "ref": one["ref"]["mean"]}]
    assert two["ref"]["marker"] == 60000 and not two["alarm"] and two["ref"]["mean"] < one["ref"]["mean"] - 0.04
    # an improving series never alarms; evals before `from_step` are another series
    up = [0.5 + 0.004 * i for i in range(60)]
    assert not any(p["alarm"] for p in drift_series(series(up), [{"step": 1500 * 20, "label": "a"}])["points"])
    cut = drift_series(series(scores), [{"step": 1500 * 20, "label": "a"}], from_step=1500 * 21)
    assert cut["ref"] is None and cut["points"][0]["step"] == 1500 * 21 and cut["points"][0]["rollN"] == 1


def test_fewer_games_per_eval_widen_the_noise():
    """epyc-3's four-deck line goes from 80 to 40 games an eval: the same score counts for less."""
    rng = random.Random(3)
    before = [(1500 * i, x, 80) for i, x in enumerate(noisy(rng, 0.64, 80, 25))]
    low = 0.58
    r80 = drift_series(before + [(1500 * 25, low, 80)], [{"step": 1500 * 24 + 1, "label": "m"}])
    r40 = drift_series(before + [(1500 * 25, low, 40)], [{"step": 1500 * 24 + 1, "label": "m"}])
    assert r40["ref"]["sd"] == pytest.approx(r80["ref"]["sd"] * 2 ** 0.5)
    assert 0 < r40["cusum"] < r80["cusum"]


def test_operating_characteristics():
    """What the page's "how to read" says: with no change the alarm still comes on in about 7% of 20-eval stretches;
    a 5-point drop turns it on within 20 evals about 9 times in 10 (120 independent games an eval, 60%)."""
    def first_alarm(seed, drop):
        rng = random.Random(seed)
        pts = [(1500 * i, x, 120) for i, x in enumerate(noisy(rng, 0.6, 120, 40) + noisy(rng, 0.6 - drop, 120, 20))]
        r = drift_series(pts, [{"step": 1500 * 39 + 1, "label": "x"}])
        return r["alarmStep"]
    n = 300
    false = sum(first_alarm(s, 0.0) is not None for s in range(n)) / n
    hit = sum(first_alarm(s, 0.05) is not None for s in range(n)) / n
    assert 0.02 <= false <= 0.13, false
    assert hit >= 0.85, hit


# ---------------------------------------------------------------------------------------------------------------------
# eval files: the deck panel, the cache, the series cut, the code version
# ---------------------------------------------------------------------------------------------------------------------

DECKS = ["home-azir", "home-vex", "pool-ezreal"]
NOW = 2_000_000_000.0


def game(k, res, deck, vs, first, deal=None):
    return {"k": k, "result": res, "turns": 12, "deck": deck, "vs": vs, "first": first, **({"deal": deal} if deal is not None else {})}


def eval_file(rd: Path, step: int, hours_ago: float, panel_games: list[dict], frm: int, strong_games: list[dict] | None = None,
              sha: str = "aaa", code: dict | None = None, fixed: dict | None = None) -> None:
    def res(opp, games, sched):
        w, l, d = (sum(1 for g in games if g["result"] == r) for r in "WLD")
        by = {}
        for g in games:
            m = by.setdefault(f"{g['deck']} vs {g['vs']}", [0, 0, 0])
            m["WLD".index(g["result"])] += 1
        return {"opponent": opp, "games": len(games), "wins": w, "losses": l, "draws": d, "errors": 0, "timeouts": 0,
                "score": (w + 0.5 * d) / max(1, w + l + d), "schedule": sched, "byMatchup": by, "perGame": games}
    results = [res("panel", panel_games, "panel")]
    if strong_games is not None:
        results.append(res("searchai:strong", strong_games, "panel"))
    if fixed:
        results.append({"opponent": "epyc2", "games": sum(fixed.values()), "wins": fixed["w"], "losses": fixed["l"], "draws": 0,
                        "errors": 0, "score": fixed["w"] / sum(fixed.values()), "schedule": "fixed", "byMatchup": {}, "perGame": []})
    n = len({g["deal"] for g in panel_games})
    doc = {"step": step, "time": (NOW - hours_ago * 3600) * 1000, **({"code": code} if code else {}),
           "panel": {"from": frm, "deals": n, "next": frm + n, "cycle": 6, "decks": DECKS, "opponents": ["panel", "searchai:strong"],
                     "net": {"sha256": sha, "step": 199500, "source": "/x/step_199500.pt"}}, "results": results}
    (rd / "eval").mkdir(parents=True, exist_ok=True)
    (rd / "eval" / f"step-{step}.json").write_text(json.dumps(doc))


def pair(k, deal, a, b, ra, rb, first=1):
    """A deal's two games: the net with deck a (going first when first == 1), then with deck b."""
    return [game(k, ra, a, b, first, deal), game(k + 1, rb, b, a, 1 - first, deal)]


def test_panel_summary_windows_decks_and_first_player(tmp_path):
    rd = tmp_path / "run"
    # 100 h ago (inside the week, outside both 48 h windows), 60 h ago (the 48 h before), 10 h ago (the last 48 h)
    eval_file(rd, 1500, 100, pair(0, 0, "home-azir", "home-vex", "W", "W") + pair(2, 1, "pool-ezreal", "pool-ezreal", "L", "W"), 0)
    eval_file(rd, 3000, 60, pair(0, 2, "home-azir", "pool-ezreal", "W", "L") + pair(2, 3, "home-vex", "home-vex", "W", "L"), 2)
    eval_file(rd, 4500, 10, pair(0, 4, "home-vex", "pool-ezreal", "L", "L") + pair(2, 5, "home-azir", "home-azir", "D", "W"), 4,
              strong_games=pair(0, 4, "home-vex", "pool-ezreal", "W", "W"))
    # 200 h ago: only in "all"
    eval_file(rd, 500, 200, pair(0, 0, "home-azir", "home-vex", "L", "L"), 0)
    files = read_eval_files(rd)
    assert [f["step"] for f in files] == [500, 1500, 3000, 4500]
    p = panel_summary(files, now=NOW)
    assert p["decks"] == DECKS and p["cycle"] == 6 and p["evals"] == 4 and p["fromStep"] == 500 and p["net"]["step"] == 199500
    assert list(p["byOpponent"]) == ["panel", "searchai:strong"] and p["windowsH"] == [48, 168]
    m = p["byOpponent"]["panel"]
    row = lambda r: (r["games"], r["wins"], r["losses"], r["draws"])   # noqa: E731
    assert row(m["last48"]) == (4, 1, 2, 1) and row(m["prev48"]) == (4, 2, 2, 0)
    assert row(m["week"]) == (12, 6, 5, 1) and row(m["all"]) == (14, 6, 7, 1)
    assert m["last48"]["rate"] == pytest.approx(1.5 / 4) and m["last48"]["lo"] < m["last48"]["rate"] < m["last48"]["hi"]
    # by the net's deck (never the opponent's deck): Ezreal lost its 48 h game and has W + L in the 48 h before...
    ez = m["byDeck"]["pool-ezreal"]
    assert row(ez["last48"]) == (1, 0, 1, 0) and row(ez["prev48"]) == (1, 0, 1, 0) and row(ez["week"]) == (4, 1, 3, 0)
    assert row(m["byDeck"]["home-azir"]["week"]) == (4, 3, 0, 1) and set(m["byDeck"]) == set(DECKS)
    # who went first: in each pair the first game has the net going first here
    assert m["first"]["games"] == m["second"]["games"] == 7 and m["first"]["wins"] == 3 and m["second"]["wins"] == 3
    # the standard error treats a deal (two games) as one unit: last 48 h, deals 4 (0 of 2) and 5 (1.5 of 2), mean 0.375
    assert m["last48"]["se"] == pytest.approx(((0 - 0.75) ** 2 + (1.5 - 0.75) ** 2) ** 0.5 * (2 / 1) ** 0.5 / 4)
    # pairings seen in the last cycle of deals (next 6, cycle 6: deals 0-5; the stale eval's deal 0 is the same pairing)
    assert m["pairings"] == {"seen": 6, "of": 6}
    # the other panel opponent has its own rows
    s = p["byOpponent"]["searchai:strong"]
    assert row(s["week"]) == (2, 2, 0, 0) and row(s["byDeck"]["home-vex"]["week"]) == (1, 1, 0, 0)
    json.dumps(p)


def test_panel_series_restarts_when_the_frozen_net_changes_and_none_without_a_panel(tmp_path):
    rd = tmp_path / "run"
    eval_file(rd, 1500, 30, pair(0, 0, "home-azir", "home-vex", "W", "W"), 0, sha="old")
    eval_file(rd, 3000, 20, pair(0, 0, "home-azir", "home-vex", "L", "L"), 0, sha="new")
    p = panel_summary(read_eval_files(rd), now=NOW)
    assert p["evals"] == 1 and p["fromStep"] == 3000 and p["byOpponent"]["panel"]["all"]["wins"] == 0
    old = tmp_path / "old"
    (old / "eval").mkdir(parents=True)
    (old / "eval" / "step-1500.json").write_text(json.dumps({"step": 1500, "time": 1, "results": [
        {"opponent": "epyc2", "wins": 40, "losses": 40, "draws": 0, "byMatchup": {}, "perGame": [{"k": 0, "result": "W", "turns": 9}]}]}))
    files = read_eval_files(old)
    assert files[0]["opponents"]["epyc2"]["schedule"] == "fixed" and files[0]["code"] is None and files[0]["panel"] is None
    assert panel_summary(files, now=NOW) is None and panel_summary([], now=NOW) is None


def test_eval_files_are_parsed_once(tmp_path, monkeypatch):
    rd = tmp_path / "run"
    eval_file(rd, 1500, 30, pair(0, 0, "home-azir", "home-vex", "W", "W"), 0)
    eval_file(rd, 3000, 20, pair(0, 1, "home-azir", "home-vex", "L", "L"), 1)
    calls = []
    real = dash._json
    monkeypatch.setattr(dash, "_json", lambda p: (calls.append(p.name), real(p))[1])
    assert len(read_eval_files(rd)) == 2 and sorted(calls) == ["step-1500.json", "step-3000.json"]
    assert len(read_eval_files(rd)) == 2 and len(calls) == 2                          # nothing read again
    eval_file(rd, 4500, 10, pair(0, 2, "home-azir", "home-vex", "W", "L"), 2)
    assert [f["step"] for f in read_eval_files(rd)] == [1500, 3000, 4500] and calls[2:] == ["step-4500.json"]
    eval_file(rd, 3000, 20, pair(0, 1, "home-azir", "home-vex", "W", "W") + pair(2, 5, "home-vex", "home-vex", "W", "W"), 1)   # rewritten
    assert read_eval_files(rd)[1]["opponents"]["panel"]["wins"] == 4 and calls[3:] == ["step-3000.json"]
    (rd / "eval" / "step-1500.json").unlink()
    assert [f["step"] for f in read_eval_files(rd)] == [3000, 4500]


def _elo_row(step, opp, w, l, d=0, t=1):
    n = w + l + d
    s = (w + 0.5 * d) / n
    row = dict(zip(FIELDS, [str(t), str(step), opp, str(n), str(w), str(l), str(d), "0", "0", f"{s:.4f}", f"{elo_from_score(s, n):.1f}", "-50", "50", "0", "False"]))
    return ",".join(row[f] for f in FIELDS)


def test_drift_summary_cuts_a_series_where_its_deals_change(tmp_path):
    """searchai:strong moves from the fixed four-deck deals to the panel: its evals before the move are another series.
    epyc2 stays on its fixed deals, so its series runs through."""
    rd = tmp_path / "run"
    (rd / "eval").mkdir(parents=True)
    rows = []
    for i in range(12):                                   # the old line-up: both on fixed deals
        step = 1500 * (i + 1)
        rows += [_elo_row(step, "epyc2", 50, 30), _elo_row(step, "searchai:strong", 18, 2)]
        (rd / "eval" / f"step-{step}.json").write_text(json.dumps({"step": step, "time": 1, "results": [
            {"opponent": "epyc2", "wins": 50, "losses": 30, "draws": 0}, {"opponent": "searchai:strong", "wins": 18, "losses": 2, "draws": 0}]}))
    for i in range(12, 16):                               # the new line-up
        step = 1500 * (i + 1)
        rows += [_elo_row(step, "panel", 66, 54), _elo_row(step, "epyc2", 25, 15), _elo_row(step, "searchai:strong", 30, 10)]
        eval_file(rd, step, 5, pair(0, i, "home-azir", "home-vex", "W", "L"), i, strong_games=pair(0, i, "home-azir", "home-vex", "W", "W"),
                  fixed={"w": 25, "l": 15})
    (rd / "elo.csv").write_text(",".join(FIELDS) + "\n" + "\n".join(rows) + "\n")
    events = [{"t": 5.0, "step": 18001, "label": "panel line-up", "kind": "change"}]
    d = drift_summary(dash.read_evals(rd), events, read_eval_files(rd))
    assert d["current"] == ["panel", "epyc2", "searchai:strong"] and d["alarms"] == []
    by = d["byOpponent"]
    assert by["searchai:strong"]["from"] == 19500 and len(by["searchai:strong"]["points"]) == 4 and by["searchai:strong"]["ref"] is None
    assert by["epyc2"]["from"] == 0 and len(by["epyc2"]["points"]) == 16
    assert by["epyc2"]["ref"]["marker"] == 18001 and by["epyc2"]["ref"]["evals"] == 12 and by["epyc2"]["ref"]["mean"] == pytest.approx(0.625)
    assert by["epyc2"]["since"]["evals"] == 4 and by["epyc2"]["since"]["diff"] == pytest.approx(0.0)
    assert by["panel"]["ref"] is None and by["panel"]["points"][-1]["roll"] == pytest.approx(0.55)
    assert drift_summary([], [], []) == {"byOpponent": {}, "current": [], "alarms": []}
    # collect(): the page's document carries them as the line-up's series, the deck table's eval column and the code
    (rd / "events.jsonl").write_text(json.dumps(events[0]) + "\n")
    doc = collect(rd, tmp_path / "no-guard.log", wait=True)
    json.dumps(doc)
    st = doc["strength"]
    assert st["lineup"] == d["current"] and st["main"] == "panel" and st["panel"] == {"netStep": 199500, "decks": 3}
    assert st["series"]["epyc2"]["drift"]["state"] == "ok" and st["series"]["epyc2"]["drift"]["marker"] == 18001
    assert st["series"]["searchai:strong"]["from"] == 19500 and st["series"]["searchai:strong"]["drift"] == {"state": "none", "evals": 4}
    assert [len(doc["history"]["series"][o]["points"]) for o in st["lineup"]] == [4, 16, 4]
    ev = doc["decks"]["eval"]       # (this file's evals are dated by NOW, years from today: outside the page's 7-day window)
    assert (ev["opponent"], ev["evals"], ev["fromStep"], ev["netStep"]) == ("panel", 4, 19500, 199500) and set(ev["byDeck"]) == set(DECKS)
    assert doc["code"] == {"start": None, "eval": None, "differs": False}


def test_code_summary(tmp_path):
    rd = tmp_path / "run"
    c1 = {"commit": "a" * 40, "branch": "main", "dirty": False}
    eval_file(rd, 1500, 30, pair(0, 0, "home-azir", "home-vex", "W", "W"), 0, code=c1)
    assert code_summary(rd, read_eval_files(rd)) == {"start": None, "eval": {"step": 1500, "code": c1}, "differs": False}
    (rd / "events.jsonl").write_text(json.dumps({"t": 1.0, "step": 0, "kind": "start", "label": "start: code aaaaaaa (main)", "code": c1}) + "\n")
    s = code_summary(rd, read_eval_files(rd))
    assert s["start"]["code"] == c1 and s["differs"] is False
    # the next eval ran another commit; then the same commit with uncommitted changes
    eval_file(rd, 3000, 20, pair(0, 1, "home-azir", "home-vex", "W", "W"), 1, code={**c1, "commit": "b" * 40})
    assert code_summary(rd, read_eval_files(rd))["differs"] is True
    eval_file(rd, 4500, 10, pair(0, 2, "home-azir", "home-vex", "W", "W"), 2, code={**c1, "dirty": True, "diff": "d" * 40})
    s = code_summary(rd, read_eval_files(rd))
    assert s["eval"]["step"] == 4500 and s["differs"] is True
    assert collect(rd, tmp_path / "no-guard.log", wait=True)["code"]["differs"] is True


def test_page_reads_these_blocks():
    page = (ROOT / "python" / "riftzero" / "dashboard.html").read_text()
    for needle in ("D.strength", "D.history", "D.decks", "D.code", ".drift", "K.eval", 'id="strengthChart"', 'id="figs"', 'id="deckTable"',
                   'id="grid"', "renderStrength", "renderDecks"):
        assert needle in page, needle


def test_a_fixed_line_with_fewer_games_is_compared_on_the_games_every_eval_has(tmp_path):
    """epyc-3's four-deck line goes from 80 games to the first 40 of the same deals. The dropped deals were not worth
    the same as the kept ones, so the old evals are scored on their first 40 games too."""
    rd = tmp_path / "run"
    (rd / "eval").mkdir(parents=True)
    rows = []

    def fixed_eval(step, results: str):
        per = [{"k": k, "result": r, "turns": 9} for k, r in enumerate(results)]
        w, l = results.count("W"), results.count("L")
        (rd / "eval" / f"step-{step}.json").write_text(json.dumps({"step": step, "time": 1, "results": [
            {"opponent": "epyc2", "games": len(results), "wins": w, "losses": l, "draws": 0, "errors": 0, "score": w / len(results), "perGame": per}]}))
        rows.append(_elo_row(step, "epyc2", w, l))
    # ten evals of 8 games: the first 4 games score 50%, the last 4 score 100% (75% in elo.csv) ...
    for i in range(10):
        fixed_eval(1500 * (i + 1), "WLWL" + "WWWW")
    # ... then the line-up change: only the first 4 games are played, at the same 50%
    for i in range(10, 14):
        fixed_eval(1500 * (i + 1), "WLLW")
    (rd / "elo.csv").write_text(",".join(FIELDS) + "\n" + "\n".join(rows) + "\n")
    files = read_eval_files(rd)
    assert files[0]["opponents"]["epyc2"]["byK"] == "WLWLWWWW" and files[-1]["opponents"]["epyc2"]["byK"] == "WLLW"
    d = drift_summary(dash.read_evals(rd), [{"t": 1.0, "step": 15001, "label": "line-up", "kind": "change"}], files)["byOpponent"]["epyc2"]
    assert d["common"] == 4
    assert [(p["score"], p["games"]) for p in d["points"]] == [(0.5, 4)] * 14          # the same deals throughout: no step
    assert d["ref"]["mean"] == pytest.approx(0.5) and d["since"]["diff"] == pytest.approx(0.0) and not d["alarm"]
    # compared on elo.csv's numbers the same evals would read as a 25-point drop
    naive = drift_series([(e["step"], e["score"], e["games"]) for e in dash.read_evals(rd)], [{"step": 15001, "label": "x"}])
    assert naive["since"]["diff"] == pytest.approx(-0.25) and naive["alarm"]
    # an eval file without per-game results keeps its elo.csv score; a line whose count never fell is left alone
    (rd / "eval" / "step-1500.json").unlink()
    d2 = drift_summary(dash.read_evals(rd), [], read_eval_files(rd))["byOpponent"]["epyc2"]
    assert d2["points"][0]["score"] == 0.75 and d2["points"][1]["score"] == 0.5 and d2["common"] == 4
    for f in list((rd / "eval").glob("step-*.json"))[:]:
        if int(f.stem.split("-")[1]) > 15000:
            f.unlink()
    rows[:] = rows[:10]
    (rd / "elo.csv").write_text(",".join(FIELDS) + "\n" + "\n".join(rows) + "\n")
    assert drift_summary(dash.read_evals(rd), [], read_eval_files(rd))["byOpponent"]["epyc2"]["common"] is None
