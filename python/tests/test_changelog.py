"""tools/changelog.py: the hand-written changelog is left byte for byte, fragments go in by date, and two branches
that each add a fragment merge without a conflict (the reason the fragments exist)."""
from __future__ import annotations

import importlib.util
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location("riftforge_changelog", ROOT / "tools" / "changelog.py")
cl = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cl)

OLD = "# Changelog\n\n## 2026-12-01: something\n\n- by hand, with a trailing space \n- and no final newline"


def repo(tmp: Path, old: str = OLD) -> Path:
    (tmp / "docs" / "changes").mkdir(parents=True)
    (tmp / "docs" / "CHANGELOG.md").write_text(old)
    return tmp


def frag(root: Path, name: str, title: str, body: str = "- text") -> None:
    (root / "docs" / "changes").mkdir(parents=True, exist_ok=True)      # git drops the folder when it has no file
    (root / "docs" / "changes" / name).write_text(f"## {name[:10]}: {title}\n\n{body}\n")


def run(root: Path, *cmd: str) -> int:
    return cl.main([*cmd, "--root", str(root)])


def test_assemble_keeps_the_hand_written_part_and_orders_by_date(tmp_path):
    root = repo(tmp_path)
    frag(root, "2026-12-24-zeta.md", "later")
    frag(root, "2026-12-23-process-kit.md", "earlier")
    frag(root, "2026-12-23-alpha.md", "same day, by name")
    (root / "docs" / "changes" / "README.md").write_text("not a fragment")
    assert run(root, "check") == 1
    assert run(root, "assemble") == 0
    text = (root / "docs" / "CHANGELOG.md").read_text()
    assert text.startswith(OLD + "\n\n" + cl.BEGIN) and text.endswith(cl.END + "\n")
    assert text.index("same day, by name") < text.index("earlier") < text.index("later") and "not a fragment" not in text
    assert run(root, "check") == 0
    assert run(root, "assemble") == 0 and (root / "docs" / "CHANGELOG.md").read_text() == text       # idempotent
    frag(root, "2026-12-23-process-kit.md", "earlier, edited")                                        # a fragment changes
    assert run(root, "check") == 1 and run(root, "assemble") == 0
    text2 = (root / "docs" / "CHANGELOG.md").read_text()
    assert "earlier, edited" in text2 and text2.count(cl.BEGIN) == 1 and text2.startswith(OLD + "\n\n")


def test_text_after_the_block_is_left_alone(tmp_path):
    root = repo(tmp_path)
    frag(root, "2026-12-23-a.md", "one")
    run(root, "assemble")
    p = root / "docs" / "CHANGELOG.md"
    p.write_text(p.read_text() + "\n## 2026-12-25: appended by hand by an old branch\n\n- kept\n")
    frag(root, "2026-12-24-b.md", "two")
    assert run(root, "assemble") == 0
    text = p.read_text()
    assert text.endswith(cl.END + "\n\n## 2026-12-25: appended by hand by an old branch\n\n- kept\n")
    assert text.index("one") < text.index("two") < text.index("appended by hand")


@pytest.mark.parametrize("name,first", [("process-kit.md", "## 2026-12-23: x"), ("2026-12-23-Bad_Name.md", "## 2026-12-23: x"),
                                        ("2026-12-23-ok.md", "# wrong heading"), ("2026-12-23-ok.md", "## 2026-12-22: another day")])
def test_malformed_fragments_are_refused(tmp_path, name, first):
    root = repo(tmp_path)
    (root / "docs" / "changes" / name).write_text(first + "\n\n- text\n")
    assert run(root, "assemble") == 1 and run(root, "check") == 1
    assert (root / "docs" / "CHANGELOG.md").read_text() == OLD


def test_new_writes_a_template(tmp_path, capsys):
    root = repo(tmp_path)
    assert run(root, "new", "my-change") == 0
    p = Path(capsys.readouterr().out.strip())
    assert cl.NAME.match(p.name) and p.read_text().startswith(f"## {p.name[:10]}: ")
    assert run(root, "new", "my-change") == 1 and run(root, "new", "Bad Name") == 64


def test_two_branches_that_each_add_a_fragment_merge_without_a_conflict(tmp_path):
    root = repo(tmp_path)
    git = lambda *a: subprocess.run(["git", "-C", str(root), "-c", "user.name=t", "-c", "user.email=t@example.invalid", *a],   # noqa: E731
                                    capture_output=True, text=True)
    assert git("init", "-q", "-b", "main").returncode == 0
    run(root, "assemble")
    git("add", "-A"), git("commit", "-q", "-m", "base")
    for br, name in (("a", "2026-12-24-speed-pass.md"), ("b", "2026-12-23-card-audit.md")):
        git("checkout", "-q", "-b", br, "main")
        frag(root, name, f"branch {br}")
        git("add", "-A"), git("commit", "-q", "-m", br)
    git("checkout", "-q", "main")
    for br in ("a", "b"):
        m = git("merge", "-q", "--no-edit", br)
        assert m.returncode == 0, m.stdout + m.stderr
    assert run(root, "assemble") == 0
    text = (root / "docs" / "CHANGELOG.md").read_text()
    assert text.index("branch b") < text.index("branch a") and text.startswith(OLD + "\n\n")
