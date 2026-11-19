// Telestration: draw on a paused frame. Shapes are stored in normalised (0–1) video coordinates
// and also rendered to a PNG at the video's resolution so ffmpeg can burn them into exports.
import { api } from './api.js';
import { S, on, emit, tagById, teamName, playerById, playerLabel, playerName, drawingShown, ownerOf, ownerFields, tagOwner } from './state.js';
import { video, hasVideo, onTick } from './player.js';
import { $, $$, esc, fitCanvas, toast, errToast, hexBox } from './ui.js';
import { brandFamilies, textFace } from './brand.js';
import { keyMomentOf, makeKeyMoment } from './keymoments.js';
import {
  CURVED, kindOf, LOOPS, LOOP_NAMES, ALL_LOOPS, SETTLE, SPEED, STRENGTH, COUNTS, motionOf, timeline, animLength,
  isAnimated, loopsForever, exportPlan, revealSteps, mixHex, introName, introsFor, autoIntro,
  KEY_TOL, EASES, hasKeys, poseAt, setKey, removeKey, retimeKey, keyIndex, keyBefore,
} from './motion.js';

const canvas = $('#drawCanvas'), wrap = $('#videoWrap'), bar = $('#drawBar'), pop = $('#textPop'), panel = $('#motionPanel');
const BASE_COLORS = ['#ffe14d', '#ffffff', '#ff4d4f', '#3b82f6', '#22c55e', '#f97316', '#111111'];
// Custom look: white first (the default colour), then black, then the rest.
const MONO_COLORS = ['#ffffff', '#111111', ...BASE_COLORS.filter((c) => c !== '#ffffff' && c !== '#111111')];
let COLORS = BASE_COLORS;
let active = false, tool = 'arrow', color = COLORS[0];
let both = false;        // ↔: the next arrows and runs get a head at both ends
const headed = (type) => ['arrow', 'dash'].includes(kindOf({ type }));
let shapes = [], cur = null, editing = null, shown = null, shownShapes = [], holdTimer = 0;
let sel = null;          // index of the selected shape (Select tool, or the shape just drawn)
let justDrawn = null;    // the shape just finished: it stays selected, and changes to it carry over to the next shapes
let drag = null;         // { kind: 'move' | 'pt', ... }
let hist = [];           // undo snapshots of `shapes`
let session = 0;         // counts draw-mode openings: a save that finishes after the editor moved on leaves it open
let textEdit = null;     // { shape, index (null = new), before }
// New text always starts in the original font; `font` on a shape = a family from the fonts folder.
const textDefaults = { size: 30, wrap: 0.4, align: 'left', bold: true, italic: false, bg: 'dark' };
// The drawing being edited freezes at T0; stepping the playhead past it edits live shapes' keyframes.
let T0 = 0, previewing = null;   // previewing = { back: playhead to return to, phase: 'hold' | 'play' }

/** Preset swatches, then a custom colour (the native picker, shown as one more swatch) and a HEX box. */
function swatches(key, cur) {
  const custom = !COLORS.includes(cur);
  return presets(key, cur)
    + `<label class="swatch-pick ${custom ? 'active' : ''}" style="--cur:${esc(cur)}" title="Custom colour"><span></span><input type="color" data-pick="${key}" value="${esc(cur)}"></label>`
    + `<input class="swatch-hex mono" data-hex="${key}" value="${esc(cur)}" maxlength="7" spellcheck="false" title="HEX colour, e.g. #ffcc00 or #fc0">`;
}
const presets = (key, cur) => COLORS.map((c) => `<button data-${key}="${c}" title="${c}" class="${c === cur ? 'active' : ''}"><span style="background:${c}"></span></button>`).join('');
$('#drawColors').innerHTML = swatches('c', COLORS[0]);

/** Follow the look (swatch order and default colour); the brand fonts have loaded by now, so redraw text in them. */
function applyLook(lk) {
  const was = COLORS[0];
  COLORS = lk === 'custom' ? MONO_COLORS : BASE_COLORS;
  if (color === was) color = COLORS[0];
  const root = $('#drawColors');
  $$('[data-c]', root).forEach((b) => b.remove());
  $('.swatch-pick', root).insertAdjacentHTML('beforebegin', presets('c', color));
  syncSwatches(root, 'c', color);
  $('#tpFontRow').hidden = !brandFamilies().length;
  redraw();
}
on('look', applyLook);

function videoRect() {
  const W = wrap.clientWidth, H = wrap.clientHeight;
  const vw = video.videoWidth || 16, vh = video.videoHeight || 9;
  const s = Math.min(W / vw, H / vh);
  return { x: (W - vw * s) / 2, y: (H - vh * s) / 2, w: vw * s, h: vh * s };
}

function layout() {
  const r = videoRect();
  canvas.style.left = r.x + 'px';
  canvas.style.top = r.y + 'px';
  fitCanvas(canvas, r.w, r.h);
  redraw();
}

// ---------- geometry ----------
/** Quadratic control point so the curve from a to b passes exactly through m. */
function controlThrough(a, m, b) {
  const d0 = Math.hypot(m[0] - a[0], m[1] - a[1]), d1 = Math.hypot(b[0] - m[0], b[1] - m[1]);
  const t = Math.min(0.8, Math.max(0.2, d0 + d1 ? d0 / (d0 + d1) : 0.5)), u = 1 - t;
  return [(m[0] - u * u * a[0] - t * t * b[0]) / (2 * u * t), (m[1] - u * u * a[1] - t * t * b[1]) / (2 * u * t)];
}
const quad = (a, c, b, t) => { const u = 1 - t; return [u * u * a[0] + 2 * u * t * c[0] + t * t * b[0], u * u * a[1] + 2 * u * t * c[1] + t * t * b[1]]; };

/** Pixel polyline of an arrow/line shape (straight or curved). */
function linePoints(sh, P) {
  if (!CURVED[sh.type] || P.length < 3) return [P[0], P[P.length - 1]];
  const [a, m, b] = P;
  const c = controlThrough(a, m, b);
  const out = [];
  for (let k = 0; k <= 48; k++) out.push(quad(a, c, b, k / 48));
  return out;
}

/** First `f` (0–1) of a polyline by length — used to "draw on" lines and arrows. */
function partial(pts, f) {
  if (f >= 1 || pts.length < 2) return pts;
  const seg = [];
  let total = 0;
  for (let i = 1; i < pts.length; i++) total += seg[i - 1] = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  let left = total * Math.max(0, f);
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    if (left >= seg[i - 1]) { out.push(pts[i]); left -= seg[i - 1]; continue; }
    const k = seg[i - 1] ? left / seg[i - 1] : 0;
    out.push([pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * k, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * k]);
    break;
  }
  if (out.length < 2) out.push(pts[0]);
  return out;
}
const pathLen = (pts) => pts.reduce((s, p, i) => (i ? s + Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) : 0), 0);

/** Draw a polyline with an optional arrowhead at its end, and with `tail` one at its start too (↔); the shaft
 *  stops short of each head so the tips stay sharp. */
function strokeArrow(ctx, pts, lw, { dashed, head, tail = false, dashOffset = 0 }) {
  const n = pts.length, tip = pts[n - 1], base = pts[0];
  tail = head && tail;
  // a line that is still drawing on gets smaller heads; two heads share its length
  const hl = head ? Math.min(lw * 3.4, pathLen(pts) / (tail ? 2 : 1)) : 0;
  // direction of each end of the path, measured over roughly one head length
  let k = n - 2;
  while (k > 0 && Math.hypot(tip[0] - pts[k][0], tip[1] - pts[k][1]) < Math.max(hl, 2)) k--;
  const ang = Math.atan2(tip[1] - pts[k][1], tip[0] - pts[k][0]);
  let j = 1;
  while (j < n - 1 && Math.hypot(base[0] - pts[j][0], base[1] - pts[j][1]) < Math.max(hl, 2)) j++;
  const ang0 = Math.atan2(base[1] - pts[j][1], base[0] - pts[j][0]);
  const near = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < hl * 0.6;
  if (dashed) { ctx.setLineDash([lw * 2.6, lw * 2]); ctx.lineDashOffset = dashOffset; }
  ctx.beginPath();
  if (tail) ctx.moveTo(base[0] - Math.cos(ang0) * hl * 0.6, base[1] - Math.sin(ang0) * hl * 0.6);
  else ctx.moveTo(base[0], base[1]);
  for (let i = 1; i < n - 1; i++) {
    if (tail && near(base, pts[i])) continue;
    if (head && near(tip, pts[i])) break;
    ctx.lineTo(pts[i][0], pts[i][1]);
  }
  if (head) ctx.lineTo(tip[0] - Math.cos(ang) * hl * 0.6, tip[1] - Math.sin(ang) * hl * 0.6);
  else ctx.lineTo(tip[0], tip[1]);
  ctx.stroke();
  ctx.setLineDash([]);
  const arrowHead = ([x, y], a) => {
    ctx.beginPath(); ctx.moveTo(x, y);
    ctx.lineTo(x - hl * Math.cos(a - 0.42), y - hl * Math.sin(a - 0.42));
    ctx.lineTo(x - hl * Math.cos(a + 0.42), y - hl * Math.sin(a + 0.42));
    ctx.closePath(); ctx.fill();
  };
  if (head) arrowHead(tip, ang);
  if (tail) arrowHead(base, ang0);
}

/** Break one paragraph into lines no wider than maxW, at spaces (a single over-long word stays whole). */
function wrapLine(ctx, para, maxW) {
  if (ctx.measureText(para).width <= maxW) return [para];
  const out = [];
  let cur = '';
  for (const word of para.split(/\s+/).filter(Boolean)) {
    const next = cur ? `${cur} ${word}` : word;
    if (cur && ctx.measureText(next).width > maxW) { out.push(cur); cur = word; } else cur = next;
  }
  out.push(cur);
  return out;
}

/**
 * Text block layout in pixels. The anchor (pts[0]) is the block's left edge; alignment aligns the lines inside.
 * `sh.wrap` = widest line as a share of the frame width; lines also stop at the frame's right edge.
 * Text without `wrap` (drawn before wrapping existed) keeps only its own line breaks.
 */
function textLayout(ctx, sh, w, h) {
  const s = h / 720;
  const legacy = !sh.align;   // drawings saved before text options existed
  const fs = (sh.size ?? 30 * (sh.w || 5) / 5) * s;
  const face = textFace(sh.font, sh.bold !== false, sh.italic);
  ctx.font = `${face.italic ? 'italic ' : ''}${face.weight} ${fs}px ${face.stack}`;
  const lh = fs * 1.22, pad = fs * 0.38;
  const left = sh.pts[0][0] * w;
  const maxW = sh.wrap ? Math.max(fs * 3, Math.min(sh.wrap * w, w - left - pad * 2)) : Infinity;
  const lines = String(sh.text || '').split('\n').flatMap((para) => wrapLine(ctx, para, maxW));
  const widths = lines.map((l) => ctx.measureText(l).width);
  const bw = Math.max(1, ...widths);
  const top = legacy ? sh.pts[0][1] * h - fs * 0.85 : sh.pts[0][1] * h;
  return { fs, lines, widths, bw, lh, pad, left, top, box: { x: left - pad, y: top - pad * 0.7, w: bw + pad * 2, h: lines.length * lh + pad * 1.2 } };
}

