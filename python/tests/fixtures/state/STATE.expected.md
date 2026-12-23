# Riftforge: state

Generated 2027-01-10 12:00 UTC by `tools/state.py` from `python/tests/fixtures/state/run` and git (`main` at aaaaaaa). **Not written by hand: do not edit it; regenerate it** (`python3 tools/state.py`, about a second). It is a snapshot: after an hour, regenerate before quoting a number from it. It reports counts and windows and draws no conclusions.

## 1. The live run: fix-1

- **State:** running; status.json written 5 s before this file; up 11.5 h since the last start
- **Step:** 4,150; 100 steps an hour over the last 12 h; learning rate 2.50e-04 (cosine to step 10,000, reached about 12 Jan at this pace)
- **Self-play since the last start:** 20,000 games (1,739 an hour), 10 timeouts, 1 error, 3 rollbacks; 18,000 positions an hour over the last 12 h
- **Workers:** 7 of 8 alive, 1 restart; last eval at step 4,000
- **Code the run started from:** aaaaaaa (main), 2027-01-10 00:30 UTC, step 3,000. Newest eval (step 4,000) ran bbbbbbb (main): **not the start line's code**
- **Model and pool:** small net, encoder schema 2; 6 decks, even practice; training opponents self 95%, searchai 5%
- **Search:** gumbel, 96 simulations on 25% of moves and 24 on the rest; on: knownCards; off: obsKeys
- **Move filters (`env.*`):** on: hideRuneActions, dedupOptions; off: equipGuard
- **Trainer (`train.*`):** batchSize 64, maxSampleReuse 1.5, replayPositions 50000, emaDecay 0.999, valueTargetQ 0.25, hidWeight 0.2
- **Thermal guard:** last line 40 s old, ddr5_max 75, cpu 68 **(at or above 74: no heavy side job)**; WARNING: ddr5 within 5 of its limit
- **Last change markers** (events.jsonl; 4 in all, newest last):
  - step 0, 2027-01-08 18:30: fix-1 start
  - step 1,000, 2027-01-09 04:30: pool grows to six decks | with a pipe in the label
  - step 2,000, 2027-01-09 14:30 [incident]: restart after a worker crash
  - step 3,000, 2027-01-10 00:31: panel on: six decks against the frozen step-2,000 net

## 2. The rulers

Eval games only. A window starts at the newest line of events.jsonl, because evals before a marker measured something else. The range is Wilson 95% with games counted as independent; paired deals make the true range a little narrower.

| Ruler | What it plays | Window | Games | W-L-D | Score | 95% range |
|---|---|---|---|---|---|---|
| `panel` | 6 decks, rotating deals, against frozen step-2,000 net | steps 3,000 to 4,000, 3 evals, 10 Jan 01:00 to 10 Jan 11:00 | 72 | 48-21-3 | 68.8% | 57.3% to 78.3% |
| `epyc2` | 2 decks, the same deals at every eval, against epyc2 | steps 3,000 to 4,000, 3 evals, 10 Jan 01:00 to 10 Jan 11:00 | 60 | 44-13-3 | 75.8% | 63.7% to 84.9% |
| `searchai:strong` | 6 decks, rotating deals, against searchai:strong | steps 3,000 to 4,000, 3 evals, 10 Jan 01:00 to 10 Jan 11:00 | 36 | 29-7 | 80.6% | 65.0% to 90.2% |
| `epyc2` | 2 decks, the same deals at every eval, against epyc2 | steps 2,500 to 2,500, 1 eval, 09 Jan 20:00 to 09 Jan 20:00 | 20 | 9-9-2 | 50.0% | 29.9% to 70.1% |

`panel` by the net's deck, same window (12 games a deck on average: too few to rank decks). Lowest: deck-e 6-5-1; deck-d 7-5; deck-a 8-4. Highest: deck-f 10-2; deck-b 10-2; deck-c 7-3-2.
`panel` by who went first: the net first 27-8-1 (76.4%), second 21-13-2 (61.1%).

Trainer readings (metrics.jsonl) from step 3,000: one per checkpoint, and one per log line for the training losses.

