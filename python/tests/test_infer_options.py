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
    r = resolve(load_config(cfg_file, base))
    assert set(r["servers"]) == {"host", "ports"} and len(r["servers"]["ports"]) == 4
    r = resolve(load_config(cfg_file, {**base, "inference": {"route": "worker"}}))
    assert set(r["servers"]) == {"host", "ports"}
    r = resolve(load_config(cfg_file, {**base, "inference": {"route": "length"}}))
    assert r["servers"]["route"] == "length" and "routeBands" not in r["servers"]
    r = resolve(load_config(cfg_file, {**base, "inference": {"route": "length", "routeBands": [64, 72, 79]}}))
    assert r["servers"]["routeBands"] == [64, 72, 79]
    for bad in ({"route": "shortest"}, {"routeBands": [64, 72, 79]}, {"route": "length", "routeBands": [64, 72]},
                {"route": "length", "routeBands": [72, 64, 79]}, {"route": "length", "routeBands": [64, 72, 79.5]},
                {"lengthSplit": 0}, {"lengthSplit": True}, {"lengthSplit": 2.5}, {"lengthSplitMin": 0}):
        with pytest.raises(ValueError, match="inference\\."):
            resolve(load_config(cfg_file, {**base, "inference": bad}))
    resolve(load_config(cfg_file, {**base, "inference": {"lengthSplit": 2, "lengthSplitMin": 32}}))
