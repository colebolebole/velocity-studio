// Live media resources (screen / window / camera streams, decoded images, rendered text).
// Resources are shared by key and released a few seconds after nothing needs them.
import { state, activeScene } from './store.js';
import { sleep } from './util.js';
import * as link from './link.js';
import * as vlp from './vlp.js';
import * as audio from './audio.js';

const live = new Map(); // key -> res
const RELEASE_DELAY = 6000;
// Sources that can come back on their own (a window or game opened after Velocity, a display reconnected, the other
// PC of a Velocity Link): keep retrying them while the scene shows them.
const RETRY_KINDS = new Set(['link', 'window', 'display']);

let host = null;
function hostEl() {
  if (!host) {
    host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:-99999px;top:0;width:2px;height:2px;overflow:hidden;opacity:0;pointer-events:none';
    document.body.appendChild(host);
  }
  return host;
}

export function keyFor(item) {
  const p = item.props || {};
  switch (item.kind) {
    case 'display': return `display:${p.sourceId}`;
    case 'window': return `window:${p.title || ''}:${p.sourceId}`;
    case 'camera': return `camera:${p.deviceId || 'default'}:${p.res || 'auto'}`;
    case 'image': return `image:${item.id}`;
    case 'text': return `text:${item.id}`;
    case 'link': return link.linkKey(p);
    default: return null;
  }
}

export function getRes(item) {
  const k = keyFor(item);
  return k ? live.get(k) || null : null;
}

/* ---------- acquisition ---------- */
export function acquire(item) {
  const key = keyFor(item);
  if (!key) return Promise.resolve(null);
  let res = live.get(key);
  if (res) {
    clearTimeout(res.releaseTimer);
    res.releaseTimer = null;
    return res.ready;
  }
  res = { key, kind: item.kind, item, status: 'loading', error: '', el: null, width: 0, height: 0, stream: null, releaseTimer: null };
  live.set(key, res);
  res.ready = (async () => {
    try {
      await open(res, item);
      if (live.get(key) !== res) { dispose(res); return res; } // released while opening
      res.status = 'ok';
    } catch (err) {
      res.status = 'error';
      res.error = (err && (err.message || err.name)) || String(err);
      if (RETRY_KINDS.has(item.kind)) scheduleRetry(res);
    }
    return res;
  })();
  return res.ready;
}

