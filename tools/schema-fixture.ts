// SCHEMA FIXTURE (epyc-3 spec §3.4, exactness level 1): positions for the encoder's byte-exactness test.
//
//   node --import tsx tools/schema-fixture.ts --record [--games N] [--procs P]
//       plays seeded games on the four home decks (rules bot vs SearchAI, SearchAI vs SearchAI; epyc-2 caps), keeps
//       2,000 positions stratified by the new v2 inputs, and writes
//         tests/ai/encode/fixtures/v1-positions.json.gz   games (seed, decks, first player, every action), positions
//                                                         (game, ply, categories) and the sha256 of their v1 frames
//         tests/ai/encode/fixtures/v1-main.bin             64 length-prefixed RFO1 frames, byte for byte
//       Run ONLY on an encoder equal to main's (the recording is the reference for "v1 is unchanged").
//   node --import tsx tools/schema-fixture.ts --check
//       rebuilds every position by replay and compares (what tests/ai/encode/schema-v2.test.ts does), in this process's
//       schema version (RIFTFORGE_SCHEMA): v1 compares the frames directly, v2 the frames with the extension columns cut.
//
// Positions are rebuilt by replay (the engine is deterministic: same seed + same actions = same state), so only the seed
// list with the actions and the 64-frame byte fixture are in git. The actions are stored whole (not as indices into
// getLegalActions): SearchAI answers with actions that are not always in the enumerated list (payment plans), and a
// replay without getLegalActions per step is ~10x faster.
//
// Frames per position (actor = the pending decision's player):
//   F1  actor's observation + the factored env's root options (epyc-2 env filters): what the net sees
//   F2  actor's observation + the engine's legal list (encodeActions): the EngineEnv / coach path
//   F3  the other player's observation, no actions: the non-actor view (cancel window, blanked prompt)
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { spawn } from 'node:child_process';
import { createGame, applyAction, getLegalActions, validateAction, chooseAction } from '../src/engine/index.ts';
import type { Action, DeckList, GameState, PlayerId } from '../src/engine/types.ts';
import { SearchAI } from '../src/ai/index.ts';
import { makeRng } from '../src/engine/rng.ts';
import { startKnownTracking } from '../src/engine/known.ts';
import { encodeObservation, encodeActions, packObs, withLength, schemaHash, ENCODER_VERSION, GLOBAL, ENTITY, ACTION, MAX_PTRS, KNOWN_TRACKING,
  type EncodedActions } from '../src/ai/encode/index.ts';
import { OBS_HEADER_WORDS, OBS_MAGIC } from '../src/ai/encode/wire.ts';
import { FactoredEnv } from '../src/ai/selfplay/factored-env.ts';
import { cardDb } from './sim-lib.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const FIXTURE_DIR = join(ROOT, 'tests/ai/encode/fixtures');
export const POSITIONS_FILE = join(FIXTURE_DIR, 'v1-positions.json.gz');
export const BIN_FILE = join(FIXTURE_DIR, 'v1-main.bin');
const HOME_DECKS = ['home-azir', 'home-vex', 'home-rek-sai', 'home-mordekaiser'];
/** epyc-2's env filters and caps (runs/epyc-2/resolved.json at the time of recording) */
export const EPYC2_FILTERS = { hideRuneActions: true, autoPassOwnChain: false, legendPayment: false, autoAcceptFree: false, hideIdleAdds: false, dedupOptions: false };
const CAPS = { maxTurns: 40, maxActions: 1500, maxMainPerTurn: 40 };
export const N_POSITIONS = 2000, N_BIN = 64;
/** minimum positions per category (spec §3.4) */
export const QUOTAS: Record<string, number> = { chainTgt: 200, answered: 100, token: 200, equip: 50, usedOPT: 100 };

export interface FixtureGame { seed: number; decks: [string, string]; firstPlayer: PlayerId; bots: [string, string]; actions: Action[]; end: string }
export interface FixturePosition { g: number; ply: number; cats: string[]; h: [string, string, string] }
export interface Fixture {
  version: 1; note: string;
  recorded: { encoderVersion: number; schemaHash: number; dims: { G: number; F: number; A: number; P: number }; date: string };
  filters: typeof EPYC2_FILTERS; caps: typeof CAPS;
  decks: Record<string, DeckList>;
  games: FixtureGame[];
  positions: FixturePosition[];
  /** indices into positions whose F1 frames are in v1-main.bin, in file order */
  bin: number[];
}

