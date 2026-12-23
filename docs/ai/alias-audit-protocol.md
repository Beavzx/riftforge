# Alias audit: protocol, written before the counted run (J10, 2026-12-23)

Committed before any counted measurement (house rule 4). The tool is `tools/alias-audit/` (census.ts, audit.ts); the
spec it feeds is `docs/ai/schema-v3-spec.md`.

## Question

Which facts of the engine state can the acting player tell apart while the schema-v2 observation cannot (an alias:
the same frame bytes, a difference the player can see), how often per 1,000 decisions, by family and by deck?

## Data

The 1,349 games the two epyc-3 nets (steps 258,000 and 199,500) played for the position suite
(`~/position-suite/games/*.jsonl`, 20 decks, replayed from seed + actions; not in git).

- **Development games**: one game in ten by id hash (`isDev`, 131 games). The tool, the mutation list and the
  predictions below were developed on these only. They are never counted.
- **Counted games**: the other 1,218. One decision in 40 (`(hash(id) + ply) % 40 === 0`), about 6,400 positions, every
  decision kind, the decider's seat.

## Method (frozen: `tools/alias-audit/audit.ts` at this commit)

For each sampled decision and each fact present in it (`mutations()`): build a twin state without the fact (or with
another value the census saw), apply the same change to the replay unit's base state, then

1. the decider's frame (observation + the live env's encoded options) differs: **seen**;
2. else the engine's legal actions differ, or some legal action (first 16) leads to a different observation / legal
   list for the decider one step on, or the two games come to differ in the decider's observation when both are played
   on with a fixed policy (pass, else end turn, else the first option) to the first main decision two turn changes on,
   or in one of 6 random playouts to the end of the turn (the same actions in both games): **alias**;
3. else **inert** (no difference found within those horizons); a twin the engine throws on is **broken**.

Facts are only removed or changed, never invented, so a rate is a rate of real positions. Per-turn counters, turn facts
and card memory are first removed as a batch and one by one only when the batch is not inert.

