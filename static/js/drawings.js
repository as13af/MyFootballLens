// Drawings panel: every saved telestration with a preview, the clip(s) it will appear in, and actions.
import { S, on, emit, codeColor, teamName, teamColor, teamShort, playerLabel, playerById, playerName, isUnsyncedLive, clockAt, halfAt, drawingFor,
  ownerOf, ownerFields, ownerName, tagOwner } from './state.js';
import { api } from './api.js';
import { renderShapes, deleteDrawing, deleteDrawings, restoreDrawings, setHold, isLiveShape } from './telestration.js';
import { select } from './tags.js';
import { createPlaylist, mergeClips } from './playlists.js';
import { keyMomentOf, makeKeyMoment } from './keymoments.js';
import { $, esc, fmtTime, fmtClock, confirmBox, dialog, errToast, toast } from './ui.js';

const el = $('#panel-drawings');
const picked = new Set();   // ticked drawing ids: kept across tab switches, cleared when the match changes
let pickedMatch = null;
let bin = [];               // this match's "Recently deleted" drawings, newest first

/** Clips (finished, on the video timeline) that contain the drawing's moment. */
const clipsOver = (d) => S.tags.filter((t) => !isUnsyncedLive(t) && t.end != null && t.start <= d.t && d.t < t.end);
/** The ones it shows on — exactly what exports use: any of them if it's shared, else its player's or team's. */
const clipsFor = (d) => clipsOver(d).filter((t) => drawingFor(d, t));

/** Whose drawing it is: Shared, one of the teams (its team moments), or one of the match's players. */
function ownerSelect(d) {
  const mine = ownerOf(d);
  const o = (v, label) => `<option value="${v}" ${v === mine ? 'selected' : ''}>${label}</option>`;
  const team = (k) => {
    const ps = (S.match?.players || []).filter((p) => p.team === k);
    return `<optgroup label="${esc(teamName(k))}">${o(`t${k}`, `${esc(teamName(k))} · team`)}${ps.map((p) => o(`p${p.id}`, esc(playerLabel(p)))).join('')}</optgroup>`;
  };
  return `<label class="inline small" title="A player's drawing only shows on that player's clips, a team's only on its team moments; a shared one on every clip over it">For
    <select data-owner style="max-width:150px;padding:2px 4px"><option value="">Shared · everyone</option>${team('A')}${team('B')}</select></label>`;
}

/** Playlists that already hold one of the clips this drawing shows on. */
const playlistsWith = (d) => {
  const ids = new Set(clipsFor(d).map((t) => t.id));
  return S.playlists.filter((pl) => pl.items.some((it) => ids.has(it.tag_id)));
};

/** "+ Add to playlist…": the drawing's player's (or team's) playlists first, then the rest. */
function playlistSelect(d) {
  const mine = S.playlists.filter((pl) => ownerOf(d) && ownerOf(pl) === ownerOf(d));
  const rest = S.playlists.filter((pl) => !mine.includes(pl));
  const opts = (list) => list.map((pl) => `<option value="${pl.id}">${esc(pl.name)}</option>`).join('');
  return `<select data-pl class="small" style="max-width:170px;padding:2px 4px" title="Put this drawing's clip in a playlist (a Key moment clip is made around the drawing if it has none)">
    <option value="">+ Add to playlist…</option>
    ${mine.length && rest.length ? `<optgroup label="${esc(ownerName(ownerOf(d)))}">${opts(mine)}</optgroup><optgroup label="Other playlists">${opts(rest)}</optgroup>` : opts(S.playlists)}
    <option value="new">New playlist…</option></select>`;
}

function version(d) {
  let h = 0;
  for (const ch of d.shapes || '') h = (h * 31 + ch.charCodeAt(0)) | 0;
  return `${h}-${d.hold}-${d.end_t}`;
}

const isLive = (d) => d.end_t != null;

// Quick-select helpers: each one ticks exactly the drawings it matches.
const PICKS = [
  ['all', 'All', () => true],
  ['outside', 'Not in a clip', (d) => !clipsFor(d).length],
  ['h1', '1st half', (d) => halfAt(d.t) === 1],
  ['h2', '2nd half', (d) => halfAt(d.t) === 2],
  ['live', 'Live', isLive],
  ['shared', 'Shared', (d) => !ownerOf(d)],
];

