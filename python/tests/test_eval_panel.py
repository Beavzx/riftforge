"""The 20-deck eval panel, Python side (2026-12-21; TS side: tests/ai/selfplay/eval-panel.test.ts).

- config: `panel` is an eval opponent that needs eval.panel.net; eval.panel reaches resolved.json only when set (so
  every existing run's resolved.json is unchanged); the frozen net cannot be named as a training opponent;
  inference.loadBest: false is refused while anything plays `best`;
- launcher: eval.panel.net is copied once to ckpt/panel.pt and never rewritten; an eval waits for slot 4;
- servers: slot 4 serves panel.pt with its own weights, has no fallback, and exists only with the file (torch and mock
  backends); inference.loadBest: false leaves best.pt unloaded and answers slot 1 with an error; the stats file
  carries the backend's GPU memory reading when it has one.
CPU only."""
from __future__ import annotations

import asyncio
import json
import shutil
import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from riftzero import launch  # noqa: E402
from riftzero.checkpoints import SLOT_FILES, SLOT_PANEL, SlotNotLoaded  # noqa: E402
from riftzero.config import (DEFAULTS, OPPONENT_KINDS, PANEL_OPPONENT, check_eval_opponents, is_eval_opponent,  # noqa: E402
                             load_config, opponent_weights, panel_opponents, resolve)

E3 = ROOT / "config" / "train-epyc-3.yaml"
PANEL = {"net": "~/ckpt-archive/epyc-3/step_199500.pt", "opponents": ["panel", "searchai:strong"]}
LINEUP = {"eval": {"opponents": ["panel", "epyc2", "searchai:strong"], "gamesByOpponent": {"panel": 120, "epyc2": 40, "searchai:strong": 40},
                   "panel": PANEL}}
# epyc-3's evals as they were until the panel (its YAML has the panel line-up since the restart config of 2026-12-21)
PLAIN = {"eval": {"opponents": ["epyc2", "searchai", "searchai:strong", "bot"], "panel": None, "concurrentGames": 8,
                  "gamesByOpponent": {"epyc2": 80, "searchai": 40, "searchai:strong": 20, "bot": 20}}}


# ---------------------------------------------------------------------------------------------------------------------
# config
# ---------------------------------------------------------------------------------------------------------------------

def test_panel_is_an_eval_opponent_that_needs_its_net():
    assert PANEL_OPPONENT == "panel" and is_eval_opponent("panel") and DEFAULTS["eval"]["panel"] is None
    with pytest.raises(ValueError, match="eval.panel.net is not set"):
        check_eval_opponents({"opponents": ["panel", "bot"]})
    with pytest.raises(ValueError, match="eval.panel.net is not set"):
        check_eval_opponents({"opponents": ["panel"], "panel": {"decks": {"pool": []}}})
    check_eval_opponents({"opponents": ["panel", "bot"], "panel": {"net": "x.pt"}})
    # a panel without the frozen net: other opponents may play the rotating deals on their own
    check_eval_opponents({"opponents": ["searchai:strong"], "panel": {"opponents": ["searchai:strong"]}})
    for bad, msg in (({"net": "x.pt", "opponents": ["bot"]}, "bot not in eval.opponents"), ({"net": "x.pt", "nets": 1}, "unknown key"),
                     ({"net": "x.pt", "opponents": "panel"}, "must be a list"), ("x.pt", "must be a mapping")):
        with pytest.raises(ValueError, match=msg):
            check_eval_opponents({"opponents": ["panel"], "panel": bad})
    # the TS tool knows the same name
    src = (ROOT / "tools" / "train-eval.ts").read_text()
    assert "export const PANEL_OPPONENT = 'panel';" in src


