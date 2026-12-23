## 2026-12-23: selfplay.evalCache, a worker's memory of its last network answers (from J11's branch; on at 4096 in epyc-3)

- What: `CachingEvaluator` (`src/ai/selfplay/evaluator.ts`) wraps a worker's inference client and remembers the answers
  to its last N distinct requests (key: SHA-1 of every array the network is given, plus the model slot); a repeated
  request gets the remembered answer without a GPU round trip. Requests for the hidden-card head's output are never
  remembered. Wired in `worker.ts` (self-play workers only), config key `selfplay.evalCache` (absent / 0 = off; the
  worker then uses the client directly, as before). `evalHits` in the worker stats counts the requests it answered.
- Why: J11 measured 16.3% of the network requests of six self-play games at the live settings (step 280,500, 37,761
  requests) repeating a request of the same game, every one within its last 256. The GPU is the live run's limit after
  restart 1 (read 2026-12-23 10:06 UTC: 91-98% busy, 7.4 of 7.8 GB), so fewer requests are more games an hour: up to
  about +19% if nothing else binds (not measured live).
- Exactness: with a deterministic evaluator a game is identical with and without it
  (`tests/ai/selfplay/eval-cache.test.ts`). On the live servers it is not bit-exact for two reasons: a slot's weights
  reload while games run (a remembered answer can be from the weights before a publish, for at most N requests of that
  worker), and batched bf16 is not bit-repeatable. Nothing in the search writes into a network answer (checked: the
  priors are a fresh softmax; records copy the logits), so sharing one answer between two callers is safe.
- Taken from `feat/j11-search` (9de3916, 7852525): only the cache, its config key and its tests, without the search
  switches. `tests/ai/selfplay/eval-cache.test.ts` inlines the live filter constant instead of importing J11's root
  golden helper. `python/tests/test_eval_cache.py` is J11's config test.
- Also: `python/tests/test_epyc3_launch.py` now lists restart 1's `selfplay.concurrentGames` 6 (was 4, as epyc-2);
  the test had failed since restart 1.
- Known, not from this change: `python/tests/test_holdout_ledger.py::test_bundle_trusts_the_ledger_and_only_a_valid_one`
  fails in the `~/riftforge-obs` worktree with or without this change and passes in `~/riftforge`.
