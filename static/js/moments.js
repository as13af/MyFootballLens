// Moments: paste notes that end in video timestamps ("LV presses well (17:38)"), turn each line into a
// clip around that time, then step through them (N / Shift+N) to watch and draw.
import { api } from './api.js';
import { S, on, emit, template, tagById, teamName, teamColor, playerLabel, clockAt, drawingFor, exportName,
  tagOwner, ownerFields, ownerOf, ownerName, ownerPlayer, THEMES } from './state.js';
import { video, hasVideo, seek, playRange } from './player.js';
import { loadTags, select } from './tags.js';
import { createPlaylist, mergeClips, exportDialog, playlistExtras } from './playlists.js';
import * as draw from './telestration.js';
import { $, esc, fmtTime, fmtClock, dialog, toast, keepScroll } from './ui.js';

const el = $('#panel-moments');
const KEY = 'vat-moment-defaults';
let who;              // whose moments the panel shows: an owner key ('p<id>' player, 'tA' / 'tB' team), 'all', 'none'
                      // (moments of nobody), undefined = not chosen yet
const isKey = (w) => typeof w === 'string' && /^(p\d+|t[AB])$/.test(w);

// ---------- parsing ----------
// m:ss, mm:ss, mmm:ss or h:mm:ss, optionally with decimals. The last time on a line wins.
const TS = /(\d{1,3}):([0-5]\d)(?::([0-5]\d))?(?:\.(\d+))?/g;

// A line without a time that names a moment of the game ("In possession", "Set pieces:", "OOP") is a phase
// heading: the lines under it get that phase, up to the next one. Transitions are tried first, since
// "Attacking transition" would otherwise read as something else.
const PHASES = [
  ['at', /^(attacking transitions?|transitions? to attack|positive transitions?|counter[- ]?attacks?|at)\b/i],
  ['dt', /^(defensive transitions?|transitions? to defen[cs]e|negative transitions?|counter[- ]?press(ing)?|dt)\b/i],
  ['oop', /^(out of possession|without the ball|oop)\b/i],
  ['ip', /^(in possession|with the ball|ip)\b/i],
  ['sp', /^(set[- ]?pieces?|set[- ]?plays?|sp)\b/i],
];
export const phaseOf = (line) => {
  const s = line.replace(/^[\s#•·▪●◦*>\-–—]+/, '').replace(/^\d+[.)]\s*/, '').trim();
  return PHASES.find(([, re]) => re.test(s))?.[0] ?? null;
};
const themeName = (k) => THEMES.find((x) => x[0] === k)?.[3] || '';
const themeRank = (k) => { const i = THEMES.findIndex((x) => x[0] === k); return i < 0 ? THEMES.length : i; };

/** Lines with a timestamp become moments; the first line without one (that isn't a phase heading) is used as the
 *  playlist name. Each moment carries the `phase` of the heading it sits under (null before any). */
export function parseNotes(text) {
  const moments = [];
  let title = null, headings = 0, phase = null, phases = 0;
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const all = [...line.matchAll(TS)];
    if (!all.length) {
      const ph = phaseOf(line);
      if (ph) { phase = ph; phases++; } else title ??= line;
      headings++;
      return;
    }
    const m = all[all.length - 1];
    const t = m[3] != null ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2];
    const note = (line.slice(0, m.index) + line.slice(m.index + m[0].length))
      .replace(/[([{]\s*[)\]}]/g, '')                 // the brackets the timestamp was in
      .replace(/^[\s•·▪●◦*>\-–—]+/, '')              // bullet
      .replace(/[\s\-–—:,;]+$/, '').trim();
    moments.push({ line: i + 1, t: t + (m[4] ? +`0.${m[4]}` : 0), note, phase });
  });
  // Out of order is only suspicious within one phase: each phase's notes start again from early in the match.
  moments.forEach((mo, i) => { if (i && mo.phase === moments[i - 1].phase && mo.t < moments[i - 1].t) mo.before = moments[i - 1].t; });
  return { moments, title, headings, phases };
}

