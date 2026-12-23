"""Live training dashboard for one run. The page answers three questions, in this order:

1. Is the AI getting stronger? The eval scores against the run's frozen opponents: each eval with its 95% range, the
   average of the last 17 evals, a trend in Elo per 10,000 steps, the drift alarm, and the run's change markers.
2. Is training healthy? One "all good / needs attention" status with its reasons (attention), then the trainer's step,
   games per hour, positions and learning rate, the loss on training positions next to the loss on unseen games, the
   workers, engine errors and rollbacks, and the machine's temperatures against the thermal guard's limits.
3. Which decks win? Win rate by deck and by matchup, from this run's own self-play games (workers/wNNN-behaviour.jsonl)
   over a chosen window, and beside it each deck's score in the eval panel.

    python -m riftzero.dashboard [--run runs/<name> | --config <yaml> | --runs-root runs] [--port 8050] [--host 127.0.0.1]
                                 [--thermal-log ~/thermal-guard.log]
    scripts/dashboard.sh                  # then open http://localhost:8050 (from Windows too: WSL forwards localhost)

Without --run/--config it follows runs/: the page shows the newest running run (?run=<name> picks another; only
directories under the runs root are accepted). It only reads files: the run's status.json, metrics.jsonl, elo.csv,
eval/, workers/, servers/, errors/ and events.jsonl (one JSON line per change or incident, drawn as markers on the
step charts; format in TRAINING.md), plus the thermal guard's log (~/thermal-guard.sh writes a sensor line every
minute; a missing log just means no readings). So it can run while the training runs, after it stopped, or on a
copied run directory. It listens on 127.0.0.1 only by default; to watch a remote machine, forward the port with
`ssh -L 8050:localhost:8050 <host>` instead of opening it to the network.

The server runs beside the training, so it reads as little as it can. /api/data?fast=1 is the document the page
fetches every 30 s (status, attention, strength figures, trainer figures, temperatures): a few small files, each
parsed again only when it changes, and the new lines of metrics.jsonl. /api/data without `fast` adds the slow parts
(the chart series, the deck tables, the change markers), which the page fetches every 5 minutes. The workers'
behaviour files are large (about 1.5 GB for a three-week run): they are read once, in the background, and after that
only their new bytes.
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import os
import re
import threading
import time
import traceback
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs

from .config import load_config, run_dir, REPO_ROOT
from .elo import elo_from_score, elo_interval, read_elo, wilson
from .status import selfplay_matchups

PAGE = Path(__file__).with_name("dashboard.html")
EVENT_KINDS = ("change", "incident")
MAX_EVENTS = 200
SHORT_LABEL = 44            # characters of a change marker's short label (the charts and the list under them)
# ~/thermal-guard.sh writes one line a minute: "<guard time> sensors@<sensor time> ddr5_max=N cpu=N m2=N", sometimes
# followed by " WARNING: ..." or " LIMIT CROSSED: ...". It stops the run at these limits (°C). A reading within
# THERMAL_WARN_MARGIN of a limit shows amber.
THERMAL_LIMITS = {"ddr5": 80, "cpu": 90, "m2": 78}
THERMAL_NAMES = {"ddr5": "DIMM", "cpu": "CPU", "m2": "M.2"}
THERMAL_WARN_MARGIN = 5
GUARD_STALE_S = 180         # the guard writes every 60 s, so 3 minutes without a line means it isn't running
SENSORS_STALE_S = 300       # the guard itself warns when the sensor block is older than this
GUARD_TAIL_BYTES = 200_000  # a day of guard lines is about 125 KB
_GUARD_LINE = re.compile(r"^(\S+) sensors@(\S*) ddr5_max=(\d*) cpu=(\d*) m2=(\d*)\s*(.*)$")


def default_thermal_log() -> Path:
    return Path(os.environ.get("HOME") or Path.home()) / "thermal-guard.log"


# ---------- reading files: small ones once per version, append-only ones by their new bytes

def _json(p: Path):
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _jsonl(p: Path) -> list[dict]:
    out = []
    try:
        with open(p, encoding="utf-8", errors="replace") as f:
            for line in f:
                try:
                    out.append(json.loads(line))
                except ValueError:
                    continue   # a line being written right now
    except OSError:
        pass
    return out


_FILES: dict[str, tuple] = {}     # path -> (mtime_ns, size, loaded value)
_FILES_LOCK = threading.Lock()


def _cached(p: Path, load):
    """load(p), run again only when the file's size or modification time changes; None for a file that can't be
    read. The value is shared between calls: callers must not change it."""
    try:
        st = p.stat()
    except OSError:
        return None
    with _FILES_LOCK:
        ent = _FILES.get(str(p))
        if ent is None or ent[0] != st.st_mtime_ns or ent[1] != st.st_size:
            ent = _FILES[str(p)] = (st.st_mtime_ns, st.st_size, load(p))
        return ent[2]


def _sig(p: Path) -> tuple | None:
    try:
        st = p.stat()
    except OSError:
        return None
    return st.st_mtime_ns, st.st_size


class _Appended:
    """The complete lines added to one append-only file since the last read. `restarted` is True when the file is not
    the one read before (replaced, shorter, or the end already read no longer matches): everything taken from it so
    far is void, and the lines returned are the file from its start. A last line without its newline waits."""
    ANCHOR = 48     # bytes before the read position that are checked on the next read

    def __init__(self, path: Path):
        self.path, self.ino, self.off, self.anchor = path, None, 0, b""

    def read(self) -> tuple[bool, list[bytes]]:
        try:
            st = self.path.stat()
        except OSError:
            gone = self.ino is not None
            self.ino, self.off, self.anchor = None, 0, b""
            return gone, []
        seen = self.ino is not None
        restarted = seen and (st.st_ino != self.ino or st.st_size < self.off)
        if seen and not restarted and st.st_size == self.off:
            return False, []
        try:
            with open(self.path, "rb") as f:
                if seen and not restarted and self.anchor:
                    f.seek(self.off - len(self.anchor))
                    restarted = f.read(len(self.anchor)) != self.anchor
                if restarted:
                    self.off, self.anchor = 0, b""
                f.seek(self.off)
                data = f.read(st.st_size - self.off)
        except OSError:
            return False, []
        self.ino = st.st_ino
        end = data.rfind(b"\n")
        if end < 0:
            return restarted, []
        self.off += end + 1
        self.anchor = (self.anchor + data[:end + 1])[-self.ANCHOR:]
        return restarted, data[:end].split(b"\n")


def _names(d: Path, prefix: str, suffix: str) -> list[str]:
    """The names in directory d of the form <prefix>...<suffix>, sorted; none for a missing directory. (A plain
    listing: pathlib's glob builds a Path for every entry, which is most of a refresh in a 360-file directory.)"""
    try:
        return sorted(n for n in os.listdir(d) if n.startswith(prefix) and n.endswith(suffix))
    except OSError:
        return []


def _listed(d: Path, prefix: str, suffix: str) -> list[Path]:
    return [d / n for n in _names(d, prefix, suffix)]


def _r(x, digits: int = 4):
    """Round for the page's JSON. None stays None; a number that is not finite becomes None (JSON has no NaN)."""
    if x is None:
        return None
    x = float(x)
    return round(x, digits) if math.isfinite(x) else None


def _clean(x):
    """A copy of a document with every non-finite number replaced by None."""
    if isinstance(x, float):
        return x if math.isfinite(x) else None
    if isinstance(x, dict):
        return {k: _clean(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [_clean(v) for v in x]
    return x


def dumps(doc: dict) -> bytes:
    """The document as JSON a browser can parse: a NaN or infinity anywhere in it (a diverged loss in metrics.jsonl,
    say) goes out as null instead of breaking the whole answer."""
    try:
        return json.dumps(doc, separators=(",", ":"), allow_nan=False).encode("utf-8")
    except ValueError:
        return json.dumps(_clean(doc), separators=(",", ":"), allow_nan=False).encode("utf-8")


# ---------- change markers (events.jsonl) and the thermal guard

def short_label(label: str, limit: int = SHORT_LABEL) -> str:
    """A marker's label cut for the charts: its first clause (up to " (", ": " or ";"), at most `limit` characters,
    cut at a word. A line of events.jsonl can give its own with a "short" field."""
    s = re.split(r"\s\(|:\s|;", label, maxsplit=1)[0].strip() or label.strip()
    if len(s) > limit:
        head = s[:limit + 1]
        s = (head[:head.rfind(" ")] if " " in head else s[:limit]).rstrip(" ,") + "…"
    return s


def read_events(rd: Path) -> list[dict]:
    """runs/<name>/events.jsonl: one {t, step, label, kind} per line (kind "change" or "incident"), appended by hand
    when the run's setup changes or something goes wrong; an optional "short" is the label the charts show (else
    short_label). Lines without a label are skipped; an unknown kind counts as a change. The launcher's own "start"
    lines are left out (read_starts). Sorted by step (lines without one last), then time. A missing file means none."""
    out = []
    for r in _cached(rd / "events.jsonl", _jsonl) or []:
        if not isinstance(r, dict) or not str(r.get("label") or "").strip():
            continue
        if r.get("kind") == "start":   # the launcher's own line at every start (read_starts): not a change marker
            continue
        try:
            step = int(r["step"]) if r.get("step") is not None else None
        except (TypeError, ValueError):
            step = None
        try:
            t = float(r["t"]) if r.get("t") is not None else None
        except (TypeError, ValueError):
            t = None
        kind = r.get("kind") if r.get("kind") in EVENT_KINDS else "change"
        label = str(r["label"]).strip()
        out.append({"t": t, "step": step, "label": label, "short": str(r.get("short") or "").strip() or short_label(label),
                    "kind": kind})
    out.sort(key=lambda e: (e["step"] is None, e["step"] or 0, e["t"] or 0))
    return out[-MAX_EVENTS:]


def read_starts(rd: Path) -> list[dict]:
    """The launcher's start lines of events.jsonl (kind "start", one per launch: python/riftzero/launch.py
    record_start), oldest first: [{t, step, label, code: {commit, branch, dirty, diff, changed}}]."""
    out = []
    for r in _cached(rd / "events.jsonl", _jsonl) or []:
        if isinstance(r, dict) and r.get("kind") == "start":
            out.append({"t": r.get("t"), "step": r.get("step"), "label": str(r.get("label") or ""),
                        "code": r.get("code") if isinstance(r.get("code"), dict) else {}})
    return out


def _last_marker(events: list[dict]) -> dict | None:
    ev = [e for e in events or [] if e.get("t") is not None]
    return max(ev, key=lambda e: e["t"]) if ev else None


def _iso(s: str) -> float | None:
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _guard_tail(path: Path) -> dict | None:
    """The end of the guard log: its newest line as (guard time, sensor time, ddr5, cpu, m2), the alert texts written
    with that line, and each sensor's highest reading in the 24 hours up to it. None when no line parses."""
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - GUARD_TAIL_BYTES))
            tail = f.read().decode("utf-8", errors="replace").splitlines()
    except OSError:
        return None
    rows = []
    for line in tail:
        m = _GUARD_LINE.match(line.strip())
        gt = _iso(m.group(1)) if m else None
        if gt is not None:
            rows.append((gt, _iso(m.group(2)), *(int(x) if x else 0 for x in m.group(3, 4, 5)), m.group(6).strip()))
    if not rows:
        return None
    newest = rows[-1]
    day = [r for r in rows if r[0] >= newest[0] - 86400]
    return {"newest": newest[:5], "alerts": [r[5] for r in rows if r[0] == newest[0] and r[5]],
            "peak": [max(r[i] for r in day) for i in (2, 3, 4)]}


def read_health(path: Path | None, now: float | None = None) -> dict:
    """The machine's temperatures, from the thermal guard's log. Always {"path", "exists", "limits"}; when a line
    parses also "guardT", "guardAge", "sensorsT", "sensorsAge", "running" (a line within GUARD_STALE_S),
    "sensorsStale", "temps": {ddr5, cpu, m2: {"c", "limit", "level": ok | warn | crit | unknown, "peak"}} and "alert"
    (the guard's WARNING / LIMIT CROSSED text on its newest reading, or None). "peak" is the highest reading of the
    24 hours up to the newest line. A sensor that reads 0 or blank is unknown: that is what the guard prints when it
    finds none."""
    now = time.time() if now is None else now
    path = Path(path) if path is not None else default_thermal_log()
    out: dict = {"path": str(path), "exists": path.is_file(), "limits": THERMAL_LIMITS}
    if not out["exists"]:
        return out
    g = _cached(path, _guard_tail)
    if not g:
        return out
    gt, st = g["newest"][:2]
    temps = {}
    for key, c, peak in zip(("ddr5", "cpu", "m2"), g["newest"][2:], g["peak"]):
        lim = THERMAL_LIMITS[key]
        level = "unknown" if c <= 0 else "crit" if c >= lim else "warn" if c >= lim - THERMAL_WARN_MARGIN else "ok"
        temps[key] = {"c": c if c > 0 else None, "limit": lim, "level": level, "peak": peak if peak > 0 else None}
    out.update({"guardT": gt, "guardAge": now - gt, "sensorsT": st, "sensorsAge": now - st if st is not None else None,
                "running": now - gt < GUARD_STALE_S, "sensorsStale": st is None or now - st > SENSORS_STALE_S,
                "temps": temps, "alert": "; ".join(g["alerts"]) or None})
    return out


# ---------- evals: elo.csv, the eval files, the eval in progress

def _parse_elo(rows: list[dict]) -> list[dict]:
    out = []
    for r in rows:
        try:
            e = {"step": int(r["step"]), "time": int(float(r["time"])), "opponent": r["opponent"],
                 "games": int(r["games"]), "wins": int(r["wins"]), "losses": int(r["losses"]),
                 "draws": int(r["draws"]), "errors": int(r["errors"]),
                 "timeouts": int(r["timeouts"]) if r.get("timeouts") not in (None, "") else None,
                 "score": float(r["score"]), "elo": float(r["elo_diff"]),
                 "lo": float(r["elo_lo"]), "hi": float(r["elo_hi"])}
        except (KeyError, ValueError, TypeError):
            continue
        n = e["wins"] + e["losses"] + e["draws"]
        e["scoreLo"], e["scoreHi"] = wilson(e["score"], n) if n else (None, None)   # 95% range of the score (win %)
        try:
            e["bestStep"] = int(r.get("best_step") or "")   # which checkpoint "best" was during this eval
        except ValueError:
            e["bestStep"] = None
        out.append(e)
    return out


def read_evals(rd: Path) -> list[dict]:
    """The rows of elo.csv (one per eval and opponent), each with its score's 95% Wilson range."""
    return _cached(rd / "elo.csv", lambda p: _parse_elo(read_elo(rd))) or []


# Relative cost of one eval game per opponent (epyc-2, step 23,841, 8 processes: SearchAI 1.0; a net-vs-net game
# ~2.15; the rules bot ~0.78; searchai:strong ~1.6 = the bot game + 3.6x SearchAI's own share). Used only for opponents
# with no measured cost yet (a new line-up's first eval), scaled to the measured ones.
REL_COST = {"searchai": 1.0, "best": 2.15, "epyc2": 2.15, "anchor": 2.15, "panel": 2.15, "searchai:strong": 1.6, "bot": 0.78}
PROGRESS_LOOKBACK = 4       # an eval in progress, and the last finished one, are among the newest progress files


def _fill_costs(cost: dict, opps: list[str]) -> dict:
    """Per-opponent cost: measured where known, else REL_COST scaled by the measured opponents (median ratio)."""
    ratios = sorted(cost[o] / REL_COST[o] for o in cost if o in REL_COST and REL_COST[o] > 0)
    unit = ratios[len(ratios) // 2] if ratios else (1.0 if not cost else sorted(cost.values())[len(cost) // 2])
    return {o: cost[o] if o in cost else unit * REL_COST.get(o, 1.0) for o in opps}


def _progress(p: Path) -> dict | None:
    """One eval's progress file (tools/train-eval.ts): its start line, each finished game as (t, opponent, shard),
    when it was done (None while it runs) and its newest line's time. None without a start line."""
    rows = _jsonl(p)
    start = next((r for r in rows if r.get("start")), None)
    if not start:
        return None
    done = next((r for r in rows if r.get("done")), None)
    games = [(r["t"], r.get("opp"), r.get("shard", 0)) for r in rows if r.get("game")]
    return {"start": start, "games": games, "doneT": done["t"] if done else None, "lastT": max(r.get("t", 0) for r in rows),
            "cost": _opp_cost(start["t"], games) if done else {}}


def _opp_cost(start_t: float, games: list[tuple]) -> dict:
    """Measured seconds per game for each opponent of a finished eval: per shard, a game's cost is the time since
    the shard's previous game (or the start). Net-against-net games cost about twice the others."""
    last: dict = {}
    cost: dict = {}
    for t, opp, shard in games:
        cost.setdefault(opp, []).append(max(0.0, t - last.get(shard, start_t)))
        last[shard] = t
    return {o: sum(v) / len(v) for o, v in cost.items()}


def steps_per_hour(metrics: list[dict], window: float = 3600) -> float | None:
    """The trainer's steps per hour over the last `window` seconds of its log rows."""
    if len(metrics) < 2 or not metrics[-1].get("t"):
        return None
    last = first = metrics[-1]
    for m in reversed(metrics):
        if not m.get("t") or m["t"] < last["t"] - window:
            break
        first = m
    return (last["step"] - first["step"]) / max(1.0, last["t"] - first["t"]) * 3600 if first is not last else None


def eval_schedule(rd: Path, cfg: dict, evals: list[dict], metrics: list[dict], live: bool | None = None) -> dict:
    """The eval in progress (games done, ETA from the measured pace weighted by each opponent's measured cost per
    game) or, if none, which step is evaluated next and when the trainer gets there.
    live: False when the run is not running or the launcher's status says no eval is (an eval cut short by a stop, or
    one whose process died, leaves an unfinished progress file behind); None = not known, go by the file."""
    now = time.time()
    d = rd / "eval"
    every = int((cfg.get("train") or {}).get("ckptEverySteps") or 500) * int((cfg.get("eval") or {}).get("everyCheckpoints") or 3)
    out: dict = {"every": every}
    prog_steps = sorted(int(n[9:-6]) for n in _names(d, "progress-", ".jsonl") if n[9:-6].isdigit())
    progs = [(s, d / f"progress-{s}.jsonl") for s in prog_steps[-PROGRESS_LOOKBACK:]]
    steps_seen = prog_steps[-1:] + ([evals[-1]["step"]] if evals else [])
    # the launcher pins ckpt/eval.pt for every eval it starts, finished or not: its next eval is that step + every
    try:
        steps_seen.append(int((rd / "ckpt" / "eval_step.txt").read_text().strip()))
    except (OSError, ValueError):
        pass
    recent = [(s, _cached(p, _progress)) for s, p in progs]
    finished = [(s, g) for s, g in recent if g and g["doneT"] is not None]
    for step, g in recent[-1:] if live is not False else []:      # one eval at a time: only the newest file can be in progress
        if not g or g["doneT"] is not None or (d / f"step-{step}.json").exists():
            continue
        if now - g["lastT"] > 3 * 3600:      # no game finished for 3 h: killed or hung, not running
            continue
        start = g["start"]
        opps, games = start.get("opponents") or [], int(start.get("games") or 0)
        per = {o: int((start.get("gamesByOpponent") or {}).get(o, games)) for o in opps}
        by_opp = {o: sum(1 for _, opp, _ in g["games"] if opp == o) for o in opps}
        cost = next((f["cost"] for s, f in reversed(finished) if s < step and f["cost"]), {})
        w = _fill_costs(cost, opps)
        total_w = sum(w[o] * per[o] for o in opps)
        done_w = sum(w[o] * by_opp[o] for o in opps)
        elapsed = now - start["t"]
        eta = elapsed * (total_w - done_w) / done_w if done_w > 0 else None
        out["running"] = {"step": step, "started": start["t"], "elapsed": elapsed, "done": len(g["games"]),
                          "total": sum(per.values()), "byOpponent": by_opp, "gamesPerOpponent": games, "gamesByOpponent": per,
                          "eta": eta, "weighted": bool(cost)}
    nxt = max(steps_seen) + every if steps_seen else every
    out["nextStep"] = nxt
    cur = metrics[-1]["step"] if metrics else 0
    rate = steps_per_hour(metrics)
    out["trainerStep"], out["stepsPerHour"] = cur, rate
    out["startsIn"] = max(0.0, (nxt - cur) / rate * 3600) if rate else None
    if finished:    # how long the last finished eval took
        out["lastDuration"] = finished[-1][1]["doneT"] - finished[-1][1]["start"]["t"]
    return out


# an events.jsonl label that starts a new eval series (evals before it can't be compared with those after it)
_SERIES_EVENT = re.compile(r"eval series|dealSeed|rngPerGame", re.I)


def eval_series_start(events: list[dict], up_to_step: int | None = None) -> int:
    """First step of the current eval series: the newest change marker that names a new eval series, fixed deals or
    per-game rng (label matching "eval series", "dealSeed" or "rngPerGame"), at or before `up_to_step`; else 0."""
    st = [e["step"] for e in events or [] if e.get("step") is not None and _SERIES_EVENT.search(e.get("label", ""))
          and (up_to_step is None or e["step"] <= up_to_step)]
    return max(st) if st else 0


DRIFT_WINDOW = 17        # evals in the rolling average: 25,000 steps at one eval per 1,500
DRIFT_SLACK = 0.5        # the CUSUM's allowance per eval, in standard deviations of one eval
DRIFT_LIMIT = 5.0        # alarm when the CUSUM passes this many standard deviations
DRIFT_MIN_REF = 8        # evals a series needs before a change marker to give a reference level
DRIFT_SD_EVALS = 4 * DRIFT_WINDOW   # evals before the marker that the noise estimate looks at
PANEL_WINDOWS_H = (48, 168)         # the eval panel's windows by deck: the review's 48 h gate, and a week
_EVAL_FILES: dict[str, tuple] = {}  # path -> (mtime_ns, size, summary)
_EVAL_FILES_LOCK = threading.Lock()


def _eval_file_summary(p: Path) -> dict | None:
    """What the page needs of one eval/step-N.json (tools/train-eval.ts): step, time (s), code, the panel block, and per
    opponent its schedule, wins / losses / draws and, for panel games, each game as (deck, vs, first, result, deal); for
    an opponent on the fixed deals, `byK`: the results of games 0..n-1 as a string of W / L / D / E."""
    d = _json(p)
    if not isinstance(d, dict) or "step" not in d:
        return None
    opps = {}
    for r in d.get("results") or []:
        if not isinstance(r, dict) or "opponent" not in r:
            continue
        sched = r.get("schedule") or "fixed"      # files from before eval.panel: fixed deals
        games = []
        by_k = None
        if sched == "panel":
            for g in r.get("perGame") or []:
                if isinstance(g, dict) and g.get("result") in ("W", "L", "D") and g.get("deck"):
                    games.append((str(g["deck"]), str(g.get("vs") or ""), g.get("first"), g["result"], g.get("deal")))
        else:   # fixed deals: game k is the same deal at every eval, so keep each game's result by its number
            pg = {g["k"]: g.get("result") for g in r.get("perGame") or [] if isinstance(g, dict) and isinstance(g.get("k"), int)}
            if pg and sorted(pg) == list(range(len(pg))):
                by_k = "".join(pg[k] if pg[k] in ("W", "L", "D") else "E" for k in range(len(pg)))
        opps[str(r["opponent"])] = {"schedule": sched, "wins": int(r.get("wins") or 0), "losses": int(r.get("losses") or 0),
                                    "draws": int(r.get("draws") or 0), "games": games, "byK": by_k}
    try:
        t = float(d.get("time") or 0) / 1000
    except (TypeError, ValueError):
        t = 0.0
    return {"step": int(d["step"]), "t": t, "code": d.get("code") if isinstance(d.get("code"), dict) else None,
            "panel": d.get("panel") if isinstance(d.get("panel"), dict) else None, "opponents": opps}


def read_eval_files(rd: Path) -> list[dict]:
    """Every eval/step-N.json of the run as _eval_file_summary, by step. A file is parsed again only when its size or
    modification time changes, so a refresh of a long run reads the newest file only."""
    d = rd / "eval"
    out = []
    with _EVAL_FILES_LOCK:
        seen = set()
        for name in _names(d, "step-", ".json"):
            key = os.path.join(d, name)
            try:
                st = os.stat(key)
            except OSError:
                continue
            seen.add(key)
            ent = _EVAL_FILES.get(key)
            if ent is None or ent[0] != st.st_mtime_ns or ent[1] != st.st_size:
                ent = _EVAL_FILES[key] = (st.st_mtime_ns, st.st_size, _eval_file_summary(Path(key)))
            if ent[2] is not None:
                out.append(ent[2])
        prefix = str(d) + os.sep
        for k in [k for k in _EVAL_FILES if k.startswith(prefix) and k not in seen]:
            del _EVAL_FILES[k]
    return sorted(out, key=lambda e: e["step"])


def _tally(games) -> dict:
    """A score row from (deck, vs, first, result, deal) games: W-L-D, score and its 95% Wilson range (games counted as
    independent), and `se`: the standard error of the score with each deal (a pair of games) as one unit."""
    w = sum(1 for g in games if g[3] == "W")
    l = sum(1 for g in games if g[3] == "L")
    n = len(games)
    rate = (w + 0.5 * (n - w - l)) / n if n else None
    lo, hi = wilson(rate, n) if n else (None, None)
    by_deal: dict = {}
    for i, g in enumerate(games):
        by_deal.setdefault(g[4] if g[4] is not None else ("g", i), []).append(1.0 if g[3] == "W" else 0.0 if g[3] == "L" else 0.5)
    se = None
    if len(by_deal) > 1 and rate is not None:
        # a ratio estimate over deals of unequal size: sum of (deal total - rate x deal games)^2
        dev = sum((sum(v) - rate * len(v)) ** 2 for v in by_deal.values())
        m = len(by_deal)
        se = math.sqrt(dev * m / (m - 1)) / n
    return {"games": n, "wins": w, "losses": l, "draws": n - w - l, "rate": rate, "lo": lo, "hi": hi, "se": se}


def panel_summary(files: list[dict], now: float | None = None) -> dict | None:
    """The deck panel (eval.panel), from eval games only: per opponent that plays the panel's deals, the pooled score
    and the score by the net's deck over the last 48 h, the 48 h before that, the last 7 days and the whole series, and
    the pooled score by whether the net went first. None for a run without panel evals. Windows are by the eval files'
    times. `series` starts at the newest eval whose panel decks or frozen net differ from the one before it."""
    now = time.time() if now is None else now
    pf = [f for f in files if f.get("panel")]
    if not pf:
        return None
    ident = lambda f: (tuple(f["panel"].get("decks") or ()), (f["panel"].get("net") or {}).get("sha256"))   # noqa: E731
    start = 0
    for i in range(1, len(pf)):
        if ident(pf[i]) != ident(pf[i - 1]):
            start = i
    pf = pf[start:]
    last = pf[-1]["panel"]
    decks = [str(x) for x in last.get("decks") or []]
    h48, hweek = (h * 3600 for h in PANEL_WINDOWS_H)
    spans = {"last48": (now - h48, now + 1), "prev48": (now - 2 * h48, now - h48), "week": (now - hweek, now + 1),
             "all": (float("-inf"), float("inf"))}
    by: dict[str, dict] = {}
    opps = [o for o in (last.get("opponents") or [])] or sorted({o for f in pf for o, r in f["opponents"].items() if r["schedule"] == "panel"})
    for opp in opps:
        rows = [(f["t"], g) for f in pf for g in (f["opponents"].get(opp) or {}).get("games", [])
                if (f["opponents"].get(opp) or {}).get("schedule") == "panel"]
        if not rows:
            continue
        o = {k: _tally([g for t, g in rows if a <= t < b]) for k, (a, b) in spans.items()}
        o["first"] = _tally([g for _, g in rows if g[2] == 1])
        o["second"] = _tally([g for _, g in rows if g[2] == 0])
        names = decks or sorted({g[0] for _, g in rows})
        of_deck: dict[str, list] = {}      # one pass over the games, not one per deck: the series grows by 1,200 games a day
        for row in rows:
            of_deck.setdefault(row[1][0], []).append(row)
        o["byDeck"] = {dk: {k: _tally([g for t, g in of_deck.get(dk, ()) if a <= t < b]) for k, (a, b) in spans.items()}
                       for dk in names}
        # how much of one cycle the last `cycle` deals covered (every pairing once = complete)
        cyc = int(last.get("cycle") or 0)
        nxt = int(last.get("next") or 0)
        recent = {tuple(sorted((g[0], g[1]))) for _, g in rows if g[4] is not None and g[4] >= nxt - cyc}
        o["pairings"] = {"seen": len(recent), "of": cyc}
        by[opp] = o
    if not by:
        return None
    return {"net": last.get("net"), "decks": decks, "cycle": last.get("cycle"), "next": last.get("next"),
            "evals": len(pf), "fromStep": pf[0]["step"], "lastStep": pf[-1]["step"], "windowsH": list(PANEL_WINDOWS_H),
            "byOpponent": by}


def drift_series(points: list[tuple], changes: list[dict], from_step: int = 0, window: int = DRIFT_WINDOW,
                 slack: float = DRIFT_SLACK, limit: float = DRIFT_LIMIT) -> dict:
    """The rolling average and the drift alarm of one eval series.

    points: (step, score, games) per eval, by step; evals before `from_step` belong to an earlier series (other deals)
    and are ignored. changes: the run's change markers ({step, label}).

    Rolling average: the mean score of the last `window` evals (weighted by games), per eval.
    Alarm (a one-sided CUSUM, the review's parameters): when a change marker has at least DRIFT_MIN_REF evals of the
    series before it, the mean of the last `window` of them is the reference level, and the noise of one eval is
    estimated from the differences between successive evals before the marker (so a trend does not count as noise).
    From the first eval after the marker, c = max(0, c + (reference - score) / sd - slack); c above `limit` is the
    alarm: the evals since that change are running below the evals before it. The next change marker starts again
    from the level reached by then. A series with fewer than DRIFT_MIN_REF evals before its newest marker has no
    alarm (nothing to compare with yet).

    Returns {points: [{step, score, games, roll, rollN, cusum, alarm}], ref, cusum, alarm, alarmStep, since, past}:
    `ref` = {marker, label, mean, evals, sd} of the marker in force at the newest eval; `since` = the evals after it
    ({evals, games, mean, diff, se, z}: the same comparison as one number); `past` = the first alarm under each
    earlier marker ({step, marker, label, ref})."""
    pts = [(int(s), float(x), int(n)) for s, x, n in points if s >= from_step and n > 0]
    marks = sorted((int(c["step"]), str(c.get("label") or "")) for c in changes if c.get("step") is not None)
    out_pts, past = [], []
    ref = None          # (marker step, label, mean, evals, unit sd per game^-1/2)
    ref_key: object = ()
    c = 0.0
    alarm_step = None
    for i, (s, x, n) in enumerate(pts):
        lo = max(0, i - window + 1)
        tail = pts[lo:i + 1]
        roll = sum(xx * nn for _, xx, nn in tail) / sum(nn for _, _, nn in tail)
        before_marks = [m for m in marks if from_step <= m[0] < s]
        mk = before_marks[-1] if before_marks else None
        if mk != ref_key:
            ref_key = mk
            if ref is not None and alarm_step is not None:
                past.append({"step": alarm_step, "marker": ref[0], "label": ref[1], "ref": ref[2]})
            c, alarm_step, ref = 0.0, None, None
            if mk is not None:
                before = [q for q in pts[:i] if q[0] <= mk[0]]
                if len(before) >= DRIFT_MIN_REF:
                    t = before[-window:]
                    mu = sum(xx * nn for _, xx, nn in t) / sum(nn for _, _, nn in t)
                    h = before[-DRIFT_SD_EVALS:]
                    d = [(h[j][1] - h[j - 1][1]) ** 2 / (1 / h[j][2] + 1 / h[j - 1][2]) for j in range(1, len(h))]
                    ref = (mk[0], mk[1], mu, len(t), math.sqrt(sum(d) / len(d)) if d else 0.0)
        cus = None
        if ref is not None:
            sd = _eval_sd(ref[4], ref[2], n)
            c = max(0.0, c + (ref[2] - x) / sd - slack)
            cus = c
            if c > limit and alarm_step is None:
                alarm_step = s
        out_pts.append({"step": s, "score": x, "games": n, "roll": roll, "rollN": len(tail), "cusum": cus,
                        "alarm": bool(cus is not None and cus > limit)})
    res: dict = {"points": out_pts, "ref": None, "cusum": None, "alarm": False, "alarmStep": None, "since": None, "past": past,
                 "window": window, "slack": slack, "limit": limit}
    if ref is not None and pts:
        n_last = pts[-1][2]
        after = [q for q in pts if q[0] > ref[0]]
        res.update(ref={"marker": ref[0], "label": ref[1], "mean": ref[2], "evals": ref[3], "sd": _eval_sd(ref[4], ref[2], n_last)},
                   cusum=c, alarm=c > limit, alarmStep=alarm_step)
        if after:
            ga = sum(nn for _, _, nn in after)
            mean = sum(xx * nn for _, xx, nn in after) / ga
            gb = sum(nn for _, _, nn in [q for q in pts if q[0] <= ref[0]][-window:])
            se = _unit_sd(ref[4], ref[2]) * math.sqrt(1 / ga + 1 / gb)
            res["since"] = {"evals": len(after), "games": ga, "mean": mean, "diff": mean - ref[2], "se": se,
                            "z": (mean - ref[2]) / se if se > 0 else 0.0}
    return res


def _unit_sd(unit: float, mean: float) -> float:
    """Noise of a score per game^-1/2: the estimate from successive evals, never below half the binomial value (paired
    deals cut the noise, but not to nothing)."""
    return max(unit, 0.5 * math.sqrt(max(0.0, mean * (1 - mean))))


def _eval_sd(unit: float, mean: float, games: int) -> float:
    """Standard deviation of one eval's score over `games` games (_unit_sd / sqrt(games)), never below half a game."""
    n = max(1, games)
    return max(_unit_sd(unit, mean) / math.sqrt(n), 0.5 / n)


def _first_games(by_k: str, n: int) -> tuple[float, int] | None:
    """(score, games) of games 0..n-1 of a fixed-deal eval (`byK` of _eval_file_summary); None if it has fewer."""
    if len(by_k) < n:
        return None
    part = by_k[:n]
    w, d = part.count("W"), part.count("D")
    played = w + d + part.count("L")
    return ((w + 0.5 * d) / played, played) if played else None


def drift_summary(evals: list[dict], events: list[dict], files: list[dict]) -> dict:
    """drift_series for every eval opponent of the run (rows of elo.csv), with each series cut where it stops being
    comparable: at the newest eval-series marker (eval_series_start), and where the opponent moved between the fixed
    deals and the panel. `current` lists the opponents of the newest eval; `alarms` those of them in alarm.

    A fixed-deal opponent that now plays fewer games than before (epyc-3's four-deck line: 80 games, then the first 40
    of them) is compared on the games every eval has: earlier evals are scored on their first n games, n = the newest
    eval's count (`common` in the result). Without that the line would step by whatever the dropped deals were worth
    (1.8 points over epyc-3's last 17 evals of 80)."""
    if not evals:
        return {"byOpponent": {}, "current": [], "alarms": []}
    changes = [e for e in events or [] if e.get("kind") == "change" and e.get("step") is not None]
    series0 = eval_series_start(events, max(e["step"] for e in evals))
    sched = {(f["step"], o): r["schedule"] for f in files for o, r in f["opponents"].items()}
    by_k = {(f["step"], o): r.get("byK") for f in files for o, r in f["opponents"].items() if r["schedule"] == "fixed"}
    by: dict[str, list] = {}
    for e in evals:
        n = e["wins"] + e["losses"] + e["draws"]
        if n > 0:
            by.setdefault(e["opponent"], []).append((e["step"], e["score"], n))
    out = {}
    for opp, pts in by.items():
        pts.sort()
        start = series0
        for i in range(1, len(pts)):
            a, b = sched.get((pts[i - 1][0], opp)), sched.get((pts[i][0], opp))
            if a is not None and b is not None and a != b:
                start = max(start, pts[i][0])
        common = None
        n_now = len(by_k.get((pts[-1][0], opp)) or "")
        if n_now and any(len(by_k.get((s, opp)) or "") > n_now for s, _, _ in pts if s >= start):
            common = n_now
            pts = [(s, *(_first_games(by_k.get((s, opp)) or "", n_now) or (x, n))) for s, x, n in pts]
        out[opp] = {**drift_series(pts, changes, start), "from": start, "common": common}
    last_step = max(e["step"] for e in evals)
    current = [e["opponent"] for e in evals if e["step"] == last_step]
    return {"byOpponent": out, "current": current, "alarms": [o for o in current if out.get(o, {}).get("alarm")]}


def code_summary(rd: Path, files: list[dict]) -> dict:
    """Which code the run is on: the launcher's newest start line and the newest eval file's `code` block, and whether
    they differ (another commit, or uncommitted changes that are not the same)."""
    starts = read_starts(rd)
    start = starts[-1] if starts else None
    ev = next((f for f in reversed(files) if f.get("code")), None)
    a, b = (start or {}).get("code") or {}, (ev or {}).get("code") or {}
    same = bool(a.get("commit")) and a.get("commit") == b.get("commit") and a.get("diff") == b.get("diff")
    return {"start": start, "eval": {"step": ev["step"], "code": b} if ev else None,
            "differs": bool(a.get("commit") and b.get("commit") and not same)}


# ---------- "Is the AI getting stronger?": the line-up's series, each with its average, trend and drift state

# the first one present leads. `best` is listed twice: a frozen target (an exploiter run's) is the run's yardstick, the
# previous checkpoint (a moving opponent) is the least telling line
LINEUP_ORDER = ("panel", "epyc2", "anchor", "best:frozen", "searchai:strong", "searchai", "bot", "best")
TREND_EVALS = 60         # the trend looks at the last 60 evals of a series (about six days at ten evals a day)
TREND_MIN_EVALS = 8      # fewer evals than this: no trend
TREND_MIN_VAR = 0.05 * 0.95   # a game's variance is never taken below that of a 95% series
EVAL_OVERDUE = 3.0       # attention when the newest eval is older than this many usual gaps between evals ...
EVAL_OVERDUE_MIN_S = 6 * 3600   # ... and older than this


OPPONENT_NAMES = {"epyc2": "epyc-2's final net", "anchor": "the frozen anchor net", "best": "the previous checkpoint",
                  "searchai:strong": "strong SearchAI", "searchai": "SearchAI", "bot": "the rules bot"}
OPPONENT_SHORT = {"panel": "frozen self", "epyc2": "epyc-2", "anchor": "anchor net", "best": "previous checkpoint",
                  "searchai:strong": "strong SearchAI", "searchai": "SearchAI", "bot": "rules bot"}   # line ends, table heads


def opponent_short(opp: str, best_steps: set | None = None) -> str:
    """The few words the charts have room for; a `best` that never moved is the frozen target, as in opponent_name."""
    return "frozen target" if opp == "best" and best_is_frozen(best_steps) else OPPONENT_SHORT.get(opp, opp)


def best_is_frozen(best_steps: set | None) -> bool:
    """`best` was the same checkpoint at every eval: a fixed target (an exploiter run), not the previous checkpoint."""
    return bool(best_steps) and len(best_steps) == 1 and None not in best_steps


def opponent_name(opp: str, panel_step: int | None = None, best_steps: set | None = None) -> str:
    """What the page calls an eval opponent. The panel's frozen net is named by its step; `best` is a frozen target
    when it never moved (named by its step when the run's own records give one), else the previous checkpoint."""
    if opp == "panel":
        return f"its frozen step-{panel_step:,} self" if isinstance(panel_step, int) else "the frozen panel net"
    if opp == "best" and best_is_frozen(best_steps):
        step = next(iter(best_steps))
        return f"the frozen step-{step:,} net" if step else "the frozen target net"
    return OPPONENT_NAMES.get(opp, opp)


def eval_trend(points: list[tuple], max_evals: int = TREND_EVALS) -> dict | None:
    """Is one eval series still climbing? A straight line through the scores of its last `max_evals` evals, weighted
    by games: points are (step, score, games). The slope is given in Elo per 10,000 trainer steps at the series'
    level, with its 95% range and z (slope / standard error). The standard error takes every game as an independent
    result of variance p (1 - p), which overstates it a little for paired deals: a cautious reading.
    None with fewer than TREND_MIN_EVALS evals or when they are all at one step."""
    pts = [(int(s), float(x), int(n)) for s, x, n in points if n > 0][-max_evals:]
    if len(pts) < TREND_MIN_EVALS:
        return None
    games = sum(n for _, _, n in pts)
    p = sum(x * n for _, x, n in pts) / games
    mx = sum(s * n for s, _, n in pts) / games
    sxx = sum(n * (s - mx) ** 2 for s, _, n in pts)
    if sxx <= 0:
        return None
    slope = sum(n * (s - mx) * (x - p) for s, x, n in pts) / sxx     # score per step
    var = max(p * (1 - p), TREND_MIN_VAR)
    se = math.sqrt(var / sxx)
    k = 400 / math.log(10) / var * 10_000                             # score per step -> Elo per 10,000 steps
    return {"evals": len(pts), "games": games, "fromStep": pts[0][0], "toStep": pts[-1][0], "eloPer10k": slope * k,
            "lo": (slope - 1.96 * se) * k, "hi": (slope + 1.96 * se) * k, "z": slope / se}


def _drift_state(s: dict) -> dict:
    """One series' drift alarm in the page's terms: state none (no level to compare with yet), ok, alarm or recovered
    (the alarm was on since the marker and has cleared)."""
    if not s.get("ref"):
        return {"state": "none", "evals": len(s["points"])}
    r, sn = s["ref"], s.get("since") or {}
    state = "alarm" if s["alarm"] else "recovered" if s["alarmStep"] is not None else "ok"
    return {"state": state, "marker": r["marker"], "label": r["label"], "refMean": _r(r["mean"]), "refEvals": r["evals"],
            "sinceEvals": sn.get("evals", 0), "sinceMean": _r(sn.get("mean")), "diff": _r(sn.get("diff")), "z": _r(sn.get("z"), 2),
            "alarmStep": s["alarmStep"], "cusum": _r(s["cusum"], 2), "limit": s["limit"]}


def strength_summary(evals: list[dict], events: list[dict], files: list[dict], pool_decks: int = 0,
                     eval_decks: int = 0) -> tuple[dict, dict]:
    """The headline numbers and the chart series of the newest eval's opponents (the line-up), the leading one first
    (LINEUP_ORDER). Returns (summary, series).

    summary: {lineup, main, latestStep, latestT, evalGapH, panel: {netStep, decks} | None, poolDecks, series: {opp:
    {name, short, schedule, decks, from, common, window, avg, latest, trend, drift}}}. `name` is opponent_name,
    `short` the few words the charts have room for. `avg` is the rolling average at the newest
    eval (drift_series: the last 17 evals of the current series, fewer while it is young): {evals, games, rate, lo, hi,
    elo, eloLo, eloHi, fromStep}, the range a 95% Wilson interval on the pooled games. `latest` is the newest eval alone:
    {step, t, games, wins, losses, draws, rate, lo, hi}. `trend` is eval_trend, `drift` is _drift_state. `evalGapH` is
    the usual time between evals (the median of the last twelve gaps), in hours.

    series: {opp: {from, common, points: [[step, t, games, wins, losses, score, lo, hi, rolling average, alarm]]}}.
    A fixed-deal line that now plays fewer games (drift_summary's `common`) is scored on those games throughout."""
    drift = drift_summary(evals, events, files)
    best_steps = {e.get("bestStep") for e in evals if e["opponent"] == "best"}
    rank = {k: i for i, k in enumerate(LINEUP_ORDER)}
    lineup = sorted(drift["current"], key=lambda k: rank.get("best:frozen" if k == "best" and best_is_frozen(best_steps) else k, len(rank)))
    row = {(e["step"], e["opponent"]): e for e in evals}
    in_file = {(f["step"], o): r for f in files for o, r in f["opponents"].items()}
    panel = next((f["panel"] for f in reversed(files) if f.get("panel")), None)
    summary: dict = {"lineup": [], "main": None, "latestStep": None, "latestT": None, "evalGapH": None,
                     "panel": {"netStep": (panel.get("net") or {}).get("step"), "decks": len(panel.get("decks") or [])} if panel else None,
                     "poolDecks": pool_decks, "series": {}}
    series: dict = {}
    for opp in lineup:
        s = drift["byOpponent"].get(opp)
        if not s or not s["points"]:
            continue
        pts = []
        for p in s["points"]:
            e = row.get((p["step"], opp)) or {}
            w, l = e.get("wins", 0), e.get("losses", 0)
            if s["common"]:
                part = ((in_file.get((p["step"], opp)) or {}).get("byK") or "")[:s["common"]]
                if len(part) == s["common"]:
                    w, l = part.count("W"), part.count("L")
            lo, hi = wilson(p["score"], p["games"])
            pts.append([p["step"], round(e.get("time", 0) / 1000), p["games"], w, l, _r(p["score"]), _r(lo), _r(hi),
                        _r(p["roll"]), int(p["alarm"])])
        last, lastp = s["points"][-1], pts[-1]
        tail = s["points"][-last["rollN"]:]
        games = sum(p["games"] for p in tail)
        lo, hi = wilson(last["roll"], games)
        elo_lo, elo_hi = elo_interval(last["roll"], games)
        trend = eval_trend([(p["step"], p["score"], p["games"]) for p in s["points"]])
        sched = (in_file.get((last["step"], opp)) or {}).get("schedule") or "fixed"
        summary["series"][opp] = {
            "name": opponent_name(opp, (summary["panel"] or {}).get("netStep"), best_steps),
            "short": opponent_short(opp, best_steps), "schedule": sched, "decks": len(panel.get("decks") or []) if panel and sched == "panel" else eval_decks or pool_decks,
            "from": s["from"], "common": s["common"], "window": s["window"],
            "avg": {"evals": last["rollN"], "games": games, "rate": _r(last["roll"]), "lo": _r(lo), "hi": _r(hi),
                    "elo": _r(elo_from_score(last["roll"], games), 1), "eloLo": _r(elo_lo, 1), "eloHi": _r(elo_hi, 1),
                    "fromStep": tail[0]["step"]},
            "latest": {"step": lastp[0], "t": lastp[1], "games": lastp[2], "wins": lastp[3], "losses": lastp[4],
                       "draws": lastp[2] - lastp[3] - lastp[4], "rate": lastp[5], "lo": lastp[6], "hi": lastp[7]},
            "trend": {k: (_r(v, 2) if isinstance(v, float) else v) for k, v in trend.items()} if trend else None,
            "drift": _drift_state(s)}
        series[opp] = {"from": s["from"], "common": s["common"], "points": pts}
        summary["lineup"].append(opp)
    if summary["lineup"]:
        main = summary["main"] = summary["lineup"][0]
        times = [p[1] for p in series[main]["points"] if p[1]]
        summary["latestStep"], summary["latestT"] = series[main]["points"][-1][0], times[-1] if times else None
        recent = times[-13:]
        gaps = sorted(b - a for a, b in zip(recent, recent[1:]) if b > a)
        summary["evalGapH"] = _r(gaps[len(gaps) // 2] / 3600, 2) if gaps else None
    return summary, series


# ---------- "Is training healthy?": the trainer's log, workers, errors, servers, and the one status

METRIC_KEYS = ("t", "step", "loss_value", "loss_policy", "lr", "positions_seen", "samples_per_s", "reuse", "buffer",
               "held_v_mse", "held_v_corr", "held_pi_ce", "held_n", "fresh_v_mse", "fresh_v_corr", "fresh_pi_ce", "fresh_n")
LOSS_POINTS = 280           # points per line of the loss charts, over the whole run
LOSS_ROWS = 40              # the training loss is the mean of the trainer's last 40 log rows (2,000 steps) ...
LOSS_CHECKS = 8             # ... and the unseen-position readings the mean of the last 8 checkpoints (the same steps)
LOSS_SCAN = 2000            # how far back (log rows) a reading is looked for: a run without them is not scanned whole
ERROR_RECENT_S = 6 * 3600   # engine errors in the last 6 h: needs attention now
ERROR_DAY_S = 24 * 3600     # ... in the last 24 h: worth a look
STATUS_STALE_S = 120        # the launcher rewrites status.json every few seconds
TRAINER_STALE_S = 30 * 60   # the trainer logs a row every 50 steps (about 4 minutes); a restart takes longer
SERVER_STALE_S = 120        # an inference server rewrites its stats file every few seconds
_Q_EVENT = re.compile(r"value ?target|valueTargetQ", re.I)


class _Metrics:
    """The rows of metrics.jsonl (METRIC_KEYS only), kept in memory and extended by the file's new lines."""

    def __init__(self, path: Path):
        self.src, self.rows, self.lock = _Appended(path), [], threading.Lock()

    def read(self) -> list[dict]:
        with self.lock:
            restarted, lines = self.src.read()
            if restarted:
                self.rows = []
            for line in lines:
                try:
                    m = json.loads(line)
                except ValueError:
                    continue
                if isinstance(m, dict):
                    self.rows.append({k: (None if isinstance(v, float) and not math.isfinite(v) else v)
                                      for k, v in ((k, m.get(k)) for k in METRIC_KEYS)})
            return self.rows


def _mean(vals: list[float]) -> float | None:
    return sum(vals) / len(vals) if vals else None


def _measured(rows: list[dict], prefix: str, last: int = LOSS_CHECKS) -> dict | None:
    """The readings on unseen positions (logged at a checkpoint and repeated on the rows after it): the mean of the
    last `last` checkpoints' value loss and policy loss (`checks` of them, back to `fromStep`), and the newest
    reading alone (`latest`: value, corr, policy, positions, and the step it was first logged at)."""
    k = f"{prefix}_v_mse"
    seen: list[tuple] = []        # (row index of the reading's first row, row), newest first
    i, floor = len(rows) - 1, max(0, len(rows) - LOSS_SCAN)
    while i >= floor and len(seen) < last:
        if rows[i].get(k) is None:
            i -= 1
            continue
        r = rows[i]
        while i > 0 and rows[i - 1].get(k) == r[k]:
            i -= 1
        seen.append((i, r))
        i -= 1
    if not seen:
        return None
    first, r = seen[0]
    pol = [q[f"{prefix}_pi_ce"] for _, q in seen if q.get(f"{prefix}_pi_ce") is not None]
    return {"value": _r(sum(q[k] for _, q in seen) / len(seen)), "policy": _r(sum(pol) / len(pol)) if pol else None,
            "checks": len(seen), "fromStep": rows[seen[-1][0]].get("step"),
            "latest": {"step": rows[first].get("step"), "value": _r(r[k]), "corr": _r(r.get(f"{prefix}_v_corr"), 3),
                       "policy": _r(r.get(f"{prefix}_pi_ce")), "positions": r.get(f"{prefix}_n")}}


def loss_summary(rows: list[dict], value_target_q: float = 0.0, events: list[dict] | None = None) -> dict:
    """The three losses the page puts side by side, each for value (mean squared error) and policy (cross-entropy),
    all over about the last 2,000 steps:
    `training`: the trainer's batches, the mean of its last LOSS_ROWS log rows (positions it has trained on; with
    train.valueTargetQ > 0 scored against (1 - q) z + q * search value, an easier target than the result);
    `heldOut`: the frozen held-out games, never trained on, scored against the game result (_measured);
    `fresh`: new positions scored before the trainer saw them (_measured).
    `qSinceStep` is the newest events.jsonl line whose label names the value target, when q > 0."""
    tail = rows[-LOSS_ROWS:]
    tv = [r["loss_value"] for r in tail if r.get("loss_value") is not None]
    tp = [r["loss_policy"] for r in tail if r.get("loss_policy") is not None]
    q_events = [e for e in events or [] if e.get("step") is not None and _Q_EVENT.search(e.get("label", ""))]
    return {"training": {"step": rows[-1].get("step"), "value": _r(_mean(tv)), "policy": _r(_mean(tp))} if rows else None,
            "heldOut": _measured(rows, "held"), "fresh": _measured(rows, "fresh"), "valueTargetQ": value_target_q,
            "qSinceStep": q_events[-1]["step"] if value_target_q and q_events else None}


def loss_series(rows: list[dict], max_points: int = LOSS_POINTS) -> dict:
    """The loss charts' lines over the whole run, as columns of at most `max_points` buckets of equal step width
    (each value the mean of its bucket, at the mean step of the bucket's rows; None where a line has no reading):
    {step, vTrain, vHeld, vFresh, pTrain, pHeld, pFresh}."""
    cols = (("vTrain", "loss_value"), ("vHeld", "held_v_mse"), ("vFresh", "fresh_v_mse"),
            ("pTrain", "loss_policy"), ("pHeld", "held_pi_ce"), ("pFresh", "fresh_pi_ce"))
    out: dict = {"step": [], **{name: [] for name, _ in cols}}
    steps = [r["step"] for r in rows if r.get("step") is not None]
    if not steps:
        return out
    lo, hi = min(steps), max(steps)
    width = max(1, -(-(hi - lo + 1) // max_points))
    acc: dict[int, list] = {}
    for r in rows:
        if r.get("step") is None:
            continue
        a = acc.setdefault((r["step"] - lo) // width, [[0.0, 0] for _ in range(len(cols) + 1)])
        a[-1][0] += r["step"]
        a[-1][1] += 1
        for i, (_, key) in enumerate(cols):
            if r.get(key) is not None:
                a[i][0] += r[key]
                a[i][1] += 1
    for b in sorted(acc):
        out["step"].append(round(acc[b][-1][0] / acc[b][-1][1]))
        for i, (name, _) in enumerate(cols):
            s, n = acc[b][i]
            out[name].append(_r(s / n) if n else None)
    return out


def errors_summary(rd: Path, now: float | None = None) -> dict:
    """Self-play games that hit an engine error (runs/<name>/errors/wN.jsonl, one line each): how many in all, in the
    last 6 h and the last 24 h, and when the newest was."""
    now = time.time() if now is None else now
    total = recent = day = 0
    newest = None
    d = rd / "errors"
    for p in _listed(d, "", ".jsonl"):
        try:
            mt = p.stat().st_mtime
        except OSError:
            continue
        for r in _cached(p, _jsonl) or []:
            total += 1
            t = r.get("t") if isinstance(r, dict) else None
            t = (t / 1000 if t > 1e11 else t) if isinstance(t, (int, float)) else mt     # workers write ms
            newest = t if newest is None else max(newest, t)
            recent += now - t < ERROR_RECENT_S
            day += now - t < ERROR_DAY_S
    return {"total": total, "last6h": recent, "last24h": day, "newestT": newest}


def servers_summary(rd: Path, now: float | None = None) -> dict:
    """The inference servers' stats files (servers/sPORT.json): how many there are, how many reported within
    SERVER_STALE_S, the mean batch size and the first card's memory."""
    now = time.time() if now is None else now
    d = rd / "servers"
    stats = [s for s in (_json(p) for p in _listed(d, "s", ".json")) if isinstance(s, dict)]
    alive = sum(1 for s in stats if isinstance(s.get("updated"), (int, float)) and now - s["updated"] < SERVER_STALE_S)
    batches = [s["avgBatch"] for s in stats if isinstance(s.get("avgBatch"), (int, float))]
    mem = next((s["gpuMem"] for s in stats if isinstance(s.get("gpuMem"), dict)), None)
    return {"count": len(stats), "alive": alive, "avgBatch": _r(sum(batches) / len(batches), 1) if batches else None, "gpuMem": mem}


def training_summary(status: dict | None, rows: list[dict], cfg: dict, events: list[dict]) -> dict:
    """The trainer's and the workers' figures: step, learning rate, positions, games per hour, steps per hour, the
    schedule's length, workers alive and restarts, the counts since this launch, and the losses (loss_summary)."""
    st = status or {}
    sp = st.get("selfplay") or {}
    last = rows[-1] if rows else {}
    tr = cfg.get("train") or {}
    try:
        q = float(tr.get("valueTargetQ") or 0.0)
    except (TypeError, ValueError):
        q = 0.0
    rate = st.get("gamesPerSec")
    return {"step": last.get("step") if rows else st.get("latestStep"), "stepT": last.get("t"), "lr": last.get("lr"),
            "positions": last.get("positions_seen") if last.get("positions_seen") is not None else sp.get("positions"),
            "gamesPerHour": rate * 3600 if isinstance(rate, (int, float)) else None, "stepsPerHour": steps_per_hour(rows),
            "totalSteps": tr.get("totalSteps"), "lrSchedule": tr.get("schedule"), "reuse": last.get("reuse"),
            "workers": st.get("workers"), "workersAlive": st.get("workersAlive"), "workerRestarts": st.get("workerRestarts"),
            "launch": {"t": st.get("started"), "games": sp.get("games"), "timeouts": sp.get("timeouts"),
                       "errors": sp.get("errors"), "rollbacks": sp.get("rollbacks")},
            "loss": loss_summary(rows, q, events)}


def _mins(seconds: float) -> str:
    m = int(seconds // 60)
    return f"{m} min" if m < 120 else f"{m // 60} h {m % 60} min"


def attention(*, run: str, status: dict | None, running: bool, now: float, health: dict, training: dict,
              errors: dict, servers: dict, strength: dict) -> dict:
    """The one status at the top of the page: {"level": ok | warn | crit | stopped, "items": [{"level", "text"}]}.
    Each item is one sentence about one thing that is wrong, the most urgent first.

    crit (act now): the launcher stopped the run itself (python/riftzero/launch.py abort(): the status file then says
    "stopped" with a reason that starts "ABORT"); its status file is stale; engine errors in the last 6 h; the trainer
    has logged nothing for 30 minutes; a temperature at its limit; the thermal guard not running, or its own LIMIT
    line. warn (worth a look): engine errors in the last 24 h; workers or inference servers down; a temperature
    within 5 °C of its limit; stale sensors; a drift alarm on a line of the eval line-up; no eval result for three
    times the usual gap.

    A run that is not running is "stopped" whatever its records say: its old errors, its drift alarm and its idle
    workers are history. It is red only when the launcher stopped it itself or the machine is at a temperature
    limit now; a temperature near its limit is still listed."""
    st = status or {}
    reason = str(st.get("reason") or "")
    items: list[tuple[str, str]] = []
    add = lambda level, text: items.append((level, text))   # noqa: E731
    if reason.startswith("ABORT") or st.get("state") == "error":
        why = reason.removeprefix("ABORT:").strip()
        add("crit", f"The launcher stopped the run itself{': ' + why if why else ''}.")
    if running:
        age = now - st["updated"] if isinstance(st.get("updated"), (int, float)) else None
        if age is not None and age > STATUS_STALE_S:
            add("crit", f"The run's status file is {_mins(age)} old: the launcher may have stopped or hung. Check the tmux session.")
        if training.get("stepT") and now - training["stepT"] > TRAINER_STALE_S:
            add("crit", f"The trainer has not logged a step for {_mins(now - training['stepT'])}.")
        if errors["last6h"]:
            add("crit", f"{errors['last6h']} self-play game{'s' if errors['last6h'] != 1 else ''} hit an engine error in the last 6 hours (runs/{run}/errors/).")
        elif errors["last24h"]:
            add("warn", f"{errors['last24h']} self-play game{'s' if errors['last24h'] != 1 else ''} hit an engine error in the last 24 hours (runs/{run}/errors/).")
    temps = health.get("temps") or {}
    for key, t in temps.items():
        if t["level"] == "crit":
            add("crit", f"{THERMAL_NAMES[key]} temperature {t['c']} °C is at its {t['limit']} °C limit.")
    if health.get("alert") and "LIMIT" in health["alert"]:
        add("crit", f"Thermal guard: {health['alert']}")
    if running and health.get("exists") and "running" in health:
        if not health["running"]:
            add("crit", f"The thermal guard has not written for {_mins(health['guardAge'])}. Never run at full load without ~/thermal-guard.sh.")
        elif health.get("sensorsStale"):
            add("warn", "The thermal guard is running but its sensor readings are "
                + (f"{_mins(health['sensorsAge'])} old." if health.get("sensorsAge") is not None else "missing."))
    for key, t in temps.items():
        if t["level"] == "warn":
            add("warn", f"{THERMAL_NAMES[key]} temperature {t['c']} °C is within {THERMAL_WARN_MARGIN} °C of its {t['limit']} °C limit.")
    if running:
        w, alive = training.get("workers"), training.get("workersAlive") or 0
        if w and alive < w:
            add("warn", f"{w - alive} of {w} self-play workers {'is' if w - alive == 1 else 'are'} down.")
        if servers["count"] and servers["alive"] < servers["count"]:
            down = servers["count"] - servers["alive"]
            add("warn", f"{down} of {servers['count']} inference servers {'has' if down == 1 else 'have'} not reported for {SERVER_STALE_S // 60} minutes.")
        for opp in strength.get("lineup") or []:
            d = strength["series"][opp]["drift"]
            if d["state"] == "alarm":
                add("warn", f"Drift alarm on the evals against {strength['series'][opp]['name']}: the {d['sinceEvals']} since the change at step {d['marker']:,} average "
                            f"{100 * d['sinceMean']:.1f}%, against {100 * d['refMean']:.1f}% in the {d['refEvals']} before it.")
        gap, last_t = strength.get("evalGapH"), strength.get("latestT")
        if gap and last_t and now - last_t > max(EVAL_OVERDUE * gap * 3600, EVAL_OVERDUE_MIN_S):
            add("warn", f"No eval result for {_mins(now - last_t)}; they usually arrive every {gap:.1f} hours.")
    items.sort(key=lambda it: it[0] != "crit")
    crit = any(lv == "crit" for lv, _ in items)
    level = "crit" if crit else "stopped" if not running else "warn" if items else "ok"
    return {"level": level, "items": [{"level": lv, "text": text} for lv, text in items]}


# ---------- "Which decks win?": self-play results by deck pairing (workers/wNNN-behaviour.jsonl)

GAMES_MIN = 50              # a deck, a matchup or a first/second split with fewer games in the window is greyed out
BEHAVIOUR_FILES = ("w", "-behaviour.jsonl")     # workers/wNNN-behaviour.jsonl
PREFIX_KEEP = 6             # cached sums of "every game before hour h": the ones used last (three windows, and the hour before)
_ZERO = [0] * 9


class DeckGames:
    """Self-play results by deck pairing and clock hour, from the workers' behaviour telemetry (one line per finished
    game: src/ai/selfplay/telemetry.ts). Only games where both seats are the net count (`opp` "self"); errored games
    have no result and are left out; a timeout is a draw, as in the evals.

    A pairing is (x, y) with x <= y by name; its nine counts are indexed 3 * first + result, where first is 0 when x
    took the first turn, 1 when y did, 2 when the line doesn't say (lines written before 2026-12-22), and result is
    0 = x won, 1 = y won, 2 = draw or timeout. In a mirror, x is seat 0 and y is seat 1.

    `hours` counts every finished game by clock hour, against any opponent: the throughput line.

    The first refresh() reads every file from its start, in the background (about half a minute for 1.5 GB), and
    answers "loading" until that is done; later calls read only the bytes added since. If a file was replaced or
    removed, everything is read again."""

    def __init__(self, d: Path):
        self.dir = d
        self.lock = threading.Lock()
        self.state = "new"                     # new -> loading -> ready
        self.files = self.files_read = 0
        self._clear()

    def _clear(self) -> None:
        self.src: dict[str, _Appended] = {}
        self.bins: dict[int, dict[tuple, list]] = {}      # clock hour -> pairing -> counts
        self.total: dict[tuple, list] = {}                # every hour together
        self.hours: dict[int, int] = {}
        self.prefix: dict[int, dict] = {}                 # hour h -> the sum of the bins before h
        self.keys: dict[tuple, tuple] = {}                # a pairing -> the one tuple every row uses for it
        self.summed = 0                                   # hours added up by since() so far (a test watches it)

    def fold(self, r: dict) -> None:
        t, status = r.get("t"), r.get("status")
        if not isinstance(t, (int, float)) or status not in ("ok", "timeout"):
            return
        hour = int(t // 3600)
        self.hours[hour] = self.hours.get(hour, 0) + 1
        seats = r.get("seats")
        if r.get("opp") != "self" or not isinstance(seats, list) or len(seats) != 2:
            return
        try:
            a, b = str(seats[0]["deck"]), str(seats[1]["deck"])
        except (TypeError, KeyError):
            return
        swap = a > b
        w, first = r.get("winner"), r.get("first")
        res = 2 if status == "timeout" or w not in (0, 1) else int(w) ^ swap
        fc = 2 if first not in (0, 1) else int(first) ^ swap
        key = (b, a) if swap else (a, b)
        key = self.keys.setdefault(key, key)
        i = 3 * fc + res
        row = self.bins.setdefault(hour, {})
        (row.get(key) or row.setdefault(key, [0] * 9))[i] += 1
        (self.total.get(key) or self.total.setdefault(key, [0] * 9))[i] += 1
        if self.prefix and hour < max(self.prefix):     # a game older than a cached sum: the sum is no longer right
            self.prefix.clear()

    def _read(self) -> bool:
        """Fold in every file's new lines. False when a file was replaced or removed: the caller starts again."""
        paths = _listed(self.dir, *BEHAVIOUR_FILES)
        self.files = len(paths)
        if set(self.src) - {str(p) for p in paths}:
            return False
        for i, p in enumerate(paths):
            src = self.src.get(str(p)) or self.src.setdefault(str(p), _Appended(p))
            restarted, lines = src.read()
            if restarted:
                return False
            for line in lines:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if isinstance(r, dict):
                    self.fold(r)
            self.files_read = max(self.files_read, i + 1)
        return True

    def _load(self) -> None:
        while not self._read():
            self._clear()
            self.files_read = 0
        if self.bins:   # the first window sums walk every hour of the run: do that here, not in a page request
            now = max(self.bins) * 3600.0
            for cut in sorted({hour_after(now - 168 * 3600), hour_after(now - 24 * 3600)}):
                self.since(cut)
        with self.lock:
            self.state = "ready"

    def refresh(self, wait: bool = False) -> str:
        """Bring the counts up to date and return the state: "ready", or "loading" while the first read runs."""
        with self.lock:
            if self.state == "loading":
                return self.state
            if self.state == "ready":
                if self._read():
                    return self.state
                self._clear()
                self.files_read = 0
            self.state = "loading"
            self.files = len(_names(self.dir, *BEHAVIOUR_FILES))
        if wait:
            self._load()
        else:
            threading.Thread(target=self._load, daemon=True).start()
        return self.state

    def since(self, cut: int | None) -> dict:
        """The pairing counts of the games in clock hours >= cut (None: every game). Not to be changed by the caller.
        For a window that began hours ago this is the total minus a cached sum of the hours before it, so a refresh
        does not add up the whole run again."""
        if cut is None or not self.bins or cut <= min(self.bins):
            return self.total
        newest = max(self.bins)
        if cut >= newest - 1:      # only hours that can still grow: add them up directly
            out: dict[tuple, list] = {}
            for h in range(cut, newest + 1):
                self.summed += 1
                for k, v in (self.bins.get(h) or {}).items():
                    acc = out.get(k) or out.setdefault(k, [0] * 9)
                    for i in range(9):
                        acc[i] += v[i]
            return out
        pre = self.prefix.pop(cut, None)
        if pre is None:
            base = max((c for c in self.prefix if c < cut), default=None)
            pre = {k: v[:] for k, v in self.prefix[base].items()} if base is not None else {}
            for h in range(base if base is not None else min(self.bins), cut):
                self.summed += 1
                for k, v in (self.bins.get(h) or {}).items():
                    acc = pre.get(k) or pre.setdefault(k, [0] * 9)
                    for i in range(9):
                        acc[i] += v[i]
        self.prefix[cut] = pre                    # the sum used last goes to the end; the one used longest ago is dropped
        while len(self.prefix) > PREFIX_KEEP:
            del self.prefix[next(iter(self.prefix))]
        out = {}
        for k, v in self.total.items():
            p = pre.get(k, _ZERO)
            row = [v[i] - p[i] for i in range(9)]
            if any(row):
                out[k] = row
        return out

    def throughput(self, now: float, hours: int = 48) -> list[list]:
        """Finished games in each of the last `hours` complete clock hours: [[hour start (s), games]]."""
        cur = int(now // 3600)
        return [[h * 3600, self.hours.get(h, 0)] for h in range(cur - hours, cur)] if self.hours else []


def hour_after(t: float) -> int:
    """The first whole clock hour that starts at or after t (a window never reaches back before its start)."""
    return -int(-t // 3600)


def _score(games: int, wins: int, draws: int, min_games: int) -> dict:
    """{n, rate, lo, hi, grey}: wins + draws / 2 over the games with its 95% Wilson range; grey (and no rate) with
    fewer than `min_games` games."""
    if games < min_games:
        return {"n": games, "rate": None, "lo": None, "hi": None, "grey": True}
    rate = (wins + 0.5 * draws) / games
    lo, hi = wilson(rate, games)
    return {"n": games, "rate": _r(rate), "lo": _r(lo), "hi": _r(hi), "grey": False}


def deck_tables(pairs: dict, order: list[str], min_games: int = GAMES_MIN) -> dict:
    """The deck table and the matchup grid of one window, from its pairing counts (DeckGames.since).

    names: the decks, `order` first and then any other deck that played.
    decks[i]: deck i over its games against the other decks (mirrors left out): {deck, n, w, l, d, rate, lo, hi, grey,
    first, second, firstShare}. first / second are its _score going first / second, over the games that say who went
    first; firstShare is the share of those games in which it went first.
    grid[i][j] (i != j): deck i against deck j, from deck i's side: {n, w, l, rate, lo, hi, grey, known, firstShare}
    (known: its games that say who went first; firstShare: the share of those in which deck i did), or None when they
    never met. mirrors[i]: {n, known, rate, lo, hi, grey}: the first player's score in deck i's mirror.
    games / mirrorGames: self-play games in the window, and how many of them were mirrors. first: the first player's
    score over every game that says who went first.
    A row, cell or split with fewer than `min_games` games is grey and carries no rate."""
    seen = {d for k in pairs for d in k}
    names = list(order) + sorted(seen - set(order))
    idx = {d: i for i, d in enumerate(names)}
    n = len(names)
    acc = [[0] * 9 for _ in names]     # games, wins, losses, first: games / wins / draws, second: games / wins / draws
    grid: list[list] = [[None] * n for _ in names]
    mirrors: list = [None] * n
    games = mirror_games = f_known = f_wins = f_draws = 0

    def cell(g: int, w: int, l: int, went_first: int, known: int) -> dict:
        return {**_score(g, w, g - w - l, min_games), "w": w, "l": l, "known": known, "firstShare": _r(went_first / known) if known else None}
    for (x, y), c in pairs.items():
        g = sum(c)
        if not g:
            continue
        games += g
        known = sum(c[:6])
        f_known += known
        f_wins += c[0] + c[4]
        f_draws += c[2] + c[5]
        i, j = idx[x], idx[y]
        if x == y:
            mirror_games += g
            mirrors[i] = {**_score(known, c[0] + c[4], c[2] + c[5], min_games), "n": g, "known": known}
            continue
        xw, yw = c[0] + c[3] + c[6], c[1] + c[4] + c[7]
        xf, yf = c[0] + c[1] + c[2], c[3] + c[4] + c[5]          # games x / y went first
        grid[i][j], grid[j][i] = cell(g, xw, yw, xf, known), cell(g, yw, xw, yf, known)
        for a, v in ((acc[i], (g, xw, yw, xf, c[0], c[2], yf, c[3], c[5])), (acc[j], (g, yw, xw, yf, c[4], c[5], xf, c[1], c[2]))):
            for q in range(9):
                a[q] += v[q]
    decks = []
    for name, a in zip(names, acc):
        g, w, l = a[0], a[1], a[2]
        decks.append({"deck": name, **_score(g, w, g - w - l, min_games), "w": w, "l": l, "d": g - w - l,
                      "first": _score(a[3], a[4], a[5], min_games), "second": _score(a[6], a[7], a[8], min_games),
                      "firstShare": _r(a[3] / (a[3] + a[6])) if a[3] + a[6] else None})
    return {"names": names, "games": games, "mirrorGames": mirror_games, "first": _score(f_known, f_wins, f_draws, min_games),
            "decks": decks, "grid": grid, "mirrors": mirrors}


def deck_windows(g: DeckGames, events: list[dict], order: list[str], now: float | None = None) -> list[dict]:
    """deck_tables for each window the page offers, from whole clock hours: the last 24 hours, the last 7 days, since
    the newest change marker (the first whole hour after it), and the whole run. Each has key, label, fromT (the
    window's first hour, or the run's first game) and, for the marker's window, the marker itself."""
    now = time.time() if now is None else now
    specs: list[tuple] = [("24h", "Last 24 hours", hour_after(now - 24 * 3600), None), ("7d", "Last 7 days", hour_after(now - 168 * 3600), None)]
    mark = _last_marker(events)
    if mark:
        specs.append(("change", "Since the last change", hour_after(mark["t"]), mark))
    specs.append(("all", "Whole run", None, None))
    first = min(g.bins) * 3600 if g.bins else None
    sums = {}
    for key, _, cut, _ in sorted(specs, key=lambda s: -1 if s[2] is None else s[2]):   # oldest first: each sum builds on the last
        sums[key] = g.since(cut)
    return [{"key": key, "label": label, "fromT": max(cut * 3600, first or 0) if cut is not None else first,
             "marker": {"step": mark["step"], "t": mark["t"], "short": mark["short"]} if mark else None,
             **deck_tables(sums[key], order)} for key, label, cut, mark in specs]


def stats_window(rd: Path, order: list[str]) -> dict | None:
    """The whole-run window of a run without behaviour telemetry, from the workers' stats files (who went first is
    not recorded there). None when there are no self-play games."""
    pairs: dict[tuple, list] = {}
    for k, (a, b, d) in selfplay_matchups(rd).items():
        x, _, y = k.partition(" vs ")
        if x > y:
            x, y, a, b = y, x, b, a
        c = pairs.setdefault((x, y), [0] * 9)
        c[6] += a
        c[7] += b
        c[8] += d
    return {"key": "all", "label": "Whole run", "fromT": None, "marker": None, **deck_tables(pairs, order)} if pairs else None


def _deck_file(p: Path) -> dict:
    d = _json(p) or {}
    return {"legendName": d.get("legendName"), "legend": (d.get("deck") or {}).get("legend")}


def _legend_domains(p: Path) -> dict:
    cards = _json(p) or {}
    return {k: c.get("domains") for k, c in cards.items() if isinstance(c, dict) and c.get("type") == "Legend"}


def deck_info(resolved: dict) -> dict:
    """What the page calls each deck of the run: {deck key: {"name", "domains"}}. The key is the deck file's stem (what
    the telemetry writes); the name is the legend's champion ("Rek'Sai"), from the deck file's legendName; the domains
    are the legend card's, from data/cards.json. A run copied without the repository falls back to the key, tidied."""
    root = Path(resolved.get("repoRoot") or REPO_ROOT)
    domains = _cached(root / "data" / "cards.json", _legend_domains) or {}
    paths = []
    for block in (resolved.get("decks"), (resolved.get("eval") or {}).get("decks"), ((resolved.get("eval") or {}).get("panel") or {}).get("decks")):
        paths += (block or {}).get("pool") or []
    out = {}
    for path in paths:
        key = Path(path).stem
        if key in out:
            continue
        f = _cached(Path(path), _deck_file) or {}
        name = str(f.get("legendName") or "").split(",")[0].strip()
        out[key] = {"name": name or deck_name(key), "domains": domains.get(f.get("legend")) or []}
    return out


def deck_name(key: str) -> str:
    """A deck key without its list prefix, in title case: "pool-kai-sa" -> "Kai Sa"."""
    return re.sub(r"^(home|pool)-", "", key).replace("-", " ").title()


_PANEL_MEMO: dict[str, tuple] = {}
PANEL_MEMO_S = 600


def _panel(rd: Path, files: list[dict], now: float) -> dict | None:
    """panel_summary, kept for PANEL_MEMO_S unless an eval file arrived: its windows move with the clock, but a
    48-hour or 7-day window ten minutes late reads the same, and the tally grows by 1,200 games a day."""
    key = (len(files), files[-1]["step"] if files else None, int(now // PANEL_MEMO_S))
    memo = _PANEL_MEMO.get(str(rd))
    if memo is None or memo[0] != key:
        memo = _PANEL_MEMO[str(rd)] = (key, panel_summary(files, now))
    return memo[1]


def decks_summary(rd: Path, games: DeckGames, events: list[dict], resolved: dict, files: list[dict], now: float) -> dict:
    """The page's deck section: the windows (deck_windows), the decks' names, and the eval panel's score by deck."""
    info = deck_info(resolved)
    order = [Path(p).stem for p in (resolved.get("decks") or {}).get("pool") or []]
    has_files = bool(_listed(games.dir, *BEHAVIOUR_FILES))
    out: dict = {"state": "none", "source": None, "minGames": GAMES_MIN, "windows": [], "info": info, "eval": None}
    if has_files:
        out["source"] = "behaviour"
        games.refresh()
        with games.lock:     # the background reader writes without the lock, so only read while the state is "ready"
            out["state"] = "ready" if games.state == "ready" else "loading"
            if out["state"] == "ready":
                out["windows"], out["throughput"] = deck_windows(games, events, order, now), games.throughput(now)
        if out["state"] != "ready":
            out["progress"] = {"read": games.files_read, "files": games.files}
    else:
        w = stats_window(rd, order)
        if w:
            out.update(state="ready", source="stats", windows=[w])
    for w in out["windows"]:
        for name in w["names"]:
            info.setdefault(name, {"name": deck_name(name), "domains": []})
    panel = _panel(rd, files, now)
    if panel:
        opp = "panel" if "panel" in panel["byOpponent"] else next(iter(panel["byOpponent"]))
        m = panel["byOpponent"][opp]
        slim = lambda t: {k: (_r(v) if isinstance(v, float) else v) for k, v in t.items()}   # noqa: E731
        out["eval"] = {"opponent": opp, "netStep": (panel.get("net") or {}).get("step"), "evals": panel["evals"],
                       "fromStep": panel["fromStep"], "windowH": PANEL_WINDOWS_H[1], "minGames": GAMES_MIN,
                       "pool": slim(m["week"]), "first": slim(m["first"]), "second": slim(m["second"]), "pairings": m["pairings"],
                       "byDeck": {dk: slim(r["week"]) for dk, r in m["byDeck"].items()}}
        for name in out["eval"]["byDeck"]:
            info.setdefault(name, {"name": deck_name(name), "domains": []})
    return out


# ---------- one document for the page

class _Run:
    """What the server keeps in memory about one run directory between requests."""

    def __init__(self, rd: Path):
        self.metrics = _Metrics(rd / "metrics.jsonl")
        self.games = DeckGames(rd / "workers")
        self.strength: tuple | None = None       # (key, summary, series)


_RUNS: dict[str, _Run] = {}
_RUNS_LOCK = threading.Lock()


def _run(rd: Path) -> _Run:
    with _RUNS_LOCK:
        key = str(rd)
        if key not in _RUNS:
            _RUNS[key] = _Run(rd)
        return _RUNS[key]


def _strength_key(rd: Path) -> tuple:
    return _sig(rd / "elo.csv"), _sig(rd / "events.jsonl"), _sig(rd / "resolved.json")


def _strength(run: _Run, rd: Path, key: tuple, evals: list[dict], events: list[dict], resolved: dict) -> tuple[dict, dict]:
    """strength_summary, worked out again only when elo.csv or events.jsonl changes (an eval's file is complete before
    its rows are added to elo.csv). `key` is _strength_key taken before `evals` and `events` were read: a row that
    lands in between is then worked out again at the next request, never kept out until the next eval."""
    if run.strength is None or run.strength[0] != key:
        pool = len((resolved.get("decks") or {}).get("pool") or [])
        ev = len(((resolved.get("eval") or {}).get("decks") or {}).get("pool") or [])
        run.strength = (key, *strength_summary(evals, events, read_eval_files(rd), pool, ev))
    return run.strength[1], run.strength[2]


def collect(rd: Path, thermal_log: Path | None = None, slow: bool = True, wait: bool = False) -> dict:
    """Everything the page shows, as one JSON document. thermal_log: the guard's log (default ~/thermal-guard.log).
    slow=False leaves out the parts the page fetches every 5 minutes only (history, decks, code, config).
    wait: read the workers' behaviour files before answering instead of in the background (tests)."""
    t0 = time.thread_time()
    now = time.time()
    run = _run(rd)
    cfg = _cached(rd / "config.json", _json) or {}
    resolved = _cached(rd / "resolved.json", _json) or {}
    status = _json(rd / "status.json")
    st = status or {}
    rows = run.metrics.read()
    skey = _strength_key(rd)
    evals, events = read_evals(rd), read_events(rd)
    running = (rd / "run.pid").exists() and st.get("state") == "running"
    health = read_health(thermal_log, now)
    strength, series = _strength(run, rd, skey, evals, events, resolved)
    training = training_summary(status, rows, cfg, events)
    errors, servers = errors_summary(rd, now), servers_summary(rd, now)
    doc = {
        "run": rd.name, "now": now, "running": running,
        "status": {k: st.get(k) for k in ("state", "reason", "updated", "started", "uptimeSec")} if status else None,
        "attention": attention(run=rd.name, status=status, running=running, now=now, health=health, training=training,
                               errors=errors, servers=servers, strength=strength),
        "strength": strength, "evalSchedule": eval_schedule(rd, cfg, evals, rows, live=running and st.get("evalRunning") is not False),
        "training": training, "errors": errors, "servers": servers, "health": health,
    }
    if slow:
        files = read_eval_files(rd)
        if wait:
            run.games.refresh(wait=True)
        decks = decks_summary(rd, run.games, events, resolved, files, now)
        doc.update({
            "history": {"latestStep": strength["latestStep"], "series": series, "events": events, "loss": loss_series(rows),
                        "throughput": decks.pop("throughput", [])},
            "decks": decks, "code": code_summary(rd, files),
            "config": {"modelSize": (cfg.get("model") or {}).get("size"), "decks": len((resolved.get("decks") or {}).get("pool") or []),
                       "evalEverySteps": doc["evalSchedule"]["every"],
                       "opponents": (resolved.get("opponents") or {}).get("weights")},
        })
    doc["serverMs"] = round((time.thread_time() - t0) * 1000, 2)
    return doc


def list_runs(root: Path) -> list[dict]:
    """The run directories under root (any with a status.json), newest status first. running = launcher alive."""
    out = []
    for d in root.iterdir() if root.is_dir() else []:
        st = d / "status.json"
        if not (d.is_dir() and st.exists()):
            continue
        s = _json(st) or {}
        out.append({"name": d.name, "running": (d / "run.pid").exists() and s.get("state") == "running",
                    "updated": st.stat().st_mtime})
    return sorted(out, key=lambda r: -r["updated"])


def default_run(root: Path) -> str | None:
    """The run to show when none is asked for: the newest running one, else the newest."""
    runs = list_runs(root)
    live = [r for r in runs if r["running"]]
    return (live or runs or [{"name": None}])[0]["name"]


def make_handler(rd: Path | None, thermal_log: Path | None = None, runs_root: Path | None = None):
    """rd: a fixed run (--run / --config). Otherwise (rd None) the page follows runs_root: ?run=<name> picks one of
    its run directories (only names list_runs returns are accepted), default the newest running run.
    /api/data?fast=1 answers with the 30-second document only; replies are gzipped for clients that accept it."""
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            path, _, query = self.path.partition("?")
            if path in ("/", "/index.html"):
                body, ctype = PAGE.read_bytes(), "text/html; charset=utf-8"
            elif path == "/api/data":
                q = parse_qs(query)
                if rd is not None:
                    target, runs = rd, [{"name": rd.name, "running": (rd / "run.pid").exists(), "updated": 0}]
                else:
                    runs = list_runs(runs_root)
                    want = q.get("run", [None])[0]
                    names = [r["name"] for r in runs]
                    name = want if want in names else default_run(runs_root)
                    if name is None:
                        self.send_error(404, "no runs")
                        return
                    target = runs_root / name
                try:
                    doc = collect(target, thermal_log, slow=q.get("fast", ["0"])[0] != "1")
                    body = dumps({**doc, "runs": runs, "fixed": rd is not None})
                except Exception as e:      # noqa: BLE001  (a file caught half-written, say: the page keeps its last data and asks again)
                    traceback.print_exc()
                    self.send_error(500, f"{type(e).__name__}: {e}")
                    return
                ctype = "application/json"
            else:
                self.send_error(404)
                return
            zipped = len(body) > 1024 and "gzip" in (self.headers.get("Accept-Encoding") or "")
            if zipped:
                body = gzip.compress(body, compresslevel=5)
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            if zipped:
                self.send_header("Content-Encoding", "gzip")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):   # quiet: the page polls every 30 s
            pass
    return Handler


def main(argv=None):
    ap = argparse.ArgumentParser(description="live training dashboard")
    ap.add_argument("--run", default=None, help="run directory (default: the config's run)")
    ap.add_argument("--config", default=None, help="show this config's run only (default: follow --runs-root)")
    ap.add_argument("--runs-root", default=str(REPO_ROOT / "runs"), help="without --run/--config: pick from these runs")
    ap.add_argument("--port", type=int, default=8050)
    ap.add_argument("--host", default="127.0.0.1", help="127.0.0.1 = this machine only (use ssh -L for remote)")
    ap.add_argument("--thermal-log", default=None, help="thermal guard log for the temperatures (default $HOME/thermal-guard.log)")
    a = ap.parse_args(argv)
    a.config_given = a.config is not None
    thermal = Path(a.thermal_log).expanduser() if a.thermal_log else None
    if a.run or a.config_given:
        rd, root = (Path(a.run).resolve() if a.run else run_dir(load_config(a.config))), None
    else:
        rd, root = None, Path(a.runs_root).resolve()
    srv = ThreadingHTTPServer((a.host, a.port), make_handler(rd, thermal, root))
    # the first read of the workers' behaviour files is the slow one: start it now, not on the first page load
    first = rd if rd is not None else (root / default_run(root) if default_run(root) else None)
    if first is not None:
        threading.Thread(target=lambda: collect(first, thermal), daemon=True).start()
    print(f"[dashboard] {rd if rd is not None else f'{root} (follows the newest running run; ?run=<name> picks one)'}"
          f"\n[dashboard] open http://localhost:{a.port}   (Ctrl-C to stop; training is not affected)", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
