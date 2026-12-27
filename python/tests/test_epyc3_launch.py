"""epyc-3 WP6 (docs/ai/epyc-3-spec.md §3.5 TS side, §6, §7): eval opponent validation incl. the anchor, encoder.schema
→ RIFTFORGE_SCHEMA for every child, eval.anchor installed once as ckpt/anchor.pt, the eval waits for slot 3,
eval.atStart, the epyc-3 / home-trial configs, and resolve() of config/train-epyc-2.yaml unchanged (the live run must
restart from main after the merge)."""
from __future__ import annotations

import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from riftzero import launch  # noqa: E402
from riftzero.config import check_eval_opponents, is_eval_opponent, load_config, resolve  # noqa: E402

# Keys another package adds to resolve() at their default values (each package keeps resolved.json as it was when its
# switch is off, so this stays empty unless one of them can't). {dotted.path: default value}
# keys added after the golden was recorded, present at their (off) defaults; the golden itself stays as recorded
NEW_DEFAULT_KEYS: dict = {
    "search.edgeKeys": "object", "search.edgePriorFill": True,          # card-keyed edges (main d7a3810)
    "evalSearch.edgeKeys": "object", "evalSearch.edgePriorFill": True,
    "env.equipGuard": False,                                             # Azir Equip filter (main d7a3810)
    "search.obsKeys": False, "evalSearch.obsKeys": False,                # observation-keyed search (main 9c1501f), off
    "search.hidDeal": 0.0, "evalSearch.hidDeal": 0.0,                    # weighted deal from the hidden-card head, off
}


def _norm(x):
    if isinstance(x, str):
        return x.replace(str(ROOT), "<ROOT>")
    if isinstance(x, list):
        return [_norm(v) for v in x]
    if isinstance(x, dict):
        return {k: _norm(v) for k, v in x.items()}
    return x


def _extra_keys(golden: dict, got: dict, path: str = "") -> list[tuple[str, object]]:
    out = []
    for k, v in got.items():
        p = f"{path}.{k}" if path else k
        if k not in golden:
            out.append((p, v))
        elif isinstance(v, dict) and isinstance(golden[k], dict):
            out += _extra_keys(golden[k], v, p)
    return out


def test_epyc2_resolve_unchanged():
    """Every value of resolve(train-epyc-2.yaml) as it was before epyc-3; new keys only at their defaults."""
    golden = json.loads((ROOT / "python/tests/fixtures/resolved-epyc-2.json").read_text())["resolved"]
    cfg = load_config(ROOT / "config" / "train-epyc-2.yaml")
    got = _norm(resolve(cfg))
    # main's searchai:strong commit edits these two in the YAML; they pass straight through
    assert got["eval"].pop("opponents") == list(cfg["eval"]["opponents"])
    assert got["eval"].pop("gamesByOpponent") == {str(k): int(v) for k, v in cfg["eval"]["gamesByOpponent"].items()}

    def same(g, x, path=""):
        for k, v in g.items():
            assert k in x, f"{path}{k} missing"
            if isinstance(v, dict) and isinstance(x[k], dict):
                same(v, x[k], f"{path}{k}.")
            else:
                assert x[k] == v, f"{path}{k}: {x[k]!r} != {v!r}"
    same(golden, got)
    extra = _extra_keys(golden, got)
    assert all(p in NEW_DEFAULT_KEYS and NEW_DEFAULT_KEYS[p] == v for p, v in extra), extra
    assert "encoder" not in got   # schema 1: resolved.json as before


def test_eval_opponent_names():
    for ok in ("best", "searchai", "bot", "searchai:strong", "searchai:4x", "searchai:2.5x", "epyc2", "anchor", "raw", "net:0", "net:96"):
        assert is_eval_opponent(ok), ok
    for bad in ("epyc-2", "searchai:0x", "searchai:x", "searchai:4", "strong", "net:", "net:a", "Best", "", "searchai:weak"):
        assert not is_eval_opponent(bad), bad
    check_eval_opponents({"opponents": ["searchai", "searchai:strong", "bot"]})
    with pytest.raises(ValueError, match="unknown opponent.*epyc-2"):
        check_eval_opponents({"opponents": ["searchai", "epyc-2"]})
    with pytest.raises(ValueError, match="eval.anchor is not set"):
        check_eval_opponents({"opponents": ["epyc2", "searchai"]})
    check_eval_opponents({"opponents": ["anchor"], "anchor": "x.pt"})
    # resolve() runs the check, so the launcher refuses before starting anything
    with pytest.raises(ValueError, match="unknown opponent"):
        resolve(load_config(ROOT / "config" / "smoke.yaml", {"eval": {"opponents": ["bot", "searchia"]}}))


