#!/usr/bin/env python3
"""Morning digest of a training run: one markdown page and one JSON file, with an `alarms` list.

    python3 tools/digest.py --run runs/epyc-3                      # print the page, write nothing
    python3 tools/digest.py --run runs/epyc-3 --out-dir ~/riftforge-evidence/digest
        writes digest-YYYY-MM-DD.md / .json and latest.md / latest.json there, appends one line to history.jsonl and
        keeps state.json (transcript sizes, for "written since the last digest")

Exit code: 0 = no alarms, 10 = at least one alarm (the page is still written), anything else = the digest failed.
A script, not an agent: an agent is only worth starting when `alarms` in latest.json is not empty.

It only reads the run directory. Cheap by construction: the tail of metrics.jsonl (8 days), the tail of the thermal
guard's log (24 h), status.json, events.jsonl, elo.csv, the eval files (the dashboard's own readers), the small error
files, /proc twice a second apart, and the sizes of the agent transcripts. It never opens the workers' telemetry
(runs/<name>/workers/*.jsonl) or a shard.

Alarms (each has a `code`):
  drift            the dashboard's drift alarm is on for an opponent of the newest eval (riftzero.dashboard.drift_summary)
  engine_error     an engine error in the last 24 h (runs/<name>/errors/*.jsonl), with its repro seed
  rate_low         self-play rate in the last 24 h more than 10% under the median of the last 7 days
  status_stale     status.json older than 5 minutes
  not_running      status.json says the run is not running
  workers_down     fewer workers alive than configured
  ckpt_stale       running, but no new checkpoint for 45 minutes
  guard_missing    the thermal guard has not written a line for 3 minutes (or its sensor block is stale)
  thermal          the guard's newest line carries a warning, or DDR5 / CPU / M.2 came within 5 °C of its limit in 24 h
  eval_code        an eval since the run's last start ran other code than the start line (docs-only differences are a
                   note, not an alarm)
  disk_low         under 300 GB free on the run's filesystem
  side_job         a side job over its process cap, or busy and not at nice 19
  nightly          the nightly fuzz / rollback hunt found a failure signature not seen before (with its repro seed)
  nightly_missing  the nightly job has reported before, but not in the last 36 h
  transcripts      megabytes of agent transcript written since the last digest are over --transcript-alarm-mb
  digest           a section of the digest itself failed (named in the text)

The eval readings come from python/riftzero/dashboard.py (read_evals, read_events, read_starts, read_eval_files,
panel_summary, drift_summary): one implementation of the drift alarm, not two. python/tests/test_digest.py pins that
those names exist.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import shutil
import statistics
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "python"))

DAY = 86400.0
STATUS_STALE_S = 300          # the launcher rewrites status.json every few seconds
GUARD_STALE_S = 180           # house rule 2: the guard's newest line must be under 3 minutes old
SENSORS_STALE_S = 300         # the guard's own warning level for its sensor block
CKPT_STALE_S = 45 * 60        # as the dashboard's health tile
THERMAL_LIMITS = {"ddr5": 80, "cpu": 90, "m2": 78}   # ~/thermal-guard.sh
THERMAL_WARN_MARGIN = 5
RATE_BIN_H = 2                # hours per bin of the self-play rate (as section 2.3 of the agent work plan)
RATE_WINDOW_D = 7
RATE_DROP = 0.10
DISK_MIN_GB = 300
DEFAULT_CAP = 6               # house rule 2: more than 6 processes is a heavy step
BUSY_CORE = 0.10              # a process using more than this share of a core counts as busy
NIGHTLY_FRESH_S = 26 * 3600
NIGHTLY_MISSING_S = 36 * 3600
NOT_CODE = re.compile(r"^(docs/|reports/|research_notes/)|\.md$")
_GUARD_LINE = re.compile(r"^(\S+) sensors@(\S*) ddr5_max=(\d*) cpu=(\d*) m2=(\d*)\s*(.*)$")


# ------------------------------------------------------------------------------------------------ small readers

def _json(p: Path):
    try:
        return json.loads(Path(p).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def tail_lines(p: Path, max_bytes: int) -> list[str]:
    """The complete lines within the last `max_bytes` of a file (the first, cut line is dropped). [] if unreadable."""
    try:
        with open(p, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            start = max(0, size - max_bytes)
            f.seek(start)
            data = f.read()
    except OSError:
        return []
    lines = data.decode("utf-8", errors="replace").splitlines()
    return lines[1:] if start > 0 and lines else lines


def _iso(s: str) -> float | None:
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def utc(t: float | None, fmt: str = "%Y-%m-%d %H:%M") -> str:
    return datetime.fromtimestamp(t, tz=timezone.utc).strftime(fmt) if t else "?"


def hours(sec: float | None) -> str:
    if sec is None:
        return "?"
    return f"{sec / 60:.0f} min" if sec < 2 * 3600 else f"{sec / 3600:.1f} h" if sec < 2 * DAY else f"{sec / DAY:.1f} d"


def pct(x: float | None, digits: int = 1) -> str:
    return "?" if x is None else f"{100 * x:.{digits}f}%"


def git(repo: Path, *args: str) -> str | None:
    try:
        r = subprocess.run(["git", "--no-optional-locks", "-C", str(repo), *args], capture_output=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        return None
    return r.stdout.decode("utf-8", "replace") if r.returncode == 0 else None


# ------------------------------------------------------------------------------------------------ the run itself

def metric_rows(rd: Path, now: float, days: float = RATE_WINDOW_D + 1.5) -> list[dict]:
    """Rows of metrics.jsonl from the last `days` days, read from the end of the file (4 MB, doubling while the first
    row read is still inside the window)."""
    p = rd / "metrics.jsonl"
    n = 4 << 20
    rows: list[dict] = []
    try:
        size = p.stat().st_size
    except OSError:
        return rows
    while True:
        rows = []
        for line in tail_lines(p, n):
            try:
                m = json.loads(line)
            except ValueError:
                continue
            if isinstance(m, dict) and isinstance(m.get("t"), (int, float)):
                rows.append(m)
        if n >= size or (rows and rows[0]["t"] < now - days * DAY):
            break
        n *= 2
    return [m for m in rows if m["t"] >= now - days * DAY]


def rate_reading(rows: list[dict], now: float) -> dict:
    """Positions written per hour, from the trainer's cumulative `positions_seen`: the last 24 h, and the median of
    the complete RATE_BIN_H-hour bins of the last RATE_WINDOW_D days. The count at a bin edge is interpolated between
    the rows on either side; a bin in which the counter went backwards is left out."""
    pts = [(m["t"], m["positions_seen"]) for m in rows if isinstance(m.get("positions_seen"), (int, float))]
    out: dict = {"binH": RATE_BIN_H, "windowD": RATE_WINDOW_D, "last24": None, "median7d": None, "bins": 0,
                 "drop": None, "low": False, "source": "metrics.jsonl positions_seen"}
    if len(pts) < 2:
        return out

    def at(t: float) -> float | None:
        if t < pts[0][0] or t > pts[-1][0]:
            return None
        lo, hi = 0, len(pts) - 1
        while hi - lo > 1:
            mid = (lo + hi) // 2
            if pts[mid][0] <= t:
                lo = mid
            else:
                hi = mid
        (t0, p0), (t1, p1) = pts[lo], pts[hi]
        return p0 if t1 == t0 else p0 + (p1 - p0) * (t - t0) / (t1 - t0)

    end = pts[-1][0]                       # the newest row, not the wall clock: a stopped trainer is another alarm
    a, b = at(end - DAY), at(end)
    if a is not None and b is not None and b >= a:
        out["last24"] = (b - a) / 24
        out["last24To"] = end
    step = RATE_BIN_H * 3600
    edge = math.floor(end / step) * step
    rates = []
    while edge - step >= end - RATE_WINDOW_D * DAY:
        a, b = at(edge - step), at(edge)
        if a is not None and b is not None and b >= a:
            rates.append((b - a) / RATE_BIN_H)
        edge -= step
    out["bins"] = len(rates)
    if rates:
        out["median7d"] = statistics.median(rates)
    if out["last24"] is not None and out["median7d"]:
        out["drop"] = 1 - out["last24"] / out["median7d"]
        out["low"] = out["drop"] > RATE_DROP and len(rates) >= 12   # a day of bins before the comparison means anything
    return out


def value_readings(rows: list[dict]) -> dict:
    """The newest row that carries the unseen-games readings, and the row nearest 24 h before it."""
    with_held = [m for m in rows if m.get("held_v_mse") is not None or m.get("fresh_v_mse") is not None]
    if not with_held:
        return {}
    cur = with_held[-1]
    prev = min(with_held, key=lambda m: abs(m["t"] - (cur["t"] - DAY)))
    if abs(prev["t"] - (cur["t"] - DAY)) > 3 * 3600 or prev is cur:
        prev = None
    keys = ("step", "t", "loss_value", "loss_policy", "held_v_mse", "held_v_corr", "held_pi_ce", "held_n",
            "fresh_v_mse", "fresh_v_corr", "fresh_pi_ce", "fresh_n", "fresh_sp_n", "fresh_v_bias",
            "fresh_v_bias_t0_4", "fresh_v_bias_t4_8", "fresh_v_bias_t8_12", "fresh_v_bias_t12p")
    pick = lambda m: {k: m.get(k) for k in keys if m.get(k) is not None}   # noqa: E731
    return {"now": pick(cur), "dayBefore": pick(prev) if prev else None}


def thermal_reading(path: Path, now: float) -> dict:
    """The guard's log: the newest line, and the maximum of each sensor over the last 24 h."""
    out: dict = {"path": str(path), "exists": path.is_file(), "limits": THERMAL_LIMITS}
    if not out["exists"]:
        return out
    newest = None
    mx: dict = {}
    n = 0
    for line in tail_lines(path, 400_000):          # a line a minute is about 110 KB a day
        m = _GUARD_LINE.match(line.strip())
        t = _iso(m.group(1)) if m else None
        if t is None:
            continue
        newest = (t, m)
        if t < now - DAY:
            continue
        n += 1
        for key, raw in zip(("ddr5", "cpu", "m2"), m.group(3, 4, 5)):
            c = int(raw) if raw else 0
            if c > 0 and c > mx.get(key, (0, 0))[0]:
                mx[key] = (c, t)
    if newest is None:
        return out
    t, m = newest
    st = _iso(m.group(2))
    out.update(guardT=t, guardAge=now - t, running=now - t < GUARD_STALE_S,
               sensorsAge=now - st if st is not None else None,
               sensorsStale=st is None or now - st > SENSORS_STALE_S,
               now={k: (int(v) if v else None) for k, v in zip(("ddr5", "cpu", "m2"), m.group(3, 4, 5))},
               alert=m.group(6).strip() or None, lines24h=n,
               max24h={k: {"c": c, "t": tt, "limit": THERMAL_LIMITS[k]} for k, (c, tt) in mx.items()})
    return out


