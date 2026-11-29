// Fake `room` capability for tests: links pages of one browser context through BroadcastChannel.
// Injected with page.addInitScript before the app loads.
// NET-FIX: enforces the real room contract — emit(topic, data) returns a Promise and rejects with code invalid_argument
// when the data's JSON is over 4 KiB (UTF-8 bytes); emits + presence share a budget of 40/s (burst 80) per page and the
// excess is silently dropped; delivery is best-effort: random drops (window.__rfDrop, 0..1) and random latency up to
// window.__rfDelay ms (default 30, so messages reorder); handlers get a Message { topic, data, peer, isMe, sameTab } and
// the sender gets its own echo (isMe, sameTab). Counters in window.__rfStats.
(() => {
  const LIMIT = 4096, RATE = 40, BURST = 80;
  const stats = (window.__rfStats = { emits: 0, rejected: 0, budgetDropped: 0, dropped: 0, maxBytes: 0 });
  let tokens = BURST, last = Date.now();
  const take = () => {
    const now = Date.now(); tokens = Math.min(BURST, tokens + (now - last) * RATE / 1000); last = now;
    if (tokens < 1) return false; tokens -= 1; return true;
  };
  const utf8 = s => new TextEncoder().encode(s).length;
  const err = (code, msg) => Object.assign(new Error(code + ': ' + msg), { code });
  const tab = Math.random().toString(36).slice(2);
  function mkRoom(name) {
    const bc = new BroadcastChannel('fake-room:' + name);
    const handlers = new Map();
    const peerFns = new Set();
    const me = Math.random().toString(36).slice(2);
    let presence = null;
    const others = new Map();
    // the real contract: onPeers gets a PeersChange { peers, joined, left, updated }, each Peer { peer, isMe, sameTab, kind, guest, presence, updatedAt }
    const snapshot = () => { const list = [...others.entries()].map(([id, x]) => ({ peer: id, by: null, isMe: false, sameTab: false, kind: 'viewer', guest: false, presence: x.p, updatedAt: x.at }));
      list.push({ peer: me, by: null, isMe: true, sameTab: true, kind: 'viewer', guest: false, presence: presence || {}, updatedAt: Date.now() }); return list; };
    const notify = () => { const peers = snapshot(); peerFns.forEach(f => f({ peers, joined: [], left: [], updated: peers })); };
    const deliver = (topic, text, from, self) => {
      const delay = Math.floor(Math.random() * (window.__rfDelay ?? 30));
      setTimeout(() => (handlers.get(topic) || []).forEach(f => f({ topic, data: JSON.parse(text), peer: { id: from }, isMe: self, sameTab: self })), delay);
    };
    bc.onmessage = e => {
      const m = e.data;
      if (m.kind === 'msg') {
        if (Math.random() < (window.__rfDrop || 0)) { stats.dropped++; return; }
        deliver(m.topic, m.text, m.from, false);
      } else if (m.kind === 'presence') { others.set(m.from, { p: m.p, at: Date.now() }); notify(); }
      else if (m.kind === 'leave') { others.delete(m.from); notify(); }
    };
    setInterval(() => { if (presence && !window.__rfNoPresence) bc.postMessage({ kind: 'presence', from: me, p: presence }); for (const [k, v] of others) if (Date.now() - v.at > 5000) { others.delete(k); notify(); } }, 1000);
    return {
      emit(topic, data) {
        window.__rfSent = (window.__rfSent || 0) + 1; stats.emits++;
        let text;
        try { text = JSON.stringify(data); } catch { return Promise.reject(err('invalid_argument', 'not JSON')); }
        const bytes = utf8(text); stats.maxBytes = Math.max(stats.maxBytes, bytes);
        if (bytes > LIMIT) { stats.rejected++; return Promise.reject(err('invalid_argument', `data is ${bytes} bytes (max ${LIMIT})`)); }
        if (!take()) { stats.budgetDropped++; return Promise.resolve(); }
        deliver(topic, text, tab, true);    // own echo
        bc.postMessage({ kind: 'msg', topic, text, from: tab });
        return new Promise(res => setTimeout(res, 1));
      },
      on(topic, fn) { if (!handlers.has(topic)) handlers.set(topic, []); handlers.get(topic).push(fn); },
      presence(p) {
        if (utf8(JSON.stringify({ ...(presence || {}), ...p })) > LIMIT) return Promise.reject(err('invalid_argument', 'presence too large'));
        if (!take()) { stats.budgetDropped++; return Promise.resolve(); }
        presence = { ...(presence || {}), ...p }; for (const k of Object.keys(p)) if (p[k] === null) delete presence[k];   // merge, null removes
        if (!window.__rfNoPresence) bc.postMessage({ kind: 'presence', from: me, p: presence }); notify(); return Promise.resolve();
      },
      onPeers(fn) { peerFns.add(fn); return () => peerFns.delete(fn); },
      peers() { return snapshot(); },
      async join(sub) { return mkRoom(name + '/' + sub); },
      leave() { bc.postMessage({ kind: 'leave', from: me }); bc.close(); },
      connected() { return true; },
      onConnection() {},
    };
  }
  const root = mkRoom('root');
  window.claude = { use: async (cap) => cap === 'room' ? root : null };
})();
