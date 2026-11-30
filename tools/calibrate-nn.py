#!/usr/bin/env python3
"""Calibrate the trained net's value to a win probability, per game stage, for the coach (data/nn-calibration.json).
Write-up, results and the file format: docs/ai/nn-calibration.md. The maths is in python/riftzero/calibration.py.

Two steps, so the slow one (scoring positions with the net) runs once:

  # 1. score games the checkpoint was NOT trained on. --shards is the run's live shard directory with --unseen (only the
  #    shards the checkpoint's trainer had not loaded when it saved the checkpoint), or its frozen held-out set.
  PYTHONPATH=python .venv/bin/python tools/calibrate-nn.py extract --run runs/epyc-2 --ckpt <copy of the checkpoint> \\
      --shards runs/epyc-2/shards --unseen --out /tmp/fresh.npz
  PYTHONPATH=python .venv/bin/python tools/calibrate-nn.py extract --run runs/epyc-2 --ckpt <copy of the checkpoint> \\
      --shards runs/epyc-2/holdout --out /tmp/holdout.npz

  # 2. fit on half of the games, test on the other half (split by game), write the calibration and a text report
  PYTHONPATH=python .venv/bin/python tools/calibrate-nn.py fit --rows /tmp/fresh.npz --search-rows /tmp/fresh.npz \\
      --check-rows /tmp/holdout.npz --run runs/epyc-2 --out data/nn-calibration.json --report /tmp/calibration.txt

fit:
  --rows         positions for the value-head calibration (source "value"): v of the checkpoint against the result.
  --search-rows  positions for the search-value calibration (source "search"): their q against the result. From shards
                 that is self-play's root search value (96 simulations with root noise), only meaningful for shards
                 played by (nearly) the same net, i.e. an --unseen extraction. Search values recorded at the coach's own
                 budget (tools/record-search-values.ts) come in through `import-jsonl`.
  --check-rows   other unseen games (e.g. the frozen held-out set): the fitted value-head parameters are scored on them.
  --intercept    auto (default): a source gets an intercept only if that tests better than the slope alone.
  --identity     auto (default): a source whose fit does not beat its raw value on the test games is left uncalibrated.
Games against fixed opponents (recorded from the net's seat only) are left out unless --include-fixed.

Copy the checkpoint out of a live run before using it (the run prunes old ones). Scoring is on CPU unless
--device cuda: set CUDA_VISIBLE_DEVICES="" on a box whose GPU is busy.
"""
from __future__ import annotations

import argparse
import datetime
import json
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "python"))

from riftzero import calibration as cal  # noqa: E402
from riftzero.schema import load_schema  # noqa: E402


def cmd_extract(args) -> None:
    import torch
    from riftzero.model import build_from_checkpoint

    run = Path(args.run).resolve()
    schema = load_schema(run)
    cfg = json.loads((run / "config.json").read_text())
    torch.set_num_threads(max(1, min(8, args.threads)))
    ck = torch.load(args.ckpt, map_location="cpu", weights_only=False)
    if int(ck["schema_hash"]) != schema.schema_hash:
        raise SystemExit(f"checkpoint schema {ck['schema_hash']} != run schema {schema.schema_hash}")
    model = build_from_checkpoint(ck, schema.card_static).eval()
    files = sorted(p for p in Path(args.shards).glob("*.rfs"))
    if args.unseen:
        # the trainer's list of shards it had loaded when it saved this checkpoint, plus the frozen held-out files
        # (kept out of training, but they belong to the other extraction)
        seen = set(ck.get("state", {}).get("seen_shards", []))
        if not seen:
            raise SystemExit("--unseen: the checkpoint carries no list of seen shards")
        files = [p for p in files if p.name not in seen]
        files.sort(key=lambda p: p.name.split("-")[1])    # by the time the shard was opened
    for prev in args.skip_rows:        # a second extraction from a live directory: leave out what an earlier one read
        with np.load(prev) as f:
            done = set(json.loads(str(f["meta"]))["fileNames"])
        files = [p for p in files if p.name not in done]
    if args.max_files:
        files = files[: args.max_files]
    if not files:
        raise SystemExit(f"no shards to read in {args.shards}")
    hide = [schema.index("action", n) for n in ("ability:runeExhaust", "ability:runeRecycle")] if cfg["env"].get("hideRuneActions") else []
    print(f"[calibrate] checkpoint step {ck['step']} ({ck['model_cfg']['size']}), {len(files)} shard files from {args.shards}"
          f"{' (unseen by the checkpoint)' if args.unseen else ''}, {torch.get_num_threads()} threads", flush=True)
    if args.device == "cuda" and not torch.cuda.is_available():
        raise SystemExit("--device cuda: CUDA is not available to PyTorch")
    rows = cal.extract_rows(files, schema, model, hide, threads=args.threads, log=lambda s: print(s, flush=True), device=args.device)
    meta = {"run": cfg["run"]["name"], "step": int(ck["step"]), "schemaHash": schema.schema_hash, "modelSize": ck["model_cfg"]["size"],
            "checkpointFile": Path(args.ckpt).name, "checkpointSha256": cal.sha256_file(args.ckpt), "checkpointTime": float(ck.get("time", 0)),
            "shards": str(args.shards), "unseen": bool(args.unseen), "files": len(files), "firstFile": files[0].name, "lastFile": files[-1].name, "fileNames": [p.name for p in files],
            "searchSims": int(cfg["search"]["fullSims"])}
    np.savez_compressed(args.out, meta=json.dumps(meta), **rows)
    print(f"[calibrate] wrote {args.out}: {rows['z'].size} positions, {int(rows['game'].max()) + 1} games", flush=True)


