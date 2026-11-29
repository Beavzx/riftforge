# Playtester findings

PLAYTESTER (tools/playtester/) plays the real client in headless Chromium, clicking it the way a person does. For every
decision it checks four things: the game moves on; the engine receives exactly what was clicked; everything relevant is
on screen and nothing hidden is in the page; and online, host and guest stay in sync. Each distinct failure gets a
folder under `tools/playtester/out/<kind>-<hash>/` with screenshot.png, view.json, clicks.json, replay.json and
finding.json. To replay one in node: `node --import tsx tools/playtester/replay.ts <dir>/replay.json [--upto N] [--view P]`.

Status as of 2026-11-29 00:30. Coverage numbers are in `tools/playtester/out/coverage.md`; the full list of findings is
`tools/playtester/out/findings.md`. Games played through the UI:
- main run: 147 games (98 local, 49 online), 22,405 decisions, 66 min, 133 games/h, all finished, 4 fallbacks;
- sweep run: 27 games completed before another agent rebuilt dist/ mid-run (see "Harness notes");
- verification run: 25 games (17 local, 8 online), 3,583 decisions, 0 fallbacks;
- 6 targeted games, the 20-game smoke run, and the 12-game quick test.

## Client bugs

| # | Bug | Where | Status | Test |
|---|-----|-------|--------|------|
| 1 | Ordering **3+** simultaneous triggers stalled after the first pick. A LocalSession emits the "(2 of 3)" view from inside the previous pick's `act()`; the board is still `busy`, and `Board.act` silently dropped the queued pick. The order panel came back for "(2 of 3)". Online guests were exposed too (the view can arrive before the ack). | src/ui/board.ts onView (order queue) | **fixed**: the queued pick waits until `act()` has returned and the decision is still shown | tests/ui/order-triggers-3.test.ts |
| 2 | The "Cards seen" look panel sat at the top right, on top of the chain dock: after an opponent's reveal, the chain card and its **Pass** button were hidden under it. | src/ui/seen.ts | **fixed**: the panel is at the left edge | tests/ui/look-panel-placement.test.ts |
| 3 | **Rune row overflow.** With 8+ runes, many of them exhausted (turned 90° and 1.4× wide), the overlap was sized for upright runes. The row overflowed its zone: the last runes were clipped, and some were completely covered by their neighbours, so exhaust, recycle and manual payment couldn't reach them. The first fix covered a ready rune that sat just before an exhausted one; the playtester caught that too. | board.ts runeRow, styles.css | **fixed**: `.runes-zone.crowded .rune.exhausted { margin-right: -.4w }` | tests/ui/rune-row.test.ts (5 cases) |
| 4 | **No UI path to play cards from the trash or banishment** (Flow spells such as Up from the Deep, Lightning Rush and Dredge Up, play permissions, Lost to the Sands). The engine listed the `playCard` actions, but the trash viewer wasn't interactive. | board.ts | **fixed by UI-GAPS** (glowing pile and clickable cards in the zone viewer) | tests/ui/legal-affordances.test.ts |
| 5 | **No UI path for battlefield activated abilities** (Black Market "[A][A]: Draw 1 …"). | board.ts battlefield | **fixed by UI-GAPS** (`.bf-head.activatable`) | tests/ui/legal-affordances.test.ts |
| 6 | **Base overflow.** A full base (9 cards: units with gear, some exhausted) overflowed its zone. On the opponent's side (right-aligned) the first cards slid under the legend and champion slots with 0 px left to click. Seen online at 1440×900, where a "Give a unit +2 [S]" target was unreachable except through Show list. | board.ts baseZone, styles.css | **fixed**: a crowded base overlaps its cards (width-based `--bov`, earlier cards on top so gear stays visible) and uses `justify-content: safe flex-end` | tests/ui/base-row.test.ts |
| 7a | **Still open at 1280×800 on the 23:50 build**: in online game g404-5, the player clicked "Hold 'Em" and the engine played "Rampage". With the real view (9 cards), hovering o76's visible strip still puts o77 under the pointer; 1440×900 is fine. | styles.css hand hover | **open** (reported to the lead) | tests/ui/hand-hover-real.test.ts (+ tests/fixtures/pt-crowded-hand-view.json; the 1280 case is todo) |
| 7 | **A click in a crowded hand hit the neighbouring card.** With 9 cards at 1280×800, clicking the visible strip of "Ava Achiever" to discard it discarded "Heroic Charge". The hover style un-rotated the card and moved its hit area off the pointer. | styles.css `.hand .card:hover` | **fixed by the lead** (keeps the rotation; hit-area extension) | tests/ui/hand-hover-target.test.ts |
| 8 | The pick confirm button read **"Deal 2 tos"** for "Deal 1 to up to three units at the same location", and "Deal 2 damages" for "Deal 3 damage to …". | src/ui/legal.ts pickConfirmLabel | **fixed**: only uses a word that names what is picked; otherwise "Confirm (n)" | tests/ui/confirm-label.test.ts |
| 9 | Prompt option cards (`optCard`) had no `data-opt`, which the UI-FEEDBACK styling contract requires. | src/ui/prompt.ts | **fixed** | covered by the playtester's option checks |
| 10 | **External request**: dist/index.html loads Google Fonts (`fonts.googleapis.com`). The artifact host allows no other hosts, so the font silently falls back. | tools/bundle.ts lines 75–77 | open (reported) | the playtester reports `external-request` (soft) |
| 11 | Free-form answers the engine rejects: the client sends a manual payment plan that doesn't cover the cost, or a damage split that breaks the lethal ordering. The engine's reason is shown in a toast. The UI could check them first (`session.check` / `validatePlan`) and disable Pay / Assign. | prompt.ts payment / assignDamage | open (UX, soft) | `engine-rejected:free-form` (soft) |
| 12 | "Deal 1 to up to three units at the same location" (Bellows Breath): units at different locations stay selectable, and only Confirm refuses ("all choices must be at the same location"). Locally the client's `session.check` catches it with a toast. An **online guest** has no `check`, so the selection goes to the host and the engine rejects it (×19, `engine-rejected`). | prompt / pick dimming | open (UX) | `toast-bad` / `engine-rejected` |
| 13 | The look panel, now at the left, can cover an opponent's base / legend target while it is open (12 s, or until ✕). Targets stay reachable after closing it, and through Show list. | seen.ts | open (minor) | `info:option-covered` |
| 14 | Left-clicking an **exhausted** rune recycles it at once (its only legal ability). That's irreversible, and the tooltip only advertises right-click / long-press for recycling. | board.ts rune | open (UX note) | — |
| 15 | 390 px layouts are not exercised by the playtester (it runs 1280×800 and 1440×900). The lead reports an open 390 px rune-row item. | styles.css | open | — |

