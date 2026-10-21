// Small DOM + formatting helpers shared by every module.
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

export function fmtTime(sec, tenths = true) {
  if (sec == null || !isFinite(sec)) return '–';
  const neg = sec < 0; sec = Math.abs(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const ss = tenths ? s.toFixed(1).padStart(4, '0') : String(Math.floor(s)).padStart(2, '0');
  return (neg ? '-' : '') + (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${ss}`;
}

export function fmtClock(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
}

/** Parse "1:02:03.5", "12:30" or "754.2" into seconds. */
export function parseTime(str) {
  if (str == null || String(str).trim() === '') return null;
  const parts = String(str).trim().split(':').map(Number);
  if (parts.some((n) => isNaN(n))) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

export function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

export function toast(msg, { error = false, action = null, actions = [], timeout = 2600, color = null } = {}) {
  const el = document.createElement('div');
  el.className = 'toast' + (error ? ' error' : '');
  el.innerHTML = (color ? `<span class="sw" style="background:${esc(color)}"></span>` : '') + `<span>${esc(msg)}</span>`;
  for (const a of [action, ...actions].filter(Boolean)) {
    const b = document.createElement('button');
    b.className = 'small'; b.textContent = a.label;
    b.onclick = () => { a.run(); if (!a.keep) el.remove(); };
    el.append(b);
  }
  $('#toasts').append(el);
  const box = $('#toasts');
  while (box.children.length > 4) box.firstChild.remove();
  setTimeout(() => el.remove(), error ? Math.max(timeout, 6000) : timeout);
}

export const errToast = (e) => toast(e?.message || String(e), { error: true });

/** Open the shared <dialog>. `onSubmit` returns false to keep it open. */
export function dialog({ title, body, okLabel = 'Save', onSubmit, extraFoot = '', wide = false, onOpen }) {
  const dlg = $('#dlg');
  dlg.style.width = wide ? 'min(1080px, calc(100vw - 32px))' : '';
  dlg.innerHTML = `
    <form method="dialog">
      <div class="dlg-head"><h2 style="font-size:15px">${esc(title)}</h2><button type="button" class="ghost" data-close>✕</button></div>
      <div class="dlg-body">${body}</div>
      <div class="dlg-foot">${extraFoot}<span class="spacer"></span>
        <button type="button" class="ghost" data-close>Cancel</button>
        ${onSubmit ? `<button type="submit" class="primary">${esc(okLabel)}</button>` : ''}
      </div>
    </form>`;
  const form = $('form', dlg);
  $$('[data-close]', dlg).forEach((b) => (b.onclick = () => dlg.close()));
  form.onsubmit = async (e) => {
    e.preventDefault();
    try {
      const keep = await onSubmit?.(form);
      if (keep !== false) dlg.close();
    } catch (err) { errToast(err); }
  };
  dlg.showModal();
  onOpen?.(dlg);
  return dlg;
}

/** Small pop-up menu at (x, y): items are {label, onClick, danger?, disabled?, title?} or '-' for a divider.
 *  Closes on a choice, Esc, a click elsewhere, scrolling or resizing. */
export function popMenu(x, y, items) {
  document.querySelector('.pop-menu')?.remove();
  const m = document.createElement('div');
  m.className = 'pop-menu';
  m.innerHTML = items.map((it, i) => (it === '-' ? '<hr>'
    : `<button type="button" data-i="${i}" class="${it.danger ? 'danger' : ''}" ${it.disabled ? 'disabled' : ''} ${it.title ? `title="${esc(it.title)}"` : ''}>${esc(it.label)}</button>`)).join('');
  document.body.append(m);
  m.style.left = `${Math.max(4, Math.min(x, innerWidth - m.offsetWidth - 4))}px`;
  m.style.top = `${Math.max(4, Math.min(y, innerHeight - m.offsetHeight - 4))}px`;
  const close = () => {
    m.remove();
    removeEventListener('pointerdown', outside, true); removeEventListener('keydown', key, true);
    removeEventListener('resize', close); removeEventListener('scroll', close, true);
  };
  const outside = (e) => { if (!m.contains(e.target)) close(); };
  const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
  addEventListener('pointerdown', outside, true); addEventListener('keydown', key, true);
  addEventListener('resize', close); addEventListener('scroll', close, true);
  m.onclick = (e) => { const b = e.target.closest('button[data-i]'); if (b) { close(); items[+b.dataset.i].onClick?.(); } };
  m.oncontextmenu = (e) => e.preventDefault();
  m.querySelector('button:not([disabled])')?.focus();
  return m;
}

export function confirmBox(message, okLabel = 'Delete') {
  return new Promise((resolve) => {
    const dlg = dialog({
      title: 'Confirm', body: `<p>${esc(message)}</p>`, okLabel,
      onSubmit: () => { resolve(true); },
    });
    // A dialog closed just before this one (same <dialog> element) fires its 'close' event late;
    // ignore it while this confirm box is still open, otherwise it would count as "Cancel".
    const onClose = () => {
      if (dlg.open) return;
      dlg.removeEventListener('close', onClose);
      resolve(false);
    };
    dlg.addEventListener('close', onClose);
  });
}

/** Shared floating tooltip for charts. */
let tipEl;
export function tip(html, ev) {
  if (!tipEl) { tipEl = document.createElement('div'); tipEl.className = 'tip'; document.body.append(tipEl); }
  if (!html) { tipEl.hidden = true; return; }
  tipEl.hidden = false;
  tipEl.innerHTML = html;
  const pad = 14, r = tipEl.getBoundingClientRect();
  let x = ev.clientX + pad, y = ev.clientY + pad;
  if (x + r.width > innerWidth - 8) x = ev.clientX - r.width - pad;
  if (y + r.height > innerHeight - 8) y = ev.clientY - r.height - pad;
  tipEl.style.left = x + 'px'; tipEl.style.top = y + 'px';
}

/**
 * Re-render a panel without moving its lists. Rebuilding with innerHTML recreates the scrolling
 * boxes inside it at the top, so clicking row 9 would otherwise jump the list back to row 1.
 */
export function keepScroll(el, render) {
  const boxes = () => [el, ...el.querySelectorAll('.pl-items, .pl-list')];
  const before = boxes().map((b) => b.scrollTop);
  render();
  boxes().forEach((b, i) => { if (before[i] != null) b.scrollTop = before[i]; });
}

/** "#0af", "0AF", "#00aaff" or "00aaff" → "#00aaff"; anything else → null. */
export function normHex(s) {
  let h = String(s ?? '').trim().replace(/^#/, '').toLowerCase();
  if (/^[0-9a-f]{3}$/.test(h)) h = h.replace(/./g, (c) => c + c);
  return /^[0-9a-f]{6}$/.test(h) ? `#${h}` : null;
}

/**
 * A colour picker with a HEX box beside it. `attrs` (name, data-f, id…) go on the colour input,
 * so forms and handlers read it exactly like a plain <input type="color">.
 */
export function colorPick(attrs, value) {
  const v = normHex(value) || '#94a3b8';
  return `<span class="hexpick"><input type="color" ${attrs} value="${v}"><input class="hex mono" value="${v}" maxlength="7" spellcheck="false" aria-label="HEX colour"></span>`;
}

/**
 * Wire a HEX text box: a full 6-digit value applies while typing, a 3-digit one on Enter / leaving the box
 * (so "#00a" on the way to "#00aaff" doesn't apply early); anything invalid goes back to `current()`.
 */
export function hexBox(input, current, apply) {
  input.addEventListener('input', () => {
    const t = input.value.trim();
    input.classList.toggle('bad', !/^#?[0-9a-f]{0,6}$/i.test(t));
    if (/^#?[0-9a-f]{6}$/i.test(t) && normHex(t) !== current()) apply(normHex(t));
  });
  input.addEventListener('change', () => {
    const v = normHex(input.value);
    if (v && v !== current()) apply(v);
    input.value = current();
    input.classList.remove('bad');
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
}

// .hexpick (colorPick): the picker fills the HEX box; a HEX sets the picker and fires its input/change
// events, so code listening to the picker never needs to know about the box.
document.addEventListener('input', (e) => {
  const box = e.target.closest?.('.hexpick');
  if (!box) return;
  const [pick, hex] = box.querySelectorAll('input');
  if (e.target === pick) { hex.value = pick.value; hex.classList.remove('bad'); return; }
  if (hex.dataset.wired) return;
  hex.dataset.wired = 1;   // first keystroke: wire this box, then let it handle the keystroke too
  hexBox(hex, () => pick.value, (v) => {
    pick.value = v;
    pick.dispatchEvent(new Event('input', { bubbles: true }));
    pick.dispatchEvent(new Event('change', { bubbles: true }));
  });
  hex.dispatchEvent(new Event('input'));
});

export function isTyping(ev) {
  const t = ev.target;
  return t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName)) && t.type !== 'checkbox' && t.type !== 'range';
}

/** Size a canvas to its CSS box at device pixel ratio; returns ctx scaled to CSS px. */
export function fitCanvas(canvas, w, h) {
  const dpr = window.devicePixelRatio || 1;
  if (w != null) canvas.style.width = w + 'px';
  if (h != null) canvas.style.height = h + 'px';
  const cw = w ?? canvas.clientWidth, ch = h ?? canvas.clientHeight;
  if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: cw, h: ch };
}
