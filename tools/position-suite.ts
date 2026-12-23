// POSITION SUITE: score a network (raw policy, or search at given simulation counts) on positions whose answer is
// known for certain. docs/ai/position-suite.md has the categories and how every position was verified.
//
//   RIFTFORGE_SCHEMA=2 node --import tsx tools/position-suite.ts score --run <bundle> --port 48020 [--slot 0]
//        [--sims 0,96,400] [--subset fast|all] [--category forced-win,avoid-loss] [--seed 1] [--shard k/n]
//        [--search '{"cScale":0.1,"qRescale":true}'] [--env '{"hidePoorerTwins":true}']
//        [--evaluator net|uniform|negvalue] [--suite file] [--label name] --out results.json
//   node --import tsx tools/position-suite.ts report results-a.json [results-b.json ...] [--fails] [--md out.md]
//   node --import tsx tools/position-suite.ts list [--subset fast] [--category ...]
//   node --import tsx tools/position-suite.ts show <position id>
// (scripts/position-suite.sh starts CPU inference servers for one or more checkpoints, runs `score` in parallel and
// prints the report.)
//
// score: for every position and every simulation count, one search with no noise from a fixed seed (the position's id,
// the simulation count and --seed), exactly as an eval game or the website decides; 0 simulations = the policy's top
// option. One request is in flight at a time, so with one process per inference server every batch is one request and
// a rerun gives the same floats, hence the same choices. The search settings are the bundle's evalSearch (resolved.json)
// with --search merged over it; the move filters are the bundle's env with --env merged over it.
//   policy test  forced-win: the chosen option is one proved to win (`good`). avoid-loss and dominated: the chosen
//                option is not one proved wrong (`bad`). An option the suite does not know at all (a changed env can
//                offer new ones) is reported as "not in the suite" and never passes.
//   value test   the sign of the network's own value at the root (v0), and of the search's value, for positions that
//                are won or lost for certain.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadResolved, maxTurnsAt, type SearchConfig } from '../src/ai/selfplay/config.ts';
import { InferenceClient } from '../src/ai/selfplay/client.ts';
import { UniformEvaluator, type Evaluator } from '../src/ai/selfplay/evaluator.ts';
import { FactoredEnv, type EnvFilters } from '../src/ai/selfplay/factored-env.ts';
import { CATEGORIES, describePosition, loadSuite, sha, suiteStates, SUITE_FILE, type Suite, type SuitePosition } from './position-suite/lib.ts';
import { cell, NegatedValue, pct, scoreMirrors, scorePositions, tally, type Cell, type ScoreFile, type ScoreRow, type ScoreSetup } from './position-suite/score.ts';

function arg(n: string, d?: string) { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; }
const flag = (n: string) => process.argv.includes(`--${n}`);

function pick(suite: Suite): SuitePosition[] {
  const subset = arg('subset', 'all');
  const cats = arg('category')?.split(',');
  const ids = arg('ids')?.split(',');
  return suite.positions.filter(p => (subset !== 'fast' || p.fast) && (!cats || cats.includes(p.category)) && (!ids || ids.includes(p.id)));
}

