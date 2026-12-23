// What the December 2026 speed pass remembers inside a read-only scope (chars.ts withCharsMemo), and for the life of
// the process (docs/perf-2026-12.md 4.4, 4.5, 4.8; review: docs/reviews/perf-2026-12-review.md).
//
// Remembered per scope: an object's ability list (activeAbilities), whether the board can grant abilities
// (mayHaveGrantedAbilities), the play rules that grant keywords (playGrants' notes), the cost modifiers on the board
// (costMods' notes), the list of static abilities when it was plain to build (collectStatics).
// Remembered per process: getScript's answer per card id; what each script can trigger on (events.ts triggerInfo).
//
// A remembered value is wrong when the state it was computed from is no longer the state being asked about. These
// tests make exactly that change:
//   1. the same state object is edited by hand between two scopes, and the second scope must see the edit;
//   2. in every state of real games, what a scope serves the second time is what a call outside any scope computes
//      (outside a scope nothing is remembered, so this is "remembered = recomputed"; it also catches a value that
//      survived from the previous state's scope);
//   3. the script registry's remembered answers follow registration;
//   4. the dependency kinds that read plain state are pinned: 4.5 and 4.8 treat every kind but 'mighty' and 'custom'
//      as plain, so a new kind that reads a characteristic has to be added to both by hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyAction, chooseAction, createGame, getLegalActions } from '../../src/engine/index.ts';
import { activeAbilities, allAbilities, chars, keywordAbilities, mayHaveGrantedAbilities, playGrants, withCharsMemo } from '../../src/engine/chars.ts';
import { splitKeyword } from '../../src/engine/keywords.ts';
import { costMods } from '../../src/engine/play.ts';
import { makeRng } from '../../src/engine/rng.ts';
import { objectIds } from '../../src/engine/state.ts';
import { aliasPrinting, getScript, registerScript, unregisterPrefix } from '../../src/cards/registry.ts';
import type { CardDef, GameState, ObjId } from '../../src/engine/types.ts';
import type { CardScript } from '../../src/engine/abilities.ts';
import { loadDeckFile } from '../../src/ai/selfplay/decks.ts';
import { cardDb } from '../../tools/sim-lib.ts';
import { S0, put, mod, touch, realCard, P0, BF_A } from '../conformance/harness.ts';

const ROOT = join(import.meta.dirname, '../..');

// ---------------------------------------------------------------- 1. a state edited between two scopes

/** Ask twice inside one scope (the second answer is the remembered one) and return the second. */
function twice<T>(g: GameState, f: () => T): T {
  return withCharsMemo(g, () => { f(); return f(); });
}

test('ability list: a Legion ability appears in the next scope once another card was played (same state object)', () => {
  const g = S0();
  // Hand of Noxus (legend): "[T]: [Reaction], [Legion] — [Add] [1]"; Legion reads g.ex.playedThisTurn (plain state)
  const leg = Object.values(g.objects).find(o => o.zone === 'legendZone' && o.owner === P0)!;
  g.cards = { ...g.cards, 'ogn-253-298': realCard('ogn-253-298') };
  leg.cardId = 'ogn-253-298'; touch(g);
  const n0 = twice(g, () => activeAbilities(g, leg.id).length);
  const other = put(g, P0, 'cf-v1', 'base');
  g.ex.playedThisTurn[P0].push(other); touch(g);
  const n1 = twice(g, () => activeAbilities(g, leg.id).length);
  assert.equal(n1, n0 + 1, 'the Legion ability is active after another card was played');
  assert.equal(activeAbilities(g, leg.id).length, n1, 'and outside a scope');
  g.ex.playedThisTurn[P0] = []; touch(g);
  assert.equal(twice(g, () => allAbilities(g, leg.id).length), n0, 'and gone again in a third scope');
});

test('cost-modifier notes: a modifier that comes onto the board is found by the next scope', () => {
  const g = S0();
  const spellDef = (JSON.parse(readFileSync(join(ROOT, 'data/cards.json'), 'utf8')) as CardDef[] | Record<string, CardDef>);
  const spell = (Array.isArray(spellDef) ? spellDef : Object.values(spellDef)).find(c => c.type === 'Spell' && (c.energy ?? 0) >= 3)!;
  const sp = put(g, P0, spell.id, 'hand');
  const hits = () => twice(g, () => costMods(g, P0, sp).map(h => h.e));
  assert.deepEqual(hits(), []);
  // Eager Apprentice: "While I'm at a battlefield, the Energy costs for spells you play is reduced by [1]"
  const app = put(g, P0, 'ogn-084-298', BF_A);
  assert.deepEqual(hits(), [-1], 'noted in the scope after it arrived');
  g.objects[app].zone = 'trash'; delete g.objects[app].battlefieldIndex; g.players[P0].trash.push(app); touch(g);
  assert.deepEqual(hits(), [], 'and not after it left');
});

