// Plays the app's real interface on the website: a cursor switches scenes, records, stops and compresses
// the clip. The markup and stylesheet are the app's own; this script only does what the app's code would
// (the same classes, labels and V loader), plus the cursor. Nothing here records or encodes anything.
import { createVLoader } from './vloader.js';
import { fmtTime, fmtBytes } from './util.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ---------- a clock that only runs while the demo is on screen ---------- */
let clock = 0, last = 0, playing = false, raf = 0;
const waiters = new Set();
const everyFrame = new Set();
const tick = (t) => {
  raf = 0;
  if (!playing) return;
  // Cap each step at about two frames: a hiccup slows things down instead of making them jump.
  const dt = Math.min(34, t - (last || t));
  clock += dt;
  last = t;
  for (const f of everyFrame) f(dt);
  for (const w of [...waiters]) w();
  raf = requestAnimationFrame(tick);
};
const until = (done) => new Promise((resolve) => {
  const w = () => { if (done()) { waiters.delete(w); resolve(); } };
  waiters.add(w);
});
const sleep = (ms) => { const end = clock + ms; return until(() => clock >= end); };
const tween = (ms, step) => { const t0 = clock; return until(() => { const p = Math.min(1, (clock - t0) / ms); step(p); return p >= 1; }); };

/* ---------- cursor ---------- */
const cursor = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
cursor.setAttribute('viewBox', '0 0 16 24');
cursor.setAttribute('class', 'sim-cursor');
cursor.innerHTML = '<path d="M1.5 1.5v18l4.4-4.2 3 6.9 2.9-1.2-3-6.8h6.1z" fill="#fff" stroke="#0b0f11" stroke-width="1.3" stroke-linejoin="round"/>';
document.body.append(cursor);
let cx = 1040, cy = 560;
// Position with `translate`, which applies before `scale`: the press-down shrink then happens in place.
const place = () => { cursor.style.translate = `${cx}px ${cy}px`; };

