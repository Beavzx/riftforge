// Golden record for the inference routing option of job N5 (docs/ai/inference-throughput-2026-12.md), written on main
// (93b44c8) BEFORE the option existed: with the option off, a worker's client opens one connection and writes the same
// bytes for the same requests.
//   RECORD_CLIENT_GOLDEN=1 npx tsx --test tests/ai/selfplay/client-golden.test.ts    (only ever done on main)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { InferenceClient } from '../../../src/ai/selfplay/client.ts';
import { goldenRequests, recordingServer } from './_client-util.ts';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'client-golden.json');

test('with routing off the client writes the bytes main wrote', async () => {
  const srv = await recordingServer();
  const c = await InferenceClient.connect({ port: srv.port, clientId: 7, retries: 2 });
  const reqs = goldenRequests();
  let bytes = 16 + 4;
  for (let i = 0; i < reqs.length; i++) {
    c.evaluate(reqs[i], i % 3, i % 8 === 5 ? { hid: true } : undefined).catch(() => { /* never answered */ });
    bytes += 4 + 4 * (11 + reqs[i].obs.global.length + reqs[i].obs.entities.length + reqs[i].obs.nEntities + reqs[i].acts.feats.length + 3 * reqs[i].acts.ptrIdx.length);
  }
  const got = () => srv.conns.reduce((n, c) => n + c.reduce((m, b) => m + b.length, 0), 0);
  for (let i = 0; i < 200 && got() < bytes; i++) await new Promise(r => setTimeout(r, 10));
  await c.close(); await srv.close();
  const now = { connections: srv.conns.length, bytes: got(), lengths: reqs.map(r => r.obs.nEntities),
    sha: createHash('sha256').update(Buffer.concat(srv.conns[0])).digest('hex') };
  if (process.env.RECORD_CLIENT_GOLDEN) writeFileSync(FIXTURE, JSON.stringify(now, null, 1) + '\n');
  assert.deepEqual(now, JSON.parse(readFileSync(FIXTURE, 'utf8')));
  assert.equal(now.bytes, bytes);
});
