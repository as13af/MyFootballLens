// Heat field: a port of Lens Data's heatmap.py — counts binned into a 100×100 grid on the Opta 0–100
// pitch, gaussian_filter (σ=4, reflect edges, truncate 4σ), coloured with its "scout" ramp. Shared by the player
// card and the heatmap animation page. Row 0 of a grid is the top of the pitch (y = 100).

export const N = 100;
export const SCOUT = ['#0d0221', '#1b1464', '#7b2d8b', '#f77f00', '#fcbf49', '#ffffff'];   // heatmap.py colours

/** Colour ramps offered on the heatmap page (low → high). */
export const CMAPS = {
  scout: SCOUT,
  fire: ['#120000', '#5c0a0a', '#b3200e', '#f2601b', '#fbbf3c', '#fff7d6'],
  ice: ['#020b1c', '#0b3a6f', '#1679b8', '#3fc1d9', '#a9ecf2', '#ffffff'],
  turf: ['#04140b', '#0d4d2b', '#2c8a3f', '#9ccc3c', '#f2e85c', '#ffffff'],
  mono: ['#000000', '#3a3a3a', '#7a7a7a', '#b5b5b5', '#e2e2e2', '#ffffff'],
};

/** Counts per cell. `points` = [[x, y, weight]] in 0–100; `flip` mirrors x (attacking left). */
export function binGrid(points, { flip = false, mirrorY = false } = {}) {
  const grid = new Float64Array(N * N);
  for (const [x0, y0, n] of points) {
    if (!n) continue;
    const xx = flip ? 100 - x0 : x0, yy = mirrorY ? 100 - y0 : y0;
    const x = Math.min(Math.trunc(xx), N - 1), y = Math.min(Math.trunc(yy), N - 1);
    if (x >= 0 && y >= 0) grid[(N - 1 - y) * N + x] += n;
  }
  return grid;
}

const kernels = new Map();
function kernel(sigma) {
  if (!kernels.has(sigma)) {
    const rad = Math.trunc(4 * sigma + 0.5);   // scipy: truncate=4.0
    const k = Array.from({ length: 2 * rad + 1 }, (_, i) => Math.exp(-((i - rad) ** 2) / (2 * sigma * sigma)));
    const sum = k.reduce((a, b) => a + b, 0);
    kernels.set(sigma, { rad, k: Float64Array.from(k, (v) => v / sum) });
  }
  return kernels.get(sigma);
}

const refl = (i) => {   // scipy 'reflect': (d c b a | a b c d | d c b a)
  while (i < 0 || i >= N) i = i < 0 ? -i - 1 : 2 * N - i - 1;
  return i;
};

/** Separable gaussian blur of a grid (σ in cells, 0.5–20). */
export function blurGrid(grid, sigma = 4) {
  const s = Math.max(0.5, Math.min(20, sigma));
  const { rad, k } = kernel(s);
  const idx = Int32Array.from({ length: N + 2 * rad }, (_, i) => refl(i - rad));
  const tmp = new Float64Array(N * N), out = new Float64Array(N * N);
  for (let r = 0; r < N; r++) {
    const row = r * N;
    for (let c = 0; c < N; c++) {
      let v = 0;
      for (let i = 0; i <= 2 * rad; i++) v += k[i] * grid[row + idx[c + i]];
      tmp[row + c] = v;
    }
  }
  for (let r = 0; r < N; r++) {
    for (let c = 0; c < N; c++) {
      let v = 0;
      for (let i = 0; i <= 2 * rad; i++) v += k[i] * tmp[idx[r + i] * N + c];
      out[r * N + c] = v;
    }
  }
  return out;
}

export const densityGrid = (points, { sigma = 4, flip = false, mirrorY = false } = {}) =>
  blurGrid(binGrid(points, { flip, mirrorY }), sigma);

export const gridMax = (g) => g.reduce((a, b) => Math.max(a, b), 0);

const rgbCache = new Map();
const rgbStops = (cmap) => {
  const key = cmap.join();
  if (!rgbCache.has(key)) rgbCache.set(key, cmap.map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16))));
  return rgbCache.get(key);
};

/**
 * The grid as a 100×100 image. `vmax` = the value drawn in the top colour (default: the grid's own peak — an
 * animation passes the finished map's peak so heat grows instead of rescaling). Alpha ramps from 0 at `lo` to
 * `peak` at `hi` (fractions of vmax), as heatmap.py's heat_alpha(); `hard` = the older cut at `lo` (player card).
 * `gain` brightens (>1) or dims the colours without moving the edge.
 */
export function colorize(grid, { vmax = null, cmap = SCOUT, lo = 0.02, hi = 0.08, peak = 0.92, hard = false,
  gain = 1, canvas = null } = {}) {
  const max = vmax ?? gridMax(grid);
  const stops = rgbStops(cmap), top = stops.length - 1;
  const cv = canvas || Object.assign(document.createElement('canvas'), { width: N, height: N });
  const ctx = cv.getContext('2d');
  const im = ctx.createImageData(N, N);
  const d = im.data;
  if (max > 0) {
    for (let i = 0; i < N * N; i++) {
      const v = grid[i] / max;
      const a = hard ? (v < lo ? 0 : peak) : Math.max(0, Math.min(1, (v - lo) / (hi - lo))) * peak;
      if (a <= 0) continue;
      const f = Math.min(1, v * gain) * top;
      const s = Math.min(top - 1, Math.floor(f)), u = f - s;
      for (let ch = 0; ch < 3; ch++) d[i * 4 + ch] = Math.round(stops[s][ch] + (stops[s + 1][ch] - stops[s][ch]) * u);
      d[i * 4 + 3] = Math.round(a * 255);
    }
  }
  ctx.putImageData(im, 0, 0);
  return cv;
}
