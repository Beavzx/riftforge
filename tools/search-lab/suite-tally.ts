// SEARCH LAB: read the rows of suite-gate.sh. Per setting: positions passed per search seed in each category, the mean,
// and against the setting named by --base (default 'today') the seed-by-seed difference with its standard error; the
// positions where the raw policy's top option passed and the search's choice did not ("broken"), and the reverse.
//   node --import tsx tools/search-lab/suite-tally.ts <work dir>/rows [--base today]
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadSuite } from '../position-suite/lib.ts';
import type { ScoreFile, ScoreRow } from '../position-suite/score.ts';

const dir = process.argv[2];
const baseName = process.argv.includes('--base') ? process.argv[process.argv.indexOf('--base') + 1] : 'today';
const suite = loadSuite();
const byId = new Map(suite.positions.map(p => [p.id, p]));
// name -> tag (dom / win) -> seed -> rows
const all = new Map<string, Map<string, Map<number, ScoreRow[]>>>();
for (const f of readdirSync(dir).filter(x => x.endsWith('.json'))) {
  const [name, tag, seed] = f.split('.');
  const file = JSON.parse(readFileSync(join(dir, f), 'utf8')) as ScoreFile;
  const a = all.get(name) ?? all.set(name, new Map()).get(name)!;
  const b = a.get(tag) ?? a.set(tag, new Map()).get(tag)!;
  const c = b.get(Number(seed)) ?? b.set(Number(seed), []).get(Number(seed))!;
  c.push(...file.rows);
}
const passed = (r: ScoreRow): boolean => { const p = byId.get(r.id)!; return p.keys.includes(r.choice) && (p.test === 'avoid-bad' ? r.cls !== 'bad' : r.cls === 'good'); };
/** the raw policy's own answer on a searched row: its top option among the options the row lists priors for */
const priorPass = (r: ScoreRow): boolean | null => {
  const p = byId.get(r.id)!; if (!r.pri) return null;
  let top = 0; for (let i = 1; i < r.pri.length; i++) if (r.pri[i] > r.pri[top]) top = i;
  const good = p.good.includes(top), bad = p.bad.includes(top);
  return p.test === 'avoid-bad' ? !bad : good;
};
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
const se = (xs: number[]) => (xs.length > 1 ? Math.sqrt(xs.reduce((a, b) => a + (b - mean(xs)) ** 2, 0) / (xs.length - 1) / xs.length) : NaN);
for (const tag of ['dom', 'win']) {
  const cats = tag === 'dom' ? ['dominated'] : ['forced-win', 'avoid-loss'];
  for (const cat of cats) {
    console.log(`\n${cat} (96 simulations): positions passed per search seed`);
    const baseSeeds = all.get(baseName)?.get(tag);
    for (const [name, tags] of [...all].sort()) {
      const seeds = tags.get(tag); if (!seeds) continue;
      const ks = [...seeds.keys()].sort((a, b) => a - b);
      const counts = ks.map(s => seeds.get(s)!.filter(r => r.category === cat && passed(r)).length);
      const n = seeds.get(ks[0])!.filter(r => r.category === cat).length;
      let broken = 0, repaired = 0, raw = 0;
      for (const s of ks) for (const r of seeds.get(s)!) { if (r.category !== cat) continue; const pp = priorPass(r); if (pp === null) continue; if (s === ks[0] && pp) raw++; if (pp && !passed(r)) broken++; if (!pp && passed(r)) repaired++; }
      let vs = '';
      if (baseSeeds && name !== baseName) {
        const d = ks.filter(s => baseSeeds.has(s)).map(s => seeds.get(s)!.filter(r => r.category === cat && passed(r)).length - baseSeeds.get(s)!.filter(r => r.category === cat && passed(r)).length);
        vs = `; minus ${baseName}: ${mean(d) >= 0 ? '+' : ''}${mean(d).toFixed(2)} ± ${se(d).toFixed(2)} over ${d.length} seeds`;
      }
      console.log(`  ${name.padEnd(10)} of ${n}: ${counts.join(' ')}  mean ${mean(counts).toFixed(2)} (raw policy ${raw}); per seed ${(broken / ks.length).toFixed(2)} right priors broken, ${(repaired / ks.length).toFixed(2)} wrong ones repaired${vs}`);
    }
  }
}
