"""train.valueSelfPlayOnly (review 2026-12-21, step R2; default off): rows of games against a fixed opponent (shard v2
trailer flag FLAG_FIXED_OPP) are left out of the value loss and stay in the policy loss.

- off (the default): the loss, the gradients, the batches and the metrics rows are exactly as before, whether or not a
  batch carries flags;
- on: flagged rows add nothing to the value loss or its gradient, every other row weighs exactly what it did, the policy
  loss is the same tensor, valueSampleFrac draws the same random rows, and a batch without flags is refused;
- the real trainer: a run with the key written out as false equals a run without it; on, it trains and logs the share of
  rows in the value loss; it refuses a run that records no flags.
CPU only, synthetic schema and shards."""
from __future__ import annotations

import json
import struct
import sys
from pathlib import Path

import numpy as np
import pytest

torch = pytest.importorskip("torch")

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import test_train_options as T  # noqa: E402
from riftzero import dataset, wire  # noqa: E402
from riftzero import train as TR  # noqa: E402
from riftzero.config import DEFAULTS  # noqa: E402
from riftzero.dataset import FLAG_AUX, FLAG_FIXED_OPP, FLAG_POLICY, SHARD_MAGIC, Prefetcher, Record, make_batch  # noqa: E402
from riftzero.train import LossOpts, compute_losses  # noqa: E402


def test_default_is_off_and_the_flag_is_the_shard_flag():
    assert DEFAULTS["train"]["valueSelfPlayOnly"] is False
    assert LossOpts(DEFAULTS["train"]).value_selfplay_only is False and LossOpts({"valueWeight": 1.0}).value_selfplay_only is False
    assert TR.FLAG_FIXED_OPP == dataset.FLAG_FIXED_OPP == 8
    ts = (ROOT / "src" / "ai" / "selfplay" / "shards.ts").read_text()
    assert "FLAG_FIXED_OPP = 8" in ts
    for bad in ("yes", 1, None):
        with pytest.raises(SystemExit, match="valueSelfPlayOnly"):
            LossOpts({"valueWeight": 1.0, "valueSelfPlayOnly": bad})


def _batch(B=16, A=5, seed=0, flagged=(1, 4, 5, 11)):
    g = torch.Generator().manual_seed(seed)
    pi = torch.softmax(torch.randn(B, A, generator=g), -1)
    flags = torch.full((B,), FLAG_AUX | FLAG_POLICY, dtype=torch.int64)
    for i in flagged:
        flags[i] |= FLAG_FIXED_OPP
    b = {"pi": pi, "action_mask": torch.ones(B, A, dtype=torch.bool), "z": torch.sign(torch.randn(B, generator=g)),
         "q": torch.rand(B, generator=g) * 2 - 1, "flags": flags}
    value = (torch.randn(B, generator=g) * 0.5).requires_grad_()
    logits = torch.randn(B, A, generator=g).requires_grad_()
    return b, value, logits


@pytest.mark.parametrize("over", [{}, {"valueTargetQ": 0.25}, {"valueSampleFrac": 0.5}, {"valueWeight": 0.5, "valueTargetQ": 0.25}])
def test_off_is_unchanged_with_or_without_flags_in_the_batch(over):
    tc = {"valueWeight": 1.0, **over}
    b, value, logits = _batch()
    no_flags = {k: v for k, v in b.items() if k != "flags"}

    def run(batch, cfg):
        gen = torch.Generator().manual_seed(7)
        L = compute_losses(value, logits, None, batch, LossOpts(cfg), gen)
        gv, gl = torch.autograd.grad(L["loss"], [value, logits])
        return L, gv, gl
    ref, gv0, gl0 = run(no_flags, tc)
    for batch, cfg in ((b, tc), (b, {**tc, "valueSelfPlayOnly": False}), (no_flags, {**tc, "valueSelfPlayOnly": False})):
        L, gv, gl = run(batch, cfg)
        assert torch.equal(L["loss"], ref["loss"]) and torch.equal(L["v"], ref["v"]) and torch.equal(L["pi"], ref["pi"])
        assert torch.equal(gv, gv0) and torch.equal(gl, gl0) and "v_rows" not in L


