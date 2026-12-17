#!/usr/bin/env python3
"""Back-fill approximate aux labels into v1 shards (epyc-3 spec §5.1 "first test"; design B §2.1).

    PYTHONPATH=python .venv/bin/python tools/backfill-aux.py --schema runs/epyc-2/schema.json --out <dir> <shard or dir>...
    PYTHONPATH=python .venv/bin/python tools/backfill-aux.py --schema <run>/schema.json --check <v2 shard or dir>...

Writes each input shard as a shard v2 file of the same name in --out: header version 2, every record = its v1 bytes +
the 48-byte trailer (u16 trailerVersion 1, u16 nAux 6, u32 flags, u32 gameId, u16 ply, u8 oppKind, u8 turn, f32 v0,
f32 priorKL, f32 aux[6]). Flags: 1 aux valid | 4 back-filled, + 2 when the record has a policy target, + 8 when only
one seat of its game was recorded (a fixed-opponent game), + 16 when z = 0 (a timeout / draw). oppKind 255 = unknown,
v0 / priorKL NaN, ply = the position's index within its rebuilt game (recorded positions only).

Games are rebuilt per file (riftzero.score.segment_games): a shard holds whole games in order; a new game starts where
the turn falls, the winner's seat changes, the legend pair changes or a seat's points fall. Labels, from the actor's side:
  fdiff     = clip((my final - opp final) / victoryScore, -1, 1); the winner's final = victoryScore, the loser's = its
              highest recorded points (it may have scored after its last recorded position: approximate)
  pts2_*    = clip(points scored from here to the first recorded position of turn >= t + 2 (or the game's final), 4) / 4
  pts4_*    = the same to turn t + 4, clip 8, / 8
  turnsLeft = clip((last recorded turn - t) / 20, 0, 1)
Turn boundaries fall between recorded positions, so pts2 / pts4 are approximate as well (flag 4 marks every label).
`gameId` = a counter over all files of one invocation (unique within a bundle; --game-id-base offsets it).

--check compares the rebuilt labels with the exact ones of v2 shards (WP4's recordAux): share of positions whose fdiff
is within one point, and the mean absolute error per target.
"""
from __future__ import annotations

import argparse
import json
import math
import struct
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))

from riftzero.dataset import SHARD_MAGIC  # noqa: E402
from riftzero.score import TRAILER_HEAD, Cols, position_info, segment_games  # noqa: E402
from riftzero.wire import parse_obs  # noqa: E402

TRAILER_VERSION, N_AUX = 1, 6
FLAG_AUX, FLAG_PI, FLAG_BACKFILLED, FLAG_FIXED_OPP, FLAG_TIMEOUT = 1, 2, 4, 8, 16
OPP_UNKNOWN = 255


def raw_records(data: bytes) -> list[tuple[int, int, int, float, int]]:
    """(start, v1_end, end, z, nA) per record: bytes [start+4, v1_end) are the v1 body, [v1_end, end) any trailer."""
    out, off = [], 16
    while off + 4 <= len(data):
        (rec,) = struct.unpack_from("<I", data, off)
        end = off + 4 + rec
        if end > len(data):
            break
        k = off + 4
        (ob,) = struct.unpack_from("<I", data, k)
        k += 4 + ob
        z, _q, n_a = struct.unpack_from("<ffI", data, k)
        k += 12
        pi_sum = float(np.frombuffer(data, "<f4", count=n_a, offset=k).sum()) if n_a else 0.0
        k += 4 * n_a
        out.append((off, k, end, float(z), pi_sum))
        off = end
    return out


def game_labels(infos: list[dict]) -> list[np.ndarray]:
    """The six labels of every position of one rebuilt game (infos in recorded order)."""
    vs = max(1, infos[0]["vs"])
    best = [max(p["pts"][s] for p in infos) for s in (0, 1)]
    w = next((p["winner"] for p in infos if p["winner"] is not None), None)
    final = list(best)
    if w is not None:
        final[w] = max(final[w], vs)
    last_turn = max(p["turn"] for p in infos)
    out = []
    for i, p in enumerate(infos):
        me, op = p["seat"], 1 - p["seat"]
        t = p["turn"]

        def later(dt: int, s: int) -> int:
            for q in infos[i:]:
                if q["turn"] >= t + dt:
                    return q["pts"][s]
            return final[s]
        lab = np.array([
            min(1.0, max(-1.0, (final[me] - final[op]) / vs)),
            min(4, max(0, later(2, me) - p["pts"][me])) / 4,
            min(4, max(0, later(2, op) - p["pts"][op])) / 4,
            min(8, max(0, later(4, me) - p["pts"][me])) / 8,
            min(8, max(0, later(4, op) - p["pts"][op])) / 8,
            min(1.0, max(0.0, (last_turn - t) / 20)),
        ], np.float32)
        out.append(lab)
    return out


