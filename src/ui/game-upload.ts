// HARD-LOG (user 2026-11-29): "log everyone's game who plays … only record games against hard difficulty using any of the
// trained net decks". Each finished (or abandoned) human vs Hard-bot game where the bot plays a trained-net deck is written
// to the artifact's database (capability `db`, collection `games`, read: Editors + owner, write: Contributors and up).
// An hourly scheduled task in the claude.ai chat copies new games to the GitHub repo (branch `games`) for Claude Code.
// Only viewers who may write the artifact's data can upload: the owner, Editors (outside guests must be invited as Editor),
// and org members at Contributor. Everyone else's games stay in their own Game logs; nothing is shown to them.
// Writes that fail for a transient reason are queued in localStorage and retried on the next visit.
import type { GameState } from '../engine/types';
import type { GameRecord } from '../net/record';
import { store } from './dom';

interface DocRef { set(data: Record<string, unknown>): Promise<void> }
interface DbApi { doc(path: string): DocRef }
type ClaudeGlobal = { use?: (name: string) => Promise<unknown> };

export const GAMES_COLLECTION = 'games';
const QUEUE_KEY = 'riftforge.gameUploads.v1';
/** A document body is at most 256 KiB serialized; stay well under it. */
const MAX_DOC_BYTES = 240_000;

let dbp: Promise<DbApi | null> | null = null;
export function dbApi(): Promise<DbApi | null> {
  if (!dbp) {
    const c = (globalThis as { claude?: ClaudeGlobal }).claude;
    dbp = c?.use
      ? Promise.race([
          c.use('db').then(x => (x && typeof (x as DbApi).doc === 'function' ? x as DbApi : null), () => null),
          new Promise<null>(r => setTimeout(() => r(null), 10000)),
        ])
      : Promise.resolve(null);
  }
  return dbp;
}
/** Tests only. */
export function resetDbApi() { dbp = null; }

export interface HardGameInfo {
  player: string;
  playerDeck: string;
  botDeck: string;
  sims: number;
  /** the trained net's checkpoint step (ai/riftnet.json), when known */
  step?: number;
}

/** The database document for one game: searchable fields at the top, then the replayable record and the readable log. */
export function gameDoc(id: string, rec: GameRecord, g: GameState, info: HardGameInfo, status: 'finished' | 'abandoned'): Record<string, unknown> {
  const you = rec.you ?? 0;
  const winner = g.winner as number | null;
  const log = g.log.map(l => `[T${l.turn}] ${l.text}`).join('\n');
  const doc: Record<string, unknown> = {
    id, format: 'riftforge-hard-game/1', at: new Date().toISOString(), status,
    player: info.player, playerDeck: info.playerDeck, botDeck: info.botDeck, level: 'neural', sims: info.sims, step: info.step ?? null,
    result: winner === null ? 'unfinished' : winner === you ? 'player won' : 'bot won',
    turns: g.turn, points: g.players.map(p => p.points), actions: rec.actions.length,
    record: rec, log,
  };
  // keep under the document size limit: drop the log first (the record replays everything), then truncate it
  if (JSON.stringify(doc).length > MAX_DOC_BYTES) { doc.log = log.slice(-20_000); doc.logTruncated = true; }
  if (JSON.stringify(doc).length > MAX_DOC_BYTES) { doc.log = ''; }
  return doc;
}

function queue(): Record<string, unknown>[] { const q = store.get<Record<string, unknown>[]>(QUEUE_KEY, []); return Array.isArray(q) ? q : []; }
function setQueue(q: Record<string, unknown>[]) { store.set(QUEUE_KEY, q.slice(-20)); }

export type UploadOutcome = 'uploaded' | 'queued' | 'not-allowed' | 'unavailable';

/** Write one game. Transient failures are queued for the next visit; a refusal (no write access) is final. */
export async function uploadGame(doc: Record<string, unknown>): Promise<UploadOutcome> {
  const db = await dbApi();
  if (!db) return 'unavailable';
  try { await db.doc(`${GAMES_COLLECTION}/${doc.id}`).set(doc); return 'uploaded'; }
  catch (e) {
    const code = (e as { code?: string })?.code;
    if (code === 'invalid_argument' || code === 'not_granted' || code === 'capability_disabled' || code === 'capability_removed' || code === 'revoked') return 'not-allowed';
    setQueue([...queue().filter(x => x.id !== doc.id), doc]);
    return 'queued';
  }
}

/** Queue a game for the next visit (synchronous: used while the page is closing). */
export function queueGame(doc: Record<string, unknown>): void { setQueue([...queue().filter(x => x.id !== doc.id), doc]); }

/** Retry queued uploads (called once when the app starts). */
export async function flushQueue(): Promise<void> {
  const q = queue(); if (!q.length) return;
  const db = await dbApi(); if (!db) return;
  const left: Record<string, unknown>[] = [];
  for (const doc of q) {
    try { await db.doc(`${GAMES_COLLECTION}/${doc.id}`).set(doc); }
    catch (e) { const code = (e as { code?: string })?.code; if (code === 'unavailable' || code === 'resource_exhausted') left.push(doc); }
  }
  setQueue(left);
}

let stepP: Promise<number | undefined> | null = null;
let stepNow: number | undefined;
/** The Hard bot's checkpoint step, from the model's metadata file. */
export function netStep(): Promise<number | undefined> {
  if (!stepP) stepP = fetch('ai/riftnet.json').then(r => (r.ok ? r.json() : null)).then(j => { stepNow = typeof j?.step === 'number' ? j.step as number : undefined; return stepNow; }, () => undefined);
  return stepP;
}
/** The step if already known (synchronous). */
export const netStepNow = () => stepNow;
