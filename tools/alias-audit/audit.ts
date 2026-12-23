// ALIAS AUDIT, step 2 (docs/ai/schema-v3-spec.md §2): which engine facts can the acting player tell apart that the
// observation cannot?
//
//   RIFTFORGE_SCHEMA=2 node --import tsx tools/alias-audit/audit.ts --games ~/position-suite/games --split count \
//       --every 15 --out out.json [--shard i/n] [--horizon 2]
//
// For every sampled decision of a recorded net-played game and every FAMILY of engine state present in it, the tool
// builds a second state in which that fact is absent (or holds another value the census saw: see MUTATORS) and asks:
//   1. do the bytes of the acting player's frame change (observation + the env's encoded options)?  yes -> "seen"
//   2. if not: can the acting player tell the two states apart?
//        options  the engine's legal actions differ now
//        step1    some legal action leads to results whose observation (or legal list) differs
//        later    played on with the same fixed policy (pass, else end the turn, else the first option) the two games
//                 come to differ in the acting player's observation within `horizon` turn changes
//      yes -> an ALIAS (same bytes, a difference the player can see);  no -> "inert" (no difference found)
// A mutation that makes the engine throw is counted apart ("broken") and never as an alias.
//
// Only facts that are PRESENT are mutated (dropped or changed), never invented, so the rates are rates of real
// positions that hold such a fact. In an in-step decision the same mutation is applied to the replay unit's base
// state, since the engine answers from there (engine/ask.ts).
import { writeFileSync } from 'node:fs';
import { applyAction, getLegalActions } from '../../src/engine/index.ts';
import type { Action, GameState, PlayerId } from '../../src/engine/types.ts';
import { clone } from '../../src/engine/util.ts';
import { encodeObservation, packObs, ENTITY, GLOBAL, type Observation } from '../../src/ai/encode/index.ts';
import { liveEnv } from '../position-suite/lib.ts';
import { argOf, eachDecision, fnv, loadGames, normKey } from './lib.ts';

// ---------------------------------------------------------------- mutations

export interface Mut { family: string; group: string; apply: (g: GameState) => void }
const OBJ_USAGE = /^(?:mem:|B8:)?o\d+#\d+[#:]/;
const BOARD = new Set(['base', 'battlefield']);
/** kinds of modifier the census saw with duration 'permanent' as well as a timed one (census-count.json; --all-durations lifts it) */
const DURATION_SEEN = new Set(process.argv.includes('--all-durations') ? ['might', 'addKeywords', 'grants', 'cantBeChosen', 'setMight', 'controller', 'other'] : ['addKeywords']);

/** The mutations of a state: one per fact present. `group` batches the cheap first pass (all of a group at once; the
 *  members are tried one by one only when the batch aliases). */
