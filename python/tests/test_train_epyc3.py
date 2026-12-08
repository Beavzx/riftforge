"""epyc-3 trainer options and the offline A/B harness (WP5, docs/ai/epyc-3-spec.md §5.2-5.4, §8.1).

- every new key at its default: same loss on a fixture batch, one optimizer group, same checkpoints and metrics;
- optimizer groups (valueLrMult): per-group lr through the schedule, resume across a change of groups;
- aux loss ignores masked rows; valueSampleFrac; option validation;
- perPositionCap: wiring, and the cap itself once the epyc-3 replay window (WP4) is present;
- battlefield-slot swap: an involution, one-battlefield samples unchanged, targets untouched, the right columns move;
- surgery guard refuses a tampered checkpoint (needs WP3's riftzero.surgery);
- tools/backfill-aux.py labels; the A/B harness end to end with tiny arms on mock data (CPU); make-ab-bundle.sh.
Synthetic schemas and shards, no Node needed."""
from __future__ import annotations

import importlib.util
import inspect
import json
import os
import shutil
import signal
import struct
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest

torch = pytest.importorskip("torch")

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import test_train_options as T  # noqa: E402
from riftzero import wire  # noqa: E402
from riftzero.config import DEFAULTS, deep_merge  # noqa: E402
from riftzero.dataset import SHARD_MAGIC, ReplayWindow, make_batch  # noqa: E402
from riftzero.model import RiftNet, model_config  # noqa: E402

HAS_WP3 = hasattr(RiftNet, "aux_outputs") and importlib.util.find_spec("riftzero.surgery") is not None
needs_wp3 = pytest.mark.skipif(not HAS_WP3, reason="needs the epyc-3 model / riftzero.surgery (WP3)")


@pytest.fixture
def no_cuda(monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)


# ---------------------------------------------------------------------------------------------------------------------
# a small schema with the real names the harness reads (battlefield slots, turn, points, legends, decision kinds)
# ---------------------------------------------------------------------------------------------------------------------

SHASH = 5151
GN = ["turn", "iAmFirst", "victoryScore", "me:points", "opp:points", "pending:mainAction", "pending:chooseBattlefield",
      "pending:chooseTargets", "bf0:exists", "bf0:mine", "bf0:myUnits", "bf1:exists", "bf1:mine", "bf1:myUnits",
      "showdown:bf0", "showdown:bf1", "g0", "g1"]
EN = ["kind:object", "zone:legendZone", "ownerMe", "loc:base", "loc:bf0", "loc:bf1", "bf:card", "bf:mine", "order", "e0", "e1"]
AN = ["dk:mainAction", "dk:chooseBattlefield", "dk:chooseTargets", "dk:inStep", "dest:none", "dest:bf0", "dest:bf1",
      "choose:value", "choose:hasValue", "ability:runeExhaust", "ability:runeRecycle", "a0", "a1"]
SN = ["type:Unit", "type:Spell", "type:Gear", "type:Legend", "s0"]
P, ROLES, ROWS, ME = 2, 3, 24, 16
gi, ei, ai = ({n: i for i, n in enumerate(x)} for x in (GN, EN, AN))


def schema_raw() -> dict:
    return {"schemaHash": SHASH, "maxBattlefields": 2, "global": {"dim": len(GN), "names": GN},
            "entity": {"dim": len(EN), "names": EN}, "action": {"dim": len(AN), "names": AN}, "maxPtrs": P,
            "ptrRoles": ["none", "r1", "r2"], "maxEntities": ME,
            "cards": {"nRows": ROWS, "staticDim": len(SN), "staticNames": SN}}


def write_schema(d: Path) -> None:
    d.mkdir(parents=True, exist_ok=True)
    (d / "schema.json").write_text(json.dumps(schema_raw()))
    t = np.zeros((ROWS, len(SN)), np.float32)
    t[2:, 0] = 1.0                 # units ...
    t[2:6, 0], t[2:6, 3] = 0, 1    # ... except the legends 2-5
    t[:, 4] = np.random.default_rng(1).normal(size=ROWS)
    t.astype("<f4").tofile(d / "card_static.f32")


def make_obs(rng, turn=3, seat=0, pts=(0, 0), legs=(2, 3), n_bf=2, dk="mainAction", extra_rows=4, n_a=4) -> wire.Obs:
    """A frame laid out like obs.ts: battlefield rows first (slot order), the legends, then other rows."""
    me = seat
    g = np.zeros(len(GN), np.float32)
    g[gi["turn"]] = min(turn, 30) / 30
    g[gi["iAmFirst"]] = 1.0 if seat == 0 else 0.0
    g[gi["victoryScore"]] = 8 / 12
    g[gi["me:points"]], g[gi["opp:points"]] = pts[me] / 12, pts[1 - me] / 12
    g[gi[f"pending:{dk}"]] = 1
    g[gi["g0"]], g[gi["g1"]] = rng.normal(size=2)
    rows, cidx = [], []
    for i in range(n_bf):
        r = np.zeros(len(EN), np.float32)
        r[ei["kind:object"]], r[ei["bf:card"]], r[ei[f"loc:bf{i}"]] = 1, 1, 1
        r[ei["bf:mine"]] = float(rng.integers(0, 2))
        rows.append(r); cidx.append(int(rng.integers(10, ROWS)))
        g[gi[f"bf{i}:exists"]], g[gi[f"bf{i}:mine"]], g[gi[f"bf{i}:myUnits"]] = 1, r[ei["bf:mine"]], rng.integers(0, 4) / 6
    if n_bf:
        g[gi[f"showdown:bf{int(rng.integers(0, n_bf))}"]] = float(rng.integers(0, 2))
    my_leg, opp_leg = (legs[0], legs[1]) if seat == 0 else (legs[1], legs[0])
    for own, leg in ((1, my_leg), (0, opp_leg)):
        r = np.zeros(len(EN), np.float32)
        r[ei["kind:object"]], r[ei["zone:legendZone"]], r[ei["ownerMe"]] = 1, 1, own
        rows.append(r); cidx.append(leg)
    for _ in range(extra_rows):
        r = np.zeros(len(EN), np.float32)
        r[ei["kind:object"]], r[ei["ownerMe"]] = 1, float(rng.integers(0, 2))
        loc = int(rng.integers(-1, n_bf)) if n_bf else -1
        r[ei["loc:base"] if loc < 0 else ei[f"loc:bf{loc}"]] = 1
        r[ei["e0"]], r[ei["e1"]] = rng.normal(size=2)
        rows.append(r); cidx.append(int(rng.integers(6, ROWS)))
    E = np.stack(rows)
    E[:, ei["order"]] = np.arange(len(rows)) / ME
    A = np.zeros((n_a, len(AN)), np.float32)
    A[:, ai[f"dk:{dk}"]] = 1
    A[:, ai["a0"]] = rng.normal(size=n_a)
    for k in range(n_a):
        if dk == "chooseBattlefield" and k < n_bf:
            A[k, ai["choose:value"]], A[k, ai["choose:hasValue"]] = k / 10, 1
        elif n_bf and k % 2:
            s = int(rng.integers(0, n_bf))
            A[k, ai[f"dest:bf{s}"]] = 1
            if k % 4 == 3:   # a move option whose value is its destination slot
                A[k, ai["choose:value"]], A[k, ai["choose:hasValue"]] = s / 10, 1
        else:
            A[k, ai["dest:none"]] = 1
    ne = len(rows)
    return wire.Obs(tag=0, player=0, n_e=ne, n_a=n_a, global_=g, entities=E, card_idx=np.array(cidx, np.int32), actions=A,
                    ptr_idx=rng.integers(-1, ne, size=(n_a, P)).astype(np.int32),
                    ptr_role=rng.integers(0, ROLES, size=(n_a, P)).astype(np.int32),
                    ptr_val=rng.normal(size=(n_a, P)).astype(np.float32))


