"""The "press start" launcher: runs a whole training run from one config file. Cross-platform (Linux, WSL2, Windows).

    python -m riftzero.launch --config config/train.yaml [--name my-run] [--duration 3600] [--backend mock]
                              [--workers 8] [--set train.lr=1e-4 --set search.fullSims=32]

Starts, in order: schema export (node tools/train-schema.ts) → trainer (python -m riftzero.train; writes the first
checkpoint) → inference server(s) (python -m riftzero.infer_server, one per GPU × inference.serversPerGpu) → self-play
workers (node src/ai/selfplay/worker.ts). Then it supervises: restarts crashed workers, runs evaluation matches every
eval.everyCheckpoints checkpoints (node tools/train-eval.ts → elo.csv), writes runs/<name>/status.json.
Stop: Ctrl-C here, or `python -m riftzero.stop --run runs/<name>` from another terminal (creates runs/<name>/STOP; every
process finishes cleanly and the trainer saves a final checkpoint). Starting again with the same run name resumes.
Logs: runs/<name>/logs/*.log.
Every start appends one line to runs/<name>/events.jsonl (kind "start") with the code version the run starts from
(the checkout's commit, and whether tracked files differ from it; riftzero/version.py) and the step it resumes at.
Every child gets RIFTFORGE_SCHEMA = encoder.schema (default 1). With eval.anchor set, the file is copied once to
ckpt/anchor.pt (served as slot 3, eval opponent `epyc2`) and never rewritten while the run lives; eval.panel.net
likewise to ckpt/panel.pt (slot 4, eval opponent `panel`).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

import yaml

from . import checkpoints as _ck
from .checkpoints import ckpt_dir, list_steps, pin_eval
from .config import ANCHOR_OPPONENTS, PANEL_OPPONENT, REPO_ROOT, encoder_schema, load_config, ts_loader, write_resolved
from .elo import record_eval
from .version import code_label, code_version


def _scalar(v: str):
    """--set values: YAML parsing, plus numbers YAML 1.1 leaves as strings (1e-4, 2e3, .5e1)."""
    x = yaml.safe_load(v)
    if isinstance(x, str):
        for conv in (int, float):
            try:
                return conv(x)
            except ValueError:
                pass
    return x


def parse_set(items: list[str]) -> dict:
    out: dict = {}
    for it in items or []:
        k, _, v = it.partition("=")
        cur = out
        parts = k.split(".")
        for p in parts[:-1]:
            cur = cur.setdefault(p, {})
        cur[parts[-1]] = _scalar(v)
    return out


class Child:
    def __init__(self, name: str, cmd: list[str], log: Path, env: dict):
        self.name, self.cmd, self.log_path, self.env = name, cmd, log, env
        self.proc: subprocess.Popen | None = None
        self.restarts: list[float] = []
        self.started = 0.0
        self.log = None

    def start(self):
        self.log_path.parent.mkdir(parents=True, exist_ok=True)
        self.log = open(self.log_path, "a", encoding="utf-8", errors="replace")
        self.log.write(f"\n===== start {time.strftime('%Y-%m-%d %H:%M:%S')}: {' '.join(self.cmd)}\n"); self.log.flush()
        # own process group: Ctrl-C reaches only the launcher, which then stops everything in order (STOP file)
        kw = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == "nt" else {"start_new_session": True}
        self.proc = subprocess.Popen(self.cmd, cwd=str(REPO_ROOT), stdout=self.log, stderr=subprocess.STDOUT, env=self.env, **kw)
        self.started = time.time()

    def alive(self) -> bool:
        return self.proc is not None and self.proc.poll() is None

    def code(self):
        return None if self.proc is None else self.proc.poll()

    def terminate(self):
        if self.alive():
            try:
                self.proc.terminate()
            except OSError:
                pass

    def kill(self):
        if self.alive():
            try:
                self.proc.kill()
            except OSError:
                pass

    def tail(self, n: int = 25) -> str:
        try:
            lines = self.log_path.read_text(encoding="utf-8", errors="replace").splitlines()
            return "\n".join(lines[-n:])
        except OSError:
            return ""


def port_free(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind((host, port))
            return True
        except OSError:
            return False


def port_open(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.5)
        return s.connect_ex((host, port)) == 0


def servers_serving(run_dir: Path, ports: list[int], slot: int, step: int) -> bool:
    """Every inference server's stats file reports `slot` loaded with the weights of `step`."""
    for port in ports:
        try:
            st = json.loads((Path(run_dir) / "servers" / f"s{port}.json").read_text())
        except (OSError, ValueError):
            return False
        if int(st.get("slotSteps", {}).get(str(slot), -1)) != step:
            return False
    return True


