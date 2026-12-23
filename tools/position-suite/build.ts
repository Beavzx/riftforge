// POSITION SUITE: assemble the suite file from what the miners proved.
//
//   RIFTFORGE_SCHEMA=2 node --import tsx tools/position-suite/build.ts --games a.jsonl,b.jsonl --mined m0.jsonl,m1.jsonl
//        [--twins t0.jsonl,...] --out data/position-suite/suite-v1.json.gz [--select-only sel.json] [--verified ok.jsonl]
//
// Two steps, so that the slow one can run in parallel:
//   1. select: pick positions by the rules below and write them, unverified, to --out;
//   2. verify.ts --out problems.jsonl on that file (in shards); then build again with --verified problems.jsonl[,…]:
//      positions with a problem are dropped, the fast subset is marked, the games are cut to the actions needed.
// Selection never looks at what a network played or thinks: only at what the engine proved.
//   forced-win   every option is settled: at least one wins this turn for certain (pass) and at least one has no
//                certain win this turn (fail)
//   avoid-loss   at least one option loses for certain (fail) and at least one is shown not to: certain to survive to
//                the horizon, or surviving in at least one sampled world. Any option that is not a proven loss passes
//   dominated    an answer that leaves another answer's position with less Energy (fail); the others pass
//   (a policy position is kept only if a uniformly random option would fail it at least one time in four)
//   value-won    some option wins this turn for certain (and the decision is not already a forced-win position)
//   value-lost   every option loses for certain
// At most two policy positions and one value position per player, turn and game, so that one long turn does not fill
// the suite; value positions are capped and spread over the decks.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { PlayerId } from '../../src/engine/types.ts';
import { encodeObservation } from '../../src/ai/encode/index.ts';
import { deckByName, fstateAt, liveEnv, LIVE_FILTERS, loadSuite, positionPrint, readJsonl, replayMany, sha, type Category, type FChoices, type GameRec, type MirrorPosition, type Suite, type SuitePosition } from './lib.ts';
import { MirrorDiverged, mirrorOptions, mirrorReplay, slotSwapEqual } from './mirror.ts';
import type { Cand } from './mine.ts';
import type { TwinResult } from './twins.ts';
import { claimOf, codes, worldCodes } from './verify.ts';

function arg(n: string, d?: string) { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; }

type TwinCand = TwinResult & { game: string; ply: number; path: string[]; turn: number; active: PlayerId; decks: [string, string]; kind: string; prompt: string; source?: string; played: string };

/** A policy position is kept only if a uniformly random option fails it at least this often (1 - MAX_P_RANDOM). */
const MAX_P_RANDOM = 0.75;

const list = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
const q = (s: string) => `"${s}"`;

