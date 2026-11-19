// Title cards for a playlist export: an intro (player, role, match), story cards placed between clips, and an
// outro with the analyst's own review.
// Drawn on a 1920×1080 canvas and sent to the server as PNGs; ffmpeg letterboxes them to the export size.
// Two looks: MyFootballLens (navy, Hubot Sans + Inter) and Custom (black & white in your own fonts, with your logo).
import { S } from './state.js';
import { look, brandReady, brandFonts, brandLogo } from './brand.js';

export const W = 1920, H = 1080, PAD = 130;
const MFL_BODY = 'Inter, "Segoe UI", sans-serif';
const LOOKS = {
  mfl: () => ({
    C: { bg1: '#1F2840', bg2: '#334162', text: '#FFFFFF', text2: '#DCE3F1', muted: '#B4C1DB', accent: '#809AD0',
      sand: '#C4AF9A', good: '#8FD3A8', improve: '#C4AF9A', line: '#4A5F8C', ink: '#1F2840', glow: '128,154,208' },
    HEAD: '"Hubot Sans", Inter, sans-serif', BODY: MFL_BODY, QUOTE: MFL_BODY, LABEL: MFL_BODY, caps: false,
  }),
  // Labels, headings and the rating in the heading font; paragraphs in the quote (serif) font. Team colours and
  // the heatmap keep their colours; everything else is black, white or grey.
  custom: () => {
    const f = brandFonts();
    return {
      C: { bg1: '#000000', bg2: '#111111', text: '#FFFFFF', text2: '#C8C8C8', muted: '#8C8C8C', accent: '#FFFFFF',
        sand: '#FFFFFF', good: '#FFFFFF', improve: '#9E9E9E', line: '#2E2E2E', ink: '#0A0A0A', glow: '255,255,255' },
      HEAD: f.heading, BODY: f.body, QUOTE: f.quote, LABEL: f.heading, caps: true,
    };
  },
};
/** The current look's palette and font stacks (set by useLook; live bindings for playercard.js). */
export let C, HEAD, BODY, QUOTE, LABEL, LOOK;
let CAPS = false;

/** Switch the cards to look `v` ('custom' / 'mfl'; the remembered one by default). */
export function useLook(v = look()) {
  LOOK = v === 'custom' ? 'custom' : 'mfl';
  ({ C, HEAD, BODY, QUOTE, LABEL, caps: CAPS } = LOOKS[LOOK]());
}
useLook('mfl');

/** Names and headlines: UPPERCASE in the Custom look. */
export const caps = (s) => (CAPS ? s.toUpperCase() : s);

/** Your own logo (white), `h` px tall, with its bottom-left or bottom-right corner at (x, bottom). */
export function drawLogo(ctx, x, bottom, h = 46, align = 'right') {
  const img = LOOK === 'custom' ? brandLogo() : null;
  if (!img) return;
  const w = img.naturalWidth * h / img.naturalHeight;
  ctx.drawImage(img, align === 'right' ? x - w : x, bottom - h, w, h);
}

export const reviewText = (r = {}) => ['summary', 'strengths', 'improve'].some((k) => (r[k] || '').trim());

export function canvas() {
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, C.bg1); g.addColorStop(1, C.bg2);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = C.accent;
  ctx.fillRect(0, 0, 14, H);
  ctx.textBaseline = 'alphabetic';
  return [cv, ctx];
}

export function text(ctx, s, x, y, font, color, { align = 'left', spacing = 0 } = {}) {
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.letterSpacing = `${spacing}px`;
  ctx.fillText(s, x, y);
  ctx.letterSpacing = '0px';
}

/** Largest font size (from `size` down to `min`) that fits `s` in `maxW`. */
export function fitSize(ctx, s, weight, family, size, min, maxW) {
  for (; size > min; size -= 4) {
    ctx.font = `${weight} ${size}px ${family}`;
    if (ctx.measureText(s).width <= maxW) break;
  }
  return size;
}

/** Wrap `s` into lines no wider than `maxW` with the current font; blank lines in the source are kept. */
function wrap(ctx, s, maxW) {
  const out = [];
  for (const para of s.split('\n')) {
    const words = para.split(/\s+/).filter(Boolean);
    let line = '';
    for (const w of words) {
      const next = line ? `${line} ${w}` : w;
      if (line && ctx.measureText(next).width > maxW) { out.push(line); line = w; } else line = next;
    }
    out.push(line);
  }
  return out;
}

