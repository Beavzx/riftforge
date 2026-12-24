"""inference.dtype: fp16w and inference.compile (python/riftzero/torch_backend.py; both off by default, and "off" is
pinned by test_infer_golden.py and by the exact-equality checks of test_eval_panel.py and test_hid_deal.py).
Everything here runs on CPU with a tiny net shaped like the live one (widened inputs, aux and hidden-card heads).

  fp16w    the forward pass runs on an fp16 copy without autocast; answers stay close to fp32; an answer that is not
           finite sends the batch back to the fp32 model; a reloaded checkpoint gets its own copy
  compile  the compiled forward pass gives the eager answers for every batch shape; the shapes that need their own
           graph are compiled at start-up and nothing is compiled afterwards; a reloaded checkpoint (a new module)
           is answered by its own weights without a new compile
"""
import os
import shutil
import sys
import time
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))
sys.path.insert(0, str(Path(__file__).parent))

torch = pytest.importorskip("torch")

from riftzero import wire  # noqa: E402
from riftzero.config import load_config, resolve  # noqa: E402

HAS_CXX = bool(shutil.which("g++") or shutil.which("c++") or shutil.which("clang++"))


def make_run(tmp_path, seed=1):
    """A run directory with a tiny epyc-3-shaped checkpoint (side layers, aux head, trained hidden-card head)."""
    from riftzero import surgery as S
    from test_epyc3_surgery import old_checkpoint, widen_run, write_run
    old = write_run(tmp_path / "old", {"G": 30, "F": 20, "A": 25, "S": 16})
    new = widen_run(tmp_path / "old", tmp_path / "run")
    (tmp_path / "run" / "ckpt").mkdir(exist_ok=True)

    def ckpt(seed):
        ck, _ = S.surgery(old_checkpoint(old, "tiny", seed=seed), old, new, aux=6, log=lambda *_: None)
        g = torch.Generator().manual_seed(seed)
        for k in [k for k in ck["model"] if k.startswith("hid_head.")]:
            ck["model"][k] = torch.randn(ck["model"][k].shape, generator=g) * 0.3
        return ck
    ck = ckpt(seed)
    torch.save(ck, tmp_path / "run" / "ckpt" / "latest.pt")
    return new, ck, ckpt


def direct(ck, sch, batch, hid=False):
    """The plain fp32 forward pass of a checkpoint on a batch: [(value, logits[, hid rows])]."""
    from riftzero.dataset import collate_obs
    from riftzero.model import build_from_checkpoint, forward_batch
    m = build_from_checkpoint(ck, sch.card_static).eval()
    b = collate_obs(batch)
    with torch.inference_mode():
        out = forward_batch(m, {k: torch.from_numpy(v) for k, v in b.items() if k != "n_actions"}, return_hid=hid)
    return [(float(out[0][i]), out[1][i, : o.n_a].numpy()) + ((out[2][i, : o.n_e].float().numpy().reshape(-1),) if hid else ())
            for i, o in enumerate(batch)]


def batches(sch):
    """Batches of the shapes a server meets: several requests, one request, one option, both."""
    from test_epyc3_surgery import obs
    return [[obs(sch, 0, seed=s, n_e=5 + 2 * s, n_a=2 + s % 4) for s in range(7)],
            [obs(sch, 0, seed=20, n_e=9, n_a=5)],
            [obs(sch, 0, seed=30 + s, n_e=6 + s, n_a=1) for s in range(3)],
            [obs(sch, 0, seed=40, n_e=4, n_a=1)],
            [obs(sch, 0, seed=50 + s, n_e=20 + s, n_a=11) for s in range(12)]]


def flagged(sch, o):
    o.flags = wire.OBS_FLAG_HID
    return wire.parse_obs(wire.pack_obs(o, sch.schema_hash))


def worst(got, want):
    return max(max(abs(g[0] - w[0]), float(np.abs(g[1] - w[1]).max())) for g, w in zip(got, want))


