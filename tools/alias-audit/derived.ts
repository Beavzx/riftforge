// ALIAS AUDIT, step 3: facts the net is not given directly, measured without mutation (docs/ai/schema-v3-spec.md §2).
//   RIFTFORGE_SCHEMA=2 node --import tsx tools/alias-audit/derived.ts --split count --every 40 --out derived.json
// Per sampled decision (the decider's view), counts of positions with:
//   tempMight         a visible board unit whose Might includes a timed modifier (ends with the turn / combat)
//   tempMightMixed    ... and whose Might also differs from printed + buff counter + that timed part (auras, gear, ...):
//                     the timed part cannot be read off mightDelta and counter:buff alone
//   delayedNoRow      a delayed effect whose source is known to the decider but has no entity row, or has no source
//   chainMulti        an ability / trigger on the chain whose source card has two or more abilities of that kind
//   chainMode / chainDest / chainRepeat   a chain item carrying a chosen mode / a battlefield destination / a repeat
//   usageMulti        a used once-per-turn ability on an object that has two or more once-per-turn abilities
//   knownIdx1         a known object row with card index 1 and no token column (a card the net cannot identify)
//   idCounter         a counter other than buff / xp whose value is an object number (it equals that of an object in play)
//   truncated         entity rows dropped; and the saturation of every clipped input (SAT)
import { writeFileSync } from 'node:fs';
import type { GameState } from '../../src/engine/types.ts';
import { chars, allAbilities } from '../../src/engine/chars.ts';
import { hiddenIdsFor } from '../../src/engine/hidden-ids.ts';
import { encodeObservation, ENTITY, GLOBAL } from '../../src/ai/encode/index.ts';
import { argOf, eachDecision, loadGames } from './lib.ts';

const TIMED = new Set(['endOfTurn', 'endOfCombat', 'nextTurn']);
const TOK = ['tok:mech', 'tok:bomb', 'tok:sandSoldier', 'tok:shadowClone', 'tok:tentacle'].map(n => ENTITY.at[n]).filter(x => x !== undefined);
/** clipped inputs: [layout, name]; saturated = |value| === 1 */
const SAT_G = ['turn', 'me:hand', 'opp:hand', 'me:runesInPlay', 'me:energy', 'me:trash', 'opp:trash', 'me:banishment', 'me:xp', 'me:turnsTaken', 'me:baseUnits', 'me:bfUnits',
  'me:playsThisTurn', 'opp:playsThisTurn', 'me:delayed', 'opp:delayed', 'chain:len', 'bf0:myMight', 'bf0:oppMight', 'bf0:myUnits', 'pending:nOptions', 'pending:max', 'me:restricted'];
const SAT_E = ['damage', 'might', 'mightDelta', 'mightLeft', 'counter:buff', 'counter:xp', 'counter:other', 'modifiers', 'attachments', 'grants', 'cost:energy', 'usedThisTurn', 'tgt:n', 'chain:pos'];

