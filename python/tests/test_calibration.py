"""Tests for the value calibration (python/riftzero/calibration.py, tools/calibrate-nn.py). numpy only, except the two
tests that import torch (skipped without it). Run: PYTHONPATH=python pytest python/tests/test_calibration.py -q"""
from __future__ import annotations

import importlib.util
import json
import struct
import sys
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from riftzero import calibration as cal  # noqa: E402
from riftzero import wire  # noqa: E402
from riftzero.dataset import SHARD_MAGIC  # noqa: E402


def overconfident(n_games=4000, per_game=12, seed=0, slopes=(0.5, 0.7, 0.85, 1.0)):
    """Synthetic games: the true win chance is sigmoid(b_stage * logit(p_raw)), i.e. the 'net' is over-confident by a
    known slope per stage. One result per game (all positions of a game share one latent strength)."""
    rng = np.random.default_rng(seed)
    v, z, turn, game = [], [], [], []
    for g in range(n_games):
        strength = rng.normal(0, 1.2)                      # latent, from seat 0's side, in true log-odds
        win0 = rng.random() < cal.sigmoid(strength)
        for k in range(per_game):
            t = int(rng.integers(0, 20))
            b = slopes[int(cal.stage_index(np.array([t]))[0])]
            seat = k % 2
            true_logit = (strength if seat == 0 else -strength) + rng.normal(0, 0.05)
            raw = cal.sigmoid(true_logit / b)              # the net reports a logit 1/b times too large
            v.append(2 * raw - 1); turn.append(t); game.append(g)
            z.append(1.0 if (win0 == (seat == 0)) else -1.0)
    return np.array(v), np.array(z), np.array(turn), np.array(game)


def test_stages_match_the_trainer():
    pytest.importorskip("torch")
    from riftzero import train
    assert tuple(train.STAGES) == tuple(cal.STAGES)


def test_stage_index_and_labels():
    assert cal.stage_index(np.array([0, 3, 4, 7, 8, 11, 12, 30, 500])).tolist() == [0, 0, 1, 1, 2, 2, 3, 3, 3]
    # win, loss, and a turn-cap game (z = 0.2 x point difference) as a draw
    assert cal.labels(np.array([1.0, -1.0, 0.0, 0.15, -0.2])).tolist() == [1.0, 0.0, 0.5, 0.5, 0.5]


def test_fit_platt_recovers_known_parameters():
    rng = np.random.default_rng(1)
    x = rng.normal(0, 2, 60000)
    y = (rng.random(x.size) < cal.sigmoid(0.3 + 0.6 * x)).astype(float)
    a, b = cal.fit_platt(x, y)
    assert abs(a - 0.3) < 0.04 and abs(b - 0.6) < 0.03
    y0 = (rng.random(x.size) < cal.sigmoid(0.6 * x)).astype(float)
    a0, b0 = cal.fit_platt(x, y0, symmetric=True)
    assert a0 == 0.0 and abs(b0 - 0.6) < 0.03
    # saturated values (tanh = +-1 exactly) stay finite
    assert np.isfinite(cal.value_logit(np.array([-1.0, 1.0]))).all()
    assert cal.fit_platt(np.zeros(0), np.zeros(0)) == (0.0, 1.0)


def test_split_is_by_game():
    game = np.repeat(np.arange(200), 7)
    test = cal.split_games(game, 0.5, seed=3)
    assert not set(game[test]) & set(game[~test])
    assert len(set(game[test])) == 100
    assert (cal.split_games(game, 0.5, seed=3) == test).all()        # deterministic


