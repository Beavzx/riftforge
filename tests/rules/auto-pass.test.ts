// AUTO-PASS (engine/autopass.ts): hasMeaningfulAction(state, player) — "could this player do anything but pass here, apart
// from resource-only Add activations?". Scenario tests here; the property test against random states is
// tests/rules/auto-pass-property.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { S0, P0, P1, BF_A, BF_B, put as hput, act, setRunes, control, touch, realCard } from '../conformance/harness.ts';
import { place } from '../../src/engine/testkit.ts';
import { hasMeaningfulAction, explainMeaningful, isPassWindow, getLegalActions, validateAction } from '../../src/engine/index.ts';
import { card, activated, when, spell, E, cost } from '../../src/cards/dsl.ts';
import type { CardDef, GameState, ObjId, PlayerId } from '../../src/engine/types.ts';

// test-only cards
const DEFS: CardDef[] = [];
const def = (d: Partial<CardDef> & { id: string; name: string; type: CardDef['type'] }): void => {
  DEFS.push({ supertypes: [], tags: [], domains: ['Fury'], energy: 0, power: 0, might: null, keywords: [], text: '', set: 'ap', rarity: 'Common', ...d } as CardDef);
};
def({ id: 'ap-tapdraw', name: 'AP Reaction Tap', type: 'Gear', energy: 1, text: '[Reaction] [1]: Draw 1.' });
card('ap-tapdraw', '[Reaction] [1]: Draw 1.', [activated('[1]', E.draw(1), { timing: 'reaction' })]);
def({ id: 'ap-runewatch', name: 'AP Rune Watcher', type: 'Unit', energy: 2, might: 2, text: 'When you exhaust a rune, draw 1.' });
card('ap-runewatch', 'When you exhaust a rune, draw 1.', [when('exhaust', (ev, ctx) => ev.player === ctx.controller && typeof ev.obj === 'string' && ctx.g.objects[ev.obj]?.zone === 'runePool', E.draw(1))]);
def({ id: 'ap-big', name: 'AP Big Reaction', type: 'Spell', energy: 0, power: 4, keywords: ['Reaction'], text: '[Reaction]\nDraw 1.' });
card('ap-big', '[Reaction]\nDraw 1.', [spell(E.draw(1))], { keywords: ['Reaction'] });

/** harness put, or the engine testkit for this file's own cards */
type Where = Parameters<typeof hput>[3];
type PutOpts = NonNullable<Parameters<typeof hput>[4]>;
const put = (g: GameState, p: PlayerId, c: string, where: Where = 'base', o: PutOpts = {}): ObjId =>
  c.startsWith('ap-') ? place(g, p, c, where as 'base' | 'hand') : hput(g, p, c, where, o);
const withDefs = (g: GameState) => { for (const d of DEFS) g.cards[d.id] = d; for (const n of ['Battle Mistress', 'sfd-075-221']) { const d = realCard(n); g.cards[d.id] = d; } touch(g); };

/** P1's turn: P1 plays a Reaction "draw 1" and passes, so P0 holds priority on P1's chain item. `setup` builds P0's side first. */
function oppChain(setup: (g: GameState) => void = () => {}): GameState {
  const g = S0({ tp: P1 });
  withDefs(g);
  setup(g);
  const s = put(g, P1, 'cf-drawr', 'hand');
  let x = act(g, { type: 'playCard', player: P1, obj: s });
  x = act(x, { type: 'pass', player: P1 });
  assert.equal(x.pending?.kind, 'chainResponse'); assert.equal(x.pending?.player, P0);
  assert.ok(isPassWindow(x, P0));
  return x;
}
/** P0's showdown at BF_A (P0 moved a unit to an empty, uncontrolled battlefield): P0 has focus. */
function showdown(setup: (g: GameState) => void = () => {}): GameState {
  const g = S0();
  withDefs(g);
  setup(g);
  const mover = put(g, P0, 'cf-v1', 'base');
  const x = act(g, { type: 'move', player: P0, units: [mover], to: BF_A });
  assert.equal(x.pending?.kind, 'showdownAction'); assert.equal(x.pending?.player, P0);
  assert.ok(isPassWindow(x, P0));
  return x;
}
const why = (g: GameState, p: PlayerId = P0) => explainMeaningful(g, p).reason;
const runeAdds = (g: GameState, p: PlayerId = P0) => getLegalActions(g, p).filter(a => a.type === 'activate' && g.objects[a.obj]?.zone === 'runePool');

