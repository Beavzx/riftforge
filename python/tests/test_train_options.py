"""Trainer options that must not change anything while off: weight averaging (train.emaDecay) and the prequential
fresh-data check (train.freshCheck). Runs the real trainer (riftzero.train.main) for a few steps on CPU with a tiny
model and a synthetic schema / synthetic shards (no Node needed)."""
from __future__ import annotations

import json
import shutil
import signal
import struct
import sys
from pathlib import Path

import numpy as np
import pytest

torch = pytest.importorskip("torch")

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from riftzero import wire  # noqa: E402
from riftzero.config import DEFAULTS, deep_merge  # noqa: E402
from riftzero.dataset import SHARD_MAGIC, ReplayWindow  # noqa: E402

SHASH = 4242
G, F, A, P, ROLES, ROWS, SDIM = 6, 5, 4, 2, 3, 10, 3
STEPS = 6


def _schema(rd: Path) -> None:
    raw = {"schemaHash": SHASH, "global": {"dim": G, "names": ["turn"] + [f"g{i}" for i in range(G - 1)]},
           "entity": {"dim": F, "names": [f"e{i}" for i in range(F)]},
           "action": {"dim": A, "names": [f"a{i}" for i in range(A)]}, "maxPtrs": P, "ptrRoles": ["none", "r1", "r2"],
           "maxEntities": 16, "cards": {"nRows": ROWS, "staticDim": SDIM}}
    (rd / "schema.json").write_text(json.dumps(raw))
    np.random.default_rng(1).normal(size=ROWS * SDIM).astype("<f4").tofile(rd / "card_static.f32")


def _shard(path: Path, n: int, rng) -> None:
    out = [struct.pack("<4I", SHARD_MAGIC, 1, SHASH, 0)]
    z = float(rng.choice([-1.0, 1.0]))
    for _ in range(n):
        ne, na = int(rng.integers(1, 6)), int(rng.integers(1, 5))
        g = rng.normal(size=G).astype(np.float32)
        g[0] = rng.integers(0, 20) / 30
        o = wire.Obs(tag=0, player=0, n_e=ne, n_a=na, global_=g, entities=rng.normal(size=(ne, F)).astype(np.float32),
                     card_idx=rng.integers(2, ROWS, size=ne).astype(np.int32), actions=rng.normal(size=(na, A)).astype(np.float32),
                     ptr_idx=rng.integers(-1, ne, size=(na, P)).astype(np.int32), ptr_role=rng.integers(0, ROLES, size=(na, P)).astype(np.int32),
                     ptr_val=rng.normal(size=(na, P)).astype(np.float32))
        frame = wire.pack_obs(o, SHASH)
        pi = rng.dirichlet(np.ones(na)).astype("<f4")
        body = struct.pack("<I", len(frame)) + frame + struct.pack("<ffI", z, float(rng.uniform(-1, 1)), na) + pi.tobytes()
        out.append(struct.pack("<I", len(body)) + body)
        z = -z
    path.write_bytes(b"".join(out))


def make_run(base: Path, name: str, train: dict | None = None) -> Path:
    rd = base / name
    (rd / "shards").mkdir(parents=True)
    _schema(rd)
    rng = np.random.default_rng(7)
    # names in the order written: two files that get the same mtime (one kernel tick) are loaded by name, so two runs
    # made here always train on the same window (test_shards_written_in_one_tick_train_the_same)
    for i in range(60):
        _shard(rd / "shards" / f"w000-1-{i:05d}.rfs", 30, rng)
    t = {"allowCpu": True, "batchSize": 32, "minPositions": 100, "replayPositions": 10000, "ckptEverySteps": 1,
         "logEverySteps": 1, "keepCheckpoints": 1000, "warmupSteps": 2, "totalSteps": 100, "keepShardFiles": 0,
         "holdoutEvery": 3, "holdoutKeep": 4096}
    cfg = deep_merge(DEFAULTS, {"run": {"seed": 3}, "model": {"size": "tiny"}, "env": {"hideRuneActions": False},
                                "train": {**t, **(train or {})}})
    (rd / "config.json").write_text(json.dumps(cfg))
    return rd


def set_train(rd: Path, **over) -> None:
    cfg = json.loads((rd / "config.json").read_text())
    cfg["train"].update(over)
    (rd / "config.json").write_text(json.dumps(cfg))


def run_trainer(rd: Path, steps: int = STEPS, monkeypatch=None) -> None:
    from riftzero import train
    handlers = signal.getsignal(signal.SIGINT), signal.getsignal(signal.SIGTERM)
    threads = torch.get_num_threads()
    torch.set_num_threads(1)
    try:
        train.main(["--run", str(rd), "--max-steps", str(steps)])
    finally:
        torch.set_num_threads(threads)
        signal.signal(signal.SIGINT, handlers[0])
        signal.signal(signal.SIGTERM, handlers[1])


