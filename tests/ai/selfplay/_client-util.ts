// Helpers for the inference-client tests (client-golden.test.ts, length-route.test.ts).
import net from 'node:net';
import { encodeActions, encodeObservation, schemaHash } from '../../../src/ai/encode/index.ts';
import { getLegalActions } from '../../../src/engine/index.ts';
import { samplePositions } from './_util.ts';

/** A server that acknowledges the handshake and records every byte it is sent, per connection. */
export async function recordingServer(): Promise<{ port: number; conns: Buffer[][]; close: () => Promise<void> }> {
  const conns: Buffer[][] = [];
  const srv = net.createServer(sock => {
    const mine: Buffer[] = []; conns.push(mine);
    let acked = false;
    sock.on('data', (d: Buffer) => {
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
