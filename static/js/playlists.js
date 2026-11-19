// Playlists: collect clips, mark and sort them, write a review, play back-to-back, export one MP4.
import { api } from './api.js';
import { S, on, emit, tagById, codeColor, teamName, teamColor, playerById, playerLabel, playerName, tagClock, tagClockStr, halfOf, filteredTags, drawingFor, exportName,
  ownerOf, ownerFields, THEMES } from './state.js';
import { playSequence } from './player.js';
import { select } from './tags.js';
import { track, systemInfo, askNotify } from './jobs.js';
import { mountTargets } from './exportopts.js';
import { renderCards, renderStory, reviewText, canvas, fontsReady } from './cards.js';
import { B, brandReady, look, setLook, brandSummary } from './brand.js';
import { exportExtras } from './addons.js';
import { MAX_STATS, BUILD, normalize, sourceLine, statLabel, loadPhoto, drawPlayerCard, uploadPlayerFrames } from './playercard.js';
import { $, esc, dialog, toast, errToast, confirmBox, keepScroll, debounce, isTyping, popMenu } from './ui.js';

const el = $('#panel-playlists');
let currentId = null;
let ticked = new Set();   // tag ids of the clips ticked in the open playlist, for Copy
let clipboard = null;     // copied clips: {matchId, from, items: [{tag_id, note, verdict, theme, better}]}

const VERDICT = { '+': ['✓', 'Good — click to mark as needs work'], '-': ['✗', 'Needs work — click to clear'], '': ['·', 'Not marked — click to mark as good'] };
const NEXT_VERDICT = { '': '+', '+': '-', '-': '' };
// Auto-mark guesses: coaching-point wording wins over praise ("good run, but should've…" = needs work).
const NEEDS_WORK = /should(?:'|’)?ve|\bshould\b|shouldn|could(?:'|’)?ve|\btoo (?:wide|narrow|deep|high|slow|late|early|far)|way too|\bunable\b|\bcouldn|\blate\b|risky|\bpoor\b|\blost\b|\bmiss(?:ed)?\b|\bfailed\b|\bwrong\b/i;
const GOOD = /\bgood\b|\bgreat\b|tremendous|excellent|\bwell\b|\bnice\b|\bsmart\b|\bclever\b|\bstrong\b|\bshow(?:s|ed)?\b/i;

export async function loadPlaylists() {
  S.playlists = await api.get(`/api/matches/${S.match.id}/playlists`);
  if (!S.playlists.some((p) => p.id === currentId)) currentId = S.playlists[0]?.id ?? null;
  ticked = new Set();
  emit('playlists');
}

const current = () => S.playlists.find((p) => p.id === currentId);
// A playlist's items are clips ({tag_id, note, …}) and story cards ({card: {label, headline, body, dur}}) in one order.
const clipItems = (pl) => pl.items.filter((it) => !it.card);

// Saves run one at a time, each sending the playlist as it is by then. A reply only replaces local state when no
// newer edit is waiting; otherwise a slow reply would undo text typed meanwhile (e.g. tabbing through the review).
// The review, player card and player are only sent when `extra` has them: a player's playlists can share the
// review and card, so a stale copy here must not overwrite one edited from another playlist.
let saving = Promise.resolve();
function save(pl, extra = {}) {
  const seq = (pl._seq = (pl._seq || 0) + 1);
  const run = saving.then(async () => {
    const n = await api.put(`/api/playlists/${pl.id}`, { name: pl.name, items: pl.items, notes: pl.notes || '', ...extra });
    if (seq === pl._seq) Object.assign(pl, n);
    emit('playlists');
  });
  saving = run.catch(() => {});
  return run;
}

/** Save a review / player card; when it's the one the player's playlists share, refresh them all. */
const saveShared = (pl, extra, shared) => save(pl, extra).then(() => (shared ? loadPlaylists() : null));

/** Add clips to `pl` in video order: each goes in front of the first later clip (and the story cards just before it).
 *  `byTheme`: in phase order first (In possession, Out of possession, …), then video order within a phase. */
export async function mergeClips(pl, items, { byTheme = false } = {}) {
  const at = (id) => { const t = tagById(id); return t ? t.moment ?? t.start : Infinity; };
  const later = (x, it) => (byTheme ? themeRank(x.theme) - themeRank(it.theme) : 0) || at(x.tag_id) - at(it.tag_id);
  for (const it of items) {
    let i = pl.items.findIndex((x) => !x.card && later(x, it) > 0);
    if (i < 0) i = pl.items.length;
    while (i > 0 && pl.items[i - 1].card) i--;
    pl.items.splice(i, 0, { note: '', verdict: '', theme: '', better: '', ...it });
  }
  await save(pl);
}

/** Each team, then its players; values are owner keys ('tA', 'p12'). */
const ownerOptions = (pick) => ['A', 'B'].map((k) => {
  const ps = (S.match?.players || []).filter((p) => p.team === k);
  const o = (v, label) => `<option value="${v}" ${v === pick ? 'selected' : ''}>${label}</option>`;
  return `<optgroup label="${esc(teamName(k))}">${o(`t${k}`, `${esc(teamName(k))} · team review`)}${ps.map((p) => o(`p${p.id}`, esc(playerLabel(p)))).join('')}</optgroup>`;
}).join('');