def test_segment_games_finds_boundaries_without_a_game_id():
    # game 1: legends (10 vs 20), seat 0 first, seat 0 wins; both seats record, turn rises
    # game 2: same legends, same first player, same winner — only the turn going back separates it
    # game 3: other legends, starting at a later turn than game 2 ended (no turn drop)
    # game 4: same as game 3 but the other seat wins and turns keep rising
    turn = np.array([0, 1, 2, 5, 9, 14,   1, 2, 3,   3, 6, 9,   9, 10])
    player = np.array([0, 1, 0, 1, 0, 1,  1, 0, 1,   0, 1, 0,   1, 0])
    first = (player == 0).astype(int)
    leg_a = np.array([10] * 9 + [30] * 5)
    leg_b = np.array([20] * 9 + [40] * 5)
    my, opp = np.where(player == 0, leg_a, leg_b), np.where(player == 0, leg_b, leg_a)
    z0 = np.array([1.0] * 9 + [1.0] * 3 + [-1.0] * 2)
    z = np.where(player == 0, z0, -z0)
    g = cal.segment_games(turn, player, first, my, opp, z)
    assert g.tolist() == [0] * 6 + [1] * 3 + [2] * 3 + [3] * 2
    both = cal.two_sided(g, player)
    assert both.all()
    # a game against a fixed opponent is recorded from one seat only
    assert not cal.two_sided(np.array([0, 0, 1, 1]), np.array([1, 1, 0, 1]))[:2].any()


def test_fit_source_calibrates_an_overconfident_net_per_stage():
    v, z, turn, game = overconfident()
    test = cal.split_games(game, 0.5, seed=1)
    f = cal.fit_source(v, z, turn, game, test, symmetric=True, n_boot=30)
    for s, want in zip(f["stages"], (0.5, 0.7, 0.85, 1.0)):
        assert abs(s["b"] - want) < 0.08, (s["tag"], s["b"])
        assert s["a"] == 0.0 and not s["pooled"]
        assert s["bCi"][0] < s["b"] < s["bCi"][1]
        t = s["test"]
        # better where the net was over-confident; no worse (beyond sampling noise) where it was already honest
        tol = -1e-4 if want < 0.9 else 2e-3
        assert t["calibrated"]["brier"] <= t["raw"]["brier"] + tol
        assert t["calibrated"]["logLoss"] <= t["raw"]["logLoss"] + tol
    early = f["stages"][0]["test"]
    assert early["raw"]["slope"] < 0.8 < early["calibrated"]["slope"] < 1.2     # slope of result on prediction: 1 = honest
    assert early["calibrated"]["ece"] < early["raw"]["ece"]
    assert f["all"]["positions"] == int(test.sum())
    # the test games took no part in the fit
    assert f["stages"][0]["fit"]["games"] + f["stages"][0]["test"]["games"] <= np.unique(game).size
    # per-stage beats one slope for all turns on data whose slope depends on the stage
    assert f["all"]["calibrated"]["logLoss"] < f["global"]["test"]["logLoss"]
    # a stage with almost no fit data takes the all-turns fit
    few = cal.fit_source(v, z, np.where(turn >= 12, 11, turn), game, test, n_boot=0)
    assert few["stages"][3]["pooled"] and few["stages"][3]["b"] == few["global"]["b"] and few["stages"][3]["bCi"] is None


def test_fit_source_removes_an_optimistic_bias_with_the_intercept():
    """A value head that is too high for the player to act (as the real one is): the default fit has an intercept."""
    v, z, turn, game = overconfident()
    v_opt = 2 * cal.sigmoid(cal.value_logit(v) + 0.3) - 1                    # +0.3 log-odds of optimism at every position
    test = cal.split_games(game, 0.5, seed=1)
    f = cal.fit_source(v_opt, z, turn, game, test, n_boot=20)
    sym = cal.fit_source(v_opt, z, turn, game, test, symmetric=True, n_boot=0)
    assert not f["symmetric"] and sym["symmetric"]
    for s, want in zip(f["stages"], (0.5, 0.7, 0.85, 1.0)):
        assert abs(s["a"] + 0.3 * want) < 0.08 and abs(s["b"] - want) < 0.08, (s["tag"], s["a"], s["b"])
        assert s["aCi"][0] < s["a"] < s["aCi"][1] < 0
        t = s["test"]
        assert abs(t["calibrated"]["meanPredicted"] - t["calibrated"]["meanActual"]) < 0.02 < t["raw"]["meanPredicted"] - t["raw"]["meanActual"]
    assert f["all"]["calibrated"]["logLoss"] < sym["all"]["calibrated"]["logLoss"]
    assert np.allclose(cal.apply_fit(f, v_opt[:5], turn[:5]),
                       [cal.sigmoid(f["stages"][i]["a"] + f["stages"][i]["b"] * cal.value_logit(x)) for x, i in zip(v_opt[:5], cal.stage_index(turn[:5]))])
    text = cal.check_text("other", f, v_opt[test], z[test], turn[test], game[test])
    assert "check on other" in text and "t0_4" in text and "reliability, all turns" in text
    fp = cal.first_player_rate(np.array([1, 0, 1, 0, 1, 1]), np.array([1, -1, 1, -1, -1, -1.0]), np.array([0, 0, 0, 0, 1, 1]), np.array([0, 1, 0, 1, 1, 1]))
    assert fp == {"winRate": 0.5, "games": 2}


