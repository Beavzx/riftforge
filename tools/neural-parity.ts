// NEURAL-BOT: evaluator parity — the page's OnnxEvaluator (src/ai/neural, tensor building of feeds.ts) against PyTorch
// on the same positions (python/riftzero/onnx_parity.py). Positions are RFO1 frames, so both sides read the same bytes.
//
//   node --import tsx tools/neural-parity.ts gen  --out frames.bin [--n 200] [--seed 1]
//        positions from rules-bot games on the training pool decks (decks/home-*.json), encoded by this repo's
//        encoder with the self-play factored env (root and deeper sub-choices); length-prefixed RFO1 frames
//   node --import tsx tools/neural-parity.ts onnx --model assets/ai/riftnet.onnx --frames frames.bin --out onnx.bin
//        OnnxEvaluator (onnxruntime-node, 1 thread) on every frame; length-prefixed RFR1 results
// Then: python -m riftzero.onnx_parity compare --run <run> --which step_N --frames frames.bin --results onnx.bin
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createGame, applyAction } from '../src/engine/index.ts';
import { chooseAction } from '../src/engine/bot.ts';
import type { CardDef, CardId, PlayerId } from '../src/engine/types.ts';
import { encodeObservation, packObs, packResult, unpackObs, withLength, type EncodedActions, type Observation } from '../src/ai/encode/index.ts';
import { FactoredEnv, type FState } from '../src/ai/selfplay/factored-env.ts';
import { TRAINING_FILTERS } from '../src/ai/selfplay/nn-evaluator.ts';
import { loadDeckFile } from '../src/ai/selfplay/decks.ts';
import { makeRng } from '../src/engine/rng.ts';
import { isAction } from '../src/ai/env/factored.ts';
import { OnnxEvaluator, type OrtLike } from '../src/ai/neural/onnx-evaluator.ts';

const ROOT = join(import.meta.dirname, '..');
const arg = (n: string, d?: string) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : process.argv[i + 1]; };
const cmd = process.argv[2];

function frames(buf: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = []; const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let k = 0; k + 4 <= buf.byteLength;) { const n = dv.getUint32(k, true); out.push(buf.slice(k + 4, k + 4 + n)); k += 4 + n; }
  return out;
}

export function poolDecks() {
  const dir = join(ROOT, 'decks');
  return readdirSync(dir).filter(f => /^home-.*\.json$/.test(f)).sort().map(f => loadDeckFile(join(dir, f)));
}

if (cmd === 'gen') {
  const n = +(arg('n', '200')!), seed = +(arg('seed', '1')!);
  const db = JSON.parse(readFileSync(join(ROOT, 'data/cards.json'), 'utf8')) as Record<CardId, CardDef>;
  const decks = poolDecks();
  const env = new FactoredEnv({}, TRAINING_FILTERS);
  const r = makeRng(seed);
  const out: Uint8Array[] = [];
  for (let game = 0; out.length < n && game < 200; game++) {
    const a = decks[Math.floor(r() * decks.length)], b = decks[Math.floor(r() * decks.length)];
    let g = createGame({ seed: seed * 1000 + game, cardDb: db, battlefieldSelection: 'random', players: [{ name: 'A', deck: a.deck }, { name: 'B', deck: b.deck }] });
    for (let i = 0; i < 1500 && g.pending && g.winner === null && out.length < n; i++) {
      const p = g.pending.player as PlayerId;
      // sample ~1 in 4 decisions; walk its sub-choices along random options, dumping each with >= 2 options
      if (r() < 0.25) {
        let s: FState = env.root(g);
        for (let k = 0; k < 8 && out.length < n; k++) {
          const ch = env.choices(s, p);
          if (!ch.n) break;
          if (ch.n >= 2) { const obs = encodeObservation(s.g, p); out.push(withLength(packObs(obs, ch.encode(obs), out.length))); }
          const oi = ch.map[Math.floor(r() * ch.n)];
          const nx = ch.node.pick(oi);
          if (isAction(nx)) break;
          s = { g: s.g, node: nx, path: [...s.path, ch.node.choice.options[oi].id] };
        }
      }
      g = applyAction(g, chooseAction(g, p)!).state;
    }
  }
  const total = out.reduce((s, f) => s + f.byteLength, 0), buf = new Uint8Array(total);
  let k = 0; for (const f of out) { buf.set(f, k); k += f.byteLength; }
  writeFileSync(arg('out')!, buf);
  console.log(`gen: ${out.length} positions -> ${arg('out')}`);
} else if (cmd === 'onnx') {
  const ort = (await import('onnxruntime-node')) as unknown as OrtLike;
  const model = arg('model', join(ROOT, 'assets/ai/riftnet.onnx'))!;
  const meta = JSON.parse(readFileSync(model.replace(/\.onnx$/, '.json'), 'utf8'));
  const ev = await OnnxEvaluator.create(ort, model, meta, { executionProviders: ['cpu'], intraOpNumThreads: 1, interOpNumThreads: 1 });
  const out: Uint8Array[] = [];
  const fs = frames(new Uint8Array(readFileSync(arg('frames')!)));
  for (const f of fs) {
    const u = unpackObs(f);
    const obs = { version: 0, player: u.player as PlayerId, global: u.global, nEntities: u.nE, entities: u.entities, cardIdx: u.cardIdx } as unknown as Observation;
    const acts: EncodedActions = { n: u.nA, feats: u.actions, ptrIdx: u.ptrIdx, ptrRole: u.ptrRole, ptrVal: u.ptrVal };
    const res = await ev.evaluate({ obs, acts });
    out.push(withLength(packResult(u.tag, res.value, res.logits)));
  }
  const total = out.reduce((s, f) => s + f.byteLength, 0), buf = new Uint8Array(total);
  let k = 0; for (const f of out) { buf.set(f, k); k += f.byteLength; }
  writeFileSync(arg('out')!, buf);
  console.log(`onnx: ${fs.length} positions, ${(ev.runMs / fs.length).toFixed(1)} ms/forward -> ${arg('out')}`);
} else {
  console.error('usage: tools/neural-parity.ts gen|onnx ...'); process.exit(2);
}