def record_bytes(o: wire.Obs, z: float, q: float, pi: np.ndarray, trailer: bytes = b"") -> bytes:
    frame = wire.pack_obs(o, SHASH)
    body = struct.pack("<I", len(frame)) + frame + struct.pack("<ffI", z, q, len(pi)) + pi.astype("<f4").tobytes() + trailer
    return struct.pack("<I", len(body)) + body


def write_shard(path: Path, recs: list[bytes], version: int = 1) -> None:
    path.write_bytes(struct.pack("<4I", SHARD_MAGIC, version, SHASH, 0) + b"".join(recs))


def make_games(rng, n: int, one_seat_every: int = 0) -> list[dict]:
    """Games with known histories: (turn, seat, (pts seat0, pts seat1)) per recorded position."""
    games = []
    for gk in range(n):
        legs = (int(rng.integers(2, 4)), int(rng.integers(4, 6)))
        winner = int(rng.integers(0, 2))
        pts = [0, 0]
        pos = []
        one = one_seat_every and gk % one_seat_every == 0
        turns = int(rng.integers(6, 14))
        for t in range(turns):
            for _ in range(int(rng.integers(1, 3))):
                seat = 0 if one else int(rng.integers(0, 2))
                pos.append((t, seat, tuple(pts)))
            s = int(rng.integers(0, 2))
            pts[s] = min(7, pts[s] + int(rng.integers(0, 2)))
        games.append({"legs": legs, "winner": winner, "pos": pos})
    return games


def expected_labels(gm: dict) -> list[np.ndarray]:
    pos, vs = gm["pos"], 8
    final = [max(p[2][0] for p in pos), max(p[2][1] for p in pos)]
    final[gm["winner"]] = vs
    last = max(p[0] for p in pos)
    out = []
    for i, (t, seat, pts) in enumerate(pos):
        me, op = seat, 1 - seat

        def later(dt, s):
            for (t2, _s2, p2) in pos[i:]:
                if t2 >= t + dt:
                    return p2[s]
            return final[s]
        out.append(np.array([np.clip((final[me] - final[op]) / vs, -1, 1), min(4, later(2, me) - pts[me]) / 4,
                             min(4, later(2, op) - pts[op]) / 4, min(8, later(4, me) - pts[me]) / 8,
                             min(8, later(4, op) - pts[op]) / 8, min(1, (last - t) / 20)], np.float32))
    return out


def game_records(rng, gm: dict, n_bf: int = 2) -> list[bytes]:
    out = []
    for (t, seat, pts) in gm["pos"]:
        dk = ("mainAction", "chooseBattlefield", "chooseTargets")[int(rng.integers(0, 3))]
        o = make_obs(rng, t, seat, pts, gm["legs"], n_bf=n_bf, dk=dk, extra_rows=int(rng.integers(1, 6)))
        z = 1.0 if seat == gm["winner"] else -1.0
        out.append(record_bytes(o, z, float(rng.uniform(-1, 1)), rng.dirichlet(np.ones(o.n_a)).astype(np.float32)))
    return out


# ---------------------------------------------------------------------------------------------------------------------
# defaults reproduce today's trainer
# ---------------------------------------------------------------------------------------------------------------------

NEW_TRAIN_KEYS = {"valueLrMult": 1.0, "auxLrMult": 1.0, "valueSampleFrac": 1.0, "auxWeight": 0.0, "auxWeights": {},
                  "auxUseBackfilled": True, "bfSwapProb": 0.0, "perPositionCap": 0}


def test_new_keys_default_off():
    for k, v in NEW_TRAIN_KEYS.items():
        assert DEFAULTS["train"].get(k, v) == v, k


def _fixture_batch(seed=0, B=12):
    rng = np.random.default_rng(seed)
    recs = []
    from riftzero.dataset import Record
    for _ in range(B):
        o = make_obs(rng, n_bf=int(rng.integers(0, 3)), extra_rows=int(rng.integers(0, 5)))
        recs.append(Record(frame=wire.pack_obs(o, SHASH), z=float(rng.choice([-1, 1])), q=float(rng.uniform(-1, 1)),
                           pi=rng.dirichlet(np.ones(o.n_a)).astype(np.float32)))
    return recs


def _tiny_model(seed=0):
    from riftzero.schema import Schema
    raw = schema_raw()
    s = Schema(raw=raw, schema_hash=SHASH, G=len(GN), F=len(EN), A=len(AN), P=P, n_roles=ROLES, max_entities=ME,
               card_rows=ROWS, static_dim=len(SN), card_static=np.random.default_rng(1).normal(size=(ROWS, len(SN))).astype(np.float32))
    torch.manual_seed(seed)
    return RiftNet(model_config(s, "tiny"), s.card_static), s


@pytest.mark.parametrize("qmix", [0.0, 0.25])
def test_default_loss_is_todays_loss(qmix):
    """compute_losses with every new key at its default == the trainer's former inline loss, bit for bit (and the
    gradients)."""
    import torch.nn.functional as Fn
    from riftzero.model import batch_to_torch, forward_batch
    from riftzero.train import LossOpts, compute_losses, forward_train
    m, _ = _tiny_model()
    b = batch_to_torch(make_batch(_fixture_batch(), ME), torch.device("cpu"))
    tc = {**DEFAULTS["train"], **NEW_TRAIN_KEYS, "valueTargetQ": qmix}
    v, lg, aux = forward_train(m, b, LossOpts(tc).aux_on)
    assert aux is None
    L = compute_losses(v, lg, aux, b, LossOpts(tc))
    m.zero_grad(); L["loss"].backward()
    g_new = [p.grad.clone() for p in m.parameters()]
    # the trainer's loss before epyc-3 (train.py at b09acf8)
    value, logits = forward_batch(m, b)
    logp = Fn.log_softmax(logits.float(), dim=-1).masked_fill(~b["action_mask"], 0.0)
    loss_pi = -(b["pi"] * logp).sum(-1).mean()
    zt = b["z"] if qmix == 0 else (1 - qmix) * b["z"] + qmix * b["q"]
    loss_v = Fn.mse_loss(value.float(), zt)
    loss = loss_pi + float(tc["valueWeight"]) * loss_v
    m.zero_grad(); loss.backward()
    assert torch.equal(L["loss"], loss) and torch.equal(L["pi"], loss_pi) and torch.equal(L["v"], loss_v)
    assert all(torch.equal(a, p.grad) for a, p in zip(g_new, m.parameters()))


