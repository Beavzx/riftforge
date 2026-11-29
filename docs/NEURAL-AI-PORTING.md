# Play against the trained net in the Riftforge website: handoff for Claude Code

**What Jonathon wants:** to play test games in the Riftforge website against the network being trained on the
EPYC (`runs/epyc-2`), as a new bot difficulty.

**What this doc covers:**
- the website's code and how its bots work;
- how to merge it with this repo;
- exactly how to run the existing net + search (`NNCoach`, `Mcts`, `FactoredEnv`, the encoder) inside the page.

Everything on the training side already exists in this repo. Nothing needs retraining.

---

## 0. Don't disturb the running training

`epyc-2` is training from this checkout (tmux session `train`), and restarted workers load code from disk.

- **Do all of this in a separate worktree:** `git worktree add ../riftforge-port -b site-port`.
  Never switch branches or edit files in the training checkout.
- **Keep the box cool.** Keep test and bench concurrency modest (`--test-concurrency` ≤ 8). Check that
  `~/thermal-guard.sh` is running, as `CLAUDE.md` requires.
- The net shares the 3060 Ti with training. In the browser it runs on the player's own PC, so the GPU isn't needed
  for that.

## 1. Bring the website's code into this repo

The website has moved on a lot since this repo's first commit. `riftforge-src.zip` (from the claude.ai chat,
2026-11-29) is the website's full current source.

**It is a direct descendant of commit `e553a1f`** ("Baseline: riftforge engine as uploaded"): nothing in that
commit is missing from the zip except `.gitignore`. So merge it with git's normal 3-way merge.

```bash
cd ../riftforge-port
git checkout -b site-sync e553a1f
# replace the tree with the zip's contents, keeping .git and .gitignore:
git rm -rq . && git checkout e553a1f -- .gitignore
unzip -q /path/to/riftforge-src.zip -d /tmp/site && cp -a /tmp/site/riftforge/. .
git add -A && git commit -m "Website source as of 2026-11-29 (claude.ai chat)"
git checkout site-port && git merge site-sync
```

**What each side changed since `e553a1f`:**
- **Website side.** For details, see the zip's `docs/CHANGELOG.md` entries dated 2026-11-27 → 29.
  - **Engine:**
    - `ask.ts`: auto-ready runes;
    - `payment.ts`: greedy auto-pay by domain, Ancient Henge conversion, detailed payment log lines;
    - `turn.ts`: first-player roll, extra sealed card;
    - `deck.ts` / `game.ts`: sealed-format validation, blank legend and battlefield;
    - new files `looks.ts` and `autopass.ts`;
    - card fixes in `src/cards/scripts` (Facebreaker, Volibear).
  - **AI plumbing:** `src/ai/view.ts`, `view-ai.ts`, `host.ts`, `worker-entry.ts`, plus `src/net/ai-client.ts`
    and `src/net/session.ts`.
  - **UI and net:** sealed packs and builder, game logs, open-games lobby, sounds, token art, deck builder.
- **Repo side:**
  - fuzz-driven engine fixes, the encoder and factored layer, coach, self-play, Python, scripts and config;
  - engine performance passes, `determinize.ts` changes, `getLegalActions` changes.

**Conflicts are expected in about 20 engine files.**
- Keep both sides' fixes. Neither side's version is "the right one".
- After merging, run the website's tests (§6) **and** the repo's suites.
- Re-run a short fuzz, e.g. `tools/fuzz.ts` with 50 games.

**Check the encoder still matches the trained net:**
- `data/cards.json` is identical on both sides.
- After the merge, `schemaHash()` (`src/ai/encode/wire.ts`) must still equal `runs/epyc-2/schema.json → schemaHash`.
- If it doesn't, the merge changed something the encoder reads. Find it and fix it; don't retrain.

`AUTO_PASS_DISABLED = true` in `src/net/autopass.ts` must stay true. Jonathon's rule: auto-pass reveals to the
opponent that you hold no responses.

## 2. How the website runs bots today

