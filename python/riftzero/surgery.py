"""Network surgery: copy a trained net into a net for a wider, strictly additive encoder schema (epyc-3 spec §3.3).

    python -m riftzero.surgery --from runs/epyc-2/ckpt/step_N.pt --old-schema runs/epyc-2/schema.json \
        --new-schema runs/epyc-3/schema.json --out runs/epyc-3/init/epyc2-final-v2.pt [--aux 6] [--hid 2] [--frames shard.rfs ...]

The new net keeps the old input layers at their old widths and adds zero-initialised, bias-free side projections for
the new columns (`model.py`, `base_dims`), so it reproduces the old net bit for bit on CPU fp32: zero weights times
finite inputs are exactly 0.0, and y + 0.0 == y.

Steps (refuses on any failure, writing nothing):
 1. Additivity: for G, F, A and S the old names are exactly the first names of the new layout; card rows (and card ids
    when both runs have card_index.json), MAX_PTRS and the pointer roles are equal; the checkpoint matches the old schema.
 2. Builds the new model (old size, `base_dims` = old widths, `aux` head, `hid` hidden-card head), copies every old
    tensor by name; side layers and the two heads keep their initial values (zeros for the side layers and the heads'
    output layers). Neither head feeds value or logits.
 3. Exactness level 2 (§3.4) on its own output: 32 synthetic fixture positions (+ any `--frames`, real v1 frames with
    synthetic values in the new columns), old net on v1 inputs vs new net on v2 inputs, eval and train mode,
    `torch.equal` on value and logits (else the spec's tolerances: value 1e-6, logits 1e-5, same argmax).
 4. Writes {model, model_cfg, schema_hash, step 0, card_table_sha256, surgery: {from, from_step, from_schema_hash,
    card_table_sha256, check}}, no optimizer. `check` holds the old net's per-position values and logit sums on the 32
    synthetic positions (CPU fp32, one thread); `guard()` recomputes them from the new net at run time (WP5's initFrom
    guard).
A second surgery (docs/ai/schema-v3-spec.md §5): the source may itself be a surgered net (it has `base_dims`), e.g.
epyc-3's v2 net going to schema v3. Its base layers and its trained side layers (`*_x`) keep their widths; the new
columns get a further stage of zero side layers (`*_x2`, model.py `ext_dims`), so the same argument holds and the
exactness check is between the v2 net on v2 inputs and the v3 net on v3 inputs. The heads the source already has are
kept as they are (`--aux` / `--hid` must then be left at the source's values). `surgery.zero_layers` names the layers
the run-time guard requires to be zero (the new stage only).
Exact equality is a CPU fp32 property: run it with CUDA_VISIBLE_DEVICES="" (the tool always computes on CPU).
The check's line ends "-> PASS (bit-identical)" or "-> PASS (WITHIN TOLERANCE ONLY, NOT bit-identical)", and the last
line repeats which. A launch that relies on exactness passes --require-exact: anything short of bit-identical is then
refused and nothing is written.
"""
from __future__ import annotations

import argparse
import contextlib
import json
import sys
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import torch

from .model import BASE_KEYS, CARD_ROW_HEADROOM, SIDE_LAYERS, RiftNet, stage_layers
from .schema import Schema, load_schema

LAYOUTS = ("G", "F", "A", "S")
CHECK_N, CHECK_SEED = 32, 20261130
# level-2 tolerances when outputs are not bit-identical (spec §3.4)
TOL_VALUE, TOL_LOGITS = 1e-6, 1e-5


class SurgeryError(RuntimeError):
    pass


# ---------------------------------------------------------------- schemas

def schema_dims(s: Schema) -> dict[str, int]:
    return {"G": s.G, "F": s.F, "A": s.A, "S": s.static_dim}


def _card_ids(run_dir: Path | None) -> list[str] | None:
    if run_dir is None:
        return None
    p = run_dir / "card_index.json"
    if not p.exists():
        return None
    return list(json.loads(p.read_text()).get("ids", [])) or None


