// LOOK-FIX: a player who looks at / reveals cards from a Main Deck sees all of them — in the chooser (Decision.data.seen,
// qualifying ones selectable, the rest with a reason), in their view while the look lasts, and in a summary when it
// ends (private log line + LookSummary; a public one for reveals). The opponent sees revealed cards only.
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { game, mana, stack, play, drive, none, objOpt, zoneOf, assert, pendingIs, noInStep, handCard, act, put, deckBottom } from '../cards/B7/_util.ts';
import { applyAction, getLegalActions, getView } from '../../src/engine/game.ts';
import { checkLookSeen, checkViewIds } from '../fixtures/invariants.ts';
import type { GameState, LogEntry, ObjId, PlayerId, PlayerView, SeenCard } from '../../src/engine/types.ts';

const seenOf = (g: GameState) => (g.pending!.data?.seen as SeenCard[] | undefined) ?? [];
const lookEntries = (log: LogEntry[]) => log.filter(e => e.look || e.to !== undefined);
const lastLook = (log: LogEntry[]) => [...log].reverse().find(e => /looked at|revealed:/.test(e.text) || e.look);

function viewsOk(g: GameState, prev?: PlayerView[]): PlayerView[] {
  const vs = ([0, 1] as PlayerId[]).map(p => getView(g, p));
  for (const p of [0, 1] as PlayerId[]) assert.deepEqual(checkViewIds(g, p, vs[p], undefined, prev?.[p]), [], `view p${p}`);
  assert.deepEqual(checkLookSeen(g), []);
  return vs;
}

test('LOOK-FIX Trifarian Captain: 1 of 4 qualifies — the chooser shows all 4 in deck order, 3 dimmed with reasons', () => {
  let g = game(); mana(g, 0, 2, 'Order');
  const [big, gem, s1, s2] = stack(g, 0, 't-u4', 'sfd-007-221', 'ogn-083-298', 'ogn-114-298');
  g = play(g, 0, 'rad-129-167', { dest: 'base' }).g;
  pendingIs(g, 'chooseCards', 0);
  assert.deepEqual(g.pending!.options!.map(o => o.objIds![0]), [gem], 'only Gem Jammer is offered');
  const seen = seenOf(g);
  assert.deepEqual(seen.map(c => c.id), [big, gem, s1, s2], 'every looked-at card, top first');
  assert.deepEqual(seen.map(c => c.selectable), [false, true, false, false]);
  assert.equal(seen[0].reason, 'Energy cost 4 > 3');
  assert.match(seen[2].reason!, /spell, not a unit or gear/);
  assert.equal(seen[1].reason, undefined);
  assert.equal(g.pending!.prompt, 'Choose a unit or gear costing ≤ 3 Energy and ≤ 1 Power to draw — 1 of 4 qualifies');
  assert.equal(g.pending!.min, 0, 'optional ("you may")');

  // visibility while the look lasts: the looker sees all 4 identities, the opponent none of them
  const prev = viewsOk(g);
  const [v0, v1] = prev;
  assert.deepEqual([big, gem, s1, s2].map(id => v0.state.objects[id]?.cardId), ['t-u4', 'sfd-007-221', 'ogn-083-298', 'ogn-114-298']);
  for (const id of [big, gem, s1, s2]) assert.equal(v1.state.objects[id], undefined, `opponent must not see ${id}`);
  assert.deepEqual((v0.pending!.data!.seen as SeenCard[]).map(c => c.id), [big, gem, s1, s2], 'the seen list reaches the looker');
  assert.equal(v1.pending!.data, undefined, 'the opponent gets only a summary of the decision');
  assert.deepEqual(v0.state.players[0].mainDeck.slice(0, 4), [big, gem, s1, s2], 'the looked-at cards lead the deck in the looker\'s view');

  // draw Gem Jammer; the rest is recycled and hidden again (re-aliased)
  g = drive(g, objOpt(gem));
  assert.equal(zoneOf(g, gem), 'hand');
  assert.deepEqual(deckBottom(g, 0, 3).sort(), ['ogn-083-298', 'ogn-114-298', 't-u4']);
  const after = viewsOk(g, prev);
  for (const id of [big, s1, s2]) assert.equal(after[0].state.objects[id], undefined, `${id} is hidden again for the looker after the look`);
  assert.equal(g.ex.looks, undefined, 'the look ended with the resolution');

  // log: the looker reads what they saw and where it went; the opponent a public line only
  const e0 = lastLook(after[0].state.log)!, e1 = lastLook(after[1].state.log)!;
  assert.match(e0.text, /^You looked at: Trifarian|^You looked at: /);
  assert.match(e0.text, /to hand: Gem Jammer/);
  assert.match(e0.text, /recycled: /);
  assert.equal(e0.look?.asked, true);
  assert.equal(e1.text, 'Alice looked at the top 4 cards of their Main Deck');
  assert.equal(e1.look, undefined);
  assert.ok(!JSON.stringify(after[1].state.log).includes('Consult the Past'), 'no looked-at card name reaches the opponent');
});