export function mutations(g: GameState, me: PlayerId): Mut[] {
  const out: Mut[] = [];
  const ex = g.ex;
  if (ex.extraTurns.length) out.push({ family: 'ex.extraTurns', group: 'extraTurns', apply: s => { s.ex.extraTurns = []; } });
  for (const k in ex.counts) if (!k.startsWith('__')) out.push({ family: `ex.counts:${normKey(k)}`, group: 'counts', apply: s => { delete s.ex.counts[k]; } });
  for (const k in ex.turnFacts) out.push({ family: `ex.turnFacts:${normKey(k)}`, group: 'turnFacts', apply: s => { delete s.ex.turnFacts[k]; } });
  for (const k in ex.memo) if (!k.startsWith('__')) out.push({ family: `ex.memo:${normKey(k)}`, group: 'memo', apply: s => { delete s.ex.memo[k]; } });
  for (const k in ex.usage) {
    const mu = OBJ_USAGE.exec(k);
    if (mu) {
      // a control when the object is still that object (the encoder reads it as usedThisTurn); a key of an object that is gone is dead
      const [, oid, ep] = /^(?:mem:|B8:)?(o\d+)#(\d+)/.exec(k)!; const o = g.objects[oid];
      const live = !!o && (o.epoch ?? 0) === Number(ep);
      out.push({ family: live ? 'ctl:usageObj' : 'ex.usage:<object gone>', group: live ? 'ctlUsage' : 'usageGone', apply: s => { delete s.ex.usage[k]; } });
    }
    else out.push({ family: `ex.usage:${normKey(k)}`, group: 'usage', apply: s => { delete s.ex.usage[k]; } });
  }
  for (const d of ex.delayed) out.push({ family: `ex.delayed:${normKey(d.key)}`, group: `delayed:${d.id}`, apply: s => { s.ex.delayed = s.ex.delayed.filter(x => x.id !== d.id); } });
  // a delayed effect with remaining uses ("the next unit you play ..."): one use fewer
  for (const d of ex.delayed) if ((d.uses ?? 0) > 1) out.push({ family: `ex.delayed.uses:${normKey(d.key)}`, group: `delayedUses:${d.id}`, apply: s => { const x = s.ex.delayed.find(y => y.id === d.id); if (x) x.uses = 1; } });
  // this-turn modifiers on board objects become lasting ones (is the duration visible?)
  for (const id in g.objects) {
    const o = g.objects[id]; if (!BOARD.has(o.zone)) continue;
    o.modifiers.forEach((m, i) => {
      if (m.duration !== 'endOfTurn' && m.duration !== 'endOfCombat' && m.duration !== 'nextTurn') return;
      const what = m.might !== undefined ? 'might' : m.addKeywords ? 'addKeywords' : m.grants ? 'grants' : m.cantBeChosenByEnemy ? 'cantBeChosen' : m.setMight !== undefined ? 'setMight' : m.controller !== undefined ? 'controller' : 'other';
      // only where the census saw a lasting modifier of that kind (DURATION_SEEN): elsewhere "a modifier" already says "this turn"
      if (DURATION_SEEN.has(what)) out.push({ family: `obj.modifier.duration:${m.duration}|${what}`, group: 'modDuration', apply: s => { const x = s.objects[id]?.modifiers[i]; if (x && x.timestamp === m.timestamp) x.duration = 'permanent'; } });
    });
    if ((o.movesThisTurn ?? 0) > 1) out.push({ family: 'obj.movesThisTurn>1', group: 'moves', apply: s => { if (s.objects[id]) s.objects[id].movesThisTurn = 1; } });
  }
  if (Object.keys(ex.links).length) out.push({ family: 'ex.links', group: 'links', apply: s => { s.ex.links = {}; } });
  if (Object.keys(ex.damageSrc).length) out.push({ family: 'ex.damageSrc', group: 'damageSrc', apply: s => { s.ex.damageSrc = {}; } });
  if (ex.playPermissions.length) out.push({ family: 'ex.playPermissions', group: 'playPermissions', apply: s => { s.ex.playPermissions = []; } });
  if (ex.staged.length) out.push({ family: 'ex.staged', group: 'staged', apply: s => { s.ex.staged = []; } });
  if (ex.chainOpener?.byTrigger) out.push({ family: 'ex.chainOpener.byTrigger', group: 'opener', apply: s => { if (s.ex.chainOpener) s.ex.chainOpener.byTrigger = false; } });
  const ONLY = ['spell', 'unitOrGear', 'gearOrGearAbility'];
  g.players.forEach((P, pi) => (P.poolRestricted ?? []).forEach((r, i) => {
    out.push({ family: `player.poolRestricted.only:${r.only}`, group: 'restricted', apply: s => { const x = s.players[pi].poolRestricted?.[i]; if (x) x.only = ONLY[(ONLY.indexOf(x.only) + 1) % ONLY.length]; } });
  }));
  g.chain.forEach((it, i) => {
    const at = (s: GameState) => (s.chain[i]?.id === it.id ? s.chain[i] : undefined);
    if (typeof it.choices?.dest === 'number') out.push({ family: 'chain.choices.dest', group: `chainDest${i}`, apply: s => { const x = at(s); if (x) x.choices.dest = 'base'; } });
    if (it.choices?.accelerate) out.push({ family: 'chain.choices.accelerate', group: `chainAcc${i}`, apply: s => { const x = at(s); if (x) delete x.choices.accelerate; } });
    if (it.repeat) out.push({ family: 'chain.repeat', group: `chainRep${i}`, apply: s => { const x = at(s); if (x) { delete x.repeat; for (const k in x.choices) if (k.startsWith('repeatTargets')) delete x.choices[k]; } } });
    if (it.leaveTo) out.push({ family: 'chain.leaveTo', group: `chainLeave${i}`, apply: s => { const x = at(s); if (x) delete x.leaveTo; } });
    if (it.viaFlow) out.push({ family: 'chain.viaFlow', group: `chainFlow${i}`, apply: s => { const x = at(s); if (x) delete x.viaFlow; } });
    if (it.fromHidden) out.push({ family: 'chain.fromHidden', group: `chainFH${i}`, apply: s => { const x = at(s); if (x) delete x.fromHidden; } });
    if (it.x !== undefined) out.push({ family: 'chain.x', group: `chainX${i}`, apply: s => { const x = at(s); if (x) x.x = (x.x ?? 0) + 1; } });
  });
  // the play in progress: the decider's own opening action of this replay unit (its destination is asked before the
  // play's other choices and is not on the frame afterwards)
  const open = ex.unit?.actions[0];
  if (g.pending?.inStep && g.pending.player === me && open && open.player === me) {
    if (open.type === 'playCard' && typeof open.destination === 'number') out.push({ family: 'unit.open.destination', group: 'openDest', apply: s => {
      const a = s.ex.unit?.actions[0]; if (a?.type === 'playCard') a.destination = 'base';
      for (const it of s.chain) if (it.pending && it.source === open.obj && typeof it.choices.dest === 'number') it.choices.dest = 'base';
    } });
  }
  // controls: facts the encoder does read (must come out "seen")
  const L = g.objects[g.players[me].legend];
  if (L) out.push({ family: 'ctl:legendExhausted', group: 'ctlLegend', apply: s => { const x = s.objects[L.id]; if (x) x.exhausted = !x.exhausted; } });
  return out;
}