export function loadFixture(): Fixture { return JSON.parse(gunzipSync(readFileSync(POSITIONS_FILE)).toString('utf8')); }

function newGame(seed: number, decks: [DeckList, DeckList], names: [string, string], firstPlayer: PlayerId): GameState {
  const g = createGame({ seed, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer, enforceBanlist: false,
    players: [{ name: names[0], deck: decks[0] }, { name: names[1], deck: decks[1] }] });
  // schema v2: replay with the seen-card memory, as v2 games are played, so the kn:* columns are exercised (v1 frames
  // do not read it: the record changes no v1 byte)
  if (KNOWN_TRACKING) startKnownTracking(g);
  return g;
}

// ---------------------------------------------------------------- categories
const TOKEN_IDS = new Set(['tok-mech', 'tok-bomb', 'tok-sand-soldier', 'tok-shadow-clone', 'tok-tentacle']);
const OPT_KEY = /^(?:mem:|B8:)?o\d+#\d+[#:]/;
export function categories(g: GameState): string[] {
  const d = g.pending!; const out: string[] = [];
  if (d.kind === 'chainResponse' && g.chain.some(it => it.targets.some(t => t.length))) out.push('chainTgt');
  if (d.inStep && (d.kind === 'chooseTargets' || d.kind === 'chooseCards' || d.kind === 'chooseDestination')
    && (g.ex.unit?.actions ?? []).some(a => a.type === 'choose' && a.player === d.player)) out.push('answered');
  let tok = false, eq = false;
  for (const o of Object.values(g.objects)) {
    if ((o.zone === 'base' || o.zone === 'battlefield') && (o.isToken || TOKEN_IDS.has(o.cardId))) tok = true;
    if (o.attachedTo) eq = true;
  }
  if (tok) out.push('token');
  if (eq) out.push('equip');
  if (Object.keys(g.ex.usage).some(k => OPT_KEY.test(k) && g.ex.usage[k] > 0)) out.push('usedOPT');
  return out;
}

// ---------------------------------------------------------------- recording
function playOne(k: number, deckDefs: Record<string, DeckList>): { game: FixtureGame; cats: string[][] } {
  const seed = 7000 + k; const rng = makeRng(seed * 13 + 5);
  const pick = () => HOME_DECKS[Math.floor(rng() * HOME_DECKS.length)];
  const names: [string, string] = [pick(), pick()];
  const firstPlayer = (rng() < 0.5 ? 0 : 1) as PlayerId;
  const bots: [string, string] = k % 2 === 0 ? (rng() < 0.5 ? ['bot', 'searchai'] : ['searchai', 'bot']) : ['searchai', 'searchai'];
  const ais = bots.map((b, i) => (b === 'searchai' ? new SearchAI({ seed: seed * 2 + i + 1 }) : null));
  let g = newGame(seed, [deckDefs[names[0]], deckDefs[names[1]]], names, firstPlayer);
  const actions: Action[] = []; const cats: string[][] = [];
  let end = 'ok', mainThisTurn = 0, lastTurn = g.turn, banned = new Set<string>();
  for (;;) {
    if (g.winner !== null) break;
    if (g.turn > CAPS.maxTurns) { end = 'timeout'; break; }
    if (actions.length >= CAPS.maxActions) { end = 'actionCap'; break; }
    const d = g.pending; if (!d) { end = 'noPending'; break; }
    if (g.turn !== lastTurn) { lastTurn = g.turn; mainThisTurn = 0; banned = new Set(); }
    const p = d.player;
    cats.push(categories(g));
    let a: Action | null;
    try {
      if (!d.inStep && d.kind === 'mainAction' && ++mainThisTurn > CAPS.maxMainPerTurn) a = { type: 'endTurn', player: p };
      else a = ais[p] ? ais[p]!.choose(g, p) : chooseAction(g, p);
    } catch (e) { end = `policyThrow: ${(e as Error).message.slice(0, 120)}`; cats.pop(); break; }
    let legal: Action[] | null = null;
    const legalNow = () => (legal ??= getLegalActions(g, p));
    if (!a) a = legalNow()[0] ?? null;
    if (a && banned.has(JSON.stringify(a))) { const l = legalNow().filter(x => !banned.has(JSON.stringify(x))); a = l.find(x => x.type === 'endTurn' || x.type === 'pass') ?? l[0] ?? a; }
    if (a && validateAction(g, a)) a = legalNow().find(x => validateAction(g, x) === null && !banned.has(JSON.stringify(x))) ?? null;
    if (!a) { end = 'noAction'; cats.pop(); break; }
    try {
      const r = applyAction(g, a);
      if (r.events[0]?.type === 'rollback') banned.add(JSON.stringify(a));
      actions.push(a); g = r.state;
    } catch (e) { end = `applyThrow: ${(e as Error).message.slice(0, 120)}`; cats.pop(); break; }
  }
  return { game: { seed, decks: names, firstPlayer, bots, actions, end }, cats };
}

