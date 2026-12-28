"""Probes of what the value recognises games by (job J3, 2026-12-23; docs/ai/value-s8-protocol.md).

    python -m riftzero.probe sets    --bundle B                          # fix the files of every probe set (B/probe/sets.json)
    python -m riftzero.probe late    --bundle B --run runs/epyc-3 --shards-dir ~/shard-archive/epyc-3
    python -m riftzero.probe score   --bundle B --ckpt X.pt --name N --sets test,twS [--blank none,kn,...] [--threads 8]
    python -m riftzero.probe pergame --bundle B                          # per-game CSVs of everything scored, for a reader

CPU only (the GPU is never asked for). Everything is read from an A/B bundle (tools/make-ab-bundle.sh) and written under
<bundle>/probe/:

  sets.json                   the shard files of each set, fixed before anything is scored
  meta/<set>.npz              per position: file, game, ply, turn, seat, legends, points, z, the search value q, the
                              value v0 the playing net gave before its search, and whether S8's thinning arms keep it
  scores/<name>/<set>.<blank>.npz   per position: the value, policy cross-entropy, top-choice agreement
  pergame/<name>.<set>.<blank>.csv  the same summed per game (a game = one file's game id; all positions share z)

Sets:
  test    the bundle's unseen games (hash-held-out files in the live checkpoint's ledger, written up to live.pt)
  late    held-out files written after live.pt (`late` adds them from a later checkpoint's ledger: no arm and no
          checkpoint of the bundle trained on them either; they are newer than every arm's last training game)
  frozen  the run's frozen held-out set (four-deck games of 2 December)
  tw      every 6th training shard file (index % 6 == 3): games every arm trained on, spread over the day
  twS     every 24th (index % 24 == 3): a subset of tw
  pw      every 24th pre-window file (index % 24 == 5): games in the window at init.pt, gone from it by the end
  twW     the files of twS written in the last 12 h before live.pt: every position is in the window when an arm ends
  testW   the files of test written in the same 12 h: unseen games of the same age

Blanked input groups (`--blank`; `none` is the net as it is). A blank replaces what the net is told, on every position:
  kn        the seen-card memory: entity columns kn:* and the six global known-card counts, set to 0 (what the website
            passes today)
  cardid    the per-card identity embedding: every card reads the unknown row (the static columns stay)
  cardid_text  cardid, and the text-embedding columns of the static card table set to 0
  allid     every card row is the unknown card (identity and static columns): only counts, zones and states are left
  bf        which battlefields are in play (rows with bf:card): the unknown card
  hand      which cards I hold (my hand rows): the unknown card
  unseen    which cards are still unseen (the decklist remainder rows, kind:unseen): the unknown card
  legend    the two legends and champions (legendZone, championZone rows): the unknown card
  grave     which cards are in the trash and in banishment: the unknown card
  board     which units and gear are in play (base and battlefield rows that are not the battlefield card)
"""
from __future__ import annotations

import argparse
import copy
import csv
import json
import os
import sys
import time
import zlib
from pathlib import Path

import numpy as np

from .abtrain import thin_records
from .dataset import make_batch
from .schema import load_schema
from .score import Cols, hide_cols_of, position_info, read_records
from .wire import parse_obs

WINDOW_H = 12.0   # "in-window" and "same age": written in the last 12 h before live.pt
BLANKS = ("none", "kn", "cardid", "cardid_text", "allid", "bf", "hand", "unseen", "legend", "grave", "board")
KN_GLOBAL = ("me:deckKnownTop", "me:deckKnown", "opp:deckKnownTop", "opp:deckKnown", "opp:handKnown", "me:handKnownByOpp")


# ---------------------------------------------------------------------------------------------------------------------
# sets
# ---------------------------------------------------------------------------------------------------------------------

def manifest(bundle: Path) -> dict:
    return json.loads((bundle / "manifest.json").read_text())