def test_reliability_bins():
    p = np.array([0.05, 0.05, 0.95, 0.95, 1.0])
    y = np.array([0, 1, 1, 1, 1.0])
    rel = cal.reliability(p, y)
    assert [(r["lo"], r["n"]) for r in rel] == [(0.0, 2), (0.9, 3)]
    assert rel[0]["actual"] == 0.5 and abs(rel[1]["predicted"] - (0.95 * 2 + 1) / 3) < 1e-12
    assert abs(cal.ece(rel) - (2 * 0.45 + 3 * abs(1 - (2.9 / 3))) / 5) < 1e-12
    m = cal.metrics(np.array([0.5, 0.5]), np.array([1.0, 0.0]))
    assert m["brier"] == 0.25 and abs(m["logLoss"] - np.log(2)) < 1e-12 and m["slope"] is None


def test_matchup_predictor_knows_only_the_decks():
    rng = np.random.default_rng(5)
    rows = {k: [] for k in cal.ROW_KEYS}
    for g in range(3000):
        a, b = (7, 9) if g % 3 else (7, 7)                # deck 7 beats deck 9 70% of the time; a third are mirrors
        win0 = rng.random() < (0.7 if a != b else 0.5)
        for k in range(4):
            seat = k % 2
            rows["my_legend"].append(a if seat == 0 else b); rows["opp_legend"].append(b if seat == 0 else a)
            rows["z"].append(1.0 if win0 == (seat == 0) else -1.0); rows["player"].append(seat); rows["first"].append(seat)
            rows["turn"].append(k); rows["game"].append(g); rows["shard"].append(0); rows["q"].append(0.0)
            rows["v"].append(0.3 if (a != b and seat == 0) else (-0.3 if a != b else 0.0))    # the "net" knows the matchup, nothing else
    rows = {k: np.array(v) for k, v in rows.items()}
    y = cal.labels(rows["z"])
    table = cal.cell_rate(cal.matchup_cell(rows["my_legend"], rows["opp_legend"]), y, rows["game"], rows["player"])
    cell = lambda a, b: table[int(cal.matchup_cell(np.array([a]), np.array([b]))[0])]
    assert abs(cell(7, 9)["p"] - 0.7) < 0.03 and abs(cell(7, 9)["p"] + cell(9, 7)["p"] - 1) < 1e-9
    assert cell(7, 7)["p"] == 0.5 and cell(7, 9)["n"] == 2000            # counted per game seat, not per position
    test = cal.split_games(rows["game"], 0.5, 1)
    fit = cal.fit_source(rows["v"], rows["z"], rows["turn"], rows["game"], test, n_boot=0)
    p_cal = cal.apply_fit(fit, rows["v"], rows["turn"])
    rep = cal.matchup_report(rows, p_cal, test)
    early = next(r for r in rep if r["tag"] == "t0_4")
    # a net that only knows the matchup: the decks alone reach all of its skill, and explain all of its value's variance
    assert 0.9 < early["skillShare"] < 1.1 and early["valueVarianceShare"] > 0.99 and early["corrValueMatchup"] > 0.99
    assert early["brierMatchup"] < early["brierBase"]


