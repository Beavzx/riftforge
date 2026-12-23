// Riftforge app shell: home, deck builder, online lobby, game.
import type { DeckList, PlayerId, PlayerView } from '../engine/types';
import { chooseBotAction } from './mock';
import { h, clear, store, uid, append } from './dom';
import { type CardDb, loadCardDb } from './cards';
import { type SavedDeck, loadDecks, starterDecks, deckSummary, netDecks, pickBotDeck, RANDOM_TOURNAMENT } from './decks';
import { DeckBuilder } from './deckbuilder';
import { Board } from './board';
import { LocalSession, type GameSession, type BotLevel } from '../net/session';
import { Lobby, normCode, randomCode, type LobbyState, HostSession, loadHostSave, clearHostSave } from '../net/online';
import { getRoom } from '../net/room';
import { Directory, type OpenGame } from '../net/directory';
import { type MatchOptions, type MatchState, DEFAULT_OPTIONS, newMatch, nextGame, matchOver, sanitizeOptions, withOptions } from '../net/match';
import { validateDeck, ENGINE_SOURCE, scriptCount, aiPlanFor } from './engine';
import { toast, modal } from './overlay';
import { openGallery } from './gallery';
import { historyScreen } from './history';
import { gameDoc, uploadGame, netStep, netStepNow, queueGame, flushQueue } from './game-upload';
import { sealedScreen, isSealed, type SealedDeck, PACKS, sealedSetSelect, sealedSet, setName } from './sealed';
import { applyTheme, themeToggle } from './theme';
import { type PrintMap, loadImageManifest } from './art';
import { ReviewPanel } from './review';
import { applyPart, newReviewState } from '../ai/review/state';
import type { ReviewState } from '../ai/review/types';
import type { AiClient } from '../net/ai-client';
import { confirmDialog } from './overlay';
import css from './styles.css';

/** NEURAL-BOT: the Hard bot's search settings (simulations per sub-choice). 96 = the training run's eval search. */
//   2026-11-30: default 32 -> 96. On fixed deals vs SearchAI (step 9,751; tools/train-eval.ts sims match): 32 sims 54%,
//   96 65%, 200 67%, 400 73%, 800 83% (only 800 vs 96 is statistically clear). In the browser one sim costs ~42 ms
//   (32 sims ~1.3 s, 96 ~4 s per sub-choice), so 200 / 400 / 800 take roughly 8 / 17 / 34 s a move.
export const NEURAL_SIMS: [number, string][] = [[16, 'Fast — 16 sims'], [32, 'Quick — 32 sims'], [96, 'Full — 96 sims (about 4 s a move)'],
  [200, 'Deep — 200 sims (about 8 s a move)'], [400, 'Deeper — 400 sims (about 17 s a move)'], [800, 'Strongest — 800 sims (slow: about 35 s a move)']];
export const NEURAL_SIMS_DEFAULT = 96;
/** NEURAL-BOT: soft (finish the decision without lookahead) / hard (rules bot moves) limits per decision for a sims setting.
 *  Above 96 sims the limits grow with the budget (96 sims = 12 s / 30 s), so a slow setting is slow rather than
 *  silently replaced by the rules bot. */
export function neuralBudget(sims: number): { neuralSoftMs: number; neuralHardMs: number } {
  if (sims > 96) return { neuralSoftMs: Math.round(sims * 125), neuralHardMs: Math.round(sims * 312.5) };
  return sims >= 96 ? { neuralSoftMs: 12000, neuralHardMs: 30000 } : sims >= 32 ? { neuralSoftMs: 5000, neuralHardMs: 15000 } : { neuralSoftMs: 3000, neuralHardMs: 10000 };
}

type Screen = 'home' | 'decks' | 'lobby' | 'game' | 'history' | 'sealed';

/** SITE-REVIEW: the review of one finished game against the trained net, and what is needed to start it again from one
 *  of its positions. `client`: the game's AI worker, kept until the review's numbers are done. */
export interface ReviewEntry {
  state: ReviewState; session: LocalSession | null; L: NonNullable<App['lastLocal']>;
  client: AiClient | null; stop: (() => void) | null;
}

const BRAND_SVG = `<svg class="brand-mark" viewBox="0 0 32 32" aria-hidden="true"><defs><linearGradient id="rfg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffd08a"/><stop offset="1" stop-color="#ff6a1f"/></linearGradient></defs><path d="M16 2 L29 16 L16 30 L3 16 Z" fill="none" stroke="url(#rfg)" stroke-width="2.4"/><path d="M17.5 7 L12 16.5 L16 16.5 L14.5 25 L20 14.5 L16 14.5 Z" fill="url(#rfg)"/></svg>`;

