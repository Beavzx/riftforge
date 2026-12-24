"""The hold-out leak (strategy review 2026-12-21, finding 3): files the hash rule picks (crc32(name) % train.holdoutEvery
== 0) were pushed into the replay window by every trainer restart, because dataset.ReplayWindow.is_holdout exempted
every `preseen` name. Only the frozen set had been fixed (2026-11-29).

- the window: a hash-picked file from before a restart never enters training again; the ledger (`held_names`) lists
  exactly the files held out when new and kept out since; a run that resumes with a frozen set and no ledger (epyc-3 at
  its first restart with this fix) keeps its frozen set and keeps the hash-picked files on disk out;
- the trainer: the ledger lives in the checkpoint state (`held_shards`, stamped `held_shards_at`), survives real
  restarts of riftzero.train.main, and is dropped when a trainer without it has trained in between;
- tools/make-ab-bundle.sh: a hash-picked file is test data only if the ledger vouches for it, or it was written after
  the last trainer start plus the margin (never one that was on disk at a trainer start).
Synthetic schema and shards, CPU only."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
import zlib
from pathlib import Path

import numpy as np
import pytest

torch = pytest.importorskip("torch")

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import test_train_options as T  # noqa: E402
from test_riftzero import _write_shard  # noqa: E402
from riftzero.dataset import ReplayWindow, read_shard  # noqa: E402

EVERY = 4


def picked(name: str, every: int = EVERY) -> bool:
    return zlib.crc32(name.encode()) % every == 0


def write_files(d: Path, names: list[str], t0: float) -> None:
    """Five positions per file, z = the file's number / 1000 (so a window's contents name their files), mtimes in order."""
    d.mkdir(exist_ok=True)
    for nm in names:
        k = int(nm[1:4])
        _write_shard(d / nm, 5, k / 1000)
        os.utime(d / nm, (t0 + k, t0 + k))


def in_window(w: ReplayWindow) -> set[int]:
    return {round(r.z * 1000) for r in w.buf}


def num(names) -> set[int]:
    return {int(nm[1:4]) for nm in names}


def restart(d: Path, prev: ReplayWindow, **kw) -> ReplayWindow:
    """What the trainer does at a restart: a new window with the last one's seen list and ledger."""
    return ReplayWindow(d, 10_000, 7, holdout_every=EVERY, preseen=set(prev.seen), held_names=set(prev.held_names), **kw)


def test_hash_picked_files_stay_out_across_restarts(tmp_path):
    d = tmp_path / "shards"
    names = [f"w{i:03d}-1-00000.rfs" for i in range(120)]
    hashed = {nm for nm in names if picked(nm)}
    assert 20 <= len(hashed) <= 40
    # process 1: files 0-39; it holds files out only after its first 50 positions (holdout_after), as the live run does
    write_files(d, names[:40], 1_000_000)
    w1 = ReplayWindow(d, 10_000, 7, holdout_every=EVERY, holdout_after=50)
    w1.refresh()
    warm1 = {nm for nm in names[:10] if nm in hashed}                 # hash-picked, arrived in the warm-up: trained on
    assert warm1 and num(warm1) <= in_window(w1)
    held1 = (hashed & set(names[:40])) - warm1
    assert held1 and w1.held_names == held1 and not num(held1) & in_window(w1)
    # process 2 (a restart): files 40-79 arrive
    write_files(d, names[40:80], 1_000_000)
    w2 = restart(d, w1, holdout_after=50)
    w2.refresh()
    # the leak: before the fix every hash-picked file of process 1 was in this window
    assert not num(hashed & set(names[:40])) & in_window(w2)
    assert num(set(names[:40]) - hashed) <= in_window(w2)             # every other old file is back in the window
    warm2 = {nm for nm in names[40:50] if nm in hashed}               # new to the run, in process 2's warm-up
    assert warm2 and num(warm2) <= in_window(w2)
    held2 = (hashed & set(names[40:80])) - warm2
    assert w2.held_names == held1 | held2                             # the ledger carries over and grows
    assert w2.kept_out == len(hashed & set(names[:40]))
    assert len(w2.held) == 5 * len(held2)                             # `held` only ever gets files new to this process
    # process 3: nothing held out so far has ever been in a window, and the ledger says exactly that
    write_files(d, names[80:], 1_000_000)
    w3 = restart(d, w2, holdout_after=50)
    w3.refresh()
    ever_trained = in_window(w1) | in_window(w2) | in_window(w3)
    assert not num(w3.held_names) & ever_trained
    assert not num(hashed & set(names[:80])) & in_window(w3)
    # a hash-picked file that was trained on in a warm-up is kept out afterwards, but never vouched for
    assert not (warm1 | warm2) & w3.held_names and not num(warm1 | warm2) & in_window(w3)
    assert num(warm1 | warm2) <= ever_trained