def test_panel_opponents():
    ev = {"opponents": ["panel", "epyc2", "searchai:strong"], "panel": {"net": "x", "opponents": ["searchai:strong"]}}
    assert panel_opponents(ev) == ["panel", "searchai:strong"]           # `panel` always plays the panel
    assert panel_opponents({**ev, "panel": {"net": "x"}}) == ["panel"]
    assert panel_opponents({**ev, "panel": {"net": "x", "opponents": []}}) == ["panel"]
    assert panel_opponents({"opponents": ["epyc2"]}) == [] and panel_opponents({"opponents": ["epyc2"], "panel": None}) == []


def test_resolve_writes_the_panel_only_when_set():
    plain = resolve(load_config(E3, PLAIN))
    assert "panel" not in plain["eval"]
    r = resolve(load_config(E3, {"eval": {**PLAIN["eval"], **LINEUP["eval"]}}))
    pn = r["eval"]["panel"]
    assert pn["opponents"] == ["panel", "searchai:strong"]
    assert pn["decks"]["pool"] == plain["decks"]["pool"] and len(pn["decks"]["pool"]) == 20     # default: the training pool
    assert pn["decks"]["mode"] == "pool" and "weights" not in pn["decks"]
    # the fixed line keeps eval.decks; everything outside eval is untouched
    assert r["eval"]["decks"] == plain["eval"]["decks"] and r["eval"]["dealSeed"] == 1
    assert {k: v for k, v in r.items() if k != "eval"} == {k: v for k, v in plain.items() if k != "eval"}
    assert {k: v for k, v in r["eval"].items() if k not in ("panel", "opponents", "gamesByOpponent")} == \
        {k: v for k, v in plain["eval"].items() if k not in ("opponents", "gamesByOpponent")}
    # its own decks, and practice weights never reach it
    own = resolve(load_config(E3, {"decks": {"weights": {"pool-ezreal": 6}},
                                   "eval": {**LINEUP["eval"], "panel": {**PANEL, "decks": {"pool": ["decks/home-azir.json", "decks/pool-sett.json"]}}}}))
    assert [Path(p).stem for p in own["eval"]["panel"]["decks"]["pool"]] == ["home-azir", "pool-sett"]
    assert "weights" not in own["eval"]["panel"]["decks"] and own["decks"]["weights"] == {"pool-ezreal": 6.0}


def test_the_frozen_net_cannot_be_named_as_a_training_opponent():
    assert OPPONENT_KINDS == ("self", "best", "bot", "searchai")
    for name in ("panel", "anchor", "epyc2"):
        with pytest.raises(ValueError, match="unknown opponent"):
            opponent_weights({"self": 0.9, name: 0.1})
        with pytest.raises(ValueError, match="unknown opponent"):
            resolve(load_config(E3, {**LINEUP, "selfplay": {"opponents": {"weights": {"self": 0.9, name: 0.1}}}}))
    # the TS mix has the same four kinds and no other
    src = (ROOT / "src" / "ai" / "selfplay" / "config.ts").read_text()
    assert "export const OPPONENT_KINDS: readonly OpponentKind[] = ['self', 'best', 'bot', 'searchai'];" in src


def test_load_best_false_is_refused_while_best_plays():
    assert DEFAULTS["inference"]["loadBest"] is True
    off = {"inference": {"loadBest": False}}
    resolve(load_config(E3, off))                                        # epyc-3 today: no `best` anywhere
    with pytest.raises(ValueError, match="gives `best` training games"):
        resolve(load_config(E3, {**off, "selfplay": {"opponents": {"weights": {"self": 0.9, "best": 0.1}}}}))
    with pytest.raises(ValueError, match="eval.opponents has `best`"):
        resolve(load_config(E3, {**off, "eval": {"opponents": ["best", "epyc2"], "panel": None}}))
    with pytest.raises(ValueError, match="true or false"):
        resolve(load_config(E3, {"inference": {"loadBest": "no"}}))
    # on (the default) nothing is checked or changed
    assert resolve(load_config(E3, {"inference": {"loadBest": True}})) == resolve(load_config(E3))


# ---------------------------------------------------------------------------------------------------------------------
# launcher
# ---------------------------------------------------------------------------------------------------------------------