export class App {
  db!: CardDb;
  root: HTMLElement;
  screen: Screen = 'home';
  starters: SavedDeck[] = [];
  /** BOT-DECKS: the 20 built-in tournament decks (read-only, like starters) */
  tournaments: SavedDeck[] = [];
  /** NEURAL-BOT: the trained network's deck pool (built in) */
  netDecks: SavedDeck[] = [];
  board: Board | null = null;
  lobby: Lobby | null = null;
  session: GameSession | null = null;
  name: string;
  cid: string;
  sid = uid(10);
  roomAvailable = false;
  /** open-games list (user 2026-11-28) */
  dir: Directory | null = null;
  openGames: OpenGame[] = [];
  private gamesEl: HTMLElement | null = null;
  private gamesHead: HTMLElement | null = null;
  roomChecked = false;
  lastLocal: { mode: 'hotseat' | 'bot' | 'botvbot'; decks: [DeckList, DeckList]; names: [string, string]; match: MatchState; printings: (PrintMap | undefined)[]; ai: BotLevel[]; reroll?: () => void;
    /** HARD-LOG: deck names, and whether the bot (seat 1) plays a trained-net deck */
    deckNames?: [string, string]; botNetDeck?: boolean } | null = null;
  /** BOT-DECKS: bot's-deck choices (a deck id or RANDOM_TOURNAMENT, the default), remembered like other prefs */
  botDeck: string = store.get<string>('riftforge.botDeck', RANDOM_TOURNAMENT) || RANDOM_TOURNAMENT;
  botvbotDecks: string[] = (() => { const v = store.get<string[]>('riftforge.botDeck.botvbot', []); return [0, 1].map(i => (Array.isArray(v) && typeof v[i] === 'string' && v[i]) || RANDOM_TOURNAMENT); })();
  /** tests: random source for "Random tournament deck" */
  rnd: () => number = Math.random;
  /** user 2026-11-30: "remove the searchai and rules bot out of the client so people can only play against hard ai on the
   *  trained decks" — the only bot is Hard (the trained net), always on a trained-net deck. (The rules bot still answers a
   *  decision the net can't — model failure / timeout — so a game never stalls; it can't be chosen.) */
  botLevel: BotLevel = 'neural';
  botvbotLevels: BotLevel[] = ['neural', 'neural'];
  /** NEURAL-BOT: the Hard bot's search per sub-choice (simulations; 0 = the network's policy alone), remembered */
  neuralSims: number = (() => { const v = Number(store.get<number>('riftforge.neuralSims', NEURAL_SIMS_DEFAULT)); return NEURAL_SIMS.some(([n]) => n === v) ? v : NEURAL_SIMS_DEFAULT; })();
  /** tests: worker script of the search AI (null = main thread) */
  aiWorkerUrl: string | null = 'ai-worker.js';
  /** NEURAL-BOT: the Hard bot's thinking budget (shown while a Hard level is picked) */
  neuralSimsSelect(id: string, visible: () => boolean): { el: HTMLElement; refresh: () => void } {
    const sel = h('select', { id, 'data-testid': id, 'aria-label': 'Trained net search', style: { width: '100%' } },
      NEURAL_SIMS.map(([n, t]) => h('option', { value: String(n), selected: n === this.neuralSims }, t))) as HTMLSelectElement;
    sel.addEventListener('change', () => { this.neuralSims = Number(sel.value); store.set('riftforge.neuralSims', this.neuralSims); });
    const el = h('div', { class: 'col', style: { gap: '2px' } }, h('span', { class: 'faint', style: { fontSize: '12px' } }, 'Trained net search'), sel);
    const refresh = () => { el.style.display = visible() ? '' : 'none'; };
    refresh();
    return { el, refresh };
  }
  opts: MatchOptions = sanitizeOptions(store.get('riftforge.opts', DEFAULT_OPTIONS));
  setOpts(o: Partial<MatchOptions>) { this.opts = sanitizeOptions({ ...this.opts, ...o }); store.set('riftforge.opts', this.opts); }
  /** AUTO-AUDIT: personal preference — every payment opens the payment prompt (Auto-pay one click, or pick runes / Seals). */
  manualPay = store.get<boolean>('riftforge.manualPay', false) === true;
  /** tests: shorter auto-pass delay (default 600–1500 ms random) */
  autoPassDelay: [number, number] | undefined;
  payPrefRow(onChange?: (on: boolean) => void): HTMLElement {
    const cb = h('input', { type: 'checkbox', id: 'opt-manualpay', 'data-testid': 'opt-manualpay', checked: this.manualPay }) as HTMLInputElement;
    cb.addEventListener('change', () => { this.manualPay = cb.checked; store.set('riftforge.manualPay', this.manualPay); onChange?.(this.manualPay); });
    return h('label', { class: 'row', style: { gap: '6px' }, title: 'Off: costs are paid automatically (you can still tap runes yourself first — floating Energy/Power is spent first). On: every payment asks, with Auto-pay as the one-click default, so you can choose which runes to exhaust or recycle.' },
      cb, 'Choose runes when paying');
  }

  /** AUTO-PASS: personal preference — pass priority / focus for me when I have no legal plays (default), or stop at every window. */
  autoPass = false; // AUTO-PASS disabled (user request): no setting shown
  passPrefRow(onChange?: (on: boolean) => void): HTMLElement {
    const sel = h('select', { id: 'opt-autopass', 'data-testid': 'opt-autopass', 'aria-label': 'Priority windows' },
      h('option', { value: 'auto', selected: this.autoPass }, 'Auto-pass when I have no legal plays'),
      h('option', { value: 'stop', selected: !this.autoPass }, 'Stop at every window')) as HTMLSelectElement;
    sel.addEventListener('change', () => { this.autoPass = sel.value === 'auto'; store.set('riftforge.autoPass', this.autoPass); onChange?.(this.autoPass); });
    return h('label', { class: 'row', style: { gap: '6px' }, title: 'When the opponent plays something (or you have focus in a showdown) and you could only pass — no Reaction/Action card or ability you can afford — your pass is made for you after a short random pause, and you see "Auto-passed". Tapping runes alone does not count. Your own turn is never ended for you. "Stop at every window" always asks. (An observant opponent may still guess from the pause that you had nothing.)' },
      sel);
  }

  constructor(root: HTMLElement) {
    this.root = root;
    this.name = store.get('riftforge.name', '') || 'Player ' + Math.floor(100 + Math.random() * 900);
    // Client id is per browser tab (sessionStorage survives reloads, so a reloaded tab can rejoin its seat).
    let cid = '';
    try { cid = sessionStorage.getItem('riftforge.cid') ?? ''; if (!cid) { cid = uid(12); sessionStorage.setItem('riftforge.cid', cid); } } catch { cid = uid(12); }
    this.cid = cid;
    applyTheme(store.get<'dark' | 'light' | ''>('riftforge.theme', ''));
  }

  async start() {
    this.root.append(h('div', { class: 'screen' }, h('div', { class: 'hero' }, h('h1', null, 'Riftforge'), h('p', null, 'Loading cards…'))));
    [this.db] = await Promise.all([loadCardDb(), loadImageManifest()]);
    this.starters = [];   // user 2026-11-28: starter decks removed (tournament decks + your own)
    // user 2026-11-30: "remove the bologna decks" — the 20 Demacia League Bologna lists are no longer offered anywhere in
    // the client (decks: the 4 trained-net decks, your own and sealed ones). tournamentDecks() stays for tools/tests.
    this.tournaments = [];
    this.netDecks = netDecks();
    getRoom().then(r => {
      this.roomAvailable = !!r; this.roomChecked = true; if (this.screen === 'home') this.render();
      if (r) { this.dir = new Directory({ cid: this.cid, name: this.name }); void this.dir.start().then(() => this.dir!.subscribe(g => { this.openGames = g; this.renderGames(); })); }
    });
    const hash = location.hash.slice(1);
    if (hash.startsWith('gallery')) { openGallery(this, hash.slice('gallery-'.length) || undefined); return; }
    // Auto-rejoin an online room this tab was in before a reload (guest rejoins its seat; host resumes the game).
    const cur = (() => { try { return JSON.parse(sessionStorage.getItem('riftforge.room') ?? 'null') as { code: string; role: 'host' | 'guest'; at: number } | null; } catch { return null; } })();
    if (cur && Date.now() - cur.at < 3 * 3600_000 && !hash) {
      const room = await getRoom();
      if (room) { await this.openLobby(cur.code, cur.role, true); return; }
    }
    const auto = /^autoplay-(botvbot|bot|hotseat)(?:-(\d+))?$/.exec(hash);
    if (auto) { this.startLocal(auto[1] as 'botvbot' | 'bot' | 'hotseat', Number(auto[2] ?? 30), true); return; }
    this.render();
  }

