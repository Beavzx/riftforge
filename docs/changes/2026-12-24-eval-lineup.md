## 2026-12-24: epyc-3's eval line-up loses the epyc2 line (restart 2; a new eval-series marker)

- `eval.gamesByOpponent` is now `{ panel: 120, "searchai:strong": 40 }`; `eval.opponents` `[panel, "searchai:strong"]`.
- Why: after the speed pass evals ran back to back (one per ~1,500 steps, ~2 h each) and took ~12% of self-play while
  running (N5's measurement of 22 December: 22.1 h of evals against 2.6 h of gaps). A net-against-net game uses the GPU
  for both seats, and the GPU is the run's limit; of the eval's 160 net-against-net games, the 40 epyc2 games were the
  line that had flattened (64.7% to 65.6% since 22 December). The panel (20 decks against frozen step 199,500) is the
  first measure; searchai:strong stays as the check against something that is not a net. Jonathon left the choice to me.
- Effect: the launcher no longer loads the anchor into slot 3 (`Launcher.anchor_eval` is False). Adding `epyc2` back to
  `eval.opponents` restores it; `runs/epyc-3/init/epyc2-final-v2.pt` and `ckpt/anchor.pt` are kept.
- Tests: `python/tests/test_epyc3_launch.py` pins the new line-up and that naming epyc2 still turns the anchor on.