A timed modifier is only turned into a lasting one for the kinds of modifier the development census saw with both
durations (keyword grants); for might the census saw no lasting modifier, so "it has a modifier" already tells the net
"this turn". What the net cannot read directly there (how much of a unit's Might ends with the turn) is measured
directly instead (`tools/alias-audit/derived.ts`), not by mutation.

## Controls (run first; they can end the job)

- `ctl:legendExhausted` (the decider's legend flipped ready/exhausted: an input the encoder reads) must be **seen** in
  every position.
- `ctl:usageObj` (a once-per-turn use of an object removed: read through `usedThisTurn`) must be seen in at least 90%.
- `ex.turnFacts:B<n>:explorer:<n>` (the count behind Ezreal's legend, the known gap) must come out as an **alias** at
  least once.
- **Stop, the instrument cannot answer:** a control fails, or more than 5% of twins are broken.

## Predictions (per 1,000 counted decisions; "alias" as defined above)

The three families I expect to alias most often:

1. **Per-turn counters** (`ex.counts:*`: spells played, units died, discards, enemy units chosen, largest spell, ...),
   all keys together: 10 to 60. The single most frequent key: `unitsDied` or `spells`.
2. **Turn facts and card memory** (`ex.turnFacts:*`, `ex.memo:*`: Ezreal's explorer count, the tag The List named,
   ...): 3 to 15 overall, and 100 to 300 per 1,000 of Ezreal's own decisions.
3. **What a card on the chain will do beyond its targets** (`chain.choices.dest`, `chain.viaFlow`, `chain.repeat`,
   `chain.leaveTo`): 2 to 15.

Others: restricted resources (`poolRestricted.only`) 2 to 10; timed keyword grants 1 to 8; `ex.extraTurns` under 1
(rare, but I expect every position that has one to alias); `ex.links`, `ex.damageSrc`, `ex.staged`: under 2 each.

## Reading rule

- A family "aliases often" at 10 or more per 1,000 decisions pooled, or 10 or more per 1,000 of one deck's own
  decisions (a deck-specific gap).
- **Three or more families aliasing often:** a schema v3 is worth its surgery on this evidence; rank the families by
  rate x what the fact changes.
- **Fewer than three:** the brief's stop rule applies: report "not worth a surgery by itself", deliver the tests and
  the spec for the next batch. (The coordinator asked for the v3 prototype and the surgery either way; they are
  delivered behind `RIFTFORGE_SCHEMA=3` and not deployed.)
- An alias found by mutation is evidence that the encoder does not read the fact; whether the fact is derivable from
  other inputs, and whether it is public to the decider, is judged per family in the spec (a fact private to the other
  player stays out).

## Limits known in advance

- Horizons are short: a fact whose consequence lies beyond the end of the turn in a line the fixed policy and six
  random playouts do not reach is counted inert. Inert is "no difference found", not "no difference".
- A removed fact can make a state the game could not reach (a count of 0 next to a play that was made). It is only
  counted when the engine runs on without an error.
- The positions are from games the nets played here mostly without search, as the position suite's.

## Amendment before the counted run (2026-12-23, after the development run)

The development run (131 games, one decision in 20, 1,387 positions; `~/riftforge-evidence/2026-12-23/j10/audit-dev.json`)
changed the tool in four ways. No counted position had been looked at.

- **Cost.** A twin is first judged by its frame alone, one fact at a time; only the facts the frame does not show go on
  to the consequence tests, as a batch per group. The random playouts (4, up to 40 steps, to the end of the turn) run
  for the per-turn batch (`counts`, `turnFacts`, `memo`, `usage` together), restricted resources, play permissions and
  extra turns; the other groups get the legal list, one step and the fixed-policy play-on only.
- **A new fact: the decider's own play in progress.** In an in-step decision of a play the decider opened, the
  destination it chose with the play is not on the frame. `unit.open.destination` changes a battlefield destination to
  base in the replay unit's opening action. (Mutating the chain item's `choices.dest`, as first written, does nothing:
  the engine replays from the opening action.)
- **The control `ctl:usageObj`** only counts keys of objects that still exist with the same epoch (the others are dead
  keys of objects that are gone, family `ex.usage:<object gone>`); it must then be seen in every position.
- **Two more direct measurements** (`derived.ts`, no mutation): how often plays completed differ from plays finalized
  (the v2 input), and how often "the chain was opened by a trigger" differs from "the bottom chain item is a trigger";
  and `prompts.ts`: decisions whose kind, source card and option shape are shared by two or more different prompts.

What the development run showed, and what it does to the predictions (they stand as written; this is the record):
per-turn counters gave 2 aliases in 1,387 positions, against a prediction of 10 to 60 per 1,000. I now expect
prediction 1 to fail on the counted games. The control families behaved as required (legend 1,387 of 1,387 seen;
Ezreal's count aliased in 11 of 47 positions that held it). Sensitivity note: 11 of 47 says that a fact which needs a
follow-up play is found in roughly a quarter of the positions that hold it; rates for such facts are lower bounds.

## Second run: the same audit under schema v3 (written 2026-12-23 before its result was read)

The counted run is repeated unchanged with `RIFTFORGE_SCHEMA=3` (same games, same sampled decisions, same mutations,
same seeds; `~/riftforge-evidence/2026-12-23/j10/count-v3/`). The frame now carries the v3 columns, so a fact v3
encodes should move from alias to seen.

- **Prediction.** Decisions with at least one alias fall from 83 per 1,000 (528 of 6,384) to between 10 and 20. What
  remains is mostly `unit.open.destination`, which I now know to be partly an artifact of the mutation: it rewrites
  the opening action of plays whose card has already entered, where the board already shows the destination and the
  recorded frame cannot change (the v3 pair test found 8 real cases in 48). Its true size is the direct measurement
  "a chain item with a battlefield destination" (2.8 per 1,000 in `count/derived.json`). Also remaining: the
  card-made count `playedPermToBf` when the card that reads it is not on a row the decider knows.
- **Reading rule.** A family v3 claims to encode that still aliases in more than 1 position in 10 that hold it is a bug
  in the prototype or a gap in its design; it is named in the spec either way.
- **Controls** as before.