def error_reading(rd: Path, now: float) -> dict:
    """Engine errors the workers recorded (errors/w*.jsonl: one line per failed game, with its repro)."""
    total, recent = 0, []
    d = rd / "errors"
    for p in sorted(d.glob("*.jsonl")) if d.exists() else []:
        try:
            mt = p.stat().st_mtime
            lines = p.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        for line in lines:
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if not isinstance(r, dict):
                continue
            total += 1
            t = r.get("t")
            t = (t / 1000 if t > 1e11 else t) if isinstance(t, (int, float)) else mt     # the workers write ms
            if now - t < DAY:
                rep = r.get("repro") if isinstance(r.get("repro"), dict) else {}
                recent.append({"t": t, "file": p.name, "error": str(r.get("error") or r.get("status") or "?")[:200],
                               "seed": rep.get("seed"), "decks": rep.get("decks") or r.get("decks"),
                               "firstPlayer": rep.get("firstPlayer"), "stateFile": r.get("stateFile")})
    recent.sort(key=lambda e: e["t"])
    return {"total": total, "last24h": recent}


def newest_ckpt_age(rd: Path, now: float) -> float | None:
    newest = None
    d = rd / "ckpt"
    for p in d.glob("step_*.pt") if d.exists() else []:
        try:
            newest = max(newest or 0.0, p.stat().st_mtime)
        except OSError:
            pass
    return now - newest if newest else None


# ------------------------------------------------------------------------------------------------ evals

def eval_readings(rd: Path, now: float) -> dict:
    """The newest eval per opponent, the dashboard's rolling average and drift alarm, the panel's windows and the
    decks that moved most between the last 48 h and the 48 h before."""
    from riftzero.dashboard import (drift_summary, panel_summary, read_eval_files, read_evals,   # noqa: PLC0415
                                    read_events, read_starts)
    evals, events, files = read_evals(rd), read_events(rd), read_eval_files(rd)
    drift = drift_summary(evals, events, files)
    out: dict = {"opponents": [], "driftAlarms": list(drift.get("alarms") or []), "panel": None, "movers": [],
                 "newestStep": None, "newestT": None, "events": events, "starts": read_starts(rd), "files": files}
    if evals:
        last_step = max(e["step"] for e in evals)
        out["newestStep"] = last_step
        for e in [e for e in evals if e["step"] == last_step]:
            out["newestT"] = e["time"] / 1000
            d = (drift.get("byOpponent") or {}).get(e["opponent"]) or {}
            pt = (d.get("points") or [{}])[-1]
            ref, since = d.get("ref"), d.get("since")
            out["opponents"].append({
                "opponent": e["opponent"], "step": e["step"], "games": e["games"], "wins": e["wins"],
                "losses": e["losses"], "draws": e["draws"], "score": e["score"], "lo": e.get("scoreLo"),
                "hi": e.get("scoreHi"), "roll": pt.get("roll"), "rollEvals": pt.get("rollN"),
                "alarm": bool(d.get("alarm")), "cusum": d.get("cusum"), "limit": d.get("limit"),
                "alarmStep": d.get("alarmStep"), "seriesFrom": d.get("from"), "common": d.get("common"),
                "ref": ref and {k: ref.get(k) for k in ("marker", "label", "mean", "evals")},
                "since": since and {k: since.get(k) for k in ("evals", "games", "mean", "diff", "z")}})
    panel = panel_summary(files, now)
    if panel:
        by = panel["byOpponent"]
        slim = lambda t: {k: t.get(k) for k in ("games", "wins", "losses", "draws", "rate", "lo", "hi", "se")}   # noqa: E731
        out["panel"] = {"net": panel.get("net"), "evals": panel["evals"], "fromStep": panel["fromStep"],
                        "lastStep": panel["lastStep"], "windowsH": panel["windowsH"],
                        "byOpponent": {o: {**{k: slim(v[k]) for k in ("last48", "prev48", "week", "all", "first", "second")},
                                           "pairings": v.get("pairings")} for o, v in by.items()}}
        opp = "panel" if "panel" in by else next(iter(by))
        for deck, w in by[opp]["byDeck"].items():
            a, b = w["last48"], w["prev48"]
            if not a["games"] or not b["games"]:
                continue
            # the binomial standard error of each window: a deck plays about ten panel games a day, too few deals
            # for the deal-clustered estimate
            se = math.sqrt(a["rate"] * (1 - a["rate"]) / a["games"] + b["rate"] * (1 - b["rate"]) / b["games"])
            diff = a["rate"] - b["rate"]
            out["movers"].append({"deck": deck, "opponent": opp, "last48": slim(a), "prev48": slim(b), "diff": diff,
                                  "se": se, "z": diff / se if se > 0 else 0.0, "week": slim(w["week"])})
        out["movers"].sort(key=lambda m: m["diff"])
    return out