def build_sets(bundle: Path) -> dict:
    man = manifest(bundle)
    f = man["files"]
    sets = {"test": {"part": "test", "files": list(f.get("test", []))},
            "frozen": {"part": "frozen", "files": list(f.get("frozen", []))},
            "tw": {"part": "train", "files": [n for i, n in enumerate(f["train"]) if i % 6 == 3]},
            "twS": {"part": "train", "files": [n for i, n in enumerate(f["train"]) if i % 24 == 3]},
            "pw": {"part": "pre", "files": [n for i, n in enumerate(f.get("pre", [])) if i % 24 == 5]}}
    mt = man.get("mtime") or {}
    for s in sets.values():
        d = bundle / "shards" / s["part"]
        known = dict(zip(f.get(s["part"], []), mt.get(s["part"], [])))   # the arrival times the manifest recorded
        s["mtime"] = [float(known[n]) if n in known else os.path.getmtime(d / n) for n in s["files"]]
    # the same-age pair: the files of twS and of test written in the last WINDOW_H hours before live.pt
    t0 = float(man["t_live"]) - WINDOW_H * 3600
    for name, parent in (("twW", "twS"), ("testW", "test")):
        keep = [i for i, t in enumerate(sets[parent]["mtime"]) if t > t0]
        sets[name] = {"part": sets[parent]["part"], "parent": parent, "files": [sets[parent]["files"][i] for i in keep],
                      "mtime": [sets[parent]["mtime"][i] for i in keep]}
    return sets


def load_sets(bundle: Path) -> dict:
    p = bundle / "probe" / "sets.json"
    if not p.exists():
        raise SystemExit(f"[probe] no {p}: run `python -m riftzero.probe sets --bundle {bundle}` first")
    return json.loads(p.read_text())


def cmd_sets(a) -> None:
    bundle = Path(a.bundle).resolve()
    p = bundle / "probe" / "sets.json"
    if p.exists():
        raise SystemExit(f"[probe] {p} exists: the sets are fixed (use `late` to add the later held-out files)")
    p.parent.mkdir(parents=True, exist_ok=True)
    sets = build_sets(bundle)
    p.write_text(json.dumps(sets, indent=0))
    print("[probe] sets: " + ", ".join(f"{k} {len(v['files'])} files" for k, v in sets.items()), flush=True)


def cmd_late(a) -> None:
    """Held-out files newer than the bundle's live.pt, from the ledger of a newer checkpoint of the run: hard-linked
    (or copied) into shards/late and listed as the set `late`. Run once, when the arms are done."""
    import shutil

    import torch
    bundle, run = Path(a.bundle).resolve(), Path(a.run).resolve()
    sets = load_sets(bundle)
    if "late" in sets:
        raise SystemExit("[probe] the set `late` exists already")
    man = manifest(bundle)
    src = Path(os.path.expanduser(a.shards_dir)).resolve()
    step = int((run / "ckpt" / "step.txt").read_text().strip()) if not a.step else int(a.step)
    st = torch.load(run / "ckpt" / f"step_{step}.pt", map_location="cpu", weights_only=False).get("state") or {}
    if "held_shards" not in st or st.get("held_shards_at") != st.get("samples"):
        raise SystemExit(f"[probe] step_{step}.pt has no valid hold-out ledger")
    have = set(man["files"].get("test", [])) | set(man["files"].get("train", [])) | set(man["files"].get("pre", []))
    rows = []
    for n in sorted(st["held_shards"]):
        p = src / n
        if n in have or not p.exists():
            continue
        t = p.stat().st_mtime
        if t > float(man["t_live"]) and (not a.until or t <= float(a.until)):
            rows.append((t, n))
    rows.sort()
    d = bundle / "shards" / "late"
    d.mkdir(parents=True, exist_ok=True)
    for _t, n in rows:
        if not (d / n).exists():
            try:
                os.link(src / n, d / n)
            except OSError:
                shutil.copy2(src / n, d / n)
    sets["late"] = {"part": "late", "files": [n for _t, n in rows], "mtime": [t for t, _n in rows], "ledger_step": step}
    (bundle / "probe" / "sets.json").write_text(json.dumps(sets, indent=0))
    print(f"[probe] late: {len(rows)} held-out files after live.pt (ledger of step {step})", flush=True)


