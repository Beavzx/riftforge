"""Hidden-card prediction head (epyc-3; Jonathon's ruling 2026-12-01): the net may be trained to predict the opponent's
hidden cards, with the true cards used only as the answer it is graded against, never as an input; not used in search.

- shard trailer v2 (selfplay.recordHidden): TS -> Python round trip, targets aligned to the opponent unseen rows;
  trailer-v1 and v1 shards load with the labels masked;
- model.hid: absent / present gives identical value and logits and the same initialisation of everything else;
- train.hidWeight 0: same loss and the same optimiser step as without the head; the BCE on a hand-made batch; masked rows
  ignored; the label tensors never reach the model's forward;
- surgery builds the head (--hid 2) and stays bit-exact.
Run: PYTHONPATH=python .venv/bin/python -m pytest python/tests/test_hidden_head.py -q"""
from __future__ import annotations

import json
import shutil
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

from riftzero import surgery as S  # noqa: E402
from riftzero.dataset import (FLAG_AUX, FLAG_HIDDEN, N_AUX, SHARD_MAGIC, hid_cols_of, hid_label_counts,  # noqa: E402
                              make_batch, read_shard)
from riftzero.model import RiftNet, forward_batch, model_config  # noqa: E402
from riftzero.schema import load_schema  # noqa: E402
from riftzero.train import LossOpts, compute_losses, forward_train, hid_loss  # noqa: E402
from test_epyc3_surgery import old_checkpoint, widen_run, write_run  # noqa: E402

NODE = shutil.which("node")
HAVE_TSX = NODE is not None and (ROOT / "node_modules" / "tsx").exists()


def _make(tmp_path: Path, *flags: str) -> dict:
    r = subprocess.run([NODE, "--import", "tsx", str(ROOT / "tests/ai/selfplay/_make_shard.ts"), str(tmp_path), *flags], cwd=ROOT,
                       capture_output=True, text=True, timeout=300)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout.strip().splitlines()[-1])


# ---------------------------------------------------------------- shard round trip

@pytest.mark.skipif(not HAVE_TSX, reason="node + tsx needed")
def test_hidden_labels_round_trip_typescript_to_python(tmp_path):
    info = _make(tmp_path, "--v2", "--hidden")
    schema = load_schema(tmp_path)
    shard = next((tmp_path / "shards").glob("*.rfs"))
    assert struct.unpack_from("<4I", shard.read_bytes(), 0)[:2] == (SHARD_MAGIC, 2)
    recs = read_shard(shard, schema.schema_hash)
    assert len(recs) == info["positions"] == len(info["hidden"])
    for i, (r, h, t) in enumerate(zip(recs, info["hidden"], info["trailers"])):
        if h is None:   # position 3: no labels: flag clear, empty block
            assert not r.flags & FLAG_HIDDEN and hid_label_counts(r) is None
            assert r.hid == struct.pack("<HBB", 0, 0, 0)
            continue
        assert r.flags == t["flags"] | FLAG_HIDDEN
        assert struct.unpack_from("<HBB", r.hid, 0) == (len(h["entries"]), h["hand"], h["facedown"])
        assert hid_label_counts(r) == {k: (nh, nf) for k, nh, nf in h["entries"]}
        assert np.allclose(r.aux, t["aux"], atol=1e-6)   # the aux part of the trailer is unchanged
    assert any(h and h["entries"] for h in info["hidden"])

    # the frames are the version-1 frames of the same positions: the labels are outside the frame
    _make(tmp_path / "v1")
    recs1 = read_shard(next((tmp_path / "v1" / "shards").glob("*.rfs")), schema.schema_hash)
    assert [r.frame for r in recs1] == [r.frame for r in recs]

    # make_batch without hid_cols is exactly as before; with it, targets sit on the opponent unseen rows
    b0 = make_batch(recs, schema.max_entities)
    assert not any(k.startswith("hid") for k in b0)
    cols = hid_cols_of(schema)
    b = make_batch(recs, schema.max_entities, hid_cols=cols)
    for k in b0:
        assert np.array_equal(b0[k], b[k]), k
    assert b["hid"].shape == b["entities"].shape[:2] + (2,) and b["hid_n"].shape == b["entities"].shape[:2]
    assert b["hid_mask"].tolist() == [h is not None for h in info["hidden"]]
    kind, own, cnt = cols
    E = b["entities"]
    for i, h in enumerate(info["hidden"]):
        rows = np.flatnonzero((E[i, :, kind] > 0.5) & (E[i, :, own] < 0.5) & b["entity_mask"][i])
        if h is None:
            assert not b["hid_rowmask"][i].any()
            continue
        assert np.flatnonzero(b["hid_rowmask"][i]).tolist() == rows.tolist()
        lab = {k: (nh, nf) for k, nh, nf in h["entries"]}
        got = {}
        for j in rows:
            n = b["hid_n"][i, j]
            assert n == np.rint(E[i, j, cnt] * 3) and 1 <= n <= 3
            if b["hid"][i, j].any():
                got[int(b["card_idx"][i, j])] = tuple(int(x) for x in b["hid"][i, j])
        assert got == lab, "every labelled card has its unseen row (no entity truncation in these positions)"
        # the true count of a card in hand + facedown never exceeds its unseen copies (capped at 3)
        for j in rows:
            assert b["hid"][i, j].sum() <= max(b["hid_n"][i, j], 3)