## The 4 fallbacks of the main run (the driver found no way to answer, so the board's act() was called with a legal action)

1. g202-15 (hotseat), 2. g202-133 (hotseat), 3. g202-137 (online): **Bellows Breath** — chooseTargets "Deal 1 to up to three
   units at the same location". The driver picked units at different locations. The client refused (#12), and the
   driver's finish mode at the time kept pressing Confirm instead of dropping picks. There was an on-screen path
   (deselect down to one location, or "Choose none"). **Driver limitation**, fixed: finish mode drops picks down to the
   minimum. The verification run had 0 fallbacks.
4. g202-77 (online guest): **assignDamage** "Assign 4 combat damage" (5 targets, combat at Trifarian War Camp). After the driver
   clicked Hide / Show / Suggested, the scan saw no prompt buttons. Headless Chromium hadn't produced a frame yet, so the
   re-created prompt still read opacity 0. **Driver bug**, fixed (the scan waits two animation frames). Rendering that
   view in a page shows Suggested and Assign normally.

## Harness notes

- The sweep run was cut short. At 23:34 another agent rebuilt dist/ with engine changes (payment / ask / turn), so the
  page's engine no longer matched the harness's engine copy. That produced view-mismatch, harness:replay and stall
  findings, plus distorted battlefield-pick prompts. Those findings are marked `artifact` (soft) in their finding.json.
  `playtest()` now serves a snapshot of dist/ taken at start, and `npm run playtest` bundles first.