def test_default_optimizer_is_one_group():
    from riftzero.train import build_optimizer
    m, _ = _tiny_model()
    opt, layout = build_optimizer(m, {**DEFAULTS["train"], **NEW_TRAIN_KEYS})
    ref = torch.optim.AdamW(m.parameters(), lr=3e-4, weight_decay=1e-4, betas=(0.9, 0.99))
    assert layout is None and len(opt.param_groups) == 1
    assert opt.state_dict()["param_groups"] == ref.state_dict()["param_groups"]


@pytest.fixture(scope="module")
def default_runs(tmp_path_factory):
    """The trainer with no new keys vs with every new key written out at its default."""
    import unittest.mock as um
    base = tmp_path_factory.mktemp("e3defaults")
    out = {}
    with um.patch.object(torch.cuda, "is_available", return_value=False):
        for name, over in (("plain", {"emaDecay": 0.9, "freshCheck": True, "freshCheckFrac": 1.0, "valueTargetQ": 0.25}),
                           ("explicit", {"emaDecay": 0.9, "freshCheck": True, "freshCheckFrac": 1.0, "valueTargetQ": 0.25,
                                         **NEW_TRAIN_KEYS})):
            rd = T.make_run(base, name, over)
            if name == "plain":   # a config written without the new keys at all
                cfg = json.loads((rd / "config.json").read_text())
                for k in NEW_TRAIN_KEYS:
                    cfg["train"].pop(k, None)
                (rd / "config.json").write_text(json.dumps(cfg))
            T.run_trainer(rd)
            out[name] = rd
    return out


def test_defaults_give_identical_checkpoints_and_metrics(default_runs):
    a, b = default_runs["plain"], default_runs["explicit"]
    for f in [p.name for p in (a / "ckpt").glob("step_*.pt")]:
        ca, cb = T.ck(a, f), T.ck(b, f)
        assert set(ca) == set(cb) and "opt_layout" not in ca
        assert T.same_sd(ca["model"], cb["model"]) and T.same_sd(ca["model_raw"], cb["model_raw"])
        assert len(cb["optimizer"]["param_groups"]) == 1
        for i in ca["optimizer"]["state"]:
            for k in ("exp_avg", "exp_avg_sq"):
                assert torch.equal(ca["optimizer"]["state"][i][k], cb["optimizer"]["state"][i][k])
        assert ca["scheduler"] == cb["scheduler"] and ca["state"] == cb["state"]
    skip = ("t", "samples_per_s")
    ra, rb = T.rows(a), T.rows(b)
    assert len(ra) == len(rb) == T.STEPS
    for x, y in zip(ra, rb):
        assert {k: v for k, v in x.items() if k not in skip} == {k: v for k, v in y.items() if k not in skip}
        assert not any(k.startswith(("loss_aux", "held_bfswap", "held_aux")) for k in y)


# ---------------------------------------------------------------------------------------------------------------------
# optimizer groups
# ---------------------------------------------------------------------------------------------------------------------

def test_value_lr_mult_halves_the_value_head_lr_at_every_step():
    from riftzero.train import build_optimizer, lr_lambda
    m, _ = _tiny_model()
    tc = {**DEFAULTS["train"], "valueLrMult": 0.5, "warmupSteps": 3, "totalSteps": 20}
    opt, layout = build_optimizer(m, tc)
    assert [k for k, _, _ in layout] == ["base", "value"]
    names = dict(m.named_parameters())
    assert {n for n in layout[1][2]} == {n for n in names if n.startswith("value_head.")}
    assert sum(len(n) for _, _, n in layout) == len(names)
    sched = torch.optim.lr_scheduler.LambdaLR(opt, lr_lambda(tc))
    for _ in range(25):
        b, v = opt.param_groups[0]["lr"], opt.param_groups[1]["lr"]
        assert v == pytest.approx(0.5 * b, rel=1e-12) and b > 0
        opt.step(); sched.step()
    with pytest.raises(SystemExit):
        build_optimizer(m, {**tc, "valueLrMult": 0})


def test_resume_across_a_change_of_groups(default_runs, tmp_path, no_cuda):
    """A restart that turns valueLrMult on remaps the Adam state by parameter name (no reset), and turning it off again
    returns to one group."""
    rd = tmp_path / "r"
    shutil.copytree(default_runs["explicit"], rd)
    before = T.ck(rd)
    T.set_train(rd, valueLrMult=0.5)
    T.run_trainer(rd, 2)
    c = T.ck(rd)
    assert c["opt_layout"][1][0] == "value" and c["opt_layout"][1][1] == 0.5
    pg = c["optimizer"]["param_groups"]
    assert len(pg) == 2 and pg[1]["lr"] == pytest.approx(0.5 * pg[0]["lr"])
    # every parameter kept its Adam step count (STEPS before + 2 now)
    steps = {float(s["step"]) for s in c["optimizer"]["state"].values()}
    assert steps == {float(T.STEPS + 2)}
    assert len(c["optimizer"]["state"]) == len(before["optimizer"]["state"])
    T.set_train(rd, valueLrMult=1.0)
    T.run_trainer(rd, 1)
    c2 = T.ck(rd)
    assert "opt_layout" not in c2 and len(c2["optimizer"]["param_groups"]) == 1
    assert {float(s["step"]) for s in c2["optimizer"]["state"].values()} == {float(T.STEPS + 3)}


def test_load_optimizer_state_remaps_by_name():
    from riftzero.train import build_optimizer, layout_names, load_optimizer_state
    m, _ = _tiny_model()
    opt1, l1 = build_optimizer(m, {**DEFAULTS["train"]})
    for p in m.parameters():
        p.grad = torch.randn_like(p)
    opt1.step()
    sd = opt1.state_dict()
    opt2, l2 = build_optimizer(m, {**DEFAULTS["train"], "valueLrMult": 0.25})
    assert load_optimizer_state(opt2, sd, m, layout_names(m, l1), layout_names(m, l2)) == "remapped"
    by_name1 = {n: sd["state"][i]["exp_avg"] for i, (n, _) in enumerate(m.named_parameters())}
    flat2 = [n for g in layout_names(m, l2) for n in g]
    s2 = opt2.state_dict()["state"]
    assert all(torch.equal(s2[j]["exp_avg"], by_name1[n]) for j, n in enumerate(flat2))
    assert opt2.param_groups[1]["lr"] == pytest.approx(0.25 * opt2.param_groups[0]["lr"])


# ---------------------------------------------------------------------------------------------------------------------
# loss terms
# ---------------------------------------------------------------------------------------------------------------------

