## 2026-12-27: E2 — robustness: the allocator's NVML assert is retried, the old "all rolled back" errors are gone, the determiniser keeps a peeked facedown card, an auto-chosen hidden card is not named in the opponent's log

Branch `e2/robustness` (from `main` e4766aa). Items 1 to 3 change no engine file; item 4 changes the engine's log
(`src/engine/ask.ts`, `util.ts`, `game.ts`, `types.ts`). No schema change; nothing restarted.

### 1. Inference server: PyTorch's NVML assert inside the CUDA allocator is split and retried like an out-of-memory

- **What happened:** epyc-3, 2026-12-26 06:54 UTC, server 47000: one batch of 228 failed with
  `RuntimeError: NVML_SUCCESS == DriverAPI::get()->nvmlInit_v2_() INTERNAL ASSERT FAILED at
  "/pytorch/c10/cuda/CUDACachingAllocator.cpp":1124`, so 228 requests were answered with errors (the only failed batch
  in `logs/server-47000.log`; the only self-play errors since restart 2 on 2026-12-24 21:30 UTC are these 228).
- **Why:** the allocator starts NVML only after an allocation has failed, to name the other processes' memory use in
  the out-of-memory message. On this box NVML cannot start (kernel module 595.99.02, user libraries 595.112.07), so an
  out-of-memory arrives as this assert and never as `torch.cuda.OutOfMemoryError`. `is_oom` looks for "out of memory" /
  `STATUS_ALLOC_FAILED` / the exception's type and matched none of it, so the batch was not split.
- **Fix** (`python/riftzero/infer_server.py`): `is_nvml_alloc_assert(e)`: a `RuntimeError` whose text has all of
  `nvmlInit`, `CUDACachingAllocator` and `INTERNAL ASSERT FAILED`; `is_oom(e)` is now also true for it. `Server._infer`
  therefore treats it as it treats an out-of-memory: `backend.on_oom()` (empties the CUDA cache), then the two halves
  of the batch, down to single requests; a single request that still fails is answered with an error frame as before.
  Any other internal assert is still a failed batch.
- **The trainer had the same gap, with a worse end** (not asked for; its own commit, so it can be dropped alone):
  `train.py` asks the same `is_oom` in four places (the training step and three probes) to skip a batch on an
  out-of-memory "instead of ending the run" (epyc-1, 2026-11-28 03:33). On this box that out-of-memory would have been
  the assert, the trainer would have raised and exited, and the launcher ends the run when the trainer exits
  (`launch.py`: "trainer exited with code …"). Through `is_oom` the trainer now skips such a batch too. It has not
  happened: no trainer log of epyc-3 has the assert.
- **Counters** (`servers/s<port>.json`): `oomSplits` counts every split as before (so it now includes these);
  the new `nvmlSplits` counts the ones that were the assert.
- **Tests** (`python/tests/test_review_fixes.py`, CPU only, a fake backend that raises the logged text):
  `test_is_nvml_alloc_assert_is_narrow`, `test_server_splits_batch_on_the_allocators_nvml_assert` (13 requests, forwards
  of more than 3 raise: every answer is byte-identical to the run where nothing fails, in the same order; forwards
  13, 6, 3, 3, 7, 3, 4, 2, 2; 4 splits counted), `test_out_of_memory_split_does_not_count_as_nvml`,
  `test_nvml_assert_on_a_single_request_is_an_error_frame`, `test_another_internal_assert_is_not_retried`.
  `python/tests/test_train_options.py` (the real trainer on CPU, its first forward pass raising):
  `test_trainer_skips_a_batch_on_the_allocators_nvml_assert` (the batch is skipped, the run reaches its last step) and
  `test_trainer_still_stops_on_another_internal_assert`.
- **Live from** the next start of the inference servers and the trainer from a tree that has it. Not tested on the GPU (house rule:
  nothing of mine on the live card); the real error text is the one in the log.

### 2. The seven "no legal options … (all rolled back)" errors of 5 to 14 December do not reproduce on `main`: no fix

Nothing was built. What was checked, on e4766aa:

