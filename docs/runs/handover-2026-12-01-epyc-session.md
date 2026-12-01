# Handover from the EPYC session, 2026-12-01

For the Claude Code session on the home PC. Everything below is in git. The memory notes on the EPYC and its
`reports/` folder are not, so their content is copied here.

## Where the work is

| What | Where |
|---|---|
| Pipeline audit: 40 findings, all checked (3 medium, 37 low) | `main`: `docs/audits/2026-11-30-pipeline-audit.md`, plus `-raw.json` and `-check2.json` |
| Strategy probes (telemetry + `tools/behaviour-trend.py --deck/--card`) | branch `feat/strategy-probes`, not merged. CHANGELOG section "Strategy probes in the behaviour telemetry" |
| Net-backed coach, work in progress | branch `feat/nn-coach` |
| epyc-3 designs A (low risk) and B (high gain) | branch `feat/epyc-3`. The other EPYC session has since built epyc-3 there |

The session on the EPYC that owns epyc-2 (riftforge-d2) has been told it can merge `feat/strategy-probes` at the
stage-2 restart (about 18:00, 2026-12-01). There is no config or schema change. Once it's merged and running:
`python3 tools/behaviour-trend.py --run runs/epyc-2 --deck home-rek-sai --card "Void Burrower"`.

## `equipGuard`: decided, stays off

**Update, same day:** Jonathon told riftforge-d2 directly that `equipGuard` stays off. Branch `stage2-ready` (e0c2e6c)
turns on the four never-worse filters (legendPayment, autoAcceptFree, hideIdleAdds, dedupOptions), leaves `equipGuard`
false, and sets `TRAINING_FILTERS` to match. The epyc-2 restart is due at about 18:00, 2026-12-01. riftforge-d2 is asking
Jonathon before it merges `feat/strategy-probes` into that restart. Background:

Jonathon says equipping gear onto a unit in base is sometimes correct, even with the new Azir Equip rule. For example,
it can move the unit out of range of Falling Star or a similar spell. `equipGuard` hides exactly that move (paid Equip
on an exhausted unit in base) and also caps Azir at one paid Equip a turn. Under the rule that filters remove only moves
that are never better, it should stay off. I recommended that riftforge-d2 turn on the other four stage-2 filters and
leave `equipGuard` false, pending Jonathon's confirmation. Check what it actually did at the restart, and set
`TRAINING_FILTERS` in `src/ai/selfplay/nn-evaluator.ts` to match.

## Rek'Sai (decks/home-rek-sai.json)

The list has won or top-8'd many big tournaments, so the low win rate (net 37% outside the mirror) is a piloting
problem, not the list. The investigation found no engine or action-layer blocker. With SearchAI on both seats the deck
wins about 50%.

How Jonathon plays it. Use this for diagnosis only: never as a filter, a shaping reward or a scripted rule.
- See what Void Burrower (the legend) reveals after a conquer before spending runes, so you can pay for it. Getting
  value off it every turn is what stops the deck running out of cards.
- Very aggressive, and rarely holds battlefields. Double-conquer and pull back; at 6 points, go for a double conquer.
- So leaving a held battlefield at 6+ points (audit behaviour #4, the `leave6` telemetry, the planned coach flag) is
  normal Rek'Sai play, not a mistake.
- Declining Void Burrower can be right when the top cards are already known (e.g. after The Candlelit Sanctum).

What the net does now:
- Declines Void Burrower about 28% of the time, even with 5–6 energy available.
- Has only 0–1 energy at 28% of its triggers.
- Fights defended battlefields.

The probes show whether self-play learns the plan by itself.

Jonathon's aim is an environment where the net discovers deck strategy itself, because he can't supply this level of
detail for every meta deck. Prefer fixes that let the net find a line, such as the engine or action layer allowing it,
over rules that tell it what to play.

## Working rule from this session

Size multi-agent workflows to a stated share of the usage budget. Start small, watch the spend, and stop the least
valuable track first. Four parallel workflows used 20% of the weekly limit in about 70 minutes.