def code_reading(rd: Path, repo: Path, ev: dict) -> dict:
    """The newest start line of events.jsonl against the `code` block of every eval file written since that start.
    For each other commit an eval ran: the files that differ from the start commit, and whether any of them is code
    (anything outside docs/, reports/, research_notes/ and *.md)."""
    starts = ev.get("starts") or []
    start = starts[-1] if starts else None
    out: dict = {"start": start and {"t": start.get("t"), "step": start.get("step"), "label": start.get("label"),
                                     "code": start.get("code")}, "others": [], "alarm": False, "notes": []}
    a = (start or {}).get("code") or {}
    if not a.get("commit"):
        return out
    seen: dict = {}
    for f in ev.get("files") or []:
        b = f.get("code") or {}
        if not b.get("commit") or (start.get("t") and f.get("t") and f["t"] < start["t"]):
            continue
        key = (b["commit"], bool(b.get("dirty")), b.get("diff"))
        if key == (a["commit"], bool(a.get("dirty")), a.get("diff")):
            continue
        seen.setdefault(key, {"commit": b["commit"], "dirty": bool(b.get("dirty")), "changed": b.get("changed"),
                              "steps": []})["steps"].append(f["step"])
    for (commit, dirty, diff), o in seen.items():
        names = None
        if commit != a["commit"]:
            txt = git(repo, "diff", "--name-only", a["commit"], commit)
            names = [x for x in txt.splitlines() if x.strip()] if txt is not None else None
        o["files"] = names
        code_files = None if names is None and commit != a["commit"] else [x for x in names or [] if not NOT_CODE.search(x)]
        dirty_differs = dirty != bool(a.get("dirty")) or diff != a.get("diff")
        o["codeFiles"] = code_files
        o["isCode"] = code_files is None or bool(code_files) or dirty_differs
        out["others"].append(o)
        out["alarm"] = out["alarm"] or o["isCode"]
    return out


# ------------------------------------------------------------------------------------------------ the box

def _proc_sample() -> dict:
    """pid -> (comm, ppid, cpu ticks, nice, uid) for every process."""
    out = {}
    for d in os.listdir("/proc"):
        if not d.isdigit():
            continue
        try:
            with open(f"/proc/{d}/stat", "rb") as f:
                s = f.read().decode("utf-8", "replace")
            uid = os.stat(f"/proc/{d}").st_uid
        except OSError:
            continue
        r = s.rfind(")")
        rest = s[r + 2:].split()
        try:
            out[int(d)] = (s[s.find("(") + 1:r], int(rest[1]), int(rest[11]) + int(rest[12]), int(rest[16]), uid)
        except (IndexError, ValueError):
            continue
    return out


def worktrees(repo: Path) -> list[tuple[str, str]]:
    """(path, name) of every worktree of the repository, longest path first; the name is the branch, or the folder."""
    txt = git(repo, "worktree", "list", "--porcelain") or ""
    out, path = [], None
    for line in txt.splitlines() + [""]:
        if line.startswith("worktree "):
            path, name = line[9:], None
        elif line.startswith("branch ") and path:
            name = line[7:].removeprefix("refs/heads/")
        elif not line.strip() and path:
            out.append((path, name or Path(path).name))
            path = None
    return sorted(out, key=lambda x: -len(x[0]))


def side_jobs(rd: Path, repo: Path, caps_file: Path, interval: float = 1.0) -> dict:
    """Busy processes that are not the run: two samples of /proc `interval` seconds apart. A process of this user
    whose working directory is in a worktree of the repository (or whose command line names tsx or riftzero) belongs
    to the side job named after that worktree's branch. The run's own processes are the launcher in run.pid and its
    descendants, and anything started with `--run <this run directory>`. Other users' busy processes are counted
    once, without detail."""
    me, uid = os.getpid(), os.getuid()
    tick = os.sysconf("SC_CLK_TCK")
    s0 = _proc_sample()
    t0 = time.monotonic()
    time.sleep(interval)
    s1 = _proc_sample()
    dt = time.monotonic() - t0
    launcher = (_json(rd / "run.pid") or {}).get("pid")
    kids: dict = {}
    for pid, (_, ppid, *_r) in s1.items():
        kids.setdefault(ppid, []).append(pid)
    run_pids, stack = set(), [launcher] if launcher in s1 else []
    while stack:
        p = stack.pop()
        if p not in run_pids:
            run_pids.add(p)
            stack.extend(kids.get(p, []))
    trees = worktrees(repo)
    main_tree = str(repo)
    caps = _json(caps_file) or {}
    default_cap = int(caps.get("default", DEFAULT_CAP)) if isinstance(caps, dict) else DEFAULT_CAP
    jobs: dict = {}
    other = {"busy": 0, "cores": 0.0}
    run = {"procs": len(run_pids), "cores": 0.0}
    rd_s = str(rd)
    for pid, (comm, _ppid, ticks, nice, puid) in s1.items():
        if pid == me or pid not in s0:
            continue
        cores = (ticks - s0[pid][2]) / tick / dt
        if pid in run_pids:
            run["cores"] += cores
            continue
        if puid != uid:
            if cores >= BUSY_CORE:
                other["busy"] += 1
                other["cores"] += cores
            continue
        if cores < BUSY_CORE:
            continue
        try:
            cmd = Path(f"/proc/{pid}/cmdline").read_bytes().replace(b"\0", b" ").decode("utf-8", "replace").strip()
            cwd = os.readlink(f"/proc/{pid}/cwd")
        except OSError:
            continue
        if f"--run {rd_s}" in cmd or "riftzero.dashboard" in cmd:
            run["cores"] += cores
            continue
        if ".vscode-server" in cmd or comm in ("claude", "tmux: server", "sshd", "ps"):
            continue
        tree = next(((p, n) for p, n in trees if cwd == p or cwd.startswith(p + os.sep)), None)
        if tree is None and not re.search(r"\btsx\b|riftzero|riftforge", cmd):
            continue
        if tree is not None and tree[0] == main_tree and not re.search(r"\btsx\b|riftzero", cmd):
            continue                      # an editor or a shell in the main checkout
        key = tree[1] if tree else cwd.replace(str(Path.home()), "~")
        if len(key) > 60:                 # a scratch folder: its last three parts name it well enough
            key = ".../" + "/".join(Path(key).parts[-3:])
        j = jobs.setdefault(key, {"job": key, "cwd": tree[0] if tree else cwd, "busy": 0, "cores": 0.0, "minNice": 19,
                                  "example": cmd[:160]})
        j["busy"] += 1
        j["cores"] += cores
        j["minNice"] = min(j["minNice"], nice)
    rows = []
    for key, j in sorted(jobs.items(), key=lambda kv: -kv[1]["cores"]):
        cap = None
        if isinstance(caps, dict):
            cap = caps.get(key, caps.get(Path(j["cwd"]).name))
        j["cap"] = int(cap) if isinstance(cap, (int, float)) else default_cap
        j["capFrom"] = "caps file" if isinstance(cap, (int, float)) else "default: no entry in the caps file"
        j["over"] = j["busy"] > j["cap"] or j["cores"] > j["cap"] + 1
        j["notNice"] = j["minNice"] < 19 and j["cores"] >= 1.0
        j["cores"] = round(j["cores"], 1)
        rows.append(j)
    return {"jobs": rows, "run": {"procs": run["procs"], "cores": round(run["cores"], 1)},
            "otherUsers": {"busy": other["busy"], "cores": round(other["cores"], 1)},
            "capsFile": str(caps_file), "defaultCap": default_cap, "cpus": os.cpu_count()}


