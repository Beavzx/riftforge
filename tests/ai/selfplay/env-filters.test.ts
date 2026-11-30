// Self-play move filters autoAcceptFree / hideIdleAdds / dedupOptions (src/ai/selfplay/env-filters.ts,
// docs/ai/selfplay-action-filters.md sections 3-5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { FactoredEnv, type EnvFilters, type FState } from '../../../src/ai/selfplay/factored-env.ts';
import type { Choices, SearchEnv } from '../../../src/ai/selfplay/env.ts';
import { RollbackError } from '../../../src/ai/selfplay/env.ts';
import { UniformEvaluator } from '../../../src/ai/selfplay/evaluator.ts';
import { playGame, SearchAgent, type Agent } from '../../../src/ai/selfplay/game.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH } from '../../../src/ai/selfplay/config.ts';
import { loadDeckFile, type NamedDeck } from '../../../src/ai/selfplay/decks.ts';
import { dedupFilter, freeAcceptIndex, idleAddFilter, MIN_DECK_FOR_FREE_DRAW } from '../../../src/ai/selfplay/env-filters.ts';
import { encodeRecord } from '../../../src/ai/selfplay/shards.ts';
import { makeRng } from '../../../src/engine/rng.ts';
import { clone } from '../../../src/engine/util.ts';
import { factor } from '../../../src/ai/env/factored.ts';
import type { GameState, PlayerId } from '../../../src/engine/types.ts';

const D = join(import.meta.dirname, '../../../decks/');
const deck = (n: string) => loadDeckFile(D + n + '.json');
const AZIR = deck('home-azir'), VEX = deck('home-vex'), REK = deck('home-rek-sai'), MORDE = deck('home-mordekaiser');
const fast = { ...DEFAULT_SEARCH, fullSims: 4, fastSims: 2, fullProb: 0.5, maxConsidered: 4 };
const caps = { ...DEFAULT_CAPS, maxTurns: 30 };
const EPYC2: EnvFilters = { hideRuneActions: true, autoPassOwnChain: false };

/** Records what every decision offered (also the ones with one option, which the game loop doesn't ask about). */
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

/** Game states collected once from a few seeded games (unfiltered env with the epyc-2 rune filter). */
let pool: { s: FState; actor: PlayerId }[] | null = null;
async function states() {
  if (pool) return pool;
  pool = [];
  const env = new FactoredEnv({}, EPYC2);
  for (const [decks, seed] of [[[VEX, MORDE], 11], [[AZIR, REK], 12], [[MORDE, AZIR], 13], [[VEX, AZIR], 14]] as [[NamedDeck, NamedDeck], number][]) {
    const { r, spy } = await play(env, decks, seed);
    assert.notEqual(r.status, 'error', r.error ?? '');
    for (const x of spy.seen) pool.push({ s: { g: x.s.g, node: null, path: x.s.path.slice() }, actor: x.actor });
  }
  return pool;
}
/** the sub-choice of a collected state (re-derived, so tests may change the game state first) */
function nodeOf(s: FState) {
  let n = factor(s.g)!;
  for (const id of s.path) { const k = n.choice.options.findIndex(o => o.id === id); n = n.pick(k) as typeof n; }
  return n;
}
const all = (n: number) => [...Array(n).keys()];

// ---------------------------------------------------------------- all off = unchanged

test('filters off (absent or false): identical option lists, games and recorded positions', async () => {
  for (const [decks, seed] of [[[VEX, MORDE], 21], [[AZIR, REK], 22]] as [[NamedDeck, NamedDeck], number][]) {
    const a = await play(new FactoredEnv({}, EPYC2), decks, seed, true);
    const b = await play(new FactoredEnv({}, { ...EPYC2, autoAcceptFree: false, hideIdleAdds: false, dedupOptions: false }), decks, seed, true);
    assert.equal(a.r.status, b.r.status);
    assert.deepEqual([a.r.turns, a.r.actions, a.r.points, a.r.winner], [b.r.turns, b.r.actions, b.r.points, b.r.winner]);
    assert.deepEqual(a.spy.seen.map(x => x.ch.keys), b.spy.seen.map(x => x.ch.keys));
    assert.equal(a.positions.length, b.positions.length);
    assert.ok(a.positions.length > 5);
    a.positions.forEach((p, i) => assert.deepEqual(encodeRecord(p), encodeRecord(b.positions[i])));
  }
});