function luminance(hex) {
  const n = parseInt((hex || '#000000').slice(1), 16);
  return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
}

// ---------- motion ----------
// The animation model (intros, loops, speed, strength, count, timing) is in motion.js.
// Loops follow the clock (phase = t / period), so an export can render the intro once and then repeat
// one common cycle seamlessly for the rest of the hold.
export { motionOf, isAnimated };

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const easeOut = (v) => 1 - (1 - v) ** 3;
const easeOutBack = (v) => 1 + 2.2 * (v - 1) ** 3 + 1.2 * (v - 1) ** 2;   // overshoots a little, then settles
const STILL = { intro: 'draw', pr: 1, raw: 1, ph: 0, pulse: 0, flow: 0, flowing: false, flowReps: 2, ripple: 0, strength: 1, alpha: 1 };

// ---------- rendering (shared by screen, PNG, thumbnails) ----------
/**
 * `t` = seconds since the drawing appeared; leave it out for the still, fully drawn look (thumbnails).
 * `starts` (optional) overrides when each shape appears (step-by-step reveal; Infinity = not yet).
 * `poseT` (live shapes): seconds since the video resumed after the freeze, for keyframed shapes; null = first key.
 * `only(sh)` (optional): draw just these shapes; the rest still count for the timing (stagger order).
 */
export function renderShapes(ctx, list, w, h, t, starts = null, poseT = null, only = null) {
  const s = h / 720;
  const src = list;
  if (poseT != null) list = list.map((sh) => poseAt(sh, poseT));
  if (t == null) { list.forEach((sh, i) => { if (!only || only(src[i])) drawShape(ctx, sh, w, h, s, STILL); }); return; }
  const tl = timeline(list, starts);
  list.forEach((sh, i) => {
    if (only && !only(src[i])) return;
    const x = tl[i], m = x.m;
    if (!(t >= x.start)) return;   // not shown yet
    const raw = x.dur ? clamp01((t - x.start) / x.dur) : 1;
    if (raw <= 0) return;   // nothing to draw yet (a zero-length dashed stroke also upsets the canvas for later frames)
    let amp = 0;   // loop strength: eases in after the intro, and out after the last of a finite number of cycles
    if (m.loop !== 'none') {
      amp = clamp01((t - x.loopStart) / SETTLE);
      if (t > x.loopEnd) amp *= clamp01((x.loopEnd + SETTLE - t) / SETTLE);
    }
    const ph = (t % x.period) / x.period;   // loop phase, 0–1 (t ≥ 0; same arithmetic as v1, so old drawings match exactly)
    const breathe = 0.5 - 0.5 * Math.cos(ph * Math.PI * 2);   // 0 → 1 → 0 over one loop
    const k = m.strength;
    const fx = {
      intro: m.intro, pr: easeOut(raw), raw, ph, strength: k, alpha: 1,
      pulse: m.loop === 'pulse' ? breathe * amp * k : 0,
      flowing: m.loop === 'flow', flow: m.loop === 'flow' ? ph : 0, flowReps: Math.max(1, Math.round(2 * k)),
      ripple: m.loop === 'ripple' ? amp : 0,
    };
    if (m.loop === 'blink') fx.alpha = 1 - Math.min(0.9, 0.6 * k) * breathe * amp;          // soft: fades out and back
    if (m.loop === 'flash' && amp > 0.5 && ph >= 0.5) fx.alpha = 1 - Math.min(1, 0.8 * k);  // hard: off for half a cycle
    const shape = m.loop === 'shift' ? { ...sh, color: mixHex(sh.color, m.color2, breathe * amp * Math.min(1, k)) } : sh;
    drawAnimated(ctx, shape, w, h, s, fx);
  });
}

/** The intro: draw-on grows the shape itself; fade, pop and typewriter show it whole and animate around it. */
function drawAnimated(ctx, sh, w, h, s, fx) {
  if (fx.intro === 'draw' || fx.intro === 'none') { drawShape(ctx, sh, w, h, s, fx); return; }
  const f = { ...fx, pr: 1 };
  if (fx.intro === 'fade') f.alpha *= fx.pr;
  if (fx.intro === 'type') f.chars = Math.ceil(fx.raw * String(sh.text || '').length);
  if (fx.intro !== 'pop' || fx.raw >= 1) { drawShape(ctx, sh, w, h, s, f); return; }
  // pop: grows from its centre with a small overshoot
  f.alpha *= Math.min(1, fx.raw * 2.5);
  const b = bounds(sh, w, h, ctx), cx = b.x + b.w / 2, cy = b.y + b.h / 2, k = 0.3 + 0.7 * easeOutBack(fx.raw);
  ctx.save();
  ctx.translate(cx, cy); ctx.scale(k, k); ctx.translate(-cx, -cy);
  drawShape(ctx, sh, w, h, s, f);
  ctx.restore();
}

/** A soft, breathing glow along a path (the "pulse" loop); `a` = the shape's overall opacity. */
function glow(ctx, path, lw, color, p, a = 1) {
  if (p <= 0.01) return;
  ctx.save();
  ctx.setLineDash([]);
  ctx.globalAlpha = Math.min(0.75, 0.32 * p) * a;
  ctx.strokeStyle = color; ctx.lineWidth = lw * (1.6 + 1.4 * Math.min(p, 1.6));
  ctx.shadowColor = color; ctx.shadowBlur = lw * 3 * Math.min(p, 1.6);
  path(); ctx.stroke();
  ctx.restore();
}

/** Expanding rings that fade out (the "ripple" loop): two rings, half a cycle apart. */
function ripple(ctx, cx, cy, rx, ry, lw, color, fx, a = 1) {
  if (fx.ripple <= 0) return;
  const k = fx.strength ?? 1;
  ctx.save();
  ctx.setLineDash([]); ctx.shadowBlur = 0; ctx.strokeStyle = color;
  for (const off of [0, 0.5]) {
    const q = (fx.ph + off) % 1;
    ctx.globalAlpha = Math.min(1, 0.55 * k) * (1 - q) ** 1.5 * fx.ripple * a;
    ctx.lineWidth = lw * (0.7 - 0.35 * q);
    const grow = 1 + 0.5 * Math.min(2, k) * q;
    ctx.beginPath(); ctx.ellipse(cx, cy, rx * grow, ry * grow, 0, 0, Math.PI * 2); ctx.stroke();
  }
  ctx.restore();
}

function drawShape(ctx, sh, w, h, s, fx) {
  const P = sh.pts.map(([x, y]) => [x * w, y * h]);
  const lw = sh.w * s;
  const { pr } = fx;
  const A = (fx.alpha ?? 1) * (sh.op ?? 1);   // blink / flash / fade / pop opacity × the shape's own opacity
  ctx.save();
  ctx.globalAlpha = A;
  ctx.strokeStyle = ctx.fillStyle = sh.color;
  ctx.lineWidth = lw; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = 4 * s;
  const [a, b] = [P[0], P[P.length - 1]];
  const kind = kindOf(sh);
  switch (kind) {
    case 'arrow': case 'dash': case 'line': case 'free': {
      const full = kind === 'free' ? P : linePoints(sh, P);
      const pts = partial(full, pr);
      glow(ctx, () => { ctx.beginPath(); pts.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); }, lw, sh.color, fx.pulse, A);
      // flow: the dash pattern (2.6 + 2 line widths) moves a whole number of repeats per loop toward the tip
      const dashOffset = -fx.flow * lw * 4.6 * (fx.flowReps || 2);
      if (kind === 'free') {
        if (fx.flowing) { ctx.setLineDash([lw * 2.6, lw * 2]); ctx.lineDashOffset = dashOffset; }
        ctx.beginPath(); pts.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.stroke();
        break;
      }
      strokeArrow(ctx, pts, lw, { dashed: kind === 'dash' || fx.flowing, head: kind !== 'line', tail: !!sh.both, dashOffset });
      break;
    }
    case 'circle': {
      const cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2, rx = Math.abs(b[0] - a[0]) / 2 || 1, ry = Math.abs(b[1] - a[1]) / 2 || 1;
      const ring = () => { ctx.beginPath(); ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2); };
      ripple(ctx, cx, cy, rx, ry, lw, sh.color, fx, A);
      glow(ctx, ring, lw, sh.color, fx.pulse, A);
      ring(); ctx.globalAlpha = 0.18 * pr * A; ctx.fill(); ctx.globalAlpha = A;
      // draw-on: the ring sweeps round from the top
      ctx.beginPath(); ctx.ellipse(cx, cy, rx, ry, 0, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * pr); ctx.stroke();
      break;
    }
    case 'spot': {
      // Player spotlight: ring at the feet + soft beam upwards. Draw-on grows it out of the ground.
      const rx = Math.max(8 * s, Math.abs(b[0] - a[0])), ry = rx * 0.32, beam = rx * 4.2 * pr;
      ripple(ctx, a[0], a[1], rx, ry, lw, sh.color, fx, A);
      ctx.globalAlpha = pr * A;
      ctx.shadowBlur = 0;
      const g = ctx.createLinearGradient(0, a[1] - beam, 0, a[1]);
      g.addColorStop(0, 'rgba(255,255,255,0)'); g.addColorStop(1, hexA(sh.color, 0.38 + 0.12 * Math.min(1, fx.pulse)));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(a[0] - rx * 0.45, a[1] - beam); ctx.lineTo(a[0] + rx * 0.45, a[1] - beam);
      ctx.lineTo(a[0] + rx, a[1]); ctx.ellipse(a[0], a[1], rx, ry, 0, 0, Math.PI); ctx.closePath(); ctx.fill();
      const feet = () => { ctx.beginPath(); ctx.ellipse(a[0], a[1], rx * (0.5 + 0.5 * pr), ry * (0.5 + 0.5 * pr), 0, 0, Math.PI * 2); };
      glow(ctx, feet, lw, sh.color, fx.pulse, A);
      feet(); ctx.fillStyle = hexA(sh.color, 0.3); ctx.fill(); ctx.stroke();
      break;
    }
    case 'rect': {
      // draw-on: the zone opens out from its centre
      const k = 0.85 + 0.15 * pr;
      const cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2, rw = Math.abs(b[0] - a[0]) * k, rh = Math.abs(b[1] - a[1]) * k;
      const x = cx - rw / 2, y = cy - rh / 2;
      glow(ctx, () => { ctx.beginPath(); ctx.rect(x, y, rw, rh); }, lw, sh.color, fx.pulse, A);
      ctx.globalAlpha = 0.22 * pr * A; ctx.fillRect(x, y, rw, rh); ctx.globalAlpha = pr * A;
      ctx.setLineDash([lw * 2, lw * 1.4]); ctx.lineDashOffset = -fx.flow * lw * 3.4 * (fx.flowReps || 2);
      ctx.strokeRect(x, y, rw, rh);
      break;
    }
    case 'text':
      ctx.globalAlpha = pr * A;
      ctx.translate(0, (1 - pr) * 10 * s);   // "Rise": fades in while rising into place
      drawText(ctx, sh, w, h, fx.chars);
      break;
  }
  ctx.restore();
}

