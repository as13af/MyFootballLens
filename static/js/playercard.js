// Player card: the closing card of a playlist export. A full-body photo, up to six chosen stats with the player's
// rank in his team, and his heatmap, built from a match JSON of the scouting program (stats, `contribution` team
// ranks and `heatmap_points`). It animates in for BUILD seconds, then holds; export plays the frames and holds the last.
import { W, H, C, HEAD, BODY, canvas, text, fitSize, heading, matchText, fontsReady } from './cards.js';

export const MAX_STATS = 6;
export const BUILD = 1.6;   // seconds of build-in
export const FPS = 25;

const X0 = 820, R = W - 100;   // right-hand column: header, stat rows, heatmap
const MEDAL = ['#E8C15A', '#C9D1DC', '#CD8B5A'];   // gold, silver, bronze
const SCOUT = ['#0d0221', '#1b1464', '#7b2d8b', '#f77f00', '#fcbf49', '#ffffff'];   // heatmap.py colours
const POSITIONS = { G: 'Goalkeeper', D: 'Defender', M: 'Midfielder', F: 'Forward' };

/** Clean labels (and units) for the scouting program's stat keys; anything else keeps the file's label. */
const LABELS = {
  minutesPlayed: ['Minutes played', "'"], rating: ['Rating'], goals: ['Goals'], goalAssist: ['Assists'],
  expectedGoals: ['Expected goals (xG)'], expectedAssists: ['Expected assists (xA)'], totalShots: ['Shots'],
  onTargetScoringAttempt: ['Shots on target'], touches: ['Touches'], totalPass: ['Passes'], accuratePass: ['Accurate passes'],
  keyPass: ['Key passes'], accurateOwnHalfPasses: ['Accurate own-half passes'], totalOwnHalfPasses: ['Own-half passes'],
  accurateOppositionHalfPasses: ['Accurate passes in opp. half'], totalOppositionHalfPasses: ['Passes in opp. half'],
  totalLongBalls: ['Long balls'], accurateLongBalls: ['Accurate long balls'], totalCross: ['Crosses'],
  accurateCross: ['Accurate crosses'], aerialWon: ['Aerial duels won'], aerialLost: ['Aerial duels lost'],
  duelWon: ['Duels won'], duelLost: ['Duels lost'], totalContest: ['Dribbles attempted'], wonContest: ['Successful dribbles'],
  challengeLost: ['Times dribbled past'], totalTackle: ['Tackles'], wonTackle: ['Tackles won'], interceptionWon: ['Interceptions'],
  totalClearance: ['Clearances'], outfielderBlock: ['Blocks'], ballRecovery: ['Ball recoveries'], fouls: ['Fouls committed'],
  wasFouled: ['Fouls won'], totalOffside: ['Offsides'], errorLeadToAShot: ['Errors leading to a shot'], ownGoals: ['Own goals'],
  possessionLostCtrl: ['Possession lost'], unsuccessfulTouch: ['Unsuccessful touches'], dispossessed: ['Dispossessed'],
  saves: ['Saves'], shotValueNormalized: ['Shot value'], passValueNormalized: ['Pass value'],
  dribbleValueNormalized: ['Dribble value'], defensiveValueNormalized: ['Defensive value'], topSpeed: ['Top speed', ' km/h'],
  kilometersCovered: ['Distance covered', ' km'], numberOfSprints: ['Sprints'], metersCoveredRunningKm: ['Running distance', ' km'],
  metersCoveredHighSpeedRunningKm: ['High-speed running', ' km'], metersCoveredSprintingKm: ['Sprinting distance', ' km'],
};

export const statLabel = (src, key) => LABELS[key]?.[0] || src.stats[key]?.label || key;
const unit = (key) => LABELS[key]?.[1] || '';

