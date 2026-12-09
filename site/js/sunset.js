// Pixel neon sunset. Drawn at a low resolution into an ImageData buffer, then scaled up with
// nearest-neighbour so every pixel stays a crisp square. Gradients are quantised to a short
// palette ramp and blended with 4x4 ordered (Bayer) dithering, the way pixel art does it.

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);
const bayer = (x, y) => BAYER[(y & 3) * 4 + (x & 3)];
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const mix = (c1, c2, t) => [lerp(c1[0], c2[0], t), lerp(c1[1], c2[1], t), lerp(c1[2], c2[2], t)];
const pack = (c) => (255 << 24) | ((c[2] & 255) << 16) | ((c[1] & 255) << 8) | (c[0] & 255);
export const hexToRgb = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

/** Build a discrete ramp of `n` packed colours from gradient stops [[t, [r,g,b]], ...]. */
function ramp(stops, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    let k = 0;
    while (k < stops.length - 2 && t > stops[k + 1][0]) k++;
    const [t0, c0] = stops[k];
    const [t1, c1] = stops[k + 1];
    out.push(mix(c0, c1, clamp((t - t0) / (t1 - t0), 0, 1)).map(Math.round));
  }
  return out;
}
/** Pick a ramp colour for position t in [0,1], dithered between neighbouring steps. */
function dither(r, t, x, y) {
  const p = clamp(t, 0, 1) * (r.length - 1);
  const i = Math.floor(p);
  return r[Math.min(r.length - 1, i + (p - i > bayer(x, y) ? 1 : 0))];
}

