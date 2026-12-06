// Audio mixer engine: every channel is  source → gain (fader/mute) → analysers (meters) → mix bus.
// The mix bus is a MediaStream that the recorder adds as its audio track.
import { state } from './store.js';
import { dbToGain } from './util.js';

let ctx = null;
let dest = null;
const channels = new Map(); // id -> { cfg, stream, gain, splitter, an:[L,R], buf, hold:[,], status, error }

// AudioWorklets: "pcm-tap" taps the final mix as interleaved 48 kHz stereo float32 in 5 ms blocks (live streaming and
// Velocity Link); "vlp-player" plays audio arriving over Velocity Link through a small self-tuning buffer.
const TAP_CODE = `
class PcmTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.active = false;
    this.buf = new Float32Array(240 * 2); // 5 ms: small blocks keep Velocity Link audio latency low
    this.n = 0;
    this.port.onmessage = (e) => { this.active = !!e.data; this.n = 0; };
  }
  process(inputs) {
    if (!this.active) return true;
    const inp = inputs[0];
    if (!inp || !inp[0]) return true;
    const L = inp[0];
    const R = inp[1] || inp[0];
    for (let i = 0; i < L.length; i++) {
      this.buf[this.n++] = L[i];
      this.buf[this.n++] = R[i];
      if (this.n === this.buf.length) {
        const out = this.buf.slice();
        this.port.postMessage(out.buffer, [out.buffer]);
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor('pcm-tap', PcmTap);
// Plays 16-bit stereo PCM arriving over Velocity Link. It starts once target frames are buffered, nudges the read
// speed by one frame per render quantum to stay near the target (absorbs clock drift between the two PCs without
// audible jumps), raises the target after an underrun and lets it creep back down when the network is calm.
class VlpPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = sampleRate; // 1 s ring
    this.buf = new Float32Array(this.cap * 2);
    this.r = 0; this.w = 0; this.n = 0;
    this.minTarget = Math.round(sampleRate * 0.006); // 6 ms
    this.target = Math.round(sampleRate * 0.012);   // start at 12 ms (no clicks while it settles), then creep down
    this.playing = false; this.underruns = 0; this.calm = 0; this.statAt = 0; this.alive = true;
    this.port.onmessage = (e) => {
      if (e.data && e.data.stop) { this.alive = false; return; }
      const s = new Int16Array(e.data);
      const frames = s.length >> 1;
      const over = this.n + frames - this.cap;
      if (over > 0) { this.r = (this.r + over) % this.cap; this.n -= over; }
      let w = this.w;
      for (let i = 0; i < frames; i++) {
        this.buf[w * 2] = s[2 * i] / 32768;
        this.buf[w * 2 + 1] = s[2 * i + 1] / 32768;
        w = w + 1 === this.cap ? 0 : w + 1;
      }
      this.w = w; this.n += frames;
    };
  }
  process(_inputs, outputs) {
    if (!this.alive) return false;
    const L = outputs[0][0];
    const R = outputs[0][1] || L;
    const q = L.length;
    if (!this.playing) { if (this.n >= this.target) this.playing = true; else return true; }
    if (this.n < q) {
      for (let i = 0; i < this.n; i++) { L[i] = this.buf[this.r * 2]; R[i] = this.buf[this.r * 2 + 1]; this.r = (this.r + 1) % this.cap; }
      this.n = 0;
      this.underruns++; this.calm = 0; this.playing = false;
      this.target = Math.min(Math.round(sampleRate * 0.1), this.target + Math.round(sampleRate * 0.0025));
      return true;
    }
    const excess = this.n - this.target;
    if (excess > sampleRate * 0.02) { this.r = (this.r + excess) % this.cap; this.n -= excess; } // a burst piled up: jump back to the target
    let take = q;
    if (this.n > this.target + q) take = q + 1;
    else if (this.n < this.target - (q >> 1) && this.n > q + 1) take = q - 1;
    for (let i = 0; i < q; i++) { const k = (this.r + Math.floor((i * take) / q)) % this.cap; L[i] = this.buf[k * 2]; R[i] = this.buf[k * 2 + 1]; }
    this.r = (this.r + take) % this.cap; this.n -= take;
    if (++this.calm > 750) { this.calm = 0; this.target = Math.max(this.minTarget, this.target - Math.round(sampleRate * 0.0005)); }
    if (currentTime - this.statAt > 0.5) { this.statAt = currentTime; this.port.postMessage({ bufferedMs: (this.n * 1000) / sampleRate, targetMs: (this.target * 1000) / sampleRate, underruns: this.underruns }); }
    return true;
  }
}
registerProcessor('vlp-player', VlpPlayer);`;