// ---------------------------------------------------------------- autoAcceptFree

test('autoAcceptFree: Gloomist prompts are answered yes without a search; guards leave the prompt alone', async () => {
  const ps = (await states()).filter(x => x.s.g.pending?.kind === 'optional' && x.s.g.pending.prompt === 'Exhaust Gloomist to draw 1?');
  assert.ok(ps.length >= 1, 'no Gloomist prompt in the sample games');
  const on = new FactoredEnv({}, { ...EPYC2, autoAcceptFree: true }), off = new FactoredEnv({}, EPYC2);
  for (const { s, actor } of ps) {
    const ch = on.choices({ ...s, node: null }, actor);
    assert.equal(ch.n, 1);
    assert.match(ch.keys[0], /"optionIds":\["yes"\]/);
    assert.equal(off.choices({ ...s, node: null }, actor).n, 2);
    // near the end of the deck a draw is not free (burn out gives the opponent a point)
    const g = clone(s.g); g.players[actor].mainDeck = g.players[actor].mainDeck.slice(0, MIN_DECK_FOR_FREE_DRAW - 1);
    assert.equal(on.choices({ g, node: null, path: [] }, actor).n, 2);
    // not on the whitelist (another prompt text) / another player's decision
    const g2 = clone(s.g); g2.pending!.prompt = 'Exhaust Gloomist to draw 2?';
    assert.equal(freeAcceptIndex(g2, actor, factor(g2)!.choice), -1);
    assert.equal(freeAcceptIndex(s.g, (1 - actor) as PlayerId, factor(s.g)!.choice), -1);
  }
  // a whole game with the filter on: the agent is never asked a Gloomist prompt
  const { r, spy } = await play(on, [VEX, MORDE], 11);
  assert.notEqual(r.status, 'error', r.error ?? '');
  assert.ok(!spy.seen.some(x => x.s.g.pending?.prompt === 'Exhaust Gloomist to draw 1?'));
});

// ---------------------------------------------------------------- hideIdleAdds

const isIronRevenant = (k: string) => /"type":"activate"/.test(k) && !/"abilityIndex":9\d\d/.test(k);

test('hideIdleAdds: Iron Revenant is hidden when no unit/gear play is offered, kept when one is, never empties a choice', async () => {
  const ps = await states();
  const on = new FactoredEnv({}, { ...EPYC2, hideIdleAdds: true }), off = new FactoredEnv({}, EPYC2);
  let hidden = 0, kept = 0;
  for (const { s, actor } of ps) {
    const a = off.choices({ ...s, node: null }, actor), b = on.choices({ ...s, node: null }, actor);
    assert.ok(b.n >= 1);
    const adds = a.keys.filter(k => isIronRevenant(k) && s.g.objects[JSON.parse(k).obj]?.cardId === 'rad-143-167');
    if (!adds.length) { assert.deepEqual(a.keys, b.keys); continue; }
    const unitPlay = a.keys.some(k => { const x = JSON.parse(k); return x.type === 'playCard' && ['Unit', 'Gear'].includes(s.g.cards[s.g.objects[x.obj].cardId].type); });
    const ownChain = s.g.chain.some(c => c.controller === actor);
    if (unitPlay || ownChain) { assert.deepEqual(a.keys, b.keys, 'an Add was hidden although a unit/gear play could use it'); kept++; }
    else if (!b.keys.some(k => adds.includes(k))) hidden++;
    // only Adds are removed
    assert.deepEqual(b.keys, a.keys.filter(k => !adds.includes(k) || b.keys.includes(k)));
  }
  assert.ok(hidden >= 1 && kept >= 1, `hidden ${hidden}, kept ${kept}`);
});