/** `chars` (typewriter intro): how many characters to show so far; the box keeps its final size. */
function drawText(ctx, sh, w, h, chars = Infinity) {
  const L = textLayout(ctx, sh, w, h);
  const bg = sh.bg || 'dark';
  ctx.shadowBlur = 0;
  let ink = sh.color;
  if (bg !== 'none') {
    ctx.fillStyle = bg === 'dark' ? 'rgba(0,0,0,.66)' : bg === 'light' ? 'rgba(255,255,255,.9)' : sh.color;
    if (bg === 'color') ink = luminance(sh.color) > 0.6 ? '#111111' : '#ffffff';
    ctx.beginPath(); ctx.roundRect?.(L.box.x, L.box.y, L.box.w, L.box.h, L.fs * 0.25); ctx.fill();
  }
  ctx.textBaseline = 'alphabetic';
  ctx.lineJoin = 'round';
  let left = chars;
  L.lines.forEach((line, i) => {
    if (left <= 0) return;
    const part = line.slice(0, Math.max(0, left));
    left -= line.length + 1;   // + the space or line break the wrap removed
    const x = (sh.align || 'left') === 'left' ? L.left : sh.align === 'center' ? L.left + (L.bw - L.widths[i]) / 2 : L.left + L.bw - L.widths[i];
    const y = L.top + i * L.lh + L.fs * 0.85;
    if (bg === 'none') {   // outline keeps text readable on any background
      ctx.lineWidth = Math.max(2, L.fs * 0.14);
      ctx.strokeStyle = luminance(ink) > 0.5 ? 'rgba(0,0,0,.8)' : 'rgba(255,255,255,.85)';
      ctx.strokeText(part, x, y);
    }
    ctx.fillStyle = ink;
    ctx.fillText(part, x, y);
  });
}

function hexA(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

// ---------- animation clock ----------
// t0 = when the visible drawing "appeared". Draw mode starts it far in the past so shapes are already
// drawn on and only their loops move; Preview resets it to replay the whole animation.
let t0 = 0, raf = 0;
const now = () => performance.now();
const elapsed = () => (now() - t0) / 1000;

// While editing, a shape just drawn or changed plays its intro again on its own (the others stay as they are).
let replays = new WeakMap(), replayUntil = 0;   // shape -> now() when its intro restarted
function replayShape(sh) { replays.set(sh, now()); replayUntil = now() + 4000; }
/** Timeline starts for the shapes being edited: replayed shapes start when they were replayed. */
function editStarts(list) {
  return timeline(list).map((x, i) => {
    const r = i < shapes.length ? replays.get(shapes[i]) : 0;
    return r > t0 ? (r - t0) / 1000 : x.start;
  });
}

/** Show a saved drawing on the video (null hides it); its animation starts from the beginning. */
function show(d) {
  shown = d;
  shownShapes = d ? JSON.parse(d.shapes || '[]') : [];
  t0 = now();
  endReveal();
  redraw();
}

function moving(list) {
  return loopsForever(list) || elapsed() < animLength(list) + (reveal ? reveal.at[reveal.cur] : 0);
}

// ---------- step-by-step reveal (playback of a drawing with `reveal` on) ----------
// The freeze waits: → or a click on the video shows the next step, ← goes back, Space resumes the video.
// A step is one shape of the sequence plus the shapes set "together" with it. Exports use the delays instead.
let reveal = null;   // { steps: step per shape, n, cur, at: [seconds since t0 when each step was shown] }

function startReveal() {
  const steps = revealSteps(shownShapes);
  reveal = { steps, n: Math.max(0, ...steps) + 1, cur: 0, at: [0] };
  document.body.classList.add('revealing');
  toast(reveal.n > 1 ? `Step-by-step: → shows the next part (${reveal.n - 1} more) · ← back · Space continues` : 'Space continues', { timeout: 4000 });
}

function endReveal() {
  if (!reveal) return;
  reveal = null;
  document.body.classList.remove('revealing');
}

export const revealing = () => !!reveal;

/** → / click: next step (true when handled). */
export function revealNext() {
  if (!reveal) return false;
  if (reveal.cur + 1 >= reveal.n) { toast('That was the last part — Space continues', { timeout: 1500 }); return true; }
  reveal.cur += 1;
  reveal.at[reveal.cur] = elapsed();
  redraw();
  return true;
}

export function revealPrev() {
  if (!reveal || reveal.cur === 0) return !!reveal;
  reveal.cur -= 1;
  redraw();
  return true;
}

/** Start times for the shown steps: each step plays its own intro from the moment it was revealed. */
function revealStarts() {
  const tl = timeline(shownShapes);
  const base = [];
  tl.forEach((x, i) => { const st = reveal.steps[i]; base[st] = Math.min(base[st] ?? Infinity, x.start); });
  return tl.map((x, i) => {
    const st = reveal.steps[i];
    return st > reveal.cur ? Infinity : reveal.at[st] + (x.start - base[st]);
  });
}

/** Keep redrawing every frame only while something on screen is actually animating (on the wall clock). */
function kick() {
  const list = active ? (previewing?.phase === 'play' ? [] : shapes) : shown ? shownShapes : [];
  if (raf || !list.length || !(moving(list) || (active && now() < replayUntil))) return;
  raf = requestAnimationFrame(() => { raf = 0; redraw(); });
}

// ---------- live shapes: after the freeze they stay on the playing video and follow the video clock ----------
// A shape with sh.live = { len } keeps moving between its keyframes for `len` seconds once the video resumes
// (u = seconds since then). Freeze-only shapes go when the video resumes. A drawing's saved end_t = when its
// last live shape is gone, so playback and exports can find these "tails".
export const isLiveShape = (sh) => !!sh.live;
export const liveLenOf = (sh) => Math.max(0.5, Math.min(60, +sh.live?.len || 3));
const tailLen = (list) => Math.max(0, ...list.filter(isLiveShape).map(liveLenOf));
const onAt = (u) => (sh) => isLiveShape(sh) && u < liveLenOf(sh);
/** A drawing's live shapes `u` s after the video resumed; loops carry on from the end of the hold. */
const renderTail = (ctx, list, w, h, hold, u) => renderShapes(ctx, list, w, h, hold + u, null, u, onAt(u));

const parsed = new Map();   // drawing id -> { src, shapes }
function shapesOf(d) {
  let c = parsed.get(d.id);
  if (!c || c.src !== d.shapes) { c = { src: d.shapes, shapes: JSON.parse(d.shapes || '[]') }; parsed.set(d.id, c); }
  return c.shapes;
}
/** Drawings whose live shapes are on the video at `t` (the frozen drawing itself shows its freeze instead). */
const tailsAt = (t) => S.drawings.filter((d) => d.end_t != null && d.t - 0.001 <= t && t < d.end_t && d !== shown && drawingShown(d));
let tailsShown = 0;

/** Editing: seconds after the freeze the playhead is at (0 = the frozen frame itself). */
const uNow = () => Math.max(0, video.currentTime - T0);
const holdNow = () => +$('#drawHold').value || 3;
/** A shape as it looks at the playhead — what you see, select and drag. Only live shapes move. */
const posed = (i) => (isLiveShape(shapes[i]) ? poseAt(shapes[i], uNow()) : shapes[i]);

function redraw() {
  const ctx = canvas.getContext('2d');
  const w = canvas.clientWidth, h = canvas.clientHeight;
  ctx.clearRect(0, 0, w, h);
  if (!active) {
    const t = video.currentTime, tails = hasVideo() ? tailsAt(t) : [];
    tails.forEach((d) => renderTail(ctx, shapesOf(d), w, h, d.hold || 3, t - d.t));
    tailsShown = tails.length;
    if (shown) renderShapes(ctx, shownShapes, w, h, elapsed(), reveal ? revealStarts() : null);
    kick();
    return;
  }
  if (previewing?.phase === 'play') {   // exactly what playback and exports show after the freeze
    renderTail(ctx, shapes, w, h, holdNow(), uNow());
    syncPlayhead();
    return;
  }
  let list = [...shapes];
  const u = uNow();
  if (!previewing && u > KEY_TOL) {
    // Stepped past the frozen frame: live shapes take their pose here; what isn't on screen any more is faint.
    const faint = (p) => ({ ...p, op: (p.op ?? 1) * 0.25 });
    list = list.map((sh) => (!isLiveShape(sh) ? faint(sh) : onAt(u)(sh) ? poseAt(sh, u) : faint(poseAt(sh, u))));
  }
  if (!previewing) {
    if (cur) list.push(previewOf(cur));
    if (textEdit && textEdit.index == null) list.push(textEdit.shape);
  }
  renderShapes(ctx, list, w, h, elapsed(), previewing ? null : editStarts(list));
  if (!previewing && sel != null && shapes[sel]) drawSelection(ctx, posed(sel), w, h);
  syncMotion();
  syncPlayhead();
  kick();
}

// The video clock moves live shapes: redraw on playback frames and seeks while they're on screen (or while editing).
onTick((t) => {
  if (active) {
    if (previewing?.phase === 'play' && (video.paused || t >= T0 + tailLen(shapes))) { stopPreview(); return; }
    redraw();
    return;
  }
  if (tailsShown || tailsAt(t).length) redraw();
});

/** A 3-click curve in progress: show it straight after click 1, curved through the 2nd point after click 2. */
function previewOf(c) {
  if (!CURVED[c.type]) return c;
  const [a, m, mouse] = c.pts;
  if (c.pts.length === 2) return { ...c, type: CURVED[c.type], pts: [a, m] };
  return { ...c, pts: [a, m, mouse] };
}

// ---------- selection: bounds, handles, hit testing (pixel space) ----------
function bounds(sh, w, h, ctx) {
  if (sh.type === 'text') return textLayout(ctx, sh, w, h).box;
  const P = sh.pts.map(([x, y]) => [x * w, y * h]);
  let pts = CURVED[sh.type] ? linePoints(sh, P) : P;
  if (sh.type === 'spot') {
    const rx = Math.max(8 * h / 720, Math.abs(P[1][0] - P[0][0]));
    pts = [[P[0][0] - rx, P[0][1] + rx * 0.32], [P[0][0] + rx, P[0][1] - rx * 4.2]];
  }
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

function handles(sh, w, h) {
  if (sh.type === 'text' || sh.type === 'free') return [];
  return sh.pts.map(([x, y], i) => ({ i, x: x * w, y: y * h, via: !!CURVED[sh.type] && i === 1 }));
}

function drawSelection(ctx, sh, w, h) {
  const b = bounds(sh, w, h, ctx);
  ctx.save();
  ctx.strokeStyle = '#60a5fa'; ctx.lineWidth = 1.5; ctx.setLineDash([5, 4]);
  ctx.strokeRect(b.x - 6, b.y - 6, b.w + 12, b.h + 12);
  ctx.setLineDash([]);
  for (const hd of handles(sh, w, h)) {
    ctx.beginPath();
    if (hd.via) ctx.arc(hd.x, hd.y, 6, 0, Math.PI * 2); else ctx.rect(hd.x - 5, hd.y - 5, 10, 10);
    ctx.fillStyle = hd.via ? '#C4AF9A' : '#ffffff';
    ctx.fill(); ctx.strokeStyle = '#111827'; ctx.stroke();
  }
  ctx.restore();
}

function segDist(px, py, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / l2));
  return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy));
}