@pytest.mark.parametrize("qmix", [0.0, 0.25])
def test_on_leaves_fixed_opponent_rows_out_of_the_value_loss_only(qmix):
    flagged = [1, 4, 5, 11]
    b, value, logits = _batch(flagged=flagged)
    B = value.shape[0]
    tc = {"valueWeight": 1.0, "valueTargetQ": qmix}
    off = compute_losses(value, logits, None, b, LossOpts(tc))
    on = compute_losses(value, logits, None, b, LossOpts({**tc, "valueSelfPlayOnly": True}))
    keep = torch.ones(B)
    keep[flagged] = 0
    zt = b["z"] if qmix == 0 else (1 - qmix) * b["z"] + qmix * b["q"]
    se = (value.detach() - zt) ** 2
    # the kept rows' squared errors, still divided by the full batch size: each of them weighs what it did
    assert torch.allclose(on["v"], (se * keep).sum() / B) and on["v"] < off["v"]
    assert torch.allclose(off["v"] - on["v"], se[flagged].sum() / B)
    assert on["v_rows"] == pytest.approx(12 / 16)
    assert torch.equal(on["pi"], off["pi"])                               # the policy loss still has every row
    gv_on, gl_on = torch.autograd.grad(on["loss"], [value, logits])
    gv_off, gl_off = torch.autograd.grad(off["loss"], [value, logits])
    assert torch.equal(gl_on, gl_off) and (gl_on[flagged].abs().sum(-1) > 0).all()
    assert (gv_on[flagged] == 0).all() and torch.allclose(gv_on[keep.bool()], gv_off[keep.bool()])
    # a batch with no fixed-opponent row: the same value loss as off (up to the order of the sum)
    none, v2, l2 = _batch(flagged=())
    a = compute_losses(v2, l2, None, none, LossOpts(tc))
    c = compute_losses(v2, l2, None, none, LossOpts({**tc, "valueSelfPlayOnly": True}))
    assert torch.allclose(a["v"], c["v"], atol=1e-7) and c["v_rows"] == 1.0
    # every row from a fixed opponent: no value loss at all, the policy loss remains
    every, v3, l3 = _batch(flagged=range(16))
    e = compute_losses(v3, l3, None, every, LossOpts({**tc, "valueSelfPlayOnly": True}))
    assert float(e["v"].detach()) == 0.0 and e["v_rows"] == 0.0 and torch.equal(e["loss"], e["pi"])


def test_on_with_value_sample_frac_draws_the_same_rows():
    flagged = [0, 2, 3, 9, 15]
    b, value, logits = _batch(flagged=flagged)
    B = value.shape[0]
    tc = {"valueWeight": 1.0, "valueSampleFrac": 0.5}
    vmask = (torch.rand(B, generator=torch.Generator().manual_seed(7)) < 0.5).float()
    keep = torch.ones(B)
    keep[flagged] = 0
    se = (value.detach() - b["z"]) ** 2
    off = compute_losses(value, logits, None, b, LossOpts(tc), torch.Generator().manual_seed(7))
    on = compute_losses(value, logits, None, b, LossOpts({**tc, "valueSelfPlayOnly": True}), torch.Generator().manual_seed(7))
    assert torch.allclose(off["v"], (se * vmask).sum() / B)
    assert torch.allclose(on["v"], (se * vmask * keep).sum() / B)
    assert 0 < float((vmask * keep).sum()) < float(vmask.sum())           # the test can tell the two apart


def test_on_needs_flags_in_the_batch():
    b, value, logits = _batch()
    with pytest.raises(SystemExit, match="needs the trailer flags"):
        compute_losses(value, logits, None, {k: v for k, v in b.items() if k != "flags"}, LossOpts({"valueWeight": 1.0, "valueSelfPlayOnly": True}))


# ---------------------------------------------------------------------------------------------------------------------
# batches and the real trainer
# ---------------------------------------------------------------------------------------------------------------------

def _v2_shard(path: Path, n: int, rng, fixed_every: int = 0) -> int:
    """A version-2 shard like test_train_options._shard's, each record with a trailer; every `fixed_every`-th record is
    from a game against a fixed opponent. Returns how many are."""
    out = [struct.pack("<4I", SHARD_MAGIC, 2, T.SHASH, 0)]
    z, k = float(rng.choice([-1.0, 1.0])), 0
    for i in range(n):
        ne, na = int(rng.integers(1, 6)), int(rng.integers(1, 5))
        g = rng.normal(size=T.G).astype(np.float32)
        g[0] = rng.integers(0, 20) / 30
        o = wire.Obs(tag=0, player=0, n_e=ne, n_a=na, global_=g, entities=rng.normal(size=(ne, T.F)).astype(np.float32),
                     card_idx=rng.integers(2, T.ROWS, size=ne).astype(np.int32), actions=rng.normal(size=(na, T.A)).astype(np.float32),
                     ptr_idx=rng.integers(-1, ne, size=(na, T.P)).astype(np.int32),
                     ptr_role=rng.integers(0, T.ROLES, size=(na, T.P)).astype(np.int32), ptr_val=rng.normal(size=(na, T.P)).astype(np.float32))
        frame = wire.pack_obs(o, T.SHASH)
        pi = rng.dirichlet(np.ones(na)).astype("<f4")
        fixed = bool(fixed_every and i % fixed_every == 0)
        k += fixed
        flags = FLAG_AUX | FLAG_POLICY | (FLAG_FIXED_OPP if fixed else 0)
        trailer = struct.pack("<HHIIHBBff", 1, 6, flags, i, i, 3 if fixed else 0, 3, 0.0, 0.0) + np.zeros(6, "<f4").tobytes()
        body = struct.pack("<I", len(frame)) + frame + struct.pack("<ffI", z, float(rng.uniform(-1, 1)), na) + pi.tobytes() + trailer
        out.append(struct.pack("<I", len(body)) + body)
        z = -z
    path.write_bytes(b"".join(out))
    return k


