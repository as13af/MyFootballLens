// Background ffmpeg jobs (exports, conversions, proxies): polled only while something is running.
// Renders queue up and run one at a time; the pill and the tab title count down, and a notification says when
// each is done. Also the Exports panel (Data → Exports…): every file with Show / Copy / Convert / Delete.
import { api } from './api.js';
import { emit } from './state.js';
import { $, esc, toast, errToast, dialog, confirmBox, fmtTime } from './ui.js';
import { mountTargets, clockIn } from './exportopts.js';

const jobs = new Map();
let timer = 0;
let info = null;
const baseTitle = document.title;
const RENDERS = ['export', 'convert'];

export async function systemInfo() {
  if (!info) info = await api.get('/api/info');
  return info;
}

export function track(job) {
  jobs.set(job.id, job);
  render();
  if (!timer) timer = setInterval(poll, 800);
}

// After a page reload, pick up renders that are still going.
api.get('/api/jobs').then((list) => list.filter((j) => ['queued', 'running'].includes(j.status)).forEach(track)).catch(() => {});

async function poll() {
  const running = [...jobs.values()].filter((j) => j.status === 'running' || j.status === 'queued');
  if (!running.length) { clearInterval(timer); timer = 0; render(); return; }
  for (const j of running) {
    try {
      const n = await api.get(`/api/jobs/${j.id}`);
      jobs.set(j.id, n);
      if (n.status !== j.status && !['running', 'queued'].includes(n.status)) finished(n);
    } catch { jobs.delete(j.id); }
  }
  render();
}

/** Ask once (on Start, a user gesture) whether finished renders may show a desktop notification. */
export function askNotify() {
  try { if (window.Notification?.permission === 'default') Notification.requestPermission(); } catch { /* not supported */ }
}

function notify(title, body) {
  try { if (window.Notification?.permission === 'granted') new Notification(title, { body }); } catch { /* not supported */ }
}

const m_ss = (s) => fmtTime(Math.max(0, s || 0), false);
const fileName = (path) => (path || '').split(/[\\/]/).pop();
const presetOf = (j) => info?.presets?.[j.preset];

function finished(j) {
  if (j.status === 'done') {
    if (RENDERS.includes(j.kind)) {
      const tip = presetOf(j)?.tip || '';
      const actions = [{ label: 'Show file', run: () => reveal(j.out) }, { label: 'Copy file', keep: true, run: () => copyFile(fileName(j.out)) }];
      if (j.preset === 'youtube') actions.push({ label: 'YouTube description', run: () => chaptersDialog(fileName(j.out)) });
      toast(`Ready: ${j.label} · took ${m_ss(j.took)}${tip ? ` — ${tip}` : ''}`, { actions, timeout: 20000 });
      notify(`Export ready: ${j.label}`, `Took ${m_ss(j.took)}.${tip ? ` ${tip}` : ''}`);
    } else toast('Proxy ready — now playing the lightweight copy', { timeout: 4000 });
    emit('job-done', j);
    setTimeout(() => { jobs.delete(j.id); render(); }, 60000);
  } else if (j.status === 'error') {
    toast(`${j.label} failed: ${j.error}`, { error: true, timeout: 12000 });
    if (RENDERS.includes(j.kind)) notify(`Export failed: ${j.label}`, j.error || '');
    setTimeout(() => { jobs.delete(j.id); render(); }, 8000);
  } else if (j.status === 'cancelled') {
    jobs.delete(j.id);
  }
}

export const reveal = (path) => api.post('/api/reveal', { path }).catch(() => {});

async function copyFile(name) {
  try {
    await api.post('/api/exports/copy', { name });
    toast('File copied — paste it into WhatsApp, monday.com or a folder (Ctrl+V)');
  } catch (e) { errToast(e); }
}

// Smooth the server's time-left so the countdown doesn't jump about between polls.
const smooth = new Map();
function left(j) {
  const r = j.remaining;
  if (r == null) return null;
  const prev = smooth.get(j.id);
  const v = prev == null ? r : prev * 0.7 + r * 0.3;
  smooth.set(j.id, v);
  return v;
}