  makeStarters(): SavedDeck[] {
    // Main-deck size: try 39 (+ champion = 40); if the engine wants 40 in main, use that.
    let st = starterDecks(this.db, 39);
    if (st.length && !validateDeck(st[0].deck, this.db.byId).ok) {
      const alt = starterDecks(this.db, 40);
      if (alt.length && validateDeck(alt[0].deck, this.db.byId).ok) st = alt;
    }
    return st;
  }

  allDecks(): SavedDeck[] { return [...this.starters, ...this.tournaments, ...this.netDecks, ...loadDecks()]; }
  /** built-in decks never change: validate them once */
  legalMemo = new WeakMap<DeckList, boolean>();
  isLegal(d: SavedDeck): boolean {
    if (!d.starter) return validateDeck(d.deck, this.db.byId).ok;
    let ok = this.legalMemo.get(d.deck);
    if (ok === undefined) { ok = validateDeck(d.deck, this.db.byId).ok; this.legalMemo.set(d.deck, ok); }
    return ok;
  }
  legalDecks(): SavedDeck[] { return this.allDecks().filter(d => this.isLegal(d)); }
  /** BOT-DECKS: the AI plan (registry lookup by legend) a deck would get, or null */
  planOf(d: SavedDeck | undefined): string | null { return d ? aiPlanFor(d.deck, this.db.byId) : null; }

  go(s: Screen) { this.screen = s; this.render(); }

  nav(): HTMLElement {
    return h('nav', { class: 'topnav' },
      h('a', { class: 'brand', href: '#', onClick: (e: Event) => { e.preventDefault(); this.leaveAll(); this.go('home'); }, html: `${BRAND_SVG}<span>Riftforge</span>` }),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn small ghost', onClick: () => { this.leaveAll(); this.go('decks'); } }, 'Decks'),
      h('button', { class: 'btn small ghost', 'data-testid': 'nav-history', onClick: () => { this.leaveAll(); this.go('history'); } }, 'Game logs'),
      themeToggle(false));
  }

  render() {
    if (this.screen === 'game') return;
    clear(this.root);
    this.root.append(this.nav());
    const scr = h('main', { class: 'screen' });
    this.root.append(scr);
    if (this.screen === 'home') this.home(scr);
    else if (this.screen === 'decks') new DeckBuilder(scr, this.db, [...this.starters, ...this.tournaments, ...this.netDecks], () => { /* decks changed */ }, () => null, d => this.openSealed(d as SealedDeck));
    else if (this.screen === 'lobby') this.lobbyScreen(scr);
    else if (this.screen === 'history') historyScreen(scr);
    else if (this.screen === 'sealed') sealedScreen(scr, this.db, this.sealedOpts ?? {});
  }
  /** SEALED: open the pack/builder screen; from a lobby, saving picks the deck and returns there. */
  sealedOpts: Parameters<typeof sealedScreen>[2] | null = null;
  openSealed(deck?: SealedDeck) {
    const fromLobby = !!this.lobby && this.screen === 'lobby';
    this.sealedOpts = {
      deck,
      doneLabel: fromLobby ? 'Save & use in this lobby' : 'Save deck',
      onCancel: () => this.go(fromLobby ? 'lobby' : 'home'),
      onDone: d => {
        this.legalMemo = new WeakMap();
        store.set('riftforge.deck.deck-me', d.id);
        if (fromLobby && this.lobby) { this.lobby.setDeck(d.deck, d.name, d.printings); this.go('lobby'); }
        else this.go('home');
      },
    };
    this.go('sealed');
  }

  /** Deck <option>s grouped: starters, tournament decks (AI-trained), the player's own decks; decks whose legend has an
   *  AI game plan are marked "AI plan" (data-plan). BOT-DECKS */
  deckOptions(decks: SavedDeck[]): HTMLElement[] {
    const opt = (d: SavedDeck) => h('option', { value: d.id }, d.name);   // (no "AI plan" marks: the search AI is gone, 2026-11-30)
    const groups: [string, SavedDeck[]][] = [['Starter decks', decks.filter(d => d.starter && !d.tournament && !d.netPool)],
      ['Tournament decks (AI-trained)', decks.filter(d => d.tournament)], ['Trained-net decks', decks.filter(d => d.netPool)], ['My decks', decks.filter(d => !d.starter && !d.tournament)]];
    return groups.filter(([, ds]) => ds.length).map(([label, ds]) => h('optgroup', { label, 'data-group': label }, ds.map(opt)));
  }
  deckSelect(id: string, label: string, pref?: string): HTMLSelectElement {
    const decks = this.legalDecks();
    const sel = h('select', { id, 'data-testid': id, 'aria-label': label, style: { width: '100%' } }, this.deckOptions(decks)) as HTMLSelectElement;
    const saved = store.get<string>('riftforge.deck.' + id, pref ?? '');
    if (decks.some(d => d.id === saved)) sel.value = saved; else if (pref && decks.some(d => d.id === pref)) sel.value = pref; else if (decks[0]) sel.value = decks[0].id;
    sel.addEventListener('change', () => store.set('riftforge.deck.' + id, sel.value));
    return sel;
  }
  /** The bot's deck: "Random trained-net deck" (default, one of the decks the net learned with, chosen per game) or one of
   *  those decks (user 2026-11-30: the bot only plays the trained-net decks). */
  botDeckPicker(id: string, label: string, value: string, on: (v: string) => void): { el: HTMLElement; refresh: () => void } {
    const decks = this.botDecks();
    const sel = h('select', { id, 'data-testid': id, 'aria-label': label, style: { width: '100%' } },
      h('option', { value: RANDOM_TOURNAMENT }, 'Random trained-net deck'), this.deckOptions(decks)) as HTMLSelectElement;
    sel.value = value === RANDOM_TOURNAMENT || decks.some(d => d.id === value) ? value : RANDOM_TOURNAMENT;
    const note = h('div', { class: 'faint', 'data-testid': id + '-note', style: { fontSize: '12px' } });
    const refresh = () => { note.textContent = sel.value === RANDOM_TOURNAMENT ? `One of the ${decks.length} decks the trained net learned with, picked each game` : ''; note.style.display = note.textContent ? '' : 'none'; };
    sel.addEventListener('change', () => { on(sel.value); refresh(); });
    refresh();
    return { el: h('div', { class: 'col', style: { gap: '2px' } }, sel, note), refresh };
  }
  /** the decks the bot may play: the trained-net decks (legal ones) */
  botDecks(): SavedDeck[] { const legal = new Set(this.legalDecks().map(d => d.id)); return this.netDecks.filter(d => legal.has(d.id)); }
  /** a bot's-deck choice resolved to a trained-net deck (RANDOM_TOURNAMENT, or a stored choice that isn't one: a fresh pick) */
  resolveBotDeck(choice: string): SavedDeck | undefined {
    const decks = this.botDecks();
    return decks.find(d => d.id === choice) ?? pickBotDeck(RANDOM_TOURNAMENT, decks, () => true, this.rnd, true);
  }
  deckById(id: string) { return this.allDecks().find(d => d.id === id); }

