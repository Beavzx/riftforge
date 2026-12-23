// SITE-REVIEW: the study behind the page's swing list (docs/ai/page-review.md, "The stop check").
//
// Question: do the three largest swings of the bot's win estimate over a game contain at least half of the three
// costliest decisions that a 400-simulation review finds in the same game?
//
//   node --import tsx tools/review-study.ts play --seed 1 --decks home-azir,pool-viktor --weak 0 --out g1.json
//       one game through the page's own code path (LocalSession -> AiClient -> AiHost -> NeuralAI, onnxruntime-node on
//       one thread): the strong seat is the site's bot (96 simulations, no noise); the weak seat is the same net at 24
//       simulations with the self-play exploration noise. Writes the record and the estimates the session kept.
//   node --import tsx tools/review-study.ts ref --in g1.json --sims 400 --out g1.ref.json
//       the reference review: every real decision of the weak seat searched from that seat at 400 simulations; the
//       cost of the move played = the win estimate of the search's choice minus that of the move played (a move the
//       search gave few simulations is searched on its own, as tools/coach-review-last.ts does on main).
//   node --import tsx tools/review-study.ts compare g1.json g2.json ...   (reads <game>.ref.json beside each)
//       the two top-three lists game by game, and the overlap.
//   node --import tsx tools/review-study.ts text --in g1.json [--facts] [--out g1.review.txt]
//       the review text the page's "Export for Claude" gives for that game (policy numbers and proofs; no search unless --search).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { CardDef, CardId, DeckList, PlayerId } from '../src/engine/types.ts';
import { makeRng } from '../src/engine/rng.ts';
import { LocalSession, type BotEstimate } from '../src/net/session.ts';
import { AiHost, type ToAi, type FromAi } from '../src/ai/host.ts';
import { NeuralAI, NEURAL_SEARCH } from '../src/ai/neural/neural-ai.ts';
import { nodeNeuralLoader } from '../src/ai/neural/node-loader.ts';
import { Mcts } from '../src/ai/selfplay/mcts.ts';
import { DEFAULT_CAPS } from '../src/ai/selfplay/config.ts';
import { FactoredEnv, type FState } from '../src/ai/selfplay/factored-env.ts';
import { TRAINING_FILTERS } from '../src/ai/selfplay/nn-evaluator.ts';
import type { Evaluator } from '../src/ai/selfplay/evaluator.ts';
import type { GameRecord } from '../src/net/record.ts';
import { buildTimeline, offered, playedIndex, replayGame, reviewEnv, type FChoices } from '../src/ai/review/timeline.ts';
import type { ReviewPart, ReviewState } from '../src/ai/review/types.ts';

const ROOT = join(import.meta.dirname, '..');
const arg = (n: string, d?: string) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : (process.argv[i + 1]?.startsWith('--') || process.argv[i + 1] === undefined ? 'true' : process.argv[i + 1]); };
const cardDb = (): Record<CardId, CardDef> => JSON.parse(readFileSync(join(ROOT, 'data/cards.json'), 'utf8'));
const deck = (name: string): DeckList => { const j = JSON.parse(readFileSync(join(ROOT, 'decks', `${name}.json`), 'utf8')); return j.deck ?? j; };

export interface StudyGame {
  seed: number; decks: [string, string]; weak: PlayerId; strong: PlayerId; weakSims: number; strongSims: number;
  record: GameRecord; estimates: BotEstimate[];
  result: { winner: number | null; turn: number; points: number[] };
  wallMs: number; fellBack: number[]; errors: string[];
}

/** The weak seat's search: the same net and search, with the self-play exploration noise (Gumbel noise at the root). */
class NoisyCoach {
  private env = new FactoredEnv({}, TRAINING_FILTERS);
  constructor(private ev: Evaluator, private sims: number) {}
  async analyse(s: FState, player: PlayerId, o: { sims?: number; seed?: number } = {}) {
    const ch = this.env.choices(s, player) as FChoices;
    const mcts = new Mcts(this.env, this.ev, { ...NEURAL_SEARCH, fullSims: this.sims, fastSims: this.sims }, DEFAULT_CAPS);
    const r = await mcts.search(s, player, ch, { sims: o.sims ?? this.sims, noise: true, rng: makeRng(o.seed ?? 1), slot: 0 });
    const opt = ch.node.choice.options[ch.map[r.choice]];
    return { player, prompt: ch.node.choice.prompt, value: r.value, winProb: (r.value + 1) / 2, rootValue: r.rootValue, best: { id: opt.id, label: opt.label }, candidates: [], sims: r.sims };
  }
}

