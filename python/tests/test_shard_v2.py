"""Shard format v2 (trailer with gameId, oppKind, flags and auxiliary value labels) and train.perPositionCap on the
reader side (epyc-3 spec sections 5.1-5.2, WP4). numpy only. Run: PYTHONPATH=python pytest python/tests -q"""
from __future__ import annotations

import json
import shutil
import struct
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from riftzero.dataset import (AUX_NAMES, FLAG_AUX, FLAG_FIXED_OPP, FLAG_POLICY, FLAG_TIMEOUT, N_AUX, OPP_KINDS,  # noqa: E402
                              SHARD_MAGIC, ReplayWindow, make_batch, read_shard)
from riftzero.schema import load_schema  # noqa: E402

NODE = shutil.which("node")
HAVE_TSX = NODE is not None and (ROOT / "node_modules" / "tsx").exists()


def _make(tmp_path: Path, *flags: str) -> dict:
    r = subprocess.run([NODE, "--import", "tsx", str(ROOT / "tests/ai/selfplay/_make_shard.ts"), str(tmp_path), *flags], cwd=ROOT,
                       capture_output=True, text=True, timeout=300)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout.strip().splitlines()[-1])


@pytest.mark.skipif(not HAVE_TSX, reason="node + tsx needed")
def test_v2_shard_round_trip_typescript_to_python(tmp_path):
    info = _make(tmp_path, "--v2")
    schema = load_schema(tmp_path)
    shard = next((tmp_path / "shards").glob("*.rfs"))
    raw = shard.read_bytes()
    assert struct.unpack_from("<4I", raw, 0)[:2] == (SHARD_MAGIC, 2)
    recs = read_shard(shard, schema.schema_hash)
    assert len(recs) == info["positions"] == len(info["trailers"])
    for r, t in zip(recs, info["trailers"]):
        assert (r.flags, r.game_id, r.ply, r.opp_kind, r.turn) == (t["flags"], t["gameId"], t["ply"], t["oppKind"], t["turn"])
        assert r.v0 == pytest.approx(t["v0"], abs=1e-6) and r.prior_kl == pytest.approx(t["priorKL"], abs=1e-6)
        assert r.aux is not None and r.aux.dtype == np.float32 and r.aux.shape == (N_AUX,)
        assert np.allclose(r.aux, t["aux"], atol=1e-6)
        assert abs(r.pi.sum() - 1) < 1e-5 and r.z in (1.0, -1.0)
    b = make_batch(recs, schema.max_entities)
    assert b["aux"].shape == (len(recs), N_AUX) and b["aux"].dtype == np.float32
    want = np.array([bool(t["flags"] & FLAG_AUX) for t in info["trailers"]])
    assert (b["aux_mask"] == want).all() and want.any() and not want.all()
    assert (b["aux"][~want] == 0).all()
    assert np.allclose(b["aux"][want], np.array([t["aux"] for t in info["trailers"]], np.float32)[want])
    # the frame, z, q and pi parts are what the version-1 reader sees: same frames as a v1 shard of the same positions
    info1 = _make(tmp_path / "v1")
    recs1 = read_shard(next((tmp_path / "v1" / "shards").glob("*.rfs")), schema.schema_hash)
    assert [r.frame for r in recs1] == [r.frame for r in recs]
    assert info1["positions"] == info["positions"]


@pytest.mark.skipif(not HAVE_TSX, reason="node + tsx needed")
def test_v1_shard_loads_with_aux_masked(tmp_path):
    _make(tmp_path)
    schema = load_schema(tmp_path)
    shard = next((tmp_path / "shards").glob("*.rfs"))
    assert struct.unpack_from("<4I", shard.read_bytes(), 0)[1] == 1
    recs = read_shard(shard, schema.schema_hash)
    assert recs and all(r.flags == 0 and r.aux is None and r.game_id == -1 and r.opp_kind == -1 for r in recs)
    b = make_batch(recs, schema.max_entities)
    assert not b["aux_mask"].any() and (b["aux"] == 0).all() and b["aux"].shape == (len(recs), N_AUX)


def _write(path: Path, n: int, version: int = 1, trailer: bool = False, z: float = 1.0, n_aux: int = N_AUX):
    out = bytearray(struct.pack("<4I", SHARD_MAGIC, version, 7, 0))
    for i in range(n):
        body = struct.pack("<I", 4) + b"obs!" + struct.pack("<ffI", z, 0.0, 2) + np.array([0.5, 0.5], "<f4").tobytes()
        if trailer:
            body += struct.pack("<HHIIHBBff", 1, n_aux, FLAG_AUX | FLAG_POLICY | (FLAG_TIMEOUT if i % 2 else 0), 5 * 2**20 + i,
                                10 + i, 3, 7, 0.25, 0.5) + np.arange(n_aux, dtype="<f4").tobytes()
        out += struct.pack("<I", len(body)) + body
    path.write_bytes(bytes(out))