test('hideIdleAdds keeps every Add while a side-effect card is visible, and leaves other players\' decisions alone', async () => {
  const ps = await states();
  const x = ps.find(({ s, actor }) => { const n = nodeOf(s); return idleAddFilter(s.g, actor, n.choice, all(n.choice.options.length)).length < n.choice.options.length; });
  assert.ok(x, 'no idle Add in the sample');
  const g = clone(x!.s.g);
  const opp = Object.values(g.objects).find(o => o.controller !== x!.actor && o.zone === 'base' && !o.faceDown)
    ?? Object.values(g.objects).find(o => o.controller !== x!.actor && o.zone === 'legendZone')!;
  opp.cardId = 'ven-114-166';   // Kharox: banishing your own trash cards denies it
  const n = factor(x!.s.g)!;
  assert.equal(idleAddFilter(g, x!.actor, n.choice, all(n.choice.options.length)).length, n.choice.options.length);
  // the other player's view / an in-step sub-choice: unchanged
  assert.equal(idleAddFilter(x!.s.g, (1 - x!.actor) as PlayerId, n.choice, all(n.choice.options.length)).length, n.choice.options.length);
});

// ---------------------------------------------------------------- dedupOptions

function summary(g: GameState, node: ReturnType<typeof factor> | null): string {
  const objs: string[] = [];
  for (const id in g.objects) {
    const o = g.objects[id];
    if (o.zone === 'mainDeck' || o.zone === 'runeDeck') continue;
    objs.push(JSON.stringify([o.cardId, o.owner, o.controller, o.zone, o.battlefieldIndex ?? null, o.exhausted, o.faceDown, o.damage, o.counters,
      o.attachedTo ? g.objects[o.attachedTo]?.cardId : null, !!o.stunned, o.combatRole ?? null, o.modifiers.length]));
  }
  const pl = g.players.map(p => [p.points, p.pool, p.poolRestricted.map(r => [r.kind, r.amount, r.only]), p.xp, p.mainDeck.length, p.hand.length]);
  const ch = g.chain.map(c => [c.label, c.targets.map(t => t.map(x => g.objects[x]?.cardId).sort())]);
  const pd = g.pending ? [g.pending.kind, g.pending.player, g.pending.prompt.replace(/o\d+/g, ''), (g.pending.options ?? []).map(o => o.label).sort()] : null;
  return JSON.stringify([objs.sort(), pl, ch, pd, node ? node.choice.options.map(o => o.label).sort() : null, g.winner, g.turn, g.phase]);
}

test('dedupOptions: every removed option has a kept twin that leads to the same visible game; never empties; deterministic', async () => {
  const ps = await states();
  const on = new FactoredEnv({}, { ...EPYC2, dedupOptions: true }), off = new FactoredEnv({}, EPYC2);
  let fired = 0, removed = 0;
  for (const { s, actor } of ps) {
    const a = off.choices({ ...s, node: null }, actor) as Choices & { map: number[]; node: NonNullable<ReturnType<typeof factor>> };
    const b = on.choices({ ...s, node: null }, actor) as typeof a;
    assert.ok(b.n >= 1);
    assert.deepEqual(on.choices({ ...s, node: null }, actor).keys, b.keys, 'not deterministic');
    if (b.n === a.n) continue;
    fired++;
    const lab = (i: number) => a.node.choice.options[i].label.split(', ').sort().join(', ');
    const res = (i: number) => { try { const r = off.step({ ...s, node: a.node }, a.map.indexOf(i), a); return summary(r.g, r.node); } catch (e) { if (e instanceof RollbackError) return 'rollback'; throw e; } };
    for (const j of a.map) {
      if (b.map.includes(j)) continue;
      removed++;
      const twins = b.map.filter(i => lab(i) === lab(j));
      assert.ok(twins.length, `no kept twin for ${lab(j)}`);
      const rj = res(j);
      assert.ok(twins.some(i => res(i) === rj), `removed option ${lab(j)} differs from its kept twins`);
    }
  }
  assert.ok(fired >= 5 && removed >= 5, `fired ${fired}, removed ${removed}`);
});