/** Strengths / To improve: one bullet per line the analyst typed (leading "-", "•" or "*" removed). */
const bullets = (s) => (s || '').split('\n').map((l) => l.replace(/^\s*[-•*]\s*/, '').trim()).filter(Boolean);

/** Card title and subtitle: "Marc Klok, Defensive Midfielder, #23" splits at the first comma; the review's
 *  subtitle, when written, replaces the part after it. */
export function heading(pl) {
  const name = (pl.name || '').trim();
  const cut = name.indexOf(',');
  const [head, rest] = cut > 0 ? [name.slice(0, cut).trim(), name.slice(cut + 1).trim()] : [name, ''];
  return { name: head, sub: (pl.review?.subtitle || '').trim() || rest };
}

/** Position and minutes played from the review, as [label, value] pairs; empty ones are left out. */
function playerFacts(pl) {
  const r = pl.review || {};
  return [['Position', (r.position || '').trim()], ['Minutes played', r.minutes ? `${r.minutes}'` : '']].filter((f) => f[1]);
}

/** The subtitle, unless it only repeats the position shown next to it. */
const subBesides = (sub, facts) => (facts.some(([, v]) => v.toLowerCase() === sub.toLowerCase()) ? '' : sub);

function matchLine() {
  const m = S.match || {};
  const a = m.team_a || 'Team A', b = m.team_b || 'Team B';
  // The title is left out when it only names the two teams ("Bali United Vs Persijap"): the team row already does.
  const title = (m.title || '').trim();
  const plain = [a, b].every((t) => title.toLowerCase().includes(t.toLowerCase()));
  const score = m.score_a != null && m.score_b != null ? `${m.score_a} – ${m.score_b}` : '';
  return { title: plain ? '' : title, meta: [m.competition, m.stage, m.date].filter(Boolean).join(' · '), score,
    teams: [[a, m.color_a || '#3b82f6'], [b, m.color_b || '#ef4444']] };
}

function intro(pl) {
  const [cv, ctx] = canvas();
  const { name } = heading(pl);
  const facts = playerFacts(pl);
  const sub = subBesides(heading(pl).sub, facts);
  const top = facts.length ? 270 : 330;   // the facts row takes ~120 px; start higher to stay centred
  text(ctx, pl.team && !pl.player_id ? 'TEAM REVIEW' : 'PLAYER REVIEW', PAD, top, `600 34px ${LABEL}`, C.sand, { spacing: 6 });
  const fs = fitSize(ctx, caps(name), 800, HEAD, 128, 56, W - 2 * PAD);
  text(ctx, caps(name), PAD, top + 30 + fs, `800 ${fs}px ${HEAD}`, C.text);
  let y = top + 30 + fs;
  if (sub) {
    y += 76;
    const ss = fitSize(ctx, sub, 500, BODY, 48, 28, W - 2 * PAD);
    text(ctx, sub, PAD, y, `500 ${ss}px ${BODY}`, C.text2);
  }
  if (facts.length) {   // POSITION / MINUTES PLAYED: small label over its value, side by side
    y += sub ? 74 : 84;
    let x = PAD;
    facts.forEach(([label, value]) => {
      text(ctx, label.toUpperCase(), x, y, `600 26px ${LABEL}`, C.sand, { spacing: 4 });
      const lw = ctx.measureText(label.toUpperCase()).width + 4 * label.length;
      text(ctx, value, x, y + 58, `600 46px ${BODY}`, C.text);
      x += Math.max(lw, ctx.measureText(value).width) + 110;
    });
    y += 58;
  }
  y += 70;
  ctx.fillStyle = C.line;
  ctx.fillRect(PAD, y, W - 2 * PAD, 3);
  y += 90;
  matchFooter(ctx, y);
  drawLogo(ctx, W - PAD, H - 96);
  return cv.toDataURL('image/png');
}

/** "Team A ■ vs ■ Team B" (or the score in place of "vs") on baseline `y`, with title · competition · round · date
 *  under it; `k` scales it. */