/** Replay a game, calling `at(ply, state)` at every requested ply (sorted ascending). */
export function replay(f: Fixture, gi: number, plies: number[], at: (ply: number, g: GameState) => void): void {
  const fg = f.games[gi];
  let g = newGame(fg.seed, [f.decks[fg.decks[0]], f.decks[fg.decks[1]]], fg.decks, fg.firstPlayer);
  let k = 0;
  for (let ply = 0; k < plies.length; ply++) {
    while (k < plies.length && plies[k] === ply) at(plies[k++], g);
    if (k >= plies.length) break;
    if (ply >= fg.actions.length) throw new Error(`fixture game ${gi}: ply ${plies[k]} past the end (${fg.actions.length})`);
    g = applyAction(g, fg.actions[ply]).state;
  }
}

// ---------------------------------------------------------------- frames
const ENV = new FactoredEnv({}, EPYC2_FILTERS);
const emptyActs = (): EncodedActions => ({ n: 0, feats: new Float32Array(0), ptrIdx: new Int32Array(0), ptrRole: new Int32Array(0), ptrVal: new Float32Array(0) });

/** The three frames of a position in this process's schema (see the header). */
export function framesOf(g: GameState): [Uint8Array, Uint8Array, Uint8Array] {
  const p = g.pending!.player;
  const obs = encodeObservation(g, p);
  const s = ENV.root(g);
  const actor = ENV.actor(s) ?? p;
  const obsA = actor === p ? obs : encodeObservation(g, actor);
  const f1 = packObs(obsA, ENV.choices(s, actor).encode(obsA));
  const f2 = packObs(obs, encodeActions(g, p, getLegalActions(g, p), obs));
  const f3 = packObs(encodeObservation(g, (1 - p) as PlayerId), emptyActs());
  return [f1, f2, f3];
}

export const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex').slice(0, 32);

/** Base layout of a v1 frame, from the committed v1 schema (python/riftnet/schema.json). */
export interface BaseDims { G: number; F: number; A: number; P: number; hash: number; version: number }
export function v1Dims(): BaseDims {
  const s = JSON.parse(readFileSync(join(ROOT, 'python/riftnet/schema.json'), 'utf8'));
  return { G: s.global.dim, F: s.entity.dim, A: s.action.dim, P: s.maxPtrs, hash: s.schemaHash, version: s.version };
}

/** A frame of this process's schema with every column past the base layout removed, re-packed as a base frame
 *  (header version / schema hash / dims of the base). For a v1 frame and v1 base this is the identity. */
