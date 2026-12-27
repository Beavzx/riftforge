#!/usr/bin/env python3
"""A new run that carries an old run on (a schema change by surgery): does the new config carry what the old run is
really running, and what learning-rate keys continue the old schedule?

    .venv/bin/python tools/run-carry.py --from-run runs/epyc-3 --config config/train-epyc-4.yaml            # check
    .venv/bin/python tools/run-carry.py --from-run runs/epyc-3 --config config/train-epyc-4.yaml --write    # set the lr keys

Reads only: the old run's config.json (the config of its last start, defaults merged in) and the last row of its
metrics.jsonl. `--write` changes four lines of the new config file (train.lr, schedule, totalSteps, minLrFrac) and
nothing else.

1. THE LEARNING RATE (schema v3 review, B1). A surgered checkpoint has no optimizer and no scheduler, and a new run's
   step counter starts at 0: copied keys would warm the trained net back up to the old run's first learning rate. The
   keys that carry the old schedule on, from the old run's last metrics row (step N, lr L) and its cosine (lr0, T,
   minLrFrac f, so the floor is lr0 * f):
     - L above the floor:  lr = L, schedule cosine, totalSteps = max(warmupSteps + 1, T - N), minLrFrac = floor / L
       (the same floor, reached at the same total step; between, a half-cosine from L and not the tail of the old one)
     - L at the floor (N >= T): lr = floor, schedule constant, minLrFrac = 1.0
   warmupSteps stays what the new config says (Adam's moments start fresh). In both cases the rate never exceeds L.
2. THE CARRIED SETTINGS. Every key of the new config must equal the old run's, except the ones a carried-on run has to
   change (ALLOWED below, each printed with both values). Anything else that differs is listed and the exit code is 1:
   either the old run changed since the new config was written (a restart flipped a switch: carry it), or the new
   config changes a second thing on the day the inputs change.

Exit code: 0 nothing to do; 1 a difference that needs a decision; 2 the lr keys differ from what carries the schedule
on (run again with --write).
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "python"))

# keys a carried-on run changes on purpose: dotted path -> why
ALLOWED = {
    "run.name": "a run keeps its schema for life: a new name",
    "encoder.schema": "the change itself",
    "caps.maxTurns": "the old run's anneal has ended; the new step counter would restart it",
    "caps.maxTurnsAnneal": "as caps.maxTurns",
    "train.lr": "carries the old schedule on (part 1)",
    "train.schedule": "as train.lr",
    "train.totalSteps": "as train.lr",
    "train.minLrFrac": "as train.lr",
    "train.warmupSteps": "Adam starts fresh",
    "train.initFrom": "the surgered final checkpoint of the old run",
    "eval.anchor": "the same file: the old run's final net, frozen",
    "eval.panel.net": "the old run's panel net, surgered",
    "eval.opponents": "the old line-up plus `anchor`",
    "eval.gamesByOpponent": "the old line-up plus `anchor`",
    "eval.panel.opponents": "the old line-up plus `anchor`",
}
ANCHOR_NAMES = ("anchor", "epyc2")


def flat(d: dict, pre: str = "") -> dict:
    """Dotted leaves; a dict is opened unless it is a value in its own right (the lists and small maps compared whole)."""
    whole = {"caps.maxTurnsAnneal", "eval.gamesByOpponent", "selfplay.opponents.weights", "train.auxWeights", "eval.gating"}
    out = {}
    for k, v in d.items():
        p = f"{pre}{k}"
        if isinstance(v, dict) and p not in whole:
            out.update(flat(v, p + "."))
        else:
            out[p] = v
    return out


def last_row(path: Path) -> dict:
    """The last complete JSON line of metrics.jsonl that has a learning rate."""
    with open(path, "rb") as f:
        f.seek(0, 2)
        size = f.tell()
        f.seek(max(0, size - 262144))
        lines = f.read().decode("utf-8", "replace").splitlines()
    for line in reversed(lines):
        try:
            r = json.loads(line)
        except ValueError:
            continue
        if isinstance(r, dict) and "lr" in r and "step" in r:
            return r
    raise SystemExit(f"no row with step and lr in {path}")


def carry_lr(old_train: dict, step: int, lr: float, warm_new: int) -> dict:
    """The four keys that carry the old run's schedule on from (step, lr)."""
    lr0, total, frac = float(old_train["lr"]), int(old_train["totalSteps"]), float(old_train["minLrFrac"])
    if old_train["schedule"] != "cosine":
        return {"lr": lr, "schedule": "constant", "totalSteps": total, "minLrFrac": 1.0}
    floor = lr0 * frac
    if step >= total or lr <= floor * 1.0005:
        return {"lr": floor, "schedule": "constant", "totalSteps": total, "minLrFrac": 1.0}
    return {"lr": lr, "schedule": "cosine", "totalSteps": max(warm_new + 1, total - step), "minLrFrac": floor / lr}


