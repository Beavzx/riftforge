// POSITION SUITE: check a position's certificate again, from scratch and by a second route.
//
//   RIFTFORGE_SCHEMA=2 node --import tsx tools/position-suite/verify.ts [--suite file] [--subset fast] [--category dominated,...] [--shard k/n]
//        [--carriers 2] [--worlds 4] [--budget 4000] [--out problems.jsonl]
//
// Run it after any engine or env change: a position whose replay no longer gives the verified position, or whose proof
// no longer holds, is listed (exit code 1) and must be dropped or rebuilt (build.ts) before the suite is trusted again.
//
// For every position:
//   1. the replay gives the same decision: same options in the same order, same fingerprint (lib.ts positionPrint);
//   2. the proofs are run again with a large budget (solve.ts via mine.ts classify, twins.ts) and must give the
//      classification the suite stores;
//   3. the same again from `carriers` other worlds: the state with everything the decider cannot see re-dealt
//      (src/ai/determinize.ts, seen-card memory kept). A proof that depended on the cards the recorded game happened to
//      hold would differ there. Two claims need only one witness world, which the recorded state is: "no certain win
//      after this option" (from a re-dealt state it may stay unsettled, but must never come out as a certain win) and
//      "survives in at least one world" (looked for once);
//   4. a second route, full information: in `worlds` sampled worlds, a plain two-player search that sees everything
//      (no hidden-card handling at all) must agree with what a certificate implies: an option that wins for certain
//      wins in each of them, one that loses for certain loses in each, one that is certain to survive survives in each.
//   5. dominated answers: from the two positions (the dominated answer's and its twin's) the same random legal moves
//      are played, chosen among what the poorer side may do; the richer side must be allowed every one of them, and a
//      move that succeeds for the poorer side must not be undone for the richer one. (A run ends where the two games
//      part ways in the richer side's favour: it is offered a payment the poorer side cannot afford.)
import { appendFileSync, writeFileSync } from 'node:fs';
import { applyAction, getLegalActions } from '../../src/engine/index.ts';
import type { Action, GameState, PlayerId } from '../../src/engine/types.ts';
import { makeRng } from '../../src/engine/rng.ts';
import { determinize } from '../../src/ai/determinize.ts';
import { RollbackError } from '../../src/ai/selfplay/env.ts';
import type { FactoredEnv, FState } from '../../src/ai/selfplay/factored-env.ts';
import { fstateAt, liveEnv, loadSuite, positionPrint, readJsonl, sha, suiteStates, SUITE_FILE, type FChoices, type Suite, type SuitePosition } from './lib.ts';
import { fullEnv, hasExtraPoints, solveCtx } from './mine.ts';
import { playForced, prove, stopAfterHold, stopThisTurn, type Proof, type Verdict } from './solve.ts';
import { split, settled, twins } from './twins.ts';

function arg(n: string, d?: string) { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; }

export interface VerifyOpts {
  /** steps (and world listings) per proof that has to come out as the suite says */
  budget: number;
  /** steps for "certain to survive" on an option that only has to survive in some world (it usually is not certain) */
  softBudget?: number;
  carriers: number; worlds: number; playOn: number;
}
export const VERIFY_DEFAULTS: VerifyOpts = { budget: 2500, softBudget: 1200, carriers: 2, worlds: 4, playOn: 6 };

const code = (v: Verdict | undefined) => (v === 'yes' ? 'Y' : v === 'no' ? 'n' : v === 'unknown' ? '?' : '-');
export const codes = (vs?: Verdict[]) => (vs ? vs.map(code).join('') : undefined);
export const worldCodes = (xs?: (boolean | null)[]) => (xs ? xs.map(x => (x === true ? 'T' : x === false ? 'f' : '?')).join('') : undefined);