def cmd_import(args) -> None:
    """Search values recorded at the coach's own budget -> a rows file for `fit --search-rows`. One JSON object per line:
      {"game": <id, any string or number>, "turn": <GameState.turn>, "player": 0|1, "first": 0|1 (this player went first),
       "myLegend": "<card id>", "oppLegend": "<card id>", "v": <raw value head>, "q": <search value>, "z": <+1 win / -1 loss / 0 draw for this player>}
    Record both seats of games the checkpoint was not trained on (see the docstring of python/riftzero/calibration.py)."""
    import torch
    run = Path(args.run).resolve()
    idx = json.loads((run / "card_index.json").read_text())
    row_of = {cid: i + int(idx["firstCardIdx"]) for i, cid in enumerate(idx["ids"])}
    schema_hash = int(json.loads((run / "schema.json").read_text())["schemaHash"])
    ck = torch.load(args.ckpt, map_location="cpu", weights_only=False)
    if int(ck["schema_hash"]) != schema_hash:
        raise SystemExit(f"checkpoint schema {ck['schema_hash']} != run schema {schema_hash}")
    games: dict = {}
    cols: dict[str, list] = {k: [] for k in cal.ROW_KEYS}
    for line in Path(args.jsonl).read_text().splitlines():
        if not line.strip():
            continue
        r = json.loads(line)
        cols["game"].append(games.setdefault(r["game"], len(games)))
        for k in ("turn", "player", "first"):
            cols[k].append(int(r[k]))
        for k in ("v", "q", "z"):
            cols[k].append(float(r[k]))
        cols["my_legend"].append(row_of.get(r.get("myLegend"), -1))
        cols["opp_legend"].append(row_of.get(r.get("oppLegend"), -1))
        cols["shard"].append(0)
    if not games:
        raise SystemExit(f"{args.jsonl}: no rows")
    rows = {k: np.array(v, np.float32 if k in ("v", "q", "z") else np.int64) for k, v in cols.items()}
    meta = {"run": json.loads((run / "config.json").read_text())["run"]["name"], "step": int(ck["step"]), "schemaHash": schema_hash,
            "modelSize": ck["model_cfg"]["size"], "checkpointFile": Path(args.ckpt).name, "checkpointSha256": cal.sha256_file(args.ckpt),
            "checkpointTime": float(ck.get("time", 0)), "shards": str(args.jsonl), "unseen": True, "files": 1, "firstFile": Path(args.jsonl).name,
            "lastFile": Path(args.jsonl).name, "fileNames": [Path(args.jsonl).name], "searchSims": int(args.sims),
            "searchDescription": args.description}
    np.savez_compressed(args.out, meta=json.dumps(meta), **rows)
    print(f"[calibrate] wrote {args.out}: {rows['z'].size} positions, {len(games)} games, search values at {args.sims} simulations", flush=True)


def rows_origin(m: dict) -> dict:
    """Where a rows file came from, for the calibration document (directory name only: the file is committed)."""
    return {"dir": Path(m["shards"]).name, "onlyShardsUnseenByCheckpoint": bool(m["unseen"]), "files": m["files"],
            "firstFile": m["firstFile"], "lastFile": m["lastFile"]}