/** One line for the review / player card dialogs: whose they are. */
function sharedNote(pl, what) {
  const k = ownerOf(pl);
  if (!k) return '';
  const who = k[0] === 't' ? teamName(k[1]) : playerName(playerById(pl.player_id));
  if (k[0] === 't' && what !== 'review') return '';
  const shared = what === 'review' ? pl.review_shared : pl.card_shared;
  return `<p class="full muted small" style="margin:0">${shared
    ? `${esc(who)}'s ${what}: every ${k[0] === 't' ? 'team review ' : ''}playlist of ${esc(who)} in this match shows this one.`
    : `This playlist keeps its own ${what} (set up before it belonged to ${esc(who)}).`}</p>`;
}

/** New playlist at the end of the list; `extra` = {review, notes}. `open: false` keeps the current one open. */
export async function createPlaylist(name, items = [], extra = {}, { open = true } = {}) {
  const pl = await api.post(`/api/matches/${S.match.id}/playlists`, { name, items, ...extra });
  S.playlists.push(pl);
  if (open) { currentId = pl.id; ticked = new Set(); }
  emit('playlists');
  return pl;
}

/** Save the list order after a drag or a duplicate. */
async function saveOrder() {
  const order = await api.put(`/api/matches/${S.match.id}/playlists/order`, { ids: S.playlists.map((p) => p.id) });
  const byId = Object.fromEntries(S.playlists.map((p) => [p.id, p]));
  S.playlists = order.map((p) => byId[p.id] || p);
  emit('playlists');
}

// ---------- playlist actions (right-click a playlist in the list) ----------
function editDialog(pl) {
  dialog({
    title: `Edit playlist — ${pl.name}`, okLabel: 'Save',
    body: `<div class="form-grid">
      <label class="full">Name <span class="muted small">(the part before the first comma is the player's name on the title cards)</span>
        <input name="name" value="${esc(pl.name)}" required></label>
      <label class="full">For <span class="muted small">(a player's playlists share one review and player card · a team's playlists are a team review and share one review)</span>
        <select name="player"><option value="">Nobody</option>${ownerOptions(ownerOf(pl))}</select></label>
      <label class="full">Notes <span class="muted small">(for you: what it's for, who it's for · not in exports)</span>
        <textarea name="notes" rows="4" placeholder="e.g. For Thursday's meeting with Kadek">${esc(pl.notes || '')}</textarea></label>
    </div>`,
    onOpen: (dlg) => dlg.querySelector('[name=name]').select(),
    onSubmit: (form) => {
      pl.name = form.name.value.trim() || 'Playlist'; pl.notes = form.notes.value.trim();
      const k = form.player.value;
      return save(pl, k !== ownerOf(pl) ? ownerFields(k) : {});
    },
  });
}

/** Full copy (clips with their notes and marks, story cards, review, notes) placed right after the original. */
async function duplicate(pl) {
  const copy = await createPlaylist(`${pl.name} (copy)`, structuredClone(pl.items),
    { review: pl.review_shared ? {} : pl.review || {}, notes: pl.notes || '', ...ownerFields(ownerOf(pl)) });
  S.playlists = S.playlists.filter((p) => p !== copy);
  S.playlists.splice(S.playlists.indexOf(pl) + 1, 0, copy);
  await saveOrder();
  toast(`Duplicated as “${copy.name}”`);
}

async function remove(pl) {
  if (!(await confirmBox(`Delete playlist “${pl.name}”? The tags themselves are kept.`))) return;
  await api.del(`/api/playlists/${pl.id}`);
  S.playlists = S.playlists.filter((p) => p.id !== pl.id);
  if (currentId === pl.id) { currentId = S.playlists[0]?.id ?? null; ticked = new Set(); }
  emit('playlists');
}

function playlistMenu(pl, x, y) {
  popMenu(x, y, [
    { label: 'Edit…', title: 'Name and notes', onClick: () => editDialog(pl) },
    { label: 'Duplicate', title: 'A full copy: clips, notes, marks, story cards and review', onClick: () => duplicate(pl).catch(errToast) },
    '-',
    { label: 'Delete…', danger: true, onClick: () => remove(pl).catch(errToast) },
  ]);
}

/** Add tags to playlist `pid` (null = ask for a name and create one). */
export async function addToPlaylist(pid, tagIds) {
  try {
    let pl = S.playlists.find((p) => p.id === pid);
    if (!pl) {
      const name = prompt('New playlist name', `Playlist ${S.playlists.length + 1}`);
      if (!name) return;
      pl = await createPlaylist(name);
    }
    const have = new Set(pl.items.map((i) => i.tag_id));
    const add = tagIds.filter((id) => !have.has(id) && tagById(id)?.end != null);
    pl.items.push(...add.map((id) => ({ tag_id: id, note: '', verdict: '', theme: '', better: '' })));
    await save(pl);
    toast(`Added ${add.length} clip${add.length === 1 ? '' : 's'} to “${pl.name}”`);
  } catch (e) { errToast(e); }
}

/** Export extras for a playlist's clips: better options and verdicts by tag id. */
export function playlistExtras(pl) {
  const by = (k) => Object.fromEntries(pl.items.filter((it) => it[k]).map((it) => [it.tag_id, it[k]]));
  return { better: by('better'), verdicts: by('verdict'), playlist: pl };
}

// ---------- copy / paste clips between playlists ----------
// Clips belong to this match's video, so copied clips only paste into playlists of the same match.
const pasteable = () => (clipboard && clipboard.matchId === S.match?.id ? clipboard : null);
const plural = (n) => `${n} clip${n === 1 ? '' : 's'}`;

/** Copy the ticked clips of `pl`, with this playlist's note, better option, ✓✗ mark and theme for each. */
function copyClips(pl) {
  const items = tickedItems(pl);
  if (!items.length) return;
  clipboard = { matchId: S.match.id, from: pl.name, items };
  toast(`Copied ${plural(items.length)} — open another playlist and press Paste (Ctrl+V)`);
  emit('playlists');
}

/** Paste the copied clips into `pl` after its selected clip, else at the end. Clips it already has are skipped. */
function pasteClips(pl) {
  const cb = pasteable();
  if (!cb) return null;
  const have = new Set(clipItems(pl).map((it) => it.tag_id));
  const add = cb.items.filter((it) => !have.has(it.tag_id) && tagById(it.tag_id)).map((it) => ({ ...it }));
  const skipped = cb.items.length - add.length;
  if (!add.length) { toast(`${cb.items.length === 1 ? 'That clip is' : 'Those clips are'} already in “${pl.name}”`); return null; }
  const at = pl.items.findIndex((it) => !it.card && it.tag_id === S.selectedId);
  pl.items.splice(at < 0 ? pl.items.length : at + 1, 0, ...add);
  return save(pl).then(() => toast(`Pasted ${plural(add.length)} into “${pl.name}”${skipped ? ` · ${skipped} already there` : ''}`));
}

/** Ticked clips of `pl` as fresh items, in playlist order. */
const tickedItems = (pl) => clipItems(pl).filter((it) => ticked.has(it.tag_id))
  .map(({ tag_id, note, verdict, theme, better }) => ({ tag_id, note, verdict, theme, better }));

/** Copy or move the ticked clips to the end of playlist `target` (null = ask for a name and make a new one). */
async function sendTicked(pl, target, move) {
  const items = tickedItems(pl);
  if (!items.length) return;
  if (!target) {
    const name = prompt('New playlist name', `Playlist ${S.playlists.length + 1}`);
    if (!name) return;
    target = await createPlaylist(name, [], {}, { open: false });
  }
  const have = new Set(clipItems(target).map((it) => it.tag_id));
  const add = items.filter((it) => !have.has(it.tag_id));
  target.items.push(...add);
  if (add.length) await save(target);
  if (move) {
    pl.items = pl.items.filter((it) => it.card || !ticked.has(it.tag_id));
    ticked = new Set();
    await save(pl);
  }
  const skipped = items.length - add.length;
  toast(`${move ? 'Moved' : 'Copied'} ${plural(items.length)} to “${target.name}”${skipped ? ` · ${skipped} ${skipped === 1 ? 'was' : 'were'} already there` : ''}`);
}

/** Menu of the other playlists (and a new one) under button `btn`, to copy or move the ticked clips to. */
function sendMenu(pl, btn, move) {
  const r = btn.getBoundingClientRect();
  popMenu(r.left, r.bottom + 2, [
    ...S.playlists.filter((p) => p !== pl).map((p) => ({ label: p.name, onClick: () => sendTicked(pl, p, move).catch(errToast) })),
    ...(S.playlists.length > 1 ? ['-'] : []),
    { label: '+ New playlist…', onClick: () => sendTicked(pl, null, move).catch(errToast) },
  ]);
}

async function removeTicked(pl) {
  const n = clipItems(pl).filter((it) => ticked.has(it.tag_id)).length;
  if (!n || !(await confirmBox(`Remove ${plural(n)} from “${pl.name}”? Their notes and marks in this playlist are lost; the tags themselves are kept.`, 'Remove'))) return;
  pl.items = pl.items.filter((it) => it.card || !ticked.has(it.tag_id));
  ticked = new Set();
  await save(pl);
}

// ---------- sorting ----------
const themeRank = (k) => { const i = THEMES.findIndex((t) => t[0] === k); return i < 0 ? THEMES.length : i; };
const rank = (order) => (v) => order.indexOf(v || '');
const SORTS = {
  time: () => 0,
  good: (a, b) => rank(['+', '-', ''])(a.verdict) - rank(['+', '-', ''])(b.verdict),
  bad: (a, b) => rank(['-', '+', ''])(a.verdict) - rank(['-', '+', ''])(b.verdict),
  theme: (a, b) => themeRank(a.theme) - themeRank(b.theme),
  event: (a, b) => a.tag.code.localeCompare(b.tag.code)
    || playerLabel(playerById(a.tag.player_id)).localeCompare(playerLabel(playerById(b.tag.player_id))),
};

/** One-time stable sort of the playlist's clips; ties keep match-time order. Story cards stay where they are.
 *  Drag-and-drop still works afterwards. */
function sortItems(pl, how) {
  const rows = clipItems(pl).map((it) => ({ it, ...it, tag: tagById(it.tag_id) }));
  const known = rows.filter((r) => r.tag), gone = rows.filter((r) => !r.tag);
  known.sort((a, b) => SORTS[how](a, b) || a.tag.start - b.tag.start);
  const sorted = [...known, ...gone].map((r) => r.it);
  pl.items = pl.items.map((it) => (it.card ? it : sorted.shift()));
  return save(pl);
}

function autoMark(pl) {
  let n = 0;
  for (const it of clipItems(pl)) {
    if (it.verdict) continue;
    const note = it.note || tagById(it.tag_id)?.note || '';
    const v = NEEDS_WORK.test(note) ? '-' : GOOD.test(note) ? '+' : '';
    if (v) { it.verdict = v; n++; }
  }
  const left = clipItems(pl).filter((it) => !it.verdict).length;
  toast(n ? `Marked ${n} clip${n === 1 ? '' : 's'} from their notes${left ? ` · ${left} still unmarked` : ''} — check them, it's only a guess`
    : 'Nothing to mark: no unmarked clip has a note with clear wording');
  return n ? save(pl) : null;
}

