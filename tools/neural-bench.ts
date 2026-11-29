// NEURAL-BOT: strength / legality / speed bench of the site's "Hard — trained net" bot through the page's exact code
// path — LocalSession (bot vs bot) → AiClient (main-thread host) → AiHost → NeuralAI + OnnxEvaluator — with
// onnxruntime-node on one thread instead of the browser's WASM. Seats are swapped for every deal; decks are the
// training run's pool (decks/home-*.json).
//   node --import tsx tools/neural-bench.ts --vs search|rules --sims 32 --games 40 [--workers 8] [--seed 1]
//        [--model assets/ai/riftnet.onnx] [--json out.json] [--invariants] [--soft MS --hard MS]
// --vs search = the site's Normal bot (SearchAI at NORMAL_BOT_OPTS through ViewAI, 1.5 s soft / 3 s hard); --vs
// search-default = SearchAI at its default budgets (what the training run's eval plays);
// --vs rules = the Easy bot. By default the net gets no time limit (it always runs its full sims), so the score
// measures the sims setting; --soft/--hard apply the page's limits instead.
// Reports the net's score with a 95% Wilson CI, the decisions it answered vs handed to the rules bot (and why), and
// its time per decision. --invariants checks tests/fixtures/invariants.ts after every action (the legality run).
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(import.meta.dirname, '..');
const arg = (n: string, d?: string) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : (process.argv[i + 1]?.startsWith('--') || process.argv[i + 1] === undefined ? 'true' : process.argv[i + 1]); };

interface Job { i: number; seed: number; decks: [string, string]; netSeat: 0 | 1; vs: 'search' | 'rules' | 'search-default'; sims: number; model: string; invariants: boolean; soft: number; hard: number }
interface Out {
  i: number; winner: number | null; turns: number; status: 'won' | 'timeout' | 'error'; netSeat: number; decks: [string, string];
  answered: number; fellBack: number; reasons: Record<string, number>; illegalReal: number; nulls: number;
  ms: number[]; steps: number[]; unlisted: number; policy: number; invariantErrors: string[]; sessionErrors: string[]; oppFellBack: number; wallMs: number;
}

function wilson(k: number, n: number, z = 1.96): [number, number] {
  if (!n) return [0, 1];
  const p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), w = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return [(c - w) / d, (c + w) / d];
}