| Reading | On which games | Newest | Mean | Lowest to highest | Readings, steps |
|---|---|---|---|---|---|
| value error (`fresh_v_mse`) | new positions, scored before the trainer has used them | 0.598 | 0.596 | 0.592 to 0.600 | 5, 3,000 to 4,000 |
| policy loss (`fresh_pi_ce`) | new positions, scored before the trainer has used them | 0.684 | 0.686 | 0.684 to 0.688 | 5, 3,000 to 4,000 |
| value tilt, turns 0-3 (`fresh_v_bias_t0_4`) | new self-play positions (signed error, side to act) | +0.0500 | +0.0380 | +0.0200 to +0.0500 | 5, 3,000 to 4,000 |
| value error (`held_v_mse`) | the frozen hold-out set, never trained on | 0.551 | 0.551 | 0.550 to 0.552 | 5, 3,000 to 4,000 |
| value loss (`loss_value`) | TRAINING batches (games in the replay window) | 0.253 | 0.252 | 0.250 to 0.254 | 24, 3,000 to 4,150 |
| policy loss (`loss_policy`) | TRAINING batches (games in the replay window) | 0.706 | 0.703 | 0.700 to 0.706 | 24, 3,000 to 4,150 |

## 3. What is deployed, and at which commit

- **`main`:** aaaaaaa, 2027-01-10 00:24 UTC: the commit the run started from
- **Live run (fix-1):** workers and trainer run aaaaaaa (main), loaded at the start of 2027-01-10 00:30 UTC with `config/fixture.yaml`. It executes the main checkout's working tree: an edit or a checkout there changes the next eval.
- **Website:** branch `site-next-0105` at 4444444 (2027-01-06); its net file (`assets/ai/riftnet.json`) says step 3,000, `fix-1/ckpt/step_3000.pt`. This is the branch tip; the upload to the page is not visible from the box.

## 4. Unmerged branches (tip in the last 14 days)

| Branch | Tip | Ahead / behind `main` | Write-up it adds | Worktree |
|---|---|---|---|---|
| `feat/instruments` | 1111111, 10 Jan 10:00 | 12 / 0 | `docs/ai/instruments.md` | agent-123, locked |
| `backup/instruments-wip` | 2222222, 10 Jan 07:00 | 9 / 0 | contained in `feat/instruments` |  |
| `feat/review/pipe` | 3333333, 09 Jan 06:00 | 3 / 4 | none: read its `docs/CHANGELOG.md` |  |
| `site-next-0105` | 4444444, 06 Jan 08:00 | 20 / 7 | `docs/DECISIONS.md` (+2 more) | riftforge-site |

Read a branch's file with `git show <branch>:<path>`, never through another agent's worktree. A locked worktree has a live agent on it.

Older unmerged branches (2): `feat/old-one`, `site-next-1201`

## 5. Where evidence lives

- `python/tests/fixtures/state/evidence/<date>/<job>/` (results go here before a report is written; 2 job folders):
  - `2027-01-08/depth-ladder`
  - `2027-01-09/s8-arms`
  - not dated: `tmp-old`
- The run's own records: `python/tests/fixtures/state/run` (`eval/step-N.json`, `metrics.jsonl`, `events.jsonl`, `workers/*-behaviour.jsonl`). Read only.

## 6. Open findings

**5 open** in `docs/open-findings.md` (1 closed). By owner: J3 2, J11 1, Jonathon 1, none 1.
Past their next-look date (1): F-002.

## 7. Read next, by need

- The rules that bind every change: `CLAUDE.md`, "Rules that matter".
- A deck, matchup or behaviour that will not improve: `docs/ai/sticking-point-playbook.md` (its "Habits" bind).
- Move filters, and before any deck joins a pool: `docs/ai/selfplay-action-filters.md`.
- Running, restarting, evals, the metrics' meaning: `TRAINING.md`.
- What changed and why: the end of `docs/CHANGELOG.md` (new sections are appended).
- Rulings: `docs/riftjudge/DECISIONS.md`, then `docs/rulings.md`. Look there before asking Jonathon anything.
- Strategy and the job list: the newest files under `reports/` (in the main checkout only, not in git).
