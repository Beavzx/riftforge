#!/usr/bin/env python3
"""Which failure signatures of tonight's fuzz and rollback hunt were never seen before (scripts/nightly-hunt.sh).

    python3 tools/nightly-signatures.py --night <folder> --ledger <seen-signatures.json> --repros tests/fuzz-repros
                                        --out <latest.json> [--meta key=value ...]

Reads <night>/fuzz/tests/fuzz-repros/_runs.json (the last run tools/fuzz.ts appended) and <night>/hunt/report.json
(tools/audit-rollbacks.ts --merge), compares every signature with the ledger, writes the result and adds tonight's
signatures to the ledger.

"Seen before" means: in the ledger, or, for the fuzzer, a repro file or a past run recorded in the repository
(tests/fuzz-repros/<hash>.json and _runs.json). The first night the hunt ever runs has nothing to compare with: its
signatures are recorded as the baseline and none is reported as new (the result says how many).

A signature of the hunt is "<kind>|<the tool's own key>", kind = immediate, impossible, deadEnd, realRollback or
error; its hash is the first 10 hex digits of its sha1. The repro seed comes from the state the tool dumped for it
(<night>/hunt/states/*.json, meta.seed); without a dump the seed is None and `seedRange` (the night's first and last
seed) is the repro. A rollback in a real game (`realRollbacks`) that the tool also lists under `immediate` is reported
once, as `immediate`.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
from pathlib import Path


def _json(p: Path):
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def fuzz_signatures(night: Path) -> tuple[dict | None, list[dict]]:
    """(the run's summary, its signatures) from the last entry of the night's _runs.json; (None, []) without one."""
    runs = _json(night / "fuzz" / "tests" / "fuzz-repros" / "_runs.json")
    if not isinstance(runs, list) or not runs:
        return None, []
    run = runs[-1]
    sigs = []
    for s in run.get("signatures") or []:
        seeds = s.get("seeds") or []
        f = night / "fuzz" / "tests" / "fuzz-repros" / f"{s.get('hash')}.json"
        sigs.append({"tool": "fuzz", "hash": s.get("hash"), "kind": s.get("kind"), "soft": bool(s.get("soft")),
                     "sig": s.get("sig"), "games": s.get("games"), "seed": seeds[0] if seeds else None, "seeds": seeds,
                     "file": str(f) if f.exists() else None})
    return run, sigs


def known_fuzz_hashes(repros: Path) -> set[str]:
    out = {p.stem for p in repros.glob("*.json") if not p.name.startswith("_")} if repros.is_dir() else set()
    for run in _json(repros / "_runs.json") or []:
        out.update(str(s.get("hash")) for s in run.get("signatures") or [])
    return out


def hunt_signatures(night: Path) -> tuple[dict | None, list[dict]]:
    rep = _json(night / "hunt" / "report.json")
    if not isinstance(rep, dict):
        return None, []
    dumps: dict = {}                       # (kind, key) -> (seed, file), from the states the tool wrote
    sd = night / "hunt" / "states"
    for p in sorted(sd.glob("*.json")) if sd.is_dir() else []:
        try:
            with open(p, encoding="utf-8") as f:
                head = f.read(4000)        # kind, key, action and meta come before the state
        except OSError:
            continue
        d = None
        i = head.find('"state"')
        if i > 0:
            try:
                d = json.loads(head[:head.rfind(",", 0, i)] + "}")
            except ValueError:
                d = None
        if d is None:
            d = _json(p)
        if isinstance(d, dict) and "key" in d:
            dumps.setdefault((d.get("kind"), d["key"]), ((d.get("meta") or {}).get("seed"), str(p)))
    sigs = []

    def add(kind: str, key: str, games, dump_kind: str | None = None, dump_key: str | None = None):
        seed, file = dumps.get((dump_kind or kind.lower(), dump_key if dump_key is not None else key), (None, None))
        sig = f"{kind}|{key}"
        sigs.append({"tool": "hunt", "hash": hashlib.sha1(sig.encode()).hexdigest()[:10], "kind": kind, "soft": False,
                     "sig": sig, "games": games, "seed": seed, "file": file})

    for kind, dump_kind in (("immediate", "immediate"), ("impossible", "impossible"), ("deadEnd", "deadend")):
        for key, f in (rep.get(kind) or {}).items():
            add(kind, key, (f or {}).get("games"), dump_kind)
    for key, n in (rep.get("realRollbacks") or {}).items():
        if key not in (rep.get("immediate") or {}):     # the same failure as the `immediate` entry, which has a state file
            add("realRollback", key, n)
    for key, n in (rep.get("errors") or {}).items():
        dk = None                           # "walk threw: <card>: <msg>" was dumped as throw / "<card>|<msg>"
        if key.startswith("walk threw: "):
            card, _, msg = key[len("walk threw: "):].rpartition(": ")
            dk = f"{card}|{msg}"
        elif key.startswith("apply threw: "):
            dk = "apply|" + key[len("apply threw: "):]
        add("error", key, n, "throw", dk)
    return rep, sigs


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--night", required=True)
    ap.add_argument("--ledger", required=True)
    ap.add_argument("--repros", required=True, help="the checkout's tests/fuzz-repros")
    ap.add_argument("--out", required=True, help="latest.json (also written as result.json in the night's folder)")
    ap.add_argument("--meta", action="append", default=[], help="key=value copied into the result (fuzz.*, hunt.*, or top level)")
    a = ap.parse_args(argv)
    night, ledger_p = Path(a.night), Path(a.ledger)
    ledger = _json(ledger_p) or {}
    today = time.strftime("%Y-%m-%d", time.gmtime())
    res: dict = {"finished": time.time(), "folder": str(night), "fuzz": {"status": "not run"}, "hunt": {"status": "not run"},
                 "new": [], "skipped": None}
    for kv in a.meta:
        k, _, v = kv.partition("=")
        tgt = res
        if "." in k:
            head, k = k.split(".", 1)
            tgt = res.setdefault(head, {})
        tgt[k] = int(v) if v.lstrip("-").isdigit() else v

    run, fsigs = fuzz_signatures(night)
    if run is not None:
        seen = set(ledger.get("fuzz") or {}) | known_fuzz_hashes(Path(a.repros))
        new = [s for s in fsigs if s["hash"] not in seen]
        res["fuzz"].update(status="ran", games=run.get("games"), seed=run.get("seed"), seconds=run.get("seconds"),
                           signatures=len(fsigs), hard=sum(1 for s in fsigs if not s["soft"]), new=len(new))
        res["new"] += new
        led = ledger.setdefault("fuzz", {})
        for s in fsigs:
            led.setdefault(s["hash"], {"first": today, "kind": s["kind"], "sig": str(s["sig"])[:200], "seed": s["seed"]})

    rep, hsigs = hunt_signatures(night)
    if rep is not None:
        first_ever = "hunt" not in ledger
        led = ledger.setdefault("hunt", {})
        new = [] if first_ever else [s for s in hsigs if s["hash"] not in led]
        res["hunt"].update(status="ran", games=rep.get("games"), ended=rep.get("ended"), signatures=len(hsigs), new=len(new),
                           baseline=len(hsigs) if first_ever else None, errors=sum((rep.get("errors") or {}).values()))
        for s in new:                                # without a dumped state the night's seed range is the repro
            if s["seed"] is None and isinstance(res["hunt"].get("seed"), int) and isinstance(res["hunt"].get("asked"), int):
                s["seedRange"] = [res["hunt"]["seed"], res["hunt"]["seed"] + res["hunt"]["asked"] - 1]
        res["new"] += new
        for s in hsigs:
            led.setdefault(s["hash"], {"first": today, "kind": s["kind"], "sig": s["sig"][:200], "seed": s["seed"],
                                       "baseline": first_ever})

    res["hunter"] = res["hunt"]                 # the digest reads `hunter`
    out = json.dumps(res, indent=1)
    night.mkdir(parents=True, exist_ok=True)
    (night / "result.json").write_text(out)
    for p, text in ((Path(a.out), out), (ledger_p, json.dumps(ledger, indent=1))):
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_name(p.name + ".tmp")
        tmp.write_text(text)
        tmp.replace(p)
    def line(name: str, r: dict) -> str:
        if r.get("status") != "ran":
            return f"{name}: {r.get('status')}" + (f" ({r['reason']})" if r.get("reason") else "")
        return (f"{name}: {r.get('games')} games, {r.get('signatures')} signatures, {r.get('new', 0)} new"
                + (f" (first run: {r['baseline']} recorded as the baseline)" if r.get("baseline") is not None else ""))
    print(line("fuzz", res["fuzz"]) + "; " + line("hunt", res["hunt"]) + (f"; skipped: {res['skipped']}" if res.get("skipped") else ""))
    for s in res["new"]:
        print(f"  NEW {s['tool']} {s['hash']} {s['kind']}: {str(s['sig'])[:120]} (seed {s['seed']})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
