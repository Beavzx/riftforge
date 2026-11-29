// Test-retest of search policy targets (Fable review 2026-11-29, candidate 3): search the same position twice with
// different seeds and see how much the training target changes. Each simulation re-samples hidden cards, so small Q
// differences are partly sampling error, and sigma(q) = (cVisit + maxN) · cScale · q turns them into sharp targets.
//
//   node --import tsx tools/target-retest.ts --run runs/epyc-2 --positions 300 --cscale 1,0.3,0.1 [--slot best] [--noise 1]
//
// Positions: decisions with ≥ 2 options from rules-bot games through the run's env (realistic states, cheap to make).
// For each cScale: two searches per position (same weights, seeds differ), the run's full-search settings.
// Prints top-choice agreement, mean Jensen–Shannon divergence (bits) and target entropy, overall and by decision kind.
import type { GameState, PlayerId } from '../src/engine/types.ts';
import { applyAction, chooseAction, createGame } from '../src/engine/index.ts';
import { makeRng } from '../src/engine/rng.ts';
import { cardDb } from './sim-lib.ts';
import { loadResolved } from '../src/ai/selfplay/config.ts';
import { makeEnv, type SearchEnv } from '../src/ai/selfplay/env.ts';
import { DeckPicker } from '../src/ai/selfplay/decks.ts';
import { InferenceClient, SLOT_BEST, evalSlot } from '../src/ai/selfplay/client.ts';
import { Mcts } from '../src/ai/selfplay/mcts.ts';

function arg(n: string, d?: string) { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; }

const H = (p: ArrayLike<number>) => { let h = 0; for (let i = 0; i < p.length; i++) if (p[i] > 0) h -= p[i] * Math.log2(p[i]); return h; };
function js(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const m = Array.from(a, (x, i) => (x + b[i]) / 2);
  const kl = (p: ArrayLike<number>) => { let s = 0; for (let i = 0; i < p.length; i++) if (p[i] > 0) s += p[i] * Math.log2(p[i] / m[i]); return s; };
  return (kl(a) + kl(b)) / 2;
}
function kl2(p: ArrayLike<number>, q: ArrayLike<number>): number { let s = 0; for (let i = 0; i < p.length; i++) if (p[i] > 0) s += p[i] * Math.log2(p[i] / Math.max(1e-12, q[i])); return s; }
function softmaxOf(l: ArrayLike<number>): number[] { const xs = Array.from(l); const m = Math.max(...xs); const e = xs.map(x => Math.exp(x - m)); const t = e.reduce((a, b) => a + b, 0); return e.map(x => x / t); }
const argmax = (p: ArrayLike<number>) => { let k = 0; for (let i = 1; i < p.length; i++) if (p[i] > p[k]) k = i; return k; };

async function main() {
  const runDir = arg('run', 'runs/epyc-2')!;
  const cfg = loadResolved(runDir);
  const env: SearchEnv<any> = await makeEnv(cfg.env.kind, cfg.env);
  const nPos = Number(arg('positions', '300'));
  const scales = arg('cscale', '1,0.3,0.1')!.split(',').map(Number);
  const noise = arg('noise', '0') === '1';
  const ev = await InferenceClient.connect({ host: cfg.servers.host, port: Number(arg('port', String(cfg.servers.ports[0]))), clientId: 9998 });
  const slot = arg('slot', 'best') === 'best' ? SLOT_BEST : evalSlot(ev);
  // positions: every 3rd decision with >= 2 options in bot-vs-bot games
  const picker = new DeckPicker(cfg.decks); const rng = makeRng(Number(arg('seed', '5')));
  const pos: { g: GameState; p: PlayerId; kind: string }[] = [];
  for (let game = 0; pos.length < nPos && game < 500; game++) {
    const [a, b] = picker.pick(rng);
    let g = createGame({ seed: 7000 + game, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: (game % 2) as PlayerId, enforceBanlist: false,
      players: [{ name: 'a', deck: a.deck }, { name: 'b', deck: b.deck }] });
    for (let k = 0; g.winner === null && g.pending && k < 1500 && pos.length < nPos; k++) {
      const p = g.pending.player;
      if (k % 3 === 0 && env.choices(env.root(g), p).n >= 2) pos.push({ g, p, kind: g.pending.kind });
      const act = chooseAction(g, p); if (!act) break;
      g = applyAction(g, act).state;
    }
  }
  console.log(`[retest] ${pos.length} positions, sims ${cfg.search.fullSims}, noise ${noise}, slot ${slot}`);
  const conc = Number(arg('concurrent', '16'));
  for (const cScale of scales) {
    const search = { ...cfg.search, cScale };
    const rows: { kind: string; agree: number; js: number; h: number; n: number; kl: number; agreePrior: number }[] = [];
    let next = 0;
    const lane = async () => {
      while (next < pos.length) {
        const i = next++; const { g, p, kind } = pos[i];
        const s = env.root(g); const ch = env.choices(s, p);
        const mcts = new Mcts(env, ev, search, cfg.caps);
        const r1 = await mcts.search(s, p, ch, { sims: search.fullSims, noise, rng: makeRng(1000 + i), slot });
        const r2 = await mcts.search(s, p, ch, { sims: search.fullSims, noise, rng: makeRng(9000 + i), slot });
        // signal: how far the target moves from the net's own prior (KL target || prior, bits; top move changed?)
        const prior = softmaxOf(r1.logits);
        rows.push({ kind, agree: Number(argmax(r1.policy) === argmax(r2.policy)), js: js(r1.policy, r2.policy), h: (H(r1.policy) + H(r2.policy)) / 2, n: ch.n,
          kl: (kl2(r1.policy, prior) + kl2(r2.policy, prior)) / 2, agreePrior: Number(argmax(r1.policy) === argmax(prior)) });
      }
    };
    await Promise.all(Array.from({ length: conc }, lane));
    const sum = (xs: typeof rows) => {
      const n = xs.length || 1;
      const kl = xs.reduce((a, r) => a + r.kl, 0) / n, jsm = xs.reduce((a, r) => a + r.js, 0) / n;
      return `n ${xs.length}  moves off prior KL ${kl.toFixed(3)} bits (top differs from prior ${(100 - 100 * xs.reduce((a, r) => a + r.agreePrior, 0) / n).toFixed(1)}%)  signal/noise ${(kl / Math.max(1e-9, jsm)).toFixed(2)}  top-choice agreement ${(100 * xs.reduce((a, r) => a + r.agree, 0) / n).toFixed(1)}%  JS ${(xs.reduce((a, r) => a + r.js, 0) / n).toFixed(3)} bits  target entropy ${(xs.reduce((a, r) => a + r.h, 0) / n).toFixed(2)} bits  options ${(xs.reduce((a, r) => a + r.n, 0) / n).toFixed(1)}`;
    };
    console.log(`[retest] cScale ${cScale}: ${sum(rows)}`);
    for (const k of [...new Set(rows.map(r => r.kind))].sort()) console.log(`[retest]   ${k.padEnd(16)} ${sum(rows.filter(r => r.kind === k))}`);
  }
  await ev.close?.();
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