# ---------------------------------------------------------------------------------------------------------------------
# blanks
# ---------------------------------------------------------------------------------------------------------------------

class Blanker:
    """Applies one blank to a numpy batch (a shallow copy with the changed arrays replaced) and names the model
    variant it needs ("" = the net as loaded, "noid", "noid_notext")."""

    def __init__(self, schema):
        e = {n: i for i, n in enumerate(schema.raw["entity"]["names"])}
        g = {n: i for i, n in enumerate(schema.raw["global"]["names"])}
        self.e = e
        self.kn_e = [i for n, i in e.items() if n.startswith("kn:")]
        self.kn_g = [g[n] for n in KN_GLOBAL if n in g]
        self.text_cols = [i for i, n in enumerate(schema.raw["cards"].get("staticNames", [])) if n.startswith("textEmb:")]

    def variant(self, blank: str) -> str:
        return {"cardid": "noid", "cardid_text": "noid_notext"}.get(blank, "")

    def rows(self, nb: dict, blank: str) -> np.ndarray:
        E, e = nb["entities"], self.e
        col = lambda n: (E[..., e[n]] > 0.5) if n in e else np.zeros(E.shape[:2], bool)   # noqa: E731
        live = nb["card_idx"] > 0
        if blank == "allid":
            return live
        if blank == "bf":
            return live & col("bf:card")
        if blank == "hand":
            return live & col("zone:hand") & col("ownerMe") & col("kind:object")
        if blank == "unseen":
            return live & col("kind:unseen")
        if blank == "legend":
            return live & (col("zone:legendZone") | col("zone:championZone"))
        if blank == "grave":
            return live & (col("zone:trash") | col("zone:banishment")) & ~col("kind:unseen")
        if blank == "board":
            return live & (col("zone:base") | col("zone:battlefield")) & col("kind:object") & ~col("bf:card")
        raise SystemExit(f"[probe] unknown blank {blank!r} (use {', '.join(BLANKS)})")

    def apply(self, nb: dict, blank: str) -> tuple[dict, int]:
        """(batch, number of entity rows changed)."""
        if blank in ("none", "cardid", "cardid_text"):
            return nb, 0
        out = dict(nb)
        if blank == "kn":
            E, G = nb["entities"].copy(), nb["global"].copy()
            n = int((np.abs(E[..., self.kn_e]).sum(-1) > 0).sum())
            E[..., self.kn_e] = 0.0
            G[:, self.kn_g] = 0.0
            out["entities"], out["global"] = E, G
            return out, n
        r = self.rows(nb, blank)
        c = nb["card_idx"].copy()
        c[r] = 1
        out["card_idx"] = c
        return out, int(r.sum())


def model_variants(model, blanker: Blanker, names: set[str]) -> dict:
    import torch
    out = {"": model}
    for v in names - {""}:
        m = copy.deepcopy(model)
        with torch.no_grad():
            m.card_emb.weight[2:] = m.card_emb.weight[1]
            if v == "noid_notext":
                if not blanker.text_cols:
                    print("[probe] the static card table has no textEmb:* columns: cardid_text is cardid here", flush=True)
                else:
                    m.card_static[:, blanker.text_cols] = 0.0
        out[v] = m
    return out


# ---------------------------------------------------------------------------------------------------------------------
# scoring
# ---------------------------------------------------------------------------------------------------------------------

