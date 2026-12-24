"""numpy-only tests for the riftzero runtime (no torch needed). Run: PYTHONPATH=python pytest python/tests -q"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from riftzero import wire  # noqa: E402
from riftzero.config import DEFAULTS, load_config, resolve  # noqa: E402
from riftzero.dataset import ReplayWindow, collate, make_batch, read_shard  # noqa: E402
from riftzero.elo import elo_from_score, elo_interval, record_eval, read_elo  # noqa: E402
from riftzero.schema import load_schema  # noqa: E402

NODE = shutil.which("node")


def fake_obs(n_e=5, n_a=3, G=7, F=4, A=6, P=2, tag=0x01000005):
    rng = np.random.default_rng(0)
    return wire.Obs(tag=tag, player=1, n_e=n_e, n_a=n_a, global_=rng.normal(size=G).astype(np.float32),
                    entities=rng.normal(size=(n_e, F)).astype(np.float32), card_idx=np.arange(n_e, dtype=np.int32),
                    actions=rng.normal(size=(n_a, A)).astype(np.float32), ptr_idx=np.array([[0, -1]] * n_a, np.int32),
                    ptr_role=np.ones((n_a, P), np.int32), ptr_val=np.zeros((n_a, P), np.float32))


def test_wire_roundtrip():
    o = fake_obs()
    buf = wire.pack_obs(o, shash=1234)
    assert wire.obs_frame_bytes(buf) == len(buf)
    p = wire.parse_obs(buf, expect_hash=1234)
    assert p.slot == 1 and p.tag & 0xFFFFFF == 5 and p.n_e == 5 and p.n_a == 3
    np.testing.assert_array_equal(p.entities, o.entities)
    np.testing.assert_array_equal(p.ptr_idx, o.ptr_idx)
    with pytest.raises(ValueError):
        wire.parse_obs(buf, expect_hash=999)
    tag, v, logits, extra = wire.parse_result(wire.pack_result(77, 0.5, np.array([1, 2, 3], np.float32)))
    assert tag == 77 and v == 0.5 and list(logits) == [1, 2, 3] and extra.size == 0


def test_collate_pads_and_masks():
    a, b = fake_obs(n_e=5, n_a=3), fake_obs(n_e=2, n_a=4)
    batch = collate([wire.pack_obs(a, 1), wire.pack_obs(b, 1)])
    assert batch["entities"].shape == (2, 5, 4) and batch["actions"].shape == (2, 4, 6)
    assert batch["entity_mask"].sum(1).tolist() == [5, 2] and batch["action_mask"].sum(1).tolist() == [3, 4]
    # a pointer into a row that doesn't exist in the (truncated) batch becomes "unknown"
    t = collate([wire.pack_obs(a, 1)], max_entities=0 + 1)
    assert (t["ptr_idx"][0, :, 0] == 0).all()


@pytest.mark.skipif(NODE is None or not (ROOT / "node_modules" / "tsx").exists(), reason="node + tsx needed")
def test_typescript_shard_reads_in_python(tmp_path):
    r = subprocess.run([NODE, "--import", "tsx", str(ROOT / "tests/ai/selfplay/_make_shard.ts"), str(tmp_path)], cwd=ROOT,
                       capture_output=True, text=True, timeout=300)
    assert r.returncode == 0, r.stderr
    info = json.loads(r.stdout.strip().splitlines()[-1])
    schema = load_schema(tmp_path)
    shards = list((tmp_path / "shards").glob("*.rfs"))
    assert len(shards) == 1
    recs = read_shard(shards[0], schema.schema_hash)
    assert len(recs) == info["positions"]
    assert [len(x.pi) for x in recs] == info["nA"]
    assert all(abs(x.pi.sum() - 1) < 1e-5 for x in recs) and {x.z for x in recs} == {1.0, -1.0}
    b = make_batch(recs, schema.max_entities)
    assert b["entities"].shape[2] == schema.F and b["actions"].shape[2] == schema.A and b["ptr_idx"].shape[2] == schema.P
    assert b["pi"].shape == b["action_mask"].shape
    assert np.allclose((b["pi"] * b["action_mask"]).sum(1), 1)
    assert b["card_idx"].max() < schema.card_rows
    # the trainer's feature lookups and the held-out scoring path (2026-11-29: Schema.index was missing at deploy)
    hide = [schema.index("action", n) for n in ("ability:runeExhaust", "ability:runeRecycle")]
    turn_col = schema.index("global", "turn")
    b2 = make_batch(recs, schema.max_entities, hide)
    assert b2["action_mask"].sum() <= b["action_mask"].sum()
    try:
        import torch  # noqa: F401
    except ImportError:
        torch = None
    if torch is not None:
        from riftzero.model import RiftNet, model_config
        from riftzero.train import held_out_score
        model = RiftNet(model_config(schema, "small"), schema.card_static)
        many = (recs * (600 // max(1, len(recs)) + 1))[:600]
        out = held_out_score(model, many, schema.max_entities, torch.device("cpu"), None, hide, turn_col)
        assert out is not None and out["held_n"] == 600 and np.isfinite(out["held_v_mse"])
    w = ReplayWindow(tmp_path / "shards", 100, schema.schema_hash)
    assert w.refresh() == info["positions"] and w.refresh() == 0
    w2 = ReplayWindow(tmp_path / "shards", 100, schema.schema_hash, preseen={shards[0].name})
    assert w2.refresh() == 0 and len(w2) == info["positions"]   # resumed: loaded but not counted again


def test_config_resolution(tmp_path):
    cfg_file = ROOT / "config" / "train.yaml"
    cfg = load_config(cfg_file, {"run": {"runsDir": str(tmp_path)}})
    r = resolve(cfg)
    assert r["env"]["kind"] == "factored"
    assert r["env"]["legendPayment"] is False   # off unless a run asks (docs/ai/selfplay-action-filters.md)
    # self-play move filters (docs/ai/selfplay-action-filters.md): the 2026-11-30 ones default to off
    assert r["env"]["hideRuneActions"] is True and r["env"]["autoPassOwnChain"] is False
    assert r["env"]["autoAcceptFree"] is False and r["env"]["hideIdleAdds"] is False and r["env"]["dedupOptions"] is False
    assert r["env"]["equipGuard"] is False
    on = resolve(load_config(cfg_file, {"run": {"runsDir": str(tmp_path)}, "env": {"dedupOptions": True}}))
    assert on["env"]["dedupOptions"] is True and on["env"]["hideRuneActions"] is True
    assert r["workers"]["count"] >= 1
    assert all(Path(p).is_file() for p in r["decks"]["pool"])
    assert r["caps"]["maxTurns"] == 60 and r["caps"]["maxActions"] == 1500 and r["caps"]["maxMainPerTurn"] == 40
    assert r["evalSearch"]["fullProb"] == 1.0
    for f in ("train-epyc.yaml", "smoke.yaml"):
        rr = resolve(load_config(ROOT / "config" / f, {"run": {"runsDir": str(tmp_path)}}))
        assert rr["servers"]["ports"]


def test_search_edge_keys(tmp_path):
    """search.edgeKeys (src/ai/selfplay/edge-keys.ts): 'object' by default in both searches; evalSearch inherits it and can
    override it alone (a coach / eval-only switch); anything else is refused."""
    cfg_file = ROOT / "config" / "train.yaml"
    base = {"run": {"runsDir": str(tmp_path)}}
    r = resolve(load_config(cfg_file, base))
    assert r["search"]["edgeKeys"] == "object" and r["evalSearch"]["edgeKeys"] == "object"
    e = resolve(load_config(cfg_file, {**base, "evalSearch": {"edgeKeys": "card"}}))
    assert e["search"]["edgeKeys"] == "object" and e["evalSearch"]["edgeKeys"] == "card"
    c = resolve(load_config(cfg_file, {**base, "search": {"edgeKeys": "card"}}))
    assert c["search"]["edgeKeys"] == "card" and c["evalSearch"]["edgeKeys"] == "card"
    with pytest.raises(ValueError, match="edgeKeys"):
        resolve(load_config(cfg_file, {**base, "search": {"edgeKeys": "cards"}}))
    assert r["search"]["edgePriorFill"] is True and r["evalSearch"]["edgePriorFill"] is True
    k = resolve(load_config(cfg_file, {**base, "evalSearch": {"edgeKeys": "card", "edgePriorFill": False}}))
    assert k["evalSearch"]["edgePriorFill"] is False and k["search"]["edgePriorFill"] is True
    with pytest.raises(ValueError, match="edgePriorFill"):
        resolve(load_config(cfg_file, {**base, "search": {"edgePriorFill": "no"}}))
    assert r["search"]["obsKeys"] is False and r["evalSearch"]["obsKeys"] is False
    ob = resolve(load_config(cfg_file, {**base, "search": {"obsKeys": True}}))
    assert ob["search"]["obsKeys"] is True and ob["evalSearch"]["obsKeys"] is True
    ev = resolve(load_config(cfg_file, {**base, "evalSearch": {"obsKeys": True}}))
    assert ev["search"]["obsKeys"] is False and ev["evalSearch"]["obsKeys"] is True
    with pytest.raises(ValueError, match="obsKeys"):
        resolve(load_config(cfg_file, {**base, "search": {"obsKeys": "yes"}}))


def test_elo_and_gating(tmp_path):
    assert elo_from_score(0.5, 10) == 0
    assert elo_from_score(1.0, 10) > 400
    (tmp_path / "ckpt").mkdir()
    (tmp_path / "ckpt" / "step_100.pt").write_bytes(b"x")
    res = tmp_path / "r.json"
    res.write_text(json.dumps({"step": 100, "time": 0, "results": [
        {"opponent": "best", "games": 10, "wins": 7, "losses": 3, "draws": 0, "errors": 0, "score": 0.7},
        {"opponent": "searchai", "games": 10, "wins": 4, "losses": 6, "draws": 0, "errors": 0, "score": 0.4}]}))
    rows = record_eval(tmp_path, res, {"enabled": True, "threshold": 0.55})
    assert rows[0]["promoted"] and (tmp_path / "ckpt" / "best.pt").exists()
    assert len(read_elo(tmp_path)) == 2


def test_elo_extreme_scores():
    # found in the first GPU smoke run: a 0-1 eval was recorded as +0.0 Elo with a [0, 0] interval
    assert elo_from_score(0.0, 1) < -100 and elo_from_score(1.0, 1) > 100
    assert elo_from_score(0.0, 16) < elo_from_score(1 / 16, 16) < elo_from_score(0.5, 16) == 0
    lo, hi = elo_interval(0.0, 16)          # all losses: the interval must not collapse to a point
    assert lo <= elo_from_score(0.0, 16) < hi and hi - lo > 200
    lo, hi = elo_interval(1.0, 16)
    assert lo < elo_from_score(1.0, 16) <= hi and hi - lo > 200
    lo, hi = elo_interval(0.5, 16)
    assert lo < 0 < hi and abs(lo + hi) < 1e-6


def _write_shard(path, n, z, shash=7):
    """A minimal .rfs shard (read_shard does not parse the observation frame)."""
    import struct as st
    from riftzero.dataset import SHARD_MAGIC
    out = bytearray(st.pack("<4I", SHARD_MAGIC, 1, shash, 0))
    for _ in range(n):
        body = st.pack("<I", 3) + b"obs" + st.pack("<ffI", z, 0.0, 2) + np.array([0.5, 0.5], "<f4").tobytes()
        out += st.pack("<I", len(body)) + body
    path.write_bytes(bytes(out))


def test_replay_window_holds_out_whole_files_never_trained_on(tmp_path):
    import zlib
    d = tmp_path / "shards"; d.mkdir()
    names = [f"w{i:03d}-1-00000.rfs" for i in range(40)]
    for i, nm in enumerate(names):
        _write_shard(d / nm, 5, 1.0 if i % 2 else -1.0)
    held_names = {nm for nm in names if zlib.crc32(nm.encode()) % 4 == 0}
    assert 0 < len(held_names) < len(names)
    w = ReplayWindow(d, 10_000, 7, holdout_every=4)
    n = w.refresh()
    assert n == 5 * (len(names) - len(held_names)) == len(w)       # held-out positions never enter the window...
    assert len(w.held) == 5 * len(held_names) and w.held_files == len(held_names)
    # ...and files from before a resume (possibly trained on) are never used as held-out games. The hash-picked ones stay
    # out of training too: before the 2026-12-21 fix this restart put all 40 files in the window (python/tests/test_holdout_ledger.py)
    w2 = ReplayWindow(d, 10_000, 7, holdout_every=4, preseen=set(names))
    w2.refresh()
    assert len(w2) == 5 * (len(names) - len(held_names)) and len(w2.held) == 0 and not w2.held_names


def test_frozen_holdout_fills_once_then_never_changes_and_reloads(tmp_path):
    import zlib
    d = tmp_path / "shards"; d.mkdir()
    fz = tmp_path / "holdout"
    names = [f"w{i:03d}-1-00000.rfs" for i in range(80)]
    held_names = [nm for nm in names if zlib.crc32(nm.encode()) % 4 == 0]
    assert len(held_names) >= 6
    for nm in names[:40]:
        _write_shard(d / nm, 5, 1.0)
    w = ReplayWindow(d, 10_000, 7, holdout_every=4, holdout_keep=15, frozen_dir=fz)
    w.refresh()
    assert w.frozen and len(w.held) == 15 and (fz / "FROZEN").exists()
    first = [r.z for r in w.held]
    kept = sorted(p.name for p in fz.glob("*.rfs"))
    for nm in names[40:]:                                   # later held-out files: still kept out of training, set unchanged
        _write_shard(d / nm, 5, -1.0)
    n_before = len(w)
    w.refresh()
    assert [r.z for r in w.held] == first and sorted(p.name for p in fz.glob("*.rfs")) == kept
    assert len(w) - n_before == 5 * sum(1 for nm in names[40:] if nm not in held_names)
    w2 = ReplayWindow(d, 10_000, 7, holdout_every=4, holdout_keep=15, frozen_dir=fz, preseen=set(names))   # restart
    assert w2.frozen and [r.z for r in w2.held] == first
    # regression (review 2026-11-29): after the restart the frozen files must not re-enter the training window; nor may
    # the other hash-picked files (before the 2026-12-21 fix this window held every file but the three frozen ones)
    w2.refresh()
    frozen_orig = {p.name.split("-", 1)[1] for p in fz.glob("*.rfs")}
    assert frozen_orig and frozen_orig < set(held_names)
    assert len(w2) == 5 * sum(1 for nm in names if nm not in held_names)


def test_frozen_holdout_restart_before_freeze_keeps_held_files_out(tmp_path):
    import zlib
    d = tmp_path / "shards"; d.mkdir()
    fz = tmp_path / "holdout"
    names = [f"w{i:03d}-1-00000.rfs" for i in range(40)]
    held_names = {nm for nm in names if zlib.crc32(nm.encode()) % 4 == 0}
    for nm in names[:20]:
        _write_shard(d / nm, 5, 1.0)
    w = ReplayWindow(d, 10_000, 7, holdout_every=4, holdout_keep=10_000, frozen_dir=fz)   # never fills: not frozen
    w.refresh()
    assert not w.frozen and w.held_files == len(held_names & set(names[:20]))
    w2 = ReplayWindow(d, 10_000, 7, holdout_every=4, holdout_keep=10_000, frozen_dir=fz, preseen=set(names[:20]))
    w2.refresh()
    assert len(w2.held) == len(w.held) and len(w2) == len(w)          # restart: same split, nothing held re-enters


def test_opponent_weights_resolution(tmp_path):
    from riftzero.config import opponent_weights
    assert opponent_weights(None) == {"self": 1.0, "best": 0.0, "bot": 0.0, "searchai": 0.0}
    assert opponent_weights({}) == opponent_weights(None)
    w = opponent_weights({"self": 0.85, "best": 0.05, "bot": 0.05, "searchai": 0.05})
    assert abs(w["self"] - 0.85) < 1e-12 and abs(sum(w.values()) - 1) < 1e-12
    w = opponent_weights({"bot": 0.1})                     # a missing self takes the rest
    assert abs(w["self"] - 0.9) < 1e-12 and abs(w["bot"] - 0.1) < 1e-12
    assert opponent_weights({"self": 2, "bot": 2}) == {"self": 0.5, "best": 0.0, "bot": 0.5, "searchai": 0.0}   # normalised
    for bad in ({"searchAI": 0.1}, {"bot": -1}, {"bot": 0.7, "best": 0.6}, {"self": 0}, {"bot": "x"}):
        with pytest.raises(ValueError):
            opponent_weights(bad)
    # the defaults resolve to pure self-play; the section reaches Node as resolved.json "opponents"
    r = resolve(load_config(ROOT / "config" / "train.yaml", {"run": {"runsDir": str(tmp_path)}}))
    assert r["opponents"]["weights"]["self"] == 1.0 and r["opponents"]["searchAiOptions"] == {}
    r = resolve(load_config(ROOT / "config" / "smoke.yaml", {"run": {"runsDir": str(tmp_path)},
                                                             "selfplay": {"opponents": {"weights": {"bot": 0.25}, "searchAiOptions": {"turnNodes": 50}}}}))
    assert r["opponents"]["weights"]["bot"] == 0.25 and r["opponents"]["searchAiOptions"] == {"turnNodes": 50}


def test_holdout_after_skips_the_first_files_after_start(tmp_path):
    import os, zlib
    d = tmp_path / "shards"; d.mkdir()
    names = [f"w{i:03d}-1-00000.rfs" for i in range(40)]
    for k, nm in enumerate(names):
        _write_shard(d / nm, 5, 1.0)
        os.utime(d / nm, (1_000_000 + k, 1_000_000 + k))   # arrival order = list order
    w = ReplayWindow(d, 10_000, 7, holdout_every=4, holdout_keep=10_000, holdout_after=50)
    w.refresh()
    seen, held = 0, 0
    for nm in names:                                          # held out only once 50 new positions have arrived
        if zlib.crc32(nm.encode()) % 4 == 0 and seen >= 50:
            held += 1
        else:
            seen += 5
    early_held = sum(1 for nm in names[:10] if zlib.crc32(nm.encode()) % 4 == 0)
    assert early_held > 0 and w.held_files == held and len(w) == seen and len(w.held) == 5 * held


def test_shard_files_with_the_same_mtime_load_in_name_order_whatever_the_directory_order(tmp_path, monkeypatch):
    """A file's mtime is the kernel's tick (1 ms on the EPYC), so files written close together can share one. They
    used to load in the directory's own order (ext4: by a hash of the name), so the window's order, and every batch
    drawn from it, depended on which writes shared a tick (pre-merge gate, 2026-12-24: five trainer tests)."""
    import os
    d = tmp_path / "shards"; d.mkdir()
    names = [f"w000-1-{i:05d}.rfs" for i in range(24)]
    for i in reversed(range(24)):                         # z = the file's number: the window's order can be read back
        _write_shard(d / names[i], 2, float(i))
    tick = 1_800_000_000_000_000_000
    for nm in names:
        os.utime(d / nm, ns=(tick, tick))
    listing = Path.glob

    def backwards(self, pattern):                         # a directory that lists its files last name first
        return iter(sorted(listing(self, pattern), key=lambda q: q.name, reverse=True))
    monkeypatch.setattr(Path, "glob", backwards)
    assert [q.name for q in d.glob("*.rfs")] == names[::-1]
    w = ReplayWindow(d, 10_000, 7)
    w.refresh()
    assert [r.z for r in w.buf] == [float(i) for i in range(24) for _ in range(2)]
    # the mtime still comes first: an older file loads before a newer one with a smaller name
    for nm in names[:4]:
        os.utime(d / nm, ns=(tick + 1_000_000, tick + 1_000_000))
    w2 = ReplayWindow(d, 10_000, 7)
    w2.refresh()
    assert [r.z for r in w2.buf][::2] == [float(i) for i in list(range(4, 24)) + list(range(4))]
    # pruning keeps the newest by the same order
    w2.prune_files(6)
    assert sorted(q.name for q in listing(d, "*.rfs")) == sorted(names[22:] + names[:4])


def test_hide_option_rows_masks_rune_options_and_renormalises():
    from riftzero.dataset import hide_option_rows
    A = 4
    acts = np.zeros((3, 3, A), np.float32)
    acts[0, 1, 2] = 1.0          # row 0: option 1 is a rune action (col 2)
    acts[1, :, 3] = 1.0          # row 1: every option is a rune action (col 3): left as is
    acts[2, 0, 2] = 1.0          # row 2: the whole target is on the rune option
    mask = np.array([[1, 1, 1], [1, 1, 0], [1, 1, 0]], bool)
    pi = np.array([[0.2, 0.6, 0.2], [0.5, 0.5, 0.0], [1.0, 0.0, 0.0]], np.float32)
    b = {"actions": acts, "action_mask": mask.copy()}
    hide_option_rows(b, pi, [2, 3])
    assert b["action_mask"][0].tolist() == [True, False, True] and np.allclose(pi[0], [0.5, 0.0, 0.5])
    assert b["action_mask"][1].tolist() == [True, True, False] and np.allclose(pi[1], [0.5, 0.5, 0.0])
    assert b["action_mask"][2].tolist() == [False, True, False] and np.allclose(pi[2], 0.0)