test("play-rule notes: Rek'Sai's Accelerate for units played from outside the hand follows the board", () => {
  const g = S0();
  const champ = g.players[P0].championZone[0];
  assert.ok(champ, 'a champion in the champion zone');
  const kws = () => twice(g, () => playGrants(g, champ).keywords);
  assert.deepEqual(kws(), []);
  const rek = put(g, P0, 'sfd-029-221', 'base');
  assert.deepEqual(kws(), ['Accelerate']);
  g.objects[rek].controller = 1; g.players[P0].base = g.players[P0].base.filter(x => x !== rek); g.players[1].base.push(rek); touch(g);
  assert.deepEqual(kws(), [], "not under the opponent's control");
});

test('mayHaveGrantedAbilities and the statics list: both follow an edit between scopes', () => {
  const g = S0();
  const u = put(g, P0, 'cf-v1', BF_A);
  const may = () => twice(g, () => mayHaveGrantedAbilities(g));
  assert.equal(may(), false, 'a plain board grants nothing');
  const m0 = twice(g, () => chars(g, u).might);
  // "Other friendly units have +1 [S] here." (a static that is plain to collect)
  put(g, P0, 'ogs-013-024', BF_A);
  assert.equal(twice(g, () => chars(g, u).might), (m0 ?? 0) + 1, 'the new static is in the next scope\'s list');
  mod(g, u, { grants: ['j1-no-such-grant'] });
  assert.equal(may(), true, 'an object with a granting modifier');
});

// ---------------------------------------------------------------- 2. remembered = recomputed, in every state of real games

// every deck file of the training pool (decks/*.json), so cost modifiers, play rules and granting statics all come up
const DECK_FILES = readdirSync(join(ROOT, 'decks')).filter(f => f.endsWith('.json')).sort();
function newGame(gi: number): GameState {
  const decks = DECK_FILES.map(f => loadDeckFile(join(ROOT, 'decks', f)));
  return createGame({ seed: 7700 + gi, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: (gi % 2) as 0 | 1, enforceBanlist: false,
    players: [{ name: 'a', deck: decks[(gi * 7 + 2) % decks.length].deck }, { name: 'b', deck: decks[(gi * 3 + 5) % decks.length].deck }] });
}
/** Games of the rules bot with a random legal action now and then; yields every state. */
function* states(games: number): Generator<{ g: GameState; gi: number; n: number }> {
  for (let gi = 0; gi < games; gi++) {
    const r = makeRng(7800 + gi);
    let g = newGame(gi);
    yield { g, gi, n: -1 };
    for (let n = 0; n < 400 && g.winner === null && g.pending; n++) {
      const legal = getLegalActions(g, g.pending.player).filter(a => a.type !== 'concede');
      const a = r() < 0.3 && legal.length ? legal[Math.floor(r() * legal.length)] : chooseAction(g, g.pending.player);
      if (!a) break;
      g = applyAction(g, a).state;
      yield { g, gi, n };
    }
  }
}
type AbilityRef = ReturnType<typeof activeAbilities>[number];
const refSig = (l: AbilityRef[]) => l.map(r => [r.obj, r.index, r.viaHost ?? null, !!r.granted, (r as { key?: string }).key ?? null]);
function sameRefs(got: AbilityRef[], want: AbilityRef[], what: string): void {
  assert.deepEqual(refSig(got), refSig(want), what);
  for (let i = 0; i < want.length; i++) assert.equal(got[i].ability, want[i].ability, `${what}: ability ${i} is the same object`);
}
const hitSig = (hs: ReturnType<typeof costMods>) => hs.map(h => [h.e, h.pw, h.min ?? null, h.delayedId ?? null, h.optional ?? null, h.src ?? null, JSON.stringify(h.either ?? null)]);
const charSig = (g: GameState, id: ObjId) => { const c = chars(g, id); return { might: c.might, type: c.type, kws: [...c.keywords.entries()], tags: c.tags, domains: c.domains, controller: c.controller, grants: c.grants, extraRefs: c.extraRefs }; };

