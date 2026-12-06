'use strict';
// Velocity Link Protocol (VLP): the low-latency transport for Velocity Link, main-process side.
//
// Why not WebRTC: on a LAN its jitter buffers and pacing were most of the delay (~70 ms video, ~60 ms audio before
// tuning; audio couldn't be tuned down). VLP sends exactly what's needed and nothing waits:
//   video  - H.264 from the sending GPU (WebCodecs, real-time mode), split into UDP datagrams; the receiver
//            reassembles each frame and decodes it the moment it is complete. A missing datagram is asked for again
//            (NACK) a few ms after its neighbours arrive and resent from a short history, so a lost packet costs one
//            round trip instead of a keyframe; only a frame that still can't be completed falls back to a keyframe.
//            The sender lowers its bitrate when loss survives retransmission (congested Wi-Fi), not on random loss.
//   audio  - uncompressed 16-bit PCM in 5 ms packets (1.5 Mbps), so there is no codec delay; the receiver plays it
//            through a tiny adaptive buffer (see the vlp-player worklet in src/js/audio.js).
//   crypto - the HTTP handshake (POST /vlp on the sharing PC, with the pairing code) does an X25519 key exchange;
//            the session key is HKDF(shared secret, pairing code), so only someone who knows the code and took part
//            in the exchange can read or inject packets. Every datagram is AES-256-GCM sealed with its header as
//            associated data. (1.5.1's WebRTC path sent the code in clear text; this one never sends it in clear.)
//
// Datagram: 16-byte header [ 'V' 'L' ver type | session id u32 | counter u64 ] + ciphertext + 16-byte GCM tag.
// The nonce is direction byte + counter, so the two directions never reuse a nonce.
const dgram = require('dgram');
const crypto = require('crypto');
const http = require('http');

const VER = 1;
const T = { VIDEO: 1, AUDIO: 2, HELLO: 3, KEEPALIVE: 4, KEYFRAME: 5, STATS: 6, BYE: 7, NACK: 8 };
const HDR = 16;
const TAG = 16;
const VHDR = 17;            // video: frame id u32, fragment u16, fragments u16, flags u8, timestamp f64
const AHDR = 12;            // audio: sequence u32, timestamp f64
const MAX_FRAG = 1350;      // payload per datagram: header + this + tag stays under a 1500-byte Ethernet MTU
const UDP_PORT = 47819;
const DIR_TO_RECEIVER = 1;
const DIR_TO_SENDER = 2;
const MAX_SESSIONS = 3;
const SOCK_BUF = 4 << 20;   // bursts of a keyframe's datagrams must not overflow the OS buffers
// Testing aid: VLP_TEST_LOSS=0.02 drops 2% of received datagrams at random, to check recovery as on a lossy Wi-Fi link.
const TEST_LOSS = Math.min(0.5, Number(process.env.VLP_TEST_LOSS) || 0);

function sealer(key, dir) {
  let counter = 0n;
  return (type, sid, plain) => {
    const hdr = Buffer.allocUnsafe(HDR);
    hdr[0] = 0x56; hdr[1] = 0x4c; hdr[2] = VER; hdr[3] = type;
    hdr.writeUInt32BE(sid >>> 0, 4);
    counter += 1n;
    hdr.writeBigUInt64BE(counter, 8);
    const nonce = Buffer.alloc(12);
    nonce[0] = dir;
    hdr.copy(nonce, 4, 8, 16);
    const c = crypto.createCipheriv('aes-256-gcm', key, nonce);
    c.setAAD(hdr);
    const body = c.update(plain);
    c.final();
    return Buffer.concat([hdr, body, c.getAuthTag()]);
  };
}

/** Header fields without decrypting (to find the session), or null if it isn't a VLP datagram. */
function peek(msg) {
  if (msg.length < HDR + TAG || msg[0] !== 0x56 || msg[1] !== 0x4c || msg[2] !== VER) return null;
  return { type: msg[3], sid: msg.readUInt32BE(4) };
}

