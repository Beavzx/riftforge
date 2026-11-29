// LOOK-FIX: what a player sees while they look at / reveal cards from a Main Deck.
//
// lookDeck (actions.ts, THE look path) opens a LookRec in g.ex.looks for every look / reveal. While it is open:
//  - the looker sees the real identities of exactly those cards in getView (hidden-ids.ts hiddenIdsFor); revealed cards
//    are public anyway (g.ex.revealed). A card stops being "looked at" as soon as it changes (recycled, drawn, banished:
//    new epoch / zone), and every card stops when the look ends — the deck is re-aliased then (trackHidden).
//  - a chooseCards decision whose options are all cards of open looks the chooser can see carries Decision.data.seen:
//    every such card still in the deck, in deck (look) order, the options selectable, the others with a reason
//    (attachSeen, called by ask() for every decision that is really asked — one place for every card and helper).
// The look ends when the effect finishes (chain.ts resolveTop, or game.ts run() for looks outside a resolution):
// endLooks writes one log entry per look — private to the looker for a look, public for a reveal — naming the cards
// and where each went, with a LookSummary the UI shows as a non-blocking panel when no decision showed the cards.
import type { Decision, GameState, LogEntry, LookRec, LookSummary, ObjId, PlayerId, SeenCard } from './types.ts';
import { cardName } from './util.ts';

/** Open a look (lookDeck). */
export function startLook(g: GameState, player: PlayerId, owner: PlayerId, ids: ObjId[], reveal: boolean, source: ObjId | null): LookRec {
  const n = g.ex.lookSeq = (g.ex.lookSeq ?? 0) + 1;
  const L: LookRec = { n, player, owner, reveal, source, objs: [...ids], epochs: ids.map(id => g.objects[id]?.epoch ?? 0), cardIds: ids.map(id => g.objects[id]?.cardId ?? '') };
  (g.ex.looks ??= []).push(L);
  return L;
}

/** Is card i of look L still the card that was looked at, in the deck it was looked at in? */
export function stillLooked(g: GameState, L: LookRec, i: number): boolean {
  const o = g.objects[L.objs[i]];
  return !!o && o.zone === 'mainDeck' && o.owner === L.owner && (o.epoch ?? 0) === L.epochs[i];
}

/** Cards `viewer` is looking at right now (open looks of theirs, cards unchanged) — visible to them in getView. */
export function lookedAtBy(g: GameState, viewer: PlayerId): ObjId[] {
  const out: ObjId[] = [];
  for (const L of g.ex.looks ?? []) if (L.player === viewer) L.objs.forEach((id, i) => { if (stillLooked(g, L, i)) out.push(id); });
  return out;
}

/** Open looks whose cards `p` can see (their own looks, and every reveal). */
function visibleLooks(g: GameState, p: PlayerId): LookRec[] {
  return (g.ex.looks ?? []).filter(L => L.player === p || L.reveal);
}

/** The cards of open looks `p` can see that a decision over `optIds` chooses among (null: the options aren't look cards). */
export function seenSetFor(g: GameState, p: PlayerId, optIds: ObjId[]): ObjId[] | null {
  if (!optIds.length) return null;
  const rel = visibleLooks(g, p).filter(L => L.objs.some(id => optIds.includes(id)));
  if (!rel.length) return null;
  const all: ObjId[] = [];
  for (const L of rel) L.objs.forEach((id, i) => { if (stillLooked(g, L, i) && !all.includes(id)) all.push(id); });
  return optIds.every(id => all.includes(id)) ? all : null;
}

/** Ctx.chooseCards: reasons for the looked-at cards that aren't among `ids` (Decision.data.seenWhy; plain data). */
export function seenReasons(g: GameState, p: PlayerId, ids: ObjId[], why: (id: ObjId) => string | undefined): Record<ObjId, string> | undefined {
  const all = seenSetFor(g, p, ids);
  if (!all) return undefined;
  const out: Record<ObjId, string> = {};
  for (const id of all) if (!ids.includes(id)) { const r = why(id); if (r) out[id] = r; }
  return out;
}

/** Ctx.chooseCards with nothing to choose from: the open looks of this source had no qualifying card. */
export function markNone(g: GameState, p: PlayerId, source: ObjId | null): void {
  for (const L of visibleLooks(g, p)) if (L.source === source && !L.asked && L.objs.some((_, i) => stillLooked(g, L, i))) L.none = true;
}

