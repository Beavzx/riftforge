"""Which code is running: the git state of the checkout, for the run's records (events.jsonl at launch; the eval tool
writes the same fields into every eval file, tools/train-eval.ts codeVersion).

A run executes from its working tree: an edit or a checkout between two evals changes the next eval with no trace.
These records make that visible. They only read the repository (git is asked not to take its optional locks, so not
even the index is refreshed on disk)."""
from __future__ import annotations

import hashlib
import subprocess
from pathlib import Path

from .config import REPO_ROOT

MAX_CHANGED = 20


def _git(root: Path, *args: str) -> str | None:
    try:
        r = subprocess.run(["git", "--no-optional-locks", *args], cwd=str(root), capture_output=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        return None
    return r.stdout.decode("utf-8", "replace") if r.returncode == 0 else None


def code_version(root: str | Path = REPO_ROOT) -> dict:
    """{commit, branch, dirty} of the checkout at `root`; when tracked files differ from the commit also `diff` (sha1
    of `git diff HEAD`: two dirty trees with the same hash ran the same code) and `changed` (the first MAX_CHANGED
    changed files). {} when this is not a git checkout or git is missing. Untracked files are not looked at."""
    root = Path(root)
    commit = _git(root, "rev-parse", "HEAD")
    if not commit:
        return {}
    out: dict = {"commit": commit.strip()}
    branch = _git(root, "rev-parse", "--abbrev-ref", "HEAD")
    if branch and branch.strip() != "HEAD":
        out["branch"] = branch.strip()
    status = _git(root, "status", "--porcelain", "--untracked-files=no")
    if status is None:
        return out
    changed = [line[3:] for line in status.splitlines() if line.strip()]
    out["dirty"] = bool(changed)
    if changed:
        diff = _git(root, "diff", "HEAD")
        if diff is not None:
            out["diff"] = hashlib.sha1(diff.encode("utf-8", "replace")).hexdigest()
        out["changed"] = changed[:MAX_CHANGED]
    return out


def code_label(v: dict) -> str:
    """One short phrase: "1250c83 (main)", "1250c83 + uncommitted changes 9f2e1c4 (main)", "unknown"."""
    if not v.get("commit"):
        return "unknown"
    s = v["commit"][:7]
    if v.get("dirty"):
        s += " + uncommitted changes" + (f" {v['diff'][:7]}" if v.get("diff") else "")
    return s + (f" ({v['branch']})" if v.get("branch") else "")