export function matchFooter(ctx, y, k = 1) {
  const m = matchLine();
  const px = (n) => Math.round(n * k);
  let x = PAD;
  m.teams.forEach(([name, color], i) => {
    if (i && m.score) { text(ctx, m.score, x, y + px(2), `800 ${px(52)}px ${HEAD}`, C.text); x += ctx.measureText(m.score).width + px(34); }
    else if (i) { text(ctx, 'vs', x, y, `500 ${px(36)}px ${BODY}`, C.muted); x += ctx.measureText('vs').width + px(30); }
    ctx.fillStyle = color;
    ctx.fillRect(x, y - px(32), px(30), px(30));
    x += px(46);
    text(ctx, name, x, y, `600 ${px(42)}px ${BODY}`, C.text);
    x += ctx.measureText(name).width + px(30);
  });
  const meta = [m.title, m.meta].filter(Boolean).join('  ·  ');
  if (meta) text(ctx, meta, PAD, y + px(62), `500 ${px(34)}px ${BODY}`, C.muted);
}

/** Paragraph with *starred* words highlighted -> paragraphs of words; a word is [{t, hl}] pieces, so
 *  "*Kadek Arel*," keeps its comma attached. An unclosed star stays as typed. */
function richWords(s) {
  const runs = [];
  let last = 0;
  for (const m of s.matchAll(/\*([^*\n]+)\*/g)) {
    if (m.index > last) runs.push({ t: s.slice(last, m.index), hl: false });
    runs.push({ t: m[1], hl: true });
    last = m.index + m[0].length;
  }
  if (last < s.length) runs.push({ t: s.slice(last), hl: false });
  const paras = [[]];
  let word = null;
  for (const r of runs) {
    for (const ch of r.t) {
      if (ch === '\n') { paras.push([]); word = null; } else if (/\s/.test(ch)) word = null;
      else {
        if (!word) paras.at(-1).push((word = []));
        if (word.at(-1)?.hl === r.hl) word.at(-1).t += ch; else word.push({ t: ch, hl: r.hl });
      }
    }
  }
  return paras;
}

/** Story paragraph: the quote font, with *highlighted* words in the body font's bold. */
const storyFont = (size, hl) => (hl ? `700 ${size}px ${BODY}` : `500 ${size}px ${QUOTE}`);

/** Wrap rich paragraphs into lines (arrays of words) no wider than `maxW` at font `size`. */
function wrapRich(ctx, paras, size, maxW) {
  const width = (word) => word.reduce((w, p) => { ctx.font = storyFont(size, p.hl); return w + ctx.measureText(p.t).width; }, 0);
  ctx.font = storyFont(size, false);
  const space = ctx.measureText(' ').width;
  const lines = [];
  for (const para of paras) {
    let line = [], w = 0;
    for (const word of para) {
      const ww = width(word);
      if (line.length && w + space + ww > maxW) { lines.push(line); line = []; w = 0; }
      w += (line.length ? space : 0) + ww;
      line.push(word);
    }
    lines.push(line);
  }
  return lines;
}

/** A story card: optional small label, a headline and a paragraph, between the player and match lines. */
function story(pl, card) {
  const [cv, ctx] = canvas();
  const { name, sub } = heading(pl);
  const maxW = W - 2 * PAD;
  const who = [name, sub].filter(Boolean).join('  ·  ').toUpperCase();
  if (who) text(ctx, who, PAD, 150, `600 ${fitSize(ctx, who, 600, LABEL, 30, 20, maxW)}px ${LABEL}`, C.muted, { spacing: 4 });
  matchFooter(ctx, H - 130, 0.8);
  drawLogo(ctx, W - PAD, H - 96);

  const top = 250, bottom = H - 220;
  const label = (card.label || '').trim().toUpperCase();
  const headline = caps((card.headline || '').trim());
  const labelH = label ? 70 : 0;
  // Headline: largest size that fits in two lines.
  let hs = 100, hl = [];
  for (; hs >= 56; hs -= 4) {
    ctx.font = `800 ${hs}px ${HEAD}`;
    hl = headline ? wrap(ctx, headline, maxW) : [];
    if (hl.length <= 2) break;
  }
  hs = Math.max(hs, 56);
  if (hl.length > 2) hl = [hl[0], `${hl[1]} …`];
  const headH = hl.length ? hs + (hl.length - 1) * Math.round(hs * 1.1) : 0;
  // Paragraph: shrink until it fits the space left; at the smallest size, cut with "…".
  const paras = richWords((card.body || '').trim());
  const hasBody = paras.some((p) => p.length);
  const gap = hasBody && (label || hl.length) ? 60 : 0;
  const avail = bottom - top - labelH - headH - gap;
  let bs = 46, lh, lines = [];
  for (; hasBody && bs >= 26; bs -= 2) {
    lh = Math.round(bs * 1.42);
    lines = wrapRich(ctx, paras, bs, maxW);
    if (bs + (lines.length - 1) * lh <= avail) break;
  }
  bs = Math.max(bs, 26);
  lh = Math.round(bs * 1.42);
  const fit = Math.max(1, Math.floor((avail - bs) / lh) + 1);
  if (lines.length > fit) { lines = lines.slice(0, fit); lines.at(-1).push([{ t: '…', hl: false }]); }
  const bodyH = lines.length ? bs + (lines.length - 1) * lh : 0;

  // Centre the block between the player line and the match footer.
  let y = top + Math.max(0, (bottom - top - labelH - headH - gap - bodyH) / 2);
  if (label) { y += 34; text(ctx, label, PAD, y, `600 34px ${LABEL}`, C.sand, { spacing: 6 }); y += 36; }
  hl.forEach((s, i) => { y += i ? Math.round(hs * 1.1) : hs; text(ctx, s, PAD, y, `800 ${hs}px ${HEAD}`, C.text); });
  y += gap;
  ctx.font = storyFont(bs, false);
  const space = ctx.measureText(' ').width;
  lines.forEach((line, i) => {
    y += i ? lh : bs;
    let x = PAD;
    line.forEach((word) => {
      for (const p of word) {
        text(ctx, p.t, x, y, storyFont(bs, p.hl), p.hl ? C.sand : C.text2);
        x += ctx.measureText(p.t).width;
      }
      x += space;
    });
  });
  return cv.toDataURL('image/png');
}