def _write(path: Path, n: int, tv: int, hid: bytes | None, flags: int):
    out = bytearray(struct.pack("<4I", SHARD_MAGIC, 2, 7, 0))
    for i in range(n):
        body = struct.pack("<I", 4) + b"obs!" + struct.pack("<ffI", 1.0, 0.0, 2) + np.array([0.5, 0.5], "<f4").tobytes()
        body += struct.pack("<HHIIHBBff", tv, N_AUX, flags, i, 10 + i, 0, 7, 0.25, 0.5) + np.arange(N_AUX, dtype="<f4").tobytes()
        if hid is not None:
            body += hid
        out += struct.pack("<I", len(body)) + body
    path.write_bytes(bytes(out))


def test_trailer_layouts_and_masking(tmp_path):
    block = struct.pack("<HBB", 2, 3, 1) + struct.pack("<HBB", 40, 2, 0) + struct.pack("<HBB", 300, 1, 1)
    _write(tmp_path / "a.rfs", 2, 2, block, FLAG_AUX | FLAG_HIDDEN)
    for r in read_shard(tmp_path / "a.rfs", 7):
        assert r.hid == block and hid_label_counts(r) == {40: (2, 0), 300: (1, 1)} and r.aux.tolist() == list(range(N_AUX))
    # trailer version 1 (recordAux alone): no labels, even if a flag bit were set
    _write(tmp_path / "b.rfs", 2, 1, None, FLAG_AUX | FLAG_HIDDEN)
    for r in read_shard(tmp_path / "b.rfs", 7):
        assert r.hid is None and not r.flags & FLAG_HIDDEN and hid_label_counts(r) is None
    # a truncated block reads as no labels
    _write(tmp_path / "c.rfs", 1, 2, block[:6], FLAG_AUX | FLAG_HIDDEN)
    r = read_shard(tmp_path / "c.rfs", 7)[0]
    assert r.hid is None and hid_label_counts(r) is None


@pytest.mark.skipif(not HAVE_TSX, reason="node + tsx needed")
def test_v1_and_aux_only_shards_have_masked_hidden_targets(tmp_path):
    for sub, flags in (("v1", ()), ("aux", ("--v2",))):
        _make(tmp_path / sub, *flags)
        schema = load_schema(tmp_path / sub)
        recs = read_shard(next((tmp_path / sub / "shards").glob("*.rfs")), schema.schema_hash)
        assert recs and all(r.hid is None for r in recs)
        b = make_batch(recs, schema.max_entities, hid_cols=hid_cols_of(schema))
        assert not b["hid_mask"].any() and not b["hid_rowmask"].any() and (b["hid"] == 0).all()


# ---------------------------------------------------------------- model

