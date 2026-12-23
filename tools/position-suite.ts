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
import type { PlayerId } from './../src/engine/types.ts';
import { makeRng } from '../src/engine/rng.ts';
import { loadResolved, maxTurnsAt, type SearchConfig } from '../src/ai/selfplay/config.ts';
import { InferenceClient } from '../src/ai/selfplay/client.ts';
import { UniformEvaluator, type EvalOptions, type EvalRequest, type EvalResult, type Evaluator } from '../src/ai/selfplay/evaluator.ts';
import { FactoredEnv, type EnvFilters } from '../src/ai/selfplay/factored-env.ts';
import { Mcts, softmax } from '../src/ai/selfplay/mcts.ts';
import { encodeObservation } from '../src/ai/encode/index.ts';
import { CATEGORIES, describePosition, fstateWith, loadSuite, positionPrint, sha, suiteStates, SUITE_FILE, type Category, type FChoices, type MirrorPosition, type Suite, type SuitePosition } from './position-suite/lib.ts';
import { MirrorDiverged, mirrorOptions, mirrorReplay } from './position-suite/mirror.ts';

function arg(n: string, d?: string) { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; }
const flag = (n: string) => process.argv.includes(`--${n}`);

/** A network whose value is negated: a deliberately broken setting for the suite's own validation. */
class NegatedValue implements Evaluator {
  constructor(private inner: Evaluator) {}
  get count() { return this.inner.count; }
  async evaluate(req: EvalRequest, slot?: number, opts?: EvalOptions): Promise<EvalResult> { const r = await this.inner.evaluate(req, slot, opts); return { ...r, value: -r.value }; }
  close() { return this.inner.close?.(); }
}

export interface ScoreRow {
  id: string; category: Category | 'mirror'; sims: number;
  /** key and label of the chosen option; good / bad per the suite; 'other' = an option the suite does not list */
  choice: string; label: string; cls: 'good' | 'bad' | 'other' | 'none';
  /** the network's value of the root for the decider, the search's value, the prior's mass on the options proved right
   *  and on the options proved wrong */
  v0: number; v: number; pGood: number | null; pBad: number | null;
  /** the position as rebuilt here is the one the suite verified (same fingerprint) */
  same: boolean;
  ms: number; evals: number;
  /** mirror rows (v0 = the game's value, v = the mirrored game's): |v0 - v|, the top option is the same one, the
   *  largest difference in an option's prior */
  dv?: number; top1?: boolean; dp?: number;
}

/** A mirror row passes when the value moves by at most this and the top option stays the same. */
export const MIRROR_TOL = 0.1;

