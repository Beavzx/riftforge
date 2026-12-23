"""Writes the fixture run for python/tests/test_state.py. Deterministic: no clock, a fixed seed.

    python3 python/tests/fixtures/state/make_fixture.py python/tests/fixtures/state
    STATE_FIXTURE_UPDATE=1 python3 python/tests/test_state.py      # then rewrite STATE.expected.md and read the diff
"""
import json, random, sys
from datetime import datetime, timezone
from pathlib import Path

out = Path(sys.argv[1])
NOW = datetime(2027, 1, 10, 12, 0, tzinfo=timezone.utc).timestamp()
H = 3600.0
rng = random.Random(7)
run = out / "run"
(run / "eval").mkdir(parents=True, exist_ok=True)
DECKS = ["deck-a", "deck-b", "deck-c", "deck-d", "deck-e", "deck-f"]

def step_t(step):            # 100 steps an hour, step 4,150 is "now"
    return NOW - (4150 - step) / 100 * H

json.dump({"state": "running", "reason": "", "updated": NOW - 5, "started": step_t(3000), "uptimeSec": NOW - 5 - step_t(3000),
           "run": "fix-1", "backend": "mock", "workersAlive": 7, "workers": 8, "workerRestarts": 1, "gamesPerSec": 0.5,
           "selfplay": {"games": 20000, "ok": 19990, "timeouts": 10, "errors": 1, "positions": 600000, "rollbacks": 3},
           "latestStep": 4150, "evalRunning": False, "lastEvalStep": 4000}, open(run / "status.json", "w"), indent=1)
json.dump({"run": {"name": "fix-1"}, "decks": {"mode": "pool", "pool": [f"decks/{d}.json" for d in DECKS]},
           "model": {"size": "small"}, "encoder": {"schema": 2},
           "train": {"batchSize": 64, "schedule": "cosine", "totalSteps": 10000, "maxSampleReuse": 1.5, "replayPositions": 50000,
                     "emaDecay": 0.999, "valueTargetQ": 0.25, "hidWeight": 0.2}}, open(run / "config.json", "w"), indent=1)
json.dump({"env": {"kind": "factored", "hideRuneActions": True, "dedupOptions": True, "equipGuard": False},
           "search": {"algorithm": "gumbel", "fullSims": 96, "fastSims": 24, "fullProb": 0.25, "knownCards": True, "obsKeys": False},
           "opponents": {"weights": {"self": 0.95, "best": 0.0, "searchai": 0.05}}, "encoder": {"schema": 2},
           "eval": {"decks": {"pool": ["decks/deck-a.json", "decks/deck-b.json"]}}}, open(run / "resolved.json", "w"), indent=1)

A, B = "a" * 40, "b" * 40
ev = [
    {"t": step_t(0), "step": 0, "label": "fix-1 start", "kind": "change"},
    {"t": step_t(1000), "step": 1000, "label": "pool grows to six decks | with a pipe in the label", "kind": "change"},
    {"t": step_t(2000), "step": 2000, "label": "restart after a worker crash", "kind": "incident"},
    {"t": step_t(3000), "step": 3000, "kind": "start", "label": "start: code aaaaaaa (main)",
     "code": {"commit": A, "branch": "main", "dirty": False}, "config": "config/fixture.yaml", "backend": "mock"},
    {"t": step_t(3000) + 60, "step": 3000, "label": "panel on: six decks against the frozen step-2,000 net", "kind": "change"},
]
with open(run / "events.jsonl", "w") as f:
    for e in ev:
        f.write(json.dumps(e) + "\n")
    f.write('{"t": 1, "step": 4100, "label": "a line still being wr')      # a torn last line is skipped

