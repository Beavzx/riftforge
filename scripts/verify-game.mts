// Checks a copied Hard-game document before it is committed: valid JSON, the fields the index needs, and the record
// replays in the engine (every action legal) to the same turn and points as the document says.
// Usage: node --import tsx scripts/verify-game.mts <game.json> <riftforge source checkout (site-port)>
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [file, root] = process.argv.slice(2);
if (!file || !root) { console.error('usage: verify-game.mts <game.json> <riftforge checkout>'); process.exit(2); }
const doc = JSON.parse(readFileSync(file, 'utf8'));
const fail = (m: string) => { console.log(`FAIL ${file}: ${m}`); process.exit(1); };
for (const k of ['id', 'status', 'result', 'turns', 'record']) if (doc[k] === undefined) fail(`missing ${k}`);
const rec = doc.record;
if (rec.format !== 'riftforge-game/1' || !Array.isArray(rec.actions)) fail('record is not a riftforge-game/1 record');
if (typeof doc.actions === 'number' && doc.actions !== rec.actions.length) fail(`record has ${rec.actions.length} actions, the document says ${doc.actions}`);
const eng = await import(pathToFileURL(join(root, 'src/engine/index.ts')).href);
const { cardDb } = await import(pathToFileURL(join(root, 'tools/sim-lib.ts')).href);
let g = eng.createGame({ ...rec.setup, cardDb: cardDb() });
rec.actions.forEach((a: unknown, i: number) => {
  const err = eng.validateAction(g, a);
  if (err) fail(`action ${i} is not legal: ${err}`);
  let r; try { r = eng.applyAction(g, a); } catch (e) { fail(`action ${i} threw: ${(e as Error).message}`); }
  if (r.events?.[0]?.type === 'rollback') fail(`action ${i} rolled back`);
  g = r.state;
});
if (g.turn !== doc.turns) fail(`replay ends on turn ${g.turn}, the document says ${doc.turns}`);
if (JSON.stringify(g.players.map((p: { points: number }) => p.points)) !== JSON.stringify(doc.points)) fail('points differ');
console.log(`OK ${file}: ${rec.actions.length} actions, turn ${g.turn}, ${doc.result}`);
