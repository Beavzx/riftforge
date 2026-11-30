// Sound effects, synthesized with Web Audio (no audio files: nothing to download, nothing borrowed from other sites).
// user 2026-11-28: "sound effects". Sounds come from comparing consecutive views, so they work the same for the host, an
// online guest (who gets views but no engine events) and vs-bot games, and they only react to what that player can see.
import type { PlayerView } from '../engine/types';
import { store } from './dom';

export type Sfx = 'play' | 'spell' | 'draw' | 'tap' | 'hit' | 'kill' | 'score' | 'turn' | 'conquer' | 'win' | 'lose' | 'roll' | 'roll-land' | 'click' | 'move' | 'hold' | 'recycle' | 'hover' | 'baron';

const KEY = 'riftforge.sfx';
let enabled = store.get<boolean>(KEY, true) !== false;
let volume = (() => { const v = Number(store.get<number>(KEY + '.vol', 0.55)); return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.55; })();
let ctx: AudioContext | null = null;
let master: GainNode | null = null;

export function sfxEnabled(): boolean { return enabled; }
export function setSfxEnabled(on: boolean): void { enabled = on; store.set(KEY, on); if (on) playSfx('click'); }
export function sfxVolume(): number { return volume; }
export function setSfxVolume(v: number): void { volume = Math.max(0, Math.min(1, v)); store.set(KEY + '.vol', volume); if (master) master.gain.value = volume; }

function ac(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const AC = (window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AC) return null;
  if (!ctx) { try { ctx = new AC(); master = ctx.createGain(); master.gain.value = volume; master.connect(ctx.destination); void loadCustom(ctx); } catch { return null; } }
  if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
  return ctx;
}
// browsers only start audio after a user gesture
if (typeof window !== 'undefined') for (const ev of ['pointerdown', 'keydown']) window.addEventListener(ev, () => { if (enabled) ac(); }, { once: true, capture: true });

function tone(c: BaseAudioContext, o: { f: number; f2?: number; t?: number; dur: number; type?: OscillatorType; vol?: number; attack?: number }) {
  const t0 = c.currentTime + (o.t ?? 0);
  const osc = c.createOscillator(), g = c.createGain();
  osc.type = o.type ?? 'sine';
  osc.frequency.setValueAtTime(o.f, t0);
  if (o.f2) osc.frequency.exponentialRampToValueAtTime(o.f2, t0 + o.dur);
  const v = o.vol ?? 0.3, a = o.attack ?? 0.005;
  g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(v, t0 + a); g.gain.exponentialRampToValueAtTime(0.0001, t0 + o.dur);
  osc.connect(g); g.connect(OUT ?? master!); osc.start(t0); osc.stop(t0 + o.dur + 0.02);
}
function noise(c: BaseAudioContext, o: { t?: number; dur: number; vol?: number; lp?: number; hp?: number }) {
  const t0 = c.currentTime + (o.t ?? 0);
  const n = Math.max(1, Math.floor(c.sampleRate * o.dur));
  const buf = c.createBuffer(1, n, c.sampleRate); const d = buf.getChannelData(0);
  for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / n);
  const src = c.createBufferSource(); src.buffer = buf;
  let node: AudioNode = src;
  if (o.lp) { const f = c.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = o.lp; node.connect(f); node = f; }
  if (o.hp) { const f = c.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = o.hp; node.connect(f); node = f; }
  const g = c.createGain(); g.gain.setValueAtTime(o.vol ?? 0.25, t0); g.gain.exponentialRampToValueAtTime(0.0001, t0 + o.dur);
  node.connect(g); g.connect(OUT ?? master!); src.start(t0); src.stop(t0 + o.dur + 0.02);
}

const last: Partial<Record<Sfx, number>> = {};
let OUT: AudioNode | null = null;          // render target while exporting (OfflineAudioContext)

/** What each sound is for (the export list for custom sounds). */
export const SFX_INFO: Record<Sfx, string> = {
  play: 'A unit or gear enters the board (yours or the opponent\'s)',
  spell: 'A spell or ability goes on the chain',
  draw: 'A card is drawn (when nothing louder happened)',
  tap: 'A rune is exhausted for Energy (when nothing louder happened)',
  hit: 'A unit takes damage',
  kill: 'A unit or gear leaves the board (killed, banished, recalled to trash)',
  move: 'Units move (when nothing louder happened)',
  score: 'A player scores a point',
  conquer: 'A battlefield changes control (without a point)',
  turn: 'Your turn starts',
  win: 'You win the game',
  lose: 'You lose the game',
  roll: 'The first-player dice tumbling',
  'roll-land': 'The first-player dice landing',
  click: 'Sound turned on (test blip)',
  hold: 'A point scored by holding a battlefield',
  recycle: 'A rune is recycled for Power',
  hover: 'Hovering a card in your hand',
  baron: 'Baron Nashor enters the board',
};
export const SFX_NAMES = Object.keys(SFX_INFO) as Sfx[];