let tap = null;
const pcmListeners = new Set();
let streamPcm = null;
let tapBus = null; // gain node every channel also feeds, which goes to the tap

export function init() {
  ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
  dest = ctx.createMediaStreamDestination();
  dest.channelCount = 2;
  dest.channelCountMode = 'explicit';
  tapBus = ctx.createGain();
  tapBus.channelCount = 2;
  tapBus.channelCountMode = 'explicit';
  // A silent oscillator keeps the bus producing samples even with every channel muted.
  const osc = ctx.createOscillator();
  const z = ctx.createGain();
  z.gain.value = 0;
  osc.connect(z).connect(dest);
  z.connect(tapBus);
  osc.start();
  resume();
  document.addEventListener('pointerdown', resume, { once: true });
  initTap();
  let t = null;
  navigator.mediaDevices.addEventListener('devicechange', () => {
    clearTimeout(t);
    t = setTimeout(recoverChannels, 1000);
  });
}

async function initTap() {
  try {
    const url = URL.createObjectURL(new Blob([TAP_CODE], { type: 'text/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    tap = new AudioWorkletNode(ctx, 'pcm-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit' });
    tap.port.onmessage = (e) => { for (const fn of pcmListeners) fn(e.data); };
    const mute = ctx.createGain();
    mute.gain.value = 0;
    tapBus.connect(tap);
    tap.connect(mute).connect(ctx.destination); // must reach the destination for the worklet to be pulled
    tap.port.postMessage(pcmListeners.size > 0);
  } catch (err) {
    console.error('Audio tap unavailable (streaming audio disabled):', err);
  }
}

/** Live streaming's listener for the mixed audio as Float32 PCM ArrayBuffers (pass null to stop). */
export function setPcmListener(cb) {
  if (streamPcm) pcmListeners.delete(streamPcm);
  streamPcm = cb;
  if (cb) pcmListeners.add(cb);
  if (tap) tap.port.postMessage(pcmListeners.size > 0);
}
/** More listeners (Velocity Link). Blocks are shared: listeners must not detach or modify them. */
export function addPcmListener(cb) { pcmListeners.add(cb); if (tap) tap.port.postMessage(true); }
export function removePcmListener(cb) { pcmListeners.delete(cb); if (tap) tap.port.postMessage(pcmListeners.size > 0); }

/* Velocity Link Protocol audio: a vlp-player node per sending PC, played by that link's mixer channel. */
const linkNodes = new Map(); // link key -> AudioWorkletNode
export function createLinkPlayer(key) {
  if (!tap) return null; // worklets failed to load
  const node = new AudioWorkletNode(ctx, 'vlp-player', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
  linkNodes.set(key, node);
  restartLinkChannels(key);
  return node;
}
export function removeLinkPlayer(key, node) {
  if (linkNodes.get(key) === node) { linkNodes.delete(key); restartLinkChannels(key); }
  try { node.port.postMessage({ stop: true }); node.disconnect(); } catch { /* already gone */ }
}
function restartLinkChannels(key) {
  for (const cfg of state.audio) if (cfg.kind === 'link' && linkHostKey(cfg.linkKey) === key) startChannel(cfg);
}
export const tapReady = () => !!tap;
/** Audio output latency of this PC (ms), for diagnostics. */
export const outputLatencyMs = () => (ctx ? Math.round(((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000) : null);

/** Channels whose device vanished (or loopback after the default output changed) are re-opened. */
function recoverChannels() {
  for (const cfg of state.audio) {
    const ch = channels.get(cfg.id);
    if (cfg.kind === 'desktop' || !ch || ch.status === 'error') startChannel(cfg);
  }
}

/* ---- source selection: one dropdown value per channel ---- */
export const SYSTEM_AUDIO = '__system';
// Link channels are keyed by the sending PC's address; 1.5.0 also had the port in the key (link:host:port).
const linkHostKey = (k) => String(k || '').replace(/^(link:[^:]+):\d+$/, '$1');
export const sourceValue = (cfg) => (cfg.kind === 'desktop' ? SYSTEM_AUDIO : cfg.kind === 'link' ? linkHostKey(cfg.linkKey) : (cfg.deviceId || 'default'));
export function setSource(cfg, value) {
  if (value === SYSTEM_AUDIO) { cfg.kind = 'desktop'; return; }
  if (String(value).startsWith('link:')) { cfg.kind = 'link'; cfg.linkKey = linkHostKey(value); return; }
  cfg.kind = 'input';
  cfg.deviceId = value;
}
export async function sourceOptions() {
  const inputs = await listInputs();
  // Velocity Link sources in any scene can feed a channel too.
  const links = new Map();
  for (const sc of state.scenes) {
    for (const it of sc.items) {
      if (it.kind !== 'link') continue;
      const key = `link:${(it.props.host || '').trim().toLowerCase()}`;
      if (!links.has(key)) links.set(key, { value: key, label: `${it.name} (Velocity Link audio)` });
    }
  }
  return [
    { value: SYSTEM_AUDIO, label: 'System audio (everything you hear, loopback)' },
    { value: 'default', label: 'Default microphone' },
    ...inputs.filter((d) => d.id !== 'default').map((d) => ({ value: d.id, label: d.label })),
    ...links.values(),
  ];
}

const resume = () => { if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {}); };

export const mixStream = () => dest.stream;
export const getStatus = (id) => channels.get(id) || null;

export async function listInputs() {
  let devs = await navigator.mediaDevices.enumerateDevices();
  if (devs.some((d) => d.kind === 'audioinput' && !d.label)) {
    try { (await navigator.mediaDevices.getUserMedia({ audio: true })).getTracks().forEach((t) => t.stop()); } catch { /* denied / none */ }
    devs = await navigator.mediaDevices.enumerateDevices();
  }
  return devs.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'communications').map((d, i) => ({ id: d.deviceId, label: d.label || `Microphone ${i + 1}` }));
}

/* Audio arriving with a Velocity Link source (see link.js); a 'link' mixer channel plays it. */
const linkStreams = new Map(); // link key -> MediaStream
export function setLinkStream(key, stream) {
  if (stream) linkStreams.set(key, stream); else linkStreams.delete(key);
  if (!ctx) return;
  for (const cfg of state.audio) if (cfg.kind === 'link' && linkHostKey(cfg.linkKey) === key) startChannel(cfg);
}

async function getStream(cfg) {
  if (cfg.kind === 'link') {
    const s = linkStreams.get(linkHostKey(cfg.linkKey));
    const t = s && s.getAudioTracks()[0];
    if (!t) throw new Error('Waiting for the Velocity Link source');
    return new MediaStream([t]);
  }
  if (cfg.kind === 'desktop') {
    // Windows system-audio loopback: needs a (throw-away) screen video track alongside it.
    const screens = await window.api.listSources({ types: ['screen'], thumb: 2 });
    if (!screens.length) throw new Error('No display for audio loopback');
    const s = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'desktop' } },
      video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: screens[0].id, maxWidth: 64, maxHeight: 64, maxFrameRate: 1 } },
    });
    s.getVideoTracks().forEach((t) => { t.stop(); s.removeTrack(t); });
    if (!s.getAudioTracks().length) throw new Error('No audio track');
    return s;
  }
  const audio = {
    echoCancellation: false,
    autoGainControl: false,
    noiseSuppression: !!cfg.noiseSuppression,
    channelCount: 2,
  };
  if (cfg.deviceId && cfg.deviceId !== 'default') audio.deviceId = { exact: cfg.deviceId };
  return navigator.mediaDevices.getUserMedia({ audio, video: false });
}