def test_fp16w(tmp_path, monkeypatch):
    from riftzero.torch_backend import FAST_ATTR, TorchBackend
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    sch, ck, ckpt = make_run(tmp_path)
    base = {"allowCpu": True, "gpus": [0]}
    off = TorchBackend(tmp_path / "run", sch, {"inference": {**base, "dtype": "bf16"}}, None)
    assert FAST_ATTR not in off.models[0].__dict__ and off.stats() == {} and not off.half      # off: no twin, no readings
    be = TorchBackend(tmp_path / "run", sch, {"inference": {**base, "dtype": "fp16w"}}, None)
    twin = be.models[0].__dict__[FAST_ATTR]
    assert be.half and next(twin.parameters()).dtype == torch.float16
    assert next(be.models[0].parameters()).dtype == torch.float32                               # the slot's model itself is untouched
    assert set(be.models[0].state_dict()) == set(ck["model"])                                    # and its state dict is the checkpoint's
    for batch in batches(sch):
        got, want = be.infer(batch), direct(ck, sch, batch)
        assert all(g[1].shape == w[1].shape and g[1].dtype == np.float32 for g, w in zip(got, want))
        d = worst(got, want)
        assert 0 < d < 0.02, d                                                                   # fp16's answers, close to fp32's
        assert off.infer(batch)[0][0] == want[0][0]
    # the hidden-card head's rows come from the fp16 copy too
    from test_epyc3_surgery import obs
    mixed = [obs(sch, 0, seed=1, n_e=5), flagged(sch, obs(sch, 0, seed=2, n_e=6)), flagged(sch, obs(sch, 0, seed=3, n_e=8))]
    out, want = be.infer(mixed), direct(ck, sch, mixed, hid=True)
    assert [r[2] is None for r in out] == [True, False, False]
    for i in (1, 2):
        assert out[i][2].shape == want[i][2].shape and np.abs(out[i][2] - want[i][2]).max() < 0.02
    assert be.fallbacks == 0 and be.stats() == {"fp16Fallbacks": 0, "fp16Check": {"batches": 0, "meanDv": 0.0, "maxDv": 0.0}}
    # the check: every Nth batch is also run in fp32 and the difference of the values is kept; the fp16 answer is sent
    chk = TorchBackend(tmp_path / "run", sch, {"inference": {**base, "dtype": "fp16w", "fp16CheckEvery": 2}}, None)
    seen = []
    for batch in batches(sch)[:4]:
        got = chk.infer(batch)
        assert worst(got, be.infer(batch)) == 0                                                  # the same fp16 answers either way
        seen.append(max(abs(g[0] - w[0]) for g, w in zip(got, direct(ck, sch, batch))))
    c = chk.stats()["fp16Check"]
    assert c["batches"] == 2 and abs(c["maxDv"] - max(seen[1], seen[3])) < 1e-6 and 0 < c["meanDv"] <= c["maxDv"]
    assert "fp16Check" not in TorchBackend(tmp_path / "run", sch, {"inference": {**base, "dtype": "fp16w", "fp16CheckEvery": 0}}, None).stats()

    # an answer that is not finite in fp16: the batch runs on the fp32 model, the old way, and is counted
    big = ckpt(1)
    big["model"]["policy_head.3.weight"] = big["model"]["policy_head.3.weight"] * 1e6            # logits near 1e6: fine in fp32, not in fp16
    torch.save(big, tmp_path / "run" / "ckpt" / "latest.pt")
    os.utime(tmp_path / "run" / "ckpt" / "latest.pt", (time.time() + 5, time.time() + 5))
    old_model = be.models[0]
    be.maybe_reload()
    assert be.models[0] is not old_model and FAST_ATTR in be.models[0].__dict__ and FAST_ATTR not in old_model.__dict__
    batch = batches(sch)[0]
    got, want = be.infer(batch), direct(big, sch, batch)
    assert be.fallbacks == 1 and be.stats()["fp16Fallbacks"] == 1
    assert all(np.isfinite(g[0]) and np.isfinite(g[1]).all() for g in got)
    assert all(g[0] == w[0] and np.array_equal(g[1], w[1]) for g, w in zip(got, want))            # exactly the fp32 answer (CPU: no autocast)
    assert float(np.abs(want[0][1]).max()) > 1e4


