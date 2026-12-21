"""Live training dashboard for one run: a "How are we doing?" summary (strength from the evals with a deal-by-deal sign
test against the previous eval, the trend of the training games vs SearchAI in Elo/hour, and health), win rate
against the rules bot (the near-term yardstick), held-out value loss,
Elo against the fixed eval opponents, whether each eval beats the previous checkpoint, losses, throughput, the
training games against fixed opponents (selfplay.opponents) now and over time, behaviour telemetry over time, deck and
matchup results, change markers and the machine's temperatures. The workers' opponent and behaviour files are read
incrementally (only new bytes on each refresh) and aggregated here, so a page load stays fast on a long run.

    python -m riftzero.dashboard [--run runs/<name> | --config <yaml> | --runs-root runs] [--port 8050] [--host 127.0.0.1]
                                 [--thermal-log ~/thermal-guard.log]
    scripts/dashboard.sh                  # then open http://localhost:8050 (from Windows too: WSL forwards localhost)

Without --run/--config it follows runs/: the page shows the newest running run and has a picker for the others
(?run=<name>; only directories under the runs root are accepted). It only reads files: the run's status.json, metrics.jsonl, elo.csv, eval/, workers/, servers/ and events.jsonl (one
JSON line per change or incident, drawn as markers on the step charts; format in TRAINING.md), plus the thermal
guard's log (~/thermal-guard.sh writes a sensor line every minute; a missing log just means no readings). So it can
run while the training runs, after it stopped, or on a copied run directory. The page (dashboard.html next to this
file, no external assets) fetches /api/data every 30 s. It listens on 127.0.0.1 only by default; to watch a remote
machine (e.g. the EPYC box), forward the port with `ssh -L 8050:localhost:8050 <host>` instead of opening it to the
network.

From the eval files (eval/step-N.json, each parsed once): the deck panel's table (panel_summary: eval games only, by
the net's deck, last 48 h against the 48 h before and the week), a rolling 17-eval average with a drift alarm for
every eval opponent (drift_series: a CUSUM against the evals before the newest change marker), and the code version of
the newest eval next to the one the run was started from (code_summary).
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import threading
import time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs

from .config import load_config, run_dir, REPO_ROOT
from .elo import read_elo, wilson
from .status import FIXED_OPPONENTS, opponent_stats, selfplay_matchups

PAGE = Path(__file__).with_name("dashboard.html")
METRIC_KEYS = ("t", "step", "loss", "loss_policy", "loss_value", "policy_entropy", "lr", "positions_seen",
               "skipped_steps", "grad_norm", "samples_per_s", "reuse", "buffer", "held_v_mse", "held_v_corr", "held_pi_ce",
               "fresh_v_mse", "fresh_v_corr", "fresh_pi_ce")
MAX_METRIC_POINTS = 3000
VALUE_FLOOR = 0.67          # held-out value MSE left by outcome randomness alone (epyc-1 offline A/B, 2026-11-28)
EVENT_KINDS = ("change", "incident")
MAX_EVENTS = 200
# ~/thermal-guard.sh writes one line a minute: "<guard time> sensors@<sensor time> ddr5_max=N cpu=N m2=N", sometimes
# followed by " WARNING: ..." or " LIMIT CROSSED: ...". It stops the run at these limits (°C). A reading within
# THERMAL_WARN_MARGIN of a limit shows amber.
THERMAL_LIMITS = {"ddr5": 80, "cpu": 90, "m2": 78}
THERMAL_WARN_MARGIN = 5
GUARD_STALE_S = 180         # the guard writes every 60 s, so 3 minutes without a line means it isn't running
SENSORS_STALE_S = 300       # the guard itself warns when the sensor block is older than this
_GUARD_LINE = re.compile(r"^(\S+) sensors@(\S*) ddr5_max=(\d*) cpu=(\d*) m2=(\d*)\s*(.*)$")


def default_thermal_log() -> Path:
    return Path(os.environ.get("HOME") or Path.home()) / "thermal-guard.log"


def _json(p: Path):
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def read_metrics(rd: Path) -> list[dict]:
    p = rd / "metrics.jsonl"
    if not p.exists():
        return []
    rows = []
    with open(p, encoding="utf-8", errors="replace") as f:
        for line in f:
            try:
                m = json.loads(line)
            except ValueError:
                continue   # a line being written right now
            rows.append({k: m.get(k) for k in METRIC_KEYS})
    if len(rows) > MAX_METRIC_POINTS:   # keep the page light on long runs; always keep the newest row
        stride = -(-len(rows) // MAX_METRIC_POINTS)
        last = rows[-1]
        rows = rows[::stride]
        if rows[-1] is not last:
            rows.append(last)
    return rows


def read_evals(rd: Path) -> list[dict]:
    out = []
    for r in read_elo(rd):
        try:
            out.append({"step": int(r["step"]), "time": int(float(r["time"])), "opponent": r["opponent"],
                        "games": int(r["games"]), "wins": int(r["wins"]), "losses": int(r["losses"]),
                        "draws": int(r["draws"]), "errors": int(r["errors"]),
                        "timeouts": int(r["timeouts"]) if r.get("timeouts") not in (None, "") else None,
                        "score": float(r["score"]), "elo": float(r["elo_diff"]),
                        "lo": float(r["elo_lo"]), "hi": float(r["elo_hi"])})
        except (KeyError, ValueError, TypeError):
            continue
        e = out[-1]
        n = e["wins"] + e["losses"] + e["draws"]
        e["scoreLo"], e["scoreHi"] = wilson(e["score"], n) if n else (None, None)   # 95% range of the score (win %)
        try:
            e["bestStep"] = int(r.get("best_step") or "")   # which checkpoint "best" was during this eval
        except ValueError:
            e["bestStep"] = None
        e["promoted"] = str(r.get("promoted", "")).strip().lower() == "true"
    return out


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


def read_events(rd: Path) -> list[dict]:
    """runs/<name>/events.jsonl: one {t, step, label, kind} per line (kind "change" or "incident"), appended by hand
    when the run's setup changes or something goes wrong. Lines without a label are skipped; an unknown kind counts
    as a change. The launcher's own "start" lines are left out (read_starts). Sorted by step (lines without one last),
    then time. A missing file means no events."""
    out = []
    for r in _jsonl(rd / "events.jsonl"):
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
        out.append({"t": t, "step": step, "label": str(r["label"]).strip(), "kind": kind})
    out.sort(key=lambda e: (e["step"] is None, e["step"] or 0, e["t"] or 0))
    return out[-MAX_EVENTS:]


def read_starts(rd: Path) -> list[dict]:
    """The launcher's start lines of events.jsonl (kind "start", one per launch: python/riftzero/launch.py
    record_start), oldest first: [{t, step, label, code: {commit, branch, dirty, diff, changed}}]."""
    out = []
    for r in _jsonl(rd / "events.jsonl"):
        if isinstance(r, dict) and r.get("kind") == "start":
            out.append({"t": r.get("t"), "step": r.get("step"), "label": str(r.get("label") or ""),
                        "code": r.get("code") if isinstance(r.get("code"), dict) else {}})
    return out


def _iso(s: str) -> float | None:
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def read_health(path: Path | None, now: float | None = None) -> dict:
    """The Health tile, from the newest line of the thermal guard's log. Always {"path", "exists", "limits"}; when a
    line parses also "guardT", "guardAge", "sensorsT", "sensorsAge", "running" (a line within GUARD_STALE_S),
    "sensorsStale", "temps": {ddr5, cpu, m2: {"c", "limit", "level": ok | warn | crit | unknown}} and "alert" (the
    guard's WARNING / LIMIT CROSSED text on its newest reading, or None). A sensor that reads 0 or blank is unknown:
    that is what the guard prints when it finds no such sensor."""
    now = time.time() if now is None else now
    path = Path(path) if path is not None else default_thermal_log()
    out: dict = {"path": str(path), "exists": path.is_file(), "limits": THERMAL_LIMITS}
    if not out["exists"]:
        return out
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - 8192))
            tail = f.read().decode("utf-8", errors="replace").splitlines()
    except OSError:
        out["exists"] = False
        return out
    parsed = [m for m in (_GUARD_LINE.match(line.strip()) for line in tail) if m and _iso(m.group(1)) is not None]
    if not parsed:
        return out
    newest = parsed[-1]
    gt, st = _iso(newest.group(1)), _iso(newest.group(2))
    temps = {}
    for key, raw in zip(("ddr5", "cpu", "m2"), newest.group(3, 4, 5)):
        c, lim = int(raw) if raw else 0, THERMAL_LIMITS[key]
        level = "unknown" if c <= 0 else "crit" if c >= lim else "warn" if c >= lim - THERMAL_WARN_MARGIN else "ok"
        temps[key] = {"c": c if c > 0 else None, "limit": lim, "level": level}
    alerts = [m.group(6).strip() for m in parsed if m.group(1) == newest.group(1) and m.group(6).strip()]
    out.update({"guardT": gt, "guardAge": now - gt, "sensorsT": st, "sensorsAge": now - st if st is not None else None,
                "running": now - gt < GUARD_STALE_S, "sensorsStale": st is None or now - st > SENSORS_STALE_S,
                "temps": temps, "alert": "; ".join(alerts) or None})
    return out


def _ema_last(vals: list[float], w: float = 0.9) -> float | None:
    """Last value of the page's debiased exponential smoothing (the charts' "smoothed" line)."""
    acc = wsum = 0.0
    for v in vals:
        acc, wsum = acc * w + (1 - w) * v, wsum * w + (1 - w)
    return acc / wsum if wsum else None


_Q_EVENT = re.compile(r"value ?target|valueTargetQ", re.I)


def value_summary(metrics: list[dict], value_target_q: float = 0.0, events: list[dict] | None = None) -> dict:
    """The "Value loss, unseen games" tile: the newest held-out measurement (held_v_mse / held_v_corr / held_pi_ce are
    logged at each checkpoint and repeated on the rows after it), the step it was first logged at, the previous
    measurement, the same for the new-games check ("fresh", fresh_*: the number the tile shows when present), and the
    smoothed training value loss for contrast.
    value_target_q: train.valueTargetQ from the run's config. When it is > 0 the training loss is measured against
    (1 - q) z + q * search value, an easier target, so it drops and can't be compared across the change; the
    held-out loss is always scored against z. "qSinceStep" is the newest events.jsonl line whose label names the value
    target ("value target" / "valueTargetQ"), or None if no such line exists."""
    def measured(prefix: str) -> list[dict]:   # one entry per measurement, i.e. wherever the logged value changes
        out: list[dict] = []
        for r in metrics:
            if r.get(f"{prefix}_v_mse") is None:
                continue
            if not out or out[-1]["v_mse"] != r[f"{prefix}_v_mse"]:
                out.append({"step": r.get("step"), "v_mse": r[f"{prefix}_v_mse"], "v_corr": r.get(f"{prefix}_v_corr"),
                            "pi_ce": r.get(f"{prefix}_pi_ce")})
        return out
    held, fresh = measured("held"), measured("fresh")
    train = [r["loss_value"] for r in metrics if r.get("loss_value") is not None]
    q_events = [e for e in events or [] if e.get("step") is not None and _Q_EVENT.search(e.get("label", ""))]
    return {"held": held[-1] if held else None, "heldPrev": held[-2] if len(held) > 1 else None,
            "heldCount": len(held), "fresh": fresh[-1] if fresh else None, "freshPrev": fresh[-2] if len(fresh) > 1 else None, "trainSmoothed": _ema_last(train), "floor": VALUE_FLOOR,
            "valueTargetQ": value_target_q, "qSinceStep": q_events[-1]["step"] if value_target_q and q_events else None}


def bot_summary(evals: list[dict], opponents: dict) -> dict:
    """The hero tile: the newest eval vs the rules bot (and the one before), plus the training games vs the bot over
    the last 24 h and 6 h (opponent_stats rows: rate, 95% lo / hi, games, W-L-D; None if the bot never played)."""
    ev = [e for e in evals if e["opponent"] == "bot"]
    by = (opponents.get("byOpponent") or {}).get("bot") or {}
    return {"eval": ev[-1] if ev else None, "evalPrev": ev[-2] if len(ev) > 1 else None,
            "training": by.get("24"), "training6": by.get("6")}


# Relative cost of one eval game per opponent (epyc-2, step 23,841, 8 processes: SearchAI 1.0; a net-vs-net game
# ~2.15; the rules bot ~0.78; searchai:strong ~1.6 = the bot game + 3.6x SearchAI's own share). Used only for opponents
# with no measured cost yet (a new line-up's first eval), scaled to the measured ones.
REL_COST = {"searchai": 1.0, "best": 2.15, "epyc2": 2.15, "anchor": 2.15, "panel": 2.15, "searchai:strong": 1.6, "bot": 0.78}


def _fill_costs(cost: dict, opps: list[str]) -> dict:
    """Per-opponent cost: measured where known, else REL_COST scaled by the measured opponents (median ratio)."""
    ratios = sorted(cost[o] / REL_COST[o] for o in cost if o in REL_COST and REL_COST[o] > 0)
    unit = ratios[len(ratios) // 2] if ratios else (1.0 if not cost else sorted(cost.values())[len(cost) // 2])
    return {o: cost[o] if o in cost else unit * REL_COST.get(o, 1.0) for o in opps}


def _opp_cost(rd: Path, before_step: int) -> dict:
    """Measured seconds per game for each eval opponent, from the newest finished eval with progress lines before
    `before_step` (best games cost about twice the others). Falls back to equal weights."""
    d = rd / "eval"
    for p in sorted(d.glob("progress-*.jsonl"), key=lambda q: int(q.stem.split("-")[1]), reverse=True):
        step = int(p.stem.split("-")[1])
        if step >= before_step:
            continue
        rows = _jsonl(p)
        start = next((r for r in rows if r.get("start")), None)
        if not start or not any(r.get("done") for r in rows):
            continue
        # per shard, a game's cost is the time since the shard's previous game (or the start)
        last: dict = {}
        cost: dict = {}
        for r in rows:
            if not r.get("game"):
                continue
            sh = r.get("shard", 0)
            prev = last.get(sh, start["t"])
            cost.setdefault(r["opp"], []).append(max(0.0, r["t"] - prev))
            last[sh] = r["t"]
        if cost:
            return {o: sum(v) / len(v) for o, v in cost.items()}
    return {}


def eval_schedule(rd: Path, cfg: dict, evals: list[dict], metrics: list[dict]) -> dict:
    """The "Next eval" tile: the eval in progress (games done, ETA from measured pace weighted by each opponent's
    measured cost per game) or, if none, which step is evaluated next and when the trainer gets there."""
    now = time.time()
    d = rd / "eval"
    every = int((cfg.get("train") or {}).get("ckptEverySteps") or 500) * int((cfg.get("eval") or {}).get("everyCheckpoints") or 3)
    out: dict = {"every": every}
    progs = sorted(d.glob("progress-*.jsonl"), key=lambda q: int(q.stem.split("-")[1])) if d.exists() else []
    steps_seen = [int(p.stem.split("-")[1]) for p in progs] + [e["step"] for e in evals]
    # the launcher pins ckpt/eval.pt for every eval it starts, finished or not: its next eval is that step + every
    try:
        steps_seen.append(int((rd / "ckpt" / "eval_step.txt").read_text().strip()))
    except (OSError, ValueError):
        pass
    for p in reversed(progs):
        step = int(p.stem.split("-")[1])
        rows = _jsonl(p)
        start = next((r for r in rows if r.get("start")), None)
        if not start or any(r.get("done") for r in rows) or (d / f"step-{step}.json").exists():
            continue
        last_t = max(r.get("t", 0) for r in rows)
        if now - last_t > 3 * 3600:      # no game finished for 3 h: killed or hung, not running
            continue
        opps, games = start.get("opponents") or [], int(start.get("games") or 0)
        per = {o: int((start.get("gamesByOpponent") or {}).get(o, games)) for o in opps}
        done = [r for r in rows if r.get("game")]
        by_opp = {o: sum(1 for r in done if r.get("opp") == o) for o in opps}
        cost = _opp_cost(rd, step)
        w = _fill_costs(cost, opps)
        total_w = sum(w[o] * per[o] for o in opps)
        done_w = sum(w[o] * by_opp[o] for o in opps)
        elapsed = now - start["t"]
        eta = elapsed * (total_w - done_w) / done_w if done_w > 0 else None
        out["running"] = {"step": step, "started": start["t"], "elapsed": elapsed, "done": len(done),
                          "total": sum(per.values()), "byOpponent": by_opp, "gamesPerOpponent": games, "gamesByOpponent": per,
                          "eta": eta, "weighted": bool(cost)}
        break
    last_step = max(steps_seen) if steps_seen else 0
    nxt = last_step + every if steps_seen else every
    out["nextStep"] = nxt
    cur = metrics[-1]["step"] if metrics else 0
    recent = [m for m in metrics if m.get("t") and m["t"] >= metrics[-1]["t"] - 3600] if metrics else []
    rate = (recent[-1]["step"] - recent[0]["step"]) / max(1.0, recent[-1]["t"] - recent[0]["t"]) * 3600 if len(recent) > 1 else None
    out["trainerStep"], out["stepsPerHour"] = cur, rate
    out["startsIn"] = max(0.0, (nxt - cur) / rate * 3600) if rate else None
    # how long the last finished eval took (progress lines), for "results about ... after it starts"
    for p in reversed(progs):
        rows = _jsonl(p)
        start = next((r for r in rows if r.get("start")), None)
        fin = next((r for r in rows if r.get("done")), None)
        if start and fin:
            out["lastDuration"] = fin["t"] - start["t"]
            break
    return out


# ---------- "How are we doing?" and the time charts (training games, behaviour): computed here, cached per run

BIN_H = 4                        # hours per bin on the time charts
TREND_MIN_GAMES = 30             # fewer decisive games than this: no trend
TREND_SKIP_S = 900               # games in the first 15 minutes after a change are left out of "since the change"
OPP_MIN_GAMES = 200              # a fixed opponent gets a line on the time chart from this many games
OPP_MIN_BIN = 20                 # ... and a point for bins with at least this many games
CKPT_STALE_S = 45 * 60           # trainer's newest checkpoint older than this while running: red
ERROR_RECENT_S = 6 * 3600        # engine errors in the last 6 h: red
SEARCHAI_KEYS = ("searchai", "searchai:strong", "searchai:4x")
# an events.jsonl label that starts a new eval series (evals before it can't be compared deal by deal)
_SERIES_EVENT = re.compile(r"eval series|dealSeed|rngPerGame", re.I)
_RES_ORDER = {"L": 0, "D": 1, "T": 1, "W": 2}


class _AppendCache:
    """Incremental reader of append-only JSONL files (runs/<name>/workers/wNNN-*.jsonl): per file it remembers the byte
    offset parsed so far and folds each new complete line into that file's own state (`fold(state, row)`). A file that
    shrank or was replaced is read again from the start. Only new bytes are read on each call."""

    def __init__(self, pattern: str, new, fold):
        self.pattern, self.new, self.fold = pattern, new, fold
        self.files: dict[str, list] = {}           # path -> [inode, offset, state]
        self.lock = threading.Lock()

    def states(self, d: Path) -> list:
        with self.lock:
            seen = set()
            for p in sorted(d.glob(self.pattern)) if d.exists() else []:
                try:
                    st = p.stat()
                except OSError:
                    continue
                key = str(p)
                seen.add(key)
                ent = self.files.get(key)
                if ent is None or ent[0] != st.st_ino or st.st_size < ent[1]:
                    ent = self.files[key] = [st.st_ino, 0, self.new()]
                if st.st_size <= ent[1]:
                    continue
                try:
                    with open(p, "rb") as f:
                        f.seek(ent[1])
                        data = f.read(st.st_size - ent[1])
                except OSError:
                    continue
                end = data.rfind(b"\n")
                if end < 0:
                    continue                           # only a line being written: wait for its newline
                for line in data[:end].split(b"\n"):
                    try:
                        r = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(r, dict):
                        self.fold(ent[2], r)
                ent[1] += end + 1
            for k in [k for k in self.files if k not in seen]:
                del self.files[k]
            return [e[2] for e in self.files.values()]


_CACHES: dict[tuple[str, str], _AppendCache] = {}
_CACHES_LOCK = threading.Lock()


def _cache(rd: Path, kind: str, pattern: str, new, fold) -> _AppendCache:
    with _CACHES_LOCK:
        key = (str(rd), kind)
        if key not in _CACHES:
            _CACHES[key] = _AppendCache(pattern, new, fold)
        return _CACHES[key]


def _fold_opp(rows: list, r: dict) -> None:
    t, res = r.get("t"), r.get("result")
    if isinstance(t, (int, float)) and res in ("win", "loss", "draw", "timeout"):
        rows.append((float(t), str(r.get("opp")), res))


def sign_test(better: int, worse: int) -> float:
    """Exact two-sided sign test: the chance of a split at least this uneven if each changed deal were a coin flip."""
    n = better + worse
    if n == 0:
        return 1.0
    k = min(better, worse)
    return min(1.0, 2 * sum(math.comb(n, i) for i in range(k + 1)) / 2 ** n)


def logistic_trend(rows: list[tuple[float, bool]]) -> dict | None:
    """Logistic fit win ~ a + b * hours over (t, won) pairs (tools/opp-trend.py): {n, rate, eloPerHour, z}; None with
    fewer than TREND_MIN_GAMES games or all of one result (no fit)."""
    n = len(rows)
    wins = sum(1 for _, y in rows if y)
    if n < TREND_MIN_GAMES or wins in (0, n):
        return None
    mx = sum(t for t, _ in rows) / n / 3600
    xs = [t / 3600 - mx for t, _ in rows]
    ys = [1.0 if y else 0.0 for _, y in rows]
    a = math.log(wins / (n - wins))
    b = 0.0
    h00 = h01 = h11 = 0.0
    for _ in range(50):
        g0 = g1 = h00 = h01 = h11 = 0.0
        for x, y in zip(xs, ys):
            u = a + b * x
            p = 1 / (1 + math.exp(-u)) if u > -700 else 0.0
            w = p * (1 - p)
            g0 += y - p
            g1 += (y - p) * x
            h00 += w
            h01 += w * x
            h11 += w * x * x
        det = h00 * h11 - h01 * h01
        if det <= 0:
            return None
        da, db = (h11 * g0 - h01 * g1) / det, (h00 * g1 - h01 * g0) / det
        a, b = a + da, b + db
        if abs(da) < 1e-9 and abs(db) < 1e-11:
            break
    det = h00 * h11 - h01 * h01
    se = math.sqrt(h00 / det) if det > 0 else float("inf")
    return {"n": n, "rate": wins / n, "eloPerHour": b * 400 / math.log(10), "z": b / se if se > 0 else 0.0}


def trend_words(z: float | None) -> str:
    if z is None:
        return "not enough games"
    return ("improving (confident)" if z >= 2 else "probably improving" if z >= 1 else "falling" if z <= -1 else "flat")


def _score_row(games: list[str]) -> dict:
    w = sum(1 for g in games if g == "win")
    l = sum(1 for g in games if g == "loss")
    n = len(games)
    rate = (w + 0.5 * (n - w - l)) / n if n else None
    lo, hi = wilson(rate, n) if n else (None, None)
    return {"games": n, "wins": w, "losses": l, "draws": n - w - l, "rate": rate, "lo": lo, "hi": hi}


def _last_change(events: list[dict]) -> dict | None:
    ch = [e for e in events or [] if e.get("kind") == "change" and e.get("t") is not None]
    return max(ch, key=lambda e: e["t"]) if ch else None


_TREND_MEMO: dict[str, tuple] = {}


def opponent_trend(rd: Path, events: list[dict] | None = None, now: float | None = None, bin_h: float = BIN_H) -> dict:
    """Training games against the fixed opponents over time, from workers/wNNN-opponents.jsonl (read incrementally):
    per opponent, BIN_H-hour bins aligned to the clock (score = (W + D/2) / games with its 95% Wilson range), the last
    4 h and 24 h, and a logistic trend in Elo/hour with its z score (decisive games only, as tools/opp-trend.py)
    over the whole run and since the newest change marker (skipping its first 15 minutes)."""
    now = time.time() if now is None else now
    states = _cache(rd, "opp", "w*-opponents.jsonl", list, _fold_opp).states(rd / "workers")
    rows = sorted(r for s in states for r in s)
    ch = _last_change(events)
    since_t = ch["t"] + TREND_SKIP_S if ch else None
    memo_key = (len(rows), rows[-1][0] if rows else None, since_t, int(now // 60), bin_h)
    memo = _TREND_MEMO.get(str(rd))
    if memo and memo[0] == memo_key:
        return memo[1]
    by: dict[str, list] = {}
    for t, opp, res in rows:
        by.setdefault(opp, []).append((t, res))
    out_by = {}
    w = bin_h * 3600
    for opp, rs in by.items():
        bins: dict[int, list[str]] = {}
        for t, res in rs:
            bins.setdefault(int(t // w), []).append(res)
        dec = [(t, res == "win") for t, res in rs if res in ("win", "loss")]
        out_by[opp] = {
            "games": len(rs),
            "bins": [{"t": k * w, **_score_row(v)} for k, v in sorted(bins.items())],
            "last4": _score_row([res for t, res in rs if t >= now - 4 * 3600]),
            "last24": _score_row([res for t, res in rs if t >= now - 24 * 3600]),
            "trendAll": logistic_trend(dec),
            "trendSince": logistic_trend([d for d in dec if d[0] >= since_t]) if since_t is not None else None,
        }
    order = {k: i for i, k in enumerate(FIXED_OPPONENTS)}
    out = {"binHours": bin_h, "t0": rows[0][0] if rows else None,
           "since": {"t": ch["t"], "step": ch.get("step"), "label": ch["label"]} if ch else None,
           "byOpponent": dict(sorted(out_by.items(), key=lambda kv: order.get(kv[0], 99)))}
    _TREND_MEMO[str(rd)] = (memo_key, out)
    return out


def _eval_per_game(rd: Path, step: int, opponent: str) -> dict | None:
    """Game → result of one opponent in one eval, keyed so that two evals share a key only for the same deal and seat:
    the game number k on the fixed deals (the same deals at every eval), and ("deal", number, seat) on the panel,
    whose deals change from eval to eval (tools/train-eval.ts perGame.deal)."""
    res = _json(rd / "eval" / f"step-{step}.json") or {}
    for r in res.get("results", []):
        if r.get("opponent") == opponent and isinstance(r.get("perGame"), list):
            panel = r.get("schedule") == "panel"
            return {(("deal", g.get("deal"), g["k"] % 2) if panel else g["k"]): g.get("result")
                    for g in r["perGame"] if isinstance(g, dict) and "k" in g}
    return None


def deal_flips(cur: dict | None, prev: dict | None) -> dict | None:
    """Deal-by-deal comparison of two evals on the same deals (perGame keyed by k): better = deals the newer eval won
    (or drew) that the older one did worse on, worse = the reverse; p = exact two-sided sign test."""
    if not cur or not prev:
        return None
    ks = [k for k in cur if k in prev and cur[k] in _RES_ORDER and prev[k] in _RES_ORDER]
    if not ks:
        return None
    better = sum(1 for k in ks if _RES_ORDER[cur[k]] > _RES_ORDER[prev[k]])
    worse = sum(1 for k in ks if _RES_ORDER[cur[k]] < _RES_ORDER[prev[k]])
    return {"deals": len(ks), "better": better, "worse": worse, "p": sign_test(better, worse)}


def eval_series_start(events: list[dict], up_to_step: int | None = None) -> int:
    """First step of the current eval series: the newest change marker that names a new eval series, fixed deals or
    per-game rng (label matching "eval series", "dealSeed" or "rngPerGame"), at or before `up_to_step`; else 0."""
    st = [e["step"] for e in events or [] if e.get("step") is not None and _SERIES_EVENT.search(e.get("label", ""))
          and (up_to_step is None or e["step"] <= up_to_step)]
    return max(st) if st else 0


def strength_glance(rd: Path, evals: list[dict], events: list[dict]) -> dict:
    """Per SearchAI-type opponent present: the latest eval (score, Elo, W-L-D), the previous and the best eval of the
    current series, and deal-by-deal flips with a sign test against both."""
    out: dict = {}
    if not evals:
        return {"seriesFrom": 0, "byOpponent": out}
    series = eval_series_start(events, max(e["step"] for e in evals))
    keep = ("step", "score", "elo", "lo", "hi", "wins", "losses", "draws", "games")
    for key in SEARCHAI_KEYS:
        ev = [e for e in evals if e["opponent"] == key]
        if not ev:
            continue
        cur = ev[-1]
        ser = [e for e in ev if e["step"] >= series]
        prev = ser[-2] if len(ser) > 1 and ser[-1] is cur else None
        best = max(ser, key=lambda e: (e["score"], -e["step"])) if ser else None
        pg = _eval_per_game(rd, cur["step"], key)
        o = {"latest": {k: cur.get(k) for k in keep}, "inSeries": cur["step"] >= series, "seriesEvals": len(ser),
             "prev": {k: prev.get(k) for k in keep} if prev else None,
             "best": {k: best.get(k) for k in keep} if best else None,
             "vsPrev": deal_flips(pg, _eval_per_game(rd, prev["step"], key)) if prev else None,
             "vsBest": deal_flips(pg, _eval_per_game(rd, best["step"], key)) if best and best is not cur else None}
        out[key] = o
    return {"seriesFrom": series, "byOpponent": out}


# ---------- the eval files themselves (the deck panel, the drift alarm, the code version), each read once

DRIFT_WINDOW = 17        # evals in the rolling average: 25,000 steps at one eval per 1,500
DRIFT_SLACK = 0.5        # the CUSUM's allowance per eval, in standard deviations of one eval
DRIFT_LIMIT = 5.0        # alarm when the CUSUM passes this many standard deviations
DRIFT_MIN_REF = 8        # evals a series needs before a change marker to give a reference level
DRIFT_SD_EVALS = 4 * DRIFT_WINDOW   # evals before the marker that the noise estimate looks at
PANEL_WINDOWS_H = (48, 168)         # the deck table's windows: the review's 48 h gate, and a week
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
        for p in d.glob("step-*.json") if d.exists() else []:
            try:
                st = p.stat()
            except OSError:
                continue
            key = str(p)
            seen.add(key)
            ent = _EVAL_FILES.get(key)
            if ent is None or ent[0] != st.st_mtime_ns or ent[1] != st.st_size:
                ent = _EVAL_FILES[key] = (st.st_mtime_ns, st.st_size, _eval_file_summary(p))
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
        o["byDeck"] = {dk: {k: _tally([g for t, g in rows if g[0] == dk and a <= t < b]) for k, (a, b) in spans.items()}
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


def health_glance(rd: Path, status: dict | None, health: dict, running: bool, now: float | None = None) -> dict:
    """Engine errors (count, newest, in the last ERROR_RECENT_S), workers alive, the trainer's newest checkpoint age,
    DDR5 and the thermal guard, and a level: crit (errors recently, checkpoint older than CKPT_STALE_S while running,
    a temperature at its limit), warn (workers down, guard not running, a temperature near its limit, old errors) or
    ok; "stopped" when the run isn't running."""
    now = time.time() if now is None else now
    st = status or {}
    n_err, newest, recent = 0, None, 0
    for p in sorted((rd / "errors").glob("*.jsonl")) if (rd / "errors").exists() else []:
        try:
            mt = p.stat().st_mtime
        except OSError:
            continue
        for r in _jsonl(p):
            n_err += 1
            t = r.get("t") if isinstance(r, dict) else None
            t = (t / 1000 if t > 1e11 else t) if isinstance(t, (int, float)) else mt     # workers write ms
            newest = t if newest is None else max(newest, t)
            recent += now - t < ERROR_RECENT_S
    ck = None
    cd = rd / "ckpt"
    if cd.exists():
        for p in cd.glob("step_*.pt"):
            try:
                ck = max(ck or 0.0, p.stat().st_mtime)
            except OSError:
                pass
    temps = health.get("temps") or {}
    levels = [v.get("level") for v in temps.values()]
    reasons: list[str] = []
    crit = warn = False
    if recent:
        crit = True
        reasons.append("engine errors in the last 6 h")
    if running and ck is not None and now - ck > CKPT_STALE_S:
        crit = True
        reasons.append("no new checkpoint for 45 min")
    if "crit" in levels:
        crit = True
        reasons.append("a temperature at its limit")
    if st.get("workers") and (st.get("workersAlive") or 0) < st["workers"]:
        warn = True
        reasons.append("workers down")
    if health.get("exists") and running and (not health.get("running") or health.get("sensorsStale")):
        warn = True
        reasons.append("thermal guard not running")
    if "warn" in levels:
        warn = True
        reasons.append("a temperature near its limit")
    if n_err and not recent:
        warn = True
    return {"errors": n_err, "errorsRecent": recent, "newestError": newest, "ckptT": ck,
            "ckptAge": now - ck if ck is not None else None, "workers": st.get("workers"),
            "workersAlive": st.get("workersAlive"), "ddr5": (temps.get("ddr5") or {}).get("c"),
            "guardRunning": health.get("running") if health.get("exists") and "running" in health else None,
            "level": "crit" if crit else "warn" if warn else "ok" if running else "stopped", "reasons": reasons}