- **`LocalSession` (`src/net/session.ts`)** runs vs-bot games.
  - Bot levels: `BotLevel = 'rules' | 'search'`.
  - The bot is seat 1. The UI picks the level in `src/ui/main.ts → levelSelect()` ("Easy — rules bot",
    "Normal — search AI"). It is stored in `riftforge.botLevel` / `riftforge.botvbotLevels`; the parser maps
    anything that isn't `'rules'` to `'search'`.
  - **Trivial decisions** (one option, etc.) are answered by `trivialAction` and reported with `ai.observe`.
    The AI is only asked about real choices.
  - **If the AI answers `null`, errors or times out,** the session plays the rules bot's move (`applyBot`), so a
    bot problem never stalls a game.
- **`AiClient` (`src/net/ai-client.ts`)** runs the AI in a Web Worker (`dist/ai-worker.js`).
  - If a Worker can't start, it falls back to time-slicing on the main thread.
  - Timing: soft 1.5 s, hard 3 s (`aiSoftMs` / `aiHardMs`). Raise both for the neural level.
- **Worker protocol (`src/ai/host.ts`, `AI_PROTOCOL = 1`):**
  - `init { seat, seed, decks, cards, opts }` → `ready { protocol }`
  - `decide { id, seat, view, undone?, softMs?, hardMs? }` → `action { id, action, ms, stats }` or `error`
  - `observe`, `reset`
  - `AiHost.handle` is synchronous: it runs a generator `steps()` so the main-thread fallback can time-slice it.
- **Fair play:** `ViewAI` (`src/ai/view-ai.ts`) decides from `getView(state, seat)` plus `PublicInfo { decks, cards }`
  only. It rebuilds a full `GameState` with `stateFromView(view, info, rng)` (`src/ai/view.ts`), with hidden cards
  filled in from the public decklists, then searches on that. `tests/ai/fairness.test.ts` enforces this. The
  neural bot must work the same way: **it never sees the real state, the seed or deck order.**
- **Build (`tools/bundle.ts`, esbuild IIFE):**
  - `src/ui/entry.ts` → `dist/app.js`
  - `src/ai/worker-entry.ts` → `dist/ai-worker.js`
  - plus `dist/cards.json`, `atlas/`, `img/`, `sfx/`
- **Hosting:** the site is a Claude artifact.
  - **No network access at runtime.** The page can't fetch from a CDN, the EPYC or anywhere else, so everything ships
    in `dist/`.
  - **Each file ≤ 32 MiB.** The page is not cross-origin isolated, so there is no `SharedArrayBuffer` and WASM runs
    single-threaded.

## 3. The design: the same search as eval, on an in-browser evaluator

This repo already has the exact "pick a move like eval does" function:

```ts
// src/ai/selfplay/nn-evaluator.ts
new NNCoach(evaluator, slot, { ...DEFAULT_SEARCH, fullProb: 1 }, DEFAULT_CAPS, TRAINING_FILTERS)
  .analyseDecision(state, player, { sims, seed })   // → { action: Action, steps }
```

- It walks the factored sub-choices (`FactoredEnv` with `TRAINING_FILTERS`, i.e. `hideRuneActions: true`). At each
  one it runs Gumbel `Mcts`, then returns a whole engine `Action`.
- It needs only an `Evaluator` (`src/ai/selfplay/evaluator.ts`):
  `evaluate({ obs, acts }) → Promise<{ value, logits }>`.

So the port is:

1. **`OnnxEvaluator implements Evaluator`** (new file, e.g. `src/ai/neural/onnx-evaluator.ts`), using
   `onnxruntime-web`.
   - Build the 9 input tensors from `Observation` + `EncodedActions` **exactly as `python/riftzero/dataset.py →
     collate_obs` and `wire.py` do**:
     - `global` (1,G), `entities` (1,nE,F), `card_idx` (1,nE) i64;
     - `entity_mask` bool, `actions` (1,nA,A), `action_mask` bool;
     - `ptr_idx` (1,nA,P) i64 (padding −1), `ptr_role` i64, `ptr_val` f32.
   - `toPadded(obs)` from `src/ai/encode` helps. The exact pointer and padding conventions are in `wire.ts`
     (`packObs`) and `wire.py` (`parse_obs`).
   - Outputs: `value` (B,) and `logits` (B,nA). Return `logits` sliced to `acts.n`.
   - `Mcts` awaits one evaluation per simulation, so batch size 1 is fine. Micro-batching is an optional later
     speed-up.
