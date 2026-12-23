"""tools/state.py: docs/STATE.md is regenerated from a fixture run and compared with the page kept next to it.

The fixture (python/tests/fixtures/state/) is a small run directory (status.json, config.json, resolved.json,
metrics.jsonl, events.jsonl with a torn last line, five eval files of which three carry a panel), a thermal log, an
evidence folder, a ledger and a canned answer for the git part. The page it must give is STATE.expected.md; after an
intended change to the page, rewrite it with STATE_FIXTURE_UPDATE=1 and read the diff.

The other tests check the figures on the page against arithmetic done here from the raw fixture files, the git part
on a throwaway repository, the 150-line cap, missing files, and that the real docs/open-findings.md parses.
"""
import importlib.util
import json
import os
import re
import subprocess
import tempfile
import unittest
from datetime import date, datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location("state_tool", ROOT / "tools" / "state.py")
state = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(state)

FIX = Path(__file__).resolve().parent / "fixtures" / "state"
RUN = FIX / "run"
NOW = datetime(2027, 1, 10, 12, 0, tzinfo=timezone.utc).timestamp()
GIT = json.loads((FIX / "git.json").read_text())


def page(**kw) -> str:
    args = dict(run_dir=RUN, repo=ROOT, now=NOW, evidence_root=FIX / "evidence", home=None,
                thermal_log=FIX / "thermal-guard.log", findings_path=FIX / "open-findings.md", git=GIT)
    args.update(kw)
    return state.build(**args)


def raw_tally(steps, opp):
    """W, L, D of one opponent over the named eval files, straight from the files."""
    w = l = d = 0
    for s in steps:
        e = json.loads((RUN / "eval" / f"step-{s}.json").read_text())
        for r in e["results"]:
            if r["opponent"] == opp:
                for g in r["perGame"]:
                    w += g["result"] == "W"
                    l += g["result"] == "L"
                    d += g["result"] == "D"
    return w, l, d


