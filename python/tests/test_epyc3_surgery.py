"""epyc-3 WP3: model options, surgery exactness (level 2), anchor slot, ONNX export of a surgered net.
docs/ai/epyc-3-spec.md §3.3-3.5, §5.1, §5.3 (cardIdDropout), acceptance §8.1.

Level 2 runs on a synthetic old checkpoint always and on a real checkpoint when present: RIFTFORGE_E3_CKPT (a step_N.pt
or latest.pt inside <run>/ckpt/), default runs/epyc-2/ckpt/latest.pt of this checkout. The new schema is WP1's
python/riftnet/schema-v2.json + card_table-v2.f32 when they exist and extend the run's schema, else a synthetic
widening (+14 G, +21 F, +1 A, +113 S, the spec's column counts). Real positions: up to RIFTFORGE_E3_POSITIONS (2000)
frames from the run's holdout/ shards, with random values in the new columns. CPU only.

    CUDA_VISIBLE_DEVICES="" PYTHONPATH=python .venv/bin/python -m pytest python/tests/test_epyc3_surgery.py -q
"""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import sys
import time
from pathlib import Path

import numpy as np
import pytest

torch = pytest.importorskip("torch")

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from riftzero import surgery as S  # noqa: E402
from riftzero import wire  # noqa: E402
from riftzero.checkpoints import SlotNotLoaded, install_anchor  # noqa: E402
from riftzero.model import AUX_NAMES, RiftNet, build_from_checkpoint, forward_batch, model_config  # noqa: E402
from riftzero.schema import Schema, load_schema  # noqa: E402

EXTRA = {"G": 14, "F": 21, "A": 1, "S": 113}   # the spec's v2 column counts (§3.2)
ROLES = ["none", "source", "option", "moved", "destination", "payExhaust", "payRecycle", "damage", "pendingSource",
         "picked", "assigned", "current"]


# ---------------------------------------------------------------- helpers

def write_run(d: Path, dims: dict, card_rows: int = 40, shash: int = 1111, table: np.ndarray | None = None,
              names: dict | None = None, seed: int = 0) -> Schema:
    """A run directory with schema.json + card_static.f32 (enough for load_schema / TorchBackend)."""
    d.mkdir(parents=True, exist_ok=True)
    names = names or {k: [f"{k.lower()}{i}" for i in range(dims[k])] for k in "GFAS"}
    if table is None:
        table = np.random.default_rng(seed).normal(size=(card_rows, dims["S"])).astype(np.float32)
        table[:2] = 0
    raw = {"version": 1, "schemaHash": shash, "maxEntities": 64, "maxBattlefields": 2, "maxPtrs": 3,
           "global": {"dim": dims["G"], "names": names["G"]}, "entity": {"dim": dims["F"], "names": names["F"]},
           "action": {"dim": dims["A"], "names": names["A"]}, "ptrRoles": ROLES,
           "cards": {"padIdx": 0, "unknownIdx": 1, "firstCardIdx": 2, "nRows": card_rows, "staticDim": dims["S"],
                     "staticNames": names["S"], "textDim": 0, "nCards": card_rows - 2},
           "cardStaticFile": "card_static.f32"}
    (d / "schema.json").write_text(json.dumps(raw))
    np.ascontiguousarray(table, "<f4").tofile(d / "card_static.f32")
    return load_schema(d)


def widen_run(src: Path, dst: Path, extra: dict = EXTRA, shash: int = 2222, seed: int = 5) -> Schema:
    """A strictly additive synthetic extension of the run in `src`: names appended, old table columns kept, random
    values in the new static columns."""
    old = load_schema(src)
    names = {k: old.names(k) + [f"v2:{k}{i}" for i in range(extra[k])] for k in "GFAS"}
    dims = {k: len(v) for k, v in names.items()}
    rng = np.random.default_rng(seed)
    ext = rng.normal(size=(old.card_rows, extra["S"])).astype(np.float32)
    ext[:2] = 0
    table = np.concatenate([old.card_static, ext], 1)
    raw = json.loads((src / "schema.json").read_text())
    raw["schemaHash"] = shash
    raw["global"] = {"dim": dims["G"], "names": names["G"]}
    raw["entity"] = {"dim": dims["F"], "names": names["F"]}
    raw["action"] = {"dim": dims["A"], "names": names["A"]}
    raw["cards"] = dict(raw["cards"], staticDim=dims["S"], staticNames=names["S"])
    raw["cardStaticFile"] = "card_static.f32"
    dst.mkdir(parents=True, exist_ok=True)
    (dst / "schema.json").write_text(json.dumps(raw))
    np.ascontiguousarray(table, "<f4").tofile(dst / "card_static.f32")
    for f in ("card_index.json",):
        if (src / f).exists():
            shutil.copyfile(src / f, dst / f)
    return load_schema(dst)