export async function startChannel(cfg) {
  stopChannel(cfg.id);
  const ch = { cfg, stream: null, gain: null, splitter: null, an: [], buf: new Float32Array(1024), hold: [-Infinity, -Infinity], holdAt: [0, 0], status: 'loading', error: '' };
  channels.set(cfg.id, ch);
  try {
    const node = cfg.kind === 'link' ? linkNodes.get(linkHostKey(cfg.linkKey)) : null; // Velocity Link Protocol audio
    const stream = node ? null : await getStream(cfg);
    if (channels.get(cfg.id) !== ch) { if (stream && cfg.kind !== 'link') stream.getTracks().forEach((t) => t.stop()); return; }
    ch.stream = stream;
    const src = node || ctx.createMediaStreamSource(stream);
    const gain = ctx.createGain();
    gain.channelCount = 2;
    gain.channelCountMode = 'explicit';
    gain.channelInterpretation = 'speakers';
    gain.gain.value = cfg.muted ? 0 : dbToGain(cfg.volumeDb);
    src.connect(gain);
    gain.connect(dest);
    gain.connect(tapBus);
    const splitter = ctx.createChannelSplitter(2);
    gain.connect(splitter);
    ch.an = [0, 1].map((i) => {
      const a = ctx.createAnalyser();
      a.fftSize = 1024;
      a.smoothingTimeConstant = 0;
      splitter.connect(a, i);
      return a;
    });
    ch.gain = gain;
    ch.src = src;
    ch.splitter = splitter;
    ch.status = 'ok';
    if (stream) stream.getAudioTracks()[0].addEventListener('ended', () => { ch.status = 'error'; ch.error = 'Device disconnected'; });
  } catch (err) {
    ch.status = 'error';
    ch.error = (err && (err.message || err.name)) || 'Unavailable';
  }
}