def file_meta(recs: list, fi: int, fname: str, cols: Cols, seed: int) -> dict:
    n = len(recs)
    m = {"file_index": np.full(n, fi, np.int32), "game_id": np.array([int(r.game_id) for r in recs], np.int64),
         "ply": np.array([int(r.ply) for r in recs], np.int32), "opp_kind": np.array([int(r.opp_kind) for r in recs], np.int16),
         "flags": np.array([int(r.flags or 0) for r in recs], np.int32),
         "z": np.array([r.z for r in recs], np.float32), "q": np.array([r.q for r in recs], np.float32),
         "v0": np.array([r.v0 for r in recs], np.float32), "prior_kl": np.array([r.prior_kl for r in recs], np.float32)}
    info = [position_info(parse_obs(r.frame), r.z, cols) for r in recs]
    m["turn"] = np.array([i["turn"] for i in info], np.int16)
    m["seat"] = np.array([i["seat"] for i in info], np.int8)
    m["dk"] = np.array([i["dk"] for i in info], np.int16)
    m["matchup"] = np.array([i["matchup"] for i in info], np.int64)
    m["pts_first"] = np.array([i["pts"][0] for i in info], np.int16)
    m["pts_second"] = np.array([i["pts"][1] for i in info], np.int16)
    # which positions S8's thinning arms keep (abtrain.thin_records: decided from the run seed, the file name, the game id)
    for key, kp, kg in (("kept_B1", 0.5, 1.0), ("kept_B2", 1.0, 0.5)):
        try:
            kept = {id(r) for r in thin_records(recs, fname, seed, kp, kg)}
            m[key] = np.array([id(r) in kept for r in recs], bool)
        except SystemExit:
            m[key] = np.ones(n, bool)
    return m


def score_set(model, bundle: Path, cfg: dict, schema, set_name: str, spec: dict, blanks: list[str], out_dir: Path,
              name: str, batch: int = 384, log=print) -> None:
    import torch
    import torch.nn.functional as Fn

    from .model import batch_to_torch, forward_batch
    sdir = out_dir / "scores" / name
    sdir.mkdir(parents=True, exist_ok=True)
    if not spec["files"]:
        log(f"[probe] {name} {set_name}: the set has no files, nothing scored")
        return
    todo = [b for b in blanks if not (sdir / f"{set_name}.{b}.npz").exists()]
    if not todo:
        log(f"[probe] {name} {set_name}: done already")
        return
    blanker = Blanker(schema)
    models = model_variants(model, blanker, {blanker.variant(b) for b in todo})
    for m in models.values():
        m.eval()
    hide = hide_cols_of(cfg, schema)
    cols = Cols(schema.raw)
    seed = int(cfg["run"]["seed"])
    dev = torch.device("cpu")
    meta_path = out_dir / "meta" / f"{set_name}.npz"
    want_meta = not meta_path.exists()
    meta: dict[str, list] = {}
    res = {b: {k: [] for k in ("v", "ce", "top1", "multi")} for b in todo}
    changed = {b: 0 for b in todo}
    d = bundle / "shards" / spec["part"]
    t0, n_pos = time.time(), 0
    with torch.no_grad():
        for fi, fname in enumerate(spec["files"]):
            recs = read_records(d / fname, schema.schema_hash)
            if not recs:
                continue
            if want_meta:
                for k, v in file_meta(recs, fi, fname, cols, seed).items():
                    meta.setdefault(k, []).append(v)
            for i in range(0, len(recs), batch):
                nb = make_batch(recs[i:i + batch], schema.max_entities, hide)
                for b in todo:
                    xb, n_changed = blanker.apply(nb, b)
                    changed[b] += n_changed
                    t = batch_to_torch(xb, dev)
                    v, lg = forward_batch(models[blanker.variant(b)], t)
                    lp = Fn.log_softmax(lg.float(), dim=-1).masked_fill(~t["action_mask"], 0.0)
                    pi = t["pi"]
                    ce = -(pi * lp).sum(-1)
                    multi = (t["action_mask"].sum(-1) >= 2) & (pi.sum(-1) > 0)
                    top1 = (lg.float().masked_fill(~t["action_mask"], float("-inf")).argmax(-1) == pi.argmax(-1)) & multi
                    r = res[b]
                    r["v"].append(v.float().numpy()); r["ce"].append(ce.numpy()); r["top1"].append(top1.numpy()); r["multi"].append(multi.numpy())
            n_pos += len(recs)
            if (fi + 1) % 50 == 0:
                log(f"[probe] {name} {set_name}: {fi + 1}/{len(spec['files'])} files, {n_pos} positions, "
                    f"{n_pos * len(todo) / max(1e-6, time.time() - t0):.0f} forward positions/s")
    if want_meta:
        meta_path.parent.mkdir(parents=True, exist_ok=True)
        # the meta of a set is the same whichever net is scored, and several scorers may write it at once (S9,
        # 2026-12-28: three did, shared one temporary name, and the one that renamed last died before saving its scores)
        tmp = meta_path.with_name(f".{set_name}.{os.getpid()}.tmp.npz")
        np.savez_compressed(tmp, **{k: np.concatenate(v) for k, v in meta.items()})
        tmp.replace(meta_path)
    n_meta = len(np.load(meta_path)["z"])
    for b in todo:
        arr = {k: np.concatenate(v) if v else np.zeros(0, np.float32) for k, v in res[b].items()}
        if len(arr["v"]) != n_meta:
            raise SystemExit(f"[probe] {name} {set_name}.{b}: {len(arr['v'])} positions scored, the set's meta has {n_meta}")
        tmp = sdir / f".{set_name}.{b}.tmp.npz"
        np.savez_compressed(tmp, v=arr["v"].astype(np.float32), ce=arr["ce"].astype(np.float32), top1=arr["top1"].astype(bool),
                            multi=arr["multi"].astype(bool), rows_changed=np.int64(changed[b]))
        tmp.replace(sdir / f"{set_name}.{b}.npz")
    log(f"[probe] {name} {set_name}: {n_pos} positions x {len(todo)} blanks in {(time.time() - t0) / 60:.1f} min")


