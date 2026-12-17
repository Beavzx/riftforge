# epyc-3 design proposal A: lowest risk

Written 2026-11-30 against `main` at 462e3af (`feat/epyc-3` is at the same commit). Nothing was changed in the repo or
the run. Lens: do what KataGo, Lc0 and published card-game agents do, add as few moving parts as possible, and only
switch a change on at launch when its benefit is established. Where the benefit is only plausible, this proposal builds
the switch, leaves it off, and names the test that decides.

"Measured" below means I measured it today on this box (read-only, CPU, `nice -n 19`). "From the reviews" means the
two Fable reports or the CHANGELOG. Paper details are quoted from memory and were not re-checked today.

## 1. Summary

The plan separates three things that the brief treats as one batch:

1. **Record** everything that needs the new shard format from the first game. Recording is labels only, costs
   32 bytes per position, and cannot hurt play.
2. **Switch on at launch** only the changes with precedent and a mechanism that the run's own data supports.
3. **Switch on later, by a trainer or worker restart of epyc-3**, the changes that need a test first. Every one of
   them is a config key, so none needs another new run.

| Item | Decision | At launch |
|---|---|---|
| a. Auxiliary value targets | In: recorded and heads built. Trained only after an offline A/B on epyc-3's own shards | Recording on, loss weights 0 |
| a. Auxiliary values mixed into the search value | Out | — |
| b. Every decision in turns 0–4 recorded | Switch built; off until a cheap offline test says early-game learning is short of samples | Off |
| c. `fastNoise: false` | In | On |
| d. Opponent mix; eval opponents | In | On |
| e. Card-ID dropout | Out of epyc-3 (optional switch, built last) | Off |
| f. Head decoupling: knobs and A/B script | In. Settings come from the home-PC A/B on epyc-2 shards | epyc-2's settings unless the A/B has passed |
| g. Edge keys by card id | Switch built; for the coach first | Off in training |
| g. Leftover simulations, `maxConsidered` per use | Switch built; values from the home-PC match already queued | Off / 16 |
| h. Behaviour telemetry | In | On |
| i. Seed the window from epyc-2; scorer; launch checks; cadence fix; strict slots | In | On |

Why stage it: epyc-2 is still climbing at about +6 Elo an hour (CHANGELOG, z 9.8). If six changes go live at once and
the trend changes, nobody can say which one did it. With the staging above, launch changes two things that affect
play (c and d), and each later switch gets its own before/after window on the training-game trend.

## 2. What I measured today

| Quantity | Value | Source |
|---|---|---|
| Newest epyc-2 checkpoint | step 19,250, schema hash 2349895024, medium, 4.72M parameters (not "about 6M") | `runs/epyc-2/ckpt/latest.pt` |
| A net with an extra head, loaded from that checkpoint | value and logits **bit-identical** (`torch.equal`) on 256 held-out positions, CPU fp32 | prototype subclass, not committed |
| Bytes per recorded position | 36.0 KB mean (2,813 positions from 12 recent shards) | `runs/epyc-2/shards` |
| Trainer memory | 73.5 GB RSS with 2.0M positions + 16k held out. "About 60 GB" is really about 72 GB | `ps` |
| Box memory | 503 GB total, 375 GB available | `free` |
| Positions per game | 28.5 (whole run), 29.3 (newest shards) | worker stats |
| Positions from turns 0–3 (`turn < 4`) | 7.6%, about 2.2 per game | newest shards |
| Cost of recording every decision with `turn < 4` | +23% positions per game, +10% simulations per game | same sample |
| Wall time per game, last 12 h | all games 443 s per lane; vs `best` 487 s, vs SearchAI 239 s, vs bot 204 s | worker stats, `w*-opponents.jsonl` |
| Training games, last 12 h | vs SearchAI 53.0% (n 2,282), vs bot 86.3% (n 2,432), vs `best` 52.1% (n 2,379) | same |
| One eval | 111 minutes at 8 processes (SearchAI 80 games 48 min, `best` 20 games 32 min, bot 120 games 62 min), every ~2.7 h | `eval/progress-*.jsonl` |
| Simulations actually run in a 96-sim search | 88 with 16 options, 92 with 5–7, 94 with 11, 96 with 2, 3, 4 or 8 | the loop at `mcts.ts:206-218`, replayed in a script |
| Simulations actually run in a 24-sim fast search | 19 with 5 options, 20 with 6, 23 with 7, 24 otherwise; with 16 options no candidate gets more than 2 visits | same |

Two consequences used later:
- A net-vs-net eval game costs about 2.7 times a SearchAI game. Frozen-checkpoint anchors inside the regular eval are
  expensive; 20 games of one is another 32 minutes for a ±22-point reading.
- A SearchAI training game is cheaper than a self-play game and about as cheap per recorded position, so moving the
  bot's share to SearchAI costs almost nothing.