// ---------- activity strip ----------
/** Clips per 5-minute slot of match clock: [{half, idx, label, good, bad, none}], nine slots per half at least. */
function activity(items) {
  const slots = new Map();
  for (const it of items) {
    const half = halfOf(it.tag);
    const idx = Math.max(0, Math.floor((tagClock(it.tag) - (half === 2 ? 2700 : 0)) / 300));
    const k = `${half}:${idx}`;
    if (!slots.has(k)) slots.set(k, { good: 0, bad: 0, none: 0 });
    slots.get(k)[it.verdict === '+' ? 'good' : it.verdict === '-' ? 'bad' : 'none']++;
  }
  const out = [];
  for (const half of [1, 2]) {
    const last = Math.max(8, ...[...slots.keys()].filter((k) => k.startsWith(`${half}:`)).map((k) => +k.split(':')[1]));
    for (let idx = 0; idx <= last; idx++) {
      const m = (half === 2 ? 45 : 0) + idx * 5;
      out.push({ half, idx, label: `${m}–${m + 5}'`, ...(slots.get(`${half}:${idx}`) || { good: 0, bad: 0, none: 0 }) });
    }
  }
  return out;
}

function stripHtml(items) {
  if (!items.length) return '';
  const slots = activity(items);
  const max = Math.max(1, ...slots.map((s) => s.good + s.bad + s.none));
  const good = items.filter((it) => it.verdict === '+').length, bad = items.filter((it) => it.verdict === '-').length;
  const seg = (n, cls) => (n ? `<i class="${cls}" style="height:${(100 * n) / max}%"></i>` : '');
  return `<div class="pl-strip">
    <div class="pl-strip-key small"><span class="good">✓ ${good}</span> <span class="bad">✗ ${bad}</span> <span class="muted">· ${items.length - good - bad}</span></div>
    <div class="pl-strip-bars">${slots.map((s, i) => `${i && s.half !== slots[i - 1].half ? '<span class="pl-strip-gap"></span>' : ''}
      <div class="pl-slot" title="${s.label}: ${s.good} good · ${s.bad} needs work · ${s.none} unmarked">
        <div class="pl-slot-bar">${seg(s.none, 'none')}${seg(s.bad, 'bad')}${seg(s.good, 'good')}</div>
        <span>${s.idx % 3 === 0 ? (s.half === 2 ? 45 : 0) + s.idx * 5 : ''}</span></div>`).join('')}</div>
  </div>`;
}

// ---------- review ----------

/** The analyst's conclusion, in their own words, with a live preview of the title cards it produces. */
function reviewDialog(pl) {
  const r = pl.review || {};
  const read = (form) => Object.fromEntries(['subtitle', 'position', 'minutes', 'rating', 'summary', 'strengths', 'improve']
    .map((k) => [k, k === 'rating' || k === 'minutes' ? (+form[k].value || null) : form[k].value]));
  const preview = debounce(async (form) => {
    const { intro, outro } = await renderCards({ ...pl, review: read(form) });
    const imgs = form.querySelectorAll('.rv-cards img');
    imgs[0].src = intro;
    imgs[1].src = outro || '';
    imgs[1].hidden = !outro;
    form.querySelector('.rv-empty').hidden = !!outro;
  }, 250);
  dialog({
    title: `Review — ${pl.name}`, okLabel: 'Save review', wide: true,
    body: `<div class="rv-grid"><div class="form-grid">
      ${sharedNote(pl, 'review')}
      <label class="full">Subtitle <span class="muted small">(replaces the part after the first comma of the playlist name)</span>
        <input name="subtitle" value="${esc(r.subtitle || '')}" placeholder="e.g. Right attacking midfielder · 3-2-4-1"></label>
      <label>Position<input name="position" value="${esc(r.position || '')}" placeholder="e.g. Centre Back"></label>
      <label>Minutes played<input type="number" name="minutes" min="1" max="150" value="${r.minutes || ''}" placeholder="e.g. 90"></label>
      <label>Rating<select name="rating"><option value="">–</option>
        ${Array.from({ length: 10 }, (_, i) => `<option ${+r.rating === i + 1 ? 'selected' : ''}>${i + 1}</option>`).join('')}</select></label>
      <label class="full">Summary<textarea name="summary" rows="5" placeholder="Your overall view of the performance…">${esc(r.summary || '')}</textarea></label>
      <label class="full">Strengths <span class="muted small">(one per line)</span><textarea name="strengths" rows="4">${esc(r.strengths || '')}</textarea></label>
      <label class="full">To improve <span class="muted small">(one per line)</span><textarea name="improve" rows="4">${esc(r.improve || '')}</textarea></label>
    </div>
    <div class="rv-cards"><img alt="Intro card"><img alt="Closing review card" hidden>
      <p class="rv-empty muted small">Write a summary, strengths or things to improve to get the closing review card.</p>
      <p class="muted small">Shown before the first clip and after the last when you export this playlist.</p></div></div>`,
    onOpen: (dlg) => { const form = dlg.querySelector('form'); form.oninput = () => preview(form); preview(form); },
    onSubmit: (form) => { pl.review = read(form); return saveShared(pl, { review: pl.review }, pl.review_shared); },
  });
}

// ---------- player card ----------

