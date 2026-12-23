# The engine audit: integration and deploy gate (job J2, 2026-12-23)

Branch `deploy/audit-2026-12`: `main` 0b1e972 (restart 1, the speed pass) with `integration/perf-audit-2026-12`
(c9a61b6: the audit `audit/engine-cards-2026-12` at aff84c3 and J1's `canPlayUnitTokenAt` patch 5600fc6) merged in.
Not merged into `main`, nothing restarted. Results are filled in below the protocol.

## Protocol (committed before the first counted run)

**Question.** Is the tip safe to train on, and what changes for the net?

**Code under test.** The `src` tree b8aca61 (the same tree J1 checked as `integration/perf-audit-2026-12`), frozen
from this commit on; later commits on the branch touch `docs/` only.

**Runs, seeds, and the rule for reading each.** Development seeds so far: trace and hunter 555000 to 555039 (timing
only, not counted).

| Run | Size, seed | Passes when | Stop |
|---|---|---|---|
| `scripts/premerge.sh deploy/audit-2026-12 --engine-change`, `PREMERGE_RUN=runs/epyc-3` | the kit's sizes (900 fuzz games on its own seed, 664 golden games, 40 identity games) | exit code 0, or 2 with only the two known `sharp` failures of `main` | any `FAIL` that is the branch's |
| Fuzzer on the tip | 1,200 games, seed 4,471,223, 4 workers | no hard signature and no soft one without a record | a new repro |
| Hunter (`tools/audit-rollbacks.ts`) on the tip | 6,000 games, seed 4,000,000, 12 parts, default sample and budget | immediate 0, impossible 0, dead ends 0, and 0 undone actions picked by the policy | any of them above 0 |
| Games changed (`--trace`, `--sample 0`) | 3,000 games, seed 2,300,000, on seven trees: `main` 0b1e972, c7ccb65 (B1 to B10), 8003fa4 (B11), 3723278 (B14), bd761f2 (B12), ce2bbfa (B13), the tip. The tip's copy of the tool in every tree | the tip's hashes equal ce2bbfa's on all 3,000 (the speed pass and the patch change no game) | a game that differs between ce2bbfa and the tip |
| Self-play with a stand-in evaluator (`tools/perf-identity.sh record`, hash evaluator, epyc-3's `resolved.json`, schema 2, fast loader) | 200 games, seed 20261223, on `main` and on the tip | 0 games with a status other than `ok` or the turn limit; decisions per game reported for both | an engine error |
| Golden baselines on the tip | `tools/perf-golden.sh record` (664 games) and the 200 identity games above | recorded, with the `src` tree's hash in the file name | - |

**Predictions.**

- Premerge: exit code 2 (`tsc` and `suite-4` as `FAIL(base)`, the `sharp` import); perf-golden "changed as declared",
  50 to 60 of 664 hashes (J1 counted 54 between the two baselines); the fuzz check clean now that seed 362263's
  signature has a record on the branch.
- Hunter: all zero (the audit's own 12,000 games were).
- Games changed, of 3,000: B1 to B10 together 80 to 130; B11 600 to 720 (the audit: 666); B14 0 to 5 (1); B12 40 to
  90 (62); B13 220 to 320 (269); ce2bbfa to the tip 0.
- Self-play: decisions per game on the tip within +2% of `main` (one more choice where a Quick-Draw gear is played,
  fewer backed-out plays); positions per game the same within 2%.

**What I expect each fix to do to its deck's panel line** (the panel plays about 6 games per deck per eval, about 60
a day; one deck's line has a binomial range of about ±13 points on a day and ±5 on a week). The frozen opponent plays
under the new rules too.

| Fix | Deck | Direction | Visible? |
|---|---|---|---|
| B11 Quick-Draw's unit is a target | Irelia (Irelia, Fervent gets +1), others with Long Sword, Sterak's Gage, Cloth Armor | up for Irelia, if anything; the prompt is in a new place for both sides | too small to see at 60 games a day |
| B13 Abandoned Hall | Orianna, Lillia, Irelia | none expected (the same choice, earlier) | too small to see |
| B6 Patched Porobot is a gear | Ornn | up ([1] less at the Forge, Ornn and the Engineer can fetch it; 22% of its bot games changed) | the one I would look for: a few points over a week, not on a day |
| B12 Lady of Clockwork | Orianna | down a little (the earlier gear stops being a unit sooner) | too small to see |
| B10 Ruined Monastery, empty hand | Rek'Sai, Mordekaiser | up a little (a rune for nothing when the hand is empty) | too small to see |
| B1 Baron Nashor at Hunters' Circle | Vex | up a little | too small to see |
| B9, B2, B5, B7, B14, B8, B4, B3 | Fiora and others | none | too small to see |

**"The instrument cannot answer this".** If the trace differs between two runs of the same tree (it must be
deterministic), the games-changed table is void. Checked first on the development seeds: two runs of 40 games on the
tip gave the same hashes as each other, and 7 of 40 differ from `main`.
