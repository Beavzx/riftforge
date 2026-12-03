# epyc-3: build specification

Written 2026-11-30 in the `feat/epyc-3` worktree (main b41acde + merge 43f39a8; `searchai:strong` from main 16643a7 is
assumed merged before building). It merges `docs/ai/epyc-3-design-A-low-risk.md` (A), `docs/ai/epyc-3-design-B-high-gain.md`
(B), `docs/audits/2026-11-30-pipeline-audit.md` (audit) and the CHANGELOG from 2026-11-29 on, under Jonathon's decisions:

- Same deck pool (four home decks), same network size (medium, 4.72M parameters).
- A **new, strictly additive encoder schema**: new information only as extra columns on existing rows (global G, entity
  F, action A, static card table S). No new row types, no new pointer roles, no removed or redefined feature.
- **Network surgery**: epyc-2's final weights copied into the wider net, so epyc-3 at step 0 reproduces epyc-2. That net
  is also frozen as the `epyc-2` eval opponent (anchor), served in its own slot of the same inference servers.
- Design A's discipline: at launch only what is established; everything else is a config switch turned on later, one at
  a time, each with a before/after window.

What epyc-3 inherits from main without re-specifying (CHANGELOG 2026-11-30, "Pipeline-audit fixes"): `train.emaDecay`,
`train.freshCheck`, `telemetry.behaviour`, `harness.botRollbackFix`, `eval.rngPerGame`, the four `env.*` move filters
(`legendPayment`, `autoAcceptFree`, `hideIdleAdds`, `dedupOptions`), `searchai:strong`, `tools/opp-trend.py`.

Nothing in this document has been built. "Measured" means measured today; one prototype was run (section 4.3).

*Update 2026-12-02 (branch `e3/integration`).* Everything up to §4.5 is built (CHANGELOG 2026-11-30). Commit 7b426ed
slimmed the launch after the 2026-12-01 review: opponent mix and `fastNoise` as epyc-2, the move filters as epyc-2 runs
them, the frozen epyc-2 (80 games) the main eval line (items 11–13, §6). Added on Jonathon's approval of 2026-12-01:
seen-card memory as v2 input columns (§4.6, item 30), the determiniser respecting it (§4.6, item 31, a staged switch)
and a hidden-card prediction head trained as a target only (§5.5, item 32, a staged switch). Schema v2 is now hash
3747784266 (G 187, F 136, A 153, S 282).

## 1. Summary