function render() {
  const list = [...S.drawings].sort((a, b) => a.t - b.t);
  for (const id of picked) if (!list.some((d) => d.id === id)) picked.delete(id);
  $('#drawingsTab').textContent = list.length ? `Drawings (${list.length})` : 'Drawings';
  if (!list.length) {
    el.innerHTML = `<div class="pl-tools"><span class="spacer"></span>${binButton()}</div>
      <div class="empty-state" style="position:static;height:100%">
      <p>No drawings yet. Pause the video, press <kbd>\`</kbd> (or <b>✎ Draw</b>), draw, then <b>Save drawing</b>.</p></div>`;
    paintBin();
    return;
  }
  const outside = list.filter((d) => !clipsFor(d).length).length;
  el.innerHTML = `
    <div class="pl-tools">
      <span class="muted small">${list.length} drawing${list.length === 1 ? '' : 's'} · click a preview to view it on the video
        ${outside ? ` · <span class="warn-text">${outside} not inside any clip (won't be exported)</span>` : ''}</span>
    </div>
    <div class="pl-tools dpicks">
      <span class="muted small">Select:</span>
      ${PICKS.map(([k, label, fn]) => {
        const n = list.filter(fn).length;
        return `<button class="small" data-pick="${k}" ${n ? '' : 'disabled'}>${label}${k === 'all' ? '' : ` (${n})`}</button>`;
      }).join('')}
      <button class="small" data-pick="none">None</button>
      <span class="spacer"></span>
      ${binButton()}
      <button class="small danger" id="dDelPicked"></button>
    </div>
    <div class="dgrid">${list.map((d) => {
      const clips = clipsFor(d);
      const n = JSON.parse(d.shapes || '[]').length;
      return `<div class="dcard" data-id="${d.id}">
        <div class="dthumb" data-act="view" title="View on video">
          <label class="dtick" title="Select for bulk delete"><input type="checkbox" data-tick></label>
          ${d.has_thumb ? `<img src="/api/drawings/${d.id}/thumb.jpg?v=${version(d)}" alt="Drawing at ${fmtTime(d.t)}" loading="lazy">` : `<canvas width="320" height="180"></canvas>`}
          <span class="dtime mono">${fmtClock(clockAt(d.t))} · ${halfAt(d.t)}H</span>
        </div>
        <div class="dmeta">
          <div class="row"><span class="mono small">${fmtTime(d.t)}</span><span class="muted small">${n} shape${n === 1 ? '' : 's'}</span>
            <span class="spacer"></span>${ownerSelect(d)}</div>
          <div class="row"><span class="spacer"></span>
            <label class="inline small" title="Freeze length in playback and exports">Hold <input type="number" min="0.5" max="30" step="0.5" value="${d.hold}" data-hold style="width:52px;padding:2px 4px">s</label></div>
          ${d.end_t != null ? `<div class="row"><span class="live-tag" title="These shapes keep moving after the freeze">Live</span>
            <span class="muted small">${JSON.parse(d.shapes || '[]').filter(isLiveShape).length} shape(s) keep moving for up to ${+(d.end_t - d.t).toFixed(1)} s after the freeze</span></div>` : ''}
          <div class="chips">${clips.length
            ? clips.slice(0, 3).map((t) => `<button class="chip" data-tag="${t.id}" title="Select this clip"><span class="sw" style="background:${esc(codeColor(t.code))};margin:0"></span>${esc(t.code)}${t.team ? ` <span style="color:${esc(teamColor(t.team))}">${esc(teamShort(t.team))}</span>` : ''}</button>`).join('') + (clips.length > 3 ? `<span class="muted small">+${clips.length - 3}</span>` : '')
            : clipsOver(d).length ? '<span class="warn-text small">Only over other players’ clips: not exported</span>'
            : '<span class="warn-text small">Not in any clip (won’t be exported)</span>'}</div>
          ${(() => {
            const km = keyMomentOf(d);
            return `<div class="row">${km
              ? `<button class="small key-tag" data-act="moment" title="Show it in Moments">★ Key moment</button>${km.note ? `<span class="small" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(km.note)}">${esc(km.note)}</span>` : ''}`
              : `<button class="small" data-act="key" title="Make a Key moment clip around this drawing: it shows in Moments and can go in a playlist">★ Make Key moment</button>`}</div>`;
          })()}
          ${(() => {
            const inPl = playlistsWith(d);
            return `<div class="row">${playlistSelect(d)}${inPl.length
              ? `<span class="muted small" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(inPl.map((pl) => pl.name).join(', '))}">In: ${esc(inPl.map((pl) => pl.name).join(', '))}</span>` : ''}</div>`;
          })()}
          <div class="row">
            <button class="small" data-act="view">View</button>
            <button class="small" data-act="edit">Edit</button>
            <span class="spacer"></span>
            <button class="ghost small danger" data-act="del">Delete</button>
          </div>
        </div></div>`;
    }).join('')}</div>`;

  // Older drawings saved before thumbnails existed: draw the shapes on black.
  el.querySelectorAll('.dcard canvas').forEach((c) => {
    const d = S.drawings.find((x) => x.id === +c.closest('.dcard').dataset.id);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, c.width, c.height);
    renderShapes(ctx, JSON.parse(d.shapes || '[]'), c.width, c.height);
  });
  paintPicks();
  paintBin();
}

/** Ticks, highlights and the delete button's count, without rebuilding the grid (keeps scroll and focus). */
function paintPicks() {
  el.querySelectorAll('.dcard').forEach((card) => {
    const on = picked.has(+card.dataset.id);
    card.classList.toggle('picked', on);
    card.querySelector('[data-tick]').checked = on;
  });
  const btn = el.querySelector('#dDelPicked');
  if (btn) { btn.textContent = `Delete selected (${picked.size})`; btn.disabled = !picked.size; }
}

function pick(fn) {
  picked.clear();
  S.drawings.filter(fn).forEach((d) => picked.add(d.id));
  paintPicks();
}

async function confirmDelete(list, message) {
  if (!list.length || !(await confirmBox(message, `Delete ${list.length}`))) return;
  await deleteDrawings(list);
  render();   // directly: a focused button inside the panel would make maybeRender wait
}

// ---- used by the keyboard shortcuts and the Data menu ----
export const drawingsOpen = () => el.classList.contains('active') && S.view === 'tag';
export const pickedCount = () => picked.size;
export function selectAllDrawings() { pick(() => true); }
const BIN_DAYS = 7;   // matches BIN_DAYS on the server
const BIN_NOTE = `They go to Recently deleted for ${BIN_DAYS} days, so you can restore them (Undo or Ctrl+Z).`;
export function deletePicked() {
  const list = S.drawings.filter((d) => picked.has(d.id));
  return confirmDelete(list, `Delete ${list.length} selected drawing${list.length === 1 ? '' : 's'}? ${BIN_NOTE}`).catch(errToast);
}
export function deleteAllDrawings() {
  if (!S.drawings.length) { toast('This match has no drawings'); return; }
  const n = S.drawings.length;
  return confirmDelete([...S.drawings], `Delete all ${n} drawing${n === 1 ? '' : 's'} in this match? ${BIN_NOTE}`).catch(errToast);
}

// ---------------- "Recently deleted" bin ----------------
const binButton = () => '<button class="small" id="dBin" hidden title="Restore or permanently remove deleted drawings"></button>';
const plural = (n) => `${n} drawing${n === 1 ? '' : 's'}`;

function paintBin() {
  const b = el.querySelector('#dBin');
  if (b) { b.hidden = !bin.length; b.textContent = `Recently deleted (${bin.length})`; }
}

async function loadBin() {
  const id = S.match?.id;
  const list = id ? await api.get(`/api/matches/${id}/drawings/bin`).catch(() => []) : [];
  if (S.match?.id !== id) return;   // the match changed while this was loading
  bin = list;
  paintBin();
  const open = $('#binList');
  if (open) paintBinList(open);
}

const DAY = 86400;
function ago(sec) {
  if (sec < 60) return 'just now';
  if (sec < 3600) return `${Math.floor(sec / 60)} min ago`;
  if (sec < DAY) return `${Math.floor(sec / 3600)} h ago`;
  const d = Math.floor(sec / DAY);
  return `${d} day${d === 1 ? '' : 's'} ago`;
}

function paintBinList(box) {
  const now = Date.now() / 1000;
  $('#binAll').disabled = $('#binEmpty').disabled = !bin.length;
  if (!bin.length) { box.innerHTML = `<p class="muted">Nothing here. Deleted drawings stay here for ${BIN_DAYS} days.</p>`; return; }
  box.innerHTML = bin.map((d) => {
    const n = JSON.parse(d.shapes || '[]').length;
    const left = Math.ceil((d.purge_at - now) / DAY);
    return `<div class="bin-row" data-id="${d.id}">
      <div class="bin-thumb">${d.has_thumb ? `<img src="/api/drawings/${d.id}/thumb.jpg" alt="Drawing at ${fmtTime(d.t)}" loading="lazy">` : '<canvas width="160" height="90"></canvas>'}</div>
      <div class="bin-meta">
        <div><span class="mono">${fmtTime(d.t)}</span> <span class="muted small">${fmtClock(clockAt(d.t))} · ${halfAt(d.t)}H · ${n} shape${n === 1 ? '' : 's'}</span></div>
        <div class="muted small">Deleted ${ago(now - d.deleted_at)} · ${left <= 1 ? 'removed for good within a day' : `removed for good in ${left} days`}</div>
      </div>
      <span class="spacer"></span>
      <button type="button" class="small" data-bin="restore">Restore</button>
      <button type="button" class="ghost small danger" data-bin="purge">Delete forever</button>
    </div>`;
  }).join('');
  box.querySelectorAll('.bin-thumb canvas').forEach((c) => {
    const d = bin.find((x) => x.id === +c.closest('.bin-row').dataset.id);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, c.width, c.height);
    renderShapes(ctx, JSON.parse(d.shapes || '[]'), c.width, c.height);
  });
}

async function purge(ids, message) {
  // The confirm box replaces the bin dialog (they share one <dialog>), so reopen the bin afterwards.
  if (await confirmBox(message, 'Delete forever')) {
    const { purged } = await api.post(`/api/matches/${S.match.id}/drawings/purge`, { ids });
    toast(`Permanently deleted ${plural(purged.length)}`);
    await loadBin();
  }
  if (bin.length) openBin();
}

function openBin() {
  const dlg = dialog({
    title: 'Recently deleted drawings',
    body: '<p class="muted small" style="margin-top:0">Restored drawings go back to their original moment on the video.</p><div id="binList" class="bin-list"></div>',
    extraFoot: '<button type="button" class="ghost danger" id="binEmpty">Empty bin</button><button type="button" id="binAll">Restore all</button>',
  });
  dlg.querySelector('.dlg-foot [data-close]').textContent = 'Close';
  paintBinList($('#binList'));
  $('#binList').onclick = async (e) => {
    const act = e.target.closest('[data-bin]')?.dataset.bin;
    if (!act) return;
    const d = bin.find((x) => x.id === +e.target.closest('.bin-row').dataset.id);
    try {
      if (act === 'restore') {
        const n = await restoreDrawings([d.id]);
        toast(n ? `Restored the drawing at ${fmtTime(d.t)}` : 'That drawing is no longer in the bin', { error: !n });
      } else await purge([d.id], `Permanently delete the drawing at ${fmtTime(d.t)}? This can't be undone.`);
    } catch (err) { errToast(err); }
  };
  $('#binAll').onclick = async () => {
    try {
      const n = await restoreDrawings(bin.map((d) => d.id));
      toast(`Restored ${plural(n)}`);
      dlg.close();
    } catch (err) { errToast(err); }
  };
  $('#binEmpty').onclick = () => purge(bin.map((d) => d.id),
    `Permanently delete all ${plural(bin.length)} in the bin? This can't be undone.`).catch(errToast);
}