/** Custom sound files (Zilorn's): sfx/<name>.mp3|ogg|wav listed in sfx/manifest.json replace the synthesized sound. */
const custom = new Map<Sfx, AudioBuffer>();
let customLoad: Promise<void> | null = null;
function loadCustom(c: AudioContext): Promise<void> {
  if (customLoad) return customLoad;
  customLoad = (async () => {
    try {
      const r = await fetch('sfx/manifest.json', { cache: 'no-cache' }); if (!r.ok) return;
      const m = await r.json() as Record<string, string>;
      await Promise.all(Object.entries(m).map(async ([name, file]) => {
        if (!SFX_NAMES.includes(name as Sfx) || typeof file !== 'string' || !/^[\w.-]+\.(mp3|ogg|wav|m4a|webm)$/i.test(file)) return;
        try { const b = await (await fetch('sfx/' + file)).arrayBuffer(); custom.set(name as Sfx, await c.decodeAudioData(b)); } catch { /* keep the synthesized one */ }
      }));
    } catch { /* no custom sounds */ }
  })();
  return customLoad;
}

function synth(c: BaseAudioContext, s: Sfx): void {
  switch (s) {
    case 'play': noise(c, { dur: 0.09, vol: 0.35, lp: 1400 }); tone(c, { f: 180, f2: 90, dur: 0.12, vol: 0.25 }); break;
    case 'spell': tone(c, { f: 520, f2: 1250, dur: 0.22, type: 'triangle', vol: 0.16 }); tone(c, { f: 780, f2: 1700, t: 0.05, dur: 0.2, type: 'sine', vol: 0.1 }); noise(c, { dur: 0.18, vol: 0.08, hp: 2500 }); break;
    case 'draw': noise(c, { dur: 0.12, vol: 0.18, hp: 1800, lp: 6000 }); break;
    case 'tap': tone(c, { f: 900, f2: 700, dur: 0.06, type: 'square', vol: 0.05 }); break;
    case 'hit': noise(c, { dur: 0.14, vol: 0.4, lp: 900 }); tone(c, { f: 140, f2: 60, dur: 0.16, type: 'sawtooth', vol: 0.12 }); break;
    case 'kill': noise(c, { dur: 0.35, vol: 0.35, lp: 700 }); tone(c, { f: 220, f2: 55, dur: 0.4, type: 'sawtooth', vol: 0.12 }); break;
    case 'move': noise(c, { dur: 0.16, vol: 0.12, lp: 2200, hp: 300 }); break;
    case 'score': [660, 880, 1320].forEach((f, i) => tone(c, { f, t: i * 0.08, dur: 0.25, type: 'triangle', vol: 0.18 })); break;
    case 'conquer': [392, 523, 659, 784].forEach((f, i) => tone(c, { f, t: i * 0.07, dur: 0.35, type: 'triangle', vol: 0.16 })); break;
    case 'turn': tone(c, { f: 587, dur: 0.18, type: 'sine', vol: 0.2 }); tone(c, { f: 880, t: 0.12, dur: 0.3, type: 'sine', vol: 0.2 }); break;
    case 'win': [523, 659, 784, 1047, 1319].forEach((f, i) => tone(c, { f, t: i * 0.11, dur: 0.5, type: 'triangle', vol: 0.18 })); break;
    case 'lose': [392, 330, 262, 196].forEach((f, i) => tone(c, { f, t: i * 0.16, dur: 0.5, type: 'sine', vol: 0.18 })); break;
    case 'roll': for (let i = 0; i < 9; i++) noise(c, { t: i * 0.09 + Math.random() * 0.03, dur: 0.05, vol: 0.22, hp: 900, lp: 5000 }); break;
    case 'roll-land': noise(c, { dur: 0.08, vol: 0.35, lp: 1800 }); tone(c, { f: 988, t: 0.06, dur: 0.3, type: 'triangle', vol: 0.15 }); break;
    case 'click': tone(c, { f: 1200, dur: 0.04, type: 'square', vol: 0.04 }); break;
    case 'hold': [660, 880].forEach((f, i) => tone(c, { f, t: i * 0.08, dur: 0.25, type: 'triangle', vol: 0.16 })); break;
    case 'recycle': noise(c, { dur: 0.16, vol: 0.18, hp: 1200, lp: 5000 }); tone(c, { f: 700, f2: 400, dur: 0.12, type: 'sine', vol: 0.06 }); break;
    case 'hover': tone(c, { f: 1500, dur: 0.03, type: 'sine', vol: 0.03 }); break;
    case 'baron': [196, 247, 294, 392].forEach((f, i) => tone(c, { f, t: i * 0.12, dur: 0.6, type: 'sawtooth', vol: 0.08 })); break;
  }
}