def additivity_problems(old: Schema, new: Schema, old_dir: Path | None = None, new_dir: Path | None = None) -> list[str]:
    """Why `new` is not a strictly additive extension of `old` (empty list: it is)."""
    out = []
    for k in LAYOUTS:
        on, nn_ = old.names(k), new.names(k)
        dim_o, dim_n = schema_dims(old)[k], schema_dims(new)[k]
        if len(on) != dim_o or len(nn_) != dim_n:
            out.append(f"{k}: names ({len(on)}, {len(nn_)}) do not match dims ({dim_o}, {dim_n})")
            continue
        if dim_n < dim_o or nn_[:dim_o] != on:
            bad = next((i for i, (a, b) in enumerate(zip(on, nn_)) if a != b), min(dim_o, dim_n))
            out.append(f"{k}: the old names are not the first names of the new layout (first difference at column {bad}: "
                       f"{on[bad] if bad < dim_o else '-'} vs {nn_[bad] if bad < dim_n else '-'})")
    if old.card_rows != new.card_rows:
        out.append(f"card rows {old.card_rows} != {new.card_rows}")
    ids_o, ids_n = _card_ids(old_dir), _card_ids(new_dir)
    if ids_o is not None and ids_n is not None and ids_o != ids_n:
        out.append("card ids (card_index.json) differ: card embedding rows would change meaning")
    if old.P != new.P:
        out.append(f"maxPtrs {old.P} != {new.P}")
    if old.ptr_roles != new.ptr_roles:
        out.append(f"ptrRoles differ: {old.ptr_roles} vs {new.ptr_roles}")
    return out


# ---------------------------------------------------------------- fixture inputs

INPUT_NAMES = ("global", "entities", "card_idx", "entity_mask", "actions", "action_mask", "ptr_idx", "ptr_role", "ptr_val")


def synthetic_v1(dims: dict, card_rows: int, n_roles: int, P: int, n: int = CHECK_N, seed: int = CHECK_SEED,
                 nE: int = 40, nA: int = 12) -> dict[str, torch.Tensor]:
    """A padded batch of `n` random but valid positions at the base widths (deterministic in its arguments)."""
    g = torch.Generator().manual_seed(seed)
    emask = torch.rand(n, nE, generator=g) < 0.75
    emask[:, 0] = True
    amask = torch.rand(n, nA, generator=g) < 0.75
    amask[:, 0] = True
    return {
        "global": torch.randn(n, dims["G"], generator=g),
        "entities": torch.randn(n, nE, dims["F"], generator=g) * emask.unsqueeze(-1),
        "card_idx": torch.randint(0, card_rows, (n, nE), generator=g) * emask,
        "entity_mask": emask,
        "actions": torch.randn(n, nA, dims["A"], generator=g) * amask.unsqueeze(-1),
        "action_mask": amask,
        "ptr_idx": torch.randint(-1, nE, (n, nA, P), generator=g),
        "ptr_role": torch.randint(0, n_roles, (n, nA, P), generator=g),
        "ptr_val": torch.randn(n, nA, P, generator=g),
    }


def widen(v1: dict[str, torch.Tensor], base: dict, full: dict, seed: int = CHECK_SEED + 1) -> dict[str, torch.Tensor]:
    """v2 inputs for the same positions: the v1 columns unchanged, random finite values in the new columns (padding
    rows stay zero). Any finite values must leave the surgered net's outputs unchanged."""
    g = torch.Generator().manual_seed(seed)
    out = dict(v1)
    n, nE = v1["entities"].shape[:2]
    nA = v1["actions"].shape[1]
    out["global"] = torch.cat([v1["global"], torch.randn(n, full["G"] - base["G"], generator=g)], 1)
    ext = torch.randn(n, nE, full["F"] - base["F"], generator=g) * v1["entity_mask"].unsqueeze(-1)
    out["entities"] = torch.cat([v1["entities"], ext], 2)
    ext = torch.randn(n, nA, full["A"] - base["A"], generator=g) * v1["action_mask"].unsqueeze(-1)
    out["actions"] = torch.cat([v1["actions"], ext], 2)
    return out