def old_checkpoint(schema: Schema, size: str = "small", seed: int = 3) -> dict:
    """A v1 checkpoint with non-trivial weights (biases and the `unknown` vector too)."""
    torch.manual_seed(seed)
    m = RiftNet(model_config(schema, size), schema.card_static)
    with torch.no_grad():
        for p in m.parameters():
            p.add_(torch.randn_like(p) * 0.05)
    return {"model": m.state_dict(), "model_cfg": m.cfg, "schema_hash": schema.schema_hash, "step": 1234}


@pytest.fixture()
def pair(tmp_path):
    old = write_run(tmp_path / "old", {"G": 30, "F": 20, "A": 25, "S": 16})
    new = widen_run(tmp_path / "old", tmp_path / "new")
    return tmp_path, old, new


def outputs(m, b, train=False):
    return S.run(m, b, train)


# ---------------------------------------------------------------- model options

def test_plain_config_unchanged(pair):
    _, old, _ = pair
    c = model_config(old, "small")
    assert "base_dims" not in c and "aux" not in c
    assert model_config(old, "small", base_dims={"G": old.G, "F": old.F, "A": old.A, "S": old.static_dim}) == c
    m = RiftNet(c, old.card_static)
    assert m.base is None and m.side_layers() == {} and m.aux_head is None
    assert not any(k.split(".")[0] in ("glob_x", "ent_x", "act_x", "static_x", "aux_head") for k in m.state_dict())


def test_old_checkpoint_loads_and_gives_identical_outputs(pair, tmp_path):
    _, old, _ = pair
    ck = old_checkpoint(old)
    torch.save(ck, tmp_path / "old.pt")
    ref = RiftNet(ck["model_cfg"], old.card_static)
    ref.load_state_dict(ck["model"])
    m = build_from_checkpoint(torch.load(tmp_path / "old.pt", weights_only=False), old.card_static)
    b = S.synthetic_v1({"G": old.G, "F": old.F, "A": old.A}, old.card_rows, old.n_roles, old.P, n=16)
    for train in (False, True):
        (v0, l0), (v1, l1) = outputs(ref, b, train), outputs(m, b, train)
        assert torch.equal(v0, v1) and torch.equal(l0, l1)


def test_aux_head_outputs_and_no_effect_on_value_logits(pair):
    _, old, _ = pair
    ck = old_checkpoint(old)
    plain = RiftNet(ck["model_cfg"], old.card_static)
    plain.load_state_dict(ck["model"])
    torch.manual_seed(0)
    withaux = RiftNet(dict(ck["model_cfg"], aux=6), old.card_static)
    res = withaux.load_state_dict(ck["model"], strict=False)
    assert all(k.startswith("aux_head.") for k in res.missing_keys) and not res.unexpected_keys
    b = S.synthetic_v1({"G": old.G, "F": old.F, "A": old.A}, old.card_rows, old.n_roles, old.P, n=8)
    v0, l0 = outputs(plain, b)
    v1, l1 = outputs(withaux, b)
    assert torch.equal(v0, v1) and torch.equal(l0, l1)
    withaux.eval()
    with torch.no_grad():
        v2, l2, aux = withaux(*(b[k] for k in S.INPUT_NAMES), return_aux=True)
        v3, l3, aux3 = forward_batch(withaux, b, return_aux=True)
        _, _, none = plain(*(b[k] for k in S.INPUT_NAMES), return_aux=True)
    assert torch.equal(v2, v0) and torch.equal(l2, l0) and torch.equal(aux, aux3) and none is None
    assert aux.shape == (8, len(AUX_NAMES))
    # last layer zero: fdiff tanh(0) = 0, point counts 0, turnsLeft sigmoid(0) = 0.5
    assert torch.equal(aux[:, :5], torch.zeros(8, 5)) and torch.equal(aux[:, 5], torch.full((8,), 0.5))
    assert len(forward_batch(withaux, b)) == 2


