// Schema golden for the 20-deck pool (docs/ai/schema-v3-spec.md §6, level 1): frames of the schema-v2 encoder as it is
// on main before any schema-v3 change, on positions of games the epyc-3 nets played.
//
//   RIFTFORGE_SCHEMA=2 node --import tsx tools/schema-golden.ts --record [--games ~/position-suite/games]
//       -> tests/ai/encode/fixtures/v2-golden.json.gz   (run ONCE, on a checkout whose src/ai/encode is main's)
//   RIFTFORGE_SCHEMA=2|3 node --import tsx tools/schema-golden.ts --check
//   RIFTFORGE_SCHEMA=2 node --import tsx tools/schema-golden.ts --rerecord [--ref <commit>]
//       -> the same file again, after an ENGINE change (review R3, 2026-12-24): the games are kept, each one cut at the
//          first recorded action this engine refuses and played on from there by a seeded random policy, and the v2
//          frames are recorded anew. Run it on a checkout whose
//          src is <ref>'s (default main) and whose encoder has no v3 change yet (e.g. a scratch worktree of the
//          restart tree with only tools/schema-golden.ts added), then copy the file into the tree that merges v3.
//
// The file holds the games (seed, decks, first player, actions), the decklists they were played with, and for every
// kept decision the sha256 of three frames: F1 the decider's observation + the live env's root options, F2 the
// decider's observation + the engine's legal list, F3 the other player's observation. Under schema v2 the frames must
// hash as recorded; under a later schema the frames CUT to the v2 columns must (tools/schema-fixture.ts cutToBase).
// tests/ai/encode/schema-v3.test.ts runs the check under both. The home-deck fixture of schema-v2.test.ts (v1 frames,
// four decks) stays the authority for v1; this one covers the 20 decks, v2's own columns, and positions with a queued
// extra turn, a named tag, restricted resources, a play permission and a lasting keyword grant.
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyAction, getLegalActions } from '../src/engine/index.ts';
import type { Action, DeckList, GameState, PlayerId } from '../src/engine/types.ts';
import { makeRng } from '../src/engine/rng.ts';
import { encodeObservation, encodeActions, packObs, schemaHash, withLength, ENCODER_VERSION, type EncodedActions } from '../src/ai/encode/index.ts';
import { cutToBase, type BaseDims } from './schema-fixture.ts';
import { deckByName, liveEnv, newGame, readJsonl, registerDecks, type GameRec } from './position-suite/lib.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const GOLDEN_FILE = join(ROOT, 'tests/ai/encode/fixtures/v2-golden.json.gz');
/** games kept whole (every decision): a queued extra turn, an extra turn being taken, a lasting keyword grant, a play permission */
const SPECIAL = ['raw258-00117', 'raw258-01023', 'raw258-00033', 'raw258-00181', 'raw258-00114'];
const EVERY = 3;

export interface GoldenGame { id: string; seed: number; decks: [string, string]; firstPlayer: PlayerId; manualPay?: boolean[]; actions: Action[] }
export interface Golden {
  recorded: { schemaHash: number; version: number; commit: string; date: string; note: string };
  decks: Record<string, DeckList>;
  games: GoldenGame[];
  positions: { g: number; ply: number; h: [string, string, string] }[];
}
export function loadGolden(): Golden { return JSON.parse(gunzipSync(readFileSync(GOLDEN_FILE)).toString('utf8')); }

const fnv = (s: string) => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; };
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex').slice(0, 32);
const ENV = liveEnv();
const NO_ACTS = (): EncodedActions => ({ n: 0, feats: new Float32Array(0), ptrIdx: new Int32Array(0), ptrRole: new Int32Array(0), ptrVal: new Float32Array(0) });

/** The three frames of a decision in this process's schema. */
export function goldenFrames(g: GameState): [Uint8Array, Uint8Array, Uint8Array] {
  const p = g.pending!.player;
  const obs = encodeObservation(g, p);
  const s = ENV.root(g); const actor = ENV.actor(s) ?? p;
  const obsA = actor === p ? obs : encodeObservation(g, actor);
  return [packObs(obsA, ENV.choices(s, actor).encode(obsA)), packObs(obs, encodeActions(g, p, getLegalActions(g, p), obs)),
    packObs(encodeObservation(g, (1 - p) as PlayerId), NO_ACTS())];
}
function eachKept(gm: GoldenGame, at: (ply: number, g: GameState) => void): void {
  let g = newGame(gm); const h = fnv(gm.id); const all = SPECIAL.includes(gm.id);
  for (let ply = 0; ply <= gm.actions.length; ply++) {
    if (g.pending && g.winner === null && (all || (h + ply) % EVERY === 0)) at(ply, g);
    if (ply === gm.actions.length) break;
    g = applyAction(g, gm.actions[ply]).state;
  }
}
/** v2 layout, from the committed v2 schema */
export function v2Dims(): BaseDims {
  const s = JSON.parse(readFileSync(join(ROOT, 'python/riftnet/schema-v2.json'), 'utf8'));
  return { G: s.global.dim, F: s.entity.dim, A: s.action.dim, P: s.maxPtrs, hash: s.schemaHash, version: s.version };
}

