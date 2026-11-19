// When everything happens in a heatmap clip. Pure functions: the preview and the export renderer ask the same
// plan what to draw at time t, so the file is exactly what the page shows.
//
//   intro   title + stat strip rise in, pitch lines draw on
//   sweep   heat blooms from the player's own goal toward the attacking end
//   replay  passes, carries, dribbles, defensive actions, then shots by minute; key moments slow down + caption
//   zones   thirds / channels % count up
//   hold    everything stays; the heat breathes (glow)

export const DEFAULTS = {
  // heat shape
  sigma: 4, gain: 1, cutoff: 0.02, opacity: 0.92, cmap: 'scout',
  // motion
  duration: 8, fps: 60, hold: 2, easing: 'ease', order: 'type', glow: 0.6, keySlow: 3,
  // layers
  layers: {
    title: true, stats: true, zones: true, lines: true, captions: true,
    pass: true, carry: true, dribble: true, defensive: true, shot: true, failed: true,
  },
  // pitch & colours
  bg: '#0d0221', line: '#ffffff', lineAlpha: 0.85, flip: false, mirrorY: false,
  // export
  aspects: ['16x9'], variants: ['full'],
};

/** Deep-merge saved settings over the defaults (unknown keys dropped, wrong types ignored). */
export function withDefaults(s) {
  const out = structuredClone(DEFAULTS);
  if (!s || typeof s !== 'object') return out;
  for (const [k, v] of Object.entries(DEFAULTS)) {
    if (!(k in s)) continue;
    if (k === 'layers') {
      for (const l of Object.keys(v)) if (typeof s.layers?.[l] === 'boolean') out.layers[l] = s.layers[l];
    } else if (Array.isArray(v)) {
      if (Array.isArray(s[k])) out[k] = s[k].filter((x) => typeof x === 'string');
    } else if (typeof s[k] === typeof v) out[k] = s[k];
  }
  return out;
}

export const clamp01 = (v) => Math.max(0, Math.min(1, v));
export const EASES = {
  ease: (v) => (v < 0.5 ? 4 * v * v * v : 1 - (-2 * v + 2) ** 3 / 2),
  linear: (v) => v,
  snappy: (v) => 1 - (1 - v) ** 4,
};
export const easeOut = (v) => 1 - (1 - clamp01(v)) ** 3;
export const smooth = (v) => { const x = clamp01(v); return x * x * (3 - 2 * x); };
/** Eased 0–1 progress of something that starts at `a` and lasts `d` seconds. */
export const prog = (t, a, d, ease = easeOut) => (d <= 0 ? (t >= a ? 1 : 0) : ease(clamp01((t - a) / d)));

/** Events the layers let through, in replay order. */
export function visibleEvents(md, s) {
  const L = s.layers;
  const list = md.events.filter((e) => L[e.group] && (L.failed || e.ok !== false || e.key));
  if (s.order === 'sweep') {   // back to front, like the heat; shots still last
    const rest = list.filter((e) => e.group !== 'shot').sort((a, b) => a.from.x - b.from.x);
    return [...rest, ...list.filter((e) => e.group === 'shot')];
  }
  const rank = { pass: 0, carry: 1, dribble: 2, defensive: 3, shot: 4 };
  return list.map((e, i) => [e, i]).sort((a, b) => rank[a[0].group] - rank[b[0].group] || a[1] - b[1]).map((p) => p[0]);
}

/**
 * The clip's schedule. Returns {D, hold, active, intro, sweep:[a,b], replay:[a,b], zones:[a,b], events:[{e, t, d,
 * cap}], groups:[{group, t, d}]} — times in seconds. Each event draws in over `d` from `t`; key moments get a
 * longer slot (`keySlow` × a normal one, at least 0.7 s) and a caption for `cap` seconds.
 */
export function plan(md, s) {
  const D = Math.max(1, s.duration);
  const hold = Math.min(Math.max(0, s.hold), D * 0.6);
  const active = D - hold;
  const intro = Math.min(0.6, active * 0.15);
  const evs = md ? visibleEvents(md, s) : [];
  const has = evs.length > 0;
  const sweep = has ? [active * 0.04, active * 0.46] : [active * 0.04, active * 0.88];
  const replay = has ? [active * 0.38, active * 0.97] : [active, active];
  const zones = [active * (has ? 0.8 : 0.7), active];
  const L = replay[1] - replay[0];
  // Runs of one kind (passes, carries…; back→front order: all actions, then shots) each get a window of their own,
  // at least ~0.6 s so its label can be read, the rest shared by weight (a key moment weighs keySlow).
  const runs = [];
  for (const e of evs) {
    const kind = s.order === 'sweep' && e.group !== 'shot' ? 'all' : e.group;
    if (!runs.length || runs[runs.length - 1].group !== kind) runs.push({ group: kind, evs: [] });
    runs[runs.length - 1].evs.push(e);
  }
  const weight = (r) => r.evs.reduce((a, e) => a + (e.key ? s.keySlow : 1), 0);
  const total = runs.reduce((a, r) => a + weight(r), 0) || 1;
  // a run's floor: 0.6 s for its label, 0.75 s per key moment for its caption — scaled down if they don't fit
  const floors = runs.map((r) => Math.max(0.6, 0.75 * r.evs.filter((e) => e.key).length));
  const fit = Math.min(1, (L * 0.85) / (floors.reduce((a, b) => a + b, 0) || 1));
  const spare = Math.max(0, L - floors.reduce((a, b) => a + b * fit, 0));
  const events = [], groups = [];
  let t = replay[0];
  for (const [ri, r] of runs.entries()) {
    const dur = floors[ri] * fit + (spare * weight(r)) / total;
    const keys = r.evs.filter((e) => e.key).length, normal = r.evs.length - keys;
    let unit = dur / weight(r), keySlot = s.keySlow * unit;
    if (keys && normal && keySlot < 0.7) {   // key moments need time to read their caption
      keySlot = Math.min(0.7, (dur * 0.65) / keys);
      unit = (dur - keys * keySlot) / normal;
    } else if (keys && !normal) keySlot = dur / keys;
    groups.push({ group: r.group, t, d: dur, n: r.evs.length });
    for (const e of r.evs) {
      const slot = e.key ? keySlot : unit;
      const d = Math.max(0.18, Math.min(e.key ? Math.max(keySlot, 0.3) : 0.45, slot * 2.5));
      events.push({ e, t, d, cap: e.key && e.caption ? Math.max(keySlot + 0.35, 1.0) : 0 });
      t += slot;
    }
  }
  // one caption at a time: each ends when the next begins
  const capped = events.filter((x) => x.cap);
  capped.forEach((x, i) => { if (capped[i + 1]) x.cap = Math.max(0.3, Math.min(x.cap, capped[i + 1].t - x.t)); });
  return { D, hold, active, intro, sweep, replay, zones, events, groups };
}

/** How far the heat front has travelled (0 = own goal line, 1 = everything shown). */
export function sweepAt(p, t, s) {
  const [a, b] = p.sweep;
  return (EASES[s.easing] || EASES.ease)(clamp01((t - a) / Math.max(1e-6, b - a)));
}

/** Glow pulse 0–1 during the hold (eases in so the hold starts calm). */
export function glowAt(p, t) {
  if (t < p.active) return 0;
  const u = t - p.active;
  return smooth(u / 0.5) * (0.5 - 0.5 * Math.cos((2 * Math.PI * u) / 1.6));
}

export const frameCount = (s) => Math.max(1, Math.round(Math.max(1, s.duration) * s.fps));