def cmd_score(a) -> None:
    os.environ.setdefault("CUDA_VISIBLE_DEVICES", "")
    import torch

    from .model import build_from_checkpoint
    if a.threads:
        torch.set_num_threads(int(a.threads))
    bundle = Path(a.bundle).resolve()
    out = Path(a.out).resolve() if a.out else bundle / "probe"
    cfg = json.loads((bundle / "config.json").read_text())
    schema = load_schema(bundle)
    sets = load_sets(bundle)
    ck = torch.load(a.ckpt, map_location="cpu", weights_only=False)
    if int(ck["schema_hash"]) != schema.schema_hash:
        raise SystemExit(f"[probe] {a.ckpt}: schema {ck['schema_hash']} != bundle schema {schema.schema_hash}")
    model = build_from_checkpoint(ck, schema.card_static)
    blanks = [b for b in a.blank.split(",") if b]
    for b in blanks:
        if b not in BLANKS:
            raise SystemExit(f"[probe] unknown blank {b!r} (use {', '.join(BLANKS)})")
    (out / "scores" / a.name).mkdir(parents=True, exist_ok=True)
    (out / "scores" / a.name / "ckpt.json").write_text(json.dumps({"ckpt": str(a.ckpt), "step": ck.get("step"),
                                                                    "ab": {k: v for k, v in (ck.get("ab") or {}).items() if k != "spec"}}, default=str))
    for s in a.sets.split(","):
        if s not in sets:
            raise SystemExit(f"[probe] no set {s!r} in sets.json (have {', '.join(sets)})")
        spec = sets[s]
        if a.limit_files:   # timing and smoke runs only: never on the counted bundle (the meta would be short)
            spec = {**spec, "files": spec["files"][:a.limit_files]}
        score_set(model, bundle, cfg, schema, s, spec, blanks, out, a.name, a.batch)


# ---------------------------------------------------------------------------------------------------------------------
# per-game tables
# ---------------------------------------------------------------------------------------------------------------------

def game_keys(meta) -> np.ndarray:
    """A game = one file's game id (ids repeat across files after a worker restart)."""
    return meta["file_index"].astype(np.int64) * (1 << 32) + (meta["game_id"].astype(np.int64) & 0xFFFFFFFF)