  optionsRow(editable: boolean, o: MatchOptions, set: (p: Partial<MatchOptions>) => void): HTMLElement {
    const sel = (label: string, id: string, value: string, opts: [string, string][], on: (v: string) => void) => {
      const el = h('select', { id, 'aria-label': label, disabled: !editable }, opts.map(([v, t]) => h('option', { value: v, selected: v === value }, t))) as HTMLSelectElement;
      el.addEventListener('change', () => on(el.value));
      return h('label', { class: 'row', style: { gap: '6px' } }, label, el);
    };
    const ban = h('input', { type: 'checkbox', id: 'opt-banlist', checked: o.enforceBanlist, disabled: !editable }) as HTMLInputElement;
    ban.addEventListener('change', () => set({ enforceBanlist: ban.checked }));
    return h('div', { class: 'row', 'data-testid': 'options', style: { gap: '14px' } },
      sel('Battlefields', 'opt-bf', o.battlefieldSelection, [['choose', 'Each player chooses'], ['random', 'Random']], v => set({ battlefieldSelection: v as MatchOptions['battlefieldSelection'] })),
      sel('Match', 'opt-bo', String(o.bestOf), [['1', 'Best of 1'], ['3', 'Best of 3']], v => set({ bestOf: v === '3' ? 3 : 1 })),
      h('label', { class: 'row', style: { gap: '6px' } }, ban, 'Enforce banlist'));
  }

  home(scr: HTMLElement) {
    const decks = this.legalDecks();
    const nameIn = h('input', { type: 'text', value: this.name, maxlength: 24, 'aria-label': 'Your name', style: { width: '12em' } }) as HTMLInputElement;
    nameIn.addEventListener('change', () => { this.name = nameIn.value.trim().slice(0, 24) || this.name; store.set('riftforge.name', this.name); this.dir?.setName(this.name); });
    const myDeck = this.deckSelect('deck-me', 'Your deck');
    const p2Deck = this.deckSelect('deck-p2', 'Player 2 deck', decks[1]?.id);
    const botDeck = this.botDeckPicker('bot-deck', "Bot's deck", this.botDeck, v => { this.botDeck = v; store.set('riftforge.botDeck', v); });
    const bvbDecks = [0, 1].map(i => this.botDeckPicker(`botvbot-deck-${i}`, `Bot ${i ? 'Cinder' : 'Ember'} deck`, this.botvbotDecks[i],
      v => { this.botvbotDecks[i] = v; store.set('riftforge.botDeck.botvbot', this.botvbotDecks); }));
    const botSims = this.neuralSimsSelect('bot-sims', () => true);
    const bvbSims = this.neuralSimsSelect('botvbot-sims', () => true);
    const codeIn = h('input', { type: 'text', class: 'code-input', placeholder: 'CODE', maxlength: 8, 'aria-label': 'Room code', 'data-testid': 'join-code' }) as HTMLInputElement;
    const rejoin = store.get<{ code: string; at: number } | null>('riftforge.lastRoom', null);
    append(scr, [
      h('div', { class: 'hero' }, h('h1', null, 'Riftforge'), h('p', null, 'A fully automated table for Riftbound. The rules engine handles everything; you make the decisions.')),
      !decks.length ? h('div', { class: 'panel err' }, 'No legal decks yet. Card data may be missing — open the deck builder to import one.') : null,
      h('div', { class: 'panel row', style: { justifyContent: 'center' } },
        h('label', { for: 'nm' }, 'Name'), nameIn,
        h('label', null, 'Your deck'), h('div', { style: { minWidth: '220px' } }, myDeck),
        h('button', { class: 'btn small', onClick: () => this.go('decks') }, 'Edit decks'),
        h('div', { style: { flexBasis: '100%', display: 'flex', justifyContent: 'center', gap: '14px', flexWrap: 'wrap' } }, this.optionsRow(true, this.opts, p => this.setOpts(p)), this.payPrefRow())),
      h('div', { class: 'grid-modes' },
        h('div', { class: 'panel mode-card' }, h('h3', null, 'Versus bot'), h('p', null, 'Practice against the trained net (Hard), playing one of the decks it learned with.'),
          h('label', { for: 'bot-deck' }, 'Bot’s deck'), botDeck.el,
          botSims.el,
          h('button', { class: 'btn primary', 'data-testid': 'play-bot', disabled: !decks.length, onClick: () => this.startLocal('bot') }, 'Play vs bot'),
          this.originReview ? h('button', { class: 'btn small', 'data-testid': 'home-review', onClick: () => this.openReview(this.originReview) }, 'Review of your last game') : null),
        h('div', { class: 'panel mode-card' }, h('h3', null, 'Online'), h('p', null, this.roomAvailable ? 'Host a game, or join one from the list.' : (this.roomChecked ? 'Online play isn’t available in this view. Open the page signed in to Claude, from a link the owner shared with you directly (not the public link), then reload.' : 'Connecting to online play…')),
          h('button', { class: 'btn primary', 'data-testid': 'create-room', disabled: !this.roomAvailable || !decks.length, onClick: () => this.openLobby(randomCode(), 'host') }, 'Host a game'),
          this.roomAvailable ? (this.gamesHead = h('div', { class: 'open-games-head' }, 'Open games')) : null,
          this.roomAvailable ? (this.gamesEl = h('div', { class: 'open-games', 'data-testid': 'open-games', 'aria-live': 'polite' })) : null,
          h('div', { class: 'join-code' }, h('div', { class: 'faint' }, 'Or join with a code'),
            h('div', { class: 'row' }, codeIn, h('button', { class: 'btn', 'data-testid': 'join-room', disabled: !this.roomAvailable, onClick: () => { const c = normCode(codeIn.value); if (c.length < 4) { toast('Enter the room code.', 'bad'); return; } this.openLobby(c, 'guest'); } }, 'Join'))),
          rejoin && Date.now() - rejoin.at < 3 * 3600_000 && this.roomAvailable ? h('button', { class: 'btn small', onClick: () => this.openLobby(rejoin.code, 'guest') }, `Rejoin room ${rejoin.code}`) : null),
        h('div', { class: 'panel mode-card' }, h('h3', null, 'Sealed'),
          h('p', null, `Pick a set, open ${PACKS} of its booster packs and build a 25+ card deck from them. Saved sealed decks appear in your deck list, so you can play them vs the bot or online again later. In an online lobby, "Open packs" lets both players open their own.`),
          h('div', { class: 'row', style: { gap: '8px' } }, h('label', { for: 'sealed-set' }, 'Set'), (() => { const sel = sealedSetSelect(this.db); sel.id = 'sealed-set'; return sel; })(),
            h('button', { class: 'btn primary', 'data-testid': 'sealed-open', disabled: !this.db.list.some(c => c.set === sealedSet()), onClick: () => this.openSealed() }, `Open ${PACKS} packs`)),
          (() => { const sd = loadDecks().filter(isSealed) as SealedDeck[]; return sd.length ? h('div', { class: 'col', style: { gap: '4px' } }, h('span', { class: 'faint' }, 'Your sealed decks:'),
            sd.slice(0, 6).map(d => h('div', { class: 'row', style: { gap: '6px' } }, h('span', { class: 'grow', style: { fontSize: '13px' } }, d.name), h('button', { class: 'btn small', onClick: () => this.openSealed(d) }, 'Edit')))) : null; })()),
        h('div', { class: 'panel mode-card' }, h('h3', null, 'Play both sides'), h('p', null, 'Hotseat: you make every decision for both players. Great for learning and testing.'),
          h('label', { for: 'deck-p2' }, 'Player 2 deck (Player 1 uses your deck)'), p2Deck,
          h('button', { class: 'btn', 'data-testid': 'play-hotseat', disabled: !decks.length, onClick: () => this.startLocal('hotseat') }, 'Start hotseat'),
          [0, 1].map(i => h('div', { class: 'col', style: { gap: '4px' } },
            h('label', { class: 'row', style: { gap: '8px', flexWrap: 'nowrap' }, for: `botvbot-deck-${i}` }, h('span', { style: { minWidth: '4.2em' } }, i ? 'Cinder' : 'Ember'), 'Hard — trained net'),
            bvbDecks[i].el)),
          bvbSims.el,
          h('button', { class: 'btn small', 'data-testid': 'play-botvbot', disabled: !decks.length, onClick: () => this.startLocal('botvbot') }, 'Watch bot vs bot'))),
      h('p', { class: 'faint', style: { textAlign: 'center', marginTop: '24px', fontSize: '12px' } },
        `${this.db.list.length} cards loaded · engine: ${ENGINE_SOURCE} (${scriptCount()} card scripts) · Riftforge is a fan-made client; Riftbound is a trademark of Riot Games.`)]);
    this.renderGames();
  }