def test_ts_and_python_opponent_lists_agree():
    """tools/train-eval.ts isEvalOpponent lists the same fixed names as config.is_eval_opponent."""
    src = (ROOT / "tools" / "train-eval.ts").read_text()
    assert "['best', 'searchai', 'bot', 'searchai:strong', 'raw', PANEL_OPPONENT, ...ANCHOR_OPPONENTS]" in src   # + panel (2026-12-21)
    assert "export const ANCHOR_OPPONENTS: readonly string[] = ['epyc2', 'anchor'];" in src
    assert "export const PANEL_OPPONENT = 'panel';" in src and launch.PANEL_OPPONENT == "panel"
    assert launch.ANCHOR_OPPONENTS == ("epyc2", "anchor")


def test_encoder_schema():
    r = resolve(load_config(ROOT / "config" / "smoke.yaml", {"encoder": {"schema": 2}}))
    assert r["encoder"] == {"schema": 2}
    assert "encoder" not in resolve(load_config(ROOT / "config" / "smoke.yaml", {"encoder": {"schema": 1}}))
    # 3 = the schema-v3 prototype (docs/ai/schema-v3-spec.md): accepted, used by no run config
    assert resolve(load_config(ROOT / "config" / "smoke.yaml", {"encoder": {"schema": 3}}))["encoder"] == {"schema": 3}
    for bad in (4, 0, "2", True):
        with pytest.raises(ValueError, match="encoder.schema"):
            resolve(load_config(ROOT / "config" / "smoke.yaml", {"encoder": {"schema": bad}}))