async function play() {
  const seed = +(arg('seed', '1')!), decks = arg('decks', 'home-azir,home-vex')!.split(',') as [string, string];
  const weak = +(arg('weak', '0')!) as PlayerId, strong = (1 - weak) as PlayerId;
  const weakSims = +(arg('weak-sims', '24')!), strongSims = +(arg('sims', '96')!);
  const out = arg('out')!;
  const loader = nodeNeuralLoader();
  const host = new AiHost(loader);
  // the weak seat: its NeuralAI is replaced after init by one at weakSims whose search adds the exploration noise
  const wrapped = {
    steps: function* (m: ToAi): Generator<void, FromAi | null> {
      const r = yield* host.steps(m);
      if (m.type === 'init' && m.seat === weak) {
        const nets = (host as unknown as { nets: Map<PlayerId, NeuralAI>; lazyEvaluator(): Evaluator }).nets;
        const ai = new NeuralAI(weak, { decks: m.decks, cards: m.cards }, (host as unknown as { lazyEvaluator(): Evaluator }).lazyEvaluator(), { sims: weakSims, seed: m.seed });
        (ai as unknown as { nn: NoisyCoach }).nn = new NoisyCoach((ai as unknown as { ev: Evaluator }).ev, weakSims);
        nets.set(weak, ai);
      }
      return r;
    },
    run: (m: ToAi) => host.run(m),
    isAsync: (m: ToAi) => host.isAsync(m),
  };
  const t0 = Date.now();
  const sess = new LocalSession({ seed, cardDb: cardDb(), battlefieldSelection: 'random',
    players: [{ name: 'A', deck: deck(decks[0]) }, { name: 'B', deck: deck(decks[1]) }] }, 'botvbot',
  { botDelay: 0, ai: ['neural', 'neural'], aiSeed: seed, aiWorkerUrl: null, aiMakeHost: () => wrapped, neuralSims: strongSims,
    neuralSoftMs: 3600_000, neuralHardMs: 7200_000, autoPass: [false, false] });
  await new Promise<void>(res => {
    let last = 0;
    const iv = setInterval(() => {
      const g = sess.state;
      if (Date.now() - last > 60_000) { last = Date.now(); process.stderr.write(`  seed ${seed}: turn ${g.turn}, ${sess.actionsApplied} actions, ${((Date.now() - t0) / 1000).toFixed(0)} s\n`); }
      if (g.winner !== null || g.turn > 40 || sess.actionsApplied > 1500 || Date.now() - t0 > 3 * 3600_000) { clearInterval(iv); res(); }
    }, 50);
  });
  const g = sess.state;
  const game: StudyGame = { seed, decks, weak, strong, weakSims, strongSims, record: sess.gameRecord(), estimates: sess.estimates.slice(),
    result: { winner: g.winner, turn: g.turn, points: g.players.map(p => p.points) }, wallMs: Date.now() - t0, fellBack: sess.aiFellBack.slice(), errors: sess.errors.slice(0, 5) };
  sess.close();
  writeFileSync(out, JSON.stringify(game));
  console.log(`seed ${seed} ${decks.join(' vs ')} weak seat ${weak}: winner ${g.winner} turn ${g.turn} points ${game.result.points.join('-')}, ${game.record.actions.length} actions, `
    + `${game.estimates.filter(e => e.seat === strong).length} strong estimates, fell back ${game.fellBack.join('/')}, ${(game.wallMs / 1000).toFixed(0)} s`);
  process.exit(0);
}

export interface RefDecision { at: number; turn: number; prompt: string; played: string; best: string; options: number; cost: number | null; bestWin: number | null; playedWin: number | null; rootWin: number; note?: string }

