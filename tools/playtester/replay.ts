// PLAYTESTER replay: re-runs a saved game (out/<finding>/replay.json: setup spec + the actions the client sent) on the
// engine in node and prints where it ends — the starting point for turning a finding into a test.
//   node --import tsx tools/playtester/replay.ts tools/playtester/out/<dir>/replay.json [--upto N] [--view 0|1]
import { readFileSync } from 'node:fs';
import type { Action } from '../../src/engine/types.ts';
import { Shadow, type GameSpec } from './shadow.ts';

const file = process.argv[2];
if (!file) { console.error('usage: replay.ts <replay.json> [--upto N] [--view P]'); process.exit(2); }
const { spec, actions } = JSON.parse(readFileSync(file, 'utf8')) as { spec: GameSpec; actions: Action[] };
const ai = process.argv.indexOf('--upto'); const upto = ai > 0 ? Number(process.argv[ai + 1]) : actions.length;
const vi = process.argv.indexOf('--view');
// online games ran with the host's secret view key: the replay uses the seed-derived key (same game, other hidden aliases)
const sh = new Shadow(spec);
let n = 0;
for (const a of actions.slice(0, upto)) { const e = sh.apply(a); if (e) { console.log(`action ${n} refused: ${e}\n${JSON.stringify(a)}`); break; } n++; }
const g = sh.state;
console.log(`${spec.mode} seed ${spec.seed}: ${spec.deckNames.join(' vs ')}; replayed ${n}/${actions.length} actions → turn ${g.turn}, points ${g.players.map(p => p.points).join('-')}, winner ${g.winner}`);
console.log(`pending: ${g.pending ? `p${g.pending.player} ${g.pending.kind} "${g.pending.prompt}"` : 'none'}`);
console.log('last log:', g.log.slice(-6).map(l => l.text).join(' | '));
if (vi > 0) console.log(JSON.stringify(sh.view(Number(process.argv[vi + 1]) as 0 | 1), null, 1));