def test_epyc3_configs():
    r = resolve(load_config(ROOT / "config" / "train-epyc-3.yaml"))
    cfg = load_config(ROOT / "config" / "train-epyc-3.yaml")
    assert r["runName"] == "epyc-3" and r["encoder"] == {"schema": 2}
    # the eval line-up of 2026-12-21 (review step R1): the 20-deck panel against frozen step 199,500, the four-deck line
    # against frozen epyc-2 on the first 40 games of its series, searchai:strong on the panel's deals; no rules bot, no
    # default SearchAI
    # restart 2 (2026-12-24): the epyc2 line dropped (evals ran back to back and cost ~12% of self-play)
    assert r["eval"]["opponents"] == ["panel", "searchai:strong"]
    assert r["eval"]["gamesByOpponent"] == {"panel": 120, "searchai:strong": 40}
    assert r["eval"]["rngPerGame"] is True and r["eval"]["dealSeed"] == 1 and r["eval"]["concurrentGames"] == 16
    assert cfg["eval"]["everyCheckpoints"] == 6 and cfg["eval"]["atStart"] is True
    assert cfg["eval"]["anchor"] == cfg["train"]["initFrom"] == "runs/epyc-3/init/epyc2-final-v2.pt"
    assert cfg["eval"]["panel"]["net"] == "~/ckpt-archive/epyc-3/step_199500.pt"
    assert r["eval"]["panel"]["opponents"] == ["panel", "searchai:strong"]
    assert r["eval"]["panel"]["decks"]["pool"] == r["decks"]["pool"] and len(r["decks"]["pool"]) == 20   # the training pool, evenly
    assert "weights" not in r["eval"]["panel"]["decks"]
    # the frozen panel net is not a training opponent, and best.pt stays loaded (the coach's default slot)
    assert set(k for k, v in r["opponents"]["weights"].items() if v > 0) == {"self", "searchai"}
    assert cfg["inference"]["loadBest"] is True and cfg["inference"]["memoryFraction"] == 0.15
    # measurement only at this restart: the value's tilt is logged; the switch it is the "before" reading for stays off
    assert cfg["train"]["freshBias"] is True and cfg["train"]["valueSelfPlayOnly"] is False
    # slim launch (Fable review 2026-12-01): opponent mix, fastNoise and the move filters exactly as epyc-2
    assert r["search"]["fastNoise"] is True and r["search"]["fullSims"] == 96 and r["evalSearch"]["fullSims"] == 96
    assert r["env"]["legendPayment"] and r["env"]["dedupOptions"] and not r["env"]["equipGuard"]
    tr = cfg["train"]
    assert (tr["minPositions"], tr["perPositionCap"], tr["warmupSteps"], tr["replayPositions"], tr["emaDecay"]) == (200000, 3, 1000, 2000000, 0.999)
    assert tr["freshCheck"] is True and tr["holdoutFreeze"] is True and tr["holdoutAfterPositions"] == 150000
    # staged switches off at launch (spec §7.4)
    assert (tr["valueWeight"], tr["valueLrMult"], tr["valueSampleFrac"], tr["auxWeight"], tr["bfSwapProb"]) == (1.0, 1.0, 0.25, 0.0, 0.5)  # valueSampleFrac 0.25 from restart 2c
    # switched on since launch, each at a restart (CHANGELOG): hidWeight 0.2 (2026-12-04), cardIdDropout 0.1 (2026-12-07)
    assert tr["auxWeights"] == {} and cfg["model"]["cardIdDropout"] == 0.1 and cfg["model"]["aux"] == 6
    assert cfg["selfplay"]["recordAux"] is True
    # hidden-card head (spec §5.5): labels recorded and head present at launch, loss weight 0 (a staged switch)
    assert cfg["selfplay"]["recordHidden"] is True and r["selfplay"] == {"recordAux": True, "recordHidden": True, "evalCache": 4096}
    assert cfg["model"]["hid"] == 2 and tr["hidWeight"] == 0.2
    # everything else as epyc-2
    e2 = resolve(load_config(ROOT / "config" / "train-epyc-2.yaml"))
    # selfplay.evalCache 4096 since restart 1b (2026-12-23): the cache of a worker's last network answers
    # restart 1 (2026-12-23, the engine speed pass): six games in flight per worker, was four as epyc-2
    assert r["workers"]["concurrentGames"] == 6 and e2["workers"]["concurrentGames"] == 4
    # restart 2b (2026-12-25): evals on server 0 only (N5 R2), batches at most 256 (N5 R7; was 512)
    assert r["eval"].get("servers") == 1 and cfg["inference"]["maxBatch"] == 256
    for k in ("caps", "workers", "servers", "env", "target", "telemetry", "harness"):
        a, b = dict(r[k]), dict(e2[k])
        if k == "workers": a.pop("concurrentGames"); b.pop("concurrentGames")
        # restart 2b (2026-12-25): each server takes one length band (N5 R1)
        if k == "servers": assert a.pop("route") == "length" and "route" not in b
        assert a == b, k
    # opponent mix (Jonathon, 2026-12-21): no rules bot, no recent copy
    w = r["opponents"]["weights"]
    assert w["self"] == 0.95 and w["searchai"] == 0.05 and not w.get("best") and not w.get("bot")
    # decks: epyc-2's four first, then four new ones (2026-12-11), then twelve more (2026-12-15, 6ca7336); evals keep
    # epyc-2's four
    assert r["decks"]["pool"][:4] == e2["decks"]["pool"] and r["eval"]["decks"] == e2["decks"]
    assert [Path(p).stem for p in r["decks"]["pool"][4:]] == [
        "pool-viktor", "pool-ornn", "pool-fiora", "pool-kha-zix", "pool-akali", "pool-evelynn", "pool-ezreal",
        "pool-irelia", "pool-kai-sa", "pool-kennen", "pool-lillia", "pool-master-yi", "pool-nasus", "pool-orianna",
        "pool-rengar", "pool-sett"]
    assert "weights" not in r["decks"]   # even practice (Jonathon, 2026-12-21)
    assert "decks" not in e2["eval"]
    # search as epyc-2 apart from knownCards (switched on at step 16,275, CHANGELOG 2026-12-02)
    assert r["search"]["knownCards"] is True and {k: v for k, v in r["search"].items() if k != "knownCards"} == \
        {k: v for k, v in e2["search"].items() if k != "knownCards"}
    h = resolve(load_config(ROOT / "config" / "home-e3-trial.yaml"))
    hc = load_config(ROOT / "config" / "home-e3-trial.yaml")
    assert h["encoder"] == {"schema": 2} and h["workers"]["count"] == 14 and h["eval"]["opponents"] == ["epyc2", "searchai"]
    assert h["eval"]["gamesByOpponent"] == {"epyc2": 10, "searchai": 10} and hc["eval"]["everyCheckpoints"] == 2
    assert hc["train"]["minPositions"] == 30000 and hc["train"]["perPositionCap"] == 3
    assert hc["eval"]["anchor"] == hc["train"]["initFrom"]
    assert h["selfplay"] == {"recordAux": True, "recordHidden": True} and hc["model"]["hid"] == 2 and hc["train"]["hidWeight"] == 0.0