def _launcher(tmp_path, over: dict | None = None):
    cfg = load_config(E3, {"run": {"runsDir": str(tmp_path / "runs")}, **(over or {})})
    return launch.Launcher(cfg, SimpleNamespace(config=str(E3), duration=None))


def _server_stats(rd: Path, port: int, slots: dict):
    (rd / "servers").mkdir(parents=True, exist_ok=True)
    (rd / "servers" / f"s{port}.json").write_text(json.dumps({"slotSteps": {str(k): v for k, v in slots.items()}}))


def test_install_the_panel_net_once(tmp_path):
    rd, src = tmp_path / "run", tmp_path / "step_199500.pt"
    src.write_bytes(b"frozen-199500")
    msg = launch.install_frozen(rd, str(src), "panel")
    assert "copied" in msg and "slot 4" in msg and (rd / "ckpt" / "panel.pt").read_bytes() == b"frozen-199500"
    meta = json.loads((rd / "ckpt" / "panel.json").read_text())
    assert meta["source"] == str(src) and len(meta["sha256"]) == 64
    mtime = (rd / "ckpt" / "panel.pt").stat().st_mtime_ns
    assert "keeping" in launch.install_frozen(rd, str(src), "panel")       # a restart: not rewritten, the servers keep their copy
    assert (rd / "ckpt" / "panel.pt").stat().st_mtime_ns == mtime
    src.write_bytes(b"another net")
    with pytest.raises(SystemExit, match="differs from the installed"):
        launch.install_frozen(rd, str(src), "panel")
    assert (rd / "ckpt" / "panel.pt").read_bytes() == b"frozen-199500"
    with pytest.raises(SystemExit, match="eval.panel.net .* not found"):
        launch.install_frozen(tmp_path / "run2", str(tmp_path / "missing.pt"), "panel")
    # the anchor is untouched by all of this, and still installs under its own name
    assert not (rd / "ckpt" / "anchor.pt").exists()
    assert "slot 3" in launch.install_anchor(rd, str(src)) and (rd / "ckpt" / "anchor.json").exists()


def test_check_frozen_schema_notes_the_step(tmp_path):
    torch = pytest.importorskip("torch")
    rd = tmp_path / "run"
    (rd / "ckpt").mkdir(parents=True)
    (rd / "schema.json").write_text(json.dumps({"schemaHash": 77}))
    src = tmp_path / "net.pt"
    torch.save({"schema_hash": 77, "step": 199500, "model": {}}, src)
    launch.install_frozen(rd, str(src), "panel")
    assert launch.check_frozen_schema(rd, "panel") == "panel: step 199500"
    assert json.loads((rd / "ckpt" / "panel.json").read_text())["step"] == 199500
    torch.save({"schema_hash": 78, "step": 1, "model": {}}, rd / "ckpt" / "panel.pt")
    with pytest.raises(SystemExit, match="eval.panel.net must be a checkpoint of this schema"):
        launch.check_frozen_schema(rd, "panel")


def test_a_surgered_panel_net_is_noted_by_the_step_it_was_trained_to(tmp_path):
    # epyc-4: the panel net is epyc-3's step 199,500 carried to schema v3. The file says step 0; the note (and so the
    # dashboard's "frozen step-199,500 net") says where its weights come from. The anchor's note stays the file's step.
    torch = pytest.importorskip("torch")
    rd = tmp_path / "run"
    (rd / "ckpt").mkdir(parents=True)
    (rd / "schema.json").write_text(json.dumps({"schemaHash": 77}))
    src = tmp_path / "net.pt"
    torch.save({"schema_hash": 77, "step": 0, "model": {}, "surgery": {"from": "step_199500.pt", "from_step": 199500}}, src)
    launch.install_frozen(rd, str(src), "panel")
    assert launch.check_frozen_schema(rd, "panel") == "panel: step 0, surgered from step_199500.pt (step 199500)"
    assert json.loads((rd / "ckpt" / "panel.json").read_text())["step"] == 199500
    launch.install_frozen(rd, str(src), "anchor")
    assert launch.check_frozen_schema(rd, "anchor") == "anchor: step 0, surgered from step_199500.pt (step 199500)"
    assert json.loads((rd / "ckpt" / "anchor.json").read_text())["step"] == 0