@pytest.fixture()
def pair(tmp_path):
    old = write_run(tmp_path / "old", {"G": 30, "F": 20, "A": 25, "S": 16})
    new = widen_run(tmp_path / "old", tmp_path / "new")
    return tmp_path, old, new


def test_head_absent_or_present_same_init_and_outputs(pair):
    _, old, _ = pair
    for aux in (0, 6):
        c = model_config(old, "small", aux=aux)
        assert "hid" not in c and model_config(old, "small", aux=aux, hid=2)["hid"] == 2
        torch.manual_seed(11)
        a = RiftNet(c, old.card_static)
        torch.manual_seed(11)
        b = RiftNet(dict(c, hid=2), old.card_static)
        assert a.hid_head is None and b.hid_head is not None
        sa, sb = a.state_dict(), b.state_dict()
        assert set(sb) - set(sa) == {k for k in sb if k.startswith("hid_head.")}
        assert all(torch.equal(sa[k], sb[k]) for k in sa), "everything created before the head initialises as before"
        assert torch.equal(b.hid_head[2].weight, torch.zeros_like(b.hid_head[2].weight))
        bt = S.synthetic_v1({"G": old.G, "F": old.F, "A": old.A}, old.card_rows, old.n_roles, old.P, n=8)
        for train in (False, True):
            (v0, l0), (v1, l1) = S.run(a, bt, train), S.run(b, bt, train)
            assert torch.equal(v0, v1) and torch.equal(l0, l1)
        v0, _ = S.run(a, bt, False)
        b.eval()
        with torch.no_grad():
            out = forward_batch(b, bt, return_hid=True)
            assert len(out) == 3 and torch.equal(out[0], v0) and out[2].shape == bt["entities"].shape[:2] + (2,)
            assert torch.equal(out[2], torch.zeros_like(out[2]))   # zero last layer: p = 0.5 at step 0
            assert len(forward_batch(b, bt)) == 2
            if aux:
                v, lg, ax, h = forward_batch(b, bt, return_aux=True, return_hid=True)
                assert ax.shape == (8, 6) and h.shape == out[2].shape
            assert forward_batch(a, bt, return_hid=True)[-1] is None


def _hid_batch(bt: dict, seed: int = 0) -> dict:
    """Hand-made hidden-card targets for a synthetic batch: a few target rows per sample, sample 1 unlabelled."""
    B, nE = bt["entities"].shape[:2]
    g = torch.Generator().manual_seed(seed)
    rm = (torch.rand(B, nE, generator=g) < 0.4) & bt["entity_mask"]
    n = torch.randint(1, 4, (B, nE), generator=g).float() * rm
    hid = torch.minimum(torch.randint(0, 3, (B, nE, 2), generator=g).float(), n.unsqueeze(-1)) * rm.unsqueeze(-1)
    mask = torch.ones(B, dtype=torch.bool)
    mask[1] = False
    return {"hid": hid, "hid_n": n, "hid_rowmask": rm, "hid_mask": mask}


def test_hid_loss_values_and_masking():
    B, nE = 2, 3
    t = {"hid": torch.zeros(B, nE, 2), "hid_n": torch.zeros(B, nE), "hid_rowmask": torch.zeros(B, nE, dtype=torch.bool),
         "hid_mask": torch.tensor([True, False])}
    t["hid_rowmask"][0, 0] = t["hid_rowmask"][0, 2] = True
    t["hid_n"][0, 0], t["hid_n"][0, 2] = 2.0, 1.0
    t["hid"][0, 0] = torch.tensor([1.0, 0.0])    # one of two copies in hand
    t["hid"][0, 2] = torch.tensor([1.0, 5.0])    # facedown count above n' is capped: target 1
    t["hid_rowmask"][1, :] = True                # record 1 has no valid label: ignored
    t["hid_n"][1, :] = 3.0
    logits = torch.zeros(B, nE, 2)
    loss, w = hid_loss(logits, t)
    assert w == 3.0 and loss.item() == pytest.approx(np.log(2.0), abs=1e-6)   # p = 0.5 on every copy
    x = torch.tensor([[0.3, -1.2], [0.0, 0.0], [2.0, 0.7]])
    logits[0] = x
    bce = lambda z, y: -(y * np.log(1 / (1 + np.exp(-z))) + (1 - y) * np.log(1 - 1 / (1 + np.exp(-z))))  # noqa: E731
    want = (2 * (bce(0.3, 0.5) + bce(-1.2, 0.0)) + 1 * (bce(2.0, 1.0) + bce(0.7, 1.0))) / (3 * 2)
    assert hid_loss(logits, t)[0].item() == pytest.approx(want, rel=1e-5)
    # masked rows and the unlabelled record do not matter
    logits2 = logits.clone()
    logits2[0, 1] = 9.0
    logits2[1] = -7.0
    assert torch.equal(hid_loss(logits2, t)[0], hid_loss(logits, t)[0])
    t0 = dict(t, hid_mask=torch.tensor([False, False]))
    assert hid_loss(logits, t0) == (None, 0.0)