def _launcher(tmp_path, cfg_name: str, over: dict | None = None):
    over = {"run": {"runsDir": str(tmp_path / "runs")}, **(over or {})}
    cfg = load_config(ROOT / "config" / cfg_name, over)
    return launch.Launcher(cfg, SimpleNamespace(config=cfg_name, duration=None))


def test_launcher_sets_schema_env_and_epyc2_is_unchanged(tmp_path):
    L2 = _launcher(tmp_path, "train-epyc-2.yaml")
    assert L2.env["RIFTFORGE_SCHEMA"] == "1" and L2.anchor_eval is False
    L3 = _launcher(tmp_path, "train-epyc-3.yaml")
    assert L3.env["RIFTFORGE_SCHEMA"] == "2" and L3.anchor_eval is False   # no epyc2 eval line since restart 2
    L3a = _launcher(tmp_path, "train-epyc-3.yaml", {"eval": {"opponents": ["panel", "epyc2", "searchai:strong"]}})
    assert L3a.anchor_eval is True


def test_install_anchor_once(tmp_path):
    rd = tmp_path / "run"
    src = tmp_path / "a.pt"
    src.write_bytes(b"anchor-1")
    msg = launch.install_anchor(rd, str(src))
    assert "copied" in msg and (rd / "ckpt" / "anchor.pt").read_bytes() == b"anchor-1"
    meta = json.loads((rd / "ckpt" / "anchor.json").read_text())
    assert meta["source"] == str(src) and len(meta["sha256"]) == 64
    mtime = (rd / "ckpt" / "anchor.pt").stat().st_mtime_ns
    assert "keeping" in launch.install_anchor(rd, str(src))            # resume: not rewritten (servers keep their copy)
    assert (rd / "ckpt" / "anchor.pt").stat().st_mtime_ns == mtime
    src.unlink()
    assert "keeping" in launch.install_anchor(rd, str(src))            # source gone later: the installed copy is the anchor
    src.write_bytes(b"anchor-2")
    with pytest.raises(SystemExit, match="differs from the installed"):
        launch.install_anchor(rd, str(src))
    assert (rd / "ckpt" / "anchor.pt").read_bytes() == b"anchor-1"
    with pytest.raises(SystemExit, match="not found"):
        launch.install_anchor(tmp_path / "run2", str(tmp_path / "missing.pt"))


def _server_stats(rd: Path, port: int, slots: dict):
    (rd / "servers").mkdir(parents=True, exist_ok=True)
    (rd / "servers" / f"s{port}.json").write_text(json.dumps({"slotSteps": {str(k): v for k, v in slots.items()}}))


