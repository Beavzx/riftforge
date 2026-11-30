// Supervised-start data (docs/ai/supervised-start.md): rules-bot / SearchAI games recorded in the self-play shard
// format, so the normal trainer can learn from them. Each recorded position is one decision of either seat, encoded
// from that player's view through the same factored env self-play uses; the policy target is one-hot on the option
// the bot chose, z is the game result from the actor's side (the usual assignOutcome), q = 0 (pretrain with
// valueTargetQ 0). Decisions where the bot's whole engine action is not one of the env's options (a factored
// sub-choice, ~2%) are played but not recorded.
//
//   node --import tsx tools/gen-bot-games.ts --like runs/epyc-2 --out ~/bot-games/shards --games 2000 --agents bot,bot --id 0
//
// --like <run dir>: borrow decks, caps, env and target settings from that run's resolved.json (default runs/epyc-2).
// --agents a,b: seat agents, each `bot` or `searchai` (seats are swapped every other game). --id: shard file prefix and
// seed offset, so several processes can write into one directory. Single-threaded; run one process per core.
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { Action, GameState, PlayerId } from '../src/engine/types.ts';
import { chooseAction } from '../src/engine/index.ts';
import { makeRng } from '../src/engine/rng.ts';
import { SearchAI, type SearchOptions } from '../src/ai/search.ts';
import { encodeObservation } from '../src/ai/encode/index.ts';
import { loadResolved, maxTurnsAt } from '../src/ai/selfplay/config.ts';
import { makeEnv, type Choices, type SearchEnv } from '../src/ai/selfplay/env.ts';
import { DeckPicker } from '../src/ai/selfplay/decks.ts';
import { assignOutcome, playGame, type Agent, type Pick } from '../src/ai/selfplay/game.ts';
import { ShardWriter, type Position } from '../src/ai/selfplay/shards.ts';

function arg(n: string, d?: string) { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; }

/** Plays like an engine bot and records each decision whose answer is one of the env's options. */
export class RecordingBotAgent implements Agent<any> {
  readonly autoPay = true;
  positions: Position[] = [];
  matched = 0; unmatched = 0;
  private last = false;
  constructor(public name: string, private pick: (g: GameState, p: PlayerId) => Action | null) {}
  async choose(env: SearchEnv<any>, s: unknown, actor: PlayerId, ch: Choices): Promise<Pick> {
    this.last = false;
    const g = env.game(s);
    const a = this.pick(g, actor);
    if (!a) return 0;
    const i = ch.keys.indexOf(JSON.stringify(a));
    if (i < 0) { this.unmatched++; return { action: a }; }
    const obs = encodeObservation(g, actor);
    const policy = new Float32Array(ch.n); policy[i] = 1;
    this.positions.push({ obs, acts: ch.encode(obs), actor, policy, q: 0 });
    this.matched++; this.last = true;
    return i;
  }
  rolledBack() { if (this.last) { this.positions.pop(); this.matched--; this.last = false; } }
}

export function makeBot(kind: string, seed: number, searchAiOptions: Record<string, unknown> = {}): (g: GameState, p: PlayerId) => Action | null {
  if (kind === 'bot') return (g, p) => chooseAction(g, p);
  if (kind === 'searchai') { const ai = new SearchAI({ seed, ...(searchAiOptions as SearchOptions) }); return (g, p) => ai.choose(g, p); }
  throw new Error(`unknown agent ${kind} (bot | searchai)`);
}

async function main() {
  const like = arg('like', 'runs/epyc-2')!;
  const out = arg('out'); if (!out) throw new Error('--out <dir> required');
  const games = Number(arg('games', '100'));
  const id = Number(arg('id', '0'));
  const kinds = arg('agents', 'bot,bot')!.split(',');
  if (kinds.length !== 2) throw new Error('--agents needs two comma-separated agents');
  const cfg = loadResolved(like);
  const env = await makeEnv(cfg.env.kind, cfg.env);
  const picker = new DeckPicker(cfg.decks);
  const rng = makeRng(1_000_003 * (id + 1) + Number(arg('seed', '7')));
  const caps = { ...cfg.caps, maxTurns: maxTurnsAt(cfg.caps, Number(arg('capsStep', '60000'))) };
  mkdirSync(out, { recursive: true });
  const shards = new ShardWriter(out, id, Number(arg('gamesPerShard', '16')));
  const stats = { games: 0, ok: 0, timeouts: 0, errors: 0, positions: 0, matched: 0, unmatched: 0, sec: 0 };
  const t0 = performance.now();
  for (let k = 0; k < games; k++) {
    const decks = picker.pick(rng);
    const seed = Math.floor(rng() * 2 ** 31);
    const swap = k % 2 === 1;
    const seatKinds = swap ? [kinds[1], kinds[0]] : kinds;
    const agents = seatKinds.map((kd, s) => new RecordingBotAgent(kd, makeBot(kd, seed + s, cfg.eval.searchAiOptions ?? {}))) as [RecordingBotAgent, RecordingBotAgent];
    const r = await playGame({ env, agents, decks, seed, firstPlayer: (rng() < 0.5 ? 0 : 1) as PlayerId, caps });
    stats.games++;
    for (const a of agents) { stats.matched += a.matched; stats.unmatched += a.unmatched; }
    if (r.status === 'error') { stats.errors++; continue; }
    if (r.status === 'timeout') stats.timeouts++; else stats.ok++;
    const pos = assignOutcome([...agents[0].positions, ...agents[1].positions], r, cfg.target.pointsShaping, cfg.caps.timeoutShaping);
    stats.positions += pos.length;
    shards.addGame(pos);
    if ((k + 1) % 50 === 0) console.log(`[gen ${id}] ${k + 1}/${games} games, ${stats.positions} positions, ${((performance.now() - t0) / 1000).toFixed(0)}s`);
  }
  shards.flush();
  stats.sec = (performance.now() - t0) / 1000;
  writeFileSync(join(out, `gen-${id}.json`), JSON.stringify({ kinds, like, ...stats }, null, 1));
  console.log(`[gen ${id}] done: ${JSON.stringify(stats)}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e); process.exit(1); });