// Minimum-jerk profile: how a hand actually moves a mouse.
const ease = (p) => p * p * p * (10 - p * (15 - 6 * p));
const centre = (el) => { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
const moveTo = (target) => {
  const [x, y] = target instanceof Element ? centre(target) : target;
  const x0 = cx, y0 = cy, d = Math.hypot(x - x0, y - y0);
  const bend = Math.min(0.16, 40 / Math.max(d, 1));
  const mx = (x0 + x) / 2 + (y - y0) * bend, my = (y0 + y) / 2 - (x - x0) * bend;
  return tween(520 + d * 0.75, (p) => {
    const e = ease(p), a = (1 - e) * (1 - e), b = 2 * (1 - e) * e, c = e * e;
    cx = a * x0 + b * mx + c * x; cy = a * y0 + b * my + c * y;
    place();
  });
};

// Real :hover can't come from a synthetic cursor, so the copied stylesheet also matches .hover / .press.
const hoverables = $$('button, .row-item, .cmp-chip');
let hovered = null;
everyFrame.add(() => {
  let hit = null;
  for (const el of hoverables) {
    if (!el.offsetParent) continue;
    const r = el.getBoundingClientRect();
    if (cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom) hit = el; // innermost wins (later in DOM)
  }
  if (hit !== hovered) { hovered?.classList.remove('hover'); hit?.classList.add('hover'); hovered = hit; }
});
const click = async () => {
  const target = hovered;
  cursor.classList.add('down');
  target?.classList.add('press');
  const r = document.createElement('i');
  r.className = 'sim-ripple';
  r.style.left = `${cx}px`; r.style.top = `${cy}px`;
  document.body.append(r);
  r.addEventListener('animationend', () => r.remove());
  await sleep(120);
  cursor.classList.remove('down');
  target?.classList.remove('press');
};

/* ---------- the app's own state changes ---------- */
const rows = $$('#scene-list .row-item');
const row = (name) => rows.find((r) => r.textContent.includes(name));
const setScene = (name, key) => {
  for (const r of rows) r.classList.toggle('active', r === row(name));
  for (const s of $$('.sim-scene')) s.classList.toggle('on', s.dataset.scene === key);
};

const recBtn = $('#btn-record');
const idleRecHTML = recBtn.innerHTML;
const kbd = recBtn.querySelector('kbd')?.outerHTML || '';
const STOP = '<svg class="ic" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"/></svg>'; // icon('stop', 18) from the app
const mbps = parseFloat(($('#st-enc')?.textContent.match(/([\d.]+)\s*Mbps/) || [])[1]) || 16;
const setRecording = (on) => {
  recBtn.classList.toggle('recording', on);
  recBtn.innerHTML = on ? `${STOP}<span>Stop Recording</span>${kbd}` : idleRecHTML;
  $('#btn-pause').disabled = !on;
  $('#rec-dot').className = `rec-dot ${on ? 'recording' : 'idle'}`;
  $('#rec-label').textContent = on ? 'REC' : 'Ready';
  $('#rec-time').textContent = '00:00:00';
  $('#rec-size').textContent = '';
  document.body.classList.toggle('is-recording', on);
  document.body.classList.toggle('is-active-rec', on);
};

const sec = $('#compress-sec');
const loader = createVLoader({ className: 'cmp-vl' });
$('.cmp-v', sec).append(loader);
const showCmp = (k) => {
  $('.cmp-idle', sec).hidden = k !== 'idle';
  $('.cmp-busy', sec).hidden = k !== 'busy';
  $('.cmp-done', sec).hidden = k !== 'done';
};

/* ---------- status bar and meters keep breathing like the live app ---------- */
let cpuBase = 21;
let statusT = 0;
everyFrame.add((dt) => {
  statusT += dt;
  if (statusT < 1000) return;
  statusT = 0;
  $('#st-fps').textContent = `${(59.9 + Math.random() * 0.25).toFixed(1)} fps`;
  $('#st-cpu').textContent = `CPU ${(cpuBase + Math.random() * 4).toFixed(1)}%`;
});

const meters = $$('canvas.meter').map((canvas, i) => ({ canvas, sm: [0, 0], hold: [-60, -60], holdT: [0, 0], phase: Math.random() * 10, mic: i === 1 }));
const dbPos = (db) => Math.max(0, Math.min(1, (db + 60) / 60));
let t = 0;
everyFrame.add((dt) => {
  t += dt / 1000;
  for (const m of meters) {
    const c = m.canvas, dpr = window.devicePixelRatio || 1;
    const w = Math.floor(c.clientWidth * dpr), hh = Math.floor(c.clientHeight * dpr);
    if (!w || !hh) continue;
    if (c.width !== w || c.height !== hh) { c.width = w; c.height = hh; }
    const g = c.getContext('2d');
    g.clearRect(0, 0, w, hh);
    const barH = Math.floor((hh - dpr) / 2);
    const grad = g.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, '#2fbf62'); grad.addColorStop(0.7, '#2fbf62'); grad.addColorStop(0.78, '#e6c93a');
    grad.addColorStop(0.9, '#e6c93a'); grad.addColorStop(0.95, '#e5483f'); grad.addColorStop(1, '#e5483f');
    for (let i = 0; i < 2; i++) {
      // Desktop audio: steady music-like level; mic: speech-like bursts.
      const ph = m.phase + i * 0.7;
      const peak = m.mic
        ? (Math.sin(t * 0.9 + ph) > 0.2 ? -30 + 10 * Math.abs(Math.sin(t * 7.3 + ph)) + Math.random() * 6 : -60)
        : -14 + 4 * Math.sin(t * 2.1 + ph) + 3 * Math.sin(t * 5.7 + ph * 2) + Math.random() * 3;
      const target = dbPos(peak);
      m.sm[i] = target > m.sm[i] ? target : m.sm[i] + (target - m.sm[i]) * 0.16;
      if (peak > m.hold[i] || t - m.holdT[i] > 1.5) { m.hold[i] = peak; m.holdT[i] = t; }
      const y = Math.floor(i * (barH + dpr));
      g.fillStyle = '#0f1e24';
      g.fillRect(0, y, w, barH);
      const fillW = Math.floor(w * m.sm[i]);
      if (fillW > 0) {
        g.fillStyle = grad;
        g.fillRect(0, y, fillW, barH);
        g.fillStyle = 'rgba(233, 251, 255, .9)';
        g.fillRect(Math.max(0, fillW - Math.ceil(dpr * 1.5)), y, Math.ceil(dpr * 1.5), barH);
      }
      const hx = Math.floor(w * dbPos(m.hold[i]));
      if (hx > 2) { g.fillStyle = '#e3f1f5'; g.fillRect(hx - Math.ceil(dpr), y, Math.ceil(dpr * 1.5), barH); }
    }
    g.fillStyle = 'rgba(4,9,11,0.9)';
    for (let db = -50; db <= -5; db += 10) g.fillRect(Math.floor(w * dbPos(db)), 0, Math.max(1, Math.round(dpr)), hh);
  }
});