async function score() {
  const runDir = arg('run'); if (!runDir) throw new Error('--run required (a bundle with resolved.json; its servers hold the checkpoints)');
  const out = arg('out'); if (!out) throw new Error('--out required');
  const suiteFile = arg('suite', SUITE_FILE)!;
  const suite = loadSuite(suiteFile);
  const cfg = loadResolved(runDir);
  const env0: EnvFilters = { ...cfg.env, ...(arg('env') ? JSON.parse(arg('env')!) : {}) };
  delete (env0 as { kind?: string }).kind;
  const search: SearchConfig = { ...cfg.evalSearch, ...(arg('search') ? JSON.parse(arg('search')!) : {}) };
  const sims = arg('sims', '0,96')!.split(',').map(Number);
  const slot = Number(arg('slot', '0'));
  const seed = Number(arg('seed', '1'));
  const [sk, sn] = arg('shard', '0/1')!.split('/').map(Number);
  const evalKind = arg('evaluator', 'net')!;
  // the turn cap of trained play (caps.maxTurns falls with the training step); not the checkpoint's step
  const capsStep = Number(arg('caps-step', '258000'));
  const caps = { ...cfg.caps, maxTurns: maxTurnsAt(cfg.caps, capsStep) };
  let ev: Evaluator;
  if (evalKind === 'uniform') ev = new UniformEvaluator();
  else {
    const c = await InferenceClient.connect({ host: arg('host', '127.0.0.1'), port: Number(arg('port', String(cfg.servers.ports[0]))), clientId: 9800 + sk });
    ev = evalKind === 'negvalue' ? new NegatedValue(c) : c;
  }
  const env = new FactoredEnv({}, env0);
  const fopts = env0.legendPayment ? { payment: 'addSaving' as const } : {};
  const canonEnv = (e: EnvFilters) => JSON.stringify(Object.entries(e).filter(([, v]) => v).map(([k]) => k).sort());
  const setup: ScoreSetup = { env, fopts, ev, search, caps, sims, slot, seed, otherEnv: canonEnv(env0) !== canonEnv(suite.env) };
  const mine = pick(suite).filter((_, i) => i % sn === sk);
  const t0 = performance.now();
  const rows = await scorePositions(suite, mine, setup, done => { if (done % 20 === 0) console.error(`[suite ${sk}/${sn}] ${done}/${mine.length} positions, ${((performance.now() - t0) / 1000).toFixed(0)}s`); });
  const cats = arg('category')?.split(',');
  const mirrors = (suite.mirrors ?? []).filter(x => (arg('subset', 'all') !== 'fast' || x.fast) && (!cats || cats.includes('mirror')) && !arg('ids')).filter((_, i) => i % sn === sk);
  if (mirrors.length && evalKind !== 'uniform' && sims.includes(0)) rows.push(...await scoreMirrors(suite, mirrors, setup));
  const file: ScoreFile = { label: arg('label', `slot${slot}`)!, suite: suiteFile, suiteSha: sha(readFileSync(suiteFile), 12), subset: arg('subset', 'all')!, slot, capsStep, evaluator: evalKind, seed,
    search, env: env0, sims, shard: `${sk}/${sn}`, positions: mine.length, sec: (performance.now() - t0) / 1000, rows };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(file));
  await ev.close?.();
  process.exit(0);
}

// ---------------------------------------------------------------- report