def load_rows(paths: list[str]) -> tuple[dict, list[dict]]:
    parts, metas = [], []
    for p in paths:
        with np.load(p) as f:
            parts.append({k: f[k] for k in cal.ROW_KEYS})
            metas.append(json.loads(str(f["meta"])))
    for m in metas[1:]:
        for k in ("schemaHash", "step", "checkpointSha256"):
            if m[k] != metas[0][k]:
                raise SystemExit(f"row files disagree on {k}: {m[k]} != {metas[0][k]} (one checkpoint per calibration)")
    return cal.concat_rows(parts), metas


def describe(rows: dict, name: str) -> str:
    g = rows["game"]
    both = cal.two_sided(g, rows["player"])
    y = cal.labels(rows["z"])
    n_games = int(np.unique(g).size)
    per_file = np.array([np.unique(g[rows["shard"] == f]).size for f in np.unique(rows["shard"])])
    return (f"{name}: {y.size} positions, {n_games} games ({int(np.unique(g[both]).size)} self-play with both seats recorded, "
            f"{int(np.unique(g[~both]).size)} one-sided = against a fixed opponent), {int((y == 0.5).sum())} positions of turn-cap draws; "
            f"games per shard file: median {int(np.median(per_file))}, min {per_file.min()}, max {per_file.max()}; "
            f"mean result {y.mean():.3f} (self-play {y[both].mean():.3f}, one-sided {y[~both].mean() if (~both).any() else float('nan'):.3f})")


def legends_of(run: Path, rows: dict) -> dict[int, dict]:
    """Card row -> {id, name, deck} for the legends in the data (names from the run's deck pool where they match)."""
    idx = json.loads((run / "card_index.json").read_text())
    first, ids = int(idx["firstCardIdx"]), idx["ids"]
    names: dict[str, dict] = {}
    try:
        cfg = json.loads((run / "config.json").read_text())
        for f in cfg["decks"].get("pool", []):
            d = json.loads((ROOT / f).read_text())
            names[d["deck"]["legend"]] = {"name": d.get("legendName", ""), "deck": Path(f).stem}
    except (OSError, KeyError, ValueError):
        pass
    out = {}
    for r in np.unique(np.concatenate([rows["my_legend"], rows["opp_legend"]])):
        r = int(r)
        cid = ids[r - first] if first <= r < first + len(ids) else f"row{r}"
        out[r] = {"id": cid, **names.get(cid, {"name": cid, "deck": ""})}
    return out