async function open(res, item) {
  const p = item.props;
  switch (item.kind) {
    case 'display':
    case 'window': {
      // The saved capture id goes stale between sessions (a window that was reopened gets a new handle, and
      // displays can be renumbered), so look the source up again. The resolved id is used only for this stream:
      // writing it back into the item would change keyFor() while we are being stored under the old key, and the
      // preview would never find this resource (stuck on "Loading…").
      const id = item.kind === 'window' ? await resolveWindow(item) : await resolveDisplay(item);
      if (!id) throw new Error(item.kind === 'window' ? 'Window not found. Waiting for it to open…' : 'Display not found. Waiting for it to connect…');
      const fps = state.settings.fps;
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: id,
            maxWidth: 7680, maxHeight: 4320,
            minFrameRate: Math.min(15, fps), maxFrameRate: fps,
          },
        },
      });
      await attachVideo(res, stream);
      break;
    }
    case 'camera': {
      const fps = Math.min(60, state.settings.fps);
      const video = { frameRate: { ideal: fps } };
      if (p.deviceId && p.deviceId !== 'default') video.deviceId = { exact: p.deviceId };
      const dims = { '720p': [1280, 720], '1080p': [1920, 1080], '4k': [3840, 2160], '480p': [640, 480] }[p.res];
      if (dims) { video.width = { ideal: dims[0] }; video.height = { ideal: dims[1] }; }
      else { video.width = { ideal: 1920 }; video.height = { ideal: 1080 }; }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video });
      await attachVideo(res, stream);
      break;
    }
    case 'image': {
      const bytes = await window.api.readFile(p.path);
      const ext = (p.path.split('.').pop() || '').toLowerCase();
      const type = { svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' }[ext] || 'image/png';
      const url = URL.createObjectURL(new Blob([bytes], { type }));
      const img = new Image();
      img.src = url;
      await img.decode();
      hostEl().appendChild(img); // keeps animated GIFs ticking
      res.el = img;
      res.width = img.naturalWidth || 512;
      res.height = img.naturalHeight || 512;
      res.dispose = () => { URL.revokeObjectURL(url); img.remove(); };
      break;
    }
    case 'text': {
      const c = renderText(p);
      res.el = c;
      res.width = c.width;
      res.height = c.height;
      break;
    }
    case 'link': {
      const lostVlp = (why) => {
        if (res.status === 'error' || live.get(res.key) !== res) return;
        res.status = 'error'; res.error = why || 'Connection to the other PC lost'; scheduleRetry(res);
      };
      // Velocity Link Protocol first (lowest latency); a PC on 1.5.1 or older only answers WebRTC.
      const viaVlp = await link.withRediscovery(p, async (pp) => {
        try { await vlp.open(res, pp, { client: link.shareName(), audioKey: res.key, onLost: lostVlp }); return true; } catch (e) { if (e.unsupported) return false; throw e; }
      });
      if (viaVlp) break;
      const { pc, stream, ctl } = await link.connect(p);
      res.pc = pc; // diagnostics (connection stats)
      try {
        await attachVideo(res, stream);
      } catch {
        pc.close();
        throw new Error('Connected, but no picture arrived. Check the firewall on both PCs.');
      }
      const base = res.dispose;
      res.dispose = () => { audio.setLinkStream(res.key, null); try { pc.close(); } catch { /* ignore */ } base(); };
      audio.setLinkStream(res.key, stream);
      let lostTimer = null;
      const lost = () => {
        if (res.status === 'error' || live.get(res.key) !== res) return;
        res.status = 'error'; res.error = 'Connection to the other PC lost'; scheduleRetry(res);
      };
      ctl.addEventListener('close', lost); // the other PC hung up (sharing switched off, app closed)
      pc.addEventListener('connectionstatechange', () => {
        const st = pc.connectionState;
        clearTimeout(lostTimer);
        if (st === 'failed' || st === 'closed') lost();
        else if (st === 'disconnected') lostTimer = setTimeout(() => { if (pc.connectionState !== 'connected') lost(); }, 5000); // Wi-Fi hiccup vs gone
      });
      break;
    }
    default: break;
  }
}

/** Retry a failed source after a few seconds, for as long as the scene still shows it. */
function scheduleRetry(res) {
  if (res.retryTimer) return;
  res.retryTimer = setTimeout(async () => {
    res.retryTimer = null;
    if (live.get(res.key) !== res || res.status !== 'error') return;
    // A missing window or display: only restart once it is back, so the preview keeps showing why it is
    // missing instead of flashing "Loading…" on every attempt.
    if (res.item && (res.kind === 'window' || res.kind === 'display')) {
      const id = await (res.kind === 'window' ? resolveWindow(res.item) : resolveDisplay(res.item)).catch(() => null);
      if (live.get(res.key) !== res) return; // hidden or removed meanwhile
      if (!id) { scheduleRetry(res); return; }
    }
    release(res);
    sync();
  }, 4000);
}

async function attachVideo(res, stream) {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  hostEl().appendChild(video);
  await video.play().catch(() => {});
  const t0 = performance.now();
  while ((!video.videoWidth || video.readyState < 2) && performance.now() - t0 < 6000) await sleep(30);
  if (!video.videoWidth) { stream.getTracks().forEach((t) => t.stop()); video.remove(); throw new Error('No video received'); }
  res.stream = stream;
  res.el = video;
  res.width = video.videoWidth;
  res.height = video.videoHeight;
  const track = stream.getVideoTracks()[0];
  track.addEventListener('ended', () => {
    res.status = 'error';
    res.error = 'Source ended (closed or disconnected)';
    if (res.kind === 'window' || res.kind === 'display') scheduleRetry(res); // picks it up again when it reopens
  });
  video.addEventListener('resize', () => { res.width = video.videoWidth; res.height = video.videoHeight; });
  res.dispose = () => { stream.getTracks().forEach((t) => t.stop()); video.srcObject = null; video.remove(); };
}

async function resolveWindow(item) {
  const p = item.props;
  const list = await window.api.listSources({ types: ['window'], thumb: 2 });
  let m = list.find((s) => s.id === p.sourceId && (!p.title || s.name === p.title));
  if (!m && p.title) m = list.find((s) => s.name === p.title) || list.find((s) => s.name.includes(p.title) || p.title.includes(s.name));
  return m ? m.id : null;
}

