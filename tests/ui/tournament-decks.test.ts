// BOT-DECKS: the 20 built-in tournament decks (src/ui/tournament-decks.gen.ts, packed from data/meta-decks/*.json) load
// exactly as the source lists, pass the engine's deck rules, and each maps to a search-AI plan through the registry lookup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { buildDb } from '../../src/ui/cards';
import { tournamentDecks, allTournamentDecks, pickBotDeck, RANDOM_TOURNAMENT, starterDecks, saveDecks } from '../../src/ui/decks';
import { validateDeck, aiPlanFor } from '../../src/ui/engine';
import { generateTournamentDecks } from '../../tools/tournament-decks';
import { validateDeck as engineValidate } from '../../src/engine/deck';
import { officialBanlist } from '../../src/engine/banlist';

const db = buildDb(JSON.parse(readFileSync('data/cards.json', 'utf8')));
const files = readdirSync('data/meta-decks').filter(f => /^\d+-.*\.json$/.test(f)).sort();
const EXPECT_PLAN: Record<string, string> = { azir: 'azir', vex: 'vex', evelynn: 'evelynn', 'rek-sai': 'reksai', 'kai-sa': 'kaisa', irelia: 'irelia', kennen: 'kennen', ezreal: 'ezreal', sett: 'sett' };

test('the bundled table is up to date with data/meta-decks', () => {
  assert.equal(readFileSync('src/ui/tournament-decks.gen.ts', 'utf8'), generateTournamentDecks(), 'run node --experimental-strip-types tools/tournament-decks.ts');
});

test('all 20 tournament decks load, match the source lists, validate, and map to an AI plan', () => {
  const ts = allTournamentDecks();
  // user 2026-11-28: the app offers one per legend, the best placing
  const best = tournamentDecks();
  assert.equal(best.length, 9); assert.equal(new Set(best.map(d => d.deck.legend)).size, 9);
  for (const d of best) assert.ok(!ts.some(x => x.deck.legend === d.deck.legend && Number(/#(\d+)/.exec(x.name)![1]) < Number(/#(\d+)/.exec(d.name)![1])), `${d.name} is that legend's best placing`);
  assert.equal(ts.length, 20);
  assert.equal(files.length, 20);
  const plans = new Set<string>();
  ts.forEach((t, i) => {
    const src = JSON.parse(readFileSync(`data/meta-decks/${files[i]}`, 'utf8'));
    assert.deepEqual(t.deck, { ...src.deck, sideboard: src.deck.sideboard ?? [] }, files[i]);
    for (const [id, key] of Object.entries(src.printings as Record<string, string>)) assert.equal(t.printings?.[id] ?? id, key, `${files[i]} printing ${id}`);
    assert.ok(t.starter && t.tournament, 'read-only built-in');
    assert.match(t.name, new RegExp(`^Bologna #${src.placing} — .+ \\(${src.player.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)$`));
    const v = validateDeck(t.deck, db.byId);
    assert.ok(v.ok, `${t.name}: ${v.errors.join('; ')}`);
    // also legal with "Enforce banlist" on and under tournament rules (post-ban lists)
    const strict = engineValidate(t.deck, db.byId, { banlist: officialBanlist('standard'), tournament: true });
    assert.deepEqual(strict.map(p => p.message), [], `${t.name} (banlist/tournament)`);
    const plan = aiPlanFor(t.deck, db.byId);
    const want = EXPECT_PLAN[files[i].replace(/^\d+-|\.json$/g, '')];
    assert.equal(plan, want, `${t.name} -> plan ${plan}`);
    plans.add(plan!);
  });
  assert.equal(plans.size, 9, 'every plan is exercised by at least one tournament deck');
  assert.equal(new Set(ts.map(t => t.id)).size, 20, 'unique ids');
});

test('starter decks have no AI plan; tournament decks are never written to storage', () => {
  for (const s of starterDecks(db, 39)) assert.equal(aiPlanFor(s.deck, db.byId), null, s.name);
  const g = globalThis as { localStorage?: unknown }; const saved = g.localStorage;
  const mem = new Map<string, string>();
  g.localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
  try {
    const t = tournamentDecks()[0];
    saveDecks([t, { ...t, id: 'mine', starter: undefined, tournament: undefined }]);
    assert.deepEqual(JSON.parse(mem.get('riftforge.decks.v1')!).map((d: { id: string }) => d.id), ['mine']);
  } finally { g.localStorage = saved; }
});

test('Random tournament deck picks only planned tournament decks; a specific choice is honoured', () => {
  const st = starterDecks(db, 39); const ts = tournamentDecks();
  const all = [...st, ...ts];
  const has = (d: typeof all[number]) => !!aiPlanFor(d.deck, db.byId);
  const seen = new Set<string>();
  for (let i = 0; i < 200; i++) { const d = pickBotDeck(RANDOM_TOURNAMENT, all, has)!; assert.ok(d.tournament && has(d)); seen.add(d.id); }
  assert.ok(seen.size >= 8, `spread over the ${ts.length} decks (${seen.size})`);
  assert.equal(pickBotDeck(RANDOM_TOURNAMENT, all, has, () => 0)!.id, ts[0].id);
  assert.equal(pickBotDeck(RANDOM_TOURNAMENT, all, has, () => 0.9999)!.id, ts[ts.length - 1].id);
  assert.equal(pickBotDeck(st[1].id, all, has)!.id, st[1].id);
  assert.ok(pickBotDeck('gone', all, has)!.tournament, 'an unknown choice falls back to a random tournament deck');
  assert.equal(pickBotDeck(RANDOM_TOURNAMENT, st, has)!.starter, true, 'no tournament decks: any deck');
});