## 3. How the hard constraints are met

| # | Constraint | How |
|---|---|---|
| 1 | Start from epyc-2's newest checkpoint with identical outputs | No new network inputs and no encoder change (schema hash stays 2349895024). The only new parameters are one auxiliary head that reads the global token and feeds nothing back. `forward()` still returns `(value, logits)` from the same graph. Prototype check above; committed test in section 4.0 |
| 2 | No hidden information in inputs | The RFO1 observation frame is untouched. New fields sit after the policy target in the shard record, outside the frame. A test checks the frame bytes are unchanged; `leak.test.ts` is not touched |
| 3 | Engine untouched | All changes are under `src/ai/selfplay`, `tools`, `scripts`, `python/riftzero`, `config`. Point timelines are read from `GameState` at the decision points the game loop already visits |
| 4 | Old shards loadable | The new fields are a trailer inside the existing length-prefixed record. A record without a trailer loads with its auxiliary mask off. The current reader already skips trailing bytes (`dataset.py:47-57`), so epyc-2's code can also read epyc-3 shards, which keeps rollback open |
| 5 | Every change switchable, defaults reproduce epyc-2 | Table of keys in section 7. Gate: `tools/perf-golden.sh check` against a baseline recorded on `main`, and a shard byte-equality test with all defaults |
| 6 | Replay memory | Section 6: +0.15 GB for the trailer; +14 to 17 GB only if item b is switched on and the window is enlarged to hold the same number of games |
| 7 | Determinism | No new draw from `state.rng` or the worker rng in any default path. Item b reuses the one draw `SearchAgent.choose` already makes. Trainer masks use a `torch.Generator` seeded from the run seed and the step |

## 4. Items

### 4.0 Groundwork: the extra head and the step-0 proof (needed by a; blocks everything)

- **What.** `RiftNet` gains an optional `aux_head = Linear(d, d) → GELU → Linear(d, K)` on the global token, defined
  last in `__init__` so existing parameter order is unchanged. The last layer is zero-initialised, so the head outputs
  0 and passes no gradient into the trunk until it has learnt something. `forward(..., return_aux=False)` returns
  `(value, logits)` exactly as now; the trainer passes `return_aux=True`. The inference server and ONNX export never
  compute the head.
- **Loading.** One helper, `load_weights(model, state)`: no unexpected keys, and missing keys must all start with
  `aux_head.`. Used by trainer resume, `initFrom` and `build_from_checkpoint`. For `initFrom`, the model is built from
  the checkpoint's `model_cfg` with `aux` taken from the run config. An old checkpoint (no `aux` key) served as an
  anchor is built without the head.
- **K = 6 from step 0** (final point difference, my points gained, opponent's points gained, turns left, later search
  value, one spare). Outputs with weight 0 get zero gradient, and AdamW leaves them alone. Building all six now avoids
  changing the optimizer's parameter list in mid-run, which `Optimizer.load_state_dict` rejects.
- **Config.** `model.aux: 0` (default: no head, the epyc-2 model). epyc-3: 6.
- **Files.** `python/riftzero/model.py`, `train.py` (three load sites), `torch_backend.py`.
- **Tests** (`python/tests/test_epyc3_init.py`, CPU, torch threads ≤ 8):
  1. Synthetic, always runs: random old-style net → checkpoint dict → new init path with `aux: 6` → `torch.equal` on
     value and logits for a fixture batch, in eval and train mode; shared `state_dict` entries equal; new keys all
     `aux_head.*`.
  2. Real, skipped when the files are absent: the same with `runs/epyc-2/ckpt/latest.pt` and 256 positions from
     `runs/epyc-2/holdout` (both opened read-only), and the schema hash equal to the run's.
  3. Round trip: `save_checkpoint` to a temp dir → `build_from_checkpoint` (the server's path) → same outputs.
  4. A run-time guard: at an `initFrom` start the trainer runs 32 seeded positions through both nets on CPU and
     refuses to write checkpoint 0 unless they are equal.
- **Risk.** Low. +67k parameters (+1.4%), +0.8 MB per checkpoint, no inference cost.

### a. Auxiliary value targets: in (record now, train after an A/B)

- **Precedent.** KataGo trains ownership and score heads beside the win/loss value; its paper's ablation credits them
  with roughly a 1.6x learning speed-up, and later versions add short-horizon value and score targets as further
  heads. Lc0 trains a moves-left head. In all of these the main value stays win/loss and the extra heads shape the
  trunk. That precedent is from Go and chess; for a card game with heavy hidden information it is plausible, not
  established, which is why the loss weights start at 0.
- **Recorded** (`selfplay.recordAux: true`), a 32-byte trailer after `pi` in each record, raw facts only so the
  trainer decides scaling:

  | Field | Type | Meaning |
  |---|---|---|
  | `gameId` | u32 | worker id and a per-worker game counter; no rng draw |
  | `turn`, `finalTurn` | u16, u16 | `g.turn` at the position and at the end |
  | `oppKind`, `flags`, `victoryScore`, reserved | 4 × u8 | self/best/bot/searchai/anchor; flags: timeout, recorded by the early-turn rule |
  | `nowMy`, `nowOpp` | u8, u8 | points at the position |
  | `nextMy`, `nextOpp` | u8, u8 | points at the first decision of turn ≥ `turn + 2`, or at the end. That covers the rest of this turn, the whole next turn, and the hold scoring at the start of the turn after |
  | `finalMy`, `finalOpp`, 2 reserved | 4 × u8 | final points |
  | `qNext` | f32 | search value of the same player's first recorded position at turn ≥ `turn + 2`, else z |
  | reserved | f32 | — |

  `playGame` snapshots both players' points at the first decision of each turn (it already detects the turn change at
  `game.ts:99`); `SearchAgent.choose` stores turn and points with the position; `assignOutcome` fills the rest.
  `gameId` and `oppKind` are there for measurement: bootstrap by game, matchup-adjusted figures, and testing later
  whether value should be trained on fixed-opponent games at all.