/** Route 2 (and 3, from a re-dealt state): the proofs the position's category rests on, run again. '' when they hold. */
function recheck(p: SuitePosition, g: GameState, envMine: FactoredEnv, envFull: FactoredEnv, o: VerifyOpts, extra: boolean, seed: number, carrier = false): string {
  const me = p.actor, opp = (1 - me) as PlayerId;
  const s0 = fstateAt(g, p.path);
  const ch = envMine.choices(s0, me) as FChoices;
  if (ch.n !== p.keys.length || ch.keys.some((k, i) => k !== p.keys[i])) return 'the options differ';
  const ctx = () => solveCtx(g, me, envMine, envFull, extra, o.budget);
  const PW = { prover: me, goal: 'win' as const, stop: stopThisTurn(g.turn), turn0: g.turn };
  const stop = stopAfterHold(g, me);
  const PL = { prover: opp, goal: 'win' as const, stop, turn0: g.turn }, PS = { prover: me, goal: 'survive' as const, stop, turn0: g.turn };
  if (p.category === 'value-won') { const v = prove(ctx(), s0, PW).verdict; return v === 'yes' ? '' : `a certain win this turn is not found (${v})`; }
  if (p.category === 'value-lost') { const v = prove(ctx(), s0, PL).verdict; return v === 'yes' ? '' : `not every option is a certain loss (${v})`; }
  for (let i = 0; i < ch.n; i++) {
    let kid: FState;
    try { kid = envMine.step(s0, i, ch); } catch (e) { if (e instanceof RollbackError) return `option ${i} (${p.labels[i]}) rolls back`; throw e; }
    if (p.category === 'forced-win') {
      const want = p.good.includes(i) ? 'yes' : 'no';
      const v = prove(ctx(), kid, PW).verdict;
      // "no certain win" needs one world in which the decider cannot force it, and the recorded state supplies it: from
      // a re-dealt state the search may fail to settle (a drawn card it may not use), but it must never find a certain win
      if (v !== want && !(carrier && want === 'no' && v === 'unknown')) return `option ${i} (${p.labels[i]}): certain win this turn is ${v}, the suite says ${want}`;
    } else if (p.category === 'avoid-loss') {
      if (p.bad.includes(i)) {
        const v = prove(ctx(), kid, PL).verdict;
        if (v !== 'yes') return `option ${i} (${p.labels[i]}): a certain loss is not found (${v})`;
      } else if (p.good.includes(i)) {
        const sure = p.proof.S?.[i] === 'Y';
        // an option that only has to survive in some world: the set of possible worlds is the same from any re-dealt
        // state, so the witness is looked for once, from the recorded state
        if (!sure && carrier) continue;
        const v = prove(sure ? ctx() : solveCtx(g, me, envMine, envFull, extra, o.softBudget ?? o.budget), kid, PS).verdict;
        if (v === 'yes') continue;
        if (sure) return `option ${i} (${p.labels[i]}): certain survival is not found (${v})`;
        let safe = false;
        const wr = makeRng(seed * 7 + i + 1);
        for (let w = 0; w < Math.max(8, o.worlds) && !safe; w++) {
          try { safe = prove({ ...ctx(), fullInfo: true }, envFull.determinize(kid, me, wr, { known: true }), PS).verdict === 'yes'; } catch { /* no world */ }
        }
        if (!safe) return `option ${i} (${p.labels[i]}): no sampled world in which it survives`;
      }
    }
  }
  return '';
}

/** Route 4: sampled worlds, full information. */
function fullInfoCheck(p: SuitePosition, g: GameState, envMine: FactoredEnv, envFull: FactoredEnv, o: VerifyOpts, extra: boolean): string {
  const me = p.actor, opp = (1 - me) as PlayerId;
  const s0 = fstateAt(g, p.path);
  const ch = envMine.choices(s0, me) as FChoices;
  const rng = makeRng(parseInt(sha(p.id, 8), 16) ^ 0x51ed);
  const PW = { prover: me, goal: 'win' as const, stop: stopThisTurn(g.turn), turn0: g.turn };
  const stop = stopAfterHold(g, me);
  const PL = { prover: opp, goal: 'win' as const, stop, turn0: g.turn }, PS = { prover: me, goal: 'survive' as const, stop, turn0: g.turn };
  const full = () => ({ ...solveCtx(g, me, envMine, envFull, extra, o.budget), fullInfo: true });
  for (let i = 0; i < ch.n; i++) {
    const claims: [string, Proof][] = [];
    if (p.proof.W?.[i] === 'Y') claims.push(['wins for certain', PW]);
    if (p.proof.L?.[i] === 'Y') claims.push(['loses for certain', PL]);
    if (p.proof.S?.[i] === 'Y') claims.push(['is certain to survive', PS]);
    if (!claims.length) continue;
    let kid: FState;
    try { kid = envMine.step(s0, i, ch); } catch (e) { if (e instanceof RollbackError) return `option ${i} rolls back`; throw e; }
    for (let w = 0; w < o.worlds; w++) {
      let world: FState;
      try { world = envFull.determinize(kid, me, rng, { known: true }); } catch { continue; }
      for (const [what, P] of claims) {
        const v = prove(full(), world, P).verdict;
        if (v === 'no') return `option ${i} (${p.labels[i]}) ${what} per the suite, but not in sampled world ${w} with full information`;
      }
    }
  }
  return '';
}

const isMana = (a: Action) => a.type === 'activate' && (a.abilityIndex === 950 || a.abilityIndex === 951);

