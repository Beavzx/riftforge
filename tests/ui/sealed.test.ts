// SEALED (user 2026-11-28): 6 Radiance packs (official distribution), a sealed deck built from them (no legend / no champion /
// blank battlefields allowed, 25+ cards, up to 3 domains, no copy limits) is legal and plays a full game vs the bot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildDb } from '../../src/ui/cards.ts';
import { openPacks, autoBuild, poolProblems, runesFor, BLANK_BF, type SealedPool } from '../../src/ui/sealed.ts';
import { tournamentDecks } from '../../src/ui/decks.ts';
import { validateDeck } from '../../src/ui/engine.ts';
import { LocalSession } from '../../src/net/session.ts';
import { checkInvariants } from '../fixtures/invariants.ts';

const db = buildDb(JSON.parse(readFileSync(new URL('../../data/cards.json', import.meta.url), 'utf8')));

test('Radiance packs: 14 cards — 7 C, 3 U, a foil, 2 Rare-or-better, 1 rune; seeded', () => {
  const packs = openPacks(db, 42);
  assert.equal(packs.length, 6);
  for (const p of packs) {
    assert.equal(p.length, 14);
    const r = p.map(id => db.byId[id]);
    assert.ok(r.every(c => c && c.set === 'rad'));
    assert.equal(r.slice(0, 7).filter(c => c.rarity === 'Common').length, 7);
    assert.equal(r.slice(7, 10).filter(c => c.rarity === 'Uncommon').length, 3);
    assert.ok(r.slice(11, 13).every(c => c.rarity === 'Rare' || c.rarity === 'Epic'));
    assert.equal(r[13].type, 'Rune');
  }
  assert.deepEqual(openPacks(db, 42), packs, 'same seed, same packs');
});

test('sealed rules: no legend/champion, blank battlefields, 3 domains, 25 cards, duplicates fine; 24 cards or a 4th domain is not', () => {
  for (let seed = 1; seed <= 5; seed++) {
    const pool: SealedPool = { id: 'p', set: 'rad', seed, packs: openPacks(db, seed), at: 0 };
    const d = autoBuild(db, pool);
    const v = validateDeck(d, db.byId);
    assert.deepEqual(poolProblems(d, pool), []);
    if (d.main.length + (d.champion ? 1 : 0) >= 25) assert.ok(v.ok, `seed ${seed}: ${v.errors.join('; ')}`);
  }
  const fury = db.list.filter(c => c.set === 'rad' && c.domains.includes('Fury' as never) && c.domains.length === 1 && c.type === 'Unit' && !c.supertypes.includes('Champion')).map(c => c.id);
  const base = { legend: '', champion: '', main: Array.from({ length: 25 }, (_, i) => fury[i % 3]), runes: runesFor(['Fury']), battlefields: [BLANK_BF, BLANK_BF, BLANK_BF], format: 'sealed' as const, domains: ['Fury'] };
  assert.ok(validateDeck(base, db.byId).ok, validateDeck(base, db.byId).errors.join('; '));
  assert.ok(!validateDeck({ ...base, main: base.main.slice(1) }, db.byId).ok, '24 cards');
  assert.ok(!validateDeck({ ...base, domains: ['Fury', 'Calm', 'Mind', 'Body'] }, db.byId).ok, '4 domains');
});

test('a sealed deck (no legend, no champion, blank battlefields) plays a full game vs the bot; it draws 1 extra card', { timeout: 300_000 }, async () => {
  const fury = db.list.filter(c => c.set === 'rad' && c.domains.length === 1 && (c.domains[0] === 'Fury' || c.domains[0] === 'Body') && c.type === 'Unit' && !c.supertypes.includes('Champion')).map(c => c.id);
  const me = { legend: '', champion: '', main: Array.from({ length: 26 }, (_, i) => fury[i % fury.length]), runes: runesFor(['Fury', 'Body']), battlefields: [BLANK_BF, BLANK_BF, BLANK_BF], format: 'sealed' as const, domains: ['Fury', 'Body'] };
  const bot = tournamentDecks()[0];
  const s = new LocalSession({ seed: 5, cardDb: db.byId, battlefieldSelection: 'random', firstPlayer: 0, players: [{ name: 'Me', deck: me }, { name: 'Bot', deck: bot.deck }] }, 'bot', { botDelay: 0, ai: ['rules', 'rules'], aiSeed: 5 });
  const t0 = Date.now(); let inv: string[] = []; let acting = false;
  await new Promise<void>(res => {
    const iv = setInterval(() => {
      if (!inv.length) inv = checkInvariants(s.state);
      if (s.state.winner !== null || Date.now() - t0 > 240_000) { clearInterval(iv); res(); return; }
      const v = s.view();
      if (!acting && v?.pending?.player === 0) { const a = s.suggest(); if (a) { acting = true; void s.act(a).finally(() => { acting = false; }); } }
    }, 5);
  });
  s.close();
  assert.ok(s.state.log.some(l => /draws 1 extra card \(sealed/.test(l.text)), 'the extra card');
  assert.notEqual(s.state.winner, null, 'the game finished');
  assert.deepEqual(s.errors, []);
  assert.deepEqual(inv, []);
});

test('sealed sort/group: every option keeps every card exactly once (legend view may list a card under several legends)', async () => {
  const { groupCards } = await import('../../src/ui/sealed.ts');
  const packs = openPacks(db, 7); const ids = packs.flat();
  for (const k of ['pack', 'type', 'champion', 'domain', 'cost', 'rarity', 'name'] as const) {
    const g = groupCards(db, ids, k, packs);
    assert.equal(g.reduce((a, x) => a + x.ids.length, 0), ids.length, k);
  }
  const champ = groupCards(db, ids, 'champion');
  assert.ok(!champ.some(g => ['Piltover', 'Zaun', 'Ionia', 'Noxus', 'Demacia'].includes(g.title)), 'regions are not champions');
  const leg = groupCards(db, ids, 'legend');
  for (const id of ids) assert.ok(leg.some(g => g.ids.includes(id)), `${id} appears in the legend view`);
});