export function playSfx(s: Sfx): void {
  if (!enabled) return;
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  if ((last[s] ?? -1e9) > now - 60) return;          // a burst of the same sound plays once
  last[s] = now;
  const c = ac(); if (!c || !master) return;
  void loadCustom(c);
  const buf = custom.get(s);
  if (buf) { const src = c.createBufferSource(); src.buffer = buf; src.connect(master); src.start(); return; }
  synth(c, s);
}

/** Render one synthesized sound to WAV bytes (for sending the current set out to be replaced). */
export async function renderSfxWav(s: Sfx, seconds = 1.6, rate = 44100): Promise<Uint8Array> {
  const C = (globalThis as unknown as { OfflineAudioContext: typeof OfflineAudioContext }).OfflineAudioContext;
  const c = new C(1, Math.ceil(seconds * rate), rate);
  const g = c.createGain(); g.gain.value = 0.9; g.connect(c.destination);
  OUT = g; try { synth(c, s); } finally { OUT = null; }
  const buf = await c.startRendering();
  const d = buf.getChannelData(0);
  let end = d.length; while (end > 1 && Math.abs(d[end - 1]) < 1e-4) end--;   // trim the silent tail
  end = Math.min(d.length, end + Math.floor(rate * 0.05));
  const out = new DataView(new ArrayBuffer(44 + end * 2));
  const w = (o: number, t: string) => { for (let i = 0; i < t.length; i++) out.setUint8(o + i, t.charCodeAt(i)); };
  w(0, 'RIFF'); out.setUint32(4, 36 + end * 2, true); w(8, 'WAVE'); w(12, 'fmt '); out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 1, true);
  out.setUint32(24, rate, true); out.setUint32(28, rate * 2, true); out.setUint16(32, 2, true); out.setUint16(34, 16, true); w(36, 'data'); out.setUint32(40, end * 2, true);
  for (let i = 0; i < end; i++) out.setInt16(44 + i * 2, Math.max(-1, Math.min(1, d[i])) * 0x7fff, true);
  return new Uint8Array(out.buffer);
}

/** The sounds for a change of view, from what this player can see. */
export function sfxForViews(prev: PlayerView | null, next: PlayerView): Sfx[] {
  if (!prev || prev.you !== next.you) return [];
  const a = prev.state, b = next.state, me = next.you;
  if (b.actionCount === a.actionCount && b.turn === a.turn) return [];
  const out: Sfx[] = [];
  if (a.winner === null && b.winner !== null) return [b.winner === me ? 'win' : 'lose'];
  const onBoard = (s: typeof a, id: string) => { const z = s.objects[id]?.zone; return z === 'base' || z === 'battlefield' || z === 'facedown'; };
  let entered = 0, killed = 0, hit = 0, moved = 0, drew = 0, tapped = 0, recycled = 0, baron = false;
  for (const id in b.objects) {
    const o = b.objects[id], p = a.objects[id];
    if (onBoard(b, id) && !(p && onBoard(a, id))) { entered++; if (/^Baron Nashor$/i.test(b.cards[o.cardId]?.name ?? '')) baron = true; }
    if (p && p.zone === 'runePool' && o.zone !== 'runePool') recycled++;
    if (p && o.zone === p.zone && (o.damage ?? 0) > (p.damage ?? 0)) hit++;
    if (p && o.zone === 'runePool' && o.exhausted && !p.exhausted) tapped++;
    if (p && onBoard(a, id) && onBoard(b, id) && (o.zone !== p.zone || o.battlefieldIndex !== p.battlefieldIndex)) moved++;
  }
  for (const id in a.objects) if (onBoard(a, id) && (b.objects[id]?.zone === 'trash' || b.objects[id]?.zone === 'banishment' || !b.objects[id])) killed++;
  for (let i = 0; i < b.players.length; i++) if ((b.players[i].hand?.length ?? 0) > (a.players[i]?.hand?.length ?? 0) && b.turn > 0) drew++;
  const pts = b.players.some((pl, i) => pl.points > (a.players[i]?.points ?? 0));
  const ctrl = b.battlefields.some((bf, i) => bf.controller !== null && bf.controller !== a.battlefields[i]?.controller);
  if (baron) out.push('baron');
  else if (b.chain.length > a.chain.length) out.push('spell');
  else if (entered) out.push('play');
  if (killed) out.push('kill'); else if (hit) out.push('hit');
  if (pts) out.push(ctrl ? 'conquer' : b.phase === 'beginning' || a.phase === 'beginning' ? 'hold' : 'score'); else if (ctrl) out.push('conquer');
  if (recycled && !out.length) out.push('recycle');
  if (moved && !out.length) out.push('move');
  if (drew && !out.length) out.push('draw');
  if (tapped && !out.length) out.push('tap');
  if (b.activePlayer === me && (a.activePlayer !== me || b.turn !== a.turn) && b.turn > 0) out.push('turn');
  return out;
}

// export hook (tools/export-sfx.ts renders the current set to WAV)
if (typeof window !== 'undefined') (window as unknown as Record<string, unknown>).__rfSfx = { renderSfxWav, SFX_INFO, SFX_NAMES };