el.addEventListener('click', async (e) => {
  const pickBtn = e.target.closest('[data-pick]');
  if (pickBtn) {
    const k = pickBtn.dataset.pick;
    if (k === 'none') { picked.clear(); paintPicks(); } else pick(PICKS.find((x) => x[0] === k)[2]);
    return;
  }
  if (e.target.closest('#dDelPicked')) { deletePicked(); return; }
  if (e.target.closest('#dBin')) { openBin(); return; }
  if (e.target.closest('.dtick')) return;   // the checkbox's own change event does the work, not "view"
  const card = e.target.closest('.dcard');
  if (!card) return;
  const d = S.drawings.find((x) => x.id === +card.dataset.id);
  const tagBtn = e.target.closest('[data-tag]');
  if (tagBtn) { select(+tagBtn.dataset.tag); return; }
  const act = e.target.closest('[data-act]')?.dataset.act;
  try {
    if (act === 'view') emit('goto-drawing', { d });
    else if (act === 'edit') emit('goto-drawing', { d, edit: true });
    else if (act === 'del') { if (await confirmBox(`Delete the drawing at ${fmtTime(d.t)}?`)) await deleteDrawing(d); }
    else if (act === 'key') keyMomentDialog(d);
    else if (act === 'moment') emit('show-moment', { id: keyMomentOf(d)?.id });
  } catch (err) { errToast(err); }
});

