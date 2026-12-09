// Settings -> Appearance: theme cards, Velocity's accent, Carbon / Quartz mode and the custom theme editor.
// Everything previews live; Settings' Cancel puts the saved theme back (see settings.js).
import { h } from './util.js';
import { icon } from './icons.js';
import { segmented, collapsible, field, toast, confirmBox } from './widgets.js';
import { ACCENTS, DEFAULT_ACCENT, isHex, applyTheme, customFromCurrent, exportTheme, parseThemeFile, contrast, baseFor } from './theme.js';

/** Tiny window sketch in a theme's colors (oklch strings are fine: it is plain inline CSS). */
function sketch(c) {
  return h('span', { class: 'th-sketch', style: `--sk-bg:${c.bg};--sk-panel:${c.panel};--sk-text:${c.text};--sk-accent:${c.accent}` },
    h('span', { class: 'sk-side' }, h('i'), h('i'), h('i')),
    h('span', { class: 'sk-main' }, h('span', { class: 'sk-stage' }), h('span', { class: 'sk-bar' }, h('b'), h('i'))));
}
const velocityColors = (accent) => ({
  bg: `oklch(from ${accent} .134 calc(c * .09) h)`, panel: `oklch(from ${accent} .21 calc(c * .16) h)`,
  text: `oklch(from ${accent} .949 calc(c * .125) h)`, accent,
});
const CARBON = { bg: '#0c0c0e', panel: '#1a1a1d', text: '#ececef', accent: '#ececef' };
const QUARTZ = { bg: '#ececee', panel: '#ffffff', text: '#18181b', accent: '#18181b' };

/** Color well + hex field that stay in sync. */
function colorRow(label, value, onChange) {
  const well = h('input', { type: 'color', class: 'th-well', value, 'aria-label': `${label} color` });
  const hex = h('input', { type: 'text', class: 'text-input th-hex', value: value.toUpperCase(), maxlength: 7, spellcheck: false, 'aria-label': `${label} hex value` });
  well.addEventListener('input', () => { hex.value = well.value.toUpperCase(); hex.classList.remove('bad'); onChange(well.value); });
  hex.addEventListener('input', () => {
    let v = hex.value.trim();
    if (v && v[0] !== '#') v = `#${v}`;
    const ok = isHex(v);
    hex.classList.toggle('bad', !ok && v.length >= 7);
    if (ok) { well.value = v.toLowerCase(); onChange(v.toLowerCase()); }
  });
  hex.addEventListener('blur', () => { hex.value = well.value.toUpperCase(); hex.classList.remove('bad'); });
  const row = h('div', { class: 'th-color' }, h('span', { class: 'th-color-label' }, label), h('span', { class: 'th-color-ctl' }, well, hex));
  row.set = (v) => { well.value = v; hex.value = v.toUpperCase(); };
  return row;
}