export function cutToBase(frame: Uint8Array, b: BaseDims): Uint8Array {
  const u = new Uint32Array(frame.buffer, frame.byteOffset, OBS_HEADER_WORDS);
  if (u[0] !== OBS_MAGIC) throw new Error('cutToBase: bad magic');
  const [, , , tag, player, nE, nA, G, F, A, P] = u;
  if (G < b.G || F < b.F || A < b.A || P !== b.P) throw new Error(`cutToBase: frame dims ${G}/${F}/${A}/${P} below base ${b.G}/${b.F}/${b.A}/${b.P}`);
  const words = OBS_HEADER_WORDS + b.G + nE * b.F + nE + nA * b.A + 3 * nA * P;
  const out = new Uint8Array(4 * words); const o32 = new Uint32Array(out.buffer);
  const src = new Uint32Array(frame.buffer, frame.byteOffset, frame.byteLength / 4);
  o32.set([OBS_MAGIC, b.version, b.hash, tag, player, nE, nA, b.G, b.F, b.A, P]);
  let k = OBS_HEADER_WORDS, s = OBS_HEADER_WORDS;
  o32.set(src.subarray(s, s + b.G), k); k += b.G; s += G;
  for (let e = 0; e < nE; e++) { o32.set(src.subarray(s, s + b.F), k); k += b.F; s += F; }
  o32.set(src.subarray(s, s + nE), k); k += nE; s += nE;
  for (let a = 0; a < nA; a++) { o32.set(src.subarray(s, s + b.A), k); k += b.A; s += A; }
  o32.set(src.subarray(s, s + 3 * nA * P), k);
  return out;
}

/** Rebuild every position and compare with the recording. Returns mismatch messages (empty = pass). */
export function checkFixture(f: Fixture, opts: { limit?: number; onPosition?: (pi: number, g: GameState, frames: Uint8Array[]) => void } = {}): { checked: number; binChecked: number; errors: string[] } {
  const base = v1Dims(); const errors: string[] = [];
  if (base.hash !== f.recorded.schemaHash) errors.push(`python/riftnet/schema.json hash ${base.hash} != recorded ${f.recorded.schemaHash}`);
  const binFrames = readBin(); const binAt = new Map(f.bin.map((pi, i) => [pi, i]));
  const byGame = new Map<number, number[]>();
  const n = Math.min(f.positions.length, opts.limit ?? Infinity);
  for (let pi = 0; pi < n; pi++) { const p = f.positions[pi]; let l = byGame.get(p.g); if (!l) byGame.set(p.g, l = []); l.push(pi); }
  let checked = 0, binChecked = 0;
  for (const [gi, pis] of byGame) {
    pis.sort((a, b) => f.positions[a].ply - f.positions[b].ply);
    const plies = pis.map(pi => f.positions[pi].ply);
    let j = 0;
    replay(f, gi, plies, (_ply, g) => {
      const pi = pis[j++]; const pos = f.positions[pi];
      const frames = framesOf(g);
      opts.onPosition?.(pi, g, frames);
      const cut = frames.map(fr => cutToBase(fr, base));
      for (let k = 0; k < 3; k++) { const h = sha(cut[k]); if (h !== pos.h[k]) errors.push(`position ${pi} (game ${gi} ply ${pos.ply}) frame F${k + 1}: ${h} != ${pos.h[k]}`); }
      const bi = binAt.get(pi);
      if (bi !== undefined) { binChecked++; if (!Buffer.from(cut[0]).equals(Buffer.from(binFrames[bi]))) errors.push(`position ${pi}: F1 differs from v1-main.bin frame ${bi}`); }
      checked++;
    });
  }
  return { checked, binChecked, errors };
}

export function readBin(): Uint8Array[] {
  const buf = readFileSync(BIN_FILE); const out: Uint8Array[] = [];
  for (let o = 0; o < buf.length;) { const n = buf.readUInt32LE(o); out.push(new Uint8Array(buf.buffer.slice(buf.byteOffset + o + 4, buf.byteOffset + o + 4 + n))); o += 4 + n; }
  return out;
}