function hitShape(sh, px, py, w, h, ctx) {
  const tol = Math.max(8, sh.w * h / 720 * 1.5);
  const P = sh.pts.map(([x, y]) => [x * w, y * h]);
  const kind = CURVED[sh.type] || sh.type;
  if (['arrow', 'dash', 'line', 'free'].includes(kind)) {
    const pts = kind === 'free' ? P : linePoints(sh, P);
    for (let k = 1; k < pts.length; k++) if (segDist(px, py, pts[k - 1], pts[k]) <= tol) return true;
    return false;
  }
  const b = bounds(sh, w, h, ctx);
  return px >= b.x - tol && px <= b.x + b.w + tol && py >= b.y - tol && py <= b.y + b.h + tol;
}

function shapeAt(px, py) {
  const w = canvas.clientWidth, h = canvas.clientHeight, ctx = canvas.getContext('2d');
  for (let i = shapes.length - 1; i >= 0; i--) if (hitShape(posed(i), px, py, w, h, ctx)) return i;
  return null;
}

function handleAt(px, py) {
  if (sel == null || !shapes[sel]) return null;
  for (const hd of handles(posed(sel), canvas.clientWidth, canvas.clientHeight)) {
    if ((px - hd.x) ** 2 + (py - hd.y) ** 2 <= 81) return hd;
  }
  return null;
}

// ---------- undo ----------
const snap = () => { hist.push(JSON.stringify(shapes)); if (hist.length > 100) hist.shift(); };
export function undo() {
  if (textEdit) return;
  if (cur) { cur = null; redraw(); return; }
  if (!hist.length) return;
  shapes = JSON.parse(hist.pop());
  sel = null;
  redraw();
}

// ---------- draw mode ----------
const drawingAt = (t, tol = 0.15, fits = drawingShown) => S.drawings.find((d) => Math.abs(d.t - t) <= tol && fits(d));

// Whose drawing it is: undefined = not chosen yet (Save asks), null = shared (every clip over it), else an owner
// key: 'p<id>' a player's, 'tA' / 'tB' a team's (only on its team moments).
let owner;
const ownerSel = $('#drawOwner');

/** The moment last jumped to in the Moments panel, while the playhead is still inside its clip. */
function momentHere() {
  const m = tagById(S.momentNow), t = video.currentTime;
  return tagOwner(m) && t >= m.start - 0.05 && t <= Math.max(m.end ?? m.moment, m.moment) + 0.05 ? m : null;
}

function paintOwner() {
  const players = S.match?.players || [];
  const team = (k) => {
    const ps = players.filter((p) => p.team === k);
    return `<optgroup label="${esc(teamName(k))}"><option value="t${k}">${esc(teamName(k))} · team</option>${ps.map((p) => `<option value="p${p.id}">${esc(playerLabel(p))}</option>`).join('')}</optgroup>`;
  };
  ownerSel.innerHTML = `<option value="" disabled>Who is this for?</option><option value="shared">Shared · everyone</option>${team('A')}${team('B')}`;
  ownerSel.value = owner === undefined ? '' : owner === null ? 'shared' : owner;
  ownerSel.classList.toggle('ask', owner === undefined);
}
ownerSel.onchange = () => { owner = ownerSel.value === 'shared' ? null : ownerSel.value; ownerSel.blur(); paintOwner(); };

// ★ Key moment: saving also makes a Key moment clip around the drawing (for its player, in Moments, ready for
// playlists). Ticked by default, remembered; shown ticked and locked when the drawing already is one.
const keyBox = $('#drawKey'), keyNote = $('#drawKeyNote');
let keyOn = (() => { try { return localStorage.getItem('vat-draw-key') !== '0'; } catch { return true; } })();
function paintKey() {
  const m = (editing && keyMomentOf(editing)) || momentHere();
  keyBox.checked = !!m || keyOn;
  keyBox.disabled = !!m;
  $('#drawKeyWrap').title = m ? `Already a Key moment${m.note ? `: ${m.note}` : ''}`
    : 'Also make this drawing a Key moment when you save: a clip around it for its player, listed in Moments and ready for playlists';
  keyNote.hidden = !!m || !keyBox.checked;
}
keyBox.onchange = () => {
  keyOn = keyBox.checked;
  try { localStorage.setItem('vat-draw-key', keyOn ? '1' : '0'); } catch { /* not remembered */ }
  keyBox.blur();
  paintKey();
  if (!keyNote.hidden) keyNote.focus();
};
keyNote.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); keyNote.blur(); } });

export function enter(open = null) {
  if (!hasVideo()) { toast('Load a video first', { error: true }); return; }
  video.pause();
  active = true;
  session++;
  document.body.classList.add('drawing');
  canvas.classList.add('active');
  bar.hidden = false;
  $('#tDraw').classList.add('primary');
  // The drawing on this frame, else one whose live shapes are still moving here (opened at this moment, to
  // edit their keyframes), else a new one. On a moment that's its player's drawing (or a shared one), never
  // another player's: each player can have their own drawing on the same frame.
  const m = momentHere();
  const here = drawingAt(video.currentTime, 0.15, m ? (d) => !ownerOf(d) || ownerOf(d) === tagOwner(m) : drawingShown);
  const tail = open || here ? null : tailsAt(video.currentTime)[0];
  editing = open === 'new' ? null : open || here || tail || null;
  owner = editing ? ownerOf(editing) || null : m ? tagOwner(m) : undefined;
  paintOwner();
  keyNote.value = '';
  paintKey();
  shapes = editing ? JSON.parse(editing.shapes) : [];
  hist = []; sel = null; cur = null;
  T0 = editing ? editing.t : video.currentTime;
  if (editing) {
    $('#drawHold').value = editing.hold;
    if (!tail) video.currentTime = editing.t;
  }
  $('#drawDelete').hidden = $('#drawNew').hidden = !editing;
  revealOn = !!editing?.reveal;
  shown = null; shownShapes = []; endReveal();
  t0 = now() - 1e6;   // already drawn on; loops keep moving while editing
  setTool(editing && tool !== 'select' ? 'select' : tool);
  $('#inspector').hidden = true;   // the side panel shows the animation settings while drawing
  panel.hidden = false;
  panelKey = null;
  layout();
}

export function exit() {
  closeText(false);
  stopPreview(false);
  active = false; cur = null; shapes = []; editing = null; sel = null; drag = null; hist = [];
  document.body.classList.remove('drawing');
  canvas.classList.remove('active');
  bar.hidden = true;
  panel.hidden = true;
  $('#inspector').hidden = false;
  $('#tDraw').classList.remove('primary');
  redraw();
}

export const isActive = () => active;
export const toggle = () => (active ? exit() : enter());
/** The selected shape is live, so ← / → / K work on its keyframes. */
export const keying = () => active && sel != null && !!shapes[sel] && isLiveShape(shapes[sel]);

// ---------- Preview: the freeze (Hold), then, if there are live shapes, the video plays on under them ----------
let previewTimer = 0;
function startPreview() {
  if (previewing) return;
  closeText(true);
  cur = null; drag = null;
  const back = video.currentTime;
  video.currentTime = T0;
  t0 = now();   // replay the freeze from the start
  if (!shapes.some(isLiveShape)) { redraw(); return; }   // nothing continues after the freeze
  previewing = { back, phase: 'hold' };
  canvas.classList.add('previewing');
  previewTimer = setTimeout(() => {
    if (!previewing) return;
    previewing.phase = 'play';
    video.play();
  }, holdNow() * 1000);
  redraw();
}

function stopPreview(back = true) {
  clearTimeout(previewTimer);
  if (!previewing) return;
  const { back: t } = previewing;
  previewing = null;
  canvas.classList.remove('previewing');
  video.pause();
  if (back) video.currentTime = t;
  redraw();
}
export const togglePreview = () => (previewing ? stopPreview() : startPreview());

/** Move the playhead to `u` seconds after the freeze. */
function seekU(u) {
  stopPreview(false);
  video.currentTime = T0 + Math.max(0, u);
}

/** ← / →: jump to the selected live shape's previous / next keyframe. */
export function stepKey(dir) {
  if (!keying()) return;
  const u = uNow(), ts = (shapes[sel].keys || []).map((k) => k.t);
  const t = dir > 0 ? ts.find((x) => x > u + KEY_TOL) : [...ts].reverse().find((x) => x < u - KEY_TOL);
  if (t != null) seekU(t); else toast(dir > 0 ? 'No later keyframe' : 'No earlier keyframe', { timeout: 900 });
}

/** K: add a keyframe at the playhead for the selected live shape, or remove the one that's there. */
export function toggleKey() {
  if (!keying()) { toast('Select a Live shape first (tick Live in the Animation panel)', { timeout: 2200 }); return; }
  snap();
  const sh = shapes[sel], u = uNow();
  if (!removeKey(sh, u)) { setKey(sh, u); growLen(sh, u); }
  redraw();
}

/** Keep a live shape on screen long enough to reach a keyframe at `u`. */
function growLen(sh, u) {
  if (u + 0.5 > liveLenOf(sh)) sh.live = { ...sh.live, len: Math.min(60, Math.ceil((u + 0.5) * 2) / 2) };
}

/**
 * Change an existing shape (pts / color / op). For a live shape, past the frozen frame (or once it has
 * keyframes), the change is a keyframe at the playhead; otherwise it changes the shape itself.
 */
function commitPose(i, patch) {
  const sh = shapes[i], u = uNow();
  if (isLiveShape(sh) && (hasKeys(sh) || u > KEY_TOL)) { setKey(sh, u, patch); growLen(sh, u); }
  else Object.assign(sh, patch);
}

/** Esc inside draw mode: cancel the current step; returns false when there was nothing to cancel. */
export function escape() {
  if (previewing) { stopPreview(); return true; }
  if (textEdit) { closeText(false); return true; }
  if (cur) { cur = null; redraw(); return true; }
  if (sel != null) { sel = null; redraw(); return true; }
  return false;
}

export function deleteSelected() {
  if (sel == null || textEdit) return;
  snap();
  shapes.splice(sel, 1);
  sel = null;
  redraw();
}

async function save() {
  closeText(true);
  stopPreview(false);
  if (!shapes.length) { toast('Nothing drawn yet', { error: true }); return; }
  if (owner === undefined) {
    toast('Who is this drawing for? Pick a player, a team or Shared at the left of the drawing bar', { error: true });
    ownerSel.focus();
    return;
  }
  if (Math.abs(video.currentTime - T0) > 0.001) {   // the thumbnail shows the frozen frame
    video.currentTime = T0;
    await new Promise((ok) => video.addEventListener('seeked', ok, { once: true }));
  }
  const vw = video.videoWidth, vh = video.videoHeight;
  const off = document.createElement('canvas');
  off.width = vw; off.height = vh;
  renderShapes(off.getContext('2d'), shapes, vw, vh);
  const tail = tailLen(shapes), mine = owner, ours = session;
  const body = {
    t: T0, hold: holdNow(), end_t: tail ? T0 + tail : null,
    shapes: JSON.stringify(shapes), png: off.toDataURL('image/png'), thumb: thumbnail(shapes), reveal: revealOn ? 1 : 0,
    ...ownerFields(mine),
  };
  const btn = $('#drawSave');
  btn.disabled = true;
  try {
    let d;
    if (editing) {
      d = Object.assign(editing, await api.put(`/api/drawings/${editing.id}`, body));
    } else {
      d = await api.post(`/api/matches/${S.match.id}/drawings`, body);
      S.drawings.push(d);
      S.drawings.sort((a, b) => a.t - b.t);
      editing = d;   // if the animation upload fails, saving again updates this drawing instead of duplicating it
    }
    if (isAnimated(shapes)) {
      btn.textContent = 'Rendering animation…';
      await uploadFrames(d.id, shapes, vw, vh);
    }
    if (tail) {
      btn.textContent = 'Rendering live shapes…';
      await uploadFrames(d.id, shapes, vw, vh, true);
    }
    const keyed = keyBox.checked && !keyBox.disabled && (await makeKeyMoment(d, keyNote.value)).made;
    emit('drawings');
    const who = mine == null ? 'Shared drawing saved' : `Drawing saved for ${playerName(playerById(mine))}`;
    toast(keyed ? `${who} as a ★ Key moment — it's in Moments, ready for a playlist`
      : tail ? `${who} — playback pauses here, then its live shapes keep moving for up to ${+tail.toFixed(1)} s`
      : `${who} — playback pauses here and exports show a freeze-frame`);
    if (ours === session) exit();
  } catch (e) { errToast(e); } finally { btn.disabled = false; btn.textContent = 'Save drawing'; }
}