test('auto-pass: no reaction cards (only normal cards in hand, ready runes) → false', () => {
  const g = oppChain(g => { put(g, P0, 'cf-v1', 'hand'); put(g, P0, 'cf-zapm', 'hand'); put(g, P0, 'cf-zapa', 'hand'); put(g, P0, 'cf-v2', 'base'); });
  assert.ok(runeAdds(g).length > 0, 'rune Adds are legal here');
  assert.equal(hasMeaningfulAction(g, P0), false, why(g));
});

test('auto-pass: an affordable Reaction spell in hand → true', () => {
  const g = oppChain(g => { put(g, P0, 'cf-zapr', 'hand'); put(g, P1, 'cf-v2', 'base'); });
  assert.equal(hasMeaningfulAction(g, P0), true);
  assert.match(why(g), /^play:/);
});

test('auto-pass: an unaffordable Reaction spell → false', () => {
  const g = oppChain(g => { setRunes(g, P0, 1); put(g, P0, 'cf-counterr', 'hand'); });
  assert.equal(validateAction(g, { type: 'playCard', player: P0, obj: g.players[P0].hand[0] }) !== null, true);
  assert.equal(hasMeaningfulAction(g, P0), false, why(g));
});

test('auto-pass: a Reaction spell affordable only with floating Energy → true', () => {
  const g = oppChain(g => { setRunes(g, P0, 0); put(g, P0, 'cf-counterr', 'hand'); });
  assert.equal(hasMeaningfulAction(g, P0), false, 'no runes, no pool: nothing');
  g.players[P0].pool.energy = 2; touch(g);
  assert.equal(hasMeaningfulAction(g, P0), true, why(g));
  g.players[P0].pool.energy = 1; touch(g);
  assert.equal(hasMeaningfulAction(g, P0), false, 'one short');
});

test('auto-pass: a hidden card on the turn it was hidden → false; on a later turn → true (CR 811)', () => {
  const fresh = oppChain(g => { put(g, P0, 'cf-hidzap', { facedown: BF_B, hiddenTurn: g.turn }); put(g, P0, 'cf-v1', BF_B); control(g, BF_B, P0); put(g, P1, 'cf-v1', BF_B); });
  assert.equal(hasMeaningfulAction(fresh, P0), false, why(fresh));
  const later = oppChain(g => { put(g, P0, 'cf-hidzap', { facedown: BF_B, hiddenTurn: g.turn - 1 }); put(g, P0, 'cf-v1', BF_B); control(g, BF_B, P0); put(g, P1, 'cf-v1', BF_B); });
  assert.equal(hasMeaningfulAction(later, P0), true);
  assert.match(why(later), /^play:/);
});

test('auto-pass: an activated Reaction ability on the board → true; unaffordable → false', () => {
  const g = oppChain(g => { put(g, P0, 'ap-tapdraw', 'base'); });
  assert.equal(hasMeaningfulAction(g, P0), true);
  assert.match(why(g), /^activate:/);
  const poor = oppChain(g => { setRunes(g, P0, 0); put(g, P0, 'ap-tapdraw', 'base'); });
  assert.equal(hasMeaningfulAction(poor, P0), false, why(poor));
});

test('auto-pass: only rune taps available and nothing reacts to them → false', () => {
  const g = oppChain(g => { setRunes(g, P0, 3); setRunes(g, P0, 3, 'calm'); g.objects[g.players[P0].runesInPlay[0]].exhausted = true; });
  assert.ok(runeAdds(g).length >= 4);
  assert.equal(hasMeaningfulAction(g, P0), false, why(g));
});