def batch_from_numpy(b: dict) -> dict[str, torch.Tensor]:
    return {k: torch.from_numpy(np.ascontiguousarray(b[k])) for k in INPUT_NAMES}


def frames_v1(paths: list[str | Path], max_positions: int, expect_hash: int | None) -> list[bytes]:
    """Observation frames from .rfs shards (dataset.read_shard) or raw frame files (frames.bin: concatenated
    length-prefixed RFO1 frames), up to `max_positions`."""
    from .dataset import read_shard
    out: list[bytes] = []
    for p in paths:
        p = Path(p)
        if p.suffix == ".rfs":
            out += [r.frame for r in read_shard(p, expect_hash)]
        else:
            data = p.read_bytes()
            off = 0
            while off + 4 <= len(data):
                (k,) = np.frombuffer(data, "<u4", 1, off)
                out.append(data[off + 4: off + 4 + int(k)])
                off += 4 + int(k)
        if len(out) >= max_positions:
            break
    return out[:max_positions]


# ---------------------------------------------------------------- comparison

@contextlib.contextmanager
def single_thread():
    """One intra-op thread, so stored sums do not depend on the machine's thread count."""
    n = torch.get_num_threads()
    torch.set_num_threads(1)
    try:
        yield
    finally:
        torch.set_num_threads(n)


def run(model: RiftNet, b: dict[str, torch.Tensor], train: bool = False) -> tuple[torch.Tensor, torch.Tensor]:
    was = model.training
    model.train(train)
    try:
        with torch.no_grad():
            return model(*(b[k] for k in INPUT_NAMES))
    finally:
        model.train(was)


@dataclass
class Level2:
    positions: int
    equal: bool            # torch.equal on value and logits in every mode
    max_value_diff: float
    max_logit_diff: float
    argmax_equal: bool
    passed: bool

    def __str__(self) -> str:
        # the verdict names what was shown: "PASS" alone used to cover both exactness and the tolerances (review R3, S7)
        verdict = "PASS (bit-identical)" if self.equal else "PASS (WITHIN TOLERANCE ONLY, NOT bit-identical)" if self.passed else "FAIL"
        return (f"{self.positions} positions: {'bit-identical' if self.equal else 'NOT bit-identical'}; max |value diff| "
                f"{self.max_value_diff:.3g}, max |logit diff| {self.max_logit_diff:.3g}, argmax "
                f"{'equal' if self.argmax_equal else 'DIFFERENT'} -> {verdict}")


def level2(old: RiftNet, new: RiftNet, batches: list[tuple[dict, dict]], modes=("eval", "train")) -> Level2:
    """Exactness level 2: old net on v1 inputs vs new net on v2 inputs of the same positions (CPU fp32)."""
    eq, dv, dl, am, n = True, 0.0, 0.0, True, 0
    for v1, v2 in batches:
        n += v1["global"].shape[0]
        for mode in modes:
            va, la = run(old, v1, mode == "train")
            vb, lb = run(new, v2, mode == "train")
            eq &= torch.equal(va, vb) and torch.equal(la, lb)
            dv = max(dv, float((va - vb).abs().max()))
            fin = torch.isfinite(la)
            if not torch.equal(fin, torch.isfinite(lb)):
                am, dl = False, float("inf")
                continue
            if fin.any():
                dl = max(dl, float((la[fin] - lb[fin]).abs().max()))
            am &= torch.equal(la.argmax(-1), lb.argmax(-1))
    passed = eq or (dv <= TOL_VALUE and dl <= TOL_LOGITS and am)
    return Level2(n, bool(eq), dv, dl, bool(am), bool(passed))