def same_num(a, b, rel=5e-4) -> bool:
    return abs(float(a) - float(b)) <= rel * max(abs(float(a)), abs(float(b)), 1e-12)


def lr_keys_match(have: dict, want: dict) -> bool:
    if have["schedule"] != want["schedule"] or not same_num(have["lr"], want["lr"]):
        return False
    if want["schedule"] == "constant":      # totalSteps and minLrFrac are not read by a constant schedule
        return True
    return int(have["totalSteps"]) == int(want["totalSteps"]) and same_num(have["minLrFrac"], want["minLrFrac"])


def fmt(k: str, v) -> str:
    if k == "lr":
        return f"{float(v):.4e}"
    if k == "minLrFrac":
        return f"{float(v):.4f}".rstrip("0").rstrip(".") if float(v) != 1.0 else "1.0"
    return str(v)


def write_lr(path: Path, want: dict) -> None:
    """Replace the values of the four keys inside the `train:` block, keeping every comment."""
    lines = path.read_text(encoding="utf-8").split("\n")
    in_train, done = False, set()
    for i, line in enumerate(lines):
        if re.match(r"^\S", line):
            in_train = line.startswith("train:")
        if not in_train:
            continue
        m = re.match(r"^(  )(lr|schedule|totalSteps|minLrFrac)(:\s*)(\S+)(.*)$", line)
        if m and m.group(2) not in done:
            new = fmt(m.group(2), want[m.group(2)])
            pad = max(0, len(m.group(4)) - len(new))     # keep the comment column where it was when the value is shorter
            lines[i] = f"{m.group(1)}{m.group(2)}{m.group(3)}{new}{' ' * pad}{m.group(5)}"
            done.add(m.group(2))
    missing = {"lr", "schedule", "totalSteps", "minLrFrac"} - done
    if missing:
        raise SystemExit(f"{path}: no line for train.{', train.'.join(sorted(missing))}; add the keys and run again")
    path.write_text("\n".join(lines), encoding="utf-8")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--from-run", required=True, help="the old run's directory (read only)")
    ap.add_argument("--config", required=True, help="the new run's config (yaml)")
    ap.add_argument("--write", action="store_true", help="set train.lr / schedule / totalSteps / minLrFrac in the config file")
    a = ap.parse_args(argv)
    from riftzero.config import load_config, resolve

    rd = Path(a.from_run)
    old = json.loads((rd / "config.json").read_text())
    row = last_row(rd / "metrics.jsonl")
    step, lr = int(row["step"]), float(row["lr"])
    cfg_path = Path(a.config)
    new = load_config(cfg_path)
    resolve(new)     # the launcher's own validation: a config that does not resolve cannot start

    # ---- 1. the learning rate
    want = carry_lr(old["train"], step, lr, int(new["train"]["warmupSteps"]))
    floor = float(old["train"]["lr"]) * float(old["train"]["minLrFrac"])
    print(f"{rd.name}: step {step:,}, lr {lr:.4e} (its schedule: {old['train']['schedule']} from {float(old['train']['lr']):.1e} over "
          f"{int(old['train']['totalSteps']):,} steps, floor {floor:.1e})")
    print("keys that carry it on: " + ", ".join(f"{k}: {fmt(k, v)}" for k, v in want.items())
          + f", warmupSteps: {new['train']['warmupSteps']} (kept)")
    have = {k: new["train"][k] for k in want}
    rc = 0
    if lr_keys_match(have, want):
        print(f"learning rate: OK, {cfg_path} has them")
    elif a.write:
        write_lr(cfg_path, want)
        new = load_config(cfg_path)
        if not lr_keys_match({k: new["train"][k] for k in want}, want):
            raise SystemExit(f"{cfg_path}: the keys were written but do not read back as asked; look at the train: block")
        print(f"learning rate: WRITTEN to {cfg_path} (was " + ", ".join(f"{k}: {fmt(k, v)}" for k, v in have.items()) + "): commit the file before the start")
    else:
        print(f"learning rate: DIFFERENT, {cfg_path} has " + ", ".join(f"{k}: {fmt(k, v)}" for k, v in have.items()) + "; run again with --write")
        rc = 2
    peak = float(new["train"]["lr"])
    if peak > lr * 1.0005:
        print(f"learning rate: the new run would go UP to {peak:.4e} from {lr:.4e}")
        rc = max(rc, 2)

    # ---- 2. the carried settings
    fo, fn = flat(old), flat(new)
    bad, noted = [], []
    for k in sorted(set(fo) | set(fn)):
        vo, vn = fo.get(k, "(absent)"), fn.get(k, "(absent)")
        if vo == vn:
            continue
        (noted if k in ALLOWED else bad).append((k, vo, vn))
    # the allowed keys still have to say what a carried-on run says
    cap_now = old["caps"]["maxTurns"]
    an = old["caps"].get("maxTurnsAnneal")
    if an:
        s0, s1, to = int(an["startStep"]), int(an["endStep"]), an["to"]
        cap_now = to if step >= s1 else cap_now if step <= s0 else round(cap_now + (to - cap_now) * (step - s0) / (s1 - s0))
    checks = [
        (new["caps"]["maxTurns"] == cap_now and not new["caps"].get("maxTurnsAnneal"), f"caps.maxTurns must be {cap_now} with no anneal (the old run's cap at step {step:,})"),
        (new["train"].get("initFrom") and new["eval"].get("anchor") == new["train"].get("initFrom"), "eval.anchor must be the file train.initFrom names"),
        ([o for o in new["eval"]["opponents"] if o not in ANCHOR_NAMES] == [o for o in old["eval"]["opponents"] if o not in ANCHOR_NAMES],
         "eval.opponents must be the old line-up, with or without the anchor"),
        ({k: v for k, v in (new["eval"].get("gamesByOpponent") or {}).items() if k not in ANCHOR_NAMES}
         == {k: v for k, v in (old["eval"].get("gamesByOpponent") or {}).items() if k not in ANCHOR_NAMES}, "eval.gamesByOpponent must keep the old line-up's games"),
        (int(new["train"]["warmupSteps"]) >= 1, "train.warmupSteps must be at least 1 (fresh Adam moments)"),
    ]
    print(f"\ncarried settings ({len(fn)} keys against {rd.name}/config.json):")
    for k, vo, vn in noted:
        print(f"  changed on purpose  {k}: {vo!r} -> {vn!r}   ({ALLOWED[k]})")
    for ok, what in checks:
        if not ok:
            print(f"  WRONG               {what}")
            rc = max(rc, 1)
    for k, vo, vn in bad:
        print(f"  DIFFERENT           {k}: {rd.name} runs {vo!r}, {cfg_path.name} has {vn!r}")
        rc = max(rc, 1)
    if not bad:
        print(f"  every other key equals {rd.name}'s (train.valueSampleFrac {new['train'].get('valueSampleFrac')}, "
              f"env {json.dumps(new['env'], sort_keys=True)})")
    else:
        print(f"  {len(bad)} key(s) differ that a carried-on run does not change: carry {rd.name}'s value, or decide the change on its own day")
    return rc


if __name__ == "__main__":
    sys.exit(main())