@pytest.mark.skipif(not HAS_CXX, reason="torch.compile needs a C++ compiler on CPU")
def test_compile(tmp_path, monkeypatch):
    from riftzero.torch_backend import FAST_ATTR, TorchBackend, compiled_graphs
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    torch.set_num_threads(2)
    sch, ck, ckpt = make_run(tmp_path)
    be = TorchBackend(tmp_path / "run", sch, {"inference": {"allowCpu": True, "gpus": [0], "dtype": "bf16", "compile": True}}, None)
    n0 = compiled_graphs()
    assert n0 and be.compile_sec > 0 and be.stats()["compiles"] == n0                            # compiled at start-up
    assert FAST_ATTR in be.models[0].__dict__ and set(be.models[0].state_dict()) == set(ck["model"])
    from test_epyc3_surgery import obs
    for batch in batches(sch):
        assert worst(be.infer(batch), direct(ck, sch, batch)) < 1e-5                             # the eager answers
        hb = [flagged(sch, obs(sch, 0, seed=o.tag & 0xFFFFFF, n_e=o.n_e, n_a=o.n_a)) for o in batch]
        out, want = be.infer(hb), direct(ck, sch, hb, hid=True)
        assert worst(out, want) < 1e-5 and max(float(np.abs(a[2] - b[2]).max()) for a, b in zip(out, want)) < 1e-5
    assert compiled_graphs() == n0, "a batch shape was compiled after start-up"

    # a publish: a new module with new weights is answered by ITS weights, and nothing is compiled for it
    ck2 = ckpt(2)
    torch.save(ck2, tmp_path / "run" / "ckpt" / "latest.pt")
    os.utime(tmp_path / "run" / "ckpt" / "latest.pt", (time.time() + 5, time.time() + 5))
    old_model = be.models[0]
    be.maybe_reload()
    assert be.models[0] is not old_model and FAST_ATTR not in old_model.__dict__
    for batch in batches(sch):
        got = be.infer(batch)
        assert worst(got, direct(ck2, sch, batch)) < 1e-5
        assert worst(got, direct(ck, sch, batch)) > 1e-3                                         # not the old weights' answers
    assert compiled_graphs() == n0, "the reloaded checkpoint was compiled again"

    # with fp16w: the compiled fp16 copy, and the fallback still works
    be16 = TorchBackend(tmp_path / "run", sch, {"inference": {"allowCpu": True, "gpus": [0], "dtype": "fp16w", "compile": True}}, None)
    n1 = compiled_graphs()
    for batch in batches(sch):
        assert 0 < worst(be16.infer(batch), direct(ck2, sch, batch)) < 0.02
    assert compiled_graphs() == n1 and be16.fallbacks == 0
    assert set(be16.stats()) == {"fp16Fallbacks", "fp16Check", "compiles", "compileSec"}


def test_config_keys(tmp_path):
    cfg_file = ROOT / "config" / "train-epyc-3.yaml"
    base = {"run": {"runsDir": str(tmp_path)}}
    for ok in ({"dtype": "fp16w"}, {"compile": True}, {"dtype": "fp16w", "compile": True}, {"dtype": "fp16"}, {"dtype": "fp32"}):
        resolve(load_config(cfg_file, {**base, "inference": ok}))
    for bad in ({"dtype": "half"}, {"dtype": "fp16W"}, {"compile": 1}, {"compile": "true"}, {"fp16CheckEvery": -1}, {"fp16CheckEvery": 2.5}):
        with pytest.raises(ValueError, match="inference\\.(dtype|compile|fp16CheckEvery)"):
            resolve(load_config(cfg_file, {**base, "inference": bad}))


def test_server_stats_carry_the_backends_readings(tmp_path):
    """The stats file gains the backend's readings when it has any, and nothing when it has none."""
    import asyncio
    import json
    from riftzero.infer_server import Server
    from test_infer_golden import Recording

    class WithStats(Recording):
        def stats(self):
            return {"fp16Fallbacks": 3}

    async def go(backend, path):
        srv = Server(backend, 1, 8, 1.0, 3600.0, path)
        task = asyncio.ensure_future(srv.stats_writer(0.05))
        await asyncio.sleep(0.2)
        task.cancel()
        return json.loads(path.read_text())
    assert asyncio.run(go(WithStats(), tmp_path / "a.json"))["fp16Fallbacks"] == 3
    plain = asyncio.run(go(Recording(), tmp_path / "b.json"))
    assert "fp16Fallbacks" not in plain and "compiles" not in plain