def transcripts_reading(tdir: Path, state: dict, repo: Path, now: float) -> dict:
    """Megabytes of agent transcript (*.jsonl under the project's ~/.claude/projects folder) written since the digest
    state of about a day ago. `state["transcripts"]` is a list of {t, sizes}: this function reads it, the caller
    appends the new snapshot. Without a snapshot between 18 and 36 hours old it reports the whole size of the files
    changed in the last 24 h, which overcounts, and says so."""
    sizes: dict = {}
    mtimes: dict = {}
    if tdir.is_dir():
        for p in tdir.rglob("*.jsonl"):
            try:
                st = p.stat()
            except OSError:
                continue
            rel = str(p.relative_to(tdir))
            sizes[rel], mtimes[rel] = st.st_size, st.st_mtime
    snaps = [s for s in state.get("transcripts") or [] if 18 * 3600 <= now - s.get("t", 0) <= 36 * 3600]
    base = min(snaps, key=lambda s: abs(now - s["t"] - DAY)) if snaps else None
    grew: dict = {}
    if base is not None:
        for rel, n in sizes.items():
            d = n - int((base.get("sizes") or {}).get(rel, 0))
            if d > 0:
                grew[rel] = d
    else:
        grew = {rel: n for rel, n in sizes.items() if now - mtimes[rel] < DAY}
    names = {Path(p).name: n for p, n in worktrees(repo)}

    def label(rel: str) -> str:
        p = Path(rel)
        if p.parent.name == "subagents":
            meta = _json(tdir / p.with_suffix(".meta.json")) or {}
            desc = str(meta.get("description") or "").strip()
            branch = names.get(p.stem)
            return f"{p.stem[:14]}" + (f" [{branch}]" if branch and branch != p.stem else "") + (f": {desc}" if desc else "")
        return f"session {p.stem[:8]}"

    top = sorted(grew.items(), key=lambda kv: -kv[1])
    return {"dir": str(tdir), "exists": tdir.is_dir(), "files": len(sizes), "totalMB": sum(sizes.values()) / 1e6,
            "sinceT": base["t"] if base else None, "exact": base is not None, "writtenMB": sum(grew.values()) / 1e6,
            "byJob": [{"job": label(rel), "mb": n / 1e6} for rel, n in top[:12]], "sizes": sizes}


def nightly_reading(ndir: Path, now: float) -> dict:
    """scripts/nightly-hunt.sh leaves latest.json in its folder: {finished, fuzz, hunter, new: [...], skipped}."""
    r = _json(ndir / "latest.json")
    if not isinstance(r, dict):
        return {"dir": str(ndir), "exists": False}
    t = r.get("finished") or 0
    return {"dir": str(ndir), "exists": True, "finished": t, "age": now - t, "fresh": now - t < NIGHTLY_FRESH_S,
            "missing": now - t > NIGHTLY_MISSING_S, "skipped": r.get("skipped"), "fuzz": r.get("fuzz"),
            "hunter": r.get("hunter"), "new": r.get("new") or [], "folder": r.get("folder")}


def changes_reading(rd: Path, repo: Path, ev: dict, now: float, history: list[dict]) -> dict:
    marks = [e for e in ev.get("events") or [] if e.get("t") and now - e["t"] < DAY]
    starts = [s for s in ev.get("starts") or [] if s.get("t") and now - s["t"] < DAY]
    log = git(repo, "log", "main", "--since=24.hours", "--format=%h %cd %s", "--date=format:%m-%d %H:%M")
    prev = history[-1] if history else None
    return {"markers": [{"t": e["t"], "step": e["step"], "kind": e["kind"], "label": e["label"]} for e in marks],
            "starts": [{"t": s["t"], "step": s["step"], "label": s["label"]} for s in starts],
            "commitsOnMain": [x for x in (log or "").splitlines() if x.strip()][:20] if log is not None else None,
            "previousDigest": prev and {"t": prev.get("t"), "step": prev.get("step"), "alarms": prev.get("alarms")}}


# ------------------------------------------------------------------------------------------------ the digest