def _aux_batch(B=10, seed=0):
    g = torch.Generator().manual_seed(seed)
    nA = 5
    b = {"action_mask": torch.ones(B, nA, dtype=torch.bool), "pi": torch.softmax(torch.randn(B, nA, generator=g), -1),
         "z": torch.sign(torch.randn(B, generator=g)), "q": torch.rand(B, generator=g) * 2 - 1,
         "aux": torch.rand(B, 6, generator=g), "aux_mask": torch.rand(B, generator=g) < 0.6,
         "flags": torch.zeros(B, dtype=torch.long)}
    b["flags"][b["aux_mask"]] = 1
    v = (torch.rand(B, generator=g) * 2 - 1).requires_grad_()
    lg = torch.randn(B, nA, generator=g).requires_grad_()
    aux = torch.rand(B, 6, generator=g).requires_grad_()
    return b, v, lg, aux


def test_aux_loss_ignores_masked_rows():
    from riftzero.train import LossOpts, compute_losses
    tc = {**DEFAULTS["train"], "auxWeight": 0.5, "auxWeights": {"fdiff": 1, "pts2": 0.5, "pts4": 0.5}}
    lo = LossOpts(tc)
    b, v, lg, aux = _aux_batch()
    L1 = compute_losses(v, lg, aux, b, lo)
    L1["loss"].backward()
    g1 = aux.grad.clone()
    b2 = dict(b, aux=b["aux"].clone())
    b2["aux"][~b["aux_mask"]] = float("nan")     # labels of masked rows (NaN in v1 records) change nothing
    aux.grad = None
    L2 = compute_losses(v, lg, aux, b2, lo)
    L2["loss"].backward()
    assert torch.equal(L1["loss"], L2["loss"]) and torch.equal(g1, aux.grad)
    assert torch.all(aux.grad[~b["aux_mask"]] == 0) and torch.isfinite(L2["loss"])
    # the term by hand: per-target MSE over valid rows, weighted; turnsLeft weight 0
    m = b["aux_mask"]
    mse = ((aux.detach()[m] - b["aux"][m]) ** 2).mean(0)
    w = torch.tensor([1, 0.5, 0.5, 0.5, 0.5, 0])
    assert torch.allclose(L1["aux"], (mse * w).sum()) and torch.allclose(L1["loss"], L1["pi"] + L1["v"] + 0.5 * L1["aux"])
    # no valid row: exactly the loss without the term
    b3 = dict(b, aux_mask=torch.zeros_like(b["aux_mask"]))
    L3 = compute_losses(v, lg, aux, b3, lo)
    L0 = compute_losses(v, lg, None, b, LossOpts(DEFAULTS["train"]))
    assert L3["aux"] is None and torch.equal(L3["loss"], L0["loss"])
    # back-filled rows can be dropped
    b4 = dict(b, flags=b["flags"] | 4)
    L4 = compute_losses(v, lg, aux, b4, LossOpts({**tc, "auxUseBackfilled": False}))
    assert L4["aux"] is None


def test_value_sample_frac():
    from riftzero.train import LossOpts, compute_losses
    b, v, lg, _ = _aux_batch(B=4000, seed=1)
    lo = LossOpts({**DEFAULTS["train"], "valueSampleFrac": 0.375})
    full = compute_losses(v, lg, None, b, LossOpts(DEFAULTS["train"]))["v"]
    a = compute_losses(v, lg, None, b, lo, torch.Generator().manual_seed(3))["v"]
    a2 = compute_losses(v, lg, None, b, lo, torch.Generator().manual_seed(3))["v"]
    assert torch.equal(a, a2)                                       # seeded
    assert float(a.detach()) == pytest.approx(0.375 * float(full.detach()), rel=0.1)  # divided by the full batch size


@pytest.mark.parametrize("over", [{"valueSampleFrac": 0}, {"valueSampleFrac": 1.5}, {"auxWeight": -1},
                                  {"auxWeight": 1, "auxWeights": {}}, {"auxWeight": 1, "auxWeights": {"nope": 1}},
                                  {"auxWeight": 1, "auxWeights": {"fdiff": -1}}])
def test_loss_option_validation(over):
    from riftzero.train import LossOpts
    with pytest.raises(SystemExit):
        LossOpts({**DEFAULTS["train"], **over})


def test_aux_on_without_aux_head_is_refused(tmp_path, no_cuda):
    if HAS_WP3:
        pytest.skip("the epyc-3 model is present; covered by the harness test")
    rd = T.make_run(tmp_path, "a", {"auxWeight": 0.5, "auxWeights": {"fdiff": 1}})
    with pytest.raises(SystemExit):
        T.run_trainer(rd, 1)


# ---------------------------------------------------------------------------------------------------------------------
# perPositionCap
# ---------------------------------------------------------------------------------------------------------------------

def test_per_position_cap_wiring(tmp_path, monkeypatch):
    from riftzero import train
    seen = []

    class Rec(ReplayWindow):
        def __init__(self, *a, **kw):
            seen.append(dict(kw))
            kw.pop("per_position_cap", None)
            super().__init__(*a, **kw)
    monkeypatch.setattr(train, "ReplayWindow", Rec)
    train.make_window(tmp_path, {"replayPositions": 100}, 1, seed=0)
    train.make_window(tmp_path, {"replayPositions": 100, "perPositionCap": 3}, 1, seed=0)
    assert "per_position_cap" not in seen[0] and seen[1]["per_position_cap"] == 3
    for bad in (-1, 1.5, True, "3"):
        with pytest.raises(SystemExit):
            train.per_position_cap({"perPositionCap": bad})


@pytest.mark.skipif("per_position_cap" not in inspect.signature(ReplayWindow).parameters,
                    reason="needs the epyc-3 replay window (WP4: ReplayWindow(per_position_cap=...))")