/* ---------- text sources, drawn like the app's renderText() in resources.js ---------- */
function renderText(c, text, p = { fontSize: 120, bold: true, italic: true, fontFamily: 'Segoe UI Variable Display', color: '#ffffff' }) {
  const size = p.fontSize;
  const font = `${p.italic ? 'italic ' : ''}${p.bold ? '700 ' : '400 '}${size}px "${p.fontFamily}", sans-serif`;
  const g0 = document.createElement('canvas').getContext('2d');
  g0.font = font;
  const lh = Math.round(size * 1.22), pad = Math.round(size * 0.1);
  c.width = Math.max(8, Math.ceil(g0.measureText(text).width + pad * 2));
  c.height = Math.max(8, lh + pad * 2);
  const g = c.getContext('2d');
  g.font = font; g.textBaseline = 'middle'; g.fillStyle = p.color;
  g.fillText(text, pad, pad + lh / 2);
}
document.fonts.ready.then(() => { for (const c of $$('.sim-text')) renderText(c, c.dataset.text); });

/* ---------- the story ---------- */
async function story() {
  await document.fonts.ready;
  place();
  cursor.classList.add('on');
  for (;;) {
    await sleep(900);
    await moveTo(row('Just Chatting')); await click(); setScene('Just Chatting', 'chat');
    await sleep(800);
    await moveTo(recBtn); await click(); setRecording(true); cpuBase = 29;
    // The timer runs 3x fast so the loop stays short; the size grows at the encoder's bitrate.
    const rec = tween(5000, (p) => {
      const ms = p * 15000;
      $('#rec-time').textContent = fmtTime(ms);
      $('#rec-size').textContent = fmtBytes((mbps * 1e6 / 8) * (ms / 1000));
    });
    await sleep(500); await moveTo([cx + 70, cy - 150]);
    await rec;
    await moveTo(recBtn); await click(); setRecording(false); cpuBase = 21;
    sec.classList.add('open'); showCmp('idle');
    await sleep(1000);
    await moveTo($('.cmp-chip[data-mb="10"]', sec)); await click();
    showCmp('busy'); loader.jumpTo(0); loader.setBusy(false); loader.start(); cpuBase = 64;
    const work = tween(3200, (p) => {
      // Pass 1 (analysis) is the first 45%, as in the app.
      $('.cmp-phase', sec).textContent = p < 0.45 ? 'Analyzing' : 'Compressing';
      $('.cmp-pct', sec).textContent = `${Math.round(p * 100)}%`;
      loader.setProgress(p);
    });
    await sleep(400); await moveTo([cx + 120, cy + 40]);
    await work;
    loader.stop(); cpuBase = 21;
    $('.cmp-done-bytes', sec).textContent = '9.6 MB';
    $('.cmp-done-sub', sec).textContent = 'under 10 MB · ready to share';
    showCmp('done');
    await sleep(2600);
    await moveTo($('.cmp-x2', sec)); await click(); sec.classList.remove('open');
    await sleep(700);
    await moveTo(row('Starting Soon')); await click(); setScene('Starting Soon', 'soon');
  }
}

/* The page that embeds this decides when it plays (only while it's on screen). */
let started = false;
const setPlaying = (on) => {
  playing = on && !document.hidden && !reduced;
  if (playing && !raf) { last = 0; raf = requestAnimationFrame(tick); }
  if (playing && !started) { started = true; story(); }
};
let wanted = window === window.top;
addEventListener('message', (e) => {
  if (e.origin !== location.origin || typeof e.data?.play !== 'boolean') return;
  wanted = e.data.play;
  setPlaying(wanted);
});
document.addEventListener('visibilitychange', () => setPlaying(wanted));
setPlaying(wanted);