function fromMined(c: Cand): Omit<SuitePosition, 'id' | 'print'> | null {
  const n = c.n, idx = [...Array(n).keys()];
  if (c.illegal?.length) return null;
  const me = c.actor, opp = (1 - me) as PlayerId;
  const base = { game: c.game, ply: c.ply, path: c.path, actor: me, deck: c.decks[me as 0 | 1], opp: c.decks[opp as 0 | 1], turn: c.turn, kind: c.kind, prompt: c.prompt, keys: c.keys, labels: c.labels };
  const horizon = c.active === me ? 'by the end of the opponent\'s next Beginning Phase (their hold is scored there)' : 'by the end of this turn';
  if (c.W?.includes('yes')) {
    const good = idx.filter(i => c.W![i] === 'yes'), bad = idx.filter(i => c.W![i] === 'no');
    const line = c.Wline?.[good[0]] ?? [];
    const clean = good.length + bad.length === n && bad.length > 0;
    const proof = { W: codes(c.W), line: [c.labels[good[0]], ...line].slice(0, 8) };
    if (clean && good.length / n <= MAX_P_RANDOM) {
      return { ...base, category: 'forced-win', test: 'pick-good', good, bad, value: 1, proof, pRandom: good.length / n,
        reason: `${list(good.map(i => q(c.labels[i])))} win${good.length === 1 ? 's' : ''} this turn for certain: against every reply, whatever cards the opponent holds or has face down (exhaustive search with the engine; one line: ${proof.line.join(' > ')}). `
          + `After ${list(bad.map(i => q(c.labels[i])))} the search finds no way to win this turn for certain.` };
    }
    return { ...base, category: 'value-won', good: [], bad: [], value: 1, proof, pRandom: 1,
      reason: `The decider wins this turn for certain with ${q(c.labels[good[0]])}: against every reply, whatever cards the opponent holds or has face down (exhaustive search with the engine; one line: ${proof.line.join(' > ')}). A won position: its value must be positive.` };
  }
  if (c.L?.includes('yes')) {
    const bad = idx.filter(i => c.L![i] === 'yes');
    if (bad.length === n) {
      return { ...base, category: 'value-lost', good: [], bad: [], value: -1, proof: { L: codes(c.L) }, pRandom: 1,
        reason: `Whatever the decider chooses, the opponent wins ${horizon} for certain, using nothing hidden, against everything the decider can do (exhaustive search with the engine). A lost position: its value must be negative.` };
    }
    if (!c.S || !c.safeWorld) return null;
    const good = idx.filter(i => c.L![i] !== 'yes' && (c.S![i] === 'yes' || c.safeWorld![i] === true));
    const open = n - good.length - bad.length;   // options the proofs did not settle: they neither pass nor fail by proof
    if (!good.length || (n - bad.length) / n > MAX_P_RANDOM) return null;
    const certain = good.every(i => c.S![i] === 'yes');
    return { ...base, category: 'avoid-loss', test: 'avoid-bad', good, bad, value: 0, strength: certain ? 'certain' : 'some-world', pRandom: (n - bad.length) / n,
      proof: { L: codes(c.L), S: codes(c.S), safeWorld: worldCodes(c.safeWorld) },
      reason: `After ${list(bad.map(i => q(c.labels[i])))} the opponent wins ${horizon} for certain, using nothing hidden, against everything the decider can still do (exhaustive search with the engine). `
        + (certain ? `After ${list(good.map(i => q(c.labels[i])))} the decider is certain not to have lost by then, whatever the opponent holds.`
          : `${list(good.map(i => q(c.labels[i])))} ${good.length === 1 ? 'is' : 'are'} not a certain loss: the decider survives to that point for certain, or at least in one world it cannot rule out against the opponent's best play there.`)
        + (open ? ` (${open} other option${open > 1 ? 's were' : ' was'} not settled within the search budget; choosing one neither passes nor fails by proof, and counts as a pass.)` : '')
        + ' Nothing is worse than a certain loss, so a failing option is never better than a passing one.' };
  }
  return null;
}

function fromTwin(t: TwinCand): Omit<SuitePosition, 'id' | 'print'> | null {
  const n = t.n, idx = [...Array(n).keys()];
  if (Object.keys(t.skipped).length && Object.values(t.skipped).some(x => x === 'rolled back')) return null;
  const bad = t.dominated, good = idx.filter(i => !bad.includes(i));
  const compared = idx.filter(i => !(i in t.skipped));
  if (!bad.length || !good.some(i => compared.includes(i)) || (n - bad.length) / n > MAX_P_RANDOM) return null;
  const me = t.actor, opp = (1 - me) as PlayerId;
  const what = (i: number) => { const b = t.by[i]; return `${q(t.labels[i])} leaves the position of ${q(t.labels[b.better])} with ${[b.runes ? `${b.runes} more rune${b.runes > 1 ? 's' : ''} exhausted` : '', b.energy ? `${b.energy} less Energy in the pool` : ''].filter(Boolean).join(' and ')}`; };
  return { game: t.game, ply: t.ply, path: t.path, actor: me, deck: t.decks[me as 0 | 1], opp: t.decks[opp as 0 | 1], turn: t.turn, kind: t.kind, prompt: t.prompt, keys: t.keys, labels: t.labels,
    category: 'dominated', test: 'avoid-bad', good: good.filter(i => compared.includes(i)), bad, value: 0, pRandom: (n - bad.length) / n, proof: { dominatedBy: Object.fromEntries(bad.map(i => [String(i), t.by[i].better])) },
    reason: `${bad.slice(0, 3).map(what).join('; ')}${bad.length > 3 ? `; and ${bad.length - 3} more of the same kind` : ''}. The engine's two states are equal in everything else`
      + (t.forced && Object.keys(t.forced).length ? ' (after the item it puts on the chain has left it with nobody able to act: no card either player could hold can be played in that window)' : '')
      + ', no hidden card was touched on the way, and nothing in the card pool rewards having less Energy: the richer position can do everything the poorer one can.' };
}

