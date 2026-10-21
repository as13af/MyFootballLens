// How drawing shapes move: how each one appears (intro), what it loops afterwards, how fast and how
// strongly, how many times, and when. Pure functions shared by the screen, the export renderer and the
// motion panel (telestration.js).
//
// A shape's settings live in sh.anim = { in, loop, speed, strength, count, delay, together, color2 }.
// Missing keys mean the defaults, so drawings saved before these options look exactly as they did.
// Old drawings stored in: true/false (draw-on on/off); both still work.
//
// A shape can also be Live (sh.live = { len }): after the freeze it stays on the playing video for `len`
// seconds and moves between its keyframes, sh.keys (see poseAt).

export const CURVED = { carrow: 'arrow', cdash: 'dash', cline: 'line' };   // 3-click tools -> look of the shape
export const kindOf = (sh) => CURVED[sh.type] || sh.type;

export const LOOP = 1.6;                   // seconds per loop cycle at speed 1×
const STAGGER = 0.18, MAX_STAGGER = 1.1;   // shapes draw on one after another, in list order
export const SETTLE = 0.35;                // a loop eases in after its shape has appeared (and out after its last cycle)
export const SPEED = { min: 0.5, max: 3, step: 0.25 };
export const STRENGTH = { min: 0.25, max: 2, step: 0.25 };
export const COUNTS = [0, 1, 3];           // 0 = for the whole hold

/** Intro (how a shape appears). Text's "draw" is the original rise-and-fade. */
export const INTRO_NAMES = { draw: 'Draw-on', fade: 'Fade', pop: 'Pop', type: 'Typewriter', none: 'None' };
export const introName = (intro, kind) => (kind === 'text' && intro === 'draw' ? 'Rise' : INTRO_NAMES[intro]);
export const introsFor = (kind) => (kind === 'text' ? ['type', 'fade', 'pop', 'draw', 'none'] : ['draw', 'fade', 'pop', 'none']);
/** What "Auto" gives a new shape. */
export const autoIntro = (kind) => (kind === 'circle' || kind === 'spot' ? 'pop' : kind === 'text' ? 'type' : 'draw');
const DRAW_DUR = { arrow: 0.55, dash: 0.65, line: 0.5, free: 0.7, circle: 0.45, spot: 0.45, rect: 0.4, text: 0.35 };

/** Loop effects each kind can use; the first one is its default. */
const COMMON = ['pulse', 'shift', 'blink', 'flash', 'none'];
export const LOOPS = {
  arrow: ['pulse', 'flow', 'shift', 'blink', 'flash', 'none'],
  line: ['pulse', 'flow', 'shift', 'blink', 'flash', 'none'],
  free: ['pulse', 'flow', 'shift', 'blink', 'flash', 'none'],
  dash: ['flow', ...COMMON], rect: ['flow', ...COMMON],
  circle: ['ripple', ...COMMON], spot: ['ripple', ...COMMON],
  text: ['none', 'shift', 'blink', 'flash'],
};
export const LOOP_NAMES = { pulse: 'Pulse', flow: 'Flow', ripple: 'Ripple', shift: 'Colour shift', blink: 'Soft blink', flash: 'Hard flash', none: 'None' };
export const ALL_LOOPS = ['pulse', 'flow', 'ripple', 'shift', 'blink', 'flash', 'none'];

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const snapTo = (v, step) => Math.round(v / step) * step;

/** Every setting of a shape, with defaults filled in and odd values cleaned up. */
export function motionOf(sh) {
  const a = sh.anim || {}, kind = kindOf(sh);
  let intro = a.in;
  if (intro === undefined || intro === true) intro = 'draw';
  else if (intro === false) intro = 'none';
  else if (!introsFor(kind).includes(intro)) intro = 'draw';
  const loops = LOOPS[kind] || ['none'];
  return {
    intro,
    loop: loops.includes(a.loop) ? a.loop : loops[0],
    speed: clamp(snapTo(+a.speed || 1, SPEED.step), SPEED.min, SPEED.max),
    strength: clamp(snapTo(+a.strength || 1, STRENGTH.step), STRENGTH.min, STRENGTH.max),
    count: COUNTS.includes(+a.count) ? +a.count : 0,
    delay: clamp(+a.delay || 0, 0, 30),
    together: !!a.together,
    color2: /^#[0-9a-f]{6}$/i.test(a.color2 || '') ? a.color2 : '#ffffff',
  };
}