- Decision kinds chooseX, chooseUnitsToMove and confirm are never asked by the current engine (X is a playCard
  parameter; numbers use chooseNumber). They can't be reached in real games; tests/smoke covers their rendering
  through the gallery.
- Keywords are counted as exercised from engine events: hide / play from hidden, play with Ambush at a battlefield,
  an Accelerate unit entering ready, a Legion card played after another card that turn, Deathknell / Temporary dying,
  Assault / Backline attacking, Shield / Tank defending, Equip activated, Empower event, a Deflect unit targeted, a
  Repeat optional accepted. Other keywords count when a card with them was played.
- checkAffordances (UI-GAPS) doesn't step X / number values, so chooseNumber gaps are soft.

## Engine bugs

None found. Every action the client sent that the engine refused was a free-form answer built by the player (#11).
In every game, replaying the recorded actions on a separate engine copy matched the page's state and views.

## Driver bugs (fixed while building the tool)

These were the harness's own mistakes, not client bugs:

- The rune left-click expectation assumed exhaust; on an exhausted rune a click recycles (see #14).
- The hotseat name got "(P1)" appended twice, which caused a setup mismatch.
- Drop-zone clicks landed on a card inside the base (the card swallows the click): drop zones are now clicked on their own surface.
- Damage assignment could not finish after an invalid split: finish mode now presses Suggested.
- Headless Chromium only advances CSS animations when a frame is produced. A prompt re-created by `render()` reads opacity 0 until then, so the scan now waits two animation frames.
- Leak-scan false positives:
  - names that are tags ("Shadow" vs "Shadow Isles");
  - names that are prefixes of visible cards ("Gust" vs "Gust Monk");
  - cards the player saw earlier, or that appear in a look summary.
- Cards in a scrolling prompt list are now scrolled into view first, as a person would.
- The driver closes the "Cards seen" panel when it hides the only controls.

## Bug classes the playtester checks

- **Progress:** each decision changes within a bounded number of clicks (12 random clicks, then a goal-directed finish).
  It also flags no engine rejection, no `pageerror` / `console.error` / unhandled rejection, no stall, and a game-over panel at the end.
- **Intent = outcome**, per decision kind (tools/playtester/checks.ts `intentChecks`):
  - play: object, destination, hide, mode, X;
  - move: units and destination, then where the units are after the move;
  - activate: object, and for runes exhaust vs recycle;
  - pass / end turn / cancel;
  - picks: the set shown on screen equals the clicks equals the engine's option ids;
  - ordered picks;
  - orderTriggers: 1 = resolves first, sent reversed one pick per step, and the final chain order matches;
  - mulligan: recycled cards leave the hand;
  - targets: they end up on the chain item;
  - payment: Auto vs manual (runes exhausted / recycled as marked, then checked afterwards);
  - X / number, damage split, yes/no labels.
- **Information** (`infoChecks`, `lookPanelChecks`):
  - every option of the pending decision is clickable on screen (or reachable through Show list);
  - every legal play / move / ability has a glowing clickable object (or a glowing zone button for trash / banishment / elsewhere);
  - looked-at cards are all listed, in order, with the right dimming;
  - X range, cost, damage steppers;
  - counts on screen: hand, opponent's hand, score, Floating pool including restricted Adds, chain items and their targets;
  - every look / reveal the player didn't get a prompt for shows a Cards seen panel.
- **Unreachable legal actions:** UI-GAPS `checkAffordances` on the first decision of each kind per game, plus 12% of the rest.
- **Hidden information:**
  - `checkViewIds` on the page's view;
  - a DOM scan (text, aria, title, data-*, src/style) for names / card ids / internal ids of cards hidden from the player that they have never seen;
  - online: the guest's JS-held game data is scanned for internal ids of hidden objects.
- **Views:** the board's view deep-equals `getView(state, seat)` of the harness's own engine copy at every decision. Online
  this holds for both host and guest, with 10–20% message drops and the real 4 KiB / 40 per s room limits (rejections and
  budget drops are reported).
