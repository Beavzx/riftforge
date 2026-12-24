"""Replay data: read .rfs shards written by the Node workers (src/ai/selfplay/shards.ts), keep a sliding window
of the most recent positions in memory, and build padded numpy minibatches. numpy only (torch not needed).

Shard file:  u32[4] header = 0x31534652 "RFS1" | version | schemaHash | workerId
Record:      u32 recBytes | u32 obsBytes | RFO1 frame | f32 z | f32 q | u32 nA | f32 pi[nA] [| trailer]
Trailer (version-2 shards, selfplay.recordAux; epyc-3 spec section 5.1), little-endian, 24 + 4 * nAux bytes:
             u16 trailerVersion (1) | u16 nAux (6) | u32 flags | u32 gameId | u16 ply | u8 oppKind | u8 turn
             | f32 v0 | f32 priorKL | f32 aux[nAux]
             flags: 1 aux labels valid, 2 policy target valid, 4 back-filled, 8 fixed-opponent game, 16 timeout.
             aux: fdiff, pts2_me, pts2_opp, pts4_me, pts4_opp, turnsLeft (AUX_NAMES). A version-1 shard (or a record
             without a trailer) reads with flags 0, so its aux labels are masked (`aux_mask` False in make_batch).
Hidden-card labels (trailerVersion 2, selfplay.recordHidden; a TRAINING TARGET only, never an input), after aux[nAux]:
             u16 nHid | u8 oppHandHidden | u8 oppFacedownHidden | nHid x (u16 cardIdx | u8 nHand | u8 nFacedown)
             the opponent's cards hidden from the actor in hand / facedown, one entry per distinct card (encoder card
             index, sorted). flags 32 (FLAG_HIDDEN) = labels valid. Kept as the raw block (Record.hid, ~4 + 4n bytes);
             make_batch(..., hid_cols=...) expands it onto the frame's opponent unseen rows (hid_targets).
"""
from __future__ import annotations

import math
import os
import shutil
import zlib
import queue
import struct
import threading
import time
from collections import deque
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .wire import parse_obs

SHARD_MAGIC = 0x31534652


# shard v2 trailer (src/ai/selfplay/shards.ts)
AUX_NAMES = ("fdiff", "pts2_me", "pts2_opp", "pts4_me", "pts4_opp", "turnsLeft")
N_AUX = len(AUX_NAMES)
OPP_KINDS = ("self", "best", "bot", "searchai")   # oppKind tag -> name (src/ai/selfplay/opponents.ts OPP_KIND_TAG)
FLAG_AUX, FLAG_POLICY, FLAG_BACKFILLED, FLAG_FIXED_OPP, FLAG_TIMEOUT, FLAG_HIDDEN = 1, 2, 4, 8, 16, 32
TRAILER_VERSION_HIDDEN = 2
# entity columns the hidden-card targets are aligned with (v1 names, present in every schema)
HID_COL_NAMES = ("kind:unseen", "ownerMe", "unseen:count")
_TRAILER_HEAD = struct.Struct("<HHIIHBBff")   # 24 bytes, then f32 aux[nAux]


@dataclass(slots=True)
class Record:
    frame: bytes      # RFO1 observation frame
    z: float          # outcome target
    q: float          # search value
    pi: np.ndarray    # policy target (nA,)
    # shard v2 trailer; the defaults are what a version-1 record reads as (no labels, unknown game)
    flags: int = 0                    # FLAG_* bits; FLAG_AUX clear = aux masked
    game_id: int = -1                 # worker id * 2**20 + the worker's game counter; unique within a shard file
    ply: int = -1                     # engine actions taken before this decision (g.actionCount)
    opp_kind: int = -1                # OPP_KINDS index (the net's opponent in this game)
    turn: int = -1                    # g.turn at this decision (clipped at 255)
    v0: float = math.nan              # raw network value of the root (before search), actor's view
    prior_kl: float = math.nan        # KL(search policy || network prior over the root options)
    aux: np.ndarray | None = None     # (nAux,) float32 labels, AUX_NAMES order; None when absent
    hid: bytes | None = None          # trailer v2 hidden-card block (u16 n | u8 hand | u8 fd | n x (u16 idx, u8, u8)); None when absent