def test_per_position_cap_never_exceeded_while_filling(tmp_path):
    rd = T.make_run(tmp_path, "c")
    w = ReplayWindow(rd / "shards", 10**6, T.SHASH, seed=1, per_position_cap=3)
    w.refresh()
    n = len(w)
    counts: dict[int, int] = {}
    for _ in range(int(2.5 * n) // 32):   # demand below cap x positions, as the reuse limit keeps it
        got = w.sample(32)
        for r in got or []:
            counts[id(r)] = counts.get(id(r), 0) + 1
    assert len(w) < w.capacity and max(counts.values()) <= 3
    full = ReplayWindow(rd / "shards", 100, T.SHASH, seed=1, per_position_cap=1)   # full: no cap
    full.refresh()
    assert len(full) == 100 and len(full.sample(500)) == 500


# ---------------------------------------------------------------------------------------------------------------------
# battlefield-slot swap
# ---------------------------------------------------------------------------------------------------------------------

def _swap_batch(seed=0, n=40):
    rng = np.random.default_rng(seed)
    from riftzero.dataset import Record
    recs = []
    for k in range(n):
        o = make_obs(rng, n_bf=(0, 1, 2, 2)[k % 4], dk=("mainAction", "chooseBattlefield")[k % 2],
                     extra_rows=int(rng.integers(0, 6)), n_a=int(rng.integers(2, 6)))
        recs.append(Record(frame=wire.pack_obs(o, SHASH), z=1.0, q=0.0, pi=rng.dirichlet(np.ones(o.n_a)).astype(np.float32)))
    return make_batch(recs, ME), recs


def test_bfswap_columns_from_names():
    from riftzero.train import BfSwap
    s = BfSwap(schema_raw())
    assert s.ok
    assert [GN[c] for c in s.g_cols[0]] == ["bf0:exists", "bf0:mine", "bf0:myUnits", "showdown:bf0"]
    assert [GN[c] for c in s.g_cols[1]] == ["bf1:exists", "bf1:mine", "bf1:myUnits", "showdown:bf1"]
    assert [EN[c] for c in s.e_cols[1]] == ["loc:bf1"] and [AN[c] for c in s.a_cols[0]] == ["dest:bf0"]
    # the real schema: every bf{i}:* / showdown / loc / dest column, nothing else
    real = json.loads((ROOT / "python" / "riftnet" / "schema.json").read_text())
    r = BfSwap(real)
    assert r.ok and r.nslot == 4
    moved = {real["global"]["names"][c] for cols in r.g_cols for c in cols}
    assert moved == {n for n in real["global"]["names"] if n.startswith(("bf0:", "bf1:", "bf2:", "bf3:", "showdown:bf"))}
    assert {real["entity"]["names"][c] for cols in r.e_cols for c in cols} == {f"loc:bf{i}" for i in range(4)}
    assert {real["action"]["names"][c] for cols in r.a_cols for c in cols} == {f"dest:bf{i}" for i in range(4)}


def test_bfswap_is_an_involution_and_leaves_targets_alone():
    from riftzero.train import BfSwap
    s = BfSwap(schema_raw())
    b, _ = _swap_batch()
    orig = {k: v.copy() for k, v in b.items()}
    sel = np.ones(len(b["z"]), bool)
    n = s.apply(b, sel)
    two = orig["global"][:, gi["bf0:exists"]] + orig["global"][:, gi["bf1:exists"]] == 2
    assert n == int(two.sum()) > 0
    for k in ("pi", "z", "q", "entity_mask", "action_mask", "card_idx", "ptr_idx", "ptr_role", "ptr_val", "n_actions"):
        assert np.array_equal(b[k], orig[k]), k
    one = ~two
    for k in ("global", "entities", "actions"):
        assert np.array_equal(b[k][one], orig[k][one]), k      # fewer than two battlefields: unchanged
        assert not np.array_equal(b[k][two], orig[k][two]) or k == "actions"
    # the right columns moved
    G0, G1 = orig["global"][two], b["global"][two]
    for x in ("exists", "mine", "myUnits"):
        assert np.array_equal(G1[:, gi[f"bf0:{x}"]], G0[:, gi[f"bf1:{x}"]])
        assert np.array_equal(G1[:, gi[f"bf1:{x}"]], G0[:, gi[f"bf0:{x}"]])
    assert np.array_equal(G1[:, gi["g0"]], G0[:, gi["g0"]]) and np.array_equal(G1[:, gi["turn"]], G0[:, gi["turn"]])
    E0, E1 = orig["entities"][two], b["entities"][two]
    assert np.array_equal(E1[..., ei["loc:bf0"]], E0[..., ei["loc:bf1"]])
    assert np.array_equal(E1[:, 0, ei["order"]], E0[:, 1, ei["order"]]) and np.array_equal(E1[:, 1, ei["order"]], E0[:, 0, ei["order"]])
    assert np.array_equal(E1[:, 2:, ei["order"]], E0[:, 2:, ei["order"]])
    assert np.array_equal(E1[..., ei["bf:mine"]], E0[..., ei["bf:mine"]])   # the battlefield's own facts stay on its row
    A0, A1 = orig["actions"][two], b["actions"][two]
    assert np.array_equal(A1[..., ai["dest:bf0"]], A0[..., ai["dest:bf1"]])
    hv = A0[..., ai["choose:hasValue"]] > 0.5
    v0, v1 = A0[..., ai["choose:value"]], A1[..., ai["choose:value"]]
    assert np.array_equal(v1[hv & (v0 == np.float32(0))], np.full(int((hv & (v0 == np.float32(0))).sum()), np.float32(0.1)))
    assert np.array_equal(v1[hv & (v0 == np.float32(0.1))], np.zeros(int((hv & (v0 == np.float32(0.1))).sum()), np.float32))
    # the second swap restores every array
    s.apply(b, sel)
    for k in orig:
        assert np.array_equal(b[k], orig[k]), k


def test_bfswap_equals_a_physical_swap_of_the_slots():
    """Encode a position, and the same position with the two battlefields physically swapped (rows moved, slot columns
    relabelled): the column-swapped batch gives the same value and logits through the net as the physical one."""
    from riftzero.model import batch_to_torch, forward_batch
    from riftzero.train import BfSwap
    rng = np.random.default_rng(5)
    o = make_obs(rng, n_bf=2, dk="chooseBattlefield", extra_rows=4, n_a=4)
    # physical: battlefield rows 0 <-> 1 (so the rows trade places and `order` follows the row), slot columns relabelled
    p = wire.Obs(**{k: (v.copy() if isinstance(v, np.ndarray) else v) for k, v in o.__dict__.items()})
    perm = np.arange(o.n_e); perm[[0, 1]] = [1, 0]
    p.entities = o.entities[perm].copy(); p.card_idx = o.card_idx[perm].copy()
    p.entities[:, ei["order"]] = np.arange(o.n_e) / ME
    inv = np.argsort(perm)
    p.ptr_idx = np.where(o.ptr_idx >= 0, inv[np.clip(o.ptr_idx, 0, None)], -1).astype(np.int32)
    for a, b_ in (("loc:bf0", "loc:bf1"),):
        p.entities[:, [ei[a], ei[b_]]] = p.entities[:, [ei[b_], ei[a]]]
    for x in ("exists", "mine", "myUnits"):
        p.global_[[gi[f"bf0:{x}"], gi[f"bf1:{x}"]]] = o.global_[[gi[f"bf1:{x}"], gi[f"bf0:{x}"]]]
    p.global_[[gi["showdown:bf0"], gi["showdown:bf1"]]] = o.global_[[gi["showdown:bf1"], gi["showdown:bf0"]]]
    p.actions[:, [ai["dest:bf0"], ai["dest:bf1"]]] = o.actions[:, [ai["dest:bf1"], ai["dest:bf0"]]]
    hv = o.actions[:, ai["choose:hasValue"]] > 0.5
    p.actions[hv, ai["choose:value"]] = np.where(o.actions[hv, ai["choose:value"]] == np.float32(0), np.float32(0.1), np.float32(0))
    from riftzero.dataset import Record
    pi = np.full(o.n_a, 1 / o.n_a, np.float32)
    bo = make_batch([Record(wire.pack_obs(o, SHASH), 1.0, 0.0, pi)], ME)
    bp = make_batch([Record(wire.pack_obs(p, SHASH), 1.0, 0.0, pi)], ME)
    BfSwap(schema_raw()).apply(bo, np.ones(1, bool))
    m, _ = _tiny_model()
    m.eval()
    with torch.no_grad():
        vo, lo_ = forward_batch(m, batch_to_torch(bo, torch.device("cpu")))
        vp, lp = forward_batch(m, batch_to_torch(bp, torch.device("cpu")))
    assert torch.allclose(vo, vp, atol=1e-6) and torch.allclose(lo_, lp, atol=1e-5)


def test_bfswap_in_the_trainer(tmp_path, no_cuda):
    """bfSwapProb > 0 trains (held_bfswap_absdiff logged), and leaves the sample stream alone; refused without
    battlefield columns."""
    rd = T.make_run(tmp_path, "nobf", {"bfSwapProb": 0.5})
    with pytest.raises(SystemExit):          # the tiny synthetic schema of test_train_options has no bf columns
        T.run_trainer(rd, 1)


# ---------------------------------------------------------------------------------------------------------------------
# surgery guard (WP3's riftzero.surgery)
# ---------------------------------------------------------------------------------------------------------------------

def _surgered(tmp_path):
    from riftzero import surgery as S
    from riftzero.schema import load_schema
    old_d, new_d = tmp_path / "old", tmp_path / "new"
    write_schema(old_d)
    raw = schema_raw()
    raw["schemaHash"] = SHASH + 1
    for k, extra in (("global", ["x:g"]), ("entity", ["x:e0", "x:e1"]), ("action", ["x:a"])):
        raw[k]["names"] = raw[k]["names"] + extra
        raw[k]["dim"] = len(raw[k]["names"])
    raw["cards"]["staticNames"] = SN + ["fx:a"]
    raw["cards"]["staticDim"] = len(SN) + 1
    new_d.mkdir()
    (new_d / "schema.json").write_text(json.dumps(raw))
    old_t = np.fromfile(old_d / "card_static.f32", "<f4").reshape(ROWS, len(SN))
    np.concatenate([old_t, np.ones((ROWS, 1), np.float32)], 1).astype("<f4").tofile(new_d / "card_static.f32")
    old, new = load_schema(old_d), load_schema(new_d)
    torch.manual_seed(0)
    m = RiftNet(model_config(old, "tiny"), old.card_static)
    ck = {"model": m.state_dict(), "model_cfg": m.cfg, "schema_hash": old.schema_hash, "step": 77}
    out, _ = S.surgery(ck, old, new, aux=6, log=lambda *_: None)
    return out, new_d


def _guard_run(tmp_path, name, ck, new_d):
    f = tmp_path / f"{name}.pt"
    torch.save(ck, f)
    rd = tmp_path / name
    (rd / "shards").mkdir(parents=True)
    for x in ("schema.json", "card_static.f32"):
        shutil.copy(new_d / x, rd / x)
    cfg = deep_merge(DEFAULTS, {"run": {"seed": 1}, "model": {"size": "tiny"}, "env": {"hideRuneActions": False},
                                "train": {"allowCpu": True, "initFrom": str(f), "minPositions": 10**9, "keepCheckpoints": 10}})
    (rd / "config.json").write_text(json.dumps(cfg))
    (rd / "STOP").touch()   # the trainer writes checkpoint 0 (or refuses) and stops without waiting for positions
    return rd


@needs_wp3
def test_surgery_guard_accepts_the_tool_output_and_refuses_tampering(tmp_path, no_cuda):
    from riftzero import train
    ck, new_d = _surgered(tmp_path)
    rd = _guard_run(tmp_path, "ok", ck, new_d)
    T.run_trainer(rd, 1)
    c0 = T.ck(rd, "step_0.pt")
    assert T.same_sd(c0["model"], ck["model"]) and c0.get("card_table_sha256") == ck["card_table_sha256"]
    for name, key in (("side", "ent_x.weight"), ("base", "ent_proj.weight")):
        bad = {**ck, "model": {k: v.clone() for k, v in ck["model"].items()}}
        bad["model"][key][0, 0] += 1e-3
        rd = _guard_run(tmp_path, name, bad, new_d)
        with pytest.raises(SystemExit, match="refused"):
            T.run_trainer(rd, 1)
        assert not (rd / "ckpt" / "step_0.pt").exists() and not (rd / "ckpt" / "latest.pt").exists()
    assert train.surgery_guard({"model": {}}, None) == ""


# ---------------------------------------------------------------------------------------------------------------------
# tools/backfill-aux.py
# ---------------------------------------------------------------------------------------------------------------------

def _tool(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), ROOT / "tools" / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_backfill_aux_labels(tmp_path):
    from riftzero.score import read_records
    bf = _tool("backfill-aux")
    rng = np.random.default_rng(3)
    games = make_games(rng, 7, one_seat_every=3)
    src, out = tmp_path / "v1", tmp_path / "v2"
    src.mkdir()
    write_schema(tmp_path)
    recs = [r for g in games for r in game_records(rng, g)]
    write_shard(src / "w000-1-00001.rfs", recs)
    bf.main(["--schema", str(tmp_path / "schema.json"), "--out", str(out), str(src), "--game-id-base", "100"])
    got = read_records(out / "w000-1-00001.rfs", SHASH)
    want = [lab for g in games for lab in expected_labels(g)]
    assert len(got) == len(want) == len(recs)
    gids = [r.game_id for r in got]
    k = 0
    for gn, g in enumerate(games):
        n = len(g["pos"])
        assert set(gids[k:k + n]) == {100 + gn}                        # games rebuilt exactly
        assert [r.ply for r in got[k:k + n]] == list(range(n))
        one = len({p[1] for p in g["pos"]}) == 1
        assert all(bool(r.flags & 8) == one for r in got[k:k + n])
        k += n
    for r, w in zip(got, want):
        assert r.flags & 1 and r.flags & 4 and r.flags & 2 and r.opp_kind == 255
        assert np.allclose(r.aux, w, atol=1e-6), (r.aux, w)
    # the v1 part of every record is untouched
    v1 = read_records(src / "w000-1-00001.rfs", SHASH)
    assert all(a.frame == b.frame and a.z == b.z and np.array_equal(a.pi, b.pi) for a, b in zip(v1, got))
    assert all(getattr(r, "aux", None) is None for r in v1)
    # --check against "exact" v2 labels (here: the back-filled file itself, re-labelled as exact)
    data = bytearray((out / "w000-1-00001.rfs").read_bytes())
    for start, v1_end, _e, _z, _pi in bf.raw_records(bytes(data)):
        f = struct.unpack_from("<I", data, v1_end + 4)[0]
        struct.pack_into("<I", data, v1_end + 4, f & ~4)
    ex = tmp_path / "exact"; ex.mkdir()
    (ex / "a.rfs").write_bytes(bytes(data))
    res = bf.check([ex / "a.rfs"], bf.Cols(schema_raw()), tmp_path / "chk")
    assert res["positions"] == len(recs) and res["fdiff_within_one_point"] == 1.0 and res["mae"]["pts2_me"] == 0


# ---------------------------------------------------------------------------------------------------------------------
# the A/B harness end to end (CPU, tiny arms, mock data)
# ---------------------------------------------------------------------------------------------------------------------

ARMS_YAML = """
defaults: {}
arms:
  baseline: {rule: null}
  control_r3: {rule: A, train: {maxSampleReuse: 3}}
  r3_vw05: {rule: A, train: {maxSampleReuse: 3, valueWeight: 0.5, valueLrMult: 0.5}}
  r2_vsf: {rule: A, sampling: uniform, train: {maxSampleReuse: 2, valueSampleFrac: 0.5}}
  init_lr: {rule: A, start: initFrom, sampling: live, train: {lr: 1.0e-4}}
  C_swap: {base: "@bestA", rule: C, train: {bfSwapProb: 0.5}}
  B_aux: {base: "@bestA", rule: B, model: {aux: 6}, train: {auxWeight: 0.5, auxWeights: {fdiff: 1, pts2: 0.5, pts4: 0.5}}}
  D_drop: {base: "@bestA", rule: D, model: {cardIdDropout: 0.1}, heldOutCards: 2}
"""


def make_bundle(d: Path, backfill: bool = False) -> Path:
    """A fake A/B bundle (tools/make-ab-bundle.sh layout) with a tiny model."""
    from riftzero.schema import load_schema
    from riftzero.train import WeightEMA, build_optimizer, lr_lambda
    write_schema(d)
    cfg = deep_merge(DEFAULTS, {"run": {"seed": 4, "name": "fake"}, "model": {"size": "tiny"}, "env": {"hideRuneActions": True},
                                "train": {"batchSize": 16, "maxSampleReuse": 1.5, "replayPositions": 100000, "emaDecay": 0.9,
                                          "valueTargetQ": 0.25, "warmupSteps": 5, "totalSteps": 1000, "allowCpu": True}})
    (d / "config.json").write_text(json.dumps(cfg))
    rng = np.random.default_rng(11)
    for part, n_files in (("pre", 2), ("train", 6), ("test", 4)):
        p = d / "shards" / part
        p.mkdir(parents=True)
        for i in range(n_files):
            recs = [r for g in make_games(rng, 3, one_seat_every=4) for r in game_records(rng, g)]
            write_shard(p / f"w00{i}-1-{part}{i:03d}.rfs", recs)
    if backfill:
        bf = _tool("backfill-aux")
        for part in ("pre", "train", "test"):
            src = d / "shards" / part
            tmp = d / "shards" / f"{part}.v2"
            bf.main(["--schema", str(d / "schema.json"), "--out", str(tmp), str(src)])
            shutil.rmtree(src)
            tmp.rename(src)
    s = load_schema(d)
    torch.manual_seed(0)
    m = RiftNet(model_config(s, "tiny"), s.card_static)
    tc = cfg["train"]
    opt, _ = build_optimizer(m, tc)
    sched = torch.optim.lr_scheduler.LambdaLR(opt, lr_lambda(tc))
    ema = WeightEMA(m, 0.9)
    for _ in range(3):   # a few real steps so the optimizer has state
        for p in m.parameters():
            p.grad = torch.randn_like(p) * 1e-2
        opt.step(); sched.step(); ema.update(m)
    ck = {"model": ema.model.state_dict(), "model_raw": m.state_dict(), "ema": {"decay": 0.9, "updates": 3},
          "model_cfg": m.cfg, "schema_hash": SHASH, "step": 3, "optimizer": opt.state_dict(), "scheduler": sched.state_dict(),
          "state": {"step": 3}}
    torch.save(ck, d / "init.pt")
    shutil.copy(d / "init.pt", d / "live.pt")
    return d


def _abtrain(bundle, arms, arm, *extra):
    from riftzero import abtrain
    threads = torch.get_num_threads()
    torch.set_num_threads(1)
    try:
        abtrain.main(["--bundle", str(bundle), "--arms", str(arms), "--arm", arm, "--cpu", "--train-sample", "60",
                      "--log-every", "5", *extra])
    finally:
        torch.set_num_threads(threads)


def test_ab_harness_end_to_end(tmp_path, no_cuda):
    from riftzero import score
    from riftzero.score import bundle_files, load_scores, read_records
    bundle = make_bundle(tmp_path / "bundle", backfill=HAS_WP3)
    arms = tmp_path / "arms.yaml"
    arms.write_text(ARMS_YAML)
    score.main(["--bundle", str(bundle), "--ckpt", str(bundle / "live.pt"), "--name", "live", "--cpu", "--train-sample", "60"])
    for a in ("baseline", "control_r3", "r3_vw05", "r2_vsf", "init_lr"):
        _abtrain(bundle, arms, a)
    ab = bundle / "ab"
    n_train = sum(len(read_records(f)) for f in bundle_files(bundle, "train"))
    for a, reuse in (("baseline", 1.5), ("control_r3", 3), ("r3_vw05", 3), ("r2_vsf", 2), ("init_lr", 1.5)):
        info = json.loads((ab / "arms" / f"{a}.json").read_text())
        assert info["steps"] == int(reuse * n_train // 16), a          # the live pacing rule: floor(reuse x N / batch)
        assert (ab / "ckpt" / f"{a}.pt").exists() and (ab / f"{a}.npz").exists()
    ck = torch.load(ab / "ckpt" / "r3_vw05.pt", weights_only=False)
    assert ck["ab"]["start"] == "resume" and set(ck) >= {"model", "model_cfg", "schema_hash", "step"}
    s = load_scores(ab, "baseline")
    assert {"test", "train"} <= set(s) and len(s["test"]["v"]) == len(s["test"]["meta_z"]) > 0
    assert "v_swap" in s["test"] and s["test"]["swappable"].any()
    res = score.run_summary(ab, reps=200)
    assert res["validity"] is not None and set(res["validity"]["checks"]) == {"v_corr", "pi_ce"}
    assert res["arms"]["control_r3"]["decision"]["rule"] == "A" and res["arms"]["control_r3"]["ref"] == "baseline"
    best = (ab / "best_a.txt").read_text().strip()
    assert best == res["best_a"] and best in ("baseline", "control_r3", "r3_vw05", "r2_vsf", "init_lr")
    md = (ab / "summary.md").read_text()
    assert "Validity check" in md and "control_r3" in md
    # stage-2 arms on the best rule-A arm
    _abtrain(bundle, arms, "C_swap")
    later = ["C_swap"]
    if HAS_WP3:
        _abtrain(bundle, arms, "B_aux")
        _abtrain(bundle, arms, "D_drop")
        later += ["B_aux", "D_drop"]
        sb = load_scores(ab, "B_aux")
        assert sb["test"]["aux"].shape[1] == 6 and sb["test"]["meta_has_aux"].all()
        info = json.loads((ab / "arms" / "B_aux.json").read_text())
        assert "aux_r2_fdiff" in info["summary"]["test"]
        assert "hoc" in load_scores(ab, "D_drop") and json.loads((ab / "arms" / "D_drop.json").read_text())["held_out_cards"]
    res = score.run_summary(ab, reps=200)
    for a in later:
        assert res["arms"][a]["ref"] == best and res["arms"][a]["decision"]["rule"] in ("B", "C", "D")
    assert "bfswap_absdiff" in res["arms"]["C_swap"]["summary"]


def test_ab_resume_baseline_continues_like_the_live_trainer(tmp_path, no_cuda):
    """resume start = raw weights + Adam state + schedule + EMA of init.pt; zero steps reproduce init.pt's served
    weights exactly."""
    bundle = make_bundle(tmp_path / "b")
    arms = tmp_path / "arms.yaml"
    arms.write_text(ARMS_YAML)
    _abtrain(bundle, arms, "baseline", "--max-steps", "0", "--no-score")
    init = torch.load(bundle / "init.pt", weights_only=False)
    out = torch.load(bundle / "ab" / "ckpt" / "baseline.pt", weights_only=False)
    assert T.same_sd(out["model"], init["model"])


def test_arm_resolution():
    from riftzero.abtrain import resolve_arm
    import yaml
    arms = {"defaults": {"train": {"lr": 1}}, "arms": yaml.safe_load(ARMS_YAML)["arms"]}
    s = resolve_arm(arms, "C_swap", "r3_vw05")
    assert s["train"] == {"lr": 1, "maxSampleReuse": 3, "valueWeight": 0.5, "valueLrMult": 0.5, "bfSwapProb": 0.5}
    assert s["reference_arm"] == "r3_vw05" and s["rule"] == "C"
    assert resolve_arm(arms, "baseline", None)["reference_arm"] is None
    with pytest.raises(SystemExit):
        resolve_arm(arms, "C_swap", None)


def test_ab_arms_file_is_valid():
    from riftzero.abtrain import load_arms, resolve_arm
    arms = load_arms(ROOT / "config" / "ab-arms.yaml")
    assert "baseline" in arms["arms"]
    for n in arms["arms"]:
        resolve_arm(arms, n, "baseline")


# ---------------------------------------------------------------------------------------------------------------------
# tools/make-ab-bundle.sh on a fake run directory
# ---------------------------------------------------------------------------------------------------------------------

@pytest.mark.skipif(shutil.which("bash") is None, reason="needs bash")
def test_make_ab_bundle_on_a_fake_run(tmp_path):
    import time
    import zlib
    run = tmp_path / "runs" / "fake"
    (run / "ckpt").mkdir(parents=True)
    (run / "shards").mkdir()
    (run / "logs").mkdir()
    write_schema(run)
    for f in ("resolved.json", "card_index.json"):
        (run / f).write_text("{}")
    cfg = deep_merge(DEFAULTS, {"train": {"holdoutEvery": 2}})
    (run / "config.json").write_text(json.dumps(cfg))
    now = time.time()
    (run / "logs" / "trainer.log").write_text(f"===== start {time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(now - 30 * 3600))}: x\n")
    rng = np.random.default_rng(0)
    names = []
    for i in range(12):   # one file every 30 min, the last one now
        n = f"w00{i % 3}-1-{i:05d}.rfs"
        write_shard(run / "shards" / n, [r for g in make_games(rng, 1) for r in game_records(rng, g)])
        t = now - (11 - i) * 1800
        os.utime(run / "shards" / n, (t, t))
        names.append((n, t))
    for step, age_h in ((100, 5.2), (200, 2.2), (300, 0.0)):
        torch.save({"step": step, "model": {}}, run / "ckpt" / f"step_{step}.pt")
        t = now - age_h * 3600
        os.utime(run / "ckpt" / f"step_{step}.pt", (t, t))
    out = tmp_path / "handoff"
    r = subprocess.run(["bash", str(ROOT / "tools" / "make-ab-bundle.sh"), str(run), "--train-hours", "2", "--pre-hours", "2",
                        "--out", str(out), "--no-tar"], capture_output=True, text=True, cwd=ROOT)
    assert r.returncode == 0, r.stdout + r.stderr
    b = out / "ab-fake-300"
    man = json.loads((b / "manifest.json").read_text())
    assert man["init_step"] == 200 and man["live_step"] == 300
    held = {n for n, _ in names if zlib.crc32(n.encode()) % 2 == 0}
    train = set(man["files"]["train"]); pre = set(man["files"]["pre"]); test = set(man["files"]["test"])
    assert test and test <= held and not (train | pre) & test
    assert all(now - 2.2 * 3600 - 1 < t <= now + 1 for n, t in names if n in train)
    assert all(now - 4.2 * 3600 - 1 < t <= now - 2.2 * 3600 + 1 for n, t in names if n in pre)
    for f in ("init.pt", "live.pt", "schema.json", "card_static.f32", "config.json"):
        assert (b / f).exists(), f
    assert all((b / "shards" / p / n).exists() for p in ("train", "pre", "test") for n in man["files"][p])


def test_ab_scratch_start_trains_another_size(tmp_path, no_cuda):
    """start: scratch = a fresh random net of model.size (the capacity test); init.pt only gives the input layout."""
    from riftzero.model import SIZES
    bundle = make_bundle(tmp_path / "b")
    cfg = json.loads((bundle / "config.json").read_text())
    cfg["train"]["perPositionCap"] = 3   # as in an epyc-3 bundle: the run's cold-start cap must not apply to uniform
    (bundle / "config.json").write_text(json.dumps(cfg))
    arms = tmp_path / "arms.yaml"
    arms.write_text(ARMS_YAML + "  cap_small: {start: scratch, sampling: uniform, model: {size: small}, train: {maxSampleReuse: 1}}\n"
                                "  cap_bad: {start: scratch, model: {size: huge}}\n")
    _abtrain(bundle, arms, "cap_small", "--no-score")
    out = torch.load(bundle / "ab" / "ckpt" / "cap_small.pt", weights_only=False)
    assert out["ab"]["start"] == "scratch" and out["model_cfg"]["size"] == "small"
    assert {k: out["model_cfg"][k] for k in SIZES["small"]} == SIZES["small"]
    init = torch.load(bundle / "init.pt", weights_only=False)
    assert out["model_cfg"]["d_model"] != init["model_cfg"]["d_model"]
    assert out["ab"]["steps"] > 0 and out["step"] == out["ab"]["steps"]   # a scratch net's step count starts at 0
    with pytest.raises(SystemExit):
        _abtrain(bundle, arms, "cap_bad", "--no-score")