def cmd_fit(args) -> None:
    run = Path(args.run).resolve()
    rows, metas = load_rows(args.rows)
    report = [f"calibrate-nn fit, {datetime.datetime.now().isoformat(timespec='seconds')}",
              f"checkpoint: run {metas[0]['run']} step {metas[0]['step']} ({metas[0]['modelSize']}), schema {metas[0]['schemaHash']}",
              describe(rows, "value rows " + ", ".join(Path(p).name for p in args.rows))]
    keep = np.ones(rows["z"].shape, bool) if args.include_fixed else cal.two_sided(rows["game"], rows["player"])
    one_sided = {k: v[~keep] for k, v in rows.items()}
    rows = {k: v[keep] for k, v in rows.items()}
    test = cal.split_games(rows["game"], args.test_frac, args.seed)
    report.append(f"fit on {int(np.unique(rows['game'][~test]).size)} games, test on {int(np.unique(rows['game'][test]).size)} games "
                  f"(split by game, seed {args.seed}){'' if args.include_fixed else '; games against fixed opponents left out of the fit'}")

    def fit_both(val, r, t, boot):
        """Fit with and without an intercept. --intercept auto keeps the intercept only where it earns its place: a test
        log loss better by more than 0.001 than the slope alone (which keeps the two seats summing to 100%)."""
        fits = {sym: cal.fit_source(val, r["z"], r["turn"], r["game"], t, symmetric=sym, n_boot=0, seed=args.seed) for sym in (True, False)}
        gain = fits[True]["all"]["calibrated"]["logLoss"] - fits[False]["all"]["calibrated"]["logLoss"]
        sym = {"yes": False, "no": True}.get(args.intercept, gain <= 0.001)
        f = cal.fit_source(val, r["z"], r["turn"], r["game"], t, symmetric=sym, n_boot=boot, seed=args.seed) if boot else fits[sym]
        other = fits[not sym]
        text = (f"intercept: {'not used (slope only, a = 0)' if sym else 'used'} [--intercept {args.intercept}]; the other way, "
                f"{'with an intercept' if sym else 'slope only'}: " + "; ".join(f"{s['tag']} a {s['a']:+.3f} b {s['b']:.3f}" for s in other["stages"])
                + f" -> test Brier {other['all']['calibrated']['brier']:.4f}, log loss {other['all']['calibrated']['logLoss']:.4f}"
                + f" (chosen: Brier {f['all']['calibrated']['brier']:.4f}, log loss {f['all']['calibrated']['logLoss']:.4f})")
        # a calibration has to earn its place too: if it does not beat the raw value on the test games, the value is
        # left as it is (a = 0, b = 1 in the file), and the fitted numbers above are kept for the record only
        gain_raw = f["all"]["raw"]["logLoss"] - f["all"]["calibrated"]["logLoss"]
        if args.identity == "yes" or (args.identity == "auto" and gain_raw <= 0.001):
            text += (f"\nNOT APPLIED: the fit changes the test log loss by {-gain_raw:+.4f} (raw {f['all']['raw']['logLoss']:.4f}), within noise. "
                     "The file keeps this value uncalibrated (a = 0, b = 1); the table above shows what the fit would have done.")
            return cal.identity_fit(f), text, f
        return f, text, f

    fv, cmp_v, fv_fitted = fit_both(rows["v"], rows, test, args.boot)
    report.append(cal.source_text("value head (raw network value)", fv_fitted))
    report.append(cmp_v)

    # calibrated value of every kept position (its own stage's parameters), for the matchup comparison
    p_cal = cal.apply_fit(fv, rows["v"], rows["turn"])
    mrep = cal.matchup_report(rows, p_cal, test)
    report.append(cal.matchup_text(mrep))
    first = cal.first_player_rate(rows["first"], rows["z"], rows["game"], rows["player"])
    report.append(f"the player who goes first wins {100 * first['winRate']:.1f}% of these self-play games ({first['games']} games)")

    legends = legends_of(run, rows)
    y = cal.labels(rows["z"])
    table = cal.cell_rate(cal.matchup_cell(rows["my_legend"], rows["opp_legend"]), y, rows["game"], rows["player"])
    pairs = {}
    lines = ["== matchup table (all self-play games in the value rows; win rate of the row deck) =="]
    for ra in sorted(legends):
        for rb in sorted(legends):
            c = table.get(int(cal.matchup_cell(np.array([ra]), np.array([rb]))[0]))
            if c:
                games = c["n"] // 2 if ra == rb and not args.include_fixed else c["n"]     # a mirror has both seats in the cell
                pairs[f"{legends[ra]['id']}|{legends[rb]['id']}"] = {"winRate": c["p"], "games": games}
                lines.append(f"  {legends[ra]['deck'] or legends[ra]['id']:18s} vs {legends[rb]['deck'] or legends[rb]['id']:18s} {100 * c['p']:5.1f}%  ({games} games)")
    report.append("\n".join(lines))

    if one_sided["z"].size:
        p1 = cal.apply_fit(fv, one_sided["v"], one_sided["turn"])
        m_raw, m_cal = cal.metrics(cal.raw_prob(one_sided["v"]), cal.labels(one_sided["z"])), cal.metrics(p1, cal.labels(one_sided["z"]))
        report.append(f"== check: games against fixed opponents (not in the fit; {m_raw['n']} positions, net's seat only) ==\n"
                      f"mean predicted raw {100 * m_raw['meanPredicted']:.1f}% / calibrated {100 * m_cal['meanPredicted']:.1f}% against actual {100 * m_raw['meanActual']:.1f}%; "
                      f"Brier raw {m_raw['brier']:.4f} -> calibrated {m_cal['brier']:.4f}")

    check_meta = []
    for path in args.check_rows:
        crows, cmetas = load_rows([path])
        if cmetas[0]["checkpointSha256"] != metas[0]["checkpointSha256"]:
            raise SystemExit(f"--check-rows {path} was extracted with another checkpoint")
        if not args.include_fixed:
            kc = cal.two_sided(crows["game"], crows["player"])
            crows = {k: v[kc] for k, v in crows.items()}
        report.append(describe(crows, "check rows " + Path(path).name) + " [counts after the self-play filter]")
        report.append(cal.check_text(f"{Path(path).name}, value head", fv, crows["v"], crows["z"], crows["turn"], crows["game"]))
        check_meta.append({**rows_origin(cmetas[0]), "positions": int(crows["z"].size), "games": int(np.unique(crows["game"]).size),
                           "raw": cal.metrics(cal.raw_prob(crows["v"]), cal.labels(crows["z"])),
                           "calibrated": cal.metrics(cal.apply_fit(fv, crows["v"], crows["turn"]), cal.labels(crows["z"]))})

    sources = {"value": {"sims": 0, "description": "raw value head of the checkpoint (no search), result of self-play games it was not trained on", "fit": fv}}
    data = {"valueRows": [rows_origin(m) for m in metas],
            "positions": int(rows["z"].size), "games": int(np.unique(rows["game"]).size), "testFrac": args.test_frac, "splitSeed": args.seed,
            "includesFixedOpponentGames": bool(args.include_fixed), "bootstrap": args.boot, "checks": check_meta}
    if args.search_rows:
        srows, smetas = load_rows(args.search_rows)
        if smetas[0]["checkpointSha256"] != metas[0]["checkpointSha256"]:
            raise SystemExit("--search-rows were extracted with another checkpoint")
        if not all(m["unseen"] for m in smetas):
            print("[calibrate] WARNING: --search-rows not from an --unseen extraction: their q comes from older weights", flush=True)
        if not args.include_fixed:
            k2 = cal.two_sided(srows["game"], srows["player"])
            srows = {k: v[k2] for k, v in srows.items()}
        stest = cal.split_games(srows["game"], args.test_frac, args.seed)
        fq, cmp_q, fq_fitted = fit_both(srows["q"], srows, stest, args.boot)
        sims = int(smetas[0]["searchSims"])
        report.append(describe(srows, "search rows " + ", ".join(Path(p).name for p in args.search_rows)) + " [counts after the self-play filter]")
        report.append(cal.source_text(f"search value (recorded q, {sims} simulations)", fq_fitted))
        report.append(cmp_q)
        # the same positions, three ways: value head of this checkpoint, recorded search value, their mean
        fvs = cal.fit_source(srows["v"], srows["z"], srows["turn"], srows["game"], stest, symmetric=fv["symmetric"], n_boot=0, seed=args.seed)
        fmix = cal.fit_source((srows["v"] + srows["q"]) / 2, srows["z"], srows["turn"], srows["game"], stest, symmetric=False, n_boot=0, seed=args.seed)
        lines = ["== value head against search value on the same positions (test games; Brier raw -> calibrated) ==",
                 "stage    positions |  value head        | search value      | mean of the two   | corr(v, q)"]
        sst = cal.stage_index(srows["turn"])
        for i, s in enumerate(fq_fitted["stages"] + [{"tag": "all", "test": fq_fitted["all"]}]):
            tv, tm = (f["stages"][i]["test"] if i < len(cal.STAGES) else f["all"] for f in (fvs, fmix))
            m = stest & ((sst == i) if i < len(cal.STAGES) else True)
            if not s["test"]["positions"]:
                continue
            c = float(np.corrcoef(srows["v"][m], srows["q"][m])[0, 1]) if srows["v"][m].std() > 0 and srows["q"][m].std() > 0 else float("nan")
            lines.append(f"{s['tag']:7s} {s['test']['positions']:9d}  |  {tv['raw']['brier']:.4f} -> {tv['calibrated']['brier']:.4f} | "
                         f"{s['test']['raw']['brier']:.4f} -> {s['test']['calibrated']['brier']:.4f} | {tm['raw']['brier']:.4f} -> {tm['calibrated']['brier']:.4f} | {c:.3f}")
        report.append("\n".join(lines))
        sources["search"] = {"sims": sims, "description": smetas[0].get("searchDescription") or (
            f"root search value of self-play (q field of the shards: {sims} simulations, Gumbel search with root noise, "
            "played by the weights of the time, within a few hundred steps of the checkpoint), result of games the checkpoint was not trained on. "
            "A stand-in for the coach's search value until positions searched at the coach's own budget are recorded."), "fit": fq}
        data["searchRows"] = [rows_origin(m) for m in smetas]
        data["searchPositions"], data["searchGames"] = int(srows["z"].size), int(np.unique(srows["game"]).size)

    matchup = {"legends": {v["id"]: {"name": v["name"], "deck": v["deck"]} for v in legends.values()}, "pairs": pairs,
               "note": "win rate of the first legend's deck against the second in self-play of this net, these decklists only; "
                       "byStage: what a predictor that knows only the two decks reaches next to the calibrated net (test games)",
               "firstPlayer": first, "byStage": mrep}
    m0 = metas[0]
    doc = cal.build_calibration(
        schema_hash=m0["schemaHash"],
        checkpoint={"run": m0["run"], "step": m0["step"], "file": m0["checkpointFile"], "sha256": m0["checkpointSha256"], "modelSize": m0["modelSize"]},
        date=args.date or datetime.date.today().isoformat(), sources=sources, matchup=matchup, data=data, notes=args.note or [])
    text = "\n\n".join(report) + "\n"
    print(text)
    if args.report:
        Path(args.report).write_text(text)
    if args.out:
        cal.write_json(args.out, doc)
        print(f"[calibrate] wrote {args.out}", flush=True)


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    e = sub.add_parser("extract", help="score unseen shards with a checkpoint (CPU)")
    e.add_argument("--run", required=True, help="run directory (schema.json, card_static.f32, config.json)")
    e.add_argument("--ckpt", required=True)
    e.add_argument("--shards", required=True, help="directory of .rfs shards")
    e.add_argument("--unseen", action="store_true", help="only shards the checkpoint's trainer had not loaded (for a live shards/ directory)")
    e.add_argument("--max-files", type=int, default=0)
    e.add_argument("--skip-rows", nargs="*", default=[], help="rows .npz of earlier extractions: their shard files are left out")
    e.add_argument("--threads", type=int, default=8)
    e.add_argument("--device", choices=["cpu", "cuda"], default="cpu", help="cpu by default: on a training box the GPU is busy (cuda is ~50x faster on an idle card)")
    e.add_argument("--out", required=True, help="rows .npz")
    e.set_defaults(fn=cmd_extract)
    i = sub.add_parser("import-jsonl", help="search values recorded elsewhere (JSON lines) -> rows .npz for fit --search-rows")
    i.add_argument("--jsonl", required=True)
    i.add_argument("--run", required=True, help="run directory (schema.json, card_index.json, config.json)")
    i.add_argument("--ckpt", required=True, help="the checkpoint that produced the values")
    i.add_argument("--sims", type=int, required=True, help="search simulations behind every q in the file")
    i.add_argument("--description", default=None, help="what the search values are (stored in the calibration file)")
    i.add_argument("--out", required=True)
    i.set_defaults(fn=cmd_import)
    f = sub.add_parser("fit", help="fit and test the calibration, write the JSON")
    f.add_argument("--rows", nargs="+", required=True)
    f.add_argument("--search-rows", nargs="*", default=[])
    f.add_argument("--run", required=True, help="run directory (card_index.json, config.json for deck names)")
    f.add_argument("--out", default=None, help="e.g. data/nn-calibration.json (omit for a report only)")
    f.add_argument("--report", default=None)
    f.add_argument("--test-frac", type=float, default=0.5)
    f.add_argument("--seed", type=int, default=1)
    f.add_argument("--boot", type=int, default=200, help="bootstrap resamples (by game) for the slope intervals")
    f.add_argument("--intercept", choices=["auto", "yes", "no"], default="auto",
                   help="fit a + b x (yes), the slope only so that the two seats sum to 100%% (no), or per source whichever tests better (auto)")
    f.add_argument("--identity", choices=["auto", "yes", "no"], default="auto",
                   help="leave a source uncalibrated (a = 0, b = 1): auto = when its fit does not beat the raw value on the test games by more than 0.001 log loss")
    f.add_argument("--check-rows", nargs="*", default=[], help="rows of other unseen games (e.g. the frozen held-out set): the fitted value-head parameters are scored on them")
    f.add_argument("--include-fixed", action="store_true", help="keep games against fixed opponents (recorded from the net's seat only)")
    f.add_argument("--date", default=None)
    f.add_argument("--note", action="append")
    f.set_defaults(fn=cmd_fit)
    args = ap.parse_args(argv)
    args.fn(args)


if __name__ == "__main__":
    main()