test('LOOK-FIX Trifarian Captain: 0 of 4 qualifies — no decision, a private look summary (panel + log line) for the looker', () => {
  let g = game(); mana(g, 0, 2, 'Order');
  const ids = stack(g, 0, 't-u4', 't-u5', 'ogn-083-298', 'ogn-114-298');
  const id = handCard(g, 0, 'rad-129-167');
  let r = applyAction(g, { type: 'playCard', player: 0, obj: id, destination: 'base' });
  const events = [...r.events];
  g = r.state;
  for (let i = 0; i < 20 && g.pending && !g.pending.inStep && g.pending.kind !== 'mainAction'; i++) {
    r = applyAction(g, { type: 'pass', player: g.pending.player }); events.push(...r.events); g = r.state;
  }
  noInStep(g);
  for (const x of ids) assert.equal(zoneOf(g, x), 'mainDeck');
  assert.deepEqual(deckBottom(g, 0, 4).sort(), ['ogn-083-298', 'ogn-114-298', 't-u4', 't-u5'], 'all recycled');
  const ev = events.find(e => e.type === 'lookEnded');
  assert.ok(ev, 'a lookEnded event');
  assert.equal(ev!.private, true);
  assert.equal(ev!.player, 0);
  assert.equal((ev!.look as { none: boolean }).none, true);
  assert.ok(events.some(e => e.type === 'lookedAt' && (e.objs as ObjId[]).length === 4));

  const v0 = getView(g, 0), v1 = getView(g, 1);
  const e0 = lastLook(v0.state.log)!, e1 = lastLook(v1.state.log)!;
  const names = ['t-u4', 't-u5', 'ogn-083-298', 'ogn-114-298'].map(c => g.cards[c].name).join(', ');
  assert.equal(e0.text, `You looked at: ${names} — none could be chosen; recycled: ${names}`);
  assert.deepEqual(e0.look?.cards.map(c => c.cardId), ['t-u4', 't-u5', 'ogn-083-298', 'ogn-114-298']);
  assert.ok(e0.look && !e0.look.asked && e0.look.none && !e0.look.reveal, 'not asked: the UI shows the panel');
  assert.equal(e1.text, 'Alice looked at the top 4 cards of their Main Deck');
  assert.equal(e1.look, undefined);
  assert.equal((e1 as { privateText?: string }).privateText, undefined, 'the private text never reaches the opponent');
  assert.equal((e0 as { privateText?: string }).privateText, undefined);
  for (const p of [0, 1] as PlayerId[]) assert.deepEqual(checkViewIds(g, p), []);
  assert.equal(lookEntries(v1.state.log).filter(e => e.look).length, 0);
});

test('LOOK-FIX Void Rush (reveal): both players see the revealed cards; the unaffordable one is dimmed with its reason', () => {
  let g = game(); mana(g, 0, 3, 'Fury');
  const [c, d] = stack(g, 0, 't-u4', 't-u3');
  g = play(g, 0, 'sfd-188-221').g;
  pendingIs(g, 'chooseCards', 0);
  const seen = seenOf(g);
  assert.deepEqual(seen.map(x => [x.id, x.selectable]), [[c, false], [d, true]]);
  assert.match(seen[0].reason!, /can’t pay/);
  assert.match(g.pending!.prompt, /— 1 of 2 qualifies$/);
  const [v0, v1] = viewsOk(g);
  for (const v of [v0, v1]) assert.deepEqual([c, d].map(id => v.state.objects[id]?.cardId), ['t-u4', 't-u3'], `p${v.you} sees the revealed cards`);
  g = drive(g, none);
  assert.equal(zoneOf(g, c), 'hand'); assert.equal(zoneOf(g, d), 'hand');
  const e1 = lastLook(getView(g, 1).state.log)!;
  assert.ok(e1.look?.reveal, 'a public reveal summary');
  assert.match(e1.text, /^Alice revealed: .* — to hand: /);
  assert.deepEqual(e1.look!.cards.map(x => x.cardId), ['t-u4', 't-u3']);
});

