// Local add-ons: static/addons/<name>/index.js (kept out of git; see app/addons/__init__.py). Each is an ES module
// that may export statsPanel(el) and exportExtras(ctx). One that fails to load is skipped with a console warning.
import { api } from './api.js';

let loaded = null;

function load() {
  loaded ||= api.get('/api/addons')
    .then(({ scripts }) => Promise.all(scripts.map((u) => import(u).catch((e) => { console.warn('Add-on skipped:', u, e); return null; }))))
    .then((mods) => mods.filter(Boolean))
    .catch(() => []);
  return loaded;
}

/** Give each add-on with a statsPanel its own box inside `host` (the Stats view calls this after each render). */
export async function statsPanels(host) {
  if (!host) return;
  const mods = (await load()).filter((m) => m.statsPanel);
  host.replaceChildren(...mods.map(() => document.createElement('div')));
  mods.forEach((m, i) => Promise.resolve().then(() => m.statsPanel(host.children[i])).catch((e) => console.warn(e)));
}

/** Extra options for a playlist's export dialog: ctx = {playlist, isTeam, ids}. Each add-on may return
 *  {html, seconds(fd) → [card seconds], cards(fd) → Promise<[{pos, png, dur, before?}]>}, or nothing. */
export async function exportExtras(ctx) {
  const mods = (await load()).filter((m) => m.exportExtras);
  const out = await Promise.all(mods.map((m) => Promise.resolve().then(() => m.exportExtras(ctx)).catch((e) => { console.warn(e); return null; })));
  return out.filter(Boolean);
}
