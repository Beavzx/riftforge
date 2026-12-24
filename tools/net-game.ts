// COACH: play one game with the trained net in a seat and save it as a game record tools/review.ts reads.
//
//   node --import tsx tools/net-game.ts --net <checkpoint.pt | run or bundle dir> --seats net,searchai \
//        --decks decks/home-vex.json,decks/home-azir.json --seed 7 [--sims 48] [--first 0] [--out game.json]
//   node --import tsx tools/net-game.ts --server [host:]port [--slot best|latest|eval] --seats net,net ...
//
// --seats: who plays seat 0 and seat 1: net (--sims simulations per decision), net:N (N simulations), searchai (the
// hand-built SearchAI) or bot (the engine's rules bot). The net plays as in an eval match: the training env with the
// self-play move filters, no exploration noise, the same caps (src/ai/selfplay/game.ts playGame). --net starts an
// inference server for the checkpoint and stops it again by PID (tools/coach-server.ts); --server uses a running one.
// The record is replayed before it is written, so a file this tool wrote always replays to the result it states.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyAction, chooseAction, createGame } from '../src/engine/index.ts';
import type { Action, GameSetup, GameState, PlayerId } from '../src/engine/types.ts';
import { makeRng } from '../src/engine/rng.ts';
import { SearchAI } from '../src/ai/index.ts';
import { DEFAULT_CAPS, DEFAULT_SEARCH, type CapsConfig, type SearchConfig } from '../src/ai/selfplay/config.ts';
import { loadDeckFile, type NamedDeck } from '../src/ai/selfplay/decks.ts';
import type { Evaluator } from '../src/ai/selfplay/evaluator.ts';
import { FactoredEnv, type FState } from '../src/ai/selfplay/factored-env.ts';
import { EngineBotAgent, playGame, SearchAgent, type Agent, type GameResult } from '../src/ai/selfplay/game.ts';
import { InferenceClient, SLOT_BEST, SLOT_EVAL, SLOT_LATEST } from '../src/ai/selfplay/client.ts';
import { TRAINING_FILTERS } from '../src/ai/selfplay/nn-evaluator.ts';
import { RECORD_FORMAT, type GameRecord } from '../src/net/record.ts';
import { startServer, type Device, type Served } from './coach-server.ts';
import { cardDb, ROOT } from './sim-lib.ts';

export interface NetGameOptions {
  /** evaluator behind every `net` seat (not needed when no seat is a net) */
  ev?: Evaluator; slot?: number;
  seats: [string, string]; decks: [NamedDeck, NamedDeck]; seed: number; firstPlayer?: PlayerId;
  /** simulations per decision of a `net` seat (default 48) */
  sims?: number; search?: Partial<SearchConfig>; caps?: CapsConfig;
}

/** A FactoredEnv that also writes down every engine action the GAME applies. Only playGame steps through this object;
 *  the agents search on a plain env of their own, so nothing a search tries is recorded.
 *  playGame can go back to an earlier state of the game: a play that turns out to have no legal way to finish (two
 *  Deflect units picked for one spell, no set containing both payable) is backed out of, up to the choice that began
 *  it. `actions` is always the path to the state the game is in: each state remembers how many actions led to it, and
 *  an action applied to an earlier state drops what had followed that state. (Until 2026-12-24 the dropped actions
 *  stayed in the list, and such a game's record did not replay.) */
export class RecordingEnv extends FactoredEnv {
  actions: Action[] = [];
  private led = new WeakMap<GameState, number>();
  override root(g: GameState): FState {
    if (!this.led.has(g)) this.led.set(g, this.actions.length);
    return super.root(g);
  }
  override applyAction(s: FState, a: Action, key?: string, validated?: boolean): FState {
    const next = super.applyAction(s, a, key, validated);   // throws on a rollback: nothing is recorded then
    const n = this.led.get(s.g) ?? this.actions.length;
    this.actions.length = n;
    this.actions.push(a);
    this.led.set(next.g, n + 1);
    return next;
  }
}

function seatAgent(kind: string, seat: number, o: NetGameOptions, env: FactoredEnv, caps: CapsConfig): Agent<FState> {
  const m = /^net(?::(\d+))?$/.exec(kind);
  if (m) {
    if (!o.ev) throw new Error(`seat ${seat} is "${kind}": needs --net or --server`);
    const cfg: SearchConfig = { ...DEFAULT_SEARCH, ...(o.search ?? {}), fullSims: m[1] !== undefined ? Number(m[1]) : o.sims ?? 48 };
    return new SearchAgent(kind, env, o.ev, cfg, caps, { record: false, noise: false, slot: o.slot ?? SLOT_LATEST, rng: makeRng(o.seed * 7919 + seat + 1) });
  }
  if (kind === 'searchai') { const ai = new SearchAI({ seed: o.seed * 2 + seat + 1 }); return new EngineBotAgent('searchai', (g: GameState, p) => ai.choose(g, p)); }
  if (kind === 'bot') return new EngineBotAgent('bot', (g: GameState, p) => chooseAction(g, p));
  throw new Error(`unknown seat "${kind}": use net, net:<sims>, searchai or bot`);
}