| # | Item | Decision | At launch | Evidence | Cost |
|---|---|---|---|---|---|
| 1 | Schema v2, additive, selected per run (`encoder.schema: 2`) | In | On | Decisions 2–3; a per-run switch keeps main's default = epyc-2 and keeps epyc-2 restartable from main (§3.1) | Encoder +≤15% time (budget); shards +~25% bytes |
| 2 | Chain-item targets (audit finding 2) | In | On | 87/87 retargeted chain responses encode byte-identically today; targeted item present in 12.1% of positions | 8 F + 2 G columns |
| 3 | Earlier answers in one play (Falling Star) | In | On | 71/71 Falling Star pairs byte-identical; 0.95% of positions | 1 F + 3 G + 1 A columns |
| 4 | Per-turn history: plays this turn (Legion), once-per-turn use, delayed effects | In | On | Legion live in 30–43% of decisions with a Legion card in hand; used once-per-turn in 13–26% of decisions; delayed effect in 1.4–5.9% | 3 F + 9 G columns |
| 5 | Equipment ↔ host link | In | On | Audit: negligible on this pool; free to add in this break | 4 F columns |
| 6 | Token identity: 5 one-hot columns, card index stays 1 | In | On | Tokens in 52% of positions, 26% of board unit rows share the hidden-card row | 5 F columns |
| 7 | Card effect features from the engine's card scripts | In | On | Prototype: 1,053 of 1,103 cards scripted; effect verbs read from 735 of 959 effect abilities with a naive stub (§4.3) | ~80 S columns, one extractor |
| 8 | Card text embeddings (32-d PCA of a pinned sentence model) | In | On | Decision 3c; only pays fully when the pool widens | 33 S columns, one script, 90 MB download once |
| 9 | Network surgery from epyc-2's final checkpoint, side projections | In | On | Exact by construction (§3.3); A's prototype showed an added head is bit-exact | 1 tool, 4 zero-initialised bias-free matrices (~38k params) |
| 10 | Anchor slot: frozen step-0 net as eval opponent `epyc2` | In | On | Decision 2/4; costs 2.7x a SearchAI game per game (A, measured) | Slot 3 in servers, 1 opponent kind |
| 11 | Eval line-up: epyc2 80 (the main progress line), searchai 40, `searchai:strong` 20, bot 20; drop `best` | In | On | Decision 4; `best` 20 games carry ±22 points for 33 min; SearchAI is nearly saturated (review 2026-12-01: 92% when not on Vex), so the frozen epyc-2 carries the trend (7b426ed) | ≈2 h per eval at 8 procs (§6.3) |
| 12 | Opponent mix `self 0.88 / searchai 0.09 / bot 0.01 / best 0.02` | **Out at launch** (7b426ed): as epyc-2, `0.85 / 0.05 / 0.05 / 0.05` | — | Review 2026-12-01: too much changed at launch; SearchAI is also the eval yardstick, keep it at 5% or less. A later change of its own | — |
| 13 | `search.fastNoise: false` | **Out at launch** (7b426ed): `true` as epyc-2 | — | Review 2026-12-01: it removes exploration from most self-play moves and breaks the training-game trend line; the planned before/after check could only pass. A later change of its own, with a new trend series | — |
| 14 | Shard v2 trailer (gameId, ply, oppKind, flags, aux labels) | In | Recording on | Needed for aux A/B, per-game bootstrap, opponent splits (A, B) | 48 B per record (+0.13%) |
| 15 | Auxiliary value heads (point diff, points next 2/4 turns) | Built | Head present, loss weight 0 | B surrogate: +0.016 unseen value corr; plausible, not established on the real net | +67k params; A/B on the home PC |
| 16 | Aux values mixed into the search value | Out | — | Untrained at step 0; B's probe gives the gain to the fresh readout, not the point difference | — |
| 17 | Cold-start reuse cap per position (`train.perPositionCap`) | In | On (3) | Audit: early positions are sampled up to 7x while the window fills (`dataset.py:191-193`, uniform sampling) | Trainer only |
| 18 | Decoupled heads (`valueWeight`, `valueLrMult`, `valueSampleFrac`, reuse) | Built | epyc-2 values | B §2.9: trainer uses 4% of its capacity; settings from a home-PC A/B on epyc-2 shards | Trainer + A/B harness |
| 19 | Battlefield-slot swap augmentation (`train.bfSwapProb`) | Built | 0 | B §2.7: value moves 0.145 between the two views; two-view average +0.010 corr. Valid by the rules: Jonathon confirmed (2026-12-01) that battlefield position never matters, only which battlefield it is | Trainer only |
| 20 | Card-ID dropout (`model.cardIdDropout`) | Built | 0 | Decision 3d; B §2.12: removing identities costs only 0.015 corr | Paired offline A/B |
| 21 | Search: leftover simulations, `fastMaxConsidered`, card-keyed edges | Built later, separate package | Off in training | Home-PC maxConsidered match: no measurable change (p 0.25 pooled); card keys untested | Not on the launch path |
| 22 | Seeding epyc-3's window from epyc-2's shards | Out | — | Old frames lack the new columns; zero-padding writes false facts | — |
| 23 | epyc-2's frozen held-out set as a second yardstick | Out | — | Same reason; the anchor eval gives continuity instead | — |
| 24 | Record every decision in turns 0–4; mulligan budgets | Out | — | B §2.3, §2.10: no excess early policy error without mulligans; mulligan targets near noise at 96 sims | — |
| 25 | Drop the object-id label hash (`actions.ts:228-230`) | Out | — | Decision 2: removing or redefining a feature breaks surgery | — |
| 26 | Delayed effects as their own rows (audit's fix) | Out, replaced by columns (item 4) | — | Decision 2: no new row types | — |
| 27 | `cards.tableHash` in schema and checkpoints | In | On | Static table values are not in `schemaHash()` (`wire.ts:25` hashes names only) | Bookkeeping |
| 28 | Inherited audit fixes (EMA 0.999, freshCheck, telemetry, botRollbackFix, rngPerGame) | Inherited | On | CHANGELOG 2026-11-30; first readings favour EMA (fresh value MSE 0.579 vs 0.590) | — |
| 29 | Move filters (`legendPayment`, `autoAcceptFree`, `hideIdleAdds`, `dedupOptions`) | Inherited | On, as epyc-2 runs them since step 38,892 (`equipGuard` off) | CHANGELOG stage 2 | — |
| 30 | Seen-card memory: a per-player record of known cards in hidden zones (`state.ex.known`, `src/engine/known.ts`) and its v2 columns (`kn:*`, 6 G + 7 F) | In | On (recorded in every schema-v2 game; columns in the frame) | Review 2026-12-01 §6: the one input gap Jonathon's own Rek'Sai play depends on (top cards after Sanctum, cards bounced to hand, recycled cards) | Engine: one new file, one call; self-play +3.8% time per simulation (v2, uniform evaluator, engine-bound; §4.6) |
| 31 | Determinisations keep known cards (`search.knownCards`) | Built | **Off** (a staged switch, §7.4) | Search change: changes self-play and (if set there) the coach; SearchAI keeps its default (off) so the yardstick does not move | — |
| 32 | Hidden-card prediction head (`model.hid: 2`, labels in shard trailer v2, `train.hidWeight`) | Built | Head present, labels recorded, **loss weight 0** (a staged switch); never used in search | Jonathon's ruling 2026-12-01: the true cards are only the answer it is graded against, never an input | ~+34 B per record; +66k params (§5.5) |

## 2. Baseline facts this spec relies on

| Fact | Value | Source |
|---|---|---|
| Schema today | hash 2349895024; G 167, F 108, A 152, S 154, card rows 1,105, P 12 | `python/riftnet/schema.json` |
| Schema v2 (2026-12-02) | hash 3747784266; G 187, F 136, A 153, S 282 (table sha256 43dd22f3…) | `python/riftnet/schema-v2.json` |
| Model input layers | `ent_proj` Linear(F,d); `glob_proj` Linear(G,d)→GELU→Linear; `act_proj` Linear(A,d); `static_proj` Linear(S,d); `card_emb` (card_rows+512, d) | `python/riftzero/model.py:53-70` |
| Entity token | `ent_proj(entities) + card_emb(cidx) + static_proj(card_static[cidx])` | `model.py:90` |
| Static table | non-persistent buffer filled from the run's `card_static.f32` | `model.py:55-58`, `torch_backend.py:56` |
| Schema hash | FNV-1a over all feature names, version and MAX_PTRS; values are not hashed | `src/ai/encode/wire.ts:23-28` |
| Text-embedding hook | if `data/card-text-embeddings.json` exists, its vectors are appended to every static row | `src/ai/encode/cards.ts:8-10,127-141` |
| Inference precision | bf16 autocast on GPU; an unloaded slot silently falls back to slot 0 | `torch_backend.py:40,81-84` |
| Slots | 0 latest, 1 best, 2 eval | `torch_backend.py:22`, `src/ai/selfplay/client.ts:22` |
| Shard reader | skips bytes after `pi` up to the record length | `python/riftzero/dataset.py:45-58` |
| Window sampling | uniform over the window | `dataset.py:191-193` |
| epyc-2 now | step ~25,250; ~550 steps/h; ~111.7k positions/h; trainer RSS ~73 GB at 2.0M positions; 36 KB per position | `runs/epyc-2`, A §2 |
| Last eval (step 23,841) | searchai 60–20 (49 min), searchai:4x 32–8 (22 min), best 11–9 (33 min), bot 58–2 (26 min); 117 min wall at 8 procs | `runs/epyc-2/eval/step-23841.json`, `progress-23841.jsonl` |
| `searchai:strong` | turnNodes 520, replanNodes 240, turnBudget 1360, planner beam 8 / k0 10 / k 7 / replyTop 3; 60.5% vs SearchAI over 200 games (CI 53.6–67.0), 3.6x time per decision | main 16643a7, `opponents.ts:111-122` |

## 3. Schema v2 and the surgery

### 3.1 How schema v2 is selected

The layouts in `obs.ts`, `actions.ts` and `cards.ts` are module constants, and `schemaHash()` covers them. Schema v2 is
chosen per process by `RIFTFORGE_SCHEMA=2`, read once at module load (default 1). The launcher sets it for every child
(workers, `train-schema.ts`, evals) from `encoder.schema` in the run config (default 1).

- Each layout is `base names + (v2 ? extension names : [])`. Extension columns are appended after the last v1 column of
  each layout, so v1 column indices are unchanged and a v2 frame with the extension columns removed is the v1 frame.
- `ENCODER_VERSION` becomes 2 under v2 (frame header word 1 and the hash). Under v1 every byte the encoder writes is as
  today.
- The extension code runs only under v2 (`if (V2) { … }` blocks after the v1 writes), so v1 encoding cost is unchanged.
- `staticTable()` reads `data/card-effect-features.json` and `data/card-text-embeddings.json` **only under v2**. Today
  the text hook applies whenever the file exists (`cards.ts:127-141`), so committing that file would silently change
  the v1 hash and break epyc-2. Under v1 the hook is ignored.
- `tools/encode-schema.ts` writes `python/riftnet/schema.json` (v1, unchanged) and `python/riftnet/schema-v2.json` +
  `card_table-v2.f32`. `tools/train-schema.ts` writes the run directory's copy for the run's version, as today.

Why a switch rather than a hard change: defaults then reproduce epyc-2 (perf-golden, all existing fixtures), epyc-2 can
be restarted from main for a rollback, the v1 path is the reference for the exactness test, and the leak test runs on
both versions.

### 3.2 New columns

Rules for every new column: it is appended; it is written only from the observed state `g` and `pending` returned by
`observedState()` (`obs.ts:92-100`); it is never set on a row that is hidden from the player (`known = 0`) unless the
table says so; it does not index a battlefield slot (so B's slot-swap map is unchanged); `clip(x, h)` is the existing
`obs.ts:108` helper.

**Global (G: 167 → 181).**

| Name | Definition | Visibility |
|---|---|---|
| `me:playsThisTurn`, `opp:playsThisTurn` | `clip(g.ex.playedThisTurn[p].length, 6)` (`play.ts:869`; Legion reads it, `chars.ts:101-104`) | Public: completed plays |
| `me:gearPlaysThisTurn`, `opp:gearPlaysThisTurn` | `clip(g.ex.usage['playsCompletedGear:'+p] ?? 0, 3)` (`events.ts:139-142`) | Public |
| `me:delayed`, `opp:delayed` | `clip(n, 4)`, n = delayed abilities in `g.ex.delayed` with that controller whose `source` is null or not in `hidden` | Delayed abilities with a hidden source are skipped |
| `delayed:endOfTurn`, `delayed:endOfCombat`, `delayed:later` | same set, counted by `expires` (`later` = `nextTurnEnd`, `never`, `whileSource`), `clip(n, 4)` | As above |
| `pending:answered` | `clip(n, 4)`, n = `choose` actions with `player === me` in `g.ex.unit.actions`, only when `pending.player === me && pending.inStep` | The actor's own answers only |
| `pending:partK`, `pending:partN` | `clip(k, 4)`, `clip(n, 4)` from `/\((\d+) of (\d+)\)/` in `pending.prompt`, only when `pending.player === me` (Falling Star: `batch-B5.ts:146-148`) | Own prompt only (other players' prompts are blanked at `obs.ts:99`) |
| `chain:topTgtMine`, `chain:topTgtOpp` | 1 if the top chain item targets a visible object or item I control / the opponent controls | Visible targets only |
| `me:deckKnownTop`, `opp:deckKnownTop` | `clip(k, 4)`: positions 0…k−1 of my / the opponent's main deck are all known to me exactly (seen-card memory, §4.6) | My own record only |
| `me:deckKnown`, `opp:deckKnown` | `clip(n, 8)`: cards of that deck I know (exact or in a recycle group) | My own record only |
| `opp:handKnown` | `clip(n, 6)`: copies I know are in the opponent's hand | My own record only |
| `me:handKnownByOpp` | `clip(n, 6)`: my hand cards the opponent knows (the opponent's record, read only on my own hand) | Cards I see; who saw them is public |

**Entity (F: 108 → 129, → 136 with the seen-card columns).**

| Name | Rows | Definition | Visibility |
|---|---|---|---|
| `tgt:n` | object and chain-item rows | `clip(n, 4)`, n = chain items with this object id or chain item id in `targets` (`types.ts:148`) | Set only on rows with `known = 1`; a target hidden from the player is counted on the item instead |
| `tgt:byTop` | same | targeted by the top chain item | as above |
| `tgt:byMine`, `tgt:byOpp` | same | targeted by an item I / the opponent control | as above |
| `tgt:fromTop` | same | `clip(1 + min fromTop over targeting items, 8)`; 0 = not targeted | as above |
| `chain:tgtMine`, `chain:tgtOpp` | chain rows (spells via `chainPosOf`, abilities/triggers) | `clip(n, 4)`: its visible targets controlled by me / the opponent | — |
| `chain:tgtHidden` | chain rows | `clip(n, 4)`: its targets that are hidden from the player or have no row | Count only, no identity |
| `ans:picked` | object rows | `clip(n, 2)`, n = times the object id appears in my earlier `choose` answers of this unit (same condition as `pending:answered`; option ids resolved to `objIds` through the answered decision when needed, else used as object ids) | Own answers only |
| `usedThisTurn` | object rows with `known = 1` | `clip(n, 3)`, n = sum of `g.ex.usage[k]` over keys `${id}#${epoch}#…` (`events.ts:66-68`) plus keys `mem:${id}#${epoch}:…` (`context.ts:696`) with the object's current epoch | **Known rows only.** A hidden row is skipped: the leak test cannot see this (object ids survive determinisation), so a dedicated test covers it |
| `delayed:source` | object rows with `known = 1` | `clip(n, 3)`: active delayed abilities (same set as the globals) whose `source` is this object | Known rows only |
| `delayed:ref` | object rows with `known = 1` | `clip(n, 3)`: delayed abilities whose `data.obj` (or entries of `data.objs`) is this object | Known rows only |
| `link:0`…`link:3` | an object with `attachedTo` and its host, both with rows | `[sin(0.37 r), cos(0.37 r), sin(1.91 r), cos(1.91 r)]`, r = host row index + 1, written on the host and on each attached row in a pass after all rows are placed | Both rows known (attached gear is public) |
| `tok:mech`, `tok:bomb`, `tok:sandSoldier`, `tok:shadowClone`, `tok:tentacle` | object rows with `known = 1` | 1 if `cardId` is that synthetic token (`src/cards/tokens.ts:10-16`) | Card index stays 1 (`cards.ts:67-70`); see below |
| `kn:hand`, `kn:facedown`, `kn:other` | unseen rows (one per owner and card) | `clip(n, 3)`: of this card's unseen copies, how many I know are in the owner's hand / facedown / set aside | Counts only (§4.6) |
| `kn:deckTop`, `kn:deckDeep` | unseen rows | `clip(n, 3)`: known copies among the next 3 draws / deeper (a recycle group counts as top only if all its positions are) | Counts only |
| `kn:deckNext` | unseen rows | `clip(1 + i, 8)`, i = the smallest exact deck position of a known copy; 0 = none | Exact positions only |
| `kn:oppKnows` | my own hand rows | 1 if the opponent's record holds this card in my hand | My own cards |

Tokens keep card index 1 deliberately. Giving them their own index (the audit's fix) would change `card_emb` and the
static lookup for those rows at step 0 and break the exactness of surgery. Consequence: tokens get no static, effect or
text features; the one-hot columns carry identity. Only Sand Soldier is common in this pool.

**Action (A: 152 → 153).**

| Name | Definition |
|---|---|
| `choose:pickedEarlier` | 1 if any object the option points to (role `option`) has `ans:picked > 0` |

No other action column is needed: option rows already gather their pointed entities' transformer outputs
(`model.py:98-107`), which now carry `tgt:*`, `ans:picked` and `link:*`.

**Static card table (S: 154 → ~267).** Order: the 154 v1 names unchanged, then the `fx:*` block (§4.3, about 80
columns, exact list = the `names` array of `data/card-effect-features.json`), then `textEmb:0`…`textEmb:31` and
`textEmb:none` (§4.4). Card rows (1,105) and the 512 spare embedding rows are unchanged.

*Implementation note (WP1, 2026-11-30).* Built as specified (G 181, F 129, A 153; S = 154 + 95 `fx:*` + 32 `textEmb:*` +
`textEmb:none` = 282 with WP2's files of `e3/wp2` 8892b10; schema hash 965422224), with these choices: (a) `usedThisTurn`
also counts `B8:<id>#<epoch>:…` keys (`src/cards/helpers/B8.ts` `markThisTurn`, the same per-object per-turn memory);
(b) `ans:picked` reads option ids as object ids only: the answered decisions are not kept in the state (only
`ex.unit.base` + actions), and target / card choices use object ids as option ids (`targets.ts` `chooseGroup`,
`context.ts` `chooseCards`), so destination / number answers count in `pending:answered` but mark no row; (c) a
"visible" target is one with a `known = 1` row: `tgt:n` counts chain items (an item naming the same row in two groups
counts once), `chain:tgtMine/Opp/Hidden` count target mentions (a destination `base` has no row and counts as hidden);
(d) `link:*` needs both rows known; `delayed:ref` uses the same visible-source set as the globals; (e) `textEmb:none` = 1
for the card ids in the embedding file's `none` array (WP2's format; cards in neither list get zeros and 0); (f) under v2
a missing `data/card-effect-features.json` or `card-text-embeddings.json` is an error, not a silent narrower table
(`RIFTFORGE_CARD_EFFECTS` / `RIFTFORGE_CARD_TEXT_EMB` override the paths; tests use stub files when the real ones are
absent); (g) §4.5: `cards.tableSha256` is written only into v2 schemas (`schema-v2.json`, a v2 run's `schema.json`), since
v1's `schema.json` must stay byte-identical; v2 schemas also carry `baseDims`, `cards.staticSources` (file + sha256) and
`bfSlotColumns` (none hashed). `bfSlotColumns` is derived from the names (`bf{i}:*`, `showdown:bf{i}`, `loc:bf{i}`,
`dest:bf{i}`); the physical-swap TS test of B §3.3 is not built (WP5 can derive the same map from v1 names for the
A/Bs). Measured encode cost (`tools/schema-fixture.ts --bench`, fixture positions, best of 5, 3 alternating runs on the
busy EPYC): `encodeObservation` v1 0.423–0.448 ms, v2 0.462–0.477 ms (+7% mean, worst pair 1.13x); with the factored
root options 1.42 vs 1.40 ms (no difference).

*Implementation note (seen-card memory, 2026-12-02).* The 6 G and 7 F `kn:*` / `*Known*` columns of §4.6 are appended
after WP1's extension columns (G 181 → 187, F 129 → 136; A and S unchanged); schema hash 3747784266. They read
`g.ex.known`, which only schema-v2 games record; without the record they are 0. Level 1 is unchanged (the v2 frame cut
to the v1 columns equals the v1 frame; the fixture now replays with the record on, so the cut also covers non-zero
`kn:*` columns).

**Size.** At ~70 entity rows per position the frame grows by about 21 × 70 × 4 ≈ 5.9 KB (36 → ~42 KB, +16%; read the
real figure from the first shards). Trainer RAM at 2.0M positions: ~73 → ~85 GB of 503 GB. GPU trainer memory at
batch 256: +~0.2 GB. No change to MAX_ENTITIES, MAX_PTRS or PTR_ROLES.

### 3.3 Surgery: side projections

Widening the existing Linear layers (copy old columns, zero the new ones) is exact in exact arithmetic but not bit-exact:
the GEMM's reduction length changes and with it the summation order (differences ~1e-7 relative). Instead the model
keeps the v1 input layers untouched and adds a zero-initialised, bias-free side projection per layout for the new
columns:

```
ent  = ent_proj(E[..., :F0])  + ent_x(E[..., F0:])  + card_emb(cidx) + static_proj(S[cidx, :S0]) + static_x(S[cidx, S0:])
g    = glob_proj[2](GELU(glob_proj[0](G[:, :G0]) + glob_x(G[:, G0:])))
a    = act_proj(A[..., :A0]) + act_x(A[..., A0:]) + pooled + hg
```

- `model_cfg` gains `base_dims: {G: 167, F: 108, A: 152, S: 154}`; with `base_dims` absent or equal to the full dims the
  side layers are not created and the model is today's (old checkpoints load unchanged).
- Zero weights times finite inputs give exactly 0.0, and `y + 0.0 == y`, so value and logits equal epyc-2's bit for bit
  on CPU fp32. The v1 slices run the same kernels with the same reduction length as today.
- Side layers have no bias, so nothing is added before they learn. They receive gradient from step 1 (gradient = upstream
  gradient × input).
- Parameters: (21 + 14 + 1 + ~113) × 256 ≈ 38k, plus the aux head (§5.1) 67k. Total ~4.83M.
- ONNX export (`python/riftzero/export.py`) exports the side layers as they are; no merge step is needed. A later
  `--merge-side` option can concatenate them into one Linear per layout when exactness no longer matters.

**Tool.** `python -m riftzero.surgery --from <epyc-2 step_N.pt> --old-schema runs/epyc-2/schema.json --new-schema
<run>/schema.json --out <file>`:

1. Refuses unless, for each of G, F, A and S, the old names are exactly the first names of the new layout, and
   `card_rows`, MAX_PTRS, `ptrRoles` and the model size are equal. This is the machine check of "strictly additive".
2. Loads `ck["model"]` (the served weights: the EMA average in epyc-2's checkpoints, which is what `initFrom` and the
   servers read today, `train.py:255-260`), builds the v2 model with `base_dims`, copies every old tensor by name,
   leaves `*_x` and `aux_head.*` at their initial values (zeros for `*_x` and the aux output layer).
3. Writes a checkpoint with the new `schema_hash`, `model_cfg`, `step: 0`, no optimizer, and `surgery: {from, from_step,
   from_schema_hash, card_table_sha256, check}` where `check` is value and logit sums of 32 fixture positions from the
   old net on v1 frames.
4. Runs the exactness check (§3.4, level 2) on its own output before writing, and refuses on failure.

**Run-time guard.** At an `initFrom` of a checkpoint with a `surgery` key, the trainer asserts that every `*_x` weight is
zero and that the 32 fixture sums match `check` (CPU fp32, exact); otherwise it refuses to write checkpoint 0.

*Implementation note (WP3).* (1) The base input layers are built at the base widths (`Linear(G0, d)` etc.) and the
side layers, then the aux head, are created after every existing module, so a model without the options is today's
model including its initialisation RNG stream (checked against main's `model.py`: identical state dict and outputs).
(2) The 32 `check` positions are synthetic (seeded, valid masks/pointers/card indices) and rebuilt from the surgered
checkpoint's `model_cfg` alone (`surgery.check_inputs`), so the guard needs no fixture file; real frames can be added to
the tool's own level-2 run with `--frames <v1 .rfs>` (random values in the new columns). The sums are computed with
one CPU thread. (3) WP5's guard is `riftzero.surgery.guard(model, ck)` (raises `SurgeryError`). (4) The checkpoint also
carries a top-level `card_table_sha256` (§4.5); the surgery additionally refuses when both runs have `card_index.json`
and the card ids differ, and warns when the old static columns of the two tables differ (level 2 then fails).

### 3.4 Exactness test

| Level | What | Data | Pass |
|---|---|---|---|
| 1. Encoder (TS) | v1 path of the new code is byte-identical to main's encoder; v2 frame with extension columns removed is byte-identical to the v1 frame (G, F, A, cardIdx, pointers, nE, nA) | `tests/ai/encode/fixtures/v1-main.bin`: 64 frames recorded **on main before any change** (`tools/schema-fixture.ts --record`), plus 2,000 positions regenerated from the same seeds (below) | Every byte |
| 2. Net (Python, CPU fp32) | epyc-2 checkpoint on v1 frames vs surgered checkpoint on v2 frames of the same positions | Same 2,000 positions | `torch.equal` on value and logits, eval and train mode. If not equal: max abs diff ≤ 1e-6 (value) and ≤ 1e-5 (logits) and identical argmax, else fail |
| 3. Net (GPU bf16, home PC) | as 2, under `torch.autocast(bfloat16)`, batch 256 | Same | max abs diff ≤ 2e-3 (value), argmax equal in ≥ 99.5% of positions with a top-2 logit gap ≥ 1e-2. Expected: identical |
| 4. Play (home PC, optional) | epyc-2 net from a v1 bundle (`scripts/sims-match.sh` layout) and the surgered net in a v2 run, each vs SearchAI on 40 fixed deals, `eval.rngPerGame` | 40 deals | ≥ 38 of 40 games identical move for move (GPU batching may break exact ties) |
| 5. Launch | step-0 eval: net vs `epyc2` | 80 deals (7b426ed; first proposed 40) | 32–48 wins (a mirror match; 15–25 of 40 scaled); any value outside is a failed surgery |

**Fixture positions.** `tools/schema-fixture.ts` plays seeded games on the four home decks with the epyc-2 env settings
(`runs/epyc-2/resolved.json`), rules bot vs SearchAI and SearchAI vs SearchAI, and records every decision's
`(seed, action index)`. It keeps 2,000 positions stratified to contain at least 200 chain responses to a targeted item,
100 in-step target choices with an earlier answer, 200 positions with a token, 50 with Equipment attached and 100 with
a used once-per-turn ability. The positions are rebuilt by replay (determinism), so only the 64-frame byte fixture
(~2.3 MB) and the seed list go into git. "Held-out" here means positions no checkpoint trained on; epyc-2's held-out
shards cannot be used because shards store frames, not states.

*Implementation note (WP1, 2026-11-30).* Recorded on main's v1 encoder (src/ai/encode equal to main 16643a7) before any
encoder change: 48 games (24 bot vs SearchAI, 24 SearchAI vs SearchAI, seeds 7000–7047, epyc-2 caps with `maxTurns` 40),
7,868 decision states, 2,000 kept (chainTgt 308, answered 100, token 1,354, equip 1,165, usedOPT 561; categories in
`tools/schema-fixture.ts` `categories()`). Deviations: (a) the games store whole actions, not indices into
`getLegalActions` (SearchAI answers with payment plans not always in the enumerated list, and a replay without
`getLegalActions` per step is much faster); the decklists are embedded; (b) besides the 64 byte frames
(`v1-main.bin`, 2.27 MB) every one of the 2,000 positions stores the sha256 of three v1 frames recorded on main (F1
actor + factored root options with epyc-2's env filters, F2 actor + `encodeActions` of the engine's legal list, F3 the
other player's view), so "v1 = main bytes" is checked on all 2,000 positions, not only 64; the v2 check cuts the
extension columns and compares with the same hashes. Files: `tests/ai/encode/fixtures/v1-positions.json.gz` (140 KB),
`v1-main.bin`; test `tests/ai/encode/schema-v2.test.ts` (~30 s per schema version).

Level 1 is the authority that the change is additive; level 2 is the authority that surgery is exact. Both run in CI
(`npm test`, pytest); level 2 runs on a synthetic old checkpoint always and on `runs/epyc-2/ckpt/latest.pt` when present.

*Implementation note (WP3).* `python/tests/test_epyc3_surgery.py` runs level 2 on positions from the run's `holdout/`
shards (v1 frames, up to `RIFTFORGE_E3_POSITIONS`, default 2,000) plus 256 synthetic ones, with random finite values in
the new columns: any finite values must leave the outputs unchanged, so this covers the net side completely; pairs of
real v1/v2 frames from WP1's fixture can be passed to `surgery.level2(old, new, [(v1, v2), ...])` once their format is
fixed. The checkpoint path is `RIFTFORGE_E3_CKPT` (default `runs/epyc-2/ckpt/latest.pt`); the new schema is WP1's
`schema-v2.json` when present and additive, else a synthetic widening with the §3.2 column counts.

### 3.5 Anchor slot

- `TorchBackend.SLOT_FILES` gains `(3, "anchor.pt")`; `client.ts` gains `SLOT_ANCHOR = 3`. Same for `mock_backend.py`.
- **Strict slots**: a request for a slot with no loaded model is an error returned to the client (today it silently plays
  slot 0, `torch_backend.py:81-84`, which would turn an anchor match into a mirror).
- `eval.anchor: <path>`: the launcher copies the file to `ckpt/anchor.pt` once at start (never rewritten; the servers'
  mtime check then loads it once). The schema check (`torch_backend.py:54-55`) applies: the anchor must be a v2
  checkpoint, i.e. the surgered file.
- `tools/train-eval.ts` opponent `epyc2` (generic form `anchor`): a `SearchAgent` with `cfg.evalSearch`, no noise,
  `slot: SLOT_ANCHOR`. Both sides search at 96 simulations.
- Memory: one more medium model per server (~19 MB fp32 on the GPU); the 3060 Ti's `memoryFraction: 0.15` per server
  has room.

*Implementation note (WP3).* Strict, with two legacy fallbacks kept because live paths rely on them: slot 1
(`best.pt`) and slot 2 (`eval.pt`) are answered by slot 0 **while their file does not exist** (sims-match bundles have
no `eval.pt` and `train-eval.ts` asks for slot 2 whenever a server offers 3 slots; some bundles have no `best.pt`). A
slot whose file exists but was written after the last reload (e.g. `best.pt` a moment after `latest.pt` at a run's
start) is loaded on demand. Slot 3 and unknown slots never fall back: `SlotNotLoaded` → RFE1 error frame. Such errors do
not count toward the server's 50-consecutive-failures exit (`infer_server.py`, a file §8 assigned to nobody; three
lines). Advertised `nSlots` is 4 only when `anchor.pt` is loaded, else 3 as today (so v1 runs and the existing TS test
see no change). The launcher (WP6) installs the anchor with `riftzero.checkpoints.install_anchor(run_dir, path)`:
copies once, keeps an identical existing file untouched, refuses a different one. The mock backend serves slot 3 when
`ckpt/anchor.pt` exists (value 0.3 with `--mock-slot-value`).

Implementation note (WP6): the launcher also (a) refuses to replace an installed `ckpt/anchor.pt` with a different
file (sha256 in `ckpt/anchor.json`), (b) checks the anchor's schema hash at launch when torch is present, (c) starts an
eval that includes the anchor only once every server reports slot 3 loaded, and `train-eval.ts` refuses a server with
fewer than 4 slots (`anchorSlot()`). New key `eval.atStart` (default off): the launcher never evaluated step 0, which
§3.4 level 5 and §7.3 need; `config/train-epyc-3.yaml` turns it on. `resolved.json` carries `encoder.schema` only when
it is 2, so epyc-2's resolved file is unchanged.

### 3.6 Fallback if something cannot be additive or exact

1. **Preferred:** drop the item from epyc-3. Every item in §3.2 was checked against the additive rule; the two that were
   not (removing the object-id hash, delayed-effect rows) are already replaced or out.
2. **If level 2 or 3 fails and cannot be fixed:** start epyc-3 from the surgered weights anyway (any difference is below
   bf16 noise) and replace the head-to-head yardstick by a common-opponent comparison: the epyc-2 final net in a v1
   bundle on the home PC (`tools/make-sims-bundle.sh` + `scripts/sims-match.sh`, its own small server, the v1 code of
   the same commit with `RIFTFORGE_SCHEMA=1`) plays the 40 `epyc2`-slot deals against `searchai` and `searchai:strong`
   once; each epyc-3 eval plays the same deals.
3. **If a real head-to-head across schemas is needed:** make the encoder version a per-instance option
   (`encodeObservation(s, p, {schema})`, both layouts in memory, `FactoredEnv({encoder})`) and run a v1 server on its own
   port for the anchor side. About one more agent-day; not planned.

## 4. New input content in detail

### 4.1 Chain targets, earlier answers, per-turn history, Equipment, tokens

Definitions are in §3.2. Implementation notes (all in `src/ai/encode/obs.ts` and `actions.ts`):

- Build once per encode: `targetsOf: Map<id, {pos, mine}[]>` from `g.chain[i].targets` (flattened groups; ids that are
  chain item ids map through `chainEntityOf`, spells through `chainPosOf`); `usedBy: Map<id, n>` by one pass over
  `Object.keys(g.ex.usage)`; `delayedSrc`, `delayedRef` from `g.ex.delayed`; `answered: Map<objId, n>` from
  `g.ex.unit.actions`.
- While a play is pending its item still has `targets: []` (audit); earlier answers come only from `ex.unit.actions`.
- Opponent's in-unit answers (an effect that makes the opponent choose inside my play) are never encoded: filter
  `a.player === me`.
- An opponent's cancelable play is encoded as the pre-play board (`obs.ts:93-97`); none of the new columns read
  `ex.unit` in that case because `pending.player !== me`.

### 4.2 Hidden-information checks for the new columns

`determinize()` permutes card identities of hidden objects but keeps object ids, `ex.unit.actions`, `ex.usage` and
`ex.delayed` (`src/ai/determinize.ts:27-39`). The leak test (`tests/ai/encode/leak.test.ts`) therefore cannot detect a
leak keyed by object id. Each such column gets an explicit test (WP1):

| Risk | Rule | Test |
|---|---|---|
| A once-per-turn use on the opponent's facedown or hand card | `usedThisTurn` only on `known` rows | Set a usage key for a hidden object: encoding unchanged |
| A delayed ability created by a hidden card | Globals and `delayed:*` skip delayed abilities with a hidden source | Add one with a hidden source: encoding unchanged |
| A chain target that the player cannot see | No `tgt:*` on hidden rows; counted in `chain:tgtHidden` | Retarget to a hidden object: only `chain:tgtHidden` changes |
| The opponent's earlier answers in the same unit | `player === me` filter | Inject an opponent answer: unchanged |
| Prompt text naming a hidden card | Only `(k of n)` is parsed; words are not hashed | Covered by the regex; no free text enters the encoding |
| Positive controls | Retargeting a visible target, Falling Star's two prompts, a Legion play | Each must change the encoding |
| Seen-card memory names a hidden object (§4.6) | Only my own record; read as counts per (owner, card, place) on unseen rows, never per hidden object; the opponent's record only for its entries on my own hand | Leak test with the record on, determinize with and without `known`; counterfactual worlds (below); the opponent's record changed outside my hand: encoding unchanged |
| The record itself learns too much | Entries only from what the player was shown or saw in a step's events; lost on another player's private look, a shuffle, an unseen reorder or move | Per-card tests; every entry true and hidden from its observer (random games); counterfactual worlds: same observations ⇒ same `kn:*` |

The existing leak test and getView cross-check run under both schemas (`RIFTFORGE_SCHEMA=2 ENCODE_LEAK_SEEDS=8` in the
targeted list).

### 4.3 Card effect features from the card scripts

**How scripts are registered.** `src/engine/index.ts:8` imports `src/cards/scripts/index.ts`, which imports
`tokens.ts` and `batch-B1.ts`…`batch-B8.ts`; each calls `card(id, text, abilities)` (`src/cards/dsl.ts:32-36`) →
`registerScript` (`src/cards/registry.ts:13-15`). `allScripts()` (`registry.ts:33-35`) lists them; delayed abilities
and grants are in their own maps (`registry.ts:39-58`). An ability is a typed object (`src/engine/abilities.ts:88-346`)
whose declarative fields (kind, `on.event`, `targets`, `cost`, `oncePerTurn`, `timing`, `requires`, static `mods`,
`rule`, cost-mod deltas) can be read directly; its effect is a closure (`Effect = (ctx) => void`, `abilities.ts:8`),
built mostly from the `E.*` combinators (`dsl.ts:220-305`) that call `ctx.deal`, `ctx.draw`, `ctx.kill`, … .

**Prototype (today, CPU, 2 s).** A script that walks `allScripts()` and runs every `effect` and mode effect against a
stub ctx (a Proxy that records calls to the verb methods with their first numeric argument, answers queries with fixed
values, and throws after 300 calls): 1,053 of 1,103 cards in `cards.json` have a script (the rest are vanilla);
1,218 abilities (552 triggered, 271 spell, 119 static, 116 activated, 49 costMod, 41 rule, 24 replacement, 23 playRule,
20 asPlay, 3 other); 959 have an effect closure; **735 (77%) recorded at least one verb, 88 threw**. Top verbs: draw 116,
giveMight 102, createToken 91, deal 70, ready 64, kill 47, buff 36, delay 35, giveKeyword 31, move 27, channel 25.
The prototype script was a throwaway (not kept); WP2 rebuilds it as the extractor.

**Extractor: `tools/card-effects.ts` → `data/card-effect-features.json`** (committed; `{version, extractor_sha256,
names: string[], rows: {[cardId]: number[]}, misses: {[cardId]: string}}`). Per card, over its script's abilities
(granted and delayed abilities referenced by key are followed once):

| Block | Columns (value) |
|---|---|
| Presence | `fx:scripted`, `fx:nAbilities` (clip 4)/4, `fx:extractMiss` (1 if any effect ability gave no verb) |
| Ability kinds | `fx:kind:{spell,triggered,activated,static,replacement,costMod,playRule,rule,asPlay,playFrom,movePermission}` (count, clip 2)/2 |
| Trigger events | `fx:on:{play,die,attack,defend,conquer,hold,move,turnStep,damage,other}` (any triggered ability on that event group; `turnStep` = beginningPhase/mainStart/endOfTurn) |
| Ability flags | `fx:oncePerTurn`, `fx:optional`, `fx:deathknell`, `fx:isAdd`, `fx:reaction` (timing or granted Reaction), `fx:modes`, `fx:req:{legion,level,empowered,mighty}` |
| Targets | `fx:tgt:{unit,gear,card,battlefield,chainItem,destination,other}`, `fx:tgt:{harm,help}`, `fx:tgt:fromHand`, `fx:tgt:fromTrash`, `fx:tgt:multi` (max > 1), `fx:tgt:split` |
| Activated cost | `fx:act:energy` (max, clip 6)/6, `fx:act:power` (count, clip 3)/3, `fx:act:exhaustSelf`, `fx:act:extra` |
| Statics (object `mods` only) | `fx:st:might` (sum, clip ±6)/6, `fx:st:keywords` (count, clip 3)/3, `fx:st:others` (affects ≠ self), `fx:st:untargetable`, `fx:st:dynamic` (mods is a function) |
| Cost mods, rules | `fx:cost:discount`, `fx:cost:increase`, `fx:cost:selfOnly`, `fx:rule:any` |
| Effect verbs (from the stub run) | `fx:draw` (sum, clip 4)/4, `fx:deal` (max, clip 8)/8, `fx:dealSplit`, `fx:kill`, `fx:banish`, `fx:recycle`, `fx:returnToHand`, `fx:recall`, `fx:ready`, `fx:exhaust`, `fx:stun`, `fx:buff`, `fx:mightUp` (max positive, clip 6)/6, `fx:mightDown` (max |negative|, clip 6)/6, `fx:keyword`, `fx:token` (count, clip 3)/3, `fx:channel` (sum, clip 3)/3, `fx:points`, `fx:discard`, `fx:burn`, `fx:look` (lookTop/predict/reveal), `fx:move`, `fx:counter`, `fx:delay`, `fx:play`, `fx:xp`, `fx:add`, `fx:control`, `fx:fight`, `fx:prevent`, `fx:attach` |

About 80 columns; the exact list is whatever the extractor emits, frozen into the JSON's `names` (and so into the
schema hash).

**Determinism.** The stub ctx is a pure function of its fixed answers (target → one fixed id, `may`/`mayPay` → true,
`chooseMode` → first option, counts → 2, `units()` → two fixed ids, `g` a frozen minimal object). Effects must not use
randomness (`abilities.ts:1-4`). Each effect runs twice (may = true, then may = false) and the union is taken. Scripts
iterate in sorted card-id order; output numbers are rounded to 1e-6. The stub never touches a real `GameState`.

**Coverage target.** ≥ 90% of effect abilities with at least one verb (the prototype's stub is naive: most of the 88
throws are queries it answers with the wrong type). Remaining misses are listed in `misses` with the reason, get
`fx:extractMiss = 1`, and keep their v1 `text:*` regex flags (`cards.ts:32-41`), which stay in the table.

**Tests** (`tests/ai/encode/card-effects.test.ts`): regenerating in memory equals the committed JSON (fails if a script
changes: regenerate deliberately; a running run is pinned by its own `card_static.f32`); 12 hand-checked cards
(Falling Star: `fx:deal` 3/8 and 2 unit targets with harm; a draw spell; a Legion unit; Iron Revenant; an Equipment;
Imperial Decree: `fx:delay`; a battlefield; a rune; Sand Soldier's creator: `fx:token`; …); coverage ≥ 90%; no engine
file imported for writing (the tool imports `src/engine/index.ts` read-only).

*Implementation note (WP2, 2026-11-30).* Built as specified, with these choices: (a) each effect runs under four variants
(may/mayPay yes/no × situational yes/no queries as given / inverted: turn, combat, keyword, hand size, Legion plays, …), plus
one extra run per further "choose one" option, union taken; (b) the stub world is a fresh mutable object per run (writes to
it are recorded, e.g. `exhausted = false` → `fx:ready`) rather than one frozen object, equally deterministic; (c) delayed /
reflexive abilities are followed with the data the effect passed to `ctx.delay` / `ctx.reflexive`; replacement `apply`
closures are run for verbs but are not in the coverage denominator; (d) `fx:req:*` also reads custom dependencies,
conditions and `playIf` by the query they ask (`playedThisTurn` → Legion, `xp` → Level, …), and an effect that reads the
plays of this turn sets `fx:req:legion`; (e) four extra columns: `fx:addlCost`, `fx:entersReady`, `fx:toHand` (a card put
into hand from deck/trash), `fx:otherVerb` (a recorded verb without its own column). Result: 95 columns, 908 of 957 effect
abilities (94.9%) with a verb; the 41 cards with a miss are mostly bookkeeping triggers and Show Off / naming `asPlay`
choices. The JSON also carries a `coverage` object. `fx:req:mighty` and `fx:tgt:fromHand` are all zero on today's cards.

### 4.4 Card text embeddings

**Script: `tools/card-text-embed.py`** (run once by hand; not used at training time).

- Model: `thenlper/gte-small` (MIT, 384-d, ~67 MB; MTEB STS 82.1 / clustering 44.9 against MiniLM's 78.9 / 42.4),
  pinned to commit `17e1f347d17fe144873b1201da91788898c639cd`; fallback `sentence-transformers/all-MiniLM-L6-v2` at
  `1110a243fdf4706b3f48f1d95db1a4f5529b4d41`. Chosen by a Fable review (2026-11-30); the gain over MiniLM is small and
  generic-English evidence only, so the checks below decide whether vectors are committed at all. Loaded from
  `safetensors` only (as fp32), no `trust_remote_code`. Downloaded into its own empty directory
  (`~/.cache/riftforge-embed/<revision>/`), run with `python -I` from a separate venv (`.venv-embed`, gitignored) so the
  training venv is untouched. Mean pooling + L2 normalisation in the script (`transformers` + torch CPU only). CPU fp32,
  `torch.use_deterministic_algorithms(True)`, one thread.
- Input text per card: the card's **`reminderText`** (it spells out keyword meanings inline, e.g. "[Disarm] (When I
  attack, give an enemy unit here -1 [S] this turn.)"; 1,088 cards have it; fall back to `text`), plus `attachedText`.
  Normalisation: the symbol map of `tools/analyze-cards.ts` ([T]/[E] → "exhaust", [S]/[M] → "Might", [A]/[C] → power,
  [n] → "n energy"), [>] → ":", remaining brackets stripped; self-reference rewritten ("I"/"me" → "this unit" / "this
  gear" by type, "here" → "at this battlefield"). **No name, type or keyword prefix** (those are one-hot columns already;
  a type prefix would become the top PCA component). Digits kept (magnitudes live in the `fx:*` columns). One vector per
  card. Empty rules text → zero vector and `textEmb:none = 1`.
- Reduction: PCA to 32 dimensions (16 if the neighbour-retention check below allows) fitted once on all cards with text (float64 SVD; each component's sign fixed so its
  largest-magnitude loading is positive), outputs divided by the standard deviation of component 0, rounded to 1e-4.
  Mean and components are stored in `data/card-text-pca.json` and **never refitted**.
- Output `data/card-text-embeddings.json` (the existing hook's format, `{dim, vectors}`, plus `model`, `revision`,
  `model_sha256` (of the safetensors file), `pca_sha256`, `input_sha256` (of the normalised texts)). `staticTable()` adds
  the `textEmb:none` column.
- **New cards:** `--update` embeds only card ids without a vector, with the pinned model and the frozen PCA; existing
  vectors never change. It first re-embeds 20 existing cards and refuses if any stored vector differs by more than 2e-4
  (library drift). `tools/encode-schema.ts` warns for any card in the index without a vector (it gets zeros, which a
  running run never sees: its table is pinned in the run directory).
- Tests: `python/tests/test_card_text_embed.py` checks the JSON against its recorded hashes and the PCA file, dimension
  32, unit-variance of component 0 within 1e-3; it does not need the model (marked to skip the re-embed check when the
  model directory is absent).

- **Gate before the vectors are committed** (CPU, minutes; Fable review): (1) a neighbour sanity list, top-5 neighbours
  of ~30 probe cards plus pair tests (sim("deal 3 to a unit", "deal 2 to a unit") > sim(draw 1, discard 1)); (2) beat
  the free baseline: mean Jaccard overlap of `fx:*` verb sets between each card and its 5 text neighbours must exceed
  TF-IDF + SVD's, otherwise commit the TF-IDF/SVD vectors instead (no download, trivially deterministic); (3)
  redundancy: cross-validated ridge from [v1 static + fx columns] to the text dimensions; R² above ~0.8 means text adds
  little (keep it anyway, flagged); neighbour retention 384-d → 32-d ≥ 0.6. (4) The decisive test, in the §5.4
  harness: arms with and without the text columns, both with `cardIdDropout`, k held-out cards mapped to the unknown
  index at test time; compare value corr / policy CE on positions containing them. Run before trusting text features
  for a wider pool. Note: with only ~85 trained cards in the pool, text columns cannot be shown to generalise yet;
  a probe of epyc-2's `card_emb` rows against text was uninformative (Fable ran it) and is not a valid check.

*Implementation note (WP2, 2026-11-30).* Gate run on 1,088 cards with text (15 without): pair tests 5/5 pass; mean Jaccard
model PCA-32 0.370 vs TF-IDF+SVD-32 0.364 (raw: model 0.399, TF-IDF 0.407; random 0.042), so the model vectors are committed;
neighbour retention 384 → 32 0.669 (top-5), 384 → 16 0.506, so 32 dims; ridge CV R² from [v1 static + fx] 0.64 (not
redundant). Preprocessing choices beyond the text above: "my" → "this unit's", "I'm" → "this unit is", "from/to/than here"
→ "… this battlefield", `[>>]` → ":", adjacent symbols get a space ("[1][A]" → "1 energy power"), and in `attachedText`
"I"/"me" → "the equipped unit" (the host speaks). One card per forward pass (no padding, so a vector does not depend on
its batch). Cards with empty text are listed in the file's `none` array and have no entry in `vectors`; `staticTable()`
sets `textEmb:none = 1` for them. Commands: `tools/card-text-embed.py run [--write]` and `update` (subcommands, not a flag).

### 4.5 Static table hash

`schema.json` gains `cards.tableSha256` (of `card_table*.f32`), checkpoints record it, and `TorchBackend._load` and the
trainer warn (not refuse) when a checkpoint's table hash differs from the run's. Today a change to static values (a
script fix, a new embedding) is invisible to `schemaHash()`.

### 4.6 Seen-card memory and the determiniser (added 2026-12-02)

**What.** Knowledge a player legitimately has after a card goes out of sight: the cards The Candlelit Sanctum left on
top of their deck and their order; a card revealed and then recycled to the bottom (Void Burrower); a unit Rebuke or
Bedeviling Stranger returned to the opponent's hand; The Good Stuff returning to hand; a mulligan's recycled cards.
Before this, `g.ex.revealed` was cleared when the chain resolved (`chain.ts`), so the encoder and `determinize()` (which
re-dealt such cards as unknown) lost it.

**Where the record lives.** `state.ex.known` (`src/engine/known.ts`): per observer, per object hidden from that observer,
`[card | null, zone instance, group]`. It is **off unless started** (`startKnownTracking(g)` right after `createGame`;
the AI layer does it in every schema-v2 process, `KNOWN_TRACKING` in `src/ai/encode/version.ts`, `RIFTFORGE_KNOWN=0|1`
overrides). The engine footprint is the new file, one call in `applyAction` next to `trackHidden` (skipped on a
rollback or cancel, which return the record of the state before the play), the field's type, and one `delete` in
`aliasView` (never in a view). With it off the engine's states, events and views are byte-identical (perf-golden, and a
test that plays the same games with and without it). Jonathon's engine zips touch none of these lines except
possibly `game.ts` `applyAction`. Decision/Action semantics and the UI contract are unchanged. The record is derived
at each checkpoint from (a) the state the observer was last shown (UI-CANCEL: the pre-play board while an opponent
can cancel), (b) the step's events (`reveal`, `revealedFromDeck`, `lookedAt`, `draw`, `recycle`, `burnOut`), (c) the
new state; no event or decision type was added.

**Rules.**
- *Gained:* an object hidden from the observer now that was visible to them in the state they were last shown (public
  zones, their own hand, revealed cards, their own decision's options), or was named by a reveal or their own look
  during the step. A known top card drawn in a `draw` event follows into its owner's hand.
- *Deck:* group 0 = the exact position (the object's index in the deck; positions move publicly). Several cards
  recycled at once go to the bottom in random order (CR 416.4, `actions.ts recycle`): they form a group, known as a set
  of positions; members the observer did not identify are `null` entries; the group is dropped as soon as a member
  leaves. Lost on another player's private look at the object, a `burnOut` shuffle, any deck reorder while the rng
  moved, or an unseen change of the object's place among the cards that stayed (longest common subsequence).
- *Hand / facedown / set aside:* unordered. A copy of X leaving in sight costs one known X (the observer cannot tell
  whether it was the one they knew); a card leaving unseen (hidden facedown, put into a deck) costs one known copy of
  every card. So "which object" never carries information; consumers read counts.
- Deliberately conservative (lost, never guessed): a facedown card known only by elimination; a card hidden from a
  fully known hand; probabilistic beliefs ("one of these two"). Rune decks are not tracked.

**Columns** (§3.2): per unseen row (owner, card) the known copies in hand / facedown / set aside / the next 3 draws /
deeper, and the nearest exact deck position; globals for exact known top run, known cards per deck, known cards in the
opponent's hand, and how many of my hand cards the opponent knows (plus `kn:oppKnows` on those rows).

**Determiniser** (`determinize(real, p, r, {known})`, `resampledIds(..., {known})`). With `known`: exact deck positions
keep their card; a group's known cards plus unknown ones are dealt in random order over the group's positions; the
known cards of a hand / facedown zone go to random members of that zone; the rest is dealt as before (facedown objects
still get Hidden cards first). The player's own record is re-anchored to the objects that hold the known cards in the
dealt world. Always (with or without `known`, whenever the record exists) the other players' records are rewritten to
the dealt world's cards, so a search never reads another player's true private knowledge (e.g. the opponent's own
Sanctum look). Without `known` the deal is exactly the old one (same cards, same rng draws; tested). Switches:
`search.knownCards` (self-play and, inherited, `evalSearch`: the net and the `epyc2` anchor), `SearchOptions.knownCards`
(SearchAI; default off, so the yardstick does not move), `AnalyseOptions.knownCards` (coach worlds and hand reads;
default off; a coach game also needs the record started). **At launch: off** (§7.4).

**Cost** (measured 2026-12-02 on the busy EPYC, schema v2, `tools/perf-golden.ts selfplay` 24 games each with the
record off / on, run side by side, identical games): 8.59 → 8.92 ms per simulation (+3.8%); in a profile the record's
own functions are ~2% of self time, the rest is cloning it. `determinize()` on states with the record: +11% (cloning
and rewriting the records), `known` on: +1.4% more. With the record off (v1, the default) nothing changes
(perf-golden 664/664 hashes equal).

**Tests.** `tests/cards/known-cards.test.ts` (Sanctum keep both / recycle both / recycle one / known top two recycled together later; Void Burrower play one /
none; Rebuke; a second copy played; a card hidden facedown; The Good Stuff; reveal → draw follows; a private look loses
it; burn out; mulligan), `tests/ai/known.test.ts` (the record changes nothing else; visibility rule = `hiddenIdsFor`;
every entry true and hidden from its observer; the determiniser cases; determinism; the old deal without `known`),
`tests/ai/encode/known.test.ts` (v2: the columns on scripted states for both players; leak test with the record and
`known` on and off; counterfactual worlds: a determinisation for player v with `known` agrees with everything v knows,
the same actions are applied to both worlds, and as long as v's observations agree — frame minus `kn:*`, view log,
v's own looks and the reveals — the `kn:*` columns must agree; the opponent's record outside my hand changes nothing).

## 5. Training side

### 5.1 Auxiliary value targets (built; recorded at launch; loss weight 0)

- **Model (WP3):** `aux_head = Linear(d,d) → GELU → Linear(d,6)` on the global token, last layer zero, defined after all
  existing modules; `model.aux: 6` in epyc-3 (default 0). `forward(..., return_aux=False)` returns `(value, logits)` as
  today; servers and ONNX never compute it. Outputs: `fdiff` (tanh), `pts2_me`, `pts2_opp`, `pts4_me`, `pts4_opp`,
  `turnsLeft` (sigmoid). Building all six now avoids changing the optimizer's parameter list mid-run (A §4.0).
- **Labels (WP4)**, exact, from the actor's side, filled at game end by `assignOutcome` from per-turn point snapshots
  that `playGame` takes at the first decision of each turn (`src/ai/selfplay/game.ts`): `fdiff = clip((myFinal −
  oppFinal)/victoryScore, −1, 1)`; `pts2_* = clip(points scored from this position to the first decision of turn t+2 (or
  game end), 4)/4`; `pts4_*` to t+4, /8; `turnsLeft = clip((finalTurn − t)/20, 0, 1)`.
- **Shard v2 (WP4):** header version 2; each record = v1 record + trailer `u16 trailerVersion, u16 nAux, u32 flags, u32
  gameId, u16 ply, u8 oppKind, u8 turn, f32 v0, f32 priorKL, f32 aux[6]` (48 bytes). `gameId` = worker id × 2^20 + game
  counter (no rng draw). Flags: 1 aux valid, 2 policy target valid, 4 back-filled, 8 fixed-opponent game, 16 timeout.
  The old reader skips the trailer (`dataset.py:45-58`). `selfplay.recordAux` default false → shards byte-identical to
  today (perf-golden hashes `encodeRecord`, `tools/perf-golden.ts:57-58`).
- **Loss (WP5):** `+ Σ_k train.auxWeights[k] · MSE_k` over records with flag 1; default `{}`.
- **Decision rule (A/B, §5.4):** turn on `{fdiff: 1, pts2: 0.5, pts4: 0.5} × auxWeight 0.5` only if unseen-game value
  correlation rises ≥ 0.01 (by-game bootstrap interval above 0) with policy CE not worse by > 0.005. First test: B's
  back-filled labels on epyc-2 shards (`tools/backfill-aux.py`, approximate, flag 4); confirm on epyc-3's exact labels
  once ~500k positions exist (L+5 h).
- **Out:** mixing aux into the search value.
- **Implementation note (WP4, as built).** Definitions the text above leaves open:
  - "First decision of turn T" = the first pending decision `playGame`'s loop meets in turn T (forced ones included).
    "Points at turn T" = the first snapshot at a turn ≥ T (a turn without a decision has none), else the final points.
    Points scored are clipped at 0 from below as well. Error games get no labels (flag 1 clear).
  - `ply` = `g.actionCount` at the decision (clipped at 65535); `turn` = `g.turn` (clipped at 255); `v0` = the root's
    raw network value (`SearchResult.rootValue`, actor's view); `priorKL` = KL(π_search ‖ softmax(root logits)).
  - Flag 2 = the policy target has positive mass. Flag 4 is never set by the workers (back-fills only).
  - `oppKind`: self 0, best 1, bot 2, searchai 3 (`opponents.ts` `OPP_KIND_TAG`; append only).
  - `gameId`: the worker's counter is carried over in its stats file (+64 after a restart, for games started after
    the last write). The guaranteed-unique game key is (shard file, `gameId`): a game is written into one file.
  - Config key `selfplay.recordAux` (default false); `resolve()` writes `"selfplay": {"recordAux": true}` only when on.

*Implementation note (WP3).* `riftzero.model.AUX_NAMES` gives the order; `forward(..., return_aux=True)` and
`forward_batch(model, t, return_aux=True)` return `(value, logits, aux)` with `aux` (B, 6) fp32 (None without the
head). `pts*` outputs are linear (labels are in [0, 1]). At step 0 they are 0, 0, 0, 0, 0, 0.5.

### 5.2 Cold start (no buffer carries over)

epyc-2's shards and held-out set use v1 frames; zero-padding the new columns would teach that "no target, no usage,
no Legion" holds in 12–26% of positions where it is false. So epyc-3 starts with an empty window and the surgered net.

| Setting | Value | Why |
|---|---|---|
| `train.initFrom` | surgered `runs/epyc-3/init/epyc2-final-v2.pt` | §3.3 |
| `train.minPositions` | 200,000 (≈1.8 h) | Larger first window: expected samples per early position = reuse × ln(capacity/minPositions): 1.5 × ln(40) = 5.5 at 50k, 3.5 at 200k |
| `train.perPositionCap` (new, default 0 = off) | 3 | A record sampled 3 times is skipped (resampled) while the window is below capacity; ends the 5–7x over-sampling of the first positions (audit) |
| `train.warmupSteps` | 1000 | Zero-initialised side layers receive full Adam steps from step 1; a longer warm-up limits the first moves |
| `train.lr`, `schedule` | 3e-4 cosine over 400k (as epyc-2; cosine has barely started there) | Same effective LR as epyc-2 now |
| `train.emaDecay` | 0.999 (average starts equal to the loaded weights) | Inherited |
| `train.holdoutAfterPositions`, `holdoutKeep`, `holdoutFreeze` | 150k, 16,384, true | New frozen set, as epyc-2 |
| `train.freshCheck` | true | Prequential policy and value readings from the first refresh |
| `train.replayPositions` | 2,000,000 | ~85 GB RSS with v2 frames; fills in ~18 h |

Implementation note (WP4, reader side): `ReplayWindow(..., per_position_cap=K)` counts draws per window slot (draws
within one batch included); a draw at the cap is redrawn (up to 3 rounds, then filled exactly from the remaining
allowance). If the records under the cap cannot fill a batch, `sample()` returns None and the `Prefetcher` waits for new
shards (counted in `cap_waits`). Counts reset when a slot is overwritten; once the window is full the cap does not
apply. K = 0 keeps the old sample stream exactly. WP5 wires `train.perPositionCap` to it.

During the first ~2.3 h (fill to 200k, then 250 steps to the first published checkpoint) self-play runs on epyc-2's
exact weights. (`fastNoise` stays `true` at launch, 7b426ed; this window is no longer a `fastNoise` test.)

### 5.3 Built but off at launch (trainer keys, WP5)

| Key (default) | Meaning | Turned on when |
|---|---|---|
| `train.valueWeight` (1.0, exists), `train.valueLrMult` (1.0), `train.valueSampleFrac` (1.0), `train.maxSampleReuse` (1.5) | Decoupled heads: value share of the trunk gradient; value-head learning rate (own optimizer group only when ≠ 1, so epyc-2 checkpoints resume unchanged); value loss on a seeded random fraction | A/B rule A (§5.4) passes |
| `train.auxWeight` (0), `train.auxWeights` ({}) | §5.1 | A/B rule B passes |
| `train.bfSwapProb` (0) | Swap the two battlefield slots' columns (column map from `schema*.json` `bfSlotColumns`, written by `tools/encode-schema.ts` outside the hashed names; proven by a TS test that swaps a cloned state physically, B §3.3) | A/B rule C passes |
| `model.cardIdDropout` (0) | Training mode only: an entity's `card_emb` index → 1 with this probability; the static lookup keeps the true index (the mask is applied inside `forward`, not in collate, because both lookups share `cidx`, `model.py:89-90`) | A/B rule D passes |
| `train.ckptEverySteps` | scaled with reuse (250 × reuse/1.5) so the eval cadence stays ~2.7 h | With any reuse change |

*Implementation note (WP3), `cardIdDropout`.* A constructor argument and attribute (`RiftNet(..., card_id_dropout=p)`,
`model.card_id_dropout = p`), not a `model_cfg` key: a resumed or surgered run builds its net from the checkpoint's
`model_cfg`, so a config key stored there could not be turned on at L+5 d. The trainer (WP5) sets the attribute from
`model.cardIdDropout` (default 0 in `config.py`). Padding rows (index 0) are never dropped; at rate 0 no random numbers
are drawn.

### 5.4 Offline A/B on the home PC (RTX 5070 Ti)

Harness from B §3.1 (WP5): `tools/make-ab-bundle.sh` (on the EPYC, read-only on the run; init and live checkpoints,
~5 h of training shards, the 170 hash-held-out shard files of epyc-2 as unseen test set, schema, cards, manifest),
`scripts/ab-train.sh` (`python -m riftzero.abtrain` per arm from `init.pt` exactly as `initFrom`), `python -m
riftzero.score` (value corr/MSE overall, by stage, matchup-adjusted; policy KL and top-choice agreement by stage and
decision kind; aux R²; by-game bootstrap), `scripts/ab-match.sh` (200 paired games raw policy and 200 at 96 sims via
`tools/train-eval.ts`). Validity check: the baseline arm must land within the bootstrap interval of `live.pt` on value
corr and policy CE, else no arm is trusted.

These A/Bs run on **epyc-2 bundles with the v1 schema**: the questions (reuse and loss weights, aux targets, slot swap,
dropout) do not depend on the new columns. The transfer is an assumption; each switch is re-checked live (§7.4).

| Rule | Arms | Adopt if |
|---|---|---|
| A: decoupled heads | baseline (1.5/1.0/1.0); reuse 4 weight 1 (control); reuse 3 / valueWeight 0.5 / valueLrMult 0.5; reuse 4 / 0.375 / 0.375; reuse 4 / valueSampleFrac 0.375; lr 1e-4 | Policy top-choice agreement on unseen games +2 points or more; unseen value corr not below baseline by > 0.005 (bootstrap); 96-sim match vs baseline ≥ 45% |
| B: aux targets | best arm of A ± {all aux; fdiff only; pts2+pts4 only} | §5.1 rule |
| C: slot swap | best arm ± `bfSwapProb 0.5` | Unseen value corr +0.005 or more; mean |v − v_swapped| on the test set falls by half; policy CE not worse by > 0.005 |
| D: card-ID dropout | best arm ± `cardIdDropout 0.1` | Paired: unseen value corr not below twin by > 0.003 and policy CE not above by > 0.003 (it is insurance for a wider pool, so "no loss" is the bar) |

About 12 arms at 5–15 min each plus two matches: one night. Unknown: the 5070 Ti's steps/s on the medium net (read it
from the first arm; halve the bundle if the set would exceed a night).

**Implementation notes (WP5, as built).**
- *Start of an arm.* `abtrain` defaults to `start: resume`: init.pt's raw weights, AdamW state, scheduler position and
  EMA average, exactly as the live trainer continued after init.pt. An `initFrom` start (published weights, fresh
  optimizer, warm-up, fresh average) cannot reproduce `live.pt`, so the validity check could never pass; it stays
  available per arm (`start: initFrom`). When an arm adds a head or changes the optimizer
  groups, the Adam state is remapped by parameter name (the same code the trainer uses at a restart that changes
  `valueLrMult`).
- *Sampling.* `sampling: stream` (default) replays the live loop: the window starts with `--pre-hours` of shards before
  init.pt, training shards arrive in order, and a step is taken while samples ≤ reuse × positions arrived. Design B's
  static set is `sampling: uniform`. `sampling: live` draws a batch slot from the new positions with probability
  arrived ÷ `replayPositions` (as often as the 2M-position live window did), else from the pre-window. All three give
  floor(reuse × N ÷ batch) steps.
- *Validity measured (2026-11-30, CPU fp32, small bundle).* epyc-2 init step 25,000 → live step 25,500, 0.4 h of
  training shards (86.9k positions), 1 h pre-window, 48.2k unseen test positions. The baseline took 509 steps (the
  live trainer: 500). Value corr 0.6662 vs live 0.6707 [0.649, 0.692]; policy CE 1.0222 vs 1.0187 [1.008, 1.029]:
  PASS. The paired difference is small but outside 0 (live +0.0045 value corr, −0.0035 CE): live trained in bf16 on
  a 2M window. |v − v_swapped| on that test set: 0.144 (design B measured 0.145).
- *Validity check.* Pass = the baseline's point estimate lies inside `live.pt`'s 95% by-game bootstrap interval for
  value corr and for policy CE. Rule thresholds compare point estimates; the paired by-game intervals are reported next
  to them (rule B also requires its interval above 0).
- *Slot swap* is applied in `train.py` (`BfSwap`, after the batch is built; `dataset.py` belongs to WP4). The column
  map comes from the schema names (global `bf{i}:*`, `showdown:bf{i}`; entity `loc:bf{i}`; action `dest:bf{i}`); a
  `bfSlotColumns` entry in the schema replaces it when WP1 writes one. A physical swap also moves the two battlefield
  rows (added first, in slot order). The net is row-permutation-equivariant except through `order`, so the two rows'
  `order` values are swapped. The slot number in `choose:value` (chooseBattlefield / chooseShowdown answers, move
  options) is relabelled. `choose:pos` and the order of option rows are not; that inconsistency is small. A test checks
  the swap against a physically swapped frame through the net.
- *Text test (§4.4 check 4).* Arms `E_text_off` / `E_text_on` run on v1 frames with the bundle's v2 static table: the
  table is per card, so frames need no change. They differ only in the zeroed `textEmb:*` columns, and both use
  `cardIdDropout 0.1`. The k held-out cards are trained normally. At test time their `card_emb` rows are replaced by
  the unknown row, while the static lookup keeps the true row. Positions containing them are compared.
- *Matches* use `tools/train-eval.ts` unchanged: arm A in the eval slot, arm B as `best`. The raw-policy match sets
  `evalSearch.fullSims: 0` in the match's own `resolved.json` (zero simulations without noise play the top logit), so
  no `--best-sims` flag is needed.
- *Surgery guard*: `train.py` calls WP3's `surgery.guard(model, ck)` at an initFrom of a checkpoint with `surgery`;
  any failure exits before checkpoint 0 is written.
- *Extra keys* (design B, off by default): `train.auxLrMult` (aux head's own group) and `train.auxUseBackfilled`
  (drop flag-4 labels; offline harness only, since the trainer's batches carry no flags). With `valueSampleFrac` < 1,
  the aux loss uses the same random rows.
- *Back-fill*: `gameId` is a counter over one bundle (not worker × 2^20), `ply` is the index among the game's recorded
  positions, `oppKind` is 255 (unknown), and flag 8 marks one-seat games.

### 5.5 Hidden-card prediction head (built 2026-12-02; labels recorded at launch; loss weight 0, a staged switch)

Jonathon's ruling (2026-12-01): the net may be trained to predict the opponent's hidden cards, with the true cards used
only as the answer it is graded against, never as an input. The head is not used in search; that needs his sign-off
(given 2026-12-02, gated: `search.hidDeal`, last bullet).

- **Labels** (`src/ai/selfplay/hidden-labels.ts`, `selfplay.recordHidden`, needs `recordAux`): for the actor of each
  recorded position, the opponent-owned cards hidden from the actor in the actor's observed state (`observedState` +
  `hiddenIdsFor`, the same set the encoder's unseen rows count) that are in the opponent's hand or facedown. One entry
  per distinct card: `[cardIdx, nHand, nFacedown]`, using the encoder's card index. Taken from the real state at the
  decision, never from a determinisation.
  - *Why this encoding:* it matches the unseen rows the frame already has (one per distinct opponent card, keyed by
    card index), so the head predicts on the token of that card. It is exact (counts, nothing lost) and sparse (about
    4–8 entries, 4 bytes each, against a ~42 KB frame). It does not depend on row order or truncation, and needs no
    decklist index, so it works for any card pool. (A dense count vector over the 1,105-row card table would cost 1–4 KB
    per record; a multi-hot over the decklist loses counts and needs a per-deck index.)
- **Shard:** trailer version 2 = the v1 trailer, then `u16 nHid | u8 oppHandHidden | u8 oppFacedownHidden | nHid ×
  (u16 cardIdx | u8 nHand | u8 nFacedown)`. Flag 32 = labels valid. With `recordHidden` off the trailer is version 1
  and byte-identical to before.
- **Model:** `model.hid: 2` adds `hid_head = Linear(d,d) → GELU → Linear(d,2)` on each final entity token, last layer
  zero, created after every other module (all other initialisation unchanged; value and logits unaffected).
  `forward(..., return_hid=True)` returns the (B, nE, 2) logits. Servers compute it only on request (`OBS_FLAG_HID`,
  `search.hidDeal`, below); ONNX never does. The surgery
  builds it (`--hid 2`, default).
- **Loss:** `train.hidWeight × BCE`. On each opponent unseen row of a labelled record, sigmoid(logit_k) is the
  probability that one unseen copy of that card is in the opponent's hand (k=0) or facedown (k=1); target min(n_k, n′)/n′,
  weight n′ = round(`unseen:count` × 3) (the unseen copies, capped at 3), normalised by the summed weight. With weight 0
  the head's parameters exist (the optimizer's parameter list never changes) but get no gradient. Readouts when on:
  `loss_hid`; at checkpoints `held_hid_bce`, `held_hid_hand_pred` / `_true` / `_mae`.
- **Tests:** the frame is identical across determinisations while the labels differ (labels never enter the
  observation); labels change no output of the forward pass; `hidWeight` 0 reproduces today's training step exactly;
  round trip TS → Python.
- **Turn on** (its own slot, §7.4): `hidWeight` 0.1–0.5 after 24 h of labelled data, if `held_hid_bce` falls below the
  step-0 value (log 2) and fresh value / policy are not worse by more than 0.005. Use in search: Jonathon approved it
  gated (2026-12-02): the off-by-default setting **`search.hidDeal`** (λ in [0, 1], `evalSearch.hidDeal` inherits it;
  CHANGELOG 2026-12-02 "weighted deal"). With λ > 0 the root evaluation of each search also asks the server for the
  head's logits on the root observation (request flag `OBS_FLAG_HID` in the frame's version word; once per search), and
  every determinisation of that search deals the opponent's hidden hand / facedown cards by weighted sampling without
  replacement, each copy weighted (1 − λ)·plain odds + λ·predicted (floored at 2% of plain odds), composing with
  `search.knownCards`. A model without the head gives the uniform deal. Gate before switching it on: the head beats
  plain decklist odds on unseen games, then a paired match (`scripts/sims-match.sh <bundle> "96 96h50"` vs SearchAI;
  `tools/train-eval.ts --mine-hid-deal λ` for the bot or the anchor).

## 6. Self-play and eval settings

### 6.1 Opponent mix

**As epyc-2** (7b426ed, review 2026-12-01): `selfplay.opponents.weights: {self: 0.85, best: 0.05, bot: 0.05, searchai:
0.05}`. The 88/9/1/2 mix this section first proposed is a later change of its own (keep SearchAI at 5% or less: it is
also the eval yardstick). The anchor and `searchai:strong` are **never** training opponents.

### 6.2 Search

**As epyc-2**: `fastNoise: true` (7b426ed; turning it off is a later change with its own trend series), `fullSims 96`,
`fastSims 24`, `fullProb 0.25`, `maxConsidered 16`, `evalSearch.fullSims 96`. `search.knownCards` (§4.6) is absent (off)
at launch. The search package (§8, WP-S) is not on the launch path.

### 6.3 Eval line-up and time

`eval.opponents: [epyc2, searchai, "searchai:strong", bot]`, `eval.gamesByOpponent: {epyc2: 80, searchai: 40,
"searchai:strong": 20, bot: 20}` (7b426ed: the frozen epyc-2 is the main progress line; SearchAI is nearly saturated),
`eval.dealSeed: 1`, `eval.rngPerGame: true`, `eval.concurrentGames: 8`, `eval.everyCheckpoints: 6`. The table below is
the first proposal (epyc2 40, strong 40); with 80 / 40 / 20 / 20 the estimate is about the same (epyc2 +65 min,
strong −22 min): ≈2–2.5 h.

| Opponent | Games | Wall per game at 8 procs (basis) | Estimate |
|---|---|---|---|
| `epyc2` | 40 | 98 s (`best`, net vs net, step 23,841) | 65 min |
| `searchai:strong` | 40 | ~65 s (default SearchAI game 37 s, of which ~11 s is SearchAI's above a bot game's 26 s; × 3.6) | ~45 min |
| `searchai` | 40 | 37 s | 25 min |
| `bot` | 20 | 26 s | 9 min |
| Total | 140 | | **≈ 2.4 h** (today 1.95 h) |

Rule: if the first two evals take more than 2.6 h, set `everyCheckpoints: 8`.

Implementation note (WP6): a second estimate from step 23,841's per-process game intervals (8 processes × 3 lanes:
net vs net 439 s, SearchAI 204 s, bot 158 s, so `searchai:strong` ≈ 158 + 3.6 × 46 = 324 s) and the pair split (the
slowest process plays 6 + 6 + 6 + 4 games), scaled by the 12% this model under-predicted step 23,841, gives **≈2.0 h**.
The table above (2.4 h) is the safer planning figure; the rule stands. The SearchAI row loses the deal-by-deal
link with epyc-2's 80-game series only in count (the first 40 deals are the same deals). Mark the new series in
`events.jsonl`.

## 7. Rollout

### 7.1 Before the switch

1. All packages merged into `feat/epyc-3`, gates of §9 green, then merged to main. With `encoder.schema` defaulting to 1,
   main can still run epyc-2.
2. Home-PC trial (§9, item 9) passed. A/B rule A results available (not required for launch).
3. `config/train-epyc-3.yaml` written (WP6), reviewed by Jonathon. He picks the switch time.

### 7.2 Switch-over on the EPYC (in tmux `train`; thermal guard window `guard` running)

1. Wait for the current epyc-2 eval to finish. Note the newest checkpoint `step_N.pt` (EMA weights in `model`).
2. `scripts/stop.sh` (epyc-2). Check `pgrep -af 'riftzero|selfplay'` is empty.
3. In `~/riftforge`: `git pull`, `npm install`, `npx tsc -p .`.
4. `RIFTFORGE_SCHEMA=2 node --import tsx tools/train-schema.ts --out runs/epyc-3` (the launcher also does this).
5. `python -m riftzero.surgery --from runs/epyc-2/ckpt/step_N.pt --old-schema runs/epyc-2/schema.json --new-schema
   runs/epyc-3/schema.json --out runs/epyc-3/init/epyc2-final-v2.pt` (CPU, < 1 min; runs exactness level 2 on 32
   fixture positions, refuses on failure).
6. `PYTHONPATH=python .venv/bin/python -m pytest python/tests/test_epyc3_surgery.py -q` with the real checkpoint
   (level 2 on 2,000 positions, CPU, `nice`).
7. `scripts/start.sh --config config/train-epyc-3.yaml` (train.initFrom and eval.anchor both point at the surgered
   file). Dashboard window as before.
8. Append to `events.jsonl`: run start, schema hash, `from_step N`, eval series start.

Implementation note (WP6): the step-by-step checklist, with the thermal-guard and `pgrep` checks (the dashboard
process matches `riftzero`, so it is excluded or stopped), `scripts/stop.sh --run runs/epyc-2`, the env-filter diff
between the two configs, markers in both runs' `events.jsonl` and the rollback, is TRAINING.md section 11. The caps
anneal is keyed to the trainer step, which restarts at 0: epyc-3 keeps epyc-2's `caps` verbatim, so `maxTurns` is 60
until step 20,000 (epyc-2 was at ~57); trained games end by about turn 26, so the cap rarely binds.

### 7.3 What to watch

| When | Reading | Expected | Action if not |
|---|---|---|---|
| 0–30 min | `errors/`, worker logs, servers loaded slots 0, 1, 3 | 0 errors; `[infer] slot 3 <- anchor.pt` | Stop; fix; restart |
| 0–2 h | games/h vs epyc-2's last 12 h | ≥ 90% (encoder +≤15% per observation; encoding is a small share of a game) | Profile encoder; revert to epyc-2 if > 20% loss |
| 0–2 h | frame bytes per position | ~42 KB | — |
| Step-0 eval (launch) | net vs `epyc2`; vs searchai | 32–48 of 80 (a mirror); searchai near epyc-2's last eval on the same deals | Surgery failed: stop, check §3.4 |
| 0–2 h (epyc-2 weights) | training-game win rate vs SearchAI and bot vs epyc-2's last 12 h (same weights, same settings) | Unchanged within noise (the new columns start at zero weight) | A drop means something other than the weights changed: stop and diff the configs |
| 0–2 h | seen-card memory and labels | `kn:*` columns non-zero in most positions (mulligan groups alone do that); shard trailer version 2 with flag 32 | — |
| First checkpoints | `fresh_pi_ce`, `fresh_v_mse` (mean of the first 8 checkpoints) vs epyc-2's last values, read at the stop (not the old 1.012 / 0.579, which predates the stage-2 filters: steps 42,000–46,850 average 0.873 / 0.586 over 21 checkpoints, single checkpoints 0.859–0.877 / 0.563–0.606) | Not worse by > 0.02 / 0.02 within 2,000 steps | Lower LR to 1e-4 (trainer restart) |
| Day 1–2 | anchor score, `opp-trend --since <launch>`, behaviour tables | Anchor > 50% and rising; SearchAI trend ≥ epyc-2's +6 Elo/h | See rollback |
| Day 1–3 | entity truncation (`entitiesTruncated`), trainer RSS | unchanged; ≤ 95 GB | — |

### 7.4 Staged switches (one at a time; each needs 24 h on the training-game trend and the fresh metrics before the next)

| Date | Switch | Restart | Gate |
|---|---|---|---|
| L | Items 1–11, 14, 17, 27–30 of §1 (32: head present, labels recorded, weight 0) | — | §7.3 |
| L+1 d | Decoupled-heads settings (+ scaled `ckptEverySteps`) | Trainer | Rule A passed; live: fresh policy CE falls faster, fresh value corr not down by > 0.01 over 24 h |
| L+2 d | Aux loss weights | Trainer | Rule B passed on epyc-3's exact labels |
| L+3 d | `bfSwapProb 0.5` | Trainer | Rule C; live `held_bfswap_absdiff` falls |
| L+4 d | Any of the four move filters epyc-2 did not already run | Workers | Behaviour tables (filter fires as expected); SearchAI trend not down |
| L+5 d | `cardIdDropout` | Trainer | Rule D |
| L+? (after 24 h of labelled data) | `train.hidWeight` 0.1–0.5 (hidden-card head; a training target only, not in search) | Trainer | `held_hid_bce` below the step-0 value (log 2) and falling; `held_hid_hand_mae` falling; fresh value corr and policy CE not worse by > 0.005 |
| L+? (any time after L+1 d) | `search.knownCards: true` (determinisations keep known cards; §4.6) | Workers | A paired home-PC match first (epyc-3 net, knownCards off vs on, vs SearchAI, seat-swapped deals); live: SearchAI and anchor trends not down |
| L+? (after `hidWeight` is on) | `search.hidDeal` λ (weighted deal from the hidden-card head; §5.5) | Workers | The head beats plain decklist odds on unseen games; then a paired home-PC match (`sims-match.sh` "96 96h50", vs SearchAI, and `--mine-hid-deal` vs the bot) wins; live: SearchAI and anchor trends not down |
| Later, each its own slot | Opponent mix 88/9/1/2; `fastNoise: false` | Workers | Mark a new training-game trend series; anchor trend not down |
| Later | Search switches (WP-S), coach first | Workers | Paired home-PC matches |

### 7.5 Rollback

- **Within epyc-3:** every switch is a config key; revert it and restart the same component.
- **To epyc-2:** stop epyc-3; `scripts/start.sh --config config/train-epyc-2.yaml` from the same main checkout (schema
  v1 is the default, so its checkpoints and shards still load). epyc-2's directory is untouched by epyc-3 (read-only use
  of its checkpoint). Its replay window refills from its own shard files on disk.
- **Criteria:** anchor score below 45% after 24 h of training, or SearchAI trend negative over 24 h, or errors.

## 8. Work packages

Each package is built by one agent in its own worktree off `feat/epyc-3`. File ownership is exclusive except
`python/riftzero/config.py` and `src/ai/selfplay/config.ts`, where each package adds only its own keys in its own
section (the integrator merges; conflicts are expected to be trivial). The column list of §3.2 is the contract between
WP1, WP3 and WP5; the JSON formats of §4.3–4.4 are the contract between WP1 and WP2.

| WP | Scope | Owns | Depends on |
|---|---|---|---|
| WP1 Encoder v2 | §3.1, §3.2, §4.1, §4.2, §4.5 (TS side), fixture tool | `src/ai/encode/*`, `tools/encode-schema.ts`, `tools/train-schema.ts`, new `tools/schema-fixture.ts`, `tests/ai/encode/*` (not `card-effects.test.ts`), `python/riftnet/schema-v2.json`, `card_table-v2.f32` | Fixture must be recorded on main **first** |
| WP2 Card static features | §4.3, §4.4 | new `tools/card-effects.ts`, `tools/card-text-embed.py`, `data/card-effect-features.json`, `data/card-text-embeddings.json`, `data/card-text-pca.json`, `tests/ai/encode/card-effects.test.ts`, `python/tests/test_card_text_embed.py`, `.gitignore` (`.venv-embed`) | None (WP1 reads its files; until they exist WP1 tests with a stub file) |
| WP3 Model, surgery, serving | §3.3–3.5 Python side, §5.1 model part, `cardIdDropout` | `python/riftzero/model.py`, new `surgery.py`, `checkpoints.py`, `torch_backend.py`, `mock_backend.py`, `export.py`, `python/riftzero/schema.py`, `python/tests/test_epyc3_surgery.py` | WP1's `schema-v2.json` for the real test (synthetic schemas until then) |
| WP4 Self-play data | §5.1 labels, shard v2, `gameId`/`oppKind`, `recordAux` | `src/ai/selfplay/game.ts`, `shards.ts`, `worker.ts`, `opponents.ts` (kind tags only), `tests/ai/selfplay/_make_shard.ts`, new `tests/ai/selfplay/shard-v2.test.ts`, `python/riftzero/dataset.py` (reader + `perPositionCap`) | None |
| WP5 Trainer + A/B | §5.2–5.4: loss terms, optimizer groups, `perPositionCap` wiring, `bfSwapProb`, run-time surgery guard, A/B harness, backfill | `python/riftzero/train.py`, new `abtrain.py`, `score.py`, `tools/backfill-aux.py`, `tools/make-ab-bundle.sh`, `scripts/ab-train.sh`, `scripts/ab-match.sh`, `config/ab-arms.yaml`, `python/tests/test_train_epyc3.py` | WP3 (`forward(return_aux)`), WP4 (reader fields) |
| WP6 Eval, launch, docs | §3.5 TS side, §6, §7 | `tools/train-eval.ts`, `src/ai/selfplay/client.ts`, `python/riftzero/launch.py`, `dashboard.py`, `config/train-epyc-3.yaml`, `config/home-e3-trial.yaml`, `TRAINING.md`, `docs/CHANGELOG.md`, `CLAUDE.md` (after launch) | WP3 (slot 3) |
| WP-S Search (not on the launch path) | leftover sims, `fastMaxConsidered`, card-keyed edges + `resampledIds`, coach settings | `src/ai/selfplay/mcts.ts`, `factored-env.ts`, `nn-evaluator.ts`, `src/ai/determinize.ts` (export only) | Separate branch `feat/epyc-3-search`; `game.ts` changes go through WP4's owner |

**Order.** Day 0: WP1 records the main fixture, then WP1–WP4 and WP6 start in parallel; WP5 starts on its harness
immediately and wires WP3/WP4 interfaces when they land. Merge order WP2 → WP1 → WP3 → WP4 → WP5 → WP6, then gates.
The A/B bundle (WP5) goes to the home PC as soon as the harness passes its mock test.

### 8.1 Acceptance per package

| WP | Tests | Accept when |
|---|---|---|
| WP1 | Level-1 exactness (v1 = main bytes; v2 minus extension = v1) on 64 + 2,000 positions; each new column has a unit test from a scripted state; all §4.2 tests; leak test and getView cross-check under v1 and v2; encode time per observation v2 ≤ 1.15 × v1 (`tools/ai-metrics.ts` or a micro-bench over the fixture) | All green; `npx tsc -p .` clean; under v1 `schema.json` byte-identical to main |
| WP2 | §4.3 and §4.4 tests | Coverage ≥ 90%; JSONs committed with hashes; embedding run documented in CHANGELOG with model revision |
| WP3 | Level 2 (synthetic always; real when present); old checkpoint without `base_dims` loads and gives identical outputs; anchor slot answers with the anchor's weights (mock and torch CPU); unloaded slot → error; ONNX export of a v2 net runs and matches torch within 1e-4; `cardIdDropout` eval-mode outputs identical at any rate, train-mode rate 1 uses only row 1 | All green |
| WP4 | `recordAux: false` → shard bytes identical to today (fixture); v2 round trip TS → Python; scripted game gives the expected six labels (incl. a game ending before t+2 and a timeout); v1 shard still loads with aux masked; perf-golden hashes unchanged with defaults | All green |
| WP5 | Every new key at default → loss and checkpoints identical to today on a fixture batch (optimizer has one group when multipliers are 1); `perPositionCap` never samples a record more than cap times while filling; aux loss ignores masked rows; slot swap is an involution and leaves one-battlefield samples unchanged; surgery guard refuses a tampered `*_x`; mock-data `abtrain` end to end with two tiny arms | All green; harness validity check passes on a real bundle |
| WP6 | `eval.opponents` validation incl. `epyc2`; eval JSON per opponent with `perGame`; launcher copies anchor and passes `RIFTFORGE_SCHEMA`; `resolve()` of `config/train-epyc-2.yaml` unchanged except new keys at defaults; mock smoke with the epyc-3 config | All green; docs updated |

### 8.2 Effort (agent time, rough)

| WP | Build | Notes |
|---|---|---|
| WP1 | 8–10 h | Most delicate: hidden-information tests and the fixture |
| WP2 | 6–8 h | Stub ctx to 90% coverage; one-off model download and embedding |
| WP3 | 4–6 h | |
| WP4 | 4–6 h | |
| WP5 | 8–10 h | Harness is most of it |
| WP6 | 4–5 h | |
| Integration and gates | 4–6 h | Full suite, perf-golden, fuzzer, smoke |
| Home-PC trial | 4–6 h wall | Plus one night of A/B |
| WP-S | 6–8 h | Off the launch path |

## 9. Test plan

| # | Gate | Command / place | Pass |
|---|---|---|---|
| 1 | Types | `npx tsc -p .` | Clean |
| 2 | Unit tests per package | §8.1 | Green |
| 3 | Leak test, both schemas | `npx tsx --test tests/ai/encode/leak.test.ts` and `RIFTFORGE_SCHEMA=2 ENCODE_LEAK_SEEDS=8 npx tsx --test tests/ai/encode/*.test.ts` | Green |
| 4 | Exactness levels 1–2 | `tests/ai/encode/schema-v2.test.ts`; `python/tests/test_epyc3_surgery.py` | §3.4 |
| 5 | perf-golden with defaults | `tools/perf-golden.sh record` on main (before merge), `check` on the branch (heavy-job lock) | Every hash equal (v1 default, `recordAux` off, new trainer keys off) |
| 6 | Full suite | `npm test`, `PYTHONPATH=python .venv/bin/python -m pytest python/tests -q` | Same failures by name as main (if any) |
| 7 | Fuzzer | `npx tsx tools/fuzz.ts` (200 games); `git diff --stat main -- src/engine src/cards` must be empty | No new repro (engine untouched: formality) |
| 8 | Mock smoke | `scripts/smoke.sh` with the epyc-3 config overrides, scratch run name, ports 48100+, a surgered synthetic checkpoint | Shards v2 with trailers and v2 frames; trainer reads them; slot 3 answers; eval with `epyc2` completes |
| 9 | Home-PC trial (RTX 5070 Ti) | `config/home-e3-trial.yaml`: epyc-3 settings, workers 14, `minPositions 30000`, `perPositionCap 3`, eval every 2 checkpoints with `epyc2` 10 / `searchai` 10 games, initFrom the surgered checkpoint from a bundle of epyc-2's newest checkpoint; 4–6 h | 0 engine/encoder errors; exactness level 3 passes; step-0 `epyc2` eval 3–7 of 10; first `fresh_*` readings within 0.02 of epyc-2's; trainer steps on v2 batches; v2 encode cost measured; GPU memory with slot 3 OK |
| 10 | Optional level 4 | `scripts/sims-match.sh` v1 bundle vs v2 run on 40 deals | ≥ 38 of 40 identical |
| 11 | Seen-card memory and hidden labels | `tests/cards/known-cards.test.ts`, `tests/ai/known.test.ts`, `tests/ai/encode/known.test.ts`, `tests/ai/selfplay/hidden-labels.test.ts`, `python/tests/test_hidden_head.py`; the record off: perf-golden identical | Green |

## 10. Risks

| Risk | Mitigation |
|---|---|
| A new-column leak keyed by object id passes the leak test (determinisation keeps ids) | Explicit tests in §4.2; `known`-rows-only rules |
| Zero-initialised side layers get full Adam steps at once and swing outputs early | `warmupSteps 1000`; watch `fresh_*` in the first 2,000 steps; LR 1e-4 fallback |
| Cold-start window over-fits | `minPositions 200k`, `perPositionCap 3` |
| Effect extractor reads closures through a stub: some effects mis-read or missed | Coverage target, `misses` list, `fx:extractMiss` column, v1 text flags kept, hand-checked card tests |
| Static-table values change without a hash change | `cards.tableSha256` (§4.5); runs pinned by their own `card_static.f32` |
| A/Bs run on v1 epyc-2 data, decisions applied to a v2 run | Each switch has its own live window (§7.4) |
| Eval exceeds its slot (strong SearchAI time is an estimate) | Rule in §6.3 |
| Tokens get no static or text features (card index 1 kept for exactness) | One-hot columns; revisit at the next non-additive break |
| Equipment link is a code, not a pointer | Low stakes on this pool (audit) |
| fastNoise off reduces variety of visited positions | Not at launch (7b426ed); if turned on later: watch policy entropy and per-matchup counts; revert by worker restart |
| Seen-card memory leaks or learns too much (§4.6) | Counts-only encoding; leak test with the record; counterfactual-world test; every entry checked true; off-by-default engine hook (perf-golden identical) |
| The hidden-card head's labels reach the observation | Labels only in the trailer, read by the loss; frame identical across determinisations while labels differ (test) |
| `searchai:strong` and default SearchAI share code and habits | The anchor is a non-hand-written yardstick |

## 11. Decisions on the open questions (Jonathon, 2026-11-30)

1. **When to stop epyc-2:** as soon as the gates and the home-PC trial pass (epyc-3 starts from its final weights).
2. **Eval cadence:** keep every 6 checkpoints (~2.7 h). Spacing evals out would give self-play only ~1.5% more CPU; the
   launcher waits for a running eval, so evals never pile up; measurements are the scarce thing.
3. **Text-embedding model:** `thenlper/gte-small`, with the preprocessing and gate in §4.4 (Fable review).
4. **Schema default:** v1 stays main's default until epyc-3 has run stably for a few days; then main switches to v2 and
   the v1 path is removed.

Also decided: the Mordekaiser filters (`legendPayment`, `hideIdleAdds`) go on in epyc-2's stage 2 and are inherited;
an Azir paid-Equip filter (`env.equipGuard`) and card-keyed tree edges (`search.edgeKeys`) are being built on their own
branches and tested on epyc-2 first (they need no schema change); epyc-3 inherits whatever passes.
