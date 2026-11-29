// The website ships the model as base64 text in two parts (tools/bundle.ts: the artifact host doesn't serve .onnx and
// caps files at 20 MiB); src/ai/neural/web-loader.ts joins and decodes them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { base64ToBytes } from '../../../src/ai/neural/web-loader.ts';

test('base64ToBytes round-trips every length mod 3, across chunk boundaries', () => {
  for (const n of [0, 1, 2, 3, 4, 5, 786431, 786432, 786433, 3 * (1 << 20) + 2]) {
    const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 2654435761) >>> 24;
    const back = base64ToBytes(Buffer.from(b).toString('base64'));
    assert.equal(back.length, n); assert.ok(Buffer.from(back).equals(Buffer.from(b)), `n=${n}`);
  }
});

test('the built parts are each under 20 MiB, split on a 4-character boundary, and decode to assets/ai/riftnet.onnx', { skip: !existsSync('dist/ai/riftnet.0.b64.txt') && 'no build' }, () => {
  const parts = [0, 1].map(i => readFileSync(`dist/ai/riftnet.${i}.b64.txt`, 'utf8'));
  for (const [i] of parts.entries()) assert.ok(statSync(`dist/ai/riftnet.${i}.b64.txt`).size < 20 * 1048576);
  assert.equal(parts[0].length % 4, 0);
  assert.ok(!existsSync('dist/ai/riftnet.onnx'));
  assert.ok(Buffer.from(base64ToBytes(parts.join(''))).equals(readFileSync('assets/ai/riftnet.onnx')));
});