def test_card_id_dropout(pair):
    _, old, _ = pair
    ck = old_checkpoint(old)
    b = S.synthetic_v1({"G": old.G, "F": old.F, "A": old.A}, old.card_rows, old.n_roles, old.P, n=8)
    base = RiftNet(ck["model_cfg"], old.card_static)
    base.load_state_dict(ck["model"])
    ref_eval = outputs(base, b, False)
    for rate in (0.1, 0.5, 1.0):   # eval mode: identical at any rate
        m = RiftNet(ck["model_cfg"], old.card_static, card_id_dropout=rate)
        m.load_state_dict(ck["model"])
        v, lg = outputs(m, b, False)
        assert torch.equal(v, ref_eval[0]) and torch.equal(lg, ref_eval[1])
    # rate 0 in training mode draws no random numbers (the training RNG stream is today's)
    st = torch.get_rng_state()
    outputs(base, b, True)
    assert torch.equal(st, torch.get_rng_state())
    # training mode, rate 1: only embedding row 1 is used — scrambling every other card row changes nothing
    m1 = RiftNet(ck["model_cfg"], old.card_static, card_id_dropout=1.0)
    m1.load_state_dict(ck["model"])
    v_a, l_a = outputs(m1, b, True)
    with torch.no_grad():
        m1.card_emb.weight[2:] = torch.randn_like(m1.card_emb.weight[2:])
    v_b, l_b = outputs(m1, b, True)
    assert torch.equal(v_a, v_b) and torch.equal(l_a, l_b)
    # ... but the static row still uses the true index: scrambling the static table changes the outputs
    m1.card_static[2:] = torch.randn_like(m1.card_static[2:])
    v_c, _ = outputs(m1, b, True)
    assert not torch.equal(v_a, v_c)
    # and without dropout the scrambled embedding rows do matter (the check above is not vacuous)
    m0 = RiftNet(ck["model_cfg"], old.card_static)
    m0.load_state_dict(ck["model"])
    v_d, _ = outputs(m0, b, True)
    with torch.no_grad():
        m0.card_emb.weight[2:] = torch.randn_like(m0.card_emb.weight[2:])
    assert not torch.equal(v_d, outputs(m0, b, True)[0])


# ---------------------------------------------------------------- surgery, level 2 (synthetic)

def test_surgered_net_is_bit_exact_synthetic(pair):
    _, old, new = pair
    ck = old_checkpoint(old)
    old_m, new_m = S.surger_model(ck, old, new, aux=6)
    assert set(new_m.side_layers()) == {"glob_x", "ent_x", "act_x", "static_x"}
    assert all(l.bias is None for l in new_m.side_layers().values())
    base, full = S.schema_dims(old), S.schema_dims(new)
    batches = []
    for i, (n, nE, nA) in enumerate([(32, 40, 12), (7, 3, 1), (64, 70, 30)]):
        v1 = S.synthetic_v1(base, old.card_rows, old.n_roles, old.P, n=n, seed=100 + i, nE=nE, nA=nA)
        batches.append((v1, S.widen(v1, base, full, seed=200 + i)))
    for threads in (1, 4):
        torch.set_num_threads(threads)
        lv = S.level2(old_m, new_m, batches)
        assert lv.equal and lv.max_value_diff == 0.0 and lv.max_logit_diff == 0.0 and lv.passed, str(lv)
    # sanity: once a side layer learns, the new columns do change the outputs
    with torch.no_grad():
        new_m.ent_x.weight.add_(0.01)
    assert not S.level2(old_m, new_m, batches[:1]).equal


def test_side_layers_get_gradient_from_step_one(pair):
    _, old, new = pair
    _, new_m = S.surger_model(old_checkpoint(old), old, new, aux=6)
    base, full = S.schema_dims(old), S.schema_dims(new)
    v1 = S.synthetic_v1(base, old.card_rows, old.n_roles, old.P, n=8)
    v2 = S.widen(v1, base, full)
    new_m.train()
    v, lg, aux = new_m(*(v2[k] for k in S.INPUT_NAMES), return_aux=True)
    (v.sum() + lg[torch.isfinite(lg)].sum() + aux.sum()).backward()
    for name, layer in new_m.side_layers().items():
        assert layer.weight.grad is not None and float(layer.weight.grad.abs().sum()) > 0, name
    assert float(new_m.aux_head[2].weight.grad.abs().sum()) > 0