/** One line for the outro: "Bali United 2 – 1 Persijap · Liga 1 · Matchday 12 · 2026-05-03". */
export function matchText() {
  const m = matchLine();
  const [[a], [b]] = m.teams;
  return [`${a} ${m.score || 'vs'} ${b}`, m.title, m.meta].filter(Boolean).join('  ·  ');
}

function outro(pl) {
  const [cv, ctx] = canvas();
  const r = pl.review || {};
  const { name } = heading(pl);
  const facts = playerFacts(pl);
  // Subtitle, position and minutes share one line under the name.
  const sub = [subBesides(heading(pl).sub, facts), ...facts.map(([l, v]) => (l === 'Minutes played' ? `${v} played` : v))]
    .filter(Boolean).join('  ·  ');
  const rating = r.rating ? String(r.rating) : '';
  const right = rating ? 260 : 0;   // room kept for the rating badge
  text(ctx, 'PERFORMANCE REVIEW', PAD, 140, `600 30px ${LABEL}`, C.sand, { spacing: 6 });
  const fs = fitSize(ctx, caps(name), 800, HEAD, 80, 44, W - 2 * PAD - right);
  text(ctx, caps(name), PAD, 166 + fs, `800 ${fs}px ${HEAD}`, C.text);
  let top = 166 + fs;
  if (sub) {
    top += 52;
    const ss = fitSize(ctx, sub, 500, BODY, 36, 24, W - 2 * PAD - right);
    text(ctx, sub, PAD, top, `500 ${ss}px ${BODY}`, C.text2);
  }
  const match = matchText();
  top += 50;
  text(ctx, match, PAD, top, `500 ${fitSize(ctx, match, 500, BODY, 30, 20, W - 2 * PAD - right)}px ${BODY}`, C.muted);
  if (rating) {
    const bx = W - PAD - 220, by = 96, bw = 220, bh = 170;
    const solid = LOOK === 'custom';   // a solid white badge with a black number
    ctx.fillStyle = solid ? C.text : 'rgba(255,255,255,.07)';
    ctx.strokeStyle = C.accent; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.roundRect(bx, by, bw, bh, 14); ctx.fill(); ctx.stroke();
    ctx.font = `800 110px ${HEAD}`;
    const nw = ctx.measureText(rating).width;
    ctx.font = `600 40px ${BODY}`;
    const sw = ctx.measureText('/10').width;
    const sx = bx + (bw - nw - sw - 6) / 2;
    text(ctx, rating, sx, by + 128, `800 110px ${HEAD}`, solid ? C.ink : C.text);
    text(ctx, '/10', sx + nw + 6, by + 128, `600 40px ${BODY}`, solid ? '#5A5A5A' : C.muted);
  }
  top += 50;
  ctx.fillStyle = C.line;
  ctx.fillRect(PAD, top, W - 2 * PAD, 3);
  top += 30;

  // Body: shrink the text until the summary and both columns fit; at the smallest size, cut with "…".
  const summary = (r.summary || '').trim();
  const cols = [['Strengths', bullets(r.strengths), C.good], ['To improve', bullets(r.improve), C.improve]].filter((c) => c[1].length);
  // The Custom look keeps a strip at the bottom for the logo.
  const bottom = H - (LOOK === 'custom' && brandLogo() ? 150 : 90);
  const avail = bottom - top;
  const fullW = W - 2 * PAD, colGap = 90;
  const colW = cols.length === 2 ? (fullW - colGap) / 2 : fullW;
  let L;
  for (let size = 44; size >= 24; size -= 2) {
    const lh = Math.round(size * 1.38), label = Math.round(size * 0.78) + 22;
    ctx.font = `500 ${size}px ${QUOTE}`;
    const sum = summary ? wrap(ctx, summary, fullW) : [];
    ctx.font = `500 ${size}px ${BODY}`;
    const colLines = cols.map(([, items]) => items.map((b) => wrap(ctx, b, colW - size)));
    const sumH = sum.length ? label + sum.length * lh + 40 : 0;
    const colH = Math.max(0, ...colLines.map((items) => label + items.reduce((h, ls) => h + ls.length * lh + size * 0.35, 0)));
    L = { size, lh, label, sum, colLines };
    if (sumH + colH <= avail) break;
  }
  const { size, lh, label, sum, colLines } = L;
  // Draw lines from baseline y; when the next line would pass the bottom, end this one with "…" and stop.
  const clip = (lines, y, x, color, font) => {
    for (let i = 0; i < lines.length; i++) {
      if (y > bottom) return { y, cut: true };
      const more = i < lines.length - 1 && y + lh > bottom;
      text(ctx, more ? `${lines[i]} …` : lines[i], x, y, font, color);
      y += lh;
      if (more) return { y, cut: true };
    }
    return { y, cut: false };
  };
  let y = top;
  const labelFont = `700 ${Math.round(size * 0.78)}px ${LABEL}`;
  const bodyFont = `500 ${size}px ${BODY}`;
  if (sum.length) {
    y += label - 10;
    text(ctx, 'SUMMARY', PAD, y, labelFont, C.accent, { spacing: 3 });
    y = clip(sum, y + lh, PAD, C.text, `500 ${size}px ${QUOTE}`).y + 40 - lh;
  }
  cols.forEach(([name, , color], ci) => {
    const x = PAD + ci * (colW + colGap);
    let cy = y + label;
    text(ctx, name.toUpperCase(), x, cy, labelFont, color, { spacing: 3 });
    cy += lh;
    for (const ls of colLines[ci]) {
      if (cy > bottom) break;
      // Strengths get filled dots; in the Custom look To improve gets rings, so the two differ without colour.
      ctx.fillStyle = ctx.strokeStyle = color;
      ctx.beginPath(); ctx.arc(x + size * 0.25, cy - size * 0.33, size * 0.14, 0, Math.PI * 2);
      if (ci && LOOK === 'custom') { ctx.lineWidth = Math.max(2, size * 0.06); ctx.stroke(); } else ctx.fill();
      const res = clip(ls, cy, x + size, C.text2, bodyFont);
      cy = res.y + size * 0.35;
      if (res.cut) break;
    }
  });
  drawLogo(ctx, W - PAD, H - 70, 40);
  return cv.toDataURL('image/png');
}

/** {intro, outro} PNG data URLs for playlist `pl`; outro is null when no review has been written. */
export async function renderCards(pl) {
  await fontsReady();
  return { intro: intro(pl), outro: reviewText(pl.review) ? outro(pl) : null };
}

/** PNG data URL of story card `card` ({label, headline, body}) in playlist `pl`. */
export async function renderStory(pl, card) {
  await fontsReady();
  return story(pl, card);
}

/** Wait for the brand fonts and logo, switch to the remembered look, and load the fonts it draws with. */
export async function fontsReady() {
  await brandReady;
  useLook();
  await Promise.all([`800 100px ${HEAD}`, `500 40px ${BODY}`, `600 40px ${BODY}`, `700 40px ${BODY}`, `500 40px ${QUOTE}`]
    .map((f) => document.fonts.load(f).catch(() => {})));
}