/** The closing player card: import Lens Data's match JSON, pick up to six stats, add a photo. */
function playerCardDialog(pl) {
  const pc = structuredClone(pl.player_card?.source ? pl.player_card : { source: null, stats: [], flip: false });
  let photoUrl;   // undefined = the saved photo; null = removed; else an object URL of a newly picked file
  let photoFile = null;
  let anim = 0, t0 = 0;
  const draft = () => ({ ...pl, player_card: pc });

  const statsHtml = () => {
    const src = pc.source;
    if (!src) return '<p class="muted small">Import a match JSON to choose stats.</p>';
    const chosen = new Set(pc.stats.map((s) => s.key));
    const full = pc.stats.length >= MAX_STATS;
    const sel = pc.stats.map((s, i) => `<div class="pc-sel-row" data-k="${esc(s.key)}">
        <input value="${esc(s.label)}" data-label="${i}" aria-label="Label">
        <span class="muted small">${esc(statValue(src, s.key))}</span>
        <button type="button" class="ghost small" data-up="${i}" ${i ? '' : 'disabled'} title="Move up">↑</button>
        <button type="button" class="ghost small" data-down="${i}" ${i < pc.stats.length - 1 ? '' : 'disabled'} title="Move down">↓</button>
        <button type="button" class="ghost small" data-unpick="${i}" title="Remove">✕</button></div>`).join('');
    const list = Object.keys(src.stats).map((k) => {
      const rk = src.rank[k];
      return `<label class="pc-stat ${chosen.has(k) ? 'on' : ''}"><input type="checkbox" data-pick="${esc(k)}" ${chosen.has(k) ? 'checked' : full ? 'disabled' : ''}>
        <span>${esc(statLabel(src, k))}</span><b>${esc(statValue(src, k))}</b>
        <span class="muted small">${rk ? `#${rk.rank}/${rk.of}` : ''}</span></label>`;
    }).join('');
    return `<div class="pc-sel"><div class="muted small">Shown on the card (${pc.stats.length}/${MAX_STATS}) — edit a label to rename it</div>${sel || '<p class="muted small">Tick stats below.</p>'}</div>
      <div class="pc-list">${list}</div>`;
  };

  const preview = async (dlg, replay) => {
    const cv = dlg.querySelector('.pc-preview');
    if (!pc.source) { cv.getContext('2d').clearRect(0, 0, cv.width, cv.height); return; }
    const [img] = await Promise.all([loadPhoto(pl, photoUrl), fontsReady()]);
    if (replay) t0 = performance.now();
    cancelAnimationFrame(anim);
    const tick = () => {
      const t = Math.min(BUILD, (performance.now() - t0) / 1000);
      const [full, ctx] = canvas();
      drawPlayerCard(ctx, draft(), img, t);
      cv.getContext('2d').drawImage(full, 0, 0, cv.width, cv.height);
      if (t < BUILD && dlg.open) anim = requestAnimationFrame(tick);
    };
    tick();
  };

  dialog({
    title: `Player card — ${pl.name}`, okLabel: 'Save player card', wide: true,
    body: `<div class="rv-grid"><div class="form-grid pc-form">
      ${sharedNote(pl, 'player card')}
      <label class="full">Match stats <span class="muted small">(the JSON from Lens Data: stats, team ranks and heatmap)</span>
        <input type="file" name="json" accept=".json,application/json"></label>
      <p class="full pc-src small">${pc.source ? esc(sourceLine(pc.source)) : '<span class="muted">Nothing imported yet</span>'}</p>
      <label class="full">Full-body photo <span class="muted small">(PNG with the background removed works best; edges fade into the card)</span>
        <span class="pc-photo"><input type="file" name="photo" accept="image/png,image/jpeg,image/webp">
        <button type="button" class="ghost small" data-rmphoto ${pl.photo ? '' : 'hidden'}>Remove photo</button></span></label>
      <label class="check full"><input type="checkbox" name="flip" ${pc.flip ? 'checked' : ''}> Flip the heatmap's direction of play</label>
      <div class="full pc-stats">${statsHtml()}</div>
    </div>
    <div class="rv-cards"><canvas class="pc-preview" width="960" height="540"></canvas>
      <button type="button" class="ghost small" data-replay>↻ Replay</button>
      <p class="muted small">Plays after the closing review card when you export this playlist: it builds in, holds, then fades to black.</p></div></div>`,
    onOpen: (dlg) => {
      const form = dlg.querySelector('form');
      const box = form.querySelector('.pc-stats');
      const redraw = () => { box.innerHTML = statsHtml(); preview(dlg); };
      dlg.addEventListener('close', () => cancelAnimationFrame(anim), { once: true });
      form.json.onchange = async () => {
        const f = form.json.files[0];
        if (!f) return;
        try {
          const src = normalize(JSON.parse(await f.text()));
          const keep = pc.stats.filter((s) => src.stats[s.key]);
          Object.assign(pc, { source: src, stats: keep });
          let line = esc(sourceLine(src));
          const m = S.match || {};
          const teams = [m.team_a, m.team_b].filter(Boolean).map((x) => x.toLowerCase());
          const names = [src.match.home, src.match.away].map((x) => x.toLowerCase());
          const sameTeams = teams.length && teams.every((a) => names.some((b) => b.includes(a) || a.includes(b)));
          if ((m.date && src.match.date && m.date !== src.match.date) || (teams.length && !sameTeams)) {
            line += ' <span class="pc-warn">— doesn\'t look like this match; check it\'s the right file</span>';
          }
          form.querySelector('.pc-src').innerHTML = line;
          box.innerHTML = statsHtml();
          preview(dlg, true);
        } catch (e) { errToast(e instanceof SyntaxError ? new Error('That file is not valid JSON') : e); }
      };
      form.photo.onchange = () => {
        photoFile = form.photo.files[0] || null;
        if (!photoFile) return;
        photoUrl = URL.createObjectURL(photoFile);
        form.querySelector('[data-rmphoto]').hidden = false;
        preview(dlg, true);
      };
      form.flip.onchange = () => { pc.flip = form.flip.checked; preview(dlg); };
      form.onclick = (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        const d = b.dataset;
        if (d.replay != null) preview(dlg, true);
        else if (d.rmphoto != null) { photoUrl = null; photoFile = null; form.photo.value = ''; b.hidden = true; preview(dlg); }
        else if (d.up != null) { const i = +d.up; [pc.stats[i - 1], pc.stats[i]] = [pc.stats[i], pc.stats[i - 1]]; redraw(); }
        else if (d.down != null) { const i = +d.down; [pc.stats[i + 1], pc.stats[i]] = [pc.stats[i], pc.stats[i + 1]]; redraw(); }
        else if (d.unpick != null) { pc.stats.splice(+d.unpick, 1); redraw(); }
      };
      box.onchange = (e) => {
        const k = e.target.dataset.pick;
        if (k == null) return;
        if (e.target.checked && pc.stats.length < MAX_STATS) pc.stats.push({ key: k, label: statLabel(pc.source, k) });
        else pc.stats = pc.stats.filter((s) => s.key !== k);
        redraw();
      };
      box.oninput = (e) => {
        const i = e.target.dataset.label;
        if (i != null) { pc.stats[+i].label = e.target.value; preview(dlg); }
      };
      preview(dlg, true);
    },
    onSubmit: async () => {
      if (photoFile) {
        const r = await fetch(`/api/playlists/${pl.id}/photo`, { method: 'PUT', body: photoFile });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || 'Saving the photo failed');
        pl.photo = (await r.json()).photo;
      } else if (photoUrl === null && pl.photo) {
        await api.del(`/api/playlists/${pl.id}/photo`);
        pl.photo = 0;
      }
      pl.player_card = pc.source ? pc : {};
      return saveShared(pl, { player_card: pl.player_card }, pl.card_shared);
    },
  });
}

/** Stat `key`'s value as imported, for the checklist. */
const statValue = (src, key) => String(src.stats[key]?.value ?? '');

// ---------- story cards ----------
const STORY_DUR = 6;

