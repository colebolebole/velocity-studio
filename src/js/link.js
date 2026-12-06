// Velocity Link: send this PC's program output (video + mixed audio) to another Velocity Studio on the network,
// or receive one as a source. Like NDI / DistroAV for OBS, but built on WebRTC: hardware H.264 where the GPU has it,
// adaptive bitrate (so it copes with Wi-Fi), ~100 ms latency, DTLS-SRTP encrypted. The main process
// (link-main.js) does discovery and carries the offer / answer between the two PCs; a 6-digit pairing code
// shown on the sending PC keeps anyone else on the network from watching.
import { state, emit, save } from './store.js';
import * as compositor from './compositor.js';
import * as audio from './audio.js';
import { toast } from './widgets.js';
import * as vlp from './vlp.js';

export const DEFAULT_PORT = 47817;
const MAX_VIEWERS = 3;

export const newCode = () => {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return String(a[0] % 1000000).padStart(6, '0');
};

let hostname = '';
export const setHostname = (h) => { hostname = h || ''; };
export const shareName = () => (state.settings.link.name || hostname || 'Velocity Studio').slice(0, 48);

/** Wait until ICE gathering is done (LAN only, so host candidates come almost at once). */
function iceDone(pc, ms = 2500) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); } });
  });
}

/* ------------------------------ sending PC ------------------------------ */
const viewers = new Map(); // id -> { pc, name }
let viewerSeq = 0;
export const viewerCount = () => viewers.size;
export const viewerNames = () => [...[...viewers.values()].filter((v) => v.connected).map((v) => v.name), ...vlp.viewerNames()];

/** Start / stop sharing to match settings (call after settings change and at startup). */
export async function applyConfig() {
  const l = state.settings.link;
  if (l.enabled && !/^\d{6}$/.test(l.code || '')) l.code = newCode();
  if (!l.enabled) for (const id of [...viewers.keys()]) dropViewer(id);
  const r = await window.api.linkConfigure({ enabled: !!l.enabled, name: shareName(), code: l.code });
  if (!r.ok) toast(`Velocity Link: ${r.error}`, { kind: 'error', timeout: 9000 });
  emit('link');
  return r;
}

function dropViewer(id) {
  const v = viewers.get(id);
  if (!v) return;
  viewers.delete(id);
  compositor.setNativeCapture(false, `link${id}`);
  try { v.pc.close(); } catch { /* ignore */ }
  emit('link');
}

async function onOffer({ reqId, sdp, client, ip }) {
  const l = state.settings.link;
  if (!l.enabled) { window.api.linkAnswer(reqId, { error: 'Sharing is off on this PC.' }); return; }
  if (viewers.size >= MAX_VIEWERS) { window.api.linkAnswer(reqId, { error: `This PC is already sending to ${MAX_VIEWERS} viewers.`, busy: true }); return; }
  const id = ++viewerSeq;
  const name = client || ip || 'another PC';
  const pc = new RTCPeerConnection({ iceServers: [] });
  try {
    await pc.setRemoteDescription({ type: 'offer', sdp });
    // Control channel (pre-negotiated, id 0): when either side closes, the other hears it at once instead of
    // waiting ~15 s for ICE to time out.
    const ctl = pc.createDataChannel('ctl', { negotiated: true, id: 0 });
    ctl.addEventListener('close', () => dropViewer(id));
    const vTrack = compositor.videoTrack;
    const aTrack = audio.mixStream().getAudioTracks()[0];
    for (const t of pc.getTransceivers()) {
      const track = t.receiver.track.kind === 'video' ? vTrack : aTrack;
      if (!track) continue;
      await t.sender.replaceTrack(track);
      t.direction = 'sendonly';
    }
    compositor.setNativeCapture(true, `link${id}`); // the canvas track only gets frames while someone reads it
    await pc.setLocalDescription(await pc.createAnswer());
    await iceDone(pc);
    // Let the encoder use the LAN: up to the chosen bitrate, at the canvas frame rate.
    for (const s of pc.getSenders()) {
      if (!s.track || s.track.kind !== 'video') continue;
      const p = s.getParameters();
      if (!p.encodings || !p.encodings.length) p.encodings = [{}];
      p.encodings[0].maxBitrate = Math.round((l.bitrate || 20) * 1e6);
      p.encodings[0].maxFramerate = state.settings.fps;
      p.encodings[0].priority = 'high';
      p.encodings[0].networkPriority = 'high';
      try { await s.setParameters(p); } catch { /* older engine: SDP hints still apply */ }
    }
    const v = { pc, name, connected: false };
    viewers.set(id, v);
    let lostTimer = null;
    pc.addEventListener('connectionstatechange', () => {
      const st = pc.connectionState;
      if (st === 'connected') {
        clearTimeout(lostTimer);
        if (!v.connected) { v.connected = true; toast(`${name} is now receiving this PC’s output (Velocity Link).`, { kind: 'info' }); emit('link'); }
      } else if (st === 'failed' || st === 'closed') {
        dropViewer(id);
      } else if (st === 'disconnected') {
        clearTimeout(lostTimer);
        lostTimer = setTimeout(() => { if (pc.connectionState !== 'connected') dropViewer(id); }, 10000);
      }
    });
    window.api.linkAnswer(reqId, { sdp: pc.localDescription.sdp });
  } catch (err) {
    compositor.setNativeCapture(false, `link${id}`);
    try { pc.close(); } catch { /* ignore */ }
    window.api.linkAnswer(reqId, { error: `Could not start sending: ${err.message || err}` });
  }
}