def test_hid_weight_zero_is_exactly_the_old_step_and_labels_never_reach_the_forward(pair):
    _, old, _ = pair
    c = model_config(old, "small", aux=6)
    torch.manual_seed(5)
    a = RiftNet(c, old.card_static)
    torch.manual_seed(5)
    m = RiftNet(dict(c, hid=2), old.card_static)
    bt = S.synthetic_v1({"G": old.G, "F": old.F, "A": old.A}, old.card_rows, old.n_roles, old.P, n=16, seed=3)
    nA = bt["actions"].shape[1]
    pi = bt["action_mask"].float()
    bt = dict(bt, pi=pi / pi.sum(-1, keepdim=True), z=torch.linspace(-1, 1, 16), q=torch.zeros(16), **_hid_batch(bt))
    assert nA > 0
    lo_old, lo0 = LossOpts({"valueWeight": 1.0}), LossOpts({"valueWeight": 1.0, "hidWeight": 0.0})
    assert not lo0.hid_on
    opts = [torch.optim.AdamW(x.parameters(), lr=1e-3) for x in (a, m)]
    for _ in range(2):
        losses = []
        for x, lo, opt in zip((a, m), (lo_old, lo0), opts):
            x.train()
            v, lg, ax = forward_train(x, bt, False)
            L = compute_losses(v, lg, ax, bt, lo)
            assert L["hid"] is None
            opt.zero_grad()
            L["loss"].backward()
            opt.step()
            losses.append(L["loss"].detach())
        assert torch.equal(losses[0], losses[1])
    sa, sm = a.state_dict(), m.state_dict()
    assert all(torch.equal(sa[k], sm[k]) for k in sa)
    assert torch.equal(m.hid_head[2].weight, torch.zeros_like(m.hid_head[2].weight))   # no gradient at weight 0

    # weight > 0: the head learns; the targets are only in the loss, never in the forward
    lo1 = LossOpts({"valueWeight": 1.0, "hidWeight": 0.5})
    m.eval()
    with torch.no_grad():
        v, lg, ax, h = forward_train(m, bt, False, True)
        other = dict(bt, **_hid_batch(bt, seed=9))
        v2, lg2, _, h2 = forward_train(m, other, False, True)
    assert torch.equal(v, v2) and torch.equal(lg, lg2) and torch.equal(h, h2), "the labels do not change any output"
    m.train()
    v, lg, ax, h = forward_train(m, bt, False, True)
    L = compute_losses(v, lg, ax, bt, lo1, hid=h)
    assert L["hid"] is not None and L["loss"].item() == pytest.approx(L["pi"].item() + L["v"].item() + 0.5 * L["hid"].item(), rel=1e-5)
    L["loss"].backward()
    assert float(m.hid_head[2].weight.grad.abs().sum()) > 0
    with pytest.raises(SystemExit, match="hidden-card head"):
        compute_losses(v, lg, ax, bt, lo1, hid=None)
    with pytest.raises(SystemExit, match="hidden-card targets"):
        compute_losses(v, lg, ax, {k: x for k, x in bt.items() if not k.startswith("hid")}, lo1, hid=h)
    with pytest.raises(SystemExit, match="hidWeight"):
        LossOpts({"valueWeight": 1.0, "hidWeight": -1})


