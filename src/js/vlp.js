// Velocity Link Protocol, renderer side (transport and crypto: vlp-main.js).
//
// Sending PC: every composited frame goes straight into a WebCodecs H.264 encoder on the GPU (real-time mode, no
// B-frames, no lookahead); each encoded frame is handed to the main process, which seals it into UDP datagrams.
// Frames are skipped, never queued, if the encoder falls behind. The mixed audio goes out as raw 16-bit PCM in
// 5 ms blocks. The receiver's loss reports lower the bitrate (Wi-Fi) and calm periods raise it back.
//
// Receiving PC: each complete frame is decoded by the GPU (optimizeForLatency) and the VideoFrame is drawn by the
// compositor directly, with no <video> element or jitter buffer in between; the PCM plays through the vlp-player
// worklet's few-millisecond buffer.
import { state, emit } from './store.js';
import * as compositor from './compositor.js';
import * as audio from './audio.js';
import { toast } from './widgets.js';

/* ============================== sending PC ============================== */
const sessions = new Map(); // sid -> { name, loss }
let enc = null;
let cfg = null;
let forceKey = false;
let rate = 0;
let maxRate = 0;
let lastAdjust = 0;
let calmSince = 0;
/** Diagnostics: frames offered, skipped because the encoder was busy, encoded, and capture-to-output time. */
export const senderStats = { ticks: 0, skipped: 0, encoded: 0, outLatSum: 0, maxQueue: 0 };
let ticksRecent = 0;
let skippedRecent = 0;
let rebuilds = 0;
let warnedSlow = false;

/** avc1 codec string: High profile at the lowest level that fits the size and frame rate. */
function h264Codec(w, h, fps) {
  const mbs = Math.ceil(w / 16) * Math.ceil(h / 16) * fps;
  const lvl = mbs <= 245760 ? 0x28 : mbs <= 522240 ? 0x2a : mbs <= 983040 ? 0x33 : mbs <= 2073600 ? 0x34 : 0x3c;
  return `avc1.6400${lvl.toString(16)}`;
}

const senderInfo = () => ({ codec: cfg.codec, w: cfg.width, h: cfg.height, fps: cfg.framerate, sampleRate: 48000 });

function makeEncoder() {
  enc = new VideoEncoder({
    output: (chunk) => {
      const b = new Uint8Array(chunk.byteLength);
      chunk.copyTo(b);
      window.api.vlpSendVideo(b, chunk.type === 'key', chunk.timestamp / 1000);
      senderStats.encoded++; senderStats.outLatSum += performance.timeOrigin + performance.now() - chunk.timestamp / 1000;
    },
    error: (e) => { console.error('Velocity Link encoder:', e); enc = null; }, // rebuilt on the next frame
  });
  enc.configure(cfg);
  forceKey = true;
}

async function configFor(w, h) {
  const base = { codec: h264Codec(w, h, state.settings.fps), width: w, height: h, framerate: state.settings.fps, bitrate: rate, latencyMode: 'realtime', avc: { format: 'annexb' } };
  for (const hardwareAcceleration of ['prefer-hardware', 'no-preference']) {
    const c = { ...base, hardwareAcceleration };
    try { if ((await VideoEncoder.isConfigSupported(c)).supported) return c; } catch { /* try the next */ }
  }
  throw new Error('This PC can’t encode H.264 for Velocity Link.');
}

function onTick() {
  try {
    if (!enc) makeEncoder();
    if (enc.state !== 'configured') return;
    const { w, h } = compositor.getSize();
    if (w !== cfg.width || h !== cfg.height) { // output resolution changed while sharing
      cfg = { ...cfg, width: w, height: h, codec: h264Codec(w, h, state.settings.fps) };
      enc.configure(cfg);
      forceKey = true;
    }
    senderStats.ticks++; senderStats.maxQueue = Math.max(senderStats.maxQueue, enc.encodeQueueSize);
    // Watchdog: an encoder that keeps falling behind (seen once on a cold start: half the frames, 65 ms) is rebuilt.
    // If the GPU's encoder sessions are all taken (other apps recording or streaming), WebCodecs quietly falls back
    // to a software encoder that can't keep up: try a few times to get the GPU back, then say what's going on.
    if (++ticksRecent >= 120) {
      if (skippedRecent > 36) {
        if (rebuilds < 3) { rebuilds++; try { enc.close(); } catch { /* ignore */ } makeEncoder(); }
        else if (!warnedSlow) { warnedSlow = true; toast('Velocity Link: the graphics card’s video encoder is busy (another app may be using it), so sending is slower than usual.', { kind: 'warn', timeout: 12000 }); }
      }
      ticksRecent = 0; skippedRecent = 0;
    }
    if (enc.encodeQueueSize > 1) { senderStats.skipped++; skippedRecent++; return; } // behind: skip this frame instead of queueing (a queue is latency)
    // Wall-clock timestamp (µs): the receiver's latency diagnostics compare it with its own clock.
    const vf = new VideoFrame(compositor.canvas, { timestamp: Math.round((performance.timeOrigin + performance.now()) * 1000) });
    enc.encode(vf, { keyFrame: forceKey });
    forceKey = false;
    vf.close();
  } catch (err) {
    console.error('Velocity Link frame:', err);
  }
}

