## 2026-12-23: schema v3 prototype and the alias audit (job J10; branch `feat/schema-v3`; nothing deployed, schema v2 byte-identical)

What the net cannot see, measured, and the fix built behind `RIFTFORGE_SCHEMA=3`. No run config uses it; the live run
was not touched. The whole account is `docs/ai/schema-v3-spec.md`; the protocol with its predictions is
`docs/ai/alias-audit-protocol.md`; evidence in `~/riftforge-evidence/2026-12-23/j10/`.

- **`tools/alias-audit/`** (`census.ts`, `audit.ts`, `derived.ts`, `prompts.ts`): over 1,218 games the two epyc-3 nets
  played on the 20 decks, a twin state is built for every engine fact a sampled decision holds; a fact the decider can
  tell apart while the frame bytes stay the same is an alias. 528 of 6,384 decisions hold one under schema v2 (83 per
  1,000), 79 under v3 (12 per 1,000, of which 69 are artifacts of two mutations). The engine's per-turn counters gave
  0 aliases (my first prediction, 10 to 60 per 1,000, was wrong).
- **Schema v3** (`src/ai/encode/version.ts`, `obs.ts`, `index.ts`; hash 3349953854; G 187 → 257, F 136 → 171, A and
  the static card table unchanged): queued extra turns, plays completed, what restricted resources may pay for, the
  engine's per-turn counters, the prompt's words (24 hashed buckets), and on entity rows which ability a chain item
  is, its mode / Repeat / Flow / destination, the Might and grants that end with the turn, play permissions, linked
  banishment, declared card facts and the units a named tag reaches. `V2` now means "schema 2 or later".
- **`src/engine/facts.ts`**: `declareFact(card, { store, key, kind, cap, vis })`, a registry a card script uses to
  declare state it keeps under a key of its own. Nothing in the rules reads it. Four declarations (Prodigal Explorer,
  The List, `rad-070-167`, `rad-015-167`), each one line next to the script.
- **A second surgery** (`python/riftzero/model.py` `ext_dims`, `surgery.py`): a net that was already surgered gets a
  further stage of zero side layers (`glob_x2`, `ent_x2`); the guard checks only the new stage. epyc-3's step 280,500
  carried to v3 is bit-identical in value and logits on 954 hold-out frames and on 530 positions encoded by both
  encoders (CPU fp32). `encoder.schema: 3` is accepted by `config.py`.
- **Tests:** `tests/ai/encode/schema-v3.test.ts` (a v2 golden recorded on main before the change: 45 games, 3,882
  decisions × 3 frames, `tools/schema-golden.ts`; v3 cut to v2 equals it), `v3-columns.test.ts` (17 pair tests,
  hidden rows, a private declared fact), the leak test under v3, `python/tests/test_schema_v3_surgery.py`. One
  expectation of `test_epyc3_surgery.py` changed (a surgered checkpoint offered with the schema it came from is now
  refused for its widths).
- **Cost:** `encodeObservation` 0.503 ms against 0.470 ms (+7%, three alternating runs on the loaded box); a frame
  grows by about 10 kB at 71 rows (+24%, computed).
- **Not done:** GPU bf16 and play-level exactness, a launch, a census gate for undeclared script keys, the fix for
  counters that hold object numbers (its own branch, `fix/counter-object-ids`).