- **All seven are from before three fixes that are on `main`.** By time (UTC): 12-07 23:34 and 12-09 03:16 (Vex vs
  Rek'Sai, no saved state); 12-11 15:40, 17:46, 18:30 (Azir / Kha'Zix ×2, Viktor vs Vex); 12-13 20:02 (Kha'Zix vs Vex);
  12-14 00:59 (Rek'Sai vs Fiora). The fixes: 8595720 (a first target that makes the play unpayable is not offered) and
  7b81112 (self-play backs out of a dead end), live 12-12 12:48; 6ca7336 (backs out of a whole play in progress), live
  12-14 04:16; the engine audit (879c172, `payableChoices`), live 12-24 21:30 (restart 2).
- **The five saved states** (`runs/epyc-3/errors/w*-state-*.json`), each replayed from the state before the play
  (`ex.unit.base`) on this engine:

  | State | Play that got stuck | On `main` |
  |---|---|---|
  | w4 (Azir vs Kha'Zix, turn 11) | Star-Crossed, friendly unit away from Sandswept Tomb | listed; the unpayable friendly unit is no longer offered; both paths complete |
  | w77 (Kha'Zix vs Azir, turn 14) | Star-Crossed, same | listed; all 4 paths complete |
  | w96 (Viktor vs Vex, turn 10) | Bellows Breath, two Deflect units picked with one rune | listed; 57 target sets offered, all complete; the 4 sets that cannot be paid are refused ("the chosen targets cannot be paid for") and not offered |
  | w41 (Kha'Zix vs Vex, turn 4) | Void Assault, the only enemy unit has Deflect, 1 energy | **not listed** (`getLegalActions` leaves it out; `applyAction` refuses it) |
  | w83 (Rek'Sai vs Fiora, turn 8) | Falling Star, two Deflect units, Power for neither | **not listed**, likewise |

- **The two without a state** (Vex vs Rek'Sai, `chooseTargets`, turn 6): of the four cards above only Falling Star is in
  either list (Rek'Sai's), and Vex's list has the Deflect units (Vex, Irelia). That is the w83 class (the audit's B2).
  It cannot be confirmed: a net-played game cannot be replayed from its seed.
- **The class on today's engine**, three ways:
  - `tools/audit-rollbacks.ts` on the six decks of the seven games (Vex, Rek'Sai, Kha'Zix, Azir, Fiora, Viktor), 2,400
    games from seed 4,200,000: 354,065 listed plays / abilities walked through every choice: 0 undone at once, 0
    impossible to complete, 0 offered choices that undo the play, 0 undone picks by the policy. (The audit's own run on
    all 20 decks: 12,000 games, 0 everywhere; `docs/reviews/engine-audit-deploy.md` 6.3.)
  - `tools/perf-selfplay.ts --rollbacks` (the worker's own game path with epyc-3's filters and search, 20 decks, a
    pseudo-net): 360 games, 39,418 decisions, 1,559,936 simulations: no pick undone, no error.
  - The live run: since restart 2 (12-24 21:30 UTC, when the per-pick rollback log went in) no
    `workers/w*-rollbacks.jsonl` file exists, i.e. no pick has been undone at all; since restart 2c (12-26 20:20 UTC)
    103,473 games, 0 rollbacks, 0 errors. The last "all rolled back" error of the run is the one of 12-14 00:59.

### 3. `determinize()` keeps a facedown card the deciding player may look at this turn

- **The fault** (schema v3 review, 2026-12-24): `shownTo()` in `src/ai/determinize.ts` took as visible what is revealed
  and what the player's own decision offers, but did not ask the engine's `seeFacedown` rule, which `hiddenIdsFor`
  (getView), the seen-card memory and the encoder all honour. Today one card makes that rule: Scuttle Crab's
  Deathknell ("you can look at their facedown cards this turn"; in six pool decks: Akali, Irelia, Lillia, Master Yi,
  Nasus, Ornn). For the rest of that turn the search's worlds dealt the opponent's facedown card afresh although the
  player's observation shows it (9 of 4,504 observations of the review's golden games; `search.knownCards` did not
  cover it).
- **Fix:** `shownTo()` also holds every facedown card of another player for which `ruleApplies(s, 'seeFacedown', p,
  id)`. Such a card is then outside every deal path (plain, `known`, `hid`) and outside `resampledIds`. No rule of its
  own for the card: it is the engine's general rule. Nothing hidden comes in: it is exactly what getView already shows.
- **What changes in self-play:** only searches by the peeking player during a turn in which such a rule applies and the
  opponent has a facedown card. Everywhere else the deal is the same with the same rng draws (the golden
  determinisations of `tests/ai/selfplay/hid-deal.test.ts` are unchanged). Measured on the worker's own game path with
  a pseudo-net (`tools/perf-selfplay.ts --deep`, every step hashed), merge base against this fix:
  - the gate's 40 games on the 20-deck pool: 39 identical; 1 differs (Master Yi vs Nasus), from its first decision
    made while a peek was allowed (step 160 of 221; the 160 steps before it are identical);
  - 240 games on ten decks chosen so that it happens (the six with Scuttle Crab and Vex, Evelynn, Kennen, Azir, which
    hide the most): 13 games have such a decision (44 decisions of 51,980 steps). 233 games are identical; the 7 that
    differ all have one, and each is identical up to its first; 6 games with one did not change. No game without one
    changed.
  Cost: one rule lookup per facedown card of
  another player, about 4 to 6 µs per `determinize` averaged over random-play positions (about 200 µs each on the
  loaded box; 16 of 72 positions had a facedown card).
- **Tests** (`tests/ai/determinize-peek.test.ts`, a constructed state: P0's Scuttle Crab died this turn, both players
  have a facedown card and other Hidden-capable cards): the peeked card is kept in 40 worlds on each deal path and is
  not in `resampledIds`, while the opponent's hand is still dealt and their cards stay the same multiset; the peek is
  one way (the other player's worlds still deal the peeker's facedown card) and ends with the turn (dealt again next
  turn without the seen-card memory); every world encodes to the real state's observation. Two of the four fail
  without the fix. `tests/ai/encode/leak.test.ts` passes.
- **Not done here:** the website's engine has its own `determinize` (branch `site-next-1217`); and the schema v3
  branch's `leak-v3-pool.test.ts` "counts and skips" these observations: with this fix its skip count should be 0.

### 4. A card the engine chose by itself in a hidden zone is no longer named in the other players' log

- **The fault** (found by the pre-merge gate of `v3/launch`; fuzz seed 253569, signature 54531f2ebc `view-leak`; on
  `main` e4766aa too): when a decision has exactly one legal answer the engine answers it itself and writes
  "(auto) <prompt>: <label>" to the log; the label of a card is its name. The log is one list for all players, and
  getView only removed hidden object ids from it, not names. Altar of Memories ("draw 1, then put a card from your hand
  on the top or bottom of your Main Deck") with an empty hand: the card just drawn was the only choice, and its name
  appeared in the opponent's log. The net does not read the log; players do.
- **Fix, for every auto-answer, no card named:** `ask()` (`src/engine/ask.ts`, `logAuto`) writes the line for the players
  who can see the chosen card when it is in a hidden zone (hand, facedown, a deck, set aside; not when it is revealed):
  the entry carries `only` (those players) and `pub` ("(auto) <prompt>"). `getView` (`logSeenBy` in `util.ts`) gives
  every other player the public wording without the object reference (an object keeps its id when it becomes public
  later, so a reference would say afterwards which card it was), and strips both fields for everyone: a view's log
  entries are `{turn, player, text, ref?}` as before. An auto-answer about a card on the board writes exactly the
  entry it wrote before. Who sees a card is judged from its zone, owner, controller and `ex.revealed`, without asking
  the rules (ask.ts is below them): a facedown card that another player is allowed to look at this turn counts as
  hidden from them, which only shows less.
- **What changes:** the text of that one kind of log line in the other players' views, and two optional fields on such
  entries in the engine's own state (so a state hash that covers the log changes in games that have one; the gate
  counts them). No decision, action, event or observation changes; the search and the net never read the log.
- **Measured:** the gate's golden games: 10 of 600 engine fuzz games have such a line (their state hashes change;
  all 64 self-play hashes, which cover results and positions, are unchanged); of its 40 identity games 3 have one
  (Viktor vs Kennen, Ornn vs Kha'Zix, Rengar vs Kennen): replayed with the hash that leaves the engine state out,
  each is the same game before and after. 120 more self-play games (worker path, pseudo-net) before and after this
  change: 120 identical in result and every recorded position.
- **The fuzzer's check** (`tools/fuzz-lib.ts`, `viewProblems`) now judges the line as the viewer reads it (the view's
  log, entry for entry) instead of the engine's own entry, and also fails if `only` / `pub` reach a view.
- **Tests:** `tests/rules/auto-log-private.test.ts` (Altar of Memories through the engine: the owner's view names the
  card and keeps the reference, the opponent's has "(auto) Put a card from your hand on the top or bottom of your Main
  Deck", no reference, and no line with the name, also after the card is in the deck; and `ask()` directly for a card
  on the board, a revealed hand card, a hand card, a facedown card, a deck card, and an opponent's hand card shown to
  the decider). `tests/fuzz-repros/54531f2ebc.json`: the fuzzer's record of seed 253569, filed as fixed (it fails on
  the merge base).
- **Not done, and it needs a decision:** the same Altar of Memories state still tells the opponent the card another
  way. The next prompt is "Put <card name> on the top or bottom?", and a view carries the text of another player's
  pending prompt (`getView`: `{kind, player, prompt, inStep}`). The board shows "Waiting: <name>" and not that text,
  but it is in the data the page receives. Prompts that name a card that may be hidden: `batch-B2.ts:658` (Altar of
  Memories), `batch-B3.ts:809`, `batch-B7.ts:912 / 951 / 999`, `batch-B8.ts:284` (Orianna). The fuzzer does not look
  for names in prompts. A general fix would be to give other players no prompt text for an in-step decision; that
  changes what a view holds, so it was not built.
- **The website** runs its own copy of the engine (branch `site-next-1217`): it gets this fix when that branch takes
  `main`'s engine, not before.

### Gate

`scripts/premerge.sh e2/robustness --engine-change` at 7bccf91 (this file's last edit came after it): merge, suites 1
to 3, pytest, fuzz (900 games, 0 hard, nothing new), leak and schema pass; perf-golden and identity changed as declared
(above); tsc and suite-4 fail as on `main` (`sharp`, `tests/ui/art.test.ts`, and the timing flake "Might breakdown lists
its sources in the zoom" in `tests/ui/interactions.test.ts`, which failed at the merge base in the same run and passes
3 of 3 alone on the branch). Before item 4, the gate at 774c5bd without `--engine-change`: all 664 golden hashes
matched and 1 of 40 identity games differed (item 3). Tables and logs: `~/riftforge-evidence/2026-12-27/e2/`.