- **Targets derived in the trainer.** `ptsDiff = clip((finalMy − finalOpp) / victoryScore, −1, 1)`;
  `myGain = min(1, (nextMy − nowMy) / 4)`; `oppGain` likewise; `turnsLeft = min(1, (finalTurn − turn) / 20)`; `qNext`.
  The divisor 4 is a guess; check the clip rate on the first epyc-3 shards and change it before any weight is set.
- **Loss.** `loss = loss_pi + valueWeight · loss_v + Σ_k w_k · mean over records with a trailer of (aux_k − target_k)²`.
  Records without a trailer (all epyc-2 shards, bot-game shards) are masked out of the auxiliary terms only.
- **Config.** `selfplay.recordAux: false`; `model.aux: 0`; `train.auxWeights: {}` (all 0). epyc-3 launch: `true`, `6`,
  all 0. Candidate values for the A/B: `ptsDiff` 0.5, `myGain` 0.25, `oppGain` 0.25, others 0.
- **Files.** `src/ai/selfplay/game.ts`, `shards.ts`, `opponents.ts`, `worker.ts`, `config.ts`;
  `python/riftzero/dataset.py` (`Record.ext: bytes | None`, `make_batch` → `aux`, `aux_mask`), `train.py`, `config.py`.
- **Tests.** TS: trailer round trip; a scripted game with a known point timeline gives the expected `next*` and
  `final*`; with `recordAux` off the shard is byte-identical to today's (fixture); with it on, each record's RFO1
  frame is byte-identical to the same position recorded without it. Python: mixed v1/v2 batch, mask off for v1, loss
  finite, a batch of only v1 records gives exactly today's loss.
- **How we will know.** Offline A/B on an epyc-3 bundle once about 500k positions carry trailers (5–6 hours after
  launch), using the script from item f: same checkpoint, same data, same steps, weights 0 against the candidate
  weights. Score on at least 150k positions from later games:
  - held-out value correlation overall and by stage, with a paired bootstrap over `gameId`;
  - the gap between in-window and unseen games (0.78 against 0.64 today);
  - held-out policy cross-entropy, which must not rise by more than 0.005.
  Adopt if the overall held-out correlation rises by 0.02 or more with the bootstrap interval clear of 0, then
  switch on by a trainer restart. In the live run the same figures have been flat at 0.60–0.64 since step 3,000 with
  ±0.015 jitter, so a real gain shows within one window turnover (18–25 hours).
- **Risk.** Recording: none to play. Training: the heads could pull trunk capacity towards point-chasing; the zero
  initialisation and the A/B bound that. The A/B cannot run before launch because epyc-2 shards have no trailers;
  rebuilding the targets from epyc-2's sparse positions would be guesswork.
- **Mixing into the search value: out.** A net started from epyc-2 has untrained heads, so mixing changes play from
  step 0 for nothing. DouZero's authors report that agents trained for points and agents trained for wins play
  differently; a win is the objective here. Revisit once the heads are trained, with a paired match.

### b. Record every decision in turns 0–4: switch built, off at launch

- **Why not on.** The early-game value is weak mostly because the result is barely knowable there: a predictor that
  knows only the two decks scores 0.26–0.34 and the net 0.34–0.40 (reviews). Positions from the same early turns of
  the same game share one result, so four times the positions is not four times the evidence. The cost is real: +10%
  simulations, so 9% fewer games an hour, when independent games are what the value head is short of. KataGo
  randomises the cap uniformly and does not oversample openings. So the benefit is plausible, not shown.
- **Rule.** In `SearchAgent.choose`, for a recording agent only:
  `full = draw < (turn < search.fullUntilTurn ? 1 : fullProb)`, with the same single rng draw as today, so the
  stream is unchanged. A non-recording `best` or anchor opponent keeps the plain cap.