def test_ledger_files_stay_out_when_the_rule_changes(tmp_path):
    """A file in the ledger is kept out even if train.holdoutEvery changes (another modulus picks other files)."""
    d = tmp_path / "shards"
    names = [f"w{i:03d}-1-00000.rfs" for i in range(40)]
    write_files(d, names, 1_000_000)
    w1 = ReplayWindow(d, 10_000, 7, holdout_every=EVERY)
    w1.refresh()
    w2 = ReplayWindow(d, 10_000, 7, holdout_every=7, preseen=set(w1.seen), held_names=set(w1.held_names))
    w2.refresh()
    assert w1.held_names and not num(w1.held_names) & in_window(w2)
    assert w2.held_names == w1.held_names


def test_resume_with_a_frozen_set_and_no_ledger(tmp_path):
    """epyc-3 at its first restart with the fix: a frozen held-out set on disk, a seen list, no ledger. The frozen set is
    reloaded unchanged; hash-picked files already seen stay out of training but are not vouched for; new files are
    held out and vouched for as usual."""
    d, fz = tmp_path / "shards", tmp_path / "holdout"
    names = [f"w{i:03d}-1-00000.rfs" for i in range(100)]
    hashed = {nm for nm in names if picked(nm)}
    write_files(d, names[:60], 1_000_000)
    w1 = ReplayWindow(d, 10_000, 7, holdout_every=EVERY, holdout_keep=15, frozen_dir=fz)
    w1.refresh()
    assert w1.frozen and (fz / "FROZEN").exists()
    frozen_set = [(r.z, r.frame) for r in w1.held]
    frozen_names = set(w1.frozen_names)
    frozen_files = sorted(p.name for p in fz.iterdir())
    write_files(d, names[60:], 1_000_000)
    # the old trainer's checkpoint: seen_shards only
    w2 = ReplayWindow(d, 10_000, 7, holdout_every=EVERY, holdout_keep=15, frozen_dir=fz, preseen=set(w1.seen))
    w2.refresh()
    assert w2.frozen and [(r.z, r.frame) for r in w2.held] == frozen_set and w2.frozen_names == frozen_names
    old_hashed = hashed & set(names[:60])
    assert not num(old_hashed) & in_window(w2)                      # before the fix: all but the frozen files came back
    assert w2.kept_out == len(old_hashed - frozen_names)
    assert w2.held_names == hashed & set(names[60:])                # only what this process held out itself
    assert in_window(w2) == num(set(names) - hashed)
    assert sorted(p.name for p in fz.iterdir()) == frozen_files       # nothing added to or taken from holdout/


def test_holdout_off_is_unchanged(tmp_path):
    d = tmp_path / "shards"
    names = [f"w{i:03d}-1-00000.rfs" for i in range(30)]
    write_files(d, names, 1_000_000)
    w = ReplayWindow(d, 10_000, 7, preseen=set(names[:10]))
    assert w.refresh() == 5 * 20 and len(w) == 5 * 30 and not w.held_names and w.kept_out == 0


# ---------------------------------------------------------------------------------------------------------------------
# the trainer across real restarts
# ---------------------------------------------------------------------------------------------------------------------

def _frames(path: Path) -> set[bytes]:
    return {r.frame for r in read_shard(path)}


def _run(rd: Path, monkeypatch, steps: int = 3) -> ReplayWindow:
    """Run the real trainer for a few steps and return the replay window it built."""
    from riftzero import train
    got = []
    real = train.make_window

    def spy(*a, **kw):
        got.append(real(*a, **kw))
        return got[-1]
    monkeypatch.setattr(train, "make_window", spy)
    T.run_trainer(rd, steps)
    monkeypatch.setattr(train, "make_window", real)
    return got[0]


def _files_in(w: ReplayWindow, rd: Path) -> set[str]:
    have = {r.frame for r in w.buf}
    return {p.name for p in (rd / "shards").glob("*.rfs") if _frames(p) & have}


def _add_shards(rd: Path, first: int, n: int, seed: int) -> list[str]:
    rng = np.random.default_rng(seed)
    out = []
    for i in range(first, first + n):
        T._shard(rd / "shards" / f"w000-1-{i:05d}.rfs", 30, rng)
        out.append(f"w000-1-{i:05d}.rfs")
    return out