export interface ScoreFile {
  label: string; suite: string; suiteSha: string; subset: string; slot: number; step?: number; evaluator: string; seed: number;
  search: SearchConfig; env: EnvFilters; sims: number[]; shard: string; positions: number; sec: number;
  rows: ScoreRow[];
}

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
  const step = Number(arg('step', '258000'));
  const caps = { ...cfg.caps, maxTurns: maxTurnsAt(cfg.caps, step) };
  let ev: Evaluator;
  if (evalKind === 'uniform') ev = new UniformEvaluator();
  else {
    const c = await InferenceClient.connect({ host: arg('host', '127.0.0.1'), port: Number(arg('port', String(cfg.servers.ports[0]))), clientId: 9800 + sk });
    ev = evalKind === 'negvalue' ? new NegatedValue(c) : c;
  }
  const env = new FactoredEnv({}, env0);
  const fopts = env0.legendPayment ? { payment: 'addSaving' as const } : {};
  const all = pick(suite);
  const mine = all.filter((_, i) => i % sn === sk);
  const states = suiteStates(suite, mine);
  const rows: ScoreRow[] = [];
  const t0 = performance.now();
  for (const p of mine) {
    const g = states.get(p.id)!;
    const s = fstateWith(g, p.path, fopts);
    const actor = g.pending!.player as PlayerId;
    const ch = env.choices(s, actor) as FChoices;
    const same = positionPrint(g, actor, ch.keys) === p.print;
    const good = new Set(p.good.map(i => p.keys[i])), bad = new Set(p.bad.map(i => p.keys[i]));
    for (const n of sims) {
      const t1 = performance.now();
      const e0 = ev.count;
      if (ch.n < 2) {
        // a filter left one option: nothing to choose (it passes if that option does)
        const k = ch.keys[0];
        rows.push({ id: p.id, category: p.category, sims: n, choice: k, label: ch.node.choice.options[ch.map[0]].label, cls: good.has(k) ? 'good' : bad.has(k) ? 'bad' : p.good.length ? 'other' : 'none', v0: NaN, v: NaN, pGood: null, pBad: null, same, ms: 0, evals: 0 });
        continue;
      }
      const rng = makeRng((parseInt(sha(p.id, 8), 16) ^ Math.imul(n + 1, 0x9e3779b1) ^ Math.imul(seed, 0x85ebca6b)) >>> 0);
      const m = new Mcts(env, ev, { ...search, fullSims: n }, caps);
      const r = await m.search(s, actor, ch, { sims: n, noise: false, rng, slot, moveNumber: 30 });
      const k = ch.keys[r.choice];
      const pri = softmax(r.logits);
      let pGood: number | null = null, pBad: number | null = null;
      if (p.good.length) { pGood = 0; pBad = 0; ch.keys.forEach((key, i) => { if (good.has(key)) pGood! += pri[i]; else if (bad.has(key)) pBad! += pri[i]; }); }
      rows.push({ id: p.id, category: p.category, sims: n, choice: k, label: ch.node.choice.options[ch.map[r.choice]].label,
        cls: !p.good.length ? 'none' : good.has(k) ? 'good' : bad.has(k) ? 'bad' : 'other', v0: r.rootValue, v: r.value, pGood, pBad, same,
        ms: Math.round(performance.now() - t1), evals: ev.count - e0 });
    }
    if (rows.length % 20 < sims.length) console.error(`[suite ${sk}/${sn}] ${rows.length / sims.length | 0}/${mine.length} positions, ${((performance.now() - t0) / 1000).toFixed(0)}s`);
  }
  // ---- mirrors: the network's own answer (no search) to a decision and to the same decision with the seats exchanged
  const cats = arg('category')?.split(',');
  const mirrors = (suite.mirrors ?? []).filter(x => (arg('subset', 'all') !== 'fast' || x.fast) && (!cats || cats.includes('mirror')) && !arg('ids')).filter((_, i) => i % sn === sk);
  if (mirrors.length && evalKind !== 'uniform' && sims.includes(0)) {
    const byGame = new Map<string, MirrorPosition[]>();
    for (const x of mirrors) { let a = byGame.get(x.game); if (!a) byGame.set(x.game, a = []); a.push(x); }
    const jobs: { x: MirrorPosition; a: EvalRequest; b: EvalRequest; map: number[]; label: (i: number) => string; key: (i: number) => string }[] = [];
    for (const [gid, xs] of byGame) {
      try {
        mirrorReplay(suite.games[gid], xs.map(x => x.ply).sort((p, q) => p - q), (ply, g, m, toM) => {
          const x = xs.find(y => y.ply === ply)!;
          const p = g.pending!.player as PlayerId, q = (1 - p) as PlayerId;
          const ch = env.choices(fstateWith(g, [], fopts), p) as FChoices, chM = env.choices(fstateWith(m, [], fopts), q) as FChoices;
          const map = mirrorOptions(g, ch, chM, toM);
          if (!map) return;
          const oa = encodeObservation(g, p), ob = encodeObservation(m, q);
          jobs.push({ x, a: { obs: oa, acts: ch.encode(oa) }, b: { obs: ob, acts: chM.encode(ob) }, map, label: i => ch.node.choice.options[ch.map[i]].label, key: i => ch.keys[i] });
        });
      } catch (e) { if (!(e instanceof MirrorDiverged)) throw e; }
    }
    for (const j of jobs) {
      const t1 = performance.now();
      const ra = await ev.evaluate(j.a, slot), rb = await ev.evaluate(j.b, slot);
      const pa = softmax(ra.logits), pb = softmax(rb.logits);
      let ta = 0, tb = 0, dp = 0;
      for (let i = 0; i < pa.length; i++) { if (pa[i] > pa[ta]) ta = i; if (pb[j.map[i]] > pb[j.map[tb]]) tb = i; dp = Math.max(dp, Math.abs(pa[i] - pb[j.map[i]])); }
      const dv = Math.abs(ra.value - rb.value);
      rows.push({ id: j.x.id, category: 'mirror', sims: 0, choice: j.key(ta), label: j.label(ta), cls: dv <= MIRROR_TOL && ta === tb ? 'good' : 'bad', v0: ra.value, v: rb.value, pGood: null, pBad: null,
        same: true, ms: Math.round(performance.now() - t1), evals: 2, dv, top1: ta === tb, dp });
    }
  }
  const file: ScoreFile = { label: arg('label', `slot${slot}`)!, suite: suiteFile, suiteSha: sha(readFileSync(suiteFile), 12), subset: arg('subset', 'all')!, slot, step, evaluator: evalKind, seed,
    search, env: env0, sims, shard: `${sk}/${sn}`, positions: mine.length, sec: (performance.now() - t0) / 1000, rows };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(file));
  await ev.close?.();
  process.exit(0);
}

