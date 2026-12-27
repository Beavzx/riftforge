"""Schema v3 (docs/ai/schema-v3-spec.md §5-6): a second surgery, from a net that was itself surgered and trained.

- synthetic: v1 net -> surgery -> "training" (every weight moved, the stage-1 side layers too) -> second surgery to a
  wider schema: `*_x2` are zero, everything else is the source's, value and logits are bit-identical on the old inputs
  for any values in the new columns (eval and train mode, 1 and 4 threads), the guard passes and refuses a net whose
  new layers moved, and a third stage works the same way.
- real, when present: epyc-3's v2 net (RIFTFORGE_V3_CKPT, default the newest ~/ckpt-archive/epyc-3/step_N.pt, with
  RIFTFORGE_V3_RUN, default ~/riftforge/runs/epyc-3, for its schema.json + card_static.f32; both read only) against
  python/riftnet/schema-v3.json: level 2 on the run's hold-out frames with random values in the new columns, and on
  PAIRED real frames, the same positions encoded by the v2 and the v3 encoder (tools/schema-golden.ts --frames).

    CUDA_VISIBLE_DEVICES="" PYTHONPATH=python .venv/bin/python -m pytest python/tests/test_schema_v3_surgery.py -q
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest

torch = pytest.importorskip("torch")

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))
sys.path.insert(0, str(ROOT / "python" / "tests"))

from riftzero import surgery as S  # noqa: E402
from riftzero.model import RiftNet, build_from_checkpoint, stage_layers  # noqa: E402
from riftzero.schema import load_schema  # noqa: E402
from test_epyc3_surgery import old_checkpoint, widen_run, write_run  # noqa: E402

V3_EXTRA = {"G": 9, "F": 7, "A": 0, "S": 0}    # as schema v3: new global and entity columns only


def trained(ck: dict, seed: int = 11) -> dict:
    """The surgered checkpoint after "training": every parameter moved, the side layers and head outputs included."""
    g = torch.Generator().manual_seed(seed)
    model = {k: (v + 0.03 * torch.randn(v.shape, generator=g) if v.is_floating_point() else v.clone()) for k, v in ck["model"].items()}
    out = {"model": model, "model_cfg": dict(ck["model_cfg"]), "schema_hash": ck["schema_hash"], "step": 4321}
    return out


@pytest.fixture()
def three(tmp_path):
    v1 = write_run(tmp_path / "v1", {"G": 30, "F": 20, "A": 25, "S": 16})
    v2 = widen_run(tmp_path / "v1", tmp_path / "v2")
    v3 = widen_run(tmp_path / "v2", tmp_path / "v3", extra=V3_EXTRA, shash=3333, seed=6)
    ck1 = old_checkpoint(v1)
    ck2, lv = S.surgery(ck1, v1, v2, aux=6, hid=2, log=lambda *_: None)
    assert lv.equal
    return tmp_path, v1, v2, v3, trained(ck2)


def batches_for(old, new, sizes=((32, 40, 12), (7, 3, 1), (64, 70, 30))):
    base, full = S.schema_dims(old), S.schema_dims(new)
    out = []
    for i, (n, nE, nA) in enumerate(sizes):
        a = S.synthetic_v1(base, old.card_rows, old.n_roles, old.P, n=n, seed=300 + i, nE=nE, nA=nA)
        out.append((a, S.widen(a, base, full, seed=400 + i)))
    return out


def test_second_surgery_is_bit_exact_and_keeps_the_trained_side_layers(three):
    _, _, v2, v3, ck2 = three
    assert all(bool((ck2["model"][f"{n}.weight"] != 0).any()) for n in ("glob_x", "ent_x", "act_x", "static_x"))
    old_m, new_m = S.surger_model(ck2, v2, v3)
    cfg = new_m.cfg
    assert cfg["base_dims"] == ck2["model_cfg"]["base_dims"] and cfg["ext_dims"] == [S.schema_dims(v2)]
    assert cfg["aux"] == 6 and cfg["hid"] == 2
    # the new stage: zero, bias-free, only where a layout grew; everything else is the source net's tensor
    assert set(new_m.side_layers(2)) == {"glob_x2", "ent_x2"}
    assert all(l.bias is None and bool((l.weight == 0).all()) for l in new_m.side_layers(2).values())
    sd = new_m.state_dict()
    for k, v in ck2["model"].items():
        assert torch.equal(sd[k], v), k
    assert set(sd) - set(ck2["model"]) == {"glob_x2.weight", "ent_x2.weight"}
    b = batches_for(v2, v3)
    for threads in (1, 4):
        torch.set_num_threads(threads)
        lv = S.level2(old_m, new_m, b)
        assert lv.equal and lv.max_value_diff == 0.0 and lv.max_logit_diff == 0.0 and lv.passed, str(lv)
    # the heads are carried too
    a, c = b[0]
    with torch.no_grad():
        o0 = old_m(*(a[k] for k in S.INPUT_NAMES), return_aux=True, return_hid=True)
        o1 = new_m(*(c[k] for k in S.INPUT_NAMES), return_aux=True, return_hid=True)
    assert torch.equal(o0[2], o1[2]) and torch.equal(o0[3], o1[3])
    # sanity: once the new stage learns, the new columns change the outputs
    with torch.no_grad():
        new_m.ent_x2.weight.add_(0.01)
    assert not S.level2(old_m, new_m, b[:1]).equal


def test_second_surgery_checkpoint_guard(three, tmp_path):
    _, _, v2, v3, ck2 = three
    out, lv = S.surgery(ck2, v2, v3, log=lambda *_: None)
    assert lv.equal and out["surgery"]["stage"] == 2 and out["surgery"]["zero_layers"] == ["ent_x2", "glob_x2"]
    assert out["schema_hash"] == v3.schema_hash and out["step"] == 0
    torch.save(out, tmp_path / "v3.pt")
    ck = torch.load(tmp_path / "v3.pt", map_location="cpu", weights_only=False)
    m = build_from_checkpoint(ck, v3.card_static)
    S.guard(m, ck)                                   # passes although the stage-1 side layers are far from zero
    with torch.no_grad():
        m.glob_x2.weight.add_(1e-3)
    with pytest.raises(S.SurgeryError, match="glob_x2"):
        S.guard(m, ck)
    # a second surgery keeps the source's heads: asking for others is refused
    with pytest.raises(S.SurgeryError, match="aux"):
        S.surgery(ck2, v2, v3, aux=3, log=lambda *_: None)


def test_third_stage_and_plain_models_unchanged(three, tmp_path):
    _, v1, v2, v3, ck2 = three
    out3, _ = S.surgery(ck2, v2, v3, log=lambda *_: None)
    v4 = widen_run(tmp_path / "v3", tmp_path / "v4", extra={"G": 2, "F": 3, "A": 1, "S": 4}, shash=4444, seed=9)
    ck3 = trained({"model": out3["model"], "model_cfg": out3["model_cfg"], "schema_hash": out3["schema_hash"]}, seed=12)
    old_m, new_m = S.surger_model(ck3, v3, v4)
    assert new_m.n_stages == 3 and set(new_m.side_layers(3)) == set(stage_layers(3))
    assert S.level2(old_m, new_m, batches_for(v3, v4)).equal
    # a net without ext_dims has the layers and the outputs it always had
    plain = RiftNet(ck2["model_cfg"], v2.card_static)
    assert plain.n_stages == 1 and not any(re.search(r"_x\d", k) for k in plain.state_dict())
    assert set(plain.side_layers()) == {"glob_x", "ent_x", "act_x", "static_x"}


# ---------------------------------------------------------------- epyc-3's net, when present

def _real() -> tuple[Path, Path] | None:
    run = Path(os.environ.get("RIFTFORGE_V3_RUN", Path.home() / "riftforge" / "runs" / "epyc-3"))
    ck = os.environ.get("RIFTFORGE_V3_CKPT")
    if ck is None:
        cands = sorted(Path.home().glob("ckpt-archive/epyc-3/step_*.pt"), key=lambda p: int(p.stem.split("_")[1]))
        ck = cands[-1] if cands else None
    if ck is None or not Path(ck).is_file() or not (run / "schema.json").is_file():
        return None
    return Path(ck), run


def _v3_run(dst: Path) -> Path:
    raw = json.loads((ROOT / "python" / "riftnet" / "schema-v3.json").read_text())
    dst.mkdir(parents=True, exist_ok=True)
    raw["cardStaticFile"] = "card_static.f32"
    (dst / "schema.json").write_text(json.dumps(raw))
    shutil.copyfile(ROOT / "python" / "riftnet" / raw["cards"]["tableFile"], dst / "card_static.f32")
    return dst


@pytest.mark.skipif(_real() is None, reason="no epyc-3 checkpoint / run directory (RIFTFORGE_V3_CKPT, RIFTFORGE_V3_RUN)")
def test_level2_epyc3_checkpoint_to_schema_v3(tmp_path):
    ckp, run = _real()
    old, new = load_schema(run), load_schema(_v3_run(tmp_path / "v3"))
    assert not S.additivity_problems(old, new, run, None), S.additivity_problems(old, new)
    assert S.table_base_diff(old, new) == 0, "the run's static card table differs from python/riftnet/card_table-v2.f32"
    ck = torch.load(ckp, map_location="cpu", weights_only=False)
    out, lv = S.surgery(ck, old, new, src=str(ckp), log=lambda *_: None)
    assert lv.equal, str(lv)
    S.guard(build_from_checkpoint(out, new.card_static), out)
    old_m, new_m = S.surger_model(ck, old, new)
    base, full = S.schema_dims(old), S.schema_dims(new)
    from riftzero.dataset import collate
    torch.set_num_threads(4)
    # (a) the run's hold-out frames (real v2 inputs), random values in the v3 columns
    n_max = int(os.environ.get("RIFTFORGE_V3_POSITIONS", 2000))
    shards = sorted((run / "holdout").glob("*.rfs"))[-4:]
    frames = S.frames_v1(shards, n_max, old.schema_hash) if shards else []
    batches = []
    for i in range(0, len(frames), 64):
        b = S.batch_from_numpy(collate(frames[i:i + 64]))
        batches.append((b, S.widen(b, base, full, seed=i)))
    lv = S.level2(old_m, new_m, batches)
    print(f"\n[level 2, {ckp.name} step {ck.get('step')}, {len(frames)} hold-out frames, random v3 columns] {lv}")
    assert len(frames) > 0 and lv.equal and lv.max_value_diff == 0.0 and lv.max_logit_diff == 0.0, str(lv)
    # (b) paired frames: the same positions from the v2 and the v3 encoder
    node = shutil.which("node")
    if node is None or not (ROOT / "node_modules").exists():
        pytest.skip("no node / node_modules: the paired-frame part needs the TS encoder")
    games = os.environ.get("RIFTFORGE_V3_PAIR_GAMES", "8")
    pair = []
    for v in ("2", "3"):
        f = tmp_path / f"frames-v{v}.bin"
        env = dict(os.environ, RIFTFORGE_SCHEMA=v)
        r = subprocess.run([node, "--import", "tsx", "tools/schema-golden.ts", "--frames", str(f), "--limit-games", games],
                           cwd=ROOT, env=env, capture_output=True, text=True)
        assert r.returncode == 0, r.stderr[-2000:]
        pair.append(S.frames_v1([f], 10 ** 9, None))
    f2, f3 = pair
    assert len(f2) == len(f3) > 100
    nonzero = 0
    batches = []
    for i in range(0, len(f2), 64):
        b2, b3 = S.batch_from_numpy(collate(f2[i:i + 64])), S.batch_from_numpy(collate(f3[i:i + 64]))
        assert torch.equal(b3["global"][:, :base["G"]], b2["global"]) and torch.equal(b3["entities"][..., :base["F"]], b2["entities"])
        nonzero += int((b3["global"][:, base["G"]:] != 0).any(1).sum()) + int((b3["entities"][..., base["F"]:] != 0).any(-1).any(-1).sum())
        batches.append((b2, b3))
    lv = S.level2(old_m, new_m, batches)
    print(f"[level 2, paired v2 / v3 frames of {len(f2)} golden positions] {lv}")
    assert nonzero > len(f2) // 2, "the v3 columns are hardly ever set in the paired frames"
    assert lv.equal and lv.max_value_diff == 0.0 and lv.max_logit_diff == 0.0, str(lv)


def test_onnx_export_of_a_two_stage_net(tmp_path):
    """The exported graph carries both stages of side layers (the browser and any ONNX consumer run a v3 net as is)."""
    pytest.importorskip("onnx")
    pytest.importorskip("onnxruntime")
    from riftzero.export import NAMES, export_onnx, random_inputs
    v1 = write_run(tmp_path / "v1", {"G": 30, "F": 20, "A": 25, "S": 16})
    v2 = widen_run(tmp_path / "v1", tmp_path / "v2")
    v3 = widen_run(tmp_path / "v2", tmp_path / "v3", extra=V3_EXTRA, shash=3333, seed=6)
    ck2, _ = S.surgery(old_checkpoint(v1, size="tiny"), v1, v2, aux=6, hid=2, log=lambda *_: None)
    _, m = S.surger_model(trained(ck2), v2, v3)
    with torch.no_grad():   # non-zero second-stage weights, so the export really carries them
        for layer in m.side_layers(2).values():
            layer.weight.normal_(0, 0.05)
    used, diffs = export_onnx(m, v3, tmp_path / "v3.onnx")
    assert diffs is not None and diffs["value"] <= 1e-4 and diffs["logits"] <= 1e-4, diffs
    import onnxruntime as ort
    inp = random_inputs(m, v3, B=4, nE=9, nA=5, seed=3)
    sess = ort.InferenceSession(str(tmp_path / "v3.onnx"), providers=["CPUExecutionProvider"])
    names = {i.name for i in sess.get_inputs()}
    v, lg = sess.run(["value", "logits"], {n: t.numpy() for n, t in zip(NAMES, inp) if n in names})
    with torch.no_grad():
        tv, tl = m(*inp)
        m.glob_x2.weight.zero_()
        tv0, _ = m(*inp)
    fin = torch.isfinite(tl).numpy()
    assert np.abs(v - tv.numpy()).max() <= 1e-4 and np.abs(lg[fin] - tl.numpy()[fin]).max() <= 1e-4
    assert float((tv - tv0).abs().max()) > 0, "the second-stage global layer does not reach the value"


def test_the_verdict_says_bit_identical_and_require_exact_refuses_anything_less(three, monkeypatch):
    """Review R3, S7: "PASS" used to cover both exactness and the tolerances; the launch relies on exactness."""
    _, _, v2, v3, ck2 = three
    out, lv = S.surgery(ck2, v2, v3, log=lambda *_: None, require_exact=True)
    assert lv.equal and str(lv).endswith("-> PASS (bit-identical)") and "bit-identical" in out["surgery"]["level2"]
    within = S.Level2(32, False, 5e-7, 5e-6, True, True)
    assert str(within).endswith("-> PASS (WITHIN TOLERANCE ONLY, NOT bit-identical)")
    assert str(S.Level2(32, False, 1e-3, 1e-2, True, False)).endswith("-> FAIL")
    # a result inside the tolerances: accepted as before without the flag, refused with it
    monkeypatch.setattr(S, "level2", lambda *a, **k: within)
    S.surgery(ck2, v2, v3, log=lambda *_: None)
    with pytest.raises(S.SurgeryError, match="not bit-identical"):
        S.surgery(ck2, v2, v3, log=lambda *_: None, require_exact=True)