function pill(j) {
  const name = j.kind === 'proxy' ? 'Proxy' : esc(j.label.length > 28 ? `${j.label.slice(0, 26)}…` : j.label);
  const cancel = `<button class="ghost small" data-cancel="${j.id}" title="Cancel">✕</button>`;
  const speed = RENDERS.includes(j.kind)
    ? `<button class="ghost small ${j.fast ? 'on' : ''}" data-fast="${j.id}" title="${j.fast ? 'Fast (normal priority) — click for Background' : 'Background (low priority) — click for Fast'}">⚡</button>` : '';
  let body;
  if (j.status === 'running') {
    const l = left(j);
    body = `<progress max="1" value="${j.progress || 0}"></progress>
      <span class="muted">${Math.round((j.progress || 0) * 100)}% · ${m_ss(j.elapsed)}${l != null ? ` · ~${m_ss(l)} left · done ≈ ${clockIn(l)}` : ''}</span>${speed}${cancel}`;
  } else if (j.status === 'queued') {
    body = `<span class="muted">queued${j.starts_in != null ? ` · starts ≈ ${clockIn(j.starts_in)}` : ''}</span>${speed}${cancel}`;
  } else if (j.status === 'done') {
    body = j.out && RENDERS.includes(j.kind)
      ? `<span class="muted">✓ took ${m_ss(j.took)}</span><button class="small" data-reveal="${esc(j.id)}">Show</button><button class="small" data-copy="${esc(j.id)}">Copy</button>`
      : '✓';
  } else body = `<span class="danger">${esc(j.status)}</span>`;
  return `<div class="job-pill" title="${esc(j.message || '')}"><span>${name}</span>${body}</div>`;
}

function render() {
  const el = $('#jobsIndicator');
  el.innerHTML = [...jobs.values()].map(pill).join('');
  // Tab title: progress of the render that's running, so it can be followed from another tab.
  const run = [...jobs.values()].find((j) => j.status === 'running' && RENDERS.includes(j.kind));
  const queued = [...jobs.values()].filter((j) => j.status === 'queued' && RENDERS.includes(j.kind)).length;
  document.title = run
    ? `${Math.round((run.progress || 0) * 100)}%${smooth.get(run.id) != null ? ` · ~${m_ss(smooth.get(run.id))} left` : ''}${queued ? ` (+${queued})` : ''} — ${baseTitle}`
    : baseTitle;
  el.onclick = (e) => {
    const c = e.target.closest('[data-cancel]');
    if (c) api.post(`/api/jobs/${c.dataset.cancel}/cancel`);
    const r = e.target.closest('[data-reveal]');
    if (r) reveal(jobs.get(r.dataset.reveal)?.out);
    const cp = e.target.closest('[data-copy]');
    if (cp) copyFile(fileName(jobs.get(cp.dataset.copy)?.out));
    const f = e.target.closest('[data-fast]');
    if (f) {
      const j = jobs.get(f.dataset.fast);
      api.post(`/api/jobs/${j.id}/priority`, { fast: !j.fast }).then((n) => {
        jobs.set(n.id, n); render();
        toast(n.fast ? '⚡ Fast: rendering at normal priority' : 'Background: rendering at low priority, so you can keep working');
      }).catch(errToast);
    }
  };
}