// ---------- paste dialog ----------
function defaults() {
  try { return { lead: 5, lag: 5, code: 'Key moment', ...JSON.parse(localStorage.getItem(KEY) || '{}') }; }
  catch { return { lead: 5, lag: 5, code: 'Key moment' }; }
}

/** "Luke Vickery Moments" -> "Luke Vickery": a name to start a new player with. */
const nameFromTitle = (title) => (title || '').replace(/\s*[([].*$/, '').replace(/\s*\b(moments?|clips?|highlights|video analysis|analysis|notes)\b.*$/i, '').trim();

/** Each team: first the team itself (team moments, for a team review), then its players. Values are owner keys. */
const ownerOptions = (players, pick) => ['A', 'B'].map((k) => {
  const ps = players.filter((p) => p.team === k);
  const o = (v, label) => `<option value="${v}" ${v === pick ? 'selected' : ''}>${label}</option>`;
  return `<optgroup label="${esc(teamName(k))}">${o(`t${k}`, `${esc(teamName(k))} · team moments`)}${ps.map((p) => o(`p${p.id}`, esc(playerLabel(p)))).join('')}</optgroup>`;
}).join('');

/** An owner's playlists, newest first: the ones pasted moments can be added to. */
const playlistsOf = (key) => S.playlists.filter((pl) => ownerOf(pl) === key).reverse();

export function openPasteDialog() {
  if (!S.match) { toast('Create a match first', { error: true }); return; }
  const d = defaults();
  const buttons = template().buttons.filter((b) => b.kind !== 'toggle');
  const code = buttons.some((b) => b.code === d.code) ? d.code : buttons.find((b) => b.code === 'Key moment')?.code || buttons[0]?.code || 'Key moment';
  const players = S.match.players || [];
  const pick = isKey(who) ? who : null;   // the player or team the panel shows
  let nameEdited = false, pnameEdited = false;
  dialog({
    title: 'Paste timestamps',
    okLabel: 'Add clips',
    wide: true,
    body: `<div class="form-grid">
      <label class="full"><span>Your notes: one moment per line, ending with its <b>video time</b>, e.g. <span class="mono">LV presses well (17:38)</span> or <span class="mono">(1:09:15)</span>.
        For a team review, put the lines under headings like <span class="mono">In possession</span>, <span class="mono">Out of possession</span>, <span class="mono">Attacking transition</span>, <span class="mono">Defensive transition</span>, <span class="mono">Set pieces</span>.</span>
        <textarea name="text" rows="9" placeholder="Luke Vickery Moments&#10;• LV showed a very good pressing(17:38)&#10;• LV making a good run into spaces(19:22)"></textarea></label>
      <label>For <span class="muted small">(a player, or the whole team)</span><select name="player" required>
        <option value="" disabled ${pick ? '' : 'selected'}>Choose a player or team…</option>${ownerOptions(players, pick)}
        <option value="new">+ New player…</option></select></label>
      <label>Team<select name="team"><option value="A">${esc(teamName('A'))}</option><option value="B">${esc(teamName('B'))}</option></select></label>
      <label class="mp-new" hidden>New player's name<input name="pname" placeholder="e.g. Luke Vickery"></label>
      <label class="mp-new" hidden>Shirt number <span class="muted small">(optional)</span><input name="pnum" inputmode="numeric" maxlength="3"></label>
      <label>Playlist<select name="target"></select></label>
      <label>New playlist name<input name="name" placeholder="Moments"></label>
      <label>Phase <span class="muted small">(lines under no phase heading)</span><select name="phase"><option value="">None</option>
        ${THEMES.map(([k, , long]) => `<option value="${k}">${esc(long)}</option>`).join('')}</select></label>
      <label>Event<select name="code">${(buttons.length ? buttons.map((b) => b.code) : [code]).map((c) => `<option ${c === code ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></label>
      <label>Clip starts before (s)<input name="lead" type="number" min="0" max="120" step="0.5" value="${d.lead}"></label>
      <label>Clip ends after (s)<input name="lag" type="number" min="0.5" max="120" step="0.5" value="${d.lag}"></label>
      <div class="full" id="mpPreview"></div>
    </div>`,
    onOpen: (dlg) => {
      const form = $('form', dlg);
      const refresh = () => {
        const { moments, title, headings } = parseNotes(form.text.value);
        const k = form.player.value;
        if (!nameEdited) form.name.value = title || (k[0] === 't' ? `${teamName(k[1])}, Team review` : '');
        if (!pnameEdited) form.pname.value = nameFromTitle(title);
        $('#mpPreview', dlg).innerHTML = previewHtml(moments, headings, form.phase.value);
        $('button[type=submit]', dlg).textContent = moments.length ? `Add ${moments.length} clip${moments.length === 1 ? '' : 's'}` : 'Add clips';
      };
      // The chosen player's playlists can take the clips; otherwise (or by choice) a new playlist is made.
      const targets = () => {
        const own = playlistsOf(form.player.value);
        const keep = form.target.value;
        form.target.innerHTML = `${own.map((pl) => `<option value="${pl.id}">Add to “${esc(pl.name)}”</option>`).join('')}
          <option value="new">New playlist</option>`;
        if ([...form.target.options].some((o) => o.value === keep)) form.target.value = keep;
        form.target.disabled = !own.length;
        form.name.closest('label').hidden = !!own.length && form.target.value !== 'new';
      };
      const pickPlayer = () => {
        const k = form.player.value, isNew = k === 'new';
        dlg.querySelectorAll('.mp-new').forEach((x) => { x.hidden = !isNew; });
        form.pname.required = isNew;
        const p = ownerPlayer(k);
        if (p) form.team.value = p.team;
        if (k[0] === 't') form.team.value = k[1];
        form.target.value = '';
        targets();
        refresh();
      };
      form.text.addEventListener('input', refresh);
      form.name.addEventListener('input', () => { nameEdited = true; });
      form.pname.addEventListener('input', () => { pnameEdited = true; });
      form.player.addEventListener('change', pickPlayer);
      form.target.addEventListener('change', targets);
      form.phase.addEventListener('change', refresh);
      pickPlayer();
      form.text.focus();
    },
    onSubmit: (form) => addMoments(form),
  });
}

function previewHtml(moments, headings, fallback = '') {
  if (!moments.length) return '<p class="muted small">Paste your notes above. Lines without a time (titles, “0 – 5” headings) are skipped; phase headings like “In possession” set the phase of the lines under them.</p>';
  const phased = moments.some((m) => m.phase) || fallback;
  const dur = S.duration || Infinity;
  const odd = moments.filter((m) => m.before != null || m.t > dur).length;
  return `<p class="small" style="margin:0 0 6px">${moments.length} moment${moments.length === 1 ? '' : 's'} found${headings ? ` · ${headings} line${headings === 1 ? '' : 's'} without a time skipped` : ''}
      ${odd ? ` · <span class="warn-text">${odd} to check (highlighted)</span>` : ''}</p>
    <div class="mp-list"><table><tbody>${moments.map((m) => {
      const why = m.t > dur ? 'after the end of the video' : m.before != null ? `earlier than the line before (${fmtTime(m.before, false)}) — typo?` : '';
      const ph = m.phase || fallback;
      return `<tr class="${why ? 'warn' : ''}"><td class="muted">${m.line}</td><td class="mono">${fmtTime(m.t, false)}</td>
        ${phased ? `<td class="small" style="white-space:nowrap">${ph ? esc(themeName(ph)) : '<span class="muted">—</span>'}</td>` : ''}
        <td class="wrap" style="width:100%">${esc(m.note) || '<span class="muted">(no text)</span>'}${why ? `<div class="warn-text small">${esc(why)}</div>` : ''}</td></tr>`;
    }).join('')}</tbody></table></div>`;
}

async function addMoments(form) {
  const { moments } = parseNotes(form.text.value);
  if (!moments.length) { toast('No timestamps found — each line needs a time like (17:38)', { error: true }); return false; }
  if (!form.player.value) { toast('Choose whose moments these are', { error: true }); return false; }
  const lead = Math.max(0, +form.lead.value || 0), lag = Math.max(0.5, +form.lag.value || 5);
  const code = form.code.value, fallback = form.phase.value;
  try { localStorage.setItem(KEY, JSON.stringify({ lead, lag, code })); } catch { /* not remembered */ }
  let owner = form.player.value;
  if (owner === 'new') {
    const before = new Set(S.match.players.map((p) => p.id));
    S.match.players = await api.post(`/api/matches/${S.match.id}/players`, { team: form.team.value, name: form.pname.value.trim(), number: form.pnum.value.trim() });
    owner = `p${S.match.players.find((p) => !before.has(p.id)).id}`;
    emit('match');   // rosters in the filters, inspector and drawing bar
  }
  const forTeam = owner[0] === 't';
  const { player_id } = ownerFields(owner);
  const team = forTeam ? owner[1] : ownerPlayer(owner)?.team ?? form.team.value;
  // Pasting the same notes twice for a player or team shouldn't double their clips; another one gets their own copy.
  const key = (k, t, note) => `${k}|${t.toFixed(1)}|${note || ''}`;
  const have = new Set(S.tags.filter((t) => t.moment != null).map((t) => key(tagOwner(t), t.moment, t.note)));
  const fresh = moments.filter((m) => !have.has(key(owner, m.t, m.note)));
  const end = S.duration || Infinity;
  const tags = fresh.map((m) => ({
    code, team, player_id, for_team: forTeam ? 1 : 0, note: m.note, moment: m.t,
    start: Math.max(0, m.t - lead), end: Math.min(end, m.t + lag),
  }));
  const made = tags.length ? await api.post(`/api/matches/${S.match.id}/tags/bulk`, { tags }) : [];
  await loadTags();
  // The tags come back in the order sent, so each one's phase is its line's (or the dialog's default).
  const byTheme = fresh.some((m) => m.phase) || !!fallback;
  const items = made.map((t, i) => ({ t, theme: fresh[i].phase || fallback || '' })).filter(({ t }) => t.end > t.start)
    .sort((a, b) => (byTheme ? themeRank(a.theme) - themeRank(b.theme) : 0) || a.t.moment - b.t.moment)
    .map(({ t, theme }) => ({ tag_id: t.id, note: '', theme }));
  const into = !form.target.disabled && form.target.value !== 'new' ? S.playlists.find((pl) => pl.id === +form.target.value) : null;
  const name = into?.name || form.name.value.trim() || (forTeam ? `${teamName(team)}, Team review` : `${ownerName(owner)} moments`);
  if (items.length) {
    if (into) await mergeClips(into, items, { byTheme });
    else await createPlaylist(name, items, ownerFields(owner));
  }
  who = owner;
  const skipped = moments.length - fresh.length;
  toast(`Added ${made.length} clip${made.length === 1 ? '' : 's'}${items.length ? ` to “${name}”` : ''}${skipped ? ` · ${skipped} already there for this ${forTeam ? 'team' : 'player'}` : ''}`);
  showPanel();
}

// ---------- panel ----------
const allMoments = () => S.tags.filter((t) => t.moment != null);
const ofWho = (t) => (who === 'all' ? true : who === 'none' ? !tagOwner(t) : tagOwner(t) === who);

/** The chosen player's moments, in video order. */
const list = () => allMoments().filter(ofWho).sort((a, b) => a.moment - b.moment);

/** Drawings that will be exported with this clip (same rule as exports: shared ones, or the clip owner's). */
const drawingsIn = (t) => S.drawings.filter((d) => d.t >= t.start && d.t < (t.end ?? t.start) && drawingFor(d, t)).length;

/** While a player or team is picked here, only their drawings (and shared ones) show on the video. */
function applyFocus() {
  S.focus = el.classList.contains('active') && S.view === 'tag' && isKey(who) ? who : null;
}

/** The player's or team's playlist holding all of these clips, for the export's notes, marks and title cards. */
const playlistFor = (rows) => (!isKey(who) ? null
  : playlistsOf(who).find((pl) => rows.every((t) => pl.items.some((it) => it.tag_id === t.id))) || null);

function render() {
  if (!S.match) { el.innerHTML = ''; return; }
  const all = allMoments();
  const counts = new Map();
  all.forEach((t) => { const k = tagOwner(t) || 'none'; counts.set(k, (counts.get(k) || 0) + 1); });
  if (isKey(who) && who[0] === 'p' && !ownerPlayer(who)) who = undefined;
  if (who === undefined) who = all.length ? tagOwner([...all].sort((a, b) => b.id - a.id)[0]) || 'none' : 'all';
  applyFocus();
  const rows = list();
  const drawn = rows.filter(drawingsIn).length;
  // A review's phases come from its playlist (where they can also be changed).
  const phases = new Map();
  S.playlists.filter((pl) => ownerOf(pl) && (who === 'all' || ownerOf(pl) === who))
    .forEach((pl) => pl.items.forEach((it) => { if (it.theme && !phases.has(it.tag_id)) phases.set(it.tag_id, it.theme); }));
  const phased = rows.some((t) => phases.has(t.id));
  const nKey = template().buttons.some((b) => b.hotkey?.toLowerCase() === 'n') ? null : 'N / Shift+N';
  const players = (S.match.players || []).filter((p) => counts.has(`p${p.id}`) || `p${p.id}` === who);
  const opt = (v, label) => `<option value="${v}" ${String(v) === String(who) ? 'selected' : ''}>${label}</option>`;
  el.innerHTML = `
    <div class="pl-tools">
      <select id="mWho" title="Whose moments to show. While a player or team is picked, only their drawings (and shared ones) show on the video">
        ${opt('all', `Everyone (${all.length})`)}
        ${['A', 'B'].map((k) => {
          const ps = players.filter((p) => p.team === k);
          const tk = `t${k}`, team = counts.has(tk) || who === tk ? opt(tk, `${esc(teamName(k))} · team (${counts.get(tk) || 0})`) : '';
          return ps.length || team ? `<optgroup label="${esc(teamName(k))}">${team}${ps.map((p) => opt(`p${p.id}`, `${esc(playerLabel(p))} (${counts.get(`p${p.id}`) || 0})`)).join('')}</optgroup>` : '';
        }).join('')}
        ${counts.has('none') ? opt('none', `No player (${counts.get('none')})`) : ''}</select>
      ${rows.length ? `<span class="small"><b>${drawn}</b> / ${rows.length} drawn</span>` : ''}
      <span class="muted small">Click a moment to play its clip · ${nKey ? `<kbd>${nKey}</kbd> next / previous · ` : ''}double-click or ✎ Draw to pause on the moment</span>
      <span class="spacer"></span>
      <button id="mPaste">+ Paste timestamps…</button>
      <button id="mExport" class="primary" ${rows.length ? '' : 'disabled'}>Export MP4</button>
    </div>
    <div class="pl-items">${rows.length ? `<table>
      <thead><tr><th>#</th><th>Video</th><th>Clock</th>${who === 'all' ? '<th>For</th>' : ''}${phased ? '<th>Phase</th>' : ''}<th>Moment</th><th>Drawing</th><th></th></tr></thead>
      <tbody>${rows.map((t, i) => {
        const n = drawingsIn(t);
        return `<tr data-id="${t.id}" class="${t.id === S.selectedId ? 'sel' : ''} ${S.playing.has(t.id) ? 'playing' : ''}">
          <td class="muted">${i + 1}</td><td class="mono">${fmtTime(t.moment, false)}</td><td class="mono muted">${fmtClock(clockAt(t.moment))}</td>
          ${who === 'all' ? `<td style="color:${esc(teamColor(t.team))};white-space:nowrap">${esc(ownerName(tagOwner(t))) || '<span class="muted">—</span>'}</td>` : ''}
          ${phased ? `<td class="small muted" style="white-space:nowrap">${esc(themeName(phases.get(t.id)))}</td>` : ''}
          <td class="wrap" style="max-width:none;width:100%">${esc(t.note || t.code)}</td>
          <td>${n ? `<span title="${n} drawing${n === 1 ? '' : 's'} in this clip">✎${n > 1 ? ' ' + n : ''}</span>` : '<span class="muted">—</span>'}</td>
          <td><button class="small ghost" data-draw title="Jump here and draw">✎ Draw</button></td></tr>`;
      }).join('')}</tbody></table>`
      : `<div class="empty-state" style="position:static;height:100%"><p>Paste notes with video timestamps, like
        <span class="mono">LV presses well (17:38)</span>, to get a clip for every line.<br>Then step through them here and draw.</p></div>`}</div>`;

  $('#mWho').onchange = (e) => { who = e.target.value; e.target.blur(); render(); };
  $('#mPaste').onclick = openPasteDialog;
  $('#mExport').onclick = () => {
    const pl = playlistFor(rows);
    exportDialog(rows.map((t) => t.id), exportName(isKey(who) ? who : null, pl?.name || `${S.match.title} moments`), {}, pl ? playlistExtras(pl) : {});
  };
  const tbody = el.querySelector('tbody');
  if (tbody) {
    tbody.onclick = (e) => {
      const tr = e.target.closest('tr[data-id]');
      if (tr) jumpTo(tagById(+tr.dataset.id), { drawNow: !!e.target.closest('[data-draw]') });
    };
    tbody.ondblclick = (e) => {
      const tr = e.target.closest('tr[data-id]');
      if (tr && !e.target.closest('[data-draw]')) jumpTo(tagById(+tr.dataset.id), { drawNow: true });
    };
  }
}

/** Select a moment's clip and play it from its lead-in to its end; to draw, pause exactly on the moment instead. */
function jumpTo(t, { drawNow = false } = {}) {
  if (!t) return;
  if (!hasVideo()) { toast('Load the match video first', { error: true }); return; }
  if (draw.isActive()) draw.exit();
  S.momentNow = t.id;   // drawing here is for this moment's player or team
  select(t.id);
  if (drawNow || t.end == null || t.end <= t.start) {
    video.pause();
    seek(t.moment);
    if (drawNow) draw.enter();
  } else playRange(t.start, t.end, t.id);
}

/** N / Shift+N: the next / previous moment after the current video time. */
export function step(dir) {
  const rows = list();
  if (!rows.length) { toast('No moments yet — Data ▾ → Paste timestamps…', { error: true }); return; }
  const now = video.currentTime;
  const cur = tagById(S.momentNow);
  // Anywhere inside the current moment's clip (lead-in included) counts as being on that moment.
  const ref = cur && now >= cur.start - 0.05 && now <= Math.max(cur.end ?? cur.moment, cur.moment) + 0.05 ? cur.moment : now;
  const t = dir > 0 ? rows.find((r) => r.moment > ref + 0.01) : [...rows].reverse().find((r) => r.moment < ref - 0.01);
  if (!t) { toast(dir > 0 ? 'That was the last moment' : 'That was the first moment', { timeout: 1200 }); return; }
  jumpTo(t);
  toast(`${rows.indexOf(t) + 1}/${rows.length} · ${t.note || t.code}`, { timeout: 2200 });
}

function showPanel() {
  dirty = true;   // `who` may have changed since the last render
  $('#lowerTabs [data-panel="moments"]').click();
}

// Only re-render while visible; otherwise remember to do it when the panel is shown.
let dirty = true;
function maybeRender() {
  const picking = el.contains(document.activeElement) && document.activeElement.tagName === 'SELECT';
  if (el.classList.contains('active') && S.view === 'tag' && !picking) { dirty = false; keepScroll(el, render); }
  else dirty = true;
}
on('match', () => { who = undefined; S.momentNow = null; });
// A drawing's "★ Key moment" (Drawings tab): show that moment in this panel, under its player or team.
on('show-moment', ({ id } = {}) => {
  const t = tagById(id);
  if (!t) return;
  who = tagOwner(t) || 'none';
  S.momentNow = t.id;
  select(t.id);
  showPanel();
});
['tags', 'drawings', 'playlists', 'select', 'match'].forEach((ev) => on(ev, maybeRender));
on('panel', () => { applyFocus(); if (dirty) maybeRender(); });