test('in every state of real games, what a scope remembers is what a call outside any scope computes', { timeout: 900_000 }, () => {
  let nStates = 0, nLists = 0, nNotes = 0, withCostMods = 0, withPlayRules = 0, granting = 0, nFrozen = 0;
  for (const { g, gi, n } of states(24)) {
    const at = `game ${gi} step ${n}`;
    const p = g.pending?.player ?? g.activePlayer;
    const board = objectIds(g).filter(id => { const z = g.objects[id]?.zone; return z === 'base' || z === 'battlefield' || z === 'legendZone'; });
    const off = [...g.players[p].hand, ...g.players[p].championZone, ...g.players[p].trash.slice(0, 4), ...g.players[p].runesInPlay.slice(0, 2)];
    // outside any scope: nothing is remembered
    const wantAct = new Map(board.map(id => [id, activeAbilities(g, id)]));
    const wantAll = new Map(board.map(id => [id, allAbilities(g, id)]));
    const wantMay = mayHaveGrantedAbilities(g);
    const wantCost = new Map(off.map(id => [id, hitSig(costMods(g, p, id))]));
    const wantRefs = new Map(off.map(id => [id, costMods(g, p, id).map(h => h.ref)]));
    const wantPlay = new Map(off.map(id => [id, playGrants(g, id)]));
    const wantChars = new Map(board.map(id => [id, charSig(g, id)]));
    const wantLegal = g.pending && n % 4 === 0 ? JSON.stringify(getLegalActions(g, g.pending.player)) : '';
    if (wantMay) granting++;
    if ([...wantCost.values()].some(h => h.length)) withCostMods++;
    if ([...wantPlay.values()].some(x => x.keywords.length || Object.keys(x.costs).length)) withPlayRules++;
    withCharsMemo(g, () => {
      for (let pass = 0; pass < 2; pass++) {          // the second pass is served from what the first left behind
        for (const id of off) {
          assert.deepEqual(hitSig(costMods(g, p, id)), wantCost.get(id), `${at}: costMods(${id}) pass ${pass}`);
          const refs = costMods(g, p, id).map(h => h.ref);
          wantRefs.get(id)!.forEach((r, i) => assert.equal(refs[i], r, `${at}: costMods(${id}) hit ${i} is the same ability`));
          assert.deepEqual(playGrants(g, id), wantPlay.get(id), `${at}: playGrants(${id}) pass ${pass}`);
          nNotes += 2;
        }
        for (const id of board) {
          sameRefs(activeAbilities(g, id), wantAct.get(id)!, `${at}: activeAbilities(${id}) pass ${pass}`);
          sameRefs(allAbilities(g, id), wantAll.get(id)!, `${at}: allAbilities(${id}) pass ${pass}`);
          assert.deepEqual(charSig(g, id), wantChars.get(id), `${at}: chars(${id}) pass ${pass}`);
          nLists++;
        }
        assert.equal(mayHaveGrantedAbilities(g), wantMay, `${at}: mayHaveGrantedAbilities pass ${pass}`);
      }
      for (const id of board) assert.equal(activeAbilities(g, id), activeAbilities(g, id), `${at}: the list of ${id} is kept within the scope`);
      // the kept lists are shared by every caller in the scope: frozen here, a legal enumeration in the same scope (it
      // joins this scope and is served these very arrays) must neither throw nor give another answer
      if (g.pending && n % 4 === 0) {
        for (const id of board) Object.freeze(activeAbilities(g, id));
        assert.equal(JSON.stringify(getLegalActions(g, g.pending.player)), wantLegal, `${at}: legal actions on frozen ability lists`);
        nFrozen++;
      }
    });
    nStates++;
  }
  // the comparison must have had something to compare
  assert.ok(nStates > 1500, `states: ${nStates}`);
  assert.ok(withCostMods >= 20, `states with a cost modifier at work: ${withCostMods}`);
  assert.ok(withPlayRules >= 20, `states with a keyword-granting play rule at work: ${withPlayRules}`);
  assert.ok(granting >= 20, `states whose board can grant abilities: ${granting}`);
  console.log(`# ${nStates} states, ${nLists} ability lists, ${nNotes} noted answers; cost modifiers at work in ${withCostMods} states, play rules in ${withPlayRules}, a granting board in ${granting}; ${nFrozen} legal enumerations on frozen lists`);
});

test('objects the speed pass shares between all callers are never written to (frozen, then real games are played)', { timeout: 600_000 }, () => {
  // the two abilities every rune has are one object each (chars.ts RUNE_EXHAUST / RUNE_RECYCLE); a parsed keyword text is
  // one pair per text (keywords.ts splitKeyword). Frozen for the rest of this process: a write throws (modules are strict).
  const seen = new Set<object>();
  const freezeShared = (g: GameState) => {
    const rune = g.players[0].runesInPlay[0] ?? g.players[1].runesInPlay[0];
    if (rune) for (const r of keywordAbilities(g, rune)) { if (!seen.has(r.ability)) { seen.add(r.ability); Object.freeze(r.ability); Object.freeze((r.ability as { cost?: object }).cost); } }
    for (const d of Object.values(g.cards)) for (const k of d.keywords ?? []) { const pair = splitKeyword(k); if (!seen.has(pair)) { seen.add(pair); Object.freeze(pair); } }
  };
  let n = 0, runeStates = 0;
  for (const { g } of states(5)) {
    freezeShared(g);
    if (g.players.some(pl => pl.runesInPlay.length)) runeStates++;
    if (g.pending) { getLegalActions(g, g.pending.player); for (const id of objectIds(g)) if (g.objects[id].zone === 'base' || g.objects[id].zone === 'battlefield') chars(g, id); }
    n++;
  }
  // the same two ability objects for every rune of every state
  assert.ok(runeStates > 100 && n > 300, `${n} states, ${runeStates} with runes in play`);
  assert.ok([...seen].filter(x => (x as { kind?: string }).kind === 'activated').length === 2, 'two rune abilities in all');
  assert.ok([...seen].filter(x => Array.isArray(x)).length >= 10, `parsed keyword texts frozen: ${[...seen].filter(x => Array.isArray(x)).length}`);
});