el.addEventListener('change', (e) => {
  if (e.target.matches('[data-pl]')) {
    const d = S.drawings.find((x) => x.id === +e.target.closest('.dcard').dataset.id);
    const v = e.target.value;
    e.target.value = '';
    e.target.blur();
    if (v) addDrawingToPlaylist(d, v).catch(errToast);
    return;
  }
  if (e.target.matches('[data-tick]')) {
    const id = +e.target.closest('.dcard').dataset.id;
    if (e.target.checked) picked.add(id); else picked.delete(id);
    paintPicks();
    return;
  }
  if (e.target.matches('[data-owner]')) {
    const d = S.drawings.find((x) => x.id === +e.target.closest('.dcard').dataset.id);
    e.target.blur();
    api.put(`/api/drawings/${d.id}`, ownerFields(e.target.value))
      .then((n) => { Object.assign(d, n); emit('drawings'); }).catch(errToast);
    return;
  }
  if (!e.target.matches('[data-hold]')) return;
  const d = S.drawings.find((x) => x.id === +e.target.closest('.dcard').dataset.id);
  const v = Math.max(0.5, Math.min(30, +e.target.value || 3));
  setHold(d, v).catch(errToast);
});

/** ★ Make Key moment: a clip around the drawing for its player or team, listed in the Moments panel. */
async function keyMomentDialog(d) {
  const who = ownerName(ownerOf(d));
  dialog({
    title: `Key moment at ${fmtTime(d.t)}${who ? ` · ${who}` : ''}`, okLabel: '★ Make Key moment',
    body: `<div class="form-grid"><label class="full">What happens <span class="muted small">(optional · shown in Moments and as the clip's note)</span>
      <input name="note" placeholder="e.g. Good press, wins the ball back"></label></div>`,
    onOpen: (dlg) => dlg.querySelector('[name=note]').focus(),
    onSubmit: async (form) => {
      const { tag } = await makeKeyMoment(d, form.note.value);
      select(tag.id);
      toast(`Key moment made${who ? ` for ${who}` : ''}: it's in Moments and ready for a playlist`);
    },
  });
}