const FPS = 30;   // animation frame rate in exports

/**
 * Render the animation for exports. The freeze: the intro frames once (every shape appearing, and finite loops
 * playing out), then one common loop cycle that ffmpeg repeats for the rest of the hold (motion.exportPlan).
 * `tail`: the live shapes over the playing video after the freeze, every frame until the last one is gone.
 * Sent as one binary body of PNGs; `sizes` splits it.
 */
async function uploadFrames(did, list, vw, vh, tail = false, hold = holdNow()) {
  const k = Math.min(1, 1080 / vh);   // 4K sources: render at 1080p, ffmpeg scales it up to the frame
  const w = Math.round(vw * k), h = Math.round(vh * k);
  // tail: the frame after the last live shape is gone is empty, so it can stand as the "loop"
  const { intro, loop } = tail ? { intro: Math.ceil(tailLen(list) * FPS), loop: 1 } : exportPlan(list, FPS);
  // Drawing a frame takes well under a millisecond; PNG encoding is the slow part, and the browser
  // runs several encodes in parallel. A few canvases at a time keeps memory small.
  const pool = Array.from({ length: 6 }, () => Object.assign(document.createElement('canvas'), { width: w, height: h }));
  const blobs = [];
  for (let f0 = 0; f0 < intro + loop; f0 += pool.length) {
    const batch = pool.slice(0, Math.min(pool.length, intro + loop - f0)).map((c, k) => {
      const ctx = c.getContext('2d');
      ctx.clearRect(0, 0, w, h);
      const t = (f0 + k) / FPS;
      if (tail) renderTail(ctx, list, w, h, hold, t); else renderShapes(ctx, list, w, h, t);
      return new Promise((ok) => c.toBlob(ok, 'image/png'));   // toBlob copies the pixels when called
    });
    blobs.push(...await Promise.all(batch));
  }
  const q = new URLSearchParams({ fps: FPS, intro, loop, sizes: blobs.map((b) => b.size).join(','), kind: tail ? 'live' : 'freeze' });
  const r = await fetch(`/api/drawings/${did}/frames?${q}`, { method: 'POST', body: new Blob(blobs) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || 'Saving the animation failed');
}

/** Small JPEG (frame + drawing) for the Drawings list. Same-origin video, so the canvas isn't tainted. */
function thumbnail(list, src = video) {
  const w = 320, h = Math.round(w * (src.videoHeight || 9) / (src.videoWidth || 16));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  try { ctx.drawImage(src, 0, 0, w, h); } catch { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h); }
  renderShapes(ctx, list, w, h);
  return c.toDataURL('image/jpeg', 0.72);
}

/** Save drawing `d` with shapes `list` without opening the editor: its overlay for exports, its thumbnail and its
 *  animation frames are drawn again. `src` = a <video> of the match video, seeked to the drawing (default the
 *  player's, so pass another to leave the playhead alone). */
export async function rerenderDrawing(d, list, src = video) {
  if (Math.abs(src.currentTime - d.t) > 0.001) {
    src.currentTime = d.t;
    await new Promise((ok) => src.addEventListener('seeked', ok, { once: true }));
  }
  const vw = src.videoWidth, vh = src.videoHeight;
  const off = Object.assign(document.createElement('canvas'), { width: vw, height: vh });
  renderShapes(off.getContext('2d'), list, vw, vh);
  Object.assign(d, await api.put(`/api/drawings/${d.id}`,
    { shapes: JSON.stringify(list), png: off.toDataURL('image/png'), thumb: thumbnail(list, src) }));
  const hold = d.hold || 3;
  if (isAnimated(list)) await uploadFrames(d.id, list, vw, vh, false, hold);
  if (tailLen(list)) await uploadFrames(d.id, list, vw, vh, true, hold);
  return d;
}

export async function deleteDrawing(d) {
  await api.del(`/api/drawings/${d.id}`);
  forget([d.id]);
  toast('Drawing deleted');
}

// Bulk deletes this session, newest last: Ctrl+Z (outside draw mode) restores them one batch at a time.
let binned = [];
on('match', () => { if (binned.length && binned[0].match !== S.match?.id) binned = []; });

const plural = (n) => `${n} drawing${n === 1 ? '' : 's'}`;

/** Bulk delete in one request, into the "Recently deleted" bin. Closes the editor (unsaved edits dropped)
 *  if its drawing is among them. */
export async function deleteDrawings(list) {
  if (!list.length) return 0;
  const { deleted } = await api.post(`/api/matches/${S.match.id}/drawings/delete`, { ids: list.map((d) => d.id) });
  forget(deleted);
  if (deleted.length) {
    const batch = { match: S.match.id, ids: deleted };
    binned.push(batch);
    toast(`Deleted ${plural(deleted.length)}`, { timeout: 10000, action: { label: 'Undo', run: () => undoBatch(batch).catch(errToast) } });
  }
  return deleted.length;
}

/** Take drawings out of the bin and back onto the video. */
export async function restoreDrawings(ids) {
  if (!ids.length) return 0;
  const back = await api.post(`/api/matches/${S.match.id}/drawings/restore`, { ids });
  S.drawings = [...S.drawings, ...back].sort((a, b) => a.t - b.t);
  const gone = new Set(back.map((d) => d.id));
  binned.forEach((b) => { b.ids = b.ids.filter((id) => !gone.has(id)); });
  binned = binned.filter((b) => b.ids.length);
  redraw();
  emit('drawings');
  return back.length;
}

async function undoBatch(batch) {
  const n = await restoreDrawings(batch.ids);
  binned = binned.filter((b) => b !== batch);   // also when emptied from the bin meanwhile: don't offer it again
  toast(n ? `Restored ${plural(n)}` : 'Those drawings are no longer in the bin', { error: !n });
}

/** Ctrl+Z outside draw mode: restore the most recent bulk delete. False when there's nothing to undo. */
export function undoDelete() {
  const batch = binned.at(-1);
  if (!batch || batch.match !== S.match?.id) return false;
  undoBatch(batch).catch(errToast);
  return true;
}

function forget(ids) {
  const gone = new Set(ids);
  S.drawings = S.drawings.filter((x) => !gone.has(x.id));
  if (gone.has(shown?.id)) { shown = null; shownShapes = []; }
  if (gone.has(editing?.id)) exit(); else redraw();
  emit('drawings');
}

async function remove() {
  if (editing) await deleteDrawing(editing).catch(errToast);
}

/** Jump exactly to a drawing and show it (or open it for editing). */
export function jumpTo(d, { edit = false } = {}) {
  if (!hasVideo()) { toast('Load the match video first', { error: true }); return; }
  if (active) exit();
  emit('goto-view', 'tag');
  video.pause();
  video.currentTime = d.t;
  clearTimeout(holdTimer);
  if (edit) { enter(d); return; }
  show(d);
}

/** Change how long a drawing freezes playback and exports. */
export function setHold(d, hold) {
  return api.put(`/api/drawings/${d.id}`, { hold }).then((n) => { Object.assign(d, n); emit('drawings'); });
}

// ---------- pointer input ----------
const px = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
const norm = (e) => {
  const r = canvas.getBoundingClientRect();
  return [Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)), Math.max(0, Math.min(1, (e.clientY - r.top) / r.height))];
};

canvas.addEventListener('pointerdown', (e) => {
  if (!active || previewing) return;
  if (e.button === 2) { escape(); return; }   // right-click cancels
  if (textEdit) { closeText(true); return; }  // clicking away finishes the text box
  const p = norm(e);
  const [x, y] = px(e);

  if (tool === 'select') {
    const hd = handleAt(x, y);
    if (hd) { snap(); drag = { kind: 'pt', i: hd.i }; canvas.setPointerCapture(e.pointerId); return; }
    const i = shapeAt(x, y);
    sel = i;
    justDrawn = null;   // picked with Select: changes stay on this shape
    if (i != null) {
      snap();
      drag = { kind: 'move', p0: p, orig: posed(i).pts.map((q) => [...q]), moved: false };
      canvas.setPointerCapture(e.pointerId);
    }
    redraw();
    return;
  }
  if (!cur) sel = null;   // starting the next shape lets go of the one just drawn
  if (tool === 'text') { openText(null, p); return; }

  if (CURVED[tool]) {
    // 3 clicks: start, a point the curve passes through, end.
    if (!cur) cur = fresh(p);
    else if (cur.pts.length === 2) cur.pts = [cur.pts[0], p, p];
    else {
      const [a, m] = cur.pts;
      if (Math.hypot(p[0] - a[0], p[1] - a[1]) > 0.008) place(withMotion({ ...cur, pts: [a, m, p] }));
      cur = null;
    }
    redraw();
    return;
  }
  canvas.setPointerCapture(e.pointerId);
  cur = fresh(p);
});

/** A new shape of the current tool, colour and width starting at `p`. */
function fresh(p) {
  return { type: tool, color, w: +$('#drawWidth').value, pts: [p, p], ...(both && headed(tool) ? { both: true } : {}) };
}

/** Add a finished shape: it stays selected so the bar changes it, and its intro plays straight away. */
function place(sh) {
  snap();
  shapes.push(sh);
  sel = shapes.length - 1;
  justDrawn = sh;
  replayShape(sh);
}
const carries = () => sel != null && shapes[sel] === justDrawn;

canvas.addEventListener('pointermove', (e) => {
  if (!active || previewing) return;
  const p = norm(e);
  if (drag) {
    if (drag.kind === 'pt') {
      const pts = posed(sel).pts.map((q) => [...q]);
      pts[drag.i] = p;
      commitPose(sel, { pts });
    } else {
      const dx = p[0] - drag.p0[0], dy = p[1] - drag.p0[1];
      commitPose(sel, { pts: drag.orig.map(([qx, qy]) => [qx + dx, qy + dy]) });
      drag.moved = true;
    }
    redraw();
    return;
  }
  if (tool === 'select') {
    const [x, y] = px(e);
    canvas.style.cursor = handleAt(x, y) ? 'grab' : shapeAt(x, y) != null ? 'move' : 'default';
    return;
  }
  if (!cur) return;
  if (cur.type === 'free') cur.pts.push(p); else cur.pts[cur.pts.length - 1] = p;
  redraw();
});