  /** fromHash (#autoplay-… dev/test hook, no home screen): the first two legal decks, as before BOT-DECKS. */
  startLocal(mode: 'hotseat' | 'bot' | 'botvbot', botDelay?: number, fromHash = false) {
    const decks = this.legalDecks();
    const picked = (id: string) => (document.getElementById(id) as HTMLSelectElement | null)?.value;
    const me = this.deckById(picked('deck-me') ?? '') ?? decks[0];
    // per seat: a fixed deck, or a bot's-deck choice (re-resolved for every new match when it is "Random tournament deck")
    const choice: (string | null)[] = fromHash ? [null, null] : mode === 'bot' ? [null, this.botDeck] : mode === 'botvbot' ? this.botvbotDecks.slice() : [null, null];
    const fixed: (SavedDeck | undefined)[] = fromHash ? [decks[0], decks[1] ?? decks[0]]
      : [mode === 'botvbot' ? undefined : me, mode === 'hotseat' ? this.deckById(picked('deck-p2') ?? '') ?? decks[1] ?? decks[0] : undefined];
    // the #autoplay-… dev/test hook (not on any menu) keeps the quick rules bot so whole games finish in the smoke tests
    const levels: BotLevel[] = fromHash ? ['rules', 'rules'] : mode === 'bot' ? ['rules', 'neural'] : mode === 'botvbot' ? ['neural', 'neural'] : ['rules', 'rules'];
    const resolve = () => [0, 1].map(i => choice[i] != null ? this.resolveBotDeck(choice[i]!) : fixed[i]);
    const [a, b] = resolve();
    if (!a || !b) { toast('No legal decks available.', 'bad'); return; }
    const names: [string, string] = mode === 'bot' ? [this.name, 'Forge Bot'] : mode === 'botvbot' ? ['Bot Ember', 'Bot Cinder'] : [this.name + ' (P1)', this.name + ' (P2)'];
    const ai: BotLevel[] = levels;
    const L: NonNullable<App['lastLocal']> = { mode, decks: [a.deck, b.deck], names, match: newMatch(this.opts.bestOf), printings: [a.printings, b.printings], ai, deckNames: [a.name, b.name], botNetDeck: !!b.netPool };
    const announce = (ds: (SavedDeck | undefined)[]) => {
      // decklists are public in our model (the human sees the bot's legend at game start anyway)
      const said = [0, 1].filter(i => choice[i] === RANDOM_TOURNAMENT).map(i => `${names[i]}: ${ds[i]?.name}`);
      if (said.length) toast(said.join(' · '));
    };
    if (choice.some(c => c === RANDOM_TOURNAMENT)) {
      L.reroll = () => { const ds = resolve(); if (!ds[0] || !ds[1]) return; L.decks = [ds[0].deck, ds[1].deck]; L.printings = [ds[0].printings, ds[1].printings]; L.deckNames = [ds[0].name, ds[1].name]; L.botNetDeck = !!ds[1].netPool; announce(ds); };
    }
    this.lastLocal = L;
    this.launchLocal(botDelay);
    announce([a, b]);
  }
  launchLocal(botDelay?: number, firstPlayer?: PlayerId) {
    const L = this.lastLocal!;
    const seed = Math.floor(Math.random() * 2 ** 31);
    let sess: LocalSession;
    try {
      const setup = withOptions({ seed, cardDb: this.db.byId, players: [{ name: L.names[0], deck: L.decks[0] }, { name: L.names[1], deck: L.decks[1] }] }, this.opts, firstPlayer);
      // human seats only (bot: seat 0, hotseat: both)
      if (this.manualPay && L.mode !== 'botvbot') setup.manualPay = [true, L.mode === 'hotseat'];
      sess = new LocalSession(setup, L.mode, { botDelay: botDelay ?? (L.mode === 'botvbot' ? 350 : 700), match: L.match, printings: L.printings, autoPass: [this.autoPass, this.autoPass], autoPassDelay: this.autoPassDelay, ai: L.ai, aiWorkerUrl: this.aiWorkerUrl,
        neuralSims: this.neuralSims, ...neuralBudget(this.neuralSims) });
    } catch (e) { toast('Could not start game: ' + (e as Error).message, 'bad'); console.error(e); return; }
    this.watchHardGame(sess, L);
    this.watchReview(sess, L);
    const next = (loser: PlayerId, goFirst: boolean) => {
      const m = sess.status.match; if (!m || matchOver(m)) return;
      L.match = nextGame(m);
      this.launchLocal(botDelay, (goFirst ? loser : 1 - loser) as PlayerId);
    };
    // Bots that lose a game choose to go first in the next one.
    sess.onStatus(st => {
      const m = st.match; const w = sess.state.winner;
      if (!m || m.bestOf === 1 || matchOver(m) || w === null) return;
      const loser = (1 - w) as PlayerId;
      if (L.mode === 'botvbot' || (L.mode === 'bot' && loser === 1)) setTimeout(() => { if (this.session === sess) next(loser, true); }, L.mode === 'botvbot' ? 1500 : 2500);
    });
    this.showGame(sess, () => { L.match = newMatch(this.opts.bestOf); L.reroll?.(); this.launchLocal(botDelay); }, next);
  }

