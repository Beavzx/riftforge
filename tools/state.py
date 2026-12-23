#!/usr/bin/env python3
"""Write docs/STATE.md: where the project stands right now, generated from the run's own files and from git.

    python3 tools/state.py                 # the newest running run under <main checkout>/runs -> docs/STATE.md
    python3 tools/state.py --stdout        # print it instead
    python3 tools/state.py --run runs/epyc-3 --out /tmp/STATE.md

A fresh session reads this file instead of a hand-kept status block. It holds only what a file or a git ref says at
the moment it is generated: the live run (status.json, metrics.jsonl, events.jsonl, resolved.json), each ruler with
its window and sample size (eval/step-*.json, metrics.jsonl), what is deployed at which commit, the unmerged branches
with the write-up each one adds, where evidence lives, and the count of open findings (docs/open-findings.md).
Nothing in it is typed by hand, so nothing in it can be a conclusion: it reports counts and windows and leaves the
reading to the reader. At most MAX_LINES lines.

docs/STATE.md is not committed (.gitignore): the run records whether tracked files of its checkout differ from the
commit (python/riftzero/version.py), and a tracked file rewritten on every refresh would make every record "dirty".

Standard library only, so it runs from cron and from any checkout or worktree without the venv. It only reads: the
run directory, git refs of this repository (no command touches another worktree's files), the thermal guard's log
and the names of the evidence folders. Every path can be given on the command line; tests use a fixture run
(python/tests/test_state.py).
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import subprocess
import sys
import time
from datetime import date, datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MAX_LINES = 150
STALE_STATUS_S = 180          # status.json is rewritten every few seconds while the launcher is alive
GUARD_STALE_S = 180           # the thermal guard writes one line a minute
GUARD_SIDE_JOB_LIMIT = 74     # house rule 2: no heavy side job at or above this DDR5 temperature
RATE_WINDOW_H = 24
BRANCH_ACTIVE_DAYS = 14
MAX_MARKERS = 5
MAX_BRANCH_ROWS = 14
MAX_EVIDENCE_JOBS = 12
MIN_WINDOW_EVALS = 4          # a window with fewer evals than this is shown next to the one before it
FINDINGS_FILE = "docs/open-findings.md"
_GUARD_LINE = re.compile(r"^(\S+) sensors@(\S*) ddr5_max=(\d*) cpu=(\d*) m2=(\d*)\s*(.*)$")


# ---------- small helpers

def _json(p: Path):
    try:
        return json.loads(p.read_text())
    except (OSError, ValueError):
        return None


def _jsonl(p: Path) -> list[dict]:
    out = []
    try:
        with p.open() as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    r = json.loads(line)
                except ValueError:
                    continue      # a line being written
                if isinstance(r, dict):
                    out.append(r)
    except OSError:
        pass
    return out


def _num(x) -> float | None:
    return float(x) if isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x) else None


def n(x) -> str:
    """An integer with thousands separators; "?" for a missing value."""
    v = _num(x)
    return "?" if v is None else f"{int(round(v)):,}"


def utc(t: float | None, fmt: str = "%Y-%m-%d %H:%M") -> str:
    if t is None:
        return "?"
    return datetime.fromtimestamp(t, timezone.utc).strftime(fmt)


def ago(sec: float | None) -> str:
    if sec is None:
        return "?"
    sec = max(0.0, sec)
    if sec < 120:
        return f"{sec:.0f} s"
    if sec < 2 * 3600:
        return f"{sec / 60:.0f} min"
    if sec < 72 * 3600:
        return f"{sec / 3600:.1f} h"
    return f"{sec / 86400:.1f} days"


def wilson(s: float, games: int, z: float = 1.96) -> tuple[float, float]:
    """Wilson 95% range of a score over `games` games counted as independent (as python/riftzero/elo.py)."""
    if games <= 0:
        return (0.0, 1.0)
    z2 = z * z
    centre = (s + z2 / (2 * games)) / (1 + z2 / games)
    half = z * math.sqrt(max(0.0, s * (1 - s)) / games + z2 / (4 * games * games)) / (1 + z2 / games)
    return centre - half, centre + half


def some(x, word: str) -> str:
    """"1 error", "0 errors", "27 rollbacks"."""
    return f"{n(x)} {word}" + ("" if _num(x) == 1 else "s")


def pct(x: float | None, digits: int = 1) -> str:
    return "?" if x is None else f"{100 * x:.{digits}f}%"


def cell(s) -> str:
    """Text safe inside a markdown table cell."""
    return str(s).replace("|", "/").replace("\n", " ").strip()


def clip(s: str, width: int) -> str:
    s = " ".join(str(s).split())
    return s if len(s) <= width else s[: width - 1].rstrip() + "…"


def show(p: Path | None, repo: Path | None = None) -> str:
    """A path as the page prints it: relative to the checkout when inside it, else with ~ for the home folder."""
    if p is None:
        return "?"
    p = Path(p)
    for base, prefix in ((repo, ""), (Path.home(), "~/")):
        if base is None:
            continue
        try:
            return prefix + p.resolve().relative_to(Path(base).resolve()).as_posix()
        except ValueError:
            continue
    return p.as_posix()


# ---------- the run

def find_main_checkout(root: Path = ROOT) -> Path:
    """The checkout that owns the repository (the first entry of `git worktree list`): runs/ lives there, not in a
    linked worktree. Falls back to `root`."""
    out = _git(root, "worktree", "list", "--porcelain")
    if out:
        for line in out.splitlines():
            if line.startswith("worktree "):
                return Path(line[len("worktree "):])
    return root


def pick_run(runs_root: Path) -> Path | None:
    """The run to describe: the one whose status.json was written last (a running run rewrites it every few seconds)."""
    best = None
    try:
        dirs = [d for d in runs_root.iterdir() if d.is_dir()]
    except OSError:
        return None
    for d in dirs:
        try:
            m = (d / "status.json").stat().st_mtime
        except OSError:
            continue
        if best is None or m > best[0]:
            best = (m, d)
    return best[1] if best else None


def read_events(rd: Path) -> list[dict]:
    """events.jsonl in file order, lines with a step only. `kind` is "start" for the launcher's own line at each start,
    else "change" or "incident" (TRAINING.md)."""
    out = []
    for r in _jsonl(rd / "events.jsonl"):
        step, t = _num(r.get("step")), _num(r.get("t"))
        if step is None:
            continue
        out.append({"step": int(step), "t": t, "kind": str(r.get("kind") or "change"),
                    "label": str(r.get("label") or "").strip(), "code": r.get("code") if isinstance(r.get("code"), dict) else None,
                    "config": str(r.get("config") or "")})
    return out


def code_label(v: dict | None) -> str:
    """"2963a4f (main)", "2963a4f + uncommitted changes (main)", "not recorded"."""
    if not v or not v.get("commit"):
        return "not recorded"
    s = str(v["commit"])[:7]
    if v.get("dirty"):
        s += " + uncommitted changes"
    return s + (f" ({v['branch']})" if v.get("branch") else "")


def rate_per_hour(rows: list[dict], key: str, hours: float = RATE_WINDOW_H) -> dict | None:
    """Change of `key` per hour between the newest metrics row and the first row at most `hours` before it."""
    rows = [r for r in rows if _num(r.get("t")) is not None and _num(r.get(key)) is not None]
    if len(rows) < 2:
        return None
    last = rows[-1]
    first = next((r for r in rows if r["t"] >= last["t"] - hours * 3600), rows[0])
    dt = last["t"] - first["t"]
    if dt <= 0:
        return None
    return {"rate": (last[key] - first[key]) * 3600 / dt, "hours": dt / 3600}


def collect_run(rd: Path, now: float) -> dict:
    status = _json(rd / "status.json") or {}
    cfg = _json(rd / "config.json") or {}
    res = _json(rd / "resolved.json") or {}
    metrics = _jsonl(rd / "metrics.jsonl")
    events = read_events(rd)
    starts = [e for e in events if e["kind"] == "start"]
    markers = [e for e in events if e["kind"] != "start" and e["label"]]
    last = metrics[-1] if metrics else {}
    sp = status.get("selfplay") if isinstance(status.get("selfplay"), dict) else {}
    train = cfg.get("train") if isinstance(cfg.get("train"), dict) else {}
    steps = rate_per_hour(metrics, "step")
    pos = rate_per_hour(metrics, "positions_seen")
    total = _num(train.get("totalSteps"))
    step = _num(last.get("step")) if last else _num(status.get("latestStep"))
    eta = None
    if total and step is not None and steps and steps["rate"] > 0 and step < total:
        eta = now + (total - step) / steps["rate"] * 3600
    up = _num(status.get("uptimeSec"))
    games = _num(sp.get("games"))
    return {"dir": rd, "name": str(status.get("run") or (cfg.get("run") or {}).get("name") or rd.name),
            "status": status, "cfg": cfg, "res": res, "metrics": metrics, "events": events,
            "starts": starts, "markers": markers, "last": last, "selfplay": sp, "train": train,
            "step": step, "stepsPerH": steps, "posPerH": pos, "totalSteps": total, "eta": eta,
            "statusAge": (now - status["updated"]) if _num(status.get("updated")) is not None else None,
            "gamesPerH": (games / up * 3600) if games is not None and up else None}


# ---------- the rulers

def read_evals(rd: Path) -> list[dict]:
    """Every eval/step-N.json: step, time (s), code, the panel block, and per opponent W / L / D, the schedule and,
    for games that carry them, (deck, first, result) per game."""
    out = []
    d = rd / "eval"
    try:
        files = sorted(d.glob("step-*.json"))
    except OSError:
        files = []
    for p in files:
        e = _json(p)
        if not isinstance(e, dict) or _num(e.get("step")) is None:
            continue
        opps = {}
        for r in e.get("results") or []:
            if not isinstance(r, dict) or "opponent" not in r:
                continue
            games = [(str(g.get("deck") or ""), g.get("first"), g.get("result")) for g in r.get("perGame") or []
                     if isinstance(g, dict) and g.get("result") in ("W", "L", "D")]
            opps[str(r["opponent"])] = {"wins": int(r.get("wins") or 0), "losses": int(r.get("losses") or 0),
                                        "draws": int(r.get("draws") or 0), "errors": int(r.get("errors") or 0),
                                        "schedule": str(r.get("schedule") or "fixed"), "games": games}
        t = _num(e.get("time"))
        out.append({"step": int(e["step"]), "t": t / 1000 if t else None,
                    "code": e.get("code") if isinstance(e.get("code"), dict) else None,
                    "panel": e.get("panel") if isinstance(e.get("panel"), dict) else None, "opponents": opps})
    return sorted(out, key=lambda e: e["step"])


def _after(e: dict, cut: tuple[int, float | None]) -> bool:
    """Was eval `e` played after the events.jsonl line `cut` (step, time)? By step; at the same step, by time."""
    step, t = cut
    return e["step"] > step or (e["step"] == step and (e.get("t") is None or t is None or e["t"] >= t))


def windows(evals: list[dict], events: list[dict]) -> list[dict]:
    """The eval windows the rulers are read on. The newest window starts at the newest line of events.jsonl (a change
    marker, an incident or a start) that has an eval after it: evals before a marker measured something else. When
    that window holds fewer than MIN_WINDOW_EVALS evals the window before it is given too."""
    if not evals:
        return []
    newest = evals[-1]["step"]
    at: dict[int, float | None] = {}
    for e in events:
        if e["step"] <= newest:      # several lines at one step (a start and its change marker): the last one counts
            ts = [t for t in (at.get(e["step"]), e.get("t")) if t is not None]
            at[e["step"]] = max(ts) if ts else None
    cuts = sorted(at.items())
    out = []
    hi = None
    while len(out) < 2:
        lo = cuts.pop() if cuts else (-1, None)
        ev = [e for e in evals if _after(e, lo) and (hi is None or not _after(e, hi))]
        if ev:
            out.append({"from": max(0, lo[0]), "evals": ev})
            if len(ev) >= MIN_WINDOW_EVALS:
                break
        if lo[0] < 0:
            break
        hi = lo
    return out


def tally(evals: list[dict], opp: str) -> dict | None:
    rs = [e["opponents"][opp] for e in evals if opp in e["opponents"]]
    if not rs:
        return None
    w, l, d = (sum(r[k] for r in rs) for k in ("wins", "losses", "draws"))
    g = w + l + d
    if g == 0:
        return None
    score = (w + 0.5 * d) / g
    lo, hi = wilson(score, g)
    games = [x for r in rs for x in r["games"]]
    by_deck: dict[str, list[int]] = {}
    for deck, _first, result in games:
        if deck:
            row = by_deck.setdefault(deck, [0, 0, 0])
            row["WLD".index(result)] += 1
    first = [0, 0, 0]
    second = [0, 0, 0]
    for _deck, fst, result in games:
        if fst in (0, 1):
            (first if fst == 1 else second)["WLD".index(result)] += 1
    return {"evals": len(rs), "games": g, "wins": w, "losses": l, "draws": d, "score": score, "lo": lo, "hi": hi,
            "errors": sum(r["errors"] for r in rs), "byDeck": by_deck, "first": first, "second": second}


def readings(metrics: list[dict], key: str, from_step: int, stamp: tuple[str, ...] = ()) -> dict | None:
    """One trainer reading at or after `from_step`: how many, their mean and range, and the newest. A reading that is
    taken at each checkpoint is repeated on every log line until the next checkpoint; `stamp` names the keys that are
    logged together with it, and a line counts as a new reading only when one of them changed. Without `stamp` every
    log line is a reading (the training losses)."""
    vals: list[tuple[int, float]] = []
    prev = None
    for r in metrics:
        v, step = _num(r.get(key)), _num(r.get("step"))
        if v is None or step is None or step < from_step:
            continue
        mark = tuple(r.get(k) for k in stamp) if stamp else None
        if not stamp or mark != prev:
            vals.append((int(step), v))
            prev = mark
    if not vals:
        return None
    xs = [v for _, v in vals]
    return {"n": len(xs), "mean": sum(xs) / len(xs), "min": min(xs), "max": max(xs), "last": xs[-1],
            "fromStep": vals[0][0], "toStep": vals[-1][0]}


FRESH = ("fresh_v_mse", "fresh_pi_ce", "fresh_n")       # logged together at a checkpoint (train.freshCheck)
HELD = ("held_v_mse", "held_pi_ce", "held_v_corr")      # logged together at a checkpoint (the frozen hold-out set)
# name in metrics.jsonl, what it is, which games it is measured on, the keys that mark a new reading
READINGS = (
    ("fresh_v_mse", "value error", "new positions, scored before the trainer has used them", FRESH),
    ("fresh_pi_ce", "policy loss", "new positions, scored before the trainer has used them", FRESH),
    ("fresh_v_bias_t0_4", "value tilt, turns 0-3", "new self-play positions (signed error, side to act)", FRESH),
    ("held_v_mse", "value error", "the frozen hold-out set, never trained on", HELD),
    ("loss_value", "value loss", "TRAINING batches (games in the replay window)", ()),
    ("loss_policy", "policy loss", "TRAINING batches (games in the replay window)", ()),
)


# ---------- git

def _git(root: Path, *args: str) -> str | None:
    try:
        r = subprocess.run(["git", "--no-optional-locks", *args], cwd=str(root), capture_output=True, timeout=60)
    except (OSError, subprocess.SubprocessError):
        return None
    return r.stdout.decode("utf-8", "replace") if r.returncode == 0 else None


def _is_writeup(path: str) -> bool:
    return (path.endswith(".md") and path.startswith(("docs/", "research_notes/", "reports/"))
            and path != "docs/CHANGELOG.md" and not path.startswith("docs/changes/"))


def collect_git(root: Path, now: float, main: str = "main") -> dict:
    """What git says, from refs only: the main branch's tip, every local branch with commits that are not in it (tip,
    date, commits ahead and behind, the write-up it adds: the .md file under docs/ that the branch added and touched
    last), which worktree has it checked out, and the website branch's net."""
    out: dict = {"main": None, "branches": [], "older": [], "site": None}
    tip = _git(root, "log", "-1", "--format=%h%x09%ct%x09%s", main)
    if tip is None:
        return out
    h, ct, subject = tip.strip().split("\t", 2)
    out["main"] = {"name": main, "commit": h, "t": float(ct), "subject": subject}
    trees: dict[str, dict] = {}
    cur: dict = {}
    for line in (_git(root, "worktree", "list", "--porcelain") or "").splitlines() + [""]:
        if line.startswith("worktree "):
            cur = {"path": line[len("worktree "):], "locked": False}
        elif line.startswith("branch refs/heads/"):
            cur["branch"] = line[len("branch refs/heads/"):]
        elif line.startswith("locked"):
            cur["locked"] = True
        elif not line and cur:
            if cur.get("branch"):
                trees[cur["branch"]] = cur
            cur = {}
    refs = _git(root, "for-each-ref", "refs/heads", "--no-merged", main, "--sort=-committerdate",
                "--format=%(refname:short)%09%(objectname:short)%09%(committerdate:unix)%09%(subject)") or ""
    rows = []
    for line in refs.splitlines():
        parts = line.split("\t", 3)
        if len(parts) < 3:
            continue
        rows.append({"name": parts[0], "commit": parts[1], "t": float(parts[2]), "subject": parts[3] if len(parts) > 3 else ""})
    active = [b for b in rows if now - b["t"] <= BRANCH_ACTIVE_DAYS * 86400]
    out["older"] = [b["name"] for b in rows if b not in active]
    for b in active:
        lr = (_git(root, "rev-list", "--left-right", "--count", f"{main}...{b['name']}") or "0\t0").split()
        b["behind"], b["ahead"] = int(lr[0]), int(lr[1])
        wt = trees.get(b["name"])
        b["worktree"] = (Path(wt["path"]).name + (", locked" if wt["locked"] else "")) if wt else ""
        b["inside"] = next((o["name"] for o in active if o is not b and o["commit"] != b["commit"]
                            and _git(root, "merge-base", "--is-ancestor", b["name"], o["name"]) is not None), None)
        added = [ln.split("\t", 1)[1] for ln in (_git(root, "diff", "--name-status", "--diff-filter=A",
                                                         f"{main}...{b['name']}", "--", "docs", "research_notes", "reports") or "").splitlines()
                 if "\t" in ln]
        docs = [p for p in added if _is_writeup(p)]
        dated = []
        for p in docs:
            t = (_git(root, "log", "-1", "--format=%ct", f"{main}..{b['name']}", "--", p) or "").strip()
            dated.append((float(t) if t else 0.0, p))
        dated.sort(reverse=True)
        b["writeup"] = dated[0][1] if dated else None
        b["writeups"] = len(dated)
    out["branches"] = active
    site = [b for b in rows if b["name"].startswith("site-next-")]
    if site:
        s = max(site, key=lambda b: b["t"])
        net = None
        raw = _git(root, "show", f"{s['name']}:assets/ai/riftnet.json")
        if raw:
            try:
                net = json.loads(raw)
            except ValueError:
                net = None
        out["site"] = {"branch": s["name"], "commit": s["commit"], "t": s["t"], "subject": s["subject"],
                       "step": (net or {}).get("step"), "checkpoint": (net or {}).get("checkpoint")}
    return out