def test_eval_waits_for_the_panel_slot(tmp_path):
    L = _launcher(tmp_path, LINEUP)
    assert L.panel_eval and L.anchor_eval
    ports = L.r["servers"]["ports"]
    for p in ports:
        _server_stats(L.rd, p, {0: 1500, 1: 1500, 2: 1500, 3: 0})
    assert not L.servers_serving_eval(1500)                              # the anchor is there, the panel net is not
    for p in ports:
        _server_stats(L.rd, p, {0: 1500, 2: 1500, 3: 0, 4: 199500})
    assert L.servers_serving_eval(1500)
    _server_stats(L.rd, ports[0], {0: 1500, 2: 1500, 3: 0})
    assert not L.servers_serving_eval(1500)
    # the line-up before the panel: slot 4 is not waited for
    L0 = _launcher(tmp_path / "plain", PLAIN)
    assert not L0.panel_eval
    for p in L0.r["servers"]["ports"]:
        _server_stats(L0.rd, p, {0: 9, 2: 9, 3: 0})
    assert L0.servers_serving_eval(9)


# ---------------------------------------------------------------------------------------------------------------------
# servers
# ---------------------------------------------------------------------------------------------------------------------

def test_slot_numbers():
    assert SLOT_PANEL == 4 and dict(SLOT_FILES) == {0: "latest.pt", 1: "best.pt", 2: "eval.pt", 3: "anchor.pt", 4: "panel.pt"}
    assert launch.PANEL_SLOT == 4 and launch.ANCHOR_SLOT == 3
    src = (ROOT / "src" / "ai" / "selfplay" / "client.ts").read_text()
    assert "SLOT_LATEST = 0, SLOT_BEST = 1, SLOT_EVAL = 2, SLOT_ANCHOR = 3, SLOT_PANEL = 4;" in src


def test_mock_backend_panel_slot(tmp_path):
    import test_epyc3_surgery as E
    from riftzero.mock_backend import MockBackend
    sch = E.write_run(tmp_path / "run", {"G": 6, "F": 5, "A": 4, "S": 3})
    (tmp_path / "run" / "ckpt").mkdir()
    (tmp_path / "run" / "ckpt" / "anchor.pt").write_bytes(b"x")
    mb = MockBackend(slot_value=True, run_dir=tmp_path / "run")
    assert mb.n_slots == 4
    with pytest.raises(SlotNotLoaded, match="eval.panel.net"):
        mb.infer([E.obs(sch, 4)])
    (tmp_path / "run" / "ckpt" / "panel.pt").write_bytes(b"y")
    mb.maybe_reload()
    assert mb.n_slots == 5 and round(mb.infer([E.obs(sch, 4)])[0][0], 6) == 0.4 and round(mb.infer([E.obs(sch, 3)])[0][0], 6) == 0.3
    assert MockBackend(panel=True).n_slots == 5 and MockBackend(anchor=True).n_slots == 4 and MockBackend().n_slots == 3


