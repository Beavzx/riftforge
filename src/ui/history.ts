// Saved game logs (user 2026-11-28: "save the log locally for each game played so we can look over it after games to check
// for bugs"). Each game's log — as this player saw it — is kept in this browser while it is played and after it ends; the
// "Game logs" screen lists them to read, download as .txt or delete. Only the newest MAX games are kept (browser storage is
// limited); oldest go first when space runs out.
import type { PlayerView } from '../engine/types';
import { store, h, clear } from './dom';
import { confirmDialog, toast } from './overlay';

export interface SavedGame {
  id: string; at: number; updated: number; mode: string; you: number;
  players: { name: string; legend?: string }[]; winner: number | null; turns: number;
  lines: { t: number; p: number | null; x: string }[];
}
const KEY = 'riftforge.history.v1', MAX = 40;

export function loadHistory(): SavedGame[] { const a = store.get<SavedGame[]>(KEY, []); return Array.isArray(a) ? a : []; }
function saveAll(list: SavedGame[]) {
  let l = list.slice(0, MAX);
  while (l.length && !store.set(KEY, l)) l = l.slice(0, l.length - 1);   // out of space: drop the oldest
}

/** Record (or update) one game from the latest view. Cheap enough to call on every view (it writes at most every few s). */
export class GameRecorder {
  private last = 0; private lastLen = -1; private done = false;
  constructor(private id: string, private mode: string, private legendName: (cardId: string) => string | undefined) {}
  update(v: PlayerView, force = false) {
    const s = v.state;
    if (this.done && !force) return;
    const over = s.winner !== null;
    if (!force && !over && (s.log.length === this.lastLen || Date.now() - this.last < 4000)) return;
    this.last = Date.now(); this.lastLen = s.log.length;
    const players = s.players.map(pl => {
      const leg = Object.values(s.objects).find(o => o.zone === 'legendZone' && o.owner === s.players.indexOf(pl));
      return { name: pl.name, legend: leg ? this.legendName(leg.cardId) : undefined };
    });
    const rec: SavedGame = { id: this.id, at: Number(this.id.split('-')[1]) || Date.now(), updated: Date.now(), mode: this.mode, you: v.you, players,
      winner: s.winner, turns: s.turn, lines: s.log.map(l => ({ t: l.turn, p: l.player, x: (l.to === v.you && l.privateText) ? l.privateText : l.text })) };
    const list = loadHistory().filter(g => g.id !== this.id);
    saveAll([rec, ...list]);
    if (over) this.done = true;
  }
}
export function newGameId(): string { return `g-${Date.now()}-${Math.floor(Math.random() * 1e6)}`; }

export function gameText(g: SavedGame): string {
  const head = [`Riftforge game log — ${new Date(g.at).toLocaleString()} (${g.mode})`,
    ...g.players.map((p, i) => `P${i + 1}: ${p.name}${p.legend ? ` — ${p.legend}` : ''}${i === g.you ? ' (you)' : ''}`),
    `Result: ${g.winner === null ? 'unfinished' : `${g.players[g.winner]?.name ?? 'P' + (g.winner + 1)} won`} · ${g.turns} turns`, ''];
  let turn = -1; const out: string[] = [];
  for (const l of g.lines) { if (l.t !== turn) { turn = l.t; } out.push(`[T${l.t}] ${l.x}`); }
  return [...head, ...out].join('\n') + '\n';
}
export function downloadText(name: string, text: string) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' })); a.download = name;
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
const fileName = (g: SavedGame) => `riftforge-${new Date(g.at).toISOString().slice(0, 16).replace(/[:T]/g, '-')}-${g.players.map(p => (p.legend ?? p.name).split(',')[0]).join('-vs-').replace(/[^\w-]+/g, '')}.txt`;

/** The "Game logs" screen. */
export function historyScreen(scr: HTMLElement) {
  const render = () => {
    clear(scr);
    const list = loadHistory();
    const panel = h('div', { class: 'panel col history', style: { maxWidth: '980px', margin: '20px auto' }, 'data-testid': 'history' },
      h('div', { class: 'row', style: { justifyContent: 'space-between' } }, h('h2', { style: { margin: 0 } }, 'Game logs'),
        list.length ? h('button', { class: 'btn small', onClick: () => { downloadText('riftforge-all-games.txt', list.map(gameText).join('\n\n' + '='.repeat(60) + '\n\n')); } }, 'Download all') : null),
      h('p', { class: 'muted' }, `The last ${MAX} games played in this browser, as you saw them (your opponent's hidden cards stay hidden). Unfinished games are kept too.`),
      list.length ? null : h('p', null, 'No games yet.'));
    const viewer = h('pre', { class: 'history-view', 'data-testid': 'history-view' });
    for (const g of list) {
      const res = g.winner === null ? 'unfinished' : g.winner === g.you ? 'won' : 'lost';
      panel.append(h('div', { class: 'row history-row', 'data-testid': 'history-row' },
        h('span', { class: ['pill', res === 'won' ? 'ok' : res === 'lost' ? 'err' : ''] }, res),
        h('span', { class: 'grow' }, `${new Date(g.at).toLocaleString()} · ${g.mode} · ${g.players.map(p => p.legend ? `${p.name} (${p.legend.split(',')[0]})` : p.name).join(' vs ')} · ${g.turns} turns · ${g.lines.length} lines`),
        h('button', { class: 'btn small', onClick: () => { viewer.textContent = gameText(g); viewer.scrollIntoView({ block: 'start' }); } }, 'View'),
        h('button', { class: 'btn small', onClick: () => downloadText(fileName(g), gameText(g)) }, 'Download'),
        h('button', { class: 'btn small ghost', onClick: async () => { if (await confirmDialog('Delete this log?', 'It is only stored in this browser.', 'Delete')) { saveAll(loadHistory().filter(x => x.id !== g.id)); toast('Deleted.'); render(); } } }, 'Delete')));
    }
    panel.append(viewer);
    scr.append(panel);
  };
  render();
}