// ---------------------------------------------------------------- report

interface Cell { ok: number; n: number; fails: string[] }
const cell = (): Cell => ({ ok: 0, n: 0, fails: [] });
const pct = (c: Cell) => (c.n ? `${c.ok}/${c.n}` : '-');

/** Policy cells per category and value cells (won / lost) for one (label, sims) setting. */
export function tally(rows: ScoreRow[], suite: Suite): { policy: Record<string, Cell>; valueRaw: Record<string, Cell>; valueSearch: Record<string, Cell>; mirror: Cell; mirrorDv: number; drift: number } {
  const byId = new Map(suite.positions.map(p => [p.id, p]));
  const policy: Record<string, Cell> = {}, valueRaw: Record<string, Cell> = { won: cell(), lost: cell() }, valueSearch: Record<string, Cell> = { won: cell(), lost: cell() };
  const mirror = cell();
  let drift = 0, dvSum = 0;
  for (const r of rows) {
    if (r.category === 'mirror') {
      mirror.n++; dvSum += r.dv ?? 0;
      if (r.cls === 'good') mirror.ok++; else mirror.fails.push(`${r.id} (value ${r.v0.toFixed(2)} / ${r.v.toFixed(2)} mirrored${r.top1 ? '' : ', another top option'})`);
      continue;
    }
    const p = byId.get(r.id); if (!p) continue;
    if (!r.same) drift++;
    if (p.good.length) {
      const c = (policy[p.category] ??= cell());
      const known = p.keys.includes(r.choice);
      const pass = known && (p.test === 'avoid-bad' ? r.cls !== 'bad' : r.cls === 'good');
      c.n++; if (pass) c.ok++; else c.fails.push(`${r.id} (${r.label}${known ? '' : ', not in the suite'})`);
    }
    if (p.value !== 0 && Number.isFinite(r.v0)) {
      const k = p.value > 0 ? 'won' : 'lost';
      valueRaw[k].n++; if (Math.sign(r.v0) === p.value) valueRaw[k].ok++; else valueRaw[k].fails.push(`${r.id} (v0 ${r.v0.toFixed(2)})`);
      valueSearch[k].n++; if (Math.sign(r.v) === p.value) valueSearch[k].ok++; else valueSearch[k].fails.push(`${r.id} (v ${r.v.toFixed(2)})`);
    }
  }
  return { policy, valueRaw, valueSearch, mirror, mirrorDv: mirror.n ? dvSum / mirror.n : 0, drift };
}

function report() {
  const files = process.argv.slice(3).filter(a => !a.startsWith('--') && a.endsWith('.json'));
  if (!files.length) throw new Error('report: give one or more results files');
  const parts = files.map(f => JSON.parse(readFileSync(f, 'utf8')) as ScoreFile);
  const suite = loadSuite(arg('suite', parts[0].suite)!);
  // shards of one run share a label: merge them
  const byLabel = new Map<string, { f: ScoreFile; rows: ScoreRow[]; sec: number; shards: number }>();
  for (const f of parts) { const e = byLabel.get(f.label); if (e) { e.rows.push(...f.rows); e.sec = Math.max(e.sec, f.sec); e.shards++; } else byLabel.set(f.label, { f, rows: [...f.rows], sec: f.sec, shards: 1 }); }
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
  p.keys.forEach((_, i) => console.log(`  ${p.good.includes(i) ? 'right' : p.bad.includes(i) ? 'WRONG' : p.good.length ? 'open ' : '     '} [${i}] ${p.labels[i]}${p.proof.W ? `  W:${p.proof.W[i]}` : ''}${p.proof.L ? `  L:${p.proof.L[i]}` : ''}${p.proof.S ? `  S:${p.proof.S[i]}` : ''}${p.proof.safeWorld ? `  world:${p.proof.safeWorld[i]}` : ''}`));
  console.log(`value: ${p.value > 0 ? 'won for certain (value must be positive)' : p.value < 0 ? 'lost for certain (value must be negative)' : 'no claim'}`);
  console.log(`why: ${p.reason}`);
}

const cmd = process.argv[2];
const run = cmd === 'score' ? score() : cmd === 'report' ? Promise.resolve(report()) : cmd === 'list' ? Promise.resolve(list()) : cmd === 'show' ? Promise.resolve(show())
  : Promise.reject(new Error('usage: position-suite.ts score|report|list|show (see the header of this file)'));
run.catch(e => { console.error(`[suite] fatal: ${(e as Error).stack ?? e}`); process.exit(2); });
