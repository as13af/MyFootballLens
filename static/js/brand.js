// Custom look: your own fonts (fonts/) and logos (my_logo/), kept out of git and served by /api/brand.
// The look ('custom' or 'mfl', remembered) styles the title and player cards, the export's captions and logo, and
// new drawing text. The app's own interface keeps its theme.
import { api } from './api.js';
import { emit } from './state.js';

const KEY = 'vat-look';
/** What the server found: {available, heading, body, quote (family names or null), fonts, logos}. */
export const B = { available: false, heading: null, body: null, quote: null, fonts: [], logos: {} };
let cardLogo = null;

const loadImage = (url) => new Promise((ok) => {
  const img = new Image();
  img.onload = () => ok(img);
  img.onerror = () => ok(null);
  img.src = url;
});

/** Resolves once the brand fonts and the card logo are loaded (or there are none). */
export const brandReady = api.get('/api/brand').then(async (info) => {
  Object.assign(B, info);
  await Promise.all(info.fonts.map(async (f) => {
    const face = new FontFace(f.family, `url(/api/brand/font/${encodeURIComponent(f.file)})`,
      { weight: String(f.weight), style: f.italic ? 'italic' : 'normal' });
    try { document.fonts.add(await face.load()); } catch { /* unreadable: the fallback font shows */ }
  }));
  if (info.logos?.card) cardLogo = await loadImage(`/api/brand/logo/card?v=${info.logos.card}`);
  emit('look', look());
}).catch(() => {});

/** 'custom' (the default once the fonts folder has fonts) or 'mfl'. */
export function look() {
  let v = null;
  try { v = localStorage.getItem(KEY); } catch { /* storage unavailable */ }
  return B.available && v !== 'mfl' ? 'custom' : 'mfl';
}

export function setLook(v) {
  try { localStorage.setItem(KEY, v === 'mfl' ? 'mfl' : 'custom'); } catch { /* not remembered */ }
  emit('look', look());
}

const stack = (family, fallback) => (family ? `"${family}", ${fallback}` : fallback);
/** CSS font stacks of the custom roles: heading (the heaviest), body (a sans, else Inter), quote (a serif, else body). */
export const brandFonts = () => ({
  heading: stack(B.heading, 'Inter, sans-serif'),
  body: stack(B.body, 'Inter, "Segoe UI", sans-serif'),
  quote: stack(B.quote || B.body, 'Inter, "Segoe UI", serif'),
});

/** The families in the fonts folder, for the text box's font list: [{family, weights (upright), italic}]. */
export function brandFamilies() {
  const fams = new Map();
  for (const f of B.fonts) {
    const e = fams.get(f.family) || { family: f.family, weights: [], italic: false };
    if (f.italic) e.italic = true; else e.weights.push(f.weight);
    fams.set(f.family, e);
  }
  return [...fams.values()];
}

const SYSTEM = 'system-ui, "Segoe UI", sans-serif';
/** How drawing text in `family` ('' or unknown = the original system font) is drawn: its font stack, and a weight
 *  and style the font really has, so the browser never fakes bold or italic; canBold / canItalic say whether
 *  the B and I buttons change anything. */
export function textFace(family, bold, italic) {
  const fam = family && brandFamilies().find((f) => f.family === family);
  if (!fam) return { stack: SYSTEM, weight: bold ? 700 : 500, italic, canBold: true, canItalic: true };
  const ws = fam.weights.length ? fam.weights : [400];
  const heavy = ws.filter((w) => w >= 600), light = ws.filter((w) => w < 600);
  const canBold = heavy.length > 0 && light.length > 0;
  return { stack: `"${fam.family}", ${SYSTEM}`, weight: canBold ? (bold ? Math.min(...heavy) : Math.max(...light)) : ws[0],
    italic: fam.italic && italic, canBold, canItalic: fam.italic };
}

/** The white card logo (an Image), or null. */
export const brandLogo = () => cardLogo;

/** e.g. "Oswald · Open Sans · Lora": the families the Custom look uses. */
export const brandSummary = () => [...new Set([B.heading, B.body || 'Inter', B.quote || B.body || 'Inter'])].join(' · ');