def backfill_file(src: Path, dst: Path, cols: Cols, gid0: int) -> tuple[int, int]:
    """Write `src` (v1) as a v2 shard with back-filled labels. Returns (positions, games)."""
    data = src.read_bytes()
    if len(data) < 16:
        dst.write_bytes(data)
        return 0, 0
    magic, version, shash, wid = struct.unpack_from("<4I", data, 0)
    if magic != SHARD_MAGIC:
        raise ValueError(f"{src}: not a .rfs shard")
    recs = raw_records(data)
    infos = []
    for start, v1_end, _end, z, _pi in recs:
        (ob,) = struct.unpack_from("<I", data, start + 4)
        infos.append(position_info(parse_obs(data[start + 8:start + 8 + ob]), z, cols))
    seg = segment_games(infos)
    labels: list[np.ndarray] = [None] * len(recs)   # type: ignore[list-item]
    ply: list[int] = [0] * len(recs)
    one_seat: list[bool] = [False] * len(recs)
    for g in range(seg[-1] + 1 if seg else 0):
        idx = [i for i, s in enumerate(seg) if s == g]
        labs = game_labels([infos[i] for i in idx])
        seats = {infos[i]["seat"] for i in idx}
        for k, i in enumerate(idx):
            labels[i], ply[i], one_seat[i] = labs[k], k, len(seats) == 1
    parts = [struct.pack("<4I", magic, 2, shash, wid)]
    for i, (start, v1_end, _end, z, pi_sum) in enumerate(recs):
        flags = FLAG_AUX | FLAG_BACKFILLED | (FLAG_PI if pi_sum > 0 else 0) | (FLAG_FIXED_OPP if one_seat[i] else 0) \
            | (FLAG_TIMEOUT if z == 0 else 0)
        body = data[start + 4:v1_end]
        tr = TRAILER_HEAD.pack(TRAILER_VERSION, N_AUX, flags, (gid0 + seg[i]) & 0xFFFFFFFF, min(ply[i], 0xFFFF), OPP_UNKNOWN,
                               min(infos[i]["turn"], 255), math.nan, math.nan) + labels[i].astype("<f4").tobytes()
        parts.append(struct.pack("<I", len(body) + len(tr)) + body + tr)
    tmp = dst.with_name(dst.name + ".tmp")
    tmp.write_bytes(b"".join(parts))
    tmp.replace(dst)
    return len(recs), (seg[-1] + 1) if seg else 0


def exact_labels(data: bytes) -> list[np.ndarray | None]:
    out = []
    for _start, v1_end, end, _z, _pi in raw_records(data):
        if end - v1_end >= TRAILER_HEAD.size + 4 * N_AUX:
            _tv, n_aux, flags, *_ = TRAILER_HEAD.unpack_from(data, v1_end)
            out.append(np.frombuffer(data, "<f4", count=N_AUX, offset=v1_end + TRAILER_HEAD.size).copy()
                       if flags & FLAG_AUX and not flags & FLAG_BACKFILLED else None)
        else:
            out.append(None)
    return out


def check(files: list[Path], cols: Cols, tmp_dir: Path) -> dict:
    """Rebuild the labels of v2 shards from their v1 parts and compare with the exact ones."""
    tmp_dir.mkdir(parents=True, exist_ok=True)
    errs, within, n = [], 0, 0
    for f in files:
        data = f.read_bytes()
        exact = exact_labels(data)
        # strip to v1 (header version 1, no trailers) and back-fill
        head = list(struct.unpack_from("<4I", data, 0))
        head[1] = 1
        v1 = [struct.pack("<4I", *head)]
        for start, v1_end, _end, _z, _pi in raw_records(data):
            body = data[start + 4:v1_end]
            v1.append(struct.pack("<I", len(body)) + body)
        s1, s2 = tmp_dir / f"v1-{f.name}", tmp_dir / f"bf-{f.name}"
        s1.write_bytes(b"".join(v1))
        backfill_file(s1, s2, cols, 0)
        rebuilt = exact_labels_any(s2.read_bytes())
        vs_list = victory_scores(s1.read_bytes(), cols)
        for e, r, vs in zip(exact, rebuilt, vs_list):
            if e is None:
                continue
            n += 1
            errs.append(np.abs(e - r))
            within += abs(float(e[0] - r[0])) * vs <= 1.0 + 1e-4
    if not n:
        return {"positions": 0}
    E = np.stack(errs)
    names = ("fdiff", "pts2_me", "pts2_opp", "pts4_me", "pts4_opp", "turnsLeft")
    return {"positions": n, "fdiff_within_one_point": within / n, "mae": {k: float(E[:, i].mean()) for i, k in enumerate(names)}}


def exact_labels_any(data: bytes) -> list[np.ndarray]:
    return [np.frombuffer(data, "<f4", count=N_AUX, offset=v1_end + TRAILER_HEAD.size).copy()
            for _s, v1_end, _e, _z, _pi in raw_records(data)]


def victory_scores(data: bytes, cols: Cols) -> list[int]:
    out = []
    for start, _v1, _e, z, _pi in raw_records(data):
        (ob,) = struct.unpack_from("<I", data, start + 4)
        out.append(position_info(parse_obs(data[start + 8:start + 8 + ob]), z, cols)["vs"])
    return out


def expand(paths: list[str]) -> list[Path]:
    out = []
    for p in map(Path, paths):
        out.extend(sorted(p.glob("*.rfs")) if p.is_dir() else [p])
    return out


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("inputs", nargs="+")
    ap.add_argument("--schema", required=True, help="the run's schema.json (column names)")
    ap.add_argument("--out", help="output directory (shard v2 files, same names)")
    ap.add_argument("--game-id-base", type=int, default=0)
    ap.add_argument("--check", action="store_true", help="compare rebuilt labels with the exact labels of v2 shards")
    a = ap.parse_args(argv)
    cols = Cols(json.loads(Path(a.schema).read_text()))
    files = expand(a.inputs)
    if a.check:
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            print(json.dumps(check(files, cols, Path(td)), indent=1))
        return
    if not a.out:
        raise SystemExit("--out is required")
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    gid, total = a.game_id_base, 0
    for f in files:
        n, g = backfill_file(f, out / f.name, cols, gid)
        gid += g
        total += n
    print(f"[backfill-aux] {len(files)} files, {total} positions, {gid - a.game_id_base} games -> {out}", flush=True)


if __name__ == "__main__":
    main()