def _v2_run(base: Path, name: str, train: dict, fixed_every: int = 4, record_aux: bool = True) -> tuple[Path, float]:
    rd = T.make_run(base, name, {"holdoutEvery": 0, **train})
    rng = np.random.default_rng(7)
    n_fixed = n = 0
    for p in sorted((rd / "shards").glob("*.rfs")):
        n_fixed += _v2_shard(p, 30, rng, fixed_every)
        n += 30
    cfg = json.loads((rd / "config.json").read_text())
    cfg["selfplay"]["recordAux"] = record_aux
    (rd / "config.json").write_text(json.dumps(cfg))
    return rd, n_fixed / n


def test_make_batch_and_prefetcher_carry_flags_only_when_asked(tmp_path):
    rng = np.random.default_rng(0)
    _v2_shard(tmp_path / "a.rfs", 12, rng, fixed_every=3)
    recs = dataset.read_shard(tmp_path / "a.rfs", T.SHASH)
    plain = make_batch(recs, 16)
    with_flags = make_batch(recs, 16, flags=True)
    assert "flags" not in plain and set(with_flags) - set(plain) == {"flags"}
    assert all(np.array_equal(plain[k], with_flags[k]) for k in plain)
    assert with_flags["flags"].dtype == np.int64
    assert ((with_flags["flags"] & FLAG_FIXED_OPP) != 0).tolist() == [i % 3 == 0 for i in range(12)]
    # a version-1 record has no trailer: flags 0, so it counts as a self-play row
    assert make_batch([Record(frame=recs[0].frame, z=1.0, q=0.0, pi=recs[0].pi)], 16, flags=True)["flags"].tolist() == [0]

    class Win:
        def __len__(self):
            return len(recs)

        def sample(self, n):
            return recs[:n]
    for want, kw in ((False, {}), (True, {"flags": True})):
        pre = Prefetcher(Win(), 4, 16, **kw)
        b = pre.get(timeout=10)
        pre.close()
        assert ("flags" in b) is want