# ---------------------------------------------------------------- shards -> rows
@dataclass
class FakeSchema:
    schema_hash: int = 4242
    G: int = 6
    F: int = 5
    A: int = 4
    P: int = 2
    n_roles: int = 3
    max_entities: int = 16
    card_rows: int = 40
    static_dim: int = 3
    names: dict = field(default_factory=lambda: {
        "global": ["myTurn", "iAmFirst", "turn", "x", "y", "w"], "entity": ["zone:hand", "zone:legendZone", "ownerMe", "p", "q"],
        "action": ["a0", "a1", "a2", "a3"]})

    def index(self, kind: str, name: str) -> int:
        return self.names[kind].index(name)

    @property
    def card_static(self):
        return np.zeros((self.card_rows, self.static_dim), np.float32)


def fake_frame(s: FakeSchema, turn: int, player: int, first: int, my_leg: int, opp_leg: int, rng) -> bytes:
    n_e, n_a = 4, 2
    ent = np.zeros((n_e, s.F), np.float32)
    ent[0, 1] = 1; ent[0, 2] = 1        # my legend
    ent[1, 1] = 1                       # the opponent's legend
    ent[2, 0] = 1; ent[2, 2] = 1        # a card in my hand
    ent[:, 3] = rng.normal(size=n_e)
    g = np.zeros(s.G, np.float32); g[1] = first; g[2] = min(turn, 30) / 30
    o = wire.Obs(tag=0, player=player, n_e=n_e, n_a=n_a, global_=g, entities=ent, card_idx=np.array([my_leg, opp_leg, 5, 6], np.int32),
                 actions=rng.normal(size=(n_a, s.A)).astype(np.float32), ptr_idx=np.array([[0, -1]] * n_a, np.int32),
                 ptr_role=np.ones((n_a, s.P), np.int32), ptr_val=np.zeros((n_a, s.P), np.float32))
    return wire.pack_obs(o, s.schema_hash)


def write_shard(path: Path, s: FakeSchema, games: list[dict], rng) -> int:
    """games: [{legs: (a, b), first: seat, winner: seat | None, turns: [(turn, seat), ...]}] -> a .rfs file as the workers write it."""
    out = [struct.pack("<4I", SHARD_MAGIC, 1, s.schema_hash, 3)]
    n = 0
    for gm in games:
        for turn, seat in gm["turns"]:
            frame = fake_frame(s, turn, seat, int(gm["first"] == seat), gm["legs"][seat], gm["legs"][1 - seat], rng)
            # a turn-cap game: timeoutShaping x point difference, opposite for the two seats
            z = (0.1 if seat == 0 else -0.1) if gm["winner"] is None else (1.0 if gm["winner"] == seat else -1.0)
            pi = np.array([0.25, 0.75], "<f4")
            body = struct.pack("<I", len(frame)) + frame + struct.pack("<ffI", z, 0.5 * z, 2) + pi.tobytes()
            out.append(struct.pack("<I", len(body)) + body)
            n += 1
    path.write_bytes(b"".join(out))
    return n


GAMES = [
    {"legs": (11, 12), "first": 0, "winner": 0, "turns": [(0, 0), (1, 0), (2, 1), (5, 0), (8, 1), (13, 0)]},
    {"legs": (11, 12), "first": 0, "winner": 0, "turns": [(1, 1), (4, 0), (9, 1)]},
    {"legs": (12, 12), "first": 1, "winner": None, "turns": [(2, 0), (30, 1), (45, 0)]},      # turn-cap draw; turn is clipped at 30
    {"legs": (11, 13), "first": 1, "winner": 1, "turns": [(3, 1), (6, 1), (12, 1)]},            # one seat only: a fixed opponent
]


