"""The dashboard's deck tables (2026-12-23): win rate by deck and by matchup from the run's own self-play games
(workers/wNNN-behaviour.jsonl), over a window of whole clock hours, with a deck or a matchup greyed out below 50 games.

Only this run's records are read: self-play telemetry and eval files. Nothing here touches the collected replays
(docs/data-sources.md: no win-rate or play-rate table may be built from them)."""
from __future__ import annotations

import json
import os
import random
import sys
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

import riftzero.dashboard as dash  # noqa: E402
from riftzero.dashboard import GAMES_MIN, DeckGames, collect, deck_tables, deck_windows, hour_after  # noqa: E402
from riftzero.elo import wilson  # noqa: E402

H = 3600.0
BASE = 1_800_000_000.0 - 1_800_000_000.0 % H        # the start of a clock hour


def line(t, a, b, winner, first=None, status="ok", opp="self") -> str:
    """One behaviour line: seat 0 plays deck a, seat 1 deck b; `winner` and `first` are seats (None = draw / not recorded)."""
    r = {"t": t, "opp": opp, "netSeat": None if opp == "self" else 0, "status": status, "winner": winner, "turns": 13,
         "seats": [{"deck": a, "who": "nn", "result": "win"}, {"deck": b, "who": "nn" if opp == "self" else opp, "result": "loss"}]}
    if first is not None:
        r["first"] = first
    return json.dumps(r) + "\n"


def games_dir(tmp_path: Path, files: dict[str, list[str]]) -> Path:
    d = tmp_path / "workers"
    d.mkdir(parents=True, exist_ok=True)
    for name, lines in files.items():
        (d / name).write_text("".join(lines))
    return d


def loaded(d: Path) -> DeckGames:
    g = DeckGames(d)
    assert g.refresh(wait=True) == "ready"
    return g


# ---------------------------------------------------------------------------------------------------------------------
# folding one game
# ---------------------------------------------------------------------------------------------------------------------