function onPcm(ab) {
  const f = new Float32Array(ab);
  const o = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) { const v = f[i]; o[i] = (v > 1 ? 1 : v < -1 ? -1 : v) * 32767; }
  window.api.vlpSendAudio(new Uint8Array(o.buffer), performance.timeOrigin + performance.now());
}

async function startSender() {
  if (enc && cfg) return senderInfo();
  const { w, h } = compositor.getSize();
  maxRate = Math.round((state.settings.link.bitrate || 20) * 1e6);
  senderStats.rate = maxRate;
  rate = maxRate;
  cfg = await configFor(w, h);
  rebuilds = 0; warnedSlow = false; ticksRecent = 0; skippedRecent = 0;
  makeEncoder();
  compositor.addFrameHook(onTick);
  audio.addPcmListener(onPcm);
  return senderInfo();
}

function stopSender() {
  compositor.removeFrameHook(onTick);
  audio.removePcmListener(onPcm);
  try { if (enc) enc.close(); } catch { /* already closed */ }
  enc = null; cfg = null;
}

function setRate(r) {
  rate = Math.round(r);
  senderStats.rate = rate;
  cfg = { ...cfg, bitrate: rate };
  try { if (enc) { enc.configure(cfg); forceKey = true; } } catch { /* rebuilt on the next frame */ }
}

/**
 * Loss reports from receivers (every 0.5 s). Random Wi-Fi loss is repaired by retransmission, so the bitrate only
 * drops when frames are still lost after it (or raw loss is very high, i.e. the link is congested): back off
 * quickly, recover slowly.
 */
function onStats({ sid, lossPermille, pktLossPermille }) {
  const s = sessions.get(sid);
  if (!s || !cfg) return;
  s.loss = lossPermille;
  s.pktLoss = pktLossPermille || 0;
  const worst = Math.max(...[...sessions.values()].map((x) => x.loss || 0));
  const worstPkt = Math.max(...[...sessions.values()].map((x) => x.pktLoss || 0));
  senderStats.residualLoss = worst; senderStats.packetLoss = worstPkt;
  const now = performance.now();
  if (worst >= 20 || worstPkt >= 100) {
    calmSince = now;
    if (now - lastAdjust > 600 && rate > 1.5e6) { setRate(Math.max(1.5e6, rate * 0.75)); lastAdjust = now; }
  } else if (worst === 0 && worstPkt < 30 && rate < maxRate && now - calmSince > 3000 && now - lastAdjust > 2000) {
    setRate(Math.min(maxRate, rate * 1.15));
    lastAdjust = now;
  }
}

export const viewerNames = () => [...sessions.values()].map((s) => s.name);

export function initSender() {
  window.api.onVlpOpen(async ({ reqId, sid, client, ip }) => {
    if (!state.settings.link.enabled) { window.api.vlpOpened(reqId, { error: 'Sharing is off on this PC.' }); return; }
    try {
      const info = await startSender();
      const name = client || ip || 'another PC';
      sessions.set(sid, { name, loss: 0 });
      forceKey = true;
      window.api.vlpOpened(reqId, info);
      toast(`${name} is now receiving this PC’s output (Velocity Link).`, { kind: 'info' });
      emit('link');
    } catch (err) {
      if (!sessions.size) stopSender();
      window.api.vlpOpened(reqId, { error: err.message || String(err) });
    }
  });
  window.api.onVlpClosed(({ sid }) => {
    if (sessions.delete(sid) && !sessions.size) stopSender();
    emit('link');
  });
  window.api.onVlpKeyframe(() => { forceKey = true; });
  window.api.onVlpStats(onStats);
}