/** The parts of a scouting-program match JSON the card uses. Throws when it isn't one. */
export function normalize(j) {
  if (!j || typeof j !== 'object' || !j.player || !j.stats || typeof j.stats !== 'object') {
    throw new Error('This file has no player or stats — pick the match JSON from the scouting program');
  }
  if (!j.contribution?.stats) throw new Error('This file has no team ranking ("contribution") — re-export it from the scouting program');
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const stats = {}, rank = {};
  for (const [k, s] of Object.entries(j.stats)) {
    if (num(s?.value) != null) stats[k] = { label: String(s.label || k), value: s.value };
  }
  for (const [k, s] of Object.entries(j.contribution.stats)) {
    if (stats[k] && num(s?.rank_in_team) != null && num(s?.ranked_of) != null) {
      rank[k] = { rank: s.rank_in_team, of: s.ranked_of, pct: num(s.pct_of_team), avg: num(s.team_avg) };
    }
  }
  const p = j.player, m = j.match || {};
  return {
    player: { name: String(p.name || ''), short_name: String(p.short_name || ''), position: String(p.position || ''),
      number: String(p.jersey_number || ''), height: num(p.height), dob: num(p.date_of_birth_ts),
      value: num(p.market_value), currency: String(p.market_value_currency || 'EUR') },
    team: { name: String(j.team?.name || ''), short_name: String(j.team?.short_name || '') },
    match: { date: String(m.date || ''), competition: String(m.competition || ''), home: String(m.home_team || ''),
      away: String(m.away_team || ''), home_score: num(m.home_score), away_score: num(m.away_score) },
    stats, rank,
    heatmap: (j.heatmap_points || []).filter((h) => num(h?.x) != null && num(h?.y) != null)
      .map((h) => [h.x, h.y, num(h.count) ?? 1]),
  };
}

/** "Marc Klok · Persib Bandung 2–2 Dewa United FC · 2026-10-11", to show what was imported. */
export function sourceLine(src) {
  const m = src.match;
  const score = m.home_score != null && m.away_score != null ? ` ${m.home_score}–${m.away_score} ` : ' vs ';
  return [src.player.name, m.home && `${m.home}${score}${m.away}`, m.date].filter(Boolean).join(' · ');
}

// ---------- formatting ----------
const decimals = (v) => (String(v).split('.')[1] || '').length;
const fmt = (v, d) => (d ? v.toFixed(d) : String(Math.round(v)));
const money = (v, cur) => {
  const sym = { EUR: '€', USD: '$', GBP: '£' }[cur] || `${cur} `;
  if (v >= 1e6) return `${sym}${+(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${sym}${Math.round(v / 1e3)}k`;
  return `${sym}${v}`;
};
function age(dob, date) {
  const at = date ? new Date(`${date}T12:00:00`) : new Date();
  const born = new Date(dob * 1000);
  let a = at.getFullYear() - born.getFullYear();
  if (at.getMonth() < born.getMonth() || (at.getMonth() === born.getMonth() && at.getDate() < born.getDate())) a--;
  return a;
}

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const ease = (v) => 1 - (1 - clamp01(v)) ** 3;
/** Progress (0–1, eased) of a build-in step that starts at `start` and lasts `dur` seconds. */
const step = (t, start, dur) => ease((t - start) / dur);

// ---------- photo ----------
const photos = new Map();   // url -> Promise<HTMLImageElement|null>

/** The playlist's player photo, or null. `override` = an object URL of a photo picked but not saved yet. */
export function loadPhoto(pl, override) {
  const url = override === undefined ? (pl.photo ? `/api/playlists/${pl.id}/photo?v=${pl.photo}` : null) : override;
  if (!url) return Promise.resolve(null);
  if (!photos.has(url)) {
    photos.set(url, new Promise((ok) => {
      const img = new Image();
      img.onload = () => ok(img);
      img.onerror = () => ok(null);
      img.src = url;
    }));
  }
  return photos.get(url);
}

const masked = new WeakMap();   // image -> its photo column, edges faded