async function runGame(job: Job): Promise<Out> {
  const { LocalSession } = await import('../src/net/session.ts');
  const { AiHost } = await import('../src/ai/host.ts');
  const { nodeNeuralLoader } = await import('../src/ai/neural/node-loader.ts');
  const Eng = await import('../src/ui/engine.ts');
  const { checkInvariants } = await import('../tests/fixtures/invariants.ts');
  const db = JSON.parse(readFileSync(join(ROOT, 'data/cards.json'), 'utf8'));
  const deck = (f: string) => { const j = JSON.parse(readFileSync(join(ROOT, 'decks', f), 'utf8')); return j.deck ?? j; };
  const loader = sharedLoader(nodeNeuralLoader, job.model);
  const opp = job.vs === 'rules' ? 'rules' : 'search';
  const levels: ('neural' | 'search' | 'rules')[] = [opp, opp]; levels[job.netSeat] = 'neural';
  const t0 = Date.now();
  const sess = new LocalSession({ seed: job.seed, cardDb: db, battlefieldSelection: 'random',
    players: [{ name: 'A', deck: deck(job.decks[0]) }, { name: 'B', deck: deck(job.decks[1]) }] }, 'botvbot',
  { botDelay: 0, ai: levels, aiSeed: job.seed, aiWorkerUrl: null, aiMakeHost: () => new AiHost(loader), neuralSims: job.sims,
    neuralSoftMs: job.soft, neuralHardMs: job.hard, autoPass: [false, false], ...(job.vs === 'search-default' ? { aiOpts: {} } : {}) });
  const out: Out = { i: job.i, winner: null, turns: 0, status: 'won', netSeat: job.netSeat, decks: job.decks, answered: 0, fellBack: 0, reasons: {},
    illegalReal: 0, nulls: 0, ms: [], steps: [], unlisted: 0, policy: 0, invariantErrors: [], sessionErrors: [], oppFellBack: 0, wallMs: 0 };
  // per-decision accounting for the net's seat (wraps the client's decide: same answers, just observed)
  const ai = sess.ai!;
  const decide = ai.decide.bind(ai);
  ai.decide = async (seat, view, undone) => {
    const t = performance.now();
    const a = await decide(seat, view, undone);
    if (seat !== job.netSeat) return a;
    out.ms.push(performance.now() - t);
    const nn = ai.lastStats.get(seat)?.neural;
    out.steps.push(nn?.steps.length ?? 0);
    if (a && nn?.listed === false) out.unlisted++;
    if (a && nn?.mode === 'policy') out.policy++;
    if (!a) {
      out.nulls++;
      const why = (nn?.reason ?? ai.lastError ?? 'no answer').replace(/:.*$/, '');
      out.reasons[why] = (out.reasons[why] ?? 0) + 1;
    } else if (Eng.validateAction(sess.state, a) !== null) out.illegalReal++;
    return a;
  };
  if (job.invariants) sess.subscribe(() => { if (out.invariantErrors.length < 5) for (const e of checkInvariants(sess.state)) out.invariantErrors.push(e); });
  await new Promise<void>(res => {
    const iv = setInterval(() => {
      const g = sess.state;
      if (g.winner !== null || g.turn > 60 || sess.actionsApplied > 1500 || Date.now() - t0 > 3600_000) { clearInterval(iv); res(); }
    }, 20);
  });
  out.winner = sess.state.winner; out.turns = sess.state.turn;
  out.status = sess.state.winner !== null ? 'won' : 'timeout';
  out.answered = sess.aiAnswered[job.netSeat]; out.fellBack = sess.aiFellBack[job.netSeat]; out.oppFellBack = sess.aiFellBack[1 - job.netSeat];
  out.sessionErrors = sess.errors.slice(0, 5);
  out.wallMs = Date.now() - t0;
  sess.close();
  return out;
}

let LOADER: unknown = null;
function sharedLoader<T>(make: (m: string) => () => Promise<T>, model: string): () => Promise<T> {
  if (!LOADER) { const l = make(model); let p: Promise<T> | null = null; LOADER = () => (p ??= l()); }
  return LOADER as () => Promise<T>;
}