/** Edit the story card at `pl.items[idx]`, or (idx null) add one in front of the selected clip, else at the top. */
function storyDialog(pl, idx = null) {
  const c = idx == null ? { label: '', headline: '', body: '', dur: STORY_DUR } : pl.items[idx].card;
  const read = (form) => ({ label: form.label.value.trim(), headline: form.headline.value.trim(), body: form.body.value.trim(),
    dur: Math.min(30, Math.max(2, +form.dur.value || STORY_DUR)) });
  const preview = debounce(async (form) => { form.querySelector('.rv-cards img').src = await renderStory(pl, read(form)); }, 200);
  dialog({
    title: idx == null ? `New story card — ${pl.name}` : `Story card — ${pl.name}`, okLabel: idx == null ? 'Add card' : 'Save card', wide: true,
    body: `<div class="rv-grid"><div class="form-grid">
      <label class="full">Small label <span class="muted small">(optional, shown above the headline)</span>
        <input name="label" value="${esc(c.label || '')}" placeholder="e.g. Defending"></label>
      <label class="full">Headline<input name="headline" value="${esc(c.headline || '')}" placeholder="e.g. Reliable in 1v1 defending" required></label>
      <label class="full">Paragraph <span class="muted small">(optional · put *stars* around words to highlight them)</span>
        <textarea name="body" rows="8" placeholder="In this match *Kadek Arel* showcases how reliable he is on defense…">${esc(c.body || '')}</textarea></label>
      <label>Seconds on screen<input type="number" name="dur" value="${c.dur}" min="2" max="30" step="0.5" required></label>
    </div>
    <div class="rv-cards"><img alt="Story card preview">
      <p class="muted small">Plays in the exported MP4, fading in and out; ▶ Play all skips it. Drag its row in the playlist to move it.</p></div></div>`,
    onOpen: (dlg) => { const form = dlg.querySelector('form'); form.oninput = () => preview(form); preview(form); },
    onSubmit: (form) => {
      const card = read(form);
      if (idx != null) pl.items[idx].card = card;
      else {
        const at = pl.items.findIndex((it) => !it.card && it.tag_id === S.selectedId);
        pl.items.splice(Math.max(0, at), 0, { card });
      }
      return save(pl);
    },
  });
}

/** Story card row in the playlist table. */
function storyRow(it) {
  const c = it.card;
  const body = (c.body || '').replace(/\*([^*\n]+)\*/g, '$1').replace(/\s+/g, ' ').trim();
  return `<tr draggable="true" data-i="${it.idx}" class="pl-card" title="Story card: click to edit, drag to move">
    <td></td><td class="handle" title="Drag to reorder">⠿</td><td class="muted" title="Story card">▤</td>
    <td colspan="5" class="wrap">${c.label ? `<span class="pl-card-label">${esc(c.label)}</span> ` : ''}<b>${esc(c.headline || 'Untitled story card')}</b></td>
    <td class="num">${+c.dur} s</td>
    <td colspan="2" class="pl-card-body muted">${esc(body)}</td>
    <td><button class="ghost small" data-edit="${it.idx}" title="Edit">✎</button><button class="ghost small" data-rm="${it.idx}" title="Remove">✕</button></td></tr>`;
}

// ---------- panel ----------
function render() {
  const pl = current();
  const rows = pl ? pl.items.map((it, idx) => ({ ...it, idx, tag: it.card ? null : tagById(it.tag_id) })).filter((it) => it.card || it.tag) : [];
  const items = rows.filter((it) => !it.card), nCards = rows.length - items.length;
  const nTicked = items.filter((it) => ticked.has(it.tag.id)).length, cb = pasteable();
  const total = items.reduce((s, it) => s + ((it.tag.end ?? it.tag.start) - it.tag.start), 0)
    + rows.reduce((s, it) => s + (it.card ? +it.card.dur : 0), 0);
  let n = 0;
  el.innerHTML = `
    <div class="pl-list">
      <button id="plNew">+ New playlist</button>
      ${S.playlists.map((p) => `<div class="pl ${p.id === currentId ? 'active' : ''}" data-id="${p.id}" draggable="true"
        title="${esc([p.name, p.notes].filter(Boolean).join('\n\n'))}"><span>${esc(p.name)}</span><span class="muted">${clipItems(p).length}</span></div>`).join('')
        || '<p class="muted small">No playlists yet.</p>'}
      ${S.playlists.length ? '<p class="muted small pl-hint">Right-click a playlist to edit, duplicate or delete it. Drag to reorder.</p>' : ''}
    </div>
    <div class="pl-main">${pl ? `
      <div class="pl-head">
        <div class="pl-title" title="Right-click to edit, duplicate or delete"><b>${esc(pl.name)}</b>${pl.team && !pl.player_id
          ? `<span class="small" style="color:${esc(teamColor(pl.team))}">${esc(teamName(pl.team))} · team review</span>`
          : playerById(pl.player_id)
          ? `<span class="small" style="color:${esc(teamColor(playerById(pl.player_id).team))}">${esc(playerLabel(playerById(pl.player_id)))}'s playlist</span>` : ''}${pl.notes ? `<span class="muted small">${esc(pl.notes)}</span>` : ''}</div>
        <span class="spacer"></span>
        ${nTicked ? `<span class="muted small">${nTicked} ticked:</span>
          <button id="plMove" title="Move the ticked clips to another playlist">Move to…</button>
          <button id="plCopyTo" title="Copy the ticked clips to another playlist, keeping them here too">Copy to…</button>
          <button id="plRemove" class="ghost danger" title="Remove the ticked clips from this playlist">✕ Remove</button>` : ''}
        <button id="plCopy" ${nTicked ? '' : 'disabled'} title="${nTicked ? 'Copy the ticked clips with their notes, ✓✗ marks and themes, to paste in another playlist (Ctrl+C)' : 'Tick clips in the first column to copy, move or remove them (Ctrl+C)'}">Copy${nTicked ? ` (${nTicked})` : ''}</button>
        ${cb ? `<button id="plPaste" title="Paste the ${plural(cb.items.length)} copied from “${esc(cb.from)}”, after the selected clip or at the end (Ctrl+V)">Paste (${cb.items.length})</button>` : ''}
      </div>
      <div class="pl-tools">
        <button id="plPlay" ${items.length ? '' : 'disabled'}>▶ Play all</button>
        <button id="plAddSel" ${S.selectedId ? '' : 'disabled'}>+ Selected tag</button>
        <button id="plAddChecked" ${S.checked.size ? '' : 'disabled'}>+ Checked (${S.checked.size})</button>
        <button id="plAddFiltered">+ Filtered (${filteredTags().filter((t) => t.end != null).length})</button>
        <select id="plSort" title="Reorder the clips once; you can still drag them afterwards" ${items.length > 1 ? '' : 'disabled'}>
          <option value="">Sort…</option><option value="time">Match time</option><option value="good">Good first</option>
          <option value="bad">Needs work first</option><option value="theme">Theme</option><option value="event">Event → player</option></select>
        <button id="plAuto" title="Guess good / needs work from each unmarked clip's note" ${items.length ? '' : 'disabled'}>Auto-mark ✓✗</button>
        <button id="plReview" title="Your conclusion: shown on a closing card in the export">${reviewText(pl.review) ? 'Review ✓' : 'Review…'}</button>
        <button id="plPlayerCard" title="Closing card after the review: photo, chosen stats with team rank, heatmap">${pl.player_card?.source ? 'Player card ✓' : 'Player card…'}</button>
        <button id="plStory" title="A text slide (headline + paragraph) in the export. Added in front of the selected clip, or at the top; drag it anywhere">+ Story card</button>
        <span class="muted small">${items.length} clips${nCards ? ` · ${nCards} card${nCards === 1 ? '' : 's'}` : ''} · ${Math.round(total)} s</span>
        <span class="spacer"></span>
        <button id="plExport" class="primary" ${items.length ? '' : 'disabled'}>Export MP4</button>
      </div>
      ${stripHtml(items)}
      <div class="pl-items"><table>
        <thead><tr><th><input type="checkbox" id="plTickAll" title="Tick all clips" ${items.length ? '' : 'disabled'} ${items.length && nTicked === items.length ? 'checked' : ''}></th><th></th><th>#</th><th title="Good / needs work">✓✗</th><th>Time</th><th>Event</th><th>Player</th><th>Labels</th><th class="num">Dur</th><th title="Moment of the game">Theme</th><th>What happened · Better option</th><th></th></tr></thead>
        <tbody>${rows.map((it) => {
          if (it.card) return storyRow(it);
          const t = it.tag;
          const [mark, hint] = VERDICT[it.verdict || ''];
          return `<tr draggable="true" data-i="${it.idx}" data-id="${t.id}" class="${t.id === S.selectedId ? 'sel' : ''} ${S.playing.has(t.id) ? 'playing' : ''}">
            <td><input type="checkbox" data-tick="${t.id}" title="Tick to copy" ${ticked.has(t.id) ? 'checked' : ''}></td>
            <td class="handle" title="Drag to reorder">⠿</td><td class="muted">${++n}</td>
            <td><button class="verdict v${it.verdict === '+' ? 'good' : it.verdict === '-' ? 'bad' : 'none'}" data-v="${it.idx}" title="${hint}">${mark}</button></td>
            <td class="mono">${tagClockStr(t)}</td>
            <td><span class="sw" style="background:${esc(codeColor(t.code))}"></span>${esc(t.code)}</td>
            <td style="color:${esc(teamColor(t.team))}">${esc(playerLabel(playerById(t.player_id)))}</td>
            <td class="wrap">${esc(t.labels.map((l) => l.label).join(', '))}</td>
            <td class="num">${t.end != null ? (t.end - t.start).toFixed(1) : '–'}</td>
            <td><select data-theme="${it.idx}" title="${esc(THEMES.find((x) => x[0] === it.theme)?.[2] || 'Moment of the game')}"><option value="">–</option>
              ${THEMES.map(([k, short, long]) => `<option value="${k}" title="${esc(long)}" ${it.theme === k ? 'selected' : ''}>${short}</option>`).join('')}</select></td>
            <td class="pl-notes"><input data-note="${it.idx}" value="${esc(it.note || '')}" placeholder="${esc(t.note || 'What happened — shown in caption…')}" title="Clip note for this playlist; empty = the tag's own note">
              <input data-better="${it.idx}" value="${esc(it.better || '')}" placeholder="→ Better option (optional)"></td>
            <td><button class="ghost small" data-rm="${it.idx}" title="Remove">✕</button></td></tr>`;
        }).join('') || '<tr><td colspan="12" class="muted">Empty — add the selected tag, ticked tags from the Tag list, or everything matching the filters.</td></tr>'}</tbody>
      </table></div>` : '<div class="empty-state" style="position:static;height:100%"><p>Create a playlist to collect clips for a meeting or a player.</p></div>'}
    </div>`;
  wire(pl, items, nTicked);
}