def test_trainer_keeps_held_out_files_out_across_restarts(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    rd = T.make_run(tmp_path, "run", {"holdoutEvery": 3, "holdoutAfterPositions": 300})
    first = sorted(p.name for p in (rd / "shards").glob("*.rfs"))
    hashed1 = {n for n in first if picked(n, 3)}
    w1 = _run(rd, monkeypatch)
    st1 = T.ck(rd)["state"]
    trained1 = _files_in(w1, rd)
    assert st1["held_shards"] == sorted(w1.held_names) and st1["held_shards_at"] == st1["samples"] > 0
    warm = hashed1 & trained1                       # the first 300 positions (10 files) are trained on whatever their hash
    assert warm and set(st1["held_shards"]) == hashed1 - warm and not set(st1["held_shards"]) & trained1
    # restart 1, with new files
    new = _add_shards(rd, 60, 30, seed=8)
    capsys.readouterr()
    w2 = _run(rd, monkeypatch)
    out = capsys.readouterr().out
    assert f"hold-out: {len(hashed1)} hash-picked shard files from before this start stay out of training" in out
    trained2 = _files_in(w2, rd)
    assert not hashed1 & trained2                   # the leak: all of hashed1 was in this window before the fix
    assert (set(first) - hashed1) <= trained2
    st2 = T.ck(rd)["state"]
    assert set(st1["held_shards"]) <= set(st2["held_shards"]) and st2["held_shards_at"] == st2["samples"] > st1["samples"]
    assert not set(st2["held_shards"]) & (trained1 | trained2)
    assert set(st2["held_shards"]) - set(st1["held_shards"]) <= {n for n in new if picked(n, 3)}
    # restart 2: every hash-picked file on disk is from before this start, so none is in the window
    w3 = _run(rd, monkeypatch)
    trained3 = _files_in(w3, rd)
    assert trained3 and not {n for n in first + new if picked(n, 3)} & trained3
    st3 = T.ck(rd)["state"]
    assert st3["held_shards"] == st2["held_shards"] and not set(st3["held_shards"]) & (trained1 | trained2 | trained3)


def test_ledger_is_dropped_after_a_trainer_without_it(tmp_path, monkeypatch, capsys):
    """A code rollback: the old trainer keeps `held_shards` in the state untouched, trains on (its restart pushed those
    files into its window), and saves. The stamp no longer matches: the next trainer must not vouch for them."""
    from riftzero.train import held_ledger
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    rd = T.make_run(tmp_path, "run", {"holdoutEvery": 3})
    _run(rd, monkeypatch)
    st = T.ck(rd)["state"]
    assert held_ledger(st) == set(st["held_shards"]) and st["held_shards"]
    # the old trainer's checkpoint: same keys, more samples
    c = T.ck(rd)
    c["state"]["samples"] += 320
    torch.save(c, rd / "ckpt" / "latest.pt")
    assert held_ledger(T.ck(rd)["state"]) is None
    old = set(st["held_shards"])
    new = _add_shards(rd, 60, 12, seed=9)
    capsys.readouterr()
    w = _run(rd, monkeypatch)
    assert "hold-out ledger dropped" in capsys.readouterr().out
    st2 = T.ck(rd)["state"]
    assert not old & set(st2["held_shards"])                       # no longer vouched for ...
    assert not old & _files_in(w, rd)                              # ... and still kept out of training
    assert set(st2["held_shards"]) == {n for n in new if picked(n, 3)} and st2["held_shards_at"] == st2["samples"]


def test_no_ledger_keys_without_a_holdout(tmp_path, monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    rd = T.make_run(tmp_path, "run", {"holdoutEvery": 0})
    _run(rd, monkeypatch)
    st = T.ck(rd)["state"]
    assert "held_shards" not in st and "held_shards_at" not in st


# ---------------------------------------------------------------------------------------------------------------------
# tools/make-ab-bundle.sh
# ---------------------------------------------------------------------------------------------------------------------

def _fake_run(tmp_path: Path, starts_h: list[float], state: dict | None):
    """A run directory with one shard file every 30 minutes over the last 12 h (the newest now), checkpoints 5.2 h, 2.2 h
    and 0 h old, trainer starts `starts_h` hours ago, and `state` as the newest checkpoint's state."""
    import test_train_epyc3 as E
    from riftzero.config import DEFAULTS, deep_merge
    run = tmp_path / "runs" / "fake"
    for sub in ("ckpt", "shards", "logs"):
        (run / sub).mkdir(parents=True)
    E.write_schema(run)
    for f in ("resolved.json", "card_index.json"):
        (run / f).write_text("{}")
    (run / "config.json").write_text(json.dumps(deep_merge(DEFAULTS, {"train": {"holdoutEvery": 2}})))
    now = time.time()
    (run / "logs" / "trainer.log").write_text("".join(
        f"===== start {time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(now - h * 3600))}: x\n[train] ...\n" for h in starts_h))
    rng = np.random.default_rng(0)
    names = []
    for i in range(24):
        n = f"w00{i % 3}-1-{i:05d}.rfs"
        E.write_shard(run / "shards" / n, [r for g in E.make_games(rng, 1) for r in E.game_records(rng, g)])
        t = now - (23 - i) * 1800
        os.utime(run / "shards" / n, (t, t))
        names.append((n, t))
    for step, age_h in ((100, 5.2), (200, 2.2), (300, 0.0)):
        torch.save({"step": step, "model": {}, **({"state": state} if state is not None and step == 300 else {})},
                   run / "ckpt" / f"step_{step}.pt")
        t = now - age_h * 3600
        os.utime(run / "ckpt" / f"step_{step}.pt", (t, t))
    return run, names, now


def _bundle(run: Path, out: Path) -> dict:
    # the script reads the ledger with torch: it gets this test's interpreter, not whatever the checkout has (a git
    # worktree without a .venv link fell back to the system python3, which has no torch, and the ledger was ignored)
    r = subprocess.run(["bash", str(ROOT / "tools" / "make-ab-bundle.sh"), str(run), "--train-hours", "2", "--pre-hours", "2",
                        "--out", str(out), "--no-tar", "--start-margin-hours", "1"], capture_output=True, text=True, cwd=ROOT,
                       env={**os.environ, "RIFTFORGE_PYTHON": sys.executable})
    assert r.returncode == 0, r.stdout + r.stderr
    man = json.loads((out / "ab-fake-300" / "manifest.json").read_text())
    man["stdout"] = r.stdout
    return man


@pytest.mark.skipif(shutil.which("bash") is None, reason="needs bash")
def test_bundle_skips_files_on_disk_at_a_trainer_start(tmp_path):
    """No ledger (a run from before the fix): a hash-picked file is unseen only if it was written after the last trainer
    start plus the margin. Before, only the margin after each start was excluded, so every file from before the restart 4
    hours ago passed as unseen although that restart had pushed it into the window."""
    run, names, now = _fake_run(tmp_path, [30, 3.4], None)
    man = _bundle(run, tmp_path / "out")
    hashed = {n for n, _ in names if picked(n, 2)}
    test = set(man["files"]["test"])
    want = {n for n, t in names if n in hashed and t >= now - 2.4 * 3600}        # last start 3.4 h ago + 1 h margin
    assert test == want and len(want) >= 2
    on_disk_at_start = {n for n, t in names if n in hashed and t < now - 3.4 * 3600}
    assert len(on_disk_at_start) >= 5 and not on_disk_at_start & test
    # ... they stay training data, by their time (the pre-window is the 2 h before the checkpoint that is 2.2 h old)
    in_pre = {n for n, t in names if n in on_disk_at_start and now - 4.2 * 3600 < t}
    assert in_pre and in_pre <= set(man["files"]["pre"])
    assert man["holdout_ledger"] is None and "no hold-out ledger" in man["stdout"]


@pytest.mark.skipif(shutil.which("bash") is None, reason="needs bash")
def test_bundle_trusts_the_ledger_and_only_a_valid_one(tmp_path):
    run, names, now = _fake_run(tmp_path / "a", [30, 3.4], None)
    hashed = sorted(n for n, _ in names if picked(n, 2))
    vouched = [n for n, t in names if n in hashed and t < now - 3.4 * 3600][-3:]  # held out before the restart 3.4 h ago
    assert len(vouched) == 3
    by_time = {n for n, t in names if n in hashed and t >= now - 2.4 * 3600}
    # a valid ledger in the live checkpoint: its files are test data although they were on disk at the last start
    run, names, now = _fake_run(tmp_path / "b", [30, 3.4], {"samples": 640, "held_shards": vouched, "held_shards_at": 640})
    man = _bundle(run, tmp_path / "out-b")
    assert set(man["files"]["test"]) == by_time | set(vouched)
    assert man["holdout_ledger"] == 3 and man["test_from_ledger"] == 3
    assert not set(vouched) & (set(man["files"]["train"]) | set(man["files"]["pre"]))
    # a stale stamp (a trainer without the ledger trained after it was written): the ledger is ignored
    run, names, now = _fake_run(tmp_path / "c", [30, 3.4], {"samples": 960, "held_shards": vouched, "held_shards_at": 640})
    man = _bundle(run, tmp_path / "out-c")
    assert set(man["files"]["test"]) == by_time and man["holdout_ledger"] is None