# ---------- behaviour telemetry (workers/wNNN-behaviour.jsonl, src/ai/selfplay/telemetry.ts)

_BEH_FIELDS = ("seats", "fd", "fdConq", "azir8", "azir8n", "other8", "other8n", "mordSeats", "mordAdds", "mordRes",
               "mordUnspent", "glOffered", "glAccepted")


def _fold_beh(state: dict, g: dict) -> None:
    """One game line into per-(clock bin, player) sums: state[(bin, who)] = [_BEH_FIELDS...]."""
    t = g.get("t")
    if g.get("status") == "error" or not isinstance(t, (int, float)):
        return
    b = int(t // (BIN_H * 3600))
    for s in g.get("seats") or []:
        if not isinstance(s, dict):
            continue
        a = state.setdefault((b, str(s.get("who"))), [0] * len(_BEH_FIELDS))
        a[0] += 1
        fd = (s.get("attacks") or {}).get("fd") or [0, 0, 0, 0]
        a[1] += fd[0]
        a[2] += fd[1]
        deck, rbt = str(s.get("deck") or ""), s.get("runesByTurn") or []
        if len(rbt) >= 8:
            if "azir" in deck:
                a[3] += rbt[7]
                a[4] += 1
            else:
                a[5] += rbt[7]
                a[6] += 1
        if "mordekaiser" in deck:
            a[7] += 1
            a[8] += sum((s.get("adds") or {}).values())
            a[9] += s.get("addRes") or 0
            a[10] += s.get("addUnspent") or 0
        gl = (s.get("may") or {}).get("Gloomist")
        if gl:
            a[11] += gl[0]
            a[12] += gl[1]


BEH_MIN = {"seats": 20, "fd": 10, "azir8n": 10, "other8n": 10, "mordSeats": 10, "mordRes": 10, "glOffered": 10}


def behaviour_rates(a: dict) -> dict:
    """Rates from one bin's sums (None where too few cases, BEH_MIN): fdPerGame, fdConquer, azirRunes8, otherRunes8,
    mordAddsPerGame, mordUnspent, gloomistAccept, plus the counts behind them."""
    def r(num, den, key):
        return a[num] / a[den] if a[den] >= BEH_MIN.get(key, 1) else None
    return {"seats": a["seats"], "fdPerGame": r("fd", "seats", "seats"), "fdConquer": r("fdConq", "fd", "fd"), "fdMoves": a["fd"],
            "azirRunes8": r("azir8", "azir8n", "azir8n"), "azirN": a["azir8n"],
            "otherRunes8": r("other8", "other8n", "other8n"), "otherN": a["other8n"],
            "mordAddsPerGame": r("mordAdds", "mordSeats", "mordSeats"), "mordN": a["mordSeats"],
            "mordUnspent": r("mordUnspent", "mordRes", "mordRes"), "mordRes": a["mordRes"],
            "gloomistAccept": r("glAccepted", "glOffered", "glOffered"), "gloomistN": a["glOffered"]}


def behaviour_summary(rd: Path, players=("nn", "searchai")) -> dict | None:
    """Behaviour rates per BIN_H-hour clock bin for the net's seats ("nn") and SearchAI's seats, summed over every
    worker's behaviour file (read incrementally). None when the run has no behaviour files."""
    d = rd / "workers"
    if not d.exists() or not any(d.glob("w*-behaviour.jsonl")):
        return None
    states = _cache(rd, "beh", "w*-behaviour.jsonl", dict, _fold_beh).states(d)
    tot: dict[tuple, list] = {}
    for s in states:
        for k, v in list(s.items()):
            acc = tot.setdefault(k, [0] * len(_BEH_FIELDS))
            for i, x in enumerate(v):
                acc[i] += x
    w = BIN_H * 3600
    bins = sorted({b for b, _ in tot})
    out_bins = []
    for b in bins:
        row = {"t": b * w}
        for who in players:
            if (b, who) in tot:
                row[who] = behaviour_rates(dict(zip(_BEH_FIELDS, tot[(b, who)])))
        out_bins.append(row)
    return {"binHours": BIN_H, "bins": out_bins}


def collect(rd: Path, thermal_log: Path | None = None) -> dict:
    """Everything the page shows, as one JSON document. thermal_log: the guard's log (default ~/thermal-guard.log)."""
    cfg = _json(rd / "config.json") or {}
    resolved = _json(rd / "resolved.json") or {}
    evals = read_evals(rd)
    latest = None
    if evals:
        step = evals[-1]["step"]
        res = _json(rd / "eval" / f"step-{step}.json") or {}
        latest = {"step": step, "byOpponent": {r["opponent"]: r.get("byMatchup") or {} for r in res.get("results", [])}}
    servers = []
    for p in sorted((rd / "servers").glob("s*.json")) if (rd / "servers").exists() else []:
        s = _json(p)
        if s:
            servers.append({"port": p.stem[1:], "avgBatch": s.get("avgBatch"), "requests": s.get("requests"),
                            "step": s.get("step"), "clients": s.get("clients"), "gpuMem": s.get("gpuMem"),
                            "slots": sorted(int(k) for k in (s.get("slotSteps") or {}) if str(k).isdigit())})
    errs = sorted((rd / "errors").glob("*.jsonl")) if (rd / "errors").exists() else []
    n_err = 0
    for p in errs:
        with open(p, encoding="utf-8", errors="replace") as f:
            n_err += sum(1 for _ in f)
    tr, ev = cfg.get("train", {}), cfg.get("eval", {})
    metrics = read_metrics(rd)
    opponents = {**opponent_stats(rd), "weights": (resolved.get("opponents") or {}).get("weights")}
    events = read_events(rd)
    eval_files = read_eval_files(rd)
    status, health, running = _json(rd / "status.json"), read_health(thermal_log), (rd / "run.pid").exists()
    try:
        q = float(tr.get("valueTargetQ") or 0.0)
    except (TypeError, ValueError):
        q = 0.0
    return {
        "run": rd.name, "now": time.time(), "running": running, "status": status,
        "decks": [Path(p).stem for p in (resolved.get("decks") or {}).get("pool", [])],
        "config": {"ckptEverySteps": tr.get("ckptEverySteps"), "evalEveryCheckpoints": ev.get("everyCheckpoints"),
                   "minPositions": tr.get("minPositions"), "gamesPerOpponent": ev.get("gamesPerOpponent"),
                   "modelSize": (cfg.get("model") or {}).get("size")},
        "metrics": metrics, "evals": evals, "evalLatest": latest,
        "evalSchedule": eval_schedule(rd, cfg, evals, metrics),
        "matchups": selfplay_matchups(rd), "servers": servers, "errorGames": n_err,
        "opponents": opponents, "events": events, "health": health,
        "valueSummary": value_summary(metrics, q, events), "botSummary": bot_summary(evals, opponents),
        "glance": {"strength": strength_glance(rd, evals, events), "trend": opponent_trend(rd, events),
                   "health": health_glance(rd, status, health, bool(running and (status or {}).get("state") == "running"))},
        "behaviour": behaviour_summary(rd),
        # from the eval files: the deck panel (None without one), the rolling averages and drift alarms, the code version
        "panel": panel_summary(eval_files), "drift": drift_summary(evals, events, eval_files),
        "code": code_summary(rd, eval_files),
    }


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
    its run directories (only names list_runs returns are accepted), default the newest running run."""
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            path, _, query = self.path.partition("?")
            if path in ("/", "/index.html"):
                body, ctype = PAGE.read_bytes(), "text/html; charset=utf-8"
            elif path == "/api/data":
                if rd is not None:
                    target, runs = rd, [{"name": rd.name, "running": (rd / "run.pid").exists(), "updated": 0}]
                else:
                    runs = list_runs(runs_root)
                    want = parse_qs(query).get("run", [None])[0]
                    names = [r["name"] for r in runs]
                    name = want if want in names else default_run(runs_root)
                    if name is None:
                        self.send_error(404, "no runs")
                        return
                    target = runs_root / name
                body = json.dumps({**collect(target, thermal_log), "runs": runs, "fixed": rd is not None}).encode("utf-8")
                ctype = "application/json"
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", ctype)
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
    ap.add_argument("--thermal-log", default=None, help="thermal guard log for the Health tile (default $HOME/thermal-guard.log)")
    a = ap.parse_args(argv)
    a.config_given = a.config is not None
    thermal = Path(a.thermal_log).expanduser() if a.thermal_log else None
    if a.run or a.config_given:
        rd, root = (Path(a.run).resolve() if a.run else run_dir(load_config(a.config))), None
    else:
        rd, root = None, Path(a.runs_root).resolve()
    srv = ThreadingHTTPServer((a.host, a.port), make_handler(rd, thermal, root))
    # the first read of the workers' opponent and behaviour files is the slow one: do it now, not on the first page load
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