def read_shard(path: str | Path, expect_hash: int | None = None) -> list[Record]:
    data = Path(path).read_bytes()
    if len(data) < 16:
        return []
    magic, version, shash, _wid = struct.unpack_from("<4I", data, 0)
    if magic != SHARD_MAGIC:
        raise ValueError(f"{path}: not a .rfs shard")
    if expect_hash is not None and shash != expect_hash:
        raise ValueError(f"{path}: schema hash {shash} != run schema {expect_hash} (shard from another encoder version)")
    out: list[Record] = []
    off = 16
    while off + 4 <= len(data):
        (rec,) = struct.unpack_from("<I", data, off)
        end = off + 4 + rec
        if end > len(data):
            break  # truncated tail (should not happen: shards are published by rename)
        k = off + 4
        (ob,) = struct.unpack_from("<I", data, k); k += 4
        frame = data[k:k + ob]; k += ob
        z, q, n_a = struct.unpack_from("<ffI", data, k); k += 12
        pi = np.frombuffer(data, dtype="<f4", count=n_a, offset=k).copy()
        k += 4 * n_a
        if version >= 2 and k + _TRAILER_HEAD.size <= end:
            _tv, n_aux, flags, gid, ply, okind, turn, v0, kl = _TRAILER_HEAD.unpack_from(data, k)
            k += _TRAILER_HEAD.size
            n_aux = min(n_aux, (end - k) // 4)
            aux = np.frombuffer(data, dtype="<f4", count=n_aux, offset=k).copy() if n_aux else None
            k += 4 * n_aux
            hid = None
            if _tv >= TRAILER_VERSION_HIDDEN and k + 4 <= end:
                (n_hid,) = struct.unpack_from("<H", data, k)
                if k + 4 + 4 * n_hid <= end:
                    hid = bytes(data[k:k + 4 + 4 * n_hid])
            if hid is None:
                flags &= ~FLAG_HIDDEN
            out.append(Record(frame=frame, z=z, q=q, pi=pi, flags=flags, game_id=gid, ply=ply, opp_kind=okind, turn=turn,
                              v0=v0, prior_kl=kl, aux=aux, hid=hid))
        else:
            out.append(Record(frame=frame, z=z, q=q, pi=pi))
        off = end
    return out


def _arrival(p: Path) -> tuple[float, str]:
    """Sort key for shard files in arrival order: mtime, then name (tools/make-ab-bundle.sh sorts the same way)."""
    return p.stat().st_mtime, p.name


class ReplayWindow:
    """The newest `capacity` positions from runs/<name>/shards/*.rfs (FIFO).

    Stored in a list used as a ring buffer: O(1) random access for sampling (a deque is O(n) per index, ~64 ms per
    1024-sample batch at the EPYC profile's 2M positions).
    """

    def __init__(self, shard_dir: str | Path, capacity: int, schema_hash: int | None = None, seed: int = 0,
                 preseen: set[str] | None = None, holdout_every: int = 0, holdout_keep: int = 4096,
                 frozen_dir: str | Path | None = None, holdout_after: int = 0, fresh_frac: float = 0.0, fresh_cap: int = 512,
                 per_position_cap: int = 0, held_names: set[str] | None = None):
        """`preseen`: shard names already counted before a resume — loaded into the window but not counted again.
        `holdout_every` N > 0: one new shard file in N (by a hash of its name) never enters the window; its newest
        `holdout_keep` positions are kept in `held` to measure loss on games the net was not trained on. Whole files are
        held out, not single positions: positions of one game share z, so a held-out position whose game is in the
        window would let a memorising value head look good.

        A file the hash rule picks stays out of training for good (fix of 2026-12-21). Before, `is_holdout` exempted every
        `preseen` name, so each trainer restart pushed the files held out so far into the window (found 2026-11-29,
        fixed then for the frozen set only). Now a hash-picked file enters training in one case only: it is new to the
        run and arrives before `holdout_after` positions of this process (below). `held_names` is the ledger of the
        files this run held out when they were new and has kept out ever since (train.py keeps it in the checkpoint
        state as `held_shards`): the only files that may be called unseen. A hash-picked `preseen` file that is not in
        the ledger is kept out too, but its past is unknown (a restart before the fix trained on it, or it arrived
        before `holdout_after`), so it is never added to the ledger or to `held`.

        `frozen_dir`: freeze the held-out set so every reading is on the same games. Held-out files are copied there
        until `holdout_keep` positions are collected; then a FROZEN marker is written and `held` never changes again
        (held-out files are still kept out of training). On a restart the set is reloaded from that directory.

        `holdout_after`: start holding files out only after this many new positions arrived in this process. The first
        shards after a (re)start are the workers' fastest, i.e. shortest and most lopsided, games (review 2026-11-29:
        held-out MSE read 0.51 then 0.76 as the set grew); files before that go to training as usual.

        `fresh_frac` > 0 (train.freshCheck): of the positions each refresh() adds to the window from files new to this
        process, a random `fresh_frac` (at most `fresh_cap` per refresh) are also put in `fresh`, for the trainer to
        score before its next step (a prequential check: the net has not trained on them yet). The choice uses its own
        generator, so the training sample stream (`rng`) is the same with the check on or off.

        `per_position_cap` K > 0 (train.perPositionCap, epyc-3 spec section 5.2): while the window is below `capacity`
        (the cold-start fill), no record is sampled more than K times; a draw of a record at the cap is redrawn. If
        fewer than a batch of draws are left under the cap, sample() returns None (the Prefetcher waits for new
        shards). Once the window is full the cap no longer applies. 0 (default) = off: sample() is exactly as before
        (same rng stream)."""
        self.preseen = set(preseen or ())
        # the ledger (see above): hash-picked files held out when new and never in the window since
        self.held_names: set[str] = set(held_names or ())
        self.kept_out = 0        # hash-picked files from before this process that were left out of the window
        self.holdout_after = int(holdout_after)
        self.new_positions = 0   # positions from files new to this process (not preseen)
        self.holdout_every = int(holdout_every)
        self.held: deque[Record] = deque(maxlen=int(holdout_keep))
        self.held_files = 0
        self.frozen_dir = Path(frozen_dir) if frozen_dir else None
        self.frozen = False
        # original shard names of the files copied into frozen_dir ("00012-w003-1-00042.rfs" -> "w003-1-00042.rfs"):
        # always held out, also after a restart, when they are in `preseen` (review 2026-11-29: they re-entered training)
        self.frozen_names: set[str] = set()
        if self.frozen_dir and self.frozen_dir.exists():
            for p in sorted(self.frozen_dir.glob("*.rfs"), key=lambda q: q.name):
                self.frozen_names.add(p.name.split("-", 1)[1] if "-" in p.name else p.name)
                try:
                    self.held.extend(read_shard(p, schema_hash))
                    self.held_files += 1
                except ValueError as e:
                    print(f"[dataset] frozen held-out file {p.name} skipped: {e}", flush=True)
            self.frozen = (self.frozen_dir / "FROZEN").exists()
        self.dir = Path(shard_dir)
        self.capacity = capacity
        self.schema_hash = schema_hash
        self.buf: list[Record] = []
        self._head = 0  # next slot to overwrite once full (= the oldest record)
        self.seen: set[str] = set()
        self.total_positions = 0
        self.rng = np.random.default_rng(seed)
        self.fresh_frac, self.fresh_cap = float(fresh_frac), int(fresh_cap)
        self.fresh: list[Record] = []
        self.fresh_rng = np.random.default_rng([int(seed), 0x46524553]) if self.fresh_frac > 0 else None
        self.per_position_cap = int(per_position_cap)
        # times each slot of `buf` was sampled (only kept while the cap is on); cap_redraws / cap_waits: telemetry
        self.uses = np.zeros(capacity if self.per_position_cap > 0 else 0, np.uint16)
        self.cap_redraws = 0
        self.cap_waits = 0

    def refresh(self) -> int:
        """Load shards that appeared since the last call. Returns the number of new positions."""
        if not self.dir.exists():
            return 0
        # oldest first; files with the same mtime in name order. The name makes the order total: a file's mtime is the
        # kernel's tick (1 ms on the EPYC), and files stamped in one tick used to load in the directory's own order
        # (ext4: by a hash of the name), so the window, and with it every batch, depended on which writes shared a tick
        files = sorted((p for p in self.dir.glob("*.rfs") if p.name not in self.seen), key=_arrival)
        cap_files = 4 * max(1, self.capacity // 50)
        if len(files) > cap_files:  # a big backlog (resume): only the newest files can fit in the window anyway
            for p in files[:-cap_files]:
                self.seen.add(p.name)
            files = files[-cap_files:]
        n = 0
        new_recs: list[Record] = []
        for p in files:
            self.seen.add(p.name)
            if p.name in self.frozen_names:   # already in the (reloaded) frozen held-out set: never trained on
                continue
            hashed = self.is_holdout(p.name)
            if p.name in self.held_names or (hashed and p.name in self.preseen):
                # held out by an earlier trainer process (in the ledger: kept out whatever holdout_every is now), or
                # hash-picked with an unknown past: stays out of the window for good, and is not read again
                self.kept_out += 1
                continue
            try:
                recs = read_shard(p, self.schema_hash)
            except ValueError as e:
                print(f"[dataset] skipping {p.name}: {e}", flush=True)
                continue
            if hashed and self.new_positions >= self.holdout_after:
                self.held_names.add(p.name)
                if not self.frozen:
                    self._add_held(p, recs)
                continue
            self._push(recs)
            if p.name not in self.preseen:
                n += len(recs)
                self.new_positions += len(recs)
                if self.fresh_rng is not None:
                    new_recs.extend(recs)
        self.total_positions += n
        if new_recs:
            k = min(len(new_recs), max(0, self.fresh_cap), math.ceil(self.fresh_frac * len(new_recs)))
            if k > 0:
                idx = np.sort(self.fresh_rng.choice(len(new_recs), size=k, replace=False))
                self.fresh.extend(new_recs[i] for i in idx)
        return n

    def _add_held(self, p: Path, recs: list[Record]) -> None:
        self.held.extend(recs)
        self.held_files += 1
        if not self.frozen_dir:
            return
        self.frozen_names.add(p.name)
        self.frozen_dir.mkdir(parents=True, exist_ok=True)
        # names sort in arrival order on reload: a zero-padded counter, then the original name
        shutil.copyfile(p, self.frozen_dir / f"{self.held_files:05d}-{p.name}")
        if len(self.held) >= (self.held.maxlen or 0):
            (self.frozen_dir / "FROZEN").write_text(f"{len(self.held)} positions from {self.held_files} files\n")
            self.frozen = True
            print(f"[dataset] held-out set frozen: {len(self.held)} positions from {self.held_files} files", flush=True)

    def is_holdout(self, name: str) -> bool:
        """Does the hash rule pick this file? The same answer in every trainer process: crc32(name) % holdout_every."""
        return self.holdout_every > 0 and zlib.crc32(name.encode()) % self.holdout_every == 0

    def _push(self, recs: list[Record]) -> None:
        cap = self.capacity
        for r in recs:
            if len(self.buf) < cap:
                self.buf.append(r)
            else:
                if len(self.uses):
                    self.uses[self._head] = 0
                self.buf[self._head] = r
                self._head = (self._head + 1) % cap

    def __len__(self) -> int:
        return len(self.buf)

    def sample(self, batch_size: int) -> list[Record] | None:
        """`batch_size` records drawn uniformly with replacement. With `per_position_cap` on and the window not yet
        full: None when the records still under the cap cannot fill a batch."""
        idx = self.rng.integers(0, len(self.buf), size=batch_size)
        if self.per_position_cap <= 0 or len(self.buf) >= self.capacity:
            return [self.buf[i] for i in idx]
        picked = self._capped(idx, batch_size)
        return None if picked is None else [self.buf[i] for i in picked]

    def _capped(self, idx: np.ndarray, batch_size: int) -> list[int] | None:
        """Accept draws of records below the cap (counting draws within this batch too); redraw the rest a few times,
        then fill exactly from the remaining per-record allowance. Rolls back and returns None if that is too small."""
        n, cap, uses = len(self.buf), self.per_position_cap, self.uses
        out: list[int] = []
        for _round in range(4):
            for i in idx.tolist():
                if uses[i] < cap:
                    uses[i] += 1
                    out.append(i)
            need = batch_size - len(out)
            if need == 0:
                return out
            self.cap_redraws += need
            if _round < 3:
                idx = self.rng.integers(0, n, size=need)
        left = cap - uses[:n].astype(np.int64)
        elig = np.flatnonzero(left > 0)
        if int(left[elig].sum()) < need:
            for i in out:
                uses[i] -= 1
            self.cap_waits += 1
            return None
        pool = np.repeat(elig, left[elig])
        extra = self.rng.choice(pool, size=need, replace=False)
        for i in extra.tolist():
            uses[i] += 1
            out.append(i)
        return out

    def prune_files(self, keep_files: int) -> None:
        """Delete the oldest shard files beyond `keep_files` (data is already in memory)."""
        files = sorted(self.dir.glob("*.rfs"), key=_arrival)
        for p in files[:-keep_files] if keep_files > 0 else []:
            try:
                os.remove(p)
            except OSError:
                pass


class Prefetcher:
    """Builds training minibatches on a background thread (numpy collation overlaps the GPU step).

    Sampling starts only once the window holds `min_len` positions (so the first batches aren't duplicates of the
    first shard). If the thread dies, get() raises instead of blocking forever.
    """

    def __init__(self, window: ReplayWindow, batch_size: int, max_entities: int | None, min_len: int = 1, depth: int = 4,
                 hide_cols: list[int] | None = None, hid_cols: tuple[int, int, int] | None = None, flags: bool = False):
        self.window, self.bs, self.me, self.min_len = window, batch_size, max_entities, max(1, min_len)
        self.hide_cols = list(hide_cols or [])
        self.hid_cols = hid_cols   # train.hidWeight > 0: batches carry the hidden-card targets
        self.flags = bool(flags)   # train.valueSelfPlayOnly: batches carry the records' trailer flags
        self.q: queue.Queue = queue.Queue(maxsize=depth)
        self.lock = threading.Lock()
        self.stop = False
        self.error: BaseException | None = None
        self.t = threading.Thread(target=self.run, daemon=True)
        self.t.start()

    def run(self):
        try:
            while not self.stop:
                with self.lock:
                    recs = self.window.sample(self.bs) if len(self.window) >= self.min_len else None
                if recs is None:
                    time.sleep(0.2)
                    continue
                b = make_batch(recs, self.me, self.hide_cols, self.hid_cols, flags=True) if self.flags else \
                    make_batch(recs, self.me, self.hide_cols, self.hid_cols)
                while not self.stop:
                    try:
                        self.q.put(b, timeout=0.5)
                        break
                    except queue.Full:
                        pass
        except BaseException as e:  # noqa: BLE001 — reported to the consumer by get()
            self.error = e

    def get(self, timeout: float = 1.0):
        """A batch, or None if none was ready within `timeout`. Raises if the prefetch thread died."""
        try:
            return self.q.get(timeout=timeout)
        except queue.Empty:
            if self.error is not None or not self.t.is_alive():
                raise RuntimeError(f"prefetch thread died: {self.error!r}") from self.error
            return None

    def close(self):
        self.stop = True


class BadStepGuard:
    """Counts consecutive non-finite training steps; tells the trainer to abort after `limit` in a row."""

    def __init__(self, limit: int = 10):
        self.limit, self.in_row, self.total = limit, 0, 0

    def bad(self) -> bool:
        """Record a skipped step. Returns True when the run must stop."""
        self.in_row += 1
        self.total += 1
        return self.in_row >= self.limit

    def good(self) -> None:
        self.in_row = 0


def collate(frames: list[bytes], max_entities: int | None = None) -> dict[str, np.ndarray]:
    """Pad a list of RFO1 frames into a batch (numpy). Same layout the model and the inference server use."""
    return collate_obs([parse_obs(f) for f in frames], max_entities)


def collate_obs(obs: list, max_entities: int | None = None) -> dict[str, np.ndarray]:
    """Pad parsed observations (wire.Obs) into a batch."""
    B = len(obs)
    # parse_obs shapes every array from the frame header (G, F, A, P), so shape[1] is right even for 0 rows
    G = obs[0].global_.shape[0]
    F = obs[0].entities.shape[1]
    A = obs[0].actions.shape[1]
    P = obs[0].ptr_idx.shape[1]
    nE = max(1, max(o.n_e for o in obs))
    if max_entities:
        nE = min(nE, max_entities)
    nA = max(1, max(o.n_a for o in obs))
    b = {
        "global": np.zeros((B, G), np.float32),
        "entities": np.zeros((B, nE, F), np.float32),
        "card_idx": np.zeros((B, nE), np.int64),
        "entity_mask": np.zeros((B, nE), bool),
        "actions": np.zeros((B, nA, A), np.float32),
        "action_mask": np.zeros((B, nA), bool),
        "ptr_idx": np.full((B, nA, P), -1, np.int64),
        "ptr_role": np.zeros((B, nA, P), np.int64),
        "ptr_val": np.zeros((B, nA, P), np.float32),
        "n_actions": np.zeros((B,), np.int64),
    }
    for i, o in enumerate(obs):
        e = min(o.n_e, nE)
        b["global"][i] = o.global_
        b["entities"][i, :e] = o.entities[:e]
        b["card_idx"][i, :e] = o.card_idx[:e]
        b["entity_mask"][i, :e] = True
        a = o.n_a
        b["actions"][i, :a] = o.actions
        b["action_mask"][i, :a] = True
        pi = o.ptr_idx.astype(np.int64)
        pi[pi >= e] = -1  # pointers into truncated rows become "unknown"
        b["ptr_idx"][i, :a] = pi
        b["ptr_role"][i, :a] = o.ptr_role
        b["ptr_val"][i, :a] = o.ptr_val
        b["n_actions"][i] = a
    return b


def hide_option_rows(b: dict[str, np.ndarray], pi: np.ndarray, cols: list[int]) -> None:
    """Drop options whose action row sets any of `cols` (e.g. the bare rune abilities) from a batch, in place: they
    leave `action_mask` (so the policy never puts mass on them) and `pi` is renormalised over the rest. A position
    whose options are all hidden is left unchanged; one whose whole target was on hidden options keeps an all-zero `pi`
    (no policy loss). Used for shards recorded before the self-play filter existed (docs/ai/selfplay-action-filters.md)."""
    if not cols:
        return
    m = b["action_mask"]
    hid = (b["actions"][..., cols] > 0.5).any(-1) & m
    keep = m & ~hid
    rows = hid.any(-1) & keep.any(-1)
    if not rows.any():
        return
    m[rows] = keep[rows]
    sub = pi[rows] * keep[rows]
    tot = sub.sum(-1, keepdims=True)
    pi[rows] = np.where(tot > 0, sub / np.maximum(tot, 1e-12), 0.0)


def make_batch(records: list[Record], max_entities: int | None = None, hide_cols: list[int] | None = None,
               hid_cols: tuple[int, int, int] | None = None, flags: bool = False) -> dict[str, np.ndarray]:
    """Padded numpy batch. `hid_cols` (the entity columns HID_COL_NAMES, train.hidWeight > 0 or a hidden-card readout)
    adds the hidden-card targets (hid_targets); `flags` (train.valueSelfPlayOnly) adds the records' shard v2 trailer
    flags (B,) int64, 0 for a version-1 record. Without them the batch is exactly as before."""
    b = collate([r.frame for r in records], max_entities)
    nA = b["actions"].shape[1]
    pi = np.zeros((len(records), nA), np.float32)
    for i, r in enumerate(records):
        pi[i, : r.pi.shape[0]] = r.pi
    hide_option_rows(b, pi, hide_cols or [])
    b["pi"] = pi
    b["z"] = np.array([r.z for r in records], np.float32)
    b["q"] = np.array([r.q for r in records], np.float32)
    aux, aux_mask = aux_targets(records)
    b["aux"] = aux
    b["aux_mask"] = aux_mask
    if hid_cols is not None:
        b.update(hid_targets(records, b, hid_cols))
    if flags:
        b["flags"] = np.array([int(r.flags or 0) for r in records], np.int64)
    return b


def hid_cols_of(schema) -> tuple[int, int, int]:
    """Entity columns (kind:unseen, ownerMe, unseen:count) of a run schema, for make_batch(hid_cols=...)."""
    return tuple(schema.index("entity", n) for n in HID_COL_NAMES)  # type: ignore[return-value]


def hid_label_counts(rec: Record) -> dict[int, tuple[int, int]] | None:
    """cardIdx -> (nHand, nFacedown) of a record's hidden-card label, or None when it has none (FLAG_HIDDEN clear)."""
    if not (rec.flags & FLAG_HIDDEN) or rec.hid is None:
        return None
    (n,) = struct.unpack_from("<H", rec.hid, 0)
    a = np.frombuffer(rec.hid, dtype=np.uint8, count=4 * n, offset=4).reshape(n, 4) if n else np.zeros((0, 4), np.uint8)
    idx = a[:, 0].astype(np.int64) | (a[:, 1].astype(np.int64) << 8)
    return {int(i): (int(h), int(f)) for i, h, f in zip(idx, a[:, 2], a[:, 3])}


def hid_targets(records: list[Record], b: dict[str, np.ndarray], cols: tuple[int, int, int]) -> dict[str, np.ndarray]:
    """Hidden-card targets aligned to the frame's entity rows (epyc-3 hidden-card head; training target only).

    A row is a target row when it is an opponent unseen row (kind:unseen = 1, ownerMe = 0, inside entity_mask) of a
    record whose label is valid. Per target row: hid (2,) = the true (nHand, nFacedown) of that card (matched by the row's
    card index; 0 when the label has no entry), hid_n = n' = round(unseen:count x 3) (the encoder writes min(n, 3) / 3,
    so n' is the number of unseen copies, capped at 3). hid_rowmask (B, E) marks target rows, hid_mask (B,) records with
    a valid label."""
    E = b["entities"]
    B, nE = E.shape[0], E.shape[1]
    c_kind, c_own, c_cnt = cols
    rows = (E[..., c_kind] > 0.5) & (E[..., c_own] < 0.5) & b["entity_mask"]
    hid = np.zeros((B, nE, 2), np.float32)
    hid_n = np.zeros((B, nE), np.float32)
    rowmask = np.zeros((B, nE), bool)
    mask = np.zeros((B,), bool)
    for i, r in enumerate(records):
        lab = hid_label_counts(r)
        if lab is None:
            continue
        mask[i] = True
        for j in np.flatnonzero(rows[i]):
            rowmask[i, j] = True
            hid_n[i, j] = float(np.rint(E[i, j, c_cnt] * 3.0))
            h = lab.get(int(b["card_idx"][i, j]))
            if h is not None:
                hid[i, j, 0], hid[i, j, 1] = h
    return {"hid": hid, "hid_n": hid_n, "hid_rowmask": rowmask, "hid_mask": mask}


def aux_targets(records: list[Record]) -> tuple[np.ndarray, np.ndarray]:
    """Auxiliary value labels (B, N_AUX) float32 in AUX_NAMES order, and their mask (B,) bool: True only for records
    whose trailer has FLAG_AUX. Masked rows are zeros (version-1 records, back-fills without labels)."""
    aux = np.zeros((len(records), N_AUX), np.float32)
    mask = np.zeros((len(records),), bool)
    for i, r in enumerate(records):
        if r.flags & FLAG_AUX and r.aux is not None:
            k = min(N_AUX, r.aux.shape[0])
            aux[i, :k] = r.aux[:k]
            mask[i] = True
    return aux, mask
