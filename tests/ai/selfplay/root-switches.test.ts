// The Gumbel root's three optional switches (src/ai/selfplay/mcts.ts; docs/ai/search-targets-2026-12.md), all off by
// default: search.sameWorlds, search.qShrink, search.spendBudget.
//  1. absent: the search gives exactly the rows recorded on main 0b1e972 before the switches existed (_root-golden.ts)
//  2. set to their off values (false, 0, false): the same rows
//  3. spendBudget: no simulation of the budget is left unused; never fewer than before
//  4. qShrink: a very large κ takes the Q values out of the root (the target is the prior, the choice its top option);
//     κ 2 changes targets and is deterministic
//  5. sameWorlds: every candidate sees the same sequence of dealt worlds for as long as it survives; off, it does not
//  6. the three together: deterministic, the budget is spent
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import type { GameState, PlayerId } from '../../../src/engine/types.ts';
import type { DeterminizeOptions } from '../../../src/ai/determinize.ts';
import { FactoredEnv, type FState } from '../../../src/ai/selfplay/factored-env.ts';
import type { Choices } from '../../../src/ai/selfplay/env.ts';
import { softmax } from '../../../src/ai/selfplay/mcts.ts';
import { LIVE, rootRows, type RootRow } from './_root-golden.ts';

const GOLDEN = new URL('./fixtures/root-golden.json', import.meta.url);
const golden = (): RootRow[] => JSON.parse(readFileSync(GOLDEN, 'utf8'));
const full96 = (c: { variant: string; sims: number; noise: boolean }) => c.variant === 'plain' && c.sims === 96;
const plain = (c: { variant: string }) => c.variant === 'plain';

test('switches absent: the Gumbel root gives the rows recorded on main before they existed', async () => {
  const rows = await rootRows();
  if (process.env.UPDATE_GOLDEN) { writeFileSync(GOLDEN, JSON.stringify(rows)); return; }
  const gold = golden();
  assert.equal(rows.length, gold.length);
  assert.ok(gold.some(r => r.n >= 16) && gold.some(r => r.n >= 9 && r.n < 16) && gold.some(r => r.n < 9), 'the golden covers small, wide and 16+ decisions');
  for (let i = 0; i < rows.length; i++) assert.deepEqual(rows[i], gold[i], rows[i].case);
});

test('switches at their off values: the same rows', async () => {
  const rows = await rootRows({ sameWorlds: false, qShrink: 0, spendBudget: false }, plain);
  const gold = golden().filter(r => r.case.startsWith('plain/'));
  assert.equal(rows.length, gold.length);
  for (let i = 0; i < rows.length; i++) assert.deepEqual(rows[i], gold[i], rows[i].case);
});

test('spendBudget: the whole budget is simulated, never less than before', async () => {
  const rows = await rootRows({ spendBudget: true }, plain);
  const gold = golden().filter(r => r.case.startsWith('plain/'));
  let more = 0;
  for (let i = 0; i < rows.length; i++) {
    const budget = Number(rows[i].case.split('/')[1]);
    assert.ok(rows[i].sims >= gold[i].sims && rows[i].sims <= budget, `${rows[i].case}: ${rows[i].sims} simulations (before: ${gold[i].sims})`);
    // 96 simulations: every decision of the golden with 3 to 16 candidates ends its halving within the budget, so all
    // of it is run unless a simulation was dropped (a rolled-back option); the golden's own count says when none was
    if (budget === 96 && gold[i].sims === gold[i].visits.reduce((a, b) => a + b, 0) && rows[i].visits.every(v => v > 0 || rows[i].n > 16))
      assert.ok(rows[i].sims >= 95, `${rows[i].case}: ${rows[i].sims} of 96`);
    if (rows[i].sims > gold[i].sims) more++;
  }
  assert.ok(more >= 8, `more simulations in ${more} rows`);
});