test('auto-pass: a card that triggers on rune exhaust or recycle makes the rune Add meaningful → true', () => {
  const ex = oppChain(g => { put(g, P0, 'ap-runewatch', 'base'); });
  assert.equal(hasMeaningfulAction(ex, P0), true);
  assert.match(why(ex), /^add:.*:950 .*triggered/);
  // the opponent's watcher only reacts to its controller's runes
  const theirs = oppChain(g => { put(g, P1, 'ap-runewatch', 'base'); });
  assert.equal(hasMeaningfulAction(theirs, P0), false, why(theirs));
  // Battle Mistress (real card): "When you recycle a rune, you may exhaust me to play a Gold gear token exhausted."
  const rc = oppChain(g => { put(g, P0, 'Battle Mistress', 'base'); });
  assert.equal(hasMeaningfulAction(rc, P0), true);
  assert.match(why(rc), /^add:.*:951 .*triggered/);
  // exhausted Battle Mistress: its trigger has no cost it could pay... it still triggers ("you may") — engine decides
  const gearWatch = oppChain(g => { put(g, P0, 'sfd-075-221', 'base'); put(g, P0, 'Gold', 'base', { token: true }); });
  assert.equal(hasMeaningfulAction(gearWatch, P0), true, 'a Gold Add is a gear ability: "when you use an activated ability of a gear"');
  assert.match(why(gearWatch), /^add:/);
});

test('auto-pass: Gold (kill this: Add) alone is resource-only → false', () => {
  const g = oppChain(g => { put(g, P0, 'Gold', 'base', { token: true }); put(g, P0, 'Gold', 'base', { token: true }); });
  assert.ok(getLegalActions(g, P0).some(a => a.type === 'activate' && g.objects[a.obj]?.zone === 'base'));
  assert.equal(hasMeaningfulAction(g, P0), false, why(g));
});

test('auto-pass: a play that needs more Adds than auto-pay uses (4 Golds) is found by the pump → true', () => {
  const g = oppChain(g => { setRunes(g, P0, 0); for (let i = 0; i < 4; i++) put(g, P0, 'Gold', 'base', { token: true }); put(g, P0, 'ap-big', 'hand'); });
  assert.equal(validateAction(g, { type: 'playCard', player: P0, obj: g.players[P0].hand[0] }) !== null, true, 'not directly affordable (auto-pay uses at most 3 Adds)');
  assert.equal(hasMeaningfulAction(g, P0), true);
  assert.match(why(g), /^pump:/, 'found after Adds (one Gold killed first leaves the pool + 3 Golds for auto-pay)');
  const three = oppChain(g => { setRunes(g, P0, 0); for (let i = 0; i < 3; i++) put(g, P0, 'Gold', 'base', { token: true }); put(g, P0, 'ap-big', 'hand'); });
  assert.equal(hasMeaningfulAction(three, P0), false, why(three));
});

test('auto-pass: showdown focus — an Action spell → true; Action ability → true; only normal cards → false', () => {
  const act1 = showdown(g => { put(g, P0, 'cf-pumpa', 'hand'); });
  assert.equal(hasMeaningfulAction(act1, P0), true);
  assert.match(why(act1), /^play:/);
  const ab = showdown(g => { put(g, P0, 'cf-ekko', 'base'); });
  assert.equal(hasMeaningfulAction(ab, P0), true);
  assert.match(why(ab), /^activate:/);
  const none = showdown(g => { put(g, P0, 'cf-zapm', 'hand'); put(g, P0, 'cf-v1', 'hand'); });
  assert.equal(hasMeaningfulAction(none, P0), false, why(none));
  // the Action ability is not usable on a chain (Reaction timing needed)
  const chainAb = oppChain(g => { put(g, P0, 'cf-ekko', 'base'); });
  assert.equal(hasMeaningfulAction(chainAb, P0), false, why(chainAb));
});

test('auto-pass: never in the main phase, and false for a player with no window', () => {
  const g = S0();
  assert.equal(g.pending?.kind, 'mainAction');
  assert.equal(isPassWindow(g, P0), false);
  assert.equal(hasMeaningfulAction(g, P0), true, 'main phase: always "meaningful" (never auto-end a turn)');
  assert.equal(hasMeaningfulAction(g, P1), false, 'P1 has no window');
  const c = oppChain();
  assert.equal(hasMeaningfulAction(c, P1), false, 'P1 is not the one deciding');
});

