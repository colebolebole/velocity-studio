// Themes: built-ins (Velocity with any accent, Carbon / Quartz) and custom themes built from four base colors.
// js/theme-boot.js does the actual work on <html> (it also runs before first paint); this module keeps the rest of
// the app in step: window chrome (title-bar buttons, window background), canvas-drawn meters, and theme files.
import { state, emit } from './store.js';
import { uid } from './util.js';

const boot = window.VSTheme;
export const DEFAULT_ACCENT = boot.DEFAULT_ACCENT;
export const isHex = boot.isHex;

/** Accent suggestions for Velocity (the first is the signature cyan). */
export const ACCENTS = [
  ['#33c5e8', 'Cyan'], ['#4f8cff', 'Blue'], ['#8b6cff', 'Violet'], ['#e85dbe', 'Magenta'],
  ['#ff5c5c', 'Coral'], ['#ff9a3d', 'Amber'], ['#3ddc84', 'Mint'], ['#c9d64a', 'Lime'],
];

/** Colors the canvas-drawn parts (audio meters) read, refreshed on every theme change. */
export const paint = { track: '#0f1e24', tick: 'rgba(4,9,11,.9)', edge: 'rgba(233,251,255,.9)', hold: '#e3f1f5' };

// Resolve any CSS color (oklch(), color-mix(), var()) to #rrggbb by painting one pixel.
let probe = null;
let probeCtx = null;
function resolveColor(cssValue) {
  if (!probe) {
    probe = document.createElement('i');
    probe.style.cssText = 'position:absolute;width:0;height:0;visibility:hidden';
    probe.style.setProperty('transition', 'none', 'important'); // read the target color, not a cross-fade frame
    document.body.append(probe);
    probeCtx = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
  }
  probe.style.color = cssValue;
  probeCtx.clearRect(0, 0, 1, 1);
  probeCtx.fillStyle = getComputedStyle(probe).color;
  probeCtx.fillRect(0, 0, 1, 1);
  const [r, g, b] = probeCtx.getImageData(0, 0, 1, 1).data;
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}

let current = null;
export const currentTheme = () => current;

/** Apply settings.appearance (or a draft of it, for live preview in Settings). */
let fadeTimer = 0;
export function applyTheme(appearance = state.settings.appearance) {
  const prev = current;
  const next = boot.resolve(appearance);
  // Cross-fade when switching to another theme (not while dragging a color, and not during a recording).
  if (prev && (prev.id !== next.id || prev.base !== next.base) && !document.body.classList.contains('is-active-rec')) {
    const root = document.documentElement;
    root.classList.add('theme-fade');
    clearTimeout(fadeTimer);
    fadeTimer = setTimeout(() => root.classList.remove('theme-fade'), 380);
  }
  current = boot.apply(appearance);
  paint.track = resolveColor('var(--meter-track)');
  paint.tick = resolveColor('var(--bg)');
  paint.edge = resolveColor('var(--thumb)');
  paint.hold = resolveColor('var(--text)');
  const bg = resolveColor('var(--bg)');
  const symbol = resolveColor('var(--text-dim)');
  if (window.api && window.api.setWindowChrome) window.api.setWindowChrome({ bg, symbol });
  emit('theme', current);
  return current;
}

export function initTheme() {
  applyTheme();
  // "Match Windows" follows the system light / dark setting live.
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
    const a = state.settings.appearance;
    if (a.theme === 'carbonquartz' && a.mode === 'system') applyTheme();
  });
}

/* ---------- custom themes ---------- */

export const blankCustom = (from = {}) => ({
  id: uid(),
  name: from.name || 'My theme',
  base: from.bg && isHex(from.bg) ? baseFor(from.bg) : (from.base === 'light' ? 'light' : 'dark'),
  fx: from.fx === 'glow' ? 'glow' : 'flat',
  bg: from.bg || '#101114',
  panel: from.panel || '#18191d',
  text: from.text || '#ececef',
  accent: from.accent || '#4f8cff',
});

/** Starting points for a new custom theme: a copy of whatever is showing now. */
export function customFromCurrent() {
  const read = (v) => resolveColor(`var(${v})`);
  const t = current || boot.resolve(state.settings.appearance);
  return blankCustom({
    name: 'My theme', base: t.base, fx: t.fx,
    bg: read('--bg'), panel: read('--panel'), text: read('--text'), accent: read('--accent'),
  });
}

const FILE_KIND = 'velocity-studio-theme';

/** Save a custom theme as a small JSON file (Electron shows a save dialog for the download). */
export function exportTheme(t) {
  const { id, ...data } = t;
  const blob = new Blob([JSON.stringify({ kind: FILE_KIND, version: 1, ...data }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${(t.name || 'theme').replace(/[\\/:*?"<>|]+/g, '').trim() || 'theme'}.vstheme.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

/** Parse a theme file. Returns a new custom theme, or throws with a message the user can act on. */
export function parseThemeFile(text) {
  let j;
  try { j = JSON.parse(text); } catch { throw new Error('That file isn’t a Velocity Studio theme (it isn’t valid JSON).'); }
  if (!j || j.kind !== FILE_KIND) throw new Error('That file isn’t a Velocity Studio theme.');
  const colors = ['bg', 'panel', 'text', 'accent'];
  const bad = colors.filter((k) => !isHex(j[k]));
  if (bad.length) throw new Error(`The theme file is missing valid colors for: ${bad.join(', ')}.`);
  return blankCustom({ ...j, name: String(j.name || 'Imported theme').slice(0, 40) });
}

/** Light or dark neutrals, decided by how bright the window color is. */
export const baseFor = (bg) => (contrast(bg, '#000000') > contrast(bg, '#ffffff') ? 'light' : 'dark');

/** Contrast ratio between two #rrggbb colors (WCAG). */
export function contrast(a, b) {
  const lum = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    const ch = [n >> 16 & 255, n >> 8 & 255, n & 255].map((c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}