  /** HARD-LOG: finishes (uploads) the current Hard game once: on its end, or 'abandoned' when the player leaves it. */
  private hardGameDone: ((status: 'finished' | 'abandoned') => void) | null = null;
  /** HARD-LOG: a human vs the Hard bot (trained net) playing a trained-net deck is uploaded to the site's database when it
   *  ends, or when the player leaves it after the first turn. Other games are not uploaded. */
  private watchHardGame(sess: LocalSession, L: NonNullable<App['lastLocal']>) {
    this.hardGameDone?.('abandoned');
    this.hardGameDone = null;
    if (L.mode !== 'bot' || L.ai[1] !== 'neural' || !L.botNetDeck) return;
    // SITE-REVIEW: a game started again from a reviewed position is practice with hindsight, not a game to log
    if (sess.gameRecord().resumed) return;
    const id = `${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}-${Math.random().toString(36).slice(2, 8)}`;
    const sims = this.neuralSims, player = this.name, deckNames = L.deckNames ?? ['', ''];
    let done = false;
    void netStep();
    const finish = (status: 'finished' | 'abandoned', closing = false) => {
      if (done) return;
      const g = sess.state;
      if (status === 'abandoned' && (g.winner !== null || g.turn < 2)) { done = true; return; }
      done = true; off(); window.removeEventListener('pagehide', onHide);
      if (this.hardGameDone === finish) this.hardGameDone = null;
      const doc = (step?: number) => gameDoc(id, sess.gameRecord(), g, { player, playerDeck: deckNames[0], botDeck: deckNames[1], sims, step }, status);
      if (closing) queueGame(doc(netStepNow()));       // the page is going away: upload on the next visit
      else void netStep().then(step => uploadGame(doc(step)));
    };
    const off = sess.onStatus(() => { if (sess.state.winner !== null) finish('finished'); });
    const onHide = () => finish('abandoned', true);
    window.addEventListener('pagehide', onHide);
    this.hardGameDone = finish;
  }