def test_extract_rows_reads_shards_and_cuts_games(tmp_path):
    s, rng = FakeSchema(), np.random.default_rng(0)
    n1 = write_shard(tmp_path / "w003-1-00000.rfs", s, GAMES[:2], rng)
    n2 = write_shard(tmp_path / "w003-2-00001.rfs", s, GAMES[2:], rng)
    (tmp_path / "w009-3-00000.rfs").write_bytes(struct.pack("<4I", SHARD_MAGIC, 1, 999, 0))      # another schema: skipped
    logs = []
    rows = cal.extract_rows(sorted(tmp_path.glob("*.rfs")) + [tmp_path / "pruned.rfs"], s, model=None, log=logs.append)
    assert rows["z"].size == n1 + n2 and set(rows) == set(cal.ROW_KEYS)
    assert rows["game"].tolist() == [0] * 6 + [1] * 3 + [2] * 3 + [3] * 3
    assert rows["turn"].tolist()[:6] == [0, 1, 2, 5, 8, 13] and rows["turn"].tolist()[9:12] == [2, 30, 30]
    assert rows["my_legend"].tolist()[:3] == [11, 11, 12] and rows["opp_legend"].tolist()[:3] == [12, 12, 11]
    assert rows["first"].tolist()[:3] == [1, 1, 0] and rows["shard"].tolist() == [0] * 9 + [1] * 6
    assert np.isnan(rows["v"]).all() and np.allclose(rows["q"], 0.5 * rows["z"])
    assert cal.labels(rows["z"]).tolist()[9:12] == [0.5] * 3
    assert cal.two_sided(rows["game"], rows["player"]).tolist() == [True] * 12 + [False] * 3
    assert sum("skipping" in m for m in logs) == 2       # the other-schema file and the vanished one
    joined = cal.concat_rows([rows, rows])
    assert joined["game"].max() == 7 and joined["shard"].max() == 3 and joined["z"].size == 2 * rows["z"].size


def test_extract_rows_scores_positions_with_the_model(tmp_path):
    torch = pytest.importorskip("torch")
    from riftzero.model import RiftNet, model_config
    s, rng = FakeSchema(), np.random.default_rng(0)
    write_shard(tmp_path / "w003-1-00000.rfs", s, GAMES, rng)
    torch.manual_seed(0)
    model = RiftNet(model_config(s, "tiny"), s.card_static)
    rows = cal.extract_rows(sorted(tmp_path.glob("*.rfs")), s, model, threads=1, batch=4, log=lambda _m: None)
    assert np.isfinite(rows["v"]).all() and (np.abs(rows["v"]) <= 1).all() and rows["v"].std() > 0
    # batching does not change a position's value
    again = cal.extract_rows(sorted(tmp_path.glob("*.rfs")), s, model, threads=1, batch=64, log=lambda _m: None)
    assert np.allclose(rows["v"], again["v"], atol=1e-5)


# ---------------------------------------------------------------- the JSON document
def small_doc() -> dict:
    v, z, turn, game = overconfident(n_games=400)
    test = cal.split_games(game, 0.5, 1)
    f = cal.fit_source(v, z, turn, game, test, symmetric=True, n_boot=5)
    return cal.build_calibration(schema_hash=2349895024, checkpoint={"run": "t", "step": 123, "file": "step_123.pt", "sha256": "ab", "modelSize": "tiny"},
                                 date="2026-11-30", sources={"value": {"sims": 0, "description": "d", "fit": f}}, matchup=None, data={}, notes=["n"])