export function appearancePane(d, sectionFn) {
  const a = d.appearance;
  const preview = () => applyTheme(a);

  /* ---- theme cards ---- */
  const grid = h('div', { class: 'th-grid', role: 'radiogroup', 'aria-label': 'Theme' });
  const card = (id, name, sub, art) => {
    const b = h('button', { type: 'button', class: 'th-card', role: 'radio', dataset: { id } },
      h('span', { class: 'th-art' }, art, h('span', { class: 'th-check', html: icon('check', 11) })),
      h('span', { class: 'th-name' }, name), h('span', { class: 'th-sub' }, sub));
    b.addEventListener('click', () => select(id));
    return b;
  };
  let velArt = sketch(velocityColors(a.accent || DEFAULT_ACCENT));
  const cqArt = h('span', { class: 'th-split' }, sketch(CARBON), sketch(QUARTZ));
  const renderCards = () => {
    const customs = a.custom.map((t) => card(`custom:${t.id}`, t.name || 'Untitled', `${t.base === 'light' ? 'Light' : 'Dark'} · custom`, sketch(t)));
    const add = h('button', { type: 'button', class: 'th-card th-add', title: 'Start a theme from the colors on screen now' },
      h('span', { class: 'th-art' }, h('span', { class: 'th-add-ic', html: icon('plus', 18) })),
      h('span', { class: 'th-name' }, 'New theme'), h('span', { class: 'th-sub' }, 'From the current colors'));
    add.addEventListener('click', createTheme);
    grid.replaceChildren(
      card('velocity', 'Velocity', 'Signature · any accent', velArt),
      card('carbonquartz', 'Carbon / Quartz', 'Clean · dark or light', cqArt),
      ...customs, add);
    markSelected();
  };
  const markSelected = () => {
    for (const b of grid.querySelectorAll('.th-card[data-id]')) {
      const on = b.dataset.id === a.theme;
      b.classList.toggle('selected', on);
      b.setAttribute('aria-checked', on);
    }
  };

  /* ---- Velocity: accent ---- */
  const swatches = h('div', { class: 'th-swatches', role: 'radiogroup', 'aria-label': 'Accent color' });
  const customWell = colorRow('Custom', a.accent || DEFAULT_ACCENT, (v) => setAccent(v, false));
  customWell.classList.add('th-accent-custom');
  const paintSwatches = () => {
    swatches.replaceChildren(...ACCENTS.map(([hex, name]) => {
      const on = (a.accent || DEFAULT_ACCENT).toLowerCase() === hex;
      const s = h('button', { type: 'button', class: `th-swatch ${on ? 'on' : ''}`, role: 'radio', 'aria-checked': on, title: name, 'aria-label': name, style: `--sw:${hex}` });
      s.addEventListener('click', () => setAccent(hex, true));
      return s;
    }));
  };
  const setAccent = (hex, fromSwatch) => {
    a.accent = hex;
    if (fromSwatch) customWell.set(hex);
    paintSwatches();
    const fresh = sketch(velocityColors(hex));
    velArt.replaceWith(fresh); velArt = fresh;
    preview();
  };
  const resetAccent = h('button', { type: 'button', class: 'btn small', onclick: () => setAccent(DEFAULT_ACCENT, true) }, 'Reset to cyan');
  const velBox = collapsible(h('div', { class: 'th-opts' },
    field('Accent', swatches),
    h('div', { class: 'th-accent-row' }, customWell, resetAccent),
    h('p', { class: 'field-hint th-note' }, 'The whole Velocity palette takes on the accent’s hue: panels, lines and the logo’s V.')), a.theme === 'velocity');

  /* ---- Carbon / Quartz: mode ---- */
  const modeSeg = segmented([
    { value: 'carbon', label: 'Carbon · dark' }, { value: 'quartz', label: 'Quartz · light' }, { value: 'system', label: 'Match Windows' },
  ], a.mode || 'carbon', (v) => { a.mode = v; preview(); });
  const cqBox = collapsible(h('div', { class: 'th-opts' }, field('Mode', modeSeg)), a.theme === 'carbonquartz');

  /* ---- custom editor ---- */
  const editorInner = h('div', { class: 'th-opts' });
  const customBox = collapsible(editorInner, a.theme.startsWith('custom:'));
  const editing = () => a.custom.find((t) => `custom:${t.id}` === a.theme);
  const contrastNote = h('p', { class: 'field-hint th-note' });
  const checkContrast = (t) => {
    const r = contrast(t.text, t.panel);
    contrastNote.classList.toggle('warn', r < 4.5);
    contrastNote.textContent = r < 4.5
      ? `Text on surfaces is ${r.toFixed(1)}:1, below the 4.5:1 that small labels need. Pick a lighter or darker text color.`
      : `Text on surfaces: ${r.toFixed(1)}:1 contrast.`;
  };
  const buildEditor = () => {
    const t = editing();
    if (!t) { editorInner.replaceChildren(); return; }
    const touch = () => { checkContrast(t); refreshCard(t); preview(); };
    const name = h('input', { type: 'text', class: 'text-input', value: t.name, maxlength: 40, spellcheck: false });
    name.addEventListener('input', () => { t.name = name.value; refreshCard(t); });
    const fxSeg = segmented([{ value: 'flat', label: 'Flat' }, { value: 'glow', label: 'Glow' }], t.fx, (v) => { t.fx = v; touch(); });
    const colors = [['bg', 'Window'], ['panel', 'Panels'], ['text', 'Text'], ['accent', 'Accent']]
      .map(([k, label]) => colorRow(label, t[k], (v) => { t[k] = v; if (k === 'bg') t.base = baseFor(v); touch(); }));
    const exp = h('button', { type: 'button', class: 'btn small' }, h('span', { html: icon('export', 14) }), 'Export');
    exp.addEventListener('click', () => exportTheme(t));
    const del = h('button', { type: 'button', class: 'btn small th-del' }, h('span', { html: icon('trash', 14) }), 'Delete');
    del.addEventListener('click', async () => {
      if (!await confirmBox('Delete theme', `Delete “${t.name || 'Untitled'}”? Export it first if you want to keep a copy.`, 'Delete', true)) return;
      a.custom = a.custom.filter((x) => x !== t);
      select('velocity');
      renderCards();
    });
    editorInner.replaceChildren(
      h('div', { class: 'grid2' }, field('Name', name), field('Effects', fxSeg)),
      h('div', { class: 'th-colors' }, ...colors),
      contrastNote,
      h('div', { class: 'th-actions' }, exp, del));
    checkContrast(t);
  };
  const refreshCard = (t) => {
    const b = grid.querySelector(`.th-card[data-id="custom:${t.id}"]`);
    if (!b) return;
    b.querySelector('.th-sketch').replaceWith(sketch(t));
    b.querySelector('.th-name').textContent = t.name || 'Untitled';
    b.querySelector('.th-sub').textContent = `${t.base === 'light' ? 'Light' : 'Dark'} · custom`;
  };

  function select(id) {
    a.theme = id;
    markSelected();
    velBox.setOpen(id === 'velocity');
    cqBox.setOpen(id === 'carbonquartz');
    buildEditor();
    customBox.setOpen(id.startsWith('custom:'));
    preview();
  }

  function createTheme() {
    if (a.custom.length >= 24) { toast('You can keep up to 24 custom themes. Delete one to make room.', { kind: 'warn' }); return; }
    const t = customFromCurrent();
    t.name = `My theme${a.custom.length ? ` ${a.custom.length + 1}` : ''}`;
    a.custom.push(t);
    renderCards();
    select(`custom:${t.id}`);
  }

  /* ---- import ---- */
  const file = h('input', { type: 'file', accept: '.json,application/json', hidden: true });
  file.addEventListener('change', async () => {
    const f = file.files[0];
    file.value = '';
    if (!f) return;
    try {
      const t = parseThemeFile(await f.text());
      a.custom.push(t);
      renderCards();
      select(`custom:${t.id}`);
      toast(`Imported “${t.name}”.`, { kind: 'success' });
    } catch (err) { toast(err.message, { kind: 'error', timeout: 8000 }); }
  });
  const importBtn = h('button', { type: 'button', class: 'btn small' }, h('span', { html: icon('import', 14) }), 'Import theme');
  importBtn.addEventListener('click', () => file.click());

  paintSwatches();
  renderCards();
  buildEditor();

  return h('div', { class: 'pane' },
    sectionFn('Theme', grid, velBox, cqBox, customBox),
    sectionFn('Theme files',
      h('div', { class: 'th-files' },
        h('p', { class: 'note' }, 'Custom themes save as small .json files you can share. Importing one adds it to your themes.'),
        importBtn, file)));
}