def build(rd: Path, repo: Path, now: float, thermal_log: Path, caps_file: Path, transcripts: Path, nightly_dir: Path,
          state: dict, history: list[dict], procs: bool = True, transcript_alarm_mb: float = 40.0) -> dict:
    alarms: list[dict] = []

    def alarm(code: str, text: str, **detail):
        alarms.append({"code": code, "text": text, **({"detail": detail} if detail else {})})

    def section(name: str, fn, default):
        try:
            return fn()
        except Exception as e:   # noqa: BLE001  a broken section must not hide the others
            alarm("digest", f"the digest's {name} section failed: {type(e).__name__}: {e}")
            return default

    d: dict = {"generated": now, "generatedUtc": utc(now), "run": rd.name, "runDir": str(rd)}

    # --- status
    st = _json(rd / "status.json")
    status_age = now - st["updated"] if isinstance(st, dict) and isinstance(st.get("updated"), (int, float)) else None
    d["status"] = {"state": (st or {}).get("state"), "reason": (st or {}).get("reason"), "age": status_age,
                   "step": (st or {}).get("latestStep"), "started": (st or {}).get("started"),
                   "uptimeSec": (st or {}).get("uptimeSec"), "workers": (st or {}).get("workers"),
                   "workersAlive": (st or {}).get("workersAlive"), "workerRestarts": (st or {}).get("workerRestarts"),
                   "gamesPerHourNow": 3600 * st["gamesPerSec"] if st and isinstance(st.get("gamesPerSec"), (int, float)) else None,
                   "selfplay": (st or {}).get("selfplay"), "evalRunning": (st or {}).get("evalRunning"),
                   "lastEvalStep": (st or {}).get("lastEvalStep")}
    running = bool(st) and st.get("state") == "running"
    if st is None:
        alarm("status_stale", f"no readable status.json in {rd}")
    elif status_age is None or status_age > STATUS_STALE_S:
        alarm("status_stale", f"status.json is {hours(status_age)} old (the launcher rewrites it every few seconds): "
                              f"the launcher is not running or is stuck", ageSec=status_age)
    elif not running:
        alarm("not_running", f"the run is '{st.get('state')}'" + (f": {st.get('reason')}" if st.get("reason") else ""))
    if st and st.get("workers") and (st.get("workersAlive") or 0) < st["workers"]:
        alarm("workers_down", f"{st.get('workersAlive')} of {st['workers']} workers alive")
    sp = (st or {}).get("selfplay") or {}
    up = (st or {}).get("uptimeSec")
    d["status"]["gamesPerHourSinceStart"] = 3600 * sp["games"] / up if sp.get("games") and up else None
    ck_age = newest_ckpt_age(rd, now)
    d["status"]["ckptAge"] = ck_age
    if running and status_age is not None and status_age <= STATUS_STALE_S and ck_age is not None and ck_age > CKPT_STALE_S:
        alarm("ckpt_stale", f"no new checkpoint for {hours(ck_age)} while the run is 'running': the trainer may be stuck")

    # --- rate and value readings (one tail read of metrics.jsonl)
    rows = section("metrics", lambda: metric_rows(rd, now), [])
    rate = section("rate", lambda: rate_reading(rows, now), {})
    d["rate"] = rate
    if rate.get("low"):
        alarm("rate_low", f"self-play rate {rate['last24']:,.0f} positions/h over the last 24 h is {pct(rate['drop'])} under "
                          f"the 7-day median {rate['median7d']:,.0f} ({rate['bins']} {RATE_BIN_H}-hour bins; trainer's "
                          f"positions_seen)", **{k: rate[k] for k in ("last24", "median7d", "bins", "drop")})
    d["value"] = section("value", lambda: value_readings(rows), {})
    if rows:
        d["status"]["metricsStep"] = rows[-1].get("step")
        d["status"]["metricsAge"] = now - rows[-1]["t"]

    # --- engine errors
    err = section("errors", lambda: error_reading(rd, now), {"total": 0, "last24h": []})
    d["errors"] = err
    for e in err["last24h"]:
        alarm("engine_error", f"engine error at {utc(e['t'], '%m-%d %H:%M')} ({e['file']}): {e['error']}; repro seed "
                              f"{e['seed']}, decks {e['decks']}, firstPlayer {e['firstPlayer']}", **e)

    # --- evals
    ev = section("evals", lambda: eval_readings(rd, now), {})
    d["evals"] = {k: v for k, v in ev.items() if k not in ("events", "starts", "files")}
    for o in ev.get("opponents") or []:
        if o["alarm"]:
            ref, since = o.get("ref") or {}, o.get("since") or {}
            alarm("drift", f"drift alarm on '{o['opponent']}': since the change at step {ref.get('marker')} the evals "
                           f"average {pct(since.get('mean'))} over {since.get('evals')} evals ({since.get('games')} games) "
                           f"against {pct(ref.get('mean'))} over the {ref.get('evals')} evals before it "
                           f"(CUSUM {o['cusum']:.1f}, limit {o['limit']}; first crossed at step {o.get('alarmStep')})",
                  opponent=o["opponent"], cusum=o["cusum"], ref=ref, since=since)
    code = section("code", lambda: code_reading(rd, repo, ev), {"others": [], "alarm": False})
    d["code"] = code
    for o in code.get("others") or []:
        if o["isCode"]:
            what = ("uncommitted changes" if o["commit"] == ((code.get("start") or {}).get("code") or {}).get("commit") else
                    "the difference could not be read from git" if o["files"] is None else
                    f"{len(o['codeFiles'])} code or config file(s) differ: {', '.join(o['codeFiles'][:6])}"
                    + (" ..." if len(o["codeFiles"]) > 6 else ""))
            alarm("eval_code", f"eval(s) at step {', '.join(str(s) for s in o['steps'][-4:])} ran commit {o['commit'][:7]}"
                               f"{' + uncommitted changes' if o['dirty'] else ''}, the run's start line says "
                               f"{(code['start'] or {}).get('label', '?')}: {what}", **{k: o[k] for k in ("commit", "steps", "codeFiles")})

    # --- thermal, disk
    th = section("thermal", lambda: thermal_reading(thermal_log, now), {"exists": False})
    d["thermal"] = th
    if not th.get("exists") or "guardT" not in th:
        alarm("guard_missing", f"no thermal guard line found in {thermal_log}")
    else:
        if not th["running"]:
            alarm("guard_missing", f"the thermal guard's newest line is {hours(th['guardAge'])} old (it writes every "
                                   f"minute): start it in tmux window 'guard' (bash ~/thermal-guard.sh)")
        elif th["sensorsStale"]:
            alarm("guard_missing", f"the thermal guard runs, but its sensor block is {hours(th['sensorsAge'])} old "
                                   f"(/var/log/hwtemps.log is not being written)")
        if th.get("alert"):
            alarm("thermal", f"the thermal guard's newest line says: {th['alert']}")
        for k, v in (th.get("max24h") or {}).items():
            if v["c"] >= v["limit"] - THERMAL_WARN_MARGIN:
                alarm("thermal", f"{k} reached {v['c']} °C at {utc(v['t'], '%m-%d %H:%M')} (limit {v['limit']}; the guard "
                                 f"stops the run there)", sensor=k, **v)
    try:
        du = shutil.disk_usage(rd if rd.exists() else Path.home())
        d["disk"] = {"freeGB": du.free / 1e9, "totalGB": du.total / 1e9, "minGB": DISK_MIN_GB}
        if du.free / 2 ** 30 < DISK_MIN_GB:
            alarm("disk_low", f"{du.free / 2 ** 30:.0f} GB free on the run's filesystem (under {DISK_MIN_GB}): the shard "
                              f"archive stops linking new shards at this level")
    except OSError as e:
        alarm("digest", f"disk usage could not be read: {e}")

    # --- side jobs
    if procs:
        sj = section("side jobs", lambda: side_jobs(rd, repo, caps_file), {"jobs": []})
        d["sideJobs"] = sj
        for j in sj.get("jobs") or []:
            if j["over"]:
                alarm("side_job", f"side job '{j['job']}': {j['busy']} busy processes using {j['cores']} cores, cap "
                                  f"{j['cap']} ({j['capFrom']}); e.g. {j['example'][:90]}", **{k: j[k] for k in ("job", "busy", "cores", "cap")})
            if j["notNice"]:
                alarm("side_job", f"side job '{j['job']}' is using {j['cores']} cores at nice {j['minNice']}, not 19: it "
                                  f"competes with the run's workers", job=j["job"], nice=j["minNice"])
    else:
        d["sideJobs"] = None

    # --- nightly fuzz and rollback hunt
    ng = section("nightly", lambda: nightly_reading(nightly_dir, now), {"exists": False})
    d["nightly"] = ng
    if ng.get("exists"):
        if ng["missing"]:
            alarm("nightly_missing", f"the nightly fuzz / rollback hunt last reported {hours(ng['age'])} ago "
                                     f"({utc(ng['finished'])} UTC)")
        elif ng["fresh"]:
            for name in ("fuzz", "hunter"):
                part = ng.get(name) or {}
                if part.get("status") == "failed":
                    alarm("nightly", f"the nightly {'fuzz' if name == 'fuzz' else 'rollback hunt'} failed: {part.get('reason')}")
            new = ng["new"]
            for s in new[:5]:
                alarm("nightly", f"new {s.get('tool')} failure signature {s.get('hash')} ({s.get('kind')}): "
                                 f"{str(s.get('sig'))[:140]}; "
                                 + (f"repro seed {s.get('seed')}" if s.get("seed") is not None or not s.get("seedRange") else
                                    f"no state file, repro: seeds {s['seedRange'][0]} to {s['seedRange'][1]}")
                                 + (f", file {s.get('file')}" if s.get("file") else ""), **s)
            if len(new) > 5:
                alarm("nightly", f"{len(new) - 5} more new failure signatures in {ng['dir']}/latest.json")

    # --- agent transcripts
    tr = section("transcripts", lambda: transcripts_reading(transcripts, state, repo, now), {"exists": False})
    d["transcripts"] = {k: v for k, v in tr.items() if k != "sizes"}
    d["_sizes"] = tr.get("sizes") or {}
    if tr.get("exists") and tr.get("exact") and tr["writtenMB"] > transcript_alarm_mb:
        alarm("transcripts", f"{tr['writtenMB']:.1f} MB of agent transcript written since {utc(tr['sinceT'])} UTC "
                             f"(alarm level {transcript_alarm_mb:.0f} MB)", mb=tr["writtenMB"])

    d["changes"] = section("changes", lambda: changes_reading(rd, repo, ev, now, history), {})
    d["alarms"] = alarms
    return d


