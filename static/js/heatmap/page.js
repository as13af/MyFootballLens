// The /heatmap page: load a Lens Data match JSON, tune the animation live, export editor-ready files.
import { api } from '../api.js';
import { brandFonts, brandReady } from '../brand.js';
import { $, $$, errToast, toast } from '../ui.js';
import { clipName, parseMatch } from './data.js';
import { exportClips } from './exporter.js';
import { ASPECTS, renderFrame, setFonts } from './render.js';
import { DEFAULTS, plan, withDefaults } from './timeline.js';

const SKEY = 'vat-heatmap-settings', FKEY = 'vat-heatmap-file';
const canvas = $('#preview');
const ctx = canvas.getContext('2d');

let S = load();
let md = null, P = plan(null, S);
let aspect = S.aspects[0] && ASPECTS[S.aspects[0]] ? S.aspects[0] : '16x9';
let t = 0, playing = false, lastTs = null, endWait = 0;
let exporting = false, cancelFlag = false;

function load() {
  try { return withDefaults(JSON.parse(localStorage.getItem(SKEY))); } catch { return withDefaults(null); }
}
let saveTimer;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { try { localStorage.setItem(SKEY, JSON.stringify(S)); } catch { /* not remembered */ } }, 250);
}

// ---------------- controls <-> settings ----------------
const getK = (k) => k.split('.').reduce((o, p) => o?.[p], S);
function setK(k, v) {
  const parts = k.split('.'), last = parts.pop();
  parts.reduce((o, p) => o[p], S)[last] = v;
}
const fmt = (v) => (Number.isInteger(v) ? String(v) : String(+v.toFixed(3)));

function syncControls() {
  for (const el of $$('[data-k]')) {
    const v = getK(el.dataset.k);
    if (el.type === 'checkbox') el.checked = !!v;
    else el.value = String(v);
    const out = el.nextElementSibling;
    if (out?.tagName === 'OUTPUT') out.textContent = fmt(+v);
  }
  for (const el of $$('[data-arr]')) el.checked = S[el.dataset.arr].includes(el.value);
}

function onControl(e) {
  const el = e.target;
  if (el.dataset.k) {
    const cur = getK(el.dataset.k);
    const v = el.type === 'checkbox' ? el.checked : typeof cur === 'number' ? +el.value : el.value;
    setK(el.dataset.k, v);
    const out = el.nextElementSibling;
    if (out?.tagName === 'OUTPUT') out.textContent = fmt(+v);
  } else if (el.dataset.arr) {
    const arr = S[el.dataset.arr];
    S[el.dataset.arr] = el.checked ? [...new Set([...arr, el.value])] : arr.filter((x) => x !== el.value);
    if (el.dataset.arr === 'aspects' && el.checked) setAspect(el.value);
  } else return;
  changed();
}

function changed() {
  P = plan(md, S);
  t = Math.min(t, P.D);
  $('#scrub').max = String(P.D);
  persist();
  draw();
}

// ---------------- preview ----------------
function setAspect(a) {
  aspect = a;
  const { w, h } = ASPECTS[a];
  canvas.width = w; canvas.height = h;
  for (const b of $$('#aspectSeg button')) b.classList.toggle('active', b.dataset.a === a);
  draw();
}

function draw() {
  const alpha = $('#showAlpha').checked;
  canvas.classList.toggle('alpha', alpha);
  renderFrame(ctx, md, S, P, aspect, t, { background: !alpha, lines: $('#showLines').checked });
  $('#scrub').value = String(t);
  $('#clock').textContent = `${t.toFixed(2)} / ${P.D.toFixed(2)} s`;
}

function tick(ts) {
  if (!playing) { lastTs = null; return; }
  const dt = lastTs == null ? 0 : (ts - lastTs) / 1000;
  lastTs = ts;
  if (t >= P.D) {   // rest on the last frame a moment, then loop
    endWait += dt;
    if (endWait > 0.8) { t = 0; endWait = 0; }
  } else t = Math.min(P.D, t + dt);
  draw();
  requestAnimationFrame(tick);
}

function play(on = !playing) {
  playing = on;
  $('#btnPlay').textContent = on ? '❚❚' : '▶';
  if (on) { if (t >= P.D) t = 0; endWait = 0; requestAnimationFrame(tick); }
}

// ---------------- file ----------------
function useJson(text, fileName = '') {
  let j;
  try { j = JSON.parse(text); } catch { throw new Error(`${fileName || 'That file'} is not valid JSON`); }
  md = parseMatch(j);
  try { localStorage.setItem(FKEY, text); } catch { /* too big to remember: fine */ }
  $('#srcLine').textContent = clipName(md);
  $('#clipName').value = clipName(md);
  const warn = [];
  if (!md.heat.length) warn.push('This file has no heatmap points, so there is no heat to animate.');
  if (!md.hasBreakdown) warn.push('No pass / carry / defensive data in this file: the clip shows the heat (and shots, if any) only.');
  $('#warn').hidden = !warn.length;
  $('#warn').textContent = warn.join('\n');
  P = plan(md, S);
  $('#scrub').max = String(P.D);
  t = 0;
  play(true);
}