def per_game(meta, sc, sel=None) -> dict:
    """Per-game sums over the selected positions: n, z (shared; a game recorded from both seats has both signs, so
    z_first = the first player's result), sse = sum (v - z)^2, ce, top1, multi, and the first file / time."""
    key = game_keys(meta)
    sel = np.ones(len(key), bool) if sel is None else sel
    ug, inv = np.unique(key[sel], return_inverse=True)
    v, z = sc["v"][sel].astype(np.float64), meta["z"][sel].astype(np.float64)
    seat = meta["seat"][sel]
    out = {"game": ug, "n": np.bincount(inv, minlength=len(ug)),
           "sse": np.bincount(inv, (v - z) ** 2, len(ug)), "sv": np.bincount(inv, v, len(ug)), "sz": np.bincount(inv, z, len(ug)),
           "svv": np.bincount(inv, v * v, len(ug)), "szz": np.bincount(inv, z * z, len(ug)), "svz": np.bincount(inv, v * z, len(ug)),
           "ce": np.bincount(inv, sc["ce"][sel].astype(np.float64), len(ug)),
           "top1": np.bincount(inv, sc["top1"][sel].astype(np.float64), len(ug)),
           "multi": np.bincount(inv, sc["multi"][sel].astype(np.float64), len(ug))}
    zf = np.where(seat == 0, z, -z)
    out["z_first"] = np.bincount(inv, zf, len(ug)) / np.maximum(out["n"], 1)
    first = np.zeros(len(ug), np.int64)
    first[inv[::-1]] = meta["file_index"][sel][::-1]
    out["file"] = first
    return out


def cmd_pergame(a) -> None:
    bundle = Path(a.bundle).resolve()
    out = bundle / a.probe
    sets = load_sets(bundle)
    pg = out / "pergame"
    pg.mkdir(parents=True, exist_ok=True)
    n = 0
    for sdir in sorted((out / "scores").glob("*")):
        for f in sorted(sdir.glob("*.npz")):
            set_name, blank = f.name[:-4].split(".", 1)
            dst = pg / f"{sdir.name}.{set_name}.{blank}.csv"
            if dst.exists() and dst.stat().st_mtime >= f.stat().st_mtime:
                continue
            meta = np.load(out / "meta" / f"{set_name}.npz")
            sc = np.load(f)
            g = per_game(meta, sc)
            mt = np.asarray(sets[set_name]["mtime"])
            with open(dst, "w", newline="") as fh:
                w = csv.writer(fh)
                w.writerow(["game", "file_index", "file_mtime", "positions", "z_first_player", "sum_sq_err", "sum_v", "sum_z",
                            "sum_policy_ce", "top1_hits", "multi_option_positions"])
                for i in range(len(g["game"])):
                    w.writerow([int(g["game"][i]), int(g["file"][i]), f"{mt[g['file'][i]]:.0f}", int(g["n"][i]), f"{g['z_first'][i]:.0f}",
                                f"{g['sse'][i]:.6f}", f"{g['sv'][i]:.6f}", f"{g['sz'][i]:.0f}", f"{g['ce'][i]:.6f}",
                                int(g["top1"][i]), int(g["multi"][i])])
            n += 1
    print(f"[probe] pergame: {n} tables written to {pg}", flush=True)


def main(argv=None) -> None:
    argv = list(sys.argv[1:] if argv is None else argv)
    ap = argparse.ArgumentParser(prog="riftzero.probe")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("sets"); p.add_argument("--bundle", required=True)
    p = sub.add_parser("late"); p.add_argument("--bundle", required=True); p.add_argument("--run", required=True)
    p.add_argument("--shards-dir", required=True); p.add_argument("--step", default=None)
    p.add_argument("--until", default=None, help="only files written up to this unix time")
    p = sub.add_parser("score"); p.add_argument("--bundle", required=True); p.add_argument("--ckpt", required=True)
    p.add_argument("--name", required=True); p.add_argument("--sets", default="test"); p.add_argument("--blank", default="none")
    p.add_argument("--out", default=None); p.add_argument("--threads", type=int, default=0); p.add_argument("--batch", type=int, default=384)
    p.add_argument("--limit-files", type=int, default=0, help="score only the first N files of each set (timing runs; use --out)")
    p = sub.add_parser("pergame"); p.add_argument("--bundle", required=True)
    p.add_argument("--probe", default="probe", help="the probe scores' directory inside the bundle")
    a = ap.parse_args(argv)
    {"sets": cmd_sets, "late": cmd_late, "score": cmd_score, "pergame": cmd_pergame}[a.cmd](a)


if __name__ == "__main__":
    main()