async function resolveDisplay(item) {
  const p = item.props;
  const list = await window.api.listSources({ types: ['screen'], thumb: 2 });
  // Same id still present -> use it. Otherwise match the saved label ("Display 2 (1920×1080)" starts with the
  // source name "Display 2"), and with a single display there is only one answer.
  const m = list.find((s) => s.id === p.sourceId)
    || (p.label && list.find((s) => p.label === s.name || p.label.startsWith(`${s.name} (`)))
    || (list.length === 1 ? list[0] : null);
  return m ? m.id : null;
}

/* ---------- lifecycle ---------- */
function dispose(res) {
  try { if (res.dispose) res.dispose(); } catch { /* ignore */ }
}

function release(res) {
  clearTimeout(res.releaseTimer);
  clearTimeout(res.retryTimer);
  if (live.get(res.key) === res) live.delete(res.key);
  dispose(res);
}

export function invalidate(item) {
  const k = keyFor(item);
  const res = k && live.get(k);
  if (res) release(res);
}

/** Make sure everything the active scene needs is running; release the rest after a grace period. */
export function sync() {
  const sc = activeScene();
  const needed = new Map();
  if (sc) {
    for (const it of sc.items) {
      const k = keyFor(it);
      if (k && it.visible) needed.set(k, it);
    }
  }
  for (const it of needed.values()) acquire(it);
  for (const [k, res] of live) {
    if (needed.has(k)) {
      clearTimeout(res.releaseTimer);
      res.releaseTimer = null;
    } else if (!res.releaseTimer) {
      res.releaseTimer = setTimeout(() => release(res), RELEASE_DELAY);
    }
  }
}

/** Drop every live resource (used when capture settings such as fps change). */
export function resetAll() {
  for (const res of [...live.values()]) release(res);
}

/* ---------- retry for sources that failed ---------- */
export function retryFailed() {
  for (const res of [...live.values()]) if (res.status === 'error') release(res);
  sync();
}

/* ---------- devices ---------- */
export async function listCameras() {
  let devs = await navigator.mediaDevices.enumerateDevices();
  if (devs.some((d) => d.kind === 'videoinput' && !d.label)) {
    try { (await navigator.mediaDevices.getUserMedia({ video: true })).getTracks().forEach((t) => t.stop()); } catch { /* no permission / no camera */ }
    devs = await navigator.mediaDevices.enumerateDevices();
  }
  return devs.filter((d) => d.kind === 'videoinput').map((d, i) => ({ id: d.deviceId, label: d.label || `Camera ${i + 1}` }));
}

/* ---------- text rendering ---------- */
export function renderText(p) {
  const size = Math.max(6, p.fontSize || 64);
  const font = `${p.italic ? 'italic ' : ''}${p.bold ? '700 ' : '400 '}${size}px "${p.fontFamily || 'Segoe UI'}", sans-serif`;
  const lines = String(p.text ?? '').split('\n');
  const measure = document.createElement('canvas').getContext('2d');
  measure.font = font;
  const lh = Math.round(size * 1.22);
  const pad = p.bg ? Math.round(size * 0.3) : Math.round(size * 0.1) + (p.outline ? Math.ceil(size * 0.06) : 0);
  let maxW = 0;
  for (const l of lines) maxW = Math.max(maxW, measure.measureText(l || ' ').width);
  const w = Math.max(8, Math.ceil(maxW + pad * 2));
  const h = Math.max(8, lh * lines.length + pad * 2);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d');
  if (p.bg) { g.fillStyle = p.bgColor || '#000000'; g.fillRect(0, 0, w, h); }
  g.font = font;
  g.textBaseline = 'middle';
  g.fillStyle = p.color || '#ffffff';
  g.lineJoin = 'round';
  lines.forEach((l, i) => {
    const y = pad + lh * i + lh / 2;
    const align = p.align || 'left';
    const lw = g.measureText(l).width;
    const x = align === 'center' ? (w - lw) / 2 : align === 'right' ? w - pad - lw : pad;
    if (p.outline) {
      g.lineWidth = Math.max(2, size * 0.12);
      g.strokeStyle = p.outlineColor || '#000000';
      g.strokeText(l, x, y);
    }
    g.fillText(l, x, y);
  });
  return c;
}
