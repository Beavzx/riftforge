// review-last as a command (tools/review-last.ts): the engine of another checkout, the inference server it starts and
// stops, the files it writes, and what it refuses to do. The record is generated; the net is the mock backend.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyAction, chooseAction, createGame } from '../../../src/engine/index.ts';
import type { Action, GameSetup, GameState, PlayerId } from '../../../src/engine/types.ts';
import { SCHEMA_VERSION } from '../../../src/ai/encode/index.ts';
import { loadDeckFile } from '../../../src/ai/selfplay/decks.ts';
import { RECORD_FORMAT, type GameRecord } from '../../../src/net/record.ts';
import type { ReviewLastDoc } from '../../../tools/coach-review-last.ts';
import { startServer } from '../../../tools/coach-server.ts';
import { cardDb, ROOT } from '../../../tools/sim-lib.ts';
import { v2Env } from '../encode/_v2.ts';

const VENV_PY = join(ROOT, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const PY = existsSync(VENV_PY) ? VENV_PY : process.platform === 'win32' ? 'python' : 'python3';
const hasPy = spawnSync(PY, ['-c', 'import numpy, yaml'], { encoding: 'utf8' }).status === 0;
const ENV: NodeJS.ProcessEnv = (() => { const e = SCHEMA_VERSION === 2 ? v2Env() : { ...process.env }; delete e.NODE_TEST_CONTEXT; delete e.RIFTFORGE_ENGINE_ROOT; return e; })();
const TOOL = join(ROOT, 'tools/review-last.ts');

/** A short game of the rules bot against itself with chosen battlefields, as the website would record it for seat 0. */
function record(): GameRecord {
  const decks = ['home-azir', 'home-vex'].map(n => loadDeckFile(join(ROOT, 'decks', `${n}.json`)));
  const setup: Omit<GameSetup, 'cardDb'> = { seed: 9, battlefieldSelection: 'choose', enforceBanlist: false, players: decks.map(d => ({ name: d.name, deck: d.deck })) };
  let g: GameState = createGame({ ...setup, cardDb: cardDb() } as GameSetup);
  const actions: Action[] = [];
  while (g.winner === null && actions.length < 56) { const a = chooseAction(g, g.pending!.player)!; actions.push(a); g = applyAction(g, a).state; }
  return { format: RECORD_FORMAT, setup: JSON.parse(JSON.stringify(setup)), actions, names: ['You', 'Bot'], you: 0, createdAt: '2026-12-01T10:00:00.000Z',
    result: { winner: g.winner as PlayerId | null, turn: g.turn, points: g.players.map(p => p.points) }, source: 'local' };
}

/** A copy of this checkout's engine in a directory of its own, marked so that it can be told apart. */
function engineCopy(dir: string): string {
  const root = join(dir, 'other-checkout');
  for (const d of ['src/engine', 'src/cards']) cpSync(join(ROOT, d), join(root, d), { recursive: true });
  mkdirSync(join(root, 'data'), { recursive: true });
  for (const f of ['data/banlist.json', 'data/cards.json']) cpSync(join(ROOT, f), join(root, f));
  writeFileSync(join(root, 'package.json'), '{ "type": "module" }\n');
  appendFileSync(join(root, 'src/engine/index.ts'), '\nexport const __ENGINE_MARK = \'the copy\';\n');
  return root;
}

/** A run directory with self-play telemetry: azir wins 30% of 600 games against vex. */
function runDir(dir: string): string {
  const run = join(dir, 'runs', 'test-run');
  mkdirSync(join(run, 'workers'), { recursive: true });
  const t = Math.floor(Date.now() / 1000) - 3600;
  const lines = Array.from({ length: 600 }, (_, k) => JSON.stringify({ t: t + k, opp: 'self', netSeat: null, status: 'ok', winner: k % 10 < 3 ? 0 : 1, turns: 15,
    seats: [{ deck: 'home-azir', who: 'nn' }, { deck: 'home-vex', who: 'nn' }] }));
  writeFileSync(join(run, 'workers', 'w000-behaviour.jsonl'), lines.join('\n') + '\n');
  return run;
}

const writeCkpt = (dir: string) => { const f = join(dir, 'step_7.pt'); writeFileSync(f, 'not a checkpoint'); return f; };
const run = (args: string[], env: NodeJS.ProcessEnv = ENV) => spawnSync(process.execPath, ['--import', 'tsx', TOOL, ...args], { cwd: ROOT, env, encoding: 'utf8', timeout: 420000 });

test('engine-root: with the variable set, src/engine and src/cards load from the other checkout, once, and the AI layer runs on them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rfengine-'));
  try {
    const copy = engineCopy(dir);
    const probe = (env: NodeJS.ProcessEnv, hook: boolean) => {
      const r = spawnSync(process.execPath, ['--import', 'tsx', ...(hook ? ['--import', join(ROOT, 'tools/engine-root.mjs')] : []), join(ROOT, 'tests/ai/coach/_engine-probe.ts')],
        { cwd: ROOT, env, encoding: 'utf8', timeout: 120000 });
      assert.equal(r.status, 0, r.stderr.slice(-2000));
      return JSON.parse(r.stdout.trim().split('\n').pop()!) as { root: string; mark: string | null; plays: boolean; observes: boolean };
    };
    assert.deepEqual(probe({ ...ENV, RIFTFORGE_ENGINE_ROOT: copy }, true), { root: copy, mark: 'the copy', plays: true, observes: true });
    // no variable, or the variable naming this checkout: nothing changes
    assert.deepEqual(probe(ENV, true), { root: ROOT, mark: null, plays: true, observes: true });
    assert.deepEqual(probe({ ...ENV, RIFTFORGE_ENGINE_ROOT: ROOT }, true), { root: ROOT, mark: null, plays: true, observes: true });
    // the variable without the hook does nothing by itself
    assert.equal(probe({ ...ENV, RIFTFORGE_ENGINE_ROOT: copy }, false).mark, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('engine-root: an engine from before objectIds / objectList existed still carries this checkout\'s AI layer (the hook\'s stand-ins)', () => {
  // main's engine exports the two helpers since 2026-12-23 and the AI layer imports them; the website's engine does not
  // have them. Such an engine is made here from the copy: the helpers get other names everywhere inside it, so it works
  // as before and exports neither name.
  const dir = mkdtempSync(join(tmpdir(), 'rfengine-'));
  try {
    const copy = engineCopy(dir);
    const rename = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const f = join(d, e.name);
        if (e.isDirectory()) rename(f);
        else if (f.endsWith('.ts')) writeFileSync(f, readFileSync(f, 'utf8').replace(/\bobjectIds\b/g, 'idsOfObjects').replace(/\bobjectList\b/g, 'listOfObjects'));
      }
    };
    rename(join(copy, 'src'));
    assert.doesNotMatch(readFileSync(join(copy, 'src/engine/state.ts'), 'utf8'), /\bobjectIds\b|\bobjectList\b/);
    const r = spawnSync(process.execPath, ['--import', 'tsx', '--import', join(ROOT, 'tools/engine-root.mjs'), join(ROOT, 'tests/ai/coach/_engine-probe.ts')],
      { cwd: ROOT, env: { ...ENV, RIFTFORGE_ENGINE_ROOT: copy }, encoding: 'utf8', timeout: 120000 });
    assert.equal(r.status, 0, r.stderr.slice(-2000));
    assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').pop()!), { root: copy, mark: 'the copy', plays: true, observes: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('engine-root: an engine from before src/engine/facts.ts existed still carries this checkout\'s AI layer (the encoder keeps its own, empty, registry)', () => {
  // the encoder imports src/engine/facts.ts (schema v3's declared card facts) under every schema; the website's engine
  // (site-next-1217) has no such file and no card that declares a fact. Such an engine is made here from the copy.
  const dir = mkdtempSync(join(tmpdir(), 'rfengine-'));
  try {
    const copy = engineCopy(dir);
    rmSync(join(copy, 'src/engine/facts.ts'));
    const strip = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const f = join(d, e.name);
        if (e.isDirectory()) strip(f);
        else if (f.endsWith('.ts')) { const t = readFileSync(f, 'utf8'); if (/declareFact/.test(t)) writeFileSync(f, t.split('\n').filter(l => !/declareFact/.test(l)).join('\n')); }
      }
    };
    strip(join(copy, 'src'));
    const r = spawnSync(process.execPath, ['--import', 'tsx', '--import', join(ROOT, 'tools/engine-root.mjs'), join(ROOT, 'tests/ai/coach/_engine-probe.ts')],
      { cwd: ROOT, env: { ...ENV, RIFTFORGE_ENGINE_ROOT: copy }, encoding: 'utf8', timeout: 120000 });
    assert.equal(r.status, 0, r.stderr.slice(-2000));
    assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').pop()!), { root: copy, mark: 'the copy', plays: true, observes: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('review-last: one command replays on the other checkout\'s engine, reviews, plays the deal out, and stops its server',
  { skip: !hasPy && 'python3 with numpy+pyyaml not available' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'rflast-'));
  try {
    const copy = engineCopy(dir), runs = runDir(dir);
    const recFile = join(dir, 'game.json'), ckpt = join(dir, 'step_7.pt'), out = join(dir, 'out', 'review');
    writeFileSync(recFile, JSON.stringify(record()));
    writeFileSync(ckpt, 'not a checkpoint');   // the mock backend never loads it
    const r = run([recFile, '--net', ckpt, '--backend', 'mock', '--python', PY, '--device', 'cpu', '--schema', String(SCHEMA_VERSION), '--engine', copy, '--run', runs,
      '--sims', '8', '--procs', '2', '--concurrent', '2', '--playouts', '2', '--playout-sims', '4', '--top', '2', '--out', out]);
    assert.equal(r.status, 0, r.stderr.slice(-3000));
    assert.match(r.stderr, new RegExp(`\\[review-last\\] engine: ${copy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(r.stderr, /\[review-last\] replayed 56 actions: .* as recorded/);
    // the server it started is gone, and so are its directory and the workers' part files
    const pid = Number(/\[coach-server\] starting pid (\d+)/.exec(r.stderr)?.[1]);
    const serveDir = /log (\S+)[/\\]server\.log\)/.exec(r.stderr)?.[1];
    assert.ok(pid > 0 && serveDir, r.stderr.slice(0, 600));
    assert.match(r.stderr, new RegExp(`\\[coach-server\\] stopped pid ${pid}`));
    assert.throws(() => process.kill(pid, 0), 'the server process is still there');
    assert.ok(!existsSync(serveDir), 'the serve directory was left behind');
    assert.deepEqual(readdirSync(join(dir, 'out')).sort(), ['review.json', 'review.md']);
    assert.match(r.stdout, /wrote .*review\.md and .*review\.json: \d+ decisions, \d+ differences above noise, 2 play-outs/);

    const doc = JSON.parse(readFileSync(`${out}.json`, 'utf8')) as ReviewLastDoc;
    assert.equal(doc.format, 'riftforge-review-last');
    assert.deepEqual([doc.engine.root, doc.engine.own, doc.engine.cardsSame], [copy, false, true]);
    assert.deepEqual([doc.record.you, doc.record.actions, doc.replay.resultChecked], [0, 56, true]);
    assert.deepEqual([doc.judge.sims, doc.judge.schema, doc.judge.run, doc.judge.device], [8, SCHEMA_VERSION, 'test-run', 'mock']);
    assert.ok(doc.review.stats.analysed >= 8, `${doc.review.stats.analysed} decisions`);
    assert.ok(doc.review.decisions.every(d => d.index >= 0 && d.index < 56));
    // the judge's own record, from the run directory given: 30% of 600, and so win percentages are shown
    assert.deepEqual([doc.trust.run, doc.trust.deck.name, doc.trust.deck.games, doc.trust.deck.wins, doc.trust.matchup?.opponent], ['test-run', 'Azir', 600, 180, 'Vex']);
    assert.equal(doc.trust.mode, 'ranks');   // 30% of 600: the interval's upper end is below 35%
    assert.equal(doc.mode, 'ranks');
    // the play-outs start after the recorded battlefield picks and first-player choice
    assert.equal(doc.winnable!.games.length, 2);
    assert.equal(doc.winnable!.fromAction, 3);
    assert.deepEqual(doc.winnable!.taken, ['the battlefields', 'who goes first']);
    assert.ok(doc.winnable!.games.every(g => g.status !== 'error'), JSON.stringify(doc.winnable!.games.map(g => g.error)));
    assert.ok(doc.winnable!.yours.mulligan);

    const md = readFileSync(`${out}.md`, 'utf8');
    const blocks = md.split('\n\n');
    assert.match(blocks[0], /^# Your game: Azir against Vex/);
    assert.match(blocks[1], /^\*\*How far to trust the judge\.\*\*.*test-run step \d+, 8 simulations a decision.*won 30% of its 600 games with Azir/);
    assert.match(blocks[2], /^The record was replayed on the engine it was played on \(.*\): all 56 moves were accepted and the game ends as the record says\./);
    assert.match(md, /## Was it winnable\? The net plays your seat from the same deal/);
    assert.match(md, /the battlefields and who goes first are taken from your game/);

    // --render: the same review written again with win percentages, nothing searched
    const again = run(['--render', `${out}.json`, '--numbers', 'percent', '--out', join(dir, 'out', 'percent')]);
    assert.equal(again.status, 0, again.stderr.slice(-2000));
    assert.match(readFileSync(join(dir, 'out', 'percent.md'), 'utf8'), /win percentages|win chance/);
    assert.ok(!/coach-server/.test(again.stderr));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('review-last --server: servers that are already running are used and left running',
  { skip: !hasPy && 'python3 with numpy+pyyaml not available' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rflast-'));
  // two servers of our own, as a caller would have them (the mock backend; stopped below by PID)
  const servers = [await startServer({ net: writeCkpt(dir), backend: 'mock', device: 'cpu', python: PY }), await startServer({ net: writeCkpt(dir), backend: 'mock', device: 'cpu', python: PY })];
  try {
    const recFile = join(dir, 'game.json'), out = join(dir, 'review');
    writeFileSync(recFile, JSON.stringify(record()));
    const r = run([recFile, '--server', servers.map(s => `127.0.0.1:${s.port}`).join(','), '--slot', 'latest', '--step', '7', '--run-name', 'some-run', '--schema', String(SCHEMA_VERSION),
      '--engine', 'here', '--run', join(dir, 'no-such-run'), '--sims', '6', '--procs', '3', '--playouts', '1', '--playout-sims', '4', '--out', out]);
    assert.equal(r.status, 0, r.stderr.slice(-3000));
    assert.ok(!/coach-server\] (starting|stopped)/.test(r.stderr), 'the tool started or stopped a server it was only given');
    for (const s of servers) assert.doesNotThrow(() => process.kill(s.pid, 0), 'a server that was only lent is gone');
    assert.match(r.stderr, /3 processes x 4 decisions, 2 servers/);
    const doc = JSON.parse(readFileSync(`${out}.json`, 'utf8')) as ReviewLastDoc;
    assert.deepEqual([doc.judge.run, doc.judge.step, doc.engine.own, doc.timing.servers, doc.winnable!.games.length], ['some-run', 7, true, 2, 1]);
    // no telemetry at that run directory: the judge's record is not known, and no win percentage is shown
    assert.equal(doc.trust.window, null);
    assert.equal(doc.mode, 'ranks');
    assert.match(r.stderr, /no self-play telemetry under .*no-such-run/);
    const md = readFileSync(`${out}.md`, 'utf8');
    assert.match(md.split('\n\n')[1], /^\*\*How far to trust the judge\.\*\* .*Its own record with Azir is not known/);
    assert.match(md, /The record was replayed on this checkout's engine/);
  } finally {
    for (const s of servers) await s.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('review-last: a record that does not replay is refused before anything is started; a path inside the repository is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rflast-'));
  try {
    const rec = record();
    const bad = join(dir, 'bad.json'), good = join(dir, 'good.json'), ckpt = join(dir, 'step_7.pt');
    writeFileSync(ckpt, 'not a checkpoint');
    writeFileSync(good, JSON.stringify(rec));
    // the same moves on another deal: not the game that was played
    writeFileSync(bad, JSON.stringify({ ...rec, setup: { ...rec.setup, seed: 10 } }));
    const common = ['--net', ckpt, '--backend', 'mock', '--python', PY, '--device', 'cpu', '--schema', String(SCHEMA_VERSION), '--engine', 'here', '--sims', '4', '--procs', '1', '--playouts', '0'];
    const r = run([bad, ...common, '--out', join(dir, 'review')]);
    assert.equal(r.status, 3, r.stderr.slice(-2000));
    assert.match(r.stderr, /The record does not replay on this engine: /);
    assert.match(r.stderr, /Nothing was reviewed/);
    assert.match(r.stderr, /The engine used was .* \(this checkout\)\. --engine <checkout> names the one the game was played on/);
    assert.ok(!/coach-server/.test(r.stderr), 'a server was started for a record that does not replay');
    assert.deepEqual(readdirSync(dir).sort(), ['bad.json', 'good.json', 'step_7.pt']);
    // a record this checkout's own tools made ("sim") is replayed on this checkout's engine without being told
    // (a website record goes to ~/riftforge-site when that exists)
    writeFileSync(bad, JSON.stringify({ ...rec, source: 'sim', setup: { ...rec.setup, seed: 10 } }));
    const sim = run([bad, ...common.filter((x, i) => x !== '--engine' && common[i - 1] !== '--engine'), '--out', join(dir, 'review')]);
    assert.equal(sim.status, 3, sim.stderr.slice(-2000));
    assert.match(sim.stderr, /The engine used was .* \(this checkout\)/);
    // a result that is not the replay's
    writeFileSync(bad, JSON.stringify({ ...rec, result: { ...rec.result!, points: [9, 9] } }));
    const r2 = run([bad, ...common, '--out', join(dir, 'review')]);
    assert.equal(r2.status, 3);
    assert.match(r2.stderr, /every move was accepted, but the game ends differently/);
    // reviews are never written into the repository
    const r3 = run([good, ...common, '--out', join(ROOT, 'docs', 'my-review')]);
    assert.equal(r3.status, 1);
    assert.match(r3.stderr, /is inside this repository\. Game records and reviews are never kept in the repo/);
    assert.ok(!existsSync(join(ROOT, 'docs', 'my-review.md')) && !existsSync(join(ROOT, 'docs', 'my-review.json')));
    // nothing to review with
    const r4 = run([good, '--engine', 'here']);
    assert.equal(r4.status, 2);
    assert.match(r4.stderr, /usage: /);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