function report() {
  const files = process.argv.slice(3).filter(a => !a.startsWith('--') && a.endsWith('.json'));
  if (!files.length) throw new Error('report: give one or more results files');
  const parts = files.map(f => JSON.parse(readFileSync(f, 'utf8')) as ScoreFile);
  const suite = loadSuite(arg('suite', parts[0].suite)!);
  // shards of one run share a label: merge them
  const byLabel = new Map<string, { f: ScoreFile; rows: ScoreRow[]; sec: number; shards: number }>();
  for (const f of parts) { const e = byLabel.get(f.label); if (e) { e.rows.push(...f.rows); e.sec = Math.max(e.sec, f.sec); e.shards++; e.f = { ...e.f, sims: [...new Set([...e.f.sims, ...f.sims])].sort((a, b) => a - b) }; } else byLabel.set(f.label, { f, rows: [...f.rows], sec: f.sec, shards: 1 }); }
  // a position scored twice under one label (a later file given after an earlier one): the later row counts
  for (const e of byLabel.values()) { const last = new Map<string, ScoreRow>(); for (const r of e.rows) last.set(`${r.id}|${r.sims}`, r); e.rows = [...last.values()]; }
  const cats = CATEGORIES.filter(c => suite.positions.some(p => p.category === c && p.good.length));
  const L: string[] = [];
  const total = (cs: Record<string, Cell>) => { const t = cell(); for (const c of Object.values(cs)) { t.ok += c.ok; t.n += c.n; } return t; };
  // the chance baseline: the expected score of a uniformly random option
  const scored = new Set([...byLabel.values()].flatMap(e => e.rows.map(r => r.id)));
  const base: Record<string, { s: number; n: number }> = {};
  for (const p of suite.positions) if (p.good.length && scored.has(p.id)) { const b = (base[p.category] ??= { s: 0, n: 0 }); b.s += p.pRandom; b.n++; }
  const bs = Object.values(base).reduce((a, b) => ({ s: a.s + b.s, n: a.n + b.n }), { s: 0, n: 0 });
  L.push(`| setting | ${cats.join(' | ')} | all policy tests | value sign, won (net / search) | value sign, lost (net / search) | seats exchanged (mean value change) | time |`);
  L.push(`|---|${cats.map(() => '---|').join('')}---|---|---|---|---|`);
  L.push(`| a random option (expected) | ${cats.map(c => (base[c] ? `${base[c].s.toFixed(1)}/${base[c].n}` : '-')).join(' | ')} | ${bs.s.toFixed(1)}/${bs.n} | | | | |`);
  const failLines: string[] = [];
  for (const [label, e] of byLabel) {
    for (const n of e.f.sims) {
      const rows = e.rows.filter(r => r.sims === n);
      const t = tally(rows, suite);
      const name = `${label}, ${n === 0 ? 'raw policy' : `${n} sims`}`;
      const secs = rows.reduce((a, r) => a + r.ms, 0) / 1000;
      L.push(`| ${name} | ${cats.map(c => pct(t.policy[c] ?? cell())).join(' | ')} | ${pct(total(t.policy))} | ${pct(t.valueRaw.won)} / ${pct(t.valueSearch.won)} | ${pct(t.valueRaw.lost)} / ${pct(t.valueSearch.lost)} | ${t.mirror.n ? `${pct(t.mirror)} (${t.mirrorDv.toFixed(3)})` : '-'} | ${secs.toFixed(0)}s${t.drift ? ` (${t.drift} positions differ from the suite's fingerprint)` : ''} |`);
      for (const c of cats) for (const x of t.policy[c]?.fails ?? []) failLines.push(`- ${name}, ${c}: ${x}`);
      for (const k of ['won', 'lost'] as const) for (const x of t.valueRaw[k].fails) failLines.push(`- ${name}, value sign (${k}), net: ${x}`);
      for (const x of t.mirror.fails) failLines.push(`- ${name}, seats exchanged: ${x}`);
    }
  }
  const text = L.join('\n') + (flag('fails') ? '\n\n' + failLines.join('\n') : '');
  console.log(text);
  for (const [label, e] of byLabel) console.log(`\n${label}: ${new Set(e.rows.map(r => r.id)).size} positions, ${e.shards} process(es), wall time of the slowest ${e.sec.toFixed(0)}s; search ${JSON.stringify({ sims: e.f.sims, slot: e.f.slot, evaluator: e.f.evaluator })}`);
  if (arg('md')) writeFileSync(arg('md')!, text + '\n');
}

function list() {
  const suite = loadSuite(arg('suite', SUITE_FILE)!);
  const ps = pick(suite);
  const by: Record<string, number> = {};
  for (const p of ps) { by[p.category] = (by[p.category] ?? 0) + 1; console.log(`${p.id.padEnd(16)} ${p.category.padEnd(11)} ${p.deck.padEnd(17)} vs ${p.opp.padEnd(17)} t${String(p.turn).padStart(2)} ${p.kind.padEnd(14)} n=${String(p.keys.length).padStart(2)} good=${p.good.length} value=${p.value}${p.fast ? ' fast' : ''}`); }
  console.log(JSON.stringify(by), ps.length, 'positions');
}

function show() {
  const suite = loadSuite(arg('suite', SUITE_FILE)!);
  const p = suite.positions.find(x => x.id === process.argv[3]);
  if (!p) throw new Error(`no position ${process.argv[3]}`);
  const g = suiteStates(suite, [p]).get(p.id)!;
  console.log(`${p.id} (${p.category}${p.strength ? `, ${p.strength}` : ''}): ${p.deck} against ${p.opp}, game ${p.game} after ${p.ply} actions${p.path.length ? `, sub-choices ${p.path.join(' > ')}` : ''}`);
  console.log(`decision: ${p.kind} "${p.prompt}"`);
  for (const l of describePosition(g, p.actor)) console.log('  ' + l);
  // forced-win: an option is right (it wins) or wrong. avoid-loss and dominated: an option is WRONG (proved) or it
  // passes: "ok" was compared and not shown wrong, "open" was not settled
  const mark = (i: number) => (p.bad.includes(i) ? 'WRONG' : !p.good.length ? '     ' : p.test === 'avoid-bad' ? (p.good.includes(i) ? 'ok   ' : 'open ') : p.good.includes(i) ? 'right' : 'open ');
  p.keys.forEach((_, i) => console.log(`  ${mark(i)} [${i}] ${p.labels[i]}${p.proof.W ? `  W:${p.proof.W[i]}` : ''}${p.proof.L ? `  L:${p.proof.L[i]}` : ''}${p.proof.S ? `  S:${p.proof.S[i]}` : ''}${p.proof.safeWorld ? `  world:${p.proof.safeWorld[i]}` : ''}`));
  console.log(`value: ${p.value > 0 ? 'won for certain (value must be positive)' : p.value < 0 ? 'lost for certain (value must be negative)' : 'no claim'}`);
  console.log(`why: ${p.reason}`);
}

const cmd = process.argv[2];
const run = cmd === 'score' ? score() : cmd === 'report' ? Promise.resolve(report()) : cmd === 'list' ? Promise.resolve(list()) : cmd === 'show' ? Promise.resolve(show())
  : Promise.reject(new Error('usage: position-suite.ts score|report|list|show (see the header of this file)'));
run.catch(e => { console.error(`[suite] fatal: ${(e as Error).stack ?? e}`); process.exit(2); });