def test_surgery_builds_the_head_and_stays_bit_exact(pair):
    tmp, old, new = pair
    ck = old_checkpoint(old)
    torch.manual_seed(0)
    _, no_hid = S.surger_model(ck, old, new, aux=6, hid=0)
    old_m, new_m = S.surger_model(ck, old, new, aux=6)
    assert new_m.cfg["hid"] == 2 and new_m.hid_head is not None and "hid" not in no_hid.cfg and no_hid.hid_head is None
    # the aux head (created before the hidden-card head) initialises as without it
    sa, sb = no_hid.state_dict(), new_m.state_dict()
    assert all(torch.equal(sa[k], sb[k]) for k in sa)
    base, full = S.schema_dims(old), S.schema_dims(new)
    v1 = S.synthetic_v1(base, old.card_rows, old.n_roles, old.P, n=16, seed=7)
    lv = S.level2(old_m, new_m, [(v1, S.widen(v1, base, full, seed=8))])
    assert lv.equal and lv.passed, str(lv)
    torch.save(ck, tmp / "step_1234.pt")
    out = tmp / "init" / "v2.pt"
    assert S.main(["--from", str(tmp / "step_1234.pt"), "--old-schema", str(tmp / "old" / "schema.json"),
                   "--new-schema", str(tmp / "new" / "schema.json"), "--out", str(out)]) == 0
    sv = torch.load(out, weights_only=False)
    assert sv["model_cfg"]["hid"] == 2 and sv["surgery"]["hid"] == 2
    m = RiftNet(sv["model_cfg"], new.card_static)
    m.load_state_dict(sv["model"])
    S.guard(m, sv)


# ---------------------------------------------------------------- config and the trainer end to end

def test_record_hidden_config():
    from riftzero.config import DEFAULTS, deep_merge, resolve
    assert DEFAULTS["selfplay"]["recordHidden"] is False and DEFAULTS["train"]["hidWeight"] == 0.0 and DEFAULTS["model"]["hid"] == 0
    base = deep_merge(DEFAULTS, {"run": {"name": "t", "runsDir": "/tmp/unused-runs"}})
    assert "selfplay" not in resolve(base)
    assert resolve(deep_merge(base, {"selfplay": {"recordAux": True}}))["selfplay"] == {"recordAux": True}
    assert resolve(deep_merge(base, {"selfplay": {"recordAux": True, "recordHidden": True}}))["selfplay"] == \
        {"recordAux": True, "recordHidden": True}
    with pytest.raises(ValueError, match="recordHidden needs"):
        resolve(deep_merge(base, {"selfplay": {"recordHidden": True}}))


