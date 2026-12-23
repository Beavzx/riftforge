// POSITION SUITE: scoring a network on the suite (the CLI is tools/position-suite.ts; docs/ai/position-suite.md).
import type { PlayerId } from '../../src/engine/types.ts';
import { makeRng } from '../../src/engine/rng.ts';
import type { CapsConfig, SearchConfig } from '../../src/ai/selfplay/config.ts';
import { encodeObservation } from '../../src/ai/encode/index.ts';
import type { EvalOptions, EvalRequest, EvalResult, Evaluator } from '../../src/ai/selfplay/evaluator.ts';
import type { FactoredEnv, EnvFilters } from '../../src/ai/selfplay/factored-env.ts';
import type { FactorOptions } from '../../src/ai/env/factored.ts';
import { Mcts, softmax } from '../../src/ai/selfplay/mcts.ts';
import { fstateWith, positionPrint, sha, suiteStates, type Category, type FChoices, type MirrorPosition, type Suite, type SuitePosition } from './lib.ts';
import { MirrorDiverged, mirrorOptions, mirrorReplay } from './mirror.ts';

/** A network whose value is negated: a deliberately broken setting for the suite's own validation. */
export class NegatedValue implements Evaluator {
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
  /** searches of a policy position: per option (in the order of the position's keys) the prior, the search's visits
   *  and its value for the decider (null = never visited). What the search saw when it left the policy's choice. */
  pri?: number[]; visits?: number[]; q?: (number | null)[];
  /** mirror rows (v0 = the game's value, v = the mirrored game's): |v0 - v|, the top option is the same one, the
   *  largest difference in an option's prior */
  dv?: number; top1?: boolean; dp?: number;
}

/** A mirror row passes when the value moves by at most this and the top option stays the same. */
export const MIRROR_TOL = 0.1;

export interface ScoreFile {
  /** capsStep: the training step the turn cap is taken at (caps.maxTurns), NOT the checkpoint's step: the checkpoint
   *  is whatever the server holds in `slot`, named by `label`. (Files written before 2026-12-23 04:40 call it `step`.) */
  label: string; suite: string; suiteSha: string; subset: string; slot: number; capsStep?: number; evaluator: string; seed: number;
  search: SearchConfig; env: EnvFilters; sims: number[]; shard: string; positions: number; sec: number;
  rows: ScoreRow[];
}

export interface ScoreSetup { env: FactoredEnv; fopts: FactorOptions; ev: Evaluator; search: SearchConfig; caps: CapsConfig; sims: number[]; slot: number; seed: number;
  /** the env is not the one the suite was verified under (a filter under test): the fingerprint is then not compared */
  otherEnv?: boolean }

/** One search per position and simulation count (0 = the policy's top option), no noise, from a seed fixed by the
 *  position's id, the simulation count and `seed`. One request is in flight at a time. */
export async function scorePositions(suite: Suite, positions: SuitePosition[], o: ScoreSetup, progress?: (done: number) => void): Promise<ScoreRow[]> {
  const { env, fopts, ev, search, caps, sims, slot, seed } = o;
  const states = suiteStates(suite, positions);
  const rows: ScoreRow[] = [];
  let done = 0;
  for (const p of positions) {
    const g = states.get(p.id)!;
    const s = fstateWith(g, p.path, fopts);
    const actor = g.pending!.player as PlayerId;
    const ch = env.choices(s, actor) as FChoices;
    const same = o.otherEnv || positionPrint(g, actor, ch.keys) === p.print;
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
        ms: Math.round(performance.now() - t1), evals: ev.count - e0,
        ...(n > 0 && p.good.length ? { pri: Array.from(pri, x => +x.toFixed(4)), visits: Array.from(r.visits), q: Array.from(r.q, x => (Number.isFinite(x) ? +x.toFixed(4) : null)) } : {}) });
    }
    progress?.(++done);
  }
  return rows;
}

/** Mirrors: the network's own answer (no search) to a decision and to the same decision with the seats exchanged. */
export async function scoreMirrors(suite: Suite, mirrors: MirrorPosition[], o: ScoreSetup): Promise<ScoreRow[]> {
  const { env, fopts, ev, slot } = o;
  const rows: ScoreRow[] = [];
  const byGame = new Map<string, MirrorPosition[]>();
  for (const x of mirrors) { let a = byGame.get(x.game); if (!a) byGame.set(x.game, a = []); a.push(x); }
  const jobs: { x: MirrorPosition; a: EvalRequest; b: EvalRequest; map: number[]; label: (i: number) => string; key: (i: number) => string }[] = [];
  for (const [gid, xs] of byGame) {
    try {
      mirrorReplay(suite.games[gid], xs.map(x => x.ply).sort((p, q) => p - q), (ply, g, m, toM) => {
        const x = xs.find(y => y.ply === ply)!;
        const p = g.pending!.player as PlayerId, q = (1 - p) as PlayerId;
        const ch = env.choices(fstateWith(g, [], fopts), p) as FChoices, chM = env.choices(fstateWith(m, [], fopts), q) as FChoices;
        const map = mirrorOptions(g, m, ch, chM, toM);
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
  return rows;
}

// ---------------------------------------------------------------- tallies

export interface Cell { ok: number; n: number; fails: string[] }
export const cell = (): Cell => ({ ok: 0, n: 0, fails: [] });
export const pct = (c: Cell) => (c.n ? `${c.ok}/${c.n}` : '-');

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

