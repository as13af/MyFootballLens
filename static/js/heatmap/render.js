// Draws one frame of a heatmap clip at time t. Deterministic: preview and export call the same function, so the
// file matches the page frame for frame. With background=false the frame is transparent (for overlays).
import { CMAPS, N, binGrid, blurGrid, colorize, gridMax } from '../heatfield.js';
import { GROUPS, scoreLine, statStrip } from './data.js';
import { clamp01, easeOut, glowAt, prog, smooth, sweepAt } from './timeline.js';

export const ASPECTS = {
  '16x9': { w: 1920, h: 1080, vertical: false, label: '16:9' },
  '1x1': { w: 1080, h: 1080, vertical: false, label: '1:1' },
  '9x16': { w: 1080, h: 1920, vertical: true, label: '9:16' },
  '4x5': { w: 1080, h: 1350, vertical: true, label: '4:5' },
};

let FONTS = { heading: 'Inter, sans-serif', body: 'Inter, "Segoe UI", sans-serif' };
export const setFonts = (f) => { FONTS = { ...FONTS, ...f }; };

// ---------------- layout ----------------
/** Where the pitch and the text bands go for an aspect. */
export function layout(aspect, s) {
  const A = ASPECTS[aspect] || ASPECTS['16x9'];
  const { w, h, vertical } = A;
  const u = Math.min(w, h) / 1080;
  const top = s.layers.title ? (vertical ? 230 : 150) * u : 50 * u;
  const bottom = s.layers.stats ? (vertical ? 190 : 140) * u : 50 * u;
  const side = (vertical ? 60 : 70) * u;
  const aw = w - 2 * side, ah = h - top - bottom;
  const ratio = vertical ? 68 / 105 : 105 / 68;   // pitch width / height on screen
  let pw = Math.min(aw, ah * ratio), ph = pw / ratio;
  const x0 = (w - pw) / 2, y0 = top + (ah - ph) / 2;
  return { w, h, u, vertical, top, bottom, x0, y0, pw, ph };
}

/** Pitch coordinates (attacking-right frame, 0–100) → canvas pixels, honouring flip / mirror / vertical. */
export function mapper(L, s) {
  return (X, Y) => {
    let x = X, y = Y;
    if (s.flip) { x = 100 - x; y = 100 - y; }
    if (s.mirrorY) y = 100 - y;
    return L.vertical
      ? [L.x0 + (1 - y / 100) * L.pw, L.y0 + (1 - x / 100) * L.ph]
      : [L.x0 + (x / 100) * L.pw, L.y0 + (1 - y / 100) * L.ph];
  };
}

// ---------------- heat ----------------
const peakCache = new Map();
function finalPeak(md, sigma) {
  const key = `${sigma}|${md.heat.length}|${md.heat[0]?.join()}`;
  if (!peakCache.has(key)) peakCache.set(key, gridMax(blurGrid(binGrid(md.heat), sigma)));
  return peakCache.get(key);
}

let last = { key: null, cv: null };
const FEATHER = 14;
/** The heat image (100×100, row 0 = y 100, column 0 = x 0, in the attacking-right frame) at sweep progress p. */
function heatAt(md, s, p, glow) {
  const key = `${md.heat.length}|${md.heat[0]?.join()}|${p.toFixed(4)}|${s.sigma}|${s.gain}|${s.cutoff}|${s.opacity}|${s.cmap}|${glow.toFixed(3)}|${s.glow}`;
  if (last.key === key) return last.cv;
  const front = -FEATHER + p * (100 + 2 * FEATHER);
  const pts = p >= 1 ? md.heat : md.heat.map(([x, y, n]) => [x, y, n * smooth((front - x) / FEATHER)]);
  const grid = blurGrid(binGrid(pts), s.sigma);
  const lo = Math.max(0, Math.min(0.5, s.cutoff));
  const cv = colorize(grid, {
    vmax: finalPeak(md, s.sigma), cmap: CMAPS[s.cmap] || CMAPS.scout, lo, hi: Math.min(0.95, lo * 4 + 0.02),
    peak: s.opacity, gain: s.gain * (1 + 0.12 * s.glow * glow),
  });
  last = { key, cv };
  return cv;
}