// ---------------------------------------------------------------- selection
function selectPositions(cats: string[][][], rng: () => number): { g: number; ply: number; cats: string[] }[] {
  const all: { g: number; ply: number; cats: string[] }[] = [];
  cats.forEach((gc, g) => gc.forEach((c, ply) => all.push({ g, ply, cats: c })));
  const chosen = new Set<number>(); const shuffled = all.map((_, i) => i);
  for (let i = shuffled.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]; }
  for (const [cat, q] of Object.entries(QUOTAS)) {
    let have = [...chosen].filter(i => all[i].cats.includes(cat)).length;
    for (const i of shuffled) { if (have >= q) break; if (!chosen.has(i) && all[i].cats.includes(cat)) { chosen.add(i); have++; } }
  }
  for (const i of shuffled) { if (chosen.size >= N_POSITIONS) break; chosen.add(i); }
  return [...chosen].sort((a, b) => all[a].g - all[b].g || all[a].ply - all[b].ply).map(i => all[i]);
}

async function record(nGames: number, procs: number): Promise<void> {
  if (ENCODER_VERSION !== 1) throw new Error('record on the v1 encoder only (unset RIFTFORGE_SCHEMA)');
  const deckDefs: Record<string, DeckList> = {};
  for (const n of HOME_DECKS) { const j = JSON.parse(readFileSync(join(ROOT, 'decks', `${n}.json`), 'utf8')); deckDefs[n] = j.deck ?? j; }
  // play games in child processes (--play k), each printing one JSON line
  const results: { game: FixtureGame; cats: string[][] }[] = new Array(nGames);
  let next = 0;
  const self = fileURLToPath(import.meta.url);
  const worker = () => new Promise<void>((resolve, reject) => {
    const run = () => {
      if (next >= nGames) return resolve();
      const k = next++;
      const ch = spawn(process.execPath, [...process.execArgv, self, '--play', String(k)], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = ''; ch.stdout.on('data', d => { out += d; });
      ch.on('exit', code => {
        if (code !== 0) return reject(new Error(`game ${k} exited ${code}`));
        results[k] = JSON.parse(out); const r = results[k];
        console.error(`game ${k}: ${r.game.decks.join(' v ')} ${r.game.bots.join('/')} ${r.game.actions.length} actions, ${r.game.end}`);
        run();
      });
    };
    run();
  });
  await Promise.all(Array.from({ length: procs }, worker));
  const totals: Record<string, number> = {};
  for (const r of results) for (const c of r.cats) for (const x of c) totals[x] = (totals[x] ?? 0) + 1;
  console.error(`decision states ${results.reduce((a, r) => a + r.cats.length, 0)}; by category ${JSON.stringify(totals)}`);
  const sel = selectPositions(results.map(r => r.cats), makeRng(424242));
  const f: Fixture = {
    version: 1,
    note: 'epyc-3 spec §3.4: positions recorded on main\'s v1 encoder; rebuilt by replay (tools/schema-fixture.ts). Never re-record after an encoder change.',
    recorded: { encoderVersion: ENCODER_VERSION, schemaHash: schemaHash(), dims: { G: GLOBAL.dim, F: ENTITY.dim, A: ACTION.dim, P: MAX_PTRS }, date: new Date().toISOString().slice(0, 10) },
    filters: EPYC2_FILTERS, caps: CAPS, decks: deckDefs,
    games: results.map(r => r.game),
    positions: sel.map(s => ({ ...s, h: ['', '', ''] as [string, string, string] })),
    bin: [],
  };
  // the 64 byte frames: a spread over the categories, then the rest at random
  const rng = makeRng(99);
  const binSet = new Set<number>();
  for (const cat of Object.keys(QUOTAS)) {
    const c = f.positions.map((p, i) => (p.cats.includes(cat) ? i : -1)).filter(i => i >= 0);
    for (let t = 0; t < 10 && c.length; t++) binSet.add(c.splice(Math.floor(rng() * c.length), 1)[0]);
  }
  while (binSet.size < N_BIN) binSet.add(Math.floor(rng() * f.positions.length));
  f.bin = [...binSet].sort((a, b) => a - b);
  const binFrames = new Map<number, Uint8Array>();
  const byGame = new Map<number, number[]>();
  f.positions.forEach((p, i) => { let l = byGame.get(p.g); if (!l) byGame.set(p.g, l = []); l.push(i); });
  for (const [gi, pis] of byGame) {
    let j = 0;
    replay(f, gi, pis.map(i => f.positions[i].ply), (_ply, g) => {
      const pi = pis[j++]; const fr = framesOf(g);
      f.positions[pi].h = fr.map(sha) as [string, string, string];
      if (binSet.has(pi)) binFrames.set(pi, fr[0]);
    });
  }
  mkdirSync(FIXTURE_DIR, { recursive: true });
  writeFileSync(POSITIONS_FILE, gzipSync(JSON.stringify(f), { level: 9 }));
  writeFileSync(BIN_FILE, Buffer.concat(f.bin.map(pi => withLength(binFrames.get(pi)!))));
  const pc: Record<string, number> = {};
  for (const p of f.positions) for (const c of p.cats) pc[c] = (pc[c] ?? 0) + 1;
  console.error(`wrote ${f.positions.length} positions from ${f.games.length} games (${JSON.stringify(pc)}), ${f.bin.length} byte frames`);
  for (const [c, q] of Object.entries(QUOTAS)) if ((pc[c] ?? 0) < q) console.error(`WARNING: category ${c}: ${pc[c] ?? 0} < quota ${q}`);
}

// ---------------------------------------------------------------- CLI
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (k: string, d: number) => { const i = process.argv.indexOf(k); return i > 0 ? Number(process.argv[i + 1]) : d; };
  if (process.argv.includes('--play')) {
    const deckDefs: Record<string, DeckList> = {};
    for (const n of HOME_DECKS) { const j = JSON.parse(readFileSync(join(ROOT, 'decks', `${n}.json`), 'utf8')); deckDefs[n] = j.deck ?? j; }
    process.stdout.write(JSON.stringify(playOne(arg('--play', 0), deckDefs)));
  } else if (process.argv.includes('--record')) {
    record(arg('--games', 48), arg('--procs', 8)).catch(e => { console.error(e); process.exit(1); });
  } else if (process.argv.includes('--check')) {
    if (!existsSync(POSITIONS_FILE)) { console.error('no fixture: run --record on main first'); process.exit(1); }
    const t0 = performance.now();
    const r = checkFixture(loadFixture());
    console.log(`schema v${ENCODER_VERSION}: ${r.checked} positions, ${r.binChecked} byte frames, ${r.errors.length} mismatches (${((performance.now() - t0) / 1000).toFixed(1)} s)`);
    for (const e of r.errors.slice(0, 20)) console.log('  ' + e);
    process.exit(r.errors.length ? 1 : 0);
  } else if (process.argv.includes('--bench')) {
    // encode cost per observation in this process's schema (spec §8.1: v2 <= 1.15 x v1): encodeObservation for the actor
    // + the factored root options, over the fixture positions, thread CPU time, best of --reps passes
    const f = loadFixture(); const states: GameState[] = [];
    const byGame = new Map<number, number[]>();
    for (const p of f.positions) { let l = byGame.get(p.g); if (!l) byGame.set(p.g, l = []); l.push(p.ply); }
    for (const [gi, plies] of byGame) replay(f, gi, plies, (_p, g) => states.push(g));
    const cpu = () => { const c = (process as unknown as { threadCpuUsage(): NodeJS.CpuUsage }).threadCpuUsage(); return (c.user + c.system) / 1000; };
    const pass = (withActs: boolean) => {
      const t0 = cpu();
      for (const g of states) {
        const p = g.pending!.player; const o = encodeObservation(g, p);
        if (withActs) ENV.choices(ENV.root(g), p).encode(o);
      }
      return (cpu() - t0) / states.length;
    };
    for (const g of states) { ENV.choices(ENV.root(g), g.pending!.player); }   // warm the factored nodes (cached on the state wrapper only)
    pass(true); pass(false);
    let obs = Infinity, both = Infinity;
    for (let r = 0; r < arg('--reps', 5); r++) { obs = Math.min(obs, pass(false)); both = Math.min(both, pass(true)); }
    console.log(JSON.stringify({ schema: ENCODER_VERSION, positions: states.length, encodeObservationMs: +obs.toFixed(4), withFactoredOptionsMs: +both.toFixed(4) }));
  } else console.error('usage: schema-fixture.ts --record [--games N] [--procs P] | --check | --bench [--reps R]');
}