/** A collected decision where dedup merges two options of the given action type. */
async function merged(type: string) {
  for (const x of await states()) {
    const n = nodeOf(x.s);
    const map = all(n.choice.options.length);
    const k = dedupFilter(x.s.g, x.actor, n.choice, map);
    const gone = map.filter(i => !k.includes(i) && n.choice.options[i].action?.type === type);
    if (gone.length) {
      const j = gone[0], aj = n.choice.options[j].action!;
      const twin = k.find(i => { const ai = n.choice.options[i].action!; return ai?.type === type && n.choice.options[i].label === n.choice.options[j].label; })!;
      return { ...x, n, map, j, twin, objJ: (aj as { obj: string }).obj, objT: (n.choice.options[twin].action as { obj: string }).obj };
    }
  }
  return null;
}

test('dedupOptions: copies in hand merge to the lowest id, but not when one is revealed, marked, referenced, or hidden from the actor', async () => {
  const m = await merged('playCard');
  assert.ok(m, 'no two copies of a card in hand in the sample');
  const { s, actor, n, map, j, twin, objJ, objT } = m!;
  assert.ok(Number(objT.slice(1)) < Number(objJ.slice(1)), 'kept copy is not the lowest id');
  const keeps = (g: GameState, who = actor) => { const k = dedupFilter(g, who, n.choice, map); return k.includes(j) && k.includes(twin); };
  assert.ok(!keeps(s.g));
  let g = clone(s.g); g.ex.revealed = [...g.ex.revealed, objJ];
  assert.ok(keeps(g), 'a revealed copy is not the same as a hidden one');
  g = clone(s.g); g.objects[objJ].counters = { ...g.objects[objJ].counters, buff: 1 };
  assert.ok(keeps(g), 'counters differ');
  g = clone(s.g); g.ex.delayed = [...g.ex.delayed, { id: 'd1', controller: actor, source: null, key: 'x', data: { obj: objJ }, expires: 'endOfTurn', turn: g.turn }];
  assert.ok(keeps(g), 'a delayed effect names one copy');
  g = clone(s.g); g.ex.memo = { ...g.ex.memo, [`${objT}#0:seen`]: true };
  assert.ok(keeps(g), 'per-object memory differs');
  // the same memory on both copies: still the same card
  g = clone(s.g); g.ex.memo = { ...g.ex.memo, [`${objT}#${g.objects[objT].epoch ?? 0}:seen`]: true, [`${objJ}#${g.objects[objJ].epoch ?? 0}:seen`]: true };
  assert.ok(!keeps(g));
  // the hand is hidden from the other player: nothing is merged in their view
  assert.ok(keeps(s.g, (1 - actor) as PlayerId));
});

test('dedupOptions: an earlier answer of the actor in the play in progress tells copies apart; another player\'s does not count', async () => {
  const m = await merged('playCard');
  const { s, actor, n, map, j, twin, objJ } = m!;
  const keeps = (g: GameState) => { const k = dedupFilter(g, actor, n.choice, map); return k.includes(j) && k.includes(twin); };
  const base = clone(s.g);
  let g = clone(s.g); g.ex.unit = { base, actions: [{ type: 'choose', player: actor, optionIds: [objJ] }] };
  assert.ok(keeps(g));
  g = clone(s.g); g.ex.unit = { base, actions: [{ type: 'choose', player: (1 - actor) as PlayerId, optionIds: [objJ] }] };
  assert.ok(!keeps(g));
});

test('dedupOptions: a whole game with every filter on completes, and every decision keeps at least one option', async () => {
  const env = new FactoredEnv({}, { ...EPYC2, autoAcceptFree: true, hideIdleAdds: true, dedupOptions: true });
  for (const [decks, seed] of [[[MORDE, VEX], 31], [[AZIR, REK], 32]] as [[NamedDeck, NamedDeck], number][]) {
    const { r, spy } = await play(env, decks, seed, true);
    assert.notEqual(r.status, 'error', r.error ?? '');   // (playGame reports an empty option list as an error)
    assert.ok(spy.seen.length > 20 && r.turns >= 3);
  }
});