/** Play the game and return its record (replayed once to make sure it reproduces the result). */
export async function playNetGame(o: NetGameOptions): Promise<{ record: GameRecord; result: GameResult }> {
  const caps = o.caps ?? DEFAULT_CAPS;
  const firstPlayer = o.firstPlayer ?? 0;
  const rec = new RecordingEnv({}, TRAINING_FILTERS);
  const agents = o.seats.map((k, i) => seatAgent(k, i, o, new FactoredEnv({}, TRAINING_FILTERS), caps)) as [Agent<FState>, Agent<FState>];
  const result = await playGame({ env: rec, agents, decks: o.decks, seed: o.seed, firstPlayer, caps });
  if (result.status === 'error') throw new Error(`the game ended in an engine error after ${rec.actions.length} actions: ${result.error}`);
  // the setup playGame used, without the card database. manualPay: playGame gives a search seat the payment step when
  // its list has an Add source the auto-payer skips (env.legendPayment: Mordekaiser's legend, Gold); the record's
  // payment choices replay only with the same setting
  const manualPay = result.repro?.manualPay;
  const setup: Omit<GameSetup, 'cardDb'> = { seed: o.seed, battlefieldSelection: 'random', firstPlayer, enforceBanlist: false,
    players: [{ name: o.decks[0].name, deck: o.decks[0].deck }, { name: o.decks[1].name, deck: o.decks[1].deck }],
    ...(manualPay ? { manualPay } : {}) };
  let g = createGame({ ...setup, cardDb: cardDb() } as GameSetup);
  rec.actions.forEach((a, i) => {
    const r = applyAction(g, a);
    if (r.events[0]?.type === 'rollback') throw new Error(`recorded action ${i} does not replay (rolled back)`);
    g = r.state;
  });
  if (g.winner !== result.winner || g.turn !== result.turns || g.players.some((p, i) => p.points !== result.points[i])) {
    throw new Error(`the record does not replay to the game played (winner ${g.winner} vs ${result.winner}, turn ${g.turn} vs ${result.turns})`);
  }
  const record: GameRecord = {
    format: RECORD_FORMAT, setup: JSON.parse(JSON.stringify(setup)), actions: rec.actions,
    names: o.seats.map((k, i) => `${k} (${o.decks[i].name})`), you: 0, createdAt: new Date().toISOString(),
    result: { winner: g.winner as PlayerId | null, turn: g.turn, points: g.players.map(p => p.points) }, source: 'sim',
  };
  return { record, result };
}

const SLOTS: Record<string, number> = { latest: SLOT_LATEST, best: SLOT_BEST, eval: SLOT_EVAL };

async function main() {
  const args = process.argv.slice(2);
  const arg = (k: string, d?: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
  const seats = arg('seats', 'net,searchai')!.split(',') as [string, string];
  const deckFiles = arg('decks', 'decks/home-vex.json,decks/home-azir.json')!.split(',');
  if (seats.length !== 2 || deckFiles.length !== 2) { console.error('usage: tools/net-game.ts (--net <checkpoint | run dir> | --server [host:]port) --seats net,searchai --decks a.json,b.json --seed N [--sims 48] [--first 0|1] [--out game.json]'); process.exit(2); }
  const decks = deckFiles.map(f => loadDeckFile(f.startsWith('/') ? f : join(ROOT, f))) as [NamedDeck, NamedDeck];
  const out = arg('out', 'game.json')!;
  const log = (s: string) => console.error(s);
  let served: Served | null = null, ev: InferenceClient | undefined, slot = SLOT_LATEST;
  try {
    if (seats.some(s => s.startsWith('net'))) {
      let host = '127.0.0.1', port: number;
      if (arg('net')) {
        served = await startServer({ net: arg('net')!, step: arg('step') !== undefined ? Number(arg('step')) : undefined, device: arg('device', 'auto') as Device,
          gpu: arg('gpu') !== undefined ? Number(arg('gpu')) : undefined, port: arg('server-port') !== undefined ? Number(arg('server-port')) : undefined,
          threads: arg('threads') !== undefined ? Number(arg('threads')) : undefined, python: arg('python'), log });
        port = served.port;
      } else if (arg('server')) {
        const m = /^(?:(.+):)?(\d+)$/.exec(arg('server')!);
        if (!m) throw new Error('--server wants [host:]port');
        host = m[1] ?? host; port = Number(m[2]);
        slot = SLOTS[arg('slot', 'best')!] ?? SLOT_BEST;
      } else throw new Error('a net seat needs --net <checkpoint | run dir> or --server [host:]port');
      ev = await InferenceClient.connect({ host, port, retries: 5 });
    }
    const t0 = performance.now();
    const { record, result } = await playNetGame({ ev, slot, seats, decks, seed: Number(arg('seed', '1')), firstPlayer: Number(arg('first', '0')) as PlayerId, sims: Number(arg('sims', '48')) });
    writeFileSync(out, JSON.stringify(record));
    const w = result.winner;
    console.log(`wrote ${out}: ${record.names!.join(' vs ')}, ${result.status === 'timeout' ? 'no result (turn cap)' : w === null ? 'no result' : `seat ${w} (${record.names![w]}) won`} `
      + `${result.points.join('-')} on turn ${result.turns}, ${record.actions.length} actions, ${result.decisions} decisions, ${((performance.now() - t0) / 1000).toFixed(0)} s`);
  } finally {
    await ev?.close?.();
    if (served) { await served.stop(); log(`[coach-server] stopped pid ${served.pid}`); }
  }
}

if (process.argv[1]?.endsWith('net-game.ts')) main().catch(e => { console.error((e as Error).message); process.exit(1); });
