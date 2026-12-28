# Changelog
- [CARD-ANALYSIS] Added tools/analyze-cards.ts (card-text tokeniser/classifier), data/card-analysis.json (per-card parsed abilities, pattern ids, intrinsicKeywords, keywordCosts), data/card-patterns.json, data/card-batches.json, docs/card-patterns.md (symbol legend, pattern catalogue, prioritised DSL primitives, weird cards, rules-relevant parentheticals), docs/card-batches.md (8 mechanic batches + keyword-only B0). Note: CardDef.keywords over-reports keywords on 189 cards; use intrinsicKeywords.
- 2026-11-25 rules-research agent: added docs/rules-spec.md (CR 1.5 Radiance restatement with DECISION markers and open questions §23), docs/keywords.md (all keywords/keyword actions OGN–RAD), docs/rules-tests.md (221 scenario tests incl. official FAQ rulings), docs/deck-formats.md (Piltover Archive deck codes V1–V6 with verified test vectors, sectioned/plain/TTS text formats).
- [UI/NET] Built the web client (src/ui, src/net) and bundler (tools/bundle.ts -> dist/index.html + dist/app.js + dist/cards.json).
  - tools/bundle.ts auto-selects the real engine when src/engine/game.ts exports the contract (else src/ui/mock.ts), regenerating src/ui/engine-impl.gen.ts; picks up src/engine/bot.ts and src/engine/deck.ts when present. `--mock` forces the mock.
  - src/ui/engine.ts facade: normalises applyAction/validateDeck return shapes; botAction() tries bot.chooseAction/botAction/default with (state, player) or (view), falling back to the UI's view-based bot.
  - Screens: home (vs bot / hotseat / bot-vs-bot / online create+join), deck builder (import text lists, TTS strings and Piltover Archive deck codes V1-V6 per docs/deck-formats.md; export list + V3/V4/V5 code; search/add/remove; engine validation; localStorage with try/catch), online lobby, game board.
  - Board: bases, battlefields (control/contested/showdown), legend + champion zone, runes (ready/exhausted) + rune deck + pool, fanned hand with hover/long-press preview, deck/trash/banish counts (trash & banishment viewable), score track, XP, chain stack, phase/turn bar, log, Pass/End-turn button; only legal actions highlighted (from getLegalActions); click or drag to play/move; popovers for multi-destination plays and abilities; prompt panel for every DecisionKind (incl. chooseOrder/chooseShowdown/chooseOpponent, generic fallback); payment panel (auto-pay + manual rune exhaust/recycle -> {type:'choose', optionIds:['manual'], data: PaymentPlan}); damage assignment steppers (engine AssignTarget[] + suggested). View-diff animations (FLIP moves, draw, play, death, damage numbers, conquer, score, turn banner), prefers-reduced-motion respected; light/dark via :root[data-theme]; 390px/720px/desktop layouts.
  - Net: host-authoritative protocol (src/net/protocol.ts, online.ts): guest intents carry seq + state version; host validates via the engine, rejects stale/illegal intents, broadcasts redacted packed PlayerViews (state.ex and card defs stripped, log trimmed); resend until ack, gap re-sync via heartbeat versions, disconnect banners, host-left handling, guest reload rejoins its seat, host reload resumes from sessionStorage. Every received message is schema-validated.
  - Contract: added optional `GameObject.derived?: { might, keywords, tags? }` (types.ts) — getView may fill it with post-layer characteristics; the UI prefers it over re-deriving from modifiers.
  - Tests: tests/ui/decks.test.ts (deck codes incl. doc test vectors + exact V3 round trip, text formats, starter-deck legality, protocol validation, redaction over the wire); tests/smoke/ui.test.ts (playwright: full game vs bot played through UI clicks, bot-vs-bot at 390px, every Decision kind renders, online host+guest full game over a fake room with 15% message loss, reload/rejoin/resume). Fixtures: tests/fixtures/{serve.ts,fake-room.js,ui-driver.ts}; screenshots via tests/ui/shots.ts.


## 2026-11-25 — ENGINE agent
- M1–M4 (in progress, functional): `src/engine/` rules engine — setup (battlefield pick, first player, opening hand, mulligan),
  turn structure, runes/pool/payment with auto-payer + manual plans, playing cards (timing, destinations, Hidden, Ambush, Accelerate,
  Repeat, Flow, Deflect, additional costs), chain with priority, showdowns with focus, standard moves (Ganking), combat with
  damage assignment validation (Tank/Backline/lethal-first), conquer/hold + final-point rule, burn out, cleanup steps, triggers
  (player-ordered), replacement effects, layers (copy/traits/abilities/arithmetic, timestamps), control change, tokens, gear/equip,
  buffs, stun, XP, Empower, concede. Replay-based suspension for in-step decisions (`ex.unit`).
- M5: `src/cards/dsl.ts` + `src/cards/registry.ts` + `src/cards/tokens.ts` (synthetic Mech/Bomb/Sand Soldier/Shadow Clone/Tentacle),
  rule hooks (`engine/rules.ts`), docs/dsl-guide.md. DSL considered stable for scripting agents.
- tsconfig: added `allowImportingTsExtensions` (imports use `.ts` extensions; noEmit build).
- [UI/NET] Match options + best-of-3 (src/net/match.ts): battlefieldSelection 'choose'|'random' (default choose), enforceBanlist (default off), bestOf 1|3. Set on the home screen (local) or by the host in the lobby (broadcast to the guest). GameSetup gets `battlefieldChoice` + `battlefieldSelection` + `enforceBanlist` (+ `firstPlayer` for games 2-3). After each game the loser picks go first/second (bots always go first); online the guest's choice is a validated `next` message. Match score is shown in the top bar and game-over panel. Deck-format import/export follows docs/deck-formats.md (V1-V6 codes, sectioned text incl. "MainDeck:" / "Rune Pool:", unsectioned, TTS, "(SET-NNN)" suffixes); exact V3 round trip uses the printings remembered at import. DeckList.main excludes the champion copy throughout.

## 2026-11-25 — CONFORMANCE agent
- Added the rules conformance suite: tests/conformance/{A-setup,B-turn,C-play,D-chain,E-move,F-combat,G-scoring,H-cleanup,I-triggers,J-keywords,K-faq,L-misc}.test.ts. It has one node:test per scenario in docs/rules-tests.md (221: T001–T220 + T110b), named with the scenario id.
- tests/conformance/harness.ts: S0 standard-state builder, board setup helpers (put/control/setRunes/fundAll/mod/addPrevent), action drivers with answer scripts, EventLog, attackSetup, toMainOf/nextTurn, and a real-card loader (data/cards.json + src/cards/scripts/index.ts, needsScripts()).
- tests/fixtures/conformance/cards.ts: generic test cards (V(n), Tank/Backline/Ganker/Accel/Temp/Ambusher/HidU/DK/Vision/Weaponmaster(n), Assault/Shield/Deflect(n,x), ZapM/ZapA/ZapR, DrawR, CounterR, PumpA/PumpR, StunA, MoveR, KillA, HidZap, Sword, Gold, Recruit) plus scenario fixtures ("...Like" cards), all scripted with src/cards/dsl.ts.
- docs/conformance-report.md: final run 221 tests, 208 pass, 2 fail (T181 engine bug: hand-zone rule abilities ignored; T031 spec error about auto-pay preference), 11 todo. Also lists 17 engine bugs found and fixed during the session, plus rules-decisions.md conflicts.
- docs/conformance-needs.md: API requests N1–N10 (N1, N5, N8, N9, N10 done; N2 test state builder, N3 public cost query, N4 Might-reduction replacement event, N6 granted additional cost/destination, N7 other-player-base destination open).
- 2026-11-25 [SCRIPT B6] Scripted all 135 B6-pump-ready-buff cards in src/cards/scripts/batch-B6.ts (helpers: src/cards/helpers/B6.ts — buff incl. multi-buff, spend-any-number-of-buffs, spend-a-buff-to-ignore-cost, ready-up-to-N-runes, effect moves, batch detection, per-turn trackers, cant-move-this-turn delayed rule); 151 scenario tests in tests/cards/B6/*.test.ts (148 pass, 3 todo pending engine support); 13 DSL/engine requests in docs/dsl-requests.md.
- 2026-11-25 [SCRIPT B3] Scripted the 130 B3-tokens-go-wide cards in src/cards/scripts/batch-B3.ts (+ the Gold token unl-t05 mana ability). Helpers in src/cards/helpers/B3.ts: token plays by id (Recruit/Gold/Sprite/Bird/Reflection/Mech/Bomb/Sand Soldier/Shadow Clone/Tentacle) with per-token location choice, Gold/Bomb helpers, token-free Legion, asPlayer (another player chooses/pays), bonus damage, excess-combat-damage and dead-gear recorders. 148 tests in tests/cards/B3/*.test.ts (145 pass, 3 todo: Rek'Sai, Syndra, Baron Nashor "enter there"). 13 requests (B3-1..B3-13) in docs/dsl-requests.md.
- 2026-11-25 [B1 scripting] src/cards/scripts/batch-B1.ts: all 125 B1 cards (empower/XP/level/costs) scripted; helpers in src/cards/helpers/B1.ts (optionalCostDiscount, selfCostB1 with scope/min, addPlayExtra, payB1.*, paidB1, empowerB1, per-turn facts); tests tests/cards/B1/*.test.ts (140 tests, 5 todo); DSL/engine requests B1-1..B1-15 in docs/dsl-requests.md.
- 2026-11-25 [SCRIPT B7] Scripted all 135 B7-cards-zones cards in src/cards/scripts/batch-B7.ts (helpers: src/cards/helpers/B7.ts — playIt with full/free/ignore-Energy/reduce/alternative costs, forced/extra destinations and then-recycle/banish; look/reveal with Void Hatchling + Nocturne hooks (topCards, revealUntil, lookPick); drawSpecific, deckToTrash, chosenSoFar, asPlayer, delayed prevent-next / hide-free). Tests: tests/cards/B7/*.test.ts (127 pass, 6 todo for engine gaps). Requests B7-1..B7-14 in docs/dsl-requests.md.
- 2026-11-25 [CARDS B8] Scripted all 135 batch-B8 cards (legends, battlefields, rules-modifying statics, replacements, resource abilities, weird cards) in src/cards/scripts/batch-B8.ts with helpers in src/cards/helpers/B8.ts (asP "act as player", battlefield conquer/hold/defend/score-here triggers for any player, per-turn memory, silent event trackers, Reckoner's Arena conquer-effect activation, zone helpers). 174 scenario tests in tests/cards/B8/ (170 pass, 4 todo: Swift Scout hide cost, Songstress legality, Dragon Roost for non-controllers, Gold-token activation engine bug). Added tools/coverage.ts (per-batch scripted / keyword-only / unscripted, script-text mismatches, untested ids; writes docs/coverage.md). DSL requests B8-1..B8-22 appended to docs/dsl-requests.md.

## 2026-11-25 (later) — ENGINE agent
- Reconciled with docs/rules-spec.md (CR 1.5) and lead decisions:
  - priority goes to the newest item's controller;
  - spell `play` triggers fire on resolution;
  - split damage is divided on resolution;
  - no FEPR between combat damage and the combat cleanup;
  - cleanup 8a, and showdowns before combats;
  - setup battlefield choice (default `choose`, hidden) and the first/second decision;
  - burn-out sequences, and the immediate win only from the 2nd point;
  - ban list (`data/banlist.json`, `enforceBanlist`), sideboard ≤ 10;
  - Deploy = "when an opponent holds here, kill this";
  - Vision instances, Empower/Disempower counts.
- New: `src/engine/bot.ts` (`chooseAction` heuristic bot, `randomAction`), `src/engine/testkit.ts`, `playCostOf`.
- getView: reveals the viewer's own decision objects and fills `GameObject.derived`. `GameSetup.manualPay`.
- Rune Add abilities as actions (950/951). `orderTriggers` decision kind for trigger ordering. Trigger batches.
- Served dsl-requests (see the ENGINE responses table there) and conformance-needs N1–N4.
- Tests: tests/rules/* (110 engine tests incl. a fuzz suite: 60+30 games per run; 900 games verified with FUZZ_GAMES=600) and
  tests/cards/dsl-examples.test.ts. docs/rules-decisions.md records all interpretations.
- [UI-POLISH] Playmat board + real card images.
  - Layout (src/ui/board.ts, styles.css): conventional 1v1 table — battlefields in the shared centre row (landscape battlefield card, opponent's units above it, yours below, grouped by controller, might totals per side, facedown card beside it, control/contested/showdown ribbons); each player's mat: Legend + Champion zone | Base | Main deck + Trash, and a rune row (player plate with score/XP, channelled runes stacked by domain, rune deck, banishment). The opponent's mat is the same mat turned 180° (rune row at the far edge, legend on their left). Cards are shown as card images at table sizes; exhausted cards are turned 90° (badges stay upright); attached gear is tucked under its unit; Might (top right, over the printed value; green/red when modified) and damage badges overlay the image. Hand: Hearthstone-style fan along the bottom (~60% visible, hover/focus raises a card fully); phones (≤600px) get a horizontally scrollable strip. 720px/390px: board scales via --mat-h/--rune-h/--bfc-h/--hand-cw. Light/dark mat colours via :root[data-theme]. Original Riftforge styling (own card back, colours); no RiftAtlas branding.
  - Fixes from real-mid-1280: chain-response/showdown/waiting/optional prompts now dock beside the end-turn button (side panel on desktop, a dock bar above the hand ≤980px) instead of covering the opponent's mat; big decisions (mulligan, payment, damage, card lists) float over the battlefield row only. The end button carries data-testid="pass"/"end-turn". Turn banner is smaller and lasts 850ms. Hand no longer cut off (fixed peek + raise). `.game`/`.g-main` use overflow: clip so focusing/hovering a hand card can't scroll the board.
  - Zoom (overlay.ts showPreview): hover / long-press / right-click shows the full-size image (300px; battlefields 440px landscape) plus a panel with name, cost/might, type line, the parsed rules text with icons, live state (damage, exhausted, current might) and keyword reminders. Phones show it centred.
  - Images (src/ui/art.ts): images/<printedCode>.webp beside the page. Per object: the printing its owner imported (deck printings, resolved to a printings.json key) -> canonical id -> another base printing -> text frame (on error, walking candidates; failures cached). dist/images-manifest.json (when present) says which codes exist, so no 404s. Board cards load eagerly with decoding=async; modal/gallery cards lazily; decoded images re-render without flashing. Printed codes are sanitised (^[a-z0-9][a-z0-9-]{0,47}$) before becoming paths.
  - Printings tracked end to end without engine changes: text imports now remember a code named on a line (e.g. "OGN-030a-298", "(OGN-030a)", TTS tokens) and deck-code imports store the full printed key (still round-trips through encodeDeckCode); SavedDeck.printings -> LocalSession({printings}) / Lobby.setDeck(..., printings) -> 'ready'.printings -> host -> 'start'.printings (validated with protocol.isPrintMap) -> GameSession.printings?() (optional). Host saves include them.
  - tools/bundle.ts: copies data/images/*.webp to dist/images/ (skips unchanged files), writes dist/images-manifest.json {format, dir, count, totalBytes, codes, files[{path, bytes}], batches[[path...]] with <=250 files and <=60 MiB each}. --dev-images copies placeholder art from data/images-dev/ (tools/fake-images.ts, clearly marked DEV PLACEHOLDER; removed again on the next normal bundle).
  - Tests: tests/ui/art.test.ts (candidate order, manifest filtering, path sanitising, alt-art printing shown in the browser, 404 -> text frame); tests/fixtures/ui-driver.ts board selector -> `.g-main :is(.table, .hand)`; tests/fixtures/serve.ts serves image/webp. Screenshots: tests/ui/mid.ts (bot game stopped mid-game on the human's decision, WIDTHS/THEME env) -> tests/ui/shots/mid-*.png.
- 2026-11-25 [B2 scripting agent] Scripted batch B2-equipment-gear-activated (124 cards: 91 with behaviour, 33 keyword-only Equipment registered with no abilities) in src/cards/scripts/batch-B2.ts, helpers in src/cards/helpers/B2.ts (enters-exhausted stand-in, per-object memo, variable Add abilities, "[A] or exhaust" cost, draw/death/battlefield-control trackers). Tests: tests/cards/B2/*.test.ts (163 passing + 4 todo: Shady Spectacles copied Might, Svellsongur copied statics, Gravity Field move legality, Gold direct activation engine crash). DSL/engine requests B2-1..B2-15 appended to docs/dsl-requests.md.
- 2026-11-25 [SCRIPT B4] Scripted all 132 B4-combat-board cards in src/cards/scripts/batch-B4.ts (helpers: src/cards/helpers/B4.ts — effect-move destinations, open / occupied-enemy battlefields, alone / one-on-one / won-combat tests, excess combat damage observer, per-turn move counter, move-batch detection, battlefield-ability controller + asPlayer choices, Mighty-from-own-static, Hidden 'here' override for Evelynn/Tideturner); 168 scenario tests in tests/cards/B4/*.test.ts (167 pass, 1 todo: Rengar, Trophy Hunter's Ambush timing); 15 DSL/engine requests in docs/dsl-requests.md (B4 #1, #3–#6 already landed).
- 2026-11-25 [SCRIPT B5] Scripted all 135 B5-removal-spells cards in src/cards/scripts/batch-B5.ts (helpers: src/cards/helpers/B5.ts — earlier-target-group filters via this play's `targeted` events, total-Might multi-pick groups, chain-item filters/costs, "chooses" sets, spell control, move destinations, act-as-another-player ctx). Delayed abilities: spell/ability damage prevention, Imperial Decree, Noxian Guillotine, Smite banish replacement, Siphoning Strike, no-spells lock, Decree of Rage uncounterable rule, reflexive "play this again for [A]", Stalking Wolf destination. Tests: tests/cards/B5/*.test.ts (199 scenario tests, every card + coverage check of ids/text, engine keywords Deflect/Ganking/Accelerate/Assault/Shield/Tank/Hidden/Ambush/Flow/Repeat/Show Off exercised). DSL requests B5-1..B5-15 appended to docs/dsl-requests.md.
- 2026-11-25 [RULINGS] Researched all 32 queued items (docs/rulings.md: 14 CONFIRMED, 12 FIXED, 5 NEEDS-ENGINE, 1 AMBIGUOUS). Fixes: B1 Grim Resolve (unit must be at the battlefield, CR 468.3.c), Heart of the Tempest (tokens aren't cards), Bard (destination + units chosen on the chain), Conscription (XP cost forced when declining leaves no legal target), Alpha Strike (recipients capped at Might, controller drops extras, ≥1 each), Gangplank (-[M] replacement via `chosen`); B3 Encore (real draw), Jayce, Brilliant Inventor (target on the chain); B6 Ekko, Recurrent (recycle = base cost), rune readying as targets (Battle Preparations, Sona, Gentle Gemdragon, Acceleration Gate), Pirate's Haven (triggers on Awaken), Convergent Mutation (second unit targeted), Piltovan Guidebot (sees its own play). Tests: tests/cards/B1/rulings.test.ts, tests/cards/B6/rulings.test.ts, tests/rules/rulings.test.ts + updated B1/B3/B6 tests. Engine requests R-1..R-9 in docs/dsl-requests.md "From RULINGS".
- [UI-POLISH] Image packs, bundled-scripts guard, online latency.
  - Images ship as one pack per set: dist/images/<set>.pack (ogn, ogs, rad, sfd, unl, ven; 0.5–7.1 MB each, a set over 30 MiB would split into <set>-2.pack). Format: "RFPK" + uint32 LE header length + UTF-8 JSON {v:1, set, type:'image/webp', codes:{printedCode:[offset,length]}} + concatenated webp bytes (offsets from the end of the header). dist/images-manifest.json = {format:'rfpack', v, count, totalBytes, dev, packs:[{path, set, bytes, count, codes}]}. Individual webp files are no longer copied (stale ones, old manifests and old packs are removed on every bundle).
  - src/ui/art.ts fetches packs by relative path, parses them (parsePack), and hands out blob: URLs per image (Blob.slice + URL.createObjectURL). The board warms the packs of the cards in the game first (visible cards + imported printings), then loads the rest via requestIdleCallback. Cards keep their text frame until their pack is ready, and permanently if it is missing or broken.
  - tools/bundle.ts keeps the coordinator's `import '../engine/index'` (card scripts bundled) and also re-exports `registry` from the generated engine-impl; the page publishes `__riftforgeInfo = {engine, scripts}` and the home footer shows the script count. tests/ui/art.test.ts asserts the bundled app registers >1000 card scripts, and checks every pack byte-for-byte against data/images.
  - Online latency (tests/ui/profile-online.ts, tests/ui/profile-engine.ts): host engine work per action is ~2.6 ms (applyAction 1.5 ms mean / 4 ms p95, getView×2 1.0 ms, pack+JSON 0.1 ms, view ≈36 KB). The slow lossy smoke test was the harness, not the engine: 21 guest steps were rune abilities (activate 950/951 "Exhaust/Recycle: Add") the board had no way to trigger, each burning the driver's advance timeout. Runes with a legal ability are now clickable (ability menu). Protocol: guest resend after 350 ms (was 1200), checked every 100 ms; the guest acks each new view with a tiny hb and the host repeats its latest view at 250/700/1500 ms until acked (previously a lost host view waited for the 2 s heartbeat); the host's sessionStorage save is deferred 30 ms (flushed on pagehide) so it isn't on the action path. 15% loss game: 260 s → 58 s wall, guest action round trip mean 793 → 232 ms (p90 2092 → 440 ms); with no loss the round trip is ~90 ms in the test (both pages share one renderer thread, so it includes both boards' ~25 ms renders).
- 2026-11-25 [RULINGS] Round 2 (63 items: 36 CONFIRMED, 16 FIXED, 7 NEEDS-ENGINE, 3 AMBIGUOUS, 1 NEEDS-DATA; + Deathgrip addendum) and Round 3 (chain/trigger timing: 1 NEEDS-ENGINE, 2 CONFIRMED) in docs/rulings.md, plus a timing-rule sweep table of all scripts. Fixes: B2 Zero Point Inflection, Titanic Shrine, Bottled Constellation, Detonation Amplifier, Dockside Lock-Up (base costs at finalization), Unlicensed Armory, Sumpworks Map (scoring ≠ points), Relentless Pursuit / Strike Down (Equipment targets); B4 Atakhan (kill after Energy/Power); B5 Sivir (assigned excess), Falling Star / Icathian Rain (2 / 6 instructions after the DATA fix), Deathgrip test (unplayable without another friendly unit); B6 Revna, B7 Jhin / Forgotten Library, B8 Virtuoso (actual Energy spent); B7 The Harrowing, Soulgorger, Spectral Matron, Glasc Mixologist, Remember the Fallen, Bedeviling Stranger (targets when played); B8 Firelights' Hideout (tokens count), Lady of Clockwork (cost + target on the chain). Tests: tests/rules/rulings-chain.test.ts (R-16 todo, APNAP, CR 403.4) + updated B2/B5/B6/B7/B8 tests. Engine requests R-10..R-16 in docs/dsl-requests.md.
- 2026-11-25 [CARD DATA] Audited data/cards.json against the official errata articles (Origins/Spiritforged/Unleashed/Vendetta/Radiance), the Riftcodex API (bulk name/type/Energy/Might/Power/domain/tag check of OGN/OGS/SFD/UNL/VEN) and the official card images (all RAD cards, all 43 Equipment, every flagged card). 141 cards corrected via new data/overrides.json (each entry has a source; applied by tools/build-cards.ts after the keyword pass): Falling Star / Icathian Rain repeated lines, LeBlanc, Deceiver errata, Rousing Display "disa", Illaoi token Might, Risen Altar has no Empower keyword, Disintegrate/Windsinger/Laurent Bladekeeper/Jagged Cutlass/Nazuman Ntofo keyword brackets, newest wording for Sett, Brawler / Lux, Crownguard / Viktor, Innovator, wrong Radiance domains (24 cards) and tags (~80; bogus "Device" tag removed). New CardDef fields: `additionalTypes` (Patched Porobot is a Unit and a Gear) and `attachedText`/`attachedReminderText` (the Equipment bottom band, missing from the scrape on 34 Equipment, e.g. The Zero Drive's "[Deathknell] — Banish me"). data/banlist.json rebuilt from the Rules Hub list of 2026-11-23 (standard + constructed2v2). Details, scripts and tests needing updates: docs/data-audit.md.
- [UI-POLISH] Image packs are now standard ZIPs for artifact assets (the host refuses .pack). tools/bundle.ts writes dist/images/<set>.zip: STORED (method 0) entries `<printedCode>.webp` with valid CRC-32s, sorted entries and a fixed 1980-01-01 timestamp, so identical images give byte-identical zips (opens with any zip tool; sha256 recorded). No .pack or loose webp files are written (stale ones removed). dist/images-manifest.json v2 = {format:'zip', v:2, count, totalBytes, dev, packs:[{path:'images/<set>.zip', url, set, bytes, sha256, count, codes}]}; `url` comes from data/asset-urls.json {"<set>": "/_blob/..."} when present (entries not starting with /_blob/ are ignored with a warning), else the relative path. src/ui/art.ts parseZip reads end-of-central-directory -> central directory -> local headers and slices the stored data into blob: URLs; the page fetches only URLs that start with "/_blob/" or match images/<set>.zip (safePackUrl), others are ignored. Without a manifest it tries images/<set>.zip. Text-frame fallback unchanged. Tests: zips checked entry-by-entry against data/images plus Python zipfile.testzip; a browser test serves the zips only at /_blob/ URLs from a rewritten manifest (and an off-origin URL is never requested); tests/fixtures/serve.ts serves .zip.

## 2026-11-25 — ENGINE agent, PHASE 2 (unification)
- Milestone A (looks/history/events): one look/reveal path (`lookDeck` → `ctx.lookTop/revealTop/revealUntil`), `ctx.drawCard`
  (draw a specific card), `ctx.history/movesThisTurn/batchOf/memo`, event batch ids (now part of the state, replay-safe),
  `combat.excess` + conquer `excess/prevController`, `ctx.as(player)`, `ctx.reflexive` (R-7), `ctx.activateTriggers`,
  `ctx.addLegend`, R-1 trigger modes chosen when placed (+ `modesOncePerTurn`), R-3 Awaken readies by the turn player,
  R-6 `pick` specs in triggers, R-8 `whenYouPlay({ self })`, whileSource expiry for modifiers/delayed abilities, multi-domain [C] mana.
- Milestone B (playing): `playProcess` rewritten around one cost pipeline — `canPlay` enumerates payable cost variants
  (either-discounts, optional discounted additional costs, target-dependent discounts, Deflect) instead of cheapest-then-undo;
  optional / either cost reductions are asked (B8-6/B8-10); `additionalCosts` gain `beforeTargets`, `discount`, `keepsDestination`;
  play-rule additional costs (optionally destination-bound: N6 Dragon Roost / B8-11 / B8-19); multiple Repeat costs and granted
  Repeat/keywords via play grants (consumed on finalize); R-5 required target groups that empty after `canPlay` roll back.
  Effect plays: `ctx.play(id, { cost: 'free'|'full'|'noEnergy'|{reduce}|{pay}, destinations, then: 'banish'|'recycle', noAdditional })`
  + `ctx.canPlayByEffect`; a failed effect-play leaves the card where it was. Chain items honour `leaveTo` on resolution/counter.
- Standard-move applied costs: `rule('moveCost', applies, …, { cost })` — legality checks affordability, the mover may decline
  (cancels the move). Gravity Field (B2-2) and Mageseeker Investigator (B1-8) migrated; todo tests enabled.
- Hide costs: `hideCosts()` = [A] + play-rule `hideCost` alternatives, all with `costMod({ scope: 'hide' })` (B8-8, B7-7).
  Swift Scout migrated; Guerilla Warfare's delayed hide discount now works; todo tests enabled.
- R-4: `ctx.split` lets the controller choose which targets stay when there is less damage than targets.
- R-16 (HIGH): triggers are ordered when met, the cleanup runs, then pending items are finalized oldest first (targets, "you may",
  costs see the cleaned-up board; cleanup-time triggers still end up on top; the state is closed while items are pending, so the
  cleanup can't start a showdown/combat). tests/rules/rulings-chain.test.ts R-16 un-todo'd; Arcane Shift test updated.
- Determinism: chain item ids no longer use a module counter (replays reproduced different ids).

## 2026-11-25 — SCRIPT-FIX agent
- Equipment bands (data `attachedText`, 34 cards): implemented as `section: 'effect'` abilities in batch-B2.ts `BAND` (keywords, triggers,
  statics, Guardian Angel replacement, Jagged Cutlass `cantMove`, Skyfall of Areion hold⇄conquer via `alsoTriggerAs`, The Zero Drive
  "[Deathknell] — Banish me" linked to the Zero Drive, Brutalizer, Blighted Battleaxe, Rabadon's, Shurelya's, ...). Tests: tests/cards/B2/bands.test.ts.
- Patched Porobot (Unit + additionalTypes Gear): own "3 or more other gear" check and Ornn's gear count read `additionalTypes`
  (helpers B7 `isGearAny`/`gearControlled`, B2 `friendlyGearCount`); engine part filed as SF-1 (todo test).
- Text strings synced with the corrected data: LeBlanc/Deceiver, Disintegrate, Rousing Display, Illaoi, Viktor, Sett, Lux, Nazuman Ntofo,
  Jagged Cutlass, Windsinger; the 9 multi-domain [C]→[A] cards from the latest DATA rebuild (Spinning Axe, Forgefire Cape, Rabadon's,
  Shurelya's, Danger Zone, Daughter of the Void, Swift Scout, Bullet Time and The Boss now pay/add [A]). Radiance-domain test fixes.
- Rulings timing sweep: base costs paid as the trigger goes on the chain (Ziggs, Rumble, Emperor's Dais, Wildclaw Shaman, Dusk Rose Lab,
  Monastery of Hirana, Shadow Order Disciple, Gust Monk, Profiteer; Deceiver already did); objects chosen on play / on the chain (Pack of
  Wonders, Azir, Cursed Sarcophagus, Forge of the Future, Edge of Night, Fortified Position, Navori Fighting Pit, Durand Memorial,
  Hexplosive Minefield, Chronobreak, Heedless Resurrection, Shuriken Flip, Profiteer). Tests: tests/cards/timing-sweep.test.ts + batch tests.
- tests/puzzles/elder-soraka.scenario.ts → asserted tests/puzzles/elder-soraka.test.ts (scenario deleted).
- Filed SF-1..SF-5 in docs/dsl-requests.md. Fixed a syntax break in batch-B5.ts (Volibear, comment swallowed the closing paren).
- 2026-11-26 [CARD DATA follow-up] Read the card images of every non-Radiance gear (66), legend (49) and battlefield (66), plus 59 short-text units/spells, and compared them with data. Fixed [C] → [A] (the printed rainbow "any power" icon) on all 9 multi-domain cards that used [C] (Daughter of the Void, Swift Scout, Bullet Time, The Boss, Danger Zone, Spinning Axe, Forgefire Cape, Rabadon's Deathcrown, Shurelya's Requiem); data/overrides.json now covers 147 cards. Wraith of Echoes / Symbol of the Solari / Unyielding Spirit "text updates" from riftboundfaq.com are unsourced and only FAQ rulings officially, so their text is unchanged; the required behaviour is listed in docs/data-audit.md. "Surprise Defense" is a rules scenario, not a card. "Violent Impulses" is an unofficial translation (likely Blind Fury). "Jayce, Defender of Tomorrow" is legend ven-149-166. See "Follow-up audit" in docs/data-audit.md.
- Milestone C (rulings / Rift Judge engine fixes):
  - R-10 Weaponmaster: the Equipment is an optional choice made as the trigger goes on the chain; its cost is the shared
    `equipCostFor()` (Equip cost + 'equip' cost modifiers as if Equip chose the unit) minus one [A] only if it has [A] (CR 821.1.c).
  - R-11 `trackMighty` (every cleanup pass): "becomes Mighty" for any Might change (statics, expiring minuses, "here" bonuses);
    units entering with 5+ don't become Mighty (CR 711).
  - R-13 "can't be played" (cantPlay rules, playIf) also blocks plays by effects; Ol' Poro migrated to `rule('cantPlay')`.
  - R-14 later target groups see earlier ones in triggers, at resolution re-validation and when choices are remade; one shared
    `rechooseTargets` for Repeat and copies/control changes. R-15: optional triggers with no legal first target don't ask.
  - Elder Dragon: `damageSrc[unit].by` tallies damage per dealing player this turn; `anyDamageLethal` checks every dealer.
  - CR 383.2.a.1: trigger conditions (`if`) are checked only when the event happens (no re-check on resolution);
    new DSL `ifOnResolve` for conditions printed in the effect (Loose Cannon). Audit of all triggered `if` uses: only Loose
    Cannon and The Grand Plaza needed changes.
  - CR 383.2.c.2: a source leaving its zone in the same event only sees its own leaving (Viktor, Leader; Wraith of Echoes).
  - CR 466.2.d.1: combat role events form one batch ordered attacker first, defender last; same-controller unit + battlefield
    triggers are ordered together; "when you attack/defend here" needs the battlefield's controller (CR 190.6.d).
  - CR 816 Temporary is a builtin triggered ability on the chain at the start of the Beginning Phase (respondable).
  - CR 405.2: a trigger's Deflect cost may be declined (trigger removed). CR 811.1.b hide from the Champion Zone;
    CR 811.1.d hidden "here" target restriction re-checked on resolution (`legalTarget`).
  - "When you play a spell" fires for the spell's controller at resolution (Rebuttal takeovers); token returns count as returns.
  - isGear/isUnit/F.gear read `CardDef.additionalTypes` (Patched Porobot); getView `derived.mightSources`; createGame uses
    data/banlist.json (src/engine/banlist.ts, standard / constructed2v2) when `enforceBanlist` is set without a `banlist`.
  - ~45 Rift Judge todo tests now pass and were un-todo'd; conformance T172/T175/T180/T204 and 12 card todo tests enabled.
- [UI-POLISH] Playtest fixes.
  - Multi-unit moves: click units to toggle them (blue ring + ✓), or "Select all N" on a location (base / your side of a battlefield) with 2+ movable units; a move bar explains the next step; click a glowing destination or drag any selected unit — one `move` action with every selected unit (dragging an unselected unit while others are selected adds it if they share a destination). Help text says to select everything before moving into a showdown.
  - Contextual prompts: the chain is a card stack in the middle of the board (top item enlarged, "Resolves next"), with the response controls attached; the chain left the side panel. Pass buttons say what happens: "Pass — let <top item> resolve" whenever the chain is non-empty, "Pass focus" only in a showdown with an empty chain, else "Pass". The stack explains that a spell waits until both players pass in a row (yours: "Your Stacked Deck is on the chain. It resolves once both players pass in a row."). The showdown focus prompt is anchored at the showdown battlefield's inner edge with a pointer (bottom of the battlefield on narrow screens).
  - One-click abilities: a card or rune with exactly one legal ability performs it on click; a menu only when there are several. Runes: click = exhaust for 1 Energy, right-click / long-press / hover ↺ button = recycle for Power.
  - Sizes: desktop top bar moved into the side column (board uses the full height); board font 15px, buttons ≥44px (end button 58px), bigger mats (15.5vh), battlefield cards, units, badges, counts, chain/prompt text; checked at 1280×800, 1440×900, 1920×1080, 720, 390.
  - Hand: hovering scales the card in place (~2×, origin shifted for edge cards so it stays on screen); no zoom panel for hand cards with a mouse (long-press on touch still zooms).
  - Battlefield control: no text over the art. Control = colour + position: blue band on your side / red band on their side / grey outline uncontrolled / blue-red stripes contested; ◎/⚔ badge for showdown/combat; legend in Help and in the zoom.
  - Runes sit on the base row (to its side), one stacked row per domain with ready/total counts, bigger; rune deck / banishment counts and the rune pool moved to a strip along each mat's edge with name, score track and XP.
  - Might breakdown in the zoom (beside the card): "Might 5 (printed 3)" then each source — uses getView's `derived.mightSources` (source card name + label + duration; the base value is the header), else modifiers / buff counters / Assault / Shield / equipment remainder.
  - Legend and Champion slots keep their size when empty (dashed outline), so nothing shifts when the champion is played.
  - Images: art.ts tries the manifest's /_blob/ asset URL, then the relative images/<set>.zip (tests/dev). tests/fixtures/serve.ts maps /_blob/<id> to the zip via data/asset-urls.json.
  - Tests: tests/ui/interactions.test.ts (multi-unit move through clicks, chain stack + pass label, showdown prompt location + label, one-click rune exhaust + right-click recycle, in-place hand zoom on screen without zoom panel, no battlefield labels + fixed champion slot + runes beside base + minimum sizes, Might breakdown beside the card); ui-driver activates single abilities with one click and recycles with right-click. Screenshots: tests/ui/scenes.ts (move, chain, showdown, hand, might) and tests/ui/mid.ts.

## 2026-11-26 — SCRIPT-FIX agent (Rift Judge findings round)
- Fixed the SCRIPT findings in docs/riftjudge/FINDINGS.md (and script-side ENGINE ones), each RJ test un-todo'd:
  Wraith of Echoes (own / simultaneous deaths, RJ#3911/#2674), Unyielding Spirit vs fights (unit-sourced, RJ#2602), Svellsongur copies
  activated abilities (RJ#1325), Noxian Drummer / Corina Veraza / Eye of the Herald "here" = current location (RJ#7840/#6592),
  Reckoner's Arena activates Equipment bands + Skyfall hold effects (RJ#1341), Mel's extra -1 via giveMight replacement (RJ#11737/40/41;
  B1 todo enabled), Hwei per-type branches incl. additionalTypes (RJ#11749), Spirit's Refuge doesn't stack (RJ#3971), Dragon's Rage,
  Deceiver and Disintegrate "do this" as reflexive items (RJ#3961/#10484/#8002), Startipped Peak optional at finalization (RJ#1451),
  Immortal Phoenix sees kills performed for "each player kills" (RJ#4019), "When you defend here" needs the defender to control the
  battlefield (RJ#7862), Ravenborn Tome bonus only for its controller's spell (RJ#1393), Bellows Breath split-location choice (RJ#9125),
  Shady Spectacles re-attach = new instance (RJ#11747), Scuttle Crab seeFacedown delayed rule (RJ#10488).
- Symbol of the Solari: tie recall limited to that battlefield made explicit + test. Wraith of Echoes card tests.
- tests/conformance/harness.ts: `realCard` resolves legends by "<champion>, <title>"; `S0` adds real token defs (as createGame does).
- RJ test setup fixes (noted in the range logs): RJ#2606, RJ#11737/40, RJ#11749, RJ#7862. Filed SF-6 (Heisho / ignoreDeflect).
- Later the same day: Rek'Sai, Breacher (Accelerate for non-hand plays, RJ#6734/#10570), Battle Mistress optional+cost at finalization
  (RJ#8067), Kraken Hunter's extra buffs reduce the Accelerate [C] (RJ#5340), tokens from cards played from facedown go to that
  battlefield (helpers/B3, RJ#1553), Mageseeker Warden blocks opponents' unit tokens at battlefields (RJ#3977), Dark Child readies any
  player's runes as chain-time targets (RJ#239), Prodigal Explorer counts each chosen enemy (RJ#2744 DECIDED). Reverted to the lead's
  DECIDED rulings: Ravenborn Tome keeps its bonus after a steal (RJ#1393), Immortal Phoenix needs a spell you control (RJ#4019).
  More RJ setup fixes: RJ#5340, RJ#9228, RJ#152.

## 2026-11-26 — FUZZ agent (interaction fuzzer)
- tools/fuzz-lib.ts + tools/fuzz.ts (CLI: `--games N --seed S --workers K --minutes M [--dense R] [--heavy]`, `--report`, `--recheck`,
  `--triage`), tools/fuzz-snapshot.sh (fuzzes a frozen copy of src/ so concurrent edits don't show up as failures). Random legal
  whole-pool decks (engine validateDeck; dense decks weighted by data/card-analysis.json patterns), random / chaos (answers from the
  full decision space incl. manual payment plans and damage assignments) / heuristic-bot policies, invariants after every action,
  ddmin minimisation of action log and decks, repros in tests/fuzz-repros/<hash>.json, report docs/fuzz-report.md.
- ~2760 games (≈410k actions) fuzzed. Script fixes: Starry-Eyed Songstress / askOnItem (Suspend escaping getLegalActions,
  queries mutating state, impossible discount assumed for targeted spells) and Lady of Clockwork (detach before becoming a unit) in
  batch-B8; Blood Rose infinite recursion (batch-B1); Zhonya's Hourglass self-replacement stack overflow (batch-B4); Forgotten
  Signpost target that made its cost unpayable (batch-B2).
- Engine bugs filed in docs/dsl-requests.md "From FUZZ" (F-1 … F-6).
- Tests: tests/fuzz/smoke.test.ts (40 fixed-seed whole-pool games), tests/fuzz/regressions.test.ts (fixed repros must pass; filed
  engine repros run as todo).
- 2026-11-26 [META-SIM] Meta decks + search AI + round-robin harness. data/meta-decks/<placing>-<legend>.json: the top 20 published
  lists of "Demacia League Bologna - [Post-Ban Meta]" (riftdecks.com, 406 players, 2026-11-22; placings 1-18, 20, 23 - 19/21/22 have
  no published list), scraped from the deck pages' printed card codes through a browser (riftdecks blocks the fetch tools; every list
  checksummed against the page), mapped via data/printings.json and validated with validateDeck (tournament, standard ban list):
  all 20 legal, no unmapped cards; table + lists in docs/meta-decks.md (tools/meta-decks.ts rebuilds from data/meta-decks/_raw.txt).
  src/ai/ (new): SearchAI = per-decision search (determinized for hidden info: opponents' hands/decks/facedown cards re-dealt from
  their unseen cards, own deck and rune decks reshuffled, RNG reseeded), candidates per decision kind (balanced plays/moves/
  activations, kill-maximising damage assignments, hint-pruned targets, response windows), each applied and settled to the next
  main-phase decision with the baseline bot, then scored by src/ai/eval.ts (points with urgency, a two half-turn hold/conquer
  projection, unit Might/cost/keywords, gear, cards, runes, champion, lethal-in-projection); node budgets (deterministic per seed).
  tools/sim-lib.ts (game runner: random battlefields, seat 0 first, turn/action caps, invariant checks every 25 actions, rollback
  guard, void + repro on any engine failure, per-thread CPU timing, worker_threads pool), tools/ai-bench.ts (AI vs bot with seat
  swaps + Wilson CI), tools/meta-sim.ts (round robin, N games/pair, both seat orders per seed, --resume, writes
  data/meta-sim/<tag>.json + docs/meta-sim.md: overall winrates with CIs, by legend, matchup matrix, length, first-player advantage,
  void list with repros in data/meta-sim/repros/), tools/meta-sim-snapshot.sh (runs any of them on a frozen copy of the sources).
  Empty legal-action lists are recovered by a validated brute-force answer ("enumeration gaps"), else the game is voided.
  Strength: search AI vs baseline bot 166-74 over 240 games (random meta pairs, every pair with both seat orders) = 69.2%
  (95% CI 63.1-74.7). Pilot (4 decks x 20 games/pair, AI vs AI) in data/meta-sim/pilot.json + docs/meta-sim.md; 20-deck timing
  sample data/meta-sim/timing.json (2.9 s CPU per AI-vs-AI game). Engine findings MS-1..MS-5 in docs/dsl-requests.md.
  Tests: tests/ai/search-ai.test.ts.
- Milestone D (migration + FUZZ):
  - Stand-ins migrated and deleted: 5 `asPlayer`/`asP` (42 call sites -> `ctx.as`), B7 `drawSpecific`, `nocturneHook`,
    `hatchlingBeforeReveal` (Nocturne = `lookedAt` trigger + reflexive play for [A], RJ#3918; Void Hatchling = `revealDeck`
    replacement), B2 `memoSet/memoGet`, B6 `MULTI_BUFF`/`buff`, B6 `spendBuffToIgnoreCost`, B1 `optionalCostDiscount`/`addPlayExtra`,
    B3/B4 excess-damage recorders (+ Piltover Enforcer listener), Hungry Wolf tracker (`history('choseEnemyUnit')`).
    Scripts moved to engine primitives: Gravity Field, Mageseeker Investigator, Swift Scout, Rengar, Dragon Roost, Starry-Eyed
    Songstress, Syndra, Baron Nashor, Ol' Poro, Lee Sin, Reaver's Row, Charm, Siren's Song, Blast Cone, Void Assault, Atakhan,
    Commander Ledros, Loose Cannon, The Grand Plaza, Rhasa. Helper lines 1735 -> 1552.
  - R-2 engine primitive `T.destination` (+ `F.moveDestFor`, `ctx.destination`, `ctx.canMoveTo`, `E.moveToChosen`), asked as
    `chooseDestination`; `chooseGroup` shared by plays, triggers and remade choices.
  - FUZZ F-1 (validate('activate') = enumerated set, controller check in canActivate), F-2 (no module counters), F-3a joint
    target feasibility in legality and per pick, F-3b Deflect-aware affordability, F-3c required optional costs not offered
    (+ `ctx.playAffordableWith` for asPlay choices), F-3d bots skip undone actions (`ex.memo.__rolledBack`), F-4 bot answers
    validated, F-5 ids assigned after the shuffle + view.cards limited to known cards + hashed hidden deck order, F-6 units are
    detached in the cleanup. 5 filed repros flipped to fixed; one new repro triaged wontfix (Scuttle Crab seeFacedown).
  - Combat role designations are per object epoch and role (RJ#149 re-entered units, RJ#6727 stolen attackers).
  - tests/rules/interactions.test.ts (10 cross-batch tests), docs/unification-plan.md, dsl-guide §12.
- 2026-11-26 [SCRIPT-FIX-2] Reflexive "do this" items (CR 387-389; VEN-FAQ Hwei; rules-spec §8.3): every remaining card whose text has "(Then) do this:" / "Do one of the following" now puts that part on the chain as its own `ctx.reflexive` item (choices — targets, "you may", leading costs — made as it goes on the chain; opponents get a response window): Guards!, Arise!, Keeper of Masks, Mirror Image (copies of a unit that left meanwhile use its last known card) (B3); Ivern, Twisted Fate (per-domain branch), Bone Skewer, Kharox, Wild Claw, Forgotten Relic (B7); Death from Below (B5, replaces the delayed spellResolved trigger); Alpha Strike (one item per kill, B1); Rell (B2); Hwei (one item per type branch, Gear branch's runes as targets, B6). R-1 timing sweep: trigger modes chosen as the trigger goes on the chain (`modes`/`modesOncePerTurn`) for Reckless Innovator (both modes offered, [C] paid on resolution), Riven, Broken Blade (all unchosen modes offered; spend-buff paid on resolution), Jayce, Hammer in Hand, The Ball, Aphelios, Exalted (runes / unit as targets), Minah Swiftfoot. R-2 sweep: no resolution-time move destinations remain (all remaining ones were migrated by ENGINE-2). Tests: tests/cards/reflexive.test.ts (14 window tests) + updated B2/B3/B4/B6/B7/meta-audit tests. Filed SF2-1, SF2-2 in docs/dsl-requests.md.

## 2026-11-26 — META-AUDIT agent
- [META-AUDIT] Audited every card of the 20 Bologna meta lists (159 distinct; data/meta-decks) against its text, Azir lists first. All 158 scripts match the card text; every card has a test (Inferna, keyword-only, got one). New tests: tests/cards/meta-audit/azir.test.ts (18 real-card scenarios of the Azir plan: legend + Weaponmaster, Guards!/Arise!, Azir's attack, Equipment bands, Fluft/Hall/Seat/War Camp, every spell), ms5-switcheroo.test.ts, meta-cards.test.ts. Fixes: MS-5 engine (sameLocation feasibility in `targets.ts candidatesFor`, per-location enumeration in `legal.ts inStepActions`); Azir, Sovereign token-move hint `help` (bots moved no tokens). src/ai: Weaponmaster never moves attached Equipment, optional in-step choices keep "none", Equipment/rune-deck eval terms. tools/meta-sim.ts keeps a hand-written "## AI notes" section in docs/meta-sim.md. Filed MA-1..MA-6 (docs/dsl-requests.md "From META-AUDIT", incl. the Weaponmaster-vs-Equip-[C] ruling to re-check). Azir pilot before/after in docs/meta-sim.md AI notes.

## 2026-11-26 — ENGINE-2 agent (milestone 1: performance, R-2 remainder, Rift Judge engine items)
- MS-2 performance (`applyAction` mean on bot-vs-bot meta games, 15 replays / 2366 actions incl. 9 Azir games: 3.4 ms -> 1.4 ms,
  max 24 -> 12 ms): `chars.attachedTo` uses a per-state reverse index (keyed by timestamp/attachCount/nextObj); `allAbilities`
  computes only the ability-granting statics (`grantsOf`) instead of full characteristics; `collectStatics` reads each script's
  static list once (`scriptStatics`); read-only scans are memoised with `withCharsMemo` (trigger matching `scanTriggers`, rule
  checks `ruleApplies`/`ruleSum`, the cleanup's lethal scan, `trackMighty`); `withCharsMemo` nests (reuses an outer scope of the
  same state). MS-1 / MS-3 / MS-5 no longer reproduce (already fixed by F-3a/F-4/META-AUDIT; checked with targeted probes).
- R-2 (CR 355.4) completed: every "move X" spell/ability chooses its destination as it is played/activated/put on the chain —
  Ride the Wind, ogn-270 (buff then move to a battlefield), Skyward Strike, Relentless Pursuit, rad-096, Cataclysm, Demon Shade,
  Temptation, Tricksy Tentacles (single location chosen in its asPlay), Call to Battle, Imposing Challenger, Shadow Dash,
  Dragon's Rage, Shuriken Flip, Command: Attack, Twilight Step, Unforgiven, Maduli. Resolution-time helpers deleted (B1/B5
  `moveDestinations`, B4 `chooseDest`/`moveChosen`, B5 `moveChosen`, B6 `moveAnywhere`). New `ctx.validMoveDest` (CR 355.4 /
  449.2 / 451.2: another location, entry limits) used by `F.moveDestFor`; "can't move" rules negate the move but don't make the
  destination invalid (VEN-FAQ #33 Vilemaw's Lair, RJ#181/#279). `F.dest(pred)` destination filter.
- RJ#1317/#1560: staged showdowns begin in the Ending Phase (Neutral Open, CR 323.11) before Expiration; an open showdown runs
  before the remaining turn tasks (game.ts advance, play.ts currentWindow).
- RJ#9237/#2734/#9301 (CR 356): the play cost is base + all additional costs (Deflect, script/rule additional costs, Accelerate,
  Repeat) with increases then discounts applied to that total (`playProcess` total(), `costVariants`/`affordablePlay` take the
  additional part, target-choice affordability includes Deflect before discounts); "to a minimum of N" never raises a cost and
  applies to the total. Effect plays with a cost mode pay through the engine (B7 `playIt` -> `ctx.play({ cost })`), so
  "reducing its cost by [2]" also covers Repeat.
- RJ#117/#6683/#9227/#2869 (CR 354.4/158.3): a permanent played while a spell/ability resolves waits (on the chain) until that
  resolution has finished (after a spell's play completed), then enters and its play event fires (`beginResolving`/
  `endResolving`); `ctx.playedObj(id)` gives the object it becomes, for "if you do … it" reflexive items (Bone Skewer, Wild Claw,
  Rell). Viktor, Innovator sees himself played (RJ#231 decision).
- RJ#2736/#7983 (CR 468.1.a): the combat cleanup kills lethal units once (`killLethal`), then heals all units, then recalls.
- RJ#1374/#8072/#10615/#5370 (CR 373): when replacements could apply to several simultaneous deaths of one player's units, that
  player chooses which death is handled first (`kill`, decision `chooseOrder`); replacement-order options are labelled with their
  source.
- RJ#1592 (CR 383.3.d.1): pending triggers are placed by player in turn order from the turn player, a player's batches stay
  chronological (T209), and combat-designation batches (466.2.d.1) form their own segment after earlier triggers (RJ#11703).
- RJ#10525 (CR 422.4): facedown cards are revealed in every view once the game is over (fuzz view checker updated).
- Tests: un-todo'd RJ#1317, #1560 (setup: Miss Fortune), #1516, #6669, #2809, #2734, #2736, #7983, #10525, #1592, #1374, #8072,
  #5370b, #117, #6683, #9227, #2869, #10615, #9301; card/RJ tests updated for destinations chosen at play and the one-payment
  effect plays (RJ#2822). Fuzz: 200 games on a snapshot, no new signatures.

## 2026-11-26 — ENGINE-2 agent (milestone 2: Repeat choices, Heisho, Svellsongur, tokens, gaps)
- RJ#92a/#193 (CR 820.2): a Repeat execution's choices (targets, destinations; same mode) are made as the spell is played, right
  after its Repeat cost is chosen, with Deflect added per choice; stored in `choices.repeatTargets:<k>` and re-validated on
  resolution (resolution-time re-choice kept only for items without stored choices). docs/keywords.md Repeat updated. Card/RJ
  tests updated (Square Up, Temptation, RJ#9, #88, #4047, #9197, #9223, #9252, #9341).
- SF-6 / RJ#11769, #11783: `ignoreDeflect` rules get every object chosen by the spell/ability; Heisho waives the whole tax.
- B2-10: Svellsongur also copies the equipped unit's statics (`StaticAbility.refs`: statics named by grantRefs are applied by
  `collectStatics`, one level), rule hooks, replacement effects and cost modifications; `StaticAbility.idempotent` for "gives
  double" texts (Gearhead, RJ#79). RJ#128b (two "while Mighty, Shield" instances stack) now passes.
- RJ#9271 (Rek'Sai, Breacher): unit tokens that are played may pay Accelerate ([1][C]) when they have it, printed or granted by
  play rules.
- N4: T173 (real Charm; destination at play) and T174 pass; N7: Temporal Breach on a unit in another player's base leaves it
  banished (T187). T182 (Dragon Roost vs Perched Grimwyrm) stays todo: no lead decision, and the test setup lacks a conquest.

## 2026-11-26 — ENGINE-3 agent (Rift Judge engine items, Hidden per CR 811.1.d, doc reconciliation)
- Hidden (CR 811.1.d.2-.4, DECISIONS #2696/#11828, principle 12; reverses rules-decisions #29/#34): a permanent's play effect
  played from facedown chooses at the battlefield it was played to, read from its source (`data.hiddenSrc`/`hiddenAt`, targets.ts
  `hiddenLoc`) — source gone → no legal choice / mistarget; `TargetSpec.anyLocation` (T opts) for groups whose text makes "here"
  impossible (Resonating Strike's unit, Smoke and Mirrors' second unit, Tideturner). RJ#2696, #11865, #10647, #11828 un-todo'd;
  Elnuk Herd card test now targets a unit at its battlefield.
- RJ#8175 (CR 340 step 1): permanents played by a resolution (CR 354.4) wait in an enter queue until the triggers met before them are
  placed (play.ts `endResolving`/`enterWaitingPlays`, chain.ts `finalizeTriggers`; the state stays Closed meanwhile).
- RJ#6775b / principle 11: a leading "you may choose/move X" (up-to first group) declined by choosing nothing removes the trigger
  (chain.ts `leadingMay`, `TriggeredAbility.mayChoose`; once-per-turn use refunded). RJ#2678 test now uses Reaver's Row.
- RJ#6584 / principle 7: each Repeat execution starts a new event batch (`events.ts newBatch`); Radiant Dawn uses `oncePerBatch`.
- RJ#39 / principle 8 (CR 478.4): Fiora, Victorious's own "while Mighty" keywords never keep her Mighty (helpers/B4
  `mightyFromOwnStatic` no longer double-counts other statics).
- RJ#326b: each instance of a triggered ability keeps its own "chosen this turn" list (`QueuedTrigger.inst`; extra triggers from
  Svellsongur are separate instances).
- RJ#358 (CR 317.2.f): the Expiration step runs `trackMighty` before its FEPR loop-back, so "becomes Mighty" triggers repeat the step.
- RJ#8247 (house): choices made while an item resolves can't select that item (Mystic Reversal remaking Wind Wall's target).
- RJ#11842 (CR 178.3): the `gear` target kind includes printed Gear Units (Patched Porobot).
- SF-2: `abilitySource` carried on queued triggers / chain items and set in finalization, resolution, statics, replacements and rule
  hooks. SF-3: `ctx.banish(ids, { linkTo })` (The Zero Drive). SF-5: trigger base costs are paid with the item's data (Rumble).
  SF2-1: `TriggeredAbility.offerIf` (Guards!, Death from Below). SF2-2: reflexive items join the latest event batch, so their
  controller orders them with that batch's triggers (azir audit tests answer the order).
- Costs (CR 203.2): `pay.killFriendly` counts as paid when the kill is replaced (RJ#10651 Sacrifice + The Boss, #374, #1747);
  `{ includeSelf }` option (RJ#6900 Malzahar can kill himself; mana card tests updated). Rumble's token recycle counts (RJ#3009).
- Scripts: Mystic Vortex sees Ambush's Reaction via new `ctx.playTiming` (RJ#11862); Blitzcrank pulls to his current location
  (RJ#8283); Veiled Temple's gear is a finalization-time target (RJ#9387); Rockfall Path blocks played unit tokens via new rule
  `cantPlayToken` (RJ#10713); Volibear, Imposing needs to be at a battlefield (RJ#8279b); Prize of Progress counts a gear killed as
  its own cost (RJ#11964; Add-ability `activated` events carry cardId/cardType); Divine Judgment chooses among every player's
  units/gear/runes (RJ#4173 house); Irelia, Graceful sees Repeat choices — choice-dependent cost mods are re-evaluated after the
  Repeat executions' choices (RJ#5435b); Hall of Legends / Sunken Temple pay at finalization (MA-6); Forgotten Signpost's exhaust
  cost excludes itself (FUZZ e917bb53e0, fixed). Effect channels are logged.
- Bot (MA-4a): Weaponmaster attaches an unattached Equipment, else none.
- Tests un-todo'd: RJ#53 (engine already ordered; answers fixed), #39, #326b, #358, #2696, #3009, #4173, #5435b, #5540b (test
  setup), #6584, #6775b, #6900, #8175, #8247, #8279b, #8283, #9387, #10647, #10651, #10713, #11828, #11842, #11862, #11865, #11964,
  #1747, #1760 (destination auto-chosen at play). Already passing: #239, #8067.
- Docs: rules-decisions.md "Source of truth" note + #29/#34 rewritten + #51-#54; rulings.md Mighty reason (principle 9) and
  B8 Radiant Dawn/Prodigal Explorer row (principles 6-7); keywords.md Hidden + Repeat; dsl-guide.md new options; dsl-requests.md
  SF-2/SF-3/SF-5/SF2-1/SF2-2/MA-* statuses; FINDINGS lines marked FIXED.
- Suite green (3928 pass, 7 todo: 2v2 RJ#6609, RJ#5474, new RJ#11989, conformance todoReal). Fuzz: 2 × 250 games on snapshots,
  one new script repro (fixed), no engine signatures.

## 2026-11-26 — ENGINE-4 agent (standing fixer: Rift Judge findings)
- Batch 1:
  - RJ#5474 (CR 715.3): Bonus Damage raises the split pool. `ReplacementAbility.bonus` (set by dsl `bonusDamage`, Void Gate,
    Ravenborn Tome) + replace.ts `bonusDamageFor`; `ctx.split` adds the bonus common to all recipients to the pool (a
    recipient-only remainder — Void Gate for some recipients — goes to that recipient's part), new `ctx.dealSplit` /
    `dealEach(..., { noBonus })` deal the parts without re-applying bonus replacements; split target max = amount + bonus
    (play.ts). Volibear, Furious / Scorched Earth / Alpha Strike use it (rules-decisions #55).
  - RJ#8373 (CR 418.6.b.3): `ctx.fight` marks its damage events `unitDealt`; Void Gate, Annie, Rabadon's Deathcrown skip them
    (Annie also skips combat damage); helpers/B5 `unitSourcedDamage` reads the event too.
  - RJ#11989: Astral Heron counts its own play. RJ#11999: helpers/B7 `canAffordPlay(…, 'full')` uses the real effect-play cost
    (`ctx.canPlayByEffect`); Shadowblade Lurker no longer counts itself (as Rhasa, RJ#11711).
  - RJ#2839/#8377 (DECISIONS revised, principle 17): Stealthy Pursuer follows the friend's location on resolution; nothing if gone.
  - RJ#10771/#12050 (principle 4): Fizz / Kai'Sa (ogn-112) choose their trash spell as the trigger is chained. Tests that
    answered the old resolution-time prompt updated (RJ#10401, #92c, #5447, B7 Kai'Sa card test).
  - Type-only test fixes (tsc): r10401 (m0!), r7801 (readyRunes is a number — now a real assertion, passes), r6501, r9101.
  - Suite green (4171 pass, 10 todo).
- Batch 2:
  - RJ#6949 (rules-spec 467.2.c.10, dsl-requests R-12): `ReplacementAbility.noDamage` + replace.ts `takesNoDamage`; a unit that
    takes no damage is exempt from the lethal-first/Tank assignment ordering. Kayn uses the engine move counter;
    `GameObject.movesThisTurn` now resets at turn start and on a zone change (it never reset before).
  - RJ#9448 (CR 355.16, 809): trigger finalization (chain.ts) doesn't offer an enemy Deflect target whose cost (with the base
    cost) can't be paid; Amateur Recital's unit is a trigger target.
  - RJ#10797: Reckoner's Arena activates keyword conquer effects too (Hunt; builtin.ts `keywordConquerTriggers`).
  - RJ#9537: Skyfall of Areion's activated triggers get `extraTriggers` (Red Brambleback) and carry `fromType`.
  - RJ#12065: Bottled Constellation (B2 friendlyPermanents) counts a Gear Unit once.
  - New tests/rules/bonus-split.test.ts (Annie + Volibear 6 recipients, Scorched Earth pool, Alpha Strike at Void Gate + elsewhere,
    Challenge at Void Gate). Suite green (4249 pass, 6 todo: 2v2 RJ#6609 + 5 conformance todoReal).
- Batch 3:
  - Split recipients for triggers (chain.ts finalization): capped at the split amount + Bonus Damage (CR 355.14.c, 715.3) as for
    spells — Volibear's group is `split: 5` with `max: 99`. New test (no bonus → at most 5).
  - Fuzz (seed 696140, 200 games): 0 engine signatures; one soft `bot-loop` (4cd09eb45b, seed 696329) was a fuzzer false positive —
    a chaos-policy random manual payment rolled back Factory Recall after its target answer, which was then black-listed.
    tools/fuzz-lib.ts no longer records noRepeat entries for units rolled back by a random manual payment.
  - Not done: RJ#6609 (2v2 `GameState.teams`) needs a types.ts contract change (lead); teams already work by seat parity.
- Batch 4: RJ#4262 Ava, Achiever — leading "you may pay [C]" at finalization (principle 11, `offerIf` a playable Hidden card);
  "here" read on resolution, so with Ava gone a Hidden unit can't be played (principle 17). B7 Ava card test answers the
  finalization prompt. Suite green (4314 pass, 6 todo).
- Batch 5:
  - RJ#519 WONTFIX: the official UNL-FAQ (Yone, Blademaster and Reckoner's Arena) says activating checks the condition — Yone
    doesn't trigger; engine already right (= conformance T193). r0001 test rewritten to the official ruling.
  - RJ#3123 (OGN-FAQ tie = neither OR both sides have units left): new rule `tieRecallAll(attacker, bf)` in the combat cleanup
    (showdown.ts); Symbol of the Solari recalls all units in a both-survive tie.
  - RJ#523 (CR 737-738): additional turns don't change the turn order — the queue resumes after the last regular turn
    (turn.ts nextTurn). r6501 RJ#6580 only passed under the old rule (P1 couldn't pay its Time Warp): setup fixed.
  - Type-only fixes: r0001 RJ#500 (m0!), RJ#504 (`{ ready: false }` for the nonexistent `exhausted` put option).
- Batch 6: RJ#552 (CR 337.2 + 339.1, official — no lead decision needed): an Add ability activated while the chain is non-empty
  restarts the pass sequence (play.ts); its user keeps priority (430.2.a). rules-decisions #55-#58 added.
- Fuzz 2 (seed from run log, 200 games): new repro 2022100893 (invariant: Shadow Clone token in zone base but not in the base
  array while Rek'Sai, Breacher's Accelerate decision was suspended) — fixed in actions.ts createTokenRaw (the token stays set
  aside until the decision is answered); triaged engine/fixed, report regenerated. Other signature: soft long-game only.
- Batch 7:
  - RJ#10879 (principle 11): Star Spring's optional move + unit chosen as the trigger is chained (up-to-one target, mayChoose);
    B8 card test answers at the new point.
  - RJ#572 / RJ#6609 (CR 491.8.b, 491.8.b.1; DECISIONS #572): 2v2 `GameState.teams` (seat parity, extra-key slot — types.ts
    untouched); scoring once per team per turn; the turn player's teammate's Scoring-Step battlefields are disqualified for that
    team that turn. New tests/rules/team-2v2.test.ts. Still missing for 2v2: shared points (491.8.d), "friendly" incl. teammates
    (491.8.e), hide/standard-move restrictions (491.8.c.1-2).
- Batch 8: RJ#7080 Hallowed Tomb returns any copy with the Chosen Champion's name (CR 103.3.a.3; helpers/B8
  `chosenChampionsInTrash`), its "you may" decided at finalization; RJ#12166 Swain, Visionary counts a Gear Unit as unit and gear.
  Type-only: r7801 RJ#8535-area `dests` cast. Suite green (4559 pass, 6 todo: 5 conformance todoReal + new RJ#12173).
- Batch 9: RJ#12173 (VEN-FAQ competing locations): an effect play with a fixed location (Temporal Breach "the same location")
  also offers play-rule destination costs (Dragon Roost [A][A]) as a destination choice (play.ts playProcess).
- Batch 10: RJ#8556 — no engine bug (trackMighty runs in every cleanup); harness `put()` didn't record placed units, so the next
  cleanup treated them as entering. tests/conformance/harness.ts put() now seeds their Mighty status; test un-todo'd.
- Batch 11: RJ#9655 — helpers/B5 `chosenBy` includes Repeat executions' choices (Repulse). RJ#10941 (CR 811.1.d.5) — `Ctx.play`
  plays a unit at the battlefield of the hidden spell / hidden permanent's play effect that plays it (new
  `ctx.hiddenPlayBattlefield()`); Here to Help offers only that battlefield. Type-only: r9101 zone 'gone' cast.
- Fuzz 3: repro 76397dd349 (view-leak: opponent sees a facedown Temporal Breach) was a fuzzer false positive — Scuttle Crab's
  Deathknell legitimately lets its controller look at facedown cards this turn (seeFacedown rule); tools/fuzz-lib.ts hiddenFor
  now honours it (triaged fuzzer/fixed). Re-run: 200 games, 0 engine signatures (soft long-game only).
- Batch 12: RJ#1999 Last Breath's damage is unit-dealt (`dealEach(..., { unitDealt })`, CR 418.6.b.3); RJ#5744 a hidden
  permanent's destinations honour only one-off rules for that object or rules flagged `PlayRuleAbility.hiddenToo` (Last Caress
  "even from face down") — not Miss Fortune, Buccaneer's general permission (CR 811); RJ#640 Dragon's Rage's reflexive target is
  checked at the destination fixed at play (CR 355.4). Type-only: r1301 `showdown.isCombat`, r5201 `m0!`.
  Then (once DECIDED): RJ#3312 Fox-Fire — caster picks a subgroup (total Might ≤ 4, one battlefield) when the targets no longer
  fit; RJ#650 Renata's battlefield restriction applies only to Renata (Heimerdinger's copy usable from base). Suite green.
  Left open for the adjudicator (proposed, no DECISIONS row yet): RJ#5791 (Bullet Time for 0 + Bonus Damage vs CR 715.4), RJ#3319b.

## 2026-11-26 — ENGINE-5 agent (standing fixer, after ENGINE-4)
- Batch 1:
  - RJ#5791 (official, no engine change): CR 715.4 "If no damage was Dealt, then Bonus Damage will not apply" (riftlens
    /rules/bonus-damage/, Teemo + Rabadon's Deathcrown example). Bullet Time paying 0 [A] at Void Gate deals 0 — the engine
    (bonus only for amount > 0, context.ts `deal`) is right; RJ#5791 → MISMATCH-RJ. r5201 test rewritten, un-todo'd
    (rules-decisions #59).
  - RJ#3319b: batch-B7 `recycleLeft` recycles the rest in one `ctx.recycle` (one event — Karma, Channeler triggers once; all six
    call sites are single "recycle the rest" instructions). actions.ts `recycle` randomizes per owner's deck (CR 416.4), so a
    multi-owner recycle (rad-111) no longer splices the wrong deck. Test un-todo'd (rules-decisions #60).
  - RJ#3319 already decided (DECISIONS #3319, house: Karma's trigger finalizes first) and passing — nothing to flag.
  - r1301 tsc errors: none present (tsc clean; `put(..., { buff: true })` is a valid PutOpts option).
  - 2v2 (CR 491.8, rules-decisions #61): shared team points (gainPoints / losePoints / burn out, `util.teamOf`); win check compares
    only opponents; a concession ends the team's game (491.6.a); final point by conquer counts battlefields scored by the team and
    excepts those an ally occupied in that turn's Scoring Step (491.8.g.1, turn.ts holdStep `allyOcc2v2:*`); testkit `setPoints`
    sets the team. Hide / Standard Move (491.8.c.1-2) and "friendly" (491.8.e) were already right — now tested.
    tests/rules/team-2v2.test.ts +6 tests.
  - Suite green (4949 pass, 5 todo: conformance todoReal).
- Batch 2 (conformance todos, CR 203.2 costs):
  - Atakhan (B4), Heedless Resurrection (B5) and dsl `pay.killSelf`: a kill paid as a cost counts as paid when the death is
    replaced (CR 203.2, DECISIONS principle 22) — Atakhan killing Mordekaiser, Twice Slain (who saves himself) no longer
    rolls back "could not pay Kill Mordekaiser".
  - tests/conformance/K-faq.test.ts: T207 (payment before the kill; discount kept; Mordekaiser saved), T194 (Atakhan played from
    banishment with Rek'Sai, Breacher's granted Accelerate, Rek'Sai killed for the cost → enters ready; not paid → exhausted),
    T205 (real Hunker Down in response to Angler Wyrm — the old setup used a modifier the engine never reads), T192 (Flash moves
    one of two Alpha Strike recipients → Repulse unusable; killed instead → usable), T182 (VEN-FAQ #25 is Temporal Breach +
    Elder Dragon + Dragon Roost, not Perched Grimwyrm = T181) — all un-todo'd. conformance-needs N6 marked DONE.
  - Suite green (5272 pass, 0 todo).
- Batch 3:
  - Fox-Fire (CR 355.11.b / 355.11.b.1, DECISIONS "9125 / 3312 re-check"): when its targets no longer fit, the caster must keep
    choosing while another original target still fits (a maximal legal subset — the CR example's {2,2} or {1,1,2}, never
    {1,2}); only targets still at a battlefield qualify, also for the "all still fit" path. New tests/rules/group-targets.test.ts.
  - RJ#9731: helpers/B7 `canAffordPlay` asks the engine (`ctx.canPlayByEffect`) for every effect-cost mode, so the card's own
    cost modifications count (Void Rush finds Noxus Hopeful: [2] reduction + Legion → free).
  - RJ#11052 (CR 337.2, 339.1, 346.1, 347.2.a): a unit/gear played (not by an effect) into an empty chain during an open
    showdown restarts the passes in succession and passes focus, as after any played card's chain (play.ts).
  - RJ#11054: events.ts `abilityKey` keys a copy's own abilities by the copied card (`effectiveDef`), so a Reflection copying
    Glasc Mixologist still gets its Deathknell when it dies (Temporary); helpers/B2 `ownAbilityKeyPrefix` likewise.
  - Type-only: tests/conformance/harness.ts `mightOf` typed `number` (null only for objects without Might) — clears the
    recurring "possibly null" tsc errors in new r6501/r7801/r11701 tests.
  - Suite green (5483 pass, 0 todo); tsc clean.
- Batch 4: RJ#7205 (DECISIONS #7205, ADJUDICATOR-4; CR 383.3, 383.3.d.1, 383.4.a.2): pending triggers met by separate events are
  placed chronologically, batch by batch — turn order (TP first) only among simultaneous triggers (chain.ts orderTriggers; each
  batch is its own segment). Promising Future: the opponent's Snapvine (played first) is below my Riptide Rex. rules-decisions #47
  amended, #62 added. Suite green (0 todo).

## 2026-11-26 — AI-CORE agent (deck-plan interface, turn-level search)

- Deck-plan interface published: `src/ai/plans/types.ts` + `docs/ai-plans.md`; registry `src/ai/plans/registry.ts`,
  `src/ai/plans/index.ts` registers the nine pilot files (stubs created: azir, vex, evelynn, reksai, kaisa, irelia,
  kennen, ezreal, sett). `src/ai/core/ctx.ts` builds the lazy `PlanCtx`/`CardInfo` views. Requests: `docs/ai-requests.md`.
- Old AI frozen as `src/ai/legacy/` (baseline for benches).

## 2026-11-26 — ART-ATLAS agent (card images as reviewable sprite atlases)
- Card images no longer ship as zip archives uploaded as artifact assets (archives can't be reviewed for public sharing).
  tools/bundle.ts packs data/images/*.webp into plain WebP sprite atlases dist/atlas/<n>.webp, published as the artifact's
  own files: portrait cards 320x447 in 6x6 grids (1920x2682 px), battlefields 447x320 in their own 6x6 atlases; quality 80,
  max 3 MB each (quality steps down if over). Codes packed set by set, base printings before alt arts. 1407 images ->
  40 atlases, ~32.7 MB. dist/images-manifest.json v3 = {format:'atlas', v:3, count, totalBytes, dev, key, atlases:[{path,
  w, h, cell:[cw,ch], bytes, count, codes:{printedCode:[col,row]}}]}. `key` hashes the sources + layout; an unchanged key
  reuses the atlas files (first build ~50 s with sharp, then ~2 s). dist/images/ (zips) is removed on bundle.
- src/ui/art.ts: zip parsing, /_blob/ asset urls and the images/<set>.zip fallback are gone (data/asset-urls.json is no
  longer read). Atlases are fetched by relative path only (safeAtlasPath: ^atlas/\d{1,4}\.webp$), cells validated against
  the atlas size. A card's cell is drawn to a canvas (OffscreenCanvas or <canvas>) and encoded to a blob: URL cached per
  code, so components keep plain <img> elements; decoded atlas pixels are released after ~4 s idle (compressed files kept).
  warmArt (was warmPacks): the board fetches the atlases of this game's cards first and cuts their cells, then fetches
  the other atlas files when idle. Fallbacks unchanged: printed code -> canonical -> other base printing -> text frame.
  Without a manifest there are no images. renderCard marks already-decoded codes img-ok up front (no fade on re-render).
- Tests (tests/ui/art.test.ts): every atlas is a webp of the declared size <= 3 MB, every data/images code is in exactly
  one in-bounds cell, and each cell matches its own source image (16x22 thumbnails) better than any other source; dist
  holds only index.html, app.js, cards.json, images-manifest.json and atlas/*.webp, with no /_blob/ or .zip in app.js;
  on the board images are 320x447 / 447x320 cut-outs matching their sources; only atlas/<n>.webp is requested (hostile
  manifest entries ignored) and the first atlas fetched holds a card of the game; 404 atlases or no manifest -> text
  frames. tests/fixtures/serve.ts serves dist/ statically (no /_blob/ mapping).
- Fuzz 1 (07:55, seed 515151, 200 games): 0 new repros (soft long-game only). Fuzz 2 (08:58, seed 626262, 200 games): new
  0a6ca849a3 "token in setAside" was a false positive — the Shadow Clone token is set aside by design while its own Accelerate
  decision (Rek'Sai, Breacher) is pending (ENGINE-4, 2022100893). tests/fixtures/invariants.ts allows a set-aside token that is
  the pending decision's source; triaged fuzzer/fixed, report regenerated. No engine signatures.

## 2026-11-26 — UI-LAYOUT agent (full-bleed board, reference geometry)
- [UI-LAYOUT] Board layout rebuilt to the user's reference screenshot (geometry only; Riftforge colours, card back and
  styling — no RiftAtlas artwork, card back, logos or names). src/ui/board.ts + src/ui/styles.css:
  - Full-bleed board, no side panel; opponent across the top half, you across the bottom, subtle split at mid-height.
    Every piece is placed in viewport percentages with vh/vw-clamped card sizes (`--zh/--zw` zone cards, `--bfc-h`
    battlefield card, `--hand-cw` hand, `--pw` piles, `--sc` score circles, `--cb` centre button), so 1280x800 ... 1920x1080
    look alike. `.mat`, `.m-bar`, `.m-row` are `display: contents` on desktop (DOM order unchanged for tests / a11y).
  - Centre: two battlefield boxes (x 8.8-91%, y 33-66%) spanning the midline, battlefield card small and centred on the
    midline, their units in the upper half, yours in the lower; Might totals + unit counts small in the box corners.
    Round button dead centre: End turn in the open main phase, Pass when nothing else carries the pass, else a waiting /
    "Respond" indicator (`.center-btn.end-btn`, data-testid end-turn / pass-end).
  - Opponent top row: legend + champion far left, base (x 14-56%), runes (56-91%, ready/total); main deck top-left with count,
    trash top-left corner; rune deck + floating pool ("Floating · Energy N · Power N") + banishment eye top-right; score track
    (zig-zag of numbered circles 0..victory score, current ringed) top-right; name plate top-right corner; card backs fanned
    along the top centre. Yours mirrored: runes left (x 9-43%, card-size images, overlap as the row fills), base right,
    legend + champion far right; rune deck + pool + eye bottom-left, main deck + trash bottom-right, score track and plate
    bottom-left; hand fanned along the bottom centre (cards ~8.6vh wide, hover zooms in place as before).
  - HUD (menu, turn, phase chips, showdown pill, hotseat seat switch, theme, Log, status / waiting line) along the top edge
    between the opponent's deck and hand; the game log is a drawer from the right edge (Log button).
  - Chain = "now resolving" display on the right edge (vertically centred between the battlefields and the score track):
    the top item's card at ~1.6x hand size with the "Pass — let X resolve" button ON the card, the respond hint and any
    options beneath, earlier items as thumbnails below. An on-board source of the top item gets a dashed gold outline.
  - Showdown focus prompt ("Pass focus") sits inside the showdown's battlefield box beside its card (bottom of the box on
    portrait tablets / phones).
  - Prompts are placed next to what they are about (Board.placePrompt / promptAnchor): payment above your runes, damage
    assignment beside the combat battlefield, source-card prompts next to the source (or left of the chain display), and
    always off the highlighted targets; with no anchor they stay over the battlefields. No controls in the corners.
  - < 720px: stacked, scrollable column (HUD bar, opponent counters + zones, battlefields, chain display, your zones +
    counters, dock bar with prompt/status + End-turn button, scrollable hand strip).
- Tests: tests/ui/interactions.test.ts — chain pass button is on the top chain card, the card is larger than hand cards, the
  display is right of the battlefields and vertically centred, no pass/end button in a side panel; showdown prompt inside its
  battlefield; layout test checks the reference geometry (zones, battlefields, centre button, decks, score tracks, 0..8
  circles) and that the centre button is End turn in the open main phase. tests/fixtures/ui-driver.ts clicks `.end-btn`
  wherever it is. Screenshots: tests/ui/shots/mid-*.png and scene-{chain,showdown}-*.png at 1280/1440/1920/390.
- Batch 5:
  - RJ#11158 (CR 391.3.a, 373): play.ts `counterItem` — a spell's leave-the-chain replacement (Fizz's "then recycle it", Flow /
    "then banish it", the helpers/B7 `afterChain` delayed replacement) wins over Abandon's "return it to hand instead of the
    trash", so a Fizz-played spell countered by Abandon is recycled. (Other "instead of the trash" replacements, e.g. ven-022,
    still leave the choice to Abandon.)
  - RJ#2103 WONTFIX: official VEN-FAQ (Ride the Wind at Vilemaw's Lair "attempt to move them to base" → "They will be readied"):
    base may be chosen, the move is negated (DECISIONS #5811, rules-decisions #48, T185). r1301 RJ#2103b rewritten to that.
  - Type-only: r0001 (a redundant `kind !== 'assignDamage'` after the narrowing `continue`).
  - Suite green (5317 pass, 0 todo); tsc clean for src/tools/engine-owned tests (tests/ai has another agent's in-progress error).
- Core rewrite (src/ai/search.ts, src/ai/eval.ts, src/ai/core/{planner,policy,hash,ctx}.ts):
  - Turn-level planning: beam search over sequences of own main-phase moves (single actions settled to the next quiet
    point, plan combo lines as macro-moves, group moves the engine does not enumerate, one hide per card), transpositions
    merged by a visible-state signature; the best line (with in-step answers) is cached and replayed while the real game
    matches it, re-planned on any deviation (per-turn engine-step budget). A line that stops at the search horizon is not
    ended with endTurn (re-planned instead). Optional costs right after a move (Accelerate, "pay [C] to ...") and single
    removal/buff targets branch (both answers / two best targets searched). Draw/reveal lines are re-scored in a second
    determinization. Light opponent-reply re-ranking available (`planner.replyTop`, off by default).
  - Evaluation: final-point rule in the threat projection, distinct units per projected conquer, "this turn" buffs
    excluded (lasting Might/Assault), rune value by runes available next turn (+ small now-term), own hand cards valued by
    cost/castability, facedown cards (card + reaction premium, discounted if the battlefield falls; count as defence),
    reactions held up at end of turn, extra turns, plan hooks (weights, card values, bonus, rune value, reserve).
  - Payments: explicit plans that use free exhaust-only Add sources before recycling runes (plays, responses, hides).
  - Tools: tools/ai-bench.ts (--vs legacy|bot|ai, --only/--opp decks, --noplans, planner/budget flags, per-deck table),
    tools/ai-tune.ts (SPSA self-play weight tuning, one iteration per call), tools/sim-lib.ts policy kind `legacy`.
  - Tests: tests/ai/core/core.test.ts (payments, two-step lethal, final point rule, replay, signatures, Defy response,
    horizon, projection); tests/ai/core/puzzle.ts (puzzle builder for pilot tests).
  - Pilot requests processed: see docs/ai-requests.md (all DONE so far).
- Batch 6:
  - RJ#3472 (one Ezreal; two-Ezreal stacking still AMBIGUOUS — flagged, test kept todo): Temporal Portal's granted Repeat is an
    optional additional cost, priced with Repeat-cost modifications via new `ctx.grantedRepeatCost` (context.ts; Ezreal's
    repeat-scope mod reads `item.choices.grantedRepeat`).
  - RJ#3495: an additional trigger instance (Svellsongur's copy, `extraTriggers`, inst ≥ 5000) has its own once-per-turn use
    (events.ts `useKeyOf`, used by the scan and chain.ts placement) — Draven, Audacious + Svellsongur scores 1 + 1 + conquer.
  - RJ#2194 (CR 491.8.h-i, DECISIONS #2194): createGame rejects 2v2 teammates sharing a Champion Legend or a Battlefield. Fixture
    `cf-legend-2`; the 2v2 setups in r0001/r1301/r6501/team-2v2 give teammates distinct legends and disjoint battlefields
    (P0 a,b,c / P1 b,c,d / P2 d,e,f / P3 e,f,a). New team-2v2 validation test.
  - Suite green (5369 pass, 1 todo = RJ#3472 two-Ezreal AMBIGUOUS).
- Later fixes: beam keeps half its slots for distinct openings (a single strong combo no longer crowds out the plain
  move with the same first action); a budget reserve for re-scoring draw/reveal lines; rollback-loop guard (actions in
  `__rolledBack` are filtered, no explicit payment again for that object, lines never replay into an undone action;
  repro seed 1100008 and PILOT-B's Kennen/Irelia repro now finish); explicit payments skipped for Repeat/Flow/Empower/
  "additional cost" cards and for spells while a [Deflect] unit is on board; battlefield knowledge in the evaluation
  (Frozen Fortress kills 1-Might units at the Beginning Phase, Forbidding Waste's lone defender -2).
- tools/ai-metrics.ts (per-game mechanic usage for one deck; sim-lib `GameRun.metrics` / `GameOutcome.metrics`).
- Core budgets: turn plan 130 engine steps, re-plan 60, 340 per turn.
- Fuzz 3 (10:00, seed 737373, 159 games in 8 min): soft legal-rollback d2d4803d9e recurred (seed 737526, Mesmerize with all runes
  exhausted, payable only via Starry-Eyed Songstress's optional "exhaust me and three units: [2] less", offered after targets).
  play.ts chooseTargetsFor's CR 355.16 affordability filter priced targets without that later discount and dropped every
  target. Now, when the play isn't affordable even before the choice, only choices that raise the cost are dropped. Seed replays
  clean; no engine signatures otherwise.
- Batch 7:
  - RJ#9887: Alpha Strike's "for each unit this kills" XP is a one-shot delayed "when it dies" per lethally damaged recipient, so
    a replaced death (Guardian Angel) gives no XP.
  - RJ#9356 / #9853 (DECISIONS #9356, UNL-FAQ "Brush a Brush"): Green Father loses its trigger-time "not a Brush" condition;
    context.ts `replaceBattlefield` — a replaced battlefield token ceases to exist and the new token inherits what it replaced, so
    the swap back can still return the original. tests/cards/B8 Brush test declines the (now offered) Green Father.
  - RJ#8921b: helpers/B7 PREVENT_NEXT (Counter Strike) matches only damage still > 0 — each prevention takes one damage event.
  - RJ#7374: Kato the Arm's move trigger gives nothing once Kato left the board (principle 17).
  - RJ#9917 (official UNL-FAQ, CR 375): actions.ts `createTokens` returns every token a replacement-modified play made (Zilean's
    additional copy); `ctx.createToken` uses it; Deceiver's reflexive copy + Temporary applies to each token.
  - Suite green (5519 pass, 1 todo = RJ#3472 two-Ezreal, AMBIGUOUS — needs a DECISIONS row).
  - RJ#7364 WONTFIX (DECISIONS #7364 adopts RJ; engine already right, test passes).

### AI-CORE results (2026-11-26, tools/ai-bench.ts, random meta pairs, both seats, snapshot 09:55 incl. pilot plans)
- New AI vs legacy (src/ai/legacy): **139-61 = 69.5%** (95% Wilson CI 62.8-75.5), 200 games (5 x 40, seeds 101-105).
  Per deck (new AI's deck): Azir lists 20/44 (45%) are the weak spot; Vex 22/24, Evelynn 20/26, Kennen 9/10.
- New AI vs engine bot: **163-37 = 81.5%** (CI 75.5-86.3), 200 games (seeds 201-205). Legacy vs bot on the first 80 of
  those deals: 51-29 (63.8%); the new AI went 64-16 (80%) on the same deals.
- Core-only A/B (no plans, vs legacy, seed 11, 40 games): first planner version 49% (equal to legacy) -> after the horizon
  fix (a line cut by the search horizon is re-planned instead of ending the turn) and opponent responses in the lookahead
  67.5-69%.
- CPU: 2.3-2.9 s per new-vs-legacy game, 2.6 s per new-vs-new game (thread CPU), ~1.4 s vs bot.
- SPSA self-play tuning (tools/ai-tune.ts, 5 iterations x 40 games): weights moved < 10%; tuned vs default on held-out
  seeds 401-402: 39-41 (48.8%) — no gain, defaults kept. Hold-race term `race`: 57.5% (46-34) vs off, not significant,
  breaks two Vex puzzles -> opt-in (default 0).
- tests/ai: 89/89 pass (core 9 + legacy smoke 2 + pilots 78).

## 2026-11-26 — ENGINE-6 agent (standing fixer, after ENGINE-5)
- Batch 1:
  - RJ#3472 two Ezreals (DECISIONS #3472 decided: each Ezreal reduces every optional additional cost, the Portal-granted Repeat
    included → [2]+[0]+[0]): engine already stacked them; r2601 test un-todo'd and renamed (MISMATCH-RJ).
  - RJ#12403 (principle 11): Valley of Idols' "they may pay [1] to buff it" is decided and paid as the trigger is chained.
    New `TriggeredAbility.payer` (+ TrigOpts): the player who makes a trigger's finalize-time choices (leading `optional`, modes,
    targets, `cost`, Deflect) when the text gives them to another player ("they", "that player"); the trigger stays the
    controller's (chain.ts placeTrigger, events.ts immediate path).
  - RJ#12419 (CR 124.1): builtin Temporary / Deploy "kill this" record the source's epoch when they trigger and do nothing once it
    became a new object (Temporal Breach banish + replay in response).
  - RJ#9917 basis-upgrade lines: no change needed (ENGINE-5 fix stands).
  - Type fix in r11701 RJ#12403 test (`counters.buff`, not a non-existent `buffed` field).
  - Suite green (5596 pass, 0 fail).
- Batch 2:
  - RJ#12439: Star Spring's choice goes to the player who played the unit (`payer: evPlayer`).
  - Principle 11 sweep (same shape as RJ#12403; leading "you may [pay X] to …" asked on resolution before): Mistfall, Fiora, Worthy,
    Power Nexus, Protective Sands (rune count stays a trigger-time condition, rules-decisions #36), Ripper's Bay (payer = the
    returned unit's owner), Treasure Hoard (payer = conqueror), Chemtech Cask, Ruined Monastery, Brush token swap-back. Card tests
    in B8/battlefields-more resolve the chain after the "yes". (Super Mega Death Rocket!'s "you may discard 1 to return
    this" left on resolution: principle 11 would pay the discard at finalization, but verified RJ#6533 (MATCH) has Vayne bounced
    by her trigger and then discarded for the Rocket — needs a DECISIONS call.)
  - RJ#2323 (principle 17): helpers/B3 playUnitTokens `at: 'here'` no longer falls back to base — a source off the board plays no
    token.
  - RJ#12433 (CR 356.5.a): helpers/B7 playIt `allCosts` → engine `noAdditional`; Bone Skewer's forced play pays no additional
    cost (Cruel Patron kills nothing).
  - RJ#12474: rules.ts activeRules also scans unscripted objects that are copies (LeBlanc copied by Shady Spectacles keeps her
    noTemporary rule).
  - RJ#2332: Spirit's Refuge's "if they didn't already" sees Deflect from the unit's own conditional static (Fiora, Victorious
    while Mighty) → Deflect 1.
  - Suite green (5675 pass, 0 fail, 1 todo = RJ#906 2v2 invite — needs a types.ts Action, flagged for the lead); tsc clean.
- Batch 3:
  - RJ#5998: Zenith Blade can't be played without a friendly unit (playIf). The move stays an up-to choice made when played. Whether
    a friendly unit must be chosen when one exists, with the move optional on resolution, needs a DECISIONS row (6 RJ tests assume
    the up-to prompt).
  - RJ#3497: engine `canPlayByEffect` checks the destinations it is given (cantPlay rules, entry limits), as playProcess does;
    Here to Help offers only units playable to one of your battlefields, and only those battlefields (Perched Grimwyrm).
  - RJ#6045 (DECISIONS #6045, principle 23): events.ts `emit` stamps each non-token `play` event with `completedIndex` (the
    player's Nth completed card play this turn, `usage` counter). Darius, Trifarian triggers on completedIndex 2. (Its test's
    drive loop stopped one step late — fixed.) Astral Heron ("your first card") and the B3 "first gear" trigger still count
    finalizations; flagged.
  - RJ#3319: WONTFIX (DECISIONS #3319 keeps the engine result).
  - Suite green (5777 pass, 0 fail, 2 todo: RJ#906, RJ#3600b).
- Batch 4 (lead request + findings):
  - Auto-pay (rules-decisions #65, lead): payment.ts planWith exhausts any READY rune it recycles before recycling it, so its [1]
    floats in the pool (CR 316.1). Covers play, ability, Hide and trigger costs through autoPay. Manual plans unchanged. No script
    counts rune exhausts. T031 unaffected. New conformance T031b (Seal of Rage first: rune recycled, pool 1, other runes ready; then
    V(1) uses the floating [1]). Tests that counted only ready runes now also count the floating pool: B2 Hextech Gauntlets (one
    rune stays ready) and Hextech Anomaly (pool 4), B8 Butcher of the Sands (floating 2 pays a [2] spell; b8-s5 still can't),
    K-faq T203, r1301 RJ#2105, ai/plans/vex T4 (any Hidden card hidden at the held battlefield).
  - RJ#7564: passes through the change above; un-todo'd. No separate Add-ability window was added.
  - RJ#3600b: Herald of Scales is a -2 mod with engine `minEnergy` 1 per copy (8 → 6 → 4 → 2 → 1).
  - RJ#3618 B (DECISIONS #3618, principle 3): actions.ts `kill(…, performers)` / `ctx.kill(targets, performers)`. helpers/B5
    `eachPlayerKillsOne` (Cull the Weak and the other "each player kills" cards) attributes each kill to the player who performs it.
    Immortal Phoenix also requires the killing spell to be yours (RJ#4019 kept).

## 2026-11-26 — AUTO-AUDIT agent (decisions the engine/UI make for a player)
- docs/auto-decisions.md: inventory of every auto-decision (auto-pay, ask() auto-answers, trigger ordering, damage
  assignment defaults, optional costs, destinations, X/numbers, replacements, UI one-click actions). 22 SAFE, 6 FIX, 4 ASK,
  each with where / what / can-it-differ / verdict.
- tests/rules/auto-decisions.test.ts:
  - Auto-pay property test: random states (runes by domain, ready or exhausted; pool incl. universal and restricted
    power/energy; Seals, Energy Conduit, Gold, Lux) × energy / [C] / multi-domain / [A] costs × purposes. Every legal
    payment is enumerated and compared with the engine's executed result under a Pareto order (runes in play per domain,
    Add objects kept, unit readiness, everything still payable now and once the pool empties). Passing part: complete,
    sound and model-exact. It found 22/400 dominated results in 3 classes, handed to ENGINE-6 (owner of payment.ts) with
    minimal repros: AP-1 (a same-domain Seal left ready while a rune is recycled), AP-2 (Add sources activated for
    nothing), AP-3 (universal pool power spent before matching domain power). ENGINE-6 fixed all three; the tests now pass.
  - ask(): exhaustive check that every auto-answer is the only answer validateAnswer accepts.
  - #65 (user report) pinned; manualPay payment Decision accepts Seal-based and exhaust+recycle manual plans.
- ASK A-1, the manual payment override, made reachable in normal play (no engine change): a "Choose runes when paying"
  preference on home and in the lobby (src/ui/main.ts). Local games set GameSetup.manualPay for the human seats; online,
  the guest sends it in `ready` (src/net/protocol.ts, online.ts `setManualPay`) and the host fills setup.manualPay. The
  payment panel (src/ui/prompt.ts) starts pre-filled with the auto-pay suggestion (Auto-pay stays the primary one-click
  button), lists Add sources as checkboxes (reads `data.adds` when the engine provides it), and exhausts a ready rune
  chosen for recycling (#65). tests/ui/payment.test.ts (playwright) covers the preference, the pre-filled highlight, Auto-pay
  and Pay with selected.
- Still open for the next engine agent (src/engine): E1 (`data.adds` in the payment Decision), E2 (trigger / resolution costs
  bypass manualPay), F-4 (orderTriggers dedupes triggers of different events), F-5 (Repeat `either` reduction defaults to
  [1] less), F-6 (validatePlan multi-domain Add check). Rules call needed: A-3 (combat damage onto exempt recipients).

## 2026-11-26 — META-AUDIT (second pass, from KAISA-AUDIT)
- [META-AUDIT] Re-audited the 159 distinct cards of the 20 Bologna lists (Kai'Sa lists first) against their scripts and the
  DECISIONS rows: no script or engine bug found (details and the doubtful points checked: docs/meta-audit.md). New focused
  tests: tests/cards/meta-audit.test.ts (9: Daughter of the Void [A] pays spells only — not units, Accelerate or hiding;
  "at a battlefield" targeting; Sky Splitter / Noxus Hopeful costs; Thousand-Tailed Watcher; Void Gate; Smoke Screen minimum;
  Rockfall Path; Frozen Fortress; Time Warp cost; Defy vs Kai'Sa spells by printed cost).
- [META-AUDIT] tools/fuzz-lib.ts: `FUZZ_META=1` deals two of the 20 meta lists per fuzz game (spec.meta records the files);
  invariants unchanged. 2 runs on the meta matchups: no invariant violation (only the soft `long-game` signature from
  random/chaos policies; replayed, not an engine stall).
- [KAISA-AUDIT] Filed an AI in-step targeting tie bug (own unit chosen for a harmful spell on equal scores) in
  docs/ai-requests.md; src/ai not edited.
- Batch 5 (AUTO-AUDIT counterexamples + lead list):
  - payment.ts autoPay: AP-1 (if the runes-only plan recycles, try free Adds — exhaust-only, no extra cost, not a unit — and keep the
    plan with fewer recycles), AP-2 (drop Add sources whose `only` doesn't fit the purpose; prune sources a plan doesn't need), AP-3
    (`poolEntries`: domain pool power is matched and spent before universal power, in planWith / validatePlan / spendFromPool).
    tests/rules/auto-decisions AP tests un-todo'd. The property test is clean at AUTO_AUDIT_N=400. tests/ai/core "Kai'Sa's free Add"
    now asserts only "no rune recycled" (the engine picks the legend Add itself).
  - play.ts (lead item 4 / E5): after Repeat, an "[1] or [A] less" reduction picks one that still reduces something (asks if both
    do), as the first pass does.
  - chain.ts orderTriggers (lead item 3 / E4): tried (order one ability's instances from different events) and REVERTED. It adds an
    orderTriggers prompt that 5 tests don't answer (B2 Nasus, B7 Wraith of Echoes, B8 Nine-Tailed Fox, r1301 RJ#1327, r6501 RJ#6923)
    — moved to ENGINE-7, item 6.
  - rules-decisions #66: tie-break UX default for non-dominated payments (lead).
  - Fuzz (13:17, seed 626262, 200 games in 477 s, 2 workers): 1 signature, the known soft 79376ab89a long-game (turn cap). No new
    repros, no engine signatures.
- OPEN for ENGINE-7 (lead list + AUTO-AUDIT, docs/auto-decisions.md):
  1. The payment Decision's data must list every usable Add source (Seals, Gold, legend powers: {key, obj, label}) so the manual
     panel can offer them (AUTO-AUDIT E1; its UI reads data.adds when present).
  2. Honour the manualPay ("choose runes") preference where autoPay is called directly: trigger costs and trigger Deflect
     (chain.ts placeTrigger), mid-resolution payments (ctx.pay / payResolved: Nocturne RJ#7564, Void Rush / Swarm Queen plays) and
     token Accelerate (actions.ts ~695) (E2).
  3. Multi-domain Add validation by all domains (validatePlan builds add units from `a.power` only, ignoring `powerDoms`).
  4. Tie-break part of rules-decisions #66 not done: among runes of different domains, keep the domain most needed by the hand.
  6. chain.ts orderTriggers: include the event object in `distinct` (`key|source|event.obj`) so one ability triggered by different
     events (two deaths) is ordered by the player, with labels naming the event object; adapt the 5 tests above to answer
     orderTriggers (or auto-order when the instances can't differ).
  5. Needs a decision first: RJ#906 2v2 invite (new Action kind in types.ts + UI/AI/net); Zenith Blade full RJ#5998 reading;
     Super Mega Death Rocket! discard timing (principle 11 vs verified RJ#6533); Astral Heron / B3 "first gear" counting by
     completion (as Darius, RJ#6045)?

## 2026-11-26 — BASICS agent (systematic matrix of everyday play)
- New `tests/basics/` everyday-play matrix (docs/basics-findings.md). It is generated, not hand-picked: 17 turn moments ×
  133 synthetic kinds (unit to base / own battlefield / uncontrolled battlefield, normal / Action / Reaction spells, gear,
  Equip, hide, flip, unit and legend abilities, rune abilities, play-trigger costs, standard moves) and 15 real-card kinds (11 cards) ×
  13 resource states. Each cell is checked for legality (validateAction = getLegalActions = rules oracle), best auto-pay
  end state (independent oracle `tests/basics/oracle.ts`), cost paid in full, optional costs offered if and only if they
  are affordable, priority / focus / passes afterwards, effect, and getView redaction. Plus pool-lifetime (28) and
  manual-payment (24) and showdown/combat-ending scoring (13, incl. the final point rule) generated tests, and oracle
  sanity tests including the reported case.
  - Default run: 14,363 cells / 235,276 checks in 2,516 tests. Full cross: `BASICS_FULL=1`.
- BX-1 (rules, CR 347.2.a / 346.1) FIXED in src/engine/play.ts `activateProcess`: an Add ability used in an open
  showdown (a rune's [T]: Add [1], Gold, a legend Add) now restarts the passes in succession; focus stays. Before, an
  opponent's earlier pass still counted, so tapping a rune and passing ended the showdown. This completes RJ#11052
  (permanents) and rules-decisions #56 (chain case). Tests: tests/basics/findings.test.ts BX-1, BX-1b + matrix cells.
- Payment-choice results recorded in docs/auto-decisions.md "BASICS cross-check": B-1 = A-1 (domain to recycle for
  [A] / multi-domain [C]; 220 cells marked todo); B-2 = AP-1 (confirmed independently, now pinned); B-3..B-5 SAFE.
- View proposals (not changed, shared contract): BX-4 effective play cost in PlayerView; BX-5 stable object ids let a
  formerly public card be tracked into the facedown zone.
- The matrix's in-step view check follows UI-CANCEL's getView: while a player can still cancel, the opponent sees the
  pre-play board and not the card being played.

## 2026-11-26 — UI-CANCEL agent (back out of your own play while making its choices; AUTO-AUDIT A-5)
- types.ts: new Action `{ type: 'cancel'; player }` and `EngineExtra.cancelFor?: PlayerId`.
- src/engine/cancel.ts (new): at every suspension of a replay unit, `cancelableFor()` decides whether the player who started it
  with playCard / activate / hide may still cancel: the decision must be theirs, the play not finalized (no spellFinalized /
  play / activated / hide event), rng unchanged, no reveal/look/draw/predict/channel/burn-out events, no object hidden from
  them at the base moved, became revealed or is shown in the decision, and every earlier decision of the play was cancelable.
  Covers destination, mode, X/number, targets, optional additional costs (Accelerate, Repeat, ...), payment, cost choices.
- game.ts: `run()` stores the answer in `g.ex.cancelFor`; `applyAction({type:'cancel'})` returns a clone of the unit's base
  (the pre-play state; same restore as Rollback). Only `actionCount` (the network version, must keep growing) and
  `ex.lastEvents` (`[{type:'playCancelled'}]`) differ; no log entry. `getView` for anyone else while a play is cancelable
  = the view of the pre-play board with a summary pending ("<name> is making choices", same kind, no options/data) — the
  card being played, its choices and partial payment stay private until it finalizes. concede clears a stale cancelFor.
- legal.ts: `validateAction` accepts cancel only for the deciding player when `cancelFor` allows; `getLegalActions` lists it
  last for in-step decisions. bot.ts chooseAction/randomAction and src/ai search.ts / legacy/search.ts filter it out (bots
  never cancel; first-legal fallbacks never pick it).
- net/protocol.ts: 'cancel' is a valid wire action (guest intents and views whose legal list contains it); the host applies
  it for seat 1 like any intent.
- UI: prompt panels of a cancelable decision get a "Cancel" button first in the action row (`data-testid="cancel-play"`);
  Esc cancels too (ignored in text fields / while a modal is open). LegalIndex.cancel; Board.describe('cancel').
  Single-legal-target auto-picks are unchanged (no confirm step added): if the play has no later choice it finalizes at once.
- tests/basics/matrix.ts checkView: "P1 sees the chain" compares against the pre-play chain while the actor may cancel.
- Tests: tests/rules/cancel-play.test.ts (12: cancel at chooseTargets/chooseMode/chooseNumber/optional (Accelerate, Repeat after
  targets)/payment/chooseDestination/activation restores the state JSON-identically; refused after a reveal; the opponent
  can't; not offered after finalizing (chain response, play trigger in the same step) or at main; getView redaction; host
  accepts the guest's cancel over the wire). tests/ui/cancel-play.test.ts (playwright, manual pay: Cancel button, then Esc,
  card back where it was, game continues). Full suite + tests/ui + smoke green, tsc clean.

## 2026-11-26 — ENGINE-7 agent (standing fixer, after ENGINE-6)
- Batch 1 (ENGINE-6 OPEN list + AUTO-AUDIT):
  - (a) E1: payment Decision `data.adds` = every usable Add source `{key, obj, label}` (payment.ts `paymentAdds`).
  - (b) E2: `choosePayment` (payment.ts) asks the payment Decision (auto-pay preselected) whenever `manualPay` is set, for plays /
    abilities / hide / moves (play.ts payResources), trigger costs + accepted Deflect (chain.ts placeTrigger), `ctx.pay` during a resolution
    (context.ts payResolved), token Accelerate (actions.ts). rules-decisions #68.
  - (c) F-6: validatePlan matches multi-domain [C] Adds by all domains; executePayment fills a missing addDomains; manual plans can't
    count an Add's restricted (`only`) resources for another purpose (Lux's spells-only energy for a unit).
  - (d) rules-decisions #66 tie-break (`domainKeepScore`: hand + champion power, [C] in keyword costs of hand cards and unattached board
    gear, minus runes in play; ties keep the last rune of a domain), also for which ready rune is exhausted for energy. BASICS: the 154
    A-1/B-1 'domain' todos pass; the known-failure mapping is removed (tests/basics/driver.ts), so it is a hard check now.
  - (e) F-4: chain.ts orderTriggers orders one ability's instances from different event objects (labels "(for X)"); the 5 tests answer it.
    rules-decisions #69.
  - BX-4 (lead): `PlayerView.costs` (types.ts) = current cost of each card in the viewer's hand / champion zone (play.ts
    `effectivePlayCost`, game.ts getView); src/ui/board.ts shows a cost badge (`.eff-cost`, green down / red up) on hand cards whose cost
    differs from the printed one.
  - Typing fixes: r0001 ~5443 (`who: number[]`), r9101 RJ#10029 (`counters.buff`), r1301 resolveWith order, r7801 RJ (`faceDown`).
  - New tests: tests/rules/engine7-payment.test.ts (9).
- Batch 2 (todos + DECIDED-ENGINE):
  - A-3 (DECISIONS A-3, principle 24) + RJ#10022: showdown.ts assignTargets computes lethal through damage replacements (replace.ts
    `damageAfterReplacements`, side-effect-free); exempt (`lethal: null`) only for can't-be-dealt-damage units, which get damage only when
    every other unit has lethal; prevent-all / Counter Strike → `unreachable` (lethal 1e9, JSON-safe), not exempt. combat-damage-prevention
    6 todos un-todo'd; r9101 RJ#10022 un-todo'd; UI damage prompt labels both. rules-decisions #67.
  - r5201 RJ#5758 rewritten per DECISIONS A-3 (verified RJ "lethal to the Tank, rest to others" → MISMATCH-RJ; flagged in FINDINGS for the
    adjudicator to add 5758 to the A-3 row).
  - RJ#11322: Arachnoid Horror's "an enemy unit is alone" counts only enemy units; test un-todo'd (its final check moved before the combat).
  - RJ#11346: Akshan off the board — the gear is still detached and moved; no control change, no attach; test un-todo'd.
  - RJ#6533: Super Mega Death Rocket!'s discard is the trigger's optional cost (principle 11); test un-todo'd. Found on the way:
    events.ts triggerSources pushed into abilitySources' cached array, duplicating zone-specific (trash/hand) trigger sources on later scans
    in the same timestamp — fixed (copy). Trigger costs start a new event batch (chain.ts) and helpers/B6 firstOfBatch / batchCount respect
    batch ids, so RJ#6974 (three Rockets → Jinx +3) still holds. rules-decisions #70.
- Batch 3 (lead's DECIDED-ENGINE additions):
  - RJ#6045c (principle 23): Astral Heron counts the first completed card play (completedIndex 1); Jayce's "first non-token gear" uses a
    new per-kind ordinal `completedGearIndex` (events.ts emit; Unit-Gear cards count). r5201 RJ#6045c un-todo'd.
  - RJ#5998b (DECISIONS #5998): Zenith Blade's friendly unit is a required target; the move is asked on resolution (none if already
    there). Flows adapted with outcomes unchanged: r0001 RJ#32/#124, r1301 RJ#1492/#1955, r2601 RJ#2609/#2774, B4 move; r5201 RJ#5998b
    un-todo'd.
  - RJ#1127 (principle 25): Flash and Voidreaver's base move offer units already in base (they don't move; engine moveUnits already skips
    same-location moves). r0001 RJ#1127 un-todo'd.
  - B7 trash Meticulous Restorationist test: dropped a stray 'no' that only worked because of the duplicate-trash-trigger bug (batch 2).

- Batch 4 (FINDINGS poll):
  - RJ#3646 (CR 429.5.c/c.1, principle 3): cleanup.ts killLethal attributes a cleanup kill to a spell only for damage dealt since the
    previous cleanup (`damageSrc[].stale`, types.ts EngineExtra); damage marked earlier makes no spell responsible (Falling Comet, then
    Stupefy: no Immortal Phoenix). r2601 RJ#3646 un-todo'd.

## 2026-11-26 — HIDDEN-IDS agent (BASICS BX-5: object ids leaked across hidden zones)
- Leak: getView kept engine object ids for hidden objects, so a client that saw a card public (on the board, in trash, revealed,
  looked at) could follow it by id into the opponent's hand, deck or a facedown slot. Even with fresh ids, set difference would
  single out the one new id in a hidden zone. Other channels found while fixing: `state.seed` was shipped in every view
  (guest could recompute every shuffle, incl. their own deck order); the objects map listed hidden objects in creation order;
  hidden objects kept epoch / timestamp / enteredThisTurn / hiddenTurn; the opponent's hand was listed in real order; log refs,
  modifier sources, chain targets and ex bookkeeping (memo keys, playPermissions, damageSrc, setAside lists) named hidden ids.
- Fix (view layer, engine ids untouched): new `src/engine/hidden-ids.ts`.
  - Objects hidden from viewer P appear in P's view as `h<14 hex>` = SHA-256(viewKey | P | id | epoch | zone instance | counter),
    with location fields only (owner, controller, zone; battlefield / hiddenTurn for facedown). Visible objects keep real ids
    (the owner acts on them). `viewKey` = `GameSetup.viewSecret` (online hosts now pass 128 random bits, src/net/online.ts) or a
    seed-derived default; never drawn from `state.rng`, so game logic and replays are unchanged.
  - `trackHidden` (called by applyAction / createGame; skipped for `cancel`, which restores the exact pre-play state) keeps
    `ex.hid`: per viewer, per hidden zone instance (hand/deck/rune deck/set-aside per owner, facedown per battlefield+controller)
    a counter that bumps when the zone gains a member (entry or a reveal/look ending), an event named a member, or the members'
    relative order changed (shuffle). A bump re-aliases the whole zone, so the card that went in can't be picked out; cards
    leaving don't re-alias the rest, so aliases are stable between steps (UI animations). UI-CANCEL masking respected.
  - Zone arrays list hidden members in alias order (no deck position / hand order); hidden objects come after visible ones in
    `objects`, in alias order; every other mention of a hidden id becomes `'hidden'` (keys naming one are dropped, log refs
    filtered); `seed`, `ex.viewKey`, `ex.hid`, `ex.memo`, `ex.lastEvents` are stripped from views.
  - types.ts: `EngineExtra.viewKey?`, `EngineExtra.hid?`, `GameSetup.viewSecret?` (optional, additive).
- UI: the opponent's hand backs are keyed by position (`hand-<p>-<i>`; anim.ts flies a new one in from the deck), since their
  aliases change whenever a card enters that hand.
- Tests: tests/rules/hidden-ids.test.ts (10): bounced-then-hidden card, played-bounced-shuffled into deck, Sabotage reveal then
  facedown hide, Rek'Sai reveal + recycle to the bottom, Void Rush reveal + draw, hand reorder; an id-tracking adversary over every
  view must not single the card out (verified to fail with re-aliasing disabled). tests/fixtures/invariants.ts `checkViewIds`
  (no hidden internal id anywhere in the view incl. legal actions, aliases fresh when a zone gains a member, real zone sizes, alias
  order, no seed/key) is run by the fuzzer's redaction check (tools/fuzz-lib.ts viewProblems, which now also compares against the
  pre-play board during a cancelable play). Updated tests that looked hidden objects up by engine id: cancel-play, setup,
  A-setup T012, L-misc T211, basics/matrix view checks. Fuzz: 200 games, no view leaks (one false positive, 44d2fa80a5, fixed).
- Follow-up (ENGINE-7 fuzz repros 58ffd8f808, 55e5a57e1f): hidden hand ids embedded inside view keys (`ex.counts`
  "B4:mv:mfCaptain:oN#5", `ex.combat.roleEpochs` "a:oN") got through: only exact keys or an id at the start were matched.
  `hidden-ids.ts scrubber()` now drops any key and replaces any value token that embeds a hidden id (whole-token match, so
  "o580" is not taken for "o58"), applied as a final pass over the whole view state, plus `pending` and `costs`; anything
  nested deeper than 200 levels is dropped rather than shipped unscrubbed. Regression tests: synthetic keys + both repros
  replayed step by step through `checkViewIds` (tests/rules/hidden-ids.test.ts, 13 tests). Repros triaged fixed. Fuzz rerun:
  200 games, no view leaks.
  - RJ#12559 (DECISIONS #12559): new `ctx.beforeRevealFromDeck(ids)` (context.ts) — helpers/B7 lookPick with revealPicked applies the
    replaceable revealDeck event (Void Hatchling) before the reveal choice; a card it recycles can't be revealed or recycled again.
    r11701 RJ#12559 un-todo'd. rules-decisions #73.
  - RJ#3694 (DECISIONS #3694): cleanupSteps starts a staged showdown/combat in the cleanup that staged it when a repeat pass follows in a
    Neutral Open Action-phase state (startStaged moved from game.ts to showdown.ts). r2601 RJ#3694b un-todo'd. rules-decisions #71.
  - Full suite 6107 pass / 0 fail / 1 todo (RJ#906); tests/basics 2590 / 0 / 0; tests/ai 91 / 0; tsc clean.

  - Fuzz: 14:37 seed 727272, 200 games / 424 s: 2 new `view-leak` repros (58ffd8f808 ex.counts key "B4:mv:mfCaptain:oN#N", 55e5a57e1f
    combat roleEpochs) — internal ids of hidden hand objects in the view, for HIDDEN-IDS (aliasView), not engine-rule bugs. 15:00 seed
    737373 (after all ENGINE-7 changes), 200 games / 263 s: no new repros; soft long-game 79376ab89a and bot-loop 4cd09eb45b only.

## 2026-11-26 — ENGINE-8 agent (standing fixer, after ENGINE-7; stopped early: usage limit)
- Batch 1 (ENGINE-7 OPEN items 2-3):
  - Item 2 (CR 373 + 467.2.c.5): several mandatory replacement effects on one unit's combat damage. replace.ts: `simulateDamage`
    (side-effect-free, respects `_applied`, outcome signature = amount + each applied replacement's data), `damageAfterReplacements(g, ev,
    prefer?)`, `mandatoryReplacements`, `damageOrderMatters`. showdown.ts `chooseDamageOrders`: before assignment, for each recipient
    whose replacements' order can change the outcome for some amount 1..attacking total, its controller chooses the order (asks only
    while the rest of the order still matters); stored in `ex.combat.replOrder`, used for lethal (assignTargets) and at dealing
    (applyReplacements), deleted after the damage. Combat damage whose replacements' order can't matter now applies silently.
    rules-decisions #74. New tests/rules/combat-replacement-order.test.ts (7): prevent 2 + Lotus Trap (survives / dies by choice; lethal
    3 vs 4 in the assignDamage Decision), Counter Strike + Lotus (no question), prevent-all + Counter Strike (asked; Counter Strike kept
    only if the shield applies first), single replacement (no question, order not kept).
  - Item 3 (RJ#3694 in other phases): cleanup.ts `stagedMayBegin` — a staged showdown/combat also begins inside an Ending-Phase cleanup
    (turn tasks pending), and also in a pass that changed nothing; turn.ts Expiration's own cleanup passes `noStart`. rules-decisions #75.
    New tests/rules/staged-phases.test.ts: Ending-Phase RJ#3694 shape (Volibear attacks, Sett dies in the repeat, conquer this turn;
    fails on the ENGINE-7 code) + a Beginning-Phase test marked todo (see OPEN 1). The Beginning-Phase start was implemented and
    reverted: it breaks verified r9101 RJ#9254.
- Not done: item 4 (domain tie-break with legend / activated-ability costs on the board), fuzz run (lead: no fuzz).
- FINDINGS polled once (15:20): no MISMATCH-ENGINE / DECIDED-ENGINE line open (RJ#906 out of scope). DECISIONS A-3 already lists 5758
  (ADJUDICATOR-6, 14:40), nothing to implement.
- Suite (per file, 108 files): 6219 pass / 0 fail / 3 todo (full run 6220/1 fail RJ#9254 → fixed by the revert; affected files re-run green) (RJ#906, one r10401 todo from a cycle agent, the Beginning-Phase test);; tests/basics 2590 / 0 / 0.
  tsc clean.
- OPEN for ENGINE-9:
  1. Needs a decision: Beginning-Phase showdowns. DECISIONS #11019 (CR 323.11, "no phase condition") vs verified RJ#9254 (r9101.md:
     "staged, starts in Action Phase", MATCH). If #11019 wins: add 'awaken','beginning','channel','draw' to cleanup.ts STAGE_PHASES,
     un-todo tests/rules/staged-phases.test.ts, rewrite r9101 RJ#9254. game.ts advance (HIDDEN-IDS-owned during ENGINE-8) also needs its
     non-action-phase start moved before the turn tasks for the cases no cleanup covers.
  2. ENGINE-7 item 4: rules-decisions #66 tie-break (payment.ts `domainKeepScore`) should count [C]/domain power in legend and
     activated-ability costs on the board (not the deck); keep tests/basics green.
  3. Optional: the "apply silently when the order can't matter" rule for non-combat damage replacements (applyReplacements; restricted
     to combat because r1301 RJ#2378 pins a chooseOrder for two Ravenborn Tome bonuses, which commute). Needs a lead call first.
  4. Fuzz run (200 games) after these changes: not run.
## 2026-11-26 — ENGINE-9 agent (standing fixer + Rift Judge adjudicator, finishing phase)
- Batch 1 (ENGINE-8 OPEN items):
  - RJ#11503 (DECISIONS #11503, CR 373.1): actions.ts `kill` sorts simultaneous deaths by their controllers' turn order from the TP
    (stable) before applying replacements, so the turn player's Altar of Blood "pay [A][A][A]" choice is asked first; #46 (one
    player's several deaths → that player picks the first) unchanged. r10401 RJ#11503 un-todo'd; FINDINGS RJ#11503 lines FIXED;
    rules-decisions #76.
  - OPEN 1, Beginning/Channel/Draw-phase showdowns: DECIDED (DECISIONS #9254, principle 27) from CR 308-310 ("At any given time" the
    turn is in one of four states defined only by showdown/combat and chain; riftlens /rules/states-of-the-turn/) + CR 323.11/323.12
    (no phase condition) + CR 315 (start-of-turn phases are only tasks): a staged showdown begins at the first Neutral Open moment in
    any phase. Verified RJ#9254 ("the Beginning Phase is not a Neutral Open State") → MISMATCH-RJ. cleanup.ts `STAGE_PHASES` +=
    awaken/beginning/channel/draw (exported; `stagedMayBegin`), game.ts `advance` starts staged showdowns in those phases before
    the remaining turn tasks. tests/rules/staged-phases.test.ts Beginning-Phase test un-todo'd; r9101 RJ#9254 rewritten (showdown in
    the Beginning Phase); r9101.md row → DECIDED; FINDINGS DECIDED-ENGINE RJ#9254 (FIXED); rules-decisions #75 updated.
  - OPEN 2 (#66 tie-break): payment.ts `domainKeepScore` also counts [C]/domain power in activated-ability costs (not Add) of the
    player's units/gear/legend on the board. New test in tests/rules/engine7-payment.test.ts (Vi "[2][C]" keeps a Fury rune).
  - r*.md hygiene: rows 1147 (r0001), 2385, 2412 (r1301), 6584 (r6501) already decided by DECISIONS rows got "→ DECIDED (#row)".
  - WebFetches used: 4 (RJ#9254, riftlens start-of-turn, rules index, states-of-the-turn).
  - Suite (per file, 109 files): 6244 pass / 0 fail / 1 todo (RJ#906); tests/basics 2590/0/0; tests/ai 91/0/0; tsc clean.
- Batch 2 (FINDINGS poll 16:40; new cycle-agent findings):
  - RJ#12659 / RJ#12660 (SCRIPT unl-087 Blue Sentinel): its extraTriggers rule ignores hold events Skyfall of Areion synthesised for a
    conquest (`fromType === 'conquer'`) — "for holding here" only. r11701 tests un-todo'd.
  - RJ#7770 (ENGINE payment.ts): converter Adds while paying (rules-decisions #77). `ActivatedAbility.convert: 'energyToAny'` (set on
    sfd-117 Ancient Henge); autoPay falls back to the least n Energy → n [A] through one ready converter when nothing else pays;
    plan `other.convert` {key, n} accepted by validatePlan and executed by executePayment (Henge exhausted, logged, `activated`
    event). Bullet Time with 3 runes (1 used for its cost) + Henge now offers 0-5. r6501 RJ#7770 un-todo'd, asserts 5 damage.
  - RJ#11565 (SCRIPT unl-200 Mirror Image): every Reflection the play produced (Zilean, Time Mage's extra copy) becomes a copy with
    [Temporary], as Deceiver (DECISIONS #9917). r10401 test un-todo'd.
  - RJ#12687 (SCRIPT ven-067 Bottled Constellation): the "kill 3" cost counts as paid when Soraka replaces the deaths (principle 22).
    r11701 test un-todo'd.
  - Decisions: #11573 (Rengar, Pouncing can't be played to a battlefield whose combat hasn't begun — RJ#299 kept, RJ#11573
    MISMATCH-RJ; CR 323.12, 466.2); sweep of older flagged rows never given a DECISIONS row: #11579 (aside), #6321 (nuance), #7755,
    #7759 (Possession half, house consensus), #7762, #7782 (example), #9072 (aside), #10238 (aside) — all confirm what the tests
    already assert; r*.md rows marked "→ DECIDED (#…)".
  - Suite (per file, 109 files): 6299 pass / 0 fail / 1 todo (RJ#906); tests/basics 2590/0/0; tests/ai 91/0/0; tsc clean except a
    cycle agent's scratch file tests/riftjudge/zz-tmp-r11701.test.ts (imports a non-existent harness export `playCostOf`; not ENGINE-9's).
- Batch 3 (poll 17:05):
  - RJ#10266 (ENGINE play.ts): a play "ignoring any and all costs" (`noAdditional`, only Bone Skewer) still offers the optional
    additional costs — script optional costs, Accelerate, Repeat (with its Make-Choices targets) — for free; chosen ones count as
    paid (CR 356 step 2, then step 5 total 0; rules-spec §2.5); mandatory ones stay unpaid (RJ#12433 unchanged). r9101 un-todo'd.
  - RJ#11631 (ENGINE/SCRIPT): `RuleAbility.copyInstance` (sfd-059 Svellsongur's copied-text extraTriggers rule) and rules.ts
    `extraTriggerCount` = (1 + copies) × (1 + additional times) − 1, used by events.ts (scripted and builtin triggers) and
    helpers/B2 alsoTriggerAs: every copy of a triggered ability is triggered the additional times too (Blue Sentinel + Svellsongur:
    6). r10401 un-todo'd.
  - Decisions (older/new flagged rows): #11599 (exception), #11606 (aside), #12749 (OUTDATED, Deploy), #6332 (aside); rows 11535
    (→ #10581 / principle 18) and 10274 (→ A-3) marked decided.
  - Suite (per file, 109 files): 6319 pass / 0 fail / 1 todo (RJ#906); tests/basics 2590/0/0; tests/ai 91/0/0; tsc clean (except
    the cycle agent's scratch zz-tmp-r11701.test.ts).
- Batch 4 (polls 17:25-17:50):
  - RJ#5092 (ENGINE actions.ts/play.ts, CR 354.4 / principle 5): a token played while a spell or ability resolves is placed at once,
    but its play event is emitted when the resolution finishes (after the spell's own play completed), so "when you play a spell"
    triggers (Lady of Luminosity) are met first and the tokens' Visions above them. The token keeps the batch it would have had
    (each token of "play four" its own batch — no new ordering prompts), and a reflexive "Then do this" that joined a token's batch
    (SF2-2) is moved with it (RJ#10519 Arise! unchanged). r3901 RJ#5092 un-todo'd.
  - RJ#12813 (ENGINE events.ts/chain.ts): `QueuedTrigger.costEpoch`; placeTrigger refuses a trigger whose "me" cost (exhaust /
    banish / kill / recycle self) refers to an object that became a new object before it finalized (Ravenbloom Prefect killed by
    Wages of Pain). r11701 un-todo'd.
  - RJ#12846 (ENGINE context.ts + SCRIPT ven-136): `ctx.sourceSame()` (trigger items store the source's epoch at trigger time);
    Ambessa, Respected and Feared's attack kill does nothing after she was Temporal-Breached (principle 17, #64). r11701 un-todo'd.
  - Decision: #11640 (Unyielding Spirit vs Imperial Decree: prevented damage is never taken → no kill; MISMATCH-RJ).
  - Suite: 6415 pass / 0 fail / 1 todo (RJ#906); tests/basics 2590/0/0, tests/ai 91/0/0 (run after RJ#12813; re-run below).
- Batch 5 (poll 18:00):
  - RJ#12864 (SCRIPT rad-115 Transpositionist): the "you may play a unit with less Might" instruction runs even when the return
    is replaced (empowered Gangplank, Naval stays at 9 → units below 9). r11701 un-todo'd.
  - RJ#12875: not an engine bug — the Breached gear already comes back a plain Gear; the test compared mightOf (Long Sword's card
    Might is its +2 bonus). Test now asserts the type; un-todo'd.
  - Decisions: #12821, #12834, #12841, #12850, #12851/#12853, #12858/#12860, #12864, #12883, #12895, #12896 (r11701 "uncertain
    answer" rows the cycle agent adopted — confirmed with CR/card-text reasoning), #1235, #3775, #5100; 2538 → #8355.
  - Suite: 6432 pass / 0 fail / 1 todo (RJ#906).
- Batch 6 (poll 18:30, after a session restart):
  - RJ#1292 (ENGINE chars.ts + SCRIPT ogn-079 Leona, Zealot): static "-N, to a minimum of F" (StaticMods `might` < 0 with
    `mightFloor`) are applied last and together, limited over their total (never below F, never raising a lower Might); Leona is
    now { might: -8, mightFloor: 1 } — two Leonas: 12 → 1 (was -4). RJ#5249 unchanged. r0001 un-todo'd.
  - RJ#12904 (ENGINE play.ts): when an as-play effect redirects the entry (Baron Nashor → Baron Pit) the chosen destination is kept
    (`playData.__chosenDest`) and enter-ready play rules may apply for it (The Exile). r11701 un-todo'd.
  - Decisions: #12904/#12907, #12906, #12916 (aside), #1292.
  - Suite: 6472 pass / 0 fail / 1 todo (one transient failure of r9101 RJ#10356 during a concurrent cycle-agent edit; the file
    re-run alone: 510/0); tests/basics 2590/0/0; tests/ai 91/0/0; tsc clean.
- Batch 7 (poll 18:40):
  - RJ#10371 (SCRIPT unl-142 Heedless Resurrection): a replaced cost kill (Zhonya's) leaves no killed unit → the play instruction
    does nothing (as Baited Hook, #4295). r9101 un-todo'd.
  - RJ#12994 (ENGINE showdown.ts + SCRIPT rad-156 Demacian Standard): new `unitsAttack` event {units, bf, player} each time units
    newly gain the Attacker designation (incl. Ambushed later); player-level `playerAttack` unchanged (once per combat). r11701
    un-todo'd.
  - Decisions: #12935, #12937, #12945, #12992 (aside), #10380 (aside).
  - Suite: 6511 pass / 0 fail / 1 todo (RJ#906); tests/basics 2590/0/0; tests/ai 91/0/0; tsc clean.
- Batch 8 (poll 19:00):
  - RJ#13033 (SCRIPT sfd-109 Akshan, Mischievous + rad-146 The Ball): Akshan's move of the stolen gear counts as made before he
    controls it (`turnFacts.__movedBeforeControl` during the move); The Ball's "when you move this" ignores it → no trigger for
    either player. The test's hand-count assertion was off by one (corrected). r11701 un-todo'd.
  - Suite: 6522 pass / 0 fail / 1 todo (RJ#906); tests/basics 2590/0/0; tests/ai 91/0/0; tsc clean.
- Batch 9 (poll 19:18):
  - RJ#13071 (ENGINE cleanup.ts, CR 107.3.b.2): when a controlled battlefield's facedown maximum (1 + extraHide) drops below the
    number of hidden cards there (Bushwhack Trap left the board), its controller chooses and trashes the difference (not a kill).
    The last maximum is kept per battlefield (`fdMax`, only set while above 1), so only a real drop does it. r11701 un-todo'd.
  - Suite: 6541 pass / 0 fail / 1 todo (RJ#906); tests/basics 2590/0/0; tests/ai 91/0/0; tsc clean.
- Final (19:50): FINDINGS has no open MISMATCH-ENGINE / DECIDED-ENGINE line (except RJ#906, 2v2 invite, out of scope); no flagged
  r*.md row without "→ DECIDED" or a DECISIONS row. Suite (per file, 109 files): 6554 pass / 0 fail / 1 todo (RJ#906);
  tests/basics 2590/0/0; tests/ai 91/0/0; tsc clean. WebFetches used: 4.
- OPEN after ENGINE-9:
  1. ENGINE-8 OPEN 3 (apply non-combat damage replacements silently when their order can't matter) — still needs a lead call
     (r1301 RJ#2378 pins the chooseOrder).
  2. Fuzz run not done (lead: no fuzz). Worth one 200-game run after this phase: ENGINE-9 touched turn flow (start-of-turn
     showdowns), token play-event timing, payment (converter Adds), extra-trigger counting and the cleanup (facedown maximum).
  3. Token deferral (RJ#5092) defers only the token's play EVENT; the token itself is on the board during the rest of the
     resolution (scripts keep their references). Fully deferring token entry (CR 354.4) would need every token-making script to
     use ctx.playedObj-style references.

## 2026-11-26 — VIDEO-CHECK
- Added tests/rules/video-5-interactions.test.ts: the five interactions from HyBriiD's "5 Riftbound Interactions That Make
  No Sense", built from real cards (Soraka, Wanderer vs Unchecked Power; Bombs vs fully empowered Kayle, Justified with
  Deflect 3 — decline and pay variants; Kha'Zix, Mutating Horror vs Fiora, Peerless with Ambush units added in response;
  Elder Dragon defending vs 12 Might of attackers; Star-Crossed on Akali, Silent answered by Flash). All 6 tests passed on
  the first run; no engine or script changes were needed.

## 2026-11-26 — ENGINE-10 (engine fixer + Rift Judge adjudicator)
- RJ#13329 (ENGINE actions.ts, CR 808.1.d.1): `kill` moves each dying permanent with the new `toTrashEx` ('trash' | 'replaced' |
  'gone'; `toTrash` unchanged for callers); when a replacement keeps it out of the trash (Endless Riches banishes it) its queued
  Deathknell triggers (any `deathknell` ability, printed or granted, from that object's `die` event) are removed and logged. Other
  "when … dies" triggers stay. r13301 un-todo'd; DECISIONS #13329; rules-decisions #78.
- RJ#13152 (SCRIPT rad-163 Hunters' Circle): token plays (a Bomb) use up "the first unit or gear they play here" (the `!ev.token`
  filter is gone; "create" emits no play event). r11701 un-todo'd.
- RJ#13165 (SCRIPT rad-167 Neeko, Blending In): "while I'm on the board" is a duration — the added legend is set aside by a
  bookkeeping listener as Neeko's leaveBoard event is emitted (no chain item), so a Temporal Breach replay can pick it again, ready.
  r11701 un-todo'd.
- Adjudicated (DECISIONS rows 13328, 13331, 13375/13317, 13153 aside):
  - #13328 Dancing Grenade never leaves the chain while replayed (HOUSE: its own "this spell has dealt damage this turn" clause needs
    the same object, CR 124.1; CR 354.4). unl-020 asks the replay while it resolves and sets `item.choices.replayAgain`; chain.ts
    resolveTop doesn't trash it and, after the resolution, plays it again from the chain for [A] (play.ts keeps state for a
    chain→chain move: same object/epoch); trashed (or Fizz-recycled) only when the loop stops; hit count keyed by id+epoch.
    rules-decisions #80. tests/cards/B5/unl.test.ts Dancing Grenade adapted (the 6-damage unit now dies in the cleanup after the
    replay question, which is asked mid-resolution). RJ#11581 (r10401) main answer kept, trash detail superseded.
  - #13331 Call to Battle: the destination chosen at play stands when my unit target is Gusted; the opponent still moves a unit
    there (CR 355.4, 359.3.e.14). Script reads the raw destination (must still be a battlefield I control).
  - #13375 / #13317 "[1] or [A] less": the payer chooses. helpers/B8 `costModOneOrA` (either-discount) now used by sfd-149 Ezreal
    (additional + repeat scopes) and sfd-141 Irelia, Graceful (play scope, existing B8-6 prompt); play.ts `modVariants` /
    `pickVariant` offer every affordable variant for optional additional costs, Accelerate and Repeat ("Pay [1] or M to Repeat?",
    then "Which cost reduction?" only if 2+ are affordable). r13301 RJ#13317 adapted to the prompt. Not done: ven-163 (Empower
    scope, activated-ability cost path) still takes the [1] (rules-decisions #79).
  - #13153 (aside) Heimerdinger, Inventor's copy of a Seal's [C] is his own domain (Mind), not Chaos — engine already did this;
    r11701 RJ#13153 now pins it. RJ example → MISMATCH-RJ.
- Fuzz (tools/fuzz.ts --games 200 --seed 1026 --workers 2): 200 games (199 finished) in 132 s, 1 signature, 0 new repros — the
  known d09ae46bc6 "attached but not at host location" recurred (seed 1123): Keeper's Verdict (`ctx.toDeck`) moved an equipped unit
  into the deck without detaching its gear. Fixed generically in context.ts: `toDeck` / `toHand` / `toZone` detach a board
  permanent's attachments first (`detachLeaving`). Seed 1123 now plays out clean; new tests/rules/engine10.test.ts pins it.
  docs/fuzz-report.md regenerated by the tool.
- FINDINGS: RJ#13152, 13165, 13328, 13329, 13331, 13375 marked FIXED / DECIDED; r13301/r11701/r10401 rows marked.
- WebFetches used: 8 (cardsrealm Dancing Grenade, UNL patch notes ×2, RJ#13328, OGN FAQ ×2, riftlens index + /rules/domain/) — no
  official text for #13328 or #13153; both decided as HOUSE.

## 2026-11-26 — GPU-SETUP (first run of the PyTorch code on a real GPU: home PC, WSL2, RTX 5070 Ti)
- `scripts/setup.sh` and `scripts/smoke.sh` pass first time (torch 2.10.0+cu128, sm_120, bf16). Model, trainer and
  torch inference backend needed no changes. An 11-minute rehearsal of `config/train.yaml` (14 workers, small model)
  ran with 0 errors / 0 restarts at 553 games/h, GPU mostly idle (numbers in TRAINING.md §9); an eval vs
  searchai/best/bot ran on the GPU.
- elo.py: `elo_from_score` clamped the score to [0.5/n, 1-0.5/n], so any 1-game result was exactly 0 Elo; it now uses a
  half-game prior ((s*n + 0.5)/(n + 1)). `elo_interval` used the Wald interval, which has zero width at 0/n (a 0-16
  eval vs SearchAI showed as -597 [-597, -597]); it's now a Wilson score interval. Test: `test_elo_extreme_scores`.
- export.py: the dynamo exporter always failed (`onnxscript` missing), so every export silently used the deprecated
  TorchScript one, whose file only works at the traced shape (Reshape in the attention layers). The onnxruntime check
  only used the all-zero export dummy at that shape, so it passed. Now: `onnxscript` + `onnxruntime` are in
  requirements.txt; the check also runs random inputs at another shape; the export goes to a temp file and replaces
  the old one only once it verifies; the dynamo export is one self-contained file (`external_data=False`).
- CLAUDE.md: the Python test command is pytest (`unittest discover` found 4 of the 23 tests).
- Training deck pool: `config/train.yaml` now uses Jonathon's lists in `decks/` (home-azir, home-vex, home-rek-sai,
  home-mordekaiser; transcribed from screenshots, main + runes + battlefields, sideboards left empty because self-play
  doesn't use them) in place of 01-azir / 02-vex / 04-rek-sai / 06-kai-sa. All four pass `validateDeck`, every card
  with rules text is scripted or keyword-only, and 3 minutes of GPU self-play + evals with the pool had 0 errors.
- Pre-run review (before home-1):
  - Paired evals: `pairedDeals` (src/ai/selfplay/decks.ts) gives games 2j/2j+1 the same decks, seed and first
    player with seats swapped; every opponent gets the same deals. Test: tests/ai/selfplay/decks.test.ts.
  - Evals count timeouts (`timeouts` column in elo.csv) and break results down by matchup (`byMatchup` in
    eval/step-N.json). Self-play workers keep per-pairing win counts that survive restarts; `status.sh` prints deck
    win % and `--matchups` lists every pairing.
  - tests/ai/selfplay/server.test.ts uses `.venv/bin/python` when present (its 5 TS↔Python tests were always skipped
    on a machine without system numpy).
  - config/train-epyc.yaml uses the same four decks.
  - Battlefields stay `random` (CR 485.3 duel) in self-play. KNOWN ISSUE before switching to `choose`: the first
    player's private pick lives in `ex.unit.actions`, which `determinize()` copies, so the second player's search
    would see it. Resample it in determinize (with a leak test) first.
  - Stop/resume with a different worker count tested on the GPU (trainer step and deck stats carry over).
- home-1 started 2026-11-26 23:26 on the home PC (tmux session `train`: window 0 = launcher, window 1 = dashboard).
- Training dashboard: `scripts/dashboard.sh` (python/riftzero/dashboard.py + dashboard.html, stdlib server, no
  external assets, localhost only). Elo per opponent with 95% bands, losses/entropy (raw + EMA), throughput, deck
  win %, matchup matrix, latest eval by deck, eval history; table views, keyboard crosshair, light/dark. Palette is
  the validated default (3 slots, both modes). Tests: python/tests/test_dashboard.py.

## 2026-11-27 — home-1 stopped, handover to the EPYC
- home-1 stopped cleanly at 14:12 after 14 h 46 m: 14,203 games, 480k positions, 7,500 trainer steps, value loss
  0.99 → 0.335.
  - Evals at 1,500 / 3,000 / 4,500 / 6,000: 0–16 against SearchAI every time; 1, 2, 4 and 1 wins out of 16 against
    the rules bot; it beat the previous checkpoint up to step 4,500 (8–8 at 6,000).
  - Summary, evals, metrics and config are in `docs/runs/home-1/`. Checkpoints and shards stay on the home PC.
- Found at the stop: an interrupted `runs/smoke` run had left its trainer, inference server and 2 workers running
  for the whole of home-1 (about 2 cores). They were killed. CLAUDE.md now says to check `pgrep` before starting.
- Two engine errors, both Mordekaiser vs Rek'Sai: `no legal options for chooseTargets (all rolled back)`. Every
  offered target leads to a payment-failure rollback. Seeds are in `docs/runs/home-1/errors.jsonl`. Not fixed yet.

## 2026-11-27 — epyc-1 started on simulation-server
- `scripts/setup.sh` and `scripts/smoke.sh` pass on the EPYC (Ubuntu 24.04, torch 2.10.0+cu128, all smoke checks).
- The box has one RTX 3060 Ti 8 GB (sm_86, bf16 ok), not the several 5070 Tis `config/train-epyc.yaml` assumed:
  `inference.gpus` is now `[0]` (2 servers × 0.30 memory); the trainer shares that GPU.
- Throughput sweep (5 min each, trainer off, inference evals/s): 60 workers 3,967; 120 → 5,137; 192 (4 servers) →
  5,181; 240 (4 servers) → 5,191. 120 workers with the `small` model: 4,377 (GPU 39% busy). So neither SMT threads
  nor the GPU are the limit: past ~120 workers per-worker speed falls as fast as workers are added. Likely shared
  CPU resources (Zen 4c has 2 MB L3 per core; all-core clock ~2.6 of 3.1 GHz) on an allocation-heavy engine. The
  lever for more games/h on this box is engine speed (`computeChars`, `structuredClone`), not more workers.
  Workers stay at 120 (~3,700 games/h).
- Checkpoint cadence: `train.ckptEverySteps` 1000 → 250. With batch 1024, 1,000 steps ≈ 256k positions (~2 h of
  self-play on one stale net; home-1 refreshed every 32k). 250 ≈ 64k positions (~30 min). `keepCheckpoints` 100,
  `eval.everyCheckpoints` 2 → 6 (every 1,500 steps ≈ 384k positions; an eval takes about an hour).
- Checked in the home-1 data: policy loss ≈ policy entropy at every step is *not* a sign that the search target
  equals the prior. Search targets on epyc-1 shards are much sharper than uniform even from an untrained net
  (mean target entropy 0.86 vs log(options) 1.33).
- Dashboard: runs on the tailscale address (`scripts/dashboard.sh --config config/train-epyc.yaml --host
  $(tailscale ip -4)`), http://simulation-server:8050 from any tailnet device. Without `--config` it shows home-1.
- A third `no legal options for chooseTargets (all rolled back)` error (Rek'Sai vs Mordekaiser, seed 49036357,
  firstPlayer 0), about 1 in 800 games on the EPYC.

## 2026-11-27 — simulation-server crash: DIMM heat, thermal guard
- 15:28: the box hard-crashed during epyc-1 (60 min of near-full CPU load; trainer not yet started). Nothing in the
  journal; on reboot the firmware reported a fatal hardware error from the previous boot (BERT, locator `P0MC0`,
  most likely socket 0 memory controller 0). No corrected ECC errors before or since.
- The BMC event log had been full since 2026-06-29 (FAN7 drops to 0 RPM for ~3 s, ~1,750 times), so the crash was
  not logged there. Before that it recorded DDR5 sticks B1/C1/H1/I1 reaching 85 °C (critical) under load on
  2026-03-22 and 2026-05-24. Leading explanation: DIMM overheating under sustained memory-heavy load (the engine is
  allocation/clone heavy). The M.2 SSD (Micron 7450) also runs hot (83–87 °C hottest sensor at idle, never throttled).
- Temporary fix: side panel off and a fan on the DIMMs (idle DDR5 35–42 → 24–28 °C, M.2 67 → 37 °C).
- `~/hw-setup.sh` (outside the repo) cleared the SEL and added a root cron logging all temperature and fan sensors
  every minute to `/var/log/hwtemps.log`. `~/thermal-guard.sh` runs in tmux window `guard`: it stops training
  cleanly if any DDR5 ≥ 80 °C, CPU ≥ 90 °C or M.2 ≥ 78 °C (log in `~/thermal-guard.log`).
- epyc-1 restarted 15:56 at 60 workers (77 % of 120-worker throughput for about half the load), to step up while
  DIMMs stay under ~75 °C.

## 2026-11-27 — epyc-1: trainer OOM on the 8 GB card; batch 256
- The trainer crashed with CUDA out-of-memory as soon as it reached minPositions (16:24, again at 16:26): batch 1024
  with the `medium` model needs over 6.5 GB, and the two inference servers hold up to ~4 GB. Measured trainer peak
  (bf16, medium): batch 256 1.5 GB, 384 3.0 GB, 512 4.4 GB, 768 6.4 GB.
- `config/train-epyc.yaml`: batchSize 256, lr 3e-4, warmup 500 (home-1's settings), ckptEverySteps 500 (≈32k new
  positions per self-play net), eval every 12 checkpoints (≈384k positions), maxTurnsAnneal 20k→60k steps (as home-1),
  inference.memoryFraction 0.25.
- Resuming restores the optimizer/scheduler from the checkpoint, so a changed `train.lr` does not apply to a resumed
  run. epyc-1's one-step checkpoint was moved to `runs/epyc-1/ckpt.oom-2026-11-27` and the trainer started fresh
  (its 64k self-play positions were kept; none had been trained on).
- `scripts/start.sh` exports `PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True` (unless set): with variable-size
  batches the trainer had reserved 4 GB of CUDA cache for a 1.5 GB working set.
- epyc-1 runs at 120 workers again (DIMMs 52 °C at 60 workers, 58 °C at 90, with the desk fan).

## 2026-11-27 — Engine speed: 1.53x engine, 1.84x self-play (branch perf/engine)
No behaviour change: every optimisation was checked against golden traces recorded on the unmodified engine.
`tools/perf-golden.ts` / `tools/perf-golden.sh` hash, after EVERY action, the full state (sorted keys), the events,
the pending player's legal actions and both players' views (fuzz games, random decks from the whole pool, random /
chaos / bot policies), plus every recorded self-play position (factored env + Gumbel search + determinisation,
uniform evaluator). Final: 2,792 games (664 on seeds used while optimising + 2,128 on fresh seeds) all identical.
Full suite identical to main (9,403 pass; the same 18 environment failures: Playwright browsers / `sharp` not
installed on simulation-server, and the RJ#906 todo). `tools/fuzz.ts --games 1500 --seed 7`: identical on both trees
(212,700 actions, same 2 known signatures, 0 new repros), 297 s vs 419 s.
- `clone` (engine/util.ts, also used by determinize): a structuredClone-compatible deep copy for plain state data
  (undefined-valued keys kept; objects reachable by two paths stay shared — the state relies on that, e.g. a chain
  item's `choices.paid` and `choices.playEvent.paid`; anything else falls back to structuredClone). ~1.8x faster than
  structuredClone. `tools/perf-state-shape.ts` lists what the state actually contains.
- applyAction: the replay base of a new top-level action shares the (immutable) input state instead of deep-copying it
  (one deep copy per action instead of two). Relies on the documented contract that callers never mutate a state
  after passing it to the engine.
- `mayHaveGrantedAbilities` (chars.ts): exact superset test; when nothing on the board can grant or copy abilities
  (72% of meta-deck states), `grantsOf` skips evaluating statics and `activeRules` reads a per-script rule index.
- `memoInScope` (chars.ts): memoises pure reads for the rest of a read-only scope (withCharsMemo: legal enumeration,
  validation, rule checks), under the chars memo's own conditions. Used for `destinations`, the board part of
  `playRules`, `unitsAtLoc` / `allUnits`, `domainKeepScore` and `addSources` (each was recomputed many times per
  enumeration: a unit's destinations ~7 times).
- Measured A/B, alternating on the same box: self-play games 1.84x, engine-only fuzz games 1.53x. Remaining profile
  is flat (clone ~14%, then nothing above ~4%).
- epyc-1 restarted on the faster engine (18:25; schema unchanged, resumed at step 4,650). With 2 inference servers the
  workers waited on them (workers 73% CPU, servers ~125% each, Python-bound): 6,975 evals/s. `inference.serversPerGpu`
  2 → 4, `memoryFraction` 0.25 → 0.15: **8,598 evals/s (old engine ~5,100: 1.69×), ~4,370 games/h**, workers 91%,
  GPU 88% busy, 5.0 / 8 GB. The single 3060 Ti is now close to the limit, alongside the CPU.
- `tools/train-eval.ts`: evals ran all `concurrentGames` in ONE process, so the whole eval (engine + SearchAI search)
  shared one CPU core: epyc-1's first eval (step 6,000, 3 × 40 games) was still running after 2 h 20 min. It now starts
  one child process per concurrent game (`--procs`, default = concurrentGames), each playing whole seat-swapped pairs
  of the same deals, spread over the inference servers; the parent merges into the same `step-<step>.json`. Tested
  with the in-process evaluator: same format and totals; 2 processes 151 s vs 230 s for 4 games. The launcher starts
  train-eval.ts afresh per eval, so it applies from the next eval without a restart.
  - With one game per process each eval process sat at ~29% CPU (waiting on the busy inference servers); each now
    plays 3 at once (~53% CPU each, ~4.3 cores in total vs 0.85 single-process). The launcher's step-6,000 eval was
    stopped (it would have taken an estimated 5–8 h); step 12,500 was evaluated by hand with the new code and recorded
    with `riftzero.elo.record_eval` (tmux window `eval`, log `runs/epyc-1/logs/eval-manual.log`).

## 2026-11-28 — Weaponmaster reduces [C] Equip costs too (RJ#10503 reversed; branch fix/engine-bugs)

- CR 821.1.c.3's [A] is one power of any domain, not only the [A] symbol. Written out in words, the rule says: "If the
  chosen card's Equip cost does not contain 1 power of any domain, it can still be paid, but will not be reduced".
  A verified Rift Judge answer agrees: 2 power → 1, exactly 1 power → free. RJ#10503 had been overruled (ruling R-10).
  Jonathon reversed it, so the RJ answer now stands.
- `equipCostFor(..., { minusA })` (src/engine/play.ts) now removes one power symbol: [A] first, otherwise a [C] or
  domain symbol. Energy is never reduced. The effect on Equip costs (43 Equipment):
  - Equip [C] and Equip [A] become free: Soul Sword, Doran's Shield, Trinity Force, B.F. Sword and the rest.
  - Equip [1] is paid in full: Protector's Shield and Nazuman Ntofo.
  - Equip [1][C] costs [1]: Shady Spectacles, Svellsongur, Blighted Battleaxe and Skyfall of Areion.
- Tests: RJ#10503 (tests/riftjudge/r10401.test.ts) now checks the [A], [C], [1] and [1][C] cases by counting the runes
  recycled and exhausted. Ornn (tests/cards/B2/equipment.test.ts) now asserts that the [C] rune is not recycled.
  Docs updated: riftjudge/DECISIONS.md, rules-decisions.md #35, rulings.md.
- Self-play changes only at the next restart Jonathon chooses. The heuristic AIs' "never move an attached Equipment"
  rule (src/ai/core/policy.ts, src/ai/legacy/search.ts) still holds as a heuristic: moving one is now free, but it
  still just takes the Equipment from another unit.

## 2026-11-28: Ancient Henge's converted [A] pays [C] and domain power too (decision #77; branch fix/engine-bugs)

- Found in the rulings audit that followed the Weaponmaster reversal (same kind of mistake: a literal match on the [A] symbol).
- The bug was in the auto-payer and plan validation (src/engine/payment.ts `withConverter` / `validatePlan`). They let Henge's
  n [A] replace only [A] symbols, so a play whose [C] or domain symbol could be paid only through Henge was refused as
  unaffordable. Executing a payment was already right: pool [A] pays any domain (#18).
- `convertedCosts` now tries each distinct choice of n power symbols. The order is fixed, so play stays deterministic. It runs
  only when nothing pays without the converter. Test: tests/riftjudge/r6501.test.ts "RJ#7770 (decision #77)" (fails on
  the old engine).
- Ancient Henge is not in any training or meta deck, so self-play isn't affected.
- Docs: rules-decisions #77; #26 (Temporary) is marked superseded by #40, which the engine already follows.

## 2026-11-28: rulings audit follow-ups (branch fix/engine-bugs)

Four reviewers re-checked the 277 rulings that overrule Rift Judge or rest on a house reading (DECISIONS.md, its
principles, rules-decisions.md, rulings.md, plus a code sweep for literal cost-symbol matching). Two were wrong: Weaponmaster
and Ancient Henge, fixed above. Four were doubtful. Jonathon took these recommendations:
- **Volibear, Imposing (ogn-158), RJ#8279/#8448, principle 19:** "when an opponent moves" now means enemy units moving,
  whoever moves them. My Charm on their unit draws; their Charm on my unit still doesn't. Tests RJ#8279 (fails on the old
  script) and RJ#8279b.
- **Power reductions remove the hardest symbol** (rules-decisions #81): domain, then multi-domain [C], then [A]. Before,
  an [A] was removed first, so with a Deflect tax the [C] was left to pay. This affects `applyMods`, cost-mode `power`
  reductions and Weaponmaster. Test: tests/rules/payment.test.ts.
- **Blade of the Exile** (rad-150): its Equip cost "[A] or exhaust a friendly unit" is free with Weaponmaster
  (`ExtraCost.orPower`). Test: RJ#10503.
- **Heimerdinger + Seal "Add [C]"** (RJ#13153) is kept as Mind (CR 135.2.e.6: the domain of the card with the ability).
- **Queued for a ruling** (docs/rulings-queue.md): Ravenborn Tome + Mystic Reversal (RJ#1393), and row 552's pre-Radiance
  reasoning. Facebreaker (RJ#3003 vs #3021/#40) is also queued: the earlier "survivor is stunned" recommendation missed
  RJ#40, so it is unchanged. A patch for the other reading is saved.
- None of these cards are in the four training decks. The reduction order can change any play with both an [A] and a [C]
  left to pay after a discount.
- Verification: tsc clean (apart from the missing `sharp` module), and the full suite passes apart from the UI tests that
  need a browser. RJ#12455's expected payment changed from "1 F" to "1 A": the discount still covers the Deflect surcharge,
  and now the easier symbol is left. The fuzzer found one new soft signature, `2b3f08cc25`: Atakhan's optional "kill a
  friendly unit" discount is listed as playable, then rolled back ("cannot pay 10 O O O"). It fails the same way on `main`,
  so it is not from these changes. Search and self-play already mask rollbacks. Open.
- Dashboard: "Eval running" / "Next eval" tile. `tools/train-eval.ts` appends progress lines to
  `runs/<name>/eval/progress-<step>.jsonl` (start, one per finished game from every shard, done). The tile shows games
  done per opponent with an ETA from the measured pace, weighted by each opponent's measured seconds per game in the
  previous eval (best games cost about twice the others); otherwise the next eval's step (newest evaluated or pinned
  step from `ckpt/eval_step.txt` + every) and when the trainer reaches it at its last-hour step rate, plus how long the
  last eval took. Test: python/tests/test_dashboard.py.

## 2026-11-28 — epyc-1: GPU out-of-memory stopped the run (trainer and inference hardening)
- 00:50: inference server 47003 failed `cublasCreate(handle)` with `CUBLAS_STATUS_ALLOC_FAILED`. `is_oom` only matched
  "out of memory", so the batches weren't split and retried: ~3,600 self-play games and 10 of the step-18,500 eval
  games ended as errors within 40 s, and then it recovered. Errored games write no positions.
- 03:33: during the step-24,500 eval the trainer hit a CUDA OOM (256 MB, with 189 MB free; 4 servers at 1.25–1.35 GB
  each against a 1.15 GB `memoryFraction` cap) and exited. The launcher stopped the run, which stayed down until 10:03.
- Cause of the over-cap memory: the servers ran `backend.infer` on asyncio's default thread pool, which adds a thread
  whenever a reload holds the idle one. Every thread that runs a CUDA matmul creates its own cuBLAS handle and
  workspace, which the caching allocator's cap doesn't count.
- Fixes:
  - `infer_server.py`: all GPU forwards run on one dedicated thread (one cuBLAS handle per server), and `is_oom` also
    matches `STATUS_ALLOC_FAILED`.
  - `train.py`: an OOM in forward/backward skips the batch (no optimizer step, gradients cleared, cache emptied
    outside the except block, back-off of 2 s × the number in a row); it stops only after 30 in a row.
  - Tested with injected OOMs on a scratch copy of the run (real model on the GPU, real shards); new test
    `test_is_oom_covers_cublas_handle_allocation_failure`.
- Step-24,500 eval lost. On resume the launcher evaluates the newest checkpoint (27,956) straight away.

## 2026-11-28 — Trainer: held-out loss, config wins on resume, reuse rebase
- Why: on epyc-1 the value head memorises games. Value MSE is 0.435 on positions already trained on but 0.80 on fresh
  games (checkpoint 38,000, 4,000 positions each). The logged training loss (0.40) gave a far rosier picture.
- `train.holdoutEvery` (default 50): one new shard file in N, chosen by a hash of its name, never enters the replay
  window. Whole files are held out, since positions of one game share z. Files from before a resume are never held
  out. At each checkpoint the trainer scores the newest 4,096 held-out positions and logs `held_v_mse`,
  `held_v_corr` and `held_pi_ce`. The dashboard's value and policy charts draw them as a second, "held-out games"
  line.
- On resume, `train.lr` and `train.weightDecay` from the config override the checkpoint's optimizer state (they used to
  be silently ignored).
- `maxSampleReuse` changes apply going forward: the budget counts from where the setting changed (`state.reuse_s0`).
  Lowering 4 → 2 used to leave the trainer idle until positions caught up (~13 h on epyc-1). The logged `reuse` is
  the governed ratio.
- Tested on a scratch copy of epyc-1, on CPU: both change messages printed, held-out scoring ran each checkpoint, and
  the warmup lr followed the new base lr. New test `test_replay_window_holds_out_whole_files_never_trained_on`;
  python suite 30 passed.

## 2026-11-28 — epyc-1: maxSampleReuse 4 → 1.5 (offline A/B), checkpoints every 250 steps
- Offline A/B: fresh medium nets trained on the same 162k epyc-1 positions, scored on 49k positions from 150 newer
  shard files the nets never saw. Held-out value MSE against the number of passes over the data (current settings):
  0.701 at 0.8 passes, **0.663 at 1.6**, 0.690 at 2.0, 0.742 at 3.2, 0.772 at 4.0. At 4.0 the train/held-out gap
  (0.422 / 0.772) reproduces the live run's (0.435 / 0.80).
  - Weight decay 0.03 changed nothing (0.772 at 4.0).
  - The small model reached the same best (0.666) with a worse policy (held-out CE 1.29–1.30 vs 1.27–1.28).
  - Script `~/perf/vexp/vexp.py`.
- `maxSampleReuse` 4 → 1.5. To keep ~16 min per self-play net and ~3 h between evals, `ckptEverySteps` 500 → 250
  (evals every 3,000 steps).
- Restarted 16:42 at step 44,532 ("maxSampleReuse ? -> 1.5: reuse budget restarts from here").
## 2026-11-28 — Self-play opponent pool: fixed opponents mixed into training games (branch feat/opponent-pool)
- Why: on epyc-1 the eval score against the rules bot fell 40% → 27.5% → 17.5% while the net kept beating its own
  previous checkpoints. That is self-play forgetting (AlphaStar: naive self-play gets a high Elo but a low minimum win
  rate against other opponents; a league fixed it).
- Config `selfplay.opponents` (resolved.json `opponents`): `weights` over `self`, `best`, `bot`, `searchai`, plus
  `searchAiOptions` (SearchAI options, same shape as `eval.searchAi`). Weights are normalised; a missing `self` takes
  what the others leave of 1.0 (`--set selfplay.opponents.weights.bot=0.1` = 10% bot games). Unknown kinds,
  negative weights or a zero total are rejected (`config.py opponent_weights`, mirrored by `config.ts
  opponentWeights`). The launch log and each worker log print the mix. **Default: self only, unchanged behaviour.**
  `config/*.yaml` carry it as a commented-out example; the live epyc-1 config is not changed.
- `src/ai/selfplay/opponents.ts`: per game the worker draws the kind from its seeded rng (`drawOpponent`; with one
  weighted kind nothing is drawn, so the rng stream and every game are exactly as before), and for a fixed opponent
  the net's seat (random). `playTrainingGame` is now the worker's game:
  - `best`: `SearchAgent` on inference slot 1 (`best.pt`; latest until the first eval) with the self-play search
    config, root noise and playout-cap randomisation (new `SearchAgent` option `playoutCap`; without it a
    non-recording agent searched every decision with `fullSims`), recording nothing.
  - `bot`: `EngineBotAgent` over the engine's `chooseAction`; `searchai`: `EngineBotAgent` over
    `new SearchAI({ seed: <game seed>, ...searchAiOptions })`, both as in tools/train-eval.ts.
  - Only the net's decisions are recorded; `assignOutcome` scores each position from its actor, which is always the
    net, so z is from the net's side. Caps, forced moves and rollback masking are playGame's, unchanged.
- Worker stats: games vs fixed opponents count in games / positions / timeouts / errors (new counter `vsFixed`) but
  not in `seat0Wins` / `seat1Wins` / `draws` / `matchups`, which stay self-play only (the deck win-rate chart and
  matrix say "both sides the same net"). Each such game appends
  `{t (Unix s), opp, seat, result: win|loss|draw|timeout|error, turns, ms}` to `workers/wNNN-opponents.jsonl`;
  error log lines name the opponent.
- `status.py opponent_stats` (read backwards from each file's end, stopping at 24 h) → `scripts/status.sh` lines and
  a dashboard panel "Training games vs fixed opponents": per opponent, last 6 h and last 24 h, win rate (draws and
  timeouts count half, like the eval score; errors left out) with a 95% Wilson range (dot + range bar on a 0–100%
  axis, 50% line), W-L-D, games, timeouts, errors and turns per game, plus the configured shares. `elo.py` got the
  shared `wilson()` (elo_interval now uses it; same numbers).
- `tools/perf-golden.ts` self-play traces now run through `drawOpponent` + `playTrainingGame` with the default
  config, so the golden hashes pin "no opponents = old behaviour": baseline recorded on eaeee8f, then
  `tools/perf-golden.sh check`: **OK: all 664 hashes match**.
- Tests: `tests/ai/selfplay/opponents.test.ts` (weights rules; `{self: 1}` draws no random number and plays
  byte-identical positions to the old SearchAgent + playGame + assignOutcome path; draws deterministic per seed and
  matching the weights; bot / searchai / best games record only the net's positions with z of the right sign and
  replay identically from the same seed; netResult). Python: `test_opponent_stats_windows_score_and_interval`,
  `test_collect_includes_opponents`, `test_opponent_weights_resolution`. tests/ai/selfplay 24/24, python 33 passed.
  End to end: mock smoke (`riftzero.smoke --backend mock`) with weights 25/25/25/25 in a scratch run dir: all
  checks passed, 59 games of which 45 vs fixed opponents, 0 errors, status and dashboard show them.
- Cost (CPU only: engine + search + encoding, uniform in-process evaluator, epyc-1 search 96/24 sims, same deals per
  kind, 12 games each, one process per kind; the uniform net loses fast to the engine bots, so those games are short):

  | opponent | CPU s / game | turns | net positions / game | CPU s / position |
  |---|---|---|---|---|
  | self | 55.7 | 19.3 | 30.6 | 1.82 |
  | best | 55.5 | 19.3 | 13.6 | 4.08 |
  | bot | 14.8 | 11.8 | 7.8 | 1.88 |
  | searchai (default options) | 16.5 | 11.8 | 7.4 | 2.22 |

  A bot decision is nearly free and SearchAI's adds about 20% per position; a `best` game costs a self-play game but
  yields under half the positions (2.2× per position), plus GPU work on slot 1. The 85/5/5/5 mix costs about 3% more
  CPU per position than pure self-play. (best and self ran identical games here: with a uniform evaluator the slot
  doesn't matter and both draw the rng in the same order.)

## 2026-11-28 — RiftAtlas public-replay collector (branch feat/riftatlas-collector)
- Why: the RiftAtlas operator agreed, by email to Jonathon on 2026-11-28, to a low-rate script on his own account
  that collects new public replays every few hours for personal practice-partner training. The conditions are that
  names stay stripped, nothing is redistributed, and the request rate stays conservative. The quote and how each
  condition is met are in `docs/data-sources.md`, together with Riot's rule against publishing or retaining
  metagame-defining data.
- `tools/riftatlas/collect.py` (stdlib only).
  - **Requests per run:** one `publicReplays:list` (`sort: "new"`), then at most 20 new public replays
    (`--max`). Requests are at least 5 s apart (default 8 s). A run refuses to start within 2 h of the last one,
    and a lock prevents overlapping runs.
  - **Errors and back-off:** the first 401/403/429/5xx, network error or unexpected status stops the run.
    429/5xx/network errors set a back-off of 6 h, doubling to 48 h, or the server's `Retry-After` if longer.
  - **Credentials:** a 10-minute JWT in `~/.config/riftatlas/token`, or a session cookie in
    `~/.config/riftatlas/session` that mints a fresh JWT with one `POST https://auth.riftatlas.com/api/auth/token`
    per run. Both files must be mode 600. Neither the cookie nor the token is ever logged.
  - **Output:** anonymised node-graph replays, gzipped, in `~/riftatlas-replays/replays/<id>.json.gz` (mode 700/600;
    a data dir inside the repo is refused), plus `state.json` with collected, skipped and failed ids and a
    name-free outcome per replay.
  - **Runner:** `scripts/riftatlas-collect.sh`. The doc has a systemd user timer and a cron line for every 4 h;
    neither is installed.
- `tools/riftatlas/anonymise.py` works on the node graph (`[type, body]` nodes, `{"r": i}` references).
  - **Names:** display names become `P0`/`P1` by seat in player objects, name fields, log text and every other
    free-text string, as whole names, case-insensitively.
  - **Ids:** `plr_` ids become `seat0`/`seat1` everywhere, including keys and embedded ids; any other `plr_` id
    becomes `anon<N>`.
  - **Dropped:** `viewerPlayerId` (replaced by `perspectiveSeat`), `identity`, board settings, comments, views,
    share links, and email/avatar/profile/account fields.
  - **Protected:** card names, decklist lines and enum fields, so a player called "Stupefy", "Kai" or "base"
    leaves the cards and zones alone.
  - **Verification:** `verify()` re-parses the bytes to be written and refuses them if any original id, any
    `plr_` string, a name outside a protected card name (also URL-encoded), or a dropped key survives.
  - **Outcome:** `extract_outcome()` takes `gameOutcome.winnerPlayerIds` first, then a unique score ≥ 8, then the
    other side of a final concession. A concession is not always a loss: in two samples the winner leaves after
    reaching 8.
  - **Size:** 22–57 KB gzipped per replay.
- Endpoints and auth were read from the site's JS bundle; no API request was made while building this:
  - list: `POST https://data.riftatlas-workers.com/rpc/publicReplays:list`, `text/plain` body
    `{"args":{...},"token":JWT}`, returning an array with no cursor;
  - replay: `GET https://data.riftatlas-workers.com/api/public-replays/<id>?locale=en` with a Bearer token and
    `accept: application/vnd.riftatlas.replay+json;version=2`;
  - the JWT comes from RiftAtlas's own auth service and keeps the Clerk issuer (RS256, aud `riftatlas`, 600 s).
- Replay frames contain both players' hands and deck order. Training use must go through the acting player's view
  (see the doc).
- `.gitignore`: `riftatlas-replays/`, `replays-incoming/`, `riftatlas-replay-*.json`, `*.riftatlas.json*`.
- Tests: `python/tests/test_riftatlas.py`, 39 tests.
  - Decoding is checked against the reference decode. Anonymisation of the five samples (kept outside the repo,
    skipped when absent) and of a synthetic replay with the awkward names is checked by an independent leak check.
  - The verifier's catches are tampered in deliberately. Outcomes, including the fallbacks, are checked.
  - The collector's skip/cap/spacing, 429/5xx/401/403/network back-off, 404/202, permissions, expiry, the
    session-cookie refresh and the in-repo refusal run against a fake HTTP layer.
- First live run (2026-11-28, supervised, 3 runs, 10 requests in total): minting a token from the session cookie works;
  the list and the replay fetch need the page's `Origin` (403 `origin_required` without it); replays are served
  by `realtime.riftatlas-workers.com` (the data host answers 404). `publicReplays:list` "new" returns 50 entries.
  First replay saved: 142 frames, 36 KB gzipped; a scan found no `plr_` ids, no viewer id and no email addresses.

## 2026-11-28 — Dashboard tidy: honest numbers first (branch feat/dashboard-tidy)
- Why: the value head memorises games, so the training value loss (~0.40, and lower again since the 0.75 z + 0.25 q
  target) flattered the net. The held-out loss is the honest number. The Elo against "best" zig-zags because "best"
  moves with every eval. Near-term progress is judged by the win rate against the rules bot.
- **Tiles.**
  - The hero tile is now **Win rate vs rules bot**: the training games against the bot over the last 24 h (rate,
    95% Wilson range, W-L-D, n, plus the last 6 h) next to the latest eval against the bot (score, W-L-D, 95%
    range, previous eval).
  - Elo vs SearchAI is now a normal tile.
  - **Value loss, unseen games** replaces the training value-loss tile: the newest `held_v_mse` with its
    correlation, the step, the previous measurement, "floor ≈ 0.67", and the smoothed training loss for contrast.
    When `train.valueTargetQ` > 0 (read from the run's config.json), the tile and the value chart's caption say
    the training loss is against the blended target from step N, so it can't be compared across that step. N is
    the newest events.jsonl line whose label says "value target".
  - New **Health (thermal guard)** tile, from `~/thermal-guard.log`; the path can be changed with `--thermal-log`.
    It shows DDR5 / CPU / NVMe °C, coloured against the guard's limits (80 / 90 / 78 °C, amber within 5 °C).
    It says "guard running" while the newest line is under 3 minutes old; otherwise it warns "thermal guard not
    running / sensors stale", which also goes in the banner while the run is running. The guard's WARNING and
    LIMIT CROSSED lines show too. With no log, the tile says "No thermal guard log".
- **Charts.**
  - The Elo chart shows only the fixed opponents (bot, SearchAI).
  - The new strip **Beats previous checkpoint?** plots each eval's score against "best" as a win % with its 95%
    range (a dot with a range bar, not joined by a line) and a 50% line. The tooltip names the checkpoint it
    played (`best_step` from elo.csv).
  - The value chart has a reference line at 0.67, "floor (outcome randomness)". Its lines are now named "unseen
    games" and "training", with a legend that says which one is honest. The 0.9 day-1 target is gone.
  - Each chart has a one-line "How to read this" caption.
- **Change markers.** `runs/<name>/events.jsonl` holds lines of `{t, step, label, kind: change|incident}`. Each line
  becomes a numbered dashed marker on the step charts (Elo, beats-previous, value and policy loss, entropy).
  Incidents are red. Labels are cut to fit, and the full text is in the tooltip. The eval charts widen their step
  axis to show changes made since the last eval. A new "Changes" table lists all the lines. A missing or empty file
  means no markers. The format and an append one-liner are in TRAINING.md (section 4).
- **Layout.**
  - The training games vs fixed opponents panel now comes right under the Elo chart.
  - The self-play deck win rates and the matchup matrix are in a collapsed "Details" section at the bottom. Its
    chart is redrawn when it's opened, because it has no width while closed.
  - The tile grid is a 2-row hero plus 4 × 2 tiles.
- **Server.** `dashboard.py` adds `read_events`, `read_health`, `value_summary`, `bot_summary` and per-eval `scoreLo`
  / `scoreHi` / `bestStep`. The new /api/data keys are `events`, `health`, `valueSummary` and `botSummary`. The page
  still has no external assets.
- **Tests.** `python/tests/test_dashboard.py` adds four tests:
  - events: sorting, tolerance of bad lines, unknown kind
  - health: fresh, stale guard, stale sensors with the guard's WARNING, levels, blank or 0 sensors, missing file
  - held-out tile data, including valueTargetQ and the step it started
  - bot hero data and the previous-checkpoint score ranges

  Python suite: 75 passed, 1 skipped.
- **Render check.**
  - Served from the live epyc-1 run on 127.0.0.1:8077; /api/data had every new field.
  - The page script ran under Node with a DOM stub against that JSON, an empty run and a stale-guard variant, at
    1300 px and 306 px, with Details open and closed: no errors, no NaN or undefined.
  - Headless Firefox screenshots (desktop and phone) checked by eye.

## 2026-11-28 (late): epyc-1 deploy of the engine fixes and two measurement changes

- The step-49,000 eval showed today's training changes are working:

  | Opponent | Step 45,875 | Step 49,000 |
  |---|---|---|
  | SearchAI | 2–38 | 7–33 |
  | previous best | 19–21 | 28–12 (+143 Elo) |
  | rules bot | 12–28 | 16–24 |

  Training games vs the bot rose from 18% to ~29%. No training settings change.
- Deployed at the restart: branch fix/engine-bugs (Evelynn, Weaponmaster [C], Ancient Henge, Volibear, power-reduction
  order, Blade of the Exile). The schema is unchanged, so training resumes from the checkpoint.
- Measurement only:
  - `eval.gamesByOpponent: { bot: 120 }` (tools/train-eval.ts; the dashboard's "Next eval" tile counts per opponent).
  - `train.holdoutFreeze` + `holdoutKeep: 16384`: the unseen-games set fills once (runs/epyc-1/holdout/, ~5-6 h), then
    stays fixed and reloads on restart, so the value-loss readings are comparable. Test:
    test_frozen_holdout_fills_once_then_never_changes_and_reloads.

## 2026-11-29 (night): self-play move filter, held-out fixes, epyc-2

Prompted by an independent review of the training pipeline (reports/Fable training pipeline review.md, not in git).

- **The net was starving itself of mana.** Self-play offered the bare rune abilities (950 exhaust: Add [1], 951
  recycle: Add [C]) as ordinary options. They were 50% of all options and took 20% of the policy target, and the net
  kept ~3 runes in play against the rules bot's 5–7. SearchAI, the rules bot and the coach all filter them (`isMana`).
  - `env.hideRuneActions` (FactoredEnv, src/ai/selfplay/factored-env.ts): hides them whenever another option remains.
    Payments already exhaust a rune before recycling it (rules-decisions #65), so no legal line is lost in the current
    pool. ~39% of searched decisions ("pass, or tap a rune") become forced moves, which the game loop already skips.
  - The trainer hides the same options in older shards (`hide_option_rows`, python/riftzero/dataset.py): out of
    `action_mask`, target renormalised over the rest.
  - `env.autoPassOwnChain` (SearchAI's rule: pass when your own item is on top of the chain) is built but **off**: the
    review found a real response in 35% of those windows, and stacking a reaction on your own spell can be correct.
  - docs/ai/selfplay-action-filters.md lists the cards outside the pool that would need a standalone rune action
    (Ekko, Acceleration Gate, Vengeance "4 or fewer runes" cards, …). Workers warn at start-up if a pool deck has one
    (`RUNE_SENSITIVE_CARDS`, src/ai/selfplay/decks.ts).
  - Python defaults: `env.hideRuneActions: true`, `env.autoPassOwnChain: false`. The FactoredEnv constructor default
    stays off, so tests and tools/perf-golden are unchanged.
  - tools/train-eval.ts: `--env '<json>'` overrides env settings for an A/B; `--scratch <dir>` keeps progress and
    child outputs out of the run's eval folder.
  - Tests: tests/ai/selfplay/filters.test.ts; python test_hide_option_rows_masks_rune_options_and_renormalises.
- **Held-out fixes.**
  - Bug (from 2026-11-28): after a trainer restart the frozen held-out files were loaded into the training window,
    because `is_holdout` exempted every `preseen` name. Files copied into `holdout/` are now always held out. It never
    triggered on epyc-1 (no restart after the set started). Tests: the frozen test now checks `refresh()` after a
    restart; test_frozen_holdout_restart_before_freeze_keeps_held_files_out.
  - `train.holdoutAfterPositions`: hold files out only after this many new positions. The first shards after a start
    are the shortest games (held-out MSE read 0.51 → 0.76 as the set grew, at both epyc-1 restarts).
    Test: test_holdout_after_skips_the_first_files_after_start.
  - The trainer now logs held-out value correlation and MSE by game stage (turns 0–4, 4–8, 8–12, 12+;
    `held_v_corr_t0_4`, … in metrics.jsonl). The single number hid an early game with almost no signal (corr 0.14 at
    turns 0–4 on epyc-1's frozen set).
- **epyc-1 → epyc-2** (config/train-epyc-2.yaml): same settings, filter on, `initFrom` epyc-1's last checkpoint, new
  buffer and held-out set. epyc-1's last eval (step 50,684): rules bot 67–53 (55.8%, first time above 50%),
  SearchAI 5–35, previous best 30–10.
- **Supervised start (experiment, not used by epyc-2).** tools/gen-bot-games.ts records rules-bot and SearchAI games
  in the shard format (one-hot policy on the bot's move, z, q = 0; ~99% of decisions recorded; bot game ~0.6 s,
  SearchAI ~4 s). config/pretrain-bot.yaml + scripts/pretrain-bot.sh run generators and the trainer on one box (home
  PC). docs/ai/supervised-start.md: what it answers, the imitation risk, how to compare. Test:
  tests/ai/selfplay/gen-bot-games.test.ts. Smoke-tested end to end on CPU (generator → schema → 30 trainer steps).
- **Search sanity matches.** tools/train-eval.ts: `--slot best` (play the best-slot weights, so a side experiment
  doesn't depend on the launcher re-pinning eval.pt), `--mine-sims N`, and opponents `net:N` (the same weights with
  N simulations) and `raw` (`net:0`, the policy's top move: with 0 simulations the Gumbel root picks the top logit).
- `search.fastNoise` (default true = unchanged): false plays fast, unrecorded searches without exploration noise
  (KataGo's playout-cap setup); full searches keep it. Test in tests/ai/selfplay/filters.test.ts.
- Behaviour telemetry: worker stats gain `runesByTurn[opponentKind][turnsTaken] = [my runes, opponent's runes, n]` at
  the net's recorded decisions on its own turn; tools/runes-by-turn.py prints the same table from a run's newest
  shards. First epyc-2 shards (02:35): the net's runes in play by its own turns 1–7 went from 3.0 2.9 2.8 2.8 2.6 2.6
  2.4 (epyc-1) to 4.2 5.1 5.9 6.8 7.4 8.1 8.7 with the filter, same weights.
- **A/B of the rune filter, no retraining** (epyc-1's final weights = epyc-2 step 0, the same 120 paired deals vs the
  rules bot, tools/train-eval.ts `--env`): filter off 72–48 (60.0%), filter on **98–22 (81.7%)**, about +190 Elo
  against the bot from the action space alone.
- **Fast-move test** (same weights, both sides noise-free, 100 paired deals): 8 simulations vs 24 scored 30–70
  (30%), below the 45% bar agreed with Jonathon, so `fastSims` stays 24 and `fastNoise` stays on. More simulations
  clearly buy strength at this level.
- **Search vs raw policy** (epyc-2 step 0, 100 paired deals, both noise-free): 96 simulations beat the raw policy
  (top prior, no search) **89–11**. The search is a strong improvement step over the net, so self-play has
  something to learn from (the review's "does search beat the policy" check).
- **192 vs 96 simulations** (same weights, 100 paired deals): 60–40, about +70 Elo for doubling. With 8 vs 24 (30%)
  and 96 vs raw (89%): more search keeps helping, with diminishing returns.
- **epyc-2 step 1,500 eval** (~4.5 h of clean self-play after initFrom): rules bot **101–19 (84.2%, +287 Elo)**,
  SearchAI **19–21 (47.5%, −17 Elo)**, previous best 19–21. epyc-1's last: bot 55.8%, SearchAI 5–35. Held-out value
  (partial set, 5.5k positions): MSE 0.66, corr 0.60; by stage 0.33 / 0.46 / 0.62 / 0.73.
- **epyc-2 step 3,000 eval**: rules bot **104–16 (86.7%, +321 Elo)**, SearchAI **26–14 (65%, +105 Elo)** — the first
  winning record against SearchAI — and 19–21 against step 1,500. Held-out (9.4k positions): MSE 0.63, corr 0.62; by
  stage 0.33 / 0.50 / 0.65 / 0.72.
- **Coach adapter on the training env** (src/ai/selfplay/nn-evaluator.ts, review finding). NNCoach used the raw engine
  env: its option rows lacked the `sub:*` features every training row carries, and it offered the bare rune abilities
  self-play now hides. It now uses FactoredEnv with the training filters (`TRAINING_FILTERS`). Candidates are
  factored options (`{ id, label, action? }`); `analyseDecision` follows the best option through any sub-choices to a
  complete engine Action, with each step's ranking. No callers yet (CLAUDE.md next step 3 wires it into the coach).
  Tests: tests/ai/selfplay/nn-coach.test.ts (same options as self-play, no rune abilities, 155 bot-game positions and
  a forced multi-step case all complete as legal actions).
- **Search-target test-retest** (tools/target-retest.ts; review candidate 3). 200 bot-game positions, 96 simulations
  with self-play noise, each searched twice with different seeds, best-slot weights (step 3,000):

  | cScale | target moves off prior (KL, bits) | top move differs from prior | same top move both runs | run-to-run JS (bits) | signal/noise |
  |---|---|---|---|---|---|
  | 1.0 | 0.93 | 42.5% | 71% | 0.174 | 5.4 |
  | 0.5 | 0.67 | 38% | 74% | 0.110 | 6.0 |
  | 0.3 | 0.45 | 33% | 75.5% | 0.082 | 5.5 |
  | 0.1 | 0.12 | 22% | 81% | 0.021 | 5.8 |

  Lowering cScale shrinks noise and signal together: signal/noise is flat (~5–6), so the targets are not mostly
  noise, and lower cScale only makes softer, smaller steps. **cScale stays 1.0.**
- **epyc-2 step 4,500 eval**: SearchAI 27–13 (67.5%, +124 Elo), rules bot 101–19 (84.2%), 18–22 against step 3,000.
  Held-out (12.5k positions): MSE 0.63, corr 0.62; by stage 0.33 / 0.51 / 0.63 / 0.73.
- scripts/pretrain-bot.sh now generates SearchAI-vs-SearchAI games only (`MIX=` overrides). The first mix was 60%
  rules-bot games for volume, but the net already beats the bot ~85%; imitating it would teach weaker habits.
- scripts/pretrain-bot.sh `--overnight`: pre-flight checks (nothing else training, RAM, disk, generator test, CUDA),
  then a tmux session that stops itself after `HOURS` (default 10), saves a trainer checkpoint and writes
  runs/pretrain-bot/summary.txt (games, steps, held-out value by game stage next to epyc-2's).
- **epyc-2 step 6,000 eval**: rules bot 108–12 (90%), SearchAI 24–16 (60%), 21–19 against step 4,500. SearchAI
  65 / 67.5 / 60% and held-out corr ~0.62 over the last three evals: a plateau after the filter's jump.
- **epyc-2 restart at step ~7,200**: `search.fullSims` 96 → 160 for recorded moves (better targets: 192 vs 96 sims
  played 60–40); `evalSearch.fullSims` stays 96 so evals stay comparable. Expected ~2,900 games/h (was 4,025). Also
  picks up eval SearchAI 80 / best 20 games. Revert if the next two evals and held-out value don't improve.
- **epyc-2 step 7,235 eval** (the baseline for the fullSims change: trained at 96 sims, first eval with 80 SearchAI
  games): rules bot 111–9 (92.5%), SearchAI 47–33 (58.75%, ±11), 13–7 against step 6,000. Held-out (frozen, 16,333
  positions) corr 0.61; by stage 0.36 / 0.49 / 0.62 / 0.74. After the restart: 78.6k positions/h (was 110.8k, −29%),
  ~460 steps/h.
- **Fable status review** (reports/Fable review status and plans 2026-11-29.md, not in git). Main points, checked:
  the training games against SearchAI (~185/h, `workers/w*-opponents.jsonl`) rose 33% → 43% over epyc-2
  (+6.9 Elo/h, z 4.7), so the "plateau" was eval noise: evals step 3,000–7,235 pool to 62% ± 7 and fit either. Eval
  deals were seeded by the step, so every eval drew a different matchup mix. The cScale test-retest could not fail
  (signal and noise both scale with cScale), so cScale is untested, not settled. `fastNoise: false` at 24 sims was
  never tested (the 8-vs-24 test was the 8-sim, no-noise variant).
- `tools/opp-trend.py`: win rate of the training games against SearchAI / bot / best per time bin, with a logistic
  trend (Elo/h, z), overall and `--since` a change. The main progress measure from now on; evals are the check.
- Eval: `eval.dealSeed` set means every eval plays the same deals (paired comparison between checkpoints); each
  step-*.json now also has `perGame` (deal index, result from the net's side, turns). Test in test_review_fixes.py.
- **epyc-2 restart (~19:30, step ~9,600)**: `search.fullSims` back to 96 (the 160 test could not give an answer: a 1–3
  point effect against ±11 per eval, its search values predicted results no better, −29% games/h), `eval.dealSeed: 1`.
- `scripts/sims-match.sh` + `tools/make-sims-bundle.sh`: the net at several search budgets (default 96/200/400/800)
  vs SearchAI on the same fixed deals, on another machine, from a one-checkpoint bundle (Fable review finding 3).
  Handoff for the home PC tonight: docs/runs/home-sims-match-2026-11-29.md (replaces the supervised start).
- **epyc-2 step 9,751 eval** (first on the fixed deals, `eval.dealSeed: 1`; trained 160 sims from step 7,235):
  SearchAI 58–22 (72.5%, ±10), rules bot 108–12 (90%), 8–12 against step 8,750. Different deals from every earlier
  eval, so the jump from 59% is partly the matchup mix; later evals compare to this one deal by deal. Training games
  vs SearchAI (opp-trend): 33 / 34 / 41 / 43 / 46% per 4-hour bin, +6.5 Elo/h (z 5.8).
- **epyc-2 step 11,500 eval** (same fixed deals as step 9,751): SearchAI 58–22 (72.5%; deal by deal vs step 9,751:
  +14 / −14), rules bot 112–8 (93.3%), 10–10 against step 9,751. Training games vs SearchAI since the 19:33 restart:
  46.5% over 832 games, flat (−0.4 Elo/h); whole run +5.9 Elo/h (z 6.6). Held-out corr by stage 0.35 / 0.52 / 0.62 /
  0.75. Replay window full (2.0M positions) from about step 12,000.
- **epyc-2 step 13,000 eval** (same fixed deals): SearchAI 57–23 (71.3%; deal by deal vs step 11,500: +15 / −16),
  rules bot 110–10 (91.7%), 8–12 against step 11,500. No measurable change in the eval over 3,250 steps. Training
  games vs SearchAI recovered after the 19:33 restart: 47% then 50% per 4-hour bin, +5.6 Elo/h since the restart
  (z 1.1, weak); whole run +6.3 Elo/h (z 8.3). The eval (80 games, ±10 points) can't resolve gains this size.
- **epyc-2 step 14,500 eval** (same fixed deals): SearchAI 61–19 (76.3%, best so far; deal by deal vs step 13,000:
  +11 / −7), rules bot 107–13 (89.2%), 11–9 against step 13,000. Training games vs SearchAI: 54% in the latest
  4-hour bin; +6.5 Elo/h since the 19:33 restart (z 2.1), +6.3 Elo/h over the run (z 9.8). Still climbing, not plateaued.
- **epyc-2 step 16,000 eval** (same fixed deals): SearchAI 58–22 (72.5%; deal by deal vs step 14,500: +7 / −10),
  rules bot 112–8 (93.3%), 9–11 against step 14,500. Evals since step 9,751 sit at 71–76%, within their ±10 noise.
  Training games vs SearchAI: 54%, then 55% (partial bin); +6.0 Elo/h since the restart (z 2.7), +6.2 over the run.
- **epyc-2 step 17,500 eval** (same fixed deals): SearchAI 62–18 (77.5%, best so far; deal by deal vs step 16,000:
  +14 / −10), rules bot 111–9 (92.5%), 12–8 against step 16,000. The six evals on these deals (steps 9,751–17,500):
  58, 58, 57, 61, 58, 62 of 80; first three 72.1%, last three 75.4%, consistent with the slow training-game climb.
- **epyc-2 step 19,000 eval** (same fixed deals): SearchAI 62–18 (77.5%; deal by deal vs step 17,500: +11 / −11),
  rules bot 111–9, 11–9 against step 17,500. Training games vs SearchAI per 4-hour bin: 54, 56, 58% (partial);
  +5.4 Elo/h since the 19:33 restart (z 4.0), +6.0 over the run (z 13.1).
- **epyc-2 step 20,500 eval** (same fixed deals): SearchAI 63–17 (78.8%, best so far; deal by deal vs step 19,000:
  +10 / −9), rules bot 114–6 (95%), 9–11 against step 19,000. Training games vs SearchAI per 4-hour bin: 56, 61%;
  +6.2 Elo/h since the 19:33 restart (z 5.6), +6.2 over the run (z 14.7).
- **epyc-2 step 22,000 eval** (same fixed deals): SearchAI 61–19 (76.3%; deal by deal vs step 20,500: +9 / −11),
  rules bot 111–9, 7–13 against step 20,500 (the previous-checkpoint matches since step 8,750 total 85–95, 47%: noise).
  Training games vs SearchAI per 4-hour bin: 61, 61%; +5.8 Elo/h since the restart (z 6.3).
- **Root-candidate match** (home PC 2026-11-30, `docs/runs/home-considered-match-2026-11-30.md`; step 9,751 vs
  SearchAI, the same 100 deals): 32 sims 54% (vs 96 sims +8 / −19, p 0.05: the website default gives up about 11
  points); 32m4 61% (+23/−16 vs 32, p 0.34), 32m8 48% (+11/−17, p 0.35), 96m4 69% (+15/−11, p 0.56), 96m8 71%
  (+20/−14, p 0.39), 400m8 77% (+12/−8, p 0.50). No candidate count is a measurable change; all variant rows
  pooled +81/−66 (p 0.25). Search settings stay as they are. Resolving a ~5-point effect would need ~500 paired deals.
- **Search-budget match** (home PC, night of 2026-11-29; `scripts/sims-match.sh`, net step 9,751 vs SearchAI, 100
  seat-swapped deals on `eval.dealSeed` 1): 96 sims 65–35, 200 sims 67–33, 400 sims 73–27, 800 sims 83–17. Deal by
  deal vs 96 sims: +13/−11 (p 0.84), +15/−7 (p 0.13), +24/−6 (p 0.0014, exact sign test). Only 800 sims is a real
  gain: about +18 points, roughly 55 Elo per doubling of sims with no sign of diminishing returns (the per-step
  increments are within noise). 96-sim row consistent with the EPYC evals on the same deals (z 1.1). Reviewed by
  Claude and Fable independently; same conclusions. Found while reviewing: with `maxConsidered` 16, sequential
  halving gives each first-round candidate 1 simulation at 96 sims (8 of the 96 are unused) and uses half of a 32-sim
  budget on that first round (`src/ai/selfplay/mcts.ts:206-218`). Next: test `maxConsidered` 8 at 96 and 4–8 at 32 sims
  on the same deals; set the coach to 800 sims; keep training at 96.
- **`scripts/sims-match.sh`: `NmM` budgets** (N sims with `maxConsidered` M), via a new `tools/train-eval.ts`
  option `--mine-considered M`, which changes only the net's search; the default is unchanged. A plain row is compared deal by deal
  with the 96-sim row, an `NmM` row with the plain N row. Tested here on a small 8 / 8m4 / 8m2 match. Handoff:
  `docs/runs/home-considered-match-2026-11-30.md` (32, 96m8, 32m8, 32m4, 96m4, 400m8 on step 9,751's deals).
- **Win% calibration for the net** (branch `feat/nn-coach`; `tools/calibrate-nn.py`, `python/riftzero/calibration.py`,
  `src/ai/coach/nn-calibration.ts`, `data/nn-calibration.json`; write-up `docs/ai/nn-calibration.md`). Fitted for
  epyc-2 step 19,250 on 2,807 self-play games the checkpoint was not trained on (shards its trainer had not loaded),
  half to fit and half to test, split by game, per turn bucket (0–3, 4–7, 8–11, 12+).
  - Value head: a raw 75% won 62%. `sigmoid(a + b·logit)` with a −0.12 … −0.32 and b 0.73 … 0.77 takes the test Brier
    from 0.1570 to 0.1528 and log loss from 0.4706 to 0.4588 (mean predicted 57.1% → 52.5%, actual 52.6%). On the
    frozen held-out set: log loss 0.4451 → 0.4391.
  - Search value (self-play's 96 simulations): already honest (worst bin 2.9 points off) and better than the
    calibrated head (Brier 0.1436 against 0.1528), so it is left as it is. The coach should show the search value;
    the head only where there is no search. The coach's own 800-simulation value has not been measured:
    `tools/record-search-values.ts` records the data for that (tested with a stand-in evaluator only).
  - Turns 0–3: the two decks and who goes first predict as well as the net (Brier 0.2245 against 0.2251).
  - The loader refuses a calibration fitted for another schema hash. Nothing calls it yet (the coach wiring is next).
  - Tests: python/tests/test_calibration.py (15), tests/ai/coach/nn-calibration.test.ts (6),
    tests/ai/selfplay/record-search-values.test.ts (2).

## 2026-11-30 — Coach: the trained net as the evaluator (branch feat/nn-coach)

CLAUDE.md next step 3. The hand-tuned evaluation stays the default; with `--net` or `--server` a review's numbers come
from the network's search. Write-up, options and limits: `docs/agents/coach.md`; sample: `docs/agents/coach-sample-net.md`.

- **`src/ai/coach/analyse.ts`: evaluator choice.** `analyse()` is unchanged. New `analyseNet(state, p, { nn, sims,
  calibration, lineSims }, opts)` and `analyseWith(state, p, { net })` (no `net` = the heuristic). The net path:
  - reduces the position to what the player can know first (`publicState`: `determinize(..., { canonical: true })`
    puts every group of cards the player cannot tell apart in a fixed order), and reads nothing else;
  - searches with `NNCoach` (same factored options and move filters as self-play), default 800 simulations, no noise;
  - shows the search value through `calibrate(cal, v, turn, 'search')`, and the value head through its own
    calibration where there is no search (a forced move);
  - reports a factored decision as one move: the net's choice is followed through the sub-choices to an engine
    action, the move played is located in the same option tree (`pathTo`), and its cost is summed over the sub-choices;
  - searches the move played again on its own when the Gumbel search gave it fewer simulations than its choice
    (`NNCoach.analyse(..., { only })`), so cost compares two values with the same amount of search behind them;
  - ranks the options in the search's own order (its choice, then by sequential-halving round, then by value);
  - merges identical copies of a card in hand into one option;
  - marks turns where the decklists carry at least half of the net's skill (`matchupShare`, turns 0–3 today).
- **`src/ai/selfplay/nn-evaluator.ts`**: `NNCoach.options(state)`, `advance(state, player, optionId)` and
  `analyse(..., { only: [ids] })` (a search restricted to some root options). `analyseDecision` behaves as before.
- **`src/ai/determinize.ts`**: optional 4th argument `{ canonical: true }` (sort instead of shuffle, fixed RNG, the
  random function is not called). Without it the function is the same code path as before (same draws from the RNG).
- **`tools/review.ts`**: `--net <checkpoint.pt | run or bundle dir>` starts an inference server for the review and
  stops it by PID; `--server [host:]port` uses a running one; `--sims` (800 on a GPU, 64 on the CPU), `--device
  auto|gpu|cpu`, `--procs`, `--concurrent`, `--line-sims`, `--server-port`, `--python`, `--threads`, `--gpu`, `--step`.
  `--decks` also takes paths from the repo root (`decks/home-vex.json`). The net review keeps the sections of the
  heuristic one and adds win chance before and after each decision, the net's ranking with simulations, the rank of
  the move played, the net's line and cautions (deck outside the pool, list differs from the pool list, other
  checkpoint than the calibration's, budget not checked against results).
- **`tools/coach-server.ts`** (new): builds a private serve directory (schema files from this build, the checkpoint
  linked in, `batchTimeoutMs` 0.2, no reloads), free port by default, waits for the handshake, reports step and device
  from the server's stats file, kills the child on any exit of the tool. `--device auto` uses the CPU when the GPU is
  already more than half full (`nvidia-smi`), so a review started next to a training run does not take its memory.
- **`tools/coach-noise.ts`** (new) and `data/coach-net-noise.json`: every decision of a record searched twice with
  different seeds; the review header quotes the entry nearest its budget and marks costs under its 90th percentile.
  Measured here on the CPU with step 19,250, one game: at 96 simulations a cost moved by 0.3 points in the median
  and 4.0 at the 90th percentile between two searches (40 decisions; the net's choice was the same in 73%); at 800
  simulations by 0.0 and 0.7 (14 decisions; same choice in 93%). Rough sizes: one game, much of it in a lost position.
- **Tests**: `tests/ai/coach/nn-review.test.ts` (8), seven of them with a stand-in network that hashes its inputs. Complete review of
  a recorded game; warnings; calibration sources; a multi-unit move as one move; the heuristic review's JSON and
  markdown hashes from before this change (byte-identical); `analyseWith`; and a twin game that differs only in cards
  seat 0 cannot see (an opponent hand card and a deck card swap identities, two cards of seat 0's deck swap): same
  views and observations at every step, identical review. That test fails when `publicState` is taken out.
  Still green: `coach.test.ts` 11, `nn-calibration.test.ts` 6, `nn-coach.test.ts` 2, `record-search-values.test.ts` 2,
  `leak.test.ts` 2, `mcts.test.ts` 8. The eighth test in the new file runs the
  command itself with the mock inference backend (server started, two worker processes, server gone afterwards).
  All of `tests/ai/**` (168 tests before the eighth was added) passes; `npx tsc -p .` shows only the three `sharp` errors that unmodified
  `main` has on this box.
- **Run with the real net** (epyc-2 step 19,250, CPU, this box): `tools/review.ts --sim 25 --decks
  decks/home-vex.json,decks/home-mordekaiser.json --net step_19250.pt --device cpu --sims 64 --procs 2`: server up in
  about 5 s, 40 decisions, server stopped and its directory removed. About 35–65 ms per simulation on the busy box.
- **Not done**: nothing ran on a GPU; the 800-simulation search value is still not checked against results
  (`tools/record-search-values.ts`); speed on the home PC is not measured; the full suite and the fuzzer were not run
  (no engine file changed; `determinize`'s default path is covered by the SearchAI golden hash and the self-play tests).

## 2026-11-30 — Pipeline-audit fixes, all behind switches (branch feat/audit-fixes)

Steps 1 and 2 of the suggested order in `docs/audits/2026-11-30-pipeline-audit.md`. **Every change is off by
default, and with all switches off the branch reproduces `main` exactly:** `tools/perf-golden.sh check` against a
baseline recorded on `main` 878171e (64 self-play + 600 engine games, every hash equal), plus per-change tests that
games, shards, evals and trainer checkpoints are identical with the switch off. No engine change, no encoder or
schema change (schema hash unchanged; checkpoints load as before). Built by four agents in parallel on `af/py`,
`af/harness`, `af/env`, `af/pay`, merged and reviewed here.

**Trainer** (`python/riftzero/train.py`, `dataset.py`; tests `python/tests/test_train_options.py`)
- `train.emaDecay` (0 = off; 0.999 suggested; audit finding 3): publishes an exponential moving average of the
  weights instead of the last optimiser step; the optimiser keeps training the raw weights. Until 1/(1−decay)
  updates the average is the plain mean since it started, so switching it on at a restart (e.g. epyc-2) starts from
  the current weights. Checkpoint keys: `model` = the served weights (the average when on), `model_raw` = the
  trained weights, `ema` = `{decay, updates}`; with it off the file is as before. Every reader (servers, best/eval
  pinning, export, `initFrom`, sims-match) reads `model`, so all get the average unchanged. Held-out metrics are for
  the average, with `held_raw_*` for the raw weights. About 24 MB more per checkpoint.
- `train.freshCheck` (+ `freshCheckFrac` 0.25, `freshCheckMaxPerRefresh` 512): scores a share of each refresh's new
  positions with the published net before the trainer steps on them (prequential) and logs `fresh_pi_ce`,
  `fresh_v_mse`, `fresh_v_corr`, per-stage splits and `fresh_n` at each checkpoint. Reason: the frozen held-out set's
  policy targets come from steps 600–8,700, so `held_pi_ce` cannot show policy progress (audit). Own RNG, no
  gradient: trained weights identical with it on (tested). Not yet plotted on the dashboard.

**Harness and evals** (`src/ai/selfplay/{game,telemetry,opponents,worker}.ts`, `tools/train-eval.ts`)
- `telemetry.behaviour`: per finished game and seat, `workers/wNNN-behaviour.jsonl` gets attacks into battlefields
  with an opposing facedown card / defended / empty (with conquer counts and might advantage), Equip uses, runes in
  play by own turn, leaving a held battlefield at 6+ points, every "you may" prompt offered vs accepted (Gloomist),
  standalone Adds and unspent resources (an upper estimate). Observes only (tested: same games and shards on vs
  off). Summary: `tools/behaviour-trend.py --run runs/<name> [--bin 4] [--since HH:MM]`. No win-rate tables.
- `eval.rngPerGame`: each eval game gets its own search stream from (seed, deal key, k), so the same deal on the
  same weights replays the same game whatever the sharding (audit: same-deal correlation was 0.30). Turning it on
  starts a new eval series: mark it in `events.jsonl`. New `--backend inproc-hash` (a deterministic fake net) for
  testing it.
- `harness.botRollbackFix`: an engine bot's rolled-back action now reaches the bot (the game continues from the
  engine's rolled-back state, which the rules bot and SearchAI read) instead of the harness masking an arbitrary
  option (audit: 0.7–1% of bot games, Vex with an unpayable Baron Nashor). With it on, bot games match the plain
  engine loop move for move.
- Eval-only opponent `searchai:<m>x`, e.g. `searchai:4x` (4 times SearchAI's engine-step budgets; about 80 Elo
  stronger per the audit). Add it to `eval.opponents`; the net now scores ~79% against default SearchAI.

**Move filters** (`src/ai/selfplay/env-filters.ts`, `factored-env.ts`; `docs/ai/selfplay-action-filters.md`
sections 3–6; tests `tests/ai/selfplay/env-filters.test.ts`, `legend-payment.test.ts`)
- `env.legendPayment` (audit finding 1): the auto-payer never spends Mordekaiser's legend (Iron Revenant) while a
  rune can pay. With it on, net seats whose legend or champion has such an Add source get the engine's own payment
  decision (`GameSetup.manualPay`) and choose between auto-pay and an engine-validated plan that uses the source and
  recycles fewer runes (forced auto otherwise). Done at the payment step, not on the play action, because Accelerate
  and other in-step choices fix the cost later. Bots keep auto-pay; in the current pool only Mordekaiser qualifies.
  About 15% more engine actions in games with a Mordekaiser net seat; others identical. `GameResult.repro` records
  `manualPay`. The payment rows are untrained: switch on at a restart and check the Mordekaiser trend.
- `env.autoAcceptFree`: answers "yes" to whitelisted free "you may" prompts. The list has one entry, Gloomist's
  "Exhaust Gloomist to draw 1?" (declined in 31% of prompts), and only with 10+ cards in the deck (drawing from an
  empty deck burns out), no other activated ability on the source, and no Zero Point Inflection in play. The other
  124 optional scripts were checked and left out, with reasons in the doc.
- `env.hideIdleAdds`: hides standalone non-rune Add activations (Iron Revenant, Gold, Seals) in top-level windows
  while nothing offered could spend them; conservative (kept whenever a matching play is offered, with 4+ Adds, or
  while a card that triggers on Adds is visible). Fired at 4% of decisions in a sample.
- `env.dedupOptions`: keeps one option per group that is the same action with interchangeable objects (copies in
  hand, identical units or targets), judged on game state (the object's record, modifiers, characteristics,
  attachments, and every reference to it), never on encoder rows. Hidden objects, deck cards, payment and ordering
  choices are never merged; the lowest ids are kept. Removed 5.3% of options in a sample (audit: 4.6%); all 413
  removed options led to the same visible game as their kept twin.
- Filters cost about +3 / +16 / +145 µs per decision (about 1% of search). Like the rune filter, they also apply to
  bot and SearchAI seats in evals (a filter that leaves one option plays it without asking the bot). If a run turns
  any of them on, change `TRAINING_FILTERS` (`src/ai/selfplay/nn-evaluator.ts`, the coach) to match.

**Suggested deployment** (Jonathon's call; each a restart of epyc-2 with weights kept, `initFrom` or resume):
1. `train.emaDecay: 0.999`, `train.freshCheck: true`, `telemetry.behaviour: true`, `harness.botRollbackFix: true`,
   `eval.rngPerGame: true` and `searchai:4x` in `eval.opponents`. Eval cost: 80 default-SearchAI games take about
   48 min today, and a 4x SearchAI game is slower than that (four times its search per move), so expect +1–2 h per
   eval with 80 games; 40 games, or dropping the 20 games against `best`, keeps it near today's cadence. Mark the
   eval-series break in `events.jsonl`.
2. About a day later, once telemetry has a baseline: the four move filters, ideally after a paired A/B with
   `tools/train-eval.ts --env '{...}'` on fixed deals.
- **epyc-2 step 23,841 eval** (first of the new series: per-game eval rng, EMA restart point): SearchAI 60–20 (75%),
  `searchai:4x` 32–8 (80%), 11–9 against `best`, rules bot 58–2. **`searchai:4x` is not a stronger opponent:**
  measured on 90 main-phase positions, 4x budgets take only 1.63x the time per move and change the move in 4 of 90,
  because SearchAI's turn planner is limited by its width (beam 4, k0 7, k 5), not its node budget. Its 40 games took
  22 min, the same per game as default SearchAI. Testing wider planner settings with `tools/ai-bench.ts` (vs default
  SearchAI, 200 games) before choosing a replacement.
- **First fresh-data and EMA readings** (step 24,200): on positions the trainer had not yet seen, the averaged weights
  score value MSE 0.579 / corr 0.645 / policy CE 1.012 against 0.590 / 0.637 / 1.020 for the raw weights; on the
  frozen held-out set 0.5960 vs 0.5971.

## 2026-11-30 — epyc-3: schema v2 (additive), surgery, anchor eval, new eval line-up (branch feat/epyc-3)

Build specification: `docs/ai/epyc-3-spec.md`. Six work packages built in parallel (WP1–WP6, spec §8), merged in the
order WP2 → WP1 → WP3 → WP4 → WP5 → WP6. Each package's entry below is filled in at the merge; *(integrator)* marks
what is still open.

**Status** *(integrator)*: merged to main on —; gates of spec §9 —; home-PC trial —; launched on the EPYC —.

**WP1 encoder v2** (`src/ai/encode/*`, `RIFTFORGE_SCHEMA=2`) *(integrator)*: schema hash v1 / v2; G/F/A/S widths; exactness
level 1 (64 + 2,000 positions); hidden-information tests; v2 encode cost vs v1.

**WP2 card static features** (`data/card-effect-features.json`, `data/card-text-embeddings.json`) *(integrator)*: extractor
coverage; embedding model revision and gate results.

**WP3 model, surgery, serving** (`python/riftzero/surgery.py`, slot 3) *(integrator)*: exactness level 2 (synthetic, real);
strict slots; ONNX export of a v2 net.

**WP4 self-play data** (shard v2 trailer, aux labels, `selfplay.recordAux`) *(integrator)*: shard bytes with defaults;
round trip; label tests.

**WP5 trainer and A/B harness** (`train.perPositionCap`, decoupled heads, aux loss, `bfSwapProb`, surgery guard)
*(integrator)*: defaults leave loss and checkpoints unchanged; A/B rules A–D results when they exist.

**WP6 eval, launch, docs** (`tools/train-eval.ts`, `src/ai/selfplay/client.ts`, `python/riftzero/{config,launch,dashboard}.py`)
- Eval opponent **`epyc2`** (generic name `anchor`): a frozen network served from inference slot 3 (`ckpt/anchor.pt`),
  played with the same eval search as the net (no noise, `evalSearch.fullSims` on both sides). `client.ts`
  `SLOT_ANCHOR = 3`; `anchorSlot()` refuses a server that offers fewer than 4 slots, so an old server can't answer
  from slot 0 and turn the anchor match into a mirror.
- **Eval opponent names are validated** before anything runs: `config.py` `check_eval_opponents` (at config load, so
  the launcher refuses) and `train-eval.ts` `isEvalOpponent` (also for `--opponents`). Known: `best`, `searchai`,
  `bot`, `searchai:strong`, `searchai:<m>x`, `epyc2` / `anchor`, `raw`, `net:<sims>`. The anchor names need
  `eval.anchor`.
- **`encoder.schema`** (1 | 2, default 1): the launcher sets `RIFTFORGE_SCHEMA` for every child. `resolved.json` gets
  `encoder: {schema: 2}` only for schema 2, and `train-eval.ts` refuses a run whose schema differs from its own
  `RIFTFORGE_SCHEMA` (a hand-run eval on epyc-3 needs `RIFTFORGE_SCHEMA=2`).
- **`eval.anchor: <path>`**: copied once to `ckpt/anchor.pt` with `ckpt/anchor.json` {source, sha256, copied}; never
  rewritten (a restart with a different source is refused); its schema hash is checked against the run's at launch.
  An eval with the anchor starts only when every server reports slot 3 loaded (`slotSteps["3"]`).
- **`eval.atStart: true`**: the launcher also evaluates step 0 (the `initFrom` weights) once per run. For epyc-3 that
  is the surgery's launch check (vs `epyc2` a mirror, 15–25 of 40) and the "before" reading vs SearchAI. Added because
  the launcher never evaluated step 0 (spec §3.4 level 5 needs it).
- The launch log lists games per opponent (`gamesByOpponent`), not `gamesPerOpponent`.
- Configs: **`config/train-epyc-3.yaml`** (spec §5.2, §6: schema 2, `initFrom` = `eval.anchor` = the surgered file,
  opponents 88/9/1/2, `fastNoise: false`, `minPositions` 200k, `perPositionCap` 3, warm-up 1,000, `recordAux`, aux head
  present, staged switches listed at their off values; eval `epyc2` 40, `searchai:strong` 40, `searchai` 40, `bot` 20,
  every 6 checkpoints, no `best`) and **`config/home-e3-trial.yaml`** (spec §9 item 9: 14 workers, `minPositions` 30k,
  checkpoints every 125 steps, eval every 2 with `epyc2` 10 / `searchai` 10, step 0 included).
- Dashboard: "epyc-2 (frozen)" and "SearchAI strong" series on the Elo chart, a "Score vs epyc-2 (frozen)" tile, the
  running-eval tile counts per opponent from `gamesByOpponent`, and the ETA of a new line-up's first eval uses relative
  cost priors (anchor 2.15, strong 1.6, SearchAI 1, bot 0.78) for opponents not measured before.
- `resolve(config/train-epyc-2.yaml)` is unchanged (golden `python/tests/fixtures/resolved-epyc-2.json`); the launcher
  only adds `RIFTFORGE_SCHEMA=1` to the children's environment, which is the default. epyc-2 restarts from main as
  before.
- **Eval time**, estimated from epyc-2's step-23,841 eval (per-process game intervals at 8 processes, 3 lanes each:
  net vs net 439 s, SearchAI 204 s, bot 158 s; `searchai:strong` = bot + 3.6 × SearchAI's share = 324 s) and the pair
  split over 8 processes (the slowest process plays 6 games each vs `epyc2`, `searchai:strong`, `searchai`, 4 vs
  `bot`), scaled by the 12% that model underestimated step 23,841 (104 vs 117 min): **about 2.0 h per eval**
  (spec §6.3: 2.4 h; today 1.95 h). The first two evals give the real figure; above 2.6 h set `everyCheckpoints: 8`.
- Switch-over runbook and rollback: TRAINING.md section 11.
- Tests: `python/tests/test_epyc3_launch.py` (10), `tests/ai/selfplay/eval-anchor.test.ts` (6; the slot-3 mock-server
  round trip skips without WP3's mock; it passes with WP3's 717f5b9 applied). Mock smoke (`riftzero.smoke --backend
  mock`, CPU, nice 19, scratch run dir) with a tiny copy of the epyc-3 config (schema 2, anchor, step-0 eval vs the
  four opponents incl. `searchai:strong` from main 16643a7) on WP6 + WP3 717f5b9 + main 16643a7: all checks pass,
  405 games / 0 errors, servers report slots 0–3, eval JSON with perGame for each opponent.

**Gates (spec §9)** *(integrator)*: types; unit tests; leak test both schemas; exactness 1–2; perf-golden with defaults;
full suite; fuzzer; mock smoke; home-PC trial; optional level 4.

**Launch** *(after the switch)*: epyc-2 stopped at step —; surgery hash —; step-0 eval (`epyc2` —/40, `searchai` —/40,
`searchai:strong` —/40, bot —/20); first `fresh_*`; games/h vs epyc-2; frame bytes per position; eval duration.
- **Eval opponent `searchai:strong`** (`src/ai/selfplay/opponents.ts` `STRONG_SEARCHAI`, `evalSearchAiOptions`):
  SearchAI with a wider turn planner (beam 8, k0 10, k 7) that also simulates the opponent's reply for its 3 best
  lines, budgets turn 520 / replan 240 / turn total 1360. `tools/ai-bench.ts --vs ai`, 200 games on the meta decks vs
  default SearchAI: **60.5% (95% CI 53.6–67.0, about +74 Elo)** at about 3.6x the time per decision. A cheaper
  reply-only variant (2x budgets + reply 3) scored 58.5% (51.6–65.1) at 2.4x. Replaces `searchai:4x` in
  `config/train-epyc-2.yaml` from the next restart (stage 2); `searchai:4x` stays available but is not a stronger
  opponent.
- **`env.equipGuard`** (default off; audit behaviour#3, Azir's rune-recycling Equips; `src/ai/selfplay/env-filters.ts`
  `equipGuardFilter`, docs/ai/selfplay-action-filters.md section 7). Every Equip in the pool costs [C], paid by
  recycling a rune; the net's Azir telemetry shows 5.4 / 5.2 / 4.2 runes in play at turns 4 / 6 / 8 (other decks rise).
  While an Equip would recycle a rune (no power in the pool, rune deck 2+): hides Equip onto an exhausted unit in base
  (all decks; exceptions when Azir, Tideturner or Fiora could still bring the unit into a fight), and a second paid
  Equip in a turn for Weaponmaster legends (Azir). Replays of 18 recorded net-vs-SearchAI games: all 55 net Azir Equips
  recycled a rune, only 4 while the legend's free Weaponmaster Soldier was on offer; the filter hides 18 and redirects
  14 targets. 32 paired uniform-search games: Azir Equips per turn 0.88 → 0.43, runes at turns 4/6/8 4.9/5.2/7.0 →
  5.6/7.5/8.6; Vex unchanged. Off byte-identical (tested). Decided by tomorrow's stage-2 paired match.
- **Card-keyed search edges, opt-in** (`search.edgeKeys: card`, `search.edgePriorFill`; `src/ai/selfplay/edge-keys.ts`).
  Below the root, objects hidden from the root actor (or created after the root) are keyed by card instead of object
  id, each decision behind an edge gets its own node, and (prior-fill) options a node has not priced get the net's
  priors from one evaluation, which ends the simulation. Root and default (`object`) unchanged (golden test).
  `tools/edge-mix.ts` (rules-bot positions, training env, HashEvaluator), simulations through a mixed edge, node or
  unpriced option: object 33% at 96 sims / 74% at 800; card 0% / 0% but shallower (mean path 2.9 vs 3.6 edges);
  card without prior-fill 26.5% (only unpriced options), path 3.5. Key cost ~0.06–0.08 ms per simulation. Motivated
  by the facedown weakness (telemetry: the net attacks into opposing facedown cards 0.71 times a game and conquers
  14%; SearchAI 0.34 and 26%). Paired match: `scripts/sims-match.sh <bundle> "96 96c 96k 800 800c 800k"`
  (c = card keys, k = card keys without prior-fill), or `tools/train-eval.ts --mine-edge-keys card
  [--mine-edge-prior-fill 0]`. Off in training until a paired match shows a gain.
- Checks on the merge (main + both): full suite 9,475 / 9,478 (the `sharp` and RJ#906 todos, and the known flaky
  "several units move together", 3/3 alone), fuzz 200 games 0 new repros, perf-golden 664/664 hashes equal to main
  878171e.
- **epyc-2 step 25,500 eval** (new series): SearchAI 65–15 (81.3%, best so far; deal by deal vs step 23,841: +12 / −7),
  `searchai:4x` 30–10, 13–7 against `best`, rules bot 57–3. Training games vs SearchAI per 2-hour bin since the 17:58
  restart: 64, 64, 70%; whole run +6.1 Elo/h (z 19.6). EMA at step 26,750: fresh value MSE 0.573 vs raw 0.593, fresh
  policy CE 0.963 vs 0.974 (1.012 at the restart); held-out value MSE 0.590 vs 0.600.
- **epyc-2 step 27,000 eval** (new series): SearchAI 64–16 (80%; deal by deal vs step 25,500: +5 / −6), `searchai:4x`
  32–8, 9–11 against `best`, rules bot 60–0. Training games vs SearchAI since the 17:58 restart: 69.3% over 1,255
  games, +12.9 Elo/h (z 2.4); whole run +6.3 Elo/h (z 21.6).
- **epyc-2 step 28,500 eval** (new series): SearchAI 66–14 (82.5%, best so far; deal by deal vs step 27,000: +11 / −9),
  `searchai:4x` 33–7, 11–9 against `best`, rules bot 58–2. Training games vs SearchAI since the 17:58 restart: 69.4%
  over 1,733 games.
- **Stage-2 paired match** (EPYC, CPU inference server, overnight 2026-11-30/12-01; epyc-2 step 25,750 vs SearchAI,
  100 seat-swapped deals, per-game rng, 96 sims): filters off 166–34 (83.0%), all five filters on (`legendPayment`,
  `autoAcceptFree`, `hideIdleAdds`, `dedupOptions`, `equipGuard`) 166–34 (83.0%); deal by deal +23 / −23 (p 1.0).
  By the net's deck, off → on: Azir 46–7 → 43–10, Mordekaiser 35–9 → 39–5, Rek'Sai 36–13 → 35–14, Vex 49–5 → 49–5
  (~50 games each; no difference is significant). Games 14.37 → 14.05 turns, 109 → 99 min for 200 games. Neutral for a
  net that never trained with them, as required; the expected gain comes through training. **All five go on at the
  stage-2 restart.** Watch: Azir's runes by turn and its training-game results (if runes recover but results drop,
  turn `equipGuard` off first), Mordekaiser's unspent legend Adds, Gloomist accepts.
  (A stray copy of the first, failed attempt also played 200 games against the same server and deleted the off arm's
  shard files; the off arm was rerun alone 03:06–04:55. The stray result was discarded.)
- **Stage 2 goes on without `equipGuard`** (Jonathon, 2026-12-01). A paid Equip onto a unit in base is sometimes right
  (e.g. moving it out of Falling Star's range), and the guard's one-paid-Equip-a-turn cap is a heuristic. Project rule:
  a filter may only remove moves that are never better; deck strategy is left to self-play. So the four filters on are
  `legendPayment` (adds a choice), `autoAcceptFree`, `hideIdleAdds`, `dedupOptions`; `equipGuard` stays built and off.
  The overnight match tested all five together (neutral), so the four-filter set is untested as a set; the behaviour
  telemetry and the training-game trend are the check after the restart.
- **epyc-2 step 30,000 eval** (new series): SearchAI 69–11 (86.3%, best so far; deal by deal vs step 28,500: +9 / −6),
  `searchai:4x` 31–9, 11–9 against `best`, rules bot 59–1. Training games vs SearchAI since the 17:58 restart: 69.9%
  over 2,208 games. The new series so far (steps 23,841 → 30,000): 60, 65, 64, 66, 69 of 80.
- **epyc-2 step 31,500 eval** (new series): SearchAI 67–13 (83.8%; deal by deal vs step 30,000: +4 / −6),
  `searchai:4x` 30–10, 11–9 against `best`, rules bot 57–3. Training games vs SearchAI since the 17:58 restart: 70.5%
  over 2,624 games, +4.5 Elo/h (z 2.4).
- **Dashboard: loss charts show the fresh-data lines** (`python/riftzero/dashboard.{py,html}`). Value and policy loss
  now plot three series: training batches, **new games** (`fresh_*`: positions scored before the trainer learns from
  them, train.freshCheck; "the honest number") and the **frozen set** (`held_*`). The policy chart says why the frozen
  line rises: its targets are the searches of the old nets that recorded it (steps 600–8,700 on epyc-2), so it climbs
  as the net outgrows them (1.085 → 1.125 while fresh policy CE fell 0.968 → 0.93 and training 1.07 → 0.95).
- **Dashboard: "How are we doing?", training games over time, behaviour** (`python/riftzero/dashboard.{py,html}`).
  A panel at the top gives three plain-language lines with a traffic-light dot. **Strength**: the latest eval vs
  SearchAI (and `searchai:strong` / `searchai:4x`) with win % and Elo, the best of the current eval series and whether
  the change from the previous eval is real, from the deal-by-deal flips (perGame by k) and an exact two-sided sign
  test ("same as the step 30,000 eval (won 4 it lost, lost 6 it won: noise)"); the series starts at the newest change
  marker naming "eval series" / "dealSeed" / "rngPerGame" (23,841 on epyc-2). **Trend**: training games vs SearchAI
  over the last 4 h and 24 h and the logistic trend in Elo/hour with z (`tools/opp-trend.py`'s fit, ported to plain
  Python), since the newest change marker and over the whole run. **Health**: engine errors (red if any in the last
  6 h), workers alive, newest checkpoint age (red over 45 min while running), DDR5, thermal guard. New charts: the
  training-game win rate vs SearchAI and the bot in 4-hour clock bins with Wilson 95% bands and the change markers;
  a Behaviour panel (only with behaviour files) with six small charts for the net's seats (facedown attacks per game
  and the share conquering, SearchAI's seats dashed; Azir's runes at turn 8 vs the other decks; Gloomist accepts;
  Mordekaiser's standalone Adds per game and unspent share), each saying what good looks like. The value-loss tile
  shows the new-games number (`fresh_v_mse`) when present. The workers' opponent and behaviour files (~40 MB on
  epyc-2) are read incrementally per file (byte offset, re-read on truncation), so after the first read (~1.2 s, done
  at server start) /api/data takes ~0.15 s. Tests: sign test, trend sign / z (and agreement with the numpy fit),
  bins / windows / incremental reads, eval series and flips, health levels, behaviour aggregation.

## 2026-12-01 — Strategy probes in the behaviour telemetry (branch feat/strategy-probes)
Diagnosis only, never a training signal: they show whether self-play finds a deck's real plan by itself (Jonathon's
principle: filters remove only moves that are never better; strategy is left to the net, and human knowledge is used to
check it). Prompted by the Rek'Sai investigation: the list is tournament-proven and wins ~50% when SearchAI plays both
seats, but the net plays it at 37% non-mirror. No engine or action-layer blocker was found (Void Burrower's full cost
matches RJ#284 / RJ#9215; Undertitan's reveal Add is in the pool before the pick; Accelerate is offered for units the
legend plays; moves and card plays can come in any order). What differs is play: the net declines Void Burrower ~28% of
the time even with 5-6 energy, 28% of its triggers come with 0-1 energy, and it fights defended battlefields where the
deck's plan is to double-conquer and pull back.
- `BehaviourObserver` (src/ai/selfplay/telemetry.ts) also counts per seat: `scored` (conquer / hold events),
  `conquerTurns` (own turns with 0 / 1 / 2+ conquers), `firstAct` (own turns whose first move-or-play was a standard move
  or a card from hand), `mayEnergy` (per optional prompt's source card: offered, sum of ready runes + pool, offered with
  0-1). Observe only, as before (the on/off test plays identical games); additive fields, so older lines still read.
- `tools/behaviour-trend.py --deck <deck> --card <name>`: a strategy-probe table per time bin and by player, e.g.
  `--deck home-rek-sai --card "Void Burrower"`. Rek'Sai plan to watch: 2+conq up, move 1st up, Void Burrower yes up,
  low-energy share down.
- Takes effect at the next restart of epyc-2 (workers load the observer at start); no config change, no schema change.
- Not to become filters: declining Void Burrower can be right (top cards already known, e.g. after The Candlelit Sanctum),
  equipping a base unit can be right (out of Falling Star range; Jonathon), and leaving a held battlefield at 6+ points
  is normal Rek'Sai play.
- **epyc-2 evals, steps 33,000–36,000** (new series, SearchAI / `searchai:4x` / `best` / bot): 33,000: 64–16 / 34–6 /
  10–10 / 58–2; 34,500: 68–12 / 35–5 / 9–11 / 56–4; **36,000: 70–10 (87.5%, best so far) / 34–6 / 12–8 / 57–3**.
- **Rule recorded in CLAUDE.md: filters only remove moves that are never better** (with the three steps: write the
  dominance argument, ask Jonathon when it depends on strategy, never justify a rule with telemetry). Also recorded:
  battlefield slot position never matters, so slot swapping is a valid augmentation.
- **Dashboard behaviour panel: neutral wording.** The "Good:" verdicts ("fewer", "rising", "falling towards 0") became
  "Reading it:" comparisons (SearchAI's line, other decks, before/after the stage-2 marker), so the charts inform
  without suggesting what the right strategy is.
- **Card-keyed edges match** (home PC, 2026-12-01; epyc-2 step 25,750 vs SearchAI, 100 seat-swapped deals, per-game
  rng): 96 sims 85–15; card keys 76–24 (vs 96: +7 / −16, p 0.09); card keys without prior-fill 84–16 (+7 / −8);
  800 sims 94–6 (vs 96: +13 / −4, p 0.05); 800 card 94–6 (+5 / −5); 800 card without prior-fill 90–10 (+3 / −7).
  **No gain at either budget, and prior-fill's shallower search looks worse at 96. `search.edgeKeys` stays `object`**
  (built, off). The net's facedown-attack habit is not explained by mixed tree statistics; the epyc-3 inputs and
  training are next to watch for it. 800 sims vs 96 is the large lever (+9 points), as in the 2026-11-29 match.
- **Rek'Sai interactions checked (Jonathon's questions): both correct; regression tests added**
  (`tests/cards/B7/reksai-interactions.test.ts`). (1) Undertitan revealed by Void Burrower: its [Add] [2] is in the
  pool before the banish-and-play choice and can pay for Undertitan itself. (2) The Candlelit Sanctum + Void Burrower on
  one conquer: the engine asks the player to order the triggers (`orderTriggers`); with Void Burrower first on the
  chain, Sanctum resolves first and Void Burrower reveals the cards Sanctum left on top. Void Burrower's "may exhaust"
  is decided as its trigger goes on the chain (CR 383.3), before Sanctum's look. The net gets both decisions with what
  it needs: pool energy is an input column, ordering options point at each trigger's source (legend / battlefield),
  revealed cards are offered as options. SearchAI orders triggers with its fast policy (no search).
- **epyc-2 step 37,500 eval**: SearchAI 68–12, `searchai:4x` 31–9, 8–12 against `best`, bot 60–0. **Step 38,892** (the
  stage-2 restart point, first eval with the four filters on and `searchai:strong`): SearchAI 68–12 (85%),
  **`searchai:strong` 35–5 (87.5%)**, 14–6 against `best`, bot 58–2. The net beats the stronger SearchAI as often as the
  default one (40 games, ±10 points).
- **epyc-2 step 40,500 eval**: SearchAI 68–12, `searchai:strong` 31–9, 12–8 against `best`, bot 58–2. **Step 42,000**:
  SearchAI 70–10 (87.5%; 53–4 when SearchAI isn't on Vex, 17–6 when it is), `searchai:strong` 30–10, **6–14 against
  `best`** (20 games: 30%, 95% interval about 12–54%; 0–7 when `best` had Vex), bot 59–1. No engine errors. One
  20-game `best` result is within noise of 50%; watch the next one before reading anything into it.
- **epyc-2 step 43,500 eval**: SearchAI 70–10 (53–4 off Vex, 17–6 on Vex), `searchai:strong` 33–7, **10–10 against
  `best`** (so 42,000's 6–14 was noise), bot 59–1. No engine errors.
- **epyc-2 step 45,000 eval**: SearchAI 71–9 (56–1 off Vex, 15–8 on Vex), `searchai:strong` 34–6, 11–9 against `best`,
  bot 57–3. No engine errors.
- **epyc-2 step 46,500 eval**: SearchAI 68–12 (54–3 off Vex, 14–9 on Vex), `searchai:strong` 33–7, 7–13 against `best`
  (1–6 when `best` had Vex; four `best` evals since 42,000: 34–46, 20 games each), bot 58–2. No engine errors.
- **epyc-2 self-ladder (2026-12-02, CPU, 96 sims both sides, no noise, 200 seat-swapped deals per match = 400 games,
  eval.dealSeed 1, rngPerGame, today's stage-2 action layer for every net):** step 42,000 (EMA weights) vs step 30,000
  246–154, 61.5% (95% 57.3–65.7%), **+81 Elo** (+51 to +113; deals won in both seats 64, lost in both 18); vs 23,841
  282–118, +151 (+121 to +185); vs 17,750 272–128, +131 (+99 to +165). Fit through zero over the three gaps:
  **+65 ± 10 Elo per 10,000 steps** (an upper-side estimate: the older nets never trained with the stage-2 filters).
  epyc-2 was still improving at a steady rate when it stopped; SearchAI no longer shows it. EMA (0.999) vs raw weights
  at the same step: 214–186, 53.5% (49.2–57.8%), +24 Elo (−5 to +54), not significant. Rek'Sai in the new net's hands:
  mirror 55–17 against older nets (76%), but 49% / 50% / 40% vs older Azir / Mordekaiser / Vex, so most of its gap in
  this pool is the deck, not only the pilot. Tools: scratchpad `ladder/` (`analyze.py`), not in git.
- **Deferred sampling** (`search.deferredSampling` off|own|all, branch `feat/deferred-sampling`, not merged): hidden
  cards are re-dealt inside a simulation only when a step shows them, seen cards stay fixed; +7% (own) / +17% (all) per
  simulation. **Gate failed**: the Sanctum / Void Burrower trigger order (14 real positions × 2 seeds, right order
  chosen at 96/400/800 sims) stays at chance: off 16/13/13, own 13/16/18, all 16/16/16 of 28. For the own deck,
  dealing unseen cards at reveal time is the same distribution as dealing them up front, so values can't change. The
  real gap is strategy fusion: the decision after Sanctum's look (which card to recycle) is a tree node keyed by object
  ids that stand for different cards in each sampled world, so it can't depend on what was seen. Card-keyed edges
  condition it but lean to the wrong order (6/5/9 of 28), a bias still unexplained. Not adopted.
- **Observation-keyed search, opt-in** (`search.obsKeys`, `search.obsBackoff`; `src/ai/selfplay/obs-keys.ts`,
  `mcts.ts simulateObs`; merged into main switched off 2026-12-02; not in the epyc-3 launch). Goal: strategy fusion. Below the root, a node pools
  worlds that showed the root actor different cards, so a decision after a look/reveal/draw can't depend on what was
  seen. This option fixes that for every card, with no card-specific rules.
  - **Why card-keyed edges leaned the wrong way (measured).** Card keys' prior-fill evaluation ends the simulation. The
    branch whose next decisions name more card-distinct options (Sanctum first: two looked-at cards, then the reveal) hits
    unpriced options almost every time. On the 14 Sanctum positions at 400 sims, 66% of that branch's simulations ended
    in a fill at depth 2–3; the other branch ended at depth 4–8 (probe `endings`). Its Q is then the raw net value at the
    look decision (pos 6: fill 0.682, q 0.683). The net's value mid trigger resolution is 0.05–0.15 below its value once
    the triggers have resolved, on the same worlds with the net's own greedy follow-up (pos 6: 0.70 → 0.85; pos 9:
    0.49 → 0.60). That is far larger than the order effect. Removing the truncation (fill without ending the
    simulation, or `edgePriorFill` false) brings the gate to chance (13/15 and 15/14/11 of 28). Lesson for any
    observation-conditioned tree: a branch that shows more distinct cards must not be evaluated shallower than its
    siblings. Pure POMCP keys (a new information state expanded with one evaluation that ends the simulation) failed the
    same way: Sanctum 4/28 and 1/28 at 96/400.
  - **Design.** Two trees share each simulation. (1) A twin tree keyed by the root actor's view of each choice
    (another player's options with the ids the root actor can't see replaced by their location; never a hidden card)
    pools all worlds, decides depth (a simulation ends only where the twin is unexpanded) and holds pooled statistics.
    Unpriced options there get priors from one evaluation, and the simulation continues. (2) Information-state nodes add
    what the root actor saw on the way: card tokens of objects whose card the root doesn't fix and that
    `hiddenIdsFor` says the root actor sees, collected at every state passed (forced steps too), plus the public
    hand/deck counts. They choose the move with their own statistics shrunk towards the twin's,
    Q = (W + κ·Q_twin)/(N + κ), κ = `obsBackoff` (default 1). At the root actor's first decision after it saw something
    new they get priors from one evaluation of that world (the net sees the cards). Edges are keyed in the acting
    player's view.
  - **Sanctum gate (14 positions × 2 seeds, 96/400/800 sims): obs keys 13/12/13 of 28** (object 16/13/13, card
    6/5/9). The wrong-way lean is gone, but the order is not dominated in the engine's card texts. Void Burrower
    reveals the top **two**, plays one and recycles the rest. Burrower first plays the better of A, B *and* lets
    Sanctum filter C, D for the next draw. Sanctum first can dig deeper for the immediate play but leaves the next draw
    unfiltered; keeping both cards gives the same play and a worse next draw. With paired worlds and the net's greedy
    follow-up, the gap at the next quiet state is ≤ 0.015, positive in 7 positions and negative in 5 (pos 11:
    −0.05 ± 0.018). This gate can't confirm a fix; it now needs Jonathon's judgement of the rule.
  - **Generality gate: Mordekaiser, Kai'Sa ("When I conquer, draw 1") + Zaun Warrens ("discard 1, then draw 1") /
    Ruined Monastery ("may discard 1 and channel")**. Drawing first is never worse: the same two cards are drawn in
    both orders, and drawing first only adds the new card to the discard choice. Positions: 63 from 720 SearchAI games;
    33 where the order can change the outcome (paired-world check). 4 seeds each. Right order chosen: object 58/132
    (96) and 56/132 (400); obs keys 72/132 and 71/132. Paired with object on the same position and seed: 96 sims
    +29/−15 (sign test p 0.049), qR−qW +0.012 ± 0.005 per position; 400 sims +36/−21 (p 0.063), +0.011 ± 0.005. κ = 4 at 400
    sims was weaker than κ = 1 (vs object +33/−24; vs κ = 1: qR−qW −0.003 ± 0.002), so the default stays 1.
  - **No strength loss: head-to-head, obs keys on vs off at 96 sims** (same epyc-2 step 39,000 weights both sides, CPU
    inference on the EPYC, 200 seat-swapped deal pairs over deal seeds 1/2/3, per-game rng): **211–189 (52.7%, 95%
    47.9–57.6%, +19 Elo, −15 to +53)**; per deal pair obs keys won both seats 44 times, lost both 33. No errors, no
    timeouts.
  - **Recommendation**: worth an A/B in epyc-3 self-play, not a straight switch. It fixes a measured, general gap and
    doesn't lose at 96 sims, but it costs evaluations (below) on a box whose one GPU is shared with the trainer.
    Single-observer limits remain: the other player's decisions are still pooled over its hidden hand, and
    determinisation still ignores what the opponent's play reveals.
  - **Cost** (HashEvaluator, 34 SearchAI-game positions, 96 sims): 1.00 → 1.67 network evaluations per simulation
    (0.25 informed evaluations after a new observation, 0.41 twin prior fills, mostly at the other player's decisions),
    +10% CPU per simulation.
  - Tests: `tests/ai/selfplay/obs-keys.test.ts` covers off = the golden results; no leak (observation, next-decision
    signature and edge views equal in every world the root actor can't tell apart, over 200+ states); same seed, same
    search; rollbacks masked; the tree splits after Sanctum's look. Python config validation; train-eval
    `--mine-obs-keys`; sims-match suffix `o`.
  - Head-to-head 211–189 split by the deck each side piloted (non-mirror games, about 70 per deck; each rate has a
    95% interval of roughly ±11 points, so none is significant alone): Azir 62% with obs keys vs 52% without,
    Mordekaiser 52% vs 35%, Rek'Sai 38% vs 31%, Vex 70% vs 59%. Every deck is higher, none worse; Rek'Sai's gap is
    not specially helped. Mirrors 47–57. 96 sims, step-39,000 weights on both sides.
  - Merged switched off (2026-12-02), per the review: not in the epyc-3 launch. Going on needs an A/B in self-play;
    cost 1.67 network evaluations per simulation on a GPU the trainer shares.

## 2026-12-01 (late) — Independent review; playbook; epyc-3 launch slimmed

- **Review** of 2026-11-29 to 2026-12-01 by a separate model (`reports/Review last 48h 2026-12-01.md`, not in git).
  Verdict: mostly the right direction. Corrections to earlier statements:
  - The Sanctum/Void Burrower order is **not** a valid test of the search. Under the engine's rules (and Jonathon
    confirms the Void Burrower decision is made before Sanctum's look) the two orders trade a better card to play now
    against a filtered next draw; on paired deals the gap is ≤ 0.015 and goes both ways. "The search provably failed"
    does not stand.
  - Rek'Sai with SearchAI in both seats is 42%, not about 50%.
  - The SearchAI eval is near saturation: 631–53 (92%) when SearchAI isn't on Vex, 166–110 when it is (12 evals from
    step 23,841). Training-game Elo vs SearchAI: about +6.5/h over the first 40 h of epyc-2, about +3.3/h over the last
    24 h. Value loss on unseen games 0.61 (training batches 0.26); held-out correlation flat since about step 16,000.
- **New:** `docs/ai/sticking-point-playbook.md` (steps for a deck, matchup or behaviour that won't improve, what is
  allowed, binding habits) and a `CLAUDE.md` rule pointing to it. Card-specific rules are out even when never-worse.
- **Jonathon's answers (2026-12-01):** Void Burrower is decided before Sanctum's look (engine correct); random
  battlefield selection is right; Vex's stun hits tokens (engine correct); the net may be trained to predict the
  opponent's hidden cards as a graded target, never as an input; seen-card memory goes into schema v2.
- **epyc-3 (`e3/integration`, 7b426ed):** merged with main; config slimmed so only the schema changes at launch: env
  filters as epyc-2 (the file had the four stage-2 filters off), opponent mix as epyc-2 (SearchAI 5%, not 9%),
  `fastNoise` true as epyc-2; eval `epyc2` 80 / `searchai` 40 / `searchai:strong` 20 / `bot` 20. The home-PC trial and
  A/B night are dropped: the switch happens on the EPYC with the step-0 mirror eval as the check.

## 2026-12-02 — epyc-3: seen-card memory, known-card determinisation, hidden-card head (branch `e3/integration`)

Approved by Jonathon on 2026-12-01 after the review of the last 48 hours (§5–§6, §8). Spec: `docs/ai/epyc-3-spec.md`
§4.6, §5.5, §1 items 30–32 (and §1, §6 brought in line with the slim launch of 7b426ed: opponent mix and `fastNoise` as
epyc-2, the frozen epyc-2 with 80 games the main eval line).

- **Seen-card memory** (`src/engine/known.ts`, `state.ex.known`). Per player, the identities of cards in zones hidden
  from them that they legitimately know: the cards The Candlelit Sanctum left on top (and their order), a card revealed
  and recycled to the bottom, a unit Rebuke or Bedeviling Stranger returned to hand, The Good Stuff returning to hand,
  a mulligan's recycled cards. Entries `[card | null, zone instance, group]`: exact deck positions; several cards
  recycled at once form a group (random order, CR 416.4); hands, facedown and set aside are counts (a copy leaving in
  sight, or any card leaving unseen, costs a known copy, so which object holds a known card never carries
  information). Gained from the state the player was last shown and the step's `reveal` / `revealedFromDeck` /
  `lookedAt` / `draw` / `recycle` / `burnOut` events; a known top card drawn is followed into the hand; lost on another
  player's private look, a shuffle, an unseen reorder or move. **Off unless started** (`startKnownTracking`; every
  schema-v2 process starts it, `KNOWN_TRACKING`, `RIFTFORGE_KNOWN=0|1`). Engine footprint: the new file, one call in
  `applyAction` (not on a rollback or cancel), the field's type, one `delete` in `aliasView` (never in a view). No
  Decision / Action or UI change; with the record off states, events and views are byte-identical.
- **Schema v2 columns** (appended; hash **3747784266**, G 187, F 136, A 153, S 282; v1 unchanged): globals
  `me:deckKnownTop`, `me:deckKnown`, `opp:deckKnownTop`, `opp:deckKnown`, `opp:handKnown`, `me:handKnownByOpp`; on the
  unseen rows (one per owner and card) `kn:hand`, `kn:facedown`, `kn:deckTop`, `kn:deckNext`, `kn:deckDeep`,
  `kn:other`; on my own hand rows `kn:oppKnows`. Read as counts from my own record only (the opponent's only for its
  entries on my hand).
- **Determiniser** `determinize(real, p, r, {known})`: exact positions keep their card, a group's known cards are dealt
  inside the group, a hand's / facedown zone's known cards go to random members of that zone; the rest as before.
  Always, when the record exists: the other players' records are rewritten to the dealt world, so a search never
  reads another player's true private knowledge. Without `known` the deal is the old one (same rng draws; tested).
  Switches, **all off**: `search.knownCards` (self-play; `evalSearch` inherits it), `SearchOptions.knownCards`
  (SearchAI; stays off so the yardstick does not move), `AnalyseOptions.knownCards` (coach worlds and hand reads).
  `config/train-epyc-3.yaml` lists it commented out, a staged switch (spec §7.4) after a paired home-PC match.
- **Hidden-card prediction head** (a training target only; Jonathon's ruling 2026-12-01: the true cards are the answer
  key, never an input; not used in search). `selfplay.recordHidden` (needs `recordAux`) writes shard trailer version 2
  with the opponent's hidden hand and facedown cards per record: one entry per distinct card `[cardIdx u16, nHand u8,
  nFacedown u8]`, aligned with the encoder's opponent unseen rows, and flag 32 (about 4 + 4n bytes per record). Also
  `model.hid: 2` (`hid_head` on entity tokens, zero last layer, created last; the surgery builds it with `--hid 2`,
  the default) and `train.hidWeight` (default 0; per-copy BCE weighted by the unseen copies; `loss_hid`, `held_hid_*`).
  Every default is byte-identical to before (v1 and trailer-v1 bytes, model init and outputs, the trainer step). The
  epyc-3 and home-trial configs record the labels and build the head with weight 0. Built in its own clone
  (`e3/hidden-labels` 65de11e), merged.
- **Tests**: `tests/cards/known-cards.test.ts` (13: Sanctum keep both / recycle both / recycle one / the two known top
  cards recycled together later (a group again); Void Burrower play one / none; Rebuke; another copy played; a card hidden facedown; The Good Stuff; a revealed top card drawn; a private
  look; burn out; mulligan), `tests/ai/known.test.ts` (9: the record changes nothing else over random games; visibility
  rule = `hiddenIdsFor`; every entry true and hidden from its observer; Sanctum / Rebuke / group / revealed top in the
  determiniser; determinism; the old deal without `known`), `tests/ai/encode/known.test.ts` (8, schema v2: columns on
  scripted states for both players; leak test with the record and `known` on and off; counterfactual worlds — a
  player's `kn:*` columns are equal whenever their observations are; the opponent's record outside my hand changes
  nothing), `tests/ai/selfplay/hidden-labels.test.ts` (5), `python/tests/test_hidden_head.py` (9). The existing leak
  and v2 tests now play their games with the record (schema v2); `tools/fuzz-lib.ts` starts it under
  `RIFTFORGE_KNOWN=1`.
- **Surgery re-done** from a copy of epyc-2 step 42,500 (`runs/e3-surgery/`, not in git; epyc-2's run directory only
  read): `epyc2-final-v2.pt` sha256 7802a371…; level 2 bit-identical on 2,032 positions (2,000 held-out + 32 fixture) in
  the tool and on 2,256 positions (2,000 real + 256 synthetic) in `test_epyc3_surgery.py`: max |value diff| 0, max
  |logit diff| 0.
- **Cost**: with the record off (v1, the default) nothing changes. Schema v2 self-play with the record on vs off
  (`tools/perf-golden.ts selfplay`, 24 games each side by side, uniform evaluator, identical games): 8.59 → 8.92 ms per
  simulation (**+3.8%**; +6.3% before the fast paths). `determinize()` on states with the record +11%, `known` on +1.4%
  more. In epyc-3 the record is on from launch, so expect about 3–4% fewer games/h than epyc-3 without it.
- **Gates** (e3/integration c1ead4e + docs): `npx tsc -p .` clean (the 3 known `sharp` errors); full suite 9,534
  tests: 9,532 pass, 1 fail (`tests/ui/art.test.ts`, `sharp`), 1 todo (RJ#906); pytest 175 passed, 2 skipped (with
  `RIFTFORGE_E3_CKPT` on the step-42,500 copy, so the real level-2 test ran); fuzz 200 games, 0 signatures, 0 new
  repros, and the same 200 games with `RIFTFORGE_KNOWN=1` (identical 29,197 actions, 0 signatures); perf-golden
  against a baseline recorded on 7b426ed before any change: **664/664 hashes equal**; leak tests green under v1 and v2;
  surgery exactness bit-identical (above).

## 2026-12-02 — epyc-3 pre-launch review (independent; `e3/integration` 36bf4ec)

No code change. Docs and runbook corrected; everything below ran on the EPYC beside epyc-2, CPU only, `nice -n 19`.

- **Gates on 36bf4ec:** `npx tsc -p .` 3 known `sharp` errors; full suite 9,541 tests: 9,539 pass, 1 fail
  (`tests/ui/art.test.ts`), 1 todo (RJ#906); pytest 174 passed, 3 skipped (13 passed in `test_epyc3_surgery.py` with
  `RIFTFORGE_E3_CKPT` on a copy of step 46,750); fuzz 200 games seed 1, 8 workers: 27,959 actions, 1 known soft
  signature (long game), 0 new repros, and the same 200 games under `RIFTFORGE_SCHEMA=2 RIFTFORGE_KNOWN=1` (identical
  27,959 actions). Leak tests green under v1 and v2 (in the suite). The counterfactual-worlds test of the `kn:*`
  columns (`tests/ai/encode/known.test.ts`) also passed on 160 further seeds (100–259, 500 steps each).
- **Surgery rehearsed on a copy of epyc-2 step 46,750:** level 2 bit-identical on 2,032 positions (2,000 held-out + 32
  fixture). With `--frames` it took about 4 minutes on the loaded box, not "under a minute".
- **CPU dry run of `config/train-epyc-3.yaml`** (scratch run dir; 6 workers, 16/8 sims, batch 32, `minPositions` 300,
  both `allowCpu` keys, that surgered file as `initFrom` and `eval.anchor`): the first end-to-end run of the torch
  path with schema v2. Surgery guard passed; servers loaded slots 0, 1, 2, 3; 162 trainer steps on v2 shards
  (1,335 of 1,335 records read back with flag 32 and aux labels, frames 43.3 KB, 90% of frames with a non-zero
  seen-card column); hot reload; step-0 eval ran through slot 3 (`epyc2` 2–2, SearchAI 2–0, strong 2–0, bot 2–0: four
  and two games, plumbing only); `scripts/stop.sh` left no process behind; 0 errors. Not covered: CUDA, bf16, GPU memory
  with 4 servers and the trainer on the 8 GB card.
- **Rollback rehearsed:** a scratch copy of epyc-2 (`latest.pt` step 46,750, 80 shards, 12 held-out files) resumed on
  this code with `config/train-epyc-2.yaml` (schema 2349895024, "continuing the stored average (22909 updates)").
- **Config:** resolved epyc-3 equals epyc-2's live `resolved.json` / `config.json` except `encoder.schema`, the eval
  line-up, `recordAux` / `recordHidden`, `model.aux` / `hid`, `initFrom`, `minPositions` 200k, `warmupSteps` 1000,
  `perPositionCap` 3 and keys at their off values.
- **Corrected:** the fresh-metric reference "1.012 / 0.579" (TRAINING §11, spec §7.3, the config comment) predates the
  stage-2 filters; epyc-2 reads `fresh_pi_ce` 0.873 / `fresh_v_mse` 0.586 over steps 42,000–46,850 (21 checkpoints;
  single checkpoints 0.859–0.877 / 0.563–0.606), so the old reference could not have caught a policy regression.
  TRAINING §11: the merge is `git merge --ff-only e3/integration` after epyc-2 stops (the branch is not on origin), the
  home-PC trial line removed, the orphan warning (a closed tmux window orphans the children).
- **Noted, not changed:** the step-0 mirror vs `epyc2` cannot detect a wrong surgery (both sides are the same file); it
  checks the slot plumbing. The surgery checks are the exactness test and the first 2 h of training-game results vs
  SearchAI and the bot against epyc-2's last 12 h. `known.ts` follows a known top card into the hand when the draw comes
  after another player's look in the same step (`l < di`); no card script can reach it today (every private look is
  followed by a decision, which ends the step and drops the entry), so it is a note for future scripts.

## 2026-12-02 — epyc-3 launched; thermal guard fix

- **Switch at 11:03** after the pre-launch review (GO WITH FIXES, runbook fixes in f0db326) and the self-ladder:
  epyc-2 stopped cleanly at step 47,988 (marker in its events.jsonl); `main` fast-forwarded to `e3/integration`;
  schema v2 regenerated (3747784266); surgery from `runs/epyc-2/ckpt/step_47988.pt`: exactness level 2 bit-identical
  on 2,032 positions, `test_epyc3_surgery.py` 13 passed on the real checkpoint; `epyc2-final-v2.pt` sha256 b1fcf862….
  Launch: 4 servers, 120 workers, all four slots loaded on every server, anchor = the surgered file; GPU 2.5 of 8 GB at
  start; step-0 eval vs epyc2 80 / searchai 40 / searchai:strong 20 / bot 20 started 11:03:35.
- **epyc-3 step-0 checks (13:08, 2 h 5 min after start, all pass):** step-0 eval epyc2 38–42 (47.5%, inside 32–48 of
  80; plumbing only, same weights), searchai 35–5, searchai:strong 15–5, bot 19–1. No engine errors, no OOM,
  failedBatches / oomSplits 0 on all four servers, 0 worker restarts. Self-play 4,721 games/h (epyc-2 over its last
  restart: 4,365/h). Training games, first 2 h (n ≈ 350 each) vs epyc-2's last 6 h (n ≈ 600): SearchAI 80% [75–84]
  vs 82% [79–85], bot 96% vs 95%, best 47% vs 51%. Trainer waiting for minPositions (199,817 of 200,000 at 13:08).
- **epyc-3 step 1,500 eval (15:55):** epyc2 35–45 (43.8%, Elo −43, 95% −120 to +32), searchai 36–4, searchai:strong
  19–1, bot 20–0. No errors. Unseen-game losses over the first 8 distinct readings (steps 300–2,550): value 0.587,
  policy 0.854 (EMA weights); epyc-2's last: value 0.569, policy 0.879 (step 47,950; reference band 0.586 / 0.873).
  No regression. Throughput by positions (the status line's games/h uses another window): epyc-3 97.8k positions/h
  and 572 steps/h over 2.4 h, epyc-2 88.2k and 517 over its last 12 h.
- **epyc-3 step 3,000 eval (18:29, 7,466 s):** epyc2 37–43 (46.3%, Elo −26, 95% −105 to +51), searchai 34–6,
  searchai:strong 17–3, bot 20–0. No errors. Both evals together vs epyc2: 72–88 of 160 (45.0%, Elo −35, 95% −90 to
  +20): level with the init net, no sign yet of gain from the `kn:*` inputs. Unseen-game losses at step 4,050–4,200
  (10.8k positions): value 0.592, policy 0.875 (raw 0.607 / 0.890), within the reference band's noise.
- **epyc-3 step 4,500 eval (21:02, 7,287 s):** epyc2 40–40 (50.0%), searchai 34–6, searchai:strong 16–4, bot 19–1.
  No errors. Three evals together vs epyc2: 112–128 of 240 (46.7%, Elo −23, 95% −68 to +21): still level with the
  init net. Unseen-game losses at step 5,650: value 0.597, corr 0.637, policy 0.866 (step 4,200: 0.592 / 0.645 / 0.875);
  the value drift is small and inside the reading-to-reading noise so far, watched.
- **epyc-3 evals 6,000–10,500 (to 2026-12-03 ~06:00):** vs epyc2 39–41, 37–43, 40–40, 40–40; searchai 33–34 of 40,
  searchai:strong 18–2 at 9,000 and 10,500, bot 19–20 of 20. No errors. Steps 1,500–10,500 together vs epyc2: 268–292
  of 560 (47.9%, Elo −15, 95% −44 to +14). epyc-2's self-ladder gained +65 ± 10 Elo per 10k steps at its end, so
  epyc-3 is so far improving more slowly than epyc-2 was (setups differ: anchor eval vs ladder; to be checked).
  Unseen-game losses at step 12,150: value 0.583, corr 0.649, policy 0.864.
- **epyc-3 step 12,000 eval (10:19, 8,057 s):** epyc2 42–38 (52.5%), searchai 31–9, searchai:strong 17–3, bot 20–0. No
  errors. Steps 1,500–12,000 vs epyc2: 310–330 of 640 (48.4%, Elo −11, 95% −38 to +16). SearchAI 31–9 is the lowest of
  the series (n = 40 each; not significant alone). Paired `search.knownCards` match (epyc-3 step 12,000, on vs off,
  400 games, CPU server, `train-eval --mine-known-cards`, feat/hid-deal cbc58c5) started 08:36.
- **Paired `search.knownCards` match result (13:41):** epyc-3 step 12,000, knownCards on vs off (same net, 96 sims,
  200 seat-swapped deals): **209–191 (52.3%, +16 Elo; paired by deal, 95% −13 to +44)**, 0 errors. Deal pairs: 131
  split, 39 won both seats, 30 lost both. No sign of harm; a large play-time gain is ruled out.
- **epyc-3 step 13,500 eval (13:10, 8,413 s):** epyc2 41–39, searchai 36–4, searchai:strong 15–5, bot 20–0. Steps
  1,500–13,500 vs epyc2: 351–369 of 720 (48.8%, Elo −9, 95% −34 to +17). Ladder match epyc-3 step 13,500 vs step
  1,500 (400 games, CPU) started 13:50.
- **feat/hid-deal merged** (`search.hidDeal`, off; `train-eval --mine-known-cards`). Full suite on the branch: 9,550 of
  9,552 pass; the two not passing are the RJ#906 TODO and tests/ui/art.test.ts (needs the optional `sharp` module, not
  installed on the EPYC). **`search.knownCards: true`** in config/train-epyc-3.yaml, applied at the restart after the
  step 15,000 eval (marker in events.jsonl). Rollback: comment the key out and restart.
- **epyc-3 step 15,000 eval (16:06, 8,714 s):** epyc2 **49–31 (61.3%, Elo +80, 95% +4 to +164)**, searchai 37–3,
  searchai:strong 17–3, bot 20–0. The first eval clearly above the anchor (one eval; with the earlier ones, steps
  1,500–15,000: 400–400 of 800, 50.0%). **Restarted 16:07 at step 16,275 with `search.knownCards` on** (self-play and
  evalSearch, so both the net and the epyc2 anchor in evals). The launcher's resume eval (step 16,275) is the first of
  the knownCards eval series.
- **epyc-3 step 16,275 eval (18:15, 5,209 s; first with knownCards on for both sides):** epyc2 39–41 (48.8%, Elo −9,
  95% −87 to +68), searchai 37–3, searchai:strong 19–1, bot 20–0, 0 errors. Fresh (unseen self-play) losses at step
  17,350: value MSE 0.559, policy CE 0.831 (step 12,150: 0.583, 0.864). No engine errors in the run so far.
- **Ladder match result (19:54): epyc-3 step 13,500 vs step 1,500** (400 games = 200 seat-swapped deals, CPU, same
  search for both, knownCards off): **211–189 (52.8%, +19 Elo; paired by deal, 95% −9 to +48)**, 0 errors. Deal pairs:
  131 split, 40 won both seats, 29 lost both. Over these 12,000 steps epyc-3 gained less than epyc-2's late self-ladder
  rate (+65 per 10k steps, so about +78 expected); the interval's top end (+48) is below that. So epyc-3 is improving,
  but more slowly than epyc-2 did at the end. Not acted on yet (sticking-point playbook: next is to check whether the
  comparison is like for like).
- **epyc-3 step 18,000 eval (21:25):** epyc2 41–39 (51.3%, Elo +9, 95% −68 to +87), searchai 35–5, searchai:strong
  18–2, bot 20–0, 0 errors. knownCards series so far (steps 16,275–18,000): 80–80 vs epyc2. Fresh losses at step
  19,200: value MSE 0.624, policy CE 0.852 (step 17,350: 0.559, 0.831; one fresh window each, noisy). Note on the
  ladder comparison: epyc-2's +65/10k came from matches against nets trained without the stage-2 filters, so it
  overstates a like-for-like rate by an unknown amount.
- **epyc-3 step 19,500 eval (00:15, 2026-12-04):** epyc2 39–41 (48.8%, Elo −9, 95% −87 to +68), searchai 33–7,
  searchai:strong 20–0, bot 20–0, 0 errors. knownCards series (steps 16,275–19,500): 119–121 of 240 vs epyc2 (Elo −3,
  95% −47 to +41). Fresh losses at step 20,800: value MSE 0.557, policy CE 0.825 (back down from 0.624 / 0.852 at
  19,200, so that rise was batch noise).
- **epyc-3 step 21,000 eval (02:45):** epyc2 44–36 (55.0%, Elo +35, 95% −41 to +114), searchai 34–6,
  searchai:strong 18–2, bot 20–0, 0 errors. knownCards series (steps 16,275–21,000): 163–157 of 320 vs epyc2 (Elo +7,
  95% −32 to +45). Fresh losses at step 22,250: value MSE 0.581, policy CE 0.817.
- **epyc-3 step 22,500 eval (05:20):** epyc2 44–36 (55.0%, Elo +35, 95% −41 to +114), searchai 36–4,
  searchai:strong 14–6, bot 19–1, 0 errors. knownCards series (steps 16,275–22,500): 207–193 of 400 vs epyc2 (Elo +12,
  95% −22 to +46). Fresh losses at step 23,700: value MSE 0.551, policy CE 0.820. Ladder match step 22,500 vs 16,275
  (both trained and searching with knownCards; 400 games, CPU) started 05:30.
- **epyc-3 step 24,000 eval (08:15):** epyc2 42–38 (52.5%, Elo +17, 95% −59 to +96), searchai 36–4,
  searchai:strong 19–1, bot 20–0, 0 errors. knownCards series (steps 16,275–24,000): 249–231 of 480 vs epyc2 (Elo +13,
  95% −18 to +44). Fresh losses at step 25,300: value MSE 0.532, policy CE 0.802, the lowest yet on both.
- **epyc-3 step 25,500 eval (10:50):** epyc2 44–36 (55.0%, Elo +35, 95% −41 to +114), searchai 33–7,
  searchai:strong 18–2, bot 20–0, 0 errors. knownCards series (steps 16,275–25,500): 293–267 of 560 vs epyc2 (Elo +16,
  95% −13 to +45). Fresh losses at step 26,700: value MSE 0.568, policy CE 0.819.
- **Ladder match result (11:34): epyc-3 step 22,500 vs step 16,275** (both trained and searching with knownCards;
  400 games = 200 seat-swapped deals, CPU, 96 sims, same setup as the 13,500 vs 1,500 match): **224–176 (56.0%, +42 Elo;
  paired by deal, 95% +14 to +70)**, 0 errors. Deal pairs: 132 split, 46 won both seats, 22 lost both. Over 6,225 steps
  that is about +67 Elo per 10k steps (roughly +22 to +112), against about +16 per 10k (−8 to +40) for steps
  1,500–13,500. So epyc-3 is now clearly improving, at about epyc-2's late rate. Whether knownCards caused the speed-up
  or it is a later training phase can't be told from these two matches (different nets, different windows).
- **`train.hidWeight: 0.2`** in config/train-epyc-3.yaml (the next staged switch, spec §5.5; one change at a time:
  knownCards has run ~10k steps with no harm). Applied at the restart after the step 27,000 eval (marker in
  events.jsonl). Training target only; search is unchanged (`search.hidDeal` stays 0). Gate: `held_hid_bce` below
  log 2 (0.693) and falling, `held_hid_hand_mae` falling, fresh value / policy not worse beyond their batch-to-batch
  noise (about ±0.03 value MSE). Rollback: set 0.0 and restart. 14 hidden-head Python tests pass.
- **epyc-3 step 27,000 eval (13:38):** epyc2 47–33 (58.8%, Elo +61, 95% −14 to +143), searchai 38–2,
  searchai:strong 17–3, bot 20–0, 0 errors. knownCards series (steps 16,275–27,000): 340–300 of 640 vs epyc2 (Elo +22,
  95% −5 to +49). **Restarted 13:41 at step 28,296 with `train.hidWeight: 0.2`** (marker in events.jsonl). Baseline
  before it: fresh value MSE 0.545 (corr 0.67), policy CE 0.784 (EMA, 10,723 new positions); held-out games value MSE
  0.516 (corr 0.69), policy CE 0.882. First steps: `loss_hid` 0.364 at step 28,350 (note: log 2 is an easy bar, since
  most unseen copies are not in hand; the real test is beating plain decklist odds, still to be measured).
- **epyc-3 step 28,296 eval (resume, 15:50; first with hidWeight on):** epyc2 43–37 (53.8%, Elo +26, 95% −50 to
  +105), searchai 36–4, searchai:strong 16–4, bot 20–0, 0 errors. Hidden head at step 29,500: `held_hid_bce` 0.610 →
  0.458 → 0.322 → 0.240 over the first four checkpoints (falling; below log 2); predicted opponent hand size 14.9 →
  7.4 vs true 3.2 (MAE 4.2): still too high, as expected while the EMA weights (decay 0.999) catch up with a head that
  started at zero (training `loss_hid` 0.171). Value / policy: held-out games value MSE 0.514 (corr 0.69), policy CE
  0.885, unchanged from before the switch (0.516, 0.882); fresh 0.543–0.579 / 0.787–0.808, within batch noise.
- **epyc-3 step 30,000 eval (18:55):** epyc2 47–33 (58.8%, Elo +61, 95% −14 to +143), searchai 35–5,
  searchai:strong 17–3, bot 20–0, 0 errors. Series since knownCards (steps 16,275–30,000, ten evals): **430–370 of 800
  vs epyc2 (53.8%, Elo +26, 95% +2 to +50)**, the first time the combined interval is above the anchor. Hidden head at
  step 31,250: `held_hid_bce` 0.166, predicted opponent hand 2.81 vs true 3.19 (MAE 0.82; it was 14.9 / 11.7 at the
  first checkpoint). Held-out games value MSE 0.522 (corr 0.69), policy CE 0.886: inside the 0.515–0.522 range the
  same set showed in the 8k steps before hidWeight went on. Next: measure the head against plain decklist odds on
  unseen games (the §5.5 gate before any `search.hidDeal` match).
- **epyc-3 step 31,500 eval (21:40):** epyc2 **50–30 (62.5%, Elo +89, 95% +13 to +174)**, searchai 37–3,
  searchai:strong 18–2, bot 20–0, 0 errors. Series since knownCards (steps 16,275–31,500, eleven evals): 480–400 of
  880 vs epyc2 (54.5%, Elo +32, 95% +9 to +55). Hidden head at step 32,800: `held_hid_bce` 0.163, hand 2.89 vs 3.19
  (MAE 0.67). Held-out games value MSE 0.521 (corr 0.69), policy CE 0.888.
- **Hidden head vs plain decklist odds (step 32,750, EMA; held-out 16,517 positions / 568 games, and 19,137 fresh
  positions / 664 games written after the checkpoint; scratchpad hidgate/RESULT.md, not in git):** hand BCE per copy:
  plain odds 0.3091 / 0.3135, the current (uniform, knownCards) deal 0.3050 / 0.3099, head as is 0.3067 / 0.3106 (beats
  plain odds, 95% CI excludes 0; not the current deal: it under-counted the hand, 2.89 vs 3.18), head rescaled to the
  known hand size 0.3013 / 0.3056 (beats the current deal by 1.2–1.4%, CI excludes 0). Gains are against Vex and Azir
  and in turns 4–12; worse against Rek'Sai and in turns 12+. Facedown: the head is worse than the current deal (+3–5%).
  `held_hid_bce` ≈ plain odds' value, so "below log 2" never measured skill. Next step: the paired `search.hidDeal`
  match (the deal draws a fixed hand size, so it uses the head's relative weights, like the rescaled version).
- **epyc-3 weekend (2026-12-04 21:40 → 12-07 02:00), steps 31,500–62,550, no restarts, 0 engine errors, 201k
  self-play games, 120 workers, ~3,500 games/h.** Evals vs epyc2, steps 33,000–60,000 (19 evals): 922–598 of 1,520
  (60.7%, Elo +75, 95% +58 to +93); first half (33,000–46,500) 474–326 (59.3%), second half (48,000–60,000) 448–272
  (62.2%). SearchAI 34–39 of 40, searchai:strong 16–19 of 20, bot 19–20 of 20 throughout. Since knownCards (steps
  16,275–60,000): 1,402–998 of 2,400 (Elo +59, +45 to +73). Hidden head: hand 3.19 vs 3.19, MAE 0.35 (0.57 at 34,200).
  Fresh losses at ~62,500: value MSE 0.52–0.59, policy CE 0.746–0.754 (0.80–0.82 at 31,000). Held-out games (from
  2026-12-02) drift up: value MSE 0.533, policy CE 0.917 (0.521, 0.888 at 32,800), read as the policy moving away
  from old search targets while fresh policy CE falls. Checkpoints before step 37,750 are pruned by
  `train.keepCheckpoints` (100); the ladder copies of 1,500 / 13,500 / 16,275 / 22,500 / 32,750 are in the scratchpad.
- **The hidDeal paired match started 2026-12-04 21:51 never played** (its processes ended with the Claude session).
  Restarted 2026-12-07 02:02, detached (setsid): step 62,500 with `--mine-hid-deal 0.5` vs itself at 0, 400 games, then
  ladder step 62,500 vs 32,750 (400 games).
- **Decision (Jonathon, 2026-12-07): the net must understand cards by what they are and do, not only by identity.**
  **`model.cardIdDropout: 0.1`** in config/train-epyc-3.yaml, applied at the restart after the step 61,500 eval (marker
  in events.jsonl). Each card already enters with 282 static features (type, domain, costs, Might, 23 keywords with
  values, 43 tags, 95 `fx:*` effect verbs, a 32-d rules-text embedding); the dropout hides the per-card identity
  embedding for 10% of entities in training, so the net has to read those cards from their features. The rule-D
  offline A/B (docs/runs/home-e3-ab-2026-11-30.md) was never run; the live gate stands in: fresh value corr / policy CE
  not worse beyond batch noise over 24 h. Rollback: 0 and restart. This is a trainer change, so the hidDeal match
  (fixed step 62,500 net) is unaffected.
- **Checkpoint archive (2026-12-07, Jonathon asked for it):** `train.keepCheckpoints` (100) prunes everything older
  than ~25k steps. A user crontab job (`*/10 * * * * ~/ckpt-archive/archive.sh`, not in git) copies every epyc-3
  checkpoint at a multiple of 1,500 steps (the eval steps) to `~/ckpt-archive/epyc-3/` (~78 MB each). Already there:
  steps 1,500, 13,500, 16,275, 22,500, 32,750 (copies kept from ladder matches) and 39,000 onwards. Stop it by removing
  the crontab line.
- **epyc-3 step 61,500 eval (02:17):** epyc2 48–32, searchai 37–3, searchai:strong 18–2, bot 19–1, 0 errors.
  **Restarted 02:20 at step 62,723 with `model.cardIdDropout: 0.1`** (marker in events.jsonl). Baseline for the 24 h
  gate: fresh value MSE 0.52–0.59 (corr ~0.67), policy CE 0.746–0.754; held-out games 0.533 / 0.917.
- **Probes on epyc-3 step 61,500 (EMA, CPU; held-out 16,517 positions / 568 games of 2026-12-02, fresh 21,151 / 720
  games written after the checkpoint; 95% CIs by game; scratchpad probes/RESULT.md, not in git):**
  - *Battlefield-slot swap* (the trainer's `BfSwap`): mean |v − v_swapped| **0.145** held-out (0.136–0.155), 0.159
    fresh, the same as epyc-2's 0.145, so 60k steps did not teach the invariance. Averaging both views raises value
    corr +0.009 (+0.001 to +0.016) held-out, +0.008 fresh. Largest in turns 4–8. So `train.bfSwapProb 0.5` is worth its
    slot: next, after cardIdDropout's 24 h gate.
  - *Name-blind* (every `card_emb` row → unknown, the 282 static features kept): value unchanged (corr −0.0002,
    −0.016 to +0.017), so the value head reads cards by features. Policy CE **+0.030** held-out (+3.3%), **+0.065**
    fresh (+8.6%), against epyc-2's +1.4% (design B §2.12): the policy has come to lean on names. Per deck (only cards
    no other pool deck uses, positions with ≥ 3 of them), fresh policy CE: Azir +0.034, Mordekaiser +0.023, Rek'Sai
    +0.026, Vex +0.051, all CIs above 0. This is the baseline cardIdDropout should shrink; rerun the probe after a
    few days of dropout.
- **Gate step 3 for `search.hidDeal`: no gain, stays off (2026-12-07 08:03).** Step 62,500 (EMA, trained head) with
  `search.hidDeal 0.5` against the same net with 0, 96 sims both sides, 400 games = 200 seat-swapped deals (CPU, nice 19;
  scratchpad hiddeal2/, not in git): **49.3%** (197–203, 0 draws, 0 timeouts, 0 errors), paired 95% CI 45.1–53.5%,
  **−5 Elo (−35 to +24)**; deals won in both seats 35, lost in both 38 (sign test p 0.82). The weighted deal doesn't
  help search at this strength, so there is nothing to check against SearchAI and the bot; `search.hidDeal` stays 0.
  Consistent with the gate's earlier finding that the head is weakest where search would use it most (facedown cards,
  Rek'Sai, turns 12+). Retry only after the head improves (re-run hidgate's unseen-games check first).
- **Ladder: epyc-3 step 62,500 vs step 32,750 (2026-12-07 14:09):** 55.3% (221–179, 0 draws / timeouts / errors),
  paired 95% CI 50.8–59.7%, **+37 Elo (+6 to +68)**; deals won in both seats 52, lost in both 31 (sign test p 0.03).
  EMA weights, 96 sims both sides, no noise, 200 seat-swapped deals (CPU, nice 19; scratchpad ladder6/). No config change
  inside the window (hidWeight went on at 28,296, cardIdDropout at 62,723). So **about +12 Elo per 10k steps (+2 to
  +23)** over the last 30k steps, against epyc-2's +65 ± 10 at its end and +67 per 10k for epyc-3's 16,275 → 22,500.
  Progress against its own past is slowing while the epyc2 anchor still edges up (59.3% → 62.2% between the two halves
  of 33,000–60,000). Not acted on yet: it is the main input to the epyc-4 talk (pool, model size). The large-vs-medium
  test (offline) comes next.
- **Coach (branch `nn-coach-review`, not on main): epyc-3 calibration.** `tools/calibrate-nn.py` on epyc-3 step 64,500
  (EMA; 400 shard files the checkpoint had not seen = 3,200 games / 95,566 positions; checked on the 484-game held-out
  set). The v2 net is already close to calibrated: on held-out games ECE 0.029 raw → 0.010 calibrated, Brier 0.1327 →
  0.1318; the 96-sim search value is left uncorrected (the fit gains nothing). Unlike epyc-2's, no turn stage is "mostly
  the matchup": in turns 0–3 the decklists and who goes first explain 83% of the net's skill, not ≥ 100%, so reviews
  no longer star early turns. Written to `data/nn-calibration-v2.json`; `NN_CALIBRATION_PATH` picks it under
  RIFTFORGE_SCHEMA=2 (v1 keeps `data/nn-calibration.json`). Coach tests 30 / 30 under both schemas (the review test's
  early-turn checks now follow the calibration instead of assuming turns 0–3).
- **Value is the sticking point (corrected reading, 2026-12-07).** Held-out value MSE has been flat for 50k steps
  (0.523 at step 20,000, 0.509 at 40,000, 0.524 at 60,000, 0.531 at 69,000) while fresh policy CE kept falling (0.852 →
  0.755). The trainer's `loss_value` (~0.235) is *not* comparable with `held_v_mse` / `fresh_v_mse`: it is on the
  0.75 z + 0.25 q target (`valueTargetQ`) with the raw weights, the held/fresh metrics are z-only with EMA weights. Like
  for like (EMA, z, step ~69,000): positions trained on 0.515, held-out 0.527, fresh 0.559. So the value head is **not
  memorising**; it is underfitting or at the noise floor of z. The capacity test below tells the two apart.
- **cardIdDropout 0.1: 24 h gate passed (2026-12-08), stays on.** Fresh (mean of the last 20 checks to step 80,850):
  value MSE 0.530, corr 0.683, policy CE 0.736, against 0.52–0.59 / ~0.67 / 0.746–0.754 before the change. Held-out
  value MSE 0.542 vs 0.533 (within its spread), held-out policy CE drifts up as expected (the set ages). Training-game
  results unchanged (evals at 77,750 / 79,250: SearchAI 35/40 and 39/40, bot 20/20 twice, epyc2 67.5% / 66.3% of 80).
- **Capacity test (offline, `feat/ab-scratch`, not on main):** `abtrain` gains `start: scratch` (a fresh random net of
  `model.size`; init.pt only gives the input layout). `config/ab-arms-capacity.yaml`: medium vs large from scratch on
  one bundle (`tools/make-ab-bundle.sh runs/epyc-3 --train-hours 12`: 1,103,097 positions of steps 62,750–69,250; test
  46,346 held-out positions), uniform sampling, 3 samples per position (~12,900 steps), CPU at nice 19 with a DIMM
  brake (pause at 74 °C). Fix found on launch: `perPositionCap` (the run's cold-start rule) applied to every position of
  a uniform window (capacity 2^40) and sized a 2 TiB array; now off outside stream sampling (regression in
  `test_ab_scratch_start_trains_another_size`). Results on the test positions:

  | net | value corr | value MSE | MSE turns 0–4 | MSE turns 12+ | policy CE | top-1 |
  |---|---|---|---|---|---|---|
  | live net, step 69,250 (all of epyc-3) | 0.706 | 0.495 | 0.785 | 0.315 | 0.810 | 0.753 |
  | medium, scratch, 12 h of data | 0.687 | 0.522 | 0.791 | 0.368 | 0.848 | 0.726 |
  | large, scratch, 12 h of data | 0.685 | 0.525 | 0.789 | 0.371 | 0.851 | 0.725 |

  **Result (2026-12-09): large is no better.** Large − medium, paired by game (1,581 test games, 95% bootstrap CIs):
  value MSE +0.0025 (−0.0015 to +0.0063), value corr −0.0018 (−0.0046 to +0.0010), policy CE +0.0027 (+0.0008 to
  +0.0048, slightly worse). Large doesn't fit the training positions better either (value MSE on a sample of them 0.463
  vs medium's 0.464). So at this data size the value head is not capacity-limited: the floor is the data (z, one noisy
  game result per position) or the targets, not the net. epyc-4 stays `medium`. Caveat: 12,900 steps on 1.1M positions;
  a larger net can need more data to pull ahead, but nothing here points that way. Large took 29.8 h on 24 CPU threads
  (medium 7.7 h).
- **`train.bfSwapProb` 0.5 (staged switch, rule C), on from the restart after the step ~81,000 eval.** Baseline:
  mean |v − v_swapped| 0.145 held-out at step 61,500 (probe above). Gate after 24 h: `held_bfswap_absdiff` about halves
  and value corr not worse. Rollback: 0.0 and restart.
- **Engine error (1 in the run so far since 2026-12-04):** `no legal options for chooseTargets (all rolled back)`, Vex
  vs Rek'Sai, seed 532083962, first player 0, turn 6 (`runs/epyc-3/errors/w109.jsonl`, 2026-12-07 23:34). Same message
  as the earlier Mordekaiser / Rek'Sai cases; not investigated yet.
  **2026-12-09: can't be replayed, so the workers now keep the stuck state.** A net-played game isn't replayable from
  its seed (the moves came from the search) and the engine keeps no move history, which is why the home-1 / epyc-1
  cases were never fixed. `playGame` gains `captureErrorState` (off by default; the self-play worker turns it on): on
  'no legal options … (all rolled back)' and 'no pending decision', the result carries the engine state the game got
  stuck in, and the worker writes it to `errors/wNNN-state-<t>.json` (named by `stateFile` in the jsonl line). Reads
  only: the game and the result are otherwise identical (`tests/ai/selfplay/error-state.test.ts`, which also checks
  that the state survives JSON and the engine continues identically from the copy). Takes effect at the next worker
  start (exploit-1, then epyc-3's resume); the next occurrence gets diagnosed from its state.
- **Box: NVIDIA userspace / kernel module mismatch.** unattended-upgrades installed userspace 595.112.07 on 2026-12-05
  06:15; the loaded kernel module is still 595.99.02, so `nvidia-smi` / NVML fail. torch CUDA in new processes still
  works (the run restarts fine); the thermal guard does not use nvidia-smi. A reboot fixes it
  (`/var/run/reboot-required`); Jonathon's call because the JESS server runs on the box.
- **Exploiter test `exploit-1` (Jonathon 2026-12-08: run it now, on the EPYC; no more home-PC runs).** The evals
  only measure the net against yardsticks that never adapt to it, and self-play can't expose a habit both seats share.
  An exploiter (a copy of the net) trains only against the frozen net, to find out whether it has holes a dedicated
  opponent can learn to use, and whether they are hidden-information ones (our search deals hands from decklist
  priors and never reads them from play), which is the evidence for or against poker-style belief search.
  - *New switch `selfplay.opponents.bestFull`* (default off; resolved.json only carries it when on): in `best` games the
    fixed checkpoint searches every move at `fullSims` without root noise, as in eval, instead of like the self-play net
    (playout-cap randomisation, noise). Otherwise the exploiter would learn to beat a weakened net (three moves in four
    at 24 sims). Off is unchanged (same agent options, same rng stream); epyc-3 never sets it. Tests:
    `opponents.test.ts` (agent options on/off, determinism, a game against each), `test_exploit_1_config`.
  - *`config/exploit-1.yaml`:* every game against `best` (weights `{self: 0, best: 1}`), best.pt = step 0 = `initFrom`
    `runs/exploit-1/init/frozen.pt` (the frozen epyc-3 EMA checkpoint, copied at launch) and never promoted (gating
    threshold 1.01); evals: best 80 games (step 0 = the frozen net against itself, the 50% baseline), SearchAI 40, bot
    20, every 1,000 steps. Everything else as epyc-3 (pool, filters, search, model switches; `test_exploit_1_config`
    checks it). Own ports (47100). The 8 GB card can't hold two runs (1.4 GB free beside epyc-3), so epyc-3 is
    stopped while it runs (after its bfSwap 24 h gate; resume with `scripts/start.sh --config config/train-epyc-3.yaml`).
  - *Read-out:* exploiter vs frozen well above 50% and holding, then confirmed by a paired match (same deals, seats
    swapped, both at eval strength); lower or equal SearchAI / bot results mean a specialised exploit rather than a
    better recipe. Then where the frozen net loses: decks, turns, decision kinds (behaviour telemetry, coach reviews).
    A negative result only says "no easy holes".
- **Decision (Jonathon, 2026-12-02): both decklists are always known, in every match** (as `src/ai/determinize.ts`
  already does: it deals from the game state, which holds both full decks; website games included). No deck guesser.
  The hidden-card head may go into search, gated: train it (`train.hidWeight`), check it beats plain decklist odds on
  unseen games, add a weighted deal as an off-by-default search setting blended with plain odds, paired match (also
  vs SearchAI and the bot), switch on only if it wins.
- **Thermal guard (`~/thermal-guard.sh`, not in git) was half blind.** The cron job writes each sensor block over about
  5 s; the guard read the newest block, which was often still a bare timestamp, and saw 0 °C (258 readings since
  2026-11-28; every minute 09:02–09:14 today). It now uses the newest block with a DDR5 reading; its timestamp still
  drives the 10-minute stale stop. Separately, the guard's tmux window vanished between 09:14:02 and 09:15 (no OOM, no
  journal entry; cause unknown); restarted 09:15 in window `guard` with the fix. Old script kept as
  `~/thermal-guard.sh.bak-2026-12-02`.
- **Weighted deal from the hidden-card head: `search.hidDeal` (built, off; branch `feat/hid-deal`).** The search
  setting Jonathon approved above, gated; nothing changes until it is set, and it needs `train.hidWeight` on first.
  - *Setting:* `search.hidDeal` λ in [0, 1], default 0 (`src/ai/selfplay/config.ts`, `python/riftzero/config.py`,
    validated there; `evalSearch.hidDeal` inherits it). `config/train-epyc-3.yaml` has it commented out.
  - *Search (`mcts.ts search()`):* with λ > 0 the root evaluation also asks for the head's logits on the root
    observation (`Evaluator.evaluate(req, slot, { hid: true })`), once per search and never per simulation.
    `src/ai/selfplay/hid-deal.ts` reads the opponent's unseen rows of that frame (kind:unseen 1, ownerMe 0, one per
    distinct card) and turns them into per-card probabilities, sigmoid(logit): one for the hand and one for facedown.
    Every determinisation of that search passes them to `determinize(…, { hid })`. Counters `Mcts.hidAsked` /
    `hidDealt` count the searches that asked and the ones that got an answer.
  - *Deal (`src/ai/determinize.ts`, opts.hid):* the opponent's facedown objects, then the hand objects, are dealt by
    weighted sampling without replacement from the same unseen pool, using the search rng. Each copy of card c has weight
    (1 − λ)·base + λ·p_c, floored at 2% of base (`HID_MIN_FRAC`), so no card is ever ruled out. base is the uniform
    deal's per-copy chance: hand slots / pool copies, or facedown slots / Hidden-capable copies. A card without a
    prediction gets base. The deck gets the rest in a uniform random order. Facedown objects still get Hidden cards.
    With `knownCards`, the known cards stay where they are first (deck positions, hand/facedown zones on random members),
    and p_c is conditioned on the known copies: (p_c·n_c − known in that zone) / (n_c − known). Only the rest is weighted.
    λ 0, or no predictions, takes the old code path unchanged.
  - *Wire (backward compatible, schema hash unchanged):* request flag `OBS_FLAG_HID` = 0x10000 in the high 16 bits of
    the RFO1 version word (`encode/wire.ts`, `wire.py`; the low 16 bits are still the encoder version). The answer uses
    the RFR1 `extra` block that was already there and unused: nE × 2 floats. `torch_backend.py` runs
    `forward(return_hid=True)` only when a request in the batch asks for it and the model has `hid_head`, and gives
    those rows only to the requests that asked. Value and logits are the same computation either way. A model without
    the head answers nExtra 0. A server from before the flag ignores the word and answers a plain result. In both cases
    the client returns no `hid` and the deal is uniform. Shard frames never carry the flag, PROTO_VERSION stays 1, and
    ONNX is unchanged. The mock backend has `--mock-hid` for tests.
  - *Leak safety:* the predictions come only from the frame `encodeObservation(real, actor)` builds, which is what the
    root evaluation always sends, so they are the same in every world of the real state. The true hidden cards never
    reach them (labels stay in the shard trailer).
  - *Paired match:* `tools/train-eval.ts --mine-hid-deal λ` changes only the net's search; sharded children get it too.
    Each result gets `hidSearches: [asked, dealt]`, plus a warning when the server answered no head (a uniform-vs-uniform
    match). `scripts/sims-match.sh <bundle> "96 96h50"` adds a `hNN` suffix (λ = NN/100). An `…hNN` row is compared deal
    by deal with the same row without it, and the summary shows how many searches were weighted. Not run yet: the head
    is untrained (hidWeight 0; its zero-initialised last layer gives p = 0.5 for every card, which deals uniformly).
  - *Tests:* `tests/ai/selfplay/hid-deal.test.ts` (10), new golden `fixtures/determinize-golden.json` recorded on
    d0e1b38 before the change (144 worlds: 18 tracked positions × 2 players × known on/off × 2 seeds; card per object,
    rng, seen-card records, and the next rng draw). Covered: off is bit-identical in the determiniser (absent, λ 0
    with predictions, null); off and "λ > 0 with no head" are bit-identical in the search (`edge-keys-golden.json`, 48
    searches); λ 1 with the head changes some searches; zone sizes and the pool multiset are kept; facedown objects get
    Hidden cards; determinism; `knownCards` composition; the weight is never 0; one head request per search; and the
    same weights from the real state and from two of its worlds (also on tracked positions with schema v2's `kn:*` columns). Also `server.test.ts` (the head only when asked and
    present, TS ↔ Python), `train-eval.test.ts` (`--mine-hid-deal`) and `python/tests/test_hid_deal.py` (config,
    flag round trip, mock and torch backends on a surgered net with a perturbed head; extra block only for flagged
    requests; value / logits unchanged). `NEW_DEFAULT_KEYS` gains `search.hidDeal` / `evalSearch.hidDeal` 0.0.
  - *Results (2026-12-02, CPU, nice 19 alongside epyc-3):* `npx tsc -p .` clean (apart from the missing optional
    `sharp`, as on main). Targeted TS: `tests/ai/selfplay/*.test.ts`, `tests/ai/known.test.ts`,
    `tests/ai/encode/{leak,actions}.test.ts` and `tests/ai/search-ai.test.ts` passed 123 of 123. `hid-deal.test.ts`
    passed 10 of 10 (leak and composition tests under `RIFTFORGE_SCHEMA=2` too), and the v2 leak test 2 of 2. Python
    `pytest python/tests` passed 178, with 3 skipped (real-checkpoint tests). Deal statistics over 300 seeds: a card with
    one copy predicted at 0.95 in hand was in the opponent's hand in 35 deals uniform (32 expected), 169 at λ 0.5 and
    246 at λ 1. Flat predictions gave 25, as uniform. A facedown Hidden card predicted at 0.95 was facedown in 117
    deals uniform and 273 at λ 1. With `knownCards`, over 200 seeds, a bounced card predicted at 0 stayed in the hand
    in 200; a single deck card predicted at 0.95 was in the hand in 199 (64 uniform). Engine untouched, so no fuzz run.
- **`feat/nn-coach` reviewed and brought up to date with `main`** (2026-11-30, EPYC session). The interrupted
  agent's last commit (2e15fe6: `tools/net-game.ts`, its test, a CPU thread-count fix in `tools/coach-server.ts`) is
  complete and kept: the tool plays a game with the net in a seat, records every engine action and replays the record
  before writing it. Shared-code changes (`determinize.ts` `canonical`, `NNCoach.options/advance/analyse({only})`)
  are opt-in, so self-play is unchanged. Full suite 9,479 / 9,481 (the `sharp` and RJ#906 todos), pytest 110. Checked
  end to end on the CPU here with epyc-2 step 24,000 (a 16-sim review of a website game in 22 s; a `net-game` game).
  Known limit: the win% calibration is fitted on self-play games, and the audit found the value reads low against
  other opponents. First GPU run: `docs/runs/home-coach-review-2026-11-30.md`.
- **`nn-coach-review` merged with `main` again (2026-12-07, EPYC session; 117 commits: schema v2, seen-card memory,
  `search.hidDeal`).** One code conflict, `src/ai/determinize.ts`: `canonical` is now a `DeterminizeOptions` field.
  While it runs every shuffle is a sort and the seed is 1; with `known` the cards the player has seen stay where they
  know them first (the coach's `publicState` passes `known` whenever the state has seen-card records, so a schema-v2
  net's `kn:*` inputs stay true), and `hid` is ignored. Without `canonical` the deal is unchanged.

## 2026-12-09: dashboard follows the live run; stale panels trimmed

- `scripts/dashboard.sh` with no `--run`/`--config` now follows `runs/`: it shows the newest running run, and a picker
  in the header switches to any other run (`?run=<name>`; only names of run directories with a status.json are
  accepted). `--run` / `--config` still pin one run. Before this, the dashboard kept showing epyc-3 after it paused.
- Removed: the "Win rate vs rules bot" hero tile (the bot has been at 95–100% since epyc-2), the 0.67 value "floor"
  line and text (epyc-1's estimate; held-out value MSE is now about 0.53), the epyc-2 step range in the policy-loss note,
  the "Next eval" tile on a stopped run.
- Moved into the collapsed "More detail" section: behaviour telemetry, training games by opponent (6 h / 24 h), policy
  entropy, latest eval by deck, eval history, self-play deck win rates and matchups.
- Exploiter runs: "best" that never changes is named "Frozen net (step N)"; its eval card reads "Score vs the frozen
  net" and shows only when there are evals against best; the over-time chart and the Trend line use whichever fixed
  opponent the training games played most. Step charts with a single eval no longer label the axis -1…1.

## 2026-12-10: exploit-1 stopped (the exploiter got weaker); exploit-2 records value targets from both seats

- **What happened.** exploit-1 (2026-12-09 14:58 → 23:13, exploiter steps 0–1,278) got weaker instead of specialising.
  Training games vs the frozen net, by the weights live at the time: step 0 37.0% (n=3,187), 250 32.7%, 500 30.8%,
  750 28.3%, 1,000 28.0% (n=2,491). Evals (80 / 40 / 20 games, same deals): step 0 vs frozen 39-41, SearchAI 38-2, bot
  20-0; step 1,000: 35-45, 32-8, 20-0. The frozen-net drop is noise (p 0.63); the SearchAI drop is not (one-sided Fisher
  p 0.044; epyc-3's last six SearchAI evals were 233/240).
- **Cause (diagnosis by a Fable review, checked against the code).** Only the exploiter's decisions were recorded
  (`makeOpponent`: `record: false` for best) and z is from the recorded actor's seat, so every value target came from a
  seat that loses about two games in three. The value head learnt "the side to move is losing": on 3,000 neutral epyc-3
  positions the exploiter's value minus the frozen net's was −0.114 at step 250, −0.165 at 1,000, −0.172 at 1,250 (−0.34
  in the undecided middle third); value MSE on them 0.497 → 0.600. The search scores both players' nodes with the same
  head, so the shift distorts both sides' moves: search value minus raw root value went from −0.011 (step-0 weights)
  to +0.080 (step 750+), +0.265 at turns 0–4; epyc-3 self-play sits at −0.014. Mean z fell −0.17 → −0.34 (more losses →
  more pessimism). The policy head barely moved (CE on the neutral positions 0.729 → 0.737). Ruled out: slots (best.pt
  stayed step 0, slot 0 reloaded every 250 steps), seat balance, errors, the learning rate (3e-4 vs epyc-3's 2.65e-4),
  the empty first buffer. The 37% starting level is the training handicap (the exploiter plays 75% of its moves at
  24 sims with noise, the frozen net 96 sims without), not a reading of the trained net.
- **Fix (exploit-2).** `selfplay.opponents.bestValueTargets`: the frozen `best` agent records a fraction `fullProb` of
  its full searches as **value-only** positions (policy target all zero, so the exploiter never imitates it; z from the
  frozen seat; each record is the mover's own observation, no hidden information). `train.policyLossValidRows` averages
  the policy CE over the rows that have a target (pi sums > 0) so value-only rows don't halve the policy gradient;
  config refuses bestValueTargets without it. Held-out / fresh policy CE now skip rows with no target (before, such
  rows, rare after the rune-column hiding, counted as CE 0). Both switches off by default: epyc-3 unchanged (its data
  has no empty-policy rows: 0 of 6,694 sampled). Tests: `tests/ai/selfplay/opponents.test.ts` (both seats recorded,
  value-only policy, z per seat, off = learner only), `python/tests/test_value_only_rows.py`,
  `test_harness_switches.py::test_exploit_2_config`. Mock dry run: 90 value-only + 105 learner rows, flags right,
  loss finite.
- **exploit-2 pass criteria, first ~6 h** (set before launch): mean z within ±0.05 of 0; search-minus-raw value within
  ±0.02; value shift on epyc-3 self-play positions within ±0.03; training win rate holding at the ~37% step-0 baseline
  (± 1.5) after the step-250 and step-500 publishes; SearchAI at step 1,000 at least 36/40. Climbing above the baseline
  is the goal, not expected within 6 h. Not done (later, separately): using the frozen net's priors at the opponent's
  nodes (a best-response search); 80-game evals are ±11 points, so read the training games against the 37% baseline.

## 2026-12-10: 18 new deck lists; attached gear follows its host at every level

- **`decks/pool-*.json`:** Jonathon's 18 lists (Akali, Diana, Evelynn, Ezreal, Fiora, Irelia, Kai'Sa, Kennen, Kha'Zix, Lillia,
  Master Yi, Nasus, Orianna, Ornn, Rengar, Riven, Sett, Viktor). All pass `validateDeck` (tournament size, 2026-11-23 ban
  list); every card is in the encoder's card table. Not in any run's pool yet. Agreed order: Viktor, Ornn, Fiora and
  Kha'Zix first, after the auxiliary-target test; then nearly all the rest if those go smoothly; Riven and Diana stay out
  until the end as unseen test decks.
- **Rune-sensitive warning (Diana, Nasus):** both are on `RUNE_SENSITIVE_CARDS`. Diana's Hwei readies runes only on
  discarding a gear and the list has none. Nasus's legend still needs the check before it joins a pool.
- **Stress tests before the fix:** 3,407 fuzz games (every game at least one new deck): one hard failure kind, 4 games, all
  Orianna (below). 1,025 self-play games on all 22 decks with a mock network (16/8 sims): 0 errors, 0 timeouts.
- **Engine fix (fuzz d09ae46bc6; docs/rulings-queue.md):** Equipment attached to a gear that Lady of Clockwork had made a
  unit stays attached when that gear is a plain gear again (RJ#13193). When that gear was then attached to another unit,
  the engine moved only the first level, leaving the rest behind. Now every level follows (CR 434.4). Not reachable in
  the four decks trained so far. Tests: "CR 434.4 ..." (2) in tests/riftjudge/r11701.test.ts.
  After the fix: 4,088 fuzz games on the new decks (2,267 with Orianna) and 1,446 general fuzz games, no hard failures;
  full suite 9,556 of 9,558 pass (1 todo; tests/ui/art.test.ts fails on this box because `sharp` isn't installed).
- **exploit-2:** steps 1,000-6,000 won 221/480 (46%) at equal strength against the frozen net, so no exploit was found.
  Its own stop rule triggered at step 1,000 (33.1% < 33.3%) but the check had died with the session, so it ran on. Switch
  back to epyc-3 armed for after the step-7,000 eval (`runs/exploit-2/switch-back.sh`).

## 2026-12-11: auxiliary value targets fail their test; Viktor, Ornn, Fiora and Kha'Zix join epyc-3's pool

- **Auxiliary value targets stay off** (`config/ab-arms-aux.yaml` on feat/ab-scratch; rule written before the runs: value
  corr up >= 0.01 on unseen games). 46,346 unseen positions from 1,581 games, paired by game, 95% bootstrap:
  from scratch 0.6883 vs 0.6866 (+0.0018 [-0.0003, +0.0039]; policy CE +0.0011 [-0.0007, +0.0027]); continuing the live net
  0.6462 vs 0.6466 (-0.0004 [-0.0046, +0.0038]; policy CE -0.0001 [-0.0005, +0.0004]). The head learns its targets (R² about
  0.5-0.6) but that does not help the value. Not worth another try without a new reason.
- **epyc-3's pool is now eight decks** (`config/train-epyc-3.yaml`), drawn evenly. Same run, weights and replay window.
- **`eval.decks`** (python/riftzero/config.py, tools/train-eval.ts): evals can keep their own decks. epyc-3's stay on the
  original four, same order, so the same deals: the series stays comparable, and the epyc2 anchor never saw the new decks.
  Absent = the training decks, as before. Test: `tests/ai/selfplay/train-eval.test.ts`.
- **How to read the new decks:** the net's training games against SearchAI and the rules bot, per deck (behaviour
  telemetry: `opp`, `seats[].deck`). The frozen held-out set has only the old decks; `fresh_*` covers all eight.
- **Engine fix, found while reading the new decks' scripts:** Ornn's legend (Fire Below the Mountain) could pay only for
  playing gear; the card also says "or use gear abilities", so it now pays for Equip too (`gearOrGearAbility`).
  Butcher of the Sands likewise ("units or activated abilities of units"). Both were left over from before the payer could
  express those limits (B8-7). Test in `tests/cards/B8/legends-b.test.ts`; fails without the fix. No effect on the four
  old decks. Still open: Scorn of the Moon's (Diana) leftover Energy stays spendable after the showdown.
- **Checks:** 3,484 fuzz games on the four new decks (1,852 with Ornn), no hard failures; full suite 9,558 pass (known: RJ#906 todo,
  tests/ui/art.test.ts needs `sharp`); Python tests pass; the fuzz of all 18 decks is in the previous entry.
- **Baseline for reading the change** (epyc-3's training games since 00:13 on 11 Dec, old four decks): vs SearchAI 1,279 of 1,407
  (90.9%; 89.7-92.6% by deck), vs the rules bot 1,328 of 1,351 (98.3%).

## 2026-12-11: engine: a first target that makes a play unpayable is no longer offered

- **epyc-3's first engine error with eight decks** (1 of 13,401 games; `no legal options for chooseTargets (all rolled
  back)`, Azir vs Kha'Zix, turn 11) and the first diagnosed from its saved state (`runs/epyc-3/errors/w4-state-*.json`).
  Star-Crossed costs [3][C]; with no Chaos power left it was payable only through Sandswept Tomb ("each spell that chooses a
  friendly unit here costs [A] less"), i.e. by choosing the friendly unit there. The engine also offered Fizz at the other
  battlefield: a play not yet payable keeps every choice that costs no more, in case a later choice brings a discount. No
  later choice did, so every enemy target rolled back.
- **Fix** (`src/engine/play.ts`, `chooseTargetsFor`, CR 355.16): in that case, keep only the choices from which the play can
  still be paid for, looking through the remaining target groups. Unchanged when an optional additional cost with a discount
  or a cost reduction that asks for a choice can come after the targets, for multi-target groups, and when no choice passes.
  Test in `tests/cards/B8/battlefields-more.test.ts`; fails without the fix.
- **Not explained by this:** the two earlier Vex / Rek'Sai errors (w109, w44; neither deck has Sandswept Tomb).
- **Checks:** full suite 9,559 pass (known: RJ#906 todo, tests/ui/art.test.ts needs `sharp`); 12,008 fuzz games, all with Kha'Zix or
  Diana (the pool decks with Sandswept Tomb): no hard failures (14 long games, 2 bot loops, both soft). The running workers
  pick it up at epyc-3's next restart; no restart for it alone.

## 2026-12-11: self-play backs out of a dead end inside a decision (Vex's Deflect and multi-target spells)

- **epyc-3's second engine error with eight decks** (2 of 21,724 games; Viktor vs Vex, turn 10,
  `runs/epyc-3/errors/w96-state-*.json`): same message as the Star-Crossed case, different cause. Bellows Breath chooses up
  to three units; the factored env picks them one at a time. With two Deflect units picked ([1][M][A][A], one rune ready),
  both "done" and a third pick rolled back, and the env could not take a pick back. Probably also the cause of the two
  earlier Vex / Rek'Sai errors (w109, w44), which have no saved state to confirm it.
- **Fix** (`playGame`, `src/ai/selfplay/game.ts`): when nothing is left, take back the last pick of the current engine
  decision, mask it there and choose again; positions recorded since are dropped (`Agent.mark` / `rewind`). Every 8th
  back-out in one decision goes back to its first pick, so it stays short. The rules engine and the search are unchanged.
- **Checks:** replayed from the saved state, the game now plays on (the spell takes one Vex). `tests/ai/selfplay/backtrack.test.ts`;
  `tools/perf-golden.sh check` against 8595720: all 664 hashes match, so games without a dead end are the same; full suite
  9,561 pass (known: RJ#906 todo, tests/ui/art.test.ts needs `sharp`). Live from epyc-3's next restart.
- **Not fixed:** the search still spends simulations on such a pick. Every simulation through it is dropped, so it keeps
  its prior and no visits, which is how it can be chosen at all.

## 2026-12-14: self-play backs out of a whole play in progress (Void Assault into Deflect)

- **epyc-3's one engine error since the 2026-12-12 restart** (1 of about 130,000 games; Kha'Zix vs Vex, turn 4,
  `runs/epyc-3/errors/w41-state-*.json`): Void Assault moves a friendly unit, then an enemy unit. The only enemy unit was a
  Vex with Deflect, and one energy was left, so no enemy target could be paid for; both destinations for the friendly unit
  rolled back. The 2026-12-11 back-out could not help: the step that began the play (the main-phase pick of Void Assault)
  had already changed the engine state, so it was not part of the current decision's trail.
- **Fix** (`playGame`, `src/ai/selfplay/game.ts`): a step that leaves a play in progress (the engine's `inStep` unit, which a
  rollback undoes whole) stays on the back-out trail, so a dead end can be backed out of up to the choice that began the
  play, which is then masked. Search and engine unchanged.
- **Test:** `tests/ai/selfplay/backtrack.test.ts`, "a dead end inside a play in progress …" (every choice made while a card
  is being played rolls back); fails without the fix with the same error, passes with it.
- **Checks:** full suite 9,562 pass (known: RJ#906 todo, tests/ui/art.test.ts needs `sharp`); `tools/perf-golden.sh check`
  against 8595720: all 664 hashes match.

## 2026-12-14: epyc-3's pool goes to 20 decks

- **Added** (`config/train-epyc-3.yaml`): Akali, Evelynn, Ezreal, Irelia, Kai'Sa, Kennen, Lillia, Master Yi, Nasus, Orianna,
  Rengar, Sett. Riven and Diana stay out as the unseen-deck test (Diana's Scorn of the Moon energy issue is still open and
  doesn't block). Evals stay on the original four (`eval.decks`). Brought forward from about 15 Dec: the first four new decks
  reached 85–89% vs SearchAI within about 2.5 days (the original four: 89–90%, same windows).
- **Fuzz** on main 7b81112: 37,105 games, every one with at least one of the twelve (random / chaos / bot policies): no crash,
  no hard failure. Soft: 228 long games (all with a random or chaos policy, ~500 actions; 3.1% of Kai'Sa's and 2.6% of
  Ezreal's games: spell-heavy lists, no loop), 53 listed-then-rolled-back plays.
- **Filters** (docs/ai/selfplay-action-filters.md): Nasus's legend Curator of the Sands is on `RUNE_SENSITIVE_CARDS`. It readies
  up to 2 runes after a unit, gear or ability with Energy cost [7]+. Tapping a rune for energy before that can only gain if
  fewer than 2 runes are exhausted after the payment; in this list the only non-rune energy is Energy Conduit ([1]), so a
  [7]+ payment always leaves at least 6 exhausted, and the hidden move is never better. The start-up warning for it is
  expected. Only Mordekaiser uses `env.legendPayment`; `autoPassOwnChain` is off, so the Reactions in the new lists
  (Defy, Hard Bargain) don't matter for it.

## 2026-12-16: the rules bot (and so SearchAI) weighs "choose a player" instead of taking player 0

- **Bug** (found while checking why Ezreal scores so low): `answerInStep` in `src/engine/bot.ts` had no case for the
  `chooseOpponent` decision, so it returned `legal[0]`, always player 0. SearchAI's turn planner answers in-step decisions
  with the rules bot (`quickInStep` → `fastPolicy`), and the line it then follows keeps that answer, so SearchAI did the
  same. From seat 0, Bewitching Spirit ("choose a player. They discard 1") made the bot discard its own card: 9 of 9 times
  in 24 logged SearchAI Ezreal games. SearchAI's Ezreal won 15.5% in seat 0 and 21.1% in seat 1 (2,280 games each,
  SearchAI in both seats, Ezreal vs the other 19 pool decks, 2026-12-15/16).
- **Fix:** `choosePlayerByLookahead` plays each answer to the end of the effect (in-step decisions answered by the bot)
  and keeps the best public-material difference (cards in hand, units on board, points, runes in play, cards left in the
  Main Deck); ties go to an opponent. Counts and visible objects only, so nothing hidden leaks into the choice. The cards
  that reach this decision in 1v1 are Bewitching Spirit, Blade Twirler (Burn 1) and Glowstone; "choose an opponent" has a
  single option in 1v1 and never asks.
- **Test** (`tests/ai/bot-choose-player.test.ts`, validated first: seat 0 and the empty-hand case failed before the fix):
  Bewitching Spirit from either seat makes the opponent discard, the lookahead leaves its input state unchanged, and with
  the opponent's hand empty the bot still doesn't discard its own card.
- **Checks:** suite 9,567 tests, 9,565 pass (known: `tests/ui/art.test.ts` needs `sharp`; RJ#906 todo); fuzz 590 games, 0 new
  repros (soft: 10 long-game, 1 legal-rollback); SearchAI Ezreal from seat 0 in 8 games: the opponent discarded all 19 times.
  This is a behaviour change of the rules bot, not a speed change: games that reach the decision differ from
  perf-golden baselines recorded before it.
- **Effect on epyc-3:** the `bot` and `searchai` opponents in training (after the next restart) and the `searchai`,
  `searchai:strong` and `bot` evals (from the next eval) pick the player properly. Eval decks with these cards: none of the
  four (eval.decks), so the eval series should not move.

## 2026-12-17: a gear that becomes a unit at a battlefield contests it (Lady of Clockwork + The Ball)

- **Bug:** Lady of Clockwork (rad-145-167) makes a friendly gear a unit. When that gear was a Deploy gear (The Ball,
  rad-146-167) at a battlefield its controller didn't hold, the engine never marked the battlefield contested, so no
  showdown started and Orianna couldn't conquer it: the Ball sat there as a 5-Might unit until it moved. docs/keywords.md
  (Deploy) records the Radiance patch ruling that it contests. With enemy units already there, combat did happen, so the
  bug only hid the open / undefended case.
- **Fix:** `Ctx.becomeUnit` (src/engine/context.ts) calls `maybeContest` when the new unit is at a battlefield, as play,
  move, token creation and control change already do.
- **Test:** tests/cards/B8/legends-b.test.ts, "a gear that becomes a unit at a battlefield its controller does not hold
  contests it": The Ball at an open battlefield, Lady of Clockwork makes it a unit, Alice conquers. Fails before, passes
  after.
- Found by a card-by-card audit of the weakest pool decks (Ezreal, Orianna, Lillia, Kennen): every other card behaved as
  printed. Fizz offering a trash spell that has no target right now was left alone: the pick is made when the trigger goes
  on the chain and the spell is played on resolution, and a reaction in between can create a target, so offering it is
  rules-correct.
- epyc-3 workers pick it up at the next restart; only pool-orianna plays Lady of Clockwork.

## 2026-12-17: `search.qRescale` (off): min-max rescaled Gumbel Q, tried for Ezreal and not adopted

- **Why it was tried:** in 48,107 recent epyc-3 training positions (the last 200 shards), how far the search moves the
  policy target (trailer priorKL) falls with the root value: 0.56 at |v0| 0-0.1, 0.36 at 0.7-0.8, 0.24 at 0.8-0.9, 0.07
  at 0.9-1.0 (28% of positions). Our sigma uses the fixed (q + 1) / 2, so small Q gaps near +-1 barely move the target.
  pool-ezreal sits there all game: in 16 net-vs-net games (step 179,000, 96 sims) its mean root value was -0.73 at turns
  1-4 and -0.76 to -0.89 later (it lost all 16; pool-kai-sa, same opponents: +0.05 to +0.28, won 9).
- **What it does:** `search.qRescale` / `evalSearch.qRescale` (default absent = off) rescales the root's completed Q to
  [0, 1] by its min and max before sigma, as mctx's `qtransform_completed_by_mix_value(rescale_values=True)`; use with
  `cScale: 0.1` (mctx value_scale). Off is bit-identical to before. Test: tests/ai/selfplay/mcts.test.ts (with value gaps
  shrunk 18x, KL to the prior drops 6.42 -> 0.49 without it, stays 3.79 -> 4.30 with it).
- **Paired play test (failed its prediction):** Ezreal's agent with qRescale + cScale 0.1 vs the net, against 8 pool
  decks, both seats, 2 seeds each, same seeds without it: 7/32 with, 11/32 without (discordant pairs 3 vs 7). The
  prediction was >= +10 points. Not adopted for play; whether it helps as a training target is untested (that needs a
  training run), so it stays off.
- python/tests/test_epyc3_launch.py fails on main before this change too (it still expects epyc-3's earlier eval
  settings); unrelated.

## 2026-12-17: self-play practice weights (`decks.weights`); epyc-3's four weakest decks get about twice the games

- **Why:** over 48 h of epyc-3 self-play, pool-ezreal won 21% (n 15,112) and the net knows its positions are lost from
  turn 1 (root value about -0.73 at turns 1-4 in 16 traced games). Card audits, 4x search, the missing legend count and
  min-max rescaled search scoring were ruled out (entries above). What is missing is learned play (opponents conquer 5.1
  points a game against it, the most of any deck), so the lever left is practice. Orianna 30%, Lillia 35%, Kennen 37%
  are next. Jonathon approved the trial ("sure try it").
- **What:** `decks.weights: {<deck name>: w}` (pool mode, self-play only; absent decks weigh 1). DeckPicker draws the
  first deck by weight and its opponent uniformly, so the extra games are spread over the whole pool. A deck of weight w
  in a pool of total weight W appears in about w/W + 1/n of games. Evals ignore weights (tools/train-eval.ts; resolve()
  never writes them into eval decks), so eval deals are unchanged. Absent or empty = the previous draw, same rng use.
- **epyc-3:** pool-ezreal, pool-orianna, pool-lillia, pool-kennen at 6 (total weight 40): each in about 19% of games
  instead of 9.75%; each of the other sixteen in about 7.4%. Rollback: delete the `weights` block and restart.
- **Tests:** tests/ai/selfplay/decks.test.ts (uniform draw unchanged; shares match w/W + 1/n; bad names / weights
  refused); python/tests/test_epyc3_launch.py::test_deck_weights (resolve writes them for self-play only).
- **What to watch:** the four decks' self-play win rates (behaviour telemetry, per deck) against their 48 h baselines
  above, over the next 2-3 days; the other sixteen and the evals (four original decks) should not drop.

## 2026-12-21: even practice again (epyc-3's `decks.weights` removed)

- **What:** the practice weights of 2026-12-17 (pool-ezreal, pool-orianna, pool-lillia, pool-kennen at 6) are deleted from
  `config/train-epyc-3.yaml`; both decks of a self-play game are drawn uniformly from the 20 again.
- **Why:** Jonathon: "i want even practice". The weights had also halved the practice of every pairing among the other
  sixteen decks, and the four-deck eval against epyc-2 read 63.9% before them (steps 141,263-190,910, 2,640 games) and
  60.4% after (190,910-225,000, 1,840 games), later 63.5% (225,000-257,000); the cause of that dip is not separated.
- **Correction to the 2026-12-17 entry:** it says Ezreal's "missing legend count" and "4x search" were ruled out. No test of
  either is recorded. The count behind the legend's draw (`g.ex.turnFacts`, `explorer:<player>`) is not in the net's inputs
  (checked in `src/ai/encode`, which never reads `turnFacts`), so that explanation is open.
- **Correction to 2026-12-07 ("the value head is not memorising"):** the net does memorise. On games of the same age, value
  error 0.355 in the replay window against 0.616 on games never trained on (step 254,000, 472 games each; 0.379 against
  0.586 at step 256,500, 320 games). The 7 December check used "held-out" files that a trainer restart had put into training.

## 2026-12-21: epyc-3's training opponents are 95% self-play and 5% SearchAI

- **What:** `selfplay.opponents.weights: { self: 0.95, searchai: 0.05 }` (was self 0.85, best 0.05, bot 0.05, searchai
  0.05). Approved by Jonathon. Same restart as the even-practice change, so the two are not separable in the curves.
- **Why:** the net beats the rules bot about 97% of the time, so those games teach little; `best` is a near-copy and those
  games record one seat only. About 12% more self-play games for the same compute.
- **What is lost:** games against `best` were the only all-deck progress signal (51.4 ± 0.4% of 13,494 in the three days
  before the practice weights, 50.2 ± 0.4% of 17,543 since). The 20-deck eval panel has to replace it.

## 2026-12-21: measurement and trainer fixes for epyc-3 (branch `feat/measure-1222`, not merged, nothing restarted)

Built from `reports/Riftforge review and strategy 2026-12-21.md` (steps R1, R2 and S8), with Jonathon's two changes:
practice stays even over the 20 decks, and there is no reboot. Each part below is its own commit. Nothing here changes
a move, a filter, a reward or the encoder (schema hash 3747784266 as before).

### Hold-out leak: files held out of training stay out after a restart

- **The fault:** one shard file in 50 is picked by a hash of its name and held out, so the net can be scored on games
  it has not trained on. `ReplayWindow.is_holdout` exempted every file a previous trainer process had seen, so each
  restart pushed the held-out files still on disk into the replay window. Reported 2026-11-29 and fixed then for the
  frozen set only. Two tests pinned the leaking behaviour as correct (`test_riftzero.py`, both changed).
- **The fix (`python/riftzero/dataset.py`, `train.py`):** a hash-picked file enters training in one case only: it is
  new to the run and arrives before `train.holdoutAfterPositions` positions of the current process. A hash-picked file
  from before a restart is not loaded again. The trainer keeps a ledger of the files it held out when they were new
  and has kept out since, in the checkpoint state (`held_shards`). It is stamped with the sample count it was saved at
  (`held_shards_at`): a trainer from before the ledger carries both keys along unchanged while it trains, so after a
  code rollback the stamp is stale and the list is dropped instead of trusted.
- **A run that resumes without a ledger** (epyc-3 at its next restart): the frozen set in `holdout/` is reloaded as
  before and never rewritten. The hash-picked files on disk are kept out of training from then on, but they are not
  put in the ledger, because the old trainer left no record of which of them a restart had already trained on. The
  ledger starts with the first file held out after that restart (about 1.4 h in, at `holdoutAfterPositions` 150,000).
  The window then holds 2% fewer of the files from before the restart; nothing else changes.
- **`tools/make-ab-bundle.sh`:** a hash-picked file is test data if the live checkpoint's ledger lists it; otherwise
  only if it was written after the last trainer start plus the margin. Before, only the margin after each start was
  excluded, so files that a later restart had trained on were packed as unseen. The manifest records the ledger size
  and how many test files it vouches for.
- **Tests:** `python/tests/test_holdout_ledger.py` (the window over three simulated restarts; a resume with a frozen
  set and no ledger; the real trainer over three starts; the stale-stamp rollback; the bundle tool with and without a
  ledger).
- **Not done:** files written before the first restart with this fix cannot be shown to be unseen afterwards, so the
  review's check "after the restart, files written before it are still scored as unseen" holds from the second
  restart on, not the first.

### The 20-deck eval panel: a second frozen net on a rotating schedule (`eval.panel`, off unless set)

- **Why:** the evals play four decks against frozen epyc-2, which has never seen the other sixteen, so nothing measures
  the pool the run trains on. Games against `best`, the only all-deck signal, ended with the opponent-mix change.
- **The opponent:** `panel` = a second frozen network. `eval.panel.net` is copied once to `ckpt/panel.pt` and served
  from a new inference slot 4 (0 latest, 1 best, 2 eval.pt, 3 anchor.pt, 4 panel.pt). It follows the anchor's rules:
  never rewritten, refused if the file differs or has another schema, and an eval waits until every server has it.
  It is not put in slot 1 although `best` no longer plays: slot 1 is what a `best` training opponent asks for, so a
  later change of the opponent mix would have made the frozen net a training opponent. Self-play code only names
  slots 0 and 1, and `selfplay.opponents.weights` only accepts self, best, bot and searchai (both tested).
- **The schedule (`src/ai/selfplay/decks.ts` `panelDeals`):** an endless list of deals. Each cycle of 210 holds every
  pairing of the 20 decks once, mirrors included, in an order reshuffled per cycle; a deal is two games with the seats
  swapped. Which deck sits in seat 0 and who goes first are drawn per pairing for two cycles at a time, and the second
  cycle swaps the decks, so over two cycles the net plays each deck of each pairing once going first and once going
  second. An eval plays the next 60 deals (120 games), starting where the run's newest earlier eval file stopped
  (`panel.next`): a failed eval uses up nothing, a rerun replays its slice, `--panel-from N` picks one by hand.
  `eval.panel.opponents` lists who plays the panel's deals (here `panel` and `searchai:strong`, which plays the first
  20 deals of each slice); the other opponents keep `eval.decks` and `eval.dealSeed`.
- **The old line stays continuous:** `epyc2` keeps the four original decks and deal seed 1. With 40 games it plays
  games 0-39 of the series epyc-3 has played since its step 0: the same deals and the same per-game random streams.
  Checked two ways: the plan function reproduces the matchup counts of `runs/epyc-3/eval/step-255500.json` for games
  0-79, 0-39 and 0-19 (a test), and without `eval.panel` the changed tool played the same games as the unchanged one
  from `main` (four runs: per-game rng on and off, 1 and 2 processes; in-process hash evaluator, 12 games each).
- **Per-deck results in the eval file:** every result has `schedule` (`fixed` or `panel`), `byDeck` (the net's deck →
  wins, losses, draws) and per game `deck`, `vs`, `first` (1 = the net went first) and for panel games `deal` (the
  deal's number in the list); the file has a `panel` block (`from`, `deals`, `next`, `cycle`, `decks`, `opponents`
  and the frozen net's source, sha256 and step). Panel games of two evals are the same deal only if `deal` matches.
- **GPU memory:** one more model per server. epyc-3's medium net is 4,896,010 parameters = 19.6 MB in fp32, plus its
  own 1.8 MB copy of the card table: about 21 MB a server, 86 MB over the four servers, inside each server's
  `memoryFraction` cap (0.15 of 8 GB = 1.2 GB). The review gives about 0.8 GB free on the card; that figure could not
  be read here (`nvidia-smi` fails with a driver/library mismatch, and this work was not allowed to touch the GPU).
  Two things were added for it. `inference.loadBest: false` (default true) leaves `best.pt` unloaded, which gives the
  86 MB back; it is refused while training or evals play `best`, and it takes slot 1 from the coach, which defaults to
  it, so the restart config leaves it on. And each server now writes its own and the card's memory to its stats file
  (`gpuMem`, read through PyTorch, no NVML needed; `scripts/status.sh` prints it), so the cost can be read after the
  restart. The reading has only been tested with a fake backend.
- **Tests:** `tests/ai/selfplay/eval-panel.test.ts`, `tests/ai/selfplay/decks.test.ts` (schedule coverage),
  `python/tests/test_eval_panel.py`.

### Records: who went first, and which code ran

- **Who went first.** Every line of `workers/wNNN-behaviour.jsonl` and `workers/wNNN-opponents.jsonl` has `first`, the
  seat that took the first turn (in the opponents file, `first == seat` means the net went first). The review found
  the first player wins 60-61% of games and that no telemetry said who it was, so every deck table carried it as
  noise. Eval files have it per game (`perGame[].first`, 1 = the net went first; see the panel entry). Nothing else
  about the games changes: the telemetry test still plays the same games with it on and off.
- **Which code.** The launcher appends a `kind: "start"` line to `events.jsonl` at every start: the step it resumes
  at and the checkout's git state (`python/riftzero/version.py`: commit, branch, and with uncommitted changes to
  tracked files a hash of the diff and the changed files). `tools/train-eval.ts` writes the same block as `code` into
  every eval file, read when the eval starts, because an eval runs the working tree as it is then. Git is called
  with `--no-optional-locks`, so these readings do not write to the repository. The dashboard reads start lines
  separately; they are not change markers.
- **Not done:** the run still executes from the working tree. The review's "pinned copy of the code" is not built;
  these records only make a change visible afterwards.
- **Tests:** `python/tests/test_code_version.py`, `tests/ai/selfplay/telemetry.test.ts`,
  `tests/ai/selfplay/eval-panel.test.ts` (codeVersion; `code` in sharded and unsharded eval files).
- **Smoke test (mock backend, CPU, scratch folder):** `python -m riftzero.smoke --backend mock` on a six-deck config
  with `panel`, `epyc2` and `searchai:strong`: all checks passed, 94 self-play games, the start line, the panel net
  installed in slot 4, and an eval file with the panel block, `code`, `byDeck` and per-game decks.

### Dashboard: the deck panel's table, a rolling 17-eval average and a drift alarm

- **Per-deck table, eval games only** (`panel_summary`): by the deck the net played against the frozen panel net: last
  48 h, the 48 h before, the change, the last 7 days with a 95% range, the whole series; a pool row with the change's
  standard error (deals as units); the net's score going first and going second; how many pairings the last cycle of
  deals covered. Other opponents on the panel's deals (`searchai:strong`) get a 7-day column.
- **Rolling average and drift alarm** (`drift_series`), one small chart per opponent of the newest eval: each eval
  (faint), the average of the last 17 (bold), the level of the 17 evals before the newest change marker (grey). The
  alarm is the review's CUSUM (allowance 0.5, limit 5, in standard deviations of one eval), made to run without
  hindsight: the reference is the 17 evals before the newest change marker, the noise comes from differences between
  successive evals before it, and each change marker starts it again. A series is cut where it stops being comparable
  (an eval-series marker, or an opponent moving between fixed deals and the panel).
- **Check against epyc-3's own evals** (the review: "would have fired around step 122,000"; fixture
  `python/tests/fixtures/epyc3-evals.json`, 173 evals to step 257,000): against frozen epyc-2 the alarm comes on at
  step 122,000 under the eight-deck marker (102,276; reference 66.8%) and at step 222,500 under the practice-weights
  marker (190,910; reference 63.5%), and under no other marker. These were the first parameters tried; nothing was
  tuned to hit the step. Other series: default SearchAI 132,500 and 213,500, `searchai:strong` 167,000, the rules bot
  62,723 (a 99% series where one lost game in 20 is 1.5 standard deviations: read as a false alarm).
- **How often it is wrong** (simulated, 2,000 runs, 120 independent games an eval at 60%): with no change it comes on
  within 20 evals in 7.4% of runs and within 100 evals in 26.6%; a 5-point drop is caught within 20 evals in 93.3%
  (median 8 evals), a 2.5-point drop in 47.3%. With the level and the noise known exactly the same alarm would come
  on within 20 evals in 2.0% of runs (within 100 in 9.5%); estimating them from 17 and up to 68 evals costs the rest.
- **The page:** a strength line built from these averages when the newest eval has no default SearchAI (the
  deal-by-deal sign test needs the same deals at every eval, and now never pairs different panel deals); a pool tile;
  a banner for a drift alarm and for an eval that ran other code than the run was started from; the code version in
  the header. Runs without a panel look as before, plus the drift charts. Eval files are parsed once each.
- **Not built** from the review's dashboard list: the "value skill beyond the matchup" line and unseen-game numbers by
  deck group.
- **Checked by eye** in a headless browser (light and dark, 1400 and 900 px) on a copy of epyc-3's eval records, and
  on the same copy with simulated panel evals appended; no script errors.
- **Tests:** `python/tests/test_dashboard_panel.py`.

### Trainer: `train.valueSelfPlayOnly` (off) and the reading it is judged by, `train.freshBias` (off)

- **The switch (review step R2):** rows of games against a fixed opponent (shard v2 trailer flag `FLAG_FIXED_OPP`,
  in every record since `selfplay.recordAux` and unused by the trainer until now) are left out of the value loss and
  stay in the policy loss. Those games are recorded from the net's seat only and mostly won. The rows' squared errors
  are multiplied by 0 and the sum is still divided by the full batch size: every other row's weight in the loss and in
  the gradient is exactly what it was. With `valueSampleFrac` below 1 the same random rows are drawn as before and
  the two masks multiply. The auxiliary and hidden-card terms are untouched. Batches carry the trailer flags only
  with the switch on. Refused without `selfplay.recordAux`.
- **Off is unchanged:** with the key absent or false the loss, the gradients, the batches and the metrics rows are
  the same, tested at the level of `compute_losses` (bitwise, with and without flags in the batch, four configs) and of
  whole trainer runs (a config without the key against one with it written out as false: same weights, same metrics).
- **What it means for the logged numbers:** `loss_value` steps down by about the share of rows left out; `value_rows`
  (logged only with the switch on) is the share that counted. That step is not an improvement.
- **How much there is to gain now:** the review measured the value's early tilt (+0.055 in turns 0-4, three quarters
  of it from these rows) while 15% of games were against fixed opponents, 5% of them against the rules bot, which the
  net beats 97% of the time. Since the opponent-mix change of 2026-12-21 only the 5% SearchAI games are left. Counted
  in the run's shards, 1,200 games on each side of that restart: 7.5% of rows were fixed-opponent rows before it
  (`best` 3.1%, rules bot 1.9%, SearchAI 2.5%) and 2.2% after. The tilt this switch can remove is smaller than the
  review's figure; how much smaller is not measured.
- **`train.freshBias`** (needs `freshCheck`): the fresh check also logs the value's mean signed error on self-play
  rows, overall and by game stage (`fresh_v_bias`, `fresh_v_bias_t0_4` for turns 0-3, ..., `fresh_sp_n`). It is the
  reading R2's prediction is written in, and nothing in the run measured it. A reading only: the same training and
  the same other numbers with it on (tested). Stage `t0_4` is turns 0-3; the review's figure is for turns 0-4.
- **Tests:** `python/tests/test_value_selfplay_only.py`.

### Offline trainer tests (review step S8): the sampling arms, the hidden-card loss in the harness, an arms file

- **`config/ab-arms-s8.yaml`:** the review's ten arms, each one change to the bundle's own config: `baseline` (A0),
  A1 `valueSampleFrac 0.25`, A2 `valueTargetQ 0.5`, B1 half the positions of every game, B2 half the games, A3 (A1 and
  A2), C1 / C2 constant rate 3e-5 / 2e-4, E1 `hidWeight 0`, D1 `maxSampleReuse 3` with `valueSampleFrac 0.125`. The
  first five are stage 1. No arm touches which decks are practised. The header carries the bundle and run commands,
  the review's predictions, and what to read with care.
- **Where the plan was wrong:** it says the harness "already exists" and that B1 and B2 "both need a small sampling
  option". The harness could not run a valid baseline or E1 on epyc-3 data at all: the hidden-card loss was not wired
  into `abtrain`, so an arm on a bundle whose config has `hidWeight` 0.2 (epyc-3 since 2026-12-04) stopped at its first
  step (shown with the unchanged harness from `main` on a small bundle: exit 1, "the batches carry no hidden-card
  targets"). The epyc-3 arms files on branch `feat/ab-scratch` set `hidWeight 0.0` in every arm and say why, so those
  arms did not train as the live trainer does. Now `abtrain` builds the hidden-card targets and adds the head's term
  exactly as `train.py` does (same `make_batch`, `forward_train`, `compute_losses`). Tested: the baseline moves the
  head's weights, E1 leaves them bit-identical and trains the rest of the net differently.
- **The two sampling options (arm keys, `abtrain.thin_records`):** `keepPositions: f` keeps a random f of every game's
  positions (f n rounded up or down at random, order kept); `keepGames: f` keeps each game with probability f, with all
  its positions. Decided per game from (run seed, shard file name, game id), so an arm is reproducible. Applied to the
  pre-window and the training shards, never the test set. They need the shard v2 game ids. With stream sampling the
  window's capacity is scaled by the kept share: without that a thinned arm's window would never fill, would span
  twice the hours of play, and the cold-start cap (`perPositionCap`, off in the baseline because its window is full)
  would be on for the whole arm.
- **`ref`** (arm key): compare with another arm without inheriting its settings (`base` does both). B2 is compared
  with B1, D1 with A1.
- **Rules in `riftzero.score`:** S (unseen value error lower by 0.010 or more, interval wholly below 0, policy CE not
  higher by more than 0.003) and T (policy CE lower by 0.005 or more, value error not above the reference's), the
  review's rule in its own numbers. The validity block also reports the baseline's unseen value error minus
  live.pt's and whether it is within the review's 0.005; the older interval check still decides `pass`.
- **`tools/make-ab-bundle.sh --shards-dir DIR`:** take the shard files from an archive (same names and times) for a
  span longer than the run keeps; S8 needs 42 hours and the run keeps about 20.
- **Read with care** (in the arms file too): steps follow positions, so B1 and B2 take half the baseline's steps and
  D1 twice, and the cosine learning rate moves with the step count. B2 against B1 is a clean comparison; either
  against the baseline also differs in steps taken. The "in-window" value column is not comparable for B1 and B2 (its
  sample includes positions the arm dropped). The review's time estimates were made before the hidden-card loss was
  in the harness; the cost per step with it is not measured.
- **Not run:** no arm, no bundle, nothing on the GPU. Only the tests below, on synthetic bundles on CPU.
- **Tests:** `python/tests/test_ab_s8.py`.

### Dashboard: the four-deck line is compared on the games every eval has

- **Why:** the new line-up plays `epyc2` on the first 40 games of its 80-game series. Over the whole run those 40
  score the same as all 80 (62.0% against 62.0%, 173 evals), but over the last 17 evals they score 62.1% against
  63.9% for all 80 (difference -1.8 points, standard error 1.0). Plotted from `elo.csv`, the line would step down by
  that much at the restart for no reason but which deals were kept.
- **What:** for an opponent on fixed deals whose newest eval has fewer games than earlier ones, the drift chart and
  alarm score every earlier eval on its first n games (the eval files have each game's result), and say so in the
  chart's title. The Elo chart and `elo.csv` are unchanged.
- **Test:** `python/tests/test_dashboard_panel.py` (a line whose dropped deals were worth 25 points more: no step, no
  alarm; the same evals taken from `elo.csv` alone would alarm).

### Eval tool: `--slot panel`, the frozen net against itself

- The review's check for the panel is "the frozen net against itself on the new panel reads 50 ± 5% over 420 games".
  `tools/train-eval.ts --slot panel` makes the evaluated side play the panel net (slot 4) too, so with
  `--opponents panel --games 420 --panel-from 0 --scratch <dir>` it is that match over one whole cycle. The command is
  in TRAINING.md. Not run: it needs the GPU servers with the panel net loaded, so it can only be run after the restart.
- Also: the test of the eval file's `code` block no longer assumes the checkout is untouched between two evals (it
  failed once in the full run, when two files were edited while it ran: the block did its job).

### `scripts/ab-train.sh`: `AB_CPU=1` now hides the GPU

- **The hazard:** S8's arms are meant to run on CPU threads beside the live run. `AB_CPU=1` only passed `--cpu`, and
  `--cpu` in `riftzero.abtrain` and `riftzero.score` means "CPU is allowed if there is no GPU": on a box whose GPU
  PyTorch can see, the arm trained on `cuda:0`. On the EPYC that is the live run's card, with about 0.8 GB free.
- **The fix:** with `AB_CPU=1` the script exports `CUDA_VISIBLE_DEVICES=""`, so every arm and every scoring pass it
  starts is on the CPU. The arms file's commands say the same, and say to start the second of two parallel runs only
  after the first has scored `live.pt` (both would otherwise score it).
- **Test:** `python/tests/test_ab_s8.py` (the script's text; an arm is not started for it).

### epyc-3's config for the next restart (its own commit; not live)

- **`config/train-epyc-3.yaml`, eval block:** `opponents: [panel, epyc2, "searchai:strong"]` with 120 / 40 / 40 games
  (was `epyc2` 80, `searchai` 40, `searchai:strong` 20, `bot` 20), `eval.panel` with the frozen net of step 199,500
  (`~/ckpt-archive/epyc-3/step_199500.pt`) and `opponents: [panel, "searchai:strong"]`, `concurrentGames` 16 (was 8).
  `eval.decks` (the four original lists) and `dealSeed` 1 stay: they are now the deals of `epyc2` alone.
- **Train block:** `freshBias: true` (a reading only: the value's tilt on new self-play positions, the "before" figure
  for `valueSelfPlayOnly`); `valueSelfPlayOnly: false` listed as a staged switch. Nothing else changes: opponent mix,
  practice (even over the 20 decks), search, filters, learning rate and model are as they run now.
- **Not in it:** `inference.loadBest` stays on (the coach's default slot is `best`); no reboot is needed for anything.
- **Checked on the real config** (through the loader and the eval tool's plan, no games played): `epyc2`'s 40 games
  have the matchup counts of games 0-39 of the live series; the panel's first seven evals are 420 deals, every one of
  the 210 pairings is played once by the end of the fourth eval and twice by the seventh, and by then the net has
  played each deck 21 times going first and 21 times going second.
- **Estimated eval time:** 2.0 h on 16 processes, from the cost per game of the old line-up's eval at step 255,500
  (626 process-seconds for a net-against-net game, 402 against `searchai:strong`); the old line-up took 2.8 h on 8,
  longer than the 2.4 h between evals. Not measured for 20-deck games.
- The runbook (what to check after the start, the predictions and the rollback) is in the commit message.

## 2026-12-23: a generated state file and an open-findings ledger (job J6a; branch `feat/j6a-state-file`)

Documents and one read-only tool. No engine, encoder, trainer or config file changed; nothing was restarted.

- **Why:** two failures named in the plan of 2026-12-22 (section 2.2). The status block of `CLAUDE.md` is written by
  hand and was wrong in six places by 21 December; and findings had no owner once the session that made them ended
  (the hold-out leak half fixed for three weeks, the replay collector never scheduled, the trainer arms of 30 November
  never run).
- **`tools/state.py` writes `docs/STATE.md`** (100 lines today, capped at 150) from the run's own files and from git:
  - *the live run:* state and how old status.json is, step, steps an hour over the last 24 h, learning rate and when
    the schedule ends at that pace, games, timeouts, errors and rollbacks since the last start, workers, the code the
    run started from (the `start` line of events.jsonl) against the code the newest eval ran (its `code` block), model,
    pool, training opponents, search switches, move filters, trainer settings, the thermal guard's last line, and the
    last five change markers;
  - *the rulers:* each eval opponent of the newest eval as W-L-D, score and a Wilson 95% range, with its window (first
    and last step, number of evals, times). A window starts at the newest line of events.jsonl that has an eval after
    it, by step and at the same step by time; with fewer than four evals in it the window before is given too. The
    panel by the net's deck (three lowest, three highest, with the games per deck) and by who went first. The trainer
    readings (`fresh_v_mse`, `fresh_pi_ce`, `fresh_v_bias_t0_4`, `held_v_mse`, `loss_value`, `loss_policy`) with newest,
    mean, range and the number of readings, each labelled with the games it is measured on (new positions, the frozen
    hold-out set, or training batches);
  - *deployed:* `main`'s tip, the run's start commit and config, the newest `site-next-*` branch with the step its
    `assets/ai/riftnet.json` names;
  - *unmerged branches* with a tip in the last 14 days: tip, commits ahead and behind, the write-up the branch adds
    (the `.md` under `docs/` it added and touched last), "contained in" when its tip is an ancestor of another listed
    branch, and the worktree that has it (a locked one has a live agent); older ones by name;
  - *evidence:* the job folders under `~/riftforge-evidence/<date>/`, the checkpoint and shard archives and the replay
    folder by file count;
  - *open findings* by owner, and the ids past their next-look date.
  It draws no conclusions: counts and windows only. Standard library only, about one second, reads only. From a linked
  worktree it finds the run in the main checkout (`git worktree list`). Every git command is ref-based and runs in the
  checkout the script is in; it never touches another worktree's files.
- **`docs/STATE.md` is in `.gitignore`, on purpose.** The run records whether tracked files of its checkout differ from
  the commit (`python/riftzero/version.py`), so a tracked file rewritten on each refresh would mark every record
  "dirty"; and a committed copy would be stale at the next eval. A session regenerates it; a cron line can.
- **`docs/open-findings.md`:** id, date, the finding in one line, its source, the job that owns it, the next date to
  look, what would close it. Seeded with 65 open rows and 11 closed ones from sections 2.5 and 3.5 of the review of
  2026-12-21, section 2.2 of the plan, and the "not verified", "not fixed", "not covered" and "candidates" sections of
  the write-ups in the plan's appendix A. Recorded, not judged: 15 rows have the owner `none`. Its header says how a
  row is added, closed and passed over weekly.
- **`docs/proposals/claude-md-status-block.patch`:** a proposed replacement for the status block of `CLAUDE.md`, not
  applied (agents do not edit that file). "Where things stand" becomes a pointer to the two files above, the table of
  areas, and the facts about the live run that hold whatever the step is; "Machines" says where runs happen today;
  the throughput line points at `docs/STATE.md`. "Commands" and "Rules that matter" are untouched. `git apply --check`
  passes against `main` d074c95.
- **Seen while generating it** (in the ledger as F-026): the run's start line says code 2963a4f and the evals from
  step 266,250 on ran d074c95. The difference is one line of `CLAUDE.md`, so no eval changed; it shows the page's
  check working, and that the run still follows the working tree.
- **Tests:** `python/tests/test_state.py` (15). The page is regenerated from a fixture run
  (`python/tests/fixtures/state/`: status, config, metrics, events with a torn last line, five eval files, a thermal
  log, an evidence folder, a ledger, a canned git answer) and compared with `STATE.expected.md`
  (`STATE_FIXTURE_UPDATE=1` rewrites it). Beside the pinned page: every ruler row recomputed from the raw eval files;
  the window rule on hand-made cases; a draw counted as half a win; readings counted per checkpoint, not per log line;
  steps an hour; the "not the start line's code", stale-status and thermal flags; missing and broken files; the
  150-line cap with 60 branches, 40 markers and 45 evidence folders; the git part on a throwaway repository (ahead and
  behind, write-up choice, ancestor, locked worktree, newest site branch, old and merged branches); that
  `docs/STATE.md` is ignored; and that the real ledger parses, with ids in order and a date and an owner on every
  open row. Nine planted faults (draw scoring, the window's cut by step, its cut by time, the overdue test, the
  14-day rule, the write-up choice, the rate window, who went first, readings per log line) each fail a test; the
  first two passed at first, and the fixture got draws and the window rule its time cases because of it.
  `python/tests/fixtures/state/make_fixture.py` rewrites the fixture (no clock, a fixed seed).
- **Not verified:** the full TypeScript and Python suites were not run (no file they cover changed; the new test file
  runs alone in half a second, under pytest from the venv and under the system python3). The page was generated
  against the live run several times in half an hour and its panel, epyc-2 and `searchai:strong` totals match the plan's
  table plus the eval since (589-491, 236-124, 331-29); no other run directory was tried. The "website" line reads a
  branch, not the page: an upload is not visible from the box. The ledger's rows were copied from their sources and
  not rechecked against the code.

## 2026-12-22: engine audit of the training decks' cards (branch `audit/engine-cards-2026-12`, not merged, nothing restarted)

Every distinct card of epyc-3's 20 decks (246) checked against its text and the rulings. The card-by-card list, the
method and the questions are in `docs/engine-audit-2026-12.md`. 210 ok, 29 changed by 10 fixes, 6 with a question,
1 left open. (The 6 and the 1 were settled by Jonathon's answers: 36 changed by 14 fixes and nothing open, see the two
entries below.)

- **Fixes, each its own commit with a test in `tests/cards/audit/` that fails without it.** "Games changed" is the
  number of 3,000 games between pool decks (rules bot and random play, same seeds) whose course differs between the
  commit before the fix and the fix:
  - `a836aa4` Patched Porobot is a gear (CR 178.3): Ornn's Forge discounts it and counts it, Ornn and Aspiring
    Engineer can take it. 67 games, all with the Ornn list (22% of its games).
  - `de11a6a` Rift Herald's Deathknell "Play a unit from your hand" can be declined (CR 128.6). 10 games.
  - `879c172` a play or ability is listed only if all its targets can be paid for: Deflect on a later target (Falling
    Star, Defiant Dance, Void Assault, Star-Crossed, Rampage), pairs (Switcheroo at Sandswept Tomb) and legend
    abilities (Heart of the Tempest, Voidreaver) were listed and then undone. 9 games.
  - `9578f19`, `d923f62` Rockfall Path is not offered as the place for a played unit token or for Thrill of the
    Hunt's unit (the token was lost, the unit stayed banished). 8 and 2 games.
  - `44628ad` Ruined Monastery: with an empty hand the conqueror still channels; "discard 1 and channel" is not a cost
    (CR 204.3, 423.4, 359.3.e.14.b). 5 bot games; the live net is asked the Monastery's question 0.9 times a game
    with the Rek'Sai and Mordekaiser lists. Rests on a reading of the card: drop the commit if Jonathon plays it the
    other way.
  - `6bc2adf` Baron Nashor at Hunters' Circle costs [9] (DECISIONS #12853): it was listed at [9], charged [10] and
    undone with exactly 9 runes. 2 games.
  - `3856fd4` a spell given Flow by Kennen, Storm of Shuriken costs its own cost, not its dearer printed Flow;
    `f03de12` Hold 'Em keeps its [2] less after the unit moved or died; `52017cc` Frigid Jewel counts every card drawn
    this turn. 0 games each (the Jewel case cannot happen with today's lists).
- **Not fixed at this point:** Bellows Breath with two enemy Deflect units and Power for one still undoes the play when
  both are picked (4 of 6,000 games; self-play backs out of it, entry of 2026-12-11). Refusing the set would change
  what the decision accepts, so it was a question for Jonathon (answered: fixed in the last entry below).
- **Questions for Jonathon:** when Lady of Clockwork's earlier gear stops being a unit; when Abandoned Hall's unit is
  chosen; the Bellows Breath change; and Quick-Draw, whose unit should be a target chosen as the trigger goes on the
  chain (so Irelia, Fervent gets +1 from Cloth Armor). All four were answered on 2026-12-22 and are done: see the two
  entries below.
- **Tools:** `tools/audit-rollbacks.ts` (plays pool games and tries every listed play, ability and hide on the side;
  `--trace` counts the games a change alters; `--seeds` plays given games) and `tools/audit-effects.ts` (what every
  resolved ability did). `tests/cards/audit/listed-actions.test.ts` runs the first on 8 games.
- **Recorded data:** the Monastery fix adds a question where there was none, so the encoder exactness fixture
  (`tests/ai/encode/fixtures`, 48 recorded games) no longer replayed. Re-recorded (`c860067`): 44 games are unchanged,
  `src/ai` is untouched. Baselines of `tools/perf-golden.sh` recorded before this branch no longer match
  either: 21 of 600 engine hashes and 3 of 64 self-play hashes differ from d074c95, as expected.
- **Effect on self-play:** no encoder change, same schema hash, `data/card-effect-features.json` byte for byte the
  same. Behaviour changes only where a fix applies. Engine time: no measurable change (base and branch side by side
  on the golden games whose course did not change: between 0.2% less and 1.9% more over three runs; a control pair
  of equivalent engines differed by 0.6% and 1.2%).
- **Checks:** `npx tsc -p .` (the 3 known `sharp` errors); engine suites 9,285 tests, 9,284 pass, 1 todo (RJ#906); AI,
  fuzz and smoke suites 309 of 309; `tests/ui` 17 of 18 (`art.test.ts` needs `sharp`); fuzzer 1,063 games, 0 new
  repros (1 soft long-game signature); `tools/audit-rollbacks.ts` on the fixed engine, 6,000 pool games, 924,357 listed
  actions walked: none undone at once, none impossible to complete, the only dead end is Bellows Breath (4 games).
  Python tests not run (nothing they read changed).

## 2026-12-22: Quick-Draw's unit is a target (branch `audit/engine-cards-2026-12`, not merged)

Question Q4 of `docs/engine-audit-2026-12.md`. It was first kept on a branch of its own (`audit/quick-draw-target`)
because of its reach; Jonathon's answer on 2026-12-22 was "fix", and its commits are part of the audit branch.

- **What:** "When you play this, attach it to a unit you control" (Long Sword, Sterak's Gage, Cloth Armor) names the
  unit, so it is a target: chosen as the trigger goes on the chain, and choosing it counts for "When you choose me"
  (CR 819.1.d, 355.10; `docs/keywords.md`; the todo in `docs/rulings-queue.md`). The engine picked the unit on
  resolution without choosing it. Commit `8003fa4`, tests in `tests/cards/audit/quick-draw.test.ts`.
- **What it corrects:** Irelia, Fervent gets her +1 from a Quick-Draw attach (23 of 3,000 bot games, all with the
  Orianna list); the opponent sees the unit before responding; if the unit leaves in response, the gear stays
  unattached instead of going to another unit.
- **Reach:** the prompt comes earlier in every Quick-Draw play with two or more units: 666 of 3,000 bot games change
  course. The net meets that choice in a new place (a `chooseTargets` decision, was a `chooseCards` on resolution).
- **Recorded data:** records with such a play no longer replay. The exactness fixture was re-recorded (19 of its 48
  games changed) and 8 rows of `tests/ai/selfplay/fixtures/determinize-golden.json` updated; the encoder and the
  determiniser are untouched. Against d074c95, 40 of 600 engine and 14 of 64 self-play golden hashes differ.
- **Checks:** engine suites 9,287 tests, 9,286 pass, 1 todo (RJ#906); AI, fuzz and smoke suites 309 of 309; fuzzer
  1,078 games, 0 new repros (1 soft long-game signature); `tools/audit-rollbacks.ts`, 6,000 pool games on an engine
  with the same rules as this branch: nothing listed undone at once or impossible, the only dead end is Bellows Breath.

## 2026-12-22: Jonathon's answers to the card audit, applied (branch `audit/engine-cards-2026-12`, not merged)

Jonathon answered the audit's questions on 2026-12-22. His words and the commits are in `docs/rulings.md`; the audit
document is updated (`docs/engine-audit-2026-12.md`: 246 cards, 210 ok, 36 changed by 14 fixes, nothing open).

- **Quick-Draw ("fix"):** the two commits of `audit/quick-draw-target` are on this branch now (entry above); that
  branch name is gone.
- **Lady of Clockwork ("at once"), `bd761f2`:** the gear chosen earlier stops being a unit when the new one is chosen,
  as the trigger goes on the chain, not when the ability resolves. Triggered abilities get an `onFinalize` step for
  it. 62 of 3,000 bot games change course, all with the Orianna list.
- **Abandoned Hall ("on the chain"), `ce2bbfa`:** the unit that gets +1 is a target chosen by the spell's player as the
  trigger goes on the chain; choosing none removes the trigger. The chain item records who chose, so on resolution
  the target is judged as that player's choice. 269 of 3,000 bot games change course (the question comes earlier), all
  with the Orianna, Lillia or Irelia list.
- **A set of targets that can't be paid for ("yes refuse it"), `3723278`:** in a choice of several targets (Bellows
  Breath, Switcheroo, a Repeat choosing again) a set whose Deflect adds up to more than the play can pay is refused
  as an answer; it was accepted and the whole play undone. Where some set can be dearer than its members the decision
  carries the `payable` check: the answer is tried on a copy of the play in progress, so such a set is not listed by
  `getLegalActions`, not offered by the factored layer and not accepted by `applyAction` (it throws, the choice stays
  open). Other choices are asked as before. A checked choice takes 2 to 4 ms per answer; about 1 state in 50,000 in
  bot play.
- **Rollbacks:** `tools/audit-rollbacks.ts` on the final engine, 12,000 pool games, 1.85 million listed actions tried: no
  listed action is undone at once, none is impossible to complete, no offered choice undoes a play, and the policy
  picked **0** actions that were undone. On the first 6,000 of those games d074c95 had 28 undone picks; on the other
  6,000 the branch had 2 before these three commits.
- **Recorded test data:** unchanged by these three commits (the exactness fixture still replays all 48 games; the
  determiniser and search goldens pass). Against d074c95, 46 of 600 engine and 14 of 64 self-play golden hashes
  differ, by design; no game fails.
- **Effect on self-play:** no encoder change, same schema hash, `data/card-effect-features.json` byte for byte the
  same. Engine time: inside the spread of the measurement (base and final branch side by side on 554 golden fuzz
  games whose course did not change: 1.3% more; earlier runs between 0.2% less and 1.9% more, a control pair of
  equivalent engines 0.6% and 1.2% apart).
- **Checks:** `npx tsc -p .` (the 3 known `sharp` errors); engine suites 9,297 tests, 9,296 pass, 1 todo (RJ#906); AI,
  fuzz and smoke suites 309 of 309; `tests/ui` 17 of 18 (`art.test.ts` needs `sharp`); `tests/cards/audit` 41 tests;
  fuzzer 985 games, 0 new repros (1 soft long-game signature; the open Atakhan repro `2b3f08cc25` still fails, it is
  outside the pool). Python tests not run (nothing they read changed).

## 2026-12-22: engine and self-play speed, same games (branch `perf/engine-2026-12`, not merged, nothing restarted)

A self-play worker on this branch plays the same games 1.83 times as fast as on `main` when it is started with the new
loader (wall time; 95% range 1.80 to 1.87; CPU time 1.72, 1.68 to 1.76), and 1.66 times as fast started with `tsx` as
now (1.63 to 1.69). 12 interleaved rounds on the EPYC beside the live run, hash evaluator, one game at a time. With
the real network (CPU servers, step 258,000, four games in flight) the worker's CPU time per game falls by a factor of
1.70 (1.55 to 1.86, 3 rounds). Nothing changes a move, a filter, a reward, a search setting or the encoder (schema
hash 3747784266 as before). The full account, with each change's gain, the reason it leaves every game the same, and
the evidence, is `docs/perf-2026-12.md`.

- **Identity.** Baselines recorded on `main` (d074c95) before any change. `tools/perf-golden.sh check` (664 games)
  and the new `tools/perf-identity.sh check` (40 training games through the worker's path with epyc-3's
  configuration: every step's whole state, every recorded position's shard bytes, the telemetry line) pass on every
  engine commit. On the final tree also: the same 40 games with every state deep-frozen (no write to a state that
  was handed over) and under tsx; 8 games with the real network; 664 golden games on fresh seeds; the test suite
  with and without the list check (rules 3,041 of 3,041, cards 6,224 of 6,225 with the known todo, AI 315 of 317 in
  an exported tree, the two being `git rev-parse` outside a checkout); the fuzzer (900 games, 127,891 actions, the
  same on `main`).
- **What changed in the engine** (each its own commit): record-like objects are copied by cloners compiled per key
  list; the payment planner sorts runes from tables and skips a cost of nothing; ability lists, play rules and cost
  modifiers are worked out once per read-only scope; the trigger scan passes over sources whose script does not
  listen to the event; the hidden-zone record is updated instead of rebuilt and carried by reference through state
  copies; object scans read a kept list of ids (`objectIds`) instead of `for (const id in g.objects)`; the list of
  statics is kept per scope when it was plain to build.
- **What changed in the search:** an action the factored layer has just validated is not validated again
  (`applyAction(…, { validated: true })`), and simulations leave out the view-alias checkpoint
  (`{ noViewRecord: true }`; states of the real game are stepped as before).
- **New rule for engine code:** objects are added to and removed from `g.objects` only through `newObject()`,
  `dropObject()` and `withProbeObject()` (`src/engine/state.ts`). `tests/rules/object-lists.test.ts` fails otherwise;
  `RIFTFORGE_CHECK_OBJECT_IDS=1` checks the kept list at run time.
- **Meeting the other branches** (doc, section 8; each checked on a scratch merge, 2026-12-23). The card-audit branch
  (`audit/engine-cards-2026-12`, ce2bbfa) needs a two-line change: its `canPlayUnitTokenAt` writes a stand-in object
  into `g.objects` directly and must go through `withProbeObject`; with that, the merge plays the audit branch's games
  (664 golden, 40 self-play). `feat/poorer-twin-filter` (b0d1959) conflicts in `FactoredEnv.step`; with the resolution
  in the doc the merge plays that branch's games with the new switch off and on (40 each). `site-next-1217` has three
  hunks to resolve by hand (two import lines, and `planWith` in `payment.ts`); not done.
- **`harness.tsLoader: fast`** (default `tsx`, so nothing changes until it is set): the launcher starts its Node
  children with `tools/ts-fast.mjs`, tsx's transform without the `keepNames` wrapper around every function. Worth
  1.10 on the finished branch (1.08 to 1.12). Needs Node 22.15 or newer.
- **`selfplay.concurrentGames`** should go up with it (4 to 6): with four games in flight and a stand-in for the
  evaluation wait a worker gets 1.40 times the evaluations per second, with six 1.69 times. Whether the one GPU
  can answer that many was not measured (it was 88% busy at 8,600 evaluations a second on 2026-11-27; six games per
  worker would ask for about 8,400).
- **A trap, found and guarded:** how V8 holds `g.objects` (as a hash table, or as a record with 100+ properties)
  decides a fifth of the worker's speed, and one object spread of an objects map on the search path flips it for the
  whole process without changing any game. One of this pass's own changes did that (19% slower; it is gone).
  `tests/ai/selfplay/objects-map-shape.test.ts` now asks V8 directly. Never copy an objects map by spread,
  `Object.fromEntries` or `structuredClone`.
- **Measured and taken out again** (doc 7.2): dealt worlds built around the real state, a kept list of the objects
  themselves per engine call, `trackHidden` in one pass. Each made its own function cheaper in a profile and the
  worker no faster.
- **Tools:** `tools/perf-selfplay.ts` (the fixed workload: `--deep`, `--warmup`, `--latency`, `--window`,
  `--cpuprofile`, `--freeze`), `tools/perf-identity.sh`, `tools/perf-ab.sh`, `tools/perf-rounds.sh` +
  `tools/perf-rounds-report.mjs` (any number of trees in interleaved rounds, ratios with a 95% range),
  `tools/perf-cpuprofile.ts`.
- **Not done / not verified:** nothing was run on the GPU or through the launcher with the torch backend; the gain
  on the live run is an estimate. The fast loader on a Node older than 22.15, the home PC, and the published page's
  content security policy (for the compiled cloners) were not tried. The doc's section 8 has the full list.

## 2026-12-23: independent review of the speed pass (job J1; branch `review/perf-2026-12`, nothing merged, nothing restarted)

A second agent, which did not write `perf/engine-2026-12`, tried to show that it changes a game and could not. The
full account is `docs/reviews/perf-2026-12-review.md`; the protocol and the prediction were committed before the
first game on the branch (`docs/reviews/perf-2026-12-protocol.md`).

- **Fresh seeds, the branch against `main`** (d176b22 against d074c95; golden offset 310000, identity seed 20261223,
  none used by the branch's own checks): 664 golden games and 80 training games through the worker's path (373,061
  simulations, 18,126 real steps, 2,254 recorded positions) are identical, under the fast loader and, with
  `RIFTFORGE_CHECK_OBJECT_IDS=1`, under `tsx`. The same 80 games with every state frozen: no write
  caught. Also equal: 49 games of 2v2, 56 games through the eval tool with the in-process hash evaluator, and the
  fuzzer's summary on 900 games. A shadow run that recomputed every remembered value each time it was served found
  no difference in 9,265 tests, 664 golden games and 7 training games. The launcher runs on the mock backend with
  `harness.tsLoader: fast`.
- **With the audit branch** (`integration/perf-audit-2026-12`: `main` 138a254 + aff84c3 + d176b22 + the author's
  stand-in patch, checked against baselines recorded on the audit tip alone, which changes 55 of the 80 identity
  games): 664 golden games and 80 training games are identical (the training games also with the id-list check on);
  the suite passes with the check on (3,041; 6,265 of 6,266 with the known todo; 317 of 317 counting the two that
  need a git checkout); the fuzzer gives the same summary on both trees; the launcher runs. The patch is right and
  stays.
- **What the branch remembers** is listed value by value in the review (17 entries), each with the state change that
  would make it stale and the test that makes that change. Five of the ten steps had no test of their own. Of 23
  planted faults, four that remove an invalidation (`mayHaveGrantedAbilities` and the notes kept past their scope,
  `getScript` not cleared, every action passed as validated) passed the branch's tests and 27 golden games.
- **New tests** (9 in two files; no change under `src`): `tests/rules/scope-memo.test.ts` (a state edited between
  two scopes; in every state of 24 real games what a scope serves equals what a call outside any scope computes;
  the shared lists and objects frozen during real games; the script registry; the dependency kinds pinned) and
  `tests/ai/selfplay/validated-step.test.ts` (another state's options are validated against the state they are
  applied to). They catch the four faults.
- **Found, not fixed here:** the read-only scopes are written to (`g.timestamp` and the trigger queue by the scan,
  `ex.usage`, `ex.turnFacts` and script counters in `ex.counts` by card scripts); no remembered value reads those
  fields today, and nothing enforces it. Eight cautions in the branch cannot be told from their absence by any test
  (no card has a dependency that reads a characteristic). `nvidia-smi` fails on the EPYC (module 595.99.02, libraries
  595.112.07 since 5 December); CUDA starts, the GPU's load cannot be read.
- **Not done:** no timing rounds, nothing on the GPU, no restart. The runbook for the restart is in the review
  (section 8). Evidence: `~/riftforge-evidence/2026-12-23/perf-review/`.

## 2026-12-23: the training dashboard rebuilt around three questions (branch `feat/dashboard-redesign`; not merged, the live dashboard untouched)

Jonathon, 2026-12-22: "tidy up the dashboard theres so much outdated information on there since inception ... make it
clean and really pinpoint the information thats valuable to me and make it clear and exciting to look at, dont forget
to add matchup winrates and each deck winrates". `python/riftzero/dashboard.{py,html}` are rewritten; the launcher
(`scripts/dashboard.sh`, every option) is unchanged, so deploying is a merge and a restart of the `dashboard` window.

- **The page, top to bottom.** One status ("All good" / "Needs attention" with a sentence per fault / "Run stopped").
  **Is the AI getting stronger?** Its title is the finding ("+32 Elo on all 20 decks since step 199,500" on epyc-3 at
  step 273,750: 54.5% of 1,080 panel games in the last 9 evals, 95% range 51.5% to 57.5%). Then one figure per
  opponent of the newest eval (the average of its last 17 evals with games and 95% range, also in Elo; the newest
  eval alone with wins, losses and range; both drawn on one scale), the eval in progress or the next one, and one
  chart of every line over trainer steps with the change markers as numbered flags. **Is training healthy?** Step,
  games an hour, positions, learning rate; value and policy loss on training positions, on unseen held-out games and
  on new positions before training, named exactly so; temperatures against the guard's limits with the day's peak,
  the guard, workers, inference servers, engine errors, rollbacks. **Which decks win?** Each deck's self-play win
  rate and the 20 by 20 matchup grid, over a chosen window. What each part reads and how to read it: TRAINING.md
  section 4.
- **Kept:** the rolling 17-eval average, the drift alarm (`drift_series`, `drift_summary`, unchanged; an alarm is now
  an amber item in the status, a sentence under that opponent's figure and a note in the chart's tooltip), the
  fixed-deal line scored on the games every eval has, the eval panel's score by deck (`panel_summary`, now the deck
  table's last column: last 7 days), the eval-in-progress estimate (`eval_schedule`), change markers, the thermal
  readings, the run picker (now at the foot of the page), the code the run and the newest eval ran (now a line at the
  foot, no longer a banner: any commit to the checkout sets it off).
- **Reworked:** the three "How are we doing?" lines and the tiles became the status and the three chapters. Value and
  policy loss show the three readings side by side over the same 2,000 steps: the mean of the trainer's last 40 log
  rows, and the mean of the last 8 checkpoint readings of the two unseen sets (one reading of the value loss on new
  positions moves by a median of 0.027 from one checkpoint to the next, over epyc-3's last 100 checkpoints; on the
  held-out games by 0.0005). Games an hour is the last full clock hour from the telemetry, with 48 hours as a small
  line (the launcher's figure is a one-minute sample and dips during evals: 2,804 against 3,479 at the time).
- **The status's rules** (`attention`). Red: the launcher stopped the run itself (it writes state "stopped" with a
  reason that starts "ABORT"; the reason is shown), a status file over 2 minutes old, an engine error in the last 6 h,
  no trainer log row for 30 minutes (this replaces "no checkpoint for 45 minutes"), a temperature at its limit, the
  thermal guard not running while the run is (it was amber; CLAUDE.md: never at full load without it), the guard's
  LIMIT line. Amber: an engine error in the last 24 h, workers down, inference servers not reporting (new), a
  temperature within 5 °C of its limit, stale sensors, a drift alarm, no eval result for three times the usual gap
  (new). No longer amber for good because the run once had an engine error: after a day errors are only a number.
  A run that is not running reads "Run stopped" with the launcher's reason, and none of its old records count; its
  last rates are not shown as current, and an unfinished progress file is not "an eval running".
- **Dropped from the page:** the rules-bot tile and the rules-bot and default-SearchAI Elo lines (those evals ended at
  step 260,250), the deal-by-deal sign test (`strength_glance`, `deal_flips`, `sign_test`), "beats previous
  checkpoint", the training games against fixed opponents over time and their logistic trend (`opponent_trend`,
  `logistic_trend`; `scripts/status.sh` and `tools/opp-trend.py` still print them), the six behaviour charts
  (facedown attacks, Azir's runes, Mordekaiser's Adds, Gloomist; `tools/behaviour-trend.py` prints them), policy
  entropy, the positions-per-hour chart, the value-loss floor from epyc-1, the whole-run self-play matrix from the
  workers' stats files (replaced, below). Their server code and tests went with them. Nothing is dropped from the run
  directory: every file the old page read is still written.
- **New: deck and matchup win rates with a window** (`DeckGames`, `deck_tables`, `deck_windows`). Source: the
  workers' behaviour telemetry (`workers/wNNN-behaviour.jsonl`), games where both seats are the net only; a draw or
  timeout is half a win, errored games don't count, mirrors are left out of a deck's rate and shown as the first
  player's score. Windows: last 24 hours, last 7 days, since the newest change marker, whole run, in whole clock
  hours. Per deck: rate with 95% range and games, the rate going first and going second with the games behind each
  (who went first is in the telemetry since the restart of 2026-12-22 02:09 UTC), and the panel eval score beside it.
  A deck, a matchup or a first/second split with fewer than 50 games in the window is greyed and gets no rate
  (`GAMES_MIN`). Deck names and domains come from the deck files and `data/cards.json` ("Rek'Sai", Fury and Order).
  On epyc-3, the 24 hours to 2026-12-23 00:53 UTC (74,106 self-play games): Master Yi 64.1% of 7,157 games, Ezreal
  23.4% of 7,045; the first player wins 62.3% of the 70,689 games that record it. A run without the telemetry shows
  the whole run from the stats files.
  **These tables come from this run's own self-play and eval games. Nothing in the dashboard reads the collected
  replays** (docs/data-sources.md); a test fails if either file ever names them.
- **New: a trend for the leading line** (`eval_trend`): a straight line through its last 60 evals (needs 8), weighted
  by games, in Elo per 10,000 steps with a 95% range, every game taken as independent (checked by simulation: over
  400 flat series of 30 evals, slope / standard error has a spread of 0.99 and is beyond 1.96 in 5.5%). On epyc-3's
  panel, 9 evals: +19 Elo per 10,000 steps, range -34 to +73, "no clear trend"; against epyc-2, 60 evals from step
  185,000: +5.3, range -0.2 to +10.8.
- **Change markers:** an optional `"short"` in an `events.jsonl` line is what the chart shows; without it the label's
  first clause, cut at 44 characters (`short_label`). The run's 17 existing lines read acceptably that way; none was
  edited. Markers that fall close together on the chart share one flag ("13-15").
- **Cost on the box** (epyc-3, the dashboard at nice 19 beside the run, load average about 178 of 256 threads). The
  old page asked for everything every 30 s: about 700 ms of CPU and 2.07 MB per refresh (the whole of
  `metrics.jsonl`, every progress file and every stats file read again each time); the live instance has used 17 h of
  CPU in 13 days. Now the page asks every 30 s for a light document (status, figures, temperatures): 3 ms of process
  CPU and 1.9 KB on the wire, and every 5 minutes for the chart series and the deck tables: 55 ms and 56 KB (235 KB
  before gzip). Per 5 minutes with one tab open: about 0.08 s of CPU against 7 s, 73 KB against 20.7 MB. How:
  `metrics.jsonl` and the behaviour files are read by their new bytes (`_Appended`), small files once per version
  (`_cached`), the strength figures only when `elo.csv` or `events.jsonl` changes, a window that began hours ago as
  the total minus a cached sum of the hours before it, the panel's tallies at most every 10 minutes. A hidden tab
  stops asking. Unchanged: the first read of the behaviour files after a start takes about 40 s of one core (1.5 GB);
  it now runs in the background and the page shows the rest at once. Memory after that read: 118 MB (the live
  instance: 162 MB).
- **Look:** night-blue ground, antique gold for the AI's own line, teal and rune-blue for the other lines and the
  controls, green / orange / red for status only; Marcellus for titles, Source Sans 3 for text (Google Fonts, loaded
  without holding the page, system faces when offline). The three line colours pass the colour-blind and contrast
  checks of the chart palette validator on every surface in both themes (dark `#bf9840 #3baca6 #707ed4`, light
  `#976b03 #008e82 #474fb6`). Light and dark follow the device.
- **A second read of the branch** (a separate agent, the code only) recomputed the page's figures from epyc-3's files
  and the deck tables from 160,000 synthetic games and found the arithmetic right, and found these, all fixed:
  an aborted run read as a plain "Run stopped" (the made-up state "error" was tested, which the launcher never
  writes); "the eval is running" for up to 3 h after a stop or a dead eval; a stopped run's drift alarm or last
  errors read as "Needs attention", and its last rates as current; "Whole run" began at the current line-up's first
  eval, not the run's (epyc-2: 5 of 7 markers and the early loss history had no button); a frozen `best` was "previous
  checkpoint" on the chart; the training loss was an exponential average weighted to its last 500 steps while the
  page said 2,000; the cached window sums were thrown out in the wrong order (after six clock hours the 7-day sum
  was added up from the run's first hour on every 5-minute request: answers right, 100 ms slower); the range lines
  stopped being drawn above 90 evals in view while the legend still named them; a NaN in `metrics.jsonl` would have
  made the answer unreadable to the browser; the 5-minute request failing alone was silent, and a request that never
  answered stopped the polling. Smaller wording fixes with them (mirror cells, "went first in X% of the N that
  record it", uncommitted changes in the code line, a sensor without a reading).
- **Checked:** `python/tests/test_dashboard.py`, `test_dashboard_decks.py` (new), `test_dashboard_panel.py`: 51
  tests; the whole Python suite passes except `test_holdout_ledger.py::test_bundle_trusts_the_ledger_and_only_a_valid_one`,
  which fails the same way on an untouched copy of `main` (d074c95). In a headless browser against the live run
  (read-only, a second instance on 127.0.0.1:8061): no script errors and no sideways scroll at 1440 and 400 px, light
  and dark; the range buttons, the window buttons, the deck picker, a click on a grid row and the two kinds of
  tooltip each do what they say; the other four runs in `runs/` open without errors, as do a run with only a status
  file, a small run whose deck names and marker labels carry markup (shown as text), and a made-up aborted run
  (red, the reason shown, no "eval running"). `scripts/dashboard.sh` (unchanged) started the new server with `--run`
  and `--thermal-log`, with `--config`, and with `--runs-root`. With the page's data requests blocked and unblocked:
  a first request that fails ("Not connected", then it fills in), the server away for 100 s (the last data kept, its
  time named) and back, the 5-minute request alone failing (the page says the charts are old, the figures stay
  current, and it clears), the run picker to epyc-2 and back. With the web fonts blocked: the page shows within half
  a second in the fallback faces, no sideways scroll at 1440 or 400 px. Looked at once at both widths, fixed once
  (figure baselines, the 50% label, markers that sat on top of each other on a phone, the deck table's columns),
  looked again to confirm.
- **Not checked:** a real phone and a real touch screen (only the 400 px headless view); the fallback faces of a
  phone or a Windows PC (only this box's); the status going amber or red on a live fault (covered by
  `test_attention_*` on made-up states and one made-up aborted run); a run directory mid-restart.
- **To deploy** (after merging into `main`): in tmux session `train`, window `dashboard`, Ctrl-C, then the same
  command as before, `scripts/dashboard.sh --host 100.70.185.38 --port 8050`. The deck chapter fills in after about
  40 s. Nothing else needs restarting.

<!-- BEGIN fragments: generated by tools/changelog.py from docs/changes/*.md in date order. Do not edit between the markers: add or edit a fragment and run `python3 tools/changelog.py assemble`. -->

## 2026-12-21: the net coach on one branch; `review-last` (branch `feat/review-last`, plan step S6)

- **`nn-coach-review` merged** (10 commits; it was 19 behind `main`). One conflict, this file. Coach tests 28 of 28 under
  schema 1 and under schema 2 on the merged tree.
- **Fix: a reviewed game now carries the seen-card memory.** `tools/review.ts` and `tools/coach-noise.ts` replayed a record
  with `createGame` alone and never called `startKnownTracking()`, so under schema 2 the net was asked with every `kn:*`
  input at 0. A mulligan alone makes those inputs non-zero for the rest of the game (the cards put back are known to be at
  the bottom of the deck): in 16 generated azir-vex games a seat that took one had them set at 58 to 98 of its 59 to 99
  decisions. Both tools now start the game through `startGame()` (`tools/review.ts`: `createGame`, then the record where
  `KNOWN_TRACKING` is on, as `src/ai/selfplay/game.ts` does). Schema 1 and the heuristic review are unchanged (its hash
  test still passes). Test: `tests/ai/coach/known-review.test.ts` (3, schema 2; from a schema-1 run it re-runs itself in a
  child process): the first state has the record, every reviewed decision reaches the net with exactly the observation
  self-play encodes there, and coach-noise's positions carry the same record. Without the fix all three fail.
- **Fix: a private battlefield pick stays private in search (`src/ai/determinize.ts`).** With `battlefieldSelection:
  'choose'` (every website game) the picks are hidden and simultaneous. The engine asks seat 0 first and keeps the answer
  only in the replay unit (`ex.unit.actions`) until seat 1 has chosen, and a set-aside battlefield object's id says which
  card it is (the objects are made in decklist order). `determinize()` copied those actions unchanged, so every world a
  search sampled for seat 1's pick replayed seat 0's true pick: 300 of 300 worlds in the new test. Now, while a player's own
  pick is pending, each earlier pick of another player is drawn uniformly from that player's three battlefields (the first
  one in the coach's canonical `publicState`). No other state is touched and no extra random number is drawn, so self-play
  and evals (which use `'random'`) deal exactly as before: the determinise, edge-key and hid-deal goldens pass unchanged.
  The engine is not changed; this also closes the CLAUDE.md note about `ex.unit` for the search side. Test:
  `tests/ai/coach/battlefield-pick-leak.test.ts` (5): seat 1 sees the same game whatever seat 0 picked; sampled worlds
  hold each of seat 0's battlefields in 60 to 140 of 300; `publicState`, `analyseNet` and `tools/review` from seat 1 are
  identical for two different picks of seat 0. Three of the five fail without the fix.
- **Fix: the coach's search keeps the cards the player knows.** epyc-3 trains and evaluates with `search.knownCards: true`
  (read from `runs/epyc-3/resolved.json`, `search` and `evalSearch`); `NNCoach` searched with `DEFAULT_SEARCH`, which
  leaves it off, so its sampled worlds re-dealt cards the `kn:*` inputs call known. `NNCoach` now sets `knownCards` to
  `KNOWN_TRACKING` unless the caller gives a value (schema 1: off, as before). No other setting of the coach's search
  differs from the run's `evalSearch` (compared field by field on 2026-12-21). Test: a fourth case in
  `known-review.test.ts` (every world of a search keeps seat 0's known bottom card; fails without the fix).
- **Fix: a move that names another copy of the same hand card is scored.** The net's option list keeps one copy of each
  identical hand card (`env.dedupOptions`); a record names the copy the player clicked. `analyseNet` matched "choose"
  answers by object id, so such a move came out as "not in the net's option list" (one decision of the first
  website game reviewed). `towards()` / `pathTo()` in `src/ai/coach/analyse.ts` now also match by card. Test: a new case in
  `nn-review.test.ts` (an opening hand with two Soul Swords: either copy, alone or with another card, gets the same
  rank and cost; fails without the fix).
- **`determinize` keeps the cards a player is looking at, on an engine that records open looks.** The website's engine
  (branch `site-next-1217`, `src/engine/looks.ts`) keeps a look open until its effect ends and lists it in `ex.looks`; its
  own `determinize` keeps those cards in place. `review-last` runs this checkout's `determinize` on that engine, so
  `shownTo()` now reads `ex.looks` too (same rule: the looker's own look, card still in that deck, same epoch).
  `resampledIds()` uses the same function. This checkout's engine never writes `ex.looks`, so nothing changes here: the
  determinise, edge-key and hid-deal goldens pass. Test: `tests/ai/coach/open-looks.test.ts` (2, with a made-up record
  in the website engine's format).
- **The trust line (`tools/coach-trust.ts`).** Reads the run's self-play telemetry (`runs/<run>/workers/*-behaviour.jsonl`,
  read only, backwards from the end of each file) and gives the net's own record with the reviewed deck against the
  rest of the pool, its rank among the pool decks, and its record in the matchup, with the game counts and the window
  (default: the 72 hours before the newest game). Mirrors and games against fixed opponents are left out. It then picks
  how the review shows numbers: **ranks and relative costs instead of win percentages** when the upper end of the 95%
  interval of the deck's win rate is below 35% (`ranksBelow`), or of the matchup's below 25% (`ranksBelowMatchup`), and
  also when there is nothing to check a percentage against (no telemetry, a deck outside the pool, under 200 games).
  These three numbers are my choice, not a measurement: `--numbers percent|ranks` overrides them. The text describes the
  judge and never says what to play (a test greps for verdict words). On 2026-12-21 21:35 UTC, 72 h, 201,589 self-play
  games: Ezreal 23% of 37,036 (20th of 20; the others 42% to 69%), Ezreal against Vex 14% of 1,703.
  Test: `tests/ai/coach/coach-trust.test.ts` (5, generated telemetry).
- **"Was it winnable" (`tools/coach-playout.ts`).** `playOut()` lets the net play both seats on from a state of the
  recorded game, as in an eval game (training env and filters, no noise, turn cap 40), with its own search seed per
  play-out. `playGame` gets an optional `start` state for this (`src/ai/selfplay/game.ts`; absent = a new game, exactly
  as before). `openingOf()` reads a seat's mulligan and first three turns off a list of actions by card name, leaving out
  plays the engine undid or the player cancelled. The play-outs run on the true deal (the real order of both decks);
  the net is never shown a hidden card (it searches worlds it deals itself). Test: `tests/ai/coach/coach-playout.test.ts` (4).
- **`review-last`: one command for a finished website game** (`tools/review-last.ts`, `tools/coach-review-last.ts`;
  `docs/agents/coach.md`, "review-last").
  `node --import tsx tools/review-last.ts game.json --net <checkpoint> --run runs/epyc-3` replays the record, searches
  every decision of the human's seat at 800 simulations over several processes, plays the deal out ten times, and writes
  `<record>.review.md` (for the player) and `.json` (every number). It refuses to write inside the repository.
  - *The engine the game was played on.* A record replays exactly only on its own engine build, and website games are
    played on `site-next-1217` (`~/riftforge-site`), not on `main`. The launcher starts the tool with
    `tools/engine-root.mjs`, a Node resolve hook that loads `src/engine` and `src/cards` from that checkout (read only);
    the coach, the search and the encoder stay this checkout's. `--engine <dir> | here` overrides. This is a stand-in for
    the plan's "merge main into site-next-1217", which this branch may not do; after that merge the hook loads the same
    files it would load anyway.
  - *Divergence.* `replayRecord` stops the review (exit 3, nothing written, no server started) on a move by the wrong
    seat, a move the engine refuses, a game that ends early or late, or a final winner, turn or points other than the
    recorded ones. A record carries no engine version: the first website game reviewed replays to its recorded result on
    `main`'s engine too, so the result check alone cannot tell the two engines apart. The review therefore names the checkout,
    branch and commit it used and warns on uncommitted engine changes or engine commits newer than the game.
  - *What is not reviewed:* forced moves, payment choices, and plays the engine undid or the player cancelled (the
    website records those as actions; `tools/review.ts` still reviews them).
  - *Numbers.* With win percentages: the win chance after each of the two moves and the gap. Without (the trust line
    decides): the move's rank among the net's options and the size of the cost next to the largest cost of the game,
    in words. The same order in both: biggest cost first. Costs below the search noise are counted, not listed.
  - *Measured on the EPYC, CPU only, nice 19, epyc-3 live* (2 servers of 4 torch threads, 7 worker processes, step
    258,000, one 188-action website game, 67 decisions): 338 s and 332 s for the decisions at 800 simulations
    (56,452 simulations), 929 s for ten play-outs at 96, 1,281 s in all; a second complete run with the defaults took
    304 + 813 = 1,130 s and gave the identical review (same seeds: 67 of 67 net moves, every cost, all ten play-outs). With one server and 8 workers the same decisions
    took 1.6 times as long at 200 simulations (132 s against 84 s): CPU inference is the limit. Not measured: a GPU, or
    the live inference servers (plan decision D9; this branch was told not to use them).
  - *The same game reviewed twice* (`--seed 1`, `--compare`): the net's move was the same at 58 of 67 decisions (87%;
    S6's acceptance bar is 90%), and all nine that changed cost 2.3 points or less in either review. The cost of the
    move played changed by 0.0 points in the median and 2.7 at the 90th percentile. `data/coach-net-noise.json` now
    carries that as its 800-simulation entry (it was 0.7 points from 14 decisions of epyc-2 step 19,250), so a review
    lists a difference from 2.7 points up. The three largest costs were the same decisions in both reviews (17.8 / 14.9,
    12.4 / 11.5, 9.8 / 9.6 points); two further down were not (7.7 / 1.8 and 6.5 / 1.1).
  - Tests: `review-last.test.ts` (8), `review-last-cli.test.ts` (4: the hook on a marked copy of the engine, the command
    end to end with the mock backend on that copy and with servers already running, the refusals).
- **Win-percentage calibration refitted on 20-deck games** (`data/nn-calibration-v2.json`, epyc-3 step 258,000;
  `docs/ai/nn-calibration.md`, last section; `docs/ai/nn-calibration-report-2026-12-21.txt`). The existing tool did it
  unchanged. Data: the 658 shard files step 258,000's trainer had not loaded, 4,279 self-play games (150,627 positions),
  2,139 to fit and 2,140 to test. On the test games: the 96-simulation search value is still used as it is (Brier
  0.1410, log loss 0.4245; fitting changes the log loss by 0.0006), and its worst 10% band is off by 6.4 points (75.1%
  predicted, 68.6% actual), against 2.9 for epyc-2. The value head gets slopes 0.945 / 0.785 / 0.783 / 0.831 (log loss
  0.4525 → 0.4440). The refit changes little: the step-64,500 file gives log loss 0.4450 on the same test games. What it
  fixes is the description: the file names the checkpoint in use and knows all 20 legends. The per-pairing matchup
  rates in it rest on about 11 games each, which is why `review-last` reads telemetry for those. Three `nn-review` test
  expectations that encoded the four-deck file were adjusted (games behind a matchup, the deck used as "outside the
  pool", how far a 75% is pulled in). Not checked: 800-simulation search values against results.
- **Fix (same day, found by reviewing more games): the telemetry reader could loop for ever.** `linesBackwards` in
  `tools/coach-trust.ts` reads each behaviour file from its end in 1 MiB pieces. When a piece began exactly at a
  newline it called `Buffer.lastIndexOf` with a negative offset, which counts from the end of the buffer, found the
  same newline again and started the piece over: the review hung at the trust line with a full core, and because the
  loop never returned to Node's event loop it did not react to SIGTERM either. With lines of about 1,050 bytes and
  some 300 pieces read per review, that is roughly one review in four at the run's current file sizes. It hit the
  eleventh review run against the live run's telemetry (ten before it finished). No number was ever wrong: the reader either
  finished correctly or did not finish. Fixed with a guard; test: every line is read exactly once for reads of 1 to 64
  bytes at every alignment (fails without the fix).
- **`review-last` defaults.** A record this checkout's own tools made (`source: "sim"`: `tools/net-game.ts`,
  `tools/review.ts --sim`) is replayed on this checkout's engine without `--engine here`. When the server runs on a
  CPU the defaults are the layout measured above (2 servers, 7 workers, 8 decisions in flight each). A replay that
  diverges also names the engine checkout that was used. A longer batch wait in the CPU server was tried and dropped
  (200 simulations, same layout: 80 s at the 0.2 ms default, 71 s at 2 ms, 74 s at 6 ms).
- **S6's acceptance tests, as far as CPU inference allows** (2026-12-21, epyc-3 step 258,000; none run on a GPU or on
  the run's servers).
  - *(a) The same game reviewed twice at 800 simulations gives the same choice at 90% of decisions:* **87%** (58 of
    67), one website game. Not met, by two decisions; the nine that changed cost 2.3 points or less.
  - *(b) Rules bot, SearchAI and the net reviewed from their own seats: the average cost per decision falls in that
    order:* run at a fifth of the size and a quarter of the budget (4 games each instead of 20, 200 simulations
    instead of 800; `home-azir` in seat 0 against SearchAI's `home-vex`, seeds 1-4, `tools/net-game.ts`, this
    checkout's engine). **Not met as written:** bot 1.97 points per decision (163 decisions), SearchAI 2.91 (268), net
    0.26 (236). The bot is lost by turn 9 (its mean win chance before a decision is 11%; 75 of its decisions come at
    about 0%, where no move costs anything), so the plain average rewards losing early. Where the game is still open
    (win chance before the decision at least 20%) the order holds: bot 5.94 (36 decisions), SearchAI 4.53 (147), net
    0.26 (236); and so does the share of decisions that are the net's first choice: 43%, 50%, 90%. Consequence for the
    plan's "your own improvement" numbers (section 6.1): use the share of matching decisions, or the cost in open
    positions; the average cost per decision is lower in a game that is lost early.
  - *(c) Self-play drops by less than 5% during a review:* only for a CPU review at nice 19 (15 busy threads): 50.3
    games a minute during it against 51.9 in the 70 minutes before, in which lighter jobs of the same session ran.
    The test the plan means, a review on the run's own inference servers, was not run.
- **Not done, and why.** `nn-coach-review` is merged into this branch, not into `main`, and `main` is not merged into
  `site-next-1217` (this branch was told to touch neither); the resolve hook stands in for the second merge. The review
  takes a record file: fetching the newest game from the site's database is handled elsewhere. CLAUDE.md still says the
  battlefield-pick leak is open and that the coach uses the hand-tuned evaluation; this branch does not edit CLAUDE.md.

## 2026-12-23: the engine audit made ready to deploy (job J2; branch `deploy/audit-2026-12`; not merged, nothing restarted)

`deploy/audit-2026-12` is `main` 0b1e972 (restart 1) with the engine audit (`audit/engine-cards-2026-12`, aff84c3: 14
fixes, the section of 2026-12-22 above) and J1's `canPlayUnitTokenAt` patch merged in, plus what the gate found. It
fast-forwards from `main`. The gate's numbers, the tables and the restart-2 runbook are in
`docs/reviews/engine-audit-deploy.md`.

- **Also merged in, at the coordinator's request:** `fix/counter-object-ids` (J10, f5f9343: the `clockwork` and
  `replaced` counters hold 1 and the reference is in `g.ex.memo`; its own fragment is
  `2026-12-23-counter-object-ids.md`) and the two commits of restart 1b (`selfplay.evalCache`, 9f9fdc5 and 93b44c8).
  One conflict each: Lady of Clockwork in `src/cards/scripts/batch-B8.ts` (the audit's "at once" timing kept, with
  the counter fix's `clockworkBy` in place of the object number) and `python/tests/test_epyc3_launch.py` (`main`'s
  version kept).
- **Two engine fixes found by the gate, each with a test that fails without it.**
  - *An optional additional cost is offered only if it can be paid on top of the chosen targets' Deflect*
    (`src/engine/play.ts`, `offerAdditional`). Rampage's "you may pay [C]" was asked against the play's cost without
    the Deflect of the enemy unit already chosen; with Power for one of the two, "yes" undid the whole play ("cannot
    pay 3 A B"). After the targets the check now uses the total that is charged, as the rule costs, Accelerate and
    Repeat already did (CR 355.16). Found by the hunter on fresh seeds (seed 4002183: one game in 6,000, and the bot
    picked it). Test: `tests/cards/audit/enumeration-vs-payment.test.ts`.
  - *A unit token for a battlefield that is no longer in play is not created* (`src/cards/helpers/B3.ts`,
    `playUnitTokens`). Fuzz seed 927638, on `main` too: Emperor's Dais resolved its Sand Soldier with the battlefield's
    index -1 and the engine threw. The card is in no pool deck. Repro `tests/fuzz-repros/6669f8209a.json`.
- **Fuzz seed 362263 (Orb of Regret, "listed activate rolled back: cannot pay A")** is fixed by the audit's B2
  (879c172): an ability is listed only if some mandatory target can be paid for, Deflect included. The repro is filed
  as fixed (`tests/fuzz-repros/56c3b75161.json`; it fails on `main`).
- **Blade Dancer, Jonathon's ruling of 2026-12-23** (`docs/rulings.md`): the engine agreed already; pinned by
  `tests/cards/audit/blade-dancer.test.ts` (four tests, one through `FactoredEnv` with the self-play filters).
- **The rollback log.** Every self-play game with an undone pick appends one line to
  `runs/<name>/workers/wNNN-rollbacks.jsonl`: per pick the turn, seat, deck, the decision's kind and prompt, the card
  of the play in progress, the option's key and the engine's reason (`RollbackError.reason`). `playGame` takes
  `onRollback`, which reads only: `GameResult` is unchanged and so is every identity hash
  (`tests/ai/selfplay/bot-rollback.test.ts` compares the result with and without it). No config key; a healthy
  engine writes nothing. `tools/perf-selfplay.ts --rollbacks <file>` does the same for the identity games. Before
  this the run kept one counter per worker, and nobody could say which card the count came from.
- **The position suite is carried over the rule changes** (`tools/position-suite/carry.ts`,
  `data/position-suite/suite-v2.json.gz`, `docs/ai/position-suite.md` section 11): 359 of 406 positions and 191 of
  200 mirrors still stand, every kept claim proved again on this engine. `SUITE_FILE` is v2; ids and fast marks are
  unchanged. Scores over the whole file are not comparable across the restart; rows on the 359 common ids are.
- **`python/tests/test_epyc3_launch.py`** follows restart 1 (`selfplay.concurrentGames` 6). It has failed on `main`
  since 0b1e972.
- **For whoever merges:** `scripts/premerge.sh` compares failing test FILES with the merge base, not failing tests.
  `tests/ai/position-suite/suite.test.ts` has a todo test that prints as failing on `main`, so three real failures
  of this branch in that file were reported as `FAIL(base)`. Read the log of a `FAIL(base)` suite part before
  trusting it.

## 2026-12-23: a counter holds a count, never an object number (job J10; branch `fix/counter-object-ids`; not deployed)

Found by the position suite (its finding 8) and the J10 audit: two counters held an object number, and the
observation reads every counter (`counter:other` in `src/ai/encode/obs.ts` sums all but buff and xp). An object number
differs by seat, so the same position read differently in the two seats.

- **`clockwork`** (Lady of Clockwork, `src/cards/scripts/batch-B8.ts`): held the legend's object number (1 in seat 0,
  58 in seat 1). It is now 1, and which Lady animates the gear is in `g.ex.memo['__clockworkBy:<gear>']`. A gear-unit
  with it is in play in 21 per 1,000 decisions of the 20-deck games (257 per 1,000 of Orianna's; 25,494 decisions of
  1,218 games the epyc-3 nets played for the position suite).
- **`replaced`** (`replaceBattlefield` / `swapBackBattlefield`, `src/engine/context.ts`): held the replaced
  battlefield's object number; now 1, the reference in `g.ex.memo['__replaced:<token>']`. Not met in the pool.
- **The game does not change** (same legal moves, same results: the Lady of Clockwork, battlefield-replacement and
  FAQ tests pass unchanged). **The observation changes** on exactly the rows that carried an object number: an
  animated gear's `counter:other` is (1 + its Might) / 10 in both seats, which is what seat 0 always read. A net
  trained before the fix sees seat-1 Orianna positions as it saw seat-0 ones.
- **`tools/perf-golden.sh` reports 20 of 664 hashes changed** (all engine-mode games; `scripts/premerge.sh` needs
  `--engine-change` for this branch). Its hash covers each state's key and both players' views, which include the
  counters, so every game in which a gear was animated hashes differently by design; the 15 games the log lists have
  the same number of actions as before. Checked separately that the game is the same: all 132 games with
  pool-orianna that the epyc-3 nets played for the position suite replay on this branch action for action, with no
  rollback, to the recorded winner and points (10,528 states held a clockwork counter; the largest counter value
  anywhere was 5). 900 fuzz games: no hard failure, no new signature.
- Tests: `tests/cards/B8/counter-values.test.ts` (fails on main: the counter in seat 1, the observation in both
  seats, two Ladies each ending only its own gear); the position suite's seat-symmetry test for Lady of Clockwork was
  a todo and is now a test.
- If `feat/schema-v3` is merged as well, its v2 golden (`tests/ai/encode/fixtures/v2-golden.json.gz`) holds seat-1
  Orianna rows with the old value and must be recorded again on the merged tree
  (`RIFTFORGE_SCHEMA=2 node --import tsx tools/schema-golden.ts --record`).
- Not looked for: other places that keep a number that is not a count where the observation can read it. The design
  notes of J10 name one more that the observation does not read (`b3:gearlki` in `g.ex.counts` stores a player
  number plus one).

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

## 2026-12-23: inference options for the one GPU (job N5): length bands, eval on one server, bf16 on CPU; all off

Branch `feat/inference-throughput`. Findings, the GPU benchmark and its reading rule, and the deploy order:
`docs/ai/inference-throughput-2026-12.md`. Nothing here is switched on in any config file.

- **`inference.route: length`** (absent / `worker` = off). Each self-play worker connects to every inference server and
  sends a request to the server of its length band (`src/ai/selfplay/client.ts` `LengthRouter`), so a server's batches
  hold observations of similar length. A batch is padded to its longest observation: a random batch of 116 archived
  positions is padded from 71.5 entity rows to 98.7 (38% more), four bands leave 79.0 (10%). The request bytes are the
  plain client's (tested), only which requests share a forward pass changes. Bands are parts of equal work (rows + 1
  per request), cut at the whole run's current mix of lengths: with the option on, each server keeps a decaying
  histogram of the lengths it sees in its stats file (`lenHist`, half-life 10 s) and each worker reads the servers'
  files every 5 s (`readServerLengths`). Fallbacks: `inference.routeBands` (fixed thresholds), else the worker's own
  recent counts. A routed worker keeps to its own server for its first 10 minutes (`inference.routeHoldSec`, default
  600): after a restart every game starts at once, the lengths move together, and bands cut then put most requests on
  one server (measured on CPU). Worker stats gain `routeSent`, `routeBands`, `routeShared`, `routeHolding` when routed.
- **`inference.lengthSplit: N`** (absent / 1 = off; `inference.lengthSplitMin`, default 24). The server sorts each
  slot's requests of a batch by length and runs them as up to N forward passes (`infer_server.py` `length_groups`).
  The server-side form of the same idea, for a run with fewer servers than bands wanted.
- **`eval.servers: N`** (absent = every server). A sharded eval's processes use only the first N servers
  (`tools/train-eval.ts` `evalPorts`). An eval's requests name other model slots and a server runs one forward pass per
  slot of a batch; on one server they share fewer, fuller passes and the other servers' batches stay whole.
- **`inference.cpuAutocast: true`** (absent = fp32 on CPU, as before). A CPU server computes under bf16 autocast, as
  the GPU servers do. Measured on one thread of the EPYC 9754 (AVX512-BF16), step 282,000: 13.0 ms a position against
  20.0 at batch 14 (1.54x); values move by bf16's rounding (mean 0.006, largest 0.13 on 10,000 positions).
- **`inference.dtype: fp16w`** (2026-12-24). Each slot's model carries a copy in fp16 and the forward pass runs on
  the copy without autocast, which keeps torch's fused encoder path (measured on the 3060 Ti: 1.24 times the
  evaluations a second of bf16 autocast, and nearer to fp32: mean value difference 8.1e-4 against 4.8e-3). An answer
  that is not finite sends the batch to the fp32 model the old way (`fp16Fallbacks`); one batch in
  `inference.fp16CheckEvery` (default 1000) is also run in plain fp32 and the difference kept (`fp16Check`).
- **`inference.compile: true`** (2026-12-24). The forward pass runs through `torch.compile(model, dynamic=True)`
  (measured: 1.185 times). The twelve graphs a server needs are compiled at start-up on made-up requests; a
  reloaded checkpoint is a new module that uses the compiled code already there (`compiles` in the stats file must
  not move after start-up). `inference.dtype` is now checked (bf16, fp16, fp32, fp16w).
- **Always on, reading only:** the server's stats file gains `forwards`, `rows` and `paddedRows` (entity rows asked
  for, and rows after padding), so the live padding can be read before and after a change.
- **Tools:** `tools/gpu-infer-bench.py` (the GPU benchmark for a restart window: refuses to start while anything holds
  the GPU or the run is running), `tools/infer-cpu-study.py` (padding table, CPU timing, answer noise),
  `tools/infer-loadtest.py` (how many requests a second one server process can carry), `tools/infer-route-e2e.sh`
  (workers and CPU servers, routed against not).
- **Off is off:** golden records written on main (93b44c8) before the change: the server's batching and the bytes it
  writes for 300 requests on three slots, `resolved.json` of the four configs, and the bytes a client sends
  (`python/tests/test_infer_golden.py`, `tests/ai/selfplay/client-golden.test.ts`).
- **Benchmark:** `tools/gpu-infer-bench.py` ran on the GPU on 2026-12-24 (results and reading in the write-up's
  section 10). Its "peak reserved" column was wrong in that run (it carried the cache over between arms) and is
  fixed. New section `backend`: the server's own backend with today's settings, fp16w, compile and both.
- **Not verified:** fp16w and compile through the server's code on the GPU (`--only backend`, about 5 minutes).

## 2026-12-23: the value: S8 arms run offline, with three probes (job J3; branch `j3/value-s8`, not merged, nothing restarted)

The S8 test of the 2026-12-21 review, on frozen game files, CPU only. Protocol and predictions, written before any
counted number: `docs/ai/value-s8-protocol.md`. Results: see the end of this entry (added when the runs finish).
Nothing here changes a move, a filter, a reward, the encoder or the live trainer's code path (`dataset.py` and
`train.py` are untouched).

- **`python/riftzero/abtrain.py`: two readings that do not change an arm's training.** `--snap-files N` saves the
  published weights after every N training files (`ab/ckpt/<arm>@f<files>.pt`); `--dose-log` counts how often each
  game's positions were drawn (`ab/dose/<arm>.npz`), through `DoseWindow`, a `ReplayWindow` that makes the same
  generator calls in the same order. Checked: the trained weights of baseline, A1, B1 and B2 on the tests' bundle are
  the same on `main`, on this branch with the options off and with them on (sha256 of the weights), also on the capped
  cold-start path of the window (`python/tests/test_ab_j3.py`).
- **`tools/make-ab-bundle.sh --link --frozen-apart`.** `--link` hard-links the shard files (a shard is never rewritten,
  so a 200 GB bundle costs no copy). `--frozen-apart` keeps the frozen held-out set (four-deck games of 2 December) out
  of the test set, in `shards/frozen`. The manifest records each file's arrival time. Both off: as before.
- **`python/riftzero/probe.py`, `probe_read.py` (new).** The probe scorer: fixed sets of files per bundle (`test`,
  `late`, `frozen`, a training-file sample `tw` / `twS`, a pre-window sample `pw`), any checkpoint scored on them with one
  input group blanked at a time (seen-card memory, identity embedding, battlefields, hand, decklist remainder, legends,
  trash, board, every card), per-position output and per-game CSVs. A game is keyed by file and game id.
  `probe_read` prints the tables (no verdicts): T0 the baseline's snapshots against the live run's checkpoints, T1 the
  arms on unseen games, F what the game files already say, P1 inputs, P2 dose, P3 harm; the early validity check; the
  stage-2 trim.
- **`scripts/j3/`.** `cut-bundle.sh` (the bundle plus hard links to the live checkpoints between init and live);
  `run-s8.sh` (the whole run unattended: reference, stage 1 with the early check and the validity stop, probes, stage 2
  trimmed by rule, probes and the `late` set); `lib.sh` (CPU only, idle priority, the heavy slot, the memory-temperature
  pause, and a hand-over of the slot to any job that waits for it while the arms sleep).
- **Simulated blitz arms (asked by the coordinator; idea N1 of `reports/Ideas beyond the plan 2026-12-23.md`).** New arm
  key `valueOnlyRows: k` in `abtrain.py` (with `keepGames < 1` and `train.policyLossValidRows: true`): a game that
  `keepGames` drops still gives k of its positions as value-only rows (all-zero policy target, policy flag cleared);
  the kept games are the same games as without the key. `config/ab-arms-s8-blitz.yaml`: four arms on the S8 bundle
  that ask whether 2 or 4 times as many independent results, given as 4 value-only rows a game, lower the unseen value
  error (protocol section 10). The bundle's own search-played games stand in for blitz games: the harness cannot test
  no-search games, which do not exist yet.
- **The GPU window (2026-12-24, the live run paused; protocol section 11).** `scripts/j3/gpu-window.sh`: waits for a
  `GO` file and for every other process to let go of the GPU, smokes the CUDA path, then trains the S8 and blitz arms
  on the GPU from one queue (two at a time if the card's memory allows) into `<bundle>/ab-gpu`, with the same early
  check and validity stop as the CPU run, a hard stop at the window's hours and a `DONE` file once no process of the
  job has the GPU open. The probe scoring runs on the idle CPU cores meanwhile. `abtrain.py` and the arms files are
  unchanged since 457d6f0 (on a GPU the harness uses bf16 and TF32, as the live trainer does). `probe_read` gains
  `--ab` / `--probe` (a second set of arms in one bundle) and table R (the same arm trained on the CPU and on the
  GPU). Tested end to end in a CPU stand-in mode (`J3_FAKE_GPU=1`) on the tests' bundle; the CUDA path itself can only
  be run inside the window.
- **2026-12-24, inside the window.** The CPU run stopped itself at its validity rule (CPU baseline 0.6061 against
  `live.pt` 0.6113 on the 2,000 unseen test games: 0.0051 apart, bar 0.005; the by-game interval of that difference
  includes zero). The GPU baseline passed (0.6139). Measured on the card: 8.1 to 8.4 training steps a second for one
  arm (a full arm in 36 minutes), 5.25 GiB of the card's 7.66 in use by one arm, peak 2.27 GiB allocated / 3.71
  reserved over 43 steps of a second process alone, and a second process capped at 2.3 GiB failed: one GPU line.
  `gpu-window.sh` read torch's NVML warning as the memory numbers (fixed: stdout only, last numeric line; the decision
  was the same). Three instrument arms added to `config/ab-arms-s8-blitz.yaml` (`Nrep_baseline`, `Nrep_A1`,
  `Nfp32_baseline`; protocol section 12).
- **Checked while building:** `riftzero.score` keys a game by its game id alone, which would merge two games in the
  by-game bootstrap if an id repeated across files. In this bundle's test set none does (0 of 2,000 ids), so the tool
  is left as it is; the probe keys a game by file and id.
- **Bundle:** `~/ab-bundles/s8-282000/ab-epyc-3-282000`, cut 2026-12-23 10:11 UTC: init step 266,000, live step 282,000,
  10,573 training files (about 2.75M positions), 8,171 pre-window files, 2,000 unseen test games (64,677 positions).
- **Pre-existing on `main` 0b1e972, not from this branch:** `python/tests/test_epyc3_launch.py::test_epyc3_configs` fails
  (`workers.concurrentGames` 6 in epyc-3 against 4 in epyc-2 since restart 1's config change; the test asks for equal).
- **Speed (measured, 12 threads at nice 19 beside the live run):** 0.36 training steps a second, the same per thread at
  6, 8 and 12 threads. A full arm (about 16,000 steps) takes about 12 hours; the ten arms about 60 hours on 24 threads.

### Results (2026-12-24; the read is `docs/ai/value-s8-read.md`, the tables `docs/ai/value-s8-read-tables.md`)

All on unseen games of one bundle (init step 266,000, live step 282,000): `test` = 2,000 games written during the
bundle's hours, `late` = 2,680 games written in the 24 hours after it, pooled = both. Value error = mean of
(value - result)^2. Arms trained on the GPU on 24 December while the live run was paused (17 arms, 8.1 to 9.4 steps a
second, a full arm in about 33 minutes); differences are arm minus the GPU baseline with by-game 95% intervals.

- **`train.valueSampleFrac: 0.25` (A1) lowers the unseen value error by 0.0466 on test (-0.0551 to -0.0381), 0.0301
  on late and 0.0372 pooled, policy loss -0.0007 pooled.** Run a second time (`Nrep_A1`): the same to four decimals.
  In the CPU run that stopped early, at 15/16 of the day: -0.0373 on test, -0.0327 pooled. Rule S met.
- `valueTargetQ: 0.5` (A2): -0.0324 test, -0.0279 pooled. Both together (A3): -0.0554 test, -0.0444 pooled.
- Constant rate 3e-5 (C1): value -0.0281 pooled, policy -0.0030 on test and +0.0011 on late. 2e-4 (C2): worse on both
  (value +0.0140 pooled, policy +0.0039).
- `hidWeight: 0` (E1): -0.0015 pooled, inside the run-to-run spread. Reuse 3 with `valueSampleFrac` 0.125 (D1): no
  policy gain over A1 (+0.0001 on test); rule T not met.
- Half the games (B2) against half the positions of every game (B1): +0.0205 on test, +0.0250 pooled.
- Simulated blitz rows (4 value-only rows from each game that was otherwise dropped): -0.0183 pooled against a quarter
  of the games alone, -0.0096 pooled against half the games alone (not met on the test set alone: -0.0034).
- Run-to-run spread: 0.0008 pooled between an arm and its near-copy replicate; 0.0036 pooled (0.0080 on test) between
  the CPU and the GPU baseline. The baseline in 32-bit floats on the GPU: +0.0008 pooled (precision is not the cause).
- Probes: memorising harms (across nine arms the gap between trained and unseen games and the unseen error correlate
  at -0.98; the baseline's value is over-confident on new games, slope 0.877); the battlefield cards are the main key
  the value recognises a game by (blanking them closes 63% of the gap on `live.pt` and leaves unseen error unchanged);
  within a shard file a game drawn more often is predicted better (-0.085 per draw per position).
- **The CPU run stopped itself at its validity rule** (its baseline 0.0051 from `live.pt` on the test set; bar 0.005;
  the interval of that difference includes zero) and killed A1 at step 15,750 of about 16,100. The bar is smaller than
  what 2,000 test games resolve between two separately trained nets.
- **Recommended, one change:** `train.valueSampleFrac: 0.25` at the next trainer restart, gated on the live run's own
  `fresh_v_mse` (the read gives the gate). Not deployed by this branch.

## 2026-12-23: the process kit's scripts (job J6b; branch `feat/process-kit-scripts`; nothing installed, the run untouched)

Seven tools around the run; how to use each is in `docs/process-kit.md`. No engine, encoder, training or dashboard
file changes. The cron lines are written to `scripts/cron/riftforge.cron` for Jonathon to install; no script
installs them.

- **`tools/digest.py`** writes a markdown page and a JSON file about a run, with an `alarms` list. Alarm codes:
  `drift`, `engine_error`, `rate_low`, `status_stale`, `not_running`, `workers_down`, `ckpt_stale`, `guard_missing`,
  `thermal`, `eval_code`, `disk_low`, `side_job`, `nightly`, `nightly_missing`, `transcripts`, `digest`. It reads
  only; on epyc-3 it takes 1.7 s (1.0 s of it a pause between two readings of `/proc`), 0.75 CPU-seconds and 55 MB
  (one run, 2026-12-23 00:43 UTC, 369 eval files). The eval readings and the drift alarm are
  `python/riftzero/dashboard.py`'s own functions (`read_evals`, `read_events`, `read_starts`, `read_eval_files`,
  `panel_summary`, `drift_summary`); a test pins that those names exist.
  - The rate alarm is on positions written per hour (`positions_seen` in `metrics.jsonl`), not games per hour: the
    run has no cheap per-game time series. Positions per game depend on the opponent mix.
  - An eval that ran another commit than the start line is an alarm only if a file outside `docs/`, `reports/`,
    `research_notes/` and `*.md` differs. Today: start line 2963a4f, evals from step 270,750 ran d074c95, the
    difference is `CLAUDE.md`; it is a line under "What changed".
  - Side jobs are grouped by the worktree their processes run in; caps come from
    `~/riftforge-evidence/side-jobs/caps.json` (default 6). That file does not exist yet, so today's digest alarms on
    every job over 6 busy processes or 7 cores.
- **`scripts/premerge.sh <branch>`**: merge check, `tsc`, the suite in four parts, pytest, 900 fuzz games,
  `perf-golden` against the merge base, the identity goldens, the leak test, the schema hashes; one table; logs in
  `~/riftforge-evidence/<date>/premerge-<branch>/`. It works in its own temporary worktrees, at nice 19, with the
  GPU hidden from every check. Exit code 0 only if every check passed; 1 for a failure of the branch's; 2 when the
  only failures are also at the merge base (`FAIL(base)`: the same `tsc` errors, the same failing test files, or a
  fuzz signature that the same seed shows there); 3 when a check was left out or could not run. `perf-golden` and
  the schema regeneration are answered "same inputs" when the branch changes none of the files they read.
- **`scripts/keep-evidence.sh <job> <paths>`** copies to `~/riftforge-evidence/<UTC date>/<job>/`, writes
  `SHA256SUMS` and a `MANIFEST.txt` line, and refuses to overwrite a kept file with other content.
- **`scripts/shard-archive.sh`**: one pass of `~/shard-archive/loop.sh`'s rules (hard links, 7 days, nothing linked
  under 300 GB free), without the loop's 8-day end.
- **`scripts/start-pinned.sh --commit <c> -- <start.sh options>`** puts a worktree (`~/riftforge-run`) on a named
  commit, links `.venv`, `node_modules` and `runs` from the main checkout into it and starts the run from there. The
  run directory does not move. `.gitignore`: `/runs/` and `.venv/` became `/runs` and `.venv`, so those links are
  ignored too.
- **`scripts/nightly-hunt.sh`** and **`tools/nightly-signatures.py`**: 1,000 fuzz games and 1,000 games of
  `tools/audit-rollbacks.ts` on that night's seeds, six at a time at nice 19, results under
  `~/riftforge-evidence/nightly/`, a ledger of signatures seen. A signature not in the ledger (or, for the fuzzer, in
  the repository's repro files and run records) reaches the digest as an alarm with its repro seed. The hunt's first
  night is a baseline and reports nothing as new. Without `tools/audit-rollbacks.ts` (it is on
  `audit/engine-cards-2026-12`) the hunt is reported as skipped and the fuzz still runs.
- **`tools/changelog.py`** and **`docs/changes/`**: a branch adds `docs/changes/<date>-<name>.md`; `assemble` rewrites
  the block between two marker lines at the end of this file. Everything above the first marker is left byte for
  byte. This section is the first fragment.

**Tests.** `python/tests/test_digest.py` (21 tests: a run directory built to trip each alarm, and a healthy one),
`test_nightly_signatures.py` (3), `test_changelog.py` (8, one of which merges two branches that each add a fragment
in a scratch repository: no conflict).

**Run by hand, 2026-12-23** (what each printed is in the job's report):
- The digest on epyc-3, read-only.
- `keep-evidence.sh` on scratch files: first copy, a repeat, a changed source (refused, exit 2), a missing path.
- `shard-archive.sh` on scratch folders (link, prune, the free-space floor, the lock), then one pass over the live
  run's 8,148 shards into a scratch archive on the same disk: 0.35 s; the scratch archive was removed.
- `start-pinned.sh` with the mock backend in a scratch runs directory on port 48190: 4 games; the start line and an
  in-process eval carry the pinned commit; a second start, an edited worktree and a missing commit are refused.
- `nightly-hunt.sh` at full size from a scratch checkout of `audit/engine-cards-2026-12` (ce2bbfa), 6 processes:
  8 min 55 s; 1,000 fuzz games in 339 s with one known soft signature (`long-game`, 14 games), 1,000 hunt games in
  18.8 process-minutes with no signature. Also the skip paths: no hunt tool, and a stale thermal guard.
- `premerge.sh` on a scratch branch built to fail, and on this branch (table in the job's report).

**Not verified.**
- No cron line has run from cron.
- The pinned start with the torch backend, on a real restart, and the thermal guard stopping a pinned run.
- A new hunt signature from a live night: the hunt found none in 1,000 games. The parser was run on an earlier real
  report of 6,000 games (20 signatures; the 12 with a dumped state got their seed) and on synthetic reports.
- `premerge.sh`'s `tools/perf-identity.sh` step: that tool is not on `main` yet, so only the "not present" path ran.
- The digest's `rate_low`, `engine_error`, `drift`, `thermal`, `disk_low` and `nightly` alarms on the live run: none
  of those conditions holds today, so they are tested on built run directories only.

**Found on the way** (neither is this branch's; both are for whoever owns the area):
- `npx tsc -p .` is not clean on `main` as checked out on the EPYC: three files import `sharp`
  (`tests/ui/art.test.ts`, `tools/bundle.ts`, `tools/fake-images.ts`) and it is not in `node_modules` or
  `package.json`. `tests/ui/art.test.ts` fails for the same reason. So the gate's best result today is exit code 2.
- The gate's fuzz, seed 362263 (`node --import tsx tools/fuzz.ts --games 1 --seed 362263`): a soft signature with no
  record in `tests/fuzz-repros`, `legal-rollback: listed activate rolled back: cannot pay A`, card Orb of Regret.
  The repro (132 actions) is in `~/riftforge-evidence/2026-12-23/j6b-gate-first-run/`.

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

## 2026-12-24: the net as the coach's evaluator on a branch from `main` (`feat/coach-net`; CLAUDE.md step 3)

- **What the branch is.** `main` (93b44c8) with `feat/review-last` (f74654f) merged in, plus the items below. Step 3
  had been built on `feat/review-last` (`analyseNet`, `tools/review.ts --net`, `tools/review-last.ts`, the calibration;
  `docs/open-findings.md` F-010) and was 30 commits from `main`. The merge had one conflict, the changelog; that
  branch's last section is now `docs/changes/2026-12-21-net-coach-review-last.md`. Not merged into `main`.
- **`tools/review.ts --evaluator net --run <dir> --which step_N`** (`evaluatorChoice`). `--evaluator heuristic|net`;
  the hand-tuned evaluation stays the default when nothing names a net, and `--net` / `--server` alone still mean the
  net. `--run` with `--which step_N|latest|best|eval` serves `<dir>/ckpt/<which>.pt` through the CPU or GPU server
  `--net` already started (`tools/coach-server.ts`: its own temporary directory, a free port, stopped by PID; nothing
  is written into the run). A run whose `config.json` names another encoder schema than the process has is served by
  starting the tool again with `RIFTFORGE_SCHEMA` set to the run's. Run for real on the EPYC's CPU with epyc-3 step
  307,161: a 205-action game, 61 decisions at 96 simulations, 61 s (`docs/agents/coach-sample-net-2026-12-24.md`).
- **The policy before search.** Each net-reviewed decision carries the policy head's weight on the move played, on
  the net's move and on its highest-rated option (`ReviewedDecision.policy`, `policyOf`); each listed mistake prints
  it on a new line after "Net preferred", under the two searched win chances that were already there. `review-last`
  prints the same line under each listed difference, in percent mode only. No section or line of either review was
  removed or reordered.
- **The seen-card memory, checked against self-play itself.** `tests/ai/coach/coach-net-known.test.ts` plays games
  with `playTrainingGame` (a worker's own call, the training env and filters), takes the observation stored in each
  training row, replays the game from its record the way the review does, and encodes the same decision through
  `publicState`: equal array for array at every recorded decision of both seats, with a seen-card input set in more
  than a third of the rows. The coach's search uses the run's switches (`knownCards`, Gumbel, 16 considered).
- **Evidence: the net's win chance against the heuristic's on 240 new games** (`tools/coach-heldout.ts`,
  `docs/ai/coach-net-heldout.md`; the prediction is in that file, committed before the first row). Seeds 9,100,000 to
  9,100,239, epyc-3 step 307,161, 96 simulations, played 2026-12-24 17:23 to 18:25 UTC on the CPU with the run paused;
  the games are new and outside the run, so no checkpoint has trained on them. On the 18,692 rows a review would
  analyse (240 games): Brier 0.114 for the net against 0.180 for the heuristic (difference -0.066, 95% interval -0.080
  to -0.051 from resampling whole games), AUC 0.921 against 0.816, mean reliability gap 2.0 points against 6.9. By
  turn: 0.244 against 0.260 on turns 0-3 (inside the interval), 0.154 against 0.251 on turns 4-7, 0.096 against 0.152
  on turns 8-11, 0.068 against 0.129 from turn 12. SearchAI against SearchAI is a tie (0.172 against 0.169, 40 games);
  the heuristic is clearly ahead nowhere. Lost positions on those rows: where the heuristic said 20% or less the
  player won 17.4% against 11.6% said (too sure of the loss by 5.9 points, most of it on turns 4-7); where the net
  said 20% or less, 5.1% against 6.4%. The default evaluator is not changed (the heuristic needs no checkpoint);
  whether to change it is left to the coordinator and Jonathon.
- **What the evidence does not cover**: whether the net's cost of a move predicts what is lost (J8, F-057); 800 or 64
  simulations; games with a person in a seat; a calibration fitted on this checkpoint (the file is step 258,000's).
  A win chance assumes both seats play on as the net does: where SearchAI stood at 80% or more by the net's count it
  won 27% of the time (216 rows in 16 games) against an opponent that beat it 78 times in 80.
- **Fixes found on the way.**
  - `tools/net-game.ts`: `RecordingEnv` kept the actions of a play `playGame` had backed out of, so such a game's
    record did not replay (and `playNetGame` threw the game away). It now keeps the path to the current state. The
    record also keeps `manualPay` when `playGame` gave a seat the payment step.
  - `tools/engine-root-hooks.mjs`: after the merge with `main`, every `review-last` on the website's engine
    (`~/riftforge-site`) failed at load: `main`'s AI layer imports `objectIds` / `objectList` from `src/engine/state.ts`
    (the object-list change of 2026-12-23) and the website's engine has neither. The hook now gives the AI layer a
    stand-in for a helper the other engine does not export (a table of two entries). With it the website game of
    2026-12-18 was reviewed again on the website's engine with step 307,161: 67 decisions in 43 s on the CPU.
- **Tests.** `coach-net.test.ts` (8), `coach-net-known.test.ts` (2, schema 2), one more each in `net-game.test.ts` and
  `review-last-cli.test.ts`, three more assertions in `review-last.test.ts`. Pre-merge gate: see the table reported
  with the branch (`~/riftforge-evidence/2026-12-24/premerge-feat-coach-net/summary.md`).
- **Not done.** No GPU run (instruction). `CLAUDE.md` not edited (step 3, the coach's "known limitation" and the
  battlefield-pick note are now out of date on this branch). `data/coach-net-noise.json` not re-measured on epyc-3 at
  96 simulations. The runs directory was read for one checkpoint only, so `review-last`'s trust line was not
  exercised on real telemetry here.

## 2026-12-24: E1 — the Bounty Hunter rollback is the audit's fix (pinned for the whole pool); shard files load in a total order

Two findings of the pre-merge gate of `feat/inference-throughput` (2026-12-24 13:40 UTC), and one of the
`~/riftforge-obs` worktree. No engine file changed.

### 1. Fuzz seed 790212: Bounty Hunter, "listed activate rolled back: cannot pay A"

- **It was a bug on `main` (93b44c8) and the engine audit already fixes its cause** (879c172, in `feat/obs-keys`
  7fd5dd7). The state, 155 actions in: player 1's legend Bounty Hunter ("[T]: Give a unit [Ganking] this turn.") is
  ready, the only unit on the board is the opponent's Pouty Poro (Deflect), player 1 has no rune in play and an empty
  pool. Choosing the Poro costs [A] more and nothing can pay it. On `main` `getLegalActions` lists the activation and
  `applyAction` undoes it; on 7fd5dd7 the same state (same hash of the state's JSON on both trees) lists only
  `endTurn`, and `validateAction` refuses the activation.
- Cause, as in `docs/reviews/engine-audit-deploy.md` section 3 (Orb of Regret, seed 362263, the same signature
  `56c3b75161`): `canActivate` (`src/engine/play.ts`) checked that a target exists and that the ability's own cost can
  be paid, not that some mandatory target can be paid for; and the target choice of an activation ignored Deflect.
  The audit made both ask `payableChoices` (CR 355.16, 809). No ruling is touched and no card has a rule of its own.
- **Other cards of the same shape.** With the audit's two changes to activations taken out, a sweep of every card
  with an activated ability that takes a target fails for 17 cards: Iridescent Avian, Pitiless Stalker, Riven, Tools
  of Empire, Soul's Reflection, Matriarch of War, Heart of the Tempest, Arena Kingpin, Xerath, Blood Rose, Divining
  Shells, Voidreaver, Heart of Dark Ice, Iron Ballista, Caitlyn, Orb of Regret, Bounty Hunter. With them in, none.
- Tests (new):
  - `tests/cards/audit/listed-activations-payable.test.ts`: that sweep, kept as a test. 42 cards, each where its
    ability can be used, on four boards where the enemy units have Deflect (one of them Deflect 2), with five amounts
    to pay with: 1,360 states, 563 listed activations, each walked through every choice it offers; none may roll back,
    at once or behind a choice. And the state of seed 790212 built directly: not listed with nothing to pay; with a
    friendly unit that one is chosen without a prompt; with one rune the activation is listed, the rune is recycled for
    the [A], and the Poro has Ganking after the chain.
  - `tests/fuzz-repros/56c3b75161-bounty-hunter.json`: the fuzzer's own record of seed 790212, filed as fixed, so
    `tests/fuzz/regressions.test.ts` replays it (it fails on `main`). The file has its own name because the signature,
    and so the hash, is the one of the Orb of Regret record.
- Note for the gate: a signature with a record in `tests/fuzz-repros` counts as "seen before" whatever the record's
  status, so a signature filed as fixed that comes back (this one, on any card) would pass the fuzz check as long as
  it is soft. Not changed here.

### 2. Five trainer tests that failed under load: the order the replay window loads shard files in

- **Cause: the trainer, not the tests' arithmetic.** `ReplayWindow.refresh()` (`python/riftzero/dataset.py`) sorted the
  new shard files by mtime and nothing else. A file's mtime is the kernel's tick clock (1 ms on the EPYC,
  `CONFIG_HZ=1000`), so files written close together can share one, and Python's sort then leaves them in the order
  the directory lists them: on ext4 an order by a hash of the names, not the order written. The window is a list in
  load order and a batch is drawn by index, so two runs on byte-identical shard files trained on different batches from
  step 1 whenever two files had shared a tick in one of them.
- **Proof that this is what the gate saw:** the step-1 numbers in the gate's log are reproduced to the last digit by
  swapping two neighbouring files in the load order of the tests' own run: files 2 and 3 for
  `test_trainer_off_is_identical_and_on_trains` (loss_value 0.9656676650047302, grad_norm 1.6584666967391968), files
  23 and 24 for `test_trainer_logs_fresh_bias_only_when_asked` (loss_value 0.9577893018722534, grad_norm
  1.7398055791854858). The differences were never rounding: they were one or two different rows in a batch of 32.
- **Why load:** the tests write a shard every 1.23 ms or more (measured at 3.1 GHz), longer than a tick, so normally no
  two share an mtime (0 of 12,000 files on a quiet box, and none with 24 busy loops pinned to the test's own 4 CPUs).
  What does it is the tick clock itself standing still, and that came in bursts while other heavy jobs were starting
  on the box, not with the load average as such:
  - 17:30-17:38 UTC, load average rising from 50 to 210: file stamps up to 6.5 ms stale (1.9 ms is the most a working
    tick allows), and 10 of 4,800 freshly written test shards shared an mtime; 3 of those 80 directories would have
    loaded out of written order.
  - 17:38-17:50, load average 210 falling to 155: the unfixed tests passed 30 runs of 30; from 17:44, 0 of 21,600
    files tied and no stall in 200 s.
  So the tests pass when rerun, alone or not, unless a burst falls on the 75 ms in which a test writes its shards. What
  the kernel was doing in the bursts was not identified (not the once-a-minute `ipmitool` cron job: three of those
  passed without a stall).
- **Fix:** the order is now total: mtime, then name (`_arrival` in `dataset.py`, used by `refresh()` and
  `prune_files()`). `tools/make-ab-bundle.sh` already listed a bundle's files in exactly that order. Where no two new
  files share an mtime nothing changes.
- **What it means for runs.** The trainer was nondeterministic in this one respect: the same shard files could load in
  a different order in another directory or on another filesystem. A live run is not affected in any way that matters
  (of the 8,213 shard files of epyc-3 on disk today none shares an mtime with another; and a live run's refresh times
  are not reproducible anyway). It does matter for anything that reruns a trainer on fixed files and compares: the
  tests, and an A/B bundle on another machine. The live trainer picks the change up at its next restart from a tree
  that has it; nothing needs doing.
- Tests (new): `test_riftzero.py::test_shard_files_with_the_same_mtime_load_in_name_order_whatever_the_directory_order`
  (window and pruning, with a directory that lists its files backwards) and
  `test_train_options.py::test_shards_written_in_one_tick_train_the_same` (the real trainer: every file in one tick,
  and eight files a tick, give the weights and metrics of the plain run). Both fail on the trainer of 7fd5dd7.
- Proof on the five tests: with shard mtimes rounded down to a 10 ms or 2 ms grid as they are written (what a kernel
  with a coarser tick does; a pytest plugin outside the tree, tests and trainer untouched) the trainer of 7fd5dd7 fails
  exactly these five, 4 runs of 4; the fixed one passes 4 of 4 without load and 3 of 3 under 24 busy loops pinned to 4
  CPUs at nice 19, and 2 of 2 under that load with the kernel's own stamps.

### 3. `test_holdout_ledger.py::test_bundle_trusts_the_ledger_and_only_a_valid_one` in a worktree without `.venv`

- Cause: `tools/make-ab-bundle.sh` runs `.venv/bin/python` of its own checkout and otherwise `python3`.
  `~/riftforge-obs` has no `.venv` link, the system `python3` has no torch, and without torch the script cannot read
  the hold-out ledger from the checkpoint: it says so on stderr and uses the time rule alone, so the three files the
  ledger vouches for were missing from the test set. Reproduced in a fresh worktree of 7fd5dd7 without the link.
- Fix: the script takes its interpreter from `RIFTFORGE_PYTHON` when set (else as before), and the test passes its own
  interpreter. The other scripts under `scripts/` choose the same way and will also use the system `python3` in that
  worktree: `ln -s ~/riftforge/.venv ~/riftforge-obs/.venv` is still the thing to do there.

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

## 2026-12-24: schema v3 pre-launch review (job R3; branches `review/schema-v3` and `review/schema-v3-on-restart2`; nothing deployed)

Independent review of `feat/schema-v3` (3a249b3) before it goes live. The write-up, with the runbook draft, is
`reports/Schema v3 pre-launch review 2026-12-24.md` (not in git); evidence in `~/riftforge-evidence/2026-12-24/r3/`.
CPU only; the live run was stopped and not touched.

- **Verdict:** go, once two things are settled. (1) v3 is a new run, not a restart of epyc-3 (a run keeps its schema;
  the trainer refuses the old `latest.pt`), and a copied config would warm the learning rate back up to 3.0e-4 from
  epyc-3's 6.45e-5 and put the turn cap back to 60. (2) `feat/schema-v3` does not merge cleanly onto the restart-2
  tree (7fd5dd7) and three of its test files fail there; `review/schema-v3-on-restart2` is the repaired merge.
- **No leak, no inexact surgery found.** New `tests/ai/encode/leak-v3-pool.test.ts`: on the golden's net-played games
  of all 20 decks the v3 frame does not change under two re-deals (98 of 105 v3 columns live in a checked frame), and
  every v3 column equals the value encoded from the player's `getView` state, except the five read from `g.ex.memo`
  (`turn:extra`, `cf:memo*`, `tag:hit*`), which the view strips and which rest on a declaration that the fact is public.
  The surgery of epyc-3's last checkpoint (step 307,161) is bit-identical on 5,000 positions of the shard archive.
- **`tools/schema-golden.ts --rerecord [--ref <commit>]`:** after an engine change, keep the golden's games, cut each
  at the first recorded action the engine refuses, play the cut games on with a seeded random policy, record the v2
  frames again. On `review/schema-v3-on-restart2` the fixture is re-recorded on src identical to 7fd5dd7 (13 of 45
  games cut, 3,870 positions). `--record` could not do it: it replays the same position-suite games.
- **Trainer fix (`python/riftzero/train.py`):** with `emaDecay > 0` and `hidWeight > 0`, a checkpoint that found 100
  to 511 held-out positions raised `KeyError: 'held_n'` and ended the trainer (the launcher then aborts the run). No
  run had started from step 0 with both on. Found by a CPU dry run of a schema-v3 run. Test:
  `test_hidden_head.py::test_a_young_held_out_set_does_not_end_the_trainer`.
- **`tests/ai/encode/declared-facts.test.ts`:** pins the declared-facts registry. The schema hash covers column names
  only, so a changed declaration changes what `cf:*` means with the hash unchanged.
- **On the restart-2 merge only:** `rad-070-167` declares `playedToBf:{controller}`, the engine's count its discount
  reads since the engine audit (the branch declared the script's tracker key, which is now only one of three ways the
  discount comes on). No schema or hash change.
- **`tools/surgery-device-check.py`:** the surgery's exactness check on a chosen device and autocast type (the GPU
  bf16 level the prototype could not run). Tested on CPU, fp32 and bf16: bit-identical on 512 archive positions.
- **Found, not fixed, not v3:** `determinize()` re-deals an opponent's facedown card the player may look at this turn
  (`src/ai/determinize.ts` `shownTo()` does not ask the `seeFacedown` rule): 9 of 4,504 observations of the golden
  games. `python/tests/test_holdout_ledger.py::test_bundle_trusts_the_ledger_and_only_a_valid_one` fails on untouched
  7fd5dd7 as well.
- **Gates on `review/schema-v3-on-restart2`:** tsc (the 3 known `sharp` errors); full suite 9,699 tests, 9,696 pass,
  1 fail (`tests/ui/art.test.ts`), 1 todo, 1 skipped; pytest 332 passed, 3 skipped, 1 failed (the ledger test above);
  fuzz 200 games seed 1 under `RIFTFORGE_SCHEMA=3`: 0 new repros; `perf-golden.sh check` against the audit's baseline:
  664 of 664; `perf-identity.sh` under schema 2 against untouched 7fd5dd7: 40 of 40 games identical.

## 2026-12-25: epyc-3 restart 2b, inference routing on (config only)

`config/train-epyc-3.yaml`: `inference.route: length`, `eval.servers: 1`, `inference.maxBatch` 512 → 256. Read from
N5's GPU benchmark of 2026-12-24 (rules R1, R2, R7 in `docs/ai/inference-throughput-2026-12.md`): length bands ×1.18
on the card with answers unchanged within noise; an eval on one server leaves self-play 0.95 of its rate (0.81 when
it is on all four); a batch of 464 does not fit `memoryFraction` 0.15. `inference.dtype: fp16w` (×1.078 in the
server, under R9's 1.15) and `inference.compile` (4 graphs compiled while serving, R10 needs 0) stay off. Also in this
restart: `feat/coach-net` (the coach's net evaluator; self-play identical by perf-identity). Rollback: remove the
three keys (maxBatch back to 512) and restart.

## 2026-12-26: Restart 2c, the value output trains on a quarter of each batch (`train.valueSampleFrac: 0.25`)

One change: `train.valueSampleFrac` 1.0 → 0.25 in `config/train-epyc-3.yaml`. J3 (docs/ai/value-s8-read.md) found the value
memorises games (keyed by the two battlefield cards, which stay the same for a game); showing each result a quarter as often
cut unseen-game value error by 0.047 on its test set and 0.030 on the next day's games, with policy loss unchanged, in two
GPU runs and one CPU run. Not measured: more than one day, other fractions, playing strength.

Gate: mean `fresh_v_mse` over the 24 h starting 24 h after the restart at most 0.5548 (the 24 h before it: 0.5698, 527
readings) and mean `fresh_pi_ce` at most 0.6467 (before: 0.6437). Otherwise set it back to 1.0 and restart. The training
value loss (`loss_value`) will rise; that is intended. Next, after the gate: `valueTargetQ: 0.5`.

## 2026-12-27: E2 — a play is listed, and its choices offered, only when its costs can be paid together (fuzz 844325e6af)

Branch `e2/keeper` (from `e2/robustness` cc6fcc7). Engine: `src/engine/payment.ts`, `play.ts`, `ask.ts`, `game.ts`. No card
has a rule of its own. No schema change; nothing restarted.

### The signature

Fuzz seed 302000, `legal-rollback`, "listed playCard rolled back: could not pay Exhaust me and three friendly units"
[Keeper of Masks, Sacrifice], on `main` e4766aa too (pre-merge gate of `feat/obs-keys`). Keeper of Masks only has its
trigger on the chain; the play is Sacrifice ([1], "as an additional cost, kill a friendly Mighty unit") with no energy
and Starry-Eyed Songstress as the legend ("as an additional cost to play a spell, you may exhaust me and three
friendly units to reduce the cost of that spell by [2]"). Three ready units, one of them the only Mighty one.

### Why the listing let it through

- The audit's `payableChoices` looks ahead over **targets** and the **Energy / Power** total. The non-resource costs
  (exhaust, kill, return …) went through `canPayNonResource`, which asked each one's `canPay` on its own, against the
  state as it is. Each could be paid: a Mighty unit to kill, three ready units to exhaust.
- The payment then paid them one after another **in the order they are listed** (the card's own cost before a play
  rule's). The kill took one of the three ready units, the exhaust had two, and the play was undone.
- **The play is legal.** CR 357: non-standard costs are paid in any order (exhaust the three, then kill the Mighty
  one). So the listing was right by luck and the payment was wrong; with other units the listing would be the one that
  is wrong (two costs that both need the only unit).

### Fix (the class: several non-resource costs in one payment)

- `payment.ts`: a set of two or more non-resource costs is **tried on a throwaway copy of the state**, every choice the
  costs ask answered in turn (bounded: 48 payments, 12 answers a choice, 24 orders; past the bound the answer is yes,
  as before). `canPayNonResource` says yes only if **some order** can be completed. `payExtras` (every payment loop:
  plays, activations, move costs, trigger costs) pays in the **listed order when that can be completed, otherwise in
  the first order that can**. One cost alone is checked and paid exactly as before, without a copy.
- `play.ts`: the listing (`canPlay`, `affordablePlay`) and the offers during a play (an optional additional cost, a
  play rule's cost, Repeat) ask about the costs **together with those already owed**, the card's own mandatory ones
  included.
- `ask.ts` / `game.ts`: while another cost is still owed, a choice asked carries the new `payableCost` check: the answer
  is tried on a copy of the play in progress and followed through the further choices of the payment; one from which
  the costs can no longer be paid is neither listed nor accepted (CR 357.3). A decision is never left without an
  answer: if none stands, all are accepted, as before.
- Recorded as `docs/rules-decisions.md` #82. **Open for Jonathon (a rules question, not decided here):** when several
  orders work, the engine keeps the listed one and does not ask. A player could want the other (exhaust the unit, then
  kill it, keeps a unit ready).

### Found by the targeted fuzz of this fix, same family, fixed here

A fuzz with the Songstress as both legends and decks full of spells with a non-resource additional cost (1,200 games,
seeds 100 to 1,299) left four games where **a target was offered that undid the play**, on the merge base as well:

- `chooseTargetsFor`, when the play can't be paid for before the targets, kept every target that did not raise the
  cost, "in case a later choice brings a discount" (an optional additional cost after the targets). The later discount
  need not be the one the play needs: Parallel Convergence ([2][M]) with no Mind rune is payable only by choosing
  Irelia, Graceful ("your spells that choose me cost [1] or [A] less") and taking "[A] less"; the Songstress's [2] less
  pays no Power. Every other unit was offered, and "[1] less" too.
- Fix: the target choice (last group of targets) and the "[1] or [A] less" choice now use **the listing's own test**
  (`payTerms`: payable with these choices at once, or with an optional discounted cost taken, each variant tried).
  Nothing changes when the play is payable before the targets, or when no choice would pass.

### Tests

- `tests/rules/joint-costs.test.ts` (6): the fuzz state built directly (listed and paid, exhaust first, state untouched
  by the trial); the listed order kept when it works; an answer that leaves the other cost unpayable is not legal;
  a pair no order can pay is not payable though each cost is; a replacement's choice while a cost is paid
  (Mordekaiser, Twice Slain) is followed through; every path of five set-ups ends without the play undone. 5 of 6 fail
  on the merge base.
- `tests/rules/later-discount-targets.test.ts` (3): Parallel Convergence / Irelia with and without the Songstress: no
  target and no reduction is offered that the play can't be paid for with, every path completes. 2 of 3 fail on the
  merge base.
- `tests/fuzz-repros/844325e6af.json`: the fuzzer's record of seed 302000, filed as fixed (fails on the merge base).

### Checks

- The targeted fuzz (above; all fuzz checks on, 1,200 games each): merge base 37 games with "bot re-picks a listed
  playCard that rolls back", 0 hard; this branch **0** of them, 0 hard (28 long games on both).
  One step of the way there is worth knowing: with the one-step `payable` check on cost choices the same fuzz had one
  hard failure (seed 466: a decision with no legal answer but cancel, the rules bot cancelling for ever); that is what
  the `payableCost` check and its "never without an answer" rule are for.
- Rules, audit, B5 and B8 card tests and the fuzz regressions: 697 pass.
- Rollback hunt on the 20-deck pool (`tools/audit-rollbacks.ts`, 6,000 games from seed 4,300,000): 924,287 listed
  plays walked, 0 undone at once, 0 impossible, 0 offered choices that undo the play, 0 undone picks.
- The gate at 8714d9e (`scripts/premerge.sh e2/keeper --engine-change`; this note was added after it): merge, suites 1
  to 3, pytest, fuzz (900 games, 0 hard, nothing new), leak, schema pass; tsc and suite-4 fail as on `main` (`sharp`,
  `tests/ui/art.test.ts`). perf-golden 10 of 664 and identity 4 of 40 changed as declared, and they are **exactly
  the games and hashes `e2/robustness` already changed** (its log-line and peek items): this fix changes none of the
  664 golden games and none of the 40 identity games. So no self-play game of those sets is affected; it acts only
  where a play has two non-resource costs or a target / reduction was offered that undid the play.
- Evidence: `~/riftforge-evidence/2026-12-27/e2/keeper/`.

## 2026-12-27: E2 — robustness: the allocator's NVML assert is retried, the old "all rolled back" errors are gone, the determiniser keeps a peeked facedown card, an auto-chosen hidden card is not named in the opponent's log

Branch `e2/robustness` (from `main` e4766aa). Items 1 to 3 change no engine file; item 4 changes the engine's log
(`src/engine/ask.ts`, `util.ts`, `game.ts`, `types.ts`). No schema change; nothing restarted.

### 1. Inference server: PyTorch's NVML assert inside the CUDA allocator is split and retried like an out-of-memory

- **What happened:** epyc-3, 2026-12-26 06:54 UTC, server 47000: one batch of 228 failed with
  `RuntimeError: NVML_SUCCESS == DriverAPI::get()->nvmlInit_v2_() INTERNAL ASSERT FAILED at
  "/pytorch/c10/cuda/CUDACachingAllocator.cpp":1124`, so 228 requests were answered with errors (the only failed batch
  in `logs/server-47000.log`; the only self-play errors since restart 2 on 2026-12-24 21:30 UTC are these 228).
- **Why:** the allocator starts NVML only after an allocation has failed, to name the other processes' memory use in
  the out-of-memory message. On this box NVML cannot start (kernel module 595.99.02, user libraries 595.112.07), so an
  out-of-memory arrives as this assert and never as `torch.cuda.OutOfMemoryError`. `is_oom` looks for "out of memory" /
  `STATUS_ALLOC_FAILED` / the exception's type and matched none of it, so the batch was not split.
- **Fix** (`python/riftzero/infer_server.py`): `is_nvml_alloc_assert(e)`: a `RuntimeError` whose text has all of
  `nvmlInit`, `CUDACachingAllocator` and `INTERNAL ASSERT FAILED`; `is_oom(e)` is now also true for it. `Server._infer`
  therefore treats it as it treats an out-of-memory: `backend.on_oom()` (empties the CUDA cache), then the two halves
  of the batch, down to single requests; a single request that still fails is answered with an error frame as before.
  Any other internal assert is still a failed batch.
- **The trainer had the same gap, with a worse end** (not asked for; its own commit, so it can be dropped alone):
  `train.py` asks the same `is_oom` in four places (the training step and three probes) to skip a batch on an
  out-of-memory "instead of ending the run" (epyc-1, 2026-11-28 03:33). On this box that out-of-memory would have been
  the assert, the trainer would have raised and exited, and the launcher ends the run when the trainer exits
  (`launch.py`: "trainer exited with code …"). Through `is_oom` the trainer now skips such a batch too. It has not
  happened: no trainer log of epyc-3 has the assert.
- **Counters** (`servers/s<port>.json`): `oomSplits` counts every split as before (so it now includes these);
  the new `nvmlSplits` counts the ones that were the assert.
- **Tests** (`python/tests/test_review_fixes.py`, CPU only, a fake backend that raises the logged text):
  `test_is_nvml_alloc_assert_is_narrow`, `test_server_splits_batch_on_the_allocators_nvml_assert` (13 requests, forwards
  of more than 3 raise: every answer is byte-identical to the run where nothing fails, in the same order; forwards
  13, 6, 3, 3, 7, 3, 4, 2, 2; 4 splits counted), `test_out_of_memory_split_does_not_count_as_nvml`,
  `test_nvml_assert_on_a_single_request_is_an_error_frame`, `test_another_internal_assert_is_not_retried`.
  `python/tests/test_train_options.py` (the real trainer on CPU, its first forward pass raising):
  `test_trainer_skips_a_batch_on_the_allocators_nvml_assert` (the batch is skipped, the run reaches its last step) and
  `test_trainer_still_stops_on_another_internal_assert`.
- **Live from** the next start of the inference servers and the trainer from a tree that has it. Not tested on the GPU (house rule:
  nothing of mine on the live card); the real error text is the one in the log.

### 2. The seven "no legal options … (all rolled back)" errors of 5 to 14 December do not reproduce on `main`: no fix

Nothing was built. What was checked, on e4766aa:

- **All seven are from before three fixes that are on `main`.** By time (UTC): 12-07 23:34 and 12-09 03:16 (Vex vs
  Rek'Sai, no saved state); 12-11 15:40, 17:46, 18:30 (Azir / Kha'Zix ×2, Viktor vs Vex); 12-13 20:02 (Kha'Zix vs Vex);
  12-14 00:59 (Rek'Sai vs Fiora). The fixes: 8595720 (a first target that makes the play unpayable is not offered) and
  7b81112 (self-play backs out of a dead end), live 12-12 12:48; 6ca7336 (backs out of a whole play in progress), live
  12-14 04:16; the engine audit (879c172, `payableChoices`), live 12-24 21:30 (restart 2).
- **The five saved states** (`runs/epyc-3/errors/w*-state-*.json`), each replayed from the state before the play
  (`ex.unit.base`) on this engine:

  | State | Play that got stuck | On `main` |
  |---|---|---|
  | w4 (Azir vs Kha'Zix, turn 11) | Star-Crossed, friendly unit away from Sandswept Tomb | listed; the unpayable friendly unit is no longer offered; both paths complete |
  | w77 (Kha'Zix vs Azir, turn 14) | Star-Crossed, same | listed; all 4 paths complete |
  | w96 (Viktor vs Vex, turn 10) | Bellows Breath, two Deflect units picked with one rune | listed; 57 target sets offered, all complete; the 4 sets that cannot be paid are refused ("the chosen targets cannot be paid for") and not offered |
  | w41 (Kha'Zix vs Vex, turn 4) | Void Assault, the only enemy unit has Deflect, 1 energy | **not listed** (`getLegalActions` leaves it out; `applyAction` refuses it) |
  | w83 (Rek'Sai vs Fiora, turn 8) | Falling Star, two Deflect units, Power for neither | **not listed**, likewise |

- **The two without a state** (Vex vs Rek'Sai, `chooseTargets`, turn 6): of the four cards above only Falling Star is in
  either list (Rek'Sai's), and Vex's list has the Deflect units (Vex, Irelia). That is the w83 class (the audit's B2).
  It cannot be confirmed: a net-played game cannot be replayed from its seed.
- **The class on today's engine**, three ways:
  - `tools/audit-rollbacks.ts` on the six decks of the seven games (Vex, Rek'Sai, Kha'Zix, Azir, Fiora, Viktor), 2,400
    games from seed 4,200,000: 354,065 listed plays / abilities walked through every choice: 0 undone at once, 0
    impossible to complete, 0 offered choices that undo the play, 0 undone picks by the policy. (The audit's own run on
    all 20 decks: 12,000 games, 0 everywhere; `docs/reviews/engine-audit-deploy.md` 6.3.)
  - `tools/perf-selfplay.ts --rollbacks` (the worker's own game path with epyc-3's filters and search, 20 decks, a
    pseudo-net): 360 games, 39,418 decisions, 1,559,936 simulations: no pick undone, no error.
  - The live run: since restart 2 (12-24 21:30 UTC, when the per-pick rollback log went in) no
    `workers/w*-rollbacks.jsonl` file exists, i.e. no pick has been undone at all; since restart 2c (12-26 20:20 UTC)
    103,473 games, 0 rollbacks, 0 errors. The last "all rolled back" error of the run is the one of 12-14 00:59.

### 3. `determinize()` keeps a facedown card the deciding player may look at this turn

- **The fault** (schema v3 review, 2026-12-24): `shownTo()` in `src/ai/determinize.ts` took as visible what is revealed
  and what the player's own decision offers, but did not ask the engine's `seeFacedown` rule, which `hiddenIdsFor`
  (getView), the seen-card memory and the encoder all honour. Today one card makes that rule: Scuttle Crab's
  Deathknell ("you can look at their facedown cards this turn"; in six pool decks: Akali, Irelia, Lillia, Master Yi,
  Nasus, Ornn). For the rest of that turn the search's worlds dealt the opponent's facedown card afresh although the
  player's observation shows it (9 of 4,504 observations of the review's golden games; `search.knownCards` did not
  cover it).
- **Fix:** `shownTo()` also holds every facedown card of another player for which `ruleApplies(s, 'seeFacedown', p,
  id)`. Such a card is then outside every deal path (plain, `known`, `hid`) and outside `resampledIds`. No rule of its
  own for the card: it is the engine's general rule. Nothing hidden comes in: it is exactly what getView already shows.
- **What changes in self-play:** only searches by the peeking player during a turn in which such a rule applies and the
  opponent has a facedown card. Everywhere else the deal is the same with the same rng draws (the golden
  determinisations of `tests/ai/selfplay/hid-deal.test.ts` are unchanged). Measured on the worker's own game path with
  a pseudo-net (`tools/perf-selfplay.ts --deep`, every step hashed), merge base against this fix:
  - the gate's 40 games on the 20-deck pool: 39 identical; 1 differs (Master Yi vs Nasus), from its first decision
    made while a peek was allowed (step 160 of 221; the 160 steps before it are identical);
  - 240 games on ten decks chosen so that it happens (the six with Scuttle Crab and Vex, Evelynn, Kennen, Azir, which
    hide the most): 13 games have such a decision (44 decisions of 51,980 steps). 233 games are identical; the 7 that
    differ all have one, and each is identical up to its first; 6 games with one did not change. No game without one
    changed.
  Cost: one rule lookup per facedown card of
  another player, about 4 to 6 µs per `determinize` averaged over random-play positions (about 200 µs each on the
  loaded box; 16 of 72 positions had a facedown card).
- **Tests** (`tests/ai/determinize-peek.test.ts`, a constructed state: P0's Scuttle Crab died this turn, both players
  have a facedown card and other Hidden-capable cards): the peeked card is kept in 40 worlds on each deal path and is
  not in `resampledIds`, while the opponent's hand is still dealt and their cards stay the same multiset; the peek is
  one way (the other player's worlds still deal the peeker's facedown card) and ends with the turn (dealt again next
  turn without the seen-card memory); every world encodes to the real state's observation. Two of the four fail
  without the fix. `tests/ai/encode/leak.test.ts` passes.
- **Not done here:** the website's engine has its own `determinize` (branch `site-next-1217`); and the schema v3
  branch's `leak-v3-pool.test.ts` "counts and skips" these observations: with this fix its skip count should be 0.

### 4. A card the engine chose by itself in a hidden zone is no longer named in the other players' log

- **The fault** (found by the pre-merge gate of `v3/launch`; fuzz seed 253569, signature 54531f2ebc `view-leak`; on
  `main` e4766aa too): when a decision has exactly one legal answer the engine answers it itself and writes
  "(auto) <prompt>: <label>" to the log; the label of a card is its name. The log is one list for all players, and
  getView only removed hidden object ids from it, not names. Altar of Memories ("draw 1, then put a card from your hand
  on the top or bottom of your Main Deck") with an empty hand: the card just drawn was the only choice, and its name
  appeared in the opponent's log. The net does not read the log; players do.
- **Fix, for every auto-answer, no card named:** `ask()` (`src/engine/ask.ts`, `logAuto`) writes the line for the players
  who can see the chosen card when it is in a hidden zone (hand, facedown, a deck, set aside; not when it is revealed):
  the entry carries `only` (those players) and `pub` ("(auto) <prompt>"). `getView` (`logSeenBy` in `util.ts`) gives
  every other player the public wording without the object reference (an object keeps its id when it becomes public
  later, so a reference would say afterwards which card it was), and strips both fields for everyone: a view's log
  entries are `{turn, player, text, ref?}` as before. An auto-answer about a card on the board writes exactly the
  entry it wrote before. Who sees a card is judged from its zone, owner, controller and `ex.revealed`, without asking
  the rules (ask.ts is below them): a facedown card that another player is allowed to look at this turn counts as
  hidden from them, which only shows less.
- **What changes:** the text of that one kind of log line in the other players' views, and two optional fields on such
  entries in the engine's own state (so a state hash that covers the log changes in games that have one; the gate
  counts them). No decision, action, event or observation changes; the search and the net never read the log.
- **Measured:** the gate's golden games: 10 of 600 engine fuzz games have such a line (their state hashes change;
  all 64 self-play hashes, which cover results and positions, are unchanged); of its 40 identity games 3 have one
  (Viktor vs Kennen, Ornn vs Kha'Zix, Rengar vs Kennen): replayed with the hash that leaves the engine state out,
  each is the same game before and after. 120 more self-play games (worker path, pseudo-net) before and after this
  change: 120 identical in result and every recorded position.
- **The fuzzer's check** (`tools/fuzz-lib.ts`, `viewProblems`) now judges the line as the viewer reads it (the view's
  log, entry for entry) instead of the engine's own entry, and also fails if `only` / `pub` reach a view.
- **Tests:** `tests/rules/auto-log-private.test.ts` (Altar of Memories through the engine: the owner's view names the
  card and keeps the reference, the opponent's has "(auto) Put a card from your hand on the top or bottom of your Main
  Deck", no reference, and no line with the name, also after the card is in the deck; and `ask()` directly for a card
  on the board, a revealed hand card, a hand card, a facedown card, a deck card, and an opponent's hand card shown to
  the decider). `tests/fuzz-repros/54531f2ebc.json`: the fuzzer's record of seed 253569, filed as fixed (it fails on
  the merge base).
- **Not done, and it needs a decision:** the same Altar of Memories state still tells the opponent the card another
  way. The next prompt is "Put <card name> on the top or bottom?", and a view carries the text of another player's
  pending prompt (`getView`: `{kind, player, prompt, inStep}`). The board shows "Waiting: <name>" and not that text,
  but it is in the data the page receives. Prompts that name a card that may be hidden: `batch-B2.ts:658` (Altar of
  Memories), `batch-B3.ts:809`, `batch-B7.ts:912 / 951 / 999`, `batch-B8.ts:284` (Orianna). The fuzzer does not look
  for names in prompts. A general fix would be to give other players no prompt text for an in-step decision; that
  changes what a view holds, so it was not built.
- **The website** runs its own copy of the engine (branch `site-next-1217`): it gets this fix when that branch takes
  `main`'s engine, not before.

### Gate

`scripts/premerge.sh e2/robustness --engine-change` at 7bccf91 (this file's last edit came after it): merge, suites 1
to 3, pytest, fuzz (900 games, 0 hard, nothing new), leak and schema pass; perf-golden and identity changed as declared
(above); tsc and suite-4 fail as on `main` (`sharp`, `tests/ui/art.test.ts`, and the timing flake "Might breakdown lists
its sources in the zoom" in `tests/ui/interactions.test.ts`, which failed at the merge base in the same run and passes
3 of 3 alone on the branch). Before item 4, the gate at 774c5bd without `--engine-change`: all 664 golden hashes
matched and 1 of 40 identity games differed (item 3). Tables and logs: `~/riftforge-evidence/2026-12-27/e2/`.

## 2026-12-27: schema v3 made ready to launch as a new run, epyc-4 (job V3; branch `v3/launch`; nothing deployed)

`v3/launch` is `main` (e4766aa, restart 2c) with `review/schema-v3-on-restart2` (698ee61) merged in, the review's open
items closed, the new run's config and the launch runbook. Nothing was started; epyc-3 was running throughout and was
only read. The runbook is **TRAINING.md section 13**; the review it follows is
`reports/Schema v3 pre-launch review 2026-12-24.md` (items B1, B2, S1 to S7). Evidence:
`~/riftforge-evidence/2026-12-27/v3/`.

- **The merge** had no conflict. `main` has not touched `src/engine` or `src/cards` since the review's tree, so the
  re-recorded v2 golden still replays: no new re-record. `tools/encode-schema.ts` regenerates v1 2349895024 and v2
  3747784266 unchanged.
- **One thing the merge broke, found and fixed:** the coach's `tools/review-last.ts` on the website's engine. `main`
  gained `tools/engine-root.mjs` (this checkout's AI layer on another checkout's engine) after the review, and schema
  v3's encoder imports `src/engine/facts.ts` under every schema; the website's engine has no such file, so every such
  review failed at load. `tools/engine-root-hooks.mjs` now keeps this checkout's own file when the other engine lacks
  it (`OWN_IF_MISSING`; the registry is then empty, as that engine's cards declare nothing). Test in
  `tests/ai/coach/review-last-cli.test.ts`; checked on the real `~/riftforge-site` engine.
- **S3, the schema-v3 hash now covers the declared card facts** (`src/ai/encode/wire.ts` `schemaHashOf`): one line per
  `declareFact` (card, store, key, kind, cap, visibility, slot). **The v3 hash is 1099228691** (was 3349953854; no v3
  net or shard existed). The v1 and v2 hashes never read the registry and are unchanged. `schema.json` lists the lines
  under `facts`, so two v3 schema files with different hashes show which declaration differs. `wire.ts` imports the
  card scripts, so no process can compute the hash before the registry is complete. What it means: changing,
  adding or dropping a declaration is a schema change like any other. The trainer refuses the old checkpoint, the
  inference server refuses the worker, and a page built without the `declareFact` lines gets another hash and refuses
  the v3 net instead of running it with those columns at zero. `tests/ai/encode/declared-facts.test.ts` checks that
  every field moves the hash.
- **S7, the surgery says what it showed** (`python/riftzero/surgery.py`): the check's line ends `-> PASS
  (bit-identical)` or `-> PASS (WITHIN TOLERANCE ONLY, NOT bit-identical)`, the last line repeats which, and
  `--require-exact` refuses (writes nothing) unless value and logits are bit-identical on every checked position.
  Without the flag the tool accepts what it accepted before.
- **S6, the cron jobs and default `--run` arguments follow the live run** instead of naming epyc-3: the first word of
  `runs/LIVE` (untracked; `scripts/live-run.sh` prints it, `--set <run>` writes it; epyc-3 while the file is missing, so
  nothing changes at the merge). `scripts/shard-archive.sh` links the live run's shards into `~/shard-archive/<run>`
  and also prunes the other runs' archive folders; new `scripts/ckpt-archive.sh` does what `~/ckpt-archive/archive.sh`
  does, for the live run; `scripts/nightly-hunt.sh` takes the hunt's schema and config from the live run;
  `scripts/position-suite.sh` defaults to it; the digest's cron line reads it; `scripts/premerge.sh` runs
  `perf-identity` under the schema of the run directory it is given (was a fixed 2). The dashboard needed nothing: it
  already follows the newest running run. `python/riftzero/abtrain.py` knows `glob_x2` / `ent_x2`.
  `scripts/cron/riftforge.cron` is the crontab to install at the switch (it is not installed by this branch); its
  shard-archive line keeps 5 days, not 7: a week of v3 shards is about 1.6 TB against 656 GB free.
- **S1 and S2 are in** (the trainer's `held_n` fix with its test; `rad-070-167` declares `playedToBf:{controller}`).
  S4 is settled (Jonathon, 2026-12-26: The List's named tag is public). S5, the census of undeclared script keys, is
  still open and can follow the launch; any declaration it adds is now a schema change.
- **`config/train-epyc-4.yaml`:** epyc-3's config with exactly these keys changed: `run.name` epyc-4;
  `encoder.schema` 3; `caps.maxTurns` 40 with no anneal (epyc-3's anneal ended at step 60,000 and is keyed to a step
  counter that restarts); `train.lr` 3.0e-5 with `schedule: constant` behind the 1,000-step warm-up (epyc-3's cosine
  reaches its floor of 3.0e-5 at step 400,000, about 28 December 10:30 UTC at 1,096 steps an hour, before its
  value-sampling gate reads);
  `train.initFrom` and `eval.anchor` = the surgered final checkpoint; `eval.panel.net` = the surgered step-199,500
  net; and one more eval line, `anchor`, 40 games against frozen epyc-3-final on the panel's 20-deck deals.
  `train.valueSampleFrac` is epyc-3's 0.25 and must equal epyc-3's final value at the launch.
- **`tools/run-carry.py`** checks that at the launch instead of trusting the file: it reads what epyc-3 really ran
  (its `config.json`, the last row of its `metrics.jsonl`), names every key of the new config that differs and is not
  one a carried-on run changes, and computes the learning-rate keys that carry epyc-3's schedule on. Stopped before
  step 400,000, `--write` sets a cosine from epyc-3's last rate over the steps it had left, to the same floor.
  Tests: `python/tests/test_epyc4_launch.py`.
- **A surgered panel net is noted by the step its weights were trained to** (`python/riftzero/launch.py`
  `check_frozen_schema`): the surgered file says step 0, and the dashboard, the digest and `tools/state.py` would have
  called epyc-4's panel opponent "the frozen step 0 net". `ckpt/panel.json` now says 199,500, as in epyc-3. The
  anchor's note is unchanged. Found by the dry run.
- **`scripts/j3/gpu-window.sh`:** its "the live run is back, leave the GPU" guard looked for epyc-3 by name; it now
  sees the trainer or servers of any run in the main checkout's `runs/`.
- **Dry run (CPU, GPU hidden, a scratch run directory under the evidence folder; a copy of epyc-3's step 377,750;
  the runbook's own commands):**
  - Surgery with `--require-exact` and 20 of the run's newest shards: **5,032 positions bit-identical**, max value
    and logit difference 0 (7 min 26 s beside the live run); the panel net (step 199,500): 32 fixture positions
    bit-identical. `test_schema_v3_surgery.py` against the same checkpoint: 6 passed.
    `tools/surgery-device-check.py` on CPU under bf16: 512 positions bit-identical with the new columns at zero and
    at random values, weights equal the rebuilt surgery's.
  - The launcher on `config/train-epyc-4.yaml` scaled down (4 workers, 16 / 8 simulations, batch 32, 2 CPU servers
    with `route: length` and `eval.servers: 1`), 25 minutes: 128 games, 4,091 positions, **0 errors, 0 timeouts, 0
    undone picks**, no worker restart; 68 shard files read back, every record with the schema-3 header (hash
    1099228691, 257 / 171 wide), 54.3 kB a frame at 71.9 rows, a v3 global column non-zero in every frame and a v3
    entity column in 59%; the trainer passed the surgery guard, "optimizer reset", "average starts from the current
    weights", ran 159 steps with the learning rate on the warm-up line to 3.0e-5 (4.53e-6 at step 150), `glob_x2` /
    `ent_x2` left zero at once (norms 0.0056 and 0.0039); slots 0 to 4 on both servers, 178,711 requests,
    `failedBatches` 0, `oomSplits` 0; the step-0 and step-60 evals played `panel`, `anchor` and `searchai:strong` on
    the panel's deals with 0 errors (two games each: plumbing only); stopped by `--duration`, no process left.
    `tools/state.py` and `tools/digest.py` read the run.
  - Not covered, because they need the card: bf16 on CUDA, the memory of four servers beside the trainer with the
    wider frames, real throughput. They are steps 8 and 11 of the runbook.
- **Pre-merge gate** (`scripts/premerge.sh v3/launch` at 471afd4, `PREMERGE_RUN` = J2's copy of epyc-3's run files):
  merge PASS; suites 1 to 3 PASS (9,714 tests); pytest 363 passed, 3 skipped; **perf-golden: all 664 hashes match
  the merge base; perf-identity: all 40 schema-2 self-play games identical in every step and recorded position**
  (the merge changes nothing for a schema-2 process); the identity and golden tests 32 of 32; leak 4 of 4; schema: v1
  and v2 hashes unchanged, regenerating changes no committed file. Not the branch's: tsc's 3 `sharp` errors;
  `tests/ui/art.test.ts`; `tests/ui/interactions.test.ts` "Might breakdown lists its sources in the zoom", a hover
  timing flake under load (alone at nice 19: 1 fail in 6 at the merge base, 1 in 2 on the branch); and the fuzz's
  one new hard signature, which the merge base shows on the same seed (next item). The commits after 471afd4
  (the hunt's schema fallback, the J3 guard, the panel note, this file, runbook text) were checked by the gate's
  pytest and suite-4 again on the final tip.
- **Found on `main`, not fixed here (an engine bug for its own branch):** fuzz seed 253569, signature 54531f2ebc
  `view-leak`: player 0's view of the log holds the line "(auto) Put a card from your hand on the top or bottom of
  your Main Deck: ..." naming a card in the other player's hidden hand (Altar of Memories). The net does not read
  the log; the website's players do. Repro and state: the gate's `fuzz-base/` folder.

<!-- END fragments -->

## 2026-12-23: the position suite: positions whose answer the engine proved, and a tool that scores a net on them (branch `feat/position-suite`, not merged, nothing restarted)

Why: today a search, filter or training change is judged by matches that take hours and resolve 3 to 9 points. The
suite answers a narrower question in about a minute (the fast subset) or a few minutes (all of it): does a setting
get right the positions where the answer is provable. `docs/ai/position-suite.md` has the categories, the method, the
predictions written beforehand, the results and the findings; this entry is what was built.

- **The suite** (`data/position-suite/suite-v1.json.gz`, 153 KB): 406 positions and 200 mirrored pairs from 312
  recorded games, every one of the 20 pool decks as the decider. A position is a decision rebuilt by replay, with the
  options that pass and fail and the reason in words. Nothing in an answer is strategy.
  - `forced-win` (131): an option that wins this turn for certain, against options with no certain win.
  - `avoid-loss` (73): an option after which the opponent wins for certain, against one shown not to lose.
  - `dominated` (84): an answer that leaves another answer's position with less Energy, in a game that goes on
    (Blade Dancer's re-arm with the legend ready and nobody able to act, "ready up to 2 runes" answered with fewer,
    Hard Bargain's tax paid for a spell that is countered anyway).
  - `value-won` (60) / `value-lost` (58): the sign of the value.
  - mirrors (200): the same decision with the seats exchanged, built with the engine; value and top option must not
    change.
- **The proofs** (`tools/position-suite/solve.ts`, `twins.ts`): an exhaustive AND-OR search over the engine's moves.
  Hidden cards are handled from the decider's side: every card the opponent could hold is given its plays, a hidden
  card shown on the way (and a channelled rune) is followed through everything it could be, and "this option loses for
  certain" lets the opponent use nothing hidden.
- **Verified by a second route** (`verify.ts`): proofs re-run from the recorded state and from re-dealt states, and
  checked against a plain full-information search in sampled worlds. Three holes were found and closed on the way,
  each with a test: a world built inside a play did not reach the engine's replay base; cards named in the opponent's
  own seen-card record were left out of what they could hold; and an answer after which the game is over was compared
  (five Targon's Peak positions, taken out). Run `verify.ts` after any engine or env change;
  `tests/ai/position-suite/suite.test.ts` fails first if a position no longer replays.
- **The tool** (`scripts/position-suite.sh`, `tools/position-suite.ts`): scores checkpoints as raw policy and as
  search at given simulation counts on its own single-thread CPU servers (GPU hidden, nice 19, ports from 48020), one
  request in flight per server, so a rerun gives the same rows bit for bit. `--search` and `--env` put a search setting
  or a move filter under test, `--seed` another search seed. Fast subset (50 positions, 12 mirrors, raw + 96
  simulations): about one minute.
- **Where the positions come from** (`gen.ts`, `mine.ts`, `build.ts`): 1,349 games played for the suite by steps
  258,000 and 199,500 on CPU, recorded so every state rebuilds by replay (no network game already on disk can be
  replayed: the live run keeps observations, the match outputs in `~/expert-pilot-runs/` and `~/riftforge-evidence/`
  keep one summary line per game). Selection never looks at what a net played or thinks.
- **Mirrors as a check of the engine and the encoder** (`mirror.ts`): a recorded game replayed with the seats
  exchanged agrees with the original at every step, and the mirrored observation is exactly the original with the
  battlefield-slot columns exchanged: `train.bfSwapProb` relabels a sample the way a real seat swap does.
- **Results in one line each** (step 199,500 / step 258,000; the doc has the tables): policy tests 273 / 273 of 288
  as raw policy, 271 / 269 at 96 simulations, 271 / 274 at 400; a random option 152; with the value negated 240; with
  no network 188. The two nets can hardly be told apart on it, and both already pass 95% as raw policy: the suite is a
  check that a change did not break something provable, not a measure of strength.
- **Findings, reported and not fixed** (doc section 8):
  - The search does worse than its own policy on dominated answers: step 258,000 79 of 84 raw, 76.5 on average over
    six search seeds at 96 simulations (72 to 79); step 199,500 78 raw, 72.5 (70 to 74). The search's values for two
    answers that differ by a rune differ by 0.06 on average, in either direction, and the root's rule makes 0.027 of
    value outweigh a 79% prior at 96 simulations (0.011 at 400).
  - Both nets' policies pay Hard Bargain's tax for a spell that is countered anyway (81% to 96%).
  - A certain loss is chosen in 3 of 73 positions (step 258,000, 96 simulations); in two of them the search does not
    find the opponent's forced win and values the certain loss above the alternatives.
  - 12 of 191 won positions are valued as lost by each net. A queued extra turn (Time Warp) is not an input
    (`ex.extraTurns` is read nowhere in `src/ai/encode`): at a prompt where every answer wins on the spot the net's
    value for the winner is -0.59, and the search passes up the winning Time Warp with two of three seeds.
  - The `clockwork` counter (an object id) reaches the net through `counter:other`; the newer net is the less
    seat-symmetric one. No engine bug was found.
- **First use, on the two options of `feat/poorer-twin-filter`** (doc section 10; run from an exported copy, nothing
  merged): with both options off that branch gives today's rows exactly; `search.sameWorlds` lifts the dominated
  category for step 199,500 (72.5 to 75.7 of 84, every seed above every seed of today's search) and not visibly for
  step 258,000 (76.5 to 77.3); `env.hidePoorerTwins` hides the dominated answers in 42 of the 84 positions (Curator
  of the Sands and Hard Bargain) and none of Blade Dancer's, by its design.
- **Tests:** `tests/ai/position-suite/solve.test.ts` (8: the proofs on hand-built positions, including the dominated
  and the not-dominated legend payment and the first two holes) and `suite.test.ts` (6, and 1 todo for the encoder
  finding).
- **No engine, env, search, encoder or training code changed.** New files only: `tools/position-suite.ts`,
  `tools/position-suite/`, `scripts/position-suite.sh`, `data/position-suite/`, `tests/ai/position-suite/`,
  `docs/ai/position-suite.md`.