/** The clip a drawing goes into a playlist with: its Key moment, else one it already shows on (its own player's
 *  or team's first, then the shortest). */
function clipOf(d) {
  const own = (t) => !!ownerOf(d) && tagOwner(t) === ownerOf(d);
  const have = clipsFor(d).sort((a, b) => own(b) - own(a) || (a.end - a.start) - (b.end - b.start));
  return keyMomentOf(d) || have[0] || null;
}

/** Put drawing `d`'s clip in playlist `v` (an id, or 'new'), making the clip first if it has none. */
async function addDrawingToPlaylist(d, v) {
  let pl = S.playlists.find((p) => p.id === +v);
  if (v === 'new') {
    const k = ownerOf(d);
    const name = prompt('New playlist name', k[0] === 't' ? `${teamName(k[1])}, Team review` : k ? `${ownerName(k)} moments` : `Playlist ${S.playlists.length + 1}`);
    if (!name?.trim()) return;
    pl = await createPlaylist(name.trim(), [], k ? ownerFields(k) : {}, { open: false });
  }
  if (!pl) return;
  let t = clipOf(d);
  const made = !t;
  if (made) t = (await makeKeyMoment(d)).tag;
  if (pl.items.some((it) => it.tag_id === t.id)) { toast(`Already in “${pl.name}”`); return; }
  await mergeClips(pl, [{ tag_id: t.id }]);
  toast(made ? `Made a “${t.code}” clip around the drawing and added it to “${pl.name}”`
             : `Added its “${t.code}” clip to “${pl.name}”`);
}

let dirty = true;
function maybeRender() {
  $('#drawingsTab').textContent = S.drawings.length ? `Drawings (${S.drawings.length})` : 'Drawings';
  if (el.classList.contains('active') && S.view === 'tag' && !el.contains(document.activeElement)) { dirty = false; render(); }
  else dirty = true;
}
['drawings', 'tags', 'match', 'playlists'].forEach((ev) => on(ev, maybeRender));
on('match', () => {
  if (S.match?.id === pickedMatch) return;
  pickedMatch = S.match?.id ?? null;
  picked.clear(); paintPicks();
  bin = []; paintBin(); loadBin();
});
on('drawings', loadBin);
on('panel', () => { if (dirty) maybeRender(); });