// ---------------------------------------------------------------- comparison

const ENV = liveEnv();
const NO_ACTS = { n: 0, feats: new Float32Array(0), ptrIdx: new Int32Array(0), ptrRole: new Int32Array(0), ptrVal: new Float32Array(0) };

/** The frame the net is given for `me` in `g` (observation + the live env's root options when `me` decides). */
export function frame(g: GameState, me: PlayerId): Uint8Array {
  const obs = encodeObservation(g, me);
  if (g.pending?.player !== me || g.winner !== null) return packObs(obs, NO_ACTS);
  try {
    const s = ENV.root(g); const actor = ENV.actor(s);
    if (actor === me) return packObs(obs, ENV.choices(s, me).encode(obs));
  } catch { /* an env that cannot factor this state: observation only */ }
  return packObs(obs, NO_ACTS);
}
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));

/** What `me` sees of a state, for the consequence tests: the observation, and the legal list when `me` decides. */
function sight(g: GameState, me: PlayerId): { obs: Observation; legal: string } {
  return { obs: encodeObservation(g, me), legal: g.winner === null && g.pending?.player === me ? JSON.stringify(getLegalActions(g, me)) : '' };
}
function obsDiff(a: Observation, b: Observation): string | null {
  for (let i = 0; i < a.global.length; i++) if (a.global[i] !== b.global[i]) return `G:${GLOBAL.names[i]}`;
  if (a.nEntities !== b.nEntities) return `nE:${a.nEntities}->${b.nEntities}`;
  for (let i = 0; i < a.cardIdx.length; i++) if (a.cardIdx[i] !== b.cardIdx[i]) return 'cardIdx';
  const F = ENTITY.dim;
  for (let i = 0; i < a.entities.length; i++) if (a.entities[i] !== b.entities[i]) return `E:${ENTITY.names[i % F]}`;
  return null;
}
function sightDiff(a: GameState, b: GameState, me: PlayerId): string | null {
  if ((a.winner === null) !== (b.winner === null) || a.winner !== b.winner) return 'winner';
  const sa = sight(a, me), sb = sight(b, me);
  return obsDiff(sa.obs, sb.obs) ?? (sa.legal !== sb.legal ? 'legal' : null);
}