canvas.addEventListener('pointerup', () => {
  if (drag) {
    if (drag.kind === 'move' && !drag.moved) hist.pop();   // a plain click isn't an undo step
    drag = null;
    return;
  }
  if (!cur || CURVED[cur.type]) return;
  const [a, b] = [cur.pts[0], cur.pts[cur.pts.length - 1]];
  if (cur.type === 'free' ? cur.pts.length > 2 : Math.hypot(b[0] - a[0], b[1] - a[1]) > 0.006) place(withMotion(cur));
  cur = null;
  redraw();
});

canvas.addEventListener('dblclick', (e) => {
  if (!active || tool !== 'select') return;
  const [x, y] = px(e);
  const i = shapeAt(x, y);
  if (i != null && shapes[i].type === 'text') openText(i);
});
canvas.addEventListener('contextmenu', (e) => { if (active) e.preventDefault(); });

// ---------- text box popup ----------
function openText(index, p) {
  const shape = index != null ? shapes[index]
    : { type: 'text', color, w: 5, pts: [p], text: '', ...textDefaults };
  if (index != null && !shape.align) Object.assign(shape, { align: 'left', bold: true, italic: false, bg: 'dark', size: shape.size ?? 30 * (shape.w || 5) / 5 }, legacyAnchor(shape));
  textEdit = { shape, index, before: index != null ? JSON.stringify(shape) : null };
  if (index != null) { snap(); sel = index; }
  $('#tpText').value = shape.text;
  $('#tpDelete').hidden = index == null;
  syncPop();
  pop.hidden = false;
  placePop();
  $('#tpText').focus();
  redraw();
}

/** Keep the popup just below the text (or above it when there's no room), never covering the preview. */
function placePop() {
  if (!textEdit) return;
  const r = canvas.getBoundingClientRect(), wr = wrap.getBoundingClientRect();
  const at = textEdit.index != null ? posed(textEdit.index) : textEdit.shape;   // live: where it is at the playhead
  const box = bounds({ ...at, text: textEdit.shape.text || ' ' }, r.width, r.height, canvas.getContext('2d'));
  const ox = r.left - wr.left, oy = r.top - wr.top;
  const W = wrap.clientWidth, H = wrap.clientHeight, pw = pop.offsetWidth, ph = pop.offsetHeight;
  const clampX = (x) => Math.max(8, Math.min(x, W - pw - 8)), clampY = (y) => Math.max(8, Math.min(y, H - ph - 8));
  let left = clampX(ox + box.x), top;
  if (oy + box.y + box.h + 10 + ph <= H - 8) top = oy + box.y + box.h + 10;   // below the text
  else if (oy + box.y - ph - 10 >= 8) top = oy + box.y - ph - 10;             // above it
  else {
    // Tall text (e.g. a narrow wrap width): beside it, on whichever side has room.
    top = clampY(oy + box.y);
    left = ox + box.x + box.w + 10 + pw <= W - 8 ? ox + box.x + box.w + 10 : clampX(ox + box.x - pw - 10);
  }
  pop.style.left = left + 'px'; pop.style.top = top + 'px';
}

/** Older text shapes were anchored at the first baseline; convert to the new top-left anchor once. */
function legacyAnchor(sh) {
  const h = canvas.clientHeight || 720;
  const fs = (sh.size ?? 30 * (sh.w || 5) / 5) * h / 720;
  return { pts: [[sh.pts[0][0], sh.pts[0][1] - fs * 0.85 / h]] };
}

function syncPop() {
  const sh = textEdit.shape;
  $('#tpSize').value = sh.size;
  $('#tpSizeVal').textContent = Math.round(sh.size);
  $('#tpWrap').value = Math.round((sh.wrap || 1) * 100);
  $('#tpWrapVal').textContent = sh.wrap ? `${Math.round(sh.wrap * 100)}%` : 'off';
  $$('#tpAlign button').forEach((b) => b.classList.toggle('active', b.dataset.align === sh.align));
  // B and I only where the font has that style; the original font has both.
  const face = textFace(sh.font, sh.bold !== false, sh.italic);
  const can = { bold: face.canBold, italic: face.canItalic };
  $$('#tpStyle button').forEach((b) => {
    const k = b.dataset.style;
    b.disabled = !can[k];
    b.classList.toggle('active', can[k] && !!sh[k]);
    b.title = can[k] ? (k === 'bold' ? 'Bold' : 'Italic') : `${sh.font} has no ${k} style`;
  });
  fontOptions(sh.font);
  $$('#tpBg button').forEach((b) => b.classList.toggle('active', b.dataset.bg === sh.bg));
}

/** The text box's font list: Original, then each family in the fonts folder, every name shown in its own font. */
function fontOptions(cur) {
  const fams = brandFamilies().map((f) => f.family);
  const missing = cur && !fams.includes(cur);   // no longer in the folder: kept, but drawn in the original font
  const opt = (v, label) => `<option value="${esc(v)}" style="font-family: ${esc(textFace(v).stack)}">${esc(label)}</option>`;
  const sel = $('#tpFontSel');
  sel.innerHTML = opt('', 'Original') + fams.map((f) => opt(f, f)).join('') + (missing ? opt(cur, `${cur} (not installed)`) : '');
  sel.value = cur || '';
  sel.style.fontFamily = textFace(cur).stack;
}

function closeText(commit) {
  if (!textEdit) return;
  const { shape, index, before } = textEdit;
  textEdit = null;
  pop.hidden = true;
  const empty = !shape.text.trim();
  if (commit && !empty) {
    if (index == null) place(withMotion(shape));
    Object.assign(textDefaults, { size: shape.size, wrap: shape.wrap || textDefaults.wrap, align: shape.align, bold: shape.bold, italic: shape.italic, bg: shape.bg });
  } else if (index != null) {
    if (commit && empty) { shapes.splice(index, 1); sel = null; }        // emptied text = delete
    else { shapes[index] = JSON.parse(before); hist.pop(); }              // cancelled edit
  }
  redraw();
}

const editText = (fn) => { if (!textEdit) return; fn(textEdit.shape); syncPop(); placePop(); redraw(); };
$('#tpText').addEventListener('input', (e) => editText((s) => { s.text = e.target.value; }));
$('#tpSize').addEventListener('input', (e) => editText((s) => { s.size = +e.target.value; }));
$('#tpWrap').addEventListener('input', (e) => editText((s) => { s.wrap = +e.target.value / 100; }));
$('#tpAlign').onclick = (e) => { const b = e.target.closest('[data-align]'); if (b) editText((s) => { s.align = b.dataset.align; }); };
$('#tpStyle').onclick = (e) => { const b = e.target.closest('[data-style]'); if (b) editText((s) => { s[b.dataset.style] = !s[b.dataset.style]; }); };
$('#tpFontSel').addEventListener('change', (e) => editText((s) => { if (e.target.value) s.font = e.target.value; else delete s.font; }));
$('#tpBg').onclick = (e) => { const b = e.target.closest('[data-bg]'); if (b) editText((s) => { s.bg = b.dataset.bg; }); };
$('#tpDone').onclick = () => closeText(true);
$('#tpCancel').onclick = () => closeText(false);
$('#tpDelete').onclick = () => {
  if (!textEdit || textEdit.index == null) return;
  const i = textEdit.index;
  textEdit = null; pop.hidden = true;
  shapes.splice(i, 1); sel = null;   // the snapshot taken when the box opened makes this undoable
  redraw();
};
pop.addEventListener('keydown', (e) => {
  e.stopPropagation();   // typing here must not trigger tagging/playback shortcuts
  if (e.key === 'Escape') { e.preventDefault(); closeText(false); }
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); closeText(true); }
});
pop.addEventListener('pointerdown', (e) => e.stopPropagation());

// ---------- playback of saved drawings ----------
on('drawing-hit', (d) => {
  show(d);
  clearTimeout(holdTimer);
  if (d.reveal) { startReveal(); return; }   // waits for → / Space instead of the hold time
  holdTimer = setTimeout(() => {
    if (shown === d && !active && video.paused) { show(null); video.play(); }
  }, (d.hold || 3) * 1000);
});
video.addEventListener('play', () => { if (shown) { clearTimeout(holdTimer); show(null); } });
video.addEventListener('click', () => { if (!active) revealNext(); });   // presenting: a click shows the next part
on('seeked', (t) => {
  if (active) {   // nothing to edit before the frozen frame
    if (!previewing && t < T0 - 0.001) video.currentTime = T0;
    return;
  }
  const d = video.paused ? drawingAt(t, 0.05) || null : null;
  if (d !== shown) show(d);
});

// ---------- toolbar ----------
function setTool(t, { keepSel = false } = {}) {
  if (cur) cur = null;
  tool = t;
  $$('#drawTools button').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
  canvas.classList.toggle('tool-select', t === 'select');
  canvas.style.cursor = t === 'select' ? 'default' : t === 'text' ? 'text' : 'crosshair';
  if (t !== 'select' && sel != null && !keepSel) { sel = null; }
  redraw();
}

// Tools whose shapes can turn into each other: a selected shape takes the look of the tool button clicked.
const FAMILIES = [['arrow', 'dash', 'line', 'carrow', 'cdash', 'cline'], ['circle', 'rect']];
const familyOf = (t) => FAMILIES.find((f) => f.includes(t));

/** Straight -> curved: a middle point a little off the line, so the bend shows (drag it to shape the curve). */
function bend([a, b]) {
  const dx = b[0] - a[0], dy = b[1] - a[1], up = dx >= 0 ? 1 : -1;   // bulge towards the top of the frame
  return [a, [(a[0] + b[0]) / 2 + dy * 0.18 * up, (a[1] + b[1]) / 2 - dx * 0.18 * up], b];
}

/** Turn the selected shape into tool `t`'s kind (arrow → run, straight → curved, ring → zone…).
 *  False when nothing is selected or the shape can't become that kind. */
function convertSelected(t) {
  const sh = sel != null ? shapes[sel] : null;
  if (!sh || sh.type === t || !familyOf(t) || familyOf(t) !== familyOf(sh.type)) return false;
  snap();
  const was = !!CURVED[sh.type], curved = !!CURVED[t];
  const fix = (pts) => (was === curved ? pts : curved ? bend([pts[0], pts[pts.length - 1]]) : [pts[0], pts[pts.length - 1]]);
  sh.pts = fix(sh.pts);
  sh.keys?.forEach((k) => { if (k.pts) k.pts = fix(k.pts); });
  sh.type = t;
  if (!headed(t)) delete sh.both;
  // keep the motion where the new kind has it, else its automatic one
  const kind = kindOf(sh);
  if (sh.anim?.loop && !(LOOPS[kind] || []).includes(sh.anim.loop)) delete sh.anim.loop;
  if (typeof sh.anim?.in === 'string' && !introsFor(kind).includes(sh.anim.in)) sh.anim.in = autoIntro(kind);
  replayShape(sh);
  // the shape just drawn: keep drawing with this tool; a shape picked with Select: stay in Select
  if (carries()) setTool(t, { keepSel: true }); else redraw();
  return true;
}
/** Show colour `c` in a swatches() row: highlight its preset, or the custom swatch, and fill the HEX box. */
function syncSwatches(root, key, c) {
  if (!root) return;
  $$(`[data-${key}]`, root).forEach((b) => b.classList.toggle('active', b.getAttribute(`data-${key}`) === c));
  const pick = $('.swatch-pick', root), hex = $('[data-hex]', root);
  pick.classList.toggle('active', !COLORS.includes(c));
  pick.style.setProperty('--cur', c);
  $('[data-pick]', root).value = c;
  if (document.activeElement !== hex) { hex.value = c; hex.classList.remove('bad'); }
}

