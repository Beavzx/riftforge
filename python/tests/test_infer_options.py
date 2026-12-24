"""The inference options of job N5 (docs/ai/inference-throughput-2026-12.md), all off by default
(test_infer_golden.py is the record of "off"):
  inference.route / routeBands   config keys for the workers (src/ai/selfplay/client.ts LengthRouter)
  inference.lengthSplit          the server sorts a batch by length and runs it as several forward passes
"""
import struct
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from riftzero.config import load_config, resolve  # noqa: E402
from riftzero.infer_server import length_groups  # noqa: E402

sys.path.insert(0, str(Path(__file__).parent))
from test_infer_golden import make_requests, run_server  # noqa: E402


def frames_of(buf: bytes) -> dict[int, bytes]:
    """tag -> result frame, from one writer's bytes"""
    out, off = {}, 0
    while off < len(buf):
        (n,) = struct.unpack_from("<I", buf, off)
        f = buf[off + 4:off + 4 + n]
        out[struct.unpack_from("<I", f, 4)[0]] = f
        off += 4 + n
    return out


def test_length_groups():
    reqs = make_requests(100)
    group = [(o, None) for o in reqs]
    assert length_groups(group, 1, 24) == [group] and length_groups(group, 1, 24)[0] is group
    parts = length_groups(group, 4, 24)
    assert [len(p) for p in parts] == [25, 25, 25, 25]
    assert sorted(o.tag for p in parts for o, _ in p) == sorted(o.tag for o in reqs)
    for a, b in zip(parts, parts[1:]):
        assert max(o.n_e for o, _ in a) <= min(o.n_e for o, _ in b)
    assert [len(p) for p in length_groups(group, 4, 40)] == [50, 50]        # at least 40 requests a part
    assert length_groups(group[:47], 4, 24) == [group[:47]]                # too few for two parts: untouched
    assert [len(p) for p in length_groups(group[:48], 4, 24)] == [24, 24]


def test_length_split_same_answers_fewer_padded_rows():
    reqs = make_requests()
    b0, w0, s0 = run_server(reqs)
    b4, w4, s4 = run_server(reqs, length_split=4, length_split_min=8)
    # every request gets the same answer frame on the same connection; only the order of the frames may differ
    for x, y in zip(w0, w4):
        assert frames_of(x) == frames_of(y) and len(x) == len(y)
    assert sorted(t for b in b0 for t in b) == sorted(t for b in b4 for t in b)
    assert len(b4) > len(b0)
    by_tag = {o.tag: o for o in reqs}
    for b in b4:                                   # a forward pass never mixes slots
        assert len({by_tag[t].slot for t in b}) == 1
    assert s0["rows"] == s4["rows"] == sum(o.n_e for o in reqs)
    assert s0["forwards"] == len(b0) and s4["forwards"] == len(b4)
    assert s4["paddedRows"] < 0.9 * s0["paddedRows"], (s0["paddedRows"], s4["paddedRows"])
    assert s0["requests"] == s4["requests"] == len(reqs) and s0["batches"] == s4["batches"]
    # off is off: lengthSplit 1 is the plain server
    b1, w1, _ = run_server(reqs, length_split=1)
    assert b1 == b0 and w1 == w0


def test_route_config(tmp_path):
    cfg_file = ROOT / "config" / "train-epyc-3.yaml"
    base = {"run": {"runsDir": str(tmp_path)}}
    r = resolve(load_config(cfg_file, base))      # the live file routes since restart 2b (2026-12-25)
    assert set(r["servers"]) == {"host", "ports", "route"} and r["servers"]["route"] == "length" and len(r["servers"]["ports"]) == 4
    r = resolve(load_config(cfg_file, {**base, "inference": {"route": "worker"}}))
    assert set(r["servers"]) == {"host", "ports"}
    r = resolve(load_config(cfg_file, {**base, "inference": {"route": "length"}}))
    assert r["servers"]["route"] == "length" and "routeBands" not in r["servers"]
    r = resolve(load_config(cfg_file, {**base, "inference": {"route": "length", "routeBands": [64, 72, 79]}}))
    assert r["servers"]["routeBands"] == [64, 72, 79] and "routeHoldSec" not in r["servers"]
    r = resolve(load_config(cfg_file, {**base, "inference": {"route": "length", "routeHoldSec": 0}}))
    assert r["servers"]["routeHoldSec"] == 0.0
    for bad in ({"route": "shortest"}, {"route": "worker", "routeBands": [64, 72, 79]}, {"route": "length", "routeBands": [64, 72]},
                {"route": "length", "routeBands": [72, 64, 79]}, {"route": "length", "routeBands": [64, 72, 79.5]},
                {"route": "worker", "routeHoldSec": 60}, {"route": "length", "routeHoldSec": -1}, {"route": "length", "routeHoldSec": True},
                {"lengthSplit": 0}, {"lengthSplit": True}, {"lengthSplit": 2.5}, {"lengthSplitMin": 0}):
        with pytest.raises(ValueError, match="inference\\."):
            resolve(load_config(cfg_file, {**base, "inference": bad}))
    resolve(load_config(cfg_file, {**base, "inference": {"lengthSplit": 2, "lengthSplitMin": 32}}))


