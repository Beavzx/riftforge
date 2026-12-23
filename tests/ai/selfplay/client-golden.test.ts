// Golden record for the inference routing option of job N5 (docs/ai/inference-throughput-2026-12.md), written on main
// (93b44c8) BEFORE the option existed: with the option off, a worker's client opens one connection and writes the same
// bytes for the same requests.
//   RECORD_CLIENT_GOLDEN=1 npx tsx --test tests/ai/selfplay/client-golden.test.ts    (only ever done on main)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { InferenceClient } from '../../../src/ai/selfplay/client.ts';
import { encodeActions, encodeObservation, schemaHash } from '../../../src/ai/encode/index.ts';
import { getLegalActions } from '../../../src/engine/index.ts';
import { samplePositions } from './_util.ts';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'client-golden.json');

/** A server that acknowledges the handshake and records every byte it is sent, per connection. */
export async function recordingServer(): Promise<{ port: number; conns: Buffer[][]; close: () => Promise<void> }> {
  const conns: Buffer[][] = [];
  const srv = net.createServer(sock => {
    const mine: Buffer[] = []; conns.push(mine);
    let acked = false;
    sock.on('data', d => {
      mine.push(d);
      if (!acked) {
        acked = true;
        const ack = Buffer.alloc(20); ack.writeUInt32LE(16, 0); ack.writeUInt32LE(0x31414652, 4); ack.writeUInt32LE(0, 8); ack.writeUInt32LE(schemaHash(), 12); ack.writeUInt32LE(3, 16);
        sock.write(ack);
      }
    });
    sock.on('error', () => { /* the client hangs up */ });
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  return { port: (srv.address() as net.AddressInfo).port, conns, close: () => new Promise(r => srv.close(() => r())) };
}

export function goldenRequests() {
  return samplePositions(17, 24, 5).map(g => { const p = g.pending!.player; const obs = encodeObservation(g, p); return { obs, acts: encodeActions(g, p, getLegalActions(g, p), obs) }; });
}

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