function setColor(c, { undo = true } = {}) {
  color = c;
  syncSwatches($('#drawColors'), 'c', c);
  // recolour what's being edited / selected (a live shape past the frozen frame: a colour keyframe)
  if (textEdit) {
    if (textEdit.index != null) editText(() => commitPose(textEdit.index, { color: c }));
    else editText((s) => { s.color = c; });
  } else if (sel != null && shapes[sel]) { if (undo) snap(); commitPose(sel, { color: c }); redraw(); }
}
setTool('arrow'); setColor(COLORS[0]);
$('#drawTools').onclick = (e) => {
  const b = e.target.closest('[data-tool]');
  if (b && !convertSelected(b.dataset.tool)) setTool(b.dataset.tool);
};
$('#drawColors').onclick = (e) => { const b = e.target.closest('[data-c]'); if (b) setColor(b.dataset.c); };
// The custom picker fires on every move while it's open: one undo step for the whole pick.
let pickSnap = false;
$('#drawColors').addEventListener('input', (e) => {
  if (!e.target.matches('[data-pick]')) return;
  if (!pickSnap && sel != null && !textEdit) { snap(); pickSnap = true; }
  setColor(e.target.value, { undo: false });
});
$('#drawColors').addEventListener('change', (e) => { if (e.target.matches('[data-pick]')) pickSnap = false; });
hexBox($('#drawColors [data-hex]'), () => color, (c) => setColor(c));
$('#drawWidth').onchange = (e) => {
  if (sel != null && shapes[sel] && shapes[sel].type !== 'text') { snap(); shapes[sel].w = +e.target.value; redraw(); }
};
// ↔ switches the selected arrow or run between one head and two; with nothing selected, it sets up the next ones.
$('#drawBoth').onclick = (e) => {
  e.currentTarget.blur();
  const sh = sel != null ? shapes[sel] : null;
  if (sh && headed(sh.type)) {
    snap();
    if (sh.both) delete sh.both; else sh.both = true;
    if (carries()) both = !!sh.both;
  } else {
    both = !both;
    if (both && !headed(tool)) setTool('arrow');
  }
  redraw();
};

// ---------- motion: the drawing bar picks intro + loop, the side panel has the details ----------
// With a shape selected they change that shape; with none selected they set up the next shapes you draw.
let revealOn = false;   // step-by-step reveal for the drawing being edited
const defaults = { in: 'auto', loop: 'auto', speed: 1, strength: 1, count: 0, color2: COLORS[1] };
const TYPE_NAMES = { arrow: 'Arrow', carrow: 'Curved arrow', dash: 'Run', cdash: 'Curved run', line: 'Line', cline: 'Curved line',
  circle: 'Ring', spot: 'Spotlight', rect: 'Zone', free: 'Freehand', text: 'Text' };
