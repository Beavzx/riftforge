// Self-play move filter equipGuard (src/ai/selfplay/env-filters.ts equipGuardFilter, docs/ai/selfplay-action-filters.md
// section 7): paid Equips that recycle a rune while the rune deck still delays the curve, onto an exhausted unit in base,
// or (Weaponmaster legend: Azir) a second one in the same turn.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { FactoredEnv, type EnvFilters, type FState } from '../../../src/ai/selfplay/factored-env.ts';
import type { Choices, SearchEnv } from '../../../src/ai/selfplay/env.ts';
import { UniformEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { playGame, SearchAgent, type Agent } from '../../../src/ai/selfplay/game.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { loadDeckFile, type NamedDeck } from '../../../src/ai/selfplay/decks.ts';
import { EQUIP_GUARD_MIN_RUNE_DECK, equipGuardFilter } from '../../../src/ai/selfplay/env-filters.ts';
import { TRAINING_FILTERS } from '../../../src/ai/selfplay/nn-evaluator.ts';
import { encodeRecord } from '../../../src/ai/selfplay/shards.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { clone } from '../../../src/engine/util.ts';
import { factor } from '../../../src/ai/env/factored.ts';
import type { GameState, ObjId, PlayerId } from '../../../src/engine/types.ts';
import { readFileSync } from 'node:fs';

const D = join(import.meta.dirname, '../../../decks/');
const deck = (n: string) => loadDeckFile(D + n + '.json');
const AZIR = deck('home-azir'), VEX = deck('home-vex'), REK = deck('home-rek-sai'), MORDE = deck('home-mordekaiser');
const fast = { ...DEFAULT_SEARCH, fullSims: 4, fastSims: 2, fullProb: 0.5, maxConsidered: 4 };
const caps = { ...DEFAULT_CAPS, maxTurns: 30 };
const EPYC2: EnvFilters = { hideRuneActions: true, autoPassOwnChain: false };
const AZIR_LEGEND = 'sfd-197-221', VEX_LEGEND = 'unl-193-219';

class Spy implements Agent<FState> {
  name = 'spy'; seen: { s: FState; actor: PlayerId; ch: Choices }[] = [];
  constructor(private inner: SearchAgent<FState>) {}
  async choose(env: SearchEnv<FState>, s: FState, actor: PlayerId, ch: Choices, mv: number) {
    this.seen.push({ s, actor, ch }); return this.inner.choose(env, s, actor, ch, mv);
  }
  rolledBack() { this.inner.rolledBack(); }
}

async function play(env: FactoredEnv, decks: [NamedDeck, NamedDeck], seed: number, record = false) {
  const inner = new SearchAgent<FState>('nn', env, new UniformEvaluator(0, 0.3), fast, caps, { record, noise: true, rng: makeRng(seed) });
  const spy = new Spy(inner);
  const r = await playGame({ env, agents: [spy, spy], decks, seed, firstPlayer: (seed % 2) as PlayerId, caps });
  return { r, spy, positions: inner.positions };
}

let pool: { s: FState; actor: PlayerId }[] | null = null;
async function states() {
  if (pool) return pool;
  pool = [];
  const env = new FactoredEnv({}, EPYC2);
  for (const [decks, seed] of [[[AZIR, VEX], 41], [[REK, AZIR], 42], [[AZIR, MORDE], 43], [[VEX, AZIR], 44]] as [[NamedDeck, NamedDeck], number][]) {
    const { r, spy } = await play(env, decks, seed);
    assert.notEqual(r.status, 'error', r.error ?? '');
    for (const x of spy.seen) pool.push({ s: { g: x.s.g, node: null, path: x.s.path.slice() }, actor: x.actor });
  }
  return pool;
}

const isEquip = (k: string) => /"type":"activate"/.test(k) && /"abilityIndex":900/.test(k);
const ON = new FactoredEnv({}, { ...EPYC2, equipGuard: true }), OFF = new FactoredEnv({}, EPYC2);
const keysOf = (env: FactoredEnv, g: GameState, actor: PlayerId) => env.choices({ g, node: null, path: [] }, actor).keys;
const unitsOf = (g: GameState, p: PlayerId) => Object.values(g.objects).filter(o => (o.zone === 'base' || o.zone === 'battlefield') && o.controller === p && !o.faceDown && g.cards[o.cardId]?.type === 'Unit');

// ---------------------------------------------------------------- off = unchanged

test('equipGuard off (absent or false): identical option lists, games and recorded positions; the coach trains-with list matches the live config', async () => {
  // the coach's trains-with list follows the live run's config (stage 2 turned equipGuard on for epyc-2)
  const live = /\n\s*equipGuard:\s*(true|false)/.exec(readFileSync(new URL('../../../config/train-epyc-2.yaml', import.meta.url), 'utf8'));
  assert.equal(TRAINING_FILTERS.equipGuard, live ? live[1] === 'true' : false);
  for (const [decks, seed] of [[[AZIR, REK], 51], [[VEX, AZIR], 52]] as [[NamedDeck, NamedDeck], number][]) {
    const a = await play(new FactoredEnv({}, EPYC2), decks, seed, true);
    const b = await play(new FactoredEnv({}, { ...EPYC2, equipGuard: false }), decks, seed, true);
    assert.equal(a.r.status, b.r.status);
    assert.deepEqual([a.r.turns, a.r.actions, a.r.points, a.r.winner], [b.r.turns, b.r.actions, b.r.points, b.r.winner]);
    assert.deepEqual(a.spy.seen.map(x => x.ch.keys), b.spy.seen.map(x => x.ch.keys));
    assert.equal(a.positions.length, b.positions.length);
    assert.ok(a.positions.length > 5);
    a.positions.forEach((p, i) => assert.deepEqual(encodeRecord(p), encodeRecord(b.positions[i])));
  }
});

// ---------------------------------------------------------------- on: only Equip options go, never empty

test('equipGuard on: removes only Equip activations / Equip targets that match the rule, never empties a decision', async () => {
  let main = 0, target = 0;
  for (const { s, actor } of await states()) {
    const g = s.g;
    if (s.path.length) continue;
    const a = keysOf(OFF, g, actor), b = keysOf(ON, g, actor);
    assert.ok(b.length >= 1);
    assert.deepEqual(b, a.filter(k => b.includes(k)), 'not a subset in the same order');
    const gone = a.filter(k => !b.includes(k));
    if (!gone.length) continue;
    const pl = g.players[actor];
    assert.ok(pl.runeDeck.length >= EQUIP_GUARD_MIN_RUNE_DECK, 'fired with a near-empty rune deck');
    assert.ok(!Object.values(pl.pool.power).some(v => (v ?? 0) > 0), 'fired with power in the pool');
    if (g.pending!.inStep) {
      // target step of an Equip: only exhausted units in base go
      assert.match(g.pending!.prompt, /^Equip /);
      for (const k of gone) { const u = g.objects[JSON.parse(k).optionIds[0] as ObjId]; assert.ok(u.zone === 'base' && u.exhausted, `hid a target that can act: ${u.cardId} ${u.zone}`); }
      target++;
    } else {
      assert.ok(gone.every(isEquip), `hid a non-Equip option: ${gone.filter(k => !isEquip(k))}`);
      const azir = g.objects[pl.legend].cardId === AZIR_LEGEND;
      const used = Object.keys(g.ex.usage).some(k => k.endsWith('#act:900') && g.objects[k.split('#')[0]]?.controller === actor);
      const allIdle = unitsOf(g, actor).every(u => u.zone === 'base' && u.exhausted);
      assert.ok((azir && used) || allIdle, 'hid an Equip that neither the cap nor the idle rule covers');
      main++;
    }
  }
  assert.ok(main >= 1 && target + main >= 2, `main ${main}, target ${target}`);
});

test('equipGuard on: whole games with Azir complete; every decision keeps an option', async () => {
  for (const [decks, seed] of [[[AZIR, VEX], 61], [[MORDE, AZIR], 62]] as [[NamedDeck, NamedDeck], number][]) {
    const { r, spy } = await play(ON, decks, seed, true);
    assert.notEqual(r.status, 'error', r.error ?? '');
    assert.ok(spy.seen.length > 20 && r.turns >= 3);
  }
});

// ---------------------------------------------------------------- constructed Azir positions

/** An Azir main decision offering Equip, rebuilt so that: no power in the pool, every rune exhausted (Azir can't be
 *  played: no exception), no Equip used yet, every unit of the actor in base. */
async function azirEquipSpot() {
  for (const { s, actor } of await states()) {
    const g = s.g;
    if (s.path.length || g.pending?.kind !== 'mainAction' || g.pending.inStep) continue;
    if (g.objects[g.players[actor].legend].cardId !== AZIR_LEGEND) continue;
    if (!keysOf(OFF, g, actor).some(isEquip)) continue;
    const us = unitsOf(g, actor);
    if (us.length < 2 || us.some(u => u.zone !== 'base') || g.players[actor].runeDeck.length < 2) continue;
    if (Object.values(g.objects).some(o => o.cardId === 'sfd-177-221' && (o.zone === 'base' || o.zone === 'battlefield') && o.owner === actor)) continue;
    const h = clone(g);
    h.players[actor].pool = { energy: 0, power: {} };
    h.players[actor].poolRestricted = [];
    for (const r of h.players[actor].runesInPlay) h.objects[r].exhausted = true;
    for (const k of Object.keys(h.ex.usage)) if (k.endsWith('#act:900')) delete h.ex.usage[k];
    if (!keysOf(OFF, h, actor).some(isEquip)) continue;   // still payable by recycling an exhausted rune
    return { g: h, actor, units: unitsOf(h, actor).map(u => u.id) };
  }
  return null;
}
const exhaustAll = (g: GameState, ids: ObjId[], v = true) => { for (const id of ids) g.objects[id].exhausted = v; };

test('equipGuard: Azir, every unit an exhausted one in base -> the Equip is hidden; kept when it could matter', async () => {
  const spot = await azirEquipSpot();
  assert.ok(spot, 'no Azir Equip spot with 2+ units, all in base, in the sample games');
  const { actor, units } = spot!;
  const idle = clone(spot!.g); exhaustAll(idle, units);
  const off = keysOf(OFF, idle, actor);
  assert.ok(off.some(isEquip));
  const on = keysOf(ON, idle, actor);
  assert.ok(!on.some(isEquip), 'Equip onto exhausted base units only should be hidden');
  assert.deepEqual(on, off.filter(k => !isEquip(k)), 'only the Equip options go');

  // kept: a unit that can still act (ready in base)
  const ready = clone(idle); ready.objects[units[0]].exhausted = false;
  assert.deepEqual(keysOf(ON, ready, actor), keysOf(OFF, ready, actor));
  // kept: the rune deck holds 0-1 runes (the recycled rune comes back with the next channel)
  const late = clone(idle); late.players[actor].runeDeck = late.players[actor].runeDeck.slice(0, EQUIP_GUARD_MIN_RUNE_DECK - 1);
  assert.deepEqual(keysOf(ON, late, actor), keysOf(OFF, late, actor));
  // kept: power already in the pool pays it (no rune is recycled)
  const pooled = clone(idle); const dom = pooled.cards[pooled.objects[pooled.players[actor].runesInPlay[0]].cardId].domains[0];
  pooled.players[actor].pool.power = { [dom]: 1 };
  assert.ok(keysOf(ON, pooled, actor).some(isEquip));
  // kept: a ready Azir on the board (his attack pulls every token unit in, exhausted ones in base too)
  const sov = clone(idle); sov.objects[units[0]].cardId = 'sfd-177-221'; sov.objects[units[0]].exhausted = false;
  assert.ok(keysOf(ON, sov, actor).some(isEquip));
  // kept: Tideturner in hand (swaps a base unit into a battlefield)
  const tide = clone(idle); const hc = tide.players[actor].hand[0];
  if (hc) { tide.objects[hc].cardId = 'ogn-199-298'; assert.ok(keysOf(ON, tide, actor).some(isEquip)); }
  // the opponent's view is never filtered (not their decision)
  const c = factor(idle)!.choice;
  const all = c.options.map((_, i) => i);
  assert.deepEqual(equipGuardFilter(idle, (1 - actor) as PlayerId, c, all), all);
});

test('equipGuard: Azir target step hides only exhausted units in base; a ready unit stays', async () => {
  const spot = await azirEquipSpot();
  const { actor, units } = spot!;
  const g = clone(spot!.g); exhaustAll(g, units); g.objects[units[0]].exhausted = false;
  const s0: FState = { g, node: null, path: [] };
  const ch0 = OFF.choices(s0, actor);
  const i = ch0.keys.findIndex(isEquip);
  const s1 = OFF.step(s0, i, ch0);
  assert.equal(s1.g.pending?.kind, 'chooseTargets');
  assert.match(s1.g.pending!.prompt, /^Equip /);
  const off = OFF.choices(s1, actor).keys, on = ON.choices(s1, actor).keys;
  assert.equal(off.length, units.length);
  assert.deepEqual(on, [off.find(k => JSON.parse(k).optionIds[0] === units[0])], 'only the ready unit should stay');
  // all targets idle at the target step: the filter would empty it, so nothing is hidden
  const g2 = clone(s1.g); g2.objects[units[0]].exhausted = true;
  assert.deepEqual(ON.choices({ g: g2, node: null, path: [] }, actor).keys, OFF.choices({ g: g2, node: null, path: [] }, actor).keys);
});

test('equipGuard: a second paid Equip in a turn is hidden for Azir (Weaponmaster legend), not for other legends', async () => {
  const spot = await azirEquipSpot();
  const { actor, units } = spot!;
  const g = clone(spot!.g); exhaustAll(g, units, false);      // every target can act: the idle rule doesn't apply
  assert.deepEqual(keysOf(ON, g, actor), keysOf(OFF, g, actor), 'first Equip of the turn: kept');
  const gear = Object.values(g.objects).find(o => o.controller === actor && g.cards[o.cardId]?.type === 'Gear')!;
  g.ex.usage[`${gear.id}#${gear.epoch ?? 0}#act:900`] = 1;
  const on = keysOf(ON, g, actor), off = keysOf(OFF, g, actor);
  assert.ok(off.some(isEquip) && !on.some(isEquip), 'second Equip of the turn should be hidden for Azir');
  assert.deepEqual(on, off.filter(k => !isEquip(k)));
  // same position, rune deck nearly empty: kept
  const late = clone(g); late.players[actor].runeDeck = late.players[actor].runeDeck.slice(0, 1);
  assert.ok(keysOf(ON, late, actor).some(isEquip));
  // same position under a legend without Weaponmaster (Vex's Gloomist): no cap
  const vex = clone(g); vex.objects[vex.players[actor].legend].cardId = VEX_LEGEND;
  assert.ok(keysOf(ON, vex, actor).some(isEquip));
  // the opponent's Equip use doesn't count
  const opp = clone(spot!.g); exhaustAll(opp, units, false);
  const og = Object.values(opp.objects).find(o => o.controller !== actor && o.zone !== 'mainDeck')!;
  opp.ex.usage[`${og.id}#${og.epoch ?? 0}#act:900`] = 1;
  assert.ok(keysOf(ON, opp, actor).some(isEquip));
});