export function init(info) {
  setHostname(info && info.hostname);
  window.api.onLinkOffer((d) => { onOffer(d); }); // WebRTC: receivers on 1.5.0-1.5.1
  vlp.initSender(); // Velocity Link Protocol: receivers on 1.5.2+
  if (state.settings.link.enabled) applyConfig();
}

/* ------------------------------ receiving PC ------------------------------ */
// One key per sending PC (by address): the port can change when 47817 is taken, so it is not part of the key.
export const linkKey = (p) => `link:${(p.host || '').trim().toLowerCase()}`;

/** Ask the sender to start at a high bitrate (LAN) instead of ramping up from ~300 kbps. Only the copy sent to the
 *  other PC is changed: the x-google-* hints in its remote description configure its encoder. */
function boostOffer(sdp, mbps) {
  const kbps = Math.round(mbps * 1000);
  let inVideo = false;
  return sdp.split('\r\n').map((line) => {
    if (line.startsWith('m=')) inVideo = line.startsWith('m=video');
    if (inVideo && /^a=fmtp:\d+ /.test(line) && !/apt=/.test(line) && !/x-google-/.test(line)) {
      return `${line};x-google-start-bitrate=${Math.min(kbps, 12000)};x-google-max-bitrate=${kbps}`;
    }
    return line;
  }).join('\r\n');
}

/**
 * Connect to a sending PC. Resolves { pc, stream, name } once the answer is in (media follows within a moment).
 * If the saved address no longer answers, look the PC up on the network again: its port changes when 47817 is taken,
 * and its IP can change (DHCP). The source's props are updated to the new address.
 */
export const connect = (p) => withRediscovery(p, connectOnce);

/** Run attempt(p); if the PC can't be reached at its saved address, find it again through discovery and retry. */
export async function withRediscovery(p, attempt) {
  try {
    return await attempt(p);
  } catch (err) {
    if (err && err.unsupported) throw err;
    const host = (p.host || '').trim().toLowerCase();
    const port = Number(p.port) || DEFAULT_PORT;
    const find = (peers) => peers.find((x) => x.host === host && x.port !== port)
      || (p.peerName ? peers.find((x) => x.name === p.peerName && (x.host !== host || x.port !== port)) : null);
    let m = null;
    try {
      m = find(await window.api.linkDiscover());
      // The first call only starts listening; senders announce themselves every 2 s.
      if (!m) { await new Promise((r) => setTimeout(r, 2600)); m = find(await window.api.linkDiscover()); }
    } catch { /* discovery unavailable */ }
    if (!m) throw err;
    const oldKey = linkKey(p);
    p.host = m.host; p.port = m.port;
    if (linkKey(p) !== oldKey) {
      // New IP: the source (and its mixer channel) now go by a new key, so let the normal retry reconnect under it.
      for (const c of state.audio) if (c.kind === 'link' && (c.linkKey === oldKey || String(c.linkKey).startsWith(`${oldKey}:`))) c.linkKey = linkKey(p);
      save();
      throw new Error('Found the other PC at a new address, reconnecting…');
    }
    save();
    return attempt(p);
  }
}

async function connectOnce(p) {
  const pc = new RTCPeerConnection({ iceServers: [] });
  try {
    const vt = pc.addTransceiver('video', { direction: 'recvonly' });
    const at = pc.addTransceiver('audio', { direction: 'recvonly' });
    const ctl = pc.createDataChannel('ctl', { negotiated: true, id: 0 }); // see onOffer: hang-ups arrive at once
    // Prefer H.264: GPUs encode it in hardware on the sending PC, so it stays cheap even at 1080p60.
    try {
      const caps = RTCRtpReceiver.getCapabilities('video');
      if (caps && vt.setCodecPreferences) {
        const isH264 = (c) => /h264/i.test(c.mimeType);
        vt.setCodecPreferences([...caps.codecs.filter(isH264), ...caps.codecs.filter((c) => !isH264(c))]);
      }
    } catch { /* keep the default order */ }
    await pc.setLocalDescription(await pc.createOffer());
    await iceDone(pc);
    const r = await window.api.linkConnect({
      host: p.host, port: Number(p.port) || DEFAULT_PORT, code: p.code, client: shareName(),
      sdp: boostOffer(pc.localDescription.sdp, 100), // the sending PC's own bitrate setting is the real cap
    });
    if (!r.ok) throw new Error(r.error);
    await pc.setRemoteDescription({ type: 'answer', sdp: r.sdp });
    const stream = new MediaStream([vt.receiver.track, at.receiver.track]);
    try { vt.receiver.jitterBufferTarget = 0; } catch { /* lowest latency where supported */ }
    try { at.receiver.jitterBufferTarget = 0; } catch { /* audio: no extra delay on top of what the network needs */ }
    return { pc, stream, name: r.name, ctl };
  } catch (err) {
    try { pc.close(); } catch { /* ignore */ }
    throw err;
  }
}

/** Diagnostics: what each viewer's connection is doing (encoder, frame rate, bitrate, what limits quality). */
export async function viewerStats() {
  const out = [];
  for (const [id, v] of viewers) {
    const rep = await v.pc.getStats();
    rep.forEach((s) => {
      if (s.type === 'outbound-rtp' && s.kind === 'video') {
        out.push({ id, name: v.name, state: v.pc.connectionState, encoder: s.encoderImplementation, powerEfficient: s.powerEfficientEncoder, fps: s.framesPerSecond, w: s.frameWidth, h: s.frameHeight, bytesSent: s.bytesSent, limit: s.qualityLimitationReason });
      }
    });
  }
  return out;
}