function wire(pl, items, nTicked) {
  $('#plNew').onclick = async () => {
    const name = prompt('Playlist name', `Playlist ${S.playlists.length + 1}`);
    if (name) createPlaylist(name).catch(errToast);
  };
  const list = el.querySelector('.pl-list');
  const byEl = (e) => S.playlists.find((p) => p.id === +e.target.closest('.pl')?.dataset.id);
  list.onclick = (e) => {
    const d = e.target.closest('.pl');
    if (d && +d.dataset.id !== currentId) { currentId = +d.dataset.id; ticked = new Set(); render(); }
  };
  list.oncontextmenu = (e) => { const p = byEl(e); if (p) { e.preventDefault(); playlistMenu(p, e.clientX, e.clientY); } };
  // Drag a playlist onto another to put it in that one's place.
  let dragged = null;
  list.ondragstart = (e) => { dragged = byEl(e); e.target.closest('.pl')?.classList.add('dragging'); };
  list.ondragover = (e) => {
    if (!dragged) return;
    e.preventDefault();
    list.querySelectorAll('.dropbefore').forEach((x) => x.classList.remove('dropbefore'));
    e.target.closest('.pl')?.classList.add('dropbefore');
  };
  list.ondrop = (e) => {
    const target = byEl(e);
    if (!dragged || !target || target === dragged) return;
    e.preventDefault();
    const to = S.playlists.indexOf(target);
    S.playlists = S.playlists.filter((p) => p !== dragged);
    S.playlists.splice(to, 0, dragged);
    dragged = null;
    saveOrder().catch(errToast);
  };
  list.ondragend = () => { dragged = null; render(); };
  if (!pl) return;
  el.querySelector('.pl-title').oncontextmenu = (e) => { e.preventDefault(); playlistMenu(pl, e.clientX, e.clientY); };
  if (nTicked) {
    $('#plMove').onclick = (e) => { e.currentTarget.blur(); sendMenu(pl, e.currentTarget, true); };
    $('#plCopyTo').onclick = (e) => { e.currentTarget.blur(); sendMenu(pl, e.currentTarget, false); };
    $('#plRemove').onclick = (e) => { e.currentTarget.blur(); removeTicked(pl).catch(errToast); };
  }
  $('#plPlay').onclick = () => playSequence(items.map((it) => ({ start: it.tag.start, end: it.tag.end, id: it.tag.id, label: it.tag.code })));
  $('#plAddSel').onclick = () => addToPlaylist(pl.id, [S.selectedId]);
  $('#plAddChecked').onclick = () => addToPlaylist(pl.id, [...S.checked]);
  $('#plAddFiltered').onclick = () => addToPlaylist(pl.id, filteredTags().map((t) => t.id));
  $('#plCopy').onclick = (e) => { e.currentTarget.blur(); copyClips(pl); };
  if ($('#plPaste')) $('#plPaste').onclick = (e) => { e.currentTarget.blur(); pasteClips(pl)?.catch(errToast); };
  $('#plTickAll').onchange = (e) => {
    e.target.blur();
    ticked = new Set(e.target.checked ? items.map((it) => it.tag.id) : []);
    keepScroll(el, render);
  };
  // Buttons and selects keep focus after a click, and the panel doesn't re-render while it holds focus: blur first.
  $('#plSort').onchange = (e) => { e.target.blur(); if (e.target.value) sortItems(pl, e.target.value).catch(errToast); };
  $('#plAuto').onclick = (e) => { e.currentTarget.blur(); autoMark(pl)?.catch(errToast); };
  $('#plExport').onclick = () => exportDialog(items.map((it) => it.tag.id), exportName(ownerOf(pl), pl.name),
    Object.fromEntries(items.filter((it) => it.note).map((it) => [it.tag.id, it.note])), playlistExtras(pl));
  $('#plReview').onclick = (e) => { e.currentTarget.blur(); reviewDialog(pl); };
  $('#plStory').onclick = (e) => { e.currentTarget.blur(); storyDialog(pl); };
  $('#plPlayerCard').onclick = (e) => { e.currentTarget.blur(); playerCardDialog(pl); };
  const tbody = el.querySelector('tbody');
  tbody.onclick = (e) => {
    const rm = e.target.closest('[data-rm]');
    if (rm) { rm.blur(); pl.items.splice(+rm.dataset.rm, 1); save(pl).catch(errToast); return; }
    const v = e.target.closest('[data-v]');
    if (v) { v.blur(); const it = pl.items[+v.dataset.v]; it.verdict = NEXT_VERDICT[it.verdict || '']; save(pl).catch(errToast); return; }
    if (e.target.closest('input, select')) return;
    const tr = e.target.closest('tr[data-i]');
    if (tr?.classList.contains('pl-card')) { e.target.closest('button')?.blur(); storyDialog(pl, +tr.dataset.i); }
    else if (tr) select(+tr.dataset.id, { seek: true });
  };
  tbody.onchange = (e) => {
    const d = e.target.dataset;
    if (d.tick != null) {
      e.target.blur();
      if (e.target.checked) ticked.add(+d.tick); else ticked.delete(+d.tick);
      keepScroll(el, render);
      return;
    }
    const k = d.note != null ? 'note' : d.better != null ? 'better' : d.theme != null ? 'theme' : null;
    if (!k) return;
    if (k === 'theme') e.target.blur();
    pl.items[+(d.note ?? d.better ?? d.theme)][k] = e.target.value;
    save(pl).catch(errToast);
  };
  // drag & drop reorder
  let from = null;
  tbody.ondragstart = (e) => { const tr = e.target.closest('tr[data-i]'); from = +tr.dataset.i; tr.classList.add('dragging'); };
  tbody.ondragover = (e) => {
    e.preventDefault();
    tbody.querySelectorAll('.dropbefore').forEach((x) => x.classList.remove('dropbefore'));
    e.target.closest('tr[data-i]')?.classList.add('dropbefore');
  };
  tbody.ondrop = (e) => {
    e.preventDefault();
    const tr = e.target.closest('tr[data-i]');
    if (from == null || !tr) return;
    const to = +tr.dataset.i;
    const [moved] = pl.items.splice(from, 1);
    pl.items.splice(to, 0, moved); // takes the target row's position
    from = null;
    save(pl).catch(errToast);
  };
  tbody.ondragend = () => { from = null; render(); };
}