def test_surgery_cli_guard_and_refusals(pair):
    tmp, old, new = pair
    ck = old_checkpoint(old)
    torch.save(ck, tmp / "step_1234.pt")
    out = tmp / "init" / "v2.pt"
    rc = S.main(["--from", str(tmp / "step_1234.pt"), "--old-schema", str(tmp / "old" / "schema.json"),
                 "--new-schema", str(tmp / "new" / "schema.json"), "--out", str(out)])
    assert rc == 0 and out.exists()
    c = torch.load(out, weights_only=False)
    assert c["step"] == 0 and "optimizer" not in c and c["schema_hash"] == new.schema_hash
    assert c["model_cfg"]["base_dims"] == S.schema_dims(old) and c["model_cfg"]["aux"] == 6
    sg = c["surgery"]
    assert sg["from_step"] == 1234 and sg["from_schema_hash"] == old.schema_hash
    assert sg["card_table_sha256"] == new.table_sha256 == c["card_table_sha256"] and len(sg["check"]["value"]) == 32
    # every old tensor copied as is
    for k, t in ck["model"].items():
        assert torch.equal(c["model"][k], t), k
    m = build_from_checkpoint(c, new.card_static)
    S.guard(m, c)                                        # passes
    with torch.no_grad():
        m.act_x.weight[0, 0] = 1e-3                      # a tampered side layer
    with pytest.raises(S.SurgeryError, match="act_x"):
        S.guard(m, c)
    m = build_from_checkpoint(c, new.card_static)
    bad = dict(c, surgery=dict(sg, check=dict(sg["check"], value=[x + 1e-7 for x in sg["check"]["value"]])))
    with pytest.raises(S.SurgeryError, match="reproduce"):
        S.guard(m, bad)
    m.card_static[2, 0] += 1.0                           # a changed static value in an old column
    with pytest.raises(S.SurgeryError):
        S.guard(m, c)
    S.guard(build_from_checkpoint(ck, old.card_static), ck)   # no surgery key: nothing to check

    # refusals write nothing
    renamed = json.loads((tmp / "new" / "schema.json").read_text())
    renamed["entity"]["names"][3] = "redefined"
    (tmp / "bad").mkdir()
    (tmp / "bad" / "schema.json").write_text(json.dumps(renamed))
    shutil.copyfile(tmp / "new" / "card_static.f32", tmp / "bad" / "card_static.f32")
    out2 = tmp / "init" / "bad.pt"
    assert S.main(["--from", str(tmp / "step_1234.pt"), "--old-schema", str(tmp / "old" / "schema.json"),
                   "--new-schema", str(tmp / "bad" / "schema.json"), "--out", str(out2)]) == 2
    assert not out2.exists()
    probs = S.additivity_problems(old, load_schema(tmp / "bad"))
    assert len(probs) == 1 and "F:" in probs[0] and "column 3" in probs[0]
    # a changed old static column fails level 2
    t = new.card_static.copy()
    t[5, 2] += 0.5
    write_run(tmp / "tab", S.schema_dims(new), card_rows=new.card_rows, shash=new.schema_hash, table=t,
              names={k: new.names(k) for k in "GFAS"})
    with pytest.raises(S.SurgeryError, match="exactness"):
        S.surgery(ck, old, load_schema(tmp / "tab"), log=lambda *_: None)
    # a surgered checkpoint presented with the schema it came FROM is refused (its widths are the new schema's; a second
    # surgery, from the schema it is in, is test_schema_v3_surgery.py); a checkpoint from another schema is refused
    with pytest.raises(S.SurgeryError, match="input widths"):
        S.surgered_config(c["model_cfg"], old, new, 6)
    with pytest.raises(S.SurgeryError, match="schema"):
        S.surger_model(dict(ck, schema_hash=99), old, new)


# ---------------------------------------------------------------- level 2 on a real checkpoint