  // ---------- SITE-REVIEW: the review after a game against the trained net ----------
  /** the review of the game that ended last, and of the last game that was not started from a reviewed position */
  review: ReviewEntry | null = null;
  originReview: ReviewEntry | null = null;
  private panel: ReviewPanel | null = null;
  /** tests: the review's settings (default: src/ai/review/types.ts REVIEW_DEFAULTS) */
  reviewOpts: import('../ai/review/types').ReviewOptions = {};
  private isHard(sess: GameSession): sess is LocalSession { return sess instanceof LocalSession && sess.mode === 'bot' && sess.aiLevels[1] === 'neural'; }
  private watchReview(sess: LocalSession, L: NonNullable<App['lastLocal']>) {
    if (!this.isHard(sess)) return;
    let started = false;
    const off = sess.subscribe(() => {
      if (started || sess.state.winner === null) return;
      started = true;
      // after the session has finished its own step (the bot's last estimate is recorded after its move is applied)
      queueMicrotask(() => { off(); this.startReview(sess, L); });
    });
  }
  /** The game is over: the review takes the game's AI worker (model loaded) and computes in it. Nothing of this goes to a bot. */
  private startReview(sess: LocalSession, L: NonNullable<App['lastLocal']>) {
    const input = { record: sess.gameRecord(), you: 0 as PlayerId, estimates: sess.estimates.slice() };
    const state = newReviewState(input);
    const client = sess.releaseAi();
    const entry: ReviewEntry = { state, session: sess, L: { ...L }, client, stop: null };
    const redraw = () => { if (this.panel?.state === state) this.panel.update(); };
    if (!client || client.mode === 'off') { state.status = 'error'; state.error = 'the trained net was not running in this game'; client?.close(); entry.client = null; }
    else entry.stop = client.review(input, this.reviewOpts, part => {
      applyPart(state, part);
      if (part.part === 'done') { entry.stop = null; entry.client?.close(); entry.client = null; }
      redraw();
    });
    const old = [this.review, input.record.resumed ? null : this.originReview];
    this.review = entry;
    if (!input.record.resumed) this.originReview = entry;
    for (const e of old) if (e && e !== this.review && e !== this.originReview) this.dropReview(e);
    redraw();
  }
  private haltReview(e: ReviewEntry) {
    e.stop?.(); e.stop = null; e.client?.close(); e.client = null;
    if (e.state.status === 'running') e.state.status = e.state.timeline ? 'stopped' : 'error';
  }
  private dropReview(e: ReviewEntry) { this.haltReview(e); if (this.panel?.state === e.state) this.panel.close(); }
  reviewFor(sess: GameSession | null): ReviewEntry | null { return [this.review, this.originReview].find(e => !!e && e.session === sess) ?? null; }
  openReview(e: ReviewEntry | null) {
    if (!e) { toast('The review is not ready yet.'); return; }
    this.panel?.close();
    const origin = this.originReview && this.originReview !== e ? this.originReview : null;
    this.panel = new ReviewPanel(e.state, this.db.byId, { replay: at => { void this.replayFrom(e, at); }, openOrigin: origin ? () => this.openReview(origin) : undefined }, () => { this.panel = null; });
    this.panel.open();
  }
  /** "Play it again from here": the same game (same setup, so every hidden card where it was) up to action `at`, then
   *  you against a fresh bot that is given this seat's view only, as in any game. */
  async replayFrom(e: ReviewEntry, at: number) {
    const rec = e.state.input.record;
    if (!(at >= 0 && at <= rec.actions.length)) return;
    const cur = this.session;
    if (cur instanceof LocalSession && cur.state.winner === null && cur !== e.session
      && !(await confirmDialog('Leave the game in progress?', 'Starting again from this position ends the game you are playing now.', 'Start from here'))) return;
    this.panel?.close();
    // with no worker the review runs on the page's own thread: stop what is left of it so it does not slow the game
    for (const x of [this.review, this.originReview]) if (x?.client?.mode === 'main') this.haltReview(x);
    const L: NonNullable<App['lastLocal']> = { ...e.L, match: newMatch(1) };
    let sess: LocalSession;
    try {
      sess = new LocalSession({ ...rec.setup, cardDb: this.db.byId }, 'bot', { botDelay: 700, match: L.match, printings: L.printings, autoPass: [this.autoPass, this.autoPass], autoPassDelay: this.autoPassDelay,
        ai: L.ai, aiWorkerUrl: this.aiWorkerUrl, neuralSims: this.neuralSims, ...neuralBudget(this.neuralSims),
        resume: { actions: rec.actions.slice(0, at), estimates: e.state.input.estimates.filter(x => x.at < at) } });
    } catch (err) { toast('Could not start from that position: ' + (err as Error).message, 'bad'); console.error(err); return; }
    this.lastLocal = L;
    this.watchHardGame(sess, L);
    this.watchReview(sess, L);
    this.showGame(sess, () => { L.match = newMatch(this.opts.bestOf); L.reroll?.(); this.launchLocal(); });
    toast(`Playing again from turn ${sess.state.turn}. The hidden cards are where they were.`);
  }

  showGame(sess: GameSession, rematch?: () => void, onNextGame?: (loser: PlayerId, goFirst: boolean) => void) {
    this.session = sess;
    this.screen = 'game';
    clear(this.root);
    this.board?.destroy();
    const hard = this.isHard(sess);
    const menuItems = () => {
      const items: { label: string; onClick: () => void }[] = [];
      const mine = this.reviewFor(sess);
      if (mine) items.push({ label: 'Review this game', onClick: () => this.openReview(mine) });
      const first = this.originReview;
      if (first && first !== mine) items.push({ label: hard && (sess as LocalSession).gameRecord().resumed ? 'Review of the first game' : 'Review of the last game', onClick: () => this.openReview(first) });
      return items;
    };
    this.board = new Board(this.root, sess, this.db, { record: true, onExit: () => { this.leaveAll(); this.go('home'); }, onRematch: rematch, onNextGame: onNextGame ?? (this.lobby ? (l, f) => this.lobby?.chooseNext(l, f) : undefined),
      onReview: hard ? () => this.openReview(this.reviewFor(sess)) : undefined, menuItems });
    (globalThis as Record<string, unknown>).__riftforge = { app: this, board: this.board, session: sess, lobby: this.lobby, botFromView: (v: PlayerView) => chooseBotAction(v) };
  }

  leaveAll() {
    this.panel?.close();
    this.hardGameDone?.('abandoned');
    this.dir?.advertise(null);
    try { sessionStorage.removeItem('riftforge.room'); } catch { /* ignore */ }
    clearHostSave();
    this.board?.destroy(); this.board = null;
    this.session?.close(); this.session = null;
    this.lobby?.leave(); this.lobby = null;
  }

  // ---------- online ----------
  lobbyState: LobbyState | null = null;
  async openLobby(code: string, role: 'host' | 'guest', resume = false) {
    const save = role === 'host' && resume ? loadHostSave() : null;
    this.leaveAll();
    const lobby = await Lobby.open(code, role, { cid: this.cid, sid: this.sid, name: this.name }, this.db.byId);
    if (!lobby) { toast('Online play is not available on this page.', 'bad'); return; }
    this.lobby = lobby;
    store.set('riftforge.lastRoom', { code: lobby.state.code, at: Date.now() });
    try { sessionStorage.setItem('riftforge.room', JSON.stringify({ code: lobby.state.code, role, at: Date.now() })); } catch { /* ignore */ }
    lobby.onStarted(sess => this.showGame(sess));
    if (role === 'host') lobby.setOptions(this.opts);
    if (role === 'host' && resume) {
      if (save && save.code === lobby.state.code && Date.now() - save.at < 3 * 3600_000) {
        this.screen = 'lobby';
        lobby.subscribe(s => { this.lobbyState = s; });
        if (lobby.resumeHost(save)) { toast('Resumed your hosted game.'); return; }
      }
    }
    lobby.subscribe(s => { this.lobbyState = s; this.advertise(s); if (this.screen === 'lobby') this.render(); });
    (globalThis as Record<string, unknown>).__riftforge = { app: this, lobby };
    const d = this.deckById(store.get<string>('riftforge.deck.deck-me', '')) ?? this.legalDecks()[0];
    lobby.setManualPay(this.manualPay);
    lobby.setAutoPass(this.autoPass);
    if (d) lobby.setDeck(d.deck, d.name, d.printings);
    this.go('lobby');
  }