def ck(rd: Path, name: str = "latest.pt") -> dict:
    return torch.load(rd / "ckpt" / name, map_location="cpu", weights_only=False)


def rows(rd: Path) -> list[dict]:
    return [json.loads(x) for x in (rd / "metrics.jsonl").read_text().splitlines() if x.strip()]


def same_sd(a: dict, b: dict) -> bool:
    return a.keys() == b.keys() and all(torch.equal(a[k], b[k]) for k in a)


def ema_chain(rd: Path, first: int, last: int, start: dict, decay: float, updates0: int) -> dict:
    """Recompute the published average from the raw weights stored in step_<first+1..last>.pt."""
    e = {k: v.clone() for k, v in start.items()}
    u = updates0
    for s in range(first + 1, last + 1):
        raw = ck(rd, f"step_{s}.pt")["model_raw"]
        u += 1
        d = min(decay, u / (u + 1))
        for k in e:
            e[k] = e[k].lerp(raw[k], 1.0 - d)
    return e


@pytest.fixture(scope="module")
def runs(tmp_path_factory):
    import unittest.mock as um
    base = tmp_path_factory.mktemp("trainopt")
    out = {}
    with um.patch.object(torch.cuda, "is_available", return_value=False):
        for name, over in (("off", {}), ("fresh", {"freshCheck": True, "freshCheckFrac": 1.0, "freshCheckMaxPerRefresh": 5000}),
                           ("ema", {"emaDecay": 0.9, "freshCheck": True, "freshCheckFrac": 1.0, "freshCheckMaxPerRefresh": 5000})):
            rd = make_run(base, name, over)
            run_trainer(rd)
            out[name] = rd
    return out


@pytest.fixture
def no_cuda(monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)


def test_defaults_are_off(tmp_path, no_cuda):
    t = DEFAULTS["train"]
    assert t["emaDecay"] == 0.0 and t["freshCheck"] is False
    rd = make_run(tmp_path, "bad", {"emaDecay": 1.0})
    with pytest.raises(SystemExit):
        run_trainer(rd, 1)


