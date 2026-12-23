// Blade Dancer (sfd-195-221), Jonathon's ruling of 2026-12-23 (docs/rulings.md): "When you conquer, you may pay [1] to
// ready me" is paid as the trigger goes on the chain, also while the legend is ready. With "Ready me" on the chain she may
// respond with a spell on a friendly unit and use the legend's "exhaust me and pay [A] to ready it"; when "Ready me"
// resolves the legend is ready again. The engine did this already; these tests pin it, and that the line is offered to the
// net under the self-play filters.
import { test } from 'node:test';
import { assert, game, setLegend, put, runes, act, yes, no, pass, choose, db, getLegalActions, readyCount, might, expectPending } from '../B8/b8-util.ts';
import { card, spell, T } from '../../../src/cards/dsl.ts';
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import { TRAINING_FILTERS } from '../../../src/ai/selfplay/nn-evaluator.ts';
import type { CardDef, GameState, ObjId } from '../../../src/engine/types.ts';

db['bd-react-pump'] = { ...(db['b8-react'] as CardDef), id: 'bd-react-pump', name: 'Quick Pump' };
card('bd-react-pump', '[Reaction]', [spell(ctx => { const t = ctx.target(0); if (t) ctx.giveMight(t, 1); }, { targets: [T.unit({ hint: 'help' })] })]);

const chainTexts = (g: GameState) => g.chain.map(c => c.label ?? '');

/** Player 0 conquers battlefield 1 with a ready Blade Dancer, an exhausted unit in base and a Reaction pump in hand. */
function conquered(): { g: GameState; legend: ObjId; tired: ObjId; pump: ObjId } {
  let g = game();
  const legend = setLegend(g, 0, 'sfd-195-221');
  const tired = put(g, 0, 't-u2', 'base', { ready: false });
  const mover = put(g, 0, 't-u2', 'base');
  runes(g, 0, 4);
  const pump = put(g, 0, 'bd-react-pump', 'hand');
  g = act(g, { type: 'move', player: 0, units: [mover], to: 1 });
  while (g.pending?.kind === 'showdownAction') g = pass(g);
  return { g, legend, tired, pump };
}

test('Blade Dancer: the [1] is offered with the legend ready, paid as "Ready me" goes on the chain, and she has priority', () => {
  let { g, legend, pump } = conquered();
  assert.equal(g.objects[legend].exhausted, false);
  expectPending(g, 'optional', /Pay \[1\] to ready Blade Dancer/);
  const before = readyCount(g, 0);
  g = yes(g);
  assert.equal(readyCount(g, 0), before - 1, 'the [1] is paid before anyone can respond');
  assert.deepEqual(chainTexts(g), ['Blade Dancer: Ready me']);
  assert.equal(g.pending!.kind, 'chainResponse');
  assert.equal(g.pending!.player, 0);
  assert.ok(getLegalActions(g, 0).some(a => a.type === 'playCard' && a.obj === pump), 'she may respond with a spell');
});

test('Blade Dancer: a spell on a friendly unit in response, the legend\'s [A], and the legend comes back ready', () => {
  let { g, legend, tired, pump } = conquered();
  g = yes(g);
  const ready = readyCount(g, 0), inPlay = g.players[0].runesInPlay.length;
  g = act(g, { type: 'playCard', player: 0, obj: pump });
  g = choose(g, tired);
  expectPending(g, 'optional', /Exhaust Blade Dancer and pay \[A\]/);
  g = yes(g);
  assert.equal(g.objects[legend].exhausted, true, 'the legend is exhausted for its first ability');
  assert.equal(readyCount(g, 0), ready - 1, '[1] for the spell');
  assert.equal(g.players[0].runesInPlay.length, inPlay - 1, '[A] for the legend: a rune recycled');
  assert.deepEqual(chainTexts(g).filter(t => t.startsWith('Blade Dancer')), ['Blade Dancer: Ready me', 'Blade Dancer: Ready the chosen unit']);
  for (let i = 0; i < 12 && g.pending && g.pending.kind !== 'mainAction'; i++) g = pass(g);
  assert.equal(g.pending!.kind, 'mainAction');
  assert.equal(g.objects[tired].exhausted, false, 'the unit was readied');
  assert.equal(might(g, tired), 3, 'and the spell resolved');
  assert.equal(g.objects[legend].exhausted, false, '"Ready me" resolves last: the legend is ready again');
});

test('Blade Dancer: declining the [1] puts nothing on the chain', () => {
  let { g, legend } = conquered();
  const before = readyCount(g, 0);
  g = no(g);
  assert.equal(readyCount(g, 0), before);
  assert.equal(g.chain.length, 0);
  assert.equal(g.objects[legend].exhausted, false);
});

test('Blade Dancer: the whole line is offered through the factored layer with the self-play filters on', () => {
  const { g, legend, tired } = conquered();
  const env = new FactoredEnv({}, TRAINING_FILTERS);
  // every sequence of player 0's choices, at most 8 deep, until the chain holds both of the legend's abilities
  const done = (s: GameState) => s.objects[legend].exhausted && s.chain.some(c => c.label === 'Blade Dancer: Ready me')
    && s.chain.some(c => c.label === 'Blade Dancer: Ready the chosen unit');
  let found: GameState | null = null, seen = 0;
  const walk = (s: ReturnType<FactoredEnv['root']>, depth: number): void => {
    if (found || ++seen > 4000) return;
    const cur = env.game(s);
    if (done(cur)) { found = cur; return; }
    if (depth === 0 || env.actor(s) !== 0) return;
    const ch = env.choices(s, 0);
    for (let i = 0; i < ch.n && !found; i++) walk(env.step(s, i, ch), depth - 1);
  };
  walk(env.root(g), 8);
  assert.ok(found, `not reachable (${seen} states tried)`);
  let end: GameState = found!;
  for (let i = 0; i < 12 && end.pending && end.pending.kind !== 'mainAction'; i++) end = pass(end);
  assert.equal(end.objects[tired].exhausted, false);
  assert.equal(end.objects[legend].exhausted, false);
});