def test_trainer_off_is_identical_and_on_trains(tmp_path, monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    plain, _ = _v2_run(tmp_path, "plain", {})
    cfg = json.loads((plain / "config.json").read_text())
    cfg["train"].pop("valueSelfPlayOnly")                        # a config from before the key existed
    (plain / "config.json").write_text(json.dumps(cfg))
    explicit, _ = _v2_run(tmp_path, "explicit", {"valueSelfPlayOnly": False})
    on, share = _v2_run(tmp_path, "on", {"valueSelfPlayOnly": True})
    for rd in (plain, explicit, on):
        T.run_trainer(rd)
    skip = ("t", "samples_per_s")
    ra, rb, rc = T.rows(plain), T.rows(explicit), T.rows(on)
    assert len(ra) == len(rb) == len(rc) == T.STEPS
    for x, y in zip(ra, rb):
        assert {k: v for k, v in x.items() if k not in skip} == {k: v for k, v in y.items() if k not in skip}
        assert "value_rows" not in y
    ca, cb, cc = T.ck(plain), T.ck(explicit), T.ck(on)
    assert T.same_sd(ca["model"], cb["model"]) and set(ca) == set(cb)
    # on: the same batches (same sample stream), a smaller value loss on the first step, the same policy loss
    assert ra[0]["loss_policy"] == rc[0]["loss_policy"] and rc[0]["loss_value"] < ra[0]["loss_value"]
    assert all(0.5 < r["value_rows"] < 1.0 for r in rc)
    assert abs(sum(r["value_rows"] for r in rc) / len(rc) - (1 - share)) < 0.1 and share == pytest.approx(0.25, abs=0.02)
    assert not T.same_sd(ca["model"], cc["model"])


def test_trainer_refuses_the_switch_without_recorded_flags(tmp_path, monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    rd, _ = _v2_run(tmp_path, "v1", {"valueSelfPlayOnly": True}, record_aux=False)
    with pytest.raises(SystemExit, match="needs selfplay.recordAux"):
        T.run_trainer(rd)


# ---------------------------------------------------------------------------------------------------------------------
# train.freshBias: the reading the switch is judged by
# ---------------------------------------------------------------------------------------------------------------------

def test_fresh_bias_is_the_mean_signed_error_on_selfplay_rows():
    from riftzero.train import FreshScores, selfplay_rows, summarize_scores
    n = 600
    g = torch.Generator().manual_seed(1)
    Z = torch.sign(torch.randn(n, generator=g))
    T = torch.arange(n) % 16                                   # turns 0-15: 150 rows in each stage
    sp = torch.ones(n, dtype=torch.bool)
    sp[::5] = False                                            # every fifth row is from a fixed-opponent game
    V = Z + 0.05                                               # reads everything 0.05 too high for the side to act ...
    V[~sp] += 0.4                                              # ... and the fixed-opponent rows much more: not counted
    V[(T < 4) & sp] += 0.10                                    # an early tilt on self-play rows
    CE = torch.ones(n)
    plain = summarize_scores(V, Z, CE, T, prefix="fresh_")
    out = summarize_scores(V, Z, CE, T, prefix="fresh_", sp=sp)
    assert {k: v for k, v in out.items() if k in plain} == plain and not any("bias" in k or k == "fresh_sp_n" for k in plain)
    assert out["fresh_sp_n"] == 480
    assert out["fresh_v_bias_t0_4"] == pytest.approx(0.15, abs=1e-6)       # 0.05 + the early tilt
    for tag in ("t4_8", "t8_12", "t12p"):
        assert out[f"fresh_v_bias_{tag}"] == pytest.approx(0.05, abs=1e-6)
    n_early = int((sp & (T < 4)).sum())
    assert out["fresh_v_bias"] == pytest.approx(0.05 + 0.10 * n_early / 480, abs=1e-6)
    assert set(out) - set(plain) == {"fresh_sp_n", "fresh_v_bias", "fresh_v_bias_t0_4", "fresh_v_bias_t4_8", "fresh_v_bias_t8_12",
                                     "fresh_v_bias_t12p"}
    # too few self-play rows: only the count
    few = summarize_scores(V[:50], Z[:50], CE[:50], T[:50], prefix="fresh_", sp=sp[:50])
    assert few["fresh_sp_n"] == 40 and "fresh_v_bias" not in few
    # which rows are self-play rows
    recs = [Record(frame=b"", z=1.0, q=0.0, pi=np.zeros(1, np.float32), flags=f) for f in (0, FLAG_AUX, FLAG_FIXED_OPP, FLAG_FIXED_OPP | FLAG_POLICY)]
    assert selfplay_rows(recs).tolist() == [True, True, False, False]
    # the accumulator joins the parts in order
    acc = FreshScores(min_n=10)
    acc.add((V[:300], Z[:300], CE[:300], T[:300]), sp=sp[:300])
    acc.add((V[300:], Z[300:], CE[300:], T[300:]), sp=sp[300:])
    assert acc.summary() == out and acc.sp == []


def test_trainer_logs_fresh_bias_only_when_asked(tmp_path, monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    fresh = {"freshCheck": True, "freshCheckFrac": 1.0, "freshCheckMaxPerRefresh": 5000}
    off, _ = _v2_run(tmp_path, "off", fresh)
    on, share = _v2_run(tmp_path, "on", {**fresh, "freshBias": True})
    for rd in (off, on):
        T.run_trainer(rd)
    ro, rn = T.rows(off), T.rows(on)
    skip = ("t", "samples_per_s")
    assert not any(k.startswith("fresh_v_bias") or k == "fresh_sp_n" for r in ro for k in r)
    with_bias = [r for r in rn if "fresh_v_bias" in r]
    assert with_bias and all(-2 <= r["fresh_v_bias"] <= 2 for r in with_bias)
    assert with_bias[-1]["fresh_sp_n"] == round(with_bias[-1]["fresh_n"] * (1 - share))
    # a reading only: the same training, the same other numbers
    extra = ("fresh_v_bias", "fresh_sp_n")
    for x, y in zip(ro, rn):
        assert {k: v for k, v in x.items() if k not in skip} == {k: v for k, v in y.items() if k not in skip and not k.startswith(extra)}
    assert T.same_sd(T.ck(off)["model"], T.ck(on)["model"])
    # it is a reading on the fresh check's positions: refused without the check
    bad, _ = _v2_run(tmp_path, "bad", {"freshBias": True})
    with pytest.raises(SystemExit, match="needs train.freshCheck"):
        T.run_trainer(bad)
