// Loader for the net's win% calibration (src/ai/coach/nn-calibration.ts; the file is written by tools/calibrate-nn.py).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schemaHash } from '../../../src/ai/encode/index.ts';
import {
  calibrate, calibratedWinProb, checkpointNote, loadNNCalibration, matchupPrior, matchupShare, parseNNCalibration, stageFor,
  NNCalibrationError, NN_CALIBRATION_PATH, type NNCalibration,
} from '../../../src/ai/coach/nn-calibration.ts';

function doc(over: Record<string, unknown> = {}): Record<string, unknown> {
  const stages = (bs: number[]) => bs.map((b, i) => ({ lo: 4 * i, hi: i === bs.length - 1 ? null : 4 * i + 4, a: 0, b, bCi: [b - 0.05, b + 0.05] }));
  return {
    format: 'riftforge-nn-calibration', version: 1, schemaHash: schemaHash(), date: '2026-11-30', eps: 0.001, model: 'm',
    checkpoint: { run: 'epyc-2', step: 19250, file: 'step_19250.pt', sha256: 'x', modelSize: 'medium' },
    sources: {
      value: { sims: 0, description: 'raw', symmetric: true, stages: stages([0.5, 0.7, 0.8, 0.9]) },
      search: { sims: 96, description: 'q', symmetric: true, stages: stages([0.6, 0.75, 0.85, 1.0]) },
    },
    matchup: {
      legends: { 'leg-a': { name: 'A', deck: 'a' }, 'leg-b': { name: 'B', deck: 'b' } },
      pairs: { 'leg-a|leg-b': { winRate: 0.7, games: 120 }, 'leg-b|leg-a': { winRate: 0.3, games: 120 } },
      byStage: [
        { lo: 0, hi: 4, tag: 't0_4', positions: 10, brierBase: 0.25, brierMatchup: 0.23, brierMatchupFirst: 0.23, brierNet: 0.22, skillShare: 0.67, skillShareWithFirst: 0.7, valueVarianceShare: 0.6, corrValueMatchup: 0.8 },
        { lo: 12, hi: null, tag: 't12p', positions: 10, brierBase: 0.25, brierMatchup: 0.23, brierMatchupFirst: 0.23, brierNet: 0.1, skillShare: 0.13, skillShareWithFirst: 0.13, valueVarianceShare: 0.1, corrValueMatchup: 0.3 },
        { lo: 0, hi: null, tag: 'all', positions: 20, brierBase: 0.25, brierMatchup: 0.23, brierMatchupFirst: 0.23, brierNet: 0.15, skillShare: 0.2, skillShareWithFirst: 0.2, valueVarianceShare: 0.2, corrValueMatchup: 0.4 },
      ],
    },
    ...over,
  };
}

test('the loader refuses a calibration fitted for another schema hash', () => {
  const other = (schemaHash() ^ 0x5a5a5a5a) >>> 0;
  assert.throws(() => parseNNCalibration(doc({ schemaHash: other })), (e: Error) => e instanceof NNCalibrationError && /encoder schema/.test(e.message) && e.message.includes(String(other)));
  assert.throws(() => parseNNCalibration(doc(), { schemaHash: other }), NNCalibrationError);
  assert.throws(() => parseNNCalibration(doc({ schemaHash: undefined })), NNCalibrationError);
  assert.equal(parseNNCalibration(doc()).checkpoint.step, 19250);
  assert.equal(parseNNCalibration(doc({ schemaHash: other }), { schemaHash: other }).schemaHash, other);
  // from disk, the same refusal
  const dir = mkdtempSync(join(tmpdir(), 'nncal-'));
  writeFileSync(join(dir, 'bad.json'), JSON.stringify(doc({ schemaHash: other })));
  writeFileSync(join(dir, 'ok.json'), JSON.stringify(doc()));
  assert.throws(() => loadNNCalibration(join(dir, 'bad.json')), NNCalibrationError);
  assert.equal(loadNNCalibration(join(dir, 'ok.json')).date, '2026-11-30');
  assert.throws(() => loadNNCalibration(join(dir, 'missing.json')), NNCalibrationError);
});