export function stopChannel(id) {
  const ch = channels.get(id);
  if (!ch) return;
  channels.delete(id);
  // A link channel only borrows the source's track: stopping it would cut the source's own audio.
  try { if (ch.stream && ch.cfg.kind !== 'link') ch.stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
  try { if (ch.src) ch.src.disconnect(); if (ch.gain) ch.gain.disconnect(); if (ch.splitter) ch.splitter.disconnect(); } catch { /* ignore */ }
}

export function applyGain(cfg) {
  const ch = channels.get(cfg.id);
  if (ch && ch.gain) ch.gain.gain.setTargetAtTime(cfg.muted ? 0 : dbToGain(cfg.volumeDb), ctx.currentTime, 0.015);
}

export function syncChannels() {
  for (const cfg of state.audio) if (!channels.has(cfg.id)) startChannel(cfg);
  for (const id of [...channels.keys()]) if (!state.audio.some((c) => c.id === id)) stopChannel(id);
}

/** Peak levels in dBFS for L/R plus a decaying peak-hold marker. */
export function levels(id) {
  const ch = channels.get(id);
  const out = { peak: [-Infinity, -Infinity], hold: [-Infinity, -Infinity], ok: false };
  if (!ch || ch.status !== 'ok') return out;
  out.ok = true;
  const now = performance.now();
  for (let i = 0; i < 2; i++) {
    ch.an[i].getFloatTimeDomainData(ch.buf);
    let m = 0;
    for (let k = 0; k < ch.buf.length; k++) { const v = Math.abs(ch.buf[k]); if (v > m) m = v; }
    const db = m > 0.00001 ? 20 * Math.log10(m) : -Infinity;
    out.peak[i] = db;
    if (db >= ch.hold[i] || now - ch.holdAt[i] > 1200) { ch.hold[i] = db; ch.holdAt[i] = now; }
    out.hold[i] = ch.hold[i];
  }
  return out;
}