with open(run / "metrics.jsonl", "w") as f:
    fresh = None
    pos = 100000
    for step in range(2900, 4151, 50):
        if step % 250 == 0:      # a checkpoint: new readings, repeated on the log lines until the next one
            k = step // 250
            fresh = {"fresh_v_mse": round(0.600 - 0.002 * (k % 5), 3), "fresh_pi_ce": round(0.700 - 0.001 * k, 3), "fresh_n": 1000 + k,
                     "held_pi_ce": round(1.0 + 0.001 * k, 3), "held_v_corr": 0.6,
                     "fresh_v_bias_t0_4": round(0.05 - 0.01 * (k % 4), 3), "held_v_mse": round(0.550 + 0.001 * (k % 3), 3)}
        row = {"t": step_t(step), "step": step, "loss_policy": round(0.70 + 0.001 * (step // 50 % 7), 4),
               "loss_value": round(0.25 + 0.001 * (step // 50 % 5), 4), "lr": 2.5e-4, "positions_seen": pos}
        pos += 9000
        row.update(fresh or {})
        f.write(json.dumps(row) + "\n")

def games(n, p, panel):
    gs = []
    for k in range(n):
        res = "W" if rng.random() < p else ("D" if rng.random() < 0.2 else "L")
        g = {"k": k, "turns": 12 + k % 5, "result": res}
        if panel:
            a, b = DECKS[k // 2 % 6], DECKS[(k // 2 + 1 + k // 12) % 6]
            g.update({"deck": b if k % 2 else a, "vs": a if k % 2 else b, "first": k % 2, "deal": 100 + k // 2})
        gs.append(g)
    return gs

def result(opp, n, p, schedule):
    gs = games(n, p, schedule == "panel")
    w, l, d = (sum(g["result"] == r for g in gs) for r in "WLD")
    return {"opponent": opp, "games": n, "wins": w, "losses": l, "draws": d, "errors": 0, "score": (w + d / 2) / n,
            "schedule": schedule, "perGame": gs}

PANEL = {"from": 100, "deals": 12, "next": 112, "cycle": 15, "decks": DECKS, "opponents": ["panel", "searchai:strong"],
         "net": {"source": "ckpt/step_2000.pt", "sha256": "c" * 64, "step": 2000}}
for step, code in ((1500, None), (2500, None), (3000, A), (3500, A), (4000, B)):
    e = {"step": step, "time": int(step_t(step) * 1000) + 1800000}
    if step < 3000:
        e["results"] = [result("epyc2", 20, 0.55, "fixed"), result("searchai", 10, 0.8, "fixed")]
    else:
        e["code"] = {"commit": code, "branch": "main", "dirty": False}
        e["panel"] = PANEL
        e["results"] = [result("panel", 24, 0.56, "panel"), result("epyc2", 20, 0.65, "fixed"), result("searchai:strong", 12, 0.9, "panel")]
    json.dump(e, open(run / "eval" / f"step-{step}.json", "w"))

for day, job in (("2027-01-08", "depth-ladder"), ("2027-01-09", "s8-arms"), ("tmp-old", "x")):
    d = out / "evidence" / day / job
    d.mkdir(parents=True, exist_ok=True)
    (d / "README").write_text("fixture\n")
iso = lambda t: datetime.fromtimestamp(t, timezone.utc).isoformat(timespec="seconds")
(out / "thermal-guard.log").write_text(
    f"{iso(NOW - 100)} sensors@{iso(NOW - 130)} ddr5_max=73 cpu=66 m2=40\n"
    f"{iso(NOW - 40)} sensors@{iso(NOW - 70)} ddr5_max=75 cpu=68 m2=41 WARNING: ddr5 within 5 of its limit\n")
(out / "open-findings.md").write_text("""# Open findings (fixture)

## Open

| id | date | finding | source | owner | next look | closes when |
|---|---|---|---|---|---|---|
| F-001 | 2027-01-02 | a finding owned by a job | REV 1 | J3 | 2027-01-12 | a number |
| F-002 | 2027-01-03 | a finding past its date | REV 2 | J11 | 2027-01-09 | a test |
| F-003 | 2027-01-03 | a second one for J3 | REV 3 | J3 | 2027-01-10 | a commit |
| F-004 | 2027-01-04 | nobody carries this one | REV 4 | none | 2027-01-20 | a decision |
| F-005 | 2027-01-04 | waits for an answer | REV 5 | Jonathon | 2027-01-11 | an answer |

## Closed

| id | date | finding | source | owner | closed | closed by |
|---|---|---|---|---|---|---|
| F-006 | 2027-01-01 | done | REV 6 | - | 2027-01-05 | commit abc1234 |
""")
git = {"main": {"name": "main", "commit": "aaaaaaa", "t": step_t(2990), "subject": "the commit the run started from"},
       "branches": [
           {"name": "feat/instruments", "commit": "1111111", "t": NOW - 2 * H, "subject": "x", "ahead": 12, "behind": 0,
            "worktree": "agent-123, locked", "inside": None, "writeup": "docs/ai/instruments.md", "writeups": 1},
           {"name": "backup/instruments-wip", "commit": "2222222", "t": NOW - 5 * H, "subject": "x", "ahead": 9, "behind": 0,
            "worktree": "", "inside": "feat/instruments", "writeup": "docs/ai/instruments.md", "writeups": 1},
           {"name": "feat/review|pipe", "commit": "3333333", "t": NOW - 30 * H, "subject": "x", "ahead": 3, "behind": 4,
            "worktree": "", "inside": None, "writeup": None, "writeups": 0},
           {"name": "site-next-0105", "commit": "4444444", "t": NOW - 100 * H, "subject": "x", "ahead": 20, "behind": 7,
            "worktree": "riftforge-site", "inside": None, "writeup": "docs/DECISIONS.md", "writeups": 3}],
       "older": ["feat/old-one", "site-next-1201"],
       "site": {"branch": "site-next-0105", "commit": "4444444", "t": NOW - 100 * H, "subject": "Website: step 3,000",
                "step": 3000, "checkpoint": "fix-1/ckpt/step_3000.pt"}}
json.dump(git, open(out / "git.json", "w"), indent=1)
print(NOW)