/** The photo scaled to stand on the bottom edge, with its bottom and sides faded into the card. */
function photoLayer(img) {
  if (masked.has(img)) return masked.get(img);
  const h = Math.round(H * 0.94), w = Math.round(img.naturalWidth * h / img.naturalHeight);
  const cv = Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = cv.getContext('2d');
  ctx.drawImage(img, 0, 0, w, h);
  ctx.globalCompositeOperation = 'destination-in';
  const v = ctx.createLinearGradient(0, 0, 0, h);
  v.addColorStop(0, '#000'); v.addColorStop(0.72, '#000'); v.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = v; ctx.fillRect(0, 0, w, h);
  const s = ctx.createLinearGradient(0, 0, w, 0);
  s.addColorStop(0, 'rgba(0,0,0,0)'); s.addColorStop(0.14, '#000'); s.addColorStop(0.86, '#000'); s.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = s; ctx.fillRect(0, 0, w, h);
  masked.set(img, cv);
  return cv;
}

function drawPhoto(ctx, img, number, t) {
  const p = step(t, 0, 0.7);
  ctx.save();
  ctx.globalAlpha = p;
  // A soft glow behind the player.
  const glow = ctx.createRadialGradient(420, 600, 40, 420, 600, 520);
  glow.addColorStop(0, 'rgba(128,154,208,.35)'); glow.addColorStop(1, 'rgba(128,154,208,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);
  if (img) {
    const layer = photoLayer(img);
    const scale = Math.min(1, (X0 - 30) / layer.width);   // a very wide photo shrinks to the column
    const w = layer.width * scale, h = layer.height * scale;
    ctx.drawImage(layer, 420 - w / 2 - 120 * (1 - p), H - h, w, h);
  } else if (number) {   // no photo: the shirt number, large and faint
    text(ctx, `#${number}`, 420 - 120 * (1 - p), 700, `800 360px ${HEAD}`, 'rgba(255,255,255,.08)', { align: 'center' });
  }
  ctx.restore();
}

// ---------- heatmap ----------
const heatCache = new Map();

/** 100×100 smoothed density as an image in the scout colours: a port of heatmap.py (gaussian_filter σ=4,
 *  reflect edges; cells under 5% of the peak left empty). Row 0 is the top (y = 100). */
function heatImage(points, flip) {
  const key = `${flip}|${JSON.stringify(points)}`;
  if (heatCache.has(key)) return heatCache.get(key);
  const N = 100, grid = new Float64Array(N * N);
  for (const [x0, y0, n] of points) {
    const x = Math.min(Math.trunc(flip ? 100 - x0 : x0), 99), y = Math.min(Math.trunc(y0), 99);
    if (x >= 0 && y >= 0) grid[(99 - y) * N + x] += n;
  }
  const sigma = 4, rad = 16;
  const k = Array.from({ length: 2 * rad + 1 }, (_, i) => Math.exp(-((i - rad) ** 2) / (2 * sigma * sigma)));
  const ksum = k.reduce((a, b) => a + b, 0);
  const refl = (i) => (i < 0 ? -i - 1 : i >= N ? 2 * N - i - 1 : i);
  const blur = (src, horiz) => {
    const out = new Float64Array(N * N);
    for (let r = 0; r < N; r++) {
      for (let c = 0; c < N; c++) {
        let s = 0;
        for (let i = -rad; i <= rad; i++) {
          s += k[i + rad] * (horiz ? src[r * N + refl(c + i)] : src[refl(r + i) * N + c]);
        }
        out[r * N + c] = s / ksum;
      }
    }
    return out;
  };
  const d = blur(blur(grid, true), false);
  const max = d.reduce((a, b) => Math.max(a, b), 0);
  const stops = SCOUT.map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)));
  const cv = Object.assign(document.createElement('canvas'), { width: N, height: N });
  const ctx = cv.getContext('2d');
  const im = ctx.createImageData(N, N);
  for (let i = 0; i < N * N; i++) {
    if (!max || d[i] < 0.05 * max) continue;
    const f = (d[i] / max) * (stops.length - 1);
    const a = Math.min(stops.length - 2, Math.floor(f)), u = f - a;
    for (let ch = 0; ch < 3; ch++) im.data[i * 4 + ch] = Math.round(stops[a][ch] + (stops[a + 1][ch] - stops[a][ch]) * u);
    im.data[i * 4 + 3] = 235;   // alpha 0.92
  }
  ctx.putImageData(im, 0, 0);
  heatCache.set(key, cv);
  return cv;
}

