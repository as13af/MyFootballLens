// Global app state + a tiny event bus. Modules subscribe to the parts they draw.
import { fmtClock } from './ui.js';

export const S = {
  match: null,          // match row + players + template
  tags: [],
  drawings: [],
  playlists: [],
  fps: 25,
  duration: 0,
  view: 'tag',
  selectedId: null,
  checked: new Set(),   // tag ids ticked in the tag list
  filters: { team: '', code: '', player: '', text: '' },
  openToggles: new Map(), // "code|team" -> tag id (toggle tags with no end yet)
  playing: new Set(),   // clips under the playhead (highlight.js)
  focus: null,          // owner picked in the Moments panel ('p<id>' / 't<A|B>'): only their drawings (and shared ones) show; null = all
  clipNow: null,        // tag id of the clip being played on its own or in a playlist (player.js)
  momentNow: null,      // tag id of the moment last jumped to (moments.js): drawing there is for its player or team
};

const listeners = {};
export const on = (ev, fn) => (listeners[ev] ||= []).push(fn);
export const emit = (ev, data) => (listeners[ev] || []).forEach((fn) => fn(data));

export const template = () => S.match?.template || { buttons: [], descriptors: [] };
export const buttonFor = (code) => template().buttons.find((b) => b.code === code);
export const codeColor = (code) => buttonFor(code)?.color || '#94a3b8';
export const teamName = (k) => (k === 'A' ? S.match?.team_a : k === 'B' ? S.match?.team_b : 'Neutral') || k;
export const teamColor = (k) => (k === 'A' ? S.match?.color_a : k === 'B' ? S.match?.color_b : '#94a3b8') || '#94a3b8';
export function teamShort(k) {
  const abbr = (x) => (teamName(x) || x).slice(0, 3).toUpperCase();
  if (k !== 'A' && k !== 'B') return abbr(k);
  return abbr('A') === abbr('B') ? k : abbr(k);  // "Team A"/"Team B" would both be "TEA"
}
export const tagById = (id) => S.tags.find((t) => t.id === id);
export const selectedTag = () => tagById(S.selectedId);
export const playerById = (id) => S.match?.players?.find((p) => p.id === id);
export const playerLabel = (p) => (p ? `#${p.number || '?'} ${p.name || ''}`.trim() : '');
/** "Luke Vickery", else "#7", for titles and file names. */
export const playerName = (p) => (p ? (p.name || '').trim() || `#${p.number || '?'}` : '');

// ---------- owners ----------
// Moments, drawings and playlists belong to a player ('p<id>'), to a team ('tA' / 'tB': a team review), or to
// nobody (''; a drawing without an owner is shared).
const isTeam = (k) => k === 'A' || k === 'B';
/** Owner of a tag: its player, else its team when it is a team moment. */
export const tagOwner = (t) => (t?.player_id != null ? `p${t.player_id}` : t?.for_team && isTeam(t.team) ? `t${t.team}` : '');
/** Owner of a drawing or playlist: its player, else its team. */
export const ownerOf = (x) => (x?.player_id != null ? `p${x.player_id}` : isTeam(x?.team) ? `t${x.team}` : '');
/** {player_id, team} for an owner key, to send to the server. */
export const ownerFields = (k) => (k?.[0] === 'p' ? { player_id: +k.slice(1), team: null }
  : k?.[0] === 't' ? { player_id: null, team: k[1] } : { player_id: null, team: null });
export const ownerPlayer = (k) => (k?.[0] === 'p' ? playerById(+k.slice(1)) : null);
export const ownerTeam = (k) => (k?.[0] === 't' ? k[1] : ownerPlayer(k)?.team ?? null);
/** "Luke Vickery", or "Persib Bandung (team)". */
export const ownerName = (k) => (k?.[0] === 't' ? `${teamName(k[1])} (team)` : playerName(ownerPlayer(k)));
/** The ways of the game a team review is sorted by: [key, short, long, card headline]. */
export const THEMES = [['ip', 'IP', 'In possession', 'In possession'], ['oop', 'OOP', 'Out of possession', 'Out of possession'],
  ['at', 'AT', 'Attacking transition (defence → attack)', 'Attacking transition'],
  ['dt', 'DT', 'Defensive transition (attack → defence)', 'Defensive transition'],
  ['sp', 'SP', 'Set piece', 'Set pieces']];

/** Default export file name for an owner's clips (a player id or an owner key):
 *  "Luke Vickery - Persijap Jepara Vs Persib Bandung", "Persib Bandung - Team review - Persijap Jepara Vs Persib Bandung". */
export function exportName(owner, fallback) {
  const k = typeof owner === 'number' ? `p${owner}` : owner;
  const title = S.match?.title || '';
  if (k?.[0] === 't') return [teamName(k[1]), 'Team review', title].filter(Boolean).join(' - ');
  const p = ownerPlayer(k);
  return p ? `${playerName(p)} - ${title}`.replace(/ - $/, '') : fallback;
}

/** Does drawing `d` show on clip `t`? A player's drawing only on that player's clips, a team's only on its team
 *  moments; a shared one on any clip. */
export const drawingFor = (d, t) => { const k = ownerOf(d); return !k || k === tagOwner(t); };
/** Drawings shown on the video right now: while a clip plays, the ones for that clip; otherwise the
 *  Moments panel's player's or team's plus the shared ones (all of them when nobody is picked). */
export function drawingShown(d) {
  const t = tagById(S.clipNow);
  if (t) return drawingFor(d, t);
  const k = ownerOf(d);
  return S.focus == null || !k || k === S.focus;
}

export const isUnsyncedLive = (t) => t.source === 'live' && !t.synced;

export function halfOf(t) {
  if (isUnsyncedLive(t)) return t.live_half || 1;
  const h2 = S.match?.half2_start;
  return h2 != null && t.start >= h2 ? 2 : 1;
}

export function halfAt(sec) {
  const h2 = S.match?.half2_start;
  return h2 != null && sec >= h2 ? 2 : 1;
}

/** Match clock seconds for a video time (2nd half starts at 45:00). */
export function clockAt(sec) {
  const m = S.match;
  if (!m) return sec;
  if (m.half2_start != null && sec >= m.half2_start) return 2700 + (sec - m.half2_start);
  return Math.max(0, sec - (m.half1_start || 0));
}

export function tagClock(t) {
  if (isUnsyncedLive(t)) return (t.live_half === 2 ? 2700 : 0) + Math.max(0, t.start);
  return clockAt(t.start);
}

export const tagClockStr = (t) => fmtClock(tagClock(t));

/** Does team `team` attack to the right of the camera picture in `half`? */
export function attacksRight(team, half) {
  const aRight = !!S.match?.a_right_h1 === (half === 1);
  return team === 'B' ? !aRight : aRight;
}

export function filteredTags({ includeUnsynced = false } = {}) {
  const f = S.filters, q = f.text.trim().toLowerCase();
  return S.tags.filter((t) => {
    if (!includeUnsynced && isUnsyncedLive(t)) return false;
    if (f.team && (t.team || 'N') !== f.team) return false;
    if (f.code && t.code !== f.code) return false;
    if (f.player && String(t.player_id) !== f.player) return false;
    if (q && !(t.labels.some((l) => l.label.toLowerCase().includes(q)) || (t.note || '').toLowerCase().includes(q))) return false;
    return true;
  });
}

export function rebuildOpenToggles() {
  S.openToggles.clear();
  for (const t of S.tags) if (t.end == null) S.openToggles.set(`${t.code}|${t.team || ''}`, t.id);
}