function drawHeat(ctx, L, s, img, glow) {
  const place = () => {
    // grid frame → screen: flip = 180°, mirrorY = vertical mirror, then rotate for the tall formats
    const fx = s.flip, fy = s.flip !== s.mirrorY;
    if (L.vertical) {
      ctx.translate(L.x0, L.y0 + L.ph);
      ctx.rotate(-Math.PI / 2);
      if (fx) { ctx.translate(L.ph, 0); ctx.scale(-1, 1); }
      if (fy) { ctx.translate(0, L.pw); ctx.scale(1, -1); }
      return [L.ph, L.pw];
    }
    ctx.translate(L.x0, L.y0);
    if (fx) { ctx.translate(L.pw, 0); ctx.scale(-1, 1); }
    if (fy) { ctx.translate(0, L.ph); ctx.scale(1, -1); }
    return [L.pw, L.ph];
  };
  const cell = (L.vertical ? L.ph : L.pw) / N;
  ctx.save();
  const [w, h] = place();
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.filter = `blur(${(cell * 0.45).toFixed(2)}px)`;   // soften bilinear creases of the 100×100 grid
  ctx.drawImage(img, 0, 0, w, h);
  if (glow > 0 && s.glow > 0) {   // bloom that breathes during the hold
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = Math.min(1, 0.3 * s.glow * glow);
    ctx.filter = `blur(${(cell * 2.2).toFixed(2)}px)`;
    ctx.drawImage(img, 0, 0, w, h);
  }
  ctx.restore();
}

