// NEURAL-BOT §4.1 view parity: the neural bot encodes the state it rebuilt from its seat's view (stateFromView), never
// the real one. On ~300 decision points of real games, the encoder's output (observation + the factored env's option
// encodings, as the net sees them) on the rebuilt state must equal its output on the real state. A difference means
// stateFromView lost something the encoder reads (fix stateFromView, not the encoder).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createGame, applyAction, getView } from '../../../src/engine/index.ts';
import { chooseAction } from '../../../src/engine/bot.ts';
import type { CardDef, CardId, DeckList, GameState, PlayerId } from '../../../src/engine/types.ts';
import { encodeObservation, type EncodedActions, type Observation } from '../../../src/ai/encode/index.ts';
import { stateFromView } from '../../../src/ai/view.ts';
import { FactoredEnv } from '../../../src/ai/selfplay/factored-env.ts';
import { TRAINING_FILTERS } from '../../../src/ai/selfplay/nn-evaluator.ts';
import { makeRng } from '../../../src/engine/rng.ts';

const db = JSON.parse(readFileSync(new URL('../../../data/cards.json', import.meta.url), 'utf8')) as Record<CardId, CardDef>;
const deckDir = new URL('../../../decks/', import.meta.url);
const decks = readdirSync(deckDir).filter(f => /^home-.*\.json$/.test(f)).sort()
  .map(f => (JSON.parse(readFileSync(new URL(f, deckDir), 'utf8')) as { deck: DeckList }).deck);

function diffArr(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) return -2;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && !(Number.isNaN(a[i]) && Number.isNaN(b[i]))) return i;
  return -1;
}
function compare(o1: Observation, a1: EncodedActions, o2: Observation, a2: EncodedActions): string | null {
  for (const [k, x, y] of [['global', o1.global, o2.global], ['entities', o1.entities, o2.entities], ['cardIdx', o1.cardIdx, o2.cardIdx],
    ['acts', a1.feats, a2.feats], ['ptrIdx', a1.ptrIdx, a2.ptrIdx], ['ptrRole', a1.ptrRole, a2.ptrRole], ['ptrVal', a1.ptrVal, a2.ptrVal]] as const) {
    const d = diffArr(x, y);
    if (d !== -1) return `${k} differs at ${d} (lengths ${x.length}/${y.length})`;
  }
  return a1.n === a2.n ? null : `options ${a1.n} vs ${a2.n}`;
}

test('neural view parity: encoder output on stateFromView(getView) equals the real state (300 decision points, both seats)', () => {
  const env = new FactoredEnv({}, TRAINING_FILTERS);
  const r = makeRng(5);
  let checked = 0, inStep = 0, looks = 0;
  const kinds = new Map<string, number>();
  for (let game = 0; checked < 300 && game < 40; game++) {
    const da = decks[game % decks.length], dbk = decks[(game * 3 + 1) % decks.length];
    let g: GameState = createGame({ seed: 9000 + game, cardDb: db, battlefieldSelection: 'random', players: [{ name: 'A', deck: da }, { name: 'B', deck: dbk }] });
    const info = { decks: [da, dbk], cards: g.cards };
    for (let i = 0; i < 1500 && g.pending && g.winner === null && checked < 300; i++) {
      const p = g.pending.player as PlayerId;
      const ch = env.choices(env.root(g), p);
      if (ch.n >= 2 && r() < 0.3) {
        const o1 = encodeObservation(g, p), a1 = ch.encode(o1);
        const flat = stateFromView(getView(g, p), info, makeRng(i));
        const ch2 = env.choices(env.root(flat), p);
        const o2 = encodeObservation(flat, p), a2 = ch2.encode(o2);
        const why = compare(o1, a1, o2, a2);
        assert.equal(why, null, `game ${game} step ${i} p${p} ${g.pending.kind}${g.pending.inStep ? '*' : ''} (${g.pending.prompt}): ${why}`);
        assert.deepEqual(ch2.keys, ch.keys, 'same option keys');
        checked++; if (g.pending.inStep) inStep++; if (g.ex.looks?.some(L => L.player === p)) looks++;
        const k = g.pending.kind; kinds.set(k, (kinds.get(k) ?? 0) + 1);
      }
      g = applyAction(g, chooseAction(g, p)!).state;
    }
  }
  assert.ok(checked >= 300, `checked ${checked}`);
  assert.ok(inStep >= 30, `in-step decisions covered: ${inStep}`);
  console.log(`view parity: ${checked} decision points (${inStep} in-step, ${looks} during an open look) ${JSON.stringify(Object.fromEntries(kinds))}`);
});