test('auto-pass: an in-step decision is never a pass window', () => {
  const g = S0();
  put(g, P1, 'cf-v1', 'base'); put(g, P1, 'cf-v1', 'base');
  const z = put(g, P0, 'cf-zapr', 'hand');
  const x = act(g, { type: 'playCard', player: P0, obj: z });
  assert.equal(x.pending?.kind, 'chooseTargets');
  assert.equal(isPassWindow(x, P0), false);
  assert.equal(hasMeaningfulAction(x, P0), false, 'no discretionary window (the target choice is asked, never auto-answered)');
});

test('auto-pass: hasMeaningfulAction is pure (input state unchanged)', () => {
  const g = oppChain(g => { put(g, P0, 'Gold', 'base', { token: true }); put(g, P0, 'cf-counterr', 'hand'); setRunes(g, P0, 1); });
  const before = JSON.stringify(g);
  hasMeaningfulAction(g, P0);
  assert.equal(JSON.stringify(g), before);
  void (0 as unknown as ObjId);
});

/** P0's turn: P0 plays a Reaction "draw 1" and passes, so P1 (the guest seat online) holds priority with nothing to play. */
function guestWindow(): GameState {
  const g = S0();
  const s = put(g, P0, 'cf-drawr', 'hand');
  let x = act(g, { type: 'playCard', player: P0, obj: s });
  x = act(x, { type: 'pass', player: P0 });
  assert.equal(x.pending?.player, P1); assert.equal(hasMeaningfulAction(x, P1), false);
  return x;
}

test.skip('(auto-pass disabled by user request) net: the host auto-passes for the guest after the delay; only the guest is told; "stop at every window" is honoured', async () => {
  const { HostSession } = await import('../../src/net/online.ts');
  const { parseMsg } = await import('../../src/net/protocol.ts');
  HostSession.autoPassDelay = [5, 10];
  const run = async (autoPass: boolean[]) => {
    const sent: Record<string, unknown>[] = [];
    const lobby = { ch: { send: (m: Record<string, unknown>) => sent.push(JSON.parse(JSON.stringify(m))) }, me: { cid: 'H' }, state: { code: 'X', match: null }, seen: () => true, recordResult() {}, db: {} };
    const g = guestWindow();
    const host = new HostSession(lobby as never, 'gid', null, ['H', 'G'], ['Alice', 'Bob'], g, undefined, [], autoPass);
    try {
      host.sendStart();
      // the notices ride in the view itself or, with the compact wire format, beside it (`dc`)
      const views = () => sent.filter(m => m.t === 'view').map(m => {
        assert.ok(parseMsg(m), 'view passes the wire check');
        const v = (m.view ?? m.dc ?? {}) as { autoPass?: boolean; autoPassed?: boolean };
        return { autoPass: v.autoPass, autoPassed: v.autoPassed };
      });
      const first = views().at(-1)!;
      const hostView0 = host.view();
      await new Promise(r => setTimeout(r, 80));
      return { first, last: views().at(-1)!, n: host.state.actionCount - g.actionCount, chain: host.state.chain.length, hostView0, hostView1: host.view() };
    } finally { host.close(); }
  };
  const on = await run([true, true]);
  assert.equal(on.first.autoPass, true, 'guest view: the host will pass for you (no prompt)');
  assert.equal(on.n, 1, 'one pass applied');
  assert.equal(on.chain, 0, 'the chain resolved');
  assert.equal(on.last.autoPassed, true, 'the next guest view carries the "Auto-passed" notice');
  assert.ok(!('autoPass' in on.hostView0) && !('autoPassed' in on.hostView1), 'the opponent (host seat) is never told');
  const off = await run([true, false]);
  assert.equal(off.first.autoPass, undefined);
  assert.equal(off.n, 0, 'guest chose "stop at every window": nothing passed');
  // the guest's preference travels in its ready message
  assert.ok(parseMsg({ t: 'ready', cid: 'G', ready: true, autoPass: false }));
  assert.equal(parseMsg({ t: 'ready', cid: 'G', ready: true, autoPass: 'no' }), null);
  HostSession.autoPassDelay = undefined;
});