// ---------------- pitch ----------------
function drawPitch(ctx, L, s, at, alpha) {
  if (alpha <= 0) return;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = s.line; ctx.fillStyle = s.line;
  ctx.lineWidth = Math.max(1.5, 2.6 * L.u);
  ctx.lineJoin = 'round';
  const poly = (pts, close = false) => {
    ctx.beginPath();
    pts.forEach(([X, Y], i) => { const [x, y] = at(X, Y); if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
    if (close) ctx.closePath();
    ctx.stroke();
  };
  const rect = (x1, y1, x2, y2) => poly([[x1, y1], [x2, y1], [x2, y2], [x1, y2]], true);
  const arc = (cx, cy, from, to, keep = () => true) => {   // 9.15 m circle in Opta units
    const pts = [];
    for (let i = 0; i <= 96; i++) {
      const a = from + ((to - from) * i) / 96;
      const p = [cx + (9.15 * Math.cos(a) * 100) / 105, cy + (9.15 * Math.sin(a) * 100) / 68];
      if (keep(p)) pts.push(p); else if (pts.length > 1) { poly(pts); pts.length = 0; } else pts.length = 0;
    }
    if (pts.length > 1) poly(pts);
  };
  rect(0, 0, 100, 100);
  poly([[50, 0], [50, 100]]);
  arc(50, 50, 0, Math.PI * 2);
  for (const [g, d] of [[0, 1], [100, -1]]) {
    rect(g, 21.1, g + 17 * d, 78.9);
    rect(g, 36.8, g + 5.8 * d, 63.2);
    rect(g, 45.2, g - 1.9 * d, 54.8);   // goal
    const spot = g + 11.5 * d;
    arc(spot, 50, 0, Math.PI * 2, ([X]) => (d > 0 ? X > g + 17 : X < g - 17));
    const [sx, sy] = at(spot, 50);
    ctx.beginPath(); ctx.arc(sx, sy, 3.2 * L.u, 0, Math.PI * 2); ctx.fill();
  }
  const [cx, cy] = at(50, 50);
  ctx.beginPath(); ctx.arc(cx, cy, 3.2 * L.u, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
}

// ---------------- markers ----------------
function arrowHead(ctx, x1, y1, x2, y2, size) {
  const a = Math.atan2(y2 - y1, x2 - x1);
  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(x2 - size * Math.cos(a - 0.45), y2 - size * Math.sin(a - 0.45));
  ctx.lineTo(x2 - size * Math.cos(a + 0.45), y2 - size * Math.sin(a + 0.45));
  ctx.closePath(); ctx.fill();
}

function shape(ctx, kind, x, y, r) {
  ctx.beginPath();
  switch (kind) {
    case 'square': ctx.rect(x - r * 0.85, y - r * 0.85, r * 1.7, r * 1.7); break;
    case 'diamond': ctx.moveTo(x, y - r * 1.15); ctx.lineTo(x + r * 1.15, y); ctx.lineTo(x, y + r * 1.15); ctx.lineTo(x - r * 1.15, y); ctx.closePath(); break;
    case 'triangle': ctx.moveTo(x, y - r * 1.15); ctx.lineTo(x + r, y + r * 0.75); ctx.lineTo(x - r, y + r * 0.75); ctx.closePath(); break;
    case 'pentagon':
      for (let i = 0; i < 5; i++) { const a = -Math.PI / 2 + (i * 2 * Math.PI) / 5; ctx.lineTo(x + r * Math.cos(a), y + r * Math.sin(a)); }
      ctx.closePath(); break;
    default: ctx.arc(x, y, r, 0, Math.PI * 2);
  }
}

function crossMark(ctx, x, y, r) {
  ctx.beginPath();
  ctx.moveTo(x - r, y - r); ctx.lineTo(x + r, y + r);
  ctx.moveTo(x + r, y - r); ctx.lineTo(x - r, y + r);
  ctx.stroke();
}

const backOut = (v) => { const c = 1.70158; const x = clamp01(v) - 1; return 1 + (c + 1) * x ** 3 + c * x ** 2; };

function drawEvent(ctx, L, at, ev, t, pulse) {
  const { e } = ev;
  const q = prog(t, ev.t, ev.d);
  if (q <= 0) return;
  const u = L.u;
  const [x1, y1] = at(e.from.x, e.from.y);
  ctx.save();
  ctx.lineCap = 'round';
  if (e.group === 'shot') {
    const r = (9 + Math.sqrt(e.xg ?? 0.05) * 42) * u;
    if (e.to) {
      const [x2, y2] = at(e.to.x, e.to.y);
      ctx.globalAlpha = 0.6;
      ctx.strokeStyle = e.color; ctx.lineWidth = 2.4 * u; ctx.setLineDash([6 * u, 7 * u]);
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x1 + (x2 - x1) * q, y1 + (y2 - y1) * q); ctx.stroke();
      ctx.setLineDash([]);
    }
    const k = backOut(prog(t, ev.t, Math.min(0.35, ev.d), (v) => v));
    ctx.globalAlpha = 1;
    ctx.fillStyle = e.type === 'goal' ? e.color : `${e.color}55`;
    ctx.strokeStyle = e.color; ctx.lineWidth = 3.2 * u;
    ctx.beginPath(); ctx.arc(x1, y1, r * k, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  } else if (e.to && (e.group === 'pass' || e.group === 'carry')) {
    const [x2, y2] = at(e.to.x, e.to.y);
    const xe = x1 + (x2 - x1) * q, ye = y1 + (y2 - y1) * q;
    ctx.globalAlpha = e.key ? 1 : e.ok == null ? 0.6 : 0.82;
    ctx.strokeStyle = e.color; ctx.fillStyle = e.color;
    ctx.lineWidth = (e.key ? 4.6 : e.group === 'carry' ? 3 : 2.6) * u;
    if (e.group === 'carry' || e.ok === false) ctx.setLineDash([9 * u, 8 * u]);
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(xe, ye); ctx.stroke();
    ctx.setLineDash([]);
    if (Math.hypot(xe - x1, ye - y1) > 6 * u) arrowHead(ctx, x1, y1, xe, ye, (e.key ? 17 : 13) * u);
    ctx.globalAlpha *= 0.9;
    ctx.beginPath(); ctx.arc(x1, y1, (e.key ? 5 : 3.4) * u, 0, Math.PI * 2); ctx.fill();
  } else {
    const k = backOut(q);
    const r = (e.key ? 12 : 10) * u * k;
    ctx.globalAlpha = 1;
    ctx.fillStyle = e.color; ctx.strokeStyle = e.color; ctx.lineWidth = 3.4 * u;
    if (e.shape === 'cross') crossMark(ctx, x1, y1, r * 0.85);
    else if (e.group === 'pass') { ctx.lineWidth = 3.4 * u; shape(ctx, 'circle', x1, y1, r); ctx.stroke(); }
    else {
      shape(ctx, e.shape || 'circle', x1, y1, r); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.9)'; ctx.lineWidth = 1.6 * u; ctx.stroke();
    }
  }
  // key moments: a ring that expands once when they appear, and again with the glow during the hold
  if (e.key) {
    const rings = [[t - ev.t, 1]];
    if (pulse != null) rings.push([pulse, 0.6]);
    for (const [a, strength] of rings) {
      if (a < 0 || a > 1) continue;
      ctx.globalAlpha = (1 - a) * strength;
      ctx.strokeStyle = e.color; ctx.lineWidth = 3 * u;
      ctx.beginPath(); ctx.arc(x1, y1, (14 + 58 * easeOut(a)) * u, 0, Math.PI * 2); ctx.stroke();
    }
  }
  ctx.restore();
}

// ---------------- text ----------------
function roundRect(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); }

function chip(ctx, L, text, x, y, color, alpha, { size = 30, align = 'center' } = {}) {
  if (alpha <= 0) return;
  const u = L.u;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.font = `700 ${size * u}px ${FONTS.body}`;
  const tw = ctx.measureText(text).width, pad = 16 * u, dot = 12 * u, h = size * u * 1.7;
  const w = tw + pad * 2 + dot + 10 * u;
  let left = align === 'center' ? x - w / 2 : x;
  left = Math.max(12 * u, Math.min(L.w - w - 12 * u, left));
  const top = Math.max(12 * u, Math.min(L.h - h - 12 * u, y - h / 2));
  ctx.fillStyle = 'rgba(8,4,24,.86)';
  roundRect(ctx, left, top, w, h, h / 2); ctx.fill();
  ctx.strokeStyle = color; ctx.lineWidth = 2.4 * u; ctx.stroke();
  ctx.fillStyle = color;
  ctx.beginPath(); ctx.arc(left + pad + dot / 2, top + h / 2, dot / 2, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#fff'; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  ctx.fillText(text, left + pad + dot + 10 * u, top + h / 2 + 1 * u);
  ctx.restore();
}

function fitFont(ctx, text, weight, size, family, maxW) {
  let s = size;
  ctx.font = `${weight} ${s}px ${family}`;
  while (s > 10 && ctx.measureText(text).width > maxW) { s *= 0.94; ctx.font = `${weight} ${s}px ${family}`; }
  return s;
}

function drawTitle(ctx, L, md, t, p) {
  const u = L.u, k = prog(t, 0, Math.max(0.25, p.intro));
  if (k <= 0) return;
  ctx.save();
  ctx.globalAlpha = k;
  ctx.translate(0, (1 - k) * 24 * u);
  ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic'; ctx.fillStyle = '#fff';
  const name = md.player.name + (md.player.number ? `  #${md.player.number}` : '');
  const big = L.vertical ? 76 : 60;
  const y1 = L.vertical ? 105 * u : 72 * u;
  fitFont(ctx, name, 800, big * u, FONTS.heading, L.w - 120 * u);
  ctx.fillText(name, L.w / 2, y1);
  const sub = [scoreLine(md.match), md.match.competition, md.match.date].filter(Boolean).join('  ·  ');
  ctx.fillStyle = 'rgba(225,220,245,.85)';
  fitFont(ctx, sub, 500, (L.vertical ? 32 : 28) * u, FONTS.body, L.w - 120 * u);
  ctx.fillText(sub, L.w / 2, y1 + (L.vertical ? 58 : 46) * u);
  ctx.restore();
}

function drawStats(ctx, L, md, t, p) {
  const items = statStrip(md);
  if (!items.length) return;
  const u = L.u;
  const top = L.h - L.bottom + (L.vertical ? 40 : 28) * u;
  const n = items.length, gap = 10 * u;
  const cw = Math.min(250 * u, (L.w - 100 * u - gap * (n - 1)) / n);
  const total = n * cw + (n - 1) * gap;
  let x = (L.w - total) / 2;
  ctx.save();
  ctx.textAlign = 'center';
  items.forEach(([label, value], i) => {
    const k = prog(t, 0.08 + i * 0.05, Math.max(0.25, p.intro));
    if (k > 0) {
      ctx.globalAlpha = k;
      const y = top + (1 - k) * 18 * u;
      ctx.fillStyle = 'rgba(255,255,255,.07)';
      roundRect(ctx, x, y, cw, 98 * u, 10 * u); ctx.fill();
      ctx.fillStyle = '#fff';
      fitFont(ctx, value, 800, 42 * u, FONTS.heading, cw - 16 * u);
      ctx.fillText(value, x + cw / 2, y + 50 * u);
      ctx.fillStyle = 'rgba(225,220,245,.75)';
      fitFont(ctx, label.toUpperCase(), 600, 17 * u, FONTS.body, cw - 14 * u);
      ctx.fillText(label.toUpperCase(), x + cw / 2, y + 80 * u);
    }
    x += cw + gap;
  });
  ctx.restore();
}

function drawZones(ctx, L, s, md, at, t, p) {
  const k = prog(t, p.zones[0], Math.max(0.2, p.zones[1] - p.zones[0]));
  if (k <= 0) return;
  const u = L.u;
  ctx.save();
  // dividers
  ctx.globalAlpha = 0.4 * k;
  ctx.strokeStyle = s.line; ctx.lineWidth = 1.8 * u; ctx.setLineDash([10 * u, 10 * u]);
  for (const v of [100 / 3, 200 / 3]) {
    let [a, b] = [at(v, 0), at(v, 100)];
    ctx.beginPath(); ctx.moveTo(...a); ctx.lineTo(...b); ctx.stroke();
    [a, b] = [at(0, v), at(100, v)];
    ctx.beginPath(); ctx.moveTo(...a); ctx.lineTo(...b); ctx.stroke();
  }
  ctx.setLineDash([]);
  const label = (X, Y, pct, name) => {
    const [x, y] = at(X, Y);
    const big = `${Math.round(pct * k)}%`;
    ctx.globalAlpha = k;
    ctx.font = `800 ${34 * u}px ${FONTS.heading}`;
    const w1 = ctx.measureText(big).width;
    ctx.font = `600 ${15 * u}px ${FONTS.body}`;
    const w2 = ctx.measureText(name).width;
    const w = Math.max(w1, w2) + 22 * u, h = 64 * u;
    ctx.fillStyle = 'rgba(8,4,24,.72)';
    roundRect(ctx, x - w / 2, y - h / 2, w, h, 8 * u); ctx.fill();
    ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#fff'; ctx.font = `800 ${34 * u}px ${FONTS.heading}`;
    ctx.fillText(big, x, y + 8 * u);
    ctx.fillStyle = 'rgba(225,220,245,.8)'; ctx.font = `600 ${15 * u}px ${FONTS.body}`;
    ctx.fillText(name, x, y + 26 * u);
  };
  const { thirds, channels } = md.zones;
  ['OWN THIRD', 'MIDDLE THIRD', 'FINAL THIRD'].forEach((n, i) => label(100 / 6 + (i * 100) / 3, 8, thirds[i], n));
  ['LEFT', 'CENTRE', 'RIGHT'].forEach((n, i) => label(6.5, 100 - 100 / 6 - (i * 100) / 3, channels[i], n));
  ctx.restore();
}

function groupText(md, run) {
  const g = run.group;
  if (g === 'all') return `Actions · ${run.n}`;
  const evs = md.events.filter((e) => e.group === g);
  const ok = evs.filter((e) => e.ok === true).length;
  const name = Object.fromEntries(GROUPS)[g];
  if (g === 'pass') return `${name} · ${ok}/${evs.length} completed`;
  if (g === 'dribble') return `${name} · ${ok}/${evs.length} won`;
  if (g === 'shot') {
    const xg = evs.reduce((a, e) => a + (e.xg || 0), 0);
    return `${name} · ${evs.length}${xg ? ` · xG ${xg.toFixed(2)}` : ''}`;
  }
  return `${name} · ${evs.length}`;
}

// ---------------- frame ----------------
/**
 * Draw the frame at time t. `opts.background` = fill with the pitch colour (preview, PNG of the full clip);
 * `opts.lines` = pitch markings. Returns nothing; the canvas must already be the aspect's size.
 */
export function renderFrame(ctx, md, s, p, aspect, t, { background = true, lines = true } = {}) {
  const L = layout(aspect, s);
  const at = mapper(L, s);
  ctx.save();
  ctx.clearRect(0, 0, L.w, L.h);
  if (background) { ctx.fillStyle = s.bg; ctx.fillRect(0, 0, L.w, L.h); }
  if (md) {
    const glow = glowAt(p, t);
    if (md.heat.length) drawHeat(ctx, L, s, heatAt(md, s, sweepAt(p, t, s), glow), glow);
    if (lines && s.layers.lines) drawPitch(ctx, L, s, at, s.lineAlpha * prog(t, 0, Math.max(0.3, p.intro * 1.4)));
    if (s.layers.zones && md.zones.total) drawZones(ctx, L, s, md, at, t, p);
    const pulse = t >= p.active ? ((t - p.active) % 1.6) / 1.0 : null;
    for (const ev of p.events) drawEvent(ctx, L, at, ev, t, pulse);
    if (s.layers.captions) {
      // what is being replayed, top-left of the pitch: one label at a time, gone once the replay ends
      const g = [...p.groups].reverse().find((x) => x.t <= t);
      if (g) {
        const a = Math.min(g === p.groups[0] ? prog(t, g.t, 0.2) : 1, 1 - prog(t, p.replay[1], 0.3));
        chip(ctx, L, groupText(md, g), L.x0 + 14 * L.u, L.y0 + 40 * L.u, '#ffffff', a, { size: 22, align: 'left' });
      }
      for (const ev of p.events) {
        if (!ev.cap || t < ev.t) continue;
        const a = Math.min(prog(t, ev.t, 0.15), 1 - prog(t, ev.t + ev.cap - 0.25, 0.25));
        const [x, y] = at(ev.e.from.x, ev.e.from.y);
        chip(ctx, L, ev.e.caption, x, y - 62 * L.u, ev.e.color, a);
      }
    }
    if (s.layers.title) drawTitle(ctx, L, md, t, p);
    if (s.layers.stats) drawStats(ctx, L, md, t, p);
  } else if (lines && s.layers.lines) {
    drawPitch(ctx, L, s, at, s.lineAlpha);
  }
  ctx.restore();
}
