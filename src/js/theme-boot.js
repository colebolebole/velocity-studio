// Applies the saved theme to <html> before the first paint, so the splash and the app never flash in the wrong
// colors. A classic (non-module) script on purpose: it runs synchronously in <head>. js/theme.js reuses it through
// window.VSTheme. See the theme notes at the top of styles.css.
(function () {
  const KEY = 'velocity-studio.state.v1';
  const DEFAULT_ACCENT = '#33c5e8';
  const SEEDS = ['--bg', '--panel', '--text', '--accent'];
  const isHex = (v) => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);

  function hsl(hex) {
    const n = parseInt(hex.slice(1), 16);
    const r = (n >> 16 & 255) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
    if (!d) return { h: 0, s: 0, l };
    const s = d / (1 - Math.abs(2 * l - 1));
    const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return { h: (h * 60 + 360) % 360, s, l };
  }

  /** CSS filter that turns the cyan logo V into the theme's accent (white for monochrome accents). */
  function vFilter(accent) {
    const a = hsl(accent);
    if (a.s < 0.18) return 'grayscale(1) brightness(1.75)';
    const base = hsl(DEFAULT_ACCENT);
    const rot = Math.round(a.h - base.h);
    const sat = Math.min(1.6, a.s / base.s).toFixed(2);
    const bri = Math.min(1.25, Math.max(0.9, a.l / base.l)).toFixed(2);
    return rot === 0 && sat === '1.00' && bri === '1.00' ? 'hue-rotate(0deg)' : `hue-rotate(${rot}deg) saturate(${sat}) brightness(${bri})`;
  }

  /** Settings.appearance -> { id, base, fx, seeds, accent } for <html>. Unknown or broken values fall back to Velocity. */
  function resolve(a) {
    a = a || {};
    const theme = typeof a.theme === 'string' ? a.theme : 'velocity';
    if (theme === 'carbonquartz') {
      const light = a.mode === 'system' ? matchMedia('(prefers-color-scheme: light)').matches : a.mode === 'quartz';
      return { id: light ? 'quartz' : 'carbon', base: light ? 'light' : 'dark', fx: 'flat', seeds: null, accent: light ? '#18181b' : '#ececef' };
    }
    if (theme.startsWith('custom:')) {
      const t = (Array.isArray(a.custom) ? a.custom : []).find((x) => x && `custom:${x.id}` === theme);
      if (t && [t.bg, t.panel, t.text, t.accent].every(isHex)) {
        return {
          id: 'custom', base: t.base === 'light' ? 'light' : 'dark', fx: t.fx === 'glow' ? 'glow' : 'flat',
          seeds: { '--bg': t.bg, '--panel': t.panel, '--text': t.text, '--accent': t.accent }, accent: t.accent,
        };
      }
    }
    const accent = isHex(a.accent) ? a.accent.toLowerCase() : DEFAULT_ACCENT;
    return { id: 'velocity', base: 'dark', fx: 'glow', seeds: accent === DEFAULT_ACCENT ? null : { '--accent': accent }, accent };
  }

  function apply(a) {
    const r = resolve(a);
    const el = document.documentElement;
    el.dataset.theme = r.id;
    el.dataset.base = r.base;
    el.dataset.fx = r.fx;
    for (const k of SEEDS) el.style.removeProperty(k);
    if (r.seeds) for (const [k, v] of Object.entries(r.seeds)) el.style.setProperty(k, v);
    el.style.setProperty('--v-filter', vFilter(r.accent));
    return r;
  }

  window.VSTheme = { apply, resolve, isHex, DEFAULT_ACCENT };
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { saved = null; }
  apply(saved && saved.settings && saved.settings.appearance);
})();