function introDur(sh, m) {
  if (m.intro === 'none') return 0;
  const base = m.intro === 'draw' ? DRAW_DUR[kindOf(sh)] || 0.4
    : m.intro === 'fade' ? 0.4 : m.intro === 'pop' ? 0.45
    : clamp(String(sh.text || '').length * 0.04, 0.4, 2.5);   // typewriter
  return base / m.speed;
}

/** Shapes with no intro and no delay are context: there from the first frame, outside the sequence. */
const isInstant = (m) => m.intro === 'none' && !m.delay && !m.together;

/**
 * When each shape appears and loops. `starts` (optional) overrides the start times: step-by-step reveal
 * uses it, with Infinity for shapes not shown yet.
 * Returns [{ m, start, dur, loopStart, period, loopEnd }] (loopEnd: Infinity = loops for the whole hold).
 */
export function timeline(list, starts = null) {
  let n = 0, extra = 0, prev = 0;
  return list.map((sh, i) => {
    const m = motionOf(sh);
    let start;
    if (isInstant(m)) start = 0;
    else if (m.together && i > 0) start = prev + m.delay;
    else { extra += m.delay; start = Math.min(n++ * STAGGER, MAX_STAGGER) + extra; }
    if (!isInstant(m)) prev = start;
    if (starts) start = starts[i];
    const dur = introDur(sh, m), period = LOOP / m.speed, loopStart = start + dur;
    return { m, start, dur, loopStart, period, loopEnd: m.count ? loopStart + m.count * period : Infinity };
  });
}

/** Seconds until every shape has appeared and every finite loop has finished (forever loops: until they settle). */
export function animLength(list) {
  const tl = timeline(list);
  const perShape = Math.max(0, ...tl.map((x) => {
    if (x.m.loop === 'none') return x.loopStart;
    return Number.isFinite(x.loopEnd) ? x.loopEnd + SETTLE : x.loopStart + SETTLE;
  }));
  // v1's rule (last intro + settle): never shorter, so old drawings export exactly the same frames
  const v1 = Math.max(0, ...tl.map((x) => x.loopStart)) + (tl.some((x) => x.m.loop !== 'none') ? SETTLE : 0);
  return Math.max(perShape, v1);
}

export const isAnimated = (list) => list.some((sh) => { const m = motionOf(sh); return m.intro !== 'none' || m.delay > 0 || m.loop !== 'none'; });
export const loopsForever = (list) => list.some((sh) => { const m = motionOf(sh); return m.loop !== 'none' && !m.count; });

const gcd = (a, b) => (b ? gcd(b, a % b) : a);

/**
 * Frames to render for exports: `intro` frames play once, then `loop` frames repeat for the rest of the hold.
 * Loops use the video clock (phase = t / period), and speeds are multiples of 0.25×, so all forever-loops
 * together repeat every 6.4 s / gcd(4 × speeds): the loop part is at most one such cycle.
 */
export function exportPlan(list, fps) {
  const intro = Math.ceil(animLength(list) * fps);
  if (!loopsForever(list)) return { intro, loop: 1 };
  const ks = list.map(motionOf).filter((m) => m.loop !== 'none' && !m.count).map((m) => Math.round(m.speed * 4));
  const cycle = (LOOP * 4) / ks.reduce(gcd);
  for (let mult = 1; mult <= 8; mult++) {   // a whole number of frames, so the repeat is seamless
    const f = cycle * mult * fps;
    if (Math.abs(f - Math.round(f)) < 1e-6) return { intro, loop: Math.round(f) };
  }
  return { intro, loop: Math.round(cycle * fps) };
}

/**
 * Step-by-step reveal: step k = one shape in the sequence plus the shapes "together" with it.
 * Context shapes (no intro, no delay) are in step 0. Returns a step number per shape.
 */
export function revealSteps(list) {
  let step = -1;
  return list.map((sh, i) => {
    const m = motionOf(sh);
    if (isInstant(m)) return 0;
    if (!(m.together && i > 0 && step >= 0)) step++;
    return step;
  }).map((s) => Math.max(0, s));
}