def _real_ckpt() -> Path | None:
    p = Path(os.environ.get("RIFTFORGE_E3_CKPT", ROOT / "runs" / "epyc-2" / "ckpt" / "latest.pt"))
    return p if p.is_file() else None


def _v2_from_wp1(run: Path, dst: Path) -> Path | None:
    """WP1's schema-v2.json as a run directory, when it exists and extends the run's schema."""
    sj = ROOT / "python" / "riftnet" / "schema-v2.json"
    if not sj.exists():
        return None
    raw = json.loads(sj.read_text())
    tf = ROOT / "python" / "riftnet" / raw["cards"].get("tableFile", "card_table-v2.f32")
    if not tf.exists():
        return None
    dst.mkdir(parents=True, exist_ok=True)
    raw["cardStaticFile"] = "card_static.f32"
    (dst / "schema.json").write_text(json.dumps(raw))
    shutil.copyfile(tf, dst / "card_static.f32")
    return dst


@pytest.mark.skipif(_real_ckpt() is None, reason="no real checkpoint (RIFTFORGE_E3_CKPT or runs/epyc-2/ckpt/latest.pt)")
def test_level2_real_checkpoint(tmp_path):
    ckp = _real_ckpt()
    run = ckp.parent.parent
    old = load_schema(run)
    nd = _v2_from_wp1(run, tmp_path / "wp1")
    if nd is None or S.additivity_problems(old, load_schema(nd)):
        nd = tmp_path / "v2"
        widen_run(run, nd)
    new = load_schema(nd)
    ck = torch.load(ckp, map_location="cpu", weights_only=False)
    out, lv = S.surgery(ck, old, new, aux=6, src=str(ckp), log=lambda *_: None)
    assert lv.equal, str(lv)
    m = build_from_checkpoint(out, new.card_static)
    S.guard(m, out)
    old_m, new_m = S.surger_model(ck, old, new)
    n_max = int(os.environ.get("RIFTFORGE_E3_POSITIONS", 2000))
    shards = sorted((run / "holdout").glob("*.rfs")) if (run / "holdout").is_dir() else []
    frames = S.frames_v1(shards, n_max, old.schema_hash) if shards else []
    base, full = S.schema_dims(old), S.schema_dims(new)
    from riftzero.dataset import collate
    batches = []
    for i in range(0, len(frames), 64):
        b = S.batch_from_numpy(collate(frames[i:i + 64]))
        batches.append((b, S.widen(b, base, full, seed=i)))
    v1 = S.synthetic_v1(base, old.card_rows, old.n_roles, old.P, n=256, seed=7)
    batches.append((v1, S.widen(v1, base, full, seed=8)))
    torch.set_num_threads(min(8, os.cpu_count() or 1))
    lv = S.level2(old_m, new_m, batches)
    print(f"\n[level 2, real checkpoint {ckp.name} step {ck.get('step')}, {len(frames)} real + 256 synthetic] {lv}")
    assert lv.equal and lv.max_value_diff == 0.0 and lv.max_logit_diff == 0.0, str(lv)


# ---------------------------------------------------------------- ONNX

def test_onnx_export_of_surgered_net(pair, tmp_path):
    pytest.importorskip("onnx")
    pytest.importorskip("onnxruntime")
    from riftzero.export import export_onnx
    _, old, new = pair
    _, m = S.surger_model(old_checkpoint(old, size="tiny"), old, new, aux=6)
    with torch.no_grad():   # non-zero side weights, so the export really carries them
        for layer in m.side_layers().values():
            layer.weight.normal_(0, 0.05)
    used, diffs = export_onnx(m, new, tmp_path / "v2.onnx")
    assert (tmp_path / "v2.onnx").exists() and diffs is not None
    assert diffs["value"] <= 1e-4 and diffs["logits"] <= 1e-4, diffs
    # the side layers are in the graph: zeroing them changes the torch outputs, so the match above covers them
    import onnxruntime as ort
    from riftzero.export import NAMES, random_inputs
    inp = random_inputs(m, new, B=4, nE=9, nA=5, seed=3)
    sess = ort.InferenceSession(str(tmp_path / "v2.onnx"), providers=["CPUExecutionProvider"])
    names = {i.name for i in sess.get_inputs()}
    v, lg = sess.run(["value", "logits"], {n: t.numpy() for n, t in zip(NAMES, inp) if n in names})
    with torch.no_grad():
        tv, tl = m(*inp)
    fin = torch.isfinite(tl).numpy()
    assert np.abs(v - tv.numpy()).max() <= 1e-4 and np.abs(lg[fin] - tl.numpy()[fin]).max() <= 1e-4