// ---------------- Exports panel ----------------
const fmtDate = (t) => (t ? new Date(t * 1000).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');

/** Data → Exports…: every file in data/exports, newest first, with what was made for and how long it took. */
export async function exportsDialog() {
  const [inf, files] = await Promise.all([systemInfo(), api.get('/api/exports')]);
  const row = (f) => {
    const n = esc(f.name);
    const what = [f.label, f.ok ? `${f.height}p · ${Math.round(f.fps)} fps · ${(f.vcodec || '').toUpperCase()}` : 'unreadable — still being written?',
      `${f.mb >= 1000 ? `${(f.mb / 1000).toFixed(2)} GB` : `${f.mb} MB`}`, f.ok ? fmtTime(f.duration, false) : '',
      f.took ? `took ${m_ss(f.took)}` : '', fmtDate(f.created || f.modified)].filter(Boolean).join(' · ');
    return `<tr><td><b>${n}</b><div class="muted small">${esc(what)}</div></td>
      <td class="xp-actions">
        <button type="button" class="small" data-act="show" data-n="${n}">Show</button>
        <button type="button" class="small" data-act="copy" data-n="${n}" title="Copy the file, then paste it into WhatsApp, monday.com or a folder">Copy</button>
        ${f.ok ? `<button type="button" class="small" data-act="convert" data-n="${n}" title="Make a copy for another destination">Convert…</button>` : ''}
        ${f.has_chapters ? `<button type="button" class="small" data-act="chapters" data-n="${n}" title="Description with a chapter per clip, for YouTube">YouTube description</button>` : ''}
        <button type="button" class="small ghost danger" data-act="delete" data-n="${n}" title="Move to the Recycle Bin">Delete</button></td></tr>`;
  };
  dialog({
    title: `Exports (${files.length})`,
    wide: true,
    body: files.length ? `<div class="xp-list"><table><tbody>${files.map(row).join('')}</tbody></table></div>
      <p class="muted small">Files are in <span class="mono">data/exports</span>. Delete moves a file to the Recycle Bin.</p>`
      : '<p class="muted">No exports yet.</p>',
    extraFoot: '<button type="button" data-act="folder">Open folder</button>',
    onOpen: (dlg) => {
      dlg.querySelector('form').onclick = async (e) => {
        const b = e.target.closest('[data-act]');
        if (!b) return;
        const name = b.dataset.n;
        const f = files.find((x) => x.name === name);
        if (b.dataset.act === 'folder') reveal(null);
        else if (b.dataset.act === 'show') reveal(`${inf.data_dir}/exports/${name}`);
        else if (b.dataset.act === 'copy') copyFile(name);
        else if (b.dataset.act === 'convert') convertDialog(f);
        else if (b.dataset.act === 'chapters') chaptersDialog(name);
        else if (b.dataset.act === 'delete') {
          if (!(await confirmBox(`Move "${name}" to the Recycle Bin?`, 'Move to Recycle Bin'))) { exportsDialog(); return; }
          try { await api.post('/api/exports/delete', { name }); toast('Moved to the Recycle Bin'); } catch (err) { errToast(err); }
          exportsDialog();
        }
      };
    },
  });
}

/** Convert a finished export for other destinations (same cards, estimates and limits as the export dialog). */
async function convertDialog(f) {
  const inf = await systemInfo();
  let targets = null;
  dialog({
    title: `Convert ${f.name}`,
    okLabel: 'Start converting',
    wide: true,
    body: `<div class="form-grid"><div class="full"><div class="xp-head">Make a copy for… <span class="muted small">Tick one or more · the original is kept</span></div>
      <div data-xp><p class="muted small">Loading destinations…</p></div></div></div>`,
    onOpen: async (dlg) => {
      try {
        targets = await mountTargets(dlg.querySelector('[data-xp]'), inf, { export_name: f.name }, { span: f.duration, still: 0, segs: 1 });
      } catch (err) { dlg.querySelector('[data-xp]').innerHTML = `<p class="err">${esc(err.message || err)}</p>`; }
    },
    onSubmit: async () => {
      if (!targets) { toast('Still loading the destinations…'); return false; }
      const tgts = targets.targets();
      if (!tgts.length) { toast('Tick at least one destination', { error: true }); return false; }
      askNotify();
      const list = await api.post('/api/exports/convert', { name: f.name, targets: tgts, fast: targets.fast() });
      list.forEach(track);
      toast(list.length > 1 ? `${list.length} conversions queued` : 'Converting — runs in the background');
    },
  });
}

/** YouTube description: one chapter per clip (YouTube turns the timestamps into chapters), editable, with Copy. */
async function chaptersDialog(name) {
  let text = '';
  try { ({ text } = await api.get(`/api/exports/chapters?name=${encodeURIComponent(name)}`)); } catch (e) { errToast(e); return; }
  if (!text) { toast('No chapters for this file (it needs at least 3 parts of 10 s or more)'); return; }
  dialog({
    title: 'YouTube description',
    okLabel: 'Copy',
    body: `<div class="form-grid"><label class="full">Paste this into the video's description; YouTube turns the times into chapters.
      <textarea name="desc" rows="14" class="mono">${esc(`${name.replace(/\.mp4$/i, '').replace(/ · [^·]+ \d{8}-\d{6}$/, '')}\n\nChapters:\n${text}`)}</textarea></label></div>`,
    onSubmit: async (form) => {
      try { await navigator.clipboard.writeText(form.desc.value); toast('Description copied'); } catch { form.desc.select(); toast('Press Ctrl+C to copy'); return false; }
    },
  });
}