# ------------------------------------------------------------------------------------------------ the page

def num(x, fmt: str = ",.0f") -> str:
    return format(x, fmt) if isinstance(x, (int, float)) else "?"


def _wld(t: dict) -> str:
    return f"{t['wins']}-{t['losses']}-{t['draws']}"


def _win(t: dict | None) -> str:
    if not t or not t.get("games"):
        return "no games"
    return f"{pct(t['rate'])} ({_wld(t)}, n={t['games']})"


def markdown(d: dict) -> str:
    L: list[str] = []
    a = d["alarms"]
    st = d["status"]
    L += [f"# Riftforge digest: {d['run']}, {d['generatedUtc']} UTC", ""]
    L += [f"## Alarms ({len(a)})", ""]
    L += [f"- **{x['code']}**: {x['text']}" for x in a] or ["None."]
    L += ["", "## Run", ""]
    sp = st.get("selfplay") or {}
    start = (d.get("code") or {}).get("start") or {}
    L.append(f"- State **{st.get('state') or 'unknown'}**, step **{st.get('step'):,}**" if isinstance(st.get("step"), int)
             else f"- State **{st.get('state') or 'unknown'}**")
    if st.get("started"):
        L[-1] += f", up {hours(st.get('uptimeSec'))} since the start at {utc(st['started'])} UTC ({start.get('label') or 'no start line'})"
    L[-1] += f". status.json is {hours(st.get('age'))} old; the newest checkpoint is {hours(st.get('ckptAge'))} old."
    r = d.get("rate") or {}
    if r.get("last24") is not None:
        L.append(f"- Self-play rate: **{r['last24']:,.0f} positions/h** over the 24 h to {utc(r.get('last24To'), '%m-%d %H:%M')}"
                 + (f", {abs(100 * r['drop']):.1f}% {'under' if r['drop'] > 0 else 'over'} the median of the last "
                    f"{r['windowD']} days, {r['median7d']:,.0f} ({r['bins']} {r['binH']}-hour bins; the alarm is at "
                    f"{100 * RATE_DROP:.0f}% under)" if r.get("median7d") else "; no 7-day median yet")
                 + ". Source: the trainer's `positions_seen` in metrics.jsonl.")
    if sp.get("games"):
        L.append(f"- Games since this start: {sp['games']:,} ({num(st.get('gamesPerHourSinceStart'))}/h over {hours(st.get('uptimeSec'))}); "
                 f"the launcher's current rate is {num(st.get('gamesPerHourNow'))}/h. {sp.get('timeouts', 0)} timeouts, "
                 f"{sp.get('rollbacks', 0)} undone plays (rollbacks), {sp.get('errors', 0)} engine errors since this start.")
    L.append(f"- Workers {st.get('workersAlive')}/{st.get('workers')} alive, {st.get('workerRestarts')} restarts."
             f" Eval {'running' if st.get('evalRunning') else 'not running'}; last finished eval at step {st.get('lastEvalStep')}.")
    e = d.get("errors") or {}
    L.append(f"- Engine errors: **{len(e.get('last24h') or [])} in the last 24 h**, {e.get('total', 0)} recorded in the run's errors folder in all.")

    ev = d.get("evals") or {}
    L += ["", "## Evals", ""]
    if ev.get("opponents"):
        L.append(f"Newest eval: step {ev['newestStep']:,}, finished {utc(ev.get('newestT'))} UTC. Scores are the net's; "
                 f"ranges are 95% (Wilson).")
        L += ["", "| Opponent | Newest eval | Average of the last evals | Against the evals before the last change | Drift alarm |",
              "|---|---|---|---|---|"]
        for o in ev["opponents"]:
            ref, since = o.get("ref"), o.get("since")
            cmp_ = "no reference yet"
            if ref and since:
                cmp_ = (f"{pct(since['mean'])} over {since['evals']} evals ({since['games']} games) since step {ref['marker']:,}; "
                        f"{pct(ref['mean'])} over the {ref['evals']} before; {'%+.1f' % (100 * since['diff'])} points, z {since['z']:+.1f}")
            elif ref:
                cmp_ = f"{pct(ref['mean'])} over the {ref['evals']} evals before step {ref['marker']:,}; none since"
            L.append(f"| {o['opponent']} | {pct(o['score'])} ({o['wins']}-{o['losses']}-{o['draws']}, n={o['games']}; "
                     f"{pct(o['lo'], 0)} to {pct(o['hi'], 0)}) | {pct(o['roll'])} over {o['rollEvals']} evals | {cmp_} | "
                     f"{'**ON** (CUSUM %.1f > %s)' % (o['cusum'], o['limit']) if o['alarm'] else 'off' + (' (CUSUM %.1f of %s)' % (o['cusum'], o['limit']) if o.get('cusum') is not None else '')} |")
    else:
        L.append("No evals yet.")
    p = ev.get("panel")
    if p:
        net = p.get("net") or {}
        L += ["", f"### Deck panel (eval games only; the net against the frozen step {net.get('step')} net; "
                  f"{p['evals']} evals from step {p['fromStep']:,} to {p['lastStep']:,})", ""]
        L += ["| Opponent | Last 48 h | 48 h before | Last 7 days | Whole series | Going first | Going second |", "|---|---|---|---|---|---|---|"]
        for o, v in p["byOpponent"].items():
            L.append(f"| {o} | " + " | ".join(_win(v[k]) for k in ("last48", "prev48", "week", "all", "first", "second")) + " |")
        mv = ev.get("movers") or []
        if mv:
            L += ["", "Decks that moved most, last 48 h against the 48 h before (the net playing that deck; z is the "
                      "difference over its binomial standard error, and under 2 is within noise):", "",
                  "| Deck | Last 48 h | 48 h before | Change | z |", "|---|---|---|---|---|"]
            picks = mv[:3] + [m for m in mv[-3:] if m not in mv[:3]]
            for m in picks:
                L.append(f"| {m['deck']} | {_win(m['last48'])} | {_win(m['prev48'])} | {'%+.0f' % (100 * m['diff'])} points | {m['z']:+.1f} |")
            big = [m for m in mv if abs(m["z"]) >= 2]
            L += ["", f"{len(big)} of {len(mv)} decks moved by more than 2 standard errors"
                      + (": " + ", ".join(f"{m['deck']} ({m['z']:+.1f})" for m in big) if big else "")
                      + f". With {len(mv)} decks, about one such move is expected by chance."]
        else:
            L += ["", "No deck has panel games in both 48-hour windows yet, so there are no movers to show."]

    v = d.get("value") or {}
    L += ["", "## Value and policy readings", ""]
    if v.get("now"):
        n, b = v["now"], v.get("dayBefore") or {}

        def cell(k: str, f: str = "{:.3f}") -> str:
            if n.get(k) is None:
                return "not logged"
            s = f.format(n[k])
            return s + (f" ({f.format(b[k])} a day earlier)" if b.get(k) is not None else "")
        L.append(f"Step {n.get('step'):,}" + (f"; 'a day earlier' is step {b.get('step'):,}." if b else "."))
        L += ["", "| Positions scored | Value error (MSE) | Value correlation | Policy cross-entropy |", "|---|---|---|---|",
              f"| Unseen games, frozen held-out set (n={n.get('held_n', '?'):,}) | {cell('held_v_mse')} | {cell('held_v_corr')} | {cell('held_pi_ce')} |"
              if isinstance(n.get("held_n"), int) else "| Unseen games, frozen held-out set | not logged | not logged | not logged |",
              f"| Unseen games, new self-play positions scored before training on them (n={n.get('fresh_n', '?'):,}) | {cell('fresh_v_mse')} | {cell('fresh_v_corr')} | {cell('fresh_pi_ce')} |"
              if isinstance(n.get("fresh_n"), int) else "| Unseen games, new positions | not logged | not logged | not logged |",
              f"| Training batches (positions it has trained on; not comparable with the rows above) | {cell('loss_value')} | | {cell('loss_policy')} |"]
        if n.get("fresh_v_bias") is not None:
            bands = ", ".join(f"{lab} {n[k]:+.3f}" for lab, k in (("turns 0-3", "fresh_v_bias_t0_4"), ("4-7", "fresh_v_bias_t4_8"),
                                                                  ("8-11", "fresh_v_bias_t8_12"), ("12+", "fresh_v_bias_t12p")) if n.get(k) is not None)
            L += ["", f"Value tilt (`fresh_v_bias`, the value's mean signed error on new self-play positions, n={n.get('fresh_sp_n', '?')}): "
                      f"{n['fresh_v_bias']:+.3f}" + (f" ({b['fresh_v_bias']:+.3f} a day earlier)" if b.get("fresh_v_bias") is not None else "")
                      + (f"; by stage: {bands}." if bands else ".")]
    else:
        L.append("No readings in the last 8 days of metrics.jsonl.")

    L += ["", "## The box", ""]
    th = d.get("thermal") or {}
    if th.get("max24h") is not None:
        mx, nw = th["max24h"], th.get("now") or {}
        L.append("- Thermal, maximum of the last 24 h (" + f"{th.get('lines24h')} guard lines): "
                 + ", ".join(f"{k.upper()} {mx[k]['c']} °C at {utc(mx[k]['t'], '%H:%M')} (now {nw.get(k)}, limit {mx[k]['limit']})" for k in ("ddr5", "cpu", "m2") if k in mx)
                 + f". Guard {'running' if th.get('running') else '**NOT running**'}, newest line {hours(th.get('guardAge'))} old.")
    else:
        L.append(f"- Thermal: no guard log at {th.get('path')}.")
    dk = d.get("disk") or {}
    if dk:
        L.append(f"- Disk: {dk['freeGB']:,.0f} GB free of {dk['totalGB']:,.0f} (alarm under {dk['minGB']} GiB).")
    sj = d.get("sideJobs")
    if sj is None:
        L.append("- Side jobs: not sampled (--no-procs).")
    else:
        L.append(f"- The run: {sj['run']['procs']} processes using {sj['run']['cores']} cores of {sj['cpus']} threads. "
                 f"Other users' busy processes: {sj['otherUsers']['busy']} using {sj['otherUsers']['cores']} cores.")
        if sj["jobs"]:
            L += ["- Side jobs busy now (one second of /proc):", "", "  | Job (branch or folder) | Busy processes | Cores | Cap | Lowest nice |", "  |---|---|---|---|---|"]
            L += [f"  | {j['job']} | {j['busy']} | {j['cores']} | {j['cap']} ({j['capFrom']}) | {j['minNice']} |" for j in sj["jobs"]]
            L.append("")
        else:
            L.append("- Side jobs busy now: none.")
    ng = d.get("nightly") or {}
    if not ng.get("exists"):
        L.append(f"- Nightly fuzz and rollback hunt: no report in {ng.get('dir')} (the job has never run).")
    else:
        fz, hu = ng.get("fuzz") or {}, ng.get("hunter") or {}
        L.append(f"- Nightly fuzz and rollback hunt, finished {utc(ng['finished'])} UTC ({hours(ng['age'])} ago): "
                 + (f"skipped: {ng['skipped']}" if ng.get("skipped") else
                    f"fuzz {fz.get('status', '?')} ({fz.get('games', '?')} games from seed {fz.get('seed', '?')}, {fz.get('signatures', '?')} signatures); "
                    f"hunt {hu.get('status', '?')}" + (f" ({hu.get('games', '?')} games from seed {hu.get('seed', '?')}, {hu.get('signatures', '?')} signatures)" if hu.get("games") is not None else f" ({hu.get('reason', '')})")
                    + (f"; first hunt: {hu['baseline']} signatures recorded as the baseline, none reported" if hu.get("baseline") is not None else "")
                    + f"; **{len(ng.get('new') or [])} new signatures**."))
    tr = d.get("transcripts") or {}
    L += ["", "## Agent transcripts (the usage meter)", ""]
    if tr.get("exists"):
        L.append((f"{tr['writtenMB']:.1f} MB written since the digest of {utc(tr['sinceT'])} UTC" if tr.get("exact") else
                  f"{tr['writtenMB']:.1f} MB is the whole size of the files changed in the last 24 h (an overcount: there is no "
                  f"digest state from about a day ago to subtract)") + f"; {tr['totalMB']:.0f} MB in {tr['files']} files in all.")
        if tr.get("byJob"):
            L += ["", "| Transcript | MB |", "|---|---|"] + [f"| {j['job'][:110]} | {j['mb']:.1f} |" for j in tr["byJob"] if j["mb"] >= 0.05]
    else:
        L.append(f"No transcript folder at {tr.get('dir')}.")

    ch = d.get("changes") or {}
    L += ["", "## What changed in the last 24 h", ""]
    any_ = False
    for s in ch.get("starts") or []:
        L.append(f"- {utc(s['t'], '%m-%d %H:%M')} step {s['step']:,}: the run was started ({s['label']})")
        any_ = True
    for m in ch.get("markers") or []:
        L.append(f"- {utc(m['t'], '%m-%d %H:%M')} step {m['step']}: [{m['kind']}] {m['label']}")
        any_ = True
    for o in (d.get("code") or {}).get("others") or []:
        if not o["isCode"]:
            L.append(f"- Evals at step {', '.join(str(s) for s in o['steps'][-3:])} ran commit {o['commit'][:7]}, not the "
                     f"start line's; the two differ only in {', '.join(o['files'] or [])} (not code), so this is not an alarm.")
            any_ = True
    cm = ch.get("commitsOnMain")
    if cm:
        L.append(f"- {len(cm)} commit(s) on main:")
        L += [f"  - {x}" for x in cm]
        any_ = True
    if not any_:
        L.append("- No start, no change marker in events.jsonl, no commit on main.")
    pv = ch.get("previousDigest")
    if pv:
        was = set(pv.get("alarms") or [])
        nowc = {x["code"] for x in a}
        L.append(f"- Since the digest of {utc(pv['t'])} UTC (step {pv.get('step')}): alarms new {sorted(nowc - was) or 'none'}, "
                 f"cleared {sorted(was - nowc) or 'none'}.")
    L.append("")
    return "\n".join(L)


