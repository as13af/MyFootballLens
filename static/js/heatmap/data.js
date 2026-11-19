// A player-match JSON from Lens Data → what the heatmap animation draws. Every position is in the
// Opta 0–100 frame of heatmap.py / action_map.py: the player attacks toward x = 100, y = 100 is the top touchline
// (the player's left). heatmap_points and rating_breakdown already use it; shotmap shots use the source's "draw"
// space (x across the width, y = distance from the goal line) and are converted.

// action_map.py's palette, so clips match the static action maps.
export const COL = {
  passOk: '#90caf9', passFail: '#ff5252', passUnk: '#78909c', keypass: '#fcbf49', assist: '#ffe66d',
  cross: '#f77f00', longball: '#b44fff', carry: '#00e5ff', dribOk: '#00e676', dribFail: '#ff5252',
  interception: '#42a5f5', recovery: '#26c6da', tackle: '#ef5350', clearance: '#ab47bc', block: '#ffa726',
  defOther: '#80cbc4',
  goal: '#00e676', save: '#fcbf49', miss: '#ff5252', shotBlock: '#ffa726', post: '#b44fff',
};

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const pt = (c) => (c && num(c.x) != null && num(c.y) != null ? { x: c.x, y: c.y } : null);
const clamp = (v) => Math.max(0, Math.min(100, v));

/** Groups in replay order, with their caption label. */
export const GROUPS = [
  ['pass', 'Passes'], ['carry', 'Carries'], ['dribble', 'Dribbles'], ['defensive', 'Defensive actions'], ['shot', 'Shots'],
];

function passEvent(p) {
  const from = pt(p.playerCoordinates);
  if (!from) return null;
  const type = p.eventActionType || 'pass';
  const ok = p.outcome === true ? true : p.outcome === false ? false : null;
  const key = !!(p.isAssist || p.keypass);
  let color = ok === false ? COL.passFail : ok == null ? COL.passUnk : COL.passOk;
  if (type === 'cross') color = COL.cross;
  if (p.isLongBall) color = COL.longball;
  if (p.keypass) color = COL.keypass;
  if (p.isAssist) color = COL.assist;
  return {
    group: 'pass', type, from, to: pt(p.passEndCoordinates), ok, key, assist: !!p.isAssist,
    long: !!p.isLongBall, color,
    caption: p.isAssist ? 'Assist' : p.keypass ? 'Key pass' : null,
  };
}

const DEF = {
  interception: [COL.interception, 'diamond'], 'ball-recovery': [COL.recovery, 'square'], tackle: [COL.tackle, 'triangle'],
  clearance: [COL.clearance, 'plus'], block: [COL.block, 'pentagon'],
};

/** "Shot 71' · xG 0.14", "Goal 63'". */
function shotCaption(s) {
  const min = s.minute != null ? ` ${s.minute}${s.added ? `+${s.added}` : ''}'` : '';
  const what = s.type === 'goal' ? 'Goal' : s.type === 'save' ? 'Shot saved' : s.type === 'block' ? 'Shot blocked'
    : s.type === 'post' ? 'Hit the post' : 'Shot';
  return `${what}${min}${s.xg != null ? ` · xG ${s.xg.toFixed(2)}` : ''}`;
}

/** Draw space (x across the width, y = distance from the goal line) → the attacking-right frame. */
const fromDraw = (c) => (c && num(c.x) != null && num(c.y) != null ? { x: clamp(100 - c.y), y: clamp(100 - c.x) } : null);