// The palette is tuned for the default cyan accent. Other accents rotate every hue by a share
// of how far the accent sits from cyan, in OKLCH, so lightness and saturation hold and the
// sunset changes mood (rosier, golder, greener) without going muddy.
const toLin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const toSrgb = (c) => Math.round(255 * clamp(c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055, 0, 1));
function toLch([r8, g8, b8]) {
  const r = toLin(r8), g = toLin(g8), b = toLin(b8);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [L, Math.hypot(A, B), Math.atan2(B, A)];
}
function fromLch([L, C, h]) {
  const A = C * Math.cos(h), B = C * Math.sin(h);
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  return [
    toSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    toSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    toSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}
const CYAN_HUE = toLch([51, 197, 232])[2];
const shift = (c, turn) => { if (!turn) return c; const [L, C, h] = toLch(c); return fromLch([L, C, h + turn]); };
const shiftStops = (stops, turn) => stops.map(([t, c]) => [t, shift(c, turn)]);

const BASE = {
  sky: [[0, [9, 6, 26]], [0.28, [27, 11, 58]], [0.52, [78, 18, 98]], [0.72, [164, 36, 108]], [0.88, [240, 84, 92]], [1, [255, 166, 96]]],
  sun: [[0, [255, 240, 150]], [0.45, [255, 178, 104]], [1, [255, 70, 140]]],
  sea: [[0, [64, 18, 88]], [0.25, [34, 11, 62]], [1, [7, 5, 18]]],
  back: [52, 18, 82], rim: [150, 44, 124], front: [22, 9, 40],
  cloud: [68, 22, 92], cloudLit: [255, 118, 140], horizon: [255, 150, 172],
  glowSea: [196, 64, 128], warmNear: [255, 92, 140], warmFar: [255, 190, 120], sunHot: [255, 214, 170],
};
/** Every palette, with all hues turned by `k` (and the sun's by `ks`), in radians. */
function makePal(k, ks) {
  return {
    SKY: ramp(shiftStops(BASE.sky, k), 14), SUN: ramp(shiftStops(BASE.sun, ks), 7), SEA: ramp(shiftStops(BASE.sea, k * 1.2), 8),
    BACK_RANGE: shift(BASE.back, k), BACK_RIM: shift(BASE.rim, k), FRONT_RANGE: shift(BASE.front, k),
    CLOUD: shift(BASE.cloud, k), CLOUD_LIT: shift(BASE.cloudLit, ks), HORIZON: shift(BASE.horizon, k),
    GLOW_SEA: shift(BASE.glowSea, k), WARM_NEAR: shift(BASE.warmNear, ks), WARM_FAR: shift(BASE.warmFar, ks), SUN_HOT: shift(BASE.sunHot, ks),
  };
}
/** The palette for an accent: hues turn by a share of the accent's signed distance from cyan. */
function tint(accentRgb) {
  let d = toLch(accentRgb)[2] - CYAN_HUE;
  d = Math.atan2(Math.sin(d), Math.cos(d));
  return makePal(d * 0.32, d * 0.07);
}
// Easter egg: the whole scene turned through the colour wheel, one palette per step.
const RAINBOW_STEPS = 24;
let rainbowPals = null;
const rainbow = () => (rainbowPals ||= Array.from({ length: RAINBOW_STEPS }, (_, i) => { const k = (i / RAINBOW_STEPS) * Math.PI * 2; return makePal(k, k); }));
const RAINBOW_WIPE = 0.9; // seconds for the rainbow to sweep in and back out

// Deterministic pseudo-random so the scene is the same on every visit.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createSunset(canvas) {
  const ctx = canvas.getContext('2d', { alpha: false });
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let W = 0, H = 0, P = 4, horizon = 0, sunX = 0, sunY = 0, sunR = 0;
  let img = null, buf = null, base = null;
  let stars = [], clouds = [], back = [], front = [];
  let accent = [51, 197, 232], accentTo = accent.slice();
  let logo = null; // { x, y, size } in CSS px
  let logoMask = null, logoMaskSize = 0;
  const logoImg = new Image();
  logoImg.src = canvas.dataset.logo || 'assets/logo-v.png';
  logoImg.onload = () => { logoMaskSize = 0; };
  let raf = 0, running = false, visible = true, last = 0, time = 0, retint = false;
  let pal = tint(accent);
  let rbFrom = 0, rbTo = 0, rbClock = 0; // rainbow window, in seconds of the page clock

  // The palette for one pixel: the accent's, or during the easter egg a diagonal rainbow band
  // that scrolls, sweeping in from the top and draining away the same way when it ends.
  function palAt(x, y) {
    if (!rbTo) return pal;
    const sweepIn = (rbClock - rbFrom) / RAINBOW_WIPE;
    const sweepOut = (rbClock - (rbTo - RAINBOW_WIPE)) / RAINBOW_WIPE;
    const edge = y / H - (x / W) * 0.25;
    if (edge > sweepIn * 1.3 - 0.25 || (sweepOut > 0 && edge < sweepOut * 1.3 - 0.25)) return pal;
    const band = Math.max(2, Math.round(H / 34));
    const i = Math.floor((y + x * 0.45) / band - rbClock * 6);
    return rainbow()[((i % RAINBOW_STEPS) + RAINBOW_STEPS) % RAINBOW_STEPS];
  }

  function layout() {
    const cw = canvas.clientWidth || innerWidth;
    const ch = canvas.clientHeight || innerHeight;
    P = clamp(Math.round(cw / 340), 3, 6);
    W = Math.ceil(cw / P);
    H = Math.ceil(ch / P);
    canvas.width = W;
    canvas.height = H;
    img = ctx.createImageData(W, H);
    buf = new Uint32Array(img.data.buffer);
    base = new Uint32Array(W * H);
    const portrait = ch > cw;
    horizon = Math.round(H * (portrait ? 0.86 : 0.71));
    sunR = Math.round(Math.min(W * (portrait ? 0.24 : 0.17), H * 0.24));
    sunX = Math.round(W * (portrait ? 0.62 : 0.68));
    sunY = horizon - Math.round(sunR * 0.42);

    const r = rng(7);
    stars = Array.from({ length: Math.round((W * horizon) / 260) }, () => ({
      x: Math.floor(r() * W), y: Math.floor(r() * horizon * 0.62),
      phase: r() * Math.PI * 2, speed: 0.6 + r() * 1.8, big: r() > 0.86,
    }));
    clouds = Array.from({ length: 6 }, (_, i) => ({
      y: Math.round(lerp(horizon * 0.5, horizon * 0.9, (i + r() * 0.6) / 6)),
      x: r() * W, len: Math.round(W * (0.12 + r() * 0.2)), rows: 1 + Math.floor(r() * 3), speed: 0.6 + r() * 1.4,
    }));
    // Mountain ranges: high at the edges, opening up where the sun sets.
    const ridge = (seed, lift, rough) => {
      const q = rng(seed);
      const ph = [q() * 6.3, q() * 6.3, q() * 6.3, q() * 6.3];
      return Array.from({ length: W }, (_, x) => {
        const side = clamp(Math.abs(x - sunX) / (W * 0.62), 0, 1);
        const n = 0.5 + 0.22 * Math.sin(x * 0.045 + ph[0]) + 0.16 * Math.sin(x * 0.11 + ph[1])
          + 0.08 * Math.sin(x * 0.29 + ph[2]) + 0.04 * Math.sin(x * 0.7 + ph[3]) * rough;
        return Math.round(horizon * lift * Math.pow(side, 1.35) * n);
      });
    };
    back = ridge(11, 0.58, 1);
    front = ridge(23, 0.36, 1.6);
    paintBase();
    logoMaskSize = 0;
  }

  // Static layer: sky with the sun's glow, mountains, sea gradient and the horizon line.
  function paintBase() {
    const glowR = sunR * 3.2;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        let c;
        if (y < horizon) {
          const d = Math.hypot((x - sunX) * 0.8, y - sunY);
          const glow = Math.max(0, 1 - d / glowR);
          const pp = palAt(x, y);
          c = dither(pp.SKY, y / horizon + glow * glow * 0.42, x, y);
          const bh = horizon - back[x];
          const fh = horizon - front[x];
          if (y >= fh) c = pp.FRONT_RANGE;
          else if (y >= bh) c = y === bh ? mix(pp.BACK_RANGE, pp.BACK_RIM, 0.75 + 0.25 * glow) : pp.BACK_RANGE;
        } else if (y === horizon) {
          c = palAt(x, y).HORIZON;
        } else {
          c = dither(palAt(x, y).SEA, (y - horizon) / (H - horizon), x, y);
        }
        base[y * W + x] = pack(c);
      }
    }
  }

  function setPx(x, y, c) {
    if (x >= 0 && x < W && y >= 0 && y < H) buf[y * W + x] = pack(c);
  }

  function drawStars(t) {
    for (const s of stars) {
      const k = 0.5 + 0.5 * Math.sin(t * s.speed + s.phase);
      if (k < 0.35) continue;
      const c = k > 0.8 ? [255, 236, 255] : [168, 130, 210];
      setPx(s.x, s.y, c);
      if (s.big && k > 0.85) { setPx(s.x - 1, s.y, [140, 100, 190]); setPx(s.x + 1, s.y, [140, 100, 190]); }
    }
  }

  function drawSun(t) {
    const scroll = (t * 4) % 6;
    for (let y = sunY - sunR; y < horizon; y++) {
      const dy = y - sunY;
      const half = Math.sqrt(Math.max(0, sunR * sunR - dy * dy));
      if (half <= 0) continue;
      // Stripes cut through the lower half and widen toward the horizon.
      if (dy > -sunR * 0.3) {
        const band = (dy + sunR + scroll) % 6;
        const gap = 1 + ((dy + sunR * 0.3) / (sunR * 1.3)) * 3.4;
        if (band < gap - 1) continue;
      }
      const v = (y - (sunY - sunR)) / (sunR * 2);
      for (let x = Math.ceil(sunX - half); x <= Math.floor(sunX + half); x++) {
        if (y >= horizon - front[x] || y >= horizon - back[x]) continue; // behind the mountains
        setPx(x, y, dither(palAt(x, y).SUN, v, x, y));
      }
    }
  }

  function drawClouds(t) {
    for (const cl of clouds) {
      const x0 = ((cl.x + t * cl.speed) % (W + cl.len)) - cl.len;
      for (let r = 0; r < cl.rows; r++) {
        const inset = r * 3;
        const y = cl.y + r;
        const lit = r === cl.rows - 1;
        for (let x = Math.round(x0 + inset); x < x0 + cl.len - inset; x++) {
          if (y >= horizon - back[x | 0]) continue;
          const pc = palAt(x, y);
          setPx(x, y, lit ? mix(pc.CLOUD_LIT, pc.CLOUD, clamp(Math.abs(x - sunX) / (W * 0.5), 0, 1)) : pc.CLOUD);
        }
      }
    }
  }

  function drawSea(t) {
    const depth = H - horizon;
    for (let y = horizon + 1; y < H; y++) {
      const d = y - horizon;
      const f = d / depth;
      const width = sunR * (0.55 + f * 0.95);
      const rowSpeed = 1.4 + (d % 5) * 0.35;
      for (let x = Math.floor(sunX - width); x <= sunX + width; x++) {
        const e = Math.abs(x - sunX) / width;
        const wave = Math.sin(x * 0.42 + d * 1.9 + t * rowSpeed) + Math.sin(x * 0.13 - t * 0.9 + d * 0.7);
        if ((d < 4 || d % 2 === 0) && wave > 0.55 + e * 1.6 + f * 0.3) {
          const pw = palAt(x, y);
          setPx(x, y, e < 0.35 && d < 3 ? pw.SUN_HOT : mix(pw.WARM_NEAR, pw.WARM_FAR, clamp(f * 1.4, 0, 1)));
        }
      }
      // The sky's afterglow on the water just below the horizon.
      if (d <= 3) {
        for (let x = 0; x < W; x++) {
          if (Math.abs(x - sunX) > width && bayer(x, y) < 0.42 - d * 0.1 && Math.sin(x * 0.21 + t * 0.8 + d * 2) > 0.1) setPx(x, y, palAt(x, y).GLOW_SEA);
        }
      }
      // Neon glints in the page's accent colour, scattered across the water.
      const gx = Math.floor(((Math.sin(d * 12.9898) * 43758.5453) % 1 + 1) % 1 * W);
      if (Math.sin(t * 2.3 + d * 3.1) > 0.82) {
        setPx(gx, y, accent);
        if (f > 0.4) setPx(gx + 1, y, mix(accent, [10, 6, 24], 0.4));
      }
    }
    // A thin neon rim along the front range, picking up the accent.
    for (let x = 0; x < W; x++) {
      if (front[x] > 1) {
        const near = 1 - clamp(Math.abs(x - sunX) / (W * 0.55), 0, 1);
        setPx(x, horizon - front[x], mix(palAt(x, horizon - front[x]).FRONT_RANGE, accent, 0.35 + near * 0.4));
      }
    }
  }

  // The bouncing V, mirrored in the water while it flies above the horizon.
  function drawReflection(t) {
    if (!logo || !logoImg.complete || !logoImg.naturalWidth) return;
    const s = Math.max(4, Math.round(logo.size / P));
    if (s !== logoMaskSize) {
      const oc = document.createElement('canvas');
      oc.width = oc.height = s;
      const octx = oc.getContext('2d');
      octx.drawImage(logoImg, 0, 0, s, s);
      const a = octx.getImageData(0, 0, s, s).data;
      logoMask = new Uint8Array(s * s);
      for (let i = 0; i < s * s; i++) logoMask[i] = a[i * 4 + 3] > 110 ? 1 : 0;
      logoMaskSize = s;
    }
    const left = Math.round(logo.x / P - s / 2);
    const top = Math.round(logo.y / P - s / 2);
    // Mirror line: the horizon while the V flies in the sky; once it drops toward the water,
    // the water just below it, so the reflection follows it all the way down without a gap.
    const gap = Math.max(1, Math.round(s * 0.05));
    const mirror = Math.max(horizon, top + s + gap);
    const tint = mix(accent, [20, 8, 40], 0.22);
    const dim = mix(accent, [20, 8, 40], 0.5);
    for (let sy = 0; sy < s; sy++) {
      const ry = 2 * mirror - (top + sy);
      if (ry <= horizon || ry >= H) continue;
      const fade = 1 - 0.6 * ((ry - mirror) / Math.max(1, H - horizon));
      const wob = Math.round(Math.sin(ry * 0.7 + t * 3.2) * 1.2);
      for (let sx = 0; sx < s; sx++) {
        if (!logoMask[sy * s + sx]) continue;
        const x = left + sx + wob;
        // Solid on even rows, broken on odd ones: reads as the V on rippling water.
        const b = bayer(x, ry);
        if ((ry & 1) === 0 ? b < 0.9 * fade : b < 0.4 * fade) setPx(x, ry, (ry & 1) === 0 ? tint : dim);
      }
    }
  }

  function render(t) {
    let moving = false;
    for (let i = 0; i < 3; i++) {
      accent[i] = lerp(accent[i], accentTo[i], 0.09);
      if (Math.abs(accent[i] - accentTo[i]) < 0.6) accent[i] = accentTo[i]; else moving = true;
    }
    rbClock = performance.now() / 1000;
    if (rbTo && rbClock > rbTo) { rbTo = 0; retint = true; }
    if (moving || retint) pal = tint(accent.map(Math.round));
    if (moving || retint || rbTo) { paintBase(); retint = moving; }
    buf.set(base);
    drawStars(t);
    drawSun(t);
    drawClouds(t);
    drawSea(t);
    drawReflection(t);
    ctx.putImageData(img, 0, 0);
  }

  // Pixel art runs at a deliberate 30 fps; anything smoother looks like video, not sprites.
  function frame(now) {
    raf = requestAnimationFrame(frame);
    if (now - last < 32) return;
    time += Math.min(0.1, (now - last) / 1000);
    last = now;
    render(time);
  }
  function start() {
    if (reduced) { render(0); return; }
    if (running || !visible || document.hidden) return;
    running = true;
    last = performance.now();
    raf = requestAnimationFrame(frame);
  }
  function stop() { running = false; cancelAnimationFrame(raf); }

  layout();
  render(0);
  new ResizeObserver(() => { layout(); render(time); }).observe(canvas);
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; visible ? start() : stop(); }).observe(canvas);
  document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));

  return {
    start,
    setAccent(hex) { accentTo = hexToRgb(hex); retint = true; if (reduced) { accent = accentTo.slice(); render(0); } },
    setLogo(state) { logo = state; },
    /** Easter egg: rainbow for `seconds`. */
    rainbow(seconds) {
      rbFrom = performance.now() / 1000;
      rbTo = rbFrom + seconds;
      if (reduced) {
        render(0);
        setTimeout(() => render(0), RAINBOW_WIPE * 1000 + 50);
        setTimeout(() => render(0), seconds * 1000 + 50);
      }
    },
    get rainbowing() { return rbTo > performance.now() / 1000; },
    get canvas() { return canvas; },
  };
}