/* ============================== receiving PC ============================== */
const conns = new Map(); // sid -> { video(), audio(), lost() }
let recvReady = false;
/** Diagnostics hooks (latency tests): onFrame(frame, senderWallMs), onAudio(senderWallMs), audioStats. */
export const diag = { onFrame: null, onAudio: null, audioStats: null };

function initReceiver() {
  if (recvReady) return;
  recvReady = true;
  window.api.onVlpVideo((sid, data, isKey, ts) => { const c = conns.get(sid); if (c) c.video(data, isKey, ts); });
  window.api.onVlpAudio((sid, data, seq, ts) => { const c = conns.get(sid); if (c) c.audio(data, ts); });
  window.api.onVlpLost(({ sid, why }) => { const c = conns.get(sid); if (c) c.lost(why); });
}

async function decoderConfig(codec) {
  for (const hardwareAcceleration of ['prefer-hardware', 'no-preference']) {
    const c = { codec, hardwareAcceleration, optimizeForLatency: true };
    try { if ((await VideoDecoder.isConfigSupported(c)).supported) return c; } catch { /* try the next */ }
  }
  throw new Error('This PC can’t decode H.264 for Velocity Link.');
}

/**
 * Connect a Velocity Link source over VLP. Fills res (el = the latest decoded VideoFrame) and resolves once the
 * first frame is on screen. Throws { unsupported: true } if the other PC only speaks WebRTC (1.5.1 or older).
 * opts: { client, audioKey, onLost(why) }
 */
export async function open(res, p, opts) {
  initReceiver();
  const r = await window.api.vlpConnect({ host: p.host, port: p.port, code: p.code, client: opts.client });
  if (!r.ok) { const e = new Error(r.error || 'Velocity Link Protocol unsupported'); e.unsupported = !!r.unsupported; throw e; }
  const sid = r.sid;
  let closed = false;
  let waitingKey = true;
  let dec = null;
  let first = null;
  const firstFrame = new Promise((resolve) => { first = resolve; });
  let decCfg;
  try { decCfg = await decoderConfig(r.codec); } catch (err) { window.api.vlpDisconnect(sid); throw err; }

  const wantKey = () => { waitingKey = true; window.api.vlpWantKey(sid); };
  const makeDecoder = () => {
    dec = new VideoDecoder({
      output: (frame) => {
        if (closed) { frame.close(); return; }
        const old = res.el;
        res.el = frame;
        res.width = frame.displayWidth;
        res.height = frame.displayHeight;
        if (old && old !== frame && typeof old.close === 'function') old.close();
        if (diag.onFrame) diag.onFrame(frame, frame.timestamp / 1000);
        if (first) { first(); first = null; }
      },
      error: (e) => { if (closed) return; console.warn('Velocity Link decoder:', e); try { makeDecoder(); } catch { /* next keyframe */ } wantKey(); },
    });
    dec.configure(decCfg);
  };
  makeDecoder();

  const key = opts.audioKey;
  const player = audio.createLinkPlayer(key);
  if (player) player.port.onmessage = (e) => { diag.audioStats = e.data; };

  conns.set(sid, {
    video(data, isKey, ts) {
      if (closed || !dec || dec.state !== 'configured') return;
      if (waitingKey && !isKey) return;
      if (dec.decodeQueueSize > 3) { wantKey(); return; } // the decoder is falling behind: restart from a keyframe
      waitingKey = false;
      try { dec.decode(new EncodedVideoChunk({ type: isKey ? 'key' : 'delta', timestamp: Math.round(ts * 1000), data })); } catch { wantKey(); }
    },
    audio(data, ts) {
      if (closed || !player) return;
      const ab = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      player.port.postMessage(ab, [ab]);
      if (diag.onAudio && ts) diag.onAudio(ts);
    },
    lost(why) { if (!closed) opts.onLost(why); },
  });

  const dispose = () => {
    if (closed) return;
    closed = true;
    conns.delete(sid);
    window.api.vlpDisconnect(sid);
    try { if (dec) dec.close(); } catch { /* already closed */ }
    const el = res.el;
    res.el = null;
    if (el && typeof el.close === 'function') el.close();
    if (player) audio.removeLinkPlayer(key, player);
  };
  res.dispose = dispose;
  res.width = r.w; res.height = r.h;
  res.transport = 'vlp';

  const ok = await Promise.race([firstFrame.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 6000))]);
  if (!ok) { dispose(); throw new Error('Connected, but no picture arrived. Check that the firewall allows Velocity Studio on both PCs.'); }
}