async function readFile(f) {
  if (!f) return;
  try { useJson(await f.text(), f.name); toast(`Loaded ${md.player.name}`); } catch (e) { errToast(e); }
}

$('#fileIn').onchange = (e) => { readFile(e.target.files[0]); e.target.value = ''; };
const stage = $('#stage');
document.addEventListener('dragover', (e) => { e.preventDefault(); stage.classList.add('dragging'); });
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) stage.classList.remove('dragging'); });
document.addEventListener('drop', (e) => {
  e.preventDefault();
  stage.classList.remove('dragging');
  readFile(e.dataTransfer?.files?.[0]);
});

// ---------------- presets ----------------
let presets = {};
async function loadPresets(select = '') {
  try { presets = await api.get('/api/heatmap/presets'); } catch { presets = {}; }
  const sel = $('#presetSel');
  sel.innerHTML = '<option value="">— choose a preset —</option>'
    + '<option></option>'.repeat(Object.keys(presets).length);
  Object.keys(presets).sort().forEach((n, i) => { sel.options[i + 1].value = n; sel.options[i + 1].textContent = n; });
  sel.value = select;
}
$('#presetSel').onchange = (e) => {
  const p = presets[e.target.value];
  if (!p) return;
  S = withDefaults(p);
  $('#presetName').value = e.target.value;
  syncControls();
  if (S.aspects[0]) setAspect(S.aspects[0]);
  changed();
  toast(`Preset “${e.target.value}” applied`);
};
$('#presetSave').onclick = async () => {
  const name = $('#presetName').value.trim();
  if (!name) { toast('Give the preset a name first', { error: true }); return; }
  try { await api.put(`/api/heatmap/presets/${encodeURIComponent(name)}`, S); await loadPresets(name); toast(`Preset “${name}” saved`); }
  catch (e) { errToast(e); }
};
$('#presetDel').onclick = async () => {
  const name = $('#presetSel').value;
  if (!name) return;
  try { await api.del(`/api/heatmap/presets/${encodeURIComponent(name)}`); await loadPresets(); toast(`Preset “${name}” deleted`); }
  catch (e) { errToast(e); }
};
$('#resetAll').onclick = () => { S = withDefaults(structuredClone(DEFAULTS)); syncControls(); setAspect('16x9'); changed(); };

// ---------------- export ----------------
$('#btnExport').onclick = async () => {
  if (exporting) return;
  if (!md) { toast('Load a match JSON first', { error: true }); return; }
  exporting = true; cancelFlag = false;
  play(false);
  const bar = $('#exportBar'), msg = $('#exportMsg');
  $('#btnExport').disabled = true; $('#btnCancel').hidden = false; bar.hidden = false; bar.value = 0;
  await brandReady;   // clips use the custom fonts, so never start before they've loaded
  setFonts(brandFonts());
  const n = S.aspects.length;
  let idx = -1, curAspect = null;
  try {
    const res = await exportClips(md, structuredClone(S), {
      name: $('#clipName').value.trim(),
      cancelled: () => cancelFlag,
      onProgress: ({ aspect: a, phase, frac, text }) => {
        if (a !== curAspect) { curAspect = a; idx++; }
        bar.value = (idx + (phase === 'frames' ? frac * 0.8 : 0.8 + frac * 0.2)) / n;
        msg.textContent = text;
      },
    });
    const files = res.flatMap((r) => r.files);
    bar.value = 1;
    msg.textContent = `Saved ${files.length} file${files.length === 1 ? '' : 's'} in exports/heatmaps:\n${files.join('\n')}`;
    toast('Heatmap clips ready', { action: { label: 'Open folder', run: openFolder } });
  } catch (e) {
    msg.textContent = e.message;
    if (!cancelFlag) errToast(e);
  } finally {
    exporting = false;
    $('#btnExport').disabled = false; $('#btnCancel').hidden = true;
    draw();
  }
};
$('#btnCancel').onclick = () => { cancelFlag = true; $('#exportMsg').textContent = 'Cancelling…'; };
const openFolder = () => api.post('/api/heatmap/reveal', {}).catch(errToast);
$('#btnFolder').onclick = openFolder;

// ---------------- wiring ----------------
document.addEventListener('input', onControl);
$('#btnPlay').onclick = () => play();
$('#scrub').oninput = (e) => { play(false); t = +e.target.value; draw(); };
$('#aspectSeg').onclick = (e) => { const b = e.target.closest('[data-a]'); if (b) setAspect(b.dataset.a); };
$('#showLines').onchange = draw;
$('#showAlpha').onchange = draw;
document.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || '')) { e.preventDefault(); play(); }
});

syncControls();
setAspect(aspect);
changed();
brandReady.then(() => { setFonts(brandFonts()); draw(); });
document.fonts.ready.then(draw);
loadPresets();
try {
  const remembered = localStorage.getItem(FKEY);
  if (remembered) useJson(remembered);
} catch { /* the remembered file no longer parses: start empty */ }