/** Mix two #rrggbb colours, k = 0 → a, 1 → b. */
export function mixHex(a, b, k) {
  const pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16);
  const ch = (sh) => Math.round(((pa >> sh) & 255) + (((pb >> sh) & 255) - ((pa >> sh) & 255)) * k);
  return '#' + ((ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).padStart(6, '0');
}

// ---------- keyframes (live shapes) ----------
// sh.keys = [{ t, pts, color, op, ease }], sorted by t (seconds after the video resumes). Between two keys
// every point moves, the colour mixes and the opacity fades; a key's `ease` shapes the move that leaves it.
// With keys, sh.pts / sh.color / sh.op mirror the first key (thumbnails and the still look use them).
export const KEY_TOL = 0.02;   // edits this close to a key change that key (half a frame at 25 fps)
export const EASES = { ease: 'Eased', linear: 'Linear' };
export const hasKeys = (sh) => !!sh.keys?.length;
const easeInOut = (v) => (v < 0.5 ? 4 * v * v * v : 1 - (-2 * v + 2) ** 3 / 2);
const lerp = (a, b, k) => a + (b - a) * k;
const clonePts = (pts) => pts.map((p) => [p[0], p[1]]);
const roundT = (t) => Math.round(t * 1000) / 1000;

/** The shape as it is `u` seconds after the video resumes (itself when it has no keys). */
export function poseAt(sh, u) {
  const K = sh.keys;
  if (!K?.length || u == null) return sh;
  let i = 0;
  while (i < K.length - 1 && K[i + 1].t <= u) i++;
  const a = K[i], b = K[i + 1];
  if (!b || u <= a.t) return { ...sh, pts: a.pts, color: a.color, op: a.op ?? 1 };
  const v = (u - a.t) / (b.t - a.t || 1), k = a.ease === 'linear' ? v : easeInOut(v);
  return {
    ...sh,
    pts: a.pts.map((p, j) => { const q = b.pts[j] || p; return [lerp(p[0], q[0], k), lerp(p[1], q[1], k)]; }),
    color: a.color === b.color ? a.color : mixHex(a.color, b.color, k),
    op: lerp(a.op ?? 1, b.op ?? 1, k),
  };
}

export const keyIndex = (sh, u) => (sh.keys || []).findIndex((k) => Math.abs(k.t - u) <= KEY_TOL);
/** The key whose move is happening at `u` (the last one at or before it). */
export const keyBefore = (sh, u) => [...(sh.keys || [])].reverse().find((k) => k.t <= u + KEY_TOL) || null;

function syncBase(sh) {
  const k = sh.keys[0];
  Object.assign(sh, { pts: clonePts(k.pts), color: k.color, op: k.op });
}

/**
 * Change the shape at `u` (patch: pts / color / op): updates the key there or adds one. A shape without keys
 * first gets a key at its start holding how it looks now, so drawing on frame 1 and moving it on frame 50 glides.
 */
export function setKey(sh, u, patch = {}) {
  u = roundT(Math.max(0, u));
  if (!hasKeys(sh)) sh.keys = [{ t: 0, pts: clonePts(sh.pts), color: sh.color, op: sh.op ?? 1, ease: 'ease' }];
  let k = sh.keys[keyIndex(sh, u)];
  if (!k) {
    const p = poseAt(sh, u);
    k = { t: u, pts: clonePts(p.pts), color: p.color, op: p.op ?? 1, ease: keyBefore(sh, u)?.ease || 'ease' };
    sh.keys.push(k);
    sh.keys.sort((a, b) => a.t - b.t);
  }
  Object.assign(k, patch, patch.pts ? { pts: clonePts(patch.pts) } : {});
  syncBase(sh);
  return k;
}

/** Remove the key at `u`; one key left = no motion, so the shape just keeps that look. */
export function removeKey(sh, u) {
  const i = keyIndex(sh, u);
  if (i < 0) return false;
  sh.keys.splice(i, 1);
  if (sh.keys.length) syncBase(sh);
  if (sh.keys.length <= 1) delete sh.keys;
  return true;
}

/** Move a key to a new time, keeping it between its neighbours. */
export function retimeKey(sh, i, t) {
  const K = sh.keys, lo = i ? K[i - 1].t + KEY_TOL * 2 : 0, hi = i < K.length - 1 ? K[i + 1].t - KEY_TOL * 2 : Infinity;
  K[i].t = roundT(clamp(t, lo, hi));
  if (i === 0) syncBase(sh);
}