test('the loader refuses malformed files', () => {
  const bad: [string, Record<string, unknown>][] = [
    ['format', { format: 'something-else' }],
    ['version', { version: 2 }],
    ['no value source', { sources: { search: (doc().sources as any).search } }],
    ['no checkpoint', { checkpoint: {} }],
    ['no date', { date: '' }],
    ['eps', { eps: 0 }],
    ['negative slope', { sources: { value: { sims: 0, description: '', symmetric: true, stages: [{ lo: 0, hi: null, a: 0, b: -1, bCi: null }] } } }],
    ['gap between stages', { sources: { value: { sims: 0, description: '', symmetric: true, stages: [{ lo: 0, hi: 4, a: 0, b: 1, bCi: null }, { lo: 5, hi: null, a: 0, b: 1, bCi: null }] } } }],
    ['last stage not open', { sources: { value: { sims: 0, description: '', symmetric: true, stages: [{ lo: 0, hi: 4, a: 0, b: 1, bCi: null }] } } }],
    ['NaN parameter', { sources: { value: { sims: 0, description: '', symmetric: true, stages: [{ lo: 0, hi: null, a: NaN, b: 1, bCi: null }] } } }],
  ];
  for (const [name, over] of bad) assert.throws(() => parseNNCalibration(doc(over)), NNCalibrationError, name);
  assert.throws(() => parseNNCalibration(null), NNCalibrationError);
});

test('calibrate: an intercept moves the even position (the value head is optimistic for the player to act)', () => {
  const st = [{ lo: 0, hi: 4, a: -0.2, b: 0.6, aCi: [-0.3, -0.1], bCi: [0.5, 0.7] }, { lo: 4, hi: null, a: -0.1, b: 0.9, aCi: null, bCi: null }];
  const cal = parseNNCalibration(doc({ sources: { value: { sims: 0, description: '', symmetric: false, stages: st } } }));
  assert.ok(Math.abs(calibratedWinProb(cal, 0, 1) - 1 / (1 + Math.exp(0.2))) < 1e-12);            // raw 50% → 45.0%
  assert.ok(Math.abs(calibratedWinProb(cal, 0.5, 9) - 1 / (1 + Math.exp(0.1 - 0.9 * Math.log(3)))) < 1e-12);
  assert.ok(calibratedWinProb(cal, 0.4, 1) + calibratedWinProb(cal, -0.4, 1) < 1);
});

test('calibrate: stage by turn, monotone, symmetric, finite at the ends', () => {
  const cal = parseNNCalibration(doc());
  assert.deepEqual([0, 3, 4, 7, 8, 11, 12, 40].map(t => stageFor(cal.sources.value!, t).b), [0.5, 0.5, 0.7, 0.7, 0.8, 0.8, 0.9, 0.9]);
  const r = calibrate(cal, 0.5, 2);
  assert.equal(r.rawWinProb, 0.75);
  assert.ok(Math.abs(r.winProb - 1 / (1 + Math.exp(-0.5 * Math.log(3)))) < 1e-12);      // 75% raw → 63.4% in turns 0-3
  assert.deepEqual(r.stage, { lo: 0, hi: 4 }); assert.equal(r.slope, 0.5); assert.equal(r.source, 'value'); assert.equal(r.fittedAtSims, 0);
  assert.equal(calibrate(cal, 0.5, 2, 'search').fittedAtSims, 96);
  assert.ok(calibratedWinProb(cal, 0.5, 2) < calibratedWinProb(cal, 0.5, 13), 'the early game is pulled towards 50% the most');
  assert.ok(Math.abs(calibratedWinProb(cal, 0.5, 2, 'search') - 1 / (1 + Math.exp(-0.6 * Math.log(3)))) < 1e-12);
  for (const t of [0, 5, 9, 20]) {
    let prev = -1;
    for (let v = -1; v <= 1.0001; v += 0.05) {
      const p = calibratedWinProb(cal, v, t);
      assert.ok(p > prev && p > 0 && p < 1, `monotone and inside (0, 1) at v=${v}`);
      assert.ok(Math.abs(p + calibratedWinProb(cal, -v, t) - 1) < 1e-12, 'the two seats sum to 100%');
      prev = p;
    }
  }
  assert.equal(calibratedWinProb(cal, 0, 6), 0.5);
  assert.equal(calibratedWinProb(cal, 5, 6), calibratedWinProb(cal, 1, 6));     // out-of-range values are clipped
  assert.throws(() => calibrate(cal, NaN, 3), NNCalibrationError);
  const noSearch = parseNNCalibration(doc({ sources: { value: (doc().sources as any).value } }));
  assert.throws(() => calibrate(noSearch, 0.2, 3, 'search'), /no "search" source/);
});