- **Config.** `search.fullUntilTurn: 0` (off). The review's proposal is 4.
- **Files.** `src/ai/selfplay/game.ts`, `config.ts`, `python/riftzero/config.py`. The trailer flag marks such records.
- **Tests.** Off: perf-golden hashes unchanged. On: every decision with `turn < 4` is recorded, later ones at about
  `fullProb`, and the rng stream length per game is the same as off for the same decisions.
- **The test that decides (offline, part of the item f script, about an hour).** Thin the turn 0–3 positions of an
  epyc-2 bundle to 50% and 25%, train each arm the same number of steps, and score early-game policy agreement and
  matchup-adjusted early value on unseen games. If halving them costs nothing, quadrupling them will buy nothing.
  If the figures fall with thinning, switch on by a worker restart and raise `train.replayPositions` to 2.46M so the
  window holds as many games as before (section 6).
- **Risk if switched on.** Fewer games per hour; a wider memorisation gap in the early bucket. Both are visible in
  `held_v_corr_t0_4` against the in-window figure within a day.

### c. No exploration noise on fast moves: in, on at launch

- **Precedent.** KataGo's playout-cap randomisation: the fast searches are not recorded and run without root noise,
  so the game continues with strong moves. This is the setup the cap was designed for.
- **Evidence in the run.** Training games score about 20 points lower against SearchAI than evals on the same weights
  (53% against 72–77%); noise on the 75% of moves that are never recorded is part of that. Those moves decide who
  wins, so their noise goes straight into z. `fastNoise: false` at 24 simulations was never tested (review finding 7).
- **Rule.** Already built: `search.fastNoise` (`game.ts:38`). Recorded searches keep Gumbel noise.
- **Config.** `search.fastNoise: true` (default). epyc-3: `false`. **Files:** config only. **Tests:** existing
  (`tests/ai/selfplay/filters.test.ts`).
- **How we will know.**
  - Within 2 hours: training-game win rates against SearchAI and the bot step up at once. That is a level shift, not
    learning, so `tools/opp-trend.py` must be read with `--since` the launch.
  - Within 2 hours: the correlation of the recorded search value q with the result in new shards (0.645 on epyc-2) should
    rise if z is less noisy.
  - Over 24–48 hours: held-out value correlation on epyc-3's own frozen set, and the training-game trend.
- **Risk.** Less variety in the positions visited. Riftbound's shuffles and hidden hands supply variety that Go lacks,
  and a quarter of the moves keep their noise. Watch the per-matchup game counts and policy entropy for a collapse.

### d. Opponent mix and eval opponents: in