def fixture_sums(model: RiftNet, b: dict[str, torch.Tensor]) -> dict:
    """Per-position value and sum of finite logits, eval mode, CPU fp32, one thread."""
    with single_thread():
        v, lg = run(model, b, False)
    s = torch.where(torch.isfinite(lg), lg, torch.zeros_like(lg)).sum(-1)
    return {"value": [float(x) for x in v], "logit_sum": [float(x) for x in s]}


def check_inputs(cfg: dict) -> tuple[dict, dict]:
    """The 32 synthetic positions behind `surgery.check` (old widths, new widths), rebuilt from the surgered model's
    config. The old widths are those of the net it was surgered from: the last `ext_dims` stage, else `base_dims`."""
    full = {"G": cfg["G"], "F": cfg["F"], "A": cfg["A"], "S": cfg["static_dim"]}
    base = (cfg.get("ext_dims") or [None])[-1] or cfg.get("base_dims") or full
    v1 = synthetic_v1(base, cfg["card_rows"] - CARD_ROW_HEADROOM, cfg["n_roles"], cfg["P"])
    return v1, widen(v1, base, full)


# ---------------------------------------------------------------- surgery

def surgered_config(old_cfg: dict, old: Schema, new: Schema, aux: int, hid: int = 0) -> dict:
    od = schema_dims(old)
    have = {"G": old_cfg["G"], "F": old_cfg["F"], "A": old_cfg["A"], "S": old_cfg["static_dim"]}
    if have != od:
        raise SurgeryError(f"checkpoint input widths {have} != old schema {od}")
    if old_cfg["card_rows"] != old.card_rows + CARD_ROW_HEADROOM or old_cfg["P"] != old.P or old_cfg["n_roles"] != old.n_roles:
        raise SurgeryError("checkpoint card rows / MAX_PTRS / pointer roles do not match the old schema")
    cfg = dict(old_cfg)
    cfg.update(G=new.G, F=new.F, A=new.A, static_dim=new.static_dim, P=new.P, n_roles=new.n_roles,
               card_rows=new.card_rows + CARD_ROW_HEADROOM, schema_hash=new.schema_hash)
    if old_cfg.get("base_dims"):
        # a second surgery: the source's own widths become one more stage; its heads stay what they are
        cfg["ext_dims"] = [dict(e) for e in old_cfg.get("ext_dims", [])] + [od]
        for name, want in (("aux", aux), ("hid", hid)):
            have_n = int(old_cfg.get(name, 0) or 0)
            if have_n and int(want or 0) not in (0, have_n):
                raise SurgeryError(f"the source net has {name} = {have_n}; a second surgery keeps it (got --{name} {want})")
        aux, hid = int(old_cfg.get("aux", 0) or 0) or aux, int(old_cfg.get("hid", 0) or 0) or hid
    else:
        cfg["base_dims"] = od
    if aux:
        cfg["aux"] = int(aux)
    else:
        cfg.pop("aux", None)
    if hid:
        cfg["hid"] = int(hid)
    else:
        cfg.pop("hid", None)
    return cfg


def surger_model(ck: dict, old: Schema, new: Schema, aux: int = 6, seed: int = 0, hid: int = 2) -> tuple[RiftNet, RiftNet]:
    """(old model, new model) with every old tensor copied into the new one."""
    if int(ck.get("schema_hash", -1)) != old.schema_hash:
        raise SurgeryError(f"checkpoint schema {ck.get('schema_hash')} != old schema {old.schema_hash}")
    old_m = RiftNet(ck["model_cfg"], old.card_static)
    old_m.load_state_dict(ck["model"])
    cfg = surgered_config(ck["model_cfg"], old, new, aux, hid)
    torch.manual_seed(seed)   # the aux / hidden-card heads' hidden layers are the only random parts
    new_m = RiftNet(cfg, new.card_static)
    res = new_m.load_state_dict(ck["model"], strict=False)
    stage = new_m.n_stages                       # the stage this surgery adds (1 for a first surgery)
    new_only = set(stage_layers(stage))
    for head in ("aux_head", "hid_head"):        # a head is new only when the source has none
        if not any(k.startswith(head + ".") for k in ck["model"]):
            new_only.add(head)
    bad_missing = [k for k in res.missing_keys if k.split(".")[0] not in new_only]
    if bad_missing or res.unexpected_keys:
        raise SurgeryError(f"state dict mismatch: missing {bad_missing}, unexpected {list(res.unexpected_keys)}")
    for name, layer in new_m.side_layers(stage).items():
        if not bool((layer.weight == 0).all()):
            raise SurgeryError(f"side layer {name} is not zero after surgery")
    old_m.eval(); new_m.eval()
    return old_m, new_m


