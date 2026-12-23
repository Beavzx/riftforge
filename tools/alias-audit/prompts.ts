// ALIAS AUDIT, step 4: is the question being asked visible? The observation carries the decision kind, its source card,
// min / max / option count / hint and the options (object pointers, yes / no / done flags, hashed label words), but not
// the prompt's words. Two different questions with the same kind, source card and option shape look alike.
//   RIFTFORGE_SCHEMA=2 node --import tsx tools/alias-audit/prompts.ts --split count --every 10 --out prompts.json
// Per sampled in-step decision: key = kind | source card | hint | min,max | option shape (labels of options that point
// at no object, else "obj"); under each key the distinct prompts (numbers and card names of options removed) are counted.
import { writeFileSync } from 'node:fs';
import { argOf, eachDecision, loadGames } from './lib.ts';

const HOME = process.env.HOME ?? '';
const dir = (argOf('games', '~/position-suite/games') as string).replace(/^~/, HOME);
const split = argOf('split', 'dev') as 'dev' | 'count' | 'all';
const every = Number(argOf('every', '10'));
const out = argOf('out', 'prompts.json') as string;
const games = loadGames(dir, split);
const keys = new Map<string, Map<string, number>>();
let positions = 0, inStep = 0;
for (const rec of games) eachDecision(rec, every, (_ply, g) => {
  positions++; const d = g.pending!; if (!d.inStep) return; inStep++;
  const src = d.source ? g.objects[d.source]?.cardId ?? '?' : '-';
  const shape = (d.options ?? []).map(o => (o.objIds?.length ? 'obj' : o.label.replace(/\d+/g, 'n'))).sort().filter((x, i, a) => a.indexOf(x) === i).join('/');
  const key = `${d.kind}|${g.cards[src]?.name ?? src}|${d.hint ?? '-'}|${d.min ?? 1},${d.max ?? 1}|${shape.slice(0, 80)}`;
  const prompt = d.prompt.replace(/\(\d+ of \d+\)/g, '(k of n)').replace(/\d+/g, 'n');
  let m = keys.get(key); if (!m) keys.set(key, m = new Map());
  m.set(prompt, (m.get(prompt) ?? 0) + 1);
});
let amb = 0; const rows: { key: string; n: number; prompts: [string, number][] }[] = [];
for (const [key, m] of keys) {
  const n = [...m.values()].reduce((a, b) => a + b, 0);
  if (m.size > 1) { amb += n; rows.push({ key, n, prompts: [...m].sort((a, b) => b[1] - a[1]).slice(0, 8) }); }
}
rows.sort((a, b) => b.n - a.n);
writeFileSync(out, JSON.stringify({ split, every, games: games.length, positions, inStep, keys: keys.size, ambiguous: amb, rows }, null, 1));
console.log(`prompts: ${positions} positions, ${inStep} in-step, ${keys.size} keys, ${amb} decisions under a key with 2+ prompts (${(1000 * amb / positions).toFixed(1)} per 1,000)`);
for (const r of rows.slice(0, 25)) console.log(`${String(r.n).padStart(5)}  ${r.key}\n        ${r.prompts.map(([p, k]) => `${k}x "${p.slice(0, 70)}"`).join(' | ')}`);