def _hid_run(base: Path, name: str, train: dict) -> Path:
    """A tiny CPU run (test_train_options.make_run) whose schema names the unseen-row columns and whose shards are
    version 2 with trailer-v2 hidden-card labels on the opponent unseen rows."""
    import test_train_options as T
    from riftzero import wire
    rd = T.make_run(base, name, train)
    raw = json.loads((rd / "schema.json").read_text())
    raw["entity"]["names"] = ["kind:unseen", "ownerMe", "unseen:count"] + raw["entity"]["names"][3:]
    (rd / "schema.json").write_text(json.dumps(raw))
    cfg = json.loads((rd / "config.json").read_text())
    cfg["model"]["hid"] = 2
    (rd / "config.json").write_text(json.dumps(cfg))
    for f in (rd / "shards").glob("*.rfs"):
        f.unlink()
    rng = np.random.default_rng(4)
    F, G, A, P, ROWS = T.F, T.G, T.A, T.P, T.ROWS
    for s in range(60):
        out = [struct.pack("<4I", SHARD_MAGIC, 2, T.SHASH, 0)]
        for i in range(30):
            ne, na = int(rng.integers(2, 7)), int(rng.integers(1, 5))
            ent = rng.normal(size=(ne, F)).astype(np.float32)
            unseen = rng.random(ne) < 0.6
            ent[:, 0] = unseen
            ent[:, 1] = (rng.random(ne) < 0.3) & unseen
            ent[:, 2] = np.where(unseen, rng.integers(1, 4, size=ne) / 3, 0)
            cidx = rng.permutation(np.arange(2, ROWS))[:ne].astype(np.int32)
            g = rng.normal(size=G).astype(np.float32)
            g[0] = rng.integers(0, 20) / 30
            o = wire.Obs(tag=0, player=0, n_e=ne, n_a=na, global_=g, entities=ent, card_idx=cidx,
                         actions=rng.normal(size=(na, A)).astype(np.float32), ptr_idx=rng.integers(-1, ne, size=(na, P)).astype(np.int32),
                         ptr_role=rng.integers(0, 3, size=(na, P)).astype(np.int32), ptr_val=rng.normal(size=(na, P)).astype(np.float32))
            frame = wire.pack_obs(o, T.SHASH)
            pi = rng.dirichlet(np.ones(na)).astype("<f4")
            ents = sorted((int(cidx[j]), int(rng.integers(0, 2)), int(rng.integers(0, 2))) for j in range(ne)
                          if unseen[j] and ent[j, 1] == 0 and rng.random() < 0.7)
            block = struct.pack("<HBB", len(ents), sum(e[1] for e in ents), sum(e[2] for e in ents))
            block += b"".join(struct.pack("<HBB", *e) for e in ents)
            body = struct.pack("<I", len(frame)) + frame + struct.pack("<ffI", float(rng.choice([-1, 1])), 0.0, na) + pi.tobytes()
            body += struct.pack("<HHIIHBBff", 2, N_AUX, FLAG_AUX | (FLAG_HIDDEN if i % 5 else 0), i, i, 0, 3, 0.0, 0.0)
            body += np.zeros(N_AUX, "<f4").tobytes() + block
            out.append(struct.pack("<I", len(body)) + body)
        (rd / "shards" / f"w000-1-{s:05d}.rfs").write_bytes(b"".join(out))
    return rd


def test_trainer_end_to_end_with_hid_weight(tmp_path, monkeypatch):
    import test_train_options as T
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    rd = _hid_run(tmp_path, "h", {"hidWeight": 0.5, "holdoutKeep": 4096})
    T.run_trainer(rd, 3)
    rows = [r for r in T.rows(rd) if "loss" in r]
    assert rows and all(r["loss_hid"] is not None and r["loss_hid"] > 0 for r in rows)
    held = [r for r in T.rows(rd) if "held_hid_bce" in r]
    assert held and held[-1]["held_hid_n"] >= 100 and held[-1]["held_hid_hand_true"] > 0
    c = T.ck(rd)
    assert c["model_cfg"]["hid"] == 2 and any(k.startswith("hid_head.") for k in c["model"])
    assert float(c["model"]["hid_head.2.weight"].abs().sum()) > 0   # the head learned
    # the same run at hidWeight 0: no hid metrics, the head stays at its initial (zero) output layer
    rd0 = _hid_run(tmp_path, "h0", {"hidWeight": 0.0})
    T.run_trainer(rd0, 3)
    assert not any("loss_hid" in r or "held_hid_bce" in r for r in T.rows(rd0))
    assert float(T.ck(rd0)["model"]["hid_head.2.weight"].abs().sum()) == 0


def test_a_young_held_out_set_does_not_end_the_trainer(tmp_path, monkeypatch):
    """Review R3 (2026-12-24): weight averaging on, hidWeight on, and a held-out set of 100-511 positions at a checkpoint
    (a new run's first held-out file): held_hid had a reading and the base score (512 positions) had none, and the
    trainer died on KeyError 'held_n'. The checkpoint must pass without held readings."""
    import test_train_options as T
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    rd = _hid_run(tmp_path, "young", {"hidWeight": 0.5, "emaDecay": 0.999, "holdoutKeep": 300})
    T.run_trainer(rd, 3)
    rows = [r for r in T.rows(rd) if "loss" in r]
    assert len(rows) == 3 and not any("held_hid_bce" in r or "held_n" in r for r in T.rows(rd))
    assert T.ck(rd)["state"]["step"] == 3