/** Throws a readable error when the file isn't a player-match JSON. */
export function parseMatch(j) {
  if (!j || typeof j !== 'object' || !j.player) {
    throw new Error('This file has no player — pick the match JSON from Lens Data (not the _summary file)');
  }
  const heat = (Array.isArray(j.heatmap_points) ? j.heatmap_points : [])
    .filter((h) => num(h?.x) != null && num(h?.y) != null)
    .map((h) => [clamp(h.x), clamp(h.y), num(h.count) ?? 1]);
  const rb = j.rating_breakdown && typeof j.rating_breakdown === 'object' ? j.rating_breakdown : {};
  const events = [];
  for (const p of rb.passes || []) { const e = passEvent(p); if (e) events.push(e); }
  for (const c of rb['ball-carries'] || []) {
    const from = pt(c.playerCoordinates);
    if (from) events.push({ group: 'carry', type: 'ball-carry', from, to: pt(c.passEndCoordinates), ok: true, key: false, color: COL.carry });
  }
  for (const d of rb.dribbles || []) {
    const from = pt(d.playerCoordinates);
    if (!from) continue;
    const ok = d.outcome === true;
    events.push({ group: 'dribble', type: 'dribble', from, ok, key: false, color: ok ? COL.dribOk : COL.dribFail,
      shape: ok ? 'circle' : 'cross' });
  }
  for (const d of rb.defensive || []) {
    const from = pt(d.playerCoordinates);
    if (!from) continue;
    const [color, shape] = DEF[d.eventActionType] || [COL.defOther, 'circle'];
    events.push({ group: 'defensive', type: d.eventActionType || 'defensive', from, ok: d.outcome !== false, key: false, color, shape });
  }
  const pid = j.player.id ?? j.player_id;
  const shots = (j.shotmap?.shots || [])
    .filter((s) => s && (pid == null || s.player?.id == null || s.player.id === pid))
    .map((s) => {
      const from = fromDraw(s.coordinates?.start);
      if (!from) return null;
      const type = String(s.shot_type || 'miss');
      const shot = { minute: num(s.time), added: num(s.added_time), xg: num(s.xg), type };
      return {
        group: 'shot', type, from, to: fromDraw(s.coordinates?.end), ok: type === 'goal', key: true, ...shot,
        color: { goal: COL.goal, save: COL.save, miss: COL.miss, block: COL.shotBlock, post: COL.post }[type] || COL.miss,
        caption: shotCaption(shot),
      };
    })
    .filter(Boolean)
    .sort((a, b) => (a.minute ?? 0) - (b.minute ?? 0));
  events.push(...shots);

  const stat = (k) => num(j.stats?.[k]?.value ?? j.stats_raw?.[k]);
  const p = j.player, m = j.match || {};
  return {
    player: { name: String(p.name || p.short_name || 'Player'), short: String(p.short_name || ''), position: String(p.position || ''),
      number: String(p.jersey_number || '') },
    team: String(j.team?.name || ''),
    match: { date: String(m.date || ''), competition: String(m.competition || ''), home: String(m.home_team || ''),
      away: String(m.away_team || ''), hs: num(m.home_score), as: num(m.away_score) },
    stat, heat, events,
    counts: Object.fromEntries(GROUPS.map(([g]) => [g, events.filter((e) => e.group === g).length])),
    zones: zones(heat),
    hasBreakdown: Object.keys(rb).length > 0,
  };
}

/** Share of heat counts per third (along x) and channel (y: left = top = y > 66.7), in %. */
export function zones(heat) {
  const thirds = [0, 0, 0], channels = [0, 0, 0];
  let total = 0;
  for (const [x, y, n] of heat) {
    thirds[x < 100 / 3 ? 0 : x < 200 / 3 ? 1 : 2] += n;
    channels[y > 200 / 3 ? 0 : y > 100 / 3 ? 1 : 2] += n;   // left, centre, right
    total += n;
  }
  const pct = (a) => a.map((v) => (total ? (100 * v) / total : 0));
  return { thirds: pct(thirds), channels: pct(channels), total };
}

/** "K. Beerschot V.A. 5–1 RFC Liège". */
export function scoreLine(m) {
  const score = m.hs != null && m.as != null ? ` ${m.hs}–${m.as} ` : ' vs ';
  return m.home ? `${m.home}${score}${m.away}` : '';
}

/** Default file name: "Toshio Lake · Beerschot 5–1 RFC Liège · 2026-10-10". */
export const clipName = (md) => [md.player.name, scoreLine(md.match), md.match.date].filter(Boolean).join(' · ');

/** The stat strip: [label, value] pairs that exist in the file. */
export function statStrip(md) {
  const s = md.stat, out = [];
  const add = (label, v) => { if (v != null && v !== '') out.push([label, String(v)]); };
  add('Rating', s('rating') != null ? s('rating').toFixed(1) : null);
  add('Minutes', s('minutesPlayed') != null ? `${s('minutesPlayed')}'` : null);
  if (s('goals')) add('Goals', s('goals'));          // only when scored / assisted, and then before the rest
  if (s('goalAssist')) add('Assists', s('goalAssist'));
  add('xG', s('expectedGoals') != null ? s('expectedGoals').toFixed(2) : null);
  add('xA', s('expectedAssists') != null ? s('expectedAssists').toFixed(2) : null);
  add('Touches', s('touches'));
  if (s('totalPass') != null) add('Passes', s('accuratePass') != null ? `${s('accuratePass')}/${s('totalPass')}` : s('totalPass'));
  add('Key passes', s('keyPass'));
  return out.slice(0, 7);
}