def test_eval_servers_config(tmp_path):
    cfg_file = ROOT / "config" / "train-epyc-3.yaml"
    base = {"run": {"runsDir": str(tmp_path)}}
    assert resolve(load_config(cfg_file, base))["eval"]["servers"] == 1      # the live file since restart 2b (2026-12-25)
    assert resolve(load_config(cfg_file, {**base, "eval": {"servers": 2}}))["eval"]["servers"] == 2
    for bad in (0, 5, True, 1.5, "1"):
        with pytest.raises(ValueError, match="eval.servers"):
            resolve(load_config(cfg_file, {**base, "eval": {"servers": bad}}))


def test_cpu_autocast(tmp_path, monkeypatch):
    """inference.cpuAutocast: off = fp32 on CPU exactly as before; on = the bf16 autocast forward."""
    torch = pytest.importorskip("torch")
    import numpy as np
    import test_epyc3_surgery as E
    from riftzero.dataset import collate_obs
    from riftzero.model import build_from_checkpoint
    from riftzero.torch_backend import TorchBackend
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    sch = E.write_run(tmp_path / "run", {"G": 30, "F": 20, "A": 25, "S": 16})
    ck = E.old_checkpoint(sch, "tiny", seed=1)
    (tmp_path / "run" / "ckpt").mkdir()
    torch.save(ck, tmp_path / "run" / "ckpt" / "latest.pt")
    batch = [E.obs(sch, 0, seed=s) for s in range(6)]

    def direct(amp: bool):
        m = build_from_checkpoint(ck, sch.card_static).eval()
        b = collate_obs(batch)
        with torch.inference_mode(), torch.autocast("cpu", dtype=torch.bfloat16, enabled=amp):
            v, lg = m(*(torch.from_numpy(b[k]) for k in ("global", "entities", "card_idx", "entity_mask", "actions",
                                                          "action_mask", "ptr_idx", "ptr_role", "ptr_val")))
        return [(float(v.float()[i]), lg.float()[i, : o.n_a].numpy()) for i, o in enumerate(batch)]

    same = lambda a, b: all(x[0] == y[0] and np.array_equal(x[1], y[1]) for x, y in zip(a, b))
    base = {"allowCpu": True, "gpus": [0], "dtype": "bf16"}
    off = TorchBackend(tmp_path / "run", sch, {"inference": base}, None)
    assert off.amp is None and same(off.infer(batch), direct(False))
    on = TorchBackend(tmp_path / "run", sch, {"inference": {**base, "cpuAutocast": True}}, None)
    assert on.amp is torch.bfloat16
    got = on.infer(batch)
    assert same(got, direct(True)) and not same(got, direct(False))
    assert max(abs(x[0] - y[0]) for x, y in zip(got, direct(False))) < 0.1
    # only for bf16: an fp32 run stays fp32 on CPU
    assert TorchBackend(tmp_path / "run", sch, {"inference": {**base, "dtype": "fp32", "cpuAutocast": True}}, None).amp is None
    with pytest.raises(ValueError, match="cpuAutocast"):
        resolve(load_config(ROOT / "config" / "train.yaml", {"run": {"runsDir": str(tmp_path)}, "inference": {"cpuAutocast": 1}}))


def test_server_length_histogram():
    """inference.route: length: the server counts its requests' lengths for the workers (stats `lenHist`); off: no counts."""
    reqs = make_requests(200)
    import asyncio
    from riftzero.infer_server import LEN_HIST_HALF_LIFE, Server
    from test_infer_golden import Recording, Writer

    async def go(length_hist, tmp):
        srv = Server(Recording(), 1234, 64, 50.0, 3600.0, tmp, length_hist=length_hist)
        w = Writer()
        for o in reqs:
            srv.queue.put_nowait((o, w))
        task = asyncio.ensure_future(srv.batcher())
        while srv.stats["requests"] < len(reqs):
            await asyncio.sleep(0.01)
        before = list(srv.len_hist) if srv.len_hist is not None else None
        st = asyncio.ensure_future(srv.stats_writer(0.05))
        await asyncio.sleep(0.2)
        task.cancel(); st.cancel()
        return before, srv

    import json
    import tempfile
    with tempfile.TemporaryDirectory() as d:
        p = Path(d) / "s1.json"
        before, srv = asyncio.run(go(True, p))
        assert sum(before) == len(reqs)
        for n in set(o.n_e for o in reqs):
            assert before[n] == sum(1 for o in reqs if o.n_e == n)
        st = json.loads(p.read_text())
        assert len(st["lenHist"]) == 256 and 0 < sum(st["lenHist"]) <= len(reqs)         # written (to one decimal)
        assert 0.9 * len(reqs) < sum(srv.len_hist) < len(reqs)                           # and decaying
        assert LEN_HIST_HALF_LIFE > 0
        q = Path(d) / "s2.json"
        before, srv = asyncio.run(go(False, q))
        assert before is None and "lenHist" not in json.loads(q.read_text())