2. **`NeuralAI`** for the worker. Given a `decide` message:
   - **Rebuild the state the same way `ViewAI` does.** Don't just call `stateFromView`.
     - Factor `ViewAI.rebuild()` and `note()` (`src/ai/view-ai.ts`) into a shared helper and use it for both AIs.
     - **In-step decisions** (targets, modes, payments in the middle of a play) need the engine's replay unit
       (`g.ex.unit`), which a view doesn't carry. `ViewAI` rebuilds it from its own last quiet state plus its own
       answers since then, and checks the result with `decisionSig` / `stateSig` / the legal-action key. Without it,
       the in-step decision can't be searched.
     - It also copies `undone` into `ex.memo.__rolledBack`.
   - Call `nn.analyseDecision(g, seat, { sims, seed })`.
   - **Return the action only if its JSON key is in `view.legal`** (same key as `legalKey`, ignoring
     `cancel`/`concede`). Otherwise return `null`.
   - **If anything fails, return `null`:** an encoder exception, a model-load failure, or a schemaHash mismatch. The
     rules bot then plays that move. Count how often this happens and show it in the bench output.
3. **Worker / host changes:**
   - Add `kind: 'search' | 'neural'` to `init.opts`, plus `sims` for neural.
   - Make `worker-entry.ts`'s `onmessage` able to `await` an async decision for neural seats. Keep the search path
     unchanged.
   - `AI_PROTOCOL` → 2.
   - **Load the model once per worker** on the first neural `init`: `ort.InferenceSession.create(<url of
     ai/riftnet.onnx relative to the worker>)`.
   - In the main-thread fallback (`ai-client.ts`), just `await` the async decision.
4. **Session and UI:**
   - `BotLevel` gets `'neural'`. In `levelSelect()` add **"Hard — trained net"**. Fix the stored-level parser.
   - Bot-vs-bot (`botvbotLevels`) should allow neural on either seat. That's useful for watching net vs SearchAI.
   - Show the net's step and win% in the bot's log line if it's cheap: `analyseDecision` returns `steps[].winProb`.
     Jonathon wants to talk through the net's thinking later.
5. **Bundle (`tools/bundle.ts`):**
   - Add `onnxruntime-web` (npm) to the worker bundle.
   - Set `ort.env.wasm.numThreads = 1` and point `ort.env.wasm.wasmPaths` at a page-relative path.
   - **Copy the ORT `.wasm` file(s) you actually load** into `dist/` (e.g. `dist/ort/`).
   - **Copy the model** to `dist/ai/riftnet.onnx` plus its `.json` (schemaHash, step).
   - The model's static card table is a buffer the forward pass uses, so it's baked into the ONNX file.
     `card_static.f32` is only needed if you verify against it.
   - Optional: try the WebGPU execution provider first and fall back to wasm. Only keep it if it measurably helps
     at batch size 1 and works inside the artifact iframe.

### Which checkpoint, and export

- Pick the checkpoint with the best SearchAI result in `runs/epyc-2` (eval `step-*.json`; gating is off, so
  `best.pt` may not be the strongest).
- `scripts/export.sh --run runs/epyc-2 --which step_NNNN` writes `runs/epyc-2/export/riftnet-step_NNNN.onnx` + `.json`.
  - It verifies against onnxruntime at a second shape.
  - It needs `onnxscript` for the dynamo exporter. A TorchScript fallback export only works at the traced shape:
    **don't ship that.**
- The medium model (~6M params) is ~24 MB in fp32, under the 32 MiB limit. fp16 is optional; re-check the parity
  tests if you convert.
- Swapping in a newer checkpoint later should be one command plus a rebuild. Script it as `scripts/export-web.sh`
  (or similar) that exports and copies into `assets/ai/`.

### Speed budget (measure; don't trust these numbers)

- Engine work is ~13 ms per simulation (`TRAINING.md` §9), plus one ORT forward per simulation. The medium net
  with ~50–150 entities is maybe 20–60 ms in single-thread WASM on a desktop.
- So 96 sims (eval strength) is roughly 3–7 s per real sub-choice. Forced and single-option steps are free.
- Offer the search size as a setting, e.g. 16 / 32 / 96 sims, defaulting to whatever keeps a typical decision under
  ~3 s. Set `aiSoftMs` / `aiHardMs` to match.
