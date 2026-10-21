// Export targets: destination presets as cards, each with its file size and render time, shared by the export
// dialog and "Convert…" in the Exports panel. Sizes come from /api/export/plan, times from short speed tests
// that run one after another when the dialog opens (the server caches them).
import { api } from './api.js';
import { esc } from './ui.js';

const TARGETS_KEY = 'vat-export-targets';
const OVR_KEY = 'vat-export-overrides';
const FAST_KEY = 'vat-export-fast';
const RES = ['source', '1080', '720', '480'];
const RES_LABEL = { 1080: '1080p', 720: '720p', 480: '480p' };
const LEVEL_LABEL = { small: 'Small', balanced: 'Balanced', high: 'High', best: 'Best' };
const speeds = new Map();   // "source|w×h@fps|encoder" -> {overhead, per_sec, approx} (kept between dialogs)

const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* not remembered */ } };

/** "~45 s", "~7 min", "~1 h 05 min". */
export function fmtDur(s) {
  if (s == null || !isFinite(s)) return '–';
  if (s < 90) return `~${Math.max(5, Math.round(s / 5) * 5)} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `~${m} min` : `~${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

/** "~165 MB", "~1.6 GB". */
export function fmtMB(mb) {
  return mb >= 1000 ? `~${(mb / 1000).toFixed(1)} GB` : `~${Math.max(1, Math.round(mb))} MB`;
}

/** Clock time `secs` from now, e.g. "14:32". */
export const clockIn = (secs) => new Date(Date.now() + secs * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** Seconds still to render before a new export could start (running and queued renders). */
export async function queuedAhead() {
  const jobs = await api.get('/api/jobs').catch(() => []);
  return jobs.filter((j) => ['export', 'convert'].includes(j.kind) && ['queued', 'running'].includes(j.status))
    .reduce((s, j) => s + (j.remaining ?? j.estimate ?? 0), 0);
}

/**
 * Put the preset cards into `host` and keep their estimates up to date.
 * src: {match_id, at} (the match video, with captions and logo drawn) or {export_name} (a finished export).
 * work: {span, still, segs}: seconds of video from the source, seconds of freeze-frames and cards, and how many
 * segments are rendered (each costs a start-up). Returns {targets(), fast(), setWork(work)}.
 */
export async function mountTargets(host, info, src, work) {
  const presets = info.presets;
  const ids = Object.keys(presets);
  let ticked = load(TARGETS_KEY, ['whatsapp']).filter((p) => presets[p]);
  if (!ticked.length) ticked = ['whatsapp'];
  let focus = ticked[0];
  const ovr = load(OVR_KEY, {});
  let fast = !!load(FAST_KEY, false);
  let plans = {}, source = null, ahead = 0;
  const testQueue = [];
  let testing = false;
  const srcKey = src.export_name || `m${src.match_id}`;

  const opts = (p) => ({ preset: p, ...(ovr[p] || {}) });
  const speedKey = (pl) => `${srcKey}|${pl.w}x${pl.h}@${pl.fps}|${pl.enc}`;
  const outSecs = () => work.span + work.still;
  const sizeMB = (pl) => (outSecs() * (pl.vkbps + pl.akbps)) / 8000 * 1.02;
  const timeOf = (pl) => {
    const sp = speeds.get(speedKey(pl));
    if (!sp || sp === 'pending' || sp.failed) return null;
    // + joining the pieces and the music pass at the end
    return work.segs * sp.overhead + work.span * sp.per_sec + work.still * sp.per_sec * info.still_factor + 3 + outSecs() * 0.02;
  };
  const resLabel = (pl) => RES_LABEL[pl.h] || `${pl.h}p`;
  const fpsLabel = (pl) => `${Math.round(pl.fps)} fps`;
  const hasHigh = () => source && source.fps > 31;

  async function refreshPlans() {
    const r = await api.post('/api/export/plan', { ...src, targets: ids.map(opts) });
    source = r.source;
    plans = Object.fromEntries(ids.map((p, i) => [p, r.plans[i]]));
    for (const p of ids) {
      const k = speedKey(plans[p]);
      if (!speeds.has(k)) { speeds.set(k, 'pending'); testQueue.push({ key: k, target: opts(p) }); }
    }
    render();
    runTests();
  }

  async function runTests() {
    if (testing) return;
    testing = true;
    while (testQueue.length && host.isConnected) {
      const { key, target } = testQueue.shift();
      try {
        speeds.set(key, await api.post('/api/export/speedtest', { ...src, targets: [target] }));
      } catch { speeds.set(key, { failed: true }); }
      renderEst();
    }
    testing = false;
  }

  const card = (p) => {
    const pr = presets[p], pl = plans[p];
    const on = ticked.includes(p);
    const t = pl && timeOf(pl);
    const sp = pl && speeds.get(speedKey(pl));
    const mb = pl ? sizeMB(pl) : 0;
    const limit = pr.limit_mb;
    const pct = limit ? Math.min(100, (mb / limit) * 100) : 0;
    const level = mb > limit ? 'over' : pct >= 85 ? 'near' : '';
    return `<div class="xp-card ${on ? 'on' : ''} ${p === focus ? 'focus' : ''}" data-p="${p}" role="button" tabindex="0">
      <label class="xp-tick" title="${on ? 'Remove' : 'Add'}"><input type="checkbox" ${on ? 'checked' : ''} data-tick="${p}"></label>
      <b>${esc(pr.label)}</b>
      <span class="muted small">${pl ? `${pl.codec === 'hevc' ? 'HEVC' : 'H.264'} · ${resLabel(pl)} · ${fpsLabel(pl)}` : '…'}</span>
      <span class="xp-est">${pl ? fmtMB(mb) : '…'} · ${t != null ? fmtDur(t) + (sp?.approx ? '?' : '') : sp?.failed ? 'time ?' : 'measuring…'}</span>
      ${limit ? `<span class="xp-bar ${level}"><i style="width:${pct.toFixed(0)}%"></i></span>
        <span class="small ${level ? 'warn-text' : 'muted'}">${Math.round(mb)} / ${limit >= 1000 ? `${limit / 1000} GB` : `${limit} MB`} limit</span>` : ''}
      <span class="muted small">${esc(pr.plays)}</span>
    </div>`;
  };

  function panel() {
    const p = focus, pr = presets[p], pl = plans[p], o = ovr[p] || {};
    if (!pl) return '';
    const res = o.resolution || pr.res;
    const fps = o.fps || pr.fps;
    const fits = (v) => v === 'source' || !source || +v <= source.height;
    const resOpts = RES.map((v) => `<option value="${v}" ${v === res ? 'selected' : ''} ${fits(v) ? '' : 'disabled'}>${
      v === 'source' ? `Source (${source?.height}p)` : RES_LABEL[v]}${fits(v) ? '' : ' (bigger than the video)'}</option>`).join('');
    const fpsSeg = hasHigh() ? `<label>Frame rate<span class="seg">
        <button type="button" data-fps="30" class="${fps === '30' ? 'active' : ''}">30 fps</button>
        <button type="button" data-fps="source" class="${fps !== '30' ? 'active' : ''}">${Math.round(source.fps)} fps</button></span></label>` : '';
    const custom = p === 'custom' ? `<label>Codec<select data-o="codec">
        <option value="hevc" ${(o.codec || 'hevc') === 'hevc' ? 'selected' : ''}>HEVC (smaller)</option>
        <option value="h264" ${o.codec === 'h264' ? 'selected' : ''}>H.264 (plays everywhere)</option></select></label>
      <label>Quality<select data-o="level">${info.levels.map((l) => `<option value="${l}" ${(o.level || 'balanced') === l ? 'selected' : ''}>${LEVEL_LABEL[l] || l}</option>`).join('')}</select></label>` : '';
    const mb = sizeMB(pl);
    let warn = '';
    if (pr.limit_mb && mb > pr.limit_mb) {
      const lower = RES[RES.indexOf(res === 'source' ? 'source' : res) + 1];
      warn = `<div class="xp-warn"><b>Over ${esc(pr.label)}'s ${pr.limit_mb} MB limit</b> (${fmtMB(mb)}).
        ${hasHigh() && fps !== '30' ? '<button type="button" class="small" data-fix="fps">Switch to 30 fps</button>' : ''}
        ${lower && fits(lower) ? `<button type="button" class="small" data-fix="res" data-res="${lower}">Lower to ${RES_LABEL[lower]}</button>` : ''}
        <button type="button" class="small" data-fix="fit">Fit to ${Math.floor(pr.limit_mb * 0.95)} MB</button></div>`;
    } else if (o.video_kbps) {
      warn = `<div class="note-box">Quality lowered to fit ${pr.limit_mb ? `${pr.limit_mb} MB` : 'the limit'}.
        <button type="button" class="small ghost" data-fix="unfit">Undo</button></div>`;
    }
    const changed = Object.keys(o).length;
    return `<div class="xp-panel">
      <div class="row"><b>${esc(pr.label)}</b><span class="muted small">settings for this file</span><span class="spacer"></span>
        ${changed ? '<button type="button" class="small ghost" data-fix="reset">Reset to preset</button>' : ''}</div>
      <div class="xp-opts"><label>Resolution<select data-o="resolution">${resOpts}</select></label>${fpsSeg}${custom}</div>
      ${warn}
      ${pr.tip ? `<p class="muted small xp-tip">${esc(pr.tip)}</p>` : ''}
    </div>`;
  }

  function footer() {
    const sel = ticked.filter((p) => plans[p]);
    const mb = sel.reduce((s, p) => s + sizeMB(plans[p]), 0);
    const times = sel.map((p) => timeOf(plans[p]));
    const known = times.every((t) => t != null);
    const total = times.reduce((s, t) => s + (t || 0), 0);
    return `<div class="xp-foot">
      <span>${sel.length ? `<b>${sel.length} file${sel.length > 1 ? 's' : ''}</b> · ${fmtMB(mb)} · ${known ? fmtDur(total) : 'measuring…'}${
        known ? ` · done ≈ ${clockIn(ahead + total)}` : ''}${ahead > 5 ? ` <span class="muted small">(after ${fmtDur(ahead)} already queued)</span>` : ''}`
        : '<span class="warn-text">Tick at least one destination</span>'}</span>
      <span class="spacer"></span>
      <span class="seg" title="Background: low priority, so you can keep working. Fast: normal priority, quicker when you just wait. You can switch while it renders.">
        <button type="button" data-fast="0" class="${fast ? '' : 'active'}">Background</button>
        <button type="button" data-fast="1" class="${fast ? 'active' : ''}">⚡ Fast</button></span>
    </div>`;
  }

  // Cards and footer change as speed tests come in; the settings panel only when the choice changes (so an open
  // dropdown in it isn't closed by a test finishing).
  host.innerHTML = '<div class="xp-cards"></div><div class="xp-panel-host"></div><div class="xp-foot-host"></div>';
  function renderEst() {
    if (!host.isConnected) return;
    host.querySelector('.xp-cards').innerHTML = ids.map(card).join('');
    host.querySelector('.xp-foot-host').innerHTML = footer();
  }
  function render() {
    if (!host.isConnected) return;
    renderEst();
    host.querySelector('.xp-panel-host').innerHTML = panel();
  }

  function changed() {
    save(OVR_KEY, ovr);
    refreshPlans().catch(() => {});
  }
  const setO = (k, v) => {
    ovr[focus] = { ...(ovr[focus] || {}), [k]: v };
    if (v == null || v === presets[focus][k === 'resolution' ? 'res' : k]) delete ovr[focus][k];
    if (!Object.keys(ovr[focus]).length) delete ovr[focus];
    changed();
  };

  host.addEventListener('click', (e) => {
    const tick = e.target.closest('[data-tick]');
    if (tick) {
      const p = tick.dataset.tick;
      ticked = tick.checked ? [...new Set([...ticked, p])] : ticked.filter((x) => x !== p);
      if (tick.checked) focus = p;
      save(TARGETS_KEY, ticked);
      render();
      return;
    }
    const c = e.target.closest('.xp-card');
    if (c && !e.target.closest('.xp-tick')) {
      focus = c.dataset.p;
      if (!ticked.includes(focus)) { ticked = [...ticked, focus]; save(TARGETS_KEY, ticked); }
      render();
      return;
    }
    const f = e.target.closest('[data-fps]');
    if (f) { setO('fps', f.dataset.fps); return; }
    const fs = e.target.closest('[data-fast]');
    if (fs) { fast = fs.dataset.fast === '1'; save(FAST_KEY, fast); renderEst(); return; }
    const fix = e.target.closest('[data-fix]');
    if (!fix) return;
    const k = fix.dataset.fix;
    if (k === 'fps') setO('fps', '30');
    else if (k === 'res') setO('resolution', fix.dataset.res);
    else if (k === 'reset') { delete ovr[focus]; changed(); }
    else if (k === 'unfit') setO('video_kbps', null);
    else if (k === 'fit') {
      const pl = plans[focus];
      const kbps = (presets[focus].limit_mb * 0.95 * 8000) / 1.02 / Math.max(1, outSecs()) - pl.akbps;
      setO('video_kbps', Math.max(300, Math.floor(kbps)));
    }
  });
  host.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('xp-card')) { e.preventDefault(); e.target.click(); }
  });
  host.addEventListener('change', (e) => {
    const o = e.target.closest('[data-o]');
    if (o) setO(o.dataset.o, o.value);
  });

  render();
  ahead = await queuedAhead();
  await refreshPlans();
  return {
    /** The ticked targets, each with its render-time estimate (seconds) for the countdown. */
    targets: () => ticked.filter((p) => plans[p]).map((p) => ({ ...opts(p), estimate: Math.round(timeOf(plans[p]) || 0) || null })),
    fast: () => fast,
    setWork(w) { work = w; render(); },
  };
}
