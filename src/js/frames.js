// Shared frame source for every ffmpeg-backed output (hardware-encoded recording and live streaming).
// The composited canvas is converted to NV12 on the GPU ONCE per tick, then handed to each sink that
// is due a frame — so recording + streaming together cost one conversion, not two.
//
// Two ways to do the conversion:
//   worker (default) - the canvas is snapshotted to an ImageBitmap and everything else (WebGL conversion,
//                      read-back, the multi-MB copy, the hand-off to the main process over a MessagePort)
//                      runs in frame-worker.js, a few frames deep, off the UI thread.
//   main (fallback)  - the same converter on the UI thread, one frame at a time, frames sent with ipcRenderer.
//
// A sink is { kind: 'enc' | 'stream', id: () => number, due(now) -> token|null }; the token is the frame
// slot for recordings (see recorder.js).
import { Nv12Converter } from './nv12.js';
import { workerSource, RING } from './frame-worker.js';
import * as compositor from './compositor.js';

const sinks = new Set();
let mode = null; // 'worker' | 'main' (null until prepare())
let size = null;
let epoch = 0;

// Dedicated MessagePort to the main process (see openFramePort in main.js), delivered by preload.js.
// It is handed to the worker once and lives there from then on.
let port = null;
window.addEventListener('message', (e) => {
  if (e.source === window && e.data === 'velocity:frame-port' && e.ports && e.ports[0]) port = e.ports[0];
});
export const framePort = () => port;

/** Tunables (read when the converter is prepared). poll: how the worker waits for the GPU - 'lag' | 'block' | 'spin'. */
export const tune = { poll: 'block', worker: true };

/** Per-stage timing of the frame pipeline (milliseconds, summed; divide by `converted`). */
const fresh = () => ({ ticks: 0, busySkips: 0, converted: 0, submitMs: 0, waitMs: 0, copyMs: 0, sendMs: 0, maxConvertMs: 0, maxSendMs: 0, totalMs: 0 });
let st = fresh();
export const resetStats = () => { st = fresh(); };
export const stats = () => ({ ...st, mode });

/** Frames handed to the main process per target, so a recording can wait for them before it closes. */
const sent = new Map();
export const sentCount = (kind, id) => sent.get(`${kind}:${id}`) || 0;
const bump = (kind, id) => sent.set(`${kind}:${id}`, sentCount(kind, id) + 1);

/* ------------------------------ worker mode ------------------------------ */
let worker = null;
let workerPortSent = false;
let workerFailed = false;
let initWaiter = null;
let inflight = 0;
let seq = 0;
const metas = new Map(); // seq -> { targets, t0, resolve? }
let idleWaiters = [];

function settleIdle() {
  if (inflight || grabbing) return;
  const w = idleWaiters; idleWaiters = [];
  for (const r of w) r();
}

function onWorkerMessage(e) {
  const m = e.data;
  if (m.t === 'ack') {
    const meta = metas.get(m.seq);
    metas.delete(m.seq);
    inflight = Math.max(0, inflight - 1);
    if (meta) {
      if (!m.error) {
        for (const tg of meta.targets) if (tg.k !== 'page') bump(tg.k, tg.id);
        const tm = m.timing || {};
        st.converted++;
        st.submitMs += tm.submit || 0; st.waitMs += tm.wait || 0; st.copyMs += tm.copy || 0; st.sendMs += tm.send || 0;
        st.maxSendMs = Math.max(st.maxSendMs, tm.send || 0);
        const total = performance.now() - meta.t0;
        st.totalMs += total; st.maxConvertMs = Math.max(st.maxConvertMs, total);
      }
      if (meta.resolve) meta.resolve(m.data ? new Uint8Array(m.data) : null);
    }
    settleIdle();
  } else if (m.t === 'ready' || m.t === 'error') {
    if (initWaiter) { const w = initWaiter; initWaiter = null; clearTimeout(w.timer); if (m.t === 'ready') w.resolve(); else w.reject(new Error(m.msg)); }
    else if (m.t === 'error') console.error('Frame worker error:', m.msg);
  }
}

function initWorker(w, h) {
  return new Promise((resolve, reject) => {
    if (!worker) {
      worker = new Worker(URL.createObjectURL(new Blob([workerSource()], { type: 'text/javascript' })));
      worker.onmessage = onWorkerMessage;
      worker.onerror = (ev) => { if (initWaiter) { const wt = initWaiter; initWaiter = null; clearTimeout(wt.timer); wt.reject(new Error(ev.message || 'worker failed')); } else console.error('Frame worker crashed', ev.message); };
    }
    const timer = setTimeout(() => { if (initWaiter) { initWaiter = null; reject(new Error('frame worker did not start')); } }, 8000);
    initWaiter = { resolve, reject, timer };
    if (!workerPortSent && port) {
      worker.postMessage({ t: 'init', w, h, poll: tune.poll, port }, [port]);
      workerPortSent = true;
      port = null;
    } else worker.postMessage({ t: 'init', w, h, poll: tune.poll });
  });
}

