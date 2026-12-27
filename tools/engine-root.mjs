// COACH: run this checkout's tools on the rules engine of ANOTHER checkout.
//
//   RIFTFORGE_ENGINE_ROOT=/path/to/other/checkout node --import tsx --import ./tools/engine-root.mjs tools/<tool>.ts ...
//
// A game record replays exactly only on the engine it was played on (same seed + same actions = same game holds per
// engine build). Website games are played on the website's engine (branch site-next-1217, worktree ~/riftforge-site),
// which differs from main's (auto-pay order, runes readied without asking, looks): replayed here, a record can be
// refused or, worse, replay to another game. tools/review-last.ts therefore starts its processes with this module.
// It registers a resolve hook (engine-root-hooks.mjs): every module this checkout would load from src/engine/ or
// src/cards/ is loaded from the same path under $RIFTFORGE_ENGINE_ROOT instead. Those files import each other (and
// data/banlist.json) relatively, so the whole engine comes from there, once. Everything else (the coach, the search,
// the encoder that must match the net) stays this checkout's.
//
// Where this checkout's AI layer imports an engine helper the other engine does not export yet, the hooks give it a
// stand-in (the FALLBACKS table in engine-root-hooks.mjs: objectIds, objectList). Any other missing export fails at
// load with its name. An engine FILE the AI layer imports and the other engine lacks altogether (src/engine/facts.ts,
// schema v3's declared card facts) stays this checkout's (OWN_IF_MISSING there).
//
// No variable, or the variable naming this checkout: nothing is registered and nothing changes.
// The card table passed to createGame is the caller's job (tools/review-last.ts reads the other checkout's
// data/cards.json); the encoder keeps this checkout's.
import { register } from 'node:module';
import { realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..'));
const want = process.env.RIFTFORGE_ENGINE_ROOT;
if (want) {
  const there = realpathSync(resolve(want));
  if (there !== here) {
    register('./engine-root-hooks.mjs', import.meta.url, {
      data: { from: pathToFileURL(here).href + '/', to: pathToFileURL(there).href + '/', dirs: ['src/engine/', 'src/cards/'] },
    });
  }
}