def test_fold_counts_by_pairing_whoever_sat_where(tmp_path):
    """A pairing is (x, y) with x <= y by name; counts are indexed 3 * first + result from x's side. The same game
    reported with the seats swapped lands in the same cell."""
    A, V = "home-azir", "home-vex"
    d = games_dir(tmp_path, {"w000-behaviour.jsonl": [
        line(BASE + 1, A, V, 0, first=0),      # Azir (x) went first and won          -> index 0
        line(BASE + 2, V, A, 1, first=1),      # the same result, Vex in seat 0       -> index 0
        line(BASE + 3, A, V, 1, first=0),      # Azir first, Vex won                  -> index 1
        line(BASE + 4, V, A, 1, first=0),      # Vex first (seat 0), Azir won         -> index 3
        line(BASE + 5, A, V, 1, first=1),      # Vex first and won                    -> index 4
        line(BASE + 6, A, V, None, first=1),   # Vex first, a draw                    -> index 5
        line(BASE + 7, A, V, 0),               # who went first not recorded, Azir won -> index 6
        line(BASE + 8, V, A, 0),               # not recorded, Vex won                -> index 7
        line(BASE + 9, A, V, 0, first=0, status="timeout"),    # a timeout is a draw, whatever `winner` says -> index 2
        line(BASE + 10, A, V, None, status="error"),           # an errored game has no result: not counted at all
        line(BASE + 11, A, V, 0, first=0, opp="searchai"),     # the net against SearchAI: not a deck-against-deck result
        line(BASE + 12, A, A, 1, first=1),     # a mirror: seat 1 went first and won  -> (A, A) index 4
        line(BASE + 13, A, A, 1, first=0),     # a mirror: seat 0 first, seat 1 won   -> (A, A) index 1
    ]})
    g = loaded(d)
    assert g.total == {(A, V): [2, 1, 1, 1, 1, 1, 1, 1, 0], (A, A): [0, 1, 0, 0, 1, 0, 0, 0, 0]}
    assert g.bins == {int(BASE // H): g.total}
    # the throughput line counts every finished game against any opponent: 13 lines minus the errored one
    assert g.hours == {int(BASE // H): 12}
    assert g.files == 1 and g.files_read == 1
    # every row of a pairing shares one key tuple (a month of hourly rows would otherwise each keep both names)
    with open(d / "w000-behaviour.jsonl", "a") as f:
        f.write(line(BASE + 2 * H, V, A, 0, first=0))
    g.refresh()
    k0, k2 = next(k for k in g.bins[int(BASE // H)] if k == (A, V)), next(iter(g.bins[int(BASE // H) + 2]))
    assert k0 is k2 and k2 == (A, V) and g.total[(A, V)][4] == 2


def test_fold_skips_lines_it_cannot_read(tmp_path):
    d = games_dir(tmp_path, {"w000-behaviour.jsonl": [
        "not json\n", "[1, 2]\n", json.dumps({"t": "soon", "opp": "self", "status": "ok"}) + "\n",
        json.dumps({"t": BASE, "opp": "self", "status": "ok", "winner": 0, "seats": [{"deck": "a"}]}) + "\n",        # one seat
        json.dumps({"t": BASE, "opp": "self", "status": "ok", "winner": 0, "seats": [{"who": "nn"}, {"deck": "b"}]}) + "\n",   # no deck
        line(BASE, "a", "b", 0, first=0)]})
    g = loaded(d)
    assert g.total == {("a", "b"): [1, 0, 0, 0, 0, 0, 0, 0, 0]} and g.hours[int(BASE // H)] == 3      # the two odd games still finished


# ---------------------------------------------------------------------------------------------------------------------
# one window's tables
# ---------------------------------------------------------------------------------------------------------------------

def test_deck_tables_rates_ranges_and_who_went_first():
    A, E, V = "home-azir", "pool-ezreal", "home-vex"
    pairs = {
        # Azir against Vex, 100 games: Azir first in 50 (won 40, lost 8, drew 2), Vex first in 40 (Azir won 10, Vex 30), 10 not recorded (Azir won 6, Vex 4)
        (A, V): [40, 8, 2, 10, 30, 0, 6, 4, 0],
        # Azir against Ezreal, 60 games, all with Azir first and winning
        (A, E): [60, 0, 0, 0, 0, 0, 0, 0, 0],
        # an Azir mirror, 80 games: seat 0 first 40 (seat 0 won 30, seat 1 won 10), seat 1 first 40 (seat 0 won 16, seat 1 won 24)
        (A, A): [30, 10, 0, 16, 24, 0, 0, 0, 0],
    }
    t = deck_tables(pairs, [A, V, E])
    assert t["names"] == [A, V, E] and t["games"] == 240 and t["mirrorGames"] == 80
    azir, vex, ez = t["decks"]
    # Azir's rate is over its 160 games against other decks (the mirror is left out): 116 wins, 2 draws
    assert (azir["deck"], azir["n"], azir["w"], azir["l"], azir["d"]) == (A, 160, 116, 42, 2)
    assert azir["rate"] == round(117 / 160, 4) and (azir["lo"], azir["hi"]) == tuple(round(x, 4) for x in wilson(117 / 160, 160)) and not azir["grey"]
    assert azir["first"] == {"n": 110, "rate": round(101 / 110, 4), "lo": azir["first"]["lo"], "hi": azir["first"]["hi"], "grey": False}
    assert azir["second"]["n"] == 40 and azir["second"]["rate"] is None and azir["second"]["grey"]       # 40 games going second: too few
    assert azir["firstShare"] == pytest.approx(110 / 150, abs=1e-4)                                       # of the games that say who went first
    assert (vex["n"], vex["w"], vex["l"], vex["d"]) == (100, 42, 56, 2) and vex["rate"] == pytest.approx(0.43)
    assert vex["first"]["n"] == 40 and vex["second"]["n"] == 50 and vex["second"]["rate"] == pytest.approx(9 / 50)   # second: Azir first, Vex won 8, drew 2
    assert (ez["n"], ez["w"], ez["rate"], ez["first"]["n"], ez["second"]["n"]) == (60, 0, 0.0, 0, 60) and ez["second"]["rate"] == 0.0
    # the grid: each matchup from the row deck's side; the two sides add up
    av, va = t["grid"][0][1], t["grid"][1][0]
    assert (av["n"], av["w"], av["l"], av["rate"]) == (100, 56, 42, 0.57) and (va["n"], va["w"], va["l"], va["rate"]) == (100, 42, 56, 0.43)
    assert av["firstShare"] == pytest.approx(50 / 90, abs=1e-4) and va["firstShare"] == pytest.approx(40 / 90, abs=1e-4)
    assert av["known"] == va["known"] == 90                                                              # of its 100 games, 90 say who went first
    assert av["lo"] == pytest.approx(1 - va["hi"], abs=2e-4) and av["hi"] == pytest.approx(1 - va["lo"], abs=2e-4)
    assert t["grid"][1][2] is None and t["grid"][2][1] is None and t["grid"][0][0] is None                 # never met; a mirror is not a matchup
    # the mirror: the first player's score, over the games that say who went first
    assert t["mirrors"][0] == {"n": 80, "known": 80, "rate": round(54 / 80, 4), "lo": t["mirrors"][0]["lo"], "hi": t["mirrors"][0]["hi"], "grey": False}
    assert t["mirrors"][1] is None
    # the first player over every game that records it: Azir first 110 (won 100, drew 2) + Vex first 40 (won 30) + the mirror (54 of 80)
    assert t["first"]["n"] == 230 and t["first"]["rate"] == pytest.approx((100 + 30 + 54 + 0.5 * 2) / 230, abs=1e-4)
    json.dumps(t)


def test_too_few_games_are_greyed_out_and_carry_no_rate():
    """Fewer than 50 games in the window: no rate, no range, grey. At 50 it shows, with its (wide) range."""
    assert GAMES_MIN == 50
    pairs = {("a", "b"): [0, 0, 0, 0, 0, 0, 30, 19, 0],      # 49 games
             ("a", "c"): [0, 0, 0, 0, 0, 0, 30, 20, 0],      # 50 games
             ("b", "c"): [0, 0, 0, 0, 0, 0, 1, 0, 0],
             ("c", "c"): [5, 4, 0, 0, 0, 0, 0, 0, 0]}
    t = deck_tables(pairs, ["a", "b", "c", "d"])
    ab, ac, bc = t["grid"][0][1], t["grid"][0][2], t["grid"][1][2]
    assert ab == {"n": 49, "rate": None, "lo": None, "hi": None, "grey": True, "w": 30, "l": 19, "known": 0, "firstShare": None}
    assert ac["grey"] is False and ac["rate"] == 0.6 and ac["lo"] < 0.5 < 0.6 < ac["hi"] and t["grid"][2][0]["rate"] == 0.4
    assert bc["grey"] and t["grid"][2][1]["grey"] and t["grid"][2][1]["l"] == 1
    a, b, c, d = t["decks"]
    assert (a["n"], a["grey"], a["rate"]) == (99, False, round(60 / 99, 4))
    assert (b["n"], b["grey"], b["rate"]) == (50, False, 0.4) and (c["n"], c["grey"]) == (51, False)
    assert (d["n"], d["grey"], d["rate"], d["firstShare"]) == (0, True, None, None)                      # in the pool, never played: listed, grey
    assert t["mirrors"][2] == {"n": 9, "known": 9, "rate": None, "lo": None, "hi": None, "grey": True}
    assert t["first"]["grey"] and t["first"]["n"] == 9                                                    # 9 games record who went first
    # the threshold is the caller's to set
    assert deck_tables(pairs, ["a", "b", "c"], min_games=10)["grid"][0][1]["grey"] is False
    # a deck outside the pool that played is listed after the pool's decks
    assert deck_tables({("b", "zed"): [1, 0, 0, 0, 0, 0, 0, 0, 0]}, ["b", "a"])["names"] == ["b", "a", "zed"]
    assert deck_tables({}, ["a"]) == {"names": ["a"], "games": 0, "mirrorGames": 0, "first": {"n": 0, "rate": None, "lo": None, "hi": None, "grey": True},
                                      "decks": [{"deck": "a", "n": 0, "rate": None, "lo": None, "hi": None, "grey": True, "w": 0, "l": 0, "d": 0,
                                                 "first": {"n": 0, "rate": None, "lo": None, "hi": None, "grey": True},
                                                 "second": {"n": 0, "rate": None, "lo": None, "hi": None, "grey": True}, "firstShare": None}],
                                      "grid": [[None]], "mirrors": [None]}


# ---------------------------------------------------------------------------------------------------------------------
# windows
# ---------------------------------------------------------------------------------------------------------------------

def test_windows_are_whole_clock_hours(tmp_path):
    """Last 24 hours, last 7 days, since the newest change marker, the whole run: each from the first whole clock hour
    inside it, so a window never reaches back before its start."""
    assert hour_after(BASE) == BASE // H and hour_after(BASE + 1) == BASE // H + 1 and hour_after(BASE - 1) == BASE // H
    now = BASE + 200 * H + 1800                      # half past an hour, 200 hours into the run
    ago = lambda h: now - h * H                      # noqa: E731
    d = games_dir(tmp_path, {
        "w000-behaviour.jsonl": [line(ago(199), "a", "b", 0)] * 3                    # the run's first hour
                                + [line(ago(100), "a", "b", 0)] * 5                  # inside the last 7 days
                                + [line(ago(24.2), "a", "b", 1)] * 7,                # 24.2 h ago: the hour that began 24.5 h ago, not in "24 hours"
        "w001-behaviour.jsonl": [line(ago(23.4), "a", "b", 0, first=0)] * 11         # the first whole hour inside the last 24
                                + [line(ago(9.6), "a", "b", 0, first=0)] * 13        # the hour of the marker (it began before the marker)
                                + [line(ago(8.4), "a", "b", 1, first=1)] * 17        # the first whole hour after the marker
                                + [line(ago(0.2), "a", "b", 0, first=1)] * 19})      # the hour still running
    g = loaded(d)
    events = [{"t": ago(150), "step": 100, "label": "older", "short": "older", "kind": "change"},
              {"t": ago(9.3), "step": 900, "label": "Restart: fixes", "short": "Restart", "kind": "incident"}]
    ws = deck_windows(g, events, ["a", "b"], now=now)
    assert [(w["key"], w["label"]) for w in ws] == [("24h", "Last 24 hours"), ("7d", "Last 7 days"), ("change", "Since the last change"), ("all", "Whole run")]
    by = {w["key"]: w for w in ws}
    assert [by[k]["games"] for k in ("24h", "7d", "change", "all")] == [60, 72, 36, 75]
    assert by["24h"]["fromT"] == hour_after(now - 24 * H) * H and by["24h"]["fromT"] > now - 24 * H
    assert by["change"]["fromT"] == hour_after(ago(9.3)) * H and by["change"]["marker"] == {"step": 900, "t": ago(9.3), "short": "Restart"}
    assert by["all"]["fromT"] == (ago(199) // H) * H and by["all"]["marker"] is None and by["24h"]["marker"] is None
    a24 = by["24h"]["decks"][0]
    assert (a24["n"], a24["w"], a24["l"], a24["rate"]) == (60, 43, 17, round(43 / 60, 4))
    assert by["change"]["decks"][0]["grey"] and by["change"]["grid"][0][1]["n"] == 36                     # 36 games since the change: grey
    assert by["all"]["first"]["n"] == 60 and by["7d"]["grid"][1][0]["w"] == 7 + 17
    # no marker: no such window; a marker in the hour still running: an empty window, not an error
    assert [w["key"] for w in deck_windows(g, [], ["a", "b"], now=now)] == ["24h", "7d", "all"]
    fresh = deck_windows(g, [{"t": now - 60, "step": 1, "label": "just now", "short": "just now", "kind": "change"}], ["a", "b"], now=now)[2]
    assert fresh["key"] == "change" and fresh["games"] == 0 and fresh["decks"][0]["grey"] and fresh["grid"] == [[None, None], [None, None]]
    json.dumps(ws)


def _brute(games: list[tuple], cut: int | None) -> dict:
    out: dict = {}
    for t, a, b, w, f in games:
        if cut is not None and t // H < cut:
            continue
        x, y = min(a, b), max(a, b)
        seat_x = 0 if (a, b) == (x, y) else 1
        res = 2 if w is None else (0 if w == seat_x else 1)
        fc = 2 if f is None else (0 if f == seat_x else 1)
        out.setdefault((x, y), [0] * 9)[3 * fc + res] += 1
    return out


def test_since_equals_a_plain_count_for_any_window_and_reuses_its_sums(tmp_path):
    """A window that began hours ago is the total minus a cached sum of the hours before it. It must give exactly what
    counting the games does, for any cut, after more games arrive, and when a late line lands in an old hour."""
    rng = random.Random(7)
    decks = ["a", "b", "c", "d"]
    games = []
    for _ in range(4000):
        a, b = rng.choice(decks), rng.choice(decks)
        games.append((BASE + rng.uniform(0, 300) * H, a, b, rng.choice([0, 1, 0, 1, None]), rng.choice([0, 1, None])))
    games.sort()
    d = games_dir(tmp_path, {f"w{i:03d}-behaviour.jsonl": [line(t, a, b, w, f) for t, a, b, w, f in games[i::3]] for i in range(3)})
    g = loaded(d)
    first, last = int(BASE // H), int(games[-1][0] // H)
    assert g.total == _brute(games, None) and g.since(None) is g.total and g.since(first) is g.total and g.since(first - 5) is g.total
    cuts = [first + 1, first + 50, first + 51, first + 200, last - 30, last - 2, last - 1, last, last + 1, last + 9]
    rng.shuffle(cuts)
    for cut in cuts:
        assert g.since(cut) == _brute(games, cut), cut
    assert len(g.prefix) <= dash.PREFIX_KEEP and g.since(last + 9) == {}
    # more games, in the newest hours: the cached sums still hold
    more = [(games[-1][0] + 10 + i, "a", "b", 0, 1) for i in range(50)] + [((last + 2) * H + i, "c", "d", 1, 0) for i in range(20)]
    with open(d / "w001-behaviour.jsonl", "a") as f:
        f.write("".join(line(*x) for x in more))
    assert g.refresh() == "ready"
    games += more
    kept = dict(g.prefix)
    for cut in (first + 50, last - 30, last, last + 2):
        assert g.since(cut) == _brute(games, cut), cut
    assert all(g.prefix[c] is kept[c] for c in kept if c in g.prefix)                # reused, not rebuilt
    # a line that lands in an hour already summed (a worker's clock, a copied file): the sums are dropped, the answer stays right
    late = (BASE + 10 * H, "a", "d", 0, 0)
    with open(d / "w002-behaviour.jsonl", "a") as f:
        f.write(line(*late))
    g.refresh()
    games.append(late)
    assert g.prefix == {} and g.since(first + 50) == _brute(games, first + 50) and g.total == _brute(games, None)
    assert g.throughput(now=(last + 3) * H + 5, hours=4) == [[h * H, sum(1 for x in games if x[0] // H == h)] for h in range(last - 1, last + 3)]


def test_hourly_requests_keep_their_sums(tmp_path):
    """The 24-hour cut moves every clock hour. The sums used last are the ones kept, so the 7-day and since-the-change
    windows are not added up from the run's first hour again on every request (they were, once six newer 24-hour
    sums had pushed them out)."""
    rng = random.Random(3)
    hours = 400
    games = [(BASE + rng.uniform(0, hours) * H, rng.choice("abcd"), rng.choice("abcd"), rng.choice([0, 1]), rng.choice([0, 1])) for _ in range(6000)]
    d = games_dir(tmp_path, {"w000-behaviour.jsonl": [line(*x) for x in sorted(games)]})
    g = loaded(d)
    events = [{"t": BASE + 200 * H + 5, "step": 5, "label": "a change", "short": "a change", "kind": "change"}]
    walked = []
    for k in range(30):                                   # a request in each of 30 consecutive clock hours
        now = BASE + (hours - 30 + k) * H + 1800
        before = g.summed
        ws = deck_windows(g, events, list("abcd"), now=now)
        walked.append(g.summed - before)
        cuts = {"24h": hour_after(now - 24 * H), "7d": hour_after(now - 168 * H), "change": hour_after(events[0]["t"])}
        for w in ws:
            if w["key"] in cuts:
                assert w["games"] == sum(1 for x in games if x[0] // H >= cuts[w["key"]]), (k, w["key"])
        assert len(g.prefix) <= dash.PREFIX_KEEP
    assert max(walked[1:]) <= 2, walked                   # after the first request: the one hour each moving window moved by
    assert DeckGames(tmp_path / "void").summed == 0


# ---------------------------------------------------------------------------------------------------------------------
# reading the files
# ---------------------------------------------------------------------------------------------------------------------

def test_only_new_bytes_are_read_and_a_replaced_file_starts_everything_again(tmp_path, monkeypatch):
    d = games_dir(tmp_path, {"w000-behaviour.jsonl": [line(BASE + i, "a", "b", 0) for i in range(5)],
                             "w001-behaviour.jsonl": [line(BASE + i, "a", "c", 1) for i in range(3)] + ['{"t": 1, "opp": "se'],
                             "w000.json": ["{}"], "w000-opponents.jsonl": [json.dumps({"t": BASE, "opp": "bot", "result": "win"}) + "\n"]})
    g = loaded(d)
    assert g.total == {("a", "b"): [0, 0, 0, 0, 0, 0, 5, 0, 0], ("a", "c"): [0, 0, 0, 0, 0, 0, 0, 3, 0]} and g.files == 2
    folds = []
    real = DeckGames.fold
    monkeypatch.setattr(DeckGames, "fold", lambda self, r: (folds.append(r["t"]), real(self, r))[1])
    assert g.refresh() == "ready" and folds == []                                   # nothing new: nothing parsed
    with open(d / "w001-behaviour.jsonl", "a") as f:                                # the half-written line is completed, one more arrives
        f.write('lf", "status": "ok", "winner": 0, "seats": [{"deck": "b"}, {"deck": "c"}]}\n' + line(BASE + 9, "a", "c", 0))
    assert g.refresh() == "ready" and folds == [1, BASE + 9]
    assert g.total[("a", "c")] == [0, 0, 0, 0, 0, 0, 1, 3, 0] and g.total[("b", "c")] == [0, 0, 0, 0, 0, 0, 1, 0, 0]
    # a new worker file appears
    (d / "w002-behaviour.jsonl").write_text(line(BASE + 20, "a", "b", 1))
    assert g.refresh() == "ready" and g.files == 3 and g.total[("a", "b")] == [0, 0, 0, 0, 0, 0, 5, 1, 0]
    # a file replaced by a shorter one (a new run in the same directory): everything is read again, nothing counted twice
    (d / "w000-behaviour.jsonl").write_text(line(BASE + 30, "c", "d", 0))
    assert g.refresh(wait=True) == "ready"
    assert g.total == {("c", "d"): [0, 0, 0, 0, 0, 0, 1, 0, 0], ("a", "c"): [0, 0, 0, 0, 0, 0, 1, 3, 0], ("b", "c"): [0, 0, 0, 0, 0, 0, 1, 0, 0],
                       ("a", "b"): [0, 0, 0, 0, 0, 0, 0, 1, 0]}
    # a file removed: again from the start
    (d / "w002-behaviour.jsonl").unlink()
    assert g.refresh(wait=True) == "ready" and ("a", "b") not in g.total and g.files == 2
    assert DeckGames(tmp_path / "nowhere").refresh(wait=True) == "ready"


def test_the_first_read_runs_in_the_background(tmp_path):
    """A three-week run's files take half a minute: the first request answers at once with "loading" and how far the
    read has got, and the tables appear when it is done."""
    rd = tmp_path / "run"
    d = games_dir(rd, {f"w{i:03d}-behaviour.jsonl": [line(BASE + j, "home-azir", "home-vex", j % 2, first=0) for j in range(200)] for i in range(4)})
    (rd / "resolved.json").write_text(json.dumps({"decks": {"pool": ["/x/home-azir.json", "/x/home-vex.json"]}}))
    doc = collect(rd, tmp_path / "x.log")
    assert doc["decks"]["source"] == "behaviour"
    if doc["decks"]["state"] == "loading":            # (a fast machine may already be done)
        assert doc["decks"]["windows"] == [] and doc["decks"]["progress"]["files"] == 4 and doc["history"]["throughput"] == []
    for _ in range(200):
        doc = collect(rd, tmp_path / "x.log")
        if doc["decks"]["state"] == "ready":
            break
        time.sleep(0.02)
    assert doc["decks"]["state"] == "ready" and "progress" not in doc["decks"]
    whole = doc["decks"]["windows"][-1]
    assert whole["key"] == "all" and whole["games"] == 800 and whole["decks"][0]["rate"] == 0.5 and whole["names"] == ["home-azir", "home-vex"]
    assert d.exists() and doc["decks"]["minGames"] == GAMES_MIN


def test_a_run_without_behaviour_telemetry_uses_the_workers_stats_files(tmp_path):
    """Older runs: the whole-run window only, from workers/wNNN.json (who went first is not in them)."""
    rd = tmp_path / "run"
    (rd / "workers").mkdir(parents=True)
    (rd / "workers" / "w000.json").write_text(json.dumps({"matchups": {"home-azir vs home-vex": [30, 20, 1], "home-vex vs home-vex": [4, 5, 0]}}))
    (rd / "workers" / "w001.json").write_text(json.dumps({"matchups": {"home-vex vs home-azir": [9, 40, 0]}}))       # either order of the names
    (rd / "resolved.json").write_text(json.dumps({"decks": {"pool": ["/x/home-azir.json", "/x/home-vex.json"]}}))
    k = collect(rd, tmp_path / "x.log", wait=True)["decks"]
    assert (k["state"], k["source"], [w["key"] for w in k["windows"]]) == ("ready", "stats", ["all"])
    w = k["windows"][0]
    azir, vex = w["decks"]
    assert (azir["n"], azir["w"], azir["l"], azir["d"]) == (100, 70, 29, 1) and (vex["w"], vex["l"]) == (29, 70)
    assert azir["first"]["grey"] and azir["firstShare"] is None and w["first"]["n"] == 0 and w["mirrorGames"] == 9 and w["fromT"] is None
    assert k["info"]["home-azir"] == {"name": "Azir", "domains": []}                 # no deck file here: the key, tidied
    assert collect(tmp_path / "void", tmp_path / "x.log", wait=True)["decks"]["state"] == "none"


# ---------------------------------------------------------------------------------------------------------------------
# names, and the eval panel's column
# ---------------------------------------------------------------------------------------------------------------------

def test_deck_names_and_domains_come_from_the_deck_files(tmp_path):
    from riftzero.dashboard import deck_info, deck_name
    assert deck_name("pool-kai-sa") == "Kai Sa" and deck_name("home-rek-sai") == "Rek Sai" and deck_name("custom") == "Custom"
    repo = tmp_path / "repo"
    (repo / "decks").mkdir(parents=True)
    (repo / "data").mkdir()
    (repo / "data" / "cards.json").write_text(json.dumps({
        "sfd-187-221": {"id": "sfd-187-221", "name": "Void Burrower", "type": "Legend", "domains": ["Fury", "Order"]},
        "ogn-247-298": {"id": "ogn-247-298", "name": "Daughter of the Void", "type": "Legend", "domains": ["Fury", "Mind"]},
        "rad-r01": {"id": "rad-r01", "name": "Fury Rune", "type": "Rune", "domains": ["Fury"]}}))
    (repo / "decks" / "home-rek-sai.json").write_text(json.dumps({"legendName": "Rek'Sai, Void Burrower", "deck": {"legend": "sfd-187-221"}}))
    (repo / "decks" / "pool-kai-sa.json").write_text(json.dumps({"legendName": "Kai'Sa, Daughter of the Void", "deck": {"legend": "ogn-247-298"}}))
    resolved = {"repoRoot": str(repo), "decks": {"pool": [str(repo / "decks" / "home-rek-sai.json"), str(repo / "decks" / "pool-kai-sa.json"),
                                                          str(repo / "decks" / "pool-gone.json")]},
                "eval": {"decks": {"pool": [str(repo / "decks" / "home-rek-sai.json")]}, "panel": {"decks": {"pool": [str(repo / "decks" / "pool-kai-sa.json")]}}}}
    info = deck_info(resolved)
    assert info == {"home-rek-sai": {"name": "Rek'Sai", "domains": ["Fury", "Order"]}, "pool-kai-sa": {"name": "Kai'Sa", "domains": ["Fury", "Mind"]},
                    "pool-gone": {"name": "Gone", "domains": []}}
    assert deck_info({}) == {}


def test_the_real_pool_resolves_to_champion_names():
    """The repository's own deck files and card data: every pool deck gets its champion's name and two domains."""
    from riftzero.dashboard import deck_info
    pool = sorted(str(p) for p in (ROOT / "decks").glob("*.json"))
    info = deck_info({"repoRoot": str(ROOT), "decks": {"pool": pool}})
    assert info["home-rek-sai"] == {"name": "Rek'Sai", "domains": ["Fury", "Order"]} and info["pool-master-yi"]["name"] == "Master Yi"
    assert info["pool-kai-sa"]["name"] == "Kai'Sa" and info["pool-kha-zix"]["name"] == "Kha'Zix"
    assert all(len(v["domains"]) == 2 and v["name"] for v in info.values()) and len(info) == len(pool) >= 20


def test_decks_summary_carries_the_eval_panels_score_by_deck(tmp_path):
    """Beside the self-play rate: the net with each deck against the frozen panel net, from eval games of the last
    7 days (test_dashboard_panel.py has the panel's own tests)."""
    rd = tmp_path / "run"
    now = time.time()
    games_dir(rd, {"w000-behaviour.jsonl": [line(now - 600 + i, "home-azir", "home-vex", i % 3 == 0, first=i % 2) for i in range(120)]})
    (rd / "resolved.json").write_text(json.dumps({"decks": {"pool": ["/x/home-azir.json", "/x/home-vex.json", "/x/pool-ezreal.json"]}}))
    per = [{"k": k, "result": "W" if k % 4 else "L", "turns": 9, "deck": "home-azir" if k % 2 else "home-vex", "vs": "pool-ezreal", "first": k % 2, "deal": k // 2}
           for k in range(8)]
    (rd / "eval").mkdir()
    (rd / "eval" / "step-1500.json").write_text(json.dumps({"step": 1500, "time": (now - 3600) * 1000, "results": [
        {"opponent": "panel", "games": 8, "wins": 6, "losses": 2, "draws": 0, "errors": 0, "schedule": "panel", "perGame": per}],
        "panel": {"from": 0, "deals": 4, "next": 4, "cycle": 6, "decks": ["home-azir", "home-vex", "pool-ezreal"], "opponents": ["panel"],
                  "net": {"sha256": "aaa", "step": 199500}}}))
    k = collect(rd, tmp_path / "x.log", wait=True)["decks"]
    ev = k["eval"]
    assert (ev["opponent"], ev["netStep"], ev["evals"], ev["fromStep"], ev["windowH"], ev["minGames"]) == ("panel", 199500, 1, 1500, 168, GAMES_MIN)
    assert (ev["pool"]["games"], ev["pool"]["wins"]) == (8, 6) and ev["first"]["games"] == 4 and ev["second"]["games"] == 4
    assert ev["byDeck"]["home-azir"]["games"] == 4 and ev["byDeck"]["home-azir"]["wins"] == 4 and ev["byDeck"]["home-vex"]["wins"] == 2
    assert ev["byDeck"]["pool-ezreal"]["games"] == 0 and ev["byDeck"]["pool-ezreal"]["rate"] is None
    assert set(k["info"]) == {"home-azir", "home-vex", "pool-ezreal"} and k["info"]["pool-ezreal"]["name"] == "Ezreal"
    w = next(x for x in k["windows"] if x["key"] == "24h")
    assert w["names"] == ["home-azir", "home-vex", "pool-ezreal"] and w["games"] == 120 and w["decks"][0]["rate"] == pytest.approx(80 / 120, abs=1e-4)
    assert w["decks"][2]["grey"] and w["first"]["n"] == 120
    assert os.path.basename(str(rd)) == "run"
    # the panel's tallies are kept between requests and worked out again when another eval file arrives
    calls = []
    real = dash.panel_summary
    try:
        dash.panel_summary = lambda *a, **kw: (calls.append(1), real(*a, **kw))[1]
        assert collect(rd, tmp_path / "x.log", wait=True)["decks"]["eval"]["evals"] == 1 and calls == []
        doc2 = json.loads((rd / "eval" / "step-1500.json").read_text())
        doc2["step"] = 3000
        (rd / "eval" / "step-3000.json").write_text(json.dumps(doc2))
        assert collect(rd, tmp_path / "x.log", wait=True)["decks"]["eval"]["evals"] == 2 and calls == [1]
    finally:
        dash.panel_summary = real


def test_the_dashboard_never_reads_the_collected_replays():
    """Riot's policy (docs/data-sources.md) forbids win-rate, play-rate and matchup tables from the collected replays.
    The page's tables come from this run's self-play telemetry and eval files; the code has no path to the replays."""
    for name in ("dashboard.py", "dashboard.html"):
        text = (ROOT / "python" / "riftzero" / name).read_text().lower()
        assert "riftatlas" not in text and "replay" not in text, name