test('matchup prior, matchup share and the checkpoint note', () => {
  const cal = parseNNCalibration(doc());
  assert.deepEqual(matchupPrior(cal, 'leg-a', 'leg-b'), { winRate: 0.7, games: 120 });
  assert.equal(matchupPrior(cal, 'leg-a', 'leg-zzz'), null);                    // a deck outside the training pool
  assert.equal(matchupShare(cal, 2)!.skillShare, 0.67);
  assert.equal(matchupShare(cal, 15)!.tag, 't12p');
  assert.equal(matchupShare(cal, 6), null);                                     // not measured for that stage
  assert.equal(matchupShare(parseNNCalibration(doc({ matchup: null })), 2), null);
  assert.equal(checkpointNote(cal, 19250), null);
  assert.equal(checkpointNote(cal, 19250, 'epyc-2'), null);
  assert.match(checkpointNote(cal, 21000)!, /step 19250.*step 21000/);
  assert.match(checkpointNote(cal, 19250, 'epyc-3')!, /epyc-3/);
});

test('data/nn-calibration.json loads for the current schema (or is refused as stale), and reads the same as in Python', () => {
  assert.ok(existsSync(NN_CALIBRATION_PATH), 'data/nn-calibration.json is missing: run tools/calibrate-nn.py');
  const raw = JSON.parse(readFileSync(NN_CALIBRATION_PATH, 'utf8'));
  let cal: NNCalibration;
  try { cal = loadNNCalibration(); } catch (e) {
    // after an encoder change the file is stale until someone refits it: the loader must say so, not load it
    assert.ok(e instanceof NNCalibrationError && raw.schemaHash !== schemaHash(), `unexpected failure: ${(e as Error).message}`);
    console.log(`# data/nn-calibration.json is for schema ${raw.schemaHash}; this build is ${schemaHash()} (refit needed)`);
    return;
  }
  assert.ok(cal.checkpoint.step > 0 && /^\d{4}-\d{2}-\d{2}$/.test(cal.date) && cal.checkpoint.run.length > 0);
  for (const [name, s] of Object.entries(cal.sources)) {
    for (const st of s!.stages) assert.ok(st.b > 0.2 && st.b < 1.5 && Math.abs(st.a) < 1, `${name} ${st.lo}: a=${st.a} b=${st.b}`);
  }
  // tools/calibrate-nn.py stores a few (value, turn) → winProb rows computed in Python from the same file
  const checks = raw.selfCheck as { source: 'value' | 'search'; turn: number; value: number; winProb: number }[];
  assert.ok(checks.length >= 64);
  for (const c of checks) assert.ok(Math.abs(calibratedWinProb(cal, c.value, c.turn, c.source) - c.winProb) < 1e-8, `${c.source} v=${c.value} turn=${c.turn}`);
});