/** Pitch (105:68) with the heatmap, at x, y, width w; heatmap.py's markings, in its 0–100 coordinates. */
function drawHeatmap(ctx, points, flip, x, y, w) {
  const h = Math.round(w * 68 / 105), pad = 14;
  ctx.fillStyle = SCOUT[0];
  ctx.beginPath(); ctx.roundRect(x - pad, y - pad, w + 2 * pad, h + 2 * pad, 12); ctx.fill();
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  if (points.length) ctx.drawImage(heatImage(points, flip), x, y, w, h);
  const px = (u) => x + (u / 100) * w, py = (v) => y + (1 - v / 100) * h;
  const rect = (u, v, du, dv) => ctx.strokeRect(px(u), py(v + dv), (du / 100) * w, (dv / 100) * h);
  ctx.strokeStyle = 'rgba(255,255,255,.85)'; ctx.lineWidth = 2;
  rect(0, 0, 100, 100);
  ctx.beginPath(); ctx.moveTo(px(50), py(0)); ctx.lineTo(px(50), py(100)); ctx.stroke();
  ctx.beginPath(); ctx.ellipse(px(50), py(50), (9.15 / 105) * w, (9.15 / 68) * h, 0, 0, Math.PI * 2); ctx.stroke();
  rect(0, 21.1, 16.5, 57.8); rect(83.5, 21.1, 16.5, 57.8);
  rect(0, 36.8, 5.5, 26.4); rect(94.5, 36.8, 5.5, 26.4);
  ctx.fillStyle = 'rgba(255,255,255,.85)';
  for (const u of [11, 50, 89]) { ctx.beginPath(); ctx.arc(px(u), py(50), 3, 0, Math.PI * 2); ctx.fill(); }
  return h;
}

// ---------- card ----------
/** Everything the card shows, worked out once per render. */
function model(pl) {
  const pc = pl.player_card || {};
  const src = pc.source;
  const p = src.player, r = pl.review || {};
  const name = heading(pl).name || p.name;
  const minutes = src.stats.minutesPlayed?.value;
  const facts = [p.dob && `${age(p.dob, src.match.date)} yrs`, p.height && `${p.height} cm`,
    p.value && money(p.value, p.currency), minutes && `${minutes}' played`].filter(Boolean);
  const rows = (pc.stats || []).filter((s) => src.stats[s.key]).slice(0, MAX_STATS).map((s) => ({
    key: s.key, label: (s.label || '').trim() || statLabel(src, s.key), value: src.stats[s.key].value,
    unit: unit(s.key), rank: src.rank[s.key] || null,
  }));
  return {
    name, number: p.number, rating: src.stats.rating?.value,
    who: [p.number && `#${p.number}`, (r.position || '').trim() || POSITIONS[p.position] || p.position, src.team.name]
      .filter(Boolean).join('  ·  '),
    facts: facts.join('  ·  '), match: matchText(), rows, heat: src.heatmap, flip: !!pc.flip,
  };
}