type Step = { g: GameState; rolled: boolean } | { err: string };
function step(g: GameState, a: Action): Step {
  try { const r = applyAction(g, a); return { g: r.state, rolled: r.events[0]?.type === 'rollback' }; } catch (e) { return { err: (e as Error).message.slice(0, 80) }; }
}
/** the fixed policy of the play-on test */
function policy(g: GameState): Action | null {
  const p = g.pending?.player; if (p === undefined || g.winner !== null) return null;
  const legal = getLegalActions(g, p);
  return legal.find(a => a.type === 'pass') ?? legal.find(a => a.type === 'endTurn') ?? legal.find(a => a.type !== 'cancel' && a.type !== 'concede') ?? null;
}

export interface Verdict { verdict: 'seen' | 'alias' | 'inert' | 'broken'; kind?: 'options' | 'step1' | 'later' | 'playout'; steps?: number; what?: string }
const MAX_BRANCH = 16, MAX_ROLL = 140, PLAYOUTS = 4, MAX_PLAYOUT = 40;
function rng32(seed: number): () => number { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
/** a random legal action: passing and ending the turn at a third of the weight of anything else, so cards get played */
function randomAction(g: GameState, r: () => number): Action | null {
  const p = g.pending?.player; if (p === undefined || g.winner !== null) return null;
  const legal = getLegalActions(g, p).filter(a => a.type !== 'cancel' && a.type !== 'concede'); if (!legal.length) return null;
  const w = legal.map(a => (a.type === 'pass' || a.type === 'endTurn' ? 1 : 3)); let x = r() * w.reduce((s, y) => s + y, 0);
  for (let i = 0; i < legal.length; i++) { x -= w[i]; if (x < 0) return legal[i]; }
  return legal[legal.length - 1];
}

/** Is the twin `m` told apart by the decider's frame? (`null`: the encoder threw) */
function seenByFrame(m: GameState, me: PlayerId, frame0: Uint8Array): boolean | null {
  try { return !same(frame0, frame(m, me)); } catch { return null; }
}

/** Compare `g` with a twin `m` whose frame is the same, from `me`'s seat: can `me` tell them apart later? */
export function consequences(g: GameState, m: GameState, me: PlayerId, horizon: number, seed: number, playouts: number): Verdict {
  let legal: Action[], legalM: Action[];
  try { legal = getLegalActions(g, me); legalM = getLegalActions(m, me); } catch (e) { return { verdict: 'broken', what: `legal: ${(e as Error).message.slice(0, 60)}` }; }
  if (JSON.stringify(legal) !== JSON.stringify(legalM)) return { verdict: 'alias', kind: 'options', steps: 0, what: 'legal' };
  // one step on, every legal action (capped)
  for (const a of legal.slice(0, MAX_BRANCH)) {
    if (a.type === 'concede' || a.type === 'cancel') continue;
    const ra = step(g, a), rb = step(m, a);
    if ('err' in ra) continue;                       // the recorded state itself refuses this action: not the mutation's doing
    if ('err' in rb) return { verdict: 'broken', what: `step1 ${a.type}: ${rb.err}` };
    if (ra.rolled !== rb.rolled) return { verdict: 'alias', kind: 'step1', steps: 1, what: `rollback:${a.type}` };
    const d = sightDiff(ra.g, rb.g, me);
    if (d) return { verdict: 'alias', kind: 'step1', steps: 1, what: `${a.type}:${d}` };
  }
  // played on with the fixed policy
  let a = g, b = m; const stopTurn = g.turn + horizon;
  for (let k = 1; k <= MAX_ROLL; k++) {
    const pa = policy(a), pb = policy(b);
    if (!pa || !pb) { if (!!pa !== !!pb) return { verdict: 'alias', kind: 'later', steps: k, what: 'ended' }; break; }
    if (JSON.stringify(pa) !== JSON.stringify(pb)) return { verdict: 'alias', kind: 'later', steps: k, what: 'policyAction' };
    const ra = step(a, pa), rb = step(b, pb);
    if ('err' in ra) break;
    if ('err' in rb) return { verdict: 'broken', what: `roll ${pa.type}: ${rb.err}` };
    a = ra.g; b = rb.g;
    const d = sightDiff(a, b, me);
    if (d) return { verdict: 'alias', kind: k === 1 ? 'step1' : 'later', steps: k, what: `${pa.type}:${d}` };
    if (a.turn >= stopTurn && a.pending?.kind === 'mainAction') break;
  }
  // random play to the end of the turn, the same action in both games (per-turn facts that only matter once something
  // else is played: "if you've played a spell this turn", the second enemy unit chosen, ...)
  for (let r = 0; r < playouts; r++) {
    const rnd = rng32(seed * 7919 + r); a = g; b = m;
    for (let k = 1; k <= MAX_PLAYOUT; k++) {
      const pa = randomAction(a, rnd); if (!pa) break;
      const pb = b.winner === null && b.pending?.player === pa.player ? pa : null;
      if (!pb) return { verdict: 'alias', kind: 'playout', steps: k, what: 'ended' };
      const ra = step(a, pa), rb = step(b, pb);
      if ('err' in ra) break;
      if ('err' in rb) return { verdict: 'alias', kind: 'playout', steps: k, what: `refused:${pa.type}` };   // legal in one game only
      if (ra.rolled !== rb.rolled) return { verdict: 'alias', kind: 'playout', steps: k, what: `rollback:${pa.type}` };
      a = ra.g; b = rb.g;
      const d = sightDiff(a, b, me);
      if (d) return { verdict: 'alias', kind: 'playout', steps: k, what: `${pa.type}:${d}` };
      if (a.turn > g.turn) break;
    }
  }
  return { verdict: 'inert' };
}

function mutated(g: GameState, muts: Mut[]): GameState {
  const m = clone(g);
  for (const mu of muts) { mu.apply(m); if (m.ex.unit) mu.apply(m.ex.unit.base); }
  return m;
}

/** groups whose facts only matter once something else is played this turn: these get the random playouts, as one batch */
const PER_TURN = new Set(['counts', 'turnFacts', 'memo', 'usage']);
const PLAYOUT_GROUPS = new Set(['restricted', 'playPermissions', 'extraTurns']);

/** All verdicts of one position: family -> verdict (the worst over its instances: alias > broken > inert > seen). */
export function auditPosition(g: GameState, horizon = 2, seed = 1): Map<string, Verdict> {
  const me = g.pending!.player;
  const out = new Map<string, Verdict>();
  const rank = { alias: 3, broken: 2, inert: 1, seen: 0 } as const;
  const put = (fam: string, v: Verdict) => { const o = out.get(fam); if (!o || rank[v.verdict] > rank[o.verdict]) out.set(fam, v); };
  const muts = mutations(g, me); if (!muts.length) return out;
  const frame0 = frame(g, me);
  // 1. each fact by itself: does the frame change?
  const blind: Mut[] = [];
  for (const mu of muts) {
    const s = seenByFrame(mutated(g, [mu]), me, frame0);
    if (s === null) put(mu.family, { verdict: 'broken', what: 'encode' }); else if (s) put(mu.family, { verdict: 'seen' }); else blind.push(mu);
  }
  // 2. the facts the frame does not show: consequences, a batch first and its members only when the batch is not inert
  const groups = new Map<string, Mut[]>();
  for (const mu of blind) { const k = PER_TURN.has(mu.group) ? 'perTurn' : mu.group; let l = groups.get(k); if (!l) groups.set(k, l = []); l.push(mu); }
  for (const [k, l] of groups) {
    const po = k === 'perTurn' || PLAYOUT_GROUPS.has(k) ? PLAYOUTS : 0;
    const v = consequences(g, mutated(g, l), me, horizon, seed, po);
    if (l.length === 1 || v.verdict === 'inert') { for (const mu of l) put(mu.family, v); continue; }
    for (const mu of l) put(mu.family, consequences(g, mutated(g, [mu]), me, horizon, seed, po));
  }
  return out;
}

// ---------------------------------------------------------------- main

if (process.argv[1]?.endsWith('audit.ts')) {
  const HOME = process.env.HOME ?? '';
  const dir = (argOf('games', '~/position-suite/games') as string).replace(/^~/, HOME);
  const split = argOf('split', 'dev') as 'dev' | 'count' | 'all';
  const every = Number(argOf('every', '15'));
  const horizon = Number(argOf('horizon', '2'));
  const maxGames = Number(argOf('max-games', '1000000'));
  const [shard, nShard] = (argOf('shard', '0/1') as string).split('/').map(Number);
  const out = argOf('out', 'audit.json') as string;
  const games = loadGames(dir, split).slice(0, maxGames).filter((_, i) => i % nShard === shard);
  type Fam = { present: number; seen: number; alias: number; inert: number; broken: number; kinds: Record<string, number>; byDeck: Record<string, [number, number]>;
    byDecision: Record<string, number>; what: Record<string, number>; eg: string[] };
  const fam = new Map<string, Fam>();
  const deckPos: Record<string, number> = {}; const byKind: Record<string, number> = {};
  let positions = 0, broken = 0, anyAlias = 0; const t0 = Date.now();
  for (const rec of games) {
    const r = eachDecision(rec, every, (ply, g) => {
      positions++;
      const me = g.pending!.player; const deck = rec.decks[me as 0 | 1];
      deckPos[deck] = (deckPos[deck] ?? 0) + 1; byKind[g.pending!.kind] = (byKind[g.pending!.kind] ?? 0) + 1;
      let res: Map<string, Verdict>;
      try { res = auditPosition(g, horizon, fnv(`${rec.id}@${ply}`)); } catch (e) { console.error(`${rec.id}@${ply}: ${(e as Error).message}`); return; }
      let any = false;
      for (const [k, v] of res) {
        let s = fam.get(k); if (!s) fam.set(k, s = { present: 0, seen: 0, alias: 0, inert: 0, broken: 0, kinds: {}, byDeck: {}, byDecision: {}, what: {}, eg: [] });
        s.present++; s[v.verdict]++;
        const bd = (s.byDeck[deck] ??= [0, 0]); bd[0]++;
        if (v.verdict === 'alias') {
          if (!k.startsWith('ctl:')) any = true;
          bd[1]++; s.kinds[v.kind!] = (s.kinds[v.kind!] ?? 0) + 1; s.byDecision[g.pending!.kind] = (s.byDecision[g.pending!.kind] ?? 0) + 1;
          const w = v.what ?? '?'; if (Object.keys(s.what).length < 40 || w in s.what) s.what[w] = (s.what[w] ?? 0) + 1;
          if (s.eg.length < 6) s.eg.push(`${rec.id}@${ply}:${v.kind}+${v.steps}:${w}`);
        } else if (v.verdict === 'broken' && s.eg.length < 6) s.eg.push(`${rec.id}@${ply}:BROKEN:${v.what}`);
      }
      if (any) anyAlias++;
    });
    if (r.broken) broken++;
  }
  writeFileSync(out, JSON.stringify({ split, every, horizon, shard: `${shard}/${nShard}`, games: games.length, brokenGames: broken, positions, anyAlias, deckPos, byKind,
    seconds: Math.round((Date.now() - t0) / 1000), families: Object.fromEntries([...fam].sort((a, b) => b[1].alias - a[1].alias)) }));
  console.log(`audit: ${games.length} games, ${positions} positions, ${anyAlias} with an alias, ${fam.size} families, ${Math.round((Date.now() - t0) / 1000)} s -> ${out}`);
}
