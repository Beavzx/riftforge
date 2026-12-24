// COACH: review-last. One command that reviews a finished game with the trained net.
//
//   node --import tsx tools/review-last.ts <game.json> --net <checkpoint.pt | run dir> [--run <run dir>] [options]
//   node --import tsx tools/review-last.ts <game.json> --server [host:]port[,port...] --step N [--run-name epyc-3] [options]
//
// <game.json> is a game record as the website exports it (src/net/record.ts, "riftforge-game/1"). The tool
//  1. replays it on the engine it was played on and stops, saying so, if the replay diverges;
//  2. searches every decision of the human's seat (the record's `you`) with the net, 800 simulations each, in
//     several processes;
//  3. lets the net play that seat from the same deal a few times ("was it winnable");
//  4. reads how the net itself does with the deck from the run's self-play telemetry (the trust line);
//  5. writes <out>.md (for the player) and <out>.json (everything).
//
// This file is only the launcher. Three things have to be fixed before any engine or encoder module is loaded, so
// it decides them and starts the real tool (tools/coach-review-last.ts) as a child process:
//  - the ENGINE: a record replays exactly only on the engine build it was played on. Website games are played on
//    the website's engine, the worktree ~/riftforge-site (branch site-next-1217), which is not main's. The child is
//    started with tools/engine-root.mjs, which loads src/engine and src/cards from that checkout.
//    --engine <dir> names another checkout, --engine here this one. Default: $RIFTFORGE_ENGINE_ROOT; else this
//    checkout for a record made by this checkout's own tools (source "sim": tools/net-game.ts, tools/review.ts --sim);
//    else ~/riftforge-site when it exists, else this checkout.
//  - the encoder SCHEMA (read once at load, src/ai/encode/version.ts): --schema 1|2, else $RIFTFORGE_SCHEMA, else 2
//    (epyc-3). A server holding a net of another schema refuses the connection, and the error says so.
//  - the PRIORITY: everything runs at nice 19 (a training run usually shares the box); --no-nice turns that off.
//
// Options of the real tool: tools/coach-review-last.ts (or --help).
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, setPriority } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..'));
const args = process.argv.slice(2);
const arg = (k: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };

function engineRoot(): string {
  const given = arg('engine') ?? process.env.RIFTFORGE_ENGINE_ROOT;
  if (given === 'here') return ROOT;
  if (given) {
    const p = resolve(given);
    if (!existsSync(join(p, 'src/engine/index.ts'))) { console.error(`--engine ${given}: no src/engine/index.ts there (it must be a Riftforge checkout)`); process.exit(2); }
    return realpathSync(p);
  }
  // a game this checkout's own tools played and recorded was played on this checkout's engine
  const file = args.find((a, i) => !a.startsWith('--') && !(args[i - 1]?.startsWith('--') && !['--no-nice', '--refresh-noise'].includes(args[i - 1])));
  try { if (file && (JSON.parse(readFileSync(file, 'utf8')) as { source?: string }).source === 'sim') return ROOT; } catch { /* the tool itself reports an unreadable record */ }
  const site = join(homedir(), 'riftforge-site');
  return existsSync(join(site, 'src/engine/index.ts')) ? realpathSync(site) : ROOT;
}

const schema = arg('schema') ?? (process.env.RIFTFORGE_SCHEMA || '2');
if (schema !== '1' && schema !== '2') { console.error(`--schema ${schema}: expected 1 or 2`); process.exit(2); }
const engine = engineRoot();
if (!args.includes('--no-nice')) { try { setPriority(19); } catch { /* not allowed: run as we are */ } }

const env: NodeJS.ProcessEnv = { ...process.env, RIFTFORGE_SCHEMA: schema, RIFTFORGE_REVIEW_LAST: '1' };
if (engine !== ROOT) env.RIFTFORGE_ENGINE_ROOT = engine; else delete env.RIFTFORGE_ENGINE_ROOT;
// the same loader this process runs under, by file (the child may start in another directory)
const tsx = import.meta.resolve('tsx');
const nodeArgs = ['--import', tsx, ...(engine !== ROOT ? ['--import', join(ROOT, 'tools/engine-root.mjs')] : []), join(ROOT, 'tools/coach-review-last.ts'), ...args];
const child = spawn(process.execPath, nodeArgs, { stdio: 'inherit', env });
for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => { try { child.kill(s); } catch { /* gone */ } });
child.once('error', e => { console.error(`could not start the review: ${e.message}`); process.exit(1); });
child.once('exit', (code, signal) => process.exit(code ?? (signal ? 130 : 1)));