def guard(model: RiftNet, ck: dict) -> None:
    """Run-time guard for `initFrom` of a surgered checkpoint (spec §3.3): every side weight is zero and the 32
    fixture sums equal `ck["surgery"]["check"]` exactly (CPU fp32). Raises SurgeryError otherwise. `model` must hold
    the checkpoint's weights and the run's static table; it is evaluated on a CPU copy."""
    sg = ck.get("surgery")
    if not sg:
        return
    m = model
    if next(m.parameters()).device.type != "cpu":
        import copy
        m = copy.deepcopy(model).cpu()
    zero = sg.get("zero_layers")                 # a second surgery: only its own stage is zero (the earlier `*_x` are trained)
    for name, layer in m.side_layers().items():
        if zero is not None and name not in zero:
            continue
        if not bool((layer.weight == 0).all()):
            raise SurgeryError(f"surgered checkpoint: side layer {name} has non-zero weights")
    _, v2 = check_inputs(m.cfg)
    got = fixture_sums(m, v2)
    want = sg["check"].get("v2") or sg["check"]
    if got["value"] != want["value"] or got["logit_sum"] != want["logit_sum"]:
        dv = max(abs(a - b) for a, b in zip(got["value"], want["value"]))
        dl = max(abs(a - b) for a, b in zip(got["logit_sum"], want["logit_sum"]))
        raise SurgeryError(f"surgered checkpoint does not reproduce its source net on the fixture positions "
                           f"(max |value diff| {dv:.3g}, max |logit-sum diff| {dl:.3g}); was the static card table changed?")


def table_base_diff(old: Schema, new: Schema) -> int:
    """Card rows whose old static columns differ between the two tables (0 = the surgered net sees the same values)."""
    S0 = old.static_dim
    return int((new.card_static[:, :S0] != old.card_static).any(1).sum())


def surgery(ck: dict, old: Schema, new: Schema, aux: int = 6, frames: list[bytes] | None = None, src: str = "?",
            old_dir: Path | None = None, new_dir: Path | None = None, log=print, hid: int = 2,
            require_exact: bool = False) -> tuple[dict, Level2]:
    probs = additivity_problems(old, new, old_dir, new_dir)
    if probs:
        raise SurgeryError("the new schema is not a strictly additive extension of the old one:\n  " + "\n  ".join(probs))
    nt = table_base_diff(old, new)
    if nt:
        log(f"[surgery] WARNING: {nt} card rows have different values in the old static columns; the level-2 check decides")
    old_m, new_m = surger_model(ck, old, new, aux, hid=hid)
    base, full = schema_dims(old), schema_dims(new)
    v1, v2 = check_inputs(new_m.cfg)
    batches = [(v1, v2)]
    if frames:
        from .dataset import collate
        for i in range(0, len(frames), 64):
            fb = batch_from_numpy(collate(frames[i:i + 64]))
            batches.append((fb, widen(fb, base, full, seed=CHECK_SEED + 2 + i)))
    with single_thread():
        lv = level2(old_m, new_m, batches)
    log(f"[surgery] exactness level 2: {lv}")
    if not lv.passed:
        raise SurgeryError(f"exactness check failed: {lv}")
    if require_exact and not lv.equal:
        raise SurgeryError(f"--require-exact: the surgered net is not bit-identical to its source: {lv}")
    check = dict(fixture_sums(old_m, v1), n=CHECK_N, seed=CHECK_SEED)
    new_sums = fixture_sums(new_m, v2)
    exact = new_sums == {"value": check["value"], "logit_sum": check["logit_sum"]}
    if lv.equal and not exact:
        raise SurgeryError("fixture sums of the new net differ from the old net's although level 2 was bit-identical")
    if not exact:   # passed within the spec's tolerances only: the guard then compares with the new net's own sums
        check["v2"] = new_sums
        log("[surgery] WARNING: not bit-identical (within tolerance); the run-time guard checks the surgered net's own sums")
    out = {
        "model": new_m.state_dict(), "model_cfg": new_m.cfg, "schema_hash": new.schema_hash, "step": 0,
        "card_table_sha256": new.table_sha256, "time": time.time(),
        "surgery": {"from": str(src), "from_step": int(ck.get("step", 0)), "from_schema_hash": old.schema_hash,
                    "from_card_table_sha256": old.table_sha256, "card_table_sha256": new.table_sha256,
                    "base_dims": base, "aux": int(new_m.cfg.get("aux", 0) or 0), "hid": int(new_m.cfg.get("hid", 0) or 0),
                    "stage": int(new_m.n_stages), "zero_layers": sorted(new_m.side_layers(new_m.n_stages)),
                    "level2": str(lv), "check": check},
    }
    return out, lv