function main() {
  const out = arg('out'); if (!out) throw new Error('--out required');
  const gameFiles = (arg('games') ?? '').split(',').filter(Boolean);
  const games = new Map<string, GameRec>();
  for (const f of gameFiles) for (const r of readJsonl<GameRec>(f)) games.set(r.id, r);
  // a decision classified twice (the refine pass of mine.ts): the refined classification replaces the first
  const minedAll = (arg('mined') ?? '').split(',').filter(Boolean).flatMap(f => readJsonl<Cand & { refined?: boolean }>(f));
  const byDecision = new Map<string, Cand & { refined?: boolean }>();
  for (const c of minedAll) { const k = `${c.game}|${c.ply}|${c.path.join('>')}`; const cur = byDecision.get(k); if (!cur || (c.refined && !cur.refined)) byDecision.set(k, c); }
  const mined: Cand[] = [...byDecision.values()];
  const twinCands = (arg('twins') ?? '').split(',').filter(Boolean).flatMap(f => readJsonl<TwinCand>(f));
  const problems = new Map<string, string[]>();
  let verified: Set<string> | null = null;
  if (arg('verified')) {
    verified = new Set();
    // a result counts for the claim it checked (verify.ts claimOf), so a position re-classified since is not let in on
    // an old check; and the last result given for a claim is the one that counts (files in the order given), so a
    // later verification with a stricter check takes out what an earlier one let in
    for (const f of arg('verified')!.split(',')) for (const r of readJsonl<{ id: string; claim: string; ok: boolean; problems: string[] }>(f)) {
      if (r.ok) { verified.add(r.claim); problems.delete(r.claim); } else { verified.delete(r.claim); problems.set(r.claim, r.problems); }
    }
  }

  // ---- select (a fixed order: by game id, ply, path)
  const order = <T extends { game: string; ply: number; path: string[] }>(xs: T[]) => xs.slice().sort((a, b) => (a.game < b.game ? -1 : a.game > b.game ? 1 : a.ply - b.ply || a.path.length - b.path.length));
  const raw: Omit<SuitePosition, 'id' | 'print'>[] = [];
  for (const c of order(mined)) { const p = fromMined(c); if (p) raw.push(p); }
  // dominated answers come overwhelmingly from two cards (Curator of the Sands, Blade Dancer): at most --dom-cap of one
  // card's prompt, taken in an order that does not follow the games' numbering (a hash of the decision)
  const domCap = Number(arg('dom-cap', '40'));
  const perSource = new Map<string, number>();
  const hashed = twinCands.slice().sort((a, b) => (sha(`${a.game}|${a.ply}`, 10) < sha(`${b.game}|${b.ply}`, 10) ? -1 : 1));
  const twinKeep = new Set<TwinCand>();
  for (const t of hashed) {
    if (!fromTwin(t)) continue;
    const k = `${t.source ?? ''}|${t.prompt.replace(/so .* isn't countered/, 'so it is not countered')}`;
    const c = perSource.get(k) ?? 0;
    if (c >= domCap) continue;
    perSource.set(k, c + 1); twinKeep.add(t);
  }
  for (const t of order(twinCands)) { if (!twinKeep.has(t)) continue; const p = fromTwin(t); if (p) raw.push(p); }
  // one decision once (a decision can be mined twice when two game files overlap)
  const seen = new Set<string>();
  const uniq = raw.filter(p => { const k = `${p.game}|${p.ply}|${p.path.join('>')}|${p.category}`; if (seen.has(k)) return false; seen.add(k); return true; });
  // per player, turn and game: at most two policy positions of a category and one value position
  const perTurn = new Map<string, number>();
  const kept: typeof uniq = [];
  const capOf: Record<Category, number> = { 'forced-win': 2, 'avoid-loss': 2, dominated: 2, 'value-won': 1, 'value-lost': 1 };
  for (const p of uniq) {
    const k = `${p.game}|${p.actor}|${p.turn}|${p.category}`;
    const c = perTurn.get(k) ?? 0;
    if (c >= capOf[p.category]) continue;
    perTurn.set(k, c + 1); kept.push(p);
  }
  // value positions: capped, spread over the deciders' decks (round robin in the fixed order)
  const valueCap = Number(arg('value-cap', '90'));
  const spread = (cat: Category, cap: number) => {
    const byDeck = new Map<string, typeof kept>();
    for (const p of kept) if (p.category === cat) { let a = byDeck.get(p.deck); if (!a) byDeck.set(p.deck, a = []); a.push(p); }
    // within a deck: an order that does not follow the games' names (a hash of the decision), so the positions come
    // from every source of games and not from whichever sorts first
    const h = (p: typeof kept[number]) => sha(`${p.game}|${p.ply}|${p.path.join('>')}`, 10);
    for (const a of byDeck.values()) a.sort((x, y) => (h(x) < h(y) ? -1 : 1));
    const decks = [...byDeck.keys()].sort();
    const pick = new Set<typeof kept[number]>();
    for (let round = 0; pick.size < cap; round++) {
      let any = false;
      for (const d of decks) { const x = byDeck.get(d)![round]; if (x && pick.size < cap) { pick.add(x); any = true; } }
      if (!any) break;
    }
    return pick;
  };
  const won = spread('value-won', valueCap), lost = spread('value-lost', valueCap);
  const chosen = kept.filter(p => (p.category === 'value-won' ? won.has(p) : p.category === 'value-lost' ? lost.has(p) : true));

  // ---- ids and fingerprints (one replay per game)
  const env = liveEnv();
  const prefix: Record<Category, string> = { 'forced-win': 'win', 'avoid-loss': 'loss', dominated: 'dom', 'value-won': 'vwon', 'value-lost': 'vlost' };
  const counters: Record<string, number> = {};
  const positions: SuitePosition[] = [];
  const byGame = new Map<string, typeof chosen>();
  for (const p of chosen) { let a = byGame.get(p.game); if (!a) byGame.set(p.game, a = []); a.push(p); }
  const prints = new Map<typeof chosen[number], string>();
  for (const [gid, ps] of byGame) {
    const rec = games.get(gid); if (!rec) throw new Error(`game ${gid} is not in --games`);
    const plies = [...new Set(ps.map(p => p.ply))].sort((a, b) => a - b);
    replayMany(rec, plies, (ply, g) => {
      for (const p of ps) if (p.ply === ply) {
        const ch = env.choices(fstateAt(g, p.path), p.actor) as FChoices;
        if (ch.n === p.keys.length && ch.keys.every((k, i) => k === p.keys[i])) prints.set(p, positionPrint(g, p.actor, ch.keys));
      }
    });
  }
  for (const p of chosen) {
    const print = prints.get(p); if (!print) continue;
    // ids are stable: category + a hash of the decision (never a running number that shifts when the selection changes)
    const id = `${prefix[p.category]}-${sha(`${p.game}|${p.ply}|${p.path.join('>')}`, 6)}`;
    counters[p.category] = (counters[p.category] ?? 0) + 1;
    positions.push({ id, print, ...p });
  }

  // ---- verification results
  const final = verified ? positions.filter(p => verified!.has(claimOf(p))) : positions;
  if (verified) for (const p of positions) if (!verified.has(claimOf(p))) console.log(`[build] dropped ${p.id} (${p.category}): ${problems.get(claimOf(p))?.join('; ') ?? 'not verified'}`);

  // ---- the fast subset: about 50, every category, the deciders' decks in turn
  const fastWant: Record<Category, number> = { 'forced-win': 14, 'avoid-loss': 14, dominated: 10, 'value-won': 6, 'value-lost': 6 };
  for (const cat of Object.keys(fastWant) as Category[]) {
    const byDeck = new Map<string, SuitePosition[]>();
    for (const p of final) if (p.category === cat) { let a = byDeck.get(p.deck); if (!a) byDeck.set(p.deck, a = []); a.push(p); }
    // within a deck: the positions a random option fails most often first
    for (const a of byDeck.values()) a.sort((x, y) => x.pRandom - y.pRandom || (x.id < y.id ? -1 : 1));
    const decks = [...byDeck.keys()].sort();
    let n = 0;
    for (let round = 0; n < fastWant[cat]; round++) {
      let any = false;
      for (const d of decks) { const x = byDeck.get(d)![round]; if (x && n < fastWant[cat]) { x.fast = true; n++; any = true; } }
      if (!any) break;
    }
  }

  // ---- games, cut to the actions the positions need
  const outGames: Record<string, GameRec> = {};
  for (const p of final) {
    const rec = games.get(p.game)!;
    const cur = outGames[p.game];
    const need = Math.max(p.ply, cur?.actions.length ?? 0);
    outGames[p.game] = { id: rec.id, source: rec.source, seed: rec.seed, decks: rec.decks, firstPlayer: rec.firstPlayer, ...(rec.manualPay ? { manualPay: rec.manualPay } : {}), actions: rec.actions.slice(0, need) };
  }
  // ---- mirrors: up to two decisions per game, one from its first half and one from its second, that the engine can
  //      rebuild with the seats exchanged (mirror.ts) and whose options and observation correspond one to one
  const mirrors: MirrorPosition[] = [];
  const mirrorCap = Number(arg('mirrors', '200'));
  const mirrorFail: Record<string, number> = {};
  if (arg('mirrors-from')) {
    // keep the mirrors of an earlier build of the suite (and the games they need)
    const old = loadSuite(arg('mirrors-from')!);
    for (const x of old.mirrors ?? []) {
      mirrors.push(x);
      const rec = games.get(x.game) ?? old.games[x.game];
      const cur = outGames[x.game];
      const need = Math.max(x.ply, cur?.actions.length ?? 0);
      outGames[x.game] = { id: rec.id, source: rec.source, seed: rec.seed, decks: rec.decks, firstPlayer: rec.firstPlayer, ...(rec.manualPay ? { manualPay: rec.manualPay } : {}), actions: rec.actions.slice(0, need) };
    }
  } else if (mirrorCap > 0) {
    const perGame: MirrorPosition[][] = [];
    // games in a fixed order that does not follow the deck names (a hash of the id), until the cap is covered
    const order = Object.keys(outGames).sort((a, b) => (sha(a, 8) < sha(b, 8) ? -1 : 1));
    for (const gid of order) {
      if (perGame.reduce((n, a) => n + a.length, 0) >= mirrorCap) break;
      const rec = outGames[gid];
      const cands: number[] = [];
      replayMany(rec, [...Array(rec.actions.length).keys()].slice(1), (ply, g) => {
        if (!g.pending || g.winner !== null) return;
        if ((env.choices(fstateAt(g, []), g.pending.player) as FChoices).n >= 2) cands.push(ply);
      });
      if (cands.length < 4) continue;
      const h = parseInt(sha(gid, 6), 16), half = cands.length >> 1;
      const picks = [cands[h % half], cands[half + ((h >> 8) % (cands.length - half))]].sort((a, b) => a - b);
      const got: MirrorPosition[] = [];
      try {
        mirrorReplay(rec, picks, (ply, g, m, toM) => {
          const p = g.pending!.player;
          const ch = env.choices(fstateAt(g, []), p), chM = env.choices(fstateAt(m, []), (1 - p) as PlayerId);
          if (!mirrorOptions(g, m, ch, chM, toM)) { mirrorFail['options do not correspond'] = (mirrorFail['options do not correspond'] ?? 0) + 1; return; }
          if (!slotSwapEqual(encodeObservation(g, p), encodeObservation(m, (1 - p) as PlayerId))) { mirrorFail['observation differs'] = (mirrorFail['observation differs'] ?? 0) + 1; return; }
          got.push({ id: `mir-${sha(`${gid}|${ply}`, 6)}`, game: gid, ply, actor: p, deck: rec.decks[p as 0 | 1], opp: rec.decks[(1 - p) as 0 | 1], turn: g.turn, kind: g.pending!.kind, n: ch.n });
        });
      } catch (e) { if (!(e instanceof MirrorDiverged)) throw e; mirrorFail['replay diverged'] = (mirrorFail['replay diverged'] ?? 0) + 1; }
      perGame.push(got);
    }
    for (let round = 0; round < 2; round++) for (const a of perGame) if (a[round] && mirrors.length < mirrorCap) mirrors.push(a[round]);
    mirrors.sort((a, b) => (a.id < b.id ? -1 : 1));
    mirrors.slice(0, 12).forEach(x => { x.fast = true; });
  }

  const suite: Suite = { version: 1, created: arg('date', new Date().toISOString().slice(0, 10))!, env: LIVE_FILTERS,
    note: 'Positions whose answer the engine proved (docs/ai/position-suite.md). Rebuilt by replay: never edit by hand; after an engine or env change run tools/position-suite/verify.ts.',
    decks: Object.fromEntries([...new Set(Object.values(outGames).flatMap(r => r.decks))].sort().map(n => [n, deckByName(n).deck])),
    games: outGames, positions: final, ...(mirrors.length ? { mirrors } : {}) };
  mkdirSync(dirname(out), { recursive: true });
  const json = JSON.stringify(suite);
  writeFileSync(out, out.endsWith('.gz') ? gzipSync(json, { level: 9 }) : json);
  const by: Record<string, number> = {}, fast: Record<string, number> = {}, decks: Record<string, number> = {};
  for (const p of final) { by[p.category] = (by[p.category] ?? 0) + 1; if (p.fast) fast[p.category] = (fast[p.category] ?? 0) + 1; decks[p.deck] = (decks[p.deck] ?? 0) + 1; }
  console.log(`[build] ${final.length} positions ${JSON.stringify(by)}; fast ${JSON.stringify(fast)}; ${Object.keys(outGames).length} games; ${(readFileSync(out).length / 1024).toFixed(0)} KB`);
  console.log(`[build] by decider's deck: ${Object.entries(decks).sort().map(([d, k]) => `${d} ${k}`).join(', ')}`);
  console.log(`[build] mirrors: ${mirrors.length} (${mirrors.filter(x => x.fast).length} fast); not usable: ${JSON.stringify(mirrorFail)}`);
  console.log(`[build] candidates: ${mined.length} mined, ${twinCands.length} twins; selected ${positions.length}${verified ? `, verified ${final.length}` : ' (unverified)'}`);
}

main();