# ---------------------------------------------------------------- anchor slot

def obs(schema: Schema, slot: int, seed: int = 0, n_e: int = 6, n_a: int = 3) -> wire.Obs:
    rng = np.random.default_rng(seed)
    o = wire.Obs(tag=(slot << 24) | (seed + 1), player=0, n_e=n_e, n_a=n_a,
                 global_=rng.normal(size=schema.G).astype(np.float32),
                 entities=rng.normal(size=(n_e, schema.F)).astype(np.float32),
                 card_idx=rng.integers(0, schema.card_rows, n_e).astype(np.int32),
                 actions=rng.normal(size=(n_a, schema.A)).astype(np.float32),
                 ptr_idx=rng.integers(-1, n_e, (n_a, schema.P)).astype(np.int32),
                 ptr_role=rng.integers(0, schema.n_roles, (n_a, schema.P)).astype(np.int32),
                 ptr_val=rng.normal(size=(n_a, schema.P)).astype(np.float32))
    return wire.parse_obs(wire.pack_obs(o, schema.schema_hash))


def test_install_anchor(tmp_path):
    a, b = tmp_path / "a.pt", tmp_path / "b.pt"
    a.write_bytes(b"anchor-a")
    b.write_bytes(b"anchor-b")
    dst = install_anchor(tmp_path / "run", a)
    assert dst == tmp_path / "run" / "ckpt" / "anchor.pt" and dst.read_bytes() == b"anchor-a"
    mt = dst.stat().st_mtime_ns
    time.sleep(0.01)
    assert install_anchor(tmp_path / "run", a) == dst and dst.stat().st_mtime_ns == mt   # never rewritten
    with pytest.raises(RuntimeError, match="differs"):
        install_anchor(tmp_path / "run", b)
    with pytest.raises(FileNotFoundError):
        install_anchor(tmp_path / "run", tmp_path / "missing.pt")


def test_mock_backend_anchor_slot(tmp_path):
    from riftzero.mock_backend import MockBackend
    sch = write_run(tmp_path / "run", {"G": 6, "F": 5, "A": 4, "S": 3})
    mb = MockBackend(slot_value=True, run_dir=tmp_path / "run")
    assert mb.n_slots == 3
    assert [round(mb.infer([obs(sch, s)])[0][0], 6) for s in (0, 1, 2)] == [0.0, 0.1, 0.2]
    for bad in (3, 7):
        with pytest.raises(SlotNotLoaded):
            mb.infer([obs(sch, bad)])
    (tmp_path / "run" / "ckpt").mkdir()
    (tmp_path / "run" / "ckpt" / "anchor.pt").write_bytes(b"x")
    mb.maybe_reload()
    assert mb.n_slots == 4 and round(mb.infer([obs(sch, 3)])[0][0], 6) == 0.3
    assert MockBackend().n_slots == 3 and MockBackend(anchor=True).n_slots == 4


@pytest.fixture()
def no_cuda(monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)