if (!isMainThread) {
  parentPort!.on('message', async (job: Job | null) => {
    if (!job) { process.exit(0); }
    try { parentPort!.postMessage(await runGame(job)); }
    catch (e) { parentPort!.postMessage({ i: job.i, status: 'error', error: String((e as Error)?.stack ?? e) }); }
  });
} else {
  const vs = (arg('vs', 'search') as 'search' | 'rules' | 'search-default'), sims = +(arg('sims', '32')!), games = +(arg('games', '40')!);
  const workers = +(arg('workers', '8')!), seed = +(arg('seed', '1')!), invariants = arg('invariants') === 'true';
  const model = arg('model', join(ROOT, 'assets/ai/riftnet.onnx'))!;
  const soft = +(arg('soft', '600000')!), hard = +(arg('hard', '1200000')!);
  const decks = readdirSync(join(ROOT, 'decks')).filter(f => /^home-.*\.json$/.test(f)).sort();
  let s = seed >>> 0; const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const jobs: Job[] = [];
  for (let d = 0; jobs.length < games; d++) {
    const a = decks[Math.floor(rnd() * decks.length)], b = decks[Math.floor(rnd() * decks.length)];
    for (const netSeat of [0, 1] as const) if (jobs.length < games) jobs.push({ i: jobs.length, seed: seed * 100000 + d, decks: [a, b], netSeat, vs, sims, model, invariants, soft, hard });
  }
  const t0 = Date.now();
  const results: Out[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(workers, jobs.length) }, () => new Promise<void>((resolve) => {
    const w = new Worker(fileURLToPath(import.meta.url), { execArgv: ['--import', 'tsx'] });
    const feed = () => { if (next < jobs.length) w.postMessage(jobs[next++]); else { w.postMessage(null); resolve(); } };
    w.on('message', (o: Out & { error?: string }) => {
      results.push(o);
      if (o.error) console.error(`game ${o.i}: ${o.error.slice(0, 400)}`);
      if (results.length % 10 === 0) process.stdout.write(`  ${results.length}/${jobs.length}  ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);
      feed();
    });
    w.on('error', e => { console.error('worker', e); resolve(); });
    feed();
  })));
  const ok = results.filter(r => r.status !== 'error');
  let w = 0, l = 0, d = 0;
  for (const r of ok) { if (r.winner === null) d++; else if (r.winner === r.netSeat) w++; else l++; }
  const n = w + l + d, score = w + d / 2, [lo, hi] = wilson(score, n);
  const ms = ok.flatMap(r => r.ms).sort((a, b) => a - b), q = (p: number) => ms.length ? ms[Math.min(ms.length - 1, Math.floor(p * ms.length))] : 0;
  const sum = (f: (r: Out) => number) => ok.reduce((a, r) => a + f(r), 0);
  const reasons: Record<string, number> = {}; for (const r of ok) for (const [k, v] of Object.entries(r.reasons)) reasons[k] = (reasons[k] ?? 0) + v;
  const inv = ok.flatMap(r => r.invariantErrors), serr = ok.flatMap(r => r.sessionErrors);
  const summary = {
    vs, sims, games: jobs.length, errors: results.length - ok.length, w, l, d, score: score / Math.max(1, n), ci: [lo, hi],
    timeouts: ok.filter(r => r.status === 'timeout').length, avgTurns: sum(r => r.turns) / Math.max(1, ok.length),
    netDecisions: sum(r => r.answered + r.fellBack), answered: sum(r => r.answered), fellBack: sum(r => r.fellBack), nulls: sum(r => r.nulls),
    illegalReal: sum(r => r.illegalReal), unlisted: sum(r => r.unlisted), policyOnly: sum(r => r.policy), reasons, oppFellBack: sum(r => r.oppFellBack),
    msPerDecision: { mean: ms.reduce((a, b) => a + b, 0) / Math.max(1, ms.length), p50: q(0.5), p90: q(0.9), p99: q(0.99), max: ms[ms.length - 1] ?? 0 },
    stepsPerDecision: sum(r => r.steps.reduce((a, b) => a + b, 0)) / Math.max(1, ms.length),
    invariantErrors: inv.slice(0, 10), sessionErrors: serr.slice(0, 10), wallSec: (Date.now() - t0) / 1000,
  };
  const pct = (x: number) => (100 * x).toFixed(1);
  console.log(`\nneural (sims ${sims}) vs ${vs}: ${w}-${l}-${d} of ${n} (${summary.errors} errors, ${summary.timeouts} turn/action-cap draws)  score ${pct(summary.score)}%  95% CI [${pct(lo)}, ${pct(hi)}]`);
  console.log(`net decisions ${summary.netDecisions}: answered ${summary.answered}, rules-bot fallback ${summary.fellBack} (null ${summary.nulls} ${JSON.stringify(reasons)}, illegal on the real state ${summary.illegalReal}); not in view.legal but engine-valid ${summary.unlisted}; some sub-choice policy-only ${summary.policyOnly}; opponent fallbacks ${summary.oppFellBack}`);
  console.log(`ms/decision mean ${summary.msPerDecision.mean.toFixed(0)}  p50 ${q(0.5).toFixed(0)}  p90 ${q(0.9).toFixed(0)}  p99 ${q(0.99).toFixed(0)}  max ${summary.msPerDecision.max.toFixed(0)}; sub-choices/decision ${summary.stepsPerDecision.toFixed(2)}; avg ${summary.avgTurns.toFixed(1)} turns; wall ${summary.wallSec.toFixed(0)}s`);
  if (invariants) console.log(`invariant errors: ${inv.length}${inv.length ? ' ' + JSON.stringify(inv.slice(0, 3)) : ''}; session apply errors: ${serr.length}${serr.length ? ' ' + JSON.stringify(serr.slice(0, 3)) : ''}`);
  if (arg('json')) writeFileSync(arg('json')!, JSON.stringify({ summary, games: results }, null, 1));
  process.exit(0);
}
