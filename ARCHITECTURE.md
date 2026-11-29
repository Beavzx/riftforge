# Riftforge — fully automated Riftbound client

Goal: a Hearthstone-style digital Riftbound. The engine enforces every rule and resolves every card
automatically. Players only ever make the decisions the rules actually give them, and the engine
asks for each one explicitly. Nothing is moved by hand. Original branding (not a RiftAtlas copy).

Target: one hosted web page (Claude artifact). Constraints of that host:
- No network fetches to other hosts, no remote images. All card data is bundled (data/cards.json).
- Online play uses the page's `room` capability (realtime messages between people with the page open,
  messages can drop, nothing persists) plus optional `db` doc to resume a game.
- No shell internet in this workspace. Research is via WebSearch/WebFetch only.

Tooling available (no installs possible): node 22, `npx tsc`, `npx tsx`, `esbuild`, `node --test`,
playwright (headless Chromium) for UI smoke tests. Global modules live in /opt/npm-tools/node_modules.

## Layout

```
docs/rules-spec.md        Structured, implementation-ready rules (rules agent). Cite CR rule numbers.
docs/keywords.md          Every keyword, every set, exact behaviour + CR numbers.
docs/rules-tests.md       Independent list of rules scenarios with expected outcomes.
data/cards.raw.json       Upstream dump (user-supplied). Never hand-edited.
data/cards.json           Normalised card DB (tools/build-cards.ts).
src/engine/               Pure, deterministic, DOM-free rules engine.
  types.ts                The contract below. Change it only by coordinating via the lead.
  rng.ts                  Seeded RNG (state lives in GameState).
  game.ts                 createGame / getView / applyAction / pending decision loop.
  ...                     zones, turn structure, chain, showdown, combat, scoring, layers, triggers.
src/cards/dsl.ts          Helpers card scripts use (effects, targets, triggers, statics).
src/cards/scripts/<set>/  One file per set (or chunk) registering card scripts by card id.
src/ui/                   Board, hand, chain, prompts for every Decision kind, log, deck builder/import.
src/net/                  Room/lobby, host-authoritative sync; ai-client.ts runs the search AI (worker / main thread).
src/ai/                   Search AI (turn planner, determinization, eval, deck plans); view.ts + view-ai.ts play from a
                          view; host.ts + worker-entry.ts = the AI worker (dist/ai-worker.js).
tests/rules/*.test.ts     node:test scenario tests for rules.
tests/cards/*.test.ts     At least one scenario test per scripted card.
tools/                    Build scripts (cards, bundle, coverage report).
dist/                     Built page: index.html + app.js + ai-worker.js + cards.json (+ atlas/ images).
```

## Engine contract (src/engine/types.ts is the source of truth)

- `createGame(setup: GameSetup): GameState` — seeded, includes both decks, legends, champions, battlefields.
- `getPending(state): Decision | null` — the single decision the game is waiting on, and for whom.
  The engine never stalls without a Decision. If only one legal option exists AND the rules don't
  make it optional, the engine resolves it automatically (but logs it).
- `getLegalActions(state, player): Action[]` — enumerates every legal response to the pending decision
  (for decisions with huge option spaces, e.g. damage assignment, a validator is used instead:
  `validateAction`).
- `applyAction(state, action): { state, events }` — validates, then advances the game until the next
  Decision. Pure: never mutates input (structuredClone or immutable updates).
- `getView(state, player): PlayerView` — redacted state for one player (hidden hand, deck order,
  facedown cards) — used by UI and networking.
- All randomness through `state.rng`. Same setup + same action list ⇒ same game (replays, desync checks).

Every rules choice is a `Decision` kind: mulligan, choose action in main phase / showdown (play card,
activate ability, move units, hide, pass), choose targets, choose mode, choose X, "may" optional
effects, payment (auto-pay suggested, manual rune choice allowed), order simultaneous triggers,
assign combat damage, choose battlefield, choose cards from zone (reveal/look/search), conquer/hold
rewards that offer a choice, concede. Agents add kinds as rules require them.

## Card scripts

Each card id maps to a script `{ id, text, abilities: [...] }` built with `src/cards/dsl.ts`.
`text` is the exact effective (post-errata) rules text the script implements; tools/coverage.ts
compares it with data/cards.json and flags cards that are unscripted or whose text changed.
Vanilla units need no script. Alternate-art printings share the base card's script.

## Networking

Host-authoritative. Host browser runs the engine; guest sends `Action` intents with a seq number;
host validates, applies, broadcasts the redacted `PlayerView` + action log index to each player.
Views travel as JSON patches against a version the guest acknowledged (whole snapshot when it has none), without card
defs (rebuilt from data/cards.json); every message is compressed and chunked to ≤ 3.5 KB frames (the room caps emits at
4 KiB and ~40/s) with acks/NACK resends and a 20 emits/s queue (src/net/wire.ts, room.ts). Drops are harmless; guest
re-requests on gaps. Room code = room name
for `room.join(code)`. Optional db doc snapshot for reconnect.

## Bots (BOT-UPGRADE)

"Versus bot" and "Watch bot vs bot" offer a difficulty per bot: **Easy — rules bot** (src/engine/bot.ts) and **Normal —
search AI** (src/ai, default), remembered in localStorage (`riftforge.botLevel`, `riftforge.botvbotLevels`).
- Fair play: the search AI only gets `getView(state, seat)` (its legal actions are in the view) plus public game info
  (both decklists — the open-decklist convention the determinizer always assumed — and the game's card definitions).
  `src/ai/view.ts` rebuilds a runnable state from the view (canonical ids for hidden aliases, hidden cards dealt from the
  unseen pool, fresh RNG); `src/ai/view-ai.ts` (ViewAI) runs SearchAI on it and rebuilds the engine's replay unit for
  in-step choices from its own last quiet decision + its own answers. tests/ai/fairness.test.ts proves it.
- Off the main thread: `LocalSession` (opts `ai`, `aiWorkerUrl`) asks `src/net/ai-client.ts`, which runs
  `src/ai/host.ts` (protocol: init / decide / observe) in the Web Worker `dist/ai-worker.js` (one of the artifact's own
  files), or — if no worker starts — on the main thread in ~12 ms slices (the search is a generator). Budget: 4x the
  tuned node budgets (`NORMAL_BOT_OPTS`, 57% vs the default budgets), soft deadline 1.5 s (best line so far), hard cap 3 s. A timeout / error / illegal
  answer becomes the rules bot's move for that decision (logged once); a stuck worker is replaced. Trivial decisions
  (one legal action, a pass with nothing meaningful) are answered without asking the AI. While it decides,
  `SessionStatus.thinking` = the seat and the board shows "Thinking…" on its name plate.
- Bot decks (BOT-DECKS): the 20 Bologna tournament decks (data/meta-decks, packed into src/ui/tournament-decks.gen.ts by
  tools/tournament-decks.ts) are built-in read-only decks. The bot's deck defaults to "Random tournament deck" (only decks
  whose legend has a plan; `riftforge.botDeck`, `riftforge.botDeck.botvbot`); pickers badge decks with a plan using
  `planForLegend` (src/ai/plans/registry.ts) through `aiPlanFor` (src/ui/engine.ts).

## Definition of done for any change

`npx tsc -p .` clean, `node --import tsx --test tests/**/*.test.ts` green, and the change is listed in
docs/CHANGELOG.md with the agent name.
