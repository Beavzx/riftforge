"""search.hidDeal (weighted deal from the hidden-card head, 2026-12-02): config key and validation, the OBS_FLAG_HID request
flag on the wire, and the backends answering the head's logits only when asked and only when the model has the head.
The TS side (determinize.ts, hid-deal.ts, mcts.ts, client.ts) is tests/ai/selfplay/hid-deal.test.ts and server.test.ts.
Run: PYTHONPATH=python .venv/bin/python -m pytest python/tests/test_hid_deal.py -q"""
from __future__ import annotations

import math
import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from riftzero import wire  # noqa: E402
from riftzero.config import load_config, resolve  # noqa: E402
from riftzero.mock_backend import MockBackend, mock_hid_logits  # noqa: E402


def fake_obs(n_e=5, n_a=3, G=7, F=4, A=6, P=2, tag=0x00000005, flags=0):
    rng = np.random.default_rng(0)
    return wire.Obs(tag=tag, player=1, n_e=n_e, n_a=n_a, global_=rng.normal(size=G).astype(np.float32),
                    entities=rng.normal(size=(n_e, F)).astype(np.float32), card_idx=np.arange(2, 2 + n_e, dtype=np.int32),
                    actions=rng.normal(size=(n_a, A)).astype(np.float32), ptr_idx=np.array([[0, -1]] * n_a, np.int32),
                    ptr_role=np.ones((n_a, P), np.int32), ptr_val=np.zeros((n_a, P), np.float32), flags=flags)


def test_config_hid_deal(tmp_path):
    cfg_file = ROOT / "config" / "train.yaml"
    base = {"run": {"runsDir": str(tmp_path)}}
    r = resolve(load_config(cfg_file, base))
    assert r["search"]["hidDeal"] == 0.0 and r["evalSearch"]["hidDeal"] == 0.0
    s = resolve(load_config(cfg_file, {**base, "search": {"hidDeal": 0.5}}))
    assert s["search"]["hidDeal"] == 0.5 and s["evalSearch"]["hidDeal"] == 0.5          # evalSearch inherits it
    e = resolve(load_config(cfg_file, {**base, "evalSearch": {"hidDeal": 1}}))
    assert e["search"]["hidDeal"] == 0.0 and e["evalSearch"]["hidDeal"] == 1.0 and isinstance(e["evalSearch"]["hidDeal"], float)
    for bad in (-0.1, 1.5, True, "0.5", float("nan"), None):
        with pytest.raises(ValueError, match="hidDeal"):
            resolve(load_config(cfg_file, {**base, "search": {"hidDeal": bad}}))
        with pytest.raises(ValueError, match="hidDeal"):
            resolve(load_config(cfg_file, {**base, "evalSearch": {"hidDeal": bad}}))


def test_wire_flag_round_trip_and_off_bytes():
    plain = wire.pack_obs(fake_obs(), shash=99, version=2)
    # no flag: the frame is as before (version word = encoder version)
    assert int(np.frombuffer(plain, "<u4", count=2)[1]) == 2
    p = wire.parse_obs(plain)
    assert p.flags == 0 and not p.want_hid
    flagged = wire.pack_obs(fake_obs(flags=wire.OBS_FLAG_HID), shash=99, version=2)
    assert int(np.frombuffer(flagged, "<u4", count=2)[1]) == 2 | wire.OBS_FLAG_HID
    q = wire.parse_obs(flagged, expect_hash=99)
    assert q.want_hid and q.flags == wire.OBS_FLAG_HID
    assert plain[8:] == flagged[8:]   # only the version word differs
    np.testing.assert_array_equal(q.entities, p.entities)
    # the result's extra block carries the head's logits
    tag, v, lg, ex = wire.parse_result(wire.pack_result(7, 0.25, np.ones(3, np.float32), np.arange(10, dtype=np.float32)))
    assert tag == 7 and list(ex) == list(range(10))