class TestStatePage(unittest.TestCase):
    def test_fixture_page(self):
        text = page()
        exp = FIX / "STATE.expected.md"
        if os.environ.get("STATE_FIXTURE_UPDATE"):
            exp.write_text(text)
        self.assertEqual(text, exp.read_text())

    def test_same_input_same_page(self):
        self.assertEqual(page(), page())

    def test_line_cap(self):
        self.assertLessEqual(page().count("\n"), state.MAX_LINES)
        # a run with many markers, many branches and many evidence folders still fits, with every section present
        big = dict(GIT)
        big["branches"] = [dict(GIT["branches"][0], name=f"feat/b{i}") for i in range(60)]
        big["older"] = [f"old/b{i}" for i in range(80)]
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            run = td / "run"
            run.mkdir()
            for f in ("status.json", "config.json", "resolved.json", "metrics.jsonl"):
                (run / f).write_text((RUN / f).read_text())
            (run / "eval").mkdir()
            for f in (RUN / "eval").iterdir():
                (run / "eval" / f.name).write_text(f.read_text())
            with (run / "events.jsonl").open("w") as f:
                for i in range(40):
                    f.write(json.dumps({"t": NOW - 1e6 + i, "step": i * 10, "label": "marker " + "x" * 400, "kind": "change"}) + "\n")
            for i in range(45):
                (td / "evidence" / f"2027-01-{i % 28 + 1:02d}" / f"job-{i}").mkdir(parents=True)
            text = page(run_dir=run, evidence_root=td / "evidence", git=big)
        self.assertLessEqual(text.count("\n"), state.MAX_LINES)
        for h in ("## 1.", "## 2.", "## 3.", "## 4.", "## 5.", "## 6.", "## 7."):
            self.assertIn("\n" + h, text)
        self.assertNotIn("(cut at", text)
        self.assertIn("… 46 more", text)          # 60 branches, 14 shown
        self.assertIn("and 33 older", text)       # 45 job folders, 12 shown

    def test_rulers_match_the_files(self):
        text = page()
        # newest window: from the newest line of events.jsonl (step 3,000) on: three evals
        for opp, steps in (("panel", (3000, 3500, 4000)), ("epyc2", (3000, 3500, 4000)), ("searchai:strong", (3000, 3500, 4000))):
            w, l, d = raw_tally(steps, opp)
            games = w + l + d
            row = next(ln for ln in text.splitlines() if ln.startswith(f"| `{opp}` |") and "steps 3,000 to 4,000, 3 evals" in ln)
            cells = [c.strip() for c in row.strip("|").split("|")]
            self.assertEqual(cells[3], str(games))
            self.assertEqual(cells[4], f"{w}-{l}" + (f"-{d}" if d else ""))
            self.assertEqual(cells[5], f"{100 * (w + d / 2) / games:.1f}%")
        # three evals are fewer than MIN_WINDOW_EVALS, so the window before it (steps 2,000 to 3,000) is given too,
        # for the opponent that was played in it; the panel was not
        w, l, d = raw_tally((2500,), "epyc2")
        row = next(ln for ln in text.splitlines() if ln.startswith("| `epyc2` |") and "steps 2,500 to 2,500, 1 eval," in ln)
        self.assertIn(f"| {w + l + d} | {w}-{l}" + (f"-{d}" if d else "") + " |", row)
        self.assertFalse([ln for ln in text.splitlines() if ln.startswith("| `panel` |") and "2,500" in ln])
        # evals before step 2,000 are in neither window
        self.assertNotIn("1,500", text)

    def test_windows(self):
        ev = lambda *steps: [{"step": s} for s in steps]      # noqa: E731
        marks = lambda *steps: [{"step": s} for s in steps]   # noqa: E731
        w = state.windows(ev(100, 200, 300, 400, 500), marks(0, 150))
        self.assertEqual([(x["from"], [e["step"] for e in x["evals"]]) for x in w], [(150, [200, 300, 400, 500])])
        w = state.windows(ev(100, 200, 300, 400, 500), marks(0, 150, 450))
        self.assertEqual([(x["from"], [e["step"] for e in x["evals"]]) for x in w], [(450, [500]), (150, [200, 300, 400])])
        # a marker newer than the newest eval does not start a window yet; two markers with no eval between are skipped
        w = state.windows(ev(100, 200), marks(120, 130, 900))
        self.assertEqual([(x["from"], [e["step"] for e in x["evals"]]) for x in w], [(130, [200]), (0, [100])])
        # a line at the newest eval's own step: by time. A restart at step 500 after the eval at 500 leaves that eval
        # in the window before; an eval that ran after the line is in the new window
        e5 = [{"step": 400, "t": 40.0}, {"step": 500, "t": 50.0}]
        w = state.windows(e5, [{"step": 0, "t": 1.0}, {"step": 500, "t": 60.0}])
        self.assertEqual([(x["from"], [e["step"] for e in x["evals"]]) for x in w], [(0, [400, 500])])
        w = state.windows(e5, [{"step": 0, "t": 1.0}, {"step": 500, "t": 45.0}])
        self.assertEqual([(x["from"], [e["step"] for e in x["evals"]]) for x in w], [(500, [500]), (0, [400])])
        # a start line and its change marker at one step: the later of the two is the cut
        w = state.windows(e5, [{"step": 500, "t": 45.0}, {"step": 500, "t": 55.0}])
        self.assertEqual([(x["from"], [e["step"] for e in x["evals"]]) for x in w], [(0, [400, 500])])
        self.assertEqual(state.windows([], marks(0)), [])
        self.assertEqual([(x["from"], len(x["evals"])) for x in state.windows(ev(5, 6), [])], [(0, 2)])

    def test_tally(self):
        ev = [{"opponents": {"panel": {"wins": 3, "losses": 1, "draws": 2, "errors": 0, "schedule": "panel",
                                       "games": [("a", 1, "W"), ("a", 0, "W"), ("b", 1, "W"), ("b", 0, "L"), ("a", 1, "D"), ("b", 0, "D")]}}},
              {"opponents": {"other": {"wins": 9, "losses": 0, "draws": 0, "errors": 0, "schedule": "fixed", "games": []}}}]
        t = state.tally(ev, "panel")
        self.assertEqual((t["evals"], t["games"], t["wins"], t["losses"], t["draws"]), (1, 6, 3, 1, 2))
        self.assertAlmostEqual(t["score"], 4 / 6)                 # a draw is half a win
        self.assertEqual(t["byDeck"], {"a": [2, 0, 1], "b": [1, 1, 1]})
        self.assertEqual((t["first"], t["second"]), ([2, 0, 1], [1, 1, 1]))     # first == 1: the net went first
        lo, hi = state.wilson(0.5, 100)
        self.assertAlmostEqual(lo, 0.4038, places=3)
        self.assertAlmostEqual(hi, 0.5962, places=3)
        self.assertIsNone(state.tally(ev, "nobody"))

    def test_readings_and_rates(self):
        m = state._jsonl(RUN / "metrics.jsonl")
        r = state.readings(m, "fresh_v_mse", 3000, state.FRESH)       # checkpoints at 3,000 3,250 3,500 3,750 4,000
        self.assertEqual((r["n"], r["fromStep"], r["toStep"]), (5, 3000, 4000))
        self.assertAlmostEqual(r["mean"], (0.596 + 0.594 + 0.592 + 0.600 + 0.598) / 5)
        self.assertEqual((r["min"], r["max"], r["last"]), (0.592, 0.600, 0.598))
        self.assertIsNone(state.readings(m, "no_such_key", 0))
        # the hold-out value error repeats a value from one checkpoint to the next (0.550, 0.551, 0.552, 0.550, 0.551):
        # the keys logged with it mark each checkpoint as its own reading
        self.assertEqual(state.readings(m, "held_v_mse", 3000, state.HELD)["n"], 5)
        # two checkpoints with the same value are two readings, not one
        same = [{"step": s, "fresh_v_mse": 0.5, "fresh_pi_ce": 0.7, "fresh_n": 100 + s // 250} for s in (0, 50, 250, 300)]
        self.assertEqual(state.readings(same, "fresh_v_mse", 0, state.FRESH)["n"], 2)
        # a training loss is one reading per log line: 3,000 to 4,150 in steps of 50
        t = state.readings(m, "loss_value", 3000)
        self.assertEqual((t["n"], t["fromStep"], t["toStep"]), (24, 3000, 4150))
        self.assertAlmostEqual(state.rate_per_hour(m, "step")["rate"], 100.0)
        self.assertAlmostEqual(state.rate_per_hour(m, "positions_seen")["rate"], 18000.0)
        self.assertAlmostEqual(state.rate_per_hour(m, "step", hours=2)["hours"], 2.0)
        self.assertIsNone(state.rate_per_hour(m[:1], "step"))
        text = page()
        self.assertIn("100 steps an hour over the last 12 h", text)
        self.assertIn("(cosine to step 10,000, reached about 12 Jan at this pace)", text)   # 5,850 steps at 100 an hour
        self.assertIn("| value error (`fresh_v_mse`) | new positions, scored before the trainer has used them | 0.598 | 0.596 | "
                      "0.592 to 0.600 | 5, 3,000 to 4,000 |", text)
        self.assertIn("TRAINING batches", text)

    def test_flags(self):
        text = page()
        self.assertIn("Newest eval (step 4,000) ran bbbbbbb (main): **not the start line's code**", text)
        self.assertIn("ddr5_max 75", text)
        self.assertIn("no heavy side job", text)
        self.assertIn("7 of 8 alive, 1 restart;", text)
        self.assertIn("10 timeouts, 1 error, 3 rollbacks", text)
        self.assertNotIn("stale", text.split("## 2.")[0])
        late = page(now=NOW + 3600)
        self.assertIn("**(stale: the launcher is not writing it)**", late)
        self.assertIn("**(guard not running)**", late)
        self.assertIn("[incident]", text)
        self.assertNotIn("a line still being wr", text)      # the torn last line of events.jsonl
        same = dict(GIT)
        e = json.loads((RUN / "eval" / "step-3500.json").read_text())
        self.assertEqual(e["code"]["commit"], "a" * 40)
        with tempfile.TemporaryDirectory() as td:
            run = Path(td) / "run"
            (run / "eval").mkdir(parents=True)
            for f in ("status.json", "config.json", "resolved.json", "metrics.jsonl", "events.jsonl"):
                (run / f).write_text((RUN / f).read_text())
            for s in (3000, 3500):
                (run / "eval" / f"step-{s}.json").write_text((RUN / "eval" / f"step-{s}.json").read_text())
            self.assertIn("Newest eval (step 3,500) ran aaaaaaa (main): the same", page(run_dir=run, git=same))

    def test_missing_pieces(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            text = state.build(td / "nope", td, NOW, td / "no-evidence", td, td / "no.log", git={"main": None, "branches": [], "older": [], "site": None})
            self.assertIn("No run directory found.", text)
            self.assertIn("`docs/open-findings.md` not found.", text)
            (td / "run").mkdir()
            (td / "run" / "status.json").write_text("{not json")
            text = state.build(td / "run", td, NOW, None, None, None, git={"main": None, "branches": [], "older": [], "site": None})
            self.assertIn("No eval files.", text)
            self.assertIn("no log found", text)
            self.assertIn("no status.json", text)
            # archives next to the evidence folder: counted by name only
            (td / "ckpt-archive" / "fix-1").mkdir(parents=True)
            for s in (900, 10500, 9750):
                (td / "ckpt-archive" / "fix-1" / f"step_{s}.pt").write_text("")
            (td / "shard-archive" / "fix-1").mkdir(parents=True)
            (td / "shard-archive" / "fix-1" / "a.rfs").write_text("")
            (td / "riftatlas-replays" / "manual").mkdir(parents=True)
            (td / "riftatlas-replays" / "manual" / "one.json").write_text("{}")
            text = page(home=td)
            self.assertIn("3 files, newest step 10,500", text)
            self.assertIn("Shard archive", text)
            self.assertIn("0 collected, 1 added by hand", text)

    def test_cli_writes_the_file(self):
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / "STATE.md"
            r = subprocess.run(["python3", str(ROOT / "tools" / "state.py"), "--run", str(RUN), "--repo", td, "--out", str(out),
                                "--now", str(NOW), "--evidence", str(FIX / "evidence"), "--home", td,
                                "--thermal-log", str(FIX / "thermal-guard.log")], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            text = out.read_text()
            self.assertTrue(text.startswith("# Riftforge: state\n"))
            self.assertIn("git could not be read", text)      # td is not a repository
            self.assertFalse((Path(td) / "STATE.md.tmp").exists())


class TestLedger(unittest.TestCase):
    def test_fixture_counts(self):
        f = state.read_findings(FIX / "open-findings.md", date(2027, 1, 10))
        self.assertEqual(f["open"], 5)
        self.assertEqual(f["byOwner"], {"J3": 2, "J11": 1, "none": 1, "Jonathon": 1})
        self.assertEqual(f["overdue"], ["F-002"])             # a next look of today is not overdue
        self.assertEqual((f["closed"], f["bad"]), (1, []))
        self.assertIn("**5 open** in `docs/open-findings.md` (1 closed). By owner: J3 2, J11 1, Jonathon 1, none 1.", page())
        self.assertIn("Past their next-look date (1): F-002.", page())
        self.assertEqual(sorted(["none", "Jonathon", "RA", "J11", "coordinator", "J3"], key=state.owner_key),
                         ["J3", "J11", "RA", "coordinator", "Jonathon", "none"])

    def test_bad_rows_are_named(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "f.md"
            p.write_text("## Open\n\n| id | date | finding | source | owner | next look | closes when |\n|---|---|---|---|---|---|---|\n"
                         "| F-001 | 2027-01-01 | ok | s | J1 | 2027-02-01 | x |\n"
                         "| F-001 | 2027-01-01 | the same id again | s | J1 | 2027-02-01 | x |\n"
                         "| F-002 | 2027-01-01 | a pipe | in the text | s | J1 | 2027-02-01 | x |\n"
                         "| F-003 | 2027-01-01 | no date | s | J2 | soon | x |\n")
            f = state.read_findings(p, date(2027, 1, 10))
            self.assertEqual(f["open"], 2)                     # F-001 and F-003
            self.assertEqual(f["bad"], ["F-001", "F-002", "F-003"])

    def test_the_real_ledger_parses(self):
        p = ROOT / "docs" / "open-findings.md"
        f = state.read_findings(p, date(2026, 12, 23))
        self.assertIsNotNone(f)
        self.assertEqual(f["bad"], [])
        self.assertGreater(f["open"], 0)
        self.assertEqual(sum(f["byOwner"].values()), f["open"])
        owner = re.compile(r"J\d{1,2}|R[A-D]|coordinator|Jonathon|none")
        ids = []
        for line in p.read_text().splitlines():
            if re.match(r"^\| F-\d+ \|", line):
                cells = [c.strip() for c in line.strip().strip("|").split("|")]
                self.assertEqual(len(cells), 7, line[:60])
                ids.append(int(cells[0][2:]))
                date.fromisoformat(cells[1])
                self.assertTrue(cells[2] and cells[3] and cells[6], line[:60])
                if cells[4] != "-":                            # an open row: an owner and a next-look date
                    self.assertRegex(cells[4], owner)
                date.fromisoformat(cells[5])
        self.assertEqual(ids, list(range(1, len(ids) + 1)))    # ids are in order and never reused


def _git(cwd, *args, when=None):
    env = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@example.invalid", GIT_COMMITTER_NAME="t",
               GIT_COMMITTER_EMAIL="t@example.invalid", GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_SYSTEM=os.devnull)
    if when is not None:
        env["GIT_AUTHOR_DATE"] = env["GIT_COMMITTER_DATE"] = f"{int(when)} +0000"
    subprocess.run(["git", *args], cwd=str(cwd), check=True, capture_output=True, env=env)


def _commit(repo, path, text, when, msg="c"):
    p = repo / path
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text)
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "-m", msg, when=when)


class TestGit(unittest.TestCase):
    def test_branches_writeups_and_site(self):
        day = 86400
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td) / "repo"
            repo.mkdir()
            _git(repo, "init", "-q", "-b", "main")
            _commit(repo, "README.md", "x\n", NOW - 40 * day)
            _git(repo, "checkout", "-q", "-b", "old/z")
            _commit(repo, "docs/old.md", "old\n", NOW - 30 * day)
            _git(repo, "checkout", "-q", "main")
            _git(repo, "checkout", "-q", "-b", "merged/y")
            _commit(repo, "y.txt", "y\n", NOW - 9 * day)
            _git(repo, "checkout", "-q", "main")
            _git(repo, "merge", "-q", "--ff-only", "merged/y")
            _git(repo, "checkout", "-q", "-b", "feat/x")
            _commit(repo, "docs/ai/x-writeup.md", "first\n", NOW - 3 * day)
            (repo / "docs").mkdir(exist_ok=True)
            _commit(repo, "docs/CHANGELOG.md", "log\n", NOW - 3 * day + 10)
            _git(repo, "branch", "backup/x")
            _commit(repo, "docs/ai/second.md", "second\n", NOW - 2 * day)
            _commit(repo, "src/code.ts", "code\n", NOW - 1 * day)
            _git(repo, "checkout", "-q", "main")
            _git(repo, "checkout", "-q", "-b", "site-next-0101")
            _commit(repo, "assets/ai/riftnet.json", json.dumps({"step": 1234, "checkpoint": "r/ckpt/step_1234.pt"}), NOW - 5 * day)
            _git(repo, "checkout", "-q", "-b", "site-next-0102")
            _commit(repo, "assets/ai/riftnet.json", json.dumps({"step": 2345}), NOW - 4 * day)
            _git(repo, "checkout", "-q", "main")
            _commit(repo, "main2.txt", "m\n", NOW - 0.5 * day, msg="main moves on")
            _git(repo, "worktree", "add", "-q", str(Path(td) / "wt-x"), "feat/x")
            _git(repo, "worktree", "lock", str(Path(td) / "wt-x"))

            g = state.collect_git(repo, NOW)
            self.assertEqual(g["main"]["subject"], "main moves on")
            by = {b["name"]: b for b in g["branches"]}
            self.assertEqual(set(by), {"feat/x", "backup/x", "site-next-0101", "site-next-0102"})
            self.assertEqual(g["older"], ["old/z"])                          # tip older than 14 days
            self.assertNotIn("merged/y", by)
            x = by["feat/x"]
            self.assertEqual((x["ahead"], x["behind"]), (4, 1))
            self.assertEqual((x["writeup"], x["writeups"]), ("docs/ai/second.md", 2))   # the newest .md it added; not the changelog
            self.assertEqual(x["worktree"], "wt-x, locked")
            self.assertIsNone(x["inside"])
            self.assertEqual(by["backup/x"]["inside"], "feat/x")             # its tip is an ancestor of feat/x
            self.assertEqual(by["backup/x"]["writeup"], "docs/ai/x-writeup.md")
            self.assertEqual((g["site"]["branch"], g["site"]["step"]), ("site-next-0102", 2345))   # the newest site branch
            self.assertEqual(state.find_main_checkout(Path(td) / "wt-x").resolve(), repo.resolve())

            text = page(repo=repo, git=g)
            self.assertIn("| `feat/x` |", text)
            self.assertIn("| 4 / 1 | `docs/ai/second.md` (+1 more) | wt-x, locked |", text)
            self.assertIn("contained in `feat/x`", text)
            self.assertIn("branch `site-next-0102`", text)
            self.assertIn("says step 2,345", text)
            self.assertIn("Older unmerged branches (1): `old/z`", text)

    def test_state_md_is_not_tracked(self):
        r = subprocess.run(["git", "check-ignore", "-q", "docs/STATE.md"], cwd=str(ROOT))
        if r.returncode not in (0, 1):
            self.skipTest("not a git checkout")
        self.assertEqual(r.returncode, 0, "docs/STATE.md must stay in .gitignore: see the comment there")


if __name__ == "__main__":
    unittest.main()
