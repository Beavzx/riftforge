// PERF: report for tools/perf-rounds.sh (docs/perf-2026-12.md).
//
//   node tools/perf-rounds-report.mjs <out dir> [<out dir> …] [--pair a,b …] [--json out.json]
//
// Reads every complete round of every out dir (a round is complete when each configuration has its summary), checks
// that all configurations played the same games in it (per-game hashes: a difference fails the report, the change
// altered a game), and prints for each measure (wall time, the process's CPU time):
//   - each configuration's time per evaluation and its rate (geometric mean over the rounds),
//   - the ratio between each configuration and the next one in the list (the gain of that step),
//   - the ratio between the first and the last, and any --pair a,b asked for.
// A ratio is earlier/later (above 1 = the later configuration is faster): the geometric mean of the per-round ratios
// with a 95% range (t distribution on the log ratios, rounds as the paired samples).
// Times are compared per evaluation. For runs of a fixed set of games every configuration answers the same number of
// evaluations, so that is the ratio of the times. For --window runs (a fixed time, perf-selfplay.ts) it is the ratio
// of the rates, and the games compared are those that finished in both runs.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const dirs = [], pairs = [];
let jsonOut = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--pair') pairs.push(argv[++i].split(','));
  else if (argv[i] === '--json') jsonOut = argv[++i];
  else dirs.push(argv[i]);
}
if (!dirs.length) { console.error('usage: node tools/perf-rounds-report.mjs <out dir> … [--pair a,b …] [--json out.json]'); process.exit(2); }

const T = [0, 12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086,
  2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042];
const lines = f => readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));

let names = null;
const rounds = [];   // { id, byName: { name: { wallMs, cpuMs, sims, games } } }
let bad = 0, incomplete = 0, compared = 0;
for (const dir of dirs) {
  const cfg = readFileSync(join(dir, 'configs.txt'), 'utf8').trim().split('\n');
  if (names === null) names = cfg;
  else if (names.join() !== cfg.join()) { console.error(`${dir}: a different list of configurations (${cfg.join(' ')})`); process.exit(2); }
  const ids = [...new Set(readdirSync(dir).map(f => /^r(\d+)\./.exec(f)?.[1]).filter(Boolean))].map(Number).sort((a, b) => a - b);
  for (const r of ids) {
    if (!names.every(n => existsSync(join(dir, `r${r}.${n}.summary.json`)))) { incomplete++; continue; }
    const byName = {};
    let ref = null;
    for (const n of names) {
      const s = lines(join(dir, `r${r}.${n}.summary.json`)).pop();
      const games = existsSync(join(dir, `r${r}.${n}.games.jsonl`)) ? lines(join(dir, `r${r}.${n}.games.jsonl`)) : [];
      const hashes = new Map(games.map(g => [g.i, g.hash]));
      if (ref === null) ref = hashes;
      else {
        // a fixed set of games: the same games, all of them; a --window run: the games both finished
        let same = !!s.window || hashes.size === ref.size;
        for (const [i, h] of hashes) if (ref.has(i)) { compared++; if (ref.get(i) !== h) same = false; } else if (!s.window) same = false;
        if (!same) { bad++; console.log(`MISMATCH ${dir} round ${r}: ${n} did not play the same games as ${names[0]}`); }
      }
      byName[n] = { wallMs: s.wallMs, cpuMs: s.cpuMs, sims: s.sims, games: s.games, evals: s.evals, window: s.window ?? 0, wallPer: s.wallMs / s.evals, cpuPer: s.cpuMs / s.evals };
    }
    rounds.push({ id: `${dir}#${r}`, byName });
  }
}
const N = rounds.length;
if (!N) { console.error('no complete round yet'); process.exit(2); }

function ratio(a, b, key) {
  const x = rounds.map(r => Math.log(r.byName[a][key] / r.byName[b][key]));
  const m = x.reduce((s, v) => s + v, 0) / x.length;
  const sd = x.length > 1 ? Math.sqrt(x.reduce((s, v) => s + (v - m) ** 2, 0) / (x.length - 1)) : 0;
  const h = x.length > 1 ? (T[x.length - 1] ?? 1.96) * sd / Math.sqrt(x.length) : NaN;
  return { ratio: +Math.exp(m).toFixed(4), lo: +Math.exp(m - h).toFixed(4), hi: +Math.exp(m + h).toFixed(4), n: x.length };
}
const gmean = (n, key) => Math.exp(rounds.reduce((s, r) => s + Math.log(r.byName[n][key]), 0) / N);
const fmt = q => `${q.ratio.toFixed(3)} (${q.lo.toFixed(3)} to ${q.hi.toFixed(3)})`;

const g0 = rounds[0].byName[names[0]];
console.log(`${N} complete rounds (${incomplete} incomplete left out), ${names.length} configurations, `
  + (g0.window ? `${g0.window} s of play per run` : `${g0.games} games, ${g0.sims} simulations and ${g0.evals} evaluations per run`));
console.log(bad ? `FAIL: ${bad} runs did not play the same games` : `every configuration played the same games in every round (${compared} game comparisons)`);
console.log('');
console.log('configuration        wall s    cpu s   evaluations/s   ms wall / evaluation   ms cpu / evaluation');
for (const n of names) {
  const w = gmean(n, 'wallMs'), c = gmean(n, 'cpuMs'), wp = gmean(n, 'wallPer'), cp = gmean(n, 'cpuPer');
  console.log(`${n.padEnd(18)} ${(w / 1000).toFixed(1).padStart(8)} ${(c / 1000).toFixed(1).padStart(8)}   ${(1000 / wp).toFixed(1).padStart(10)}   ${wp.toFixed(2).padStart(14)}   ${cp.toFixed(2).padStart(18)}`);
}
console.log('');
console.log('step (earlier / later, above 1 = later is faster)      wall time: ratio (95% range)      cpu time: ratio (95% range)');
const res = { rounds: N, configs: names, identical: bad === 0, steps: [], pairs: [] };
const show = (a, b, list) => {
  const w = ratio(a, b, 'wallPer'), c = ratio(a, b, 'cpuPer');
  console.log(`${(a + ' -> ' + b).padEnd(52)} ${fmt(w).padEnd(32)} ${fmt(c)}`);
  list.push({ from: a, to: b, wall: w, cpu: c });
};
for (let i = 0; i + 1 < names.length; i++) show(names[i], names[i + 1], res.steps);
console.log('');
show(names[0], names[names.length - 1], res.pairs);
for (const [a, b] of pairs) {
  if (!names.includes(a) || !names.includes(b)) { console.error(`--pair ${a},${b}: unknown configuration`); continue; }
  show(a, b, res.pairs);
}
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(res, null, 1));
process.exit(bad ? 1 : 0);