/** The reference review of the weak seat. */
async function ref() {
  const game = JSON.parse(readFileSync(arg('in')!, 'utf8')) as StudyGame;
  const sims = +(arg('sims', '400')!);
  const shard = (arg('shard', '0/1')!).split('/').map(Number);
  const cards = cardDb();
  const { evaluator } = await nodeNeuralLoader()();
  const env = reviewEnv();
  const rep = replayGame(game.record, cards, true, game.weak);
  const { timeline } = buildTimeline({ record: game.record, you: game.weak, estimates: game.estimates }, cards, {}, rep);
  const cfg = { ...NEURAL_SEARCH, fullSims: sims, fastSims: sims };
  const out: RefDecision[] = [];
  const t0 = Date.now();
  for (let k = 0; k < timeline.decisions.length; k++) {
    if (k % shard[1] !== shard[0]) continue;
    const d = timeline.decisions[k];
    const st = rep.steps[d.at];
    const off = offered(env, st.before, game.weak);
    const pi = playedIndex(off, st.before, st.action);
    const mcts = new Mcts(env, evaluator, cfg, DEFAULT_CAPS);
    const r = await mcts.search(off.s, game.weak, off.ch, { sims, noise: false, rng: makeRng(game.seed * 1000 + d.at), slot: 0 });
    const wp = (q: number) => (q + 1) / 2;
    const row: RefDecision = { at: d.at, turn: d.turn, prompt: d.prompt, played: d.played, best: off.labels[r.choice], options: off.ch.n, cost: null,
      bestWin: Number.isNaN(r.q[r.choice]) ? null : wp(r.q[r.choice]), playedWin: null, rootWin: wp(r.value) };
    if (pi < 0) row.note = 'the move played is not among the options the net is offered';
    else if (pi === r.choice || off.labels[pi] === off.labels[r.choice]) { row.cost = 0; row.playedWin = row.bestWin; }
    else {
      let q = r.q[pi];
      if (Number.isNaN(q) || r.visits[pi] < 0.8 * r.visits[r.choice]) {
        // searched on its own with as many simulations as the choice got
        const only = env.restrict(off.ch, [pi]);
        const f = await new Mcts(env, evaluator, cfg, DEFAULT_CAPS).search(off.s, game.weak, only, { sims: Math.max(2, r.visits[r.choice]), noise: false, rng: makeRng(game.seed * 1000 + d.at + 7), slot: 0 });
        if (!Number.isNaN(f.q[0]) && f.sims > 0) q = f.q[0];
      }
      if (Number.isNaN(q) || row.bestWin === null) row.note = 'the move played could not be scored';
      else { row.playedWin = wp(q); row.cost = Math.max(0, row.bestWin - row.playedWin); }
    }
    out.push(row);
    if (out.length % 10 === 0) process.stderr.write(`  ref seed ${game.seed} shard ${shard.join('/')}: ${out.length} decisions, ${((Date.now() - t0) / 1000).toFixed(0)} s\n`);
  }
  writeFileSync(arg('out')!, JSON.stringify({ seed: game.seed, sims, shard, decisions: out, ms: Date.now() - t0 }));
  console.log(`ref seed ${game.seed} shard ${shard.join('/')}: ${out.length} decisions at ${sims} sims in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  process.exit(0);
}

function compare() {
  const files = process.argv.slice(3).filter(f => !f.startsWith('--'));
  const cards = cardDb();
  const topN = +(arg('top', '3')!);
  let hit = 0, total = 0, hitDrops = 0, hitAll = 0, chance = 0, covered = 0, decIn = 0, decAll = 0, sumCost = 0, foundCost = 0, top1 = 0, top1hit = 0;
  const rows: string[] = [];
  for (const f of files) {
    const game = JSON.parse(readFileSync(f, 'utf8')) as StudyGame;
    const refs: RefDecision[] = [];
    for (const rf of [f.replace(/\.json$/, '.ref.json'), ...[0, 1, 2, 3].map(k => f.replace(/\.json$/, `.ref${k}.json`))]) if (existsSync(rf)) refs.push(...(JSON.parse(readFileSync(rf, 'utf8')).decisions as RefDecision[]));
    if (!refs.length) { rows.push(`${f}: no reference review`); continue; }
    const { timeline } = buildTimeline({ record: game.record, you: game.weak, estimates: game.estimates }, cards, { swings: topN });
    // the first definition (every estimate, searched or not), for the record
    const all = buildTimeline({ record: game.record, you: game.weak, estimates: game.estimates.map(e => ({ ...e, mode: 'search' as const })) }, cards, { swings: topN }).timeline;
    const costly = refs.filter(d => (d.cost ?? 0) > 0).sort((a, b) => b.cost! - a.cost! || a.at - b.at).slice(0, topN);
    const inSwing = (list: number[]) => { const s = new Set<number>(); for (const si of list) for (const di of timeline.segments[si].decisions) s.add(timeline.decisions[di].at); return s; };
    const abs = inSwing(timeline.swings);
    const withDec = timeline.segments.map((s, i) => ({ s, i })).filter(x => x.s.decisions.length > 0);
    const drops = inSwing(withDec.slice().sort((x, y) => x.s.delta - y.s.delta || x.i - y.i).slice(0, topN).map(x => x.i));
    const h = costly.filter(d => abs.has(d.at)).length, hd = costly.filter(d => drops.has(d.at)).length;
    const allSet = new Set<number>(); for (const si of all.swings) for (const di of all.segments[si].decisions) allSet.add(all.decisions[di].at);
    const ha = costly.filter(d => allSet.has(d.at)).length;
    hit += h; hitDrops += hd; hitAll += ha; total += costly.length;
    sumCost += costly.reduce((a, d) => a + d.cost!, 0); foundCost += costly.filter(d => abs.has(d.at)).reduce((a, d) => a + d.cost!, 0);
    if (costly[0]) { top1++; if (abs.has(costly[0].at)) top1hit++; }
    // what three stretches picked at random would contain, on average: the share of decisions in three of the stretches
    const nDec = timeline.decisions.length, per = withDec.map(x => x.s.decisions.length / nDec);
    const mean = per.reduce((a, b) => a + b, 0) / Math.max(1, per.length);
    chance += costly.length * Math.min(1, topN * mean);
    // what a decision picked at random would do: the share of all the seat's decisions that lie in the listed stretches
    const cover = abs.size / Math.max(1, nDec); covered += costly.length * cover; decIn += abs.size; decAll += nDec;
    rows.push(`seed ${game.seed} ${game.decks.join(' vs ')} (weak ${game.weak}, winner ${game.result.winner}, turn ${game.result.turn}): ${timeline.decisions.length} decisions in ${withDec.length} stretches; `
      + `swings ${timeline.swings.map(i => { const s = timeline.segments[i]; return `T${s.turnFrom}${s.turnTo !== s.turnFrom ? `-${s.turnTo}` : ''} ${(100 * s.delta).toFixed(0)} (${s.decisions.length} dec)`; }).join(', ')}; `
      + `costliest ${costly.map(d => `T${d.turn}@${d.at} ${(100 * d.cost!).toFixed(0)}${abs.has(d.at) ? '*' : ''}`).join(', ')}; the listed stretches hold ${abs.size} of the ${nDec} decisions; overlap ${h}/${costly.length} (drops only ${hd}/${costly.length}; every estimate ${ha}/${costly.length})`);
  }
  console.log(rows.join('\n'));
  console.log(`\nthe costliest decision of each game found: ${top1hit}/${top1}; share of the three costliest decisions' cost that lies in the listed swings: ${(100 * foundCost / Math.max(1e-9, sumCost)).toFixed(0)}%; first definition (every estimate): ${hitAll}/${total}`);
  console.log(`\noverlap, largest swings either way: ${hit}/${total} = ${(100 * hit / Math.max(1, total)).toFixed(0)}%   largest drops only: ${hitDrops}/${total} = ${(100 * hitDrops / Math.max(1, total)).toFixed(0)}%   three stretches at random: ${(100 * chance / Math.max(1, total)).toFixed(0)}%   a decision at random (the listed stretches hold ${decIn} of ${decAll} decisions): ${(100 * covered / Math.max(1, total)).toFixed(0)}%`);
}

async function text() {
  const { runReview, applyPart } = await import('../src/ai/review/index.ts');
  const { reviewText } = await import('../src/ai/review/text.ts');
  const game = JSON.parse(readFileSync(arg('in')!, 'utf8')) as StudyGame;
  const cards = cardDb();
  const { evaluator } = await nodeNeuralLoader()();
  const state: ReviewState = { input: { record: game.record, you: game.weak, estimates: game.estimates }, timeline: null, log: [], facts: null, status: 'running', searchLeft: 0 };
  const t0 = Date.now();
  const parts: ReviewPart[] = [];
  await runReview(state.input, cards, evaluator, p => { parts.push(p); }, { sims: arg('search') === 'true' ? 96 : 0, proofSteps: arg('facts') === 'false' ? 0 : undefined });
  for (const p of parts) applyPart(state, p);
  const txt = reviewText(state);
  if (arg('out')) writeFileSync(arg('out')!, txt); else console.log(txt);
  const facts = state.facts;
  console.error(`seed ${game.seed}: review in ${((Date.now() - t0) / 1000).toFixed(1)} s; proofs: ${facts ? `${facts.facts.length} facts, ${facts.checked} decisions checked, ${facts.unsettled} unsettled, ${facts.steps} steps, ${facts.ms.toFixed(0)} ms` : 'none'}`);
  process.exit(0);
}

const cmd = process.argv[2];
if (cmd === 'play') await play();
else if (cmd === 'ref') await ref();
else if (cmd === 'compare') compare();
else if (cmd === 'text') await text();
else { console.error('usage: review-study.ts play|ref|compare|text ...'); process.exit(2); }