function teardownWorker() {
  if (worker) { try { worker.terminate(); } catch { /* ignore */ } }
  worker = null; inflight = 0; metas.clear();
  settleIdle();
}

function onFrameWorker() {
  if (inflight >= RING) { st.busySkips++; return; }
  const now = performance.now();
  const targets = [];
  for (const s of sinks) {
    const token = s.due(now);
    if (token !== null && token !== undefined && token !== false) targets.push({ k: s.kind, id: s.id(), idx: token === true ? 0 : token });
  }
  if (!targets.length) return;
  grabWorker(targets);
}

function grabWorker(targets, resolve) {
  const n = ++seq;
  inflight++;
  st.ticks++;
  metas.set(n, { targets, t0: performance.now(), resolve });
  createImageBitmap(compositor.canvas, { colorSpaceConversion: 'none' }).then(
    (bm) => worker.postMessage({ t: 'frame', bm, targets, seq: n }, [bm]),
    (err) => { console.error('createImageBitmap failed', err); onWorkerMessage({ data: { t: 'ack', seq: n, error: String(err) } }); },
  );
}

/* ------------------------------ main-thread mode ------------------------------ */
let conv = null;
let buf = null;
let grabbing = null;

function sendIpc(kind, id, token, b) {
  if (kind === 'enc') window.api.encFrame(id, token, b);
  else window.api.streamFrame(id, b);
}

function onFrameMain() {
  if (!conv) return;
  if (grabbing) { st.busySkips++; return; }
  const now = performance.now();
  const due = [];
  for (const s of sinks) {
    const token = s.due(now);
    if (token !== null && token !== undefined && token !== false) due.push([s, token]);
  }
  if (!due.length) return;
  st.ticks++;
  const t0 = performance.now();
  grabbing = conv.convert(compositor.canvas, buf)
    .then((b) => {
      const t1 = performance.now();
      for (const [s, token] of due) if (sinks.has(s)) { sendIpc(s.kind, s.id(), token, b); bump(s.kind, s.id()); }
      const t2 = performance.now();
      const tm = conv.timing || {};
      st.converted++;
      st.submitMs += tm.submit || 0; st.waitMs += tm.wait || 0; st.copyMs += tm.copy || 0;
      st.sendMs += t2 - t1; st.maxSendMs = Math.max(st.maxSendMs, t2 - t1);
      st.totalMs += t2 - t0; st.maxConvertMs = Math.max(st.maxConvertMs, t1 - t0);
    })
    .catch((err) => { console.error('Frame conversion failed', err); })
    .finally(() => { grabbing = null; settleIdle(); });
}

/* ------------------------------ public API ------------------------------ */
function releaseResources() {
  if (worker && mode === 'worker') { try { worker.postMessage({ t: 'release' }); } catch { /* ignore */ } }
  if (conv) { conv.dispose(); conv = null; buf = null; }
}

/** Get the converter ready for the current canvas size. Throws if no GPU path works. */
export async function prepare() {
  const { w, h } = compositor.getSize();
  if (mode && size && size.w === w && size.h === h && size.poll === tune.poll && (mode === 'worker') === !!(tune.worker && !workerFailed)) return;
  epoch++;
  await whenIdle();
  releaseResources();
  mode = null; size = null;
  if (tune.worker && !workerFailed && typeof OffscreenCanvas !== 'undefined' && (workerPortSent || port)) {
    try {
      await initWorker(w, h);
      mode = 'worker'; size = { w, h, poll: tune.poll };
      return;
    } catch (err) {
      console.warn('Frame worker unavailable, converting on the UI thread:', err.message || err);
      workerFailed = true;
      teardownWorker();
    }
  }
  conv = new Nv12Converter(w, h, null, 1);
  buf = new Uint8Array(conv.size);
  mode = 'main'; size = { w, h, poll: tune.poll };
}

export function addSink(sink) {
  sinks.add(sink);
  compositor.setFrameHook(() => { if (!sinks.size) return; if (mode === 'worker') onFrameWorker(); else if (mode === 'main') onFrameMain(); });
}

export function removeSink(sink) {
  sinks.delete(sink);
  if (sinks.size) return;
  compositor.setFrameHook(null);
  const mine = epoch;
  whenIdle().then(() => {
    if (sinks.size || mine !== epoch) return;
    releaseResources();
    mode = null; size = null;
  });
}

export function whenIdle() {
  if (!inflight && !grabbing) return Promise.resolve();
  return new Promise((r) => { idleWaiters.push(r); });
}

/** NV12 bytes of the canvas as it is right now (diagnostics / tests). */
export async function snapshot() {
  if (mode === 'worker') return new Promise((resolve) => grabWorker([{ k: 'page' }], resolve));
  if (mode === 'main') { const out = new Uint8Array(conv.size); await conv.convert(compositor.canvas, out); return out; }
  throw new Error('frames not prepared');
}