def test_calibration_document_records_what_it_was_fitted_on():
    doc = small_doc()
    assert doc["format"] == cal.FORMAT and doc["version"] == cal.FORMAT_VERSION
    assert doc["schemaHash"] == 2349895024 and doc["checkpoint"]["step"] == 123 and doc["date"] == "2026-11-30"
    st = doc["sources"]["value"]["stages"]
    assert [(s["lo"], s["hi"]) for s in st] == [(0, 4), (4, 8), (8, 12), (12, None)]
    json.loads(json.dumps(doc))                                    # plain JSON (no numpy types, no NaN)
    assert "NaN" not in json.dumps(doc)
    t = doc["sources"]["value"]["test"]
    assert set(t["byStage"]) == {"t0_4", "t4_8", "t8_12", "t12p"} and t["all"]["reliabilityRaw"]
    # apply_doc is the reference the TypeScript loader is tested against (selfCheck rows)
    assert abs(cal.apply_doc(doc, 0.0, 5) - 0.5) < 1e-12
    assert cal.apply_doc(doc, 0.5, 0) < 0.75 < cal.apply_doc(doc, 0.5, 20) + 0.05     # early game pulled towards 50% the most
    assert abs(cal.apply_doc(doc, 0.4, 9) + cal.apply_doc(doc, -0.4, 9) - 1) < 1e-9   # symmetric: the seats sum to 100%
    assert all(abs(r["winProb"] - cal.apply_doc(doc, r["value"], r["turn"], r["source"])) < 1e-9 for r in doc["selfCheck"])
    assert 0 < cal.apply_doc(doc, -1.0, 0) < cal.apply_doc(doc, 1.0, 0) < 1


def load_cli():
    spec = importlib.util.spec_from_file_location("calibrate_nn", ROOT / "tools" / "calibrate-nn.py")
    cli = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(cli)
    return cli


