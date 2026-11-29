# Self-play action filters

Checklist for widening the self-play deck pool: each filter below hides moves that are redundant *for the current
pool*; the listed cards are the ones that would make a hidden move matter again.

## 1. Bare rune actions (950 exhaust / 951 recycle)

SearchAI, the rules bot and the coach never offer the bare rune abilities as moves (`isMana` filter). Runes are only
spent through a card's or ability's payment, which already exhausts a ready rune before recycling it so its [1] floats
in the pool for the rest of the phase (payment.ts `planWith`, factored.ts payment plans, rules-decisions #65).
Self-play offered them as separate moves; the 2026-11-29 review found the net kept ~3 runes in play (bot 5–7) because it
recycled runes through them. The self-play filter removes them for the AI only — the online game keeps manual tapping.

## Cards that would need a standalone rune action (none are in the 2026-11-29 deck pool)

Checked against `data/cards.json` on 2026-11-29. If a deck with any of these joins a self-play pool, add a *single*
macro action offered only while such a card is relevant, rather than re-enabling the per-rune actions:

1. **Float before a ready-runes effect larger than its cost** ("tap all ready runes" macro): Ekko ogn-110 (Deathknell:
   ready your runes), Acceleration Gate ven-150 (cost [3], ready up to 4), Aphelios sfd-049, Hwei unl-080,
   Curator of the Sands ven-145. (Battle Preparations rad-032, in home-azir, costs [2] and readies 2: no gain.
   Gentle Gemdragon unl-104 costs [8] and readies 2: no gain. End-of-turn readiers — Sona ogn-073, Dark Child ogs-017,
   Targon's Peak ogn-289 — gain nothing either, the pool empties at cleanup.)
2. **Shrink your own rune count on purpose** ("recycle a rune of domain X" macro): Renekton ven-019, Eclipse Dragon
   ven-016, Oasis Raider ven-006, Forsaken Baccai ven-005, Baccai Sandspinner ven-001, Protective Sands ven-162
   (4 or fewer runes / fewer runes than an opponent).
3. **Battle Mistress** sfd-203 ("when you recycle a rune"): payment recycles already trigger it; a standalone recycle
   just for the Gold token is marginal.

The self-play deck loader checks the pool against this list (see `RUNE_SENSITIVE_CARDS`) and warns at start-up.

## 2. Own-chain response windows (SearchAI auto-passes; search.ts `chainResponse` with your own item on top)

When the top item of the chain is your own, the only extra play is stacking one of your own Reactions on top before the
opponent acts. Waiting is never worse here: if the opponent responds you get a full window on top of their item, and if
they pass your item resolves and you can play the Reaction next (or you could have played it first). It does not stop
playing two spells in a row. Checked 2026-11-29 against the pool's Reactions (Discipline, Defy, Deathgrip, Battle
Preparations, Not So Fast, Janna, Rengar, Sacrifice, Shen): none needs your own spell still on the chain.

**Would matter again with:** cards that need your *own* spell/ability on the chain — copy/double/redirect your spell,
"counter a spell" used on your own for value, or a trigger that rewards responding to your own play. Check new decks for
those before relying on the auto-pass.