- **Training mix.** `selfplay.opponents.weights`: `{ self: 0.85, best: 0.03, anchor: 0.02, bot: 0.01, searchai: 0.09 }`
  (today 0.85 / 0.05 / — / 0.05 / 0.05).
  - The net beats the bot 86% in training games, so those games teach little. 1% stays as a tripwire for the
    forgetting seen on epyc-1.
  - SearchAI at 9% gives about 350 games an hour for the main trend measure (today about 190), at no throughput cost.
  - `anchor` is new: one frozen checkpoint (epyc-2's last) as a fixed past self, about 78 games an hour. OpenAI Five
    played 20% of games against past selves for the same reason. It gives a trend against an opponent that never
    changes and is not hand-written, with about 1,900 games a day, where 20 eval games would give ±22 points.
- **Eval.** `eval.opponents: [searchai, searchai-strong, bot]`,
  `eval.gamesByOpponent: { searchai: 80, searchai-strong: 40, bot: 40 }`, `eval.dealSeed: 1` kept, so the SearchAI row
  stays comparable deal by deal with every epyc-2 eval since step 9,751.
  - `searchai-strong` is SearchAI with a larger budget (`eval.searchAiStrong`, proposed
    `{ turnNodes: 390, replanNodes: 180, turnBudget: 1020 }`, three times the defaults at `src/ai/search.ts:71`). It is
    never used in training.
  - **Calibrate it first:** 200 paired games of strong against default SearchAI, CPU only, home PC. Nobody has
    measured that a larger budget makes SearchAI stronger. If it scores under 55%, drop it and rely on the anchor.
  - `best` leaves the regular eval (20 games carry no information and cost 32 minutes). `anchor:<k>` exists as an
    eval opponent for on-demand matches (`tools/train-eval.ts --opponents anchor:0`), for example from a bundle on
    the home PC, with up to three anchors.
  - Expected eval time: 48 + about 30–40 + 21 minutes, no longer than today's 111. The strong-SearchAI figure is an
    estimate; read the first eval's timing.
- **Config.** `selfplay.opponents.weights.anchor: 0`; `eval.anchors: []` (checkpoint paths; the launcher copies them to
  `ckpt/anchor<k>.pt`, served as slots 3–5); `eval.searchAiStrong: {}`.
- **Files.** `src/ai/selfplay/config.ts` and `python/riftzero/config.py` (`OPPONENT_KINDS`), `opponents.ts`,
  `client.ts` (slot constants), `tools/train-eval.ts`, `python/riftzero/torch_backend.py`, `mock_backend.py`,
  `launch.py`, `tools/opp-trend.py`, dashboard panel.
- **Tests.** Weight parsing in both languages; with `anchor: 0` the rng stream and games are unchanged (perf-golden);
  mock-server test that slot 3 answers with the anchor's weights; **a request for a slot that is not loaded is an
  error** (today `torch_backend.py:82-84` silently serves slot 0, which would turn an anchor match into a mirror).
- **How we will know.** It is measurement. Watch that the SearchAI trend and the anchor trend move together; if the
  net gains on SearchAI but not on the anchor or on strong SearchAI, it is learning the yardstick.
- **Risk.** More SearchAI in training invites exploiting SearchAI. That is what the two unseen yardsticks are for.

### e. Card-ID dropout: out of epyc-3

One line: it only pays when the deck pool widens, epyc-3 keeps the four decks, and it needs neither a new run nor a
new shard format, so it can wait. If it is built anyway (last in the order of work), note that it cannot be done in
the collate step: the static card features are looked up through the same index (`model.py:90`), so the mask has to
zero only the `card_emb` term inside `forward`, in training mode. `train.cardIdDropout: 0.0`.

### f. Decoupling the heads: in (knobs and the A/B script; settings from the A/B)

- **Evidence.** Policy cross-entropy is the same on unseen games and on games trained on for 8–10 hours, and the
  search overrules the policy's first choice in 37% of decisions, so the policy can take more passes. The value head
  was best at 1.2–1.6 passes and worse beyond (CHANGELOG 2026-11-28, fresh nets). One setting throttles both.
- **Precedent.** AlphaGo Zero's supervised net and Lc0 both handle value over-fitting with a smaller value-loss
  weight. Those systems train with SGD. This trainer uses AdamW, which normalises each parameter's gradient, so a
  smaller `valueWeight` changes the mix of gradients in the shared trunk but does **not** slow the value head's own
  two layers (66k parameters). That is my reading of the optimizer, not a measurement, and it is the reason for
  the second knob.
- **Knobs.**
  - `train.valueWeight` (exists, default 1.0).
  - `train.valueSampleFrac` (new, default 1.0): each sample counts in the value loss with this probability;
    `loss_v` is the mean over the kept samples. Effective value reuse = `maxSampleReuse × valueSampleFrac`, so
    reuse 4 with 0.375 gives the policy 4 passes and the value 1.5. Mask from a seeded `torch.Generator`.
  - Learning rate: `train.lr`, `train.schedule`, `train.warmupSteps` already exist and already win over the
    checkpoint on resume. No new key.
- **The A/B, delivered as three pieces.**
  1. `tools/make-ab-bundle.sh <run> <step>`: on the EPYC, read-only. Packs the checkpoint, schema files, config,
     about 1M positions of consecutive shard files as `train/`, and the 150k positions written after them as `test/`
     (whole files, so unseen games). About 40 GB.
  2. `python -m riftzero.score --ckpt … --shards …`: value correlation and MSE overall, by stage and matchup-adjusted
     (decks read from the legend rows of the observation); policy cross-entropy and top-choice agreement by decision
     kind; auxiliary-head R² when trailers exist; paired bootstrap between two checkpoints (by `gameId` when present,
     by shard file otherwise). Runs on CPU.
  3. `scripts/ab-heads.sh <bundle> "<arms>"`: for each arm, a run directory with `train.initFrom` the bundle
     checkpoint, the shards linked in, no hold-out, and a new `riftzero.train --offline` flag that exits when the
     reuse budget is spent. Then the scorer, then a summary table. Optionally two matches per arm against the
     baseline on fixed deals through `tools/train-eval.ts` (baseline in the `best` slot; a new `best:N` opponent gives
     the raw-policy match with N = 0).

  | Arm | Reuse | valueWeight | valueSampleFrac | lr | Purpose |
  |---|---|---|---|---|---|
  | A0 | 1.5 | 1.0 | 1.0 | 3e-4 | baseline: epyc-2 continued |
  | A1 | 4 | 1.0 | 1.0 | 3e-4 | control: policy should gain, value should fall |
  | A2 | 4 | 0.25 | 1.0 | 3e-4 | the established method |
  | A3 | 4 | 1.0 | 0.375 | 3e-4 | true separate reuse |
  | A4 | 1.5 | 1.0 | 1.0 | 1e-4 | learning rate alone |
  | A5 | best of A2/A3 | | | 1e-4 | combination |

- **Rule for adopting.** Take the arm with the best held-out policy top-choice agreement among arms whose held-out
  value correlation is not more than 0.01 below A0 (paired bootstrap), provided it does not lose a 200-game 96-sim
  match to A0 (not below 45%). If no arm qualifies, epyc-3 launches with epyc-2's settings.
- **Files.** `python/riftzero/train.py`, `config.py`, new `score.py`; `tools/make-ab-bundle.sh`, `scripts/ab-heads.sh`;
  `tools/train-eval.ts` (`best:N`).
- **Tests.** `valueSampleFrac: 1.0` gives exactly today's loss on a fixture batch; 0.5 with a fixed seed masks the
  expected samples and is repeatable; `--offline` stops at the budget; the scorer on a fixture shard matches
  `held_out_score`; the bundle script against a fixture run directory.
- **How long.** Unknown: the 5070 Ti's unthrottled steps per second on the medium net was never recorded. On a 1M
  bundle the reuse-1.5 arms are 5,900 steps each and the reuse-4 arms 15,600 each. Read the rate from the first arm's log; if the set would
  take more than a night, halve the bundle.
- **Operational consequence if reuse rises.** Steps per hour scale with reuse. At reuse 4, `ckptEverySteps: 250` would
  mean a checkpoint every 6 minutes and an eval every 36, and one eval takes 111. Scale `ckptEverySteps` by the same
  factor (650 at reuse 4). epyc-1 ran the trainer at reuse 4 on this card, so the GPU can do it, but check games per
  hour afterwards because the trainer shares the card with the four servers.
- **Risk.** Low for the knobs (defaults are exact). The A/B is on static data, so it shows what each setting does with
  1M positions, not how the changed net then changes self-play.

### g. Search: three switches, none on in training at launch

**g1. Edge keys by card id.**
- **Precedent.** Information-set MCTS (Cowling, Powley and Whitehouse) identifies an edge by the move, and a move is
  "play this card", not "play whatever sits in hand slot 3". Today the key is the JSON of the action
  (`factored-env.ts:58`), which names an object id, and determinisation deals a different card to that id in each
  simulation.
- **Rule.** With `env.cardKeys` on, when building keys: an object that is the action's own card (`playCard.obj`,
  `hide.obj`, `activate.obj`), or a `choose` option or sub-option that is an object, is written as `c:<cardId>` if it
  is in a hand, a main deck, a rune deck or face down; objects referred to as targets on the board keep their ids.
  If two options in one list get the same key, the later ones get `#1`, `#2`. Option indices, the root policy target
  and the partial-decision replay (which uses option ids) do not change. The game loop finds a rolled-back bot action
  through `ch.actions`, not through the key.