function unseal(key, dir, msg) {
  const hdr = msg.subarray(0, HDR);
  const nonce = Buffer.alloc(12);
  nonce[0] = dir;
  hdr.copy(nonce, 4, 8, 16);
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    d.setAAD(hdr);
    d.setAuthTag(msg.subarray(msg.length - TAG));
    const plain = d.update(msg.subarray(HDR, msg.length - TAG));
    d.final();
    return { type: hdr[3], ctr: hdr.readBigUInt64BE(8), plain };
  } catch { return null; } // forged, corrupted or for another session
}

function newKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  return { privateKey, pub: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}

function deriveKey(privateKey, peerPub, code) {
  const peer = crypto.createPublicKey({ key: Buffer.from(String(peerPub), 'base64'), format: 'der', type: 'spki' });
  const secret = crypto.diffieHellman({ privateKey, publicKey: peer });
  return Buffer.from(crypto.hkdfSync('sha256', secret, Buffer.from(`velocity-link:${code}`), Buffer.from('vlp v1 aes-256-gcm'), 32));
}

/** Replay guard: accept each counter once, within a window behind the newest. */
function replayGuard() {
  let top = 0n;
  const seen = new Set();
  return (ctr) => {
    if (ctr + 4096n < top || seen.has(ctr)) return false;
    seen.add(ctr);
    if (ctr > top) top = ctr;
    if (seen.size > 8192) for (const c of seen) if (c + 4096n < top) seen.delete(c);
    return true;
  };
}

