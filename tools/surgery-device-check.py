#!/usr/bin/env python3
"""Surgery exactness on the device and number format the run serves with (review R3, 2026-12-24; schema-v3 runbook
step 6; epyc-3 spec section 3.4 level 3). `python -m riftzero.surgery` proves exactness on CPU fp32 only.

    PYTHONPATH=python .venv/bin/python tools/surgery-device-check.py --from runs/epyc-3/ckpt/step_N.pt \
        --old-schema runs/epyc-3/schema.json --new-schema runs/epyc-4/schema.json \
        --frames runs/epyc-3/shards/w000-*.rfs --max-frames 512 --device cuda:0 --amp bf16

It rebuilds both nets from the source checkpoint exactly as the surgery does, puts them on --device, and runs the same
positions through the old net (old layouts) and the new net (old columns + the new columns, once at zero and once with
random values) under autocast --amp. Zero weights times finite inputs are an exact 0.0 in any float format, so the
outputs must be equal bit for bit; this checks that the kernels of this device keep that (a fused or reordered sum
would not). Prints the largest differences and exits 1 unless both comparisons are bit-identical.
With --out-check FILE it also checks that FILE (the surgered checkpoint written earlier) holds exactly these weights.
CPU: --device cpu --amp fp32 (or bf16) reproduces the tool's own check.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

import torch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
from riftzero import surgery as S  # noqa: E402
from riftzero.dataset import collate  # noqa: E402
from riftzero.schema import load_schema  # noqa: E402

AMP = {"bf16": torch.bfloat16, "fp16": torch.float16, "fp32": None}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--from", dest="src", required=True)
    ap.add_argument("--old-schema", required=True)
    ap.add_argument("--new-schema", required=True)
    ap.add_argument("--frames", nargs="+", required=True, help=".rfs shards of the OLD schema")
    ap.add_argument("--max-frames", type=int, default=512)
    ap.add_argument("--device", default="cuda:0")
    ap.add_argument("--amp", choices=list(AMP), default="bf16")
    ap.add_argument("--batch", type=int, default=64)
    ap.add_argument("--out-check", default=None, help="a surgered checkpoint: its weights must equal the rebuilt net's")
    a = ap.parse_args(argv)
    old, new = load_schema(S._schema_dir(a.old_schema)), load_schema(S._schema_dir(a.new_schema))
    ck = torch.load(a.src, map_location="cpu", weights_only=False)
    old_m, new_m = S.surger_model(ck, old, new)
    if a.out_check:
        out = torch.load(a.out_check, map_location="cpu", weights_only=False)
        sd = new_m.state_dict()
        bad = [k for k in sd if k not in out["model"] or not torch.equal(sd[k], out["model"][k])]
        if bad or set(out["model"]) - set(sd):
            print(f"[device-check] {a.out_check} does NOT hold the weights this surgery gives: {bad[:5]}")
            return 1
        print(f"[device-check] {a.out_check}: weights equal the rebuilt surgery's ({len(sd)} tensors)")
    dev = torch.device(a.device)
    amp = AMP[a.amp]
    old_m, new_m = old_m.to(dev).eval(), new_m.to(dev).eval()
    frames = S.frames_v1(a.frames, a.max_frames, old.schema_hash)
    base, full = S.schema_dims(old), S.schema_dims(new)
    worst = {"zero": [0.0, 0.0, True], "random": [0.0, 0.0, True]}
    n = 0
    for i in range(0, len(frames), a.batch):
        b = S.batch_from_numpy(collate(frames[i:i + a.batch]))
        wide = S.widen(b, base, full, seed=1000 + i)
        zero = dict(wide)
        zero["global"] = torch.cat([b["global"], torch.zeros_like(wide["global"][:, base["G"]:])], 1)
        zero["entities"] = torch.cat([b["entities"], torch.zeros_like(wide["entities"][..., base["F"]:])], 2)
        zero["actions"] = torch.cat([b["actions"], torch.zeros_like(wide["actions"][..., base["A"]:])], 2)
        with torch.no_grad(), torch.autocast(dev.type, dtype=amp, enabled=amp is not None):
            va, la = old_m(*(b[k].to(dev) for k in S.INPUT_NAMES))
            for name, x in (("zero", zero), ("random", wide)):
                vb, lb = new_m(*(x[k].to(dev) for k in S.INPUT_NAMES))
                w = worst[name]
                fin = torch.isfinite(la)
                w[0] = max(w[0], float((va.float() - vb.float()).abs().max()))
                w[1] = max(w[1], float((la[fin].float() - lb[fin].float()).abs().max()) if bool(fin.any()) else 0.0)
                w[2] = w[2] and torch.equal(va, vb) and torch.equal(la, lb)
        n += b["global"].shape[0]
    ok = True
    for name, (dv, dl, eq) in worst.items():
        print(f"[device-check] {n} positions on {dev} ({a.amp}), new columns {name}: "
              f"{'bit-identical' if eq else 'NOT identical'}; max |value diff| {dv:.3g}, max |logit diff| {dl:.3g}")
        ok = ok and eq
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
