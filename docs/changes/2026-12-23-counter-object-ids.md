## 2026-12-23: a counter holds a count, never an object number (job J10; branch `fix/counter-object-ids`; not deployed)

Found by the position suite (its finding 8) and the J10 audit: two counters held an object number, and the
observation reads every counter (`counter:other` in `src/ai/encode/obs.ts` sums all but buff and xp). An object number
differs by seat, so the same position read differently in the two seats.

- **`clockwork`** (Lady of Clockwork, `src/cards/scripts/batch-B8.ts`): held the legend's object number (1 in seat 0,
  58 in seat 1). It is now 1, and which Lady animates the gear is in `g.ex.memo['__clockworkBy:<gear>']`. A gear-unit
  with it is in play in 21 per 1,000 decisions of the 20-deck games (257 per 1,000 of Orianna's; 25,494 decisions of
  1,218 games the epyc-3 nets played for the position suite).
- **`replaced`** (`replaceBattlefield` / `swapBackBattlefield`, `src/engine/context.ts`): held the replaced
  battlefield's object number; now 1, the reference in `g.ex.memo['__replaced:<token>']`. Not met in the pool.
- **The game does not change** (same legal moves, same results: the Lady of Clockwork, battlefield-replacement and
  FAQ tests pass unchanged). **The observation changes** on exactly the rows that carried an object number: an
  animated gear's `counter:other` is (1 + its Might) / 10 in both seats, which is what seat 0 always read. A net
  trained before the fix sees seat-1 Orianna positions as it saw seat-0 ones.
- **`tools/perf-golden.sh` reports 20 of 664 hashes changed** (all engine-mode games; `scripts/premerge.sh` needs
  `--engine-change` for this branch). Its hash covers each state's key and both players' views, which include the
  counters, so every game in which a gear was animated hashes differently by design; the 15 games the log lists have
  the same number of actions as before. Checked separately that the game is the same: all 132 games with
  pool-orianna that the epyc-3 nets played for the position suite replay on this branch action for action, with no
  rollback, to the recorded winner and points (10,528 states held a clockwork counter; the largest counter value
  anywhere was 5). 900 fuzz games: no hard failure, no new signature.
- Tests: `tests/cards/B8/counter-values.test.ts` (fails on main: the counter in seat 1, the observation in both
  seats, two Ladies each ending only its own gear); the position suite's seat-symmetry test for Lady of Clockwork was
  a todo and is now a test.
- If `feat/schema-v3` is merged as well, its v2 golden (`tests/ai/encode/fixtures/v2-golden.json.gz`) holds seat-1
  Orianna rows with the old value and must be recorded again on the merged tree
  (`RIFTFORGE_SCHEMA=2 node --import tsx tools/schema-golden.ts --record`).
- Not looked for: other places that keep a number that is not a count where the observation can read it. The design
  notes of J10 name one more that the observation does not read (`b3:gearlki` in `g.ex.counts` stores a player
  number plus one).
