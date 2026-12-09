import { createSunset } from './sunset.js';
import { createBounce } from './bounce.js';

// Velocity Studio's accent presets, in the order the app's Appearance settings list them.
const ACCENTS = [
  ['#33c5e8', 'Cyan'], ['#4f8cff', 'Blue'], ['#8b6cff', 'Violet'], ['#e85dbe', 'Magenta'],
  ['#ff5c5c', 'Coral'], ['#ff9a3d', 'Amber'], ['#3ddc84', 'Mint'], ['#c9d64a', 'Lime'],
];
const REPO = 'colebolebole/velocity-studio';
const root = document.documentElement;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ---------- hero: sunset + bouncing V, sharing one accent that moves on with every bounce ---------- */
const hero = document.querySelector('.hero');
const sunset = createSunset(hero.querySelector('.sunset'));
let accentIndex = 0;

function nextAccent() {
  accentIndex = (accentIndex + 1) % ACCENTS.length;
  const [hex, name] = ACCENTS[accentIndex];
  root.style.setProperty('--accent', hex);
  sunset.setAccent(hex);
  return [hex, name];
}

createBounce(hero, {
  onMove: (s) => sunset.setLogo(s),
  onBounce: () => nextAccent()[0],
  onCorner: () => ACCENTS[accentIndex][0],
  onClick: () => { spamCheck(); return nextAccent()[0]; },
});

/* ---------- easter egg: spam-click the V and the sunset goes rainbow for 10 seconds ---------- */
const RAINBOW_SECONDS = 10;
const clicks = [];
let rainbowTimer = 0;
function spamCheck() {
  const now = performance.now();
  clicks.push(now);
  while (clicks.length && now - clicks[0] > 1500) clicks.shift();
  if (clicks.length < 5 || sunset.rainbowing) return;
  clicks.length = 0;
  sunset.rainbow(RAINBOW_SECONDS);
  root.classList.add('rainbow');
  // The page accent runs round the wheel with it, a little faster than the bounces do.
  clearInterval(rainbowTimer);
  rainbowTimer = setInterval(nextAccent, 420);
  setTimeout(() => {
    clearInterval(rainbowTimer);
    root.classList.remove('rainbow');
  }, RAINBOW_SECONDS * 1000);
}
sunset.start();

/* ---------- nav picks up a backdrop once the hero scrolls away ---------- */
const nav = document.querySelector('.nav');
new IntersectionObserver(([e]) => nav.classList.toggle('solid', !e.isIntersecting), { rootMargin: '-72px 0px 0px 0px' })
  .observe(hero.querySelector('.hero-sentinel'));

/* ---------- latest release: version label and a direct installer link ---------- */
(async () => {
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { Accept: 'application/vnd.github+json' } });
    if (!res.ok) return;
    const rel = await res.json();
    const exe = (rel.assets || []).find((a) => /Setup.*\.exe$/i.test(a.name));
    const version = String(rel.tag_name || '').replace(/^v/, '');
    for (const el of document.querySelectorAll('[data-version]')) if (version) el.textContent = `v${version}`;
    if (exe) for (const a of document.querySelectorAll('[data-download]')) a.href = exe.browser_download_url;
  } catch { /* offline or rate-limited: the links already point at the releases page */ }
})();

/* ---------- frame strips: the measured repeat rates, two seconds at 60 fps ---------- */
// 17% of 120 frames is about 20 repeats on the old path; under 1% is about 1 on the new one.
const OLD_REPEATS = new Set([4, 9, 15, 22, 23, 31, 38, 44, 47, 55, 61, 68, 69, 77, 83, 90, 96, 101, 108, 115]);
const NEW_REPEATS = new Set([73]);
for (const strip of document.querySelectorAll('.strip')) {
  const repeats = strip.dataset.path === 'old' ? OLD_REPEATS : NEW_REPEATS;
  const frag = document.createDocumentFragment();
  for (let i = 0; i < 120; i++) {
    const cell = document.createElement('i');
    if (repeats.has(i)) cell.className = 'rep';
    cell.style.setProperty('--i', i);
    frag.append(cell);
  }
  strip.append(frag);
}
const pipeline = document.querySelector('.pipeline-visual');
if (pipeline && !reduced) {
  new IntersectionObserver(([e]) => pipeline.classList.toggle('play', e.isIntersecting), { threshold: 0.35 }).observe(pipeline);
}

/* ---------- Velocity Link: the sender shows the live hero, the receiver gets it a beat later ---------- */
const link = document.querySelector('.link-visual');
if (link) {
  const screens = [...link.querySelectorAll('canvas')];
  const ctxs = screens.map((c) => { const x = c.getContext('2d'); x.imageSmoothingEnabled = false; return x; });
  const src = sunset.canvas;
  const history = [];
  let raf = 0;
  const draw = () => {
    raf = requestAnimationFrame(draw);
    for (const c of screens) {
      const w = Math.round(c.clientWidth / 2), h = Math.round(c.clientHeight / 2);
      if (c.width !== w || c.height !== h) { c.width = w; c.height = h; c.getContext('2d').imageSmoothingEnabled = false; }
    }
    // Crop the hero to the screens' aspect ratio, centred on the sun side.
    const [a] = screens;
    const ar = a.width / a.height;
    let sh = src.height * 0.82, sw = sh * ar;
    if (sw > src.width) { sw = src.width; sh = sw / ar; }
    const sx = clamp(src.width * 0.68 - sw / 2, 0, src.width - sw), hz = src.height * (src.height > src.width ? 0.86 : 0.71);
    const sy = clamp(hz - sh * 0.62, 0, src.height - sh);
    ctxs[0].drawImage(src, sx, sy, sw, sh, 0, 0, a.width, a.height);
    // The receiver draws the frame from about one display refresh ago (~16 ms).
    const snap = ctxs[0].getImageData(0, 0, a.width, a.height);
    history.push(snap);
    if (history.length > 2) history.shift();
    ctxs[1].putImageData(history[0], 0, 0);
  };
  new IntersectionObserver(([e]) => {
    if (e.isIntersecting && !raf) draw();
    else if (!e.isIntersecting) { cancelAnimationFrame(raf); raf = 0; }
  }).observe(link);
}