def test_eval_waits_for_the_anchor_slot(tmp_path):
    # epyc-3 as it ran until 2026-12-21: the anchor and no panel net (the panel's own slot: test_eval_panel.py)
    L = _launcher(tmp_path, "train-epyc-3.yaml", {"eval": {"opponents": ["epyc2", "searchai:strong"], "panel": None}})
    ports = L.r["servers"]["ports"]
    for p in ports:
        _server_stats(L.rd, p, {0: 1500, 1: 1500, 2: 1500})
    assert launch.servers_serving(L.rd, ports, 2, 1500)
    assert not L.servers_serving_eval(1500)                             # slot 3 not loaded yet
    for p in ports:
        _server_stats(L.rd, p, {0: 1500, 1: 1500, 2: 1500, 3: 0})
    assert L.servers_serving_eval(1500)
    _server_stats(L.rd, ports[-1], {0: 1500, 2: 1500})                  # one server without the anchor
    assert not L.servers_serving_eval(1500)
    # the config as it is now also waits for the panel net (slot 4)
    L3 = _launcher(tmp_path / "now", "train-epyc-3.yaml")
    for p in L3.r["servers"]["ports"]:
        _server_stats(L3.rd, p, {0: 1500, 1: 1500, 2: 1500, 3: 0})
    assert L3.panel_eval and not L3.servers_serving_eval(1500)
    for p in L3.r["servers"]["ports"]:
        _server_stats(L3.rd, p, {0: 1500, 1: 1500, 2: 1500, 3: 0, 4: 199500})
    assert L3.servers_serving_eval(1500)
    # without the anchor in the line-up (epyc-2), slot 3 is not required
    L2 = _launcher(tmp_path, "train-epyc-2.yaml")
    for p in L2.r["servers"]["ports"]:
        _server_stats(L2.rd, p, {0: 9, 1: 9, 2: 9})
    assert L2.servers_serving_eval(9)


def test_eval_at_start_pins_step_0_once(tmp_path, monkeypatch):
    def setup(over):
        L = _launcher(tmp_path, "train-epyc-3.yaml", over)
        d = L.rd / "ckpt"
        d.mkdir(parents=True, exist_ok=True)
        for s in (0, 250):
            (d / f"step_{s}.pt").write_bytes(b"w%d" % s)
        return L
    L = setup({})
    L.maybe_eval()
    assert L.eval_pending and L.eval_pending["step"] == 0
    assert (L.rd / "ckpt" / "eval.pt").read_bytes() == b"w0"
    # a resumed run that already has step 0's result: the usual cadence (newest >= every × ckptEverySteps)
    (L.rd / "eval").mkdir(exist_ok=True)
    (L.rd / "eval" / "step-0.json").write_text("{}")
    L = setup({})
    L.maybe_eval()
    assert L.eval_pending is None
    # off (the default, epyc-2): no step-0 eval
    L = setup({"run": {"runsDir": str(tmp_path / "runs-off")}, "eval": {"atStart": False}})
    L.maybe_eval()
    assert L.eval_pending is None


def test_dashboard_fills_unmeasured_opponent_costs():
    from riftzero.dashboard import REL_COST, _fill_costs
    # nothing measured: relative priors (an anchor game costs about twice a SearchAI game)
    w = _fill_costs({}, ["epyc2", "searchai:strong", "searchai", "bot"])
    assert w == {o: REL_COST[o] for o in w} and w["epyc2"] > w["searchai:strong"] > w["searchai"] > w["bot"]
    # first epyc-3 eval: searchai and bot measured (seconds) in epyc-2's last eval; the new ones scaled to them
    w = _fill_costs({"searchai": 40.0, "bot": 31.2, "best": 90.0}, ["epyc2", "searchai:strong", "searchai", "bot"])
    assert w["searchai"] == 40.0 and w["bot"] == 31.2 and w["epyc2"] == pytest.approx(40.0 * REL_COST["epyc2"])
    assert w["searchai:strong"] == pytest.approx(40.0 * REL_COST["searchai:strong"])
    # unknown opponent with no prior: the measured unit
    assert _fill_costs({"x": 5.0}, ["x", "y"]) == {"x": 5.0, "y": 5.0}


def test_deck_weights():
    """decks.weights (2026-12-17): self-play practice weights reach resolved.json for self-play only, never eval decks."""
    cfg = load_config(ROOT / "config" / "train-epyc-2.yaml", {"decks": {"weights": {"home-vex": 6}}})
    r = resolve(cfg)
    assert r["decks"]["weights"] == {"home-vex": 6.0}
    assert "weights" not in r["eval"].get("decks", {})
    assert "weights" not in resolve(load_config(ROOT / "config" / "train-epyc-2.yaml"))["decks"]
    for bad, msg in (({"pool-nope": 2}, "not in decks.pool"), ({"home-vex": 0}, "positive"), ({"home-vex": True}, "positive")):
        with pytest.raises(ValueError, match=msg):
            resolve(load_config(ROOT / "config" / "train-epyc-2.yaml", {"decks": {"weights": bad}}))
