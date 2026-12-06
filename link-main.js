'use strict';
// Velocity Link, main-process side: lets another Velocity Studio on the same network receive this PC's program
// output (video + mixed audio) as a source, like NDI. The media goes peer-to-peer over WebRTC between the two
// renderers (DTLS-SRTP encrypted, adaptive bitrate, works over Wi-Fi); this file only does the plumbing around it:
//   - signaling: a small HTTP server on the sending PC. The receiver POSTs its WebRTC offer plus the 6-digit
//     pairing code to /offer; the sending renderer answers (see src/js/link.js).
//   - discovery: the sending PC broadcasts a UDP beacon every 2 s; a receiver listens only while its
//     "Add Velocity Link" dialog is open.
//   - the receiver's HTTP request to the sender (renderers can't open sockets to other hosts).
// Nothing listens on the network unless sharing is switched on in Settings -> Network.
const http = require('http');
const dgram = require('dgram');
const os = require('os');
const crypto = require('crypto');

const PORT = 47817;        // signaling (TCP); falls back to a free port if taken
const BEACON_PORT = 47818; // discovery (UDP broadcast)
const MAX_BODY = 256 * 1024;

module.exports = function setupLink({ ipcMain, getWin, vlp }) {
  const id = crypto.randomUUID();
  let cfg = null; // { name, code } while sharing
  let server = null;
  let beacon = null;
  let beaconTimer = null;
  const waiting = new Map(); // reqId -> { resolve, timer }
  let reqSeq = 0;
  const fails = new Map(); // remote ip -> { n, until }: 5 wrong codes = locked out for a minute

  /* ---------------- helpers ---------------- */
  function lanAddresses() {
    const out = [];
    for (const [ifName, list] of Object.entries(os.networkInterfaces())) {
      for (const a of list || []) {
        if (a.family !== 'IPv4' || a.internal) continue;
        const ip = a.address.split('.').map(Number);
        const m = (a.netmask || '255.255.255.0').split('.').map(Number);
        out.push({ ifName, address: a.address, broadcast: ip.map((b, i) => (b & m[i]) | (~m[i] & 255)).join('.') });
      }
    }
    return out;
  }

  function codeOk(code) {
    if (!cfg || !cfg.code) return false;
    const a = Buffer.from(String(code || ''));
    const b = Buffer.from(cfg.code);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /* ---------------- sending PC: signaling server ---------------- */
  function handle(req, res) {
    const reply = (status, obj) => {
      if (res.headersSent) return;
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    const ip = req.socket.remoteAddress || '';
    if (!cfg) return reply(503, { error: 'Sharing is off on this PC.' });
    if (req.method === 'GET' && req.url === '/info') return reply(200, { app: 'velocity-link', v: 1, name: cfg.name });
    // /offer: WebRTC (1.5.0-1.5.1 receivers); /vlp: Velocity Link Protocol handshake (vlp-main.js).
    if (req.method !== 'POST' || (req.url !== '/offer' && !(req.url === '/vlp' && vlp))) return reply(404, { error: 'Not found.' });
    const f = fails.get(ip);
    if (f && f.until > Date.now()) return reply(429, { error: 'Too many wrong pairing codes. Try again in a minute.' });

    let body = '';
    let tooBig = false;
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > MAX_BODY) { tooBig = true; req.destroy(); } });
    req.on('end', async () => {
      if (tooBig) return;
      let m;
      try { m = JSON.parse(body); } catch { return reply(400, { error: 'Bad request.' }); }
      if (!m || !codeOk(m.code)) {
        const e = fails.get(ip) || { n: 0, until: 0 };
        if (++e.n >= 5) { e.until = Date.now() + 60000; e.n = 0; }
        fails.set(ip, e);
        return reply(403, { error: 'Wrong pairing code.' });
      }
      fails.delete(ip);
      if (req.url === '/vlp') { const r = await vlp.accept({ ip, m, code: cfg.code }); return reply(r.status, r.body); }
      if (typeof m.sdp !== 'string' || !m.sdp.startsWith('v=0') || m.sdp.length > MAX_BODY) return reply(400, { error: 'Bad offer.' });
      const win = getWin();
      if (!win || win.isDestroyed()) return reply(503, { error: 'Velocity Studio is not ready on the other PC.' });
      const reqId = ++reqSeq;
      const answer = await new Promise((resolve) => {
        const timer = setTimeout(() => { waiting.delete(reqId); resolve({ error: 'The other PC did not answer in time.' }); }, 15000);
        waiting.set(reqId, { resolve, timer });
        win.webContents.send('link:offer', { reqId, sdp: m.sdp, client: String(m.client || '').slice(0, 64), ip });
      });
      if (answer.error) reply(answer.busy ? 503 : 500, { error: answer.error });
      else reply(200, { sdp: answer.sdp, name: cfg ? cfg.name : '' });
    });
  }

  ipcMain.on('link:answer', (_e, reqId, a) => {
    const w = waiting.get(reqId);
    if (!w) return;
    waiting.delete(reqId);
    clearTimeout(w.timer);
    w.resolve(a && (typeof a.sdp === 'string' || a.error) ? a : { error: 'No answer.' });
  });

  function startServer() {
    return new Promise((resolve) => {
      const s = http.createServer(handle);
      s.headersTimeout = 10000;
      s.requestTimeout = 30000;
      s.on('error', (err) => {
        if (err.code === 'EADDRINUSE' && !s.listening && !s.triedFallback) { s.triedFallback = true; s.listen(0, '0.0.0.0'); return; }
        resolve(null);
      });
      s.on('listening', () => resolve(s));
      s.listen(PORT, '0.0.0.0');
    });
  }

  function startBeacon() {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', () => { /* no network / blocked: discovery just won't work, manual address still does */ });
    const sendBeacon = () => {
      if (!cfg || !server || !server.listening) return;
      const msg = Buffer.from(JSON.stringify({ app: 'velocity-link', v: 1, id, name: cfg.name, port: server.address().port }));
      const targets = new Set(['255.255.255.255', ...lanAddresses().map((a) => a.broadcast)]);
      for (const t of targets) { try { sock.send(msg, BEACON_PORT, t, () => {}); } catch { /* interface went away */ } }
    };
    sock.bind(0, () => { try { sock.setBroadcast(true); } catch { /* ignore */ } sendBeacon(); });
    beaconTimer = setInterval(sendBeacon, 2000);
    return sock;
  }

  async function configure(o = {}) {
    if (!o.enabled) {
      if (vlp) vlp.stopSending();
      cfg = null;
      clearInterval(beaconTimer); beaconTimer = null;
      if (beacon) { try { beacon.close(); } catch { /* ignore */ } beacon = null; }
      if (server) { try { server.close(); server.closeAllConnections?.(); } catch { /* ignore */ } server = null; }
      for (const [, w] of waiting) { clearTimeout(w.timer); w.resolve({ error: 'Sharing was switched off.' }); }
      waiting.clear();
      return { ok: true, enabled: false };
    }
    const code = String(o.code || '');
    if (!/^\d{6}$/.test(code)) return { ok: false, error: 'The pairing code must be 6 digits.' };
    cfg = { name: String(o.name || os.hostname()).slice(0, 48), code };
    if (!server) {
      server = await startServer();
      if (!server) { cfg = null; return { ok: false, error: 'Could not open a network port for Velocity Link.' }; }
    }
    if (!beacon) beacon = startBeacon();
    return status();
  }

  function status() {
    return {
      ok: true,
      enabled: !!cfg,
      port: server && server.listening ? server.address().port : null,
      addresses: lanAddresses().map((a) => a.address),
      hostname: os.hostname(),
    };
  }

  ipcMain.handle('link:configure', (_e, o) => configure(o));
  ipcMain.handle('link:status', () => status());

  /* ---------------- receiving PC: discovery + connecting ---------------- */
  let listener = null;
  let lastPoll = 0;
  const found = new Map(); // id -> { id, name, host, port, seen }

  function ensureListener() {
    lastPoll = Date.now();
    if (listener) return;
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', () => { try { sock.close(); } catch { /* ignore */ } if (listener === sock) listener = null; });
    sock.on('message', (buf, rinfo) => {
      if (buf.length > 1024) return;
      let m;
      try { m = JSON.parse(buf.toString('utf8')); } catch { return; }
      if (!m || m.app !== 'velocity-link' || m.id === id || typeof m.id !== 'string') return;
      const port = Number(m.port);
      if (!(port > 0 && port < 65536)) return;
      found.set(m.id, { id: m.id, name: String(m.name || rinfo.address).slice(0, 48), host: rinfo.address, port, seen: Date.now() });
    });
    sock.bind(BEACON_PORT);
    listener = sock;
    // Stop listening once the dialog stops asking (it polls every ~1.5 s while open).
    const t = setInterval(() => {
      if (Date.now() - lastPoll < 8000) return;
      clearInterval(t);
      try { sock.close(); } catch { /* ignore */ }
      if (listener === sock) listener = null;
      found.clear();
    }, 2000);
  }

  ipcMain.handle('link:discover', () => {
    ensureListener();
    const now = Date.now();
    return [...found.values()].filter((p) => now - p.seen < 7000).map(({ id: pid, name, host, port }) => ({ id: pid, name, host, port }));
  });

  ipcMain.handle('link:connect', (_e, o = {}) => new Promise((resolve) => {
    const host = String(o.host || '').trim();
    const port = Number(o.port) || PORT;
    if (!/^[A-Za-z0-9.\-]{1,253}$/.test(host)) return resolve({ ok: false, error: 'Enter the other PC’s name or IP address.' });
    if (!(port > 0 && port < 65536)) return resolve({ ok: false, error: 'Invalid port.' });
    if (typeof o.sdp !== 'string' || o.sdp.length > MAX_BODY) return resolve({ ok: false, error: 'Bad offer.' });
    const payload = JSON.stringify({ code: String(o.code || ''), sdp: o.sdp, client: String(o.client || os.hostname()).slice(0, 64) });
    const req = http.request({
      host, port, path: '/offer', method: 'POST', timeout: 20000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; if (body.length > MAX_BODY) req.destroy(); });
      res.on('end', () => {
        let m = null;
        try { m = JSON.parse(body); } catch { /* not ours */ }
        if (res.statusCode === 200 && m && typeof m.sdp === 'string') resolve({ ok: true, sdp: m.sdp, name: String(m.name || '') });
        else resolve({ ok: false, error: (m && m.error) || `The other PC answered with HTTP ${res.statusCode}.` });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => resolve({
      ok: false,
      error: err.message === 'timeout' ? 'The other PC did not respond.'
        : err.code === 'ECONNREFUSED' ? 'Nothing is listening there. Is sharing switched on (Settings → Network) on the other PC?'
          : err.code === 'ENOTFOUND' ? 'That PC name could not be found. Try its IP address.'
            : `Could not reach the other PC (${err.code || err.message}).`,
    }));
    req.end(payload);
  }));

  return { configure, status, close: () => configure({ enabled: false }) };
};