/** Route 5: play the same random moves from a dominated answer's position and from its twin's. */
function playOnCheck(p: SuitePosition, g: GameState, envMine: FactoredEnv, envFull: FactoredEnv, o: VerifyOpts): string {
  const me = p.actor;
  const s0 = fstateAt(g, p.path);
  const ch = envMine.choices(s0, me) as FChoices;
  const end = (i: number): GameState | null => {
    let k: FState;
    try { k = envMine.step(s0, i, ch); } catch { return null; }
    if (!settled(k.g)) { const f = playForced(solveCtx(g, me, envMine, envFull, true, 64), k, settled); if (!f) return null; k = f.s; }
    return k.g;
  };
  const rng = makeRng(parseInt(sha(p.id, 8), 16) ^ 0x7a11);
  for (const [a, b] of Object.entries(p.proof.dominatedBy ?? {})) {
    const A0 = end(Number(a)), B0 = end(b);
    if (!A0 || !B0) return `option ${a} or its twin ${b} no longer settles`;
    for (let run = 0; run < o.playOn; run++) {
      let A = A0, B = B0;
      for (let t = 0; t < 25 && A.pending && A.winner === null; t++) {
        // the poorer side's moves (bare rune abilities aside: both sides can make the same Energy another way)
        const legal = getLegalActions(A, A.pending.player).filter(x => x.type !== 'concede' && x.type !== 'cancel' && !isMana(x));
        if (!legal.length) break;
        const act = legal[Math.floor(rng() * legal.length)];
        let ra, rb;
        try { ra = applyAction(A, act); } catch { break; }
        try { rb = applyAction(B, act); } catch (e) {
          // "ready this rune" is only offered where the rune is exhausted: the richer side has it ready already
          const runes = new Set(B.players[me].runesInPlay);
          if (act.type === 'choose' && act.optionIds.some(id => runes.has(id) && !B.objects[id].exhausted)) break;
          return `after option ${a} a move is legal that is not after its twin ${b}: ${JSON.stringify(act).slice(0, 100)} (${(e as Error).message.slice(0, 80)})`;
        }
        const rolledA = ra.events[0]?.type === 'rollback', rolledB = rb.events[0]?.type === 'rollback';
        if (rolledA) { if (!rolledB) { /* the richer side could pay for it: the games part ways, which is fine */ } break; }
        if (rolledB) return `a move rolls back after the twin ${b} but not after option ${a}`;
        A = ra.state; B = rb.state;
        // from here on the two games may part ways for a reason that favours the richer side (it is offered a payment the
        // poorer side cannot afford; the automatic payer exhausts or recycles another rune): then this run ends
        if (A.winner !== B.winner && (A.winner === me || (B.winner !== null && B.winner !== me))) return `after the same moves the poorer answer ${a} ends better for the decider than its twin ${b}`;
        if (A.pending?.player !== B.pending?.player || A.pending?.kind !== B.pending?.kind || A.winner !== B.winner) break;
        if (settled(A) && settled(B) && split(A, me).rest !== split(B, me).rest) break;
      }
    }
  }
  return '';
}

/** Every problem found with one position ([] = verified). */
export function verifyPosition(p: SuitePosition, g: GameState, decks: [string, string], envMine: FactoredEnv, envFull: FactoredEnv, o: VerifyOpts = VERIFY_DEFAULTS): string[] {
  const problems: string[] = [];
  if (!g.pending || g.winner !== null) return ['the replay ends in no decision'];
  const me = g.pending.player;
  if (me !== p.actor) return [`the decision belongs to player ${me}, not ${p.actor}`];
  const extra = hasExtraPoints(decks[0]) || hasExtraPoints(decks[1]);
  let ch: FChoices;
  try { ch = envMine.choices(fstateAt(g, p.path), me) as FChoices; } catch (e) { return [`the sub-choice path is gone: ${(e as Error).message}`]; }
  if (ch.n !== p.keys.length || ch.keys.some((k, i) => k !== p.keys[i])) return ['the options changed'];
  if (positionPrint(g, me, ch.keys) !== p.print) problems.push('the fingerprint changed');
  const seed = parseInt(sha(p.id, 8), 16);
  const check = (state: GameState, tag: string) => {
    try {
      if (p.category === 'dominated') {
        const t = twins(state, p.path, envMine, envFull);
        const want = [...p.bad].sort((a, b) => a - b).join(','), got = [...t.dominated].sort((a, b) => a - b).join(',');
        if (want !== got) problems.push(`${tag}: dominated answers are [${got}], the suite says [${want}]`);
      } else {
        const why = recheck(p, state, envMine, envFull, o, extra, seed, tag !== 'recorded state');
        if (why) problems.push(`${tag}: ${why}`);
      }
    } catch (e) { problems.push(`${tag}: ${(e as Error).message.split('\n')[0]}`); }
  };
  check(g, 'recorded state');
  const rng = makeRng(seed ^ 0xca11);
  for (let k = 0; k < o.carriers && !problems.length; k++) {
    let w: GameState;
    try { w = determinize(g, me, rng, { known: true }); } catch { continue; }
    check(w, `re-dealt world ${k}`);
  }
  if (!problems.length && p.category !== 'dominated' && o.worlds > 0) { const why = fullInfoCheck(p, g, envMine, envFull, o, extra); if (why) problems.push(`full information: ${why}`); }
  if (!problems.length && p.category === 'dominated' && o.playOn > 0) { const why = playOnCheck(p, g, envMine, envFull, o); if (why) problems.push(`play on: ${why}`); }
  return problems;
}