- **Config.** `env.cardKeys: false`. Per use: training and eval through the run's `env`, A/B through
  `tools/train-eval.ts --env`, the coach through its own `NNCoach` filters.
- **Files.** `src/ai/selfplay/factored-env.ts`, `env.ts`, `game.ts` (the rollback lookup), `nn-evaluator.ts`.
- **Tests.** Off: keys byte-identical to today over a few hundred bot-game positions. On: across 50 determinisations
  of a state where the opponent holds two different cards, "opponent plays X" has one key whenever X is in hand and
  never names another card; keys are unique in every list; same seed gives the same search; a rolled-back root option
  still gets zero target mass.
- **How we will know.** Home PC, same weights, 800 simulations, card keys against object keys head to head on the
  fixed deals (200 games, roughly 5 hours), plus a 96-sim head-to-head as a no-harm check. Coach: adopt at 55% or
  better. Training: adopt only if the 96-sim match is not below 50%.
- **Risk.** Splitting one edge into several thins a tree that is already thin at 96 simulations. That is why training
  stays on object keys until the match says otherwise.

**g2. Leftover simulations.**
- **Precedent.** The reference implementation of Gumbel search (DeepMind's `mctx`) keeps visiting the last two
  candidates until the budget is spent. Ours stops after the planned rounds.
- **Rule.** With `search.useLeftoverSims` on, after the last round the remaining budget is shared between the two
  best surviving candidates in turn.
- **Size.** In a 96-sim search: 8 with 16 options, 4 with 5–7 (the average list has 5.6 options). In a 24-sim fast
  search: 4–5 of 24 with 5 or 6 options, which is the largest share. At 800: at most 8. This is the configured budget
  finally being run, so it costs that many simulations. Do not expect a measurable strength change; 192 against 96
  was 60–40.
- **Config.** `search.useLeftoverSims: false`. On for the coach. Training and eval stay off so evals remain
  comparable with epyc-2's.
- **Files.** `src/ai/selfplay/mcts.ts`, `config.ts`, `python/riftzero/config.py`.
- **Tests.** Off: identical search results (existing golden). On: simulations run equal the budget for 2–16 options
  when none is wasted; the extra visits go only to the final two.

**g3. `maxConsidered` per use.**
- `search.maxConsidered` (training) and `evalSearch.maxConsidered` (eval) are already separate, and
  `--mine-considered` exists. Missing: `search.fastMaxConsidered` (default: same as `maxConsidered`) for the 24-sim
  fast searches, where a 16-option list gets one or two visits per candidate, and a coach setting (pass
  `maxConsidered` through `NNCoach.connect`'s `search`).
- Values come from the home-PC match already handed off (`docs/runs/home-considered-match-2026-11-30.md`: 96m8, 32m8,
  32m4, 96m4, 400m8). No value changes without it. With 8 candidates the rounds use all 96 simulations for lists of
  8 or more options, so g2 then only matters for lists of 5–7.

### h. Behaviour telemetry: in, on at launch

- **Why.** The rune starvation was found by looking at behaviour, not at losses, and so far only runes by turn is
  logged.
- **What.** In `playGame`, for each seat, by that seat's own turn number 1–8, keyed by who sits there (`net`,
  `searchai`, `bot`, `best`, `anchor`):
  - energy left when the seat ends its turn (ready runes plus floating energy at the `endTurn` choice);
  - cards played that turn (`playCard` actions applied; `FactoredEnv` keeps the last applied action on its state);
  - passes and end-turns chosen while a `playCard` option was offered, over all passes and end-turns.
  SearchAI's figures come from the same games, because the option list is built for every seat before the agent is
  asked. No rng draw, no change to play.
- **Config.** `selfplay.behaviourStats: false`. epyc-3: `true`.
- **Files.** `src/ai/selfplay/game.ts`, `factored-env.ts`, `worker.ts` (stats file), `python/riftzero/dashboard.py`
  and a `tools/behaviour.py` table beside `tools/runes-by-turn.py`.
- **Tests.** A scripted game with known plays gives the expected counts; perf-golden hashes unchanged with it on.
- **How we will know.** It is a diagnostic: the first table, an hour after launch, either shows the net wasting
  energy or passing with plays available compared with SearchAI, or it does not.
- **Risk.** None to play; a little per-decision work in the worker (count two fields and scan the option list).

### i. Other changes the run's evidence supports

1. **Seed epyc-3's window from epyc-2's shards** (`train.seedShardsFrom: null`). At the first refresh the window loads
   that directory's files, oldest first, as already-seen (not counted towards the reuse budget), skipping the names
   in that run's `holdout/`. This is a continuation, not extra exposure: in a FIFO window every position gets `reuse`
   samples over its lifetime whatever the capacity, and the seeded positions simply finish theirs. The alternative, an
   empty window, would throw away the roughly 68,000 games now in memory when games are what the value head lacks.
   Tests: seeded files never enter `held`, are not counted in `positions_seen`, and are pushed out in order.
2. **A new run name with `initFrom`,** as epyc-1 → epyc-2 did: optimizer reset and 500 warm-up steps, a new frozen
   held-out set whose records carry trailers, a clean trend series. epyc-2's directory stays intact, so rollback is
   restarting epyc-2.
3. **Launch checks, in the launcher's first minutes:** the step-0 identity guard (4.0), and the first eval at step 0
   on `dealSeed: 1`, which must land near epyc-2's 58–62 of 80 against SearchAI. Under 50 means something broke.
4. **`ckptEverySteps` follows reuse** (see f).
5. **Strict model slots** (see d).

## 5. Left out, one line each

- **Auxiliary values in the search value:** untrained at step 0, and point-seeking is not win-seeking.
- **Text embeddings:** any encoder feature change alters the schema hash, which drops the checkpoint and the window; a
  zero-initialised side table would pass constraint 1 but, like dropout, only pays when the pool widens.
- **Per-head learning rates:** parameter groups complicate the resume code that makes the config win;
  `valueSampleFrac` covers the need.
- **Carrying the optimizer state across `initFrom`:** needs index surgery for the new head; the reset worked for epyc-2.
- **Lower `fullProb` (fewer positions per game):** starves the policy further until f is settled; one variable at a time.
- **Weight averaging (SWA/EMA) of published nets:** used by KataGo and Lc0, but nothing in this run points to
  checkpoint noise as the limit.
- **`cScale`, `cVisit`, `cPuct`, first-play urgency:** untested and no evidence either way.
- **`autoPassOwnChain`:** a real response exists in 35% of those windows.
- **In-step RNG reseed:** no strength effect and not a network input; fix with its audit test separately.
- **Wider deck pool, supervised start, larger model, dropout, weight decay:** deferred or already tested without gain.
- **Perfect-information inputs for a training-only critic (Suphx's oracle guiding):** forbidden by constraint 2.
- **Opponent modelling in determinisation:** a research item, not a restart item.
- **Stratified eval deals:** would break the deal-by-deal comparison with the six evals on `dealSeed: 1`.

## 6. Replay memory and disk

| Change | Disk | Trainer RAM |
|---|---|---|
| Today | 36.0 KB per position; 61 GB for 8,000 files | 73.5 GB for 2.0M + 16k |
| Trailer, 32 bytes per record | +64 MB per 2M positions (+0.09%) | about +0.15 GB (one 65-byte `bytes` object and a pointer per record) |
| Auxiliary head | +0.8 MB per checkpoint | negligible |
| Seeding from epyc-2 | none (files are read in place) | none (same window) |
| Item b on, same positions | none | none, but the window then holds 19% fewer games |
| Item b on, window raised to 2.46M to hold the same games | +23% shard bytes per game | +14 to 17 GB (0.46M positions at 30–36 KB) |

The box has 375 GB available, so none of this is a constraint.

## 7. Config keys

New keys, all defaulting to epyc-2's behaviour:

| Key | Default | epyc-3 at launch |
|---|---|---|
| `model.aux` | 0 | 6 |
| `selfplay.recordAux` | false | true |
| `train.auxWeights` | {} | {} (set after the A/B) |
| `train.valueSampleFrac` | 1.0 | 1.0, or the A/B's value |
| `train.seedShardsFrom` | null | `runs/epyc-2/shards` |
| `search.fullUntilTurn` | 0 | 0 |
| `search.fastMaxConsidered` | null | null, or the match's value |
| `search.useLeftoverSims` | false | false |
| `env.cardKeys` | false | false |
| `selfplay.opponents.weights.anchor` | 0 | 0.02 |
| `eval.anchors` | [] | [epyc-2's last checkpoint] |
| `eval.searchAiStrong` | {} | set after calibration |
| `selfplay.behaviourStats` | false | true |
| `train.cardIdDropout` (if built) | 0.0 | 0.0 |

Existing keys that change in `config/train-epyc-3.yaml`: `run.name`, `train.initFrom`, `search.fastNoise: false`,
`selfplay.opponents.weights`, `eval.opponents`, `eval.gamesByOpponent`; and, only if the A/B passes,
`train.maxSampleReuse`, `train.valueWeight`, `train.lr`, `train.ckptEverySteps`.

## 8. Order of work

Search work (step 5) is independent of the rest and fits the existing `feat/epyc-3-search` branch; everything else is
on `feat/epyc-3`.

1. **Head and step-0 proof** (4.0). Nothing else is worth building if this fails. It passed as a prototype today.
2. **Head-decoupling knobs, scorer, bundle and A/B scripts** (f). Then make the epyc-2 bundle and hand it to the home
   PC, so the A/B runs while the rest is built. Include the two thinning arms for item b.
3. **Shard trailer, reader, auxiliary loss, seeding** (a, i1).
4. **Worker side:** telemetry (h), `fullUntilTurn` (b), `anchor` opponent, slots and eval opponents (d).
5. **Search:** card keys, leftover simulations, `fastMaxConsidered` and the coach setting (g).
6. **Gates, all with default config first:** `npx tsc -p .`; targeted tests; Python tests; the full suite and
   `tools/perf-golden.sh check` against a baseline recorded on `main` (both under the heavy-job lock; the hashes must
   be identical); `tests/ai/encode/leak.test.ts`; a mock-backend smoke with epyc-3's settings in a scratch runs
   directory on ports 48100+, which must end with shards that carry trailers and a trainer that read them. No engine
   file changes, so no fuzzer run is needed; confirm with `git diff --stat main -- src/engine src/cards` being empty.
7. **Calibrations off the box:** strong SearchAI against SearchAI (CPU); the queued `maxConsidered` match; the A/B.
8. **`config/train-epyc-3.yaml`, CHANGELOG, TRAINING.md, and a written summary for Jonathon.** He decides when to
   stop epyc-2 and start epyc-3.
9. **After launch:**
   - 2 hours: errors 0, games per hour, the step-0 eval, the q-against-result correlation, the first behaviour
     table, the clip rate of the point-gain targets;
   - 6–12 hours: epyc-3 bundle → auxiliary-weight A/B on the home PC → trainer restart if it passes;
   - when the home PC is free: the 800-sim card-key match → coach setting;
   - each later switch gets at least 24 hours on the training-game trend before the next.
10. **Card-ID dropout** (e), only if wanted before the pool widens.

## 9. What I did not check

- The 5070 Ti's training speed, so the A/B's duration is unknown.
- Whether a larger budget makes SearchAI stronger.
- How often a search at 96 or 800 simulations actually reaches a hidden-card play, which is what g1's gain depends on.
- The clip rate of "points gained by turn + 2" at a divisor of 4.
- The KataGo, Lc0, AlphaGo Zero, DouZero and mctx details are from memory.
- I ran no strength match and no test suite; the only code I ran was the read-only tallies and the prototype head check.