def test_torch_backend_anchor_and_strict_slots(tmp_path, no_cuda):
    from riftzero.dataset import collate_obs
    from riftzero.torch_backend import TorchBackend
    old = write_run(tmp_path / "old", {"G": 30, "F": 20, "A": 25, "S": 16})
    new = widen_run(tmp_path / "old", tmp_path / "run")
    cks = {}
    for name, seed in (("latest", 1), ("anchor", 2), ("best", 3)):
        out, _ = S.surgery(old_checkpoint(old, "tiny", seed=seed), old, new, aux=6, log=lambda *_: None)
        cks[name] = out
    d = tmp_path / "run" / "ckpt"
    d.mkdir()
    torch.save(cks["latest"], d / "latest.pt")
    install_anchor(tmp_path / "run", _save(tmp_path / "anchor-src.pt", cks["anchor"]))
    cfg = {"inference": {"allowCpu": True, "gpus": [0], "dtype": "bf16"}}
    be = TorchBackend(tmp_path / "run", new, cfg, None)
    assert be.n_slots == 4 and set(be.models) == {0, 3}

    def direct(ck, batch):
        m = build_from_checkpoint(ck, new.card_static).eval()
        b = collate_obs(batch)
        with torch.inference_mode():
            v, lg = m(*(torch.from_numpy(b[k]) for k in ("global", "entities", "card_idx", "entity_mask", "actions",
                                                          "action_mask", "ptr_idx", "ptr_role", "ptr_val")))
        return [(float(v[i]), lg[i, : o.n_a].numpy()) for i, o in enumerate(batch)]

    def same(a, b):
        return all(x[0] == y[0] and np.array_equal(x[1], y[1]) for x, y in zip(a, b))

    for slot, ck in ((0, "latest"), (3, "anchor")):
        batch = [obs(new, slot, seed=s) for s in range(5)]
        assert same(be.infer(batch), direct(cks[ck], batch)), slot
    batch3 = [obs(new, 3, seed=s) for s in range(5)]
    assert not same(be.infer(batch3), direct(cks["latest"], batch3))      # the anchor is not the latest net
    # legacy fallbacks: best.pt / eval.pt absent -> latest answers (bundles without them rely on this)
    for slot in (1, 2):
        batch = [obs(new, slot, seed=s) for s in range(3)]
        assert same(be.infer(batch), direct(cks["latest"], batch))
    # best.pt appearing after the last reload is loaded on demand, not served by latest
    torch.save(cks["best"], d / "best.pt")
    batch = [obs(new, 1, seed=s) for s in range(3)]
    assert same(be.infer(batch), direct(cks["best"], batch)) and 1 in be.models
    # unknown slot: error
    with pytest.raises(SlotNotLoaded):
        be.infer([obs(new, 5)])
    # no anchor file: slot 3 is an error, never latest; 3 slots advertised as before
    shutil.rmtree(tmp_path / "run2", ignore_errors=True)
    (tmp_path / "run2" / "ckpt").mkdir(parents=True)
    for f in ("schema.json", "card_static.f32"):
        shutil.copyfile(tmp_path / "run" / f, tmp_path / "run2" / f)
    torch.save(cks["latest"], tmp_path / "run2" / "ckpt" / "latest.pt")
    be2 = TorchBackend(tmp_path / "run2", new, cfg, None)
    assert be2.n_slots == 3
    with pytest.raises(SlotNotLoaded, match="anchor"):
        be2.infer([obs(new, 3)])
    # a v1 checkpoint cannot be the anchor of a v2 run (schema check)
    torch.save(old_checkpoint(old, "tiny"), tmp_path / "run2" / "ckpt" / "anchor.pt")
    with pytest.raises(RuntimeError, match="schema"):
        be2.maybe_reload()


def _save(p: Path, ck: dict) -> Path:
    torch.save(ck, p)
    return p


def test_server_answers_unloaded_slot_with_error_and_keeps_serving(tmp_path):
    from riftzero.infer_server import Server
    from riftzero.mock_backend import MockBackend
    sch = write_run(tmp_path / "run", {"G": 6, "F": 5, "A": 4, "S": 3})

    class W:
        def __init__(self):
            self.frames = []

        def write(self, b):
            self.frames.append(b[4:])

    async def go():
        srv = Server(MockBackend(), sch.schema_hash, 64, 1.0, 999, None)
        w = W()
        task = asyncio.create_task(srv.batcher())
        for i in range(60):   # more than MAX_CONSECUTIVE_FAILURES batches for an unloaded slot
            await srv.queue.put((obs(sch, 3, seed=i), w))
            await asyncio.sleep(0.003)
        await srv.queue.put((obs(sch, 0, seed=99), w))
        await asyncio.sleep(0.05)
        task.cancel()
        return srv, w

    srv, w = asyncio.run(go())
    errs = [f for f in w.frames if int.from_bytes(f[:4], "little") == wire.ERR_MAGIC]
    oks = [f for f in w.frames if int.from_bytes(f[:4], "little") == wire.RES_MAGIC]
    assert len(errs) == 60 and len(oks) == 1
    assert "SlotNotLoaded" in wire.parse_error(errs[0])[1]
    assert srv.consecutive_failures == 0 and srv.stats["badSlotRequests"] == 60