/** What a verification is a verification of: the position and its claim. A result only counts for the same claim. */
export const claimOf = (p: SuitePosition): string => sha(`${p.id}|${p.category}|${p.good.join(',')}|${p.bad.join(',')}|${p.value}|${p.strength ?? ''}|${JSON.stringify(p.proof.dominatedBy ?? {})}`, 12);

export function verifySuite(suite: Suite, positions: SuitePosition[], o: VerifyOpts, log: (p: SuitePosition, problems: string[], ms: number) => void): number {
  const envMine = liveEnv(suite.env), envFull = fullEnv();
  const states = suiteStates(suite, positions);
  let bad = 0;
  for (const p of positions) {
    const t0 = performance.now();
    const problems = verifyPosition(p, states.get(p.id)!, suite.games[p.game].decks, envMine, envFull, o);
    if (problems.length) bad++;
    log(p, problems, performance.now() - t0);
  }
  return bad;
}

async function main() {
  const suite = loadSuite(arg('suite', SUITE_FILE)!);
  const [sk, sn] = arg('shard', '0/1')!.split('/').map(Number);
  const subset = arg('subset', 'all');
  const o: VerifyOpts = { budget: Number(arg('budget', String(VERIFY_DEFAULTS.budget))), softBudget: Number(arg('soft-budget', String(VERIFY_DEFAULTS.softBudget))), carriers: Number(arg('carriers', String(VERIFY_DEFAULTS.carriers))),
    worlds: Number(arg('worlds', String(VERIFY_DEFAULTS.worlds))), playOn: Number(arg('play-on', String(VERIFY_DEFAULTS.playOn))) };
  // --done a.jsonl,b.jsonl: results of earlier runs; a position whose claim was already checked is not checked again
  const done0 = new Set<string>();
  for (const f of (arg('done') ?? '').split(',').filter(Boolean)) for (const r of readJsonl<{ claim?: string }>(f)) if (r.claim) done0.add(r.claim);
  // --retry a.jsonl,...: only the positions that failed in those results (e.g. again with a larger --budget)
  const retry = new Set<string>();
  for (const f of (arg('retry') ?? '').split(',').filter(Boolean)) for (const r of readJsonl<{ claim?: string; ok?: boolean }>(f)) if (r.claim && !r.ok) retry.add(r.claim);
  const cats = arg('category')?.split(',');
  const ps = suite.positions.filter(p => (subset !== 'fast' || p.fast) && (!cats || cats.includes(p.category))).filter(p => !done0.has(claimOf(p)) && (!arg('retry') || retry.has(claimOf(p)))).filter((_, i) => i % sn === sk);
  const out = arg('out');
  if (out) writeFileSync(out, '');
  const t0 = performance.now();
  let done = 0;
  const bad = verifySuite(suite, ps, o, (p, problems, ms) => {
    done++;
    if (out) appendFileSync(out, JSON.stringify({ id: p.id, claim: claimOf(p), category: p.category, ok: !problems.length, problems, ms: Math.round(ms) }) + '\n');
    if (problems.length) console.log(`[verify] ${p.id} (${p.category}): ${problems.join('; ')}`);
    else if (done % 20 === 0) console.log(`[verify ${sk}/${sn}] ${done}/${ps.length} checked, ${((performance.now() - t0) / 1000).toFixed(0)}s`);
  });
  console.log(`[verify ${sk}/${sn}] ${ps.length} positions, ${bad} with problems, ${((performance.now() - t0) / 1000).toFixed(0)}s`);
  process.exit(bad ? 1 : 0);
}

const isMain = process.argv[1]?.endsWith('verify.ts');
if (isMain) main().catch(e => { console.error(`[verify] fatal: ${(e as Error).stack ?? e}`); process.exit(2); });
