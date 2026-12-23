// A speed guard, not a rules test: V8 must hold g.objects as a hash table ("dictionary mode") in every state the search
// touches.
//
// g.objects has 110 to 200 keys and is read by ever-changing keys. V8 keeps such an object as a hash table once it is
// filled by `out[id] = …` past its 20th key, which is what the engine's state copy does. But if a record-form chain for
// the same keys exists in the process, every later copy follows it and stays a 100-property record: reads by key are
// then about three times slower and copies twice as slow. One `{ ...g.objects }` anywhere on the search path is enough
// to create that chain; so are Object.fromEntries and structuredClone of such a map (Object.assign and JSON.parse are
// not, on Node 22). It happened during the 2026-12 speed work: the worker lost 19% and no test noticed, because
// nothing changes for the rules (docs/perf-2026-12.md 7.1).
// This test asks V8 directly (a child process with --allow-natives-syntax) after real steps, determinisations and
// searches. If it fails after a change to the engine or the search: something on that path copies the objects map by
// spread, fromEntries or structuredClone; build it key by key instead (as engine/util.ts clone does). If it fails
// after a Node upgrade with no such change: V8's rule for switching to a hash table has moved, and the copy loop
// needs another way to get one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '../../..');

const CHILD = `
import { join } from 'node:path';
const ROOT = ${JSON.stringify(ROOT)};
const { applyAction, chooseAction, createGame, getLegalActions, getView } = await import(join(ROOT, 'src/engine/index.ts'));
const { startKnownTracking } = await import(join(ROOT, 'src/engine/known.ts'));
const { makeRng } = await import(join(ROOT, 'src/engine/rng.ts'));
const { determinize } = await import(join(ROOT, 'src/ai/determinize.ts'));
const { loadDeckFile } = await import(join(ROOT, 'src/ai/selfplay/decks.ts'));
const { DEFAULT_CAPS, DEFAULT_SEARCH } = await import(join(ROOT, 'src/ai/selfplay/config.ts'));
const { HashEvaluator } = await import(join(ROOT, 'src/ai/selfplay/evaluator.ts'));
const { FactoredEnv } = await import(join(ROOT, 'src/ai/selfplay/factored-env.ts'));
const { Mcts } = await import(join(ROOT, 'src/ai/selfplay/mcts.ts'));
const { encodeObservation } = await import(join(ROOT, 'src/ai/encode/index.ts'));
const { cardDb } = await import(join(ROOT, 'tools/sim-lib.ts'));
const isRecord = new Function('o', 'return %HasFastProperties(o)');
const out = { real: 0, worlds: 0, searched: 0, searches: 0, record: [], minKeys: 1e9 };
const check = (g, what) => {
  const n = Object.keys(g.objects).length;
  out.minKeys = Math.min(out.minKeys, n);
  if (isRecord(g.objects) && out.record.length < 5) out.record.push(what + ' (' + n + ' objects)');
};
const FILTERS = { hideRuneActions: true, legendPayment: true, autoAcceptFree: true, hideIdleAdds: true, dedupOptions: true };
const env = new FactoredEnv({}, FILTERS);
// every state the search makes
for (const m of ['step', 'applyAction', 'determinize']) {
  const f = env[m].bind(env);
  env[m] = (...a) => { const s = f(...a); check(env.game(s), 'search: env.' + m); out[m === 'determinize' ? 'worlds' : 'searched']++; return s; };
}
const decks = ['home-azir', 'pool-viktor', 'home-rek-sai', 'pool-ornn'].map(n => loadDeckFile(join(ROOT, 'decks', n + '.json')));
for (let gi = 0; gi < 2; gi++) {
  let g = createGame({ seed: 77 + gi, cardDb: cardDb(), battlefieldSelection: 'random', firstPlayer: gi, enforceBanlist: false,
    players: [{ name: 'a', deck: decks[gi * 2].deck }, { name: 'b', deck: decks[gi * 2 + 1].deck }], manualPay: [true, true] });
  startKnownTracking(g);
  check(g, 'createGame');
  const r = makeRng(5 + gi);
  for (let n = 0; n < 170 && g.winner === null && g.pending; n++) {
    const legal = getLegalActions(g, g.pending.player).filter(a => a.type !== 'concede' && a.type !== 'cancel');
    const a = r() < 0.2 && legal.length ? legal[Math.floor(r() * legal.length)] : chooseAction(g, g.pending.player);
    if (!a) break;
    g = applyAction(g, a).state;
    check(g, 'applyAction'); out.real++;
    if (n % 9 === 4) {
      // what a worker does around a decision: observe, look, deal worlds, search
      const p = g.pending?.player ?? 0;
      encodeObservation(g, p); getView(g, p);
      check(determinize(g, p, makeRng(n), { known: true }), 'determinize'); out.worlds++;
      const s = env.root(g); const actor = env.actor(s);
      if (actor !== null) {
        const ch = env.choices(s, actor);
        if (ch.n >= 2) { await new Mcts(env, new HashEvaluator(), { ...DEFAULT_SEARCH, algorithm: 'gumbel', knownCards: true }, DEFAULT_CAPS).search(s, actor, ch, { sims: 16, noise: true, rng: makeRng(n) }); out.searches++; }
      }
      check(g, 'the real state after a search');
    }
  }
}
console.log(JSON.stringify(out));
`;

test('V8 holds g.objects as a hash table in every state of a game and of its searches (see the comment above if this fails)', { timeout: 600_000 }, () => {
  const r = spawnSync(process.execPath, ['--allow-natives-syntax', '--import', 'tsx', '--input-type=module', '-e', CHILD], { cwd: ROOT, encoding: 'utf8', maxBuffer: 16 << 20 });
  assert.equal(r.status, 0, r.stderr.slice(-2000));
  const out = JSON.parse(r.stdout.trim().split('\n').pop()!) as { real: number; worlds: number; searched: number; searches: number; record: string[]; minKeys: number };
  assert.ok(out.real > 150 && out.worlds > 200 && out.searched > 1000 && out.searches >= 15 && out.minKeys >= 100,
    `covered ${out.real} real states, ${out.worlds} dealt worlds, ${out.searched} search states in ${out.searches} searches (smallest map: ${out.minKeys} keys)`);
  assert.deepEqual(out.record, [], 'g.objects is held as a record with 100+ properties in these states (first five): the search has become slow. '
    + 'Look for an object spread, Object.fromEntries or structuredClone of an objects map on the path named, or a change in V8');
});