function drawRow(ctx, row, y, t, start) {
  const p = step(t, start, 0.6);
  if (p <= 0) return;
  ctx.save();
  ctx.globalAlpha = p;
  const dx = 30 * (1 - p);
  const ls = fitSize(ctx, row.label, 500, BODY, 30, 20, 360);
  text(ctx, row.label, X0 + dx, y, `500 ${ls}px ${BODY}`, C.text2);
  const v = row.value * p;
  text(ctx, `${fmt(v, decimals(row.value))}${row.unit}`, X0 + 470 + dx, y, `800 38px ${HEAD}`, C.text, { align: 'right' });
  const rk = row.rank;
  if (rk) {
    // "#1 of 16": gold / silver / bronze for the top three, unless the value is 0 (a tie at nothing)
    const medal = rk.rank <= 3 && row.value !== 0 ? MEDAL[rk.rank - 1] : null;
    const bx = X0 + 495 + dx, by = y - 31, bw = 140, bh = 42;
    ctx.beginPath(); ctx.roundRect(bx, by, bw, bh, 21);
    if (medal) { ctx.fillStyle = medal; ctx.fill(); } else { ctx.strokeStyle = C.line; ctx.lineWidth = 2; ctx.stroke(); }
    text(ctx, `#${rk.rank} of ${rk.of}`, bx + bw / 2, y - 2, `700 24px ${BODY}`, medal ? '#1F2840' : C.text2, { align: 'center' });
    // Bar: his value against twice the team average, so the average marker sits at the middle (or before it).
    if (rk.avg != null && rk.avg > 0 && row.value >= 0) {
      const x = X0 + 660 + dx, bw2 = 200, top = y - 17;
      const scale = Math.max(row.value, 2 * rk.avg);
      ctx.fillStyle = 'rgba(255,255,255,.10)';
      ctx.beginPath(); ctx.roundRect(x, top, bw2, 12, 6); ctx.fill();
      ctx.fillStyle = medal || C.accent;
      const fw = bw2 * (row.value / scale) * p;
      if (fw > 0) { ctx.beginPath(); ctx.roundRect(x, top, Math.max(fw, 12), 12, 6); ctx.fill(); }
      ctx.fillStyle = C.text;
      ctx.fillRect(x + bw2 * (rk.avg / scale) - 1.5, top - 7, 3, 26);
    }
    if (rk.pct != null && rk.pct >= 20 && rk.pct <= 100 && row.value > 0) {
      text(ctx, `${Math.round(rk.pct)}% of team`, R + dx, y - 4, `600 20px ${BODY}`, C.sand, { align: 'right' });
    }
  }
  ctx.restore();
}