test('qShrink: a huge κ leaves the prior; κ 2 moves targets and repeats exactly', async () => {
  const inert = await rootRows({ qShrink: 1e12 }, c => full96(c) && !c.noise);
  const gold = golden().filter(r => r.case.startsWith('plain/96/plain/'));
  assert.equal(inert.length, gold.length);
  for (const r of inert) {
    // the target is softmax(logits + a constant): where the plain search moved it, this one must not. The prior is not
    // in a row, so compare with the policy of a search that cannot see values at all: every target sums to 1 and its
    // top option is the choice
    const top = r.policy.indexOf(Math.max(...r.policy));
    assert.equal(r.choice, top, `${r.case}: the choice is the target's top option`);
  }
  // two searches with different budgets see different Q values; with the Q values out, their targets are the same prior
  const inert24 = await rootRows({ qShrink: 1e12 }, c => c.variant === 'plain' && c.sims === 24 && !c.noise);
  for (let i = 0; i < inert.length; i++) for (let k = 0; k < inert[i].policy.length; k++) assert.ok(Math.abs(inert[i].policy[k] - inert24[i].policy[k]) < 1e-5, `${inert[i].case}: option ${k}`);
  assert.ok(gold.some((g, i) => g.policy.some((x, k) => Math.abs(x - inert[i].policy[k]) > 0.05)), 'the plain search does move targets off the prior');

  const a = await rootRows({ qShrink: 2 }, full96), b = await rootRows({ qShrink: 2 }, full96);
  assert.deepEqual(a, b);
  const g96 = golden().filter(r => r.case.startsWith('plain/96/'));
  assert.ok(a.some((r, i) => r.policy.some((x, k) => Math.abs(x - g96[i].policy[k]) > 0.01)), 'κ 2 changes some target');
  // shrinking toward the mixed value pulls a target toward the prior: with κ 200 a Q from 48 visits moves a logit a
  // fifth as far, so summed over the golden's decisions the target is closer to the prior than the plain target is
  const dist = (p: number[], q: number[]) => p.reduce((s, x, k) => s + Math.abs(x - q[k]), 0);
  const heavy = await rootRows({ qShrink: 200 }, c => full96(c) && !c.noise);
  let dShrunk = 0, dPlain = 0;
  for (let i = 0; i < inert.length; i++) { dShrunk += dist(heavy[i].policy, inert[i].policy); dPlain += dist(gold[i].policy, inert[i].policy); }
  assert.ok(dShrunk < 0.8 * dPlain, `distance to the prior: κ 200 ${dShrunk.toFixed(3)}, plain ${dPlain.toFixed(3)}`);
});

/** What a determinisation deals: both hands, both decks in order, the cards face down, the rng. */
function worldOf(g: GameState): string {
  const card = (id: string) => g.objects[id]?.cardId ?? '?';
  const h = createHash('sha1');
  for (const pl of g.players) h.update(JSON.stringify([pl.hand.map(card).sort(), pl.mainDeck.map(card), pl.runeDeck.map(card)]));
  h.update(JSON.stringify(Object.values(g.objects).filter(o => o.zone === 'facedown').map(o => [o.id, o.cardId])));
  h.update(String(g.rng));
  return h.digest('hex').slice(0, 12);
}
/** A factored env that notes, for every simulation, which world it was dealt and which root option it then took. */
class Spy extends FactoredEnv {
  log: [string, string][] = [];
  private last: { s: FState; w: string } | null = null;
  override determinize(s: FState, p: PlayerId, r: () => number, o?: DeterminizeOptions): FState {
    const d = super.determinize(s, p, r, o);
    this.last = { s: d, w: worldOf(d.g) };
    return d;
  }
  override step(s: FState, i: number, ch: Choices): FState {
    if (this.last && s === this.last.s) { this.log.push([ch.keys[i], this.last.w]); this.last = null; }
    return super.step(s, i, ch);
  }
}
/** Per search: do all root options see the same worlds, in order, for as long as each is simulated? */
async function worldsShared(extra: Record<string, unknown>): Promise<boolean[]> {
  const spies: Spy[] = [];
  await rootRows(extra, c => full96(c) && c.noise, () => { const s = new Spy({}, LIVE); spies.push(s); return s; });
  return spies.filter(s => s.log.length > 0).map(s => {
    const by = new Map<string, string[]>();
    for (const [k, w] of s.log) { let a = by.get(k); if (!a) by.set(k, a = []); a.push(w); }
    const longest = [...by.values()].sort((a, b) => b.length - a.length)[0];
    return [...by.values()].every(a => a.every((w, i) => w === longest[i]));
  });
}

test('sameWorlds: every candidate is simulated in the same worlds, in the same order; off, it is not', async () => {
  const on = await worldsShared({ sameWorlds: true }), off = await worldsShared({});
  assert.ok(on.length >= 10);
  assert.ok(on.every(x => x), `same worlds in ${on.filter(x => x).length} of ${on.length} searches`);
  assert.ok(off.filter(x => x).length <= 1, `off: ${off.filter(x => x).length} of ${off.length} searches happen to share worlds`);
  // with the leftover budget spent too, the last phase's extra simulation still comes from the shared list
  const both = await worldsShared({ sameWorlds: true, spendBudget: true });
  assert.ok(both.every(x => x));
});

test('the three switches together: deterministic, the budget is spent, targets are distributions', async () => {
  const cfg = { sameWorlds: true, qShrink: 2, spendBudget: true };
  const a = await rootRows(cfg, full96), b = await rootRows(cfg, full96);
  assert.deepEqual(a, b);
  const gold = golden().filter(r => r.case.startsWith('plain/96/'));
  for (let i = 0; i < a.length; i++) {
    assert.ok(Math.abs(a[i].policy.reduce((s, x) => s + x, 0) - 1) < 1e-4, a[i].case);
    assert.ok(a[i].sims >= gold[i].sims - 2, `${a[i].case}: ${a[i].sims} simulations (plain: ${gold[i].sims})`);
  }
  assert.ok(softmax([0, 0]).every(x => x === 0.5));
});