/** ask(): a chooseCards decision about to be shown gets data.seen (every looked-at card still in the deck, in deck order). */
export function attachSeen(g: GameState, d: Decision): void {
  const why = d.data?.seenWhy as Record<ObjId, string> | undefined;
  if (why && d.data) { const { seenWhy: _w, ...rest } = d.data; void _w; d.data = rest; }
  if (d.kind !== 'chooseCards' || d.data?.seen) return;
  const optIds = (d.options ?? []).flatMap(o => o.objIds ?? []);
  const all = seenSetFor(g, d.player, optIds);
  if (!all) return;
  const seen: SeenCard[] = all.map(id => {
    const ok = optIds.includes(id);
    return { id, selectable: ok, label: cardName(g, id), ...(ok ? {} : { reason: why?.[id] ?? 'Doesn’t qualify' }) };
  });
  const k = seen.filter(c => c.selectable).length;
  if (k < seen.length) d.prompt = `${d.prompt} — ${k} of ${seen.length} qualif${k === 1 ? 'ies' : 'y'}`;
  d.data = { ...(d.data ?? {}), seen };
  for (const L of visibleLooks(g, d.player)) if (L.objs.some(id => all.includes(id))) L.asked = true;
}

/** recycle(): note looked-at cards that were recycled (for the summary). */
export function noteRecycled(g: GameState, ids: ObjId[]): void {
  for (const L of g.ex.looks ?? []) for (const id of ids) if (L.objs.includes(id)) (L.recycled ??= []).push(id);
}

function outcome(g: GameState, L: LookRec, i: number): string {
  const id = L.objs[i]; const o = g.objects[id];
  if (!o) return 'gone';
  if (L.recycled?.includes(id) && o.zone === 'mainDeck') return 'recycled';
  switch (o.zone) {
    case 'mainDeck': return (o.epoch ?? 0) === L.epochs[i] ? 'kept on top' : 'put back';
    case 'hand': return 'to hand';
    case 'trash': return 'to trash';
    case 'banishment': return 'banished';
    case 'base': case 'battlefield': case 'chain': case 'facedown': return 'played';
    default: return o.zone;
  }
}

/** End every open look: one log entry each (private to the looker for a look, public for a reveal), then clear. */
export function endLooks(g: GameState): void {
  const looks = g.ex.looks;
  if (!looks?.length) { if (looks) delete g.ex.looks; return; }
  delete g.ex.looks;
  for (const L of looks) {
    const cards = L.objs.map((id, i) => ({ cardId: L.cardIds[i], name: g.cards[L.cardIds[i]]?.name ?? cardName(g, id), outcome: outcome(g, L, i) }));
    const groups: string[] = [];
    for (const c of cards) if (!groups.includes(c.outcome)) groups.push(c.outcome);
    const detail = [L.none ? 'none could be chosen' : '', ...groups.map(o => `${o}: ${cards.filter(c => c.outcome === o).map(c => c.name).join(', ')}`)].filter(Boolean).join('; ');
    const names = cards.map(c => c.name).join(', ');
    const pl = g.players[L.player]?.name ?? `Player ${L.player}`;
    const src = L.source && g.objects[L.source] ? cardName(g, L.source) : undefined;
    const look: LookSummary = { n: L.n, player: L.player, owner: L.owner, reveal: L.reveal, asked: !!L.asked, none: !!L.none, ...(src ? { source: src } : {}), cards };
    const whose = L.owner === L.player ? 'their' : `${g.players[L.owner]?.name ?? 'a'}'s`;
    const e: LogEntry = L.reveal
      ? { turn: g.turn, player: L.player, text: `${pl} revealed: ${names}${detail ? ` — ${detail}` : ''}`, look }
      : { turn: g.turn, player: L.player, text: `${pl} looked at the top ${cards.length} card${cards.length === 1 ? '' : 's'} of ${whose} Main Deck`, to: L.player, privateText: `You looked at: ${names}${detail ? ` — ${detail}` : ''}`, look };
    g.log.push(e);
    // the step's events (never part of a view): a private look is for its looker, a reveal for everyone
    g.ex.lastEvents.push({ type: 'lookEnded', player: L.player, private: !L.reveal, look });
  }
}

/** getView: the log as `viewer` may read it (private entries of others show only their public text). */
export function viewLog(log: LogEntry[], viewer: PlayerId): LogEntry[] {
  if (!log.some(e => e.to !== undefined)) return log;
  return log.map(e => {
    if (e.to === undefined) return e;
    if (e.to === viewer) { const { privateText, ...rest } = e; return { ...rest, text: privateText ?? e.text }; }
    return { turn: e.turn, player: e.player, text: e.text };
  });
}

/** A log line with a private version for player `to` (e.g. the name of a card only they saw). */
export function logPrivate(g: GameState, player: PlayerId | null, to: PlayerId, publicText: string, privateText: string, ref?: ObjId[]): void {
  const e: LogEntry = { turn: g.turn, player, text: publicText, to, privateText };
  if (ref?.length) e.ref = ref;
  g.log.push(e);
}