def _schema_dir(p: str) -> Path:
    q = Path(p)
    return q.parent if q.suffix == ".json" else q


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--from", dest="src", required=True, help="checkpoint to copy (its 'model' = the served weights)")
    ap.add_argument("--old-schema", required=True, help="schema.json of the source run (card_static.f32 next to it)")
    ap.add_argument("--new-schema", required=True, help="schema.json of the new run (card_static.f32 next to it)")
    ap.add_argument("--out", required=True)
    ap.add_argument("--aux", type=int, default=6, help="auxiliary value outputs (epyc-3: 6; 0 = no aux head)")
    ap.add_argument("--hid", type=int, default=2, help="hidden-card outputs per entity token (epyc-3: 2; 0 = no head); a "
                    "training target only, never used in search")
    ap.add_argument("--frames", nargs="*", default=[], help="v1 .rfs shards / frame files for extra level-2 positions")
    ap.add_argument("--max-frames", type=int, default=2000)
    ap.add_argument("--require-exact", action="store_true", help="refuse (write nothing) unless value and logits are "
                    "bit-identical on every checked position; without it a result inside the spec's tolerances also passes")
    a = ap.parse_args(argv)
    od, nd = _schema_dir(a.old_schema), _schema_dir(a.new_schema)
    old, new = load_schema(od), load_schema(nd)
    ck = torch.load(a.src, map_location="cpu", weights_only=False)
    frames = frames_v1(a.frames, a.max_frames, old.schema_hash) if a.frames else None
    try:
        out, lv = surgery(ck, old, new, a.aux, frames, src=a.src, old_dir=od, new_dir=nd, hid=a.hid, require_exact=a.require_exact)
    except SurgeryError as e:
        print(f"[surgery] REFUSED: {e}", file=sys.stderr)
        return 2
    dst = Path(a.out)
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_name(dst.name + ".tmp")
    torch.save(out, tmp)
    tmp.replace(dst)
    m = out["model_cfg"]
    print(f"[surgery] {a.src} (step {out['surgery']['from_step']}, schema {old.schema_hash}) -> {dst} (schema "
          f"{new.schema_hash}); base_dims {m['base_dims']}{' ext_dims ' + str(m['ext_dims']) if m.get('ext_dims') else ''} "
          f"-> G {m['G']} F {m['F']} A {m['A']} S {m['static_dim']}; stage {out['surgery']['stage']}; "
          f"aux {m.get('aux', 0)}, hid {m.get('hid', 0)}; "
          f"{'bit-identical' if lv.equal else 'NOT bit-identical (within tolerance only)'} on {lv.positions} positions")
    return 0


if __name__ == "__main__":
    sys.exit(main())