/** Rebuild every position and compare with the recording (frames cut to the v2 columns when this process is past v2). */
export function checkGolden(f: Golden, opts: { limitGames?: number; onPosition?: (g: GameState, frames: Uint8Array[]) => void } = {}): { checked: number; errors: string[] } {
  if (ENCODER_VERSION < 2) throw new Error('the v2 golden needs RIFTFORGE_SCHEMA=2 or later');
  registerDecks(f.decks);
  const base = v2Dims(); const errors: string[] = [];
  if (base.hash !== f.recorded.schemaHash) errors.push(`python/riftnet/schema-v2.json hash ${base.hash} != recorded ${f.recorded.schemaHash}`);
  const want = new Map(f.positions.map(p => [`${p.g}:${p.ply}`, p.h])); let checked = 0;
  f.games.slice(0, opts.limitGames ?? Infinity).forEach((gm, gi) => eachKept(gm, (ply, g) => {
    const h = want.get(`${gi}:${ply}`); if (!h) { errors.push(`${gm.id}@${ply}: not in the recording`); return; }
    const frames = goldenFrames(g); checked++;
    frames.forEach((fr, k) => { const got = sha(ENCODER_VERSION === 2 ? fr : cutToBase(fr, base)); if (got !== h[k]) errors.push(`${gm.id}@${ply} F${k + 1}: ${got} != ${h[k]}`); });
    opts.onPosition?.(g, frames);
  }));
  return { checked, errors };
}