/** Draw the card `t` seconds into its build-in (t ≥ BUILD = the final still). */
export function drawPlayerCard(ctx, pl, img, t = BUILD) {
  const m = model(pl);
  drawPhoto(ctx, img, m.number, t);

  // Header: name, who, facts, match; the data rating on the right.
  const hp = step(t, 0.15, 0.5);
  ctx.save();
  ctx.globalAlpha = hp;
  ctx.translate(0, 18 * (1 - hp));
  const hasRating = m.rating != null;
  const nameW = R - X0 - (hasRating ? 230 : 0);
  text(ctx, 'PLAYER CARD', X0, 100, `600 26px ${BODY}`, C.sand, { spacing: 6 });
  const fs = fitSize(ctx, m.name, 800, HEAD, 80, 44, nameW);
  let y = 118 + fs;
  text(ctx, m.name, X0, y, `800 ${fs}px ${HEAD}`, C.text);
  if (m.who) { y += 48; text(ctx, m.who, X0, y, `500 ${fitSize(ctx, m.who, 500, BODY, 32, 22, nameW)}px ${BODY}`, C.text2); }
  if (m.facts) { y += 40; text(ctx, m.facts, X0, y, `500 ${fitSize(ctx, m.facts, 500, BODY, 26, 18, R - X0)}px ${BODY}`, C.muted); }
  if (m.match) { y += 36; text(ctx, m.match, X0, y, `500 ${fitSize(ctx, m.match, 500, BODY, 22, 16, R - X0)}px ${BODY}`, C.muted); }
  if (hasRating) {
    const bw = 200, bh = 150, bx = R - bw, by = 70;
    ctx.fillStyle = 'rgba(255,255,255,.07)';
    ctx.strokeStyle = C.accent; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.roundRect(bx, by, bw, bh, 14); ctx.fill(); ctx.stroke();
    const rv = fmt(m.rating * hp, decimals(m.rating) || 1);
    text(ctx, rv, bx + bw / 2, by + 92, `800 84px ${HEAD}`, C.text, { align: 'center' });
    text(ctx, 'DATA RATING', bx + bw / 2, by + 128, `600 18px ${BODY}`, C.muted, { align: 'center', spacing: 3 });
  }
  y += 26;
  ctx.fillStyle = C.line;
  ctx.fillRect(X0, y, R - X0, 3);
  ctx.restore();

  // Stat rows, one after another.
  const top = y + 44, stepY = 52;
  if (m.rows.length) {
    ctx.save();
    ctx.globalAlpha = step(t, 0.35, 0.4);
    const lab = (s, x) => text(ctx, s, x, top, `600 17px ${BODY}`, C.muted, { spacing: 3 });
    lab('STAT', X0); lab('TEAM RANK', X0 + 495); lab('VS TEAM AVG  ┃ = AVG', X0 + 660);
    ctx.restore();
  }
  m.rows.forEach((row, i) => drawRow(ctx, row, top + 50 + i * stepY, t, 0.45 + i * 0.1));

  // Heatmap, bottom of the column, with its caption beside it.
  const hy = (m.rows.length ? top + 50 + (m.rows.length - 1) * stepY + 46 : top) + 14;
  const hh = Math.min(380, H - 50 - hy);
  const hw = Math.round(hh * 105 / 68);
  const qp = step(t, 0.9, 0.6);
  ctx.save();
  ctx.globalAlpha = qp;
  const sc = 0.96 + 0.04 * qp;
  ctx.translate(X0 + 14 + hw / 2, hy + hh / 2); ctx.scale(sc, sc); ctx.translate(-(X0 + 14 + hw / 2), -(hy + hh / 2));
  drawHeatmap(ctx, m.heat, m.flip, X0 + 14, hy, hw);
  ctx.restore();
  ctx.save();
  ctx.globalAlpha = qp;
  const cx = X0 + hw + 70;
  text(ctx, 'HEATMAP', cx, hy + 30, `600 22px ${BODY}`, C.sand, { spacing: 4 });
  text(ctx, 'Attacking  →', cx, hy + 74, `600 26px ${BODY}`, C.text2);
  const gw = Math.min(220, R - cx), g = ctx.createLinearGradient(cx, 0, cx + gw, 0);
  SCOUT.slice(1).forEach((c, i, a) => g.addColorStop(i / (a.length - 1), c));
  ctx.fillStyle = g;
  ctx.beginPath(); ctx.roundRect(cx, hy + 104, gw, 12, 6); ctx.fill();
  text(ctx, 'Less', cx, hy + 146, `500 20px ${BODY}`, C.muted);
  text(ctx, 'More', cx + gw, hy + 146, `500 20px ${BODY}`, C.muted, { align: 'right' });
  ctx.restore();
}

/** The build-in at FPS as JPEG blobs, ending on the final still (export holds it). */
export async function renderPlayerFrames(pl) {
  await fontsReady();
  const img = await loadPhoto(pl);
  const n = Math.ceil(BUILD * FPS) + 1;
  const blobs = [];
  // A few frames at a time: the browser encodes them in parallel while memory stays small.
  for (let f0 = 0; f0 < n; f0 += 6) {
    const batch = Array.from({ length: Math.min(6, n - f0) }, (_, k) => {
      const [cv, ctx] = canvas();
      drawPlayerCard(ctx, pl, img, Math.min(BUILD, (f0 + k) / FPS));
      return new Promise((ok) => cv.toBlob(ok, 'image/jpeg', 0.92));
    });
    blobs.push(...await Promise.all(batch));
  }
  return blobs;
}

/** Render the frames and store them on the server for playlist `pl`'s export. */
export async function uploadPlayerFrames(pl) {
  const blobs = await renderPlayerFrames(pl);
  const q = new URLSearchParams({ fps: FPS, sizes: blobs.map((b) => b.size).join(',') });
  const r = await fetch(`/api/playlists/${pl.id}/card_frames?${q}`, { method: 'POST', body: new Blob(blobs) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || 'Saving the player card failed');
}