test('LOOK-FIX: a private look (Called Shot) never names the drawn card to the opponent', () => {
  let g = game(); mana(g, 0, 1, 'Chaos');
  const [a] = stack(g, 0, 't-tank', 't-ganker');
  g = play(g, 0, 'sfd-122-221', {}).g;
  pendingIs(g, 'chooseCards', 0);
  assert.equal(seenOf(g).length, 2);
  g = drive(g, objOpt(a));
  const l1 = JSON.stringify(getView(g, 1).state.log), l0 = JSON.stringify(getView(g, 0).state.log);
  assert.ok(!l1.includes(g.cards['t-tank'].name), 'opponent log does not name the drawn card');
  assert.ok(l1.includes('Alice draws a card'));
  assert.ok(l0.includes(`You draw ${g.cards['t-tank'].name}`));
});

test('LOOK-FIX Baited Hook (lookPick with a Might check) carries data.seen with reasons', () => {
  // Baited Hook: kill a friendly unit (Might 2), look at 5: units with Might <= 3
  let g = game(); mana(g, 0, 2, 'Order');
  const hook = put(g, 0, 'ogn-242-298', 'base');
  put(g, 0, 't-u2', 'base');
  const top = stack(g, 0, 't-u4', 't-u2', 'ogn-083-298', 't-u3', 't-u5');
  g = act(g, { type: 'activate', player: 0, obj: hook, abilityIndex: 0 });
  g = drive(g);
  pendingIs(g, 'chooseCards', 0);
  const seen = seenOf(g);
  assert.deepEqual(seen.map(c => c.id), top);
  assert.deepEqual(seen.filter(c => c.selectable).map(c => c.id), [top[1], top[3]]);
  assert.equal(seen[0].reason, 'Might 4 > 3');
  assert.match(seen[2].reason!, /spell, not a unit/);
  viewsOk(g);
});

test('LOOK-FIX redaction sweep: every look / reveal card through every step keeps checkViewIds and the seen rule', () => {
  const real = JSON.parse(readFileSync(new URL('../../data/cards.json', import.meta.url), 'utf8')) as Record<string, { type: string; text: string; domains: string[] }>;
  const ids = Object.keys(real).filter(id => /(look at|reveal) the top/i.test(real[id].text) && (real[id].type === 'Spell' || real[id].type === 'Unit') && !/-a$|\*/.test(id));
  let played = 0, looked = 0, seenDecisions = 0;
  for (const id of ids) {
    let g = game();
    const dom = (real[id].domains[0] ?? 'Fury') as 'Fury';
    mana(g, 0, 8, (['Fury', 'Calm', 'Mind', 'Body', 'Chaos', 'Order'].includes(dom) ? dom : 'Fury') as 'Fury');
    stack(g, 0, 't-u4', 'sfd-007-221', 'ogn-083-298', 'ogn-242-298', 't-u1');
    let obj: ObjId;
    try { obj = handCard(g, 0, id); } catch { continue; }
    const a = getLegalActions(g, 0).find(x => x.type === 'playCard' && x.obj === obj);
    if (!a) continue;
    played++;
    let prev = ([0, 1] as PlayerId[]).map(p => getView(g, p));
    try { g = act(g, a); } catch { continue; }
    for (let step = 0; step < 30 && g.pending && g.pending.kind !== 'mainAction'; step++) {
      if (g.ex.looks?.length) looked++;
      if (g.pending.data?.seen) seenDecisions++;
      const vs = ([0, 1] as PlayerId[]).map(p => getView(g, p));
      for (const p of [0, 1] as PlayerId[]) assert.deepEqual(checkViewIds(g, p, vs[p], undefined, prev[p]), [], `${id} step ${step} view p${p}`);
      assert.deepEqual(checkLookSeen(g), [], `${id} step ${step}`);
      prev = vs;
      const p = g.pending.player;
      const legal = getLegalActions(g, p);
      const pick = legal.find(x => x.type === 'pass') ?? legal.find(x => x.type === 'choose' && x.optionIds.length > 0) ?? legal[0];
      if (!pick) break;
      g = act(g, pick);
    }
    assert.equal(g.ex.looks, undefined, `${id}: no look left open`);
  }
  if (process.env.LOOK_DEBUG) console.log({ candidates: ids.length, played, looked, seenDecisions });
  assert.ok(played >= 10, `played ${played} look/reveal cards`);
  assert.ok(looked >= 5 && seenDecisions >= 5, `looks ${looked}, decisions with seen ${seenDecisions}`);
});