def test_shards_written_in_one_tick_train_the_same(tmp_path, no_cuda):
    """Two runs on the same shard files give the same weights and metrics whether or not some of the files share an
    mtime. The pre-merge gate of 2026-12-24 failed five trainer tests on this: in one run two neighbouring shard files
    had been written within one kernel tick and were loaded in the directory's order, the other way round (the gate's
    numbers are those of files 2 and 3, and of files 23 and 24, swapped). Here: every file in one tick, and a coarse
    clock that puts eight files in each tick."""
    import os
    plain = make_run(tmp_path, "plain")
    one_tick = make_run(tmp_path, "one_tick")
    coarse = make_run(tmp_path, "coarse")
    t0 = 1_800_000_000_000_000_000
    for rd, tick_of in ((one_tick, lambda i: 0), (coarse, lambda i: i // 8)):
        for i, p in enumerate(sorted((rd / "shards").glob("*.rfs"))):
            t = t0 + tick_of(i) * 10_000_000
            os.utime(p, ns=(t, t))
    for rd in (plain, one_tick, coarse):
        run_trainer(rd)
    skip = ("t", "samples_per_s")
    want = [{k: v for k, v in r.items() if k not in skip} for r in rows(plain)]
    assert len(want) == STEPS
    for rd in (one_tick, coarse):
        assert [{k: v for k, v in r.items() if k not in skip} for r in rows(rd)] == want
        assert same_sd(ck(rd)["model"], ck(plain)["model"])
        assert ck(rd)["state"]["seen_shards"] == ck(plain)["state"]["seen_shards"]


def test_weight_ema_math():
    from riftzero.train import WeightEMA
    torch.manual_seed(0)
    m = torch.nn.Linear(3, 2)
    w0 = m.weight.detach().clone()
    ema = WeightEMA(m, 0.75)
    assert ema.updates == 0 and torch.equal(ema.model.weight, w0) and not ema.model.weight.requires_grad
    seen, ref = [w0], w0.clone()
    for k in range(1, 8):
        with torch.no_grad():
            m.weight.add_(torch.randn_like(m.weight))
        seen.append(m.weight.detach().clone())
        ema.update(m)
        if k <= 3:   # until 1 / (1 - decay) - 1 = 3 updates: the plain mean of the weights so far
            ref = torch.stack(seen).mean(0)
        else:
            ref = 0.75 * ref + 0.25 * seen[-1]
        assert torch.allclose(ema.model.weight, ref, atol=1e-6), k
    assert ema.updates == 7


def test_off_writes_plain_checkpoints_and_metrics(runs):
    rd = runs["off"]
    c = ck(rd)
    assert c["step"] == STEPS and "model_raw" not in c and "ema" not in c
    # card_table_sha256: the static card table hash (epyc-3 spec §4.5), written when the schema provides it
    assert set(c) - {"card_table_sha256"} == {"model", "model_cfg", "schema_hash", "step", "optimizer", "scheduler", "state", "time"}
    keys = set().union(*(r.keys() for r in rows(rd)))
    assert "held_v_mse" in keys and not any(k.startswith(("fresh_", "held_raw_")) for k in keys)


def test_fresh_check_does_not_change_training(runs):
    a, b = runs["off"], runs["fresh"]
    ca, cb = ck(a), ck(b)
    assert same_sd(ca["model"], cb["model"])                                   # identical weights...
    assert ca["optimizer"]["state"].keys() == cb["optimizer"]["state"].keys()
    for k in ca["optimizer"]["state"]:
        for n in ("exp_avg", "exp_avg_sq"):
            assert torch.equal(ca["optimizer"]["state"][k][n], cb["optimizer"]["state"][k][n])
    ra, rb = rows(a), rows(b)
    assert len(ra) == len(rb) == STEPS
    skip = ("t", "samples_per_s")
    for x, y in zip(ra, rb):                                                   # ...and identical metrics, plus fresh_*
        assert {k: v for k, v in x.items() if k not in skip} == {k: v for k, v in y.items() if k not in skip and not k.startswith("fresh_")}
    last = rb[-1]
    assert last["fresh_n"] >= 512 and np.isfinite(last["fresh_pi_ce"]) and np.isfinite(last["fresh_v_mse"])
    assert any(k.startswith("fresh_v_corr_t") for k in last) and "fresh_raw_pi_ce" not in last


def test_fresh_positions_only_from_new_training_files(tmp_path):
    rd = make_run(tmp_path, "w")
    names = sorted(p.name for p in (rd / "shards").glob("*.rfs"))
    w0 = ReplayWindow(rd / "shards", 100000, SHASH, seed=3, holdout_every=3)
    w1 = ReplayWindow(rd / "shards", 100000, SHASH, seed=3, holdout_every=3, preseen=set(names[:30]), fresh_frac=0.5, fresh_cap=10**6)
    w0.refresh(); n1 = w1.refresh()
    assert len(w1.fresh) == -(-n1 // 2) and n1 > 0                       # half of the new (not preseen, not held-out) positions
    held = {id(r) for r in w1.held}
    assert not any(id(r) in held for r in w1.fresh)
    assert np.array_equal(w0.rng.integers(0, 10**9, 50), w1.rng.integers(0, 10**9, 50))   # training sample stream untouched
    w2 = ReplayWindow(rd / "shards", 100000, SHASH, seed=3, fresh_frac=1.0, fresh_cap=100)
    w2.refresh()
    assert len(w2.fresh) == 100 and w2.refresh() == 0 and len(w2.fresh) == 100   # capped per refresh; nothing new next time


def test_ema_publishes_average_and_trains_the_same_raw_weights(runs):
    from riftzero.model import build_from_checkpoint
    from riftzero.schema import load_schema
    off, rd = runs["off"], runs["ema"]
    c = ck(rd)
    assert same_sd(c["model_raw"], ck(off)["model"])                         # averaging does not change what is trained
    assert not same_sd(c["model"], c["model_raw"]) and c["ema"] == {"decay": 0.9, "updates": STEPS}
    c0 = ck(rd, "step_0.pt")
    assert same_sd(c0["model"], c0["model_raw"]) and c0["ema"]["updates"] == 0
    assert _close(ema_chain(rd, 0, STEPS, c0["model"], 0.9, 0), c["model"])   # the published weights are the average
    # every reader of a checkpoint (inference server, export, initFrom) gets the published average
    m = build_from_checkpoint(c, load_schema(rd).card_static)
    assert same_sd(m.state_dict(), c["model"])
    for f in ("best.pt", f"step_{STEPS}.pt"):
        assert "model_raw" in ck(rd, f)
    last = rows(rd)[-1]
    assert {"held_raw_v_mse", "held_raw_v_corr", "held_raw_pi_ce"} <= last.keys() and last["held_v_mse"] != last["held_raw_v_mse"]
    # the fresh check scored its positions before step 1, when the average still equalled the raw weights
    assert last["fresh_n"] >= 512 and last["fresh_v_mse"] == last["fresh_raw_v_mse"] and last["fresh_pi_ce"] == last["fresh_raw_pi_ce"]


def _close(a: dict, b: dict) -> bool:
    return a.keys() == b.keys() and all(torch.allclose(a[k], b[k], atol=1e-6) for k in a)


def test_ema_resume_continues_both(runs, tmp_path, no_cuda):
    rd = tmp_path / "ema"
    shutil.copytree(runs["ema"], rd)
    before = ck(rd)
    run_trainer(rd, 3)
    c = ck(rd)
    assert c["step"] == STEPS + 3 and c["ema"]["updates"] == STEPS + 3
    first = ck(rd, f"step_{STEPS}.pt")
    assert same_sd(first["model"], before["model"])
    assert _close(ema_chain(rd, STEPS, STEPS + 3, before["model"], 0.9, STEPS), c["model"])


def test_turning_ema_on_for_an_old_checkpoint_starts_from_current_weights(runs, tmp_path, no_cuda):
    rd = tmp_path / "off"
    shutil.copytree(runs["off"], rd)
    raw0 = ck(rd)["model"]
    set_train(rd, emaDecay=0.999)
    run_trainer(rd, 3)
    c = ck(rd)
    assert c["ema"] == {"decay": 0.999, "updates": 3}
    assert _close(ema_chain(rd, STEPS, STEPS + 3, raw0, 0.999, 0), c["model"])   # = mean of the 4 raw weights
    s1 = ck(rd, f"step_{STEPS + 1}.pt")
    assert _close({k: (raw0[k] + s1["model_raw"][k]) / 2 for k in raw0}, s1["model"])


def test_turning_ema_off_resumes_raw_weights(runs, tmp_path, no_cuda):
    rd = tmp_path / "ema"
    shutil.copytree(runs["ema"], rd)
    raw = ck(rd)["model_raw"]
    set_train(rd, emaDecay=0.0)
    run_trainer(rd, 1)
    c = ck(rd)
    assert "model_raw" not in c and "ema" not in c and not same_sd(c["model"], raw)
    # one more step from the raw weights: compare with the off run continued by one step
    off = tmp_path / "off"
    shutil.copytree(runs["off"], off)
    run_trainer(off, 1)
    assert same_sd(ck(off)["model"], c["model"])


def test_init_from_an_averaged_checkpoint_takes_the_average(runs, tmp_path, no_cuda):
    src = ck(runs["ema"])
    rd = make_run(tmp_path, "child", {"initFrom": str(runs["ema"] / "ckpt" / "latest.pt"), "emaDecay": 0.99})
    run_trainer(rd, 1)
    c0 = ck(rd, "step_0.pt")
    assert same_sd(c0["model"], src["model"]) and same_sd(c0["model_raw"], src["model"]) and c0["ema"]["updates"] == 0


# ---- an out-of-memory that arrives as the CUDA allocator's NVML assert (infer_server.is_nvml_alloc_assert) -------------
NVML_ASSERT = ('NVML_SUCCESS == DriverAPI::get()->nvmlInit_v2_() INTERNAL ASSERT FAILED at '
               '"/pytorch/c10/cuda/CUDACachingAllocator.cpp":1124, please report a bug to PyTorch. ')


def _fail_first_forward(monkeypatch, message: str) -> list[int]:
    """The trainer's first forward pass (its first training step) raises RuntimeError(message); later ones are real."""
    from riftzero import train
    real, calls = train.forward_train, [0]

    def forward(*a, **k):
        calls[0] += 1
        if calls[0] == 1:
            raise RuntimeError(message)
        return real(*a, **k)
    monkeypatch.setattr(train, "forward_train", forward)
    monkeypatch.setattr(train.time, "sleep", lambda s: None)   # the back-off after a skipped batch
    return calls


def test_trainer_skips_a_batch_on_the_allocators_nvml_assert(tmp_path, no_cuda, monkeypatch, capsys):
    """epyc-3's box cannot start NVML, so PyTorch reports a CUDA out-of-memory as this assert. The trainer must skip the
    batch as it skips an out-of-memory one: if it raised, the trainer would exit and the launcher would end the run."""
    rd = make_run(tmp_path, "nvml")
    calls = _fail_first_forward(monkeypatch, NVML_ASSERT)
    run_trainer(rd, 4)
    assert calls[0] > 4
    assert "batch skipped (1 in a row)" in capsys.readouterr().out
    assert ck(rd)["step"] == 4 and [r["step"] for r in rows(rd)][-1] == 4


def test_trainer_still_stops_on_another_internal_assert(tmp_path, no_cuda, monkeypatch):
    rd = make_run(tmp_path, "other")
    _fail_first_forward(monkeypatch, 'x INTERNAL ASSERT FAILED at "/pytorch/aten/src/ATen/native/cuda/Foo.cpp":12')
    with pytest.raises(RuntimeError, match="Foo.cpp"):
        run_trainer(rd, 4)