  /** The open-games list on the home screen (kept in place: the rest of the screen isn't re-rendered). */
  renderGames() {
    const el = this.gamesEl; if (!el || !el.isConnected) return;
    clear(el);
    // how many people have the page open (a quick check that the online lobby connects)
    if (this.gamesHead) this.gamesHead.textContent = `Open games${this.dir ? ` · ${Math.max(1, this.dir.peerCount)} online here` : ''}`;
    if (!this.openGames.length) { el.append(h('div', { class: 'muted og-empty' }, 'No open games right now — host one and it shows up here for everyone.')); return; }
    for (const g of this.openGames.slice(0, 12)) {
      el.append(h('div', { class: 'og-row', 'data-testid': 'open-game' },
        h('div', { class: 'og-info' }, h('div', { class: 'og-name' }, g.name), h('div', { class: 'og-sub muted' }, [g.deck, g.bestOf === 3 ? 'Best of 3' : 'Best of 1'].filter(Boolean).join(' · '))),
        h('button', { class: 'btn small primary', 'data-testid': 'join-open-game', onClick: () => this.openLobby(g.code, 'guest') }, 'Join')));
    }
  }
  /** Host: list my room while it waits for an opponent; take it off once someone joined or the game started. */
  advertise(s: LobbyState) {
    if (!this.dir) return;
    if (s.role !== 'host' || s.started || s.seats.length >= 2) { this.dir.advertise(null); return; }
    const me = s.seats.find(x => x.cid === this.cid);
    this.dir.advertise({ code: s.code, deck: me?.deckName, bestOf: s.opts?.bestOf });
  }

  lobbyScreen(scr: HTMLElement) {
    const l = this.lobby; const s = this.lobbyState;
    if (!l || !s) { scr.append(h('p', null, 'No lobby.')); return; }
    const mySeat = s.seats.find(x => x.cid === this.cid);
    const deckSel = this.deckSelect('deck-me', 'Your deck');
    deckSel.addEventListener('change', () => { const d = this.deckById(deckSel.value); if (d) { l.setDeck(d.deck, d.name, d.printings); } });
    const copyCode = () => navigator.clipboard?.writeText(s.code).then(() => toast('Room code copied.'), () => toast('Copy blocked — share the code shown.', 'bad'));
    const ready = !!mySeat?.ready;
    append(scr, [h('div', { class: 'panel col', style: { maxWidth: '640px', margin: '20px auto' }, 'data-testid': 'lobby' },
      h('div', { class: 'row', style: { justifyContent: 'space-between' } },
        h('div', null, h('div', { class: 'muted' }, s.role === 'host' ? 'Your room — share this code' : 'Room'), h('div', { class: 'room-code', 'data-testid': 'room-code' }, s.code)),
        h('button', { class: 'btn small', onClick: copyCode }, 'Copy code')),
      s.error ? h('div', { class: 'err', role: 'alert' }, s.error) : null,
      s.debug ? h('div', { class: 'muted', style: { fontSize: '11px' }, 'data-testid': 'net-debug' }, s.debug) : null,   // NET-FIX
      s.role === 'guest' && !s.joined && !s.error ? h('div', { class: 'muted' }, 'Looking for the host…') : null,
      s.role === 'guest' && s.joined && !s.hostConnected ? h('div', { class: 'warn' }, 'Host connection lost — waiting…') : null,
      h('h3', { style: { margin: '6px 0 0' } }, 'Players'),
      h('div', { class: 'col' }, s.seats.map((seat, i) => h('div', { class: 'seat' },
        h('span', { class: ['dot', seat.connected !== false && 'on'] }),
        h('span', { class: 'name' }, seat.name), h('span', { class: 'pill' }, i === 0 ? 'Host' : 'Guest'), seat.cid === this.cid ? h('span', { class: 'pill' }, 'You') : null,
        h('span', { class: 'grow muted', style: { fontSize: '12px' } }, seat.deckName ?? ''),
        seat.deckOk === false ? h('span', { class: 'err' }, 'Deck not legal') : null,
        h('span', { class: seat.ready ? 'ok' : 'muted' }, seat.ready ? 'Ready' : 'Not ready'))),
        s.seats.length < 2 ? h('div', { class: 'seat muted' }, h('span', { class: 'dot' }), 'Waiting for an opponent to join…') : null),
      h('label', null, 'Your deck'), h('div', { class: 'row' }, h('div', { class: 'grow' }, deckSel),
        sealedSetSelect(this.db, () => this.render(), 'lobby-sealed-set'),
        h('button', { class: 'btn small', 'data-testid': 'lobby-sealed', disabled: s.started, title: `Sealed: open ${PACKS} ${setName(sealedSet())} packs and build a deck`, onClick: () => this.openSealed() }, `Open ${PACKS} ${setName(sealedSet())} packs (sealed)`)),
      h('h3', { style: { margin: '6px 0 0' } }, 'Options'),
      this.optionsRow(s.role === 'host' && !s.started, s.opts, p => { this.setOpts(p); l.setOptions(p); }),
      s.role === 'guest' ? h('div', { class: 'faint', style: { fontSize: '12px' } }, 'The host sets the options.') : null,
      h('div', { class: 'row', style: { gap: '14px', flexWrap: 'wrap' } }, this.payPrefRow(on => l.setManualPay(on))),
      h('div', { class: 'row', style: { justifyContent: 'flex-end' } },
        h('button', { class: 'btn', onClick: () => { this.leaveAll(); this.go('home'); } }, 'Leave'),
        h('button', { class: ['btn', !ready && 'primary'], 'data-testid': 'ready', disabled: s.started || (s.role === 'guest' && !s.joined), onClick: () => {
          const d = this.deckById(deckSel.value); if (d) l.setDeck(d.deck, d.name, d.printings); l.setReady(!ready);
        } }, ready ? 'Not ready' : 'Ready'),
        s.role === 'host' ? h('button', { class: 'btn primary', 'data-testid': 'start', disabled: !l.canStart(), onClick: () => { if (!l.startGame()) toast('Both players must be ready with legal decks.', 'bad'); } }, 'Start game') : null),
      s.started && !(this.session) ? h('div', { class: 'muted' }, 'Game in progress…') : null)]);
  }
}

export function boot() {
  (globalThis as Record<string, unknown>).__riftforgeInfo = { engine: ENGINE_SOURCE, scripts: scriptCount() };
  const style = document.createElement('style'); style.textContent = css; document.head.appendChild(style);
  const root = document.getElementById('app') ?? document.body.appendChild(h('div', { id: 'app' }));
  const app = new App(root);
  app.start().catch(e => { console.error(e); root.append(h('pre', { class: 'err' }, String(e?.stack ?? e))); });
  setTimeout(() => { void flushQueue(); }, 4000);   // HARD-LOG: games queued on an earlier visit
  window.addEventListener('error', e => console.error('[riftforge]', e.message));
  void modal; void HostSession; void deckSummary;
  return app;
}
void (0 as unknown as PlayerId);