# ---------- outside the repository: the thermal guard, evidence, archives

def read_guard(path: Path | None, now: float) -> dict | None:
    if path is None:
        return None
    try:
        with path.open("rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - 4096))
            lines = f.read().decode("utf-8", "replace").splitlines()
    except OSError:
        return None
    for line in reversed(lines):
        m = _GUARD_LINE.match(line.strip())
        if not m:
            continue
        try:
            t = datetime.fromisoformat(m.group(1)).timestamp()
        except ValueError:
            continue
        return {"age": now - t, "ddr5": int(m.group(3)) if m.group(3) else None,
                "cpu": int(m.group(4)) if m.group(4) else None, "note": m.group(6).strip()}
    return None


def _count_step_files(d: Path) -> dict | None:
    """How many step_N.* files a folder holds and the highest N; None when the folder is missing."""
    try:
        names = os.listdir(d)
    except OSError:
        return None
    steps = [int(m.group(1)) for m in (re.match(r"step_(\d+)\.", x) for x in names) if m]
    return {"files": len(steps), "newest": max(steps) if steps else None}


def _count_files(d: Path) -> int | None:
    try:
        return sum(1 for x in os.scandir(d) if x.is_file())
    except OSError:
        return None


def collect_evidence(evidence: Path | None, home: Path | None, run_name: str) -> dict:
    """Names only: the dated job folders under the evidence root, and how much the archives next to it hold."""
    out: dict = {"root": evidence, "jobs": [], "other": [], "ckpt": None, "shards": None, "replays": None}
    if evidence is not None:
        try:
            days = sorted(x for x in os.listdir(evidence) if (evidence / x).is_dir())
        except OSError:
            days = []
        for day in days:
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
                out["other"].append(day)
                continue
            try:
                jobs = sorted(x for x in os.listdir(evidence / day) if (evidence / day / x).is_dir())
            except OSError:
                jobs = []
            out["jobs"] += [(day, j) for j in jobs]
    if home is not None:
        out["ckptDir"] = home / "ckpt-archive" / run_name
        out["ckpt"] = _count_step_files(out["ckptDir"])
        out["shardDir"] = home / "shard-archive" / run_name
        out["shards"] = _count_files(out["shardDir"])
        out["replayDir"] = home / "riftatlas-replays"
        r = {k: _count_files(out["replayDir"] / k) for k in ("replays", "manual")}
        out["replays"] = r if any(v is not None for v in r.values()) else None
    return out


# ---------- the open-findings ledger

def read_findings(path: Path, today: date) -> dict | None:
    """Count the rows of the "## Open" table of docs/open-findings.md by owner. Columns: id, date, finding, source,
    owner, next look, closes when. `overdue` = rows whose next-look date has passed; `bad` = rows that do not parse."""
    try:
        text = path.read_text()
    except OSError:
        return None
    by_owner: dict[str, int] = {}
    overdue: list[str] = []
    bad: list[str] = []
    ids: set[str] = set()
    section = ""
    closed = 0
    for line in text.splitlines():
        if line.startswith("## "):
            section = line[3:].strip().lower()
            continue
        if not line.startswith("|") or re.match(r"^\|\s*(id|-+)\s*\|", line, re.I) or set(line.strip()) <= set("|-: "):
            continue
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        if section.startswith("closed"):
            closed += 1
            continue
        if not section.startswith("open"):
            continue
        if len(cells) != 7 or not re.fullmatch(r"F-\d{3,}", cells[0]) or cells[0] in ids:
            bad.append(cells[0] if cells else line[:20])
            continue
        ids.add(cells[0])
        by_owner[cells[4] or "none"] = by_owner.get(cells[4] or "none", 0) + 1
        try:
            if date.fromisoformat(cells[5]) < today:
                overdue.append(cells[0])
        except ValueError:
            bad.append(cells[0])
    return {"open": len(ids), "byOwner": by_owner, "overdue": overdue, "bad": bad, "closed": closed}


def owner_key(o: str):
    """Jobs first (J1, J2, ... then the reserve jobs RA to RD), then people, `none` last."""
    m = re.fullmatch(r"J(\d+)", o)
    if m:
        return (0, int(m.group(1)), o)
    if re.fullmatch(r"R[A-Z]", o):
        return (1, 0, o)
    return (3, 0, o) if o == "none" else (2, 0, o.lower())


# ---------- the page

def _wld(t: dict) -> str:
    return f"{t['wins']}-{t['losses']}" + (f"-{t['draws']}" if t["draws"] else "")


def _window_words(w: dict) -> str:
    ev = w["evals"]
    return (f"steps {n(ev[0]['step'])} to {n(ev[-1]['step'])}, {len(ev)} eval{'s' if len(ev) != 1 else ''}, "
            f"{utc(ev[0]['t'], '%d %b %H:%M')} to {utc(ev[-1]['t'], '%d %b %H:%M')}")


def _ruler_note(opp: str, ev: dict, res: dict) -> str:
    panel = ev.get("panel") or {}
    if ev["opponents"][opp]["schedule"] == "panel":
        net = panel.get("net") or {}
        who = f"frozen step-{n(net.get('step'))} net" if opp == "panel" and net.get("step") else opp
        return f"{len(panel.get('decks') or [])} decks, rotating deals, against {who}"
    pool = ((res.get("eval") or {}).get("decks") or {}).get("pool") or []
    return (f"{len(pool)} decks" if pool else "the eval's own decks") + f", the same deals at every eval, against {opp}"


def render_run(run: dict, evals: list[dict], guard: dict | None, now: float) -> list[str]:
    st, sp, res, cfg, last = run["status"], run["selfplay"], run["res"], run["cfg"], run["last"]
    L = [f"## 1. The live run: {run['name']}", ""]
    age = run["statusAge"]
    state = str(st.get("state") or "no status.json")
    stale = age is None or age > STALE_STATUS_S
    L.append(f"- **State:** {state}" + (f" ({st['reason']})" if st.get("reason") else "")
             + f"; status.json written {ago(age)} before this file"
             + (" **(stale: the launcher is not writing it)**" if stale and state == "running" else "")
             + (f"; up {ago(_num(st.get('uptimeSec')))} since the last start" if _num(st.get("uptimeSec")) else ""))
    s, p = run["stepsPerH"], run["posPerH"]
    line = f"- **Step:** {n(run['step'])}"
    if s:
        line += f"; {n(s['rate'])} steps an hour over the last {s['hours']:.0f} h"
    if _num(last.get("lr")) is not None:
        line += f"; learning rate {last['lr']:.2e}"
    if run["totalSteps"]:
        line += f" ({cfg.get('train', {}).get('schedule', 'schedule')} to step {n(run['totalSteps'])}"
        line += f", reached about {utc(run['eta'], '%d %b')} at this pace)" if run["eta"] else ")"
    L.append(line)
    line = "- **Self-play since the last start:** "
    line += (f"{n(sp.get('games'))} games ({n(run['gamesPerH'])} an hour), {some(sp.get('timeouts'), 'timeout')}, "
             f"{some(sp.get('errors'), 'error')}, {some(sp.get('rollbacks'), 'rollback')}") if sp else "no figures in status.json"
    if p:
        line += f"; {n(p['rate'])} positions an hour over the last {p['hours']:.0f} h"
    L.append(line)
    L.append(f"- **Workers:** {n(st.get('workersAlive'))} of {n(st.get('workers'))} alive, {some(st.get('workerRestarts'), 'restart')}"
             + (f"; an eval is running (last finished: step {n(st.get('lastEvalStep'))})" if st.get("evalRunning") else
                f"; last eval at step {n(st.get('lastEvalStep'))}" if st.get("lastEvalStep") is not None else ""))
    start = run["starts"][-1] if run["starts"] else None
    line = "- **Code the run started from:** " + (f"{code_label(start['code'])}, {utc(start['t'])} UTC, step {n(start['step'])}"
                                                  if start else "no start line in events.jsonl")
    ev_code = next((e for e in reversed(evals) if e.get("code")), None)
    if ev_code:
        same = start and start.get("code") and (start["code"].get("commit") == ev_code["code"].get("commit")
                                                and not ev_code["code"].get("dirty"))
        line += f". Newest eval (step {n(ev_code['step'])}) ran {code_label(ev_code['code'])}"
        line += ": the same" if same else ": **not the start line's code**"
    L.append(line)
    model, enc = cfg.get("model") or {}, res.get("encoder") or cfg.get("encoder") or {}
    decks = (cfg.get("decks") or {})
    opp = {k: v for k, v in ((res.get("opponents") or {}).get("weights") or {}).items() if v}
    search = res.get("search") or cfg.get("search") or {}
    L.append(f"- **Model and pool:** {model.get('size', '?')} net, encoder schema {enc.get('schema', '?')}; "
             f"{len(decks.get('pool') or [])} decks" + (", weighted" if decks.get("weights") else ", even practice")
             + "; training opponents " + (", ".join(f"{k} {pct(v, 0)}" for k, v in opp.items()) or "?"))
    on = [k for k, v in search.items() if v is True]
    off = [k for k, v in search.items() if v is False]
    L.append(f"- **Search:** {search.get('algorithm', '?')}, {search.get('fullSims', '?')} simulations on "
             f"{pct(_num(search.get('fullProb')), 0)} of moves and {search.get('fastSims', '?')} on the rest; "
             f"on: {', '.join(on) or 'none'}; off: {', '.join(off) or 'none'}")
    env = res.get("env") or cfg.get("env") or {}
    L.append(f"- **Move filters (`env.*`):** on: {', '.join(k for k, v in env.items() if v is True) or 'none'}; "
             f"off: {', '.join(k for k, v in env.items() if v is False) or 'none'}")
    tr = run["train"]
    keys = ("batchSize", "maxSampleReuse", "replayPositions", "emaDecay", "valueTargetQ", "valueSampleFrac", "hidWeight",
            "bfSwapProb", "valueSelfPlayOnly")
    L.append("- **Trainer (`train.*`):** " + (", ".join(f"{k} {tr[k]}" for k in keys if k in tr) or "no config.json"))
    if guard:
        hot = guard["ddr5"] is not None and guard["ddr5"] >= GUARD_SIDE_JOB_LIMIT
        L.append(f"- **Thermal guard:** last line {ago(guard['age'])} old, ddr5_max {guard['ddr5']}, cpu {guard['cpu']}"
                 + (" **(guard not running)**" if guard["age"] > GUARD_STALE_S else "")
                 + (f" **(at or above {GUARD_SIDE_JOB_LIMIT}: no heavy side job)**" if hot else "")
                 + (f"; {guard['note']}" if guard["note"] else ""))
    else:
        L.append("- **Thermal guard:** no log found **(never run the box at full load without it)**")
    marks = run["markers"][-MAX_MARKERS:]
    L.append(f"- **Last change markers** (events.jsonl; {len(run['markers'])} in all, newest last):")
    L += [f"  - step {n(m['step'])}, {utc(m['t'])}{' [incident]' if m['kind'] == 'incident' else ''}: {clip(m['label'], 210)}"
          for m in marks] or ["  - none"]
    return L


def render_rulers(run: dict, evals: list[dict]) -> list[str]:
    L = ["## 2. The rulers", ""]
    wins = windows(evals, run["events"])
    if not wins:
        return L + ["No eval files."]
    L.append("Eval games only. A window starts at the newest line of events.jsonl, because evals before a marker "
             "measured something else. The range is Wilson 95% with games counted as independent; paired deals make "
             "the true range a little narrower.")
    L.append("")
    L += ["| Ruler | What it plays | Window | Games | W-L-D | Score | 95% range |", "|---|---|---|---|---|---|---|"]
    newest = wins[0]["evals"][-1]
    for w in wins:
        for opp in newest["opponents"]:
            t = tally(w["evals"], opp)
            if not t:
                continue
            src = next(e for e in reversed(w["evals"]) if opp in e["opponents"])
            L.append(f"| `{cell(opp)}` | {cell(_ruler_note(opp, src, run['res']))} | {_window_words(w)} | {n(t['games'])} | {_wld(t)} | "
                     f"{pct(t['score'])} | {pct(t['lo'])} to {pct(t['hi'])} |")
    main = wins[0]
    panel = next((o for o in newest["opponents"] if newest["opponents"][o]["schedule"] == "panel"), None)
    t = tally(main["evals"], panel) if panel else None
    if t and t["byDeck"]:
        rows = sorted(((w + 0.5 * d) / (w + l + d), dk, w, l, d) for dk, (w, l, d) in t["byDeck"].items() if w + l + d)
        fmt = lambda r: f"{r[1]} {r[2]}-{r[3]}" + (f"-{r[4]}" if r[4] else "")   # noqa: E731
        k = min(3, len(rows) // 2)
        L.append("")
        L.append(f"`{panel}` by the net's deck, same window ({n(t['games'] / max(1, len(rows)))} games a deck on average: "
                 f"too few to rank decks). Lowest: {'; '.join(fmt(r) for r in rows[:k])}. "
                 f"Highest: {'; '.join(fmt(r) for r in rows[::-1][:k])}.")
        f, s = t["first"], t["second"]
        if sum(f) and sum(s):
            L.append(f"`{panel}` by who went first: the net first {f[0]}-{f[1]}" + (f"-{f[2]}" if f[2] else "")
                     + f" ({pct((f[0] + 0.5 * f[2]) / sum(f))}), second {s[0]}-{s[1]}" + (f"-{s[2]}" if s[2] else "")
                     + f" ({pct((s[0] + 0.5 * s[2]) / sum(s))}).")
    L.append("")
    L.append(f"Trainer readings (metrics.jsonl) from step {n(main['from'])}: one per checkpoint, and one per log line "
             "for the training losses.")
    L.append("")
    L += ["| Reading | On which games | Newest | Mean | Lowest to highest | Readings, steps |", "|---|---|---|---|---|---|"]
    any_row = False
    for key, what, where, stamp in READINGS:
        r = readings(run["metrics"], key, main["from"], stamp)
        if not r:
            continue
        any_row = True
        d = 4 if "bias" in key else 3
        L.append(f"| {what} (`{key}`) | {where} | {r['last']:+.{d}f} | {r['mean']:+.{d}f} | {r['min']:+.{d}f} to {r['max']:+.{d}f} | "
                 f"{n(r['n'])}, {n(r['fromStep'])} to {n(r['toStep'])} |" if "bias" in key else
                 f"| {what} (`{key}`) | {where} | {r['last']:.{d}f} | {r['mean']:.{d}f} | {r['min']:.{d}f} to {r['max']:.{d}f} | "
                 f"{n(r['n'])}, {n(r['fromStep'])} to {n(r['toStep'])} |")
    if not any_row:
        L.append("| none in metrics.jsonl | | | | | |")
    return L


def render_deployed(run: dict | None, git: dict, now: float) -> list[str]:
    L = ["## 3. What is deployed, and at which commit", ""]
    m = git.get("main")
    L.append(f"- **`{m['name']}`:** {m['commit']}, {utc(m['t'])} UTC: {clip(m['subject'], 150)}" if m
             else "- **`main`:** git could not be read")
    if run:
        start = run["starts"][-1] if run["starts"] else None
        L.append(f"- **Live run ({run['name']}):** " + (f"workers and trainer run {code_label(start['code'])}, loaded at the start of "
                                                         f"{utc(start['t'])} UTC" + (f" with `{start['config']}`" if start.get("config") else "")
                                                         if start else "no start line recorded")
                 + ". It executes the main checkout's working tree: an edit or a checkout there changes the next eval.")
    s = git.get("site")
    if s:
        L.append(f"- **Website:** branch `{s['branch']}` at {s['commit']} ({utc(s['t'], '%Y-%m-%d')}); its net file "
                 f"(`assets/ai/riftnet.json`) says step {n(s['step'])}" + (f", `{s['checkpoint']}`" if s.get("checkpoint") else "")
                 + ". This is the branch tip; the upload to the page is not visible from the box.")
    else:
        L.append("- **Website:** no `site-next-*` branch found")
    return L


def render_branches(git: dict, now: float) -> list[str]:
    L = [f"## 4. Unmerged branches (tip in the last {BRANCH_ACTIVE_DAYS} days)", ""]
    bs = git.get("branches") or []
    if not bs:
        L.append("None.")
    else:
        L += ["| Branch | Tip | Ahead / behind `main` | Write-up it adds | Worktree |", "|---|---|---|---|---|"]
        for b in bs[:MAX_BRANCH_ROWS]:
            w = f"`{b['writeup']}`" + (f" (+{b['writeups'] - 1} more)" if b["writeups"] > 1 else "") if b["writeup"] else \
                "none: read its `docs/CHANGELOG.md`"
            if b.get("inside"):
                w = f"contained in `{b['inside']}`"
            L.append(f"| `{cell(b['name'])}` | {b['commit']}, {utc(b['t'], '%d %b %H:%M')} | {b['ahead']} / {b['behind']} | {w} | {cell(b['worktree'])} |")
        if len(bs) > MAX_BRANCH_ROWS:
            L.append(f"| … {len(bs) - MAX_BRANCH_ROWS} more | | | | |")
        L.append("")
        L.append("Read a branch's file with `git show <branch>:<path>`, never through another agent's worktree. "
                 "A locked worktree has a live agent on it.")
    older = git.get("older") or []
    if older:
        L.append("")
        L.append(f"Older unmerged branches ({len(older)}): " + clip(", ".join(f"`{x}`" for x in older), 420))
    return L


def render_evidence(ev: dict, run: dict | None, repo: Path | None = None) -> list[str]:
    L = ["## 5. Where evidence lives", ""]
    root = ev.get("root")
    jobs = ev.get("jobs") or []
    if root is None or not (jobs or ev.get("other")):
        L.append(f"- `{show(root, repo)}`: nothing found" if root else "- no evidence root given")
    else:
        L.append(f"- `{show(root, repo)}/<date>/<job>/` (results go here before a report is written; {len(jobs)} job folders):")
        for day, job in jobs[-MAX_EVIDENCE_JOBS:]:
            L.append(f"  - `{day}/{job}`")
        if len(jobs) > MAX_EVIDENCE_JOBS:
            L.append(f"  - … and {len(jobs) - MAX_EVIDENCE_JOBS} older")
        if ev.get("other"):
            L.append(f"  - not dated: {', '.join(f'`{x}`' for x in ev['other'][:6])}")
    if ev.get("ckpt"):
        L.append(f"- Checkpoint archive `{show(ev['ckptDir'], repo)}`: {n(ev['ckpt']['files'])} files, newest step {n(ev['ckpt']['newest'])}")
    if ev.get("shards") is not None:
        L.append(f"- Shard archive `{show(ev['shardDir'], repo)}`: {n(ev['shards'])} files")
    if ev.get("replays"):
        r = ev["replays"]
        L.append(f"- RiftAtlas replays `{show(ev['replayDir'], repo)}` (outside the repo, names stripped, never committed, no tables of "
                 f"rates built from them): {n(r.get('replays') or 0)} collected, {n(r.get('manual') or 0)} added by hand")
    if run:
        L.append(f"- The run's own records: `{show(run['dir'], repo)}` (`eval/step-N.json`, `metrics.jsonl`, `events.jsonl`, "
                 "`workers/*-behaviour.jsonl`). Read only.")
    return L


def render_findings(f: dict | None) -> list[str]:
    L = ["## 6. Open findings", ""]
    if f is None:
        return L + [f"`{FINDINGS_FILE}` not found."]
    owners = sorted(f["byOwner"].items(), key=lambda kv: owner_key(kv[0]))
    L.append(f"**{f['open']} open** in `{FINDINGS_FILE}` ({f['closed']} closed). By owner: "
             + (", ".join(f"{o} {c}" for o, c in owners) or "none") + ".")
    if f["overdue"]:
        L.append(f"Past their next-look date ({len(f['overdue'])}): " + clip(", ".join(f["overdue"]), 300) + ".")
    if f["bad"]:
        L.append(f"**Rows that do not parse ({len(f['bad'])}):** " + clip(", ".join(f["bad"]), 200) + ".")
    return L


POINTERS = [
    "## 7. Read next, by need",
    "",
    "- The rules that bind every change: `CLAUDE.md`, \"Rules that matter\".",
    "- A deck, matchup or behaviour that will not improve: `docs/ai/sticking-point-playbook.md` (its \"Habits\" bind).",
    "- Move filters, and before any deck joins a pool: `docs/ai/selfplay-action-filters.md`.",
    "- Running, restarting, evals, the metrics' meaning: `TRAINING.md`.",
    "- What changed and why: the end of `docs/CHANGELOG.md` (new sections are appended).",
    "- Rulings: `docs/riftjudge/DECISIONS.md`, then `docs/rulings.md`. Look there before asking Jonathon anything.",
    "- Strategy and the job list: the newest files under `reports/` (in the main checkout only, not in git).",
]


def render(now: float, run: dict | None, evals: list[dict], git: dict, guard: dict | None, evidence: dict,
           findings: dict | None, sources: str, repo: Path | None = None) -> str:
    L = ["# Riftforge: state", "",
         f"Generated {utc(now)} UTC by `tools/state.py` from {sources}. **Not written by hand: do not edit it; "
         "regenerate it** (`python3 tools/state.py`, about a second). It is a snapshot: after an hour, regenerate before "
         "quoting a number from it. It reports counts and windows and draws no conclusions.", ""]
    if run:
        L += render_run(run, evals, guard, now) + [""] + render_rulers(run, evals) + [""]
    else:
        L += ["## 1. The live run", "", "No run directory found.", ""]
    L += render_deployed(run, git, now) + [""] + render_branches(git, now) + [""] + render_evidence(evidence, run, repo) + [""]
    L += render_findings(findings) + [""] + POINTERS
    if len(L) > MAX_LINES:      # the section caps keep it under; this only guards a pathological input
        L = L[: MAX_LINES - 1] + [f"(cut at {MAX_LINES} lines)"]
    return "\n".join(L) + "\n"


def build(run_dir: Path | None, repo: Path, now: float, evidence_root: Path | None, home: Path | None,
          thermal_log: Path | None, findings_path: Path | None = None, git: dict | None = None) -> str:
    run = collect_run(run_dir, now) if run_dir and run_dir.is_dir() else None
    evals = read_evals(run_dir) if run else []
    git = collect_git(repo, now) if git is None else git
    guard = read_guard(thermal_log, now)
    evidence = collect_evidence(evidence_root, home, run["name"] if run else "")
    today = datetime.fromtimestamp(now, timezone.utc).date()
    findings = read_findings(findings_path or repo / FINDINGS_FILE, today)
    main = git.get("main")
    sources = (f"`{show(run_dir, repo)}`" if run else "no run") + (f" and git (`{main['name']}` at {main['commit']})" if main else "")
    return render(now, run, evals, git, guard, evidence, findings, sources, repo)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--run", help="run directory (default: the run under <main checkout>/runs whose status.json is newest)")
    ap.add_argument("--repo", default=str(ROOT), help="checkout whose git refs and docs/open-findings.md are read")
    ap.add_argument("--out", help="file to write (default: <repo>/docs/STATE.md)")
    ap.add_argument("--stdout", action="store_true", help="print instead of writing")
    ap.add_argument("--evidence", default=str(Path.home() / "riftforge-evidence"))
    ap.add_argument("--home", default=str(Path.home()), help="where ckpt-archive/, shard-archive/ and riftatlas-replays/ are")
    ap.add_argument("--thermal-log", default=str(Path.home() / "thermal-guard.log"))
    ap.add_argument("--now", type=float, help="unix time to use as now (tests)")
    a = ap.parse_args(argv)
    repo = Path(a.repo).resolve()
    now = a.now if a.now is not None else time.time()
    run_dir = Path(a.run).resolve() if a.run else pick_run(find_main_checkout(repo) / "runs")
    text = build(run_dir, repo, now, Path(a.evidence), Path(a.home), Path(a.thermal_log))
    if a.stdout:
        sys.stdout.write(text)
        return 0
    out = Path(a.out) if a.out else repo / "docs" / "STATE.md"
    tmp = out.with_name(out.name + ".tmp")
    tmp.write_text(text)
    os.replace(tmp, out)
    print(f"{out}: {text.count(chr(10))} lines")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