- If it's too slow, the fallback is `sims: 0`: take the argmax of the logits per sub-choice (`NNCoach.evaluate`).
- Report the bench numbers (§6) for each setting so Jonathon can pick.

## 4. Correctness tests (must pass before shipping)

1. **View parity (fairness and correctness).** For ~300 decision points from real games, compare the encoder's
   output on the rebuilt state with its output on the real state:
   `encodeObservation(stateFromView(getView(g,p), info, rng), p)` and `encodeObservation(g, p)` (plus the
   `FactoredEnv` choice encodings) must be identical.
   - The encoder is leak-tested, so they should match.
   - If they don't, `stateFromView` differs from the real state in something the encoder reads (counts, ids of
     visible objects, chain, `ex` fields). Fix `stateFromView`, not the encoder.
2. **Evaluator parity.** In Node with `onnxruntime-node`:
   - `OnnxEvaluator` on the same inputs (running the same `.onnx` with the browser package's tensor building) matches
     the Python `infer_server` / PyTorch outputs within ~1e-4 on value and logits.
   - Dump the inputs and outputs from Python for ~200 positions taken from `runs/epyc-2` shards.
3. **Fairness:** a copy of `tests/ai/fairness.test.ts` for the neural AI. Changing the opponent's hidden hand or deck
   order must not change its decision.
4. **Legality:** 50 games, neural vs the rules bot, via `LocalSession` with `botDelay: 0`.
   - Every decision is legal or `null`.
   - Every game finishes.
   - `tests/fixtures/invariants.ts` stays clean.
5. **Browser:** a Playwright test that starts "Play vs bot" at the neural level.
   - It checks that the worker loaded the model and the bot answered.
   - Copy the pattern of `tests/ui/bot-level.test.ts`.
   - Update `tests/ai/worker-protocol.test.ts`, `tests/ai/session-bot.test.ts`, `tests/ui/bot-level.test.ts` and
     `tests/ui/bot-decks.test.ts` for the new level.

## 5. Strength check

Run the in-page bot's exact code path (`NeuralAI` + `OnnxEvaluator`, onnxruntime-node) in Node:
- vs `SearchAI` at the site's budgets (`NORMAL_BOT_OPTS` in `src/net/ai-client.ts`);
- vs the rules bot;
- at each sims setting, seat-swapped, on the epyc-2 pool decks.

`tools/ai-bench.ts` already does seat-swapped benches with a Wilson CI. Add a neural agent to it. Compare with the
run's own eval (65%+ vs SearchAI at 96 sims). A big gap means a port bug, not a weaker net.

## 6. Commands

- **Engine and AI tests:** `npm test`.
- **Website UI suites (Playwright/Chromium):**
  `node --import tsx --test --test-concurrency=1 tests/ui/*.test.ts tests/smoke/*.test.ts`
- **Build:** `npm run bundle` → `dist/`.
- **Look at it locally:** `npx http-server dist -p 8080`. Open it from a tailnet device, or forward with
  `ssh -L 8080:localhost:8080`. A plain static server isn't cross-origin isolated, the same as the artifact, so
  threading behaves the same.

## 7. Delivery

The live site is published from the claude.ai chat, not from the EPYC.
- When it works, push the branch to GitHub **and commit the built `dist/` on a branch** (e.g. `site-build`).
  - Commit it plainly. **No Git LFS:** the chat can't fetch LFS objects.
  - The `.onnx` and `.wasm` files must be real files in git.
- Then Jonathon tells Claude in the chat "publish the site-build branch". The chat clones the public repo and
  publishes `dist/`.
- From then on this repo is the single source for the website too. Note that in `CLAUDE.md`, and add a CHANGELOG
  entry.

## 8. Order of work

1. Worktree (§0). Merge the website source (§1) until all suites are green and the schemaHash matches.
2. Export the chosen checkpoint. Run the evaluator parity test (§4.2).
3. Write `OnnxEvaluator` and `NeuralAI`. Run view parity, fairness and legality (§4.1, 4.3, 4.4).
4. Wire up the worker, session, UI and bundle. Run the Playwright test.
5. Bench (§5). Commit `dist/` on `site-build`. Report the numbers and settings to Jonathon.