const typeName = (sh) => (sh.type === 'text' ? `Text “${String(sh.text || '').slice(0, 18)}${(sh.text || '').length > 18 ? '…' : ''}”` : TYPE_NAMES[sh.type] || sh.type);
const opt = (v, label, cur) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${esc(label)}</option>`;

/** A new shape takes what's set up for new shapes ("Auto" = its type's default). */
function withMotion(sh) {
  const kind = kindOf(sh);
  const anim = { in: defaults.in !== 'auto' && introsFor(kind).includes(defaults.in) ? defaults.in : autoIntro(kind) };
  if (defaults.loop !== 'auto' && (LOOPS[kind] || []).includes(defaults.loop)) anim.loop = defaults.loop;
  if (defaults.speed !== 1) anim.speed = defaults.speed;
  if (defaults.strength !== 1) anim.strength = defaults.strength;
  if (defaults.count) anim.count = defaults.count;
  if (anim.loop === 'shift') anim.color2 = defaults.color2;
  return { ...sh, anim };
}

/** Change the selected shape's motion, or the settings for new shapes. */
function setMotion(patch, { replay = true, undo = true, keepPanel = false } = {}) {
  const sh = sel != null ? shapes[sel] : null;
  if (sh) {
    if (undo) snap();
    sh.anim = { ...sh.anim, ...patch };
    if (patch.in === undefined && sh.anim.in === undefined) sh.anim.in = true;   // keep old shapes' draw-on as it was
    if (carries()) Object.assign(defaults, patch);   // the shape just drawn: the next ones get it too
    if (replay) replayShape(sh);   // play its intro again so the change is visible straight away
  } else {
    Object.assign(defaults, patch);
    if (replay) t0 = now();
  }
  if (keepPanel) panelKey = panelKeyNow();   // a slider / picker in the panel is in use: don't rebuild it under the pointer
  redraw();
}

const panelKeyNow = () => JSON.stringify([sel, shapes.map((s) => [s.type, s.color, s.anim, s.text, s.live, s.both, s.keys?.map((k) => [k.t, k.ease])]),
  defaults, revealOn, both, $('#drawHold').value]);
let panelKey = null;

/** Called from redraw (every animation frame): only touches the DOM when something changed. */
function syncMotion() {
  const key = panelKeyNow();
  if (key === panelKey) return;
  panelKey = key;
  const sh = sel != null ? shapes[sel] : null;
  syncBar(sh);
  renderPanel(sh);
}

function syncBar(sh) {
  const intro = $('#drawIntro'), loop = $('#drawLoop');
  if (sh) {
    const kind = kindOf(sh), m = motionOf(sh);
    intro.innerHTML = introsFor(kind).map((o) => opt(o, introName(o, kind), m.intro)).join('');
    loop.innerHTML = (LOOPS[kind] || ['none']).map((o, i) => opt(o, LOOP_NAMES[o] + (i === 0 ? ' (auto)' : ''), m.loop)).join('');
  } else {
    intro.innerHTML = opt('auto', 'Auto', defaults.in) + ['draw', 'fade', 'pop', 'type', 'none']
      .map((o) => opt(o, o === 'type' ? 'Typewriter (text)' : introName(o), defaults.in)).join('');
    loop.innerHTML = opt('auto', 'Auto', defaults.loop) + ALL_LOOPS.map((o) => opt(o, LOOP_NAMES[o], defaults.loop)).join('');
  }
  $('#drawMotion').title = sh ? 'Motion of the selected shape' : 'Motion of the next shapes you draw — select a shape to change just that one';
  const b = $('#drawBoth'), own = sh && headed(sh.type);
  b.classList.toggle('active', own ? !!sh.both : !sh && both);
  b.disabled = !!sh && !own;
  b.title = own ? 'Head at both ends of the selected arrow (↔)'
    : sh ? 'Only arrows and runs can have two heads'
      : 'Head at both ends (↔) for the next arrows and runs, straight or curved; select one to change just that one';
}

/**
 * The selected shape's Live switch. A live shape stays after the freeze and moves between keyframes on the
 * strip: 0 s = when the video resumes, up to how long it stays.
 */
function liveHTML(sh) {
  if (!sh.live) {
    return `<label class="check mp-live"><input type="checkbox" id="mpLive"> <span><b>Live</b>: keeps moving after the freeze, while the match plays</span></label>`;
  }
  const len = liveLenOf(sh), pct = (t) => `${Math.max(0, Math.min(100, (t / len) * 100)).toFixed(2)}%`;
  const keys = (sh.keys || []).map((k, j) => `<button class="kf" data-kf="${j}" style="left:${pct(k.t)}" title="${k.t.toFixed(2)} s after the freeze · click to go there, drag to retime"></button>`).join('');
  return `
    <div class="mp-live on">
      <label class="check"><input type="checkbox" id="mpLive" checked> <span><b>Live</b>: keeps moving after the freeze, while the match plays</span></label>
      <div class="mp-ctl"><span>Stays for</span><input type="number" id="mpLen" min="0.5" max="60" step="0.5" value="${len}">
        <span class="muted small">s after the video resumes</span></div>
      <div class="kf-track" id="kfTrack" title="Click to move the playhead">${keys}<i class="kf-head" id="kfHead"></i></div>
      <div class="kf-scale"><span class="muted small">freeze</span><span class="mono small" id="kfTime"></span><span class="muted small">${len} s</span></div>
      <div class="mp-ctl kf-btns">
        <button class="small" data-kact="prev" title="Previous keyframe (←)">◀</button>
        <button class="small" data-kact="toggle" id="kfToggle" title="Add / remove a keyframe at the playhead (K)"></button>
        <button class="small" data-kact="next" title="Next keyframe (→)">▶</button>
        <select id="kfEase" title="How the move that leaves this keyframe runs">${Object.entries(EASES).map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
      <p class="muted small mp-help">Step forward (<kbd>.</kbd> / <kbd>,</kbd> or click the strip), then move, reshape, recolour or fade the shape: that adds a keyframe and it glides between them. <kbd>Space</kbd> previews the freeze and what follows.</p>
    </div>`;
}

/** Move the strip's playhead and refresh what depends on the playhead, without rebuilding the panel. */
function syncPlayhead() {
  const head = $('#kfHead'), sh = sel != null ? shapes[sel] : null;
  if (!head || !sh?.live) return;
  const u = uNow(), len = liveLenOf(sh);
  head.style.left = `${Math.max(0, Math.min(100, (u / len) * 100)).toFixed(2)}%`;
  $('#kfTime').textContent = u > KEY_TOL ? `+${u.toFixed(2)} s` : 'frozen frame';
  const at = keyIndex(sh, u), kb = keyBefore(sh, u);
  $$('.kf', panel).forEach((b) => b.classList.toggle('at', +b.dataset.kf === at));
  $('#kfToggle').textContent = at >= 0 ? '◇ Remove key' : '◆ Add key';
  const ease = $('#kfEase');
  ease.value = kb?.ease || 'ease';
  ease.disabled = !kb || kb === sh.keys.at(-1);   // the last key has no move after it
  const op = $('#mpOpacity');
  if (op && document.activeElement !== op) {
    const v = poseAt(sh, u).op ?? 1;
    op.value = v;
    $('#mpOpacityVal').textContent = `${Math.round(v * 100)}%`;
  }
}

function renderPanel(sh) {
  const len = animLength(shapes), hold = +$('#drawHold').value || 3;
  const steps = revealOn ? revealSteps(shapes) : null;
  const m = sh ? motionOf(sh) : { ...defaults, loop: defaults.loop === 'auto' ? 'auto' : defaults.loop };
  const loop = sh ? m.loop : defaults.loop;
  const op = sel != null ? posed(sel).op ?? 1 : 1;
  const nLive = shapes.filter(isLiveShape).length;
  panel.innerHTML = `
    <div class="pane-head"><h3>Animation</h3><span class="muted small">${shapes.length} shape${shapes.length === 1 ? '' : 's'} · ${len.toFixed(1)} s${nLive ? ` · ${nLive} live` : ''}</span></div>
    ${len > hold + 0.05 ? `<p class="note-box warn">The animation takes ${len.toFixed(1)} s but the frame holds ${hold} s, so the end is cut off. Raise <b>Hold</b> in the drawing bar.</p>` : ''}
    <label class="check mp-reveal"><input type="checkbox" id="mpReveal" ${revealOn ? 'checked' : ''}> <b>Step-by-step reveal</b></label>
    <p class="muted small mp-help">In playback the freeze waits for you: <kbd>→</kbd> or a click shows the next part, <kbd>←</kbd> goes back, <kbd>Space</kbd> continues. Exports use the timing below.</p>
    <div class="field"><label>Order · drag to change, top appears first</label>
      <div class="mp-list" id="mpList">${shapes.map((s, i) => {
        const x = motionOf(s);
        const info = [introName(x.intro, kindOf(s)), LOOP_NAMES[x.loop] + (x.loop !== 'none' && x.count ? ` ${x.count}×` : ''),
          x.delay ? `+${+x.delay.toFixed(1)} s` : '', x.together ? 'with previous' : ''].filter(Boolean).join(' · ');
        return `<div class="mp-item ${i === sel ? 'sel' : ''} ${x.together ? 'together' : ''}" draggable="true" data-i="${i}">
          <span class="handle">⠿</span><span class="sw" style="background:${esc(s.color)}"></span>
          <span class="mp-name">${steps ? `<span class="mp-step">${steps[i] + 1}</span>` : `${i + 1}.`} ${esc(typeName(s))}${s.live ? ` <span class="live-tag" title="Keeps moving after the freeze">Live ${liveLenOf(s)} s</span>` : ''}</span>
          <span class="muted small">${esc(info)}</span></div>`;
      }).join('') || '<p class="muted small">Nothing drawn yet.</p>'}</div>
    </div>
    <div class="field mp-shape">
      <label>${sh ? `Selected: ${esc(typeName(sh))}` : 'New shapes'}</label>
      ${sh ? liveHTML(sh) : '<p class="muted small" style="margin:0 0 6px">Select a shape (Select tool, or click it in the list) to change just that one, or to make it Live.</p>'}
      <div class="mp-ctl"><span>Speed</span><input type="range" id="mpSpeed" min="${SPEED.min}" max="${SPEED.max}" step="${SPEED.step}" value="${m.speed}">
        <span class="mono small" id="mpSpeedVal">${m.speed}×</span></div>
      <div class="mp-ctl" ${loop === 'none' ? 'title="This shape has no loop"' : ''}><span>Strength</span>
        <input type="range" id="mpStrength" min="${STRENGTH.min}" max="${STRENGTH.max}" step="${STRENGTH.step}" value="${m.strength}" ${loop === 'none' ? 'disabled' : ''}>
        <span class="mono small" id="mpStrengthVal">${Math.round(m.strength * 100)}%</span></div>
      <div class="mp-ctl"><span>Loop plays</span><div class="seg" id="mpCount">${COUNTS.map((c) =>
        `<button data-count="${c}" class="${+m.count === c ? 'active' : ''}" ${loop === 'none' ? 'disabled' : ''}>${c ? `${c}×` : 'Forever'}</button>`).join('')}</div></div>
      ${loop === 'shift' || (!sh && defaults.loop === 'shift') ? `<div class="mp-ctl"><span>2nd colour</span><div class="seg mp-colors" id="mpColor2">${swatches('c2', sh ? m.color2 : defaults.color2)}</div></div>` : ''}
      ${sh ? `
      <div class="mp-ctl" title="${sh.live ? 'Past the frozen frame, changing it adds a keyframe at the playhead' : ''}"><span>Opacity</span>
        <input type="range" id="mpOpacity" min="0" max="1" step="0.05" value="${op}"><span class="mono small" id="mpOpacityVal">${Math.round(op * 100)}%</span></div>
      <div class="mp-ctl"><span>Wait</span><input type="number" id="mpDelay" min="0" max="30" step="0.1" value="${+m.delay.toFixed(1)}">
        <span class="muted small">s after the previous shape</span></div>
      <label class="check"><input type="checkbox" id="mpTogether" ${m.together ? 'checked' : ''} ${sel === 0 ? 'disabled' : ''}> Appear together with the previous shape</label>` : ''}
    </div>`;
}

// Panel events (the panel is rebuilt often, so they're delegated from the panel itself).
panel.addEventListener('click', (e) => {
  const ka = e.target.closest('[data-kact]')?.dataset.kact;
  if (ka === 'prev' || ka === 'next') { stepKey(ka === 'prev' ? -1 : 1); return; }
  if (ka === 'toggle') { toggleKey(); return; }
  const track = e.target.closest('#kfTrack');
  if (track) {
    if (!e.target.closest('.kf')) { const r = track.getBoundingClientRect(); seekU(((e.clientX - r.left) / r.width) * liveLenOf(shapes[sel])); }
    return;
  }
  const c2 = e.target.closest('[data-c2]');
  if (c2) { setMotion({ color2: c2.dataset.c2 }); return; }
  const cnt = e.target.closest('[data-count]');
  if (cnt) { setMotion({ count: +cnt.dataset.count }); return; }
  const item = e.target.closest('.mp-item');
  if (item) {
    if (tool !== 'select') setTool('select');
    sel = +item.dataset.i;
    redraw();
  }
});
panel.addEventListener('change', (e) => {
  const id = e.target.id;
  if (id === 'mpReveal') { revealOn = e.target.checked; redraw(); }
  else if (id === 'mpDelay') setMotion({ delay: Math.max(0, Math.min(30, +e.target.value || 0)) });
  else if (id === 'mpTogether') setMotion({ together: e.target.checked });
  else if (id === 'mpLive' && sel != null) setLive(e.target.checked);
  else if (id === 'mpLen' && sel != null && shapes[sel].live) {
    snap();
    shapes[sel].live = { ...shapes[sel].live, len: Math.max(0.5, Math.min(60, +e.target.value || 3)) };
    redraw();
  } else if (id === 'kfEase' && sel != null) {
    const kb = keyBefore(shapes[sel], uNow());
    if (kb) { snap(); kb.ease = e.target.value; redraw(); }
  } else if (id === 'mpOpacity') { panelKey = null; redraw(); }   // show a new keyframe on the strip
  else if (e.target.matches('[data-pick="c2"]')) pickSnap = false;
});
/** Make the selected shape live (it keeps moving after the freeze) or freeze-only again. */
function setLive(on) {
  snap();
  const sh = shapes[sel];
  if (on) {
    const lastKey = Math.max(0, ...(sh.keys || []).map((k) => k.t));
    sh.live = { len: Math.max(3, Math.ceil((lastKey + 0.5) * 2) / 2) };
    toast('Live: step forward (. or the strip) and move the shape to add keyframes. Space previews.', { timeout: 4000 });
  } else {
    delete sh.live;
    if (hasKeys(sh)) toast('Its keyframes are kept, but only play while the shape is Live', { timeout: 3500 });
  }
  redraw();
}
const color2Now = () => (sel != null ? motionOf(shapes[sel]).color2 : defaults.color2);
/** Set the 2nd colour without rebuilding the panel (so the picker / HEX box stay open). */
function setColor2(c, undo) {
  setMotion({ color2: c }, { replay: false, undo, keepPanel: true });
  syncSwatches($('#mpColor2'), 'c2', c);
}
// Keyframe diamonds: click to go to that key, drag along the strip to change its time.
panel.addEventListener('pointerdown', (e) => {
  const kf = e.target.closest('.kf');
  if (!kf || sel == null) return;
  e.preventDefault();
  const sh = shapes[sel], i = +kf.dataset.kf, rect = $('#kfTrack').getBoundingClientRect(), x0 = e.clientX;
  let moved = false;
  snap();
  const move = (ev) => {
    if (!moved && Math.abs(ev.clientX - x0) < 3) return;
    moved = true;
    retimeKey(sh, i, ((ev.clientX - rect.left) / rect.width) * liveLenOf(sh));
    seekU(sh.keys[i].t);
  };
  const up = () => {
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', up);
    if (!moved) { hist.pop(); seekU(sh.keys[i].t); } else redraw();
  };
  addEventListener('pointermove', move);
  addEventListener('pointerup', up);
});
// Sliders change live without rebuilding the panel (that would drop the slider mid-drag); one undo step per drag.
panel.addEventListener('pointerdown', (e) => { if (e.target.type === 'range' && sel != null) snap(); });
panel.addEventListener('input', (e) => {
  const id = e.target.id;
  if (e.target.matches('[data-pick="c2"]')) {
    if (!pickSnap && sel != null) { snap(); pickSnap = true; }
    setColor2(e.target.value, false);
    return;
  }
  if (e.target.matches('[data-hex="c2"]') && !e.target.dataset.wired) {
    e.target.dataset.wired = 1;   // the panel is rebuilt often, so its HEX box is wired on first use
    hexBox(e.target, color2Now, (c) => setColor2(c, true));
    e.target.dispatchEvent(new Event('input'));
    return;
  }
  if (id === 'mpOpacity' && sel != null) {
    const v = +e.target.value;
    commitPose(sel, { op: v });
    $('#mpOpacityVal').textContent = `${Math.round(v * 100)}%`;
    panelKey = panelKeyNow();   // rebuilt on release ('change'), so a new keyframe then shows on the strip
    redraw();
    return;
  }
  if (id !== 'mpSpeed' && id !== 'mpStrength') return;
  const v = +e.target.value;
  setMotion(id === 'mpSpeed' ? { speed: v } : { strength: v }, { replay: false, undo: false, keepPanel: true });
  $(id === 'mpSpeed' ? '#mpSpeedVal' : '#mpStrengthVal').textContent = id === 'mpSpeed' ? `${v}×` : `${Math.round(v * 100)}%`;
});
// Drag a row to change the order shapes appear in (it is also the stacking order: later = on top).
let dragFrom = null;
panel.addEventListener('dragstart', (e) => { const it = e.target.closest('.mp-item'); if (it) dragFrom = +it.dataset.i; });
panel.addEventListener('dragover', (e) => {
  if (dragFrom == null) return;
  e.preventDefault();
  panel.querySelectorAll('.dropbefore').forEach((x) => x.classList.remove('dropbefore'));
  e.target.closest('.mp-item')?.classList.add('dropbefore');
});
panel.addEventListener('drop', (e) => {
  const it = e.target.closest('.mp-item');
  if (dragFrom == null || !it) return;
  e.preventDefault();
  const to = +it.dataset.i;
  if (to !== dragFrom) {
    snap();
    const [moved] = shapes.splice(dragFrom, 1);
    shapes.splice(to, 0, moved);
    if (tool !== 'select') setTool('select');
    sel = to;
    t0 = now();
  }
  dragFrom = null;
  redraw();
});
panel.addEventListener('dragend', () => { dragFrom = null; panelKey = null; redraw(); });

$('#drawIntro').onchange = (e) => setMotion({ in: e.target.value });
$('#drawLoop').onchange = (e) => setMotion({ loop: e.target.value });
$('#drawHold').addEventListener('input', () => { if (active) redraw(); });
$('#drawPreview').onclick = togglePreview;
$('#drawUndo').onclick = undo;
$('#drawClear').onclick = () => { if (shapes.length) { snap(); shapes = []; sel = null; redraw(); } };
$('#drawSave').onclick = save;
$('#drawDelete').onclick = remove;
$('#drawNew').onclick = () => { exit(); enter('new'); };
$('#drawClose').onclick = exit;
$('#tDraw').onclick = toggle;
video.addEventListener('loadedmetadata', layout);
new ResizeObserver(layout).observe(wrap);
on('match', () => { exit(); show(null); });
on('goto-drawing', ({ d, edit }) => jumpTo(d, { edit }));
