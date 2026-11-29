// PLAYTESTER online: BroadcastChannel stand-in so tests/fixtures/fake-room.js links pages of DIFFERENT browser contexts
// (host and guest are separate users). Posts go through a playwright binding to the node relay, which delivers them to
// the other pages of the game. fake-room.js on top still enforces the real room contract (4 KiB rejection, 40/s budget,
// random drops via __rfDrop, latency / reordering, Promise emits, Message envelopes).
(() => {
  const chans = new Map();
  class RelayChannel {
    constructor(name) { this.name = name; this.onmessage = null; let s = chans.get(name); if (!s) chans.set(name, s = new Set()); s.add(this); }
    postMessage(m) { try { window.__ptBCSend(this.name, JSON.stringify(m)); } catch { /* binding not ready */ } }
    close() { chans.get(this.name)?.delete(this); }
  }
  window.__ptBCDeliver = (name, text) => { const m = JSON.parse(text); for (const c of chans.get(name) ?? []) try { c.onmessage?.({ data: m }); } catch (e) { console.error(e); } };
  window.BroadcastChannel = RelayChannel;
})();