// ---------------------------------------------------------------- 3. the script registry

test("getScript's remembered answers follow registerScript, aliasPrinting and unregisterPrefix", () => {
  try {
    assert.equal(getScript('zz-j1-a'), undefined);                  // remembered as "no script"
    assert.equal(getScript('zz-j1-b'), undefined);
    const s: CardScript = { id: 'zz-j1-a', text: '', abilities: [] };
    registerScript(s);
    assert.equal(getScript('zz-j1-a'), s, 'a script registered after a miss is found');
    aliasPrinting('zz-j1-b', 'zz-j1-a');
    assert.equal(getScript('zz-j1-b'), s, 'an alias registered after a miss is followed');
    const s2: CardScript = { id: 'zz-j1-a', text: '', abilities: [] };
    registerScript(s2);
    assert.equal(getScript('zz-j1-a'), s2, 'a script registered again replaces the remembered one');
    assert.equal(getScript('zz-j1-b'), s2, 'also through the alias');
  } finally { unregisterPrefix('zz-j1-'); }
  assert.equal(getScript('zz-j1-a'), undefined, 'and is gone after unregisterPrefix');
  assert.equal(getScript('zz-j1-b'), undefined);
});

// ---------------------------------------------------------------- 4. dependency kinds

test('dependency kinds: exactly five, and the two that read more than plain state are named in both speed-pass lists', () => {
  const charsSrc = readFileSync(join(ROOT, 'src/engine/chars.ts'), 'utf8');
  const eventsSrc = readFileSync(join(ROOT, 'src/engine/events.ts'), 'utf8');
  const typesSrc = readFileSync(join(ROOT, 'src/engine/abilities.ts'), 'utf8');
  const body = (src: string, from: string, to: string) => { const a = src.indexOf(from); assert.ok(a >= 0, `found: ${from}`); const b = src.indexOf(to, a); assert.ok(b > a, `found: ${to}`); return src.slice(a, b); };
  const kinds = (s: string, re: RegExp) => [...s.matchAll(re)].map(m => m[1]).sort();
  const ALL = ['custom', 'empowered', 'legion', 'level', 'mighty'];
  // the type, and the function that evaluates a dependency
  assert.deepEqual(kinds(body(typesSrc, 'export type Dependency =', 'interface AbilityBase'), /kind: '(\w+)'/g), ALL,
    'a new Dependency kind: decide whether evaluating it reads a characteristic or runs a script, and if so add it to plainDependencies (chars.ts) and to triggerInfo.plainDeps (events.ts); then update this test');
  const met = body(charsSrc, 'function dependenciesMet(', 'export { dependenciesMet }');
  assert.deepEqual(kinds(met, /case '(\w+)'/g), ALL);
  // legion, level and empowered read plain state only: no characteristic, no script
  for (const k of ['legion', 'level', 'empowered']) {
    const line = met.split('\n').slice(met.split('\n').findIndex(l => l.includes(`case '${k}'`))).join('\n').split(/case '|\n\s*\}\n/)[1] ?? '';
    assert.ok(!/\b(chars|might|hasKw|kwVal|isUnit|makeCtx|\.test)\s*\(/.test(k === 'legion' ? met.slice(met.indexOf("case 'legion'"), met.indexOf("case 'level'")) : line), `'${k}' reads plain state only`);
  }
  // the two lists of kinds that are not plain
  const NOT_PLAIN = ['custom', 'mighty'];
  assert.deepEqual(kinds(body(charsSrc, 'const plainDependencies =', '};'), /r\.kind === '(\w+)'/g), NOT_PLAIN, 'chars.ts plainDependencies (4.8)');
  assert.deepEqual(kinds(body(eventsSrc, 'function triggerInfo(', 'triggerIdx.set(s, t)'), /r\.kind === '(\w+)'/g), NOT_PLAIN, 'events.ts triggerInfo.plainDeps (4.5)');
});
