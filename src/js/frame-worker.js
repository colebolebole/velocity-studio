// Runs the RGB -> NV12 conversion, the GPU read-back and the hand-off to the main process in a Worker,
// so none of it (nor the multi-megabyte copies it involves) happens on the UI thread.
//
// The UI thread sends one ImageBitmap of the composited canvas per frame; this worker uploads it to
// WebGL on an OffscreenCanvas, reads the NV12 result back through a ring of PBOs (several frames can be
// in flight), and transfers each finished frame over a MessagePort straight to the main process.
//
// The worker source is assembled from Nv12Converter.toString() (workers can't import local files from a
// file:// page), so workerMain() must not reference anything outside its own scope except Nv12Converter.
import { Nv12Converter, VERT, FRAG } from './nv12.js';

/** Frames that may be in flight in the worker (and PBOs in its ring). */
export const RING = 3;

/* eslint-disable no-undef */
function workerMain(RING_SIZE) {
  let port = null; // MessagePort to the main process (transferred in with the first init)
  let pollMode = 'lag'; // how to wait for the GPU: 'lag' | 'block' | 'spin' (see readHead / the frame handler)
  let idleTimer = 0;
  let conv = null;
  let frame = null; // the one NV12 read-back buffer, reused for every frame
  const pending = []; // { ticket, m, t0, t1 } in submission order
  let scheduled = false;
  let idleSpins = 0;
  const ch = new MessageChannel();

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    // Spin through the message queue (sub-millisecond) while the GPU is busy; back off to timers if it is slow.
    if (idleSpins > 400) setTimeout(pump, 1);
    else ch.port2.postMessage(0);
  }
  ch.port1.onmessage = () => pump();

  /** Read the oldest in-flight frame (blocking until the GPU has it) and hand it to its targets. */
  function readHead(skipReady) {
    const p = pending[0];
    if (!skipReady && !conv.ready(p.ticket)) return false;
    pending.shift();
    const t2 = performance.now();
    conv.read(p.ticket, frame);
    const t3 = performance.now();
    // The main process only receives *cloned* buffers (a transferred ArrayBuffer arrives as null in
    // MessagePortMain), and a clone copies synchronously, so one buffer is reused for every frame.
    let page = null;
    for (const tg of p.m.targets) {
      if (tg.k === 'page') { page = frame.slice().buffer; continue; } // tests / diagnostics: bytes go back to the UI thread
      if (port) port.postMessage({ k: tg.k, id: tg.id, idx: tg.idx, d: frame });
    }
    const t4 = performance.now();
    const ack = { t: 'ack', seq: p.m.seq, timing: { submit: p.t1 - p.t0, wait: skipReady ? 0 : t2 - p.t1, copy: t3 - t2, send: t4 - t3 } };
    if (page) { ack.data = page; self.postMessage(ack, [page]); } else self.postMessage(ack);
    return true;
  }

  function failAll(err) {
    // A failed read-back: drop everything in flight so the UI thread's bookkeeping stays correct.
    for (const p of pending.splice(0)) self.postMessage({ t: 'ack', seq: p.m.seq, error: String(err && err.message || err) });
    self.postMessage({ t: 'error', msg: String(err && err.message || err) });
  }

  /** 'spin' mode: poll the fences from the message loop. */
  function pump() {
    scheduled = false;
    let progressed = false;
    try {
      while (pending.length && readHead(false)) progressed = true;
    } catch (err) { failAll(err); return; }
    idleSpins = progressed ? 0 : idleSpins + 1;
    if (pending.length) schedule();
  }

  /** 'lag' / 'block' modes: read blocking, no polling. 'lag' leaves the newest frame on the GPU for one more tick. */
  function drain(keep) {
    clearTimeout(idleTimer);
    try {
      while (pending.length > keep) readHead(true);
    } catch (err) { failAll(err); return; }
    if (pending.length) idleTimer = setTimeout(() => drain(0), 24); // the next frame never came: don't strand this one
  }

  self.onmessage = (e) => {
    const m = e.data;
    if (m.t === 'init') {
      try {
        if (m.port) port = m.port;
        pollMode = m.poll || 'lag';
        if (conv) { conv.dispose(); conv = null; }
        pending.length = 0;
        clearTimeout(idleTimer);
        conv = new Nv12Converter(m.w, m.h, new OffscreenCanvas(4, 4), RING_SIZE);
        frame = new Uint8Array(conv.size);
        self.postMessage({ t: 'ready', hasPort: !!port });
      } catch (err) {
        self.postMessage({ t: 'error', msg: String(err && err.message || err) });
      }
    } else if (m.t === 'frame') {
      const t0 = performance.now();
      try {
        if (!conv) throw new Error('converter not initialised');
        const ticket = conv.submit(m.bm);
        pending.push({ ticket, m, t0, t1: performance.now() });
        idleSpins = 0;
        if (pollMode === 'spin') schedule();
        else drain(pollMode === 'block' ? 0 : 1);
      } catch (err) {
        self.postMessage({ t: 'ack', seq: m.seq, error: String(err && err.message || err) });
      } finally {
        try { m.bm.close(); } catch { /* already closed */ }
      }
    } else if (m.t === 'release') {
      clearTimeout(idleTimer);
      pending.length = 0;
      if (conv) { conv.dispose(); conv = null; }
    }
  };
}

export const workerSource = () => `const VERT = ${JSON.stringify(VERT)};\nconst FRAG = ${JSON.stringify(FRAG)};\n${Nv12Converter.toString()}\n(${workerMain.toString()})(${RING});\n`;