module.exports = function setupVlp({ ipcMain, getWin }) {
  const send = (ch, ...a) => { const w = getWin(); if (w && !w.isDestroyed()) w.webContents.send(ch, ...a); };

  /* ======================= sending PC ======================= */
  let sock = null;
  let sockReady = null;
  const sessions = new Map(); // sid -> { sid, key, seal, addr, port, lastSeen, fresh, guard }
  let frameId = 0;
  let audioSeq = 0;
  const waiting = new Map(); // reqId -> resolve (renderer answering 'vlp:open')
  let reqSeq = 0;
  let timer = null;

  function ensureSocket() {
    if (sockReady) return sockReady;
    sockReady = new Promise((resolve) => {
      const s = dgram.createSocket({ type: 'udp4', recvBufferSize: SOCK_BUF, sendBufferSize: SOCK_BUF });
      s.on('message', onSenderPacket);
      s.on('error', (err) => {
        if (!s.vlpBound && err.code === 'EADDRINUSE' && !s.triedAny) { s.triedAny = true; s.bind(0); return; }
        resolve(null);
      });
      s.on('listening', () => { s.vlpBound = true; sock = s; resolve(s); });
      s.bind(UDP_PORT);
    });
    timer = timer || setInterval(senderTick, 500);
    return sockReady;
  }

  function closeSession(sid, why) {
    const s = sessions.get(sid);
    if (!s) return;
    sessions.delete(sid);
    try { if (sock) sock.send(s.seal(T.BYE, sid, Buffer.alloc(0)), s.port, s.addr); } catch { /* ignore */ }
    send('vlp:closed', { sid, why });
  }

  function senderTick() {
    const now = Date.now();
    for (const s of [...sessions.values()]) {
      if (now - s.lastSeen > (s.fresh ? 8000 : 4000)) { closeSession(s.sid, 'timeout'); continue; }
      try { sock.send(s.seal(T.KEEPALIVE, s.sid, Buffer.alloc(0)), s.port, s.addr); } catch { /* ignore */ }
    }
  }

  function onSenderPacket(msg, rinfo) {
    const h = peek(msg);
    if (!h) return;
    const s = sessions.get(h.sid);
    if (!s || rinfo.address.replace(/^::ffff:/, '') !== s.addr) return;
    const p = unseal(s.key, DIR_TO_SENDER, msg);
    if (!p || !s.guard(p.ctr)) return;
    s.lastSeen = Date.now();
    s.fresh = false;
    s.port = rinfo.port; // follow the receiver's socket
    if (p.type === T.NACK && p.plain.length >= 2) {
      // Resend exactly the datagrams the receiver is missing (sealed bytes are kept, so nothing is re-encrypted).
      const n = Math.min(p.plain.readUInt16BE(0), Math.floor((p.plain.length - 2) / 7));
      for (let k = 0; k < n; k++) {
        const o = 2 + k * 7;
        const id = p.plain.readUInt32BE(o + 1);
        const idx = p.plain.readUInt16BE(o + 5);
        if (p.plain[o] === 1) {
          const arr = s.vhist.get(id);
          if (!arr) continue;
          if (idx === 0xffff) for (const b of arr) sock.send(b, s.port, s.addr);
          else if (arr[idx]) sock.send(arr[idx], s.port, s.addr);
        } else if (p.plain[o] === 2) {
          const a = s.ahist.get(id);
          if (a) sock.send(a.buf, s.port, s.addr);
        }
      }
    } else if (p.type === T.KEYFRAME) send('vlp:keyframe', { sid: s.sid });
    else if (p.type === T.STATS && p.plain.length >= 4) send('vlp:stats', { sid: s.sid, lossPermille: p.plain.readUInt16BE(0), pktLossPermille: p.plain.readUInt16BE(2) });
    else if (p.type === T.BYE) closeSession(s.sid, 'bye');
  }

  /** Called by link-main.js for POST /vlp once the pairing code checked out. */
  async function accept({ ip, m, code }) {
    if (!m || typeof m.pub !== 'string' || m.pub.length > 200) return { status: 400, body: { error: 'Bad request.' } };
    const udpPort = Number(m.udpPort);
    if (!(udpPort > 0 && udpPort < 65536)) return { status: 400, body: { error: 'Bad request.' } };
    if (sessions.size >= MAX_SESSIONS) return { status: 503, body: { error: `This PC is already sending to ${MAX_SESSIONS} PCs.` } };
    const s0 = await ensureSocket();
    if (!s0) return { status: 500, body: { error: 'Could not open a UDP port for Velocity Link.' } };
    let key;
    const mine = newKeys();
    try { key = deriveKey(mine.privateKey, m.pub, code); } catch { return { status: 400, body: { error: 'Bad key.' } }; }
    let sid;
    do { sid = crypto.randomBytes(4).readUInt32BE(0); } while (!sid || sessions.has(sid));
    // Ask the renderer to start (or keep) the encoder; it answers with what it sends.
    const reqId = ++reqSeq;
    const info = await new Promise((resolve) => {
      const t = setTimeout(() => { waiting.delete(reqId); resolve({ error: 'The other PC did not answer in time.' }); }, 10000);
      waiting.set(reqId, (r) => { clearTimeout(t); resolve(r); });
      send('vlp:open', { reqId, sid, client: String(m.client || '').slice(0, 64), ip });
    });
    if (!info || info.error) return { status: 500, body: { error: (info && info.error) || 'Could not start sending.' } };
    sessions.set(sid, {
      sid, key, seal: sealer(key, DIR_TO_RECEIVER), addr: ip.replace(/^::ffff:/, ''), port: udpPort,
      lastSeen: Date.now(), fresh: true, guard: replayGuard(), vhist: new Map(), ahist: new Map(),
    });
    return { status: 200, body: { sid, pub: mine.pub, udpPort: sock.address().port, ...info } };
  }

  ipcMain.on('vlp:opened', (_e, reqId, info) => { const w = waiting.get(reqId); if (w) { waiting.delete(reqId); w(info); } });

  // Encoded video from the renderer: split into datagrams and send to every receiver.
  ipcMain.on('vlp:video', (_e, data, isKey, ts) => {
    if (!sock || !sessions.size) return;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    frameId = (frameId + 1) >>> 0 || 1;
    const count = Math.max(1, Math.ceil(buf.length / MAX_FRAG));
    if (count > 65535) return;
    for (let i = 0; i < count; i++) {
      const chunk = buf.subarray(i * MAX_FRAG, Math.min(buf.length, (i + 1) * MAX_FRAG));
      const plain = Buffer.allocUnsafe(VHDR + chunk.length);
      plain.writeUInt32BE(frameId, 0);
      plain.writeUInt16BE(i, 4);
      plain.writeUInt16BE(count, 6);
      plain[8] = isKey ? 1 : 0;
      plain.writeDoubleBE(Number(ts) || 0, 9);
      chunk.copy(plain, VHDR);
      for (const s of sessions.values()) {
        const sealed = s.seal(T.VIDEO, s.sid, plain);
        let arr = s.vhist.get(frameId);
        if (!arr) { arr = []; arr.at = Date.now(); s.vhist.set(frameId, arr); }
        arr[i] = sealed;
        sock.send(sealed, s.port, s.addr);
      }
    }
    // Keep ~0.5 s of sent datagrams for retransmission.
    const now = Date.now();
    for (const s of sessions.values()) for (const [id, a] of s.vhist) { if (now - a.at > 500) s.vhist.delete(id); else break; }
  });

  ipcMain.on('vlp:audio', (_e, data, ts) => {
    if (!sock || !sessions.size) return;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    audioSeq = (audioSeq + 1) >>> 0;
    const plain = Buffer.allocUnsafe(AHDR + buf.length);
    plain.writeUInt32BE(audioSeq, 0);
    plain.writeDoubleBE(Number(ts) || 0, 4);
    buf.copy(plain, AHDR);
    const now = Date.now();
    for (const s of sessions.values()) {
      const sealed = s.seal(T.AUDIO, s.sid, plain);
      s.ahist.set(audioSeq, { at: now, buf: sealed });
      for (const [id, a] of s.ahist) { if (now - a.at > 400) s.ahist.delete(id); else break; }
      sock.send(sealed, s.port, s.addr);
    }
  });

  function stopSending() {
    for (const sid of [...sessions.keys()]) closeSession(sid, 'sharing off');
  }

  /* ======================= receiving PC ======================= */
  const conns = new Map(); // sid -> connection

  function closeConn(c, why, notify) {
    if (c.closed) return;
    c.closed = true;
    clearInterval(c.timer);
    try { for (let i = 0; i < 2; i++) c.sock.send(c.seal(T.BYE, c.sid, Buffer.alloc(0)), c.port, c.host); } catch { /* ignore */ }
    setTimeout(() => { try { c.sock.close(); } catch { /* ignore */ } }, 50);
    conns.delete(c.sid);
    if (notify) send('vlp:lost', { sid: c.sid, why });
  }

  function requestKey(c) {
    const now = Date.now();
    if (now - c.lastKeyReq < 40) return;
    c.lastKeyReq = now;
    try { c.sock.send(c.seal(T.KEYFRAME, c.sid, Buffer.alloc(0)), c.port, c.host); } catch { /* ignore */ }
  }

  const GIVE_UP_MS = 150;   // a frame still incomplete this long is lost: restart from a keyframe
  const NACK_AFTER_MS = 3;  // ask for a missing datagram this long after its frame's latest one arrived
  const NACK_EVERY_MS = 8;  // ... and again this often until it arrives
  const AUDIO_WAIT_MS = 10; // how long audio waits for a resent packet before playing silence in its place
  const complete = (f) => f.cnt > 0 && f.got === f.cnt;

  function sendNack(c, entries) {
    for (let i = 0; i < entries.length; i += 180) {
      const part = entries.slice(i, i + 180);
      const b = Buffer.allocUnsafe(2 + part.length * 7);
      b.writeUInt16BE(part.length, 0);
      part.forEach(([kind, id, idx], k) => { const o = 2 + k * 7; b[o] = kind; b.writeUInt32BE(id >>> 0, o + 1); b.writeUInt16BE(idx, o + 5); });
      try { c.sock.send(c.seal(T.NACK, c.sid, b), c.port, c.host); } catch { /* ignore */ }
    }
  }

  /** Hand complete frames to the decoder strictly in order; after a loss, restart at the next keyframe. */
  function pump(c) {
    if (c.needKey) {
      let k = 0;
      for (const [id, f] of c.frames) if (f.key && complete(f) && (!k || id < k)) k = id;
      if (!k) { requestKey(c); if (c.frames.size > 600) c.frames.clear(); return; }
      for (const id of [...c.frames.keys()]) if (id < k) c.frames.delete(id);
      c.next = k;
      c.needKey = false;
    }
    for (;;) {
      const f = c.frames.get(c.next);
      if (!f || !complete(f)) break;
      c.frames.delete(c.next);
      c.next++;
      c.okFrames++;
      send('vlp:video-in', c.sid, f.parts.length === 1 ? f.parts[0] : Buffer.concat(f.parts), f.key, f.ts);
    }
  }

  function onVideo(c, plain) {
    const fid = plain.readUInt32BE(0);
    const idx = plain.readUInt16BE(4);
    const cnt = plain.readUInt16BE(6);
    if (!cnt || idx >= cnt || (c.next && fid < c.next)) return; // already played or skipped
    const now = Date.now();
    let f = c.frames.get(fid);
    if (!f) { f = { cnt, parts: new Array(cnt), got: 0, key: plain[8] === 1, ts: plain.readDoubleBE(9), at: now, last: now, nackAt: 0, nacks: 0 }; c.frames.set(fid, f); }
    else if (!f.cnt) { f.cnt = cnt; f.parts = new Array(cnt); f.key = plain[8] === 1; f.ts = plain.readDoubleBE(9); }
    if (f.parts[idx]) return;
    f.parts[idx] = plain.subarray(VHDR);
    f.got++;
    f.last = now;
    c.recvPkts++;
    if (fid > c.maxFid) {
      // Frames in between that we have nothing of at all: placeholders, so they get asked for too.
      if (c.maxFid && fid - c.maxFid < 300) {
        for (let id = Math.max(c.maxFid + 1, c.next || 0); id < fid; id++) {
          if (!c.frames.has(id)) c.frames.set(id, { cnt: 0, parts: [], got: 0, key: false, ts: 0, at: now, last: now, nackAt: 0, nacks: 0 });
        }
      }
      c.maxFid = fid;
    }
    pump(c);
  }

  /** Audio goes out in sequence; a gap waits briefly for its retransmission, then becomes silence. */
  function flushAudio(c) {
    for (;;) {
      const a = c.aq.get(c.aNext);
      if (a) {
        c.aq.delete(c.aNext);
        send('vlp:audio-in', c.sid, a.pcm, c.aNext, a.ts);
        c.aLen = a.pcm.length;
        c.aNext++;
        c.aGapAt = 0; c.aNacked = false;
        continue;
      }
      if (!c.aq.size) return;
      const now = Date.now();
      if (!c.aGapAt) c.aGapAt = now;
      if (now - c.aGapAt < AUDIO_WAIT_MS) return;
      send('vlp:audio-in', c.sid, Buffer.alloc(c.aLen || 960), c.aNext, 0); // give up on this one: silence keeps the timing
      c.lostAudio++;
      c.aNext++;
    }
  }

  function onAudio(c, plain) {
    const seq = plain.readUInt32BE(0);
    if (c.aNext && seq < c.aNext) return; // late duplicate
    if (!c.aNext) c.aNext = seq;
    c.aq.set(seq, { pcm: plain.subarray(AHDR), ts: plain.readDoubleBE(4) });
    if (seq > c.aMax) c.aMax = seq;
    c.recvPkts++;
    flushAudio(c);
  }

  function onReceiverPacket(c, msg, rinfo) {
    if (TEST_LOSS && Math.random() < TEST_LOSS) return;
    if (rinfo.address !== c.host) return;
    const h = peek(msg);
    if (!h || h.sid !== c.sid) return;
    const p = unseal(c.key, DIR_TO_RECEIVER, msg);
    if (!p || !c.guard(p.ctr)) return;
    c.lastPkt = Date.now();
    c.port = rinfo.port;
    if (p.type === T.VIDEO && p.plain.length > VHDR) onVideo(c, p.plain);
    else if (p.type === T.AUDIO && p.plain.length > AHDR) onAudio(c, p.plain);
    else if (p.type === T.BYE) closeConn(c, 'The other PC stopped sharing.', true);
  }

  function receiverTick(c) {
    if (c.closed) return;
    const now = Date.now();
    const nacks = [];
    for (const [fid, f] of c.frames) {
      if (complete(f)) continue;
      if (now - f.at > GIVE_UP_MS) { c.frames.delete(fid); c.lostFrames++; c.needKey = true; continue; }
      if (now - f.last < NACK_AFTER_MS || now - f.nackAt < NACK_EVERY_MS || f.nacks >= 10) continue;
      f.nackAt = now;
      f.nacks++;
      if (!f.cnt) { nacks.push([1, fid, 0xffff]); if (f.nacks === 1) c.nackedPkts++; continue; }
      for (let i = 0, n = 0; i < f.cnt && n < 64; i++) if (!f.parts[i]) { nacks.push([1, fid, i]); n++; if (f.nacks === 1) c.nackedPkts++; }
    }
    if (c.aq.size && !c.aq.has(c.aNext)) {
      if (!c.aGapAt) c.aGapAt = now;
      if (!c.aNacked && now - c.aGapAt >= 2) {
        c.aNacked = true;
        for (let sq = c.aNext, n = 0; sq < c.aMax && n < 32; sq++) if (!c.aq.has(sq)) { nacks.push([2, sq, 0]); c.nackedPkts++; n++; }
      }
      flushAudio(c);
    }
    if (nacks.length) sendNack(c, nacks);
    if (c.needKey) pump(c);
    if (now - c.lastSent >= 500) {
      c.lastSent = now;
      const frames = c.okFrames + c.lostFrames;
      const pkts = c.recvPkts + c.nackedPkts;
      const stats = Buffer.alloc(4);
      stats.writeUInt16BE(frames ? Math.min(1000, Math.round((c.lostFrames / frames) * 1000)) : 0, 0); // loss retransmission couldn't fix
      stats.writeUInt16BE(pkts ? Math.min(1000, Math.round((c.nackedPkts / pkts) * 1000)) : 0, 2);    // raw datagram loss
      c.okFrames = 0; c.lostFrames = 0; c.recvPkts = 0; c.nackedPkts = 0;
      try { c.sock.send(c.seal(c.gotAny ? T.STATS : T.HELLO, c.sid, stats), c.port, c.host); } catch { /* ignore */ }
    }
    if (!c.gotAny && c.lastPkt) c.gotAny = true;
    if (!c.gotAny && now - c.started < 3000 && now - (c.lastHello || 0) >= 100) { c.lastHello = now; try { c.sock.send(c.seal(T.HELLO, c.sid, Buffer.alloc(4)), c.port, c.host); } catch { /* ignore */ } }
    const silentFor = now - (c.lastPkt || c.started);
    if (silentFor > (c.gotAny ? 2500 : 6000)) closeConn(c, c.gotAny ? 'Connection to the other PC lost' : 'Nothing arrived from the other PC. Check that the firewall allows Velocity Studio on both PCs.', true);
  }

  ipcMain.handle('vlp:connect', async (_e, o = {}) => {
    const host = String(o.host || '').trim();
    const httpPort = Number(o.port) || 47817;
    if (!/^[A-Za-z0-9.\-]{1,253}$/.test(host)) return { ok: false, error: 'Enter the other PC’s name or IP address.' };
    const sockR = dgram.createSocket({ type: 'udp4', recvBufferSize: SOCK_BUF, sendBufferSize: SOCK_BUF });
    const bound = await new Promise((resolve) => { sockR.once('error', () => resolve(false)); sockR.bind(0, () => resolve(true)); });
    if (!bound) return { ok: false, error: 'Could not open a UDP port for Velocity Link.' };
    const mine = newKeys();
    const payload = JSON.stringify({ code: String(o.code || ''), client: String(o.client || '').slice(0, 64), pub: mine.pub, udpPort: sockR.address().port });
    const res = await new Promise((resolve) => {
      const req = http.request({ host, port: httpPort, path: '/vlp', method: 'POST', timeout: 12000, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, (r) => {
        let body = '';
        r.setEncoding('utf8');
        r.on('data', (ch) => { body += ch; if (body.length > 65536) req.destroy(); });
        r.on('end', () => { let m = null; try { m = JSON.parse(body); } catch { /* not ours */ } resolve({ status: r.statusCode, m }); });
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', (err) => resolve({ err }));
      req.end(payload);
    });
    const fail = (r) => { try { sockR.close(); } catch { /* ignore */ } return r; };
    if (res.err) {
      const e = res.err;
      return fail({ ok: false, error: e.message === 'timeout' ? 'The other PC did not respond.' : e.code === 'ECONNREFUSED' ? 'Nothing is listening there. Is sharing switched on (Settings → Network) on the other PC?' : e.code === 'ENOTFOUND' ? 'That PC name could not be found. Try its IP address.' : `Could not reach the other PC (${e.code || e.message}).` });
    }
    if (res.status === 404) return fail({ ok: false, unsupported: true }); // sender is 1.5.1 or older: use WebRTC
    const m = res.m;
    if (res.status !== 200 || !m || !m.sid || !m.pub) return fail({ ok: false, error: (m && m.error) || `The other PC answered with HTTP ${res.status}.` });
    let key;
    try { key = deriveKey(mine.privateKey, m.pub, String(o.code || '')); } catch { return fail({ ok: false, error: 'Key exchange failed.' }); }
    // Resolve the name to the address the datagrams will come from.
    const hostIp = await new Promise((resolve) => require('dns').lookup(host, { family: 4 }, (err, a) => resolve(err ? host : a)));
    const c = {
      sid: m.sid >>> 0, key, seal: sealer(key, DIR_TO_SENDER), guard: replayGuard(), host: hostIp, port: Number(m.udpPort), sock: sockR,
      frames: new Map(), next: 0, maxFid: 0, needKey: true, lastKeyReq: 0, okFrames: 0, lostFrames: 0, lastSent: 0,
      recvPkts: 0, nackedPkts: 0, aq: new Map(), aNext: 0, aMax: 0, aGapAt: 0, aNacked: false, aLen: 0, lostAudio: 0,
      started: Date.now(), lastPkt: 0, gotAny: false, closed: false, timer: null,
    };
    conns.set(c.sid, c);
    sockR.on('message', (msg, rinfo) => onReceiverPacket(c, msg, rinfo));
    sockR.on('error', () => closeConn(c, 'Network error', true));
    for (let i = 0; i < 3; i++) sockR.send(c.seal(T.HELLO, c.sid, Buffer.alloc(4)), c.port, c.host);
    c.timer = setInterval(() => receiverTick(c), 4);
    return { ok: true, sid: c.sid, codec: m.codec, w: m.w, h: m.h, fps: m.fps, sampleRate: m.sampleRate, name: m.name || '' };
  });

  ipcMain.on('vlp:disconnect', (_e, sid) => { const c = conns.get(sid >>> 0); if (c) closeConn(c, 'closed', false); });
  ipcMain.on('vlp:want-key', (_e, sid) => { const c = conns.get(sid >>> 0); if (c) { c.needKey = true; requestKey(c); } });

  return {
    accept,
    stopSending,
    close() { stopSending(); for (const c of [...conns.values()]) closeConn(c, 'closed', false); clearInterval(timer); try { if (sock) sock.close(); } catch { /* ignore */ } },
  };
};