def test_mock_backend_hid_only_when_asked_and_present():
    plain, asked = fake_obs(), wire.parse_obs(wire.pack_obs(fake_obs(flags=wire.OBS_FLAG_HID), 1))
    no_head = MockBackend()
    assert [len(r) for r in no_head.infer([plain, asked])] == [2, 2]
    head = MockBackend(hid=True)
    out = head.infer([plain, asked])
    assert len(out[0]) == 2 and len(out[1]) == 3
    np.testing.assert_array_equal(out[1][2], mock_hid_logits(asked))
    assert out[1][2].shape == (asked.n_e * 2,)
    assert out[0][0] == out[1][0] and np.array_equal(out[0][1], out[1][1])


torch = None
try:
    import torch  # noqa: F811
except ImportError:  # pragma: no cover
    pass


@pytest.mark.skipif(torch is None, reason="torch needed")
def test_torch_backend_hid(tmp_path, monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    from riftzero import surgery as S
    from riftzero.dataset import collate_obs
    from riftzero.model import build_from_checkpoint, forward_batch
    from riftzero.torch_backend import TorchBackend
    from test_epyc3_surgery import obs, old_checkpoint, widen_run, write_run

    old = write_run(tmp_path / "old", {"G": 30, "F": 20, "A": 25, "S": 16})
    new = widen_run(tmp_path / "old", tmp_path / "run")
    cfg = {"inference": {"allowCpu": True, "gpus": [0], "dtype": "bf16"}}
    ck, _ = S.surgery(old_checkpoint(old, "tiny", seed=1), old, new, aux=6, log=lambda *_: None)
    g = torch.Generator().manual_seed(0)
    for k in [k for k in ck["model"] if k.startswith("hid_head.")]:   # a trained head (the last layer starts at zero)
        ck["model"][k] = torch.randn(ck["model"][k].shape, generator=g) * 0.3
    (tmp_path / "run" / "ckpt").mkdir()
    torch.save(ck, tmp_path / "run" / "ckpt" / "latest.pt")
    be = TorchBackend(tmp_path / "run", new, cfg, None)

    def flagged(o):
        o.flags = wire.OBS_FLAG_HID
        return wire.parse_obs(wire.pack_obs(o, new.schema_hash))

    batch = [obs(new, 0, seed=s, n_e=4 + s) for s in range(4)]
    plain = be.infer(batch)
    assert all(len(r) == 2 for r in plain)
    mixed = [batch[0], flagged(obs(new, 0, seed=1, n_e=5)), batch[2], flagged(obs(new, 0, seed=3, n_e=7))]
    out = be.infer(mixed)
    assert [r[2] is None for r in out] == [True, False, True, False]
    for a, b in zip(plain, out):   # value and logits are unchanged by the head request
        assert a[0] == b[0] and np.array_equal(a[1], b[1])
    m = build_from_checkpoint(ck, new.card_static).eval()
    b = collate_obs(mixed)
    with torch.inference_mode():
        _, _, hid = forward_batch(m, {k: torch.from_numpy(v) for k, v in b.items() if k != "n_actions"}, return_hid=True)
    for i in (1, 3):
        want = hid[i, : mixed[i].n_e].float().numpy().reshape(-1)
        assert out[i][2].shape == (mixed[i].n_e * 2,) and np.allclose(out[i][2], want, atol=1e-5)
        assert np.abs(want).max() > 0.01   # not the zero-initialised head
    # a model without the head answers no extra block
    ck0, _ = S.surgery(old_checkpoint(old, "tiny", seed=1), old, new, aux=6, log=lambda *_: None, hid=0)
    torch.save(ck0, tmp_path / "run" / "ckpt" / "latest.pt")
    be0 = TorchBackend(tmp_path / "run", new, cfg, None)
    assert all(len(r) == 2 for r in be0.infer(mixed))
    assert math.isfinite(out[1][0])
