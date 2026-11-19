// Export: every frame is drawn here (transparent PNG), uploaded in chunks, then the server encodes the chosen
// files with ffmpeg (app/heatmap.py). Set "a" has the pitch lines; set "b" (overlay outputs only) doesn't.
import { api } from '../api.js';
import { clipName } from './data.js';
import { ASPECTS, renderFrame } from './render.js';
import { frameCount, plan } from './timeline.js';

const POOL = 6;     // canvases encoding PNGs in parallel
const CHUNK = 48;   // frames per upload request

async function renderChunk(pool, md, s, p, aspect, f0, n, lines) {
  const blobs = [];
  for (let i = 0; i < n; i += pool.length) {
    const batch = pool.slice(0, Math.min(pool.length, n - i)).map((c, k) => {
      const ctx = c.getContext('2d');
      renderFrame(ctx, md, s, p, aspect, (f0 + i + k) / s.fps, { background: false, lines });
      return new Promise((ok, bad) => c.toBlob((b) => (b ? ok(b) : bad(new Error('The browser could not encode a frame'))), 'image/png'));
    });
    blobs.push(...await Promise.all(batch));
  }
  return blobs;
}

async function upload(rid, set, start, blobs) {
  const q = new URLSearchParams({ set, start, sizes: blobs.map((b) => b.size).join(',') });
  const r = await fetch(`/api/heatmap/renders/${rid}/frames?${q}`, { method: 'POST', body: new Blob(blobs) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || 'Uploading frames failed');
}

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/**
 * Render and encode one clip per chosen aspect. `onProgress({aspect, phase, frac, text})`; `cancelled()` is polled
 * between chunks. Returns [{aspect, files, folder}].
 */
export async function exportClips(md, s, { onProgress = () => {}, cancelled = () => false, name } = {}) {
  await document.fonts.ready;
  const aspects = s.aspects.filter((a) => ASPECTS[a]);
  if (!aspects.length) throw new Error('Pick at least one size');
  if (!s.variants.length) throw new Error('Pick at least one output');
  const p = plan(md, s), frames = frameCount(s), results = [];
  for (const aspect of aspects) {
    const { w, h } = ASPECTS[aspect];
    const r = await api.post('/api/heatmap/renders', {
      w, h, fps: s.fps, frames, variants: s.variants, bg: s.bg, name: name || clipName(md), aspect,
    });
    const pool = Array.from({ length: POOL }, () => Object.assign(document.createElement('canvas'), { width: w, height: h }));
    const work = frames * r.sets.length;
    let done = 0;
    for (let f0 = 0; f0 < frames; f0 += CHUNK) {
      const n = Math.min(CHUNK, frames - f0);
      for (const set of r.sets) {
        if (cancelled()) throw new Error('Export cancelled');
        const blobs = await renderChunk(pool, md, s, p, aspect, f0, n, set === 'a');
        await upload(r.rid, set, f0, blobs);
        done += n;
        onProgress({ aspect, phase: 'frames', frac: done / work, text: `${ASPECTS[aspect].label}: frames ${Math.round((100 * done) / work)}%` });
      }
    }
    pool.forEach((c) => { c.width = c.height = 0; });
    let job = await api.post(`/api/heatmap/renders/${r.rid}/encode`);
    while (job.status === 'queued' || job.status === 'running') {
      onProgress({ aspect, phase: 'encode', frac: job.progress || 0,
        text: `${ASPECTS[aspect].label}: ${job.status === 'queued' ? 'waiting for another render…' : `encoding ${Math.round((job.progress || 0) * 100)}%`}` });
      await sleep(400);
      job = await api.get(`/api/jobs/${job.id}`);
    }
    if (job.status !== 'done') throw new Error(job.error || `Encoding ${job.status}`);
    results.push({ aspect, files: job.files || [], folder: job.folder });
  }
  return results;
}