if (process.argv[1]?.endsWith('schema-golden.ts')) {
  if (process.argv.includes('--record')) {
    if (ENCODER_VERSION !== 2) throw new Error('record with RIFTFORGE_SCHEMA=2');
    const i = process.argv.indexOf('--games');
    const dir = (i >= 0 ? process.argv[i + 1] : '~/position-suite/games').replace(/^~/, process.env.HOME ?? '');
    const files = ['sp-s0-a', 'sp-s1-a', 'sp-s0-b', 'sp-s1-b', 'raw-s0', 'raw-s1', 'rs-s0', 'rs-s1', 'raw2-s0', 'raw2-s1', 'rs2-s0', 'rs2-s1'];
    const all: GameRec[] = files.flatMap(f => readJsonl<GameRec>(join(dir, `${f}.jsonl`)));
    const pick = new Map<string, GameRec>(); const seat = new Set<string>();
    for (const r of all) for (const s of [0, 1]) { const k = `${r.decks[s]}@${s}`; if (!seat.has(k) && !pick.has(r.id)) { seat.add(k); pick.set(r.id, r); } }
    for (const id of SPECIAL) { const r = all.find(x => x.id === id); if (!r) throw new Error(`special game ${id} not found`); pick.set(id, r); }
    const games: GoldenGame[] = [...pick.values()].map(r => ({ id: r.id, seed: r.seed, decks: r.decks, firstPlayer: r.firstPlayer, ...(r.manualPay ? { manualPay: r.manualPay } : {}), actions: r.actions }));
    const decks: Record<string, DeckList> = {};
    for (const gm of games) for (const d of gm.decks) decks[d] = deckByName(d).deck;
    const positions: Golden['positions'] = [];
    games.forEach((gm, gi) => eachKept(gm, (ply, g) => { const [a, b, c] = goldenFrames(g); positions.push({ g: gi, ply, h: [sha(a), sha(b), sha(c)] }); }));
    const commit = execSync('git rev-parse HEAD', { cwd: ROOT, encoding: 'utf8' }).trim();
    const encDiff = execSync('git diff main --stat -- src/ai/encode src/engine src/cards src/ai/env src/ai/selfplay', { cwd: ROOT, encoding: 'utf8' }).trim();
    if (encDiff) throw new Error(`src differs from main:\n${encDiff}`);
    const out: Golden = { recorded: { schemaHash: schemaHash(), version: 2, commit, date: new Date().toISOString(), note: 'src identical to main 0b1e972; games of ~/position-suite/games (epyc-3 steps 258,000 and 199,500)' }, decks, games, positions };
    writeFileSync(GOLDEN_FILE, gzipSync(Buffer.from(JSON.stringify(out)), { level: 9 }));
    console.log(`recorded ${games.length} games, ${positions.length} positions, ${Object.keys(decks).length} decks -> ${GOLDEN_FILE}`);
  } else if (process.argv.includes('--rerecord')) {
    if (ENCODER_VERSION !== 2) throw new Error('re-record with RIFTFORGE_SCHEMA=2');
    const ri = process.argv.indexOf('--ref'); const ref = ri >= 0 ? process.argv[ri + 1] : 'main';
    const encDiff = execSync(`git diff ${ref} --stat -- src/ai/encode src/engine src/cards src/ai/env src/ai/selfplay`, { cwd: ROOT, encoding: 'utf8' }).trim();
    if (encDiff) throw new Error(`src differs from ${ref}:\n${encDiff}`);
    const f = loadGolden(); registerDecks(f.decks);
    let cut = 0, lost = 0, contd = 0;
    const games: GoldenGame[] = f.games.map(gm => {
      let g = newGame(gm); let ply = 0;
      for (; ply < gm.actions.length; ply++) { try { g = applyAction(g, gm.actions[ply]).state; } catch { break; } }
      if (ply === gm.actions.length) return gm;
      // cut here, then played on to the end by a seeded random policy (as tests/ai/encode/_games.ts: 80% a move that is
      // not a pass when there is one), so the decks the engine change touched keep their late-game positions
      const actions = gm.actions.slice(0, ply); const r = makeRng(fnv(gm.id) || 1); let added = 0;
      for (let tries = 0; added < 400 && tries < 4000 && g.winner === null && g.pending && g.turn <= 40; tries++) {
        const legal = getLegalActions(g, g.pending.player).filter(x => x.type !== 'concede'); if (!legal.length) break;
        const nonPass = legal.filter(x => x.type !== 'endTurn' && x.type !== 'pass');
        const pool = nonPass.length && r() < 0.8 ? nonPass : legal; const act = pool[Math.floor(r() * pool.length)];
        let res; try { res = applyAction(g, act); } catch { continue; }
        if (res.events[0]?.type === 'rollback') continue;
        g = res.state; actions.push(act); added++;
      }
      cut++; lost += gm.actions.length - ply; contd += added;
      console.log(`  ${gm.id} (${gm.decks.join(' v ')}): cut at action ${ply} of ${gm.actions.length}, played on for ${added} (turn ${g.turn}${g.winner !== null ? ', won' : ''})`);
      return { ...gm, actions };
    });
    const positions: Golden['positions'] = [];
    games.forEach((gm, gi) => eachKept(gm, (ply, g) => { const [a, b, c] = goldenFrames(g); positions.push({ g: gi, ply, h: [sha(a), sha(b), sha(c)] }); }));
    const commit = execSync('git rev-parse HEAD', { cwd: ROOT, encoding: 'utf8' }).trim();
    const out: Golden = { recorded: { schemaHash: schemaHash(), version: 2, commit, date: new Date().toISOString(),
      note: `re-recorded on src identical to ${ref} (${execSync(`git rev-parse --short ${ref}`, { cwd: ROOT, encoding: 'utf8' }).trim()}); the games of the first recording (${f.recorded.note}), ${cut} of ${games.length} cut where this engine refuses the recorded action (${lost} actions dropped) and played on by a seeded random policy (${contd} actions)` },
      decks: f.decks, games, positions };
    writeFileSync(GOLDEN_FILE, gzipSync(Buffer.from(JSON.stringify(out)), { level: 9 }));
    console.log(`re-recorded ${games.length} games (${cut} cut), ${positions.length} positions (were ${f.positions.length}) -> ${GOLDEN_FILE}`);
  } else if (process.argv.includes('--frames')) {
    // --frames <file> [--limit-games N]: the F1 frames of the golden positions in THIS process's schema, length-prefixed
    // (python: riftzero.surgery.frames_v1). The same positions under RIFTFORGE_SCHEMA=2 and =3 give the paired inputs of
    // the surgery's exactness test (python/tests/test_schema_v3_surgery.py).
    const file = process.argv[process.argv.indexOf('--frames') + 1];
    const li = process.argv.indexOf('--limit-games'); const chunks: Uint8Array[] = [];
    const f = loadGolden(); registerDecks(f.decks);
    f.games.slice(0, li >= 0 ? Number(process.argv[li + 1]) : Infinity).forEach(gm => eachKept(gm, (_ply, g) => { chunks.push(withLength(goldenFrames(g)[0])); }));
    writeFileSync(file, Buffer.concat(chunks));
    console.log(`schema v${ENCODER_VERSION}: ${chunks.length} frames -> ${file}`);
  } else {
    const r = checkGolden(loadGolden());
    console.log(`schema v${ENCODER_VERSION}: ${r.checked} positions checked, ${r.errors.length} mismatches`); for (const e of r.errors.slice(0, 10)) console.log('  ' + e);
    process.exit(r.errors.length ? 1 : 0);
  }
}