def test_torch_backend_panel_slot_and_load_best(tmp_path, monkeypatch):
    torch = pytest.importorskip("torch")
    import test_epyc3_surgery as E
    from riftzero.checkpoints import install_frozen
    from riftzero.dataset import collate_obs
    from riftzero.model import build_from_checkpoint
    from riftzero.torch_backend import TorchBackend
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    sch = E.write_run(tmp_path / "run", {"G": 30, "F": 20, "A": 25, "S": 16})
    cks = {name: E.old_checkpoint(sch, "tiny", seed=seed) for name, seed in (("latest", 1), ("best", 2), ("anchor", 3), ("panel", 4))}
    d = tmp_path / "run" / "ckpt"
    d.mkdir()
    torch.save(cks["latest"], d / "latest.pt")
    torch.save(cks["best"], d / "best.pt")
    for name in ("anchor", "panel"):
        torch.save(cks[name], tmp_path / f"{name}-src.pt")
        install_frozen(tmp_path / "run", tmp_path / f"{name}-src.pt", f"{name}.pt", f"eval.{name}")
    cfg = {"inference": {"allowCpu": True, "gpus": [0], "dtype": "bf16"}}
    be = TorchBackend(tmp_path / "run", sch, cfg, None)
    assert be.n_slots == 5 and set(be.models) == {0, 1, 3, 4} and be.gpu_mem() is None     # CPU: no memory reading

    def direct(ck, batch):
        m = build_from_checkpoint(ck, sch.card_static).eval()
        b = collate_obs(batch)
        with torch.inference_mode():
            v, lg = m(*(torch.from_numpy(b[k]) for k in ("global", "entities", "card_idx", "entity_mask", "actions",
                                                          "action_mask", "ptr_idx", "ptr_role", "ptr_val")))
        return [(float(v[i]), lg[i, : o.n_a].numpy()) for i, o in enumerate(batch)]

    def same(a, b):
        return all(x[0] == y[0] and np.array_equal(x[1], y[1]) for x, y in zip(a, b))

    for slot, name in ((0, "latest"), (1, "best"), (3, "anchor"), (4, "panel")):
        batch = [E.obs(sch, slot, seed=s) for s in range(4)]
        assert same(be.infer(batch), direct(cks[name], batch)), slot
        for other in set(cks) - {name}:                                  # every slot has its own weights
            assert not same(be.infer(batch), direct(cks[other], batch)), (slot, other)
    # inference.loadBest: false: best.pt stays on disk and off the device; slot 1 is an error, never latest's answer
    be2 = TorchBackend(tmp_path / "run", sch, {"inference": {**cfg["inference"], "loadBest": False}}, None)
    assert set(be2.models) == {0, 3, 4} and be2.n_slots == 5
    with pytest.raises(SlotNotLoaded, match="switched off"):
        be2.infer([E.obs(sch, 1)])
    be2.maybe_reload()
    assert 1 not in be2.models
    batch = [E.obs(sch, 4, seed=s) for s in range(3)]
    assert same(be2.infer(batch), direct(cks["panel"], batch))
    # no panel.pt: slot 4 is an error (no fallback), and the server advertises 4 slots as before
    run3 = tmp_path / "run3"
    shutil.copytree(tmp_path / "run", run3)
    (run3 / "ckpt" / "panel.pt").unlink()
    be3 = TorchBackend(run3, sch, cfg, None)
    assert be3.n_slots == 4 and set(be3.models) == {0, 1, 3}
    with pytest.raises(SlotNotLoaded, match="eval.panel.net"):
        be3.infer([E.obs(sch, 4)])


def test_stats_file_carries_the_gpu_memory_reading(tmp_path):
    from riftzero.infer_server import Server
    from riftzero.mock_backend import MockBackend

    class WithMem(MockBackend):
        def gpu_mem(self):
            return {"allocatedMB": 107.0, "reservedMB": 300.0, "freeMB": 700.0, "totalMB": 8192.0}

    class Broken(MockBackend):
        def gpu_mem(self):
            raise RuntimeError("driver said no")

    async def go(backend, path):
        srv = Server(backend, 1, 64, 1.0, 999, path)
        task = asyncio.create_task(srv.stats_writer(0.01))
        for _ in range(200):
            await asyncio.sleep(0.01)
            if path.exists():
                break
        task.cancel()
        return json.loads(path.read_text())

    assert asyncio.run(go(WithMem(), tmp_path / "a.json"))["gpuMem"]["freeMB"] == 700.0
    for backend, name in ((MockBackend(), "b.json"), (Broken(), "c.json")):     # no reading: the key is absent, stats still written
        st = asyncio.run(go(backend, tmp_path / name))
        assert "gpuMem" not in st and "slotSteps" in st
