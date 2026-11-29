# Supervised start from bot games (experiment, 2026-11-29)

**Why.** The Fable review (reports/Fable training pipeline review.md) found the value head memorises games and has
almost no signal before turn 8 on unseen games: it sees too few independent results. A SearchAI game costs ~5–8 s of
one core against ~120 core-seconds for a self-play game, so it gives ~15–25x more results per core-hour.

**What it answers.**
1. *Can this encoder and network learn the game at all?* If a net trained on hundreds of thousands of bot games still
   has weak early-game held-out value correlation, the representation is the problem, not the RL loop.
2. *Is it a better starting point?* Only if it wins head-to-head against the self-play net (paired-deal eval). It never
   replaces epyc-2 otherwise.

**The risk** (Jonathon's concern): imitation copies the bots' habits, and the value head learns "who wins this when
two bots play it". Mitigations: it is only a start (self-play keeps training and can unlearn habits), it is adopted
only if it wins, and the value head is the main target (short pretraining).

## Run it (home PC)

```bash
scripts/pretrain-bot.sh            # generators on all cores but 2 + the trainer on the GPU; Ctrl-C stops everything
tail -f runs/pretrain-bot/logs/trainer.log   # "held-out value corr by turn: t0_4 … t12p …" at every checkpoint
```

- Generators: tools/gen-bot-games.ts. SearchAI vs SearchAI only (~5–8 s a game per core; `MIX=` overrides). The first
  version was mostly rules-bot games for volume, but the net now beats the bot ~85%, so bot games would teach a weaker
  player's habits. Both seats are recorded; the policy target is one-hot on SearchAI's move. About 99% of decisions match an env option; the rest
  (factored sub-choices) are played but not recorded.
- Config: config/pretrain-bot.yaml (same model size and schema as epyc-2, so `initFrom` works; `valueTargetQ: 0`;
  600k-position window with reuse 1.5, because fresh games matter more than epochs).

## What to compare

| | epyc-2 (self-play) | pretrain-bot |
|---|---|---|
| held-out value corr, turns 0–4 / 4–8 / 8–12 / 12+ | trainer.log | trainer.log |
| held-out policy CE | — | low = it imitates the bots well |
| strength vs rules bot / SearchAI | eval | eval after `initFrom` (below) |

To measure strength, start a short self-play run with `train.initFrom: runs/pretrain-bot/ckpt/step_<N>.pt` and
`--set run.name=...`. Its evals (rules bot, SearchAI) are then directly comparable with epyc-2's. Then compare
the two nets head-to-head before adopting anything.
