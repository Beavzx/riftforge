# Changelog fragments

A branch records its change here, in a file of its own, and leaves `docs/CHANGELOG.md` alone:

```bash
python3 tools/changelog.py new <name>     # docs/changes/<today>-<name>.md, with the heading to fill in
```

- File name: `YYYY-MM-DD-<name>.md`. First line: `## YYYY-MM-DD: <title>`, like every section of the changelog.
- After a merge into `main`, on `main`: `python3 tools/changelog.py assemble`, and commit. It rewrites only the block
  between the two marker lines at the end of `docs/CHANGELOG.md`, in date order.
- `python3 tools/changelog.py check` says whether the block is up to date.

Why: every branch used to append at the end of `docs/CHANGELOG.md`, so any two branches conflicted there. Two branches
that each add a file here do not. `docs/CHANGELOG.md` above the first marker is the changelog as written by hand up to
2026-12-23 and is not touched.