def servers_loaded(run_dir: Path, ports: list[int], slot: int) -> bool:
    """Every inference server's stats file reports a model loaded in `slot` (any step)."""
    for port in ports:
        try:
            st = json.loads((Path(run_dir) / "servers" / f"s{port}.json").read_text())
        except (OSError, ValueError):
            return False
        if str(slot) not in (st.get("slotSteps") or {}):
            return False
    return True


def _sha256(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


ANCHOR_SLOT = 3   # torch_backend.py / mock_backend.py SLOT_FILES (3, "anchor.pt"); src/ai/selfplay/client.ts SLOT_ANCHOR
PANEL_SLOT = 4    # SLOT_FILES (4, "panel.pt"); client.ts SLOT_PANEL: the second frozen eval net (eval.panel.net)
FROZEN = {"anchor": ("anchor.pt", "eval.anchor", ANCHOR_SLOT), "panel": ("panel.pt", "eval.panel.net", PANEL_SLOT)}


def install_frozen(run_dir: Path, src: str, which: str = "anchor") -> str:
    """A frozen eval opponent → ckpt/<file>, once per run (`which`: anchor = eval.anchor → anchor.pt, slot 3; panel =
    eval.panel.net → panel.pt, slot 4). It is the run's fixed yardstick, so an installed one is never replaced (the
    servers load it once; their mtime check would pick up a rewrite). Refuses (SystemExit) when the source is missing
    on first install, or differs from the installed file. Writes ckpt/<name>.json {source, sha256, copied}. Returns a
    line for the launch log."""
    fname, key, slot = FROZEN[which]
    dst = ckpt_dir(run_dir) / fname
    sp = Path(src).expanduser()
    if not sp.is_absolute():
        sp = REPO_ROOT / sp
    if dst.exists():
        h = _sha256(dst)
        if sp.is_file() and _sha256(sp) != h:
            raise SystemExit(f"{key} {sp} differs from the installed {dst} (sha256 {h[:12]}). The {which} is fixed for "
                             f"the life of a run; to change it on purpose, delete {dst} (that starts a new {which} series: mark "
                             f"it in events.jsonl)")
        return f"{which}: keeping ckpt/{fname} (sha256 {h[:12]}), slot {slot}"
    if not sp.is_file():
        raise SystemExit(f"{key} {sp} not found" + (" (epyc-3: run the surgery first, docs/ai/epyc-3-spec.md §7.2)" if which == "anchor" else ""))
    h = _sha256(sp)
    # the copy itself: checkpoints.install_frozen (the servers' side of the slot); same rules
    try:
        _ck.install_frozen(run_dir, sp, fname, key)
    except (OSError, RuntimeError) as e:
        raise SystemExit(f"{key}: {e}") from e
    (dst.with_name(f"{which}.json")).write_text(json.dumps({"source": str(sp), "sha256": h, "copied": time.time()}, indent=1))
    return f"{which}: copied {sp} -> ckpt/{fname} (sha256 {h[:12]}), slot {slot}"


def install_anchor(run_dir: Path, src: str) -> str:
    """eval.anchor → ckpt/anchor.pt (install_frozen)."""
    return install_frozen(run_dir, src, "anchor")


def check_frozen_schema(run_dir: Path, which: str = "anchor") -> str | None:
    """The servers refuse a checkpoint whose schema differs from the run's (torch_backend._load); check the frozen net
    here so a wrong file stops the launch with a clear message instead of a server crash loop. Also notes the net's
    step in ckpt/<name>.json (tools/train-eval.ts copies that file into every eval result). Needs torch (skipped
    without)."""
    fname, key, _slot = FROZEN[which]
    try:
        import torch  # noqa: PLC0415 (the mock backend runs without torch)
    except ImportError:
        return None
    ck = torch.load(ckpt_dir(run_dir) / fname, map_location="cpu", weights_only=False)
    run_hash = int(json.loads((Path(run_dir) / "schema.json").read_text())["schemaHash"])
    if int(ck.get("schema_hash", -1)) != run_hash:
        raise SystemExit(f"ckpt/{fname} has schema {ck.get('schema_hash')} but the run's schema is {run_hash}: {key} "
                         f"must be a checkpoint of this schema"
                         + (" (epyc-3: the surgered file, not epyc-2's own step_N.pt)" if which == "anchor" else ""))
    meta_p = ckpt_dir(run_dir) / f"{which}.json"
    sur = ck.get("surgery") or {}
    # A surgered file says step 0; the step worth noting is the one its weights were trained to (the dashboard, the
    # digest and tools/state.py name the panel net by it: "frozen step-199,500 net", also once it is carried to a wider
    # schema). Only the panel: the anchor is named by its role, and its note stays what earlier runs wrote.
    noted = sur.get("from_step") if which == "panel" and sur.get("from_step") is not None else ck.get("step")
    try:
        meta = json.loads(meta_p.read_text())
        if meta.get("step") != noted:
            meta_p.write_text(json.dumps({**meta, "step": noted}, indent=1))
    except (OSError, ValueError):
        pass
    return f"{which}: step {ck.get('step')}" + (f", surgered from {sur.get('from')} (step {sur.get('from_step')})" if sur else "")


def check_anchor_schema(run_dir: Path) -> str | None:
    return check_frozen_schema(run_dir, "anchor")


def find_node() -> str:
    node = shutil.which("node") or shutil.which("node.exe")
    if not node:
        raise SystemExit("node not found on PATH. Run scripts/setup.sh (or setup.ps1) first.")
    if not (REPO_ROOT / "node_modules" / "tsx").exists():
        raise SystemExit("node_modules/tsx missing. Run `npm install` (scripts/setup.sh does it).")
    return node


class Launcher:
    def __init__(self, cfg: dict, args):
        self.cfg, self.args = cfg, args
        self.r = write_resolved(cfg)
        self.rd = Path(self.r["runDir"])
        self.logs = self.rd / "logs"
        self.node = find_node()
        self.py = sys.executable
        self.env = dict(os.environ, PYTHONPATH=str(REPO_ROOT / "python") + os.pathsep + os.environ.get("PYTHONPATH", ""),
                        RIFTFORGE_ROOT=str(REPO_ROOT), PYTHONUNBUFFERED="1")
        # encoder schema for every child (workers, schema export, evals, trainer, servers); src/ai/encode reads it once
        self.schema_version = encoder_schema(cfg)
        self.env["RIFTFORGE_SCHEMA"] = str(self.schema_version)
        self.ts_loader = ts_loader(cfg)
        self.anchor_eval = any(o in ANCHOR_OPPONENTS for o in cfg["eval"]["opponents"] or [])
        self.panel_eval = PANEL_OPPONENT in (cfg["eval"]["opponents"] or [])
        self.backend = cfg["inference"]["backend"]
        self.trainer: Child | None = None
        self.servers: list[Child] = []
        self.workers: list[Child] = []
        self.eval: Child | None = None
        self.eval_step = None
        self.last_eval_step = -1
        self.eval_pending: dict | None = None   # {"step", "since"}: eval.pt pinned, waiting for the servers to load it
        self.server_restarts: list[float] = []
        self.stopping = False
        self.reason = ""
        self.t0 = time.time()
        self.prev_games = (time.time(), 0)
        self.rate = 0.0

    def node_cmd(self, script: str, *a) -> list[str]:
        # harness.tsLoader: "fast" = tools/ts-fast.mjs (tsx's transform without the keepNames wrapper), else tsx
        loader = (REPO_ROOT / "tools" / "ts-fast.mjs").as_uri() if self.ts_loader == "fast" else "tsx"
        return [self.node, "--import", loader, str(REPO_ROOT / script), *[str(x) for x in a]]

    def say(self, msg: str):
        line = f"[launch {time.strftime('%H:%M:%S')}] {msg}"
        print(line, flush=True)
        with open(self.logs / "launch.log", "a", encoding="utf-8") as f:
            f.write(line + "\n")

    def record_start(self) -> dict:
        """Append this start to events.jsonl: {t, step, kind: "start", label, code, config}. `step` is the newest
        checkpoint (where the trainer resumes), 0 for a new run. Returns the line. Never stops a launch."""
        steps = list_steps(self.rd) if (self.rd / "ckpt").exists() else []
        code = code_version()
        ev = {"t": time.time(), "step": steps[-1] if steps else 0, "kind": "start", "label": f"start: code {code_label(code)}",
              "code": code, "config": str(self.args.config), "backend": self.backend}
        try:
            with open(self.rd / "events.jsonl", "a", encoding="utf-8") as f:
                f.write(json.dumps(ev) + "\n")
        except OSError as e:
            self.say(f"could not write the start line to events.jsonl: {e}")
        return ev

    def abort(self, why: str, child: Child | None = None):
        self.say(f"ABORT: {why}")
        if child:
            print(f"----- last lines of {child.log_path} -----\n{child.tail()}\n-----", flush=True)
        self.reason = f"ABORT: {why}"
        self.stopping = True

    # ------------------------------------------------------------------ startup
    def start(self):
        self.logs.mkdir(parents=True, exist_ok=True)
        stop_file = self.rd / "STOP"
        if stop_file.exists():
            stop_file.unlink()
        (self.rd / "run.pid").write_text(json.dumps({"pid": os.getpid(), "started": time.time(), "config": str(self.args.config)}))
        self.say(f"run {self.r['runName']} in {self.rd}")
        self.say(f"{self.record_start()['label']} (recorded in events.jsonl)")
        self.say(f"{self.r['workers']['count']} workers x {self.r['workers']['concurrentGames']} games, env {self.r['env']['kind']}, "
                 f"backend {self.backend}, servers on ports {self.r['servers']['ports']}")
        ow = self.r["opponents"]["weights"]
        if ow["self"] < 1:
            self.say("self-play opponents: " + ", ".join(f"{k} {100 * v:.1f}%" for k, v in ow.items() if v > 0))
        out = subprocess.run(self.node_cmd("tools/train-schema.ts", "--out", self.rd), cwd=str(REPO_ROOT), env=self.env,
                             capture_output=True, text=True)
        if out.returncode != 0:
            hint = ("\n(harness.tsLoader: fast needs Node 22.15 or newer for node:module registerHooks; "
                    "set it back to tsx if this Node is older)" if self.ts_loader == "fast" else "")
            raise SystemExit(f"schema export failed:\n{out.stdout}\n{out.stderr}{hint}")
        self.say(f"encoder schema {out.stdout.strip()} (RIFTFORGE_SCHEMA={self.schema_version})")
        if self.ts_loader != "tsx":
            self.say(f"Node children load TypeScript with tools/ts-fast.mjs (harness.tsLoader: {self.ts_loader})")
        if self.cfg["eval"].get("anchor"):
            self.say(install_anchor(self.rd, self.cfg["eval"]["anchor"]))
            if self.backend != "mock":
                msg = check_anchor_schema(self.rd)
                if msg:
                    self.say(msg)
        if (self.cfg["eval"].get("panel") or {}).get("net"):   # the second frozen net: evals only (slot 4)
            self.say(install_frozen(self.rd, self.cfg["eval"]["panel"]["net"], "panel"))
            if self.backend != "mock":
                msg = check_frozen_schema(self.rd, "panel")
                if msg:
                    self.say(msg)
        host = self.r["servers"]["host"]
        for p in self.r["servers"]["ports"]:
            if not port_free(host, p):
                raise SystemExit(f"port {p} is in use (another run still active? `python -m riftzero.status`), or set inference.basePort")

        if self.backend != "mock":
            self.trainer = Child("trainer", [self.py, "-m", "riftzero.train", "--run", str(self.rd)], self.logs / "trainer.log", self.env)
            self.trainer.start()
            self.say("trainer started; waiting for the first checkpoint")
            t = time.time()
            while not (self.rd / "ckpt" / "latest.pt").exists():
                if not self.trainer.alive():
                    self.abort("trainer exited during startup", self.trainer); return
                if time.time() - t > 900:
                    self.abort("no checkpoint after 15 minutes", self.trainer); return
                time.sleep(1)

        gpus = self.cfg["inference"]["gpus"] or [0]
        per = int(self.cfg["inference"].get("serversPerGpu", 1))
        for i, port in enumerate(self.r["servers"]["ports"]):
            gpu = gpus[(i // per) % len(gpus)]
            cmd = [self.py, "-m", "riftzero.infer_server", "--run", str(self.rd), "--port", str(port), "--gpu", str(gpu), "--backend", self.backend]
            c = Child(f"server-{port}", cmd, self.logs / f"server-{port}.log", self.env)
            c.start()
            self.servers.append(c)
        t = time.time()
        for c, port in zip(self.servers, self.r["servers"]["ports"]):
            while not port_open(host, port):
                if not c.alive():
                    self.abort(f"inference server on {port} exited during startup", c); return
                if time.time() - t > 600:
                    self.abort(f"inference server on {port} not listening after 10 minutes", c); return
                time.sleep(0.5)
        self.say(f"{len(self.servers)} inference server(s) up")

        for i in range(self.r["workers"]["count"]):
            port = self.r["servers"]["ports"][i % len(self.r["servers"]["ports"])]
            c = Child(f"worker-{i}", self.node_cmd("src/ai/selfplay/worker.ts", "--run", self.rd, "--id", i, "--port", port),
                      self.logs / f"worker-{i:03d}.log", self.env)
            c.start()
            self.workers.append(c)
        self.say(f"{len(self.workers)} self-play workers started. Stop with Ctrl-C or `python -m riftzero.stop --run {self.rd}`")

    # ------------------------------------------------------------------ supervision
    def supervise(self):
        last_status = 0.0
        while not self.stopping:
            time.sleep(2)
            if (self.rd / "STOP").exists():
                self.reason = "STOP file"; break
            if self.args.duration and time.time() - self.t0 > self.args.duration:
                self.reason = f"duration {self.args.duration}s reached"; break
            if self.trainer and not self.trainer.alive():
                if self.trainer.code() == 0:
                    self.reason = "trainer finished"; break
                self.abort(f"trainer exited with code {self.trainer.code()}", self.trainer); break
            for s in self.servers:
                if s.alive():
                    continue
                now = time.time()
                self.server_restarts = [t for t in self.server_restarts if now - t < 600] + [now]
                limit = int(self.cfg["inference"].get("maxServerRestarts", 5))
                if len(self.server_restarts) > limit:
                    self.abort(f"{s.name} exited with code {s.code()} ({limit}+ server restarts in 10 minutes)", s); break
                self.say(f"{s.name} exited with code {s.code()}; restarting it (workers reconnect on their own). Last log lines:\n{s.tail(8)}")
                time.sleep(1)
                s.start()
            if self.stopping:
                break
            for w in self.workers:
                if w.alive():
                    continue
                now = time.time()
                w.restarts = [t for t in w.restarts if now - t < 600] + [now]
                if len(w.restarts) > 10:
                    self.abort(f"{w.name} crashed more than 10 times in 10 minutes", w); break
                self.say(f"{w.name} exited ({w.code()}); restarting")
                time.sleep(1)
                w.start()
            self.maybe_eval()
            if time.time() - last_status > 5:
                self.write_status("running"); last_status = time.time()

    def maybe_eval(self):
        ev = self.cfg["eval"]
        every = int(ev.get("everyCheckpoints", 0))
        if every <= 0 or not self.cfg["eval"]["opponents"]:
            return
        if self.eval is not None:
            if self.eval.alive():
                return
            code = self.eval.code()
            res = self.rd / "eval" / f"step-{self.eval_step}.json"
            if code == 0 and res.exists():
                rows = record_eval(self.rd, res, ev.get("gating", {}))
                summary = ", ".join(f"{r['opponent']} {r['score']} ({r['elo_diff']:+} Elo)" for r in rows)
                self.say(f"eval step {self.eval_step}: {summary}")
            else:
                self.say(f"eval for step {self.eval_step} failed (code {code}); see {self.eval.log_path}")
            self.last_eval_step = self.eval_step
            self.eval = None
            return
        if self.eval_pending is not None:
            p = self.eval_pending
            if self.servers_serving_eval(p["step"]):
                self.start_eval(p["step"])
                self.eval_pending = None
            elif time.time() - p["since"] > 3 * float(self.cfg["inference"]["reloadEverySec"]) + 30:
                self.say(f"inference servers did not load eval.pt (step {p['step']})" + (" and anchor.pt (slot 3)" if self.anchor_eval else "")
                         + (" and panel.pt (slot 4)" if self.panel_eval else "") + " in time; skipping this eval")
                self.last_eval_step = p["step"]
                self.eval_pending = None
            return
        if self.backend == "mock":  # no trainer: evaluate the (uniform) network once, as a plumbing check
            step = 0 if self.last_eval_step < 0 and time.time() - self.t0 > 60 else None
        else:
            steps = list_steps(self.rd)
            newest = steps[-1] if steps else 0
            k = int(self.cfg["train"]["ckptEverySteps"])
            step = newest if newest > 0 and newest >= max(0, self.last_eval_step) + every * k else None
            # eval.atStart: the first checkpoint (step 0) once per run, before anything else
            if ev.get("atStart") and self.last_eval_step < 0 and steps and steps[0] == 0 and not (self.rd / "eval" / "step-0.json").exists():
                step = 0
        if step is None or step == self.last_eval_step:
            return
        if self.backend == "mock":
            self.start_eval(step)
            return
        # pin exactly these weights (slot 2) so the whole eval plays step N even while latest.pt moves on
        try:
            pin_eval(self.rd, step)
        except OSError as e:
            self.say(f"could not pin step {step} for eval ({e}); skipping")
            self.last_eval_step = step
            return
        self.eval_pending = {"step": step, "since": time.time()}

    def servers_serving_eval(self, step: int) -> bool:
        """eval.pt (slot 2) is step N on every server, and the anchor (slot 3) and the panel net (slot 4) are loaded when
        they play."""
        ports = self.r["servers"]["ports"]
        return (servers_serving(self.rd, ports, 2, step)
                and (not self.anchor_eval or servers_loaded(self.rd, ports, ANCHOR_SLOT))
                and (not self.panel_eval or servers_loaded(self.rd, ports, PANEL_SLOT)))

    def start_eval(self, step: int):
        ev = self.cfg["eval"]
        self.eval_step = step
        self.eval = Child("eval", self.node_cmd("tools/train-eval.ts", "--run", self.rd, "--step", step, "--port", self.r["servers"]["ports"][0]),
                          self.logs / "eval.log", self.env)
        self.eval.start()
        by = ev.get("gamesByOpponent") or {}
        self.say(f"evaluating step {step} vs " + ", ".join(f"{o} ({by.get(o, ev['gamesPerOpponent'])})" for o in ev["opponents"]))

    def worker_stats(self) -> dict:
        tot = {"games": 0, "ok": 0, "timeouts": 0, "errors": 0, "positions": 0, "decisions": 0, "sims": 0, "evals": 0, "rollbacks": 0}
        d = self.rd / "workers"
        for p in d.glob("w*.json") if d.exists() else []:
            try:
                s = json.loads(p.read_text())
            except (OSError, ValueError):
                continue
            for k in tot:
                tot[k] += int(s.get(k, 0))
        return tot

    def write_status(self, state: str):
        ws = self.worker_stats()
        now = time.time()
        t_prev, g_prev = self.prev_games
        if now - t_prev > 60:
            self.rate = (ws["games"] - g_prev) / (now - t_prev) if ws["games"] >= g_prev else self.rate
            self.prev_games = (now, ws["games"])
        steps = list_steps(self.rd)
        st = {"state": state, "reason": self.reason, "updated": now, "started": self.t0, "uptimeSec": now - self.t0,
              "run": self.r["runName"], "backend": self.backend,
              "workersAlive": sum(w.alive() for w in self.workers), "workers": len(self.workers),
              "workerRestarts": sum(len(w.restarts) for w in self.workers),
              "gamesPerSec": self.rate, "selfplay": ws, "latestStep": steps[-1] if steps else 0,
              "evalRunning": self.eval is not None, "lastEvalStep": self.last_eval_step}
        tmp = self.rd / "status.json.tmp"
        tmp.write_text(json.dumps(st, indent=1))
        os.replace(tmp, self.rd / "status.json")

    # ------------------------------------------------------------------ shutdown
    def shutdown(self):
        self.say(f"stopping ({self.reason or 'requested'})...")
        (self.rd / "STOP").write_text(self.reason or "stop")
        t = time.time()
        while any(w.alive() for w in self.workers) and time.time() - t < 90:
            time.sleep(0.5)
        for w in self.workers:
            w.terminate()
        if self.eval:
            self.eval.terminate()
        if self.trainer:
            t = time.time()
            while self.trainer.alive() and time.time() - t < 300:
                time.sleep(0.5)
            if self.trainer.alive():
                self.say("trainer did not stop within 5 minutes; terminating")
                self.trainer.terminate()
        for s in self.servers:
            s.terminate()
        time.sleep(1)
        for c in [*self.workers, *self.servers, *( [self.trainer] if self.trainer else [] ), *( [self.eval] if self.eval else [] )]:
            c.kill()
        self.write_status("stopped")
        try:
            (self.rd / "run.pid").unlink()
        except OSError:
            pass
        self.say("stopped. Start again with the same config/name to resume.")


def main(argv=None):
    ap = argparse.ArgumentParser(description="Start (or resume) a Riftforge self-play training run.")
    ap.add_argument("--config", default=str(REPO_ROOT / "config" / "train.yaml"))
    ap.add_argument("--name", default=None, help="run name (default: run.name in the config)")
    ap.add_argument("--duration", type=float, default=None, help="stop after this many seconds")
    ap.add_argument("--backend", choices=["torch", "mock"], default=None, help="mock = no torch/GPU plumbing test")
    ap.add_argument("--workers", type=int, default=None)
    ap.add_argument("--set", action="append", default=[], help="override a config value, e.g. --set search.fullSims=32")
    args = ap.parse_args(argv)
    over = parse_set(args.set)
    if args.name:
        over.setdefault("run", {})["name"] = args.name
    if args.backend:
        over.setdefault("inference", {})["backend"] = args.backend
    if args.workers:
        over.setdefault("selfplay", {})["workers"] = args.workers
    cfg = load_config(args.config, over)
    L = Launcher(cfg, args)

    def on_signal(*_):
        L.reason = L.reason or "interrupted"
        L.stopping = True
    signal.signal(signal.SIGINT, on_signal)
    try:
        signal.signal(signal.SIGTERM, on_signal)
    except (AttributeError, ValueError):
        pass
    try:
        L.start()
        if not L.stopping:
            L.supervise()
    finally:
        L.shutdown()
    return 1 if L.reason.startswith("ABORT") else 0


if __name__ == "__main__":
    sys.exit(main())