def test_trailer_layout_and_old_reader_compatibility(tmp_path):
    p = tmp_path / "a.rfs"
    _write(p, 3, version=2, trailer=True)
    recs = read_shard(p, 7)
    assert [(r.flags & FLAG_TIMEOUT, r.game_id, r.ply, r.opp_kind, r.turn) for r in recs] == \
        [(0, 5 * 2**20, 10, 3, 7), (FLAG_TIMEOUT, 5 * 2**20 + 1, 11, 3, 7), (0, 5 * 2**20 + 2, 12, 3, 7)]
    assert OPP_KINDS[recs[0].opp_kind] == "searchai" and len(AUX_NAMES) == N_AUX == 6
    assert recs[0].v0 == 0.25 and recs[0].prior_kl == 0.5 and recs[0].aux.tolist() == [0, 1, 2, 3, 4, 5]
    assert all(r.frame == b"obs!" and r.pi.tolist() == [0.5, 0.5] for r in recs)
    # each trailer is 48 bytes: the record length covers it, so a reader that stops after pi skips it
    assert p.stat().st_size == 16 + 3 * (4 + 4 + 4 + 12 + 8 + 48)
    # a future trailer with more aux values: the batch takes the first N_AUX
    q = tmp_path / "b.rfs"
    _write(q, 2, version=2, trailer=True, n_aux=8)
    b_aux = read_shard(q, 7)[0].aux
    assert b_aux.shape == (8,)
    # a version-2 shard record without a trailer (should not happen) reads like version 1
    v = tmp_path / "c.rfs"
    _write(v, 2, version=2, trailer=False)
    assert all(r.flags == 0 and r.aux is None for r in read_shard(v, 7))


def _window(tmp_path: Path, n_files: int, per_file: int, capacity: int, cap: int, seed: int = 3) -> ReplayWindow:
    d = tmp_path / "shards"
    d.mkdir(parents=True, exist_ok=True)
    for i in range(n_files):
        _write(d / f"w{i:03d}-1-00000.rfs", per_file)
    w = ReplayWindow(d, capacity, seed=seed, per_position_cap=cap)
    w.refresh()
    return w


def test_per_position_cap_never_exceeds_cap_while_filling(tmp_path):
    w = _window(tmp_path, 4, 25, capacity=1000, cap=3)    # 100 records, window far below capacity
    counts: dict[int, int] = {}
    batches = 0
    while True:
        recs = w.sample(16)
        if recs is None:
            break
        assert len(recs) == 16
        for r in recs:
            counts[id(r)] = counts.get(id(r), 0) + 1
        batches += 1
        assert batches < 1000
    assert max(counts.values()) <= 3
    # it stops only when fewer than a batch of draws is left under the cap, and the refusal changes no count
    assert 3 * 100 - 16 < sum(counts.values()) <= 300 and w.cap_waits == 1
    assert int(w.uses[:len(w)].sum()) == sum(counts.values())
    assert w.sample(16) is None and w.cap_waits == 2
    # new data makes sampling possible again; the new records start at 0 uses
    _write(tmp_path / "shards" / "w100-1-00000.rfs", 20)
    w.refresh()
    assert w.sample(16) is not None and int(w.uses[100:120].max()) <= 3


def test_per_position_cap_off_and_full_window_keep_the_old_sample_stream(tmp_path):
    a = _window(tmp_path / "a", 3, 10, capacity=1000, cap=0, seed=11)
    b_dir = tmp_path / "a" / "shards"
    seq_a = [[id(r) for r in a.sample(8)] for _ in range(20)]
    ref = ReplayWindow(b_dir, 1000, seed=11)
    ref.refresh()
    rng = np.random.default_rng(11)
    idx_ref = [rng.integers(0, len(ref), size=8).tolist() for _ in range(20)]
    pos_a = {id(r): i for i, r in enumerate(a.buf)}
    assert [[pos_a[x] for x in s] for s in seq_a] == idx_ref
    assert len(a.uses) == 0
    # cap on, window full: no cap, and the same stream as cap off
    full = _window(tmp_path / "f", 3, 10, capacity=30, cap=1, seed=11)
    full0 = _window(tmp_path / "g", 3, 10, capacity=30, cap=0, seed=11)
    pf, p0 = {id(r): i for i, r in enumerate(full.buf)}, {id(r): i for i, r in enumerate(full0.buf)}
    seq_f = [[pf[id(r)] for r in full.sample(8)] for _ in range(10)]
    assert seq_f == [[p0[id(r)] for r in full0.sample(8)] for _ in range(10)] == idx_ref[:10]
    assert full.cap_waits == 0 and full.cap_redraws == 0


def test_per_position_cap_counts_resets_on_overwrite(tmp_path):
    w = _window(tmp_path, 1, 10, capacity=12, cap=2)
    for _ in range(2):
        assert w.sample(5) is not None
    assert int(w.uses.sum()) == 10
    _write(tmp_path / "shards" / "w001-1-00000.rfs", 5)   # fills to capacity 12, overwrites 3 oldest slots
    w.refresh()
    assert len(w) == 12
    assert int(w.uses[:3].sum()) == 0


def test_record_aux_config_default_off_and_resolved_only_when_on(tmp_path):
    from riftzero.config import DEFAULTS, deep_merge, resolve
    assert DEFAULTS["selfplay"]["recordAux"] is False
    base = deep_merge(DEFAULTS, {"run": {"name": "t", "runsDir": str(tmp_path)}})
    assert "selfplay" not in resolve(base)   # off: resolved.json exactly as before
    on = deep_merge(base, {"selfplay": {"recordAux": True}})
    assert resolve(on)["selfplay"] == {"recordAux": True}