const MUSIC_KEY = 'vat-export-music';
const UNDER_KEY = 'vat-export-music-under';
/** Background music: the track (None / Random / each file in bgmusic/) and how loud it carries on under the clips
 *  (Off = only during freeze-frames and title cards). Both choices are remembered. */
function musicField(tracks, nDraw, cards) {
  let last = 'random', under = 'quiet';
  try { last = localStorage.getItem(MUSIC_KEY) ?? 'random'; under = localStorage.getItem(UNDER_KEY) ?? 'quiet'; } catch { /* storage unavailable */ }
  if (last && last !== 'random' && !tracks.includes(last)) last = 'random';
  const opt = (v, label, cur = last) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(label)}</option>`;
  const breaks = cards ? 'freeze-frames and title cards' : 'freeze-frames';
  const hint = !tracks.length ? 'Put MP3s in the bgmusic folder to use this'
    : `swells up during ${breaks}${!nDraw && !cards ? ' (none in these clips)' : ''}`;
  return `<label>Background music <span class="muted small">(${hint})</span>
    <select name="music" ${tracks.length ? '' : 'disabled'}>${opt('', 'None')}${opt('random', 'Random')}
      ${tracks.map((t) => opt(t, t.replace(/\.[^.]+$/, ''))).join('')}</select></label>
    <label>Music under the clips <span class="muted small">(the match sound stays on top)</span>
    <select name="music_under" ${tracks.length ? '' : 'disabled'}>${opt('', `Off — only during ${breaks}`, under)}
      ${opt('quiet', 'Quiet', under)}${opt('medium', 'Medium', under)}</select></label>`;
}

/** Look of the video: Custom (black & white in your own fonts, your logo) or MyFootballLens. Remembered. */
function lookField() {
  const cur = look();
  const opt = (v, label) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${esc(label)}</option>`;
  const hint = B.available ? `cards, captions and logo · ${esc(brandSummary())}` : 'put your fonts in the fonts folder to use the Custom look';
  return `<label class="full">Look <span class="muted small">(${hint})</span>
    <select name="look" ${B.available ? '' : 'disabled'}>${opt('custom', 'Custom — your fonts & logo')}${opt('mfl', 'MyFootballLens — navy')}</select></label>`;
}
const logoLabel = (lk) => `Add ${lk === 'custom' ? 'your' : 'MyFootballLens'} logo (bottom-right)`;

/** Export dialog shared by playlists, moments, the tag list and the inspector.
 *  `extra` (from playlists): {better, verdicts} by tag id, and the `playlist` whose title cards can be added. */