def test_cli_fit_writes_report_and_json(tmp_path):
    cli = load_cli()
    v, z, turn, game = overconfident(n_games=300)
    n = v.size
    rng = np.random.default_rng(2)
    rows = {"v": v, "z": z, "q": np.clip(v + rng.normal(0, 0.1, n), -1, 1), "turn": turn, "player": np.arange(n) % 2, "first": np.arange(n) % 2,
            "my_legend": np.where(np.arange(n) % 2 == 0, 2, 3), "opp_legend": np.where(np.arange(n) % 2 == 0, 3, 2), "game": game, "shard": game // 8}
    meta = {"run": "t", "step": 77, "schemaHash": 2349895024, "modelSize": "tiny", "checkpointFile": "step_77.pt", "checkpointSha256": "cd",
            "checkpointTime": 0.0, "shards": "x", "unseen": True, "files": 3, "firstFile": "a", "lastFile": "b", "fileNames": ["a", "b"], "searchSims": 96}
    np.savez_compressed(tmp_path / "rows.npz", meta=json.dumps(meta), **rows)
    run = tmp_path / "run"; run.mkdir()
    (run / "card_index.json").write_text(json.dumps({"firstCardIdx": 2, "ids": ["card-a", "card-b"]}))
    out, rep = tmp_path / "cal.json", tmp_path / "report.txt"
    cli.main(["fit", "--rows", str(tmp_path / "rows.npz"), "--search-rows", str(tmp_path / "rows.npz"), "--check-rows", str(tmp_path / "rows.npz"),
              "--run", str(run), "--out", str(out), "--report", str(rep), "--boot", "3", "--date", "2026-11-30"])
    doc = json.loads(out.read_text())
    assert doc["checkpoint"] == {"run": "t", "step": 77, "file": "step_77.pt", "sha256": "cd", "modelSize": "tiny"}
    assert doc["schemaHash"] == 2349895024 and doc["date"] == "2026-11-30" and set(doc["sources"]) == {"value", "search"}
    assert doc["sources"]["search"]["sims"] == 96 and doc["matchup"]["pairs"]["card-a|card-b"]["games"] == 300
    assert doc["data"]["games"] == 300 and not doc["data"]["includesFixedOpponentGames"]
    text = rep.read_text()
    assert "reliability, t0_4" in text and "before (raw)" in text and "after (calibrated)" in text and "the deck matchup alone" in text
    assert "check on rows.npz" in text and doc["data"]["checks"][0]["positions"] == n and doc["matchup"]["firstPlayer"]["games"] == 300
    # --intercept auto: this synthetic net has no bias for the player to act, so the slope alone is kept
    assert doc["sources"]["value"]["symmetric"] and doc["sources"]["value"]["stages"][0]["a"] == 0 and doc["sources"]["value"]["stages"][0]["bCi"] is not None
    assert not doc["sources"]["value"]["identity"] and doc["sources"]["value"]["stages"][0]["b"] < 0.7
    cli.main(["fit", "--rows", str(tmp_path / "rows.npz"), "--run", str(run), "--out", str(out), "--boot", "3", "--intercept", "yes"])
    forced = json.loads(out.read_text())["sources"]["value"]
    assert not forced["symmetric"] and forced["stages"][0]["aCi"] is not None and forced["stages"][0]["a"] != 0


def test_a_fit_that_does_not_beat_the_raw_value_is_not_applied(tmp_path):
    """A value that is already honest (here: the true win chance itself) stays as it is: a = 0, b = 1 in the file."""
    cli = load_cli()
    v, z, turn, game = overconfident(n_games=600, slopes=(1.0, 1.0, 1.0, 1.0))
    n = v.size
    rows = {"v": v, "z": z, "q": v, "turn": turn, "player": np.arange(n) % 2, "first": np.arange(n) % 2,
            "my_legend": np.where(np.arange(n) % 2 == 0, 2, 3), "opp_legend": np.where(np.arange(n) % 2 == 0, 3, 2), "game": game, "shard": game // 8}
    meta = {"run": "t", "step": 1, "schemaHash": 7, "modelSize": "tiny", "checkpointFile": "s.pt", "checkpointSha256": "x", "checkpointTime": 0.0,
            "shards": "x", "unseen": True, "files": 1, "firstFile": "a", "lastFile": "a", "fileNames": ["a"], "searchSims": 96}
    np.savez_compressed(tmp_path / "rows.npz", meta=json.dumps(meta), **rows)
    run = tmp_path / "run"; run.mkdir()
    (run / "card_index.json").write_text(json.dumps({"firstCardIdx": 2, "ids": ["a", "b"]}))
    out, rep = tmp_path / "cal.json", tmp_path / "rep.txt"
    cli.main(["fit", "--rows", str(tmp_path / "rows.npz"), "--run", str(run), "--out", str(out), "--report", str(rep), "--boot", "2"])
    src = json.loads(out.read_text())["sources"]["value"]
    assert src["identity"] and all(s["a"] == 0 and s["b"] == 1 and 0.6 < s["fitted"]["b"] < 1.4 for s in src["stages"])
    assert src["test"]["all"]["calibrated"] == src["test"]["all"]["raw"] and "NOT APPLIED" in rep.read_text()
    doc = json.loads(out.read_text())
    assert abs(cal.apply_doc(doc, 0.5, 3) - 0.75) < 1e-9 and all(abs(r["winProb"] - (r["value"] + 1) / 2) < 1e-9 for r in doc["selfCheck"] if abs(r["value"]) < 0.99)
    cli.main(["fit", "--rows", str(tmp_path / "rows.npz"), "--run", str(run), "--out", str(out), "--boot", "0", "--identity", "no"])
    assert not json.loads(out.read_text())["sources"]["value"]["identity"]


def test_cli_extract_then_import_search_values(tmp_path):
    """extract (a tiny net over fake shards, only the unseen ones) and import-jsonl (search values recorded elsewhere)
    produce row files `fit` accepts together."""
    torch = pytest.importorskip("torch")
    from riftzero.model import RiftNet, model_config
    cli = load_cli()
    s, rng = FakeSchema(), np.random.default_rng(0)
    run = tmp_path / "run"; (run / "shards").mkdir(parents=True)
    (run / "schema.json").write_text(json.dumps({
        "schemaHash": s.schema_hash, "global": {"dim": s.G, "names": s.names["global"]}, "entity": {"dim": s.F, "names": s.names["entity"]},
        "action": {"dim": s.A, "names": s.names["action"]}, "maxPtrs": s.P, "ptrRoles": ["none", "a", "b"], "maxEntities": s.max_entities,
        "cards": {"nRows": s.card_rows, "staticDim": s.static_dim}}))
    s.card_static.astype("<f4").tofile(run / "card_static.f32")
    (run / "config.json").write_text(json.dumps({"run": {"name": "t"}, "env": {}, "search": {"fullSims": 96}, "decks": {}}))
    (run / "card_index.json").write_text(json.dumps({"firstCardIdx": 2, "ids": [f"c{i}" for i in range(30)]}))
    write_shard(run / "shards" / "w003-100-00000.rfs", s, GAMES[:2], rng)      # the trainer had loaded this one
    write_shard(run / "shards" / "w003-200-00001.rfs", s, GAMES[:3], rng)
    write_shard(run / "shards" / "w004-300-00000.rfs", s, GAMES[1:], rng)
    torch.manual_seed(0)
    model = RiftNet(model_config(s, "tiny"), s.card_static)
    ck = {"model": model.state_dict(), "model_cfg": model.cfg, "schema_hash": s.schema_hash, "step": 5, "time": 1.0,
          "state": {"seen_shards": ["w003-100-00000.rfs"]}}
    torch.save(ck, tmp_path / "step_5.pt")
    base = ["--run", str(run), "--ckpt", str(tmp_path / "step_5.pt")]
    cli.main(["extract", *base, "--shards", str(run / "shards"), "--unseen", "--threads", "1", "--max-files", "1", "--out", str(tmp_path / "a.npz")])
    cli.main(["extract", *base, "--shards", str(run / "shards"), "--unseen", "--threads", "1", "--skip-rows", str(tmp_path / "a.npz"), "--out", str(tmp_path / "b.npz")])
    rows, metas = cli.load_rows([str(tmp_path / "a.npz"), str(tmp_path / "b.npz")])
    assert [m["fileNames"] for m in metas] == [["w003-200-00001.rfs"], ["w004-300-00000.rfs"]] and all(m["unseen"] and m["step"] == 5 for m in metas)
    assert rows["z"].size == 12 + 9 and int(rows["game"].max()) == 5 and np.isfinite(rows["v"]).all()
    # search values recorded at the coach's budget
    lines = [{"game": f"g{g}", "turn": t, "player": k % 2, "first": k % 2, "myLegend": "c9" if k % 2 == 0 else "c10", "oppLegend": "c10" if k % 2 == 0 else "c9",
              "v": 0.1, "q": 0.3 if k % 2 == 0 else -0.3, "z": 1 if k % 2 == 0 else -1} for g in range(6) for k, t in enumerate((1, 5, 9, 14))]
    (tmp_path / "s.jsonl").write_text("\n".join(json.dumps(x) for x in lines) + "\n")
    cli.main(["import-jsonl", *base, "--jsonl", str(tmp_path / "s.jsonl"), "--sims", "800", "--description", "coach search, 800 sims", "--out", str(tmp_path / "s.npz")])
    srows, smetas = cli.load_rows([str(tmp_path / "s.npz")])
    assert srows["z"].size == 24 and int(srows["game"].max()) == 5 and set(srows["my_legend"].tolist()) == {11, 12}
    assert smetas[0]["searchSims"] == 800 and smetas[0]["checkpointSha256"] == metas[0]["checkpointSha256"]
    out = tmp_path / "cal.json"
    cli.main(["fit", "--rows", str(tmp_path / "s.npz"), "--search-rows", str(tmp_path / "s.npz"), "--run", str(run), "--out", str(out), "--boot", "0"])
    doc = json.loads(out.read_text())
    assert doc["sources"]["search"]["sims"] == 800 and doc["sources"]["search"]["description"] == "coach search, 800 sims"
    assert doc["schemaHash"] == s.schema_hash and doc["checkpoint"]["step"] == 5
    # rows of another checkpoint are refused
    torch.save({**ck, "step": 6}, tmp_path / "step_6.pt")
    cli.main(["import-jsonl", "--run", str(run), "--ckpt", str(tmp_path / "step_6.pt"), "--jsonl", str(tmp_path / "s.jsonl"), "--sims", "800", "--out", str(tmp_path / "s6.npz")])
    with pytest.raises(SystemExit):
        cli.main(["fit", "--rows", str(tmp_path / "s.npz"), "--search-rows", str(tmp_path / "s6.npz"), "--run", str(run)])