export function derived(g: GameState): Record<string, number> {
  const me = g.pending!.player; const hidden = hiddenIdsFor(g, me);
  const f: Record<string, number> = {};
  const hit = (k: string) => { f[k] = 1; };
  const obs = encodeObservation(g, me);
  for (const id in g.objects) {
    const o = g.objects[id]; if (hidden.has(id)) continue;
    if (o.zone === 'base' || o.zone === 'battlefield') {
      let temp = 0, timed = false;
      for (const m of o.modifiers) if (TIMED.has(m.duration)) { timed = true; temp += m.might ?? 0; }
      if (timed) hit('timedModifier');
      if (temp !== 0) {
        hit('tempMight');
        try { const c = chars(g, id); if (c.might !== null && c.might - (g.cards[o.cardId]?.might ?? 0) - (o.counters.buff ?? 0) - temp !== 0) hit('tempMightMixed'); } catch { /* */ }
      }
      if (o.modifiers.some(m => TIMED.has(m.duration) && (m.addKeywords?.length || m.grants?.length || m.cantBeChosenByEnemy))) hit('tempKeywordOrGrant');
      if (o.modifiers.some(m => m.grants?.length)) hit('grantedAbility');
    }
    for (const c in o.counters) if (c !== 'buff' && c !== 'xp' && o.counters[c] > 12 && g.objects[`o${o.counters[c]}`]) hit('idCounter');
    const r = obs.entityOf.get(id);
    if (r !== undefined && obs.cardIdx[r] === 1 && obs.entities[r * ENTITY.dim + ENTITY.at.known] === 1 && !TOK.some(c => obs.entities[r * ENTITY.dim + c] === 1)) hit('knownIdx1');
  }
  for (const d of g.ex.delayed) {
    if (d.source && hidden.has(d.source)) continue;
    if (!d.source) hit('delayedNoSource'); else if (!obs.entityOf.has(d.source)) hit('delayedNoRow');
    if (d.uses !== undefined) hit('delayedUses');
  }
  for (const it of g.chain) {
    if (it.mode !== undefined) hit('chainMode');
    if (typeof it.choices?.dest === 'number') hit('chainDestBf'); else if (it.choices?.dest === 'base') hit('chainDestBase');
    if (it.repeat) hit('chainRepeat');
    if (it.x !== undefined) hit('chainX');
    if (it.kind !== 'spell' && g.objects[it.source] && !hidden.has(it.source)) {
      try { const k = it.kind === 'ability' ? 'activated' : 'triggered'; if (allAbilities(g, it.source).filter(a => a.ability.kind === k).length > 1) hit('chainMulti'); } catch { /* */ }
    }
  }
  const usedObj = new Set<string>();
  for (const k in g.ex.usage) { const m = /^(?:mem:|B8:)?(o\d+)#\d+[#:]/.exec(k); if (m && g.ex.usage[k]) usedObj.add(m[1]); }
  for (const id of usedObj) {
    if (!g.objects[id] || hidden.has(id)) continue;
    try { if (allAbilities(g, id).filter(a => (a.ability as { oncePerTurn?: number }).oncePerTurn).length > 1) hit('usageMulti'); } catch { /* */ }
  }
  // plays completed (spells on resolution, countered ones never) against plays finalized (the v2 input me:playsThisTurn)
  for (const P of g.players) if ((g.ex.usage[`playsCompleted:${P.id}`] ?? 0) !== (g.ex.playedThisTurn[P.id]?.length ?? 0)) hit('playsCompleted!=playsFinalized');
  if (g.chain.length && !!g.ex.chainOpener?.byTrigger !== (g.chain[0].kind === 'trigger')) hit('openerByTrigger!=bottomIsTrigger');
  // the decider's own play / activation in progress (an in-step decision of a unit it opened)
  const open = g.ex.unit?.actions[0];
  if (g.pending!.inStep && open && open.player === me) {
    if (open.type === 'playCard') {
      hit('ownPlayInProgress');
      if (typeof open.destination === 'number') hit('ownPlayInProgress:toBattlefield'); else if (open.destination === 'base') hit('ownPlayInProgress:toBase');
      if (open.mode !== undefined) hit('ownPlayInProgress:mode');
      if (open.hidden) hit('ownPlayInProgress:hidden');
    } else if (open.type === 'activate') {
      hit('ownActivationInProgress');
      try { if (allAbilities(g, open.obj).filter(a => a.ability.kind === 'activated').length > 1) hit('ownActivationInProgress:multi'); } catch { /* */ }
    } else if (open.type === 'move') hit('ownMoveInProgress');
  }
  if (g.pending!.inStep && open && open.player !== me) hit('answeringInOpponentsUnit');
  if (g.ex.extraTurns.length) hit('extraTurnQueued');
  if (g.ex.memo.__inExtraTurn) hit('inExtraTurn');
  if (g.players.some(P => (P.poolRestricted ?? []).length)) hit('restrictedPool');
  if (obs.global[GLOBAL.at.entitiesTruncated] > 0) hit('truncated');
  for (const n of SAT_G) if (Math.abs(obs.global[GLOBAL.at[n]]) >= 1) hit(`sat:G:${n}`);
  const F = ENTITY.dim;
  for (const n of SAT_E) { const c = ENTITY.at[n]; for (let r = 0; r < obs.nEntities; r++) if (Math.abs(obs.entities[r * F + c]) >= 1) { hit(`sat:E:${n}`); break; } }
  f.__nEntities = obs.nEntities;
  return f;
}

if (process.argv[1]?.endsWith('derived.ts')) {
  const HOME = process.env.HOME ?? '';
  const dir = (argOf('games', '~/position-suite/games') as string).replace(/^~/, HOME);
  const split = argOf('split', 'dev') as 'dev' | 'count' | 'all';
  const every = Number(argOf('every', '40'));
  const out = argOf('out', 'derived.json') as string;
  const [shard, nShard] = (argOf('shard', '0/1') as string).split('/').map(Number);
  const games = loadGames(dir, split).filter((_, i) => i % nShard === shard);
  const n: Record<string, number> = {}; const byDeck: Record<string, Record<string, number>> = {}; const deckPos: Record<string, number> = {};
  let positions = 0, maxE = 0, sumE = 0;
  for (const rec of games) eachDecision(rec, every, (_ply, g) => {
    positions++; const deck = rec.decks[g.pending!.player as 0 | 1]; deckPos[deck] = (deckPos[deck] ?? 0) + 1;
    const f = derived(g); maxE = Math.max(maxE, f.__nEntities); sumE += f.__nEntities;
    for (const k in f) if (!k.startsWith('__')) { n[k] = (n[k] ?? 0) + 1; ((byDeck[k] ??= {})[deck] = (byDeck[k][deck] ?? 0) + 1); }
  });
  writeFileSync(out, JSON.stringify({ split, every, games: games.length, positions, maxEntities: maxE, meanEntities: sumE / positions, deckPos, n, byDeck }));
  console.log(`derived: ${games.length} games, ${positions} positions -> ${out}`);
  for (const [k, v] of Object.entries(n).sort((a, b) => b[1] - a[1])) console.log(`${(1000 * v / positions).toFixed(1).padStart(7)}  ${k}`);
}