export async function exportDialog(tagIds, defaultName, clipNotes = {}, extra = {}) {
  const [info, music] = await Promise.all([systemInfo().catch(() => ({})), api.get('/api/music').catch(() => ({ tracks: [] })), brandReady]);
  if (!info.ffmpeg) { toast('ffmpeg not found on PATH — export is unavailable', { error: true }); return; }
  if (!S.match.video_exists) { toast('Link the match video first (Match settings)', { error: true }); return; }
  const { better = {}, verdicts = {}, playlist = null } = extra;
  const ids = tagIds.filter((id) => tagById(id)?.end != null);
  const nNotes = ids.filter((id) => (clipNotes[id] || tagById(id).note || better[id] || '').trim()).length;
  const inClips = S.drawings.filter((d) => ids.some((id) => { const t = tagById(id); return d.t >= t.start && d.t < t.end && drawingFor(d, t); }));
  const nDraw = inClips.length;
  const clipSecs = ids.reduce((s, id) => { const t = tagById(id); return s + Math.max(0, t.end - Math.max(0, t.start)); }, 0);
  // The speed test samples the middle of the longest clip, so it sees real play rather than a stoppage.
  const longest = ids.map(tagById).reduce((a, t) => (!a || t.end - t.start > a.end - a.start ? t : a), null);
  const hasReview = playlist && reviewText(playlist.review);
  const hasPlayer = !!playlist?.player_card?.source;
  // Story cards play before the next exported clip after them in the playlist; null = after the last clip.
  const stories = (playlist?.items || []).flatMap((it, i) => (it.card
    ? [{ card: it.card, before: playlist.items.slice(i + 1).find((x) => !x.card && ids.includes(x.tag_id))?.tag_id ?? null }] : []));
  const storySecs = stories.reduce((s, x) => s + +x.card.dur, 0);
  // Phase title cards: one in front of the first clip of each phase ("In possession", …), in the export's order.
  const themeOf = new Map((playlist?.items || []).filter((it) => !it.card && it.theme).map((it) => [it.tag_id, it.theme]));
  const phaseCards = [];
  ids.forEach((id, i) => {
    const k = themeOf.get(id);
    if (!k || (i && themeOf.get(ids[i - 1]) === k)) return;
    let n = 0;
    for (let j = i; j < ids.length && themeOf.get(ids[j]) === k; j++) n++;
    phaseCards.push({ card: { label: 'Phase of play', headline: THEMES.find((x) => x[0] === k)[3], body: `${n} clip${n === 1 ? '' : 's'}` }, before: id });
  });
  const isTeam = !!playlist?.team && !playlist.player_id;
  const extras = playlist ? await exportExtras({ playlist, isTeam, ids }) : [];   // local add-ons' own cards
  const cardsHtml = playlist ? `
      <label class="check"><input type="checkbox" name="intro" checked> Intro card (${isTeam ? 'team review' : 'player · role'} · match)
        <input type="number" name="intro_dur" value="4" min="2" max="30" step="1" class="secs"> s</label>
      ${extras.map((x) => x.html || '').join('')}
      <label class="check"><input type="checkbox" name="phases" ${phaseCards.length ? (isTeam ? 'checked' : '') : 'disabled'}> Phase title cards (${phaseCards.length
        ? `${phaseCards.length}: ${phaseCards.map((x) => esc(x.card.headline)).join(', ')}` : 'set a phase on the clips first'})
        <input type="number" name="phase_dur" value="3" min="2" max="30" step="1" class="secs"> s</label>
      <label class="check"><input type="checkbox" name="story" ${stories.length ? 'checked' : 'disabled'}> Story cards (${stories.length}${stories.length ? ` · ${+storySecs.toFixed(1)} s in total, each with its own seconds` : ': add them with + Story card in the playlist'})</label>
      <label class="check"><input type="checkbox" name="outro" ${hasReview ? 'checked' : 'disabled'}> Closing review card ${hasReview ? '' : '<span class="muted small">(write a review in the playlist first)</span>'}
        <input type="number" name="outro_dur" value="12" min="2" max="30" step="1" class="secs"> s</label>
      <label class="check"><input type="checkbox" name="player" ${hasPlayer ? 'checked' : 'disabled'}> Player card (stats · team rank · heatmap) ${hasPlayer ? '' : '<span class="muted small">(set it up with Player card… in the playlist first)</span>'}
        <input type="number" name="player_dur" value="15" min="2" max="30" step="1" class="secs"> s</label>` : '';
  let targets = null;   // the destination cards, once they've loaded
  dialog({
    title: `Export ${ids.length} clip${ids.length === 1 ? '' : 's'} to MP4`,
    okLabel: 'Start export',
    wide: true,
    body: `<div class="form-grid">
      <label class="full">File name<input name="name" value="${esc(defaultName)}" required></label>
      <div class="full"><div class="xp-head">Where is it going? <span class="muted small">Tick one or more · each becomes its own file, rendered one after another</span></div>
        <div data-xp><p class="muted small">Loading destinations…</p></div></div>
      ${lookField()}
      <label class="check"><input type="checkbox" name="captions" checked> Captions (${playlist ? 'verdict · ' : ''}time · event · team · player · labels)</label>
      <label class="check"><input type="checkbox" name="show_notes" ${nNotes ? 'checked' : 'disabled'}> Notes under the caption (${nNotes} clip${nNotes === 1 ? ' has' : 's have'} one; a note and its better option wrap to 2 lines each)</label>
      <label class="check"><input type="checkbox" name="drawings" checked> Freeze-frame drawings (${nDraw} in these clips)</label>
      ${cardsHtml}
      ${musicField(music.tracks, nDraw, !!playlist)}
      <label class="check"><input type="checkbox" name="logo" checked> <span data-logo>${logoLabel(look())}</span></label>
      <p class="full note-box">Frame-accurate re-encode (${esc(info.encoders?.h264 || '?')} / ${esc(info.encoders?.hevc || '?')}).
        Sizes and times are estimates measured on this PC. Files go to <span class="mono">data/exports</span>; find them later under Data → Exports….</p>
    </div>`,
    onOpen: async (dlg) => {
      // What the video will contain, for the size and time estimates: clips (decoded from the match video),
      // freeze-frames and the ticked cards (stills: cheaper), and how many pieces are rendered.
      const form = dlg.querySelector('form');
      const work = () => {
        const fd = new FormData(form);
        const on = (k) => fd.get(k) === 'on';
        const freezes = on('drawings') ? inClips : [];
        const cards = [on('intro') && +fd.get('intro_dur'), on('outro') && +fd.get('outro_dur'),
          on('player') && +fd.get('player_dur'), ...(on('story') ? stories.map((x) => +x.card.dur) : []),
          ...(on('phases') ? phaseCards.map(() => +fd.get('phase_dur') || 3) : []), ...extras.flatMap((x) => x.seconds?.(fd) || [])].filter((x) => x > 0);
        return { span: clipSecs, still: freezes.reduce((s, d) => s + Math.max(0.5, +d.hold || 3), 0) + cards.reduce((s, x) => s + x, 0),
          segs: ids.length + 3 * freezes.length + cards.length };   // a freeze = grab the frame, the freeze, the rest of the clip
      };
      try {
        targets = await mountTargets(dlg.querySelector('[data-xp]'), info,
          { match_id: S.match.id, at: longest ? Math.max(0, (longest.start + longest.end) / 2 - 3) : 0 }, work());
      } catch (err) { dlg.querySelector('[data-xp]').innerHTML = `<p class="err">${esc(err.message || err)}</p>`; return; }
      const update = () => targets.setWork(work());
      form.look.addEventListener('change', () => { dlg.querySelector('[data-logo]').textContent = logoLabel(form.look.value); });
      // Not for the destination cards: a <select> fires `input` before `change`, and re-rendering the panel then
      // would replace the dropdown before its `change` reaches exportopts.js, so the choice would be lost.
      form.addEventListener('input', (e) => { if (!e.target.closest('[data-xp]')) update(); });
      form.addEventListener('change', (e) => { if (!e.target.closest('[data-xp]')) update(); });
    },
    onSubmit: async (form) => {
      if (!targets) { toast('Still loading the destinations…'); return false; }
      const tgts = targets.targets();
      if (!tgts.length) { toast('Tick at least one destination', { error: true }); return false; }
      askNotify();
      const fd = new FormData(form);
      const lk = form.look.disabled ? 'mfl' : fd.get('look');
      if (!form.look.disabled) setLook(lk);   // the cards below render in the chosen look
      if (!form.music.disabled) {
        try { localStorage.setItem(MUSIC_KEY, fd.get('music')); localStorage.setItem(UNDER_KEY, fd.get('music_under')); } catch { /* not remembered */ }
      }
      const cards = [];
      if (playlist && (fd.get('intro') === 'on' || fd.get('outro') === 'on')) {
        const png = await renderCards(playlist);
        if (fd.get('intro') === 'on') cards.push({ pos: 'intro', png: png.intro, dur: +fd.get('intro_dur') || 4 });
        if (fd.get('outro') === 'on' && png.outro) cards.push({ pos: 'outro', png: png.outro, dur: +fd.get('outro_dur') || 12 });
      }
      for (const x of extras) cards.push(...((await x.cards?.(fd)) || []));   // after the intro, before the phase cards
      if (fd.get('phases') === 'on') {   // before the story cards placed in front of the same clip
        const dur = Math.max(2, Math.min(30, +fd.get('phase_dur') || 3));
        for (const s of phaseCards) cards.push({ pos: 'story', png: await renderStory(playlist, s.card), dur, before: s.before });
      }
      if (fd.get('story') === 'on') {
        for (const s of stories) cards.push({ pos: 'story', png: await renderStory(playlist, s.card), dur: s.card.dur, before: s.before });
      }
      if (fd.get('player') === 'on') {
        toast('Rendering the player card…');
        await uploadPlayerFrames(playlist);
        cards.push({ pos: 'player', dur: +fd.get('player_dur') || 15 });
      }
      const jobs = await api.post('/api/export', {
        match_id: S.match.id, tag_ids: ids, name: fd.get('name'), targets: tgts, fast: targets.fast(),
        captions: fd.get('captions') === 'on', show_notes: fd.get('show_notes') === 'on', drawings: fd.get('drawings') === 'on', logo: fd.get('logo') === 'on', notes: clipNotes,
        better, verdicts, cards, playlist_id: playlist?.id, look: lk,
        music: form.music.disabled ? '' : fd.get('music') || '',
        music_under: form.music.disabled ? '' : fd.get('music_under') || '',
      });
      jobs.forEach(track);
      toast(jobs.length > 1 ? `${jobs.length} exports queued — they render one after another` : 'Export started');
    },
  });
}

// Ctrl+C / Ctrl+V copy and paste clips while the Playlists panel is open (not while typing or with text selected).
window.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || (e.code !== 'KeyC' && e.code !== 'KeyV')) return;
  if (!el.classList.contains('active') || S.view !== 'tag' || $('#dlg').open || isTyping(e)) return;
  const pl = current();
  if (!pl) return;
  if (e.code === 'KeyC' && clipItems(pl).some((it) => ticked.has(it.tag_id)) && !String(window.getSelection())) {
    e.preventDefault();
    copyClips(pl);
  } else if (e.code === 'KeyV' && pasteable()) {
    e.preventDefault();
    pasteClips(pl)?.catch(errToast);
  }
});

// Only re-render while visible; otherwise remember to do it when the panel is shown.
let dirty = true;
function maybeRender() {
  if (el.classList.contains('active') && S.view === 'tag' && !el.contains(document.activeElement)) { dirty = false; keepScroll(el, render); }
  else dirty = true;
}
on('playlists', maybeRender);
['tags', 'select', 'filters', 'checked'].forEach((ev) => on(ev, maybeRender));
on('panel', () => { if (dirty) maybeRender(); });