/* ---------- the page closes on a second sunset: a dithered dusk band, drawn once ---------- */
const dusk = document.querySelector('.dusk');
if (dusk) {
  const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
  const STOPS = [[0, [10, 6, 24]], [0.35, [30, 12, 60]], [0.62, [86, 20, 100]], [0.82, [176, 40, 108]], [0.94, [240, 86, 92]], [1, [255, 160, 96]]];
  const STEPS = 12;
  const pal = Array.from({ length: STEPS }, (_, i) => {
    const t = i / (STEPS - 1);
    let k = 0;
    while (k < STOPS.length - 2 && t > STOPS[k + 1][0]) k++;
    const [t0, c0] = STOPS[k], [t1, c1] = STOPS[k + 1];
    const f = (t - t0) / (t1 - t0);
    return c0.map((v, j) => Math.round(v + (c1[j] - v) * f));
  });
  const paint = () => {
    const P = Math.max(3, Math.round(dusk.clientWidth / 340));
    const W = Math.ceil(dusk.clientWidth / P), H = Math.ceil(dusk.clientHeight / P);
    if (!W || !H) return;
    dusk.width = W; dusk.height = H;
    const ctx = dusk.getContext('2d');
    const img = ctx.createImageData(W, H);
    const sunX = W * 0.72, sunR = Math.min(W * 0.16, H * 0.5), horizon = H;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const glow = Math.max(0, 1 - Math.hypot((x - sunX) * 0.8, y - horizon) / (sunR * 3));
        const p = Math.min(1, Math.pow(y / H, 2.6) + glow * glow * 0.35) * (STEPS - 1);
        const i = Math.floor(p);
        let c = pal[Math.min(STEPS - 1, i + ((p - i) * 16 > BAYER[(y & 3) * 4 + (x & 3)] ? 1 : 0))];
        // The sun just breaking the bottom edge, striped like the hero's.
        const d = Math.hypot(x - sunX, y - horizon);
        if (d < sunR * 0.62 && (horizon - y) % 4 !== 1) c = y > horizon - sunR * 0.3 ? [255, 96, 140] : [255, 200, 120];
        const o = (y * W + x) * 4;
        img.data[o] = c[0]; img.data[o + 1] = c[1]; img.data[o + 2] = c[2]; img.data[o + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  };
  new ResizeObserver(paint).observe(dusk);
}

/* ---------- keycaps press like real keys ---------- */
for (const key of document.querySelectorAll('.keycap')) {
  key.addEventListener('pointerdown', () => key.classList.add('down'));
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) key.addEventListener(ev, () => key.classList.remove('down'));
}

/* ---------- the app's real interface plays over its screenshot, only while it's on screen ---------- */
const shotFig = document.querySelector('.shot .window');
const live = shotFig?.querySelector('.app-live');
if (live && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
  const fit = () => { live.style.transform = `scale(${shotFig.clientWidth / 1400})`; };
  new ResizeObserver(fit).observe(shotFig);
  let inView = false;
  const send = () => live.contentWindow?.postMessage({ play: inView }, location.origin);
  live.addEventListener('load', () => { live.classList.add('ready'); send(); });
  new IntersectionObserver(([e]) => { if (e.isIntersecting && !live.src) live.src = live.dataset.src; }, { rootMargin: '600px 0px' }).observe(shotFig);
  new IntersectionObserver(([e]) => { inView = e.intersectionRatio >= 0.4; send(); }, { threshold: [0, 0.4] }).observe(shotFig);
}

/* ---------- compression: one square per megabyte, the output pops in when it comes into view ---------- */
const squeeze = document.querySelector('.squeeze');
if (squeeze) {
  for (const row of squeeze.querySelectorAll('.sq-cells')) {
    const mb = parseFloat(row.dataset.mb), out = !!row.closest('.sq-out');
    const n = out ? 10 : Math.ceil(mb);
    for (let i = 0; i < n; i++) {
      const c = document.createElement('i');
      const f = Math.min(1, Math.max(0, mb - i));
      if (f <= 0) c.className = 'slot';
      else if (f < 1) { c.className = 'part'; c.style.setProperty('--f', `${Math.round(f * 100)}%`); }
      c.style.setProperty('--i', i);
      row.insertBefore(c, row.querySelector(".sq-target"));
    }
  }
  const count = squeeze.querySelector('[data-count]');
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    squeeze.classList.add('armed');
    count.textContent = '0.0 MB';
    new IntersectionObserver(([e], io) => {
      if (!e.isIntersecting) return;
      io.disconnect();
      squeeze.classList.add('play');
      const to = parseFloat(squeeze.dataset.to), t0 = performance.now() + 250, dur = 9 * 55 + 500;
      const step = (t) => {
        const p = Math.min(1, Math.max(0, (t - t0) / dur));
        count.textContent = `${(to * (1 - Math.pow(1 - p, 3))).toFixed(1)} MB`;
        if (p < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }, { threshold: 0.5 }).observe(squeeze);
  }
}