def default_transcripts(repo: Path) -> Path:
    """~/.claude/projects/<the main checkout's path with / as ->: where Claude Code keeps this project's transcripts."""
    trees = git(repo, "worktree", "list", "--porcelain") or ""
    first = next((line[9:] for line in trees.splitlines() if line.startswith("worktree ")), str(repo))
    return Path.home() / ".claude" / "projects" / first.replace("/", "-")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--run", required=True, help="run directory (read only)")
    ap.add_argument("--out-dir", default=None, help="write the page, the JSON, history.jsonl and state.json here")
    ap.add_argument("--repo", default=str(ROOT), help="a checkout of the repository, for git (default: this script's)")
    ap.add_argument("--thermal-log", default=str(Path.home() / "thermal-guard.log"))
    ap.add_argument("--caps", default=str(Path.home() / "riftforge-evidence" / "side-jobs" / "caps.json"),
                    help='process caps of side jobs: {"<branch or worktree folder>": N, "default": 6}')
    ap.add_argument("--transcripts", default=None, help="folder of agent transcripts (default: this project's)")
    ap.add_argument("--transcript-alarm-mb", type=float, default=40.0)
    ap.add_argument("--nightly-dir", default=str(Path.home() / "riftforge-evidence" / "nightly"))
    ap.add_argument("--no-procs", action="store_true", help="skip the one-second /proc sample (side jobs)")
    ap.add_argument("--now", type=float, default=None, help="pretend it is this time (tests)")
    ap.add_argument("--print", choices=["md", "json", "none"], default="md")
    a = ap.parse_args(argv)
    now = a.now if a.now is not None else time.time()
    rd, repo = Path(a.run).expanduser().resolve(), Path(a.repo).expanduser().resolve()
    out = Path(a.out_dir).expanduser() if a.out_dir else None
    state = (_json(out / "state.json") if out else None) or {}
    history = []
    if out and (out / "history.jsonl").exists():
        for line in tail_lines(out / "history.jsonl", 200_000):
            try:
                history.append(json.loads(line))
            except ValueError:
                pass
    tdir = Path(a.transcripts).expanduser() if a.transcripts else default_transcripts(repo)
    d = build(rd, repo, now, Path(a.thermal_log).expanduser(), Path(a.caps).expanduser(), tdir,
              Path(a.nightly_dir).expanduser(), state, history, procs=not a.no_procs,
              transcript_alarm_mb=a.transcript_alarm_mb)
    sizes = d.pop("_sizes")
    try:
        md = markdown(d)
    except Exception as e:   # noqa: BLE001  the JSON and the alarms must still go out
        d["alarms"].append({"code": "digest", "text": f"the digest's page could not be written: {type(e).__name__}: {e}"})
        md = (f"# Riftforge digest: {d['run']}, {d['generatedUtc']} UTC\n\n## Alarms ({len(d['alarms'])})\n\n"
              + "\n".join(f"- **{x['code']}**: {x['text']}" for x in d["alarms"]) + "\n\nThe rest is in the JSON file.\n")
    if out:
        out.mkdir(parents=True, exist_ok=True)
        day = utc(now, "%Y-%m-%d")
        js = json.dumps(d, indent=1, default=str)
        for name, text in ((f"digest-{day}.md", md), (f"digest-{day}.json", js), ("latest.md", md), ("latest.json", js)):
            tmp = out / (name + ".tmp")
            tmp.write_text(text, encoding="utf-8")
            os.replace(tmp, out / name)
        with open(out / "history.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps({"t": now, "step": d["status"].get("step"), "started": d["status"].get("started"),
                                "games": (d["status"].get("selfplay") or {}).get("games"),
                                "positionsPerHour24": (d.get("rate") or {}).get("last24"),
                                "alarms": [x["code"] for x in d["alarms"]]}) + "\n")
        snaps = [s for s in state.get("transcripts") or [] if now - s.get("t", 0) < 4 * DAY]
        snaps.append({"t": now, "sizes": sizes})
        tmp = out / "state.json.tmp"
        tmp.write_text(json.dumps({"transcripts": snaps}), encoding="utf-8")
        os.replace(tmp, out / "state.json")
    if a.print == "md":
        print(md)
    elif a.print == "json":
        print(json.dumps(d, indent=1, default=str))
    return 10 if d["alarms"] else 0


if __name__ == "__main__":
    sys.exit(main())
