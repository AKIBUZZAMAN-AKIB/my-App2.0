/* Browser features layer (loaded after the base page script).
   Settings pages, bookmarks/speed dial, downloads manager, tabs model, find/reader/share,
   tour, engine picker with inline logos. Storage is native SQLite inside the app (browser-store.js), localStorage only in a plain browser preview. */
(() => {
'use strict';
const $ = (id) => document.getElementById(id);
const E = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const svg = (d, c = 'ico') => `<svg class="${c}" viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const IC = {
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/>', back: '<path d="M15 5l-7 7 7 7"/>', chev: '<path d="m9 6 6 6-6 6"/>', plus: '<path d="M12 5v14M5 12h14"/>',
  x: '<path d="M7 7l10 10M17 7 7 17"/>', more: '<circle cx="12" cy="5" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="12" cy="19" r="1.2"/>',
  star: '<path d="m12 3.5 2.6 5.3 5.9.9-4.250 4.100 1 5.800L12 16.800 6.750 19.600l1-5.800L3.500 9.700l5.900-.9z"/>', folder: '<path d="M3.500 7a2 2 0 0 1 2-2H10l2 2.500h6.500a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
  dl: '<path d="M12 4v11M7.500 11 12 15.500 16.500 11M5 19.500h14"/>', trash: '<path d="M5 7h14M10 11v6M14 11v6M6 7l1 12h10l1-12M9 7V4h6v3"/>', edit: '<path d="M4 20h4L19 9l-4-4L4 16zM13.500 6.500l4 4"/>',
  up: '<path d="m6 14 6-6 6 6"/>', down: '<path d="m6 10 6 6 6-6"/>', check: '<path d="m5 12.500 4.500 4.500L19 7.500"/>', share: '<circle cx="6" cy="12" r="2.500"/><circle cx="18" cy="6" r="2.500"/><circle cx="18" cy="18" r="2.500"/><path d="m8.200 10.800 7.600-3.600M8.200 13.200l7.600 3.600"/>',
  reader: '<path d="M4 5h6a2 2 0 0 1 2 2v12a2 2 0 0 0-2-2H4zM20 5h-6a2 2 0 0 0-2 2v12a2 2 0 0 1 2-2h6z"/>', home: '<path d="M4 11 12 4l8 7v8a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1z"/>',
  ext: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>', link: '<path d="M10 14a4 4 0 0 0 5.600 0l3-3a4 4 0 0 0-5.600-5.600l-1 1M14 10a4 4 0 0 0-5.600 0l-3 3a4 4 0 0 0 5.600 5.600l1-1"/>',
  eye: '<path d="M2.500 12S6 5.500 12 5.500 21.500 12 21.500 12 18 18.500 12 18.500 2.500 12 2.500 12z"/><circle cx="12" cy="12" r="3"/>', retry: '<path d="M19 12a7 7 0 1 1-2.100-5M19 4.500V8h-3.500"/>',
  palette: '<path d="M12 3.500a8.500 8.500 0 1 0 0 17c1.200 0 1.800-.8 1.800-1.700 0-1.300-1.100-1.500-1.100-2.700 0-.9.700-1.600 1.700-1.600H17a3.500 3.500 0 0 0 3.500-3.500c0-4-3.800-7.500-8.500-7.500z"/><circle cx="8" cy="11" r="1"/><circle cx="12" cy="7.500" r="1"/><circle cx="16" cy="11" r="1"/>',
  grid: '<rect x="4" y="4" width="7" height="7" rx="2"/><rect x="13" y="4" width="7" height="7" rx="2"/><rect x="4" y="13" width="7" height="7" rx="2"/><rect x="13" y="13" width="7" height="7" rx="2"/>',
  user: '<circle cx="12" cy="8" r="3.500"/><path d="M5 20c.8-3.500 3.600-5.500 7-5.500s6.200 2 7 5.500"/>', shield: '<path d="M12 3.500 19 6v5.500c0 4.500-3 7.500-7 9-4-1.500-7-4.500-7-9V6z"/><path d="m9 12 2.200 2.200L15.500 10"/>',
  bell: '<path d="M6 16.500V11a6 6 0 1 1 12 0v5.500l1.500 1.500h-15zM10 20.500a2 2 0 0 0 4 0"/>', play: '<circle cx="12" cy="12" r="9"/><path d="m10 8.500 5 3.500-5 3.500z"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.500 9.500a2.500 2.500 0 1 1 3.500 2.300c-.7.400-1 .9-1 1.700M12 17v.1"/>', info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.500v.1"/>',
  tabs: '<rect x="4" y="6" width="16" height="13" rx="3"/><path d="M8 6V4.500h8V6"/>', find: '<circle cx="10.500" cy="10.500" r="5.500"/><path d="m15 15 5 5M8.500 10.500h4"/>', tour: '<circle cx="12" cy="12" r="9"/><path d="m15.500 8.500-2 5-5 2 2-5z"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>', sync: '<rect x="3" y="5" width="12" height="9" rx="2"/><path d="M8 18h3M18 9v8a2 2 0 0 1-2 2"/>', priv: '<path d="M3 12c3-5 15-5 18 0M5 17a3 3 0 1 0 5 0M14 17a3 3 0 1 0 5 0M10 17h4"/>',
  select: '<rect x="4" y="4" width="16" height="16" rx="4"/><path d="m8.500 12 2.500 2.500 4.500-5"/>', sliders: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>', file: '<path d="M7 3.500h7l4 4V20a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.500a1 1 0 0 1 1-1z"/><path d="M14 3.500V8h4"/>',
};
const ic = (n) => svg(IC[n] || IC.info);
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const load = (k, d) => { try { const v = JSON.parse(B2S.getItem(k)); return v ?? d; } catch { return d; } };
const save = (k, v) => { try { B2S.setItem(k, JSON.stringify(v)); } catch { /* quota */ } };
const hostOf = (u) => { try { return new URL(u).host.replace(/^www\./, ''); } catch { return String(u || ''); } };
const letter = (t) => (String(t || '?').replace(/^https?:\/\/(www\.)?/, '').trim()[0] || '?').toUpperCase();
const say = (m, tone, act) => { if (typeof toast === 'function') toast(m, tone || 'ok', act); };
const APP_VERSION = '1.0.0';
const REPO = 'https://github.com/AKIBUZZAMAN-AKIB/my-App2.0';

/* ---------------- settings store ---------------- */
const SK = 'b2.settings.v2';
const SET_DEF = { theme: 'system', textSize: 'm', reduceMotion: false, dnt: true, popups: true, clearOnExit: false, notifyDownloads: true, notifySites: false,
  haptics: true, bgPlay: false, drm: true, autoplay: 'block', pip: true, dlConcurrent: 3, dlStorage: 'app', dlAsk: false, tourDone: false };
const sget = () => ({ ...SET_DEF, ...load(SK, {}) });
const sset = (k, v) => { save(SK, { ...sget(), [k]: v }); if (k === 'clearOnExit') B2S.setItem('b2.clearOnExit', String(!!v)); applySettings(); };
function applySettings() {
  const s = sget(), r = document.documentElement;
  s.theme === 'system' ? r.removeAttribute('data-theme') : r.setAttribute('data-theme', s.theme);
  r.style.fontSize = { s: '14.5px', m: '', l: '17px' }[s.textSize] || '';
  s.reduceMotion ? r.setAttribute('data-motion', 'reduce') : r.removeAttribute('data-motion');
  const tc = document.querySelectorAll('meta[name="theme-color"]'); void tc;
}
window.b2NativePrefs = () => { const s = sget(); return { dnt: s.dnt, blockPopups: s.popups, bgPlay: s.bgPlay, drm: s.drm, autoplay: s.autoplay, pip: s.pip }; };
applySettings();
B2S.setItem('b2.clearOnExit', String(!!sget().clearOnExit));
/** History = searches + visited pages. Native: SQL DELETE + VACUUM, verified by COUNT(*) in the plugin. */
async function clearHistoryReal() {
  B2S.setItem(SEARCHES_KEY, '[]'); B2S.setItem(RECENTS_KEY, '[]');
  if (B2S.native) { await B2S.flush(); return B2S.plugin.clearHistory(); }
  return { deleted: 0 };
}
async function clearBrowsingReal() {
  if (!B2S.native) { await clearHistoryReal(); return 'History cleared (cookies and cache belong to the native browser)'; }
  B2S.setItem(SEARCHES_KEY, '[]'); B2S.setItem(RECENTS_KEY, '[]'); await B2S.flush();
  const r = await B2S.plugin.clearBrowsingData({ history: true, siteData: true, cache: true });
  return r.browserProcessCleared ? `Cleared: ${r.historyRows ?? 0} history rows, cookies, site data, cache` : `History cleared; browser cookies/cache: ${r.browserProcessError || 'not confirmed'}`;
}
/* light haptic tick on key interactions (native only, honours the Settings toggle) */
document.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('button, [role="switch"], [role="radio"], .row, .tab')) B2S.haptic('tick'); }, true);

/* ---------------- layers: dialog, action sheet, sheets ---------------- */
const layerHost = document.createElement('div'); document.body.append(layerHost);
function layer(html, { center = false, cls = '' } = {}) {
  const el = document.createElement('div'); el.className = 'layer' + (center ? ' center' : '');
  el.innerHTML = `<div class="panel ${cls}" role="dialog" aria-modal="true">${html}</div>`;
  layerHost.append(el); requestAnimationFrame(() => el.classList.add('open'));
  const prev = document.activeElement;
  const close = () => { el.classList.remove('open'); setTimeout(() => el.remove(), 220); try { prev?.focus?.(); } catch { /* gone */ } document.removeEventListener('keydown', onKey, true); };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); close(); el.dispatchEvent(new Event('dismiss')); } };
  document.addEventListener('keydown', onKey, true);
  el.addEventListener('pointerdown', (e) => { if (e.target === el) { close(); el.dispatchEvent(new Event('dismiss')); } });
  return { el, close, panel: el.firstElementChild };
}
function dialog({ title, message = '', fields = [], ok = 'Save', danger = false, cancel = 'Cancel' }) {
  return new Promise((resolve) => {
    const f = fields.map((x) => x.type === 'select'
      ? `<label class="field"><span>${E(x.label)}</span><select name="${x.name}">${x.options.map(([v, l]) => `<option value="${E(v)}"${v === x.value ? ' selected' : ''}>${E(l)}</option>`).join('')}</select></label>`
      : x.type === 'textarea'
        ? `<label class="field"><span>${E(x.label)}</span><textarea name="${x.name}" placeholder="${E(x.placeholder || '')}">${E(x.value || '')}</textarea></label>`
        : `<label class="field"><span>${E(x.label)}</span><input name="${x.name}" type="${x.type || 'text'}" value="${E(x.value || '')}" placeholder="${E(x.placeholder || '')}" autocomplete="off" autocapitalize="off" spellcheck="false"><span class="err" hidden></span></label>`).join('');
    const L = layer(`<form><h2>${E(title)}</h2>${message ? `<p class="msg">${E(message)}</p>` : ''}${f}<div class="actions"><button type="button" class="btn ghost" data-c>${E(cancel)}</button><button type="submit" class="btn${danger ? ' danger' : ''}">${E(ok)}</button></div></form>`, { center: true });
    let done = false; const fin = (v) => { if (done) return; done = true; L.close(); resolve(v); };
    L.el.addEventListener('dismiss', () => fin(null));
    L.panel.querySelector('[data-c]').addEventListener('click', () => fin(null));
    L.panel.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault(); const out = {}; let bad = false;
      fields.forEach((x) => { const el = L.panel.querySelector(`[name="${x.name}"]`); out[x.name] = el.value.trim(); const er = el.parentElement.querySelector('.err');
        const msg = x.validate ? x.validate(out[x.name]) : (x.required && !out[x.name] ? 'Required' : ''); if (er) { er.hidden = !msg; er.textContent = msg || ''; } if (msg) bad = true; });
      if (!bad) fin(out);
    });
    setTimeout(() => L.panel.querySelector('input,textarea,select,button.btn:not(.ghost)')?.focus(), 60);
  });
}
function confirmDlg(title, message, ok = 'Delete') { return dialog({ title, message, ok, danger: true }).then((v) => v !== null); }
function actions(title, list) {
  const L = layer(`<div class="asheet">${title ? `<div class="ttl">${E(title)}</div>` : ''}${list.map((a, i) => `<button class="opt2${a.danger ? ' danger' : ''}" data-i="${i}">${ic(a.icon || 'info')}<span>${E(a.label)}</span></button>`).join('')}</div>`);
  L.panel.addEventListener('click', (e) => { const b = e.target.closest('[data-i]'); if (!b) return; L.close(); setTimeout(() => list[+b.dataset.i].run(), 60); });
  setTimeout(() => L.panel.querySelector('.opt2')?.focus(), 60);
}
let inertCount = 0;
const inertTargets = () => [document.querySelector('.wrap'), $('dock')].filter(Boolean);
function openSheet(id) {
  const s = $(id); if (s.classList.contains('open')) return;
  s.classList.add('open'); s.removeAttribute('aria-hidden'); s._prev = document.activeElement;
  s._inertCounted = true;
  inertCount++; inertTargets().forEach((n) => n.setAttribute('inert', ''));
  setTimeout(() => (s.querySelector('[data-autofocus]') || s.querySelector('button'))?.focus(), 80);
}
function closeSheet(id) {
  const s = $(id); if (!s || !s.classList.contains('open')) return;
  s.classList.remove('open'); s.setAttribute('aria-hidden', 'true');
  // Only a sheet this layer opened (and counted) releases inert; closing a
  // base-page sheet must not steal another sheet's count.
  if (s._inertCounted) {
    s._inertCounted = false;
    inertCount = Math.max(0, inertCount - 1); if (!inertCount) inertTargets().forEach((n) => n.removeAttribute('inert'));
  }
  try { s._prev?.focus?.(); } catch { /* gone */ }
}
// browser.html's base script delegates sheet open/close here (inert owner).
window.__b2OpenSheet = openSheet;
window.__b2CloseSheet = closeSheet;
function makeSheet(id, title, bodyHtml, headRight = '') {
  const s = document.createElement('section'); s.className = 'sheet b2sheet'; s.id = id; s.setAttribute('aria-hidden', 'true'); s.setAttribute('aria-label', title);
  s.innerHTML = `<div class="sheet-head"><button class="tbtn" data-back aria-label="Back">${ic('back')}</button><h1 data-title>${E(title)}</h1>${headRight}</div><div class="sheet-body" data-body>${bodyHtml}</div>`;
  document.body.append(s); s.querySelector('[data-back]').addEventListener('click', () => { if (s._back && s._back()) return; closeSheet(id); }); return s;
}
const openSheets = () => [...document.querySelectorAll('.b2sheet.open')];
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || layerHost.querySelector('.layer.open') || $('tour').classList.contains('on')) return;
  const top = openSheets().pop(); if (!top) return;
  e.stopImmediatePropagation(); e.preventDefault();
  if (top.id === 'b2set' && setPage) { setPage = null; renderSettings(); return; }
  if (top.id === 'b2bm' && bmFolder) { bmFolder = null; renderBm(); return; }
  closeSheet(top.id);
}, true);

/* ---------------- engine logos (simplified inline marks, no network) ---------------- */
const ENG_SVG = {
  google: '<path d="M21.600 12.200c0-.7-.1-1.300-.2-1.900H12v3.700h5.400a4.600 4.600 0 0 1-2 3v2.500h3.200c1.900-1.700 3-4.300 3-7.300z" fill="#4285F4"/><path d="M12 22c2.700 0 5-.9 6.600-2.400l-3.200-2.500c-.9.600-2 1-3.400 1-2.600 0-4.800-1.700-5.600-4.100H3.100v2.600A10 10 0 0 0 12 22z" fill="#34A853"/><path d="M6.400 14c-.2-.6-.3-1.300-.3-2s.1-1.400.3-2V7.400H3.100a10 10 0 0 0 0 9.200z" fill="#FBBC05"/><path d="M12 5.900c1.500 0 2.800.5 3.800 1.500l2.800-2.800A10 10 0 0 0 3.100 7.400L6.400 10c.8-2.400 3-4.100 5.600-4.100z" fill="#EA4335"/>',
  bing: '<path d="M7 3v14.500l3.800 2.200 7.200-4.200v-3.600l-5-1.800-1.600-4z" fill="#0C8484"/><path d="m10.800 19.700 7.200-4.200v-3.600l-5-1.800 1.400 3.500-3.600 1.600z" fill="#35B6B6" opacity=".8"/>',
  duckduckgo: '<circle cx="12" cy="12" r="10" fill="#DE5833"/><circle cx="12" cy="12" r="7" fill="#fff"/><circle cx="12" cy="12" r="4.500" fill="#DE5833"/><circle cx="13.200" cy="10.800" r="1.200" fill="#fff"/>',
  brave: '<path d="M12 2.500 17.500 4.500l2 .5-.5 5.500c-.3 4.500-2.500 7.500-7 10-4.500-2.500-6.700-5.500-7-10L4.500 5l2-.5z" fill="#FB542B"/><path d="m12 8 3 1.500-1 4.500-2 1.500-2-1.500-1-4.500z" fill="#fff"/>',
  yahoo: '<circle cx="12" cy="12" r="10" fill="#6001D2"/><path d="M6.800 8h2.700l1.600 3.900L12.700 8h2.600l-3.800 9H9l1-2.300z" fill="#fff"/><path d="M16 6.500h1.800l-.6 5h-1.200z" fill="#fff"/>',
  ecosia: '<circle cx="12" cy="12" r="10" fill="#36ACB8"/><path d="M12 17.500c-4 0-6-2.500-6-6 4 0 6 1.500 6 6zM12 17.500c0-4 2-6 6-6 0 3.500-2 6-6 6z" fill="#fff"/>',
  startpage: '<circle cx="12" cy="12" r="10" fill="#6573FF"/><path d="m10 7.500 4.500 4.500-4.500 4.500" stroke="#fff" stroke-width="2.600" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  qwant: '<circle cx="12" cy="12" r="10" fill="#1B1D2E"/><circle cx="11.500" cy="11.500" r="4.500" stroke="#5C97FF" stroke-width="2.400" fill="none"/><path d="m14.800 14.800 3 3" stroke="#5C97FF" stroke-width="2.400" stroke-linecap="round"/>',
  mojeek: '<circle cx="12" cy="12" r="10" fill="#7AB93C"/><path d="M6.800 16.500V8l5.200 5.500L17.200 8v8.500" stroke="#fff" stroke-width="2.200" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  yandex: '<circle cx="12" cy="12" r="10" fill="#FC3F1D"/><path d="M13 18v-4.600L16.200 6h-2.100L12 11.400 10 6H8l3.300 7.400V18z" fill="#fff"/>',
  wikipedia: '<circle cx="12" cy="12" r="10" fill="#636466"/><path d="m5.500 8.500 2.700 7.500 3.800-7.500 3.800 7.500 2.700-7.500" stroke="#fff" stroke-width="1.800" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
  youtube: '<rect x="2" y="5" width="20" height="14" rx="4.500" fill="#FF0000"/><path d="m10 9 5.500 3-5.500 3z" fill="#fff"/>',
  amazon: '<rect x="2" y="2" width="20" height="20" rx="5" fill="#232F3E"/><path d="M6 15.500c4 2.600 8 2.600 12 0" stroke="#FF9900" stroke-width="1.800" stroke-linecap="round" fill="none"/><path d="M9 12.500c0-2.500 1.500-4 3.500-4 1.600 0 2.500 1 2.500 3v3" stroke="#fff" stroke-width="1.600" stroke-linecap="round" fill="none"/>',
  ebay: '<circle cx="12" cy="12" r="10" fill="#E53238"/><path d="M7.500 12h8c0-2.500-1.800-3.800-4-3.800S7.500 10 7.500 12.200c0 2.200 1.800 3.600 4.200 3.600 1.500 0 2.700-.5 3.400-1.400" stroke="#fff" stroke-width="1.700" stroke-linecap="round" fill="none"/>',
};
window.b2Logo = (en) => ENG_SVG[en.id]
  ? `<span class="badge lg" aria-hidden="true"><svg viewBox="0 0 24 24">${ENG_SVG[en.id]}</svg></span>`
  : `<span class="badge" style="background:${en.color}" aria-hidden="true">${E(en.letter)}</span>`;
function engineSheet() {
  const cur = readEngine().id;
  const L = layer(`<h2>Search engine</h2><p class="msg">Used for everything you type in the search field.</p><div class="egrid" role="radiogroup" aria-label="Search engine">${ENGINES.map((en) =>
    `<button class="eopt" role="radio" aria-checked="${en.id === cur}" data-e="${en.id}">${window.b2Logo(en)}<span class="n">${E(en.name)}</span></button>`).join('')}</div>`);
  L.panel.addEventListener('click', (ev) => { const b = ev.target.closest('[data-e]'); if (!b) return; writeEngine(b.dataset.e); renderEngine(); L.close(); say(`Search engine: ${engineById(b.dataset.e).name}`); if (setPage) renderSettings(); });
  setTimeout(() => L.panel.querySelector('[aria-checked="true"]')?.focus(), 60);
}
['engineChip', 'enginePill'].forEach((id) => $(id)?.addEventListener('click', (e) => { e.stopImmediatePropagation(); e.preventDefault(); engineSheet(); }, true));

/* ---------------- bookmarks ---------------- */
const BK = 'b2.bookmarks.v1';
let bm = load(BK, { items: [], folders: [] });
const bmSave = () => { save(BK, bm); renderDial(); if ($('b2bm')?.classList.contains('open')) renderBm(); };
const normUrl = (u) => { u = String(u || '').trim(); if (!u) return ''; if (!/^https?:\/\//i.test(u)) u = 'https://' + u; try { const x = new URL(u); if (!x.hostname.includes('.') && x.hostname !== 'localhost') return ''; return x.href; } catch { return ''; } };
const urlErr = (v) => (!v ? 'Enter an address' : normUrl(v) ? '' : 'That doesn’t look like a web address');
const findBm = (url) => bm.items.find((b) => b.url === url);
function addBm({ title, url, folder = null, dial = false }) { const b = { id: uid(), title: title || hostOf(url), url, folder, dial }; bm.items.push(b); bmSave(); return b; }
window.b2Dials = () => (bm.items.filter((b) => b.dial).map((b) => ({ title: b.title, url: b.url })));
async function bmForm(b, preset = {}) {
  const r = await dialog({ title: b ? 'Edit bookmark' : 'Add bookmark', fields: [
    { name: 'title', label: 'Name', value: b?.title ?? preset.title ?? '', placeholder: 'Site name' },
    { name: 'url', label: 'Address', value: b?.url ?? preset.url ?? '', placeholder: 'example.com', validate: urlErr },
    { name: 'folder', label: 'Folder', type: 'select', value: b?.folder ?? preset.folder ?? '', options: [['', 'No folder'], ...bm.folders.map((f) => [f.id, f.name])] },
    { name: 'dial', label: 'Show on home', type: 'select', value: String(b?.dial ?? preset.dial ?? false), options: [['true', 'Yes, as a speed dial'], ['false', 'No']] }] });
  if (!r) return null; const url = normUrl(r.url); const o = { title: r.title || hostOf(url), url, folder: r.folder || null, dial: r.dial === 'true' };
  if (b) Object.assign(b, o); else bm.items.push({ id: uid(), ...o }); bmSave(); say(b ? 'Bookmark updated' : 'Bookmark added'); return o;
}
async function folderForm(f) {
  const r = await dialog({ title: f ? 'Rename folder' : 'New folder', fields: [{ name: 'name', label: 'Folder name', value: f?.name || '', required: true }] });
  if (!r) return; if (f) f.name = r.name; else bm.folders.push({ id: uid(), name: r.name }); bmSave();
}
function removeBm(b) {
  const i = bm.items.indexOf(b); bm.items.splice(i, 1); bmSave();
  say('Bookmark deleted', 'ok', { label: 'Undo', run: () => { bm.items.splice(Math.min(i, bm.items.length), 0, b); bmSave(); } });
}
function bmMove(b, dir) { const scope = bm.items.filter((x) => (x.folder || null) === (b.folder || null)); const i = scope.indexOf(b), j = i + dir; if (j < 0 || j >= scope.length) return;
  const a = bm.items.indexOf(scope[i]), c = bm.items.indexOf(scope[j]); [bm.items[a], bm.items[c]] = [bm.items[c], bm.items[a]]; bmSave(); }
function bmActions(b) {
  actions(b.title, [
    { label: 'Open', icon: 'ext', run: () => { closeAllSheets(); void openResolved({ kind: 'url', url: b.url }); } },
    { label: 'Edit', icon: 'edit', run: () => bmForm(b) },
    { label: b.dial ? 'Remove from home' : 'Add to home', icon: 'home', run: () => { b.dial = !b.dial; bmSave(); } },
    { label: 'Move to folder', icon: 'folder', run: async () => { const r = await dialog({ title: 'Move to folder', ok: 'Move', fields: [{ name: 'folder', label: 'Folder', type: 'select', value: b.folder || '', options: [['', 'No folder'], ...bm.folders.map((f) => [f.id, f.name])] }] }); if (r) { b.folder = r.folder || null; bmSave(); } } },
    { label: 'Delete', icon: 'trash', danger: true, run: () => removeBm(b) }]);
}
let bmFolder = null, bmReorder = false;
const bmSheet = makeSheet('b2bm', 'Bookmarks', '', `<button class="hbtn" id="bmReorder" aria-pressed="false" aria-label="Reorder">Reorder</button><button class="tbtn" id="bmNewFolder" aria-label="New folder">${ic('folder')}</button><button class="tbtn" id="bmAdd" aria-label="Add bookmark">${ic('plus')}</button>`);
function bmRow(b, scope, idx) {
  return `<div class="bmrow"><button class="main" data-open="${b.id}"><span class="ft">${E(letter(b.title))}</span><span style="min-width:0"><span class="t">${E(b.title)}</span><span class="u">${E(hostOf(b.url))}${b.dial ? ' · on home' : ''}</span></span></button>`
    + (bmReorder ? `<button class="mini" data-up="${b.id}" aria-label="Move ${E(b.title)} up"${idx === 0 ? ' disabled' : ''}>${ic('up')}</button><button class="mini" data-down="${b.id}" aria-label="Move ${E(b.title)} down"${idx === scope.length - 1 ? ' disabled' : ''}>${ic('down')}</button>`
      : `<button class="mini" data-menu="${b.id}" aria-label="Options for ${E(b.title)}">${ic('more')}</button>`) + '</div>';
}
bmSheet._back = () => { if (!bmFolder) return false; bmFolder = null; renderBm(); return true; };
function renderBm() {
  const body = bmSheet.querySelector('[data-body]'); const fo = bmFolder ? bm.folders.find((f) => f.id === bmFolder) : null; if (bmFolder && !fo) bmFolder = null;
  bmSheet.querySelector('[data-title]').textContent = fo ? fo.name : 'Bookmarks';
  $('bmReorder').setAttribute('aria-pressed', String(bmReorder));
  const scope = bm.items.filter((b) => (b.folder || null) === (fo ? fo.id : null));
  let html = '';
  if (!fo && bm.folders.length) html += `<div class="cardx" style="margin-bottom:1rem">${bm.folders.map((f) => `<div class="bmrow"><button class="main" data-folder="${f.id}"><span class="ft">${ic('folder')}</span><span><span class="t">${E(f.name)}</span><span class="u">${bm.items.filter((b) => b.folder === f.id).length} bookmarks</span></span></button><button class="mini" data-fmenu="${f.id}" aria-label="Options for folder ${E(f.name)}">${ic('more')}</button></div>`).join('')}</div>`;
  if (fo) html += `<div class="crumb"><button data-root>Bookmarks</button> › <span>${E(fo.name)}</span></div>`;
  html += scope.length ? `<div class="cardx">${scope.map((b, i) => bmRow(b, scope, i)).join('')}</div>`
    : (!fo && bm.folders.length ? '' : `<div class="empty"><div class="eic">${ic('star')}</div><strong>${fo ? 'This folder is empty' : 'No bookmarks yet'}</strong>${fo ? 'Move bookmarks here from their ⋮ menu.' : 'Save sites you visit often. Bookmarks marked “on home” appear as speed dials.'}<br><button class="btn" data-addempty>Add bookmark</button></div>`);
  body.innerHTML = html;
}
bmSheet.addEventListener('click', async (e) => {
  const t = e.target, g = (a) => t.closest(`[data-${a}]`)?.dataset[a];
  if (t.closest('#bmAdd') || t.closest('[data-addempty]')) { void bmForm(null, { folder: bmFolder || '' }); return; }
  if (t.closest('#bmNewFolder')) { void folderForm(); return; }
  if (t.closest('#bmReorder')) { bmReorder = !bmReorder; renderBm(); return; }
  if (t.closest('[data-root]')) { bmFolder = null; renderBm(); return; }
  const id = g('open') || g('menu') || g('up') || g('down'); const b = id && bm.items.find((x) => x.id === id);
  if (g('open') && b) { closeAllSheets(); void openResolved({ kind: 'url', url: b.url }); return; }
  if (g('menu') && b) { bmActions(b); return; }
  if (g('up') && b) { bmMove(b, -1); return; } if (g('down') && b) { bmMove(b, 1); return; }
  if (g('folder')) { bmFolder = g('folder'); renderBm(); return; }
  if (g('fmenu')) { const f = bm.folders.find((x) => x.id === g('fmenu'));
    actions(f.name, [{ label: 'Rename', icon: 'edit', run: () => folderForm(f) }, { label: 'Delete folder (keeps bookmarks)', icon: 'trash', danger: true, run: () => { const had = bm.items.filter((x) => x.folder === f.id); had.forEach((x) => { x.folder = null; }); bm.folders = bm.folders.filter((x) => x !== f); bmSave(); say('Folder deleted', 'ok', { label: 'Undo', run: () => { bm.folders.push(f); had.forEach((x) => { x.folder = f.id; }); bmSave(); } }); } }]); }
});
function openBookmarks() { bmFolder = null; bmReorder = false; renderBm(); openSheet('b2bm'); }

/* home speed dial */
const dialHost = document.createElement('section'); dialHost.id = 'b2dial'; dialHost.setAttribute('aria-label', 'Speed dial');
$('omni').insertAdjacentElement('afterend', dialHost);
function renderDial() {
  const on = readPrefs().perBookmarks; dialHost.hidden = !on; if (!on) return;
  const items = bm.items.filter((b) => b.dial).slice(0, 11);
  dialHost.innerHTML = `<div class="dh"><h2>Speed dial</h2><button data-all>All bookmarks</button></div>` + (items.length
    ? `<div class="dgrid">${items.map((b) => `<button class="dtile" data-id="${b.id}" aria-label="${E(b.title)}"><span class="ft">${E(letter(b.title))}</span><span class="nm">${E(b.title)}</span></button>`).join('')}<button class="dtile add" data-add aria-label="Add speed dial"><span class="ft">${ic('plus')}</span><span class="nm">Add</span></button></div>`
    : `<div class="dempty"><span>No speed dials yet. Add the sites you open most.</span><button class="btn" data-add>Add site</button></div>`);
}
dialHost.addEventListener('click', (e) => {
  if (e.target.closest('[data-all]')) { openBookmarks(); return; }
  if (e.target.closest('[data-add]')) { void bmForm(null, { dial: true }); return; }
  const t = e.target.closest('[data-id]'); if (t) { const b = bm.items.find((x) => x.id === t.dataset.id); if (b) void openResolved({ kind: 'url', url: b.url }); }
});
dialHost.addEventListener('contextmenu', (e) => { const t = e.target.closest('[data-id]'); if (t) { e.preventDefault(); bmActions(bm.items.find((x) => x.id === t.dataset.id)); } });
{ let timer = 0; dialHost.addEventListener('pointerdown', (e) => { const t = e.target.closest('[data-id]'); if (!t) return; timer = setTimeout(() => { timer = -1; bmActions(bm.items.find((x) => x.id === t.dataset.id)); }, 550); });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((n) => dialHost.addEventListener(n, () => { if (timer > 0) clearTimeout(timer); }));
  dialHost.addEventListener('click', (e) => { if (timer === -1) { timer = 0; e.stopImmediatePropagation(); } }, true); }
renderDial();

/* ---------------- tabs: real model ---------------- */
const strip = (id) => { const n = $(id); if (!n) return null; const c = n.cloneNode(true); n.replaceWith(c); return c; };
const TK = 'b2.tabs.v2';
const blank = (priv) => ({ id: uid(), title: priv ? 'Private tab' : 'New tab', url: '', q: null, priv: !!priv });
let ts = load(TK, null);
if (!ts || !Array.isArray(ts.tabs)) ts = { tabs: [], activeId: null, view: 'list', priv: false };
ts.tabs = ts.tabs.filter((t) => !t.priv);
if (!readPrefs().restoreTabs) ts.tabs = [];
if (!ts.tabs.length) ts.tabs = [blank()];
ts.priv = false; if (!ts.tabs.some((t) => t.id === ts.activeId)) ts.activeId = ts.tabs[0].id;
const tsave = () => save(TK, { tabs: ts.tabs.filter((t) => !t.priv), activeId: ts.activeId, view: ts.view, priv: false });
const inMode = () => ts.tabs.filter((t) => !!t.priv === !!ts.priv);
const activeTab = () => ts.tabs.find((t) => t.id === ts.activeId);
let selecting = false; const sel = new Set(); let tq = '';
const tabsSheet = $('tabsSheet');
const tabsBody = strip('tabsBody');
for (const id of ['dockTabs', 'tabsDone', 'tabsNew', 'segTabs', 'segPriv', 'tabsKebab', 'dockMenu', 'tabsSearch', 'dockSettings', 'scrim']) strip(id);
const vp = strip(tabsSheet.querySelector('.vpill').id || (tabsSheet.querySelector('.vpill').id = 'vpill'));
const topbar = tabsSheet.querySelector('.tabs-top');
topbar.insertAdjacentHTML('beforeend', `<label class="tsearch">${ic('search')}<input id="tsInput" type="search" placeholder="Search tabs" aria-label="Search tabs"><button type="button" class="tbtn" id="tsClose" aria-label="Close search">${ic('x')}</button></label>`);
tabsSheet.insertAdjacentHTML('beforeend', `<div class="selbar" id="selbar"><span class="cnt" id="selCnt">0 selected</span><button class="btn ghost" id="selAll">Select all</button><button class="btn danger" id="selClose">Close</button><button class="hbtn" id="selCancel" aria-label="Cancel selection">${ic('x')}</button></div>`);
tabsSheet.setAttribute('role', 'dialog'); tabsSheet.setAttribute('aria-modal', 'true');
const tabSub = (t) => (t.q ? `Search: ${t.q}` : t.url ? hostOf(t.url) : (t.priv ? 'Private start page' : 'Start page'));
function counts() {
  const n = ts.tabs.filter((t) => !t.priv).length;
  ['dockCount', 'tabsCount', 'wvCount'].forEach((id) => { const el = $(id); if (el) el.textContent = id === 'tabsCount' ? inMode().length : n; });
  $('dockTabs').setAttribute('aria-label', `Open tab switcher, ${n} tab${n === 1 ? '' : 's'}`);
}
function renderTabs() {
  counts();
  const list = inMode().filter((t) => !tq || (t.title + ' ' + t.url + ' ' + (t.q || '')).toLowerCase().includes(tq.toLowerCase()));
  tabsBody.className = 'tabs-body ' + ts.view;
  vp.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === ts.view)));
  $('segTabs').setAttribute('aria-selected', String(!ts.priv)); $('segPriv').setAttribute('aria-selected', String(!!ts.priv));
  tabsSheet.classList.toggle('selecting', selecting); $('selbar').classList.toggle('on', selecting); $('selCnt').textContent = `${sel.size} selected`;
  if (!list.length) { tabsBody.innerHTML = `<div class="empty" style="margin:auto"><div class="eic">${ic(ts.priv ? 'priv' : 'tabs')}</div><strong>${tq ? 'No matching tabs' : ts.priv ? 'No private tabs' : 'No tabs open'}</strong>${tq ? 'Try another word.' : ts.priv ? 'Private tabs aren\u2019t saved to your recent searches or pages, and are gone when the app restarts.' : 'Tap + to open one.'}</div>`; return; }
  tabsBody.innerHTML = list.map((t) => {
    const thumb = `<div class="thumb">${t.priv ? ic('priv') : E(letter(t.q || t.title))}</div>`;
    const meta = `<div class="meta"><div class="t">${E(t.title)}</div><div class="u">${E(tabSub(t))}</div></div>`;
    const x = selecting ? '' : `<button class="x" data-close="${t.id}" aria-label="Close ${E(t.title)}">${ic('x')}</button>`;
    const chk = selecting ? `<span class="chk" aria-hidden="true">${ic('check')}</span>` : '';
    const cls = `tcard${t.id === ts.activeId ? ' active' : ''}${sel.has(t.id) ? ' sel' : ''}`;
    const attrs = `class="${cls}" data-tab="${t.id}" role="button" tabindex="0" aria-label="${E(t.title)}, ${E(tabSub(t))}${t.id === ts.activeId ? ', current tab' : ''}"${selecting ? ` aria-pressed="${sel.has(t.id)}"` : ''}`;
    return ts.view === 'list' ? `<div ${attrs}>${chk}${thumb}${meta}${x}</div>` : `<div ${attrs}>${chk}${thumb}<div class="bar">${meta}${x}</div></div>`;
  }).join('');
  if (ts.view === 'carousel') tabsBody.querySelector('.active, .tcard')?.scrollIntoView({ inline: 'center', block: 'nearest' });
}
function newTab(priv) { const t = blank(priv); ts.tabs.push(t); ts.activeId = t.id; ts.priv = !!priv; tsave(); return t; }
function closeTabs(ids) {
  const gone = ts.tabs.filter((t) => ids.includes(t.id)); if (!gone.length) return;
  const was = ts.activeId, order = ts.tabs.slice();
  ts.tabs = ts.tabs.filter((t) => !ids.includes(t.id));
  if (!ts.tabs.some((t) => !t.priv)) ts.tabs.push(blank(false));
  if (!ts.tabs.some((t) => t.id === ts.activeId)) ts.activeId = (inMode()[0] || ts.tabs[0]).id;
  tsave(); sel.clear(); renderTabs();
  say(gone.length === 1 ? 'Tab closed' : `${gone.length} tabs closed`, 'ok', { label: 'Undo', run: () => { ts.tabs = order.filter((t) => ts.tabs.includes(t) || gone.includes(t)); ts.activeId = was; tsave(); renderTabs(); } });
}
function activate(t) {
  ts.activeId = t.id; ts.priv = !!t.priv; tsave(); closeSheet('tabsSheet'); counts();
  if (t.q) void openResolved(resolveInput(t.q));
  else if (/^https?:/.test(t.url)) void openResolved({ kind: 'url', url: t.url });
  else window.__b2wv?.close();
}
window.__b2 = {
  isPrivate: () => !!activeTab()?.priv,
  tabCount: () => ts.tabs.filter((t) => !t.priv).length,
  setTab: (title, url, q) => { let a = activeTab(); if (!a) a = newTab(false); a.title = title || a.title; a.url = url; a.q = q || null; tsave(); renderTabs(); },
};
function openTabs() { selecting = false; sel.clear(); tq = ''; topbar.classList.remove('searching'); renderTabs(); openSheet('tabsSheet'); }
$('dockTabs').addEventListener('click', openTabs);
$('tabsDone').addEventListener('click', () => { if (selecting) { selecting = false; sel.clear(); renderTabs(); } else closeSheet('tabsSheet'); });
$('tabsNew').addEventListener('click', () => { const t = newTab(ts.priv); closeSheet('tabsSheet'); window.__b2wv?.close(); say(t.priv ? 'New private tab' : 'New tab'); counts(); });
$('segTabs').addEventListener('click', () => { ts.priv = false; renderTabs(); });
$('segPriv').addEventListener('click', () => { ts.priv = true; renderTabs(); });
vp.addEventListener('click', (e) => { const b = e.target.closest('[data-view]'); if (b) { ts.view = b.dataset.view; tsave(); renderTabs(); } });
$('tabsSearch').addEventListener('click', () => { topbar.classList.add('searching'); $('tsInput').focus(); });
$('tsClose').addEventListener('click', () => { tq = ''; $('tsInput').value = ''; topbar.classList.remove('searching'); renderTabs(); });
$('tsInput').addEventListener('input', (e) => { tq = e.target.value.trim(); renderTabs(); });
tabsBody.addEventListener('click', (e) => {
  const cl = e.target.closest('[data-close]');
  if (cl) { closeTabs([cl.dataset.close]); return; }
  const c = e.target.closest('[data-tab]'); if (!c) return;
  if (selecting) { sel.has(c.dataset.tab) ? sel.delete(c.dataset.tab) : sel.add(c.dataset.tab); renderTabs(); return; }
  const t = ts.tabs.find((x) => x.id === c.dataset.tab); if (t) activate(t);
});
tabsBody.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-tab]')) { e.preventDefault(); e.target.click(); } });
$('selAll').addEventListener('click', () => { const ids = inMode().map((t) => t.id); if (sel.size === ids.length) sel.clear(); else ids.forEach((i) => sel.add(i)); renderTabs(); });
$('selClose').addEventListener('click', () => { if (!sel.size) { say('Select tabs first', 'error'); return; } const ids = [...sel]; selecting = false; closeTabs(ids); });
$('selCancel').addEventListener('click', () => { selecting = false; sel.clear(); renderTabs(); });

/* synced tabs: honest empty state */
makeSheet('b2sync', 'Synced tabs', `<div class="empty"><div class="eic">${ic('sync')}</div><strong>No synced tabs</strong>Tab sync needs an account that links your devices. This app has no sign-in or sync service, so your tabs stay on this device.</div>`);

/* ---------------- overflow menu ---------------- */
const kmenu = strip('kmenu'); const scrim = $('scrim');
const MENU = [['tour', 'tour', 'Take a tour'], ['bookmarks', 'star', 'Bookmarks'], ['downloads', 'dl', 'Downloads'], ['settings', 'sliders', 'Settings'], null,
  ['new', 'plus', 'New tab'], ['private', 'priv', 'New private tab'], null, ['synced', 'sync', 'Synced tabs'], ['select', 'select', 'Select tabs'], ['closeall', 'trash', 'Close all tabs']];
kmenu.innerHTML = MENU.map((m) => (m ? `<button role="menuitem" data-k="${m[0]}">${ic(m[1])}${m[2]}</button>` : '<hr>')).join('');
const menu = (on) => { kmenu.classList.toggle('open', on); scrim.classList.toggle('open', on); if (on) setTimeout(() => kmenu.querySelector('button')?.focus(), 50); };
$('dockMenu').addEventListener('click', () => menu(!kmenu.classList.contains('open')));
$('tabsKebab').addEventListener('click', () => menu(!kmenu.classList.contains('open')));
scrim.addEventListener('click', () => menu(false));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && kmenu.classList.contains('open')) { e.stopImmediatePropagation(); e.preventDefault(); menu(false); } }, true);
function closeAllSheets() { openSheets().forEach((s) => closeSheet(s.id)); closeSheet('tabsSheet'); }
kmenu.addEventListener('click', (e) => {
  const b = e.target.closest('[data-k]'); if (!b) return; menu(false); const k = b.dataset.k;
  if (k === 'tour') { closeSheet('tabsSheet'); startTour(); }
  else if (k === 'bookmarks') openBookmarks();
  else if (k === 'downloads') openDownloads();
  else if (k === 'settings') openSettings();
  else if (k === 'new') { newTab(false); closeSheet('tabsSheet'); window.__b2wv?.close(); say('New tab'); counts(); }
  else if (k === 'private') { newTab(true); openTabs(); }
  else if (k === 'synced') openSheet('b2sync');
  else if (k === 'select') { openTabs(); selecting = true; renderTabs(); }
  else if (k === 'closeall') { const ids = inMode().map((t) => t.id); if (!ids.length) { say('No tabs to close'); return; } closeTabs(ids); openTabs(); }
});
renderTabs();

/* ---------------- downloads manager (real fetch + IndexedDB) ---------------- */
const DK = 'b2.downloads.v1';
let dls = load(DK, []);
dls.forEach((d) => { if ((d.status === 'running' || d.status === 'queued') && !(B2S.native && d.dmId)) { d.status = 'error'; d.err = 'Interrupted when the app closed'; } });
const runs = new Map();
const dlSave = () => { save(DK, dls.map(({ _x, ...r }) => r)); if ($('b2dl').classList.contains('open')) renderDl(); };
const idb = () => new Promise((res, rej) => { if (!window.indexedDB) return rej(new Error('no idb')); const r = indexedDB.open('b2files', 1); r.onupgradeneeded = () => r.result.createObjectStore('f'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const idbPut = async (k, blob) => { const db = await idb(); return new Promise((res, rej) => { const t = db.transaction('f', 'readwrite'); t.objectStore('f').put(blob, k); t.oncomplete = () => res(); t.onerror = () => rej(t.error); }); };
const idbGet = async (k) => { const db = await idb(); return new Promise((res, rej) => { const q = db.transaction('f').objectStore('f').get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); };
const idbDel = async (k) => { try { const db = await idb(); db.transaction('f', 'readwrite').objectStore('f').delete(k); } catch { /* none */ } };
const fmtBytes = (n) => (!n && n !== 0 ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`);
const extOf = (n) => (/\.([a-z0-9]{1,5})$/i.exec(n || '') || [])[1] || 'file';
const safeName = (n) => String(n || 'download').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').slice(0, 120) || 'download';
function nameFromUrl(u) { try { const p = decodeURIComponent(new URL(u).pathname.split('/').filter(Boolean).pop() || ''); return safeName(p || new URL(u).hostname); } catch { return 'download'; } }
function pump() {
  const max = Math.max(1, +sget().dlConcurrent || 3);
  let running = dls.filter((d) => d.status === 'running').length;
  for (const d of dls.slice().reverse()) { if (running >= max) break; if (d.status === 'queued') { running++; void runDl(d); } }
}
const NP = B2S.plugin;
let poller = 0;
async function pollDl() {
  const live = dls.filter((d) => d.dmId && (d.status === 'running' || d.status === 'queued'));
  if (!live.length) { clearInterval(poller); poller = 0; return; }
  try {
    const { items } = await NP.downloadStatus({ dmIds: live.map((d) => d.dmId) });
    for (const it of items) {
      const d = live.find((x) => x.dmId === it.dmId); if (!d) continue;
      if (it.status === 'missing') { d.status = 'canceled'; d.err = 'Removed outside the app'; continue; }
      const was = d.status; d.status = it.status; d.got = it.got || 0; if (it.size) d.size = it.size; if (it.mime) d.mime = it.mime; if (it.path) d.path = it.path; if (it.err) d.err = it.err;
      if (was !== 'done' && d.status === 'done') { d.time = Date.now(); B2S.haptic('confirm'); if (sget().notifyDownloads) say(`Downloaded ${d.name}`); }
      if (was !== 'error' && d.status === 'error') { B2S.haptic('reject'); }
    }
    dlSave();
  } catch { /* try again on the next tick */ }
}
const startPoll = () => { if (!poller) poller = setInterval(pollDl, 700); };
async function runNativeDl(d) {
  d.status = 'running'; d.err = ''; d.got = 0; dlSave();
  try { const r = await NP.startDownload({ url: d.url, name: d.name, mime: d.mime || '', location: sget().dlStorage === 'device' ? 'device' : 'app', notify: !!sget().notifyDownloads }); d.dmId = r.dmId; startPoll(); }
  catch (err) { d.status = 'error'; d.err = String(err.message || err); }
  dlSave(); pump();
}
if (B2S.native && dls.some((d) => d.dmId && (d.status === 'running' || d.status === 'queued'))) startPoll();
/** Really deletes downloads: DownloadManager entry, the file on disk, and the SQL row. Resolves with the native report. */
async function deleteDownloadsReal(list) {
  list.forEach((x) => { runs.get(x.id)?.abort(); });
  if (B2S.native) {
    const rep = await NP.deleteDownloads({ items: list.map((x) => ({ id: x.id, dmId: x.dmId || 0, path: x.path || '' })) });
    const left = new Set(rep.survivors || []);
    dls = dls.filter((x) => !list.includes(x) || left.has(x.id)); dlSave(); await B2S.flush();
    if (left.size) say(`${left.size} file(s) could not be deleted`, 'error'); return rep;
  }
  list.forEach((x) => void idbDel(x.id)); dls = dls.filter((x) => !list.includes(x)); dlSave(); return { deleted: list.length };
}
async function runDl(d) {
  if (B2S.native) return runNativeDl(d);
  d.status = 'running'; d.err = ''; d.got = 0; dlSave(); const ac = new AbortController(); runs.set(d.id, ac);
  try {
    const res = await fetch(d.url, { signal: ac.signal, credentials: 'omit' });
    if (!res.ok) throw new Error(`Server answered ${res.status}`);
    d.size = +res.headers.get('content-length') || 0; d.mime = (res.headers.get('content-type') || '').split(';')[0] || 'application/octet-stream';
    const chunks = []; const rd = res.body?.getReader(); let last = 0;
    if (rd) { for (;;) { const { done, value } = await rd.read(); if (done) break; chunks.push(value); d.got += value.length; if (Date.now() - last > 150) { last = Date.now(); dlSave(); } } }
    else { const b = await res.blob(); chunks.push(b); d.got = b.size; }
    const blob = new Blob(chunks, { type: d.mime }); d.size = blob.size; await idbPut(d.id, blob); d.status = 'done'; d.time = Date.now();
    if (sget().notifyDownloads) say(`Downloaded ${d.name}`);
  } catch (err) {
    if (ac.signal.aborted) { d.status = 'canceled'; d.err = 'Canceled'; }
    else { d.status = 'error'; d.err = /Failed to fetch|NetworkError|Load failed/i.test(String(err.message)) ? 'Blocked by the site (no cross-origin access) or offline' : String(err.message || err); if (sget().notifyDownloads) say(`Download failed: ${d.name}`, 'error'); }
  }
  runs.delete(d.id); dlSave(); pump();
}
async function startDownload(url, name) {
  const u = normUrl(url); if (!u) { say('Enter a valid address', 'error'); return; }
  let nm = safeName(name || nameFromUrl(u));
  if (sget().dlAsk) { const r = await dialog({ title: 'Save download', ok: 'Download', fields: [{ name: 'name', label: 'File name', value: nm, required: true }] }); if (!r) return; nm = safeName(r.name); }
  dls.unshift({ id: uid(), name: nm, url: u, size: 0, got: 0, status: 'queued', mime: '', time: Date.now(), err: '' }); dlSave(); pump();
}
async function saveBlobEntry(name, blob, url) {
  let nm = safeName(name);
  if (sget().dlAsk) { const r = await dialog({ title: 'Save file', ok: 'Save', fields: [{ name: 'name', label: 'File name', value: nm, required: true }] }); if (!r) return; nm = safeName(r.name); }
  const d = { id: uid(), name: nm, url: url || '', size: blob.size, got: blob.size, status: 'done', mime: blob.type || 'application/octet-stream', time: Date.now(), err: '' };
  if (B2S.native) { try { const b64 = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });
    const r = await NP.saveFile({ name: nm, base64: b64, mime: d.mime, location: sget().dlStorage === 'device' ? 'device' : 'app' }); d.path = r.path; } catch (e) { say('Couldn\u2019t save the file', 'error'); return; } }
  else await idbPut(d.id, blob); dls.unshift(d); dlSave(); say(`Saved ${nm}`, 'ok', { label: 'Downloads', run: openDownloads });
}
async function exportDl(d) {
  if (B2S.native) { try { await NP.openDownload({ dmId: d.dmId || 0, path: d.path || '', mime: d.mime || '' }); } catch { say('The saved file is no longer available', 'error'); } return; }
  try { const b = await idbGet(d.id); if (!b) throw new Error('missing'); const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = d.name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    say(sget().dlStorage === 'device' ? 'Sent to your device\u2019s Downloads' : 'File exported'); } catch { say('The saved file is no longer available', 'error'); }
}
async function viewDl(d) {
  if (B2S.native) { try { await NP.openDownload({ dmId: d.dmId || 0, path: d.path || '', mime: d.mime || '' }); } catch { say('The saved file is no longer available', 'error'); } return; }
  let b; try { b = await idbGet(d.id); } catch { /* none */ } if (!b) { say('The saved file is no longer available', 'error'); return; }
  const u = URL.createObjectURL(b); const m = d.mime || b.type || '';
  const body = m.startsWith('image/') ? `<img class="viewer" src="${u}" alt="${E(d.name)}">` : m === 'application/pdf' ? `<iframe class="viewer" src="${u}" title="${E(d.name)}"></iframe>`
    : (m.startsWith('text/') || /json|xml/.test(m)) ? '<pre class="viewer txt" id="vtxt"></pre>' : `<div class="empty" style="padding:1.5rem 0"><div class="eic">${ic('file')}</div><strong>No preview for this type</strong>${E(m || 'Unknown type')}</div>`;
  const L = layer(`<h2 style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${E(d.name)}</h2><p class="msg">${fmtBytes(d.size)} \u00b7 ${E(m)}</p>${body}<div class="actions"><button class="btn ghost" data-c>Close</button><button class="btn" data-s>Save to device</button></div>`);
  if (L.panel.querySelector('#vtxt')) b.text().then((t) => { L.panel.querySelector('#vtxt').textContent = t.slice(0, 200000); });
  L.panel.querySelector('[data-c]').onclick = () => { L.close(); setTimeout(() => URL.revokeObjectURL(u), 500); };
  L.panel.querySelector('[data-s]').onclick = () => void exportDl(d);
}
function delDl(d) {
  if (B2S.native) { B2S.haptic('heavy'); void deleteDownloadsReal([d]).then((r) => { if (r.deleted) say('Download and file deleted'); }); return; }
  const i = dls.indexOf(d); runs.get(d.id)?.abort(); dls.splice(i, 1); dlSave(); let undone = false;
  say('Download removed', 'ok', { label: 'Undo', run: () => { undone = true; dls.splice(Math.min(i, dls.length), 0, d); dlSave(); } });
  setTimeout(() => { if (!undone) void idbDel(d.id); }, 7000);
}
const dlSheet = makeSheet('b2dl', 'Downloads', '', `<button class="hbtn" id="dlClear" aria-label="Clear finished downloads">Clear</button><button class="tbtn" id="dlAdd" aria-label="New download">${ic('plus')}</button>`);
function renderDl() {
  const body = dlSheet.querySelector('[data-body]');
  if (!dls.length) { body.innerHTML = `<div class="empty"><div class="eic">${ic('dl')}</div><strong>No downloads yet</strong>Add a file address to download it here, or save a page from the page menu.<br><button class="btn" data-add>New download</button></div>`; return; }
  body.innerHTML = `<div class="cardx">${dls.map((d) => {
    const pct = d.size ? Math.min(100, Math.round(d.got / d.size * 100)) : 0; const run = d.status === 'running' || d.status === 'queued';
    const st = d.status === 'queued' ? 'Waiting\u2026' : d.status === 'running' ? `${fmtBytes(d.got)}${d.size ? ` of ${fmtBytes(d.size)} \u00b7 ${pct}%` : ''}` : d.status === 'done' ? `${fmtBytes(d.size)} \u00b7 ${new Date(d.time).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}` : d.err || 'Failed';
    return `<div class="dlrow"><div class="top"><span class="ft">${E(extOf(d.name).slice(0, 4))}</span><div style="min-width:0;flex:1"><span class="nm">${E(d.name)}</span><span class="st${d.status === 'error' || d.status === 'canceled' ? ' err' : ''}">${E(st)}</span></div>`
      + `<div class="acts">${d.status === 'done' ? `<button class="mini" data-open="${d.id}" aria-label="Open ${E(d.name)}">${ic('eye')}</button><button class="mini" data-save="${d.id}" aria-label="Save ${E(d.name)} to device">${ic('dl')}</button>` : ''}`
      + `${d.status === 'error' || d.status === 'canceled' ? (d.url ? `<button class="mini" data-retry="${d.id}" aria-label="Retry">${ic('retry')}</button>` : '') : ''}`
      + `${run ? `<button class="mini" data-cancel="${d.id}" aria-label="Cancel">${ic('x')}</button>` : `<button class="mini" data-del="${d.id}" aria-label="Delete ${E(d.name)}">${ic('trash')}</button>`}</div></div>`
      + (run ? `<div class="bar${d.size ? '' : ' ind'}" role="progressbar" aria-label="Download progress" aria-valuemin="0" aria-valuemax="100"${d.size ? ` aria-valuenow="${pct}"` : ''}><i style="width:${pct}%"></i></div>` : '') + '</div>';
  }).join('')}</div><p class="note">Files are kept inside this app. Use the save button to copy one to your device. Sites that block cross-origin requests can\u2019t be downloaded here.</p>`;
}
dlSheet.addEventListener('click', async (e) => {
  const g = (a) => e.target.closest(`[data-${a}]`)?.dataset[a]; const d = (a) => dls.find((x) => x.id === g(a));
  if (e.target.closest('#dlAdd') || e.target.closest('[data-add]')) { const r = await dialog({ title: 'New download', ok: 'Download', fields: [{ name: 'url', label: 'File address', placeholder: 'example.com/file.pdf', validate: urlErr }] }); if (r) void startDownload(r.url); return; }
  if (e.target.closest('#dlClear')) { const fin = dls.filter((x) => x.status !== 'running' && x.status !== 'queued'); if (!fin.length) { say('Nothing to clear'); return; } if (await confirmDlg('Clear finished downloads?', 'This removes them and their saved files.', 'Clear')) { const r = await deleteDownloadsReal(fin); say(`${r.deleted} download(s) and ${r.filesRemoved ?? r.deleted} file(s) deleted`); } return; }
  if (g('open')) void viewDl(d('open')); else if (g('save')) void exportDl(d('save')); else if (g('del')) delDl(d('del'));
  else if (g('cancel')) { const x = d('cancel'); runs.get(x.id)?.abort(); if (B2S.native && x.dmId) { void deleteDownloadsReal([x]); return; } if (x.status === 'queued') { x.status = 'canceled'; x.err = 'Canceled'; dlSave(); } } else if (g('retry')) { const x = d('retry'); x.status = 'queued'; dlSave(); pump(); }
});
function openDownloads() { renderDl(); openSheet('b2dl'); }

/* ---------------- settings: real pages ---------------- */
let setPage = null, setFilter = '';
const setSheet = makeSheet('b2set', 'Settings', '');
const setBody = setSheet.querySelector('[data-body]');
const agentOn = () => readAgentPref();
const ST = {
  theme: [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']], textSize: [['s', 'Small'], ['m', 'Medium'], ['l', 'Large']],
  autoplay: [['allow', 'Allow'], ['block', 'Block']], dlConcurrent: [['1', '1'], ['2', '2'], ['3', '3'], ['5', '5']], dlStorage: [['app', 'In the app'], ['device', 'Device Downloads']],
};
function row(o) {
  const tag = o.href ? 'a' : 'div';
  const sw = o.sw ? `<button class="switch" type="button" role="switch" aria-checked="${!!o.sw.on}" aria-label="${E(o.label)}" data-sw="${o.sw.store}:${o.sw.key}"${o.sw.disabled ? ' disabled' : ''}></button>` : '';
  const attrs = [o.go ? `data-go="${o.go}" role="button" tabindex="0"` : '', o.act ? `data-act="${o.act}" role="button" tabindex="0"` : '', o.href ? `href="${E(o.href)}" target="_blank" rel="noopener noreferrer"` : '', o.sw && !o.sw.disabled ? 'data-tg' : '', o.disabled ? 'aria-disabled="true"' : ''].join(' ');
  return `<${tag} class="srow${o.ico ? ' has-ico' : ''}${o.danger ? ' danger' : ''}${o.stack ? ' stack' : ''}" ${attrs} data-words="${E((o.label + ' ' + (o.sub || '') + ' ' + (o.kw || '')).toLowerCase())}">`
    + (o.ico ? `<span class="tile">${ic(o.ico)}</span>` : '') + `<span class="body"><span class="lbl">${E(o.label)}</span>${o.sub ? `<span class="sub">${E(o.sub)}</span>` : ''}${o.chips ? chips(o.chips) : ''}</span>`
    + (o.val ? `<span class="val">${E(o.val)}</span>` : '') + sw + (o.go || o.href || (o.act && !o.sw && o.chev !== false) ? `<span class="chev" aria-hidden="true">${ic(o.href ? 'ext' : 'chev')}</span>` : '') + `</${tag}>`;
}
const chips = (c) => `<span class="chips" role="radiogroup" aria-label="${E(c.label)}">${c.options.map(([v, l]) => `<button type="button" class="chipx" role="radio" aria-checked="${String(c.value) === v}" data-chip="${c.store}:${c.key}:${v}">${E(l)}</button>`).join('')}</span>`;
const grp = (title, rows) => `${title ? `<div class="group-head">${E(title)}</div>` : ''}<div class="cardx">${rows.join('')}</div>`;
const pw = (k) => ({ store: 'p', key: k, on: readPrefs()[k] });
const sw = (k) => ({ store: 's', key: k, on: sget()[k] });
const PAGES = {
  appearance: ['Appearance', () => [grp('', [row({ label: 'Theme', sub: 'Follows your device unless you pick one', stack: 1, chips: { label: 'Theme', store: 's', key: 'theme', value: sget().theme, options: ST.theme } }),
    row({ label: 'Text size', stack: 1, chips: { label: 'Text size', store: 's', key: 'textSize', value: sget().textSize, options: ST.textSize } }),
    row({ label: 'Tab layout', stack: 1, chips: { label: 'Tab layout', store: 'v', key: 'view', value: ts.view, options: [['list', 'List'], ['grid', 'Grid'], ['carousel', 'Carousel']] } }),
    row({ label: 'Reduce motion', sub: 'Turns off animations', sw: sw('reduceMotion') }),
    row({ label: 'Haptic feedback', sub: B2S.native ? 'Vibrates lightly on taps' : 'Only in the Android app', sw: { ...sw('haptics'), disabled: !B2S.native } }),
    row({ label: 'Night mode for pages', sub: 'Forces a dark look on pages in the native browser', sw: pw('nightMode') })])]],
  start: ['Start page', () => [grp('Startup', [row({ label: 'Restore tabs on startup', sub: 'Otherwise start with a new tab', sw: pw('restoreTabs') })]),
    grp('Show on the start page', [row({ label: 'Speed dial', sub: 'Bookmarks you marked “On home”', sw: pw('perBookmarks') }), row({ label: 'Frequently visited sites', sw: pw('perFrequent') }), row({ label: 'Recent searches', sw: pw('perRecent') }),
      row({ label: 'Recent AI activity', sw: { ...pw('perAiActivity'), disabled: !agentOn() } }), row({ label: 'Copied text or link', sw: pw('perClipboard') }), row({ label: 'History and open tabs', sw: pw('perHistoryTabs') })]),
    grp('Suggestions', [row({ label: 'Suggested sites', sw: pw('sugSites') }), row({ label: 'Trending searches', sw: pw('sugTrending') })])]],
  personal: ['Personal data', () => [grp('Your data', [row({ ico: 'star', label: 'Bookmarks', sub: `${bm.items.length} saved`, go: 'bookmarks' }), row({ ico: 'dl', label: 'Downloads', sub: `${dls.length} items`, go: 'downloads' }),
    row({ ico: 'file', label: 'Export my data', sub: 'Bookmarks and settings as a JSON file', act: 'export', chev: false })]),
    grp('Clear', [row({ label: 'Clear browsing data', sub: 'History, cookies, site data and cache', act: 'clearBrowsing', chev: false, danger: 1 }), row({ label: 'Clear recent searches', act: 'clearSearches', chev: false }), row({ label: 'Clear bookmarks and speed dials', act: 'clearBm', chev: false, danger: 1 }), row({ label: 'Clear downloads', act: 'clearDl', chev: false, danger: 1 }), row({ label: 'Reset all settings', act: 'reset', chev: false, danger: 1 })]),
    grp('Automatic', [row({ label: 'Clear history and browsing data on exit', sub: 'History rows are deleted from the database when the app closes; cookies and cache at next start', sw: sw('clearOnExit') })])]],
  privacy: ['Privacy and security', () => [grp('Blocking', [row({ label: 'Ad blocker', sub: 'Blocks ad servers in the native browser', sw: pw('adBlock') }), row({ label: 'Tracker blocker', sub: 'Blocks analytics and cross-site trackers', sw: pw('trackerBlock') }),
    row({ label: 'Block pop-ups', sw: sw('popups') }), row({ label: 'Send “Do not track”', sub: 'Sites may ignore it', sw: sw('dnt') }), row({ label: 'Data saver', sub: 'No images or autoplay video; cache first', sw: pw('dataSaver') })]),
    grp('Private browsing', [row({ ico: 'priv', label: 'Open a private tab', sub: 'Searches aren’t saved to recents', act: 'privTab' })]),
    grp('Security', [row({ ico: 'lock', label: 'Pages open over https only', sub: 'Addresses without a scheme use https. Plain http and other schemes are refused.', disabled: true })]),
    '<p class="note">Blocking and Do-not-track settings are passed to the native browser each time a page opens.</p>']],
  search: ['Search', () => [grp('', [row({ label: 'Default search engine', val: readEngine().name, act: 'engine' })]),
    grp('Suggestions', [row({ label: 'Search engine suggestions', sub: `Ideas from ${readEngine().name} while you type`, sw: { store: 'g', key: 'sug', on: readSuggestPref() } }), row({ label: 'Autocomplete', sub: 'Completes a site address while you type', sw: pw('autocomplete') })]),
    grp('AI', [row({ label: 'Open pages with the agent', sw: { store: 'g', key: 'agent', on: agentOn() } }), row({ label: 'AI', sw: { store: 'g', key: 'ai', on: readPrefs().aiEnabled && agentOn(), disabled: !agentOn() } }),
      row({ label: 'AI mode', sub: 'Enter asks AI instead of searching', sw: { ...pw('aiMode'), disabled: !agentOn() } }), row({ label: 'Ask AI button in search', sw: { ...pw('aiInSearch'), disabled: !agentOn() } }), row({ label: 'Suggested AI prompts', sw: { ...pw('sugAiPrompts'), disabled: !agentOn() } })])]],
  notifications: ['Notifications', () => [grp('', [row({ label: 'Download notifications', sub: 'Show a message when a download finishes or fails', sw: sw('notifyDownloads') }),
    row({ label: 'Site notifications', sub: 'Needs your permission. The native browser refuses site permission prompts, so this only applies to the preview.', sw: sw('notifySites') })])]],
  media: ['Media', () => [grp('Playback', [row({ label: 'Background play', sub: 'Keep audio playing when the app is in the background', sw: sw('bgPlay') }), row({ label: 'Picture in picture', sw: sw('pip') }),
    row({ label: 'Autoplay', stack: 1, chips: { label: 'Autoplay', store: 's', key: 'autoplay', value: sget().autoplay, options: ST.autoplay } })]),
    grp('Content', [row({ label: 'Protected content', sub: 'Allow DRM-protected video such as streaming sites', sw: sw('drm') })]),
    '<p class="note">These are saved and passed to the native browser, which decides whether it supports them.</p>']],
  downloads: ['Downloads', () => [grp('', [row({ ico: 'dl', label: 'Open downloads', sub: `${dls.length} items`, go: 'downloads' })]),
    grp('Options', [row({ label: 'Simultaneous downloads', sub: 'The rest wait in line', stack: 1, chips: { label: 'Simultaneous downloads', store: 's', key: 'dlConcurrent', value: sget().dlConcurrent, options: ST.dlConcurrent } }),
      row({ label: 'File storage', sub: 'In the app keeps files private; copy any to your device from its save button', stack: 1, chips: { label: 'File storage', store: 's', key: 'dlStorage', value: sget().dlStorage, options: ST.dlStorage } }),
      row({ label: 'Ask where to save', sub: 'Choose a file name each time', sw: sw('dlAsk') })])]],
  help: ['Help and feedback', () => [grp('FAQs', [FAQS.map(([q, a]) => `<details class="faq"><summary>${E(q)}</summary><p>${E(a)}</p></details>`).join('')]),
    grp('Feedback', [row({ ico: 'edit', label: 'Report a problem', sub: 'Opens a pre-filled issue on GitHub', act: 'report' }), row({ ico: 'tour', label: 'Take a tour', act: 'tour', chev: false })]),
    grp('Follow the project', [row({ ico: 'link', label: 'GitHub', sub: 'AKIBUZZAMAN-AKIB/my-App2.0', href: REPO })])]],
  about: ['About', () => [grp('', [row({ label: 'Version', val: APP_VERSION }), row({ label: 'Search engines', val: String(ENGINES.length) })]),
    grp('Updates', [row({ ico: 'retry', label: 'Check for updates', sub: 'Looks for a newer release on GitHub', act: 'update' })]),
    grp('Legal', [row({ ico: 'file', label: 'Terms and privacy', act: 'terms' }), row({ ico: 'link', label: 'Source code', href: REPO })]),
    '<p class="note">Inter font by Rasmus Andersson, bundled under the SIL Open Font License.</p>']],
};
const FAQS = [
  ['Why do my searches open a page inside the app?', 'In the app’s native browser, results open in the real engine. In a normal web browser, engines like Google block embedding, so the preview shows Wikipedia results and a link to open the engine itself.'],
  ['Where are my bookmarks and downloads stored?', 'On this device only: bookmarks and settings in local storage, downloaded files inside the app. Nothing is uploaded.'],
  ['How do I add a speed dial?', 'Open the ⋮ menu, then Bookmarks, tap + and choose “Show on home”. On the start page, tap Add under Speed dial.'],
  ['How do I use a different search engine for one search?', 'Type !g, !bing, !ddg and so on before or after your words, or choose an engine from the engine chip.'],
  ['Can I sync tabs between devices?', 'Not yet. Sync needs an account service that this app doesn’t have.'],
  ['How do I open a private tab?', 'Open the tab switcher, choose Private, and tap +. Private searches aren’t saved to recents.'],
];
function renderSettings() {
  const isMain = !setPage;
  setSheet.querySelector('[data-title]').textContent = isMain ? 'Settings' : PAGES[setPage][0];
  if (isMain) {
    const ai = readPrefs().aiEnabled && agentOn(); const p = readPrefs();
    const items = [row({ ico: 'palette', label: 'Appearance', sub: 'Theme, text size, tab layout', go: 'appearance', kw: 'dark light theme font' }), row({ ico: 'home', label: 'Start page', sub: 'Speed dial and what appears on home', go: 'start', kw: 'startup restore' }),
      row({ ico: 'user', label: 'Personal data', sub: 'Export or clear your data', go: 'personal', kw: 'clear history export' }), row({ ico: 'shield', label: 'Privacy and security', sub: 'Blocking, do not track', go: 'privacy', kw: 'ads tracker popups' }),
      row({ ico: 'search', label: 'Search', sub: readEngine().name, go: 'search', kw: 'engine suggestions ai' }), row({ ico: 'bell', label: 'Notifications', go: 'notifications' }), row({ ico: 'play', label: 'Media', sub: 'Background play, protected content', go: 'media', kw: 'video audio drm' }),
      row({ ico: 'dl', label: 'Downloads', sub: 'Simultaneous downloads, storage', go: 'downloads_s', kw: 'files' }), row({ ico: 'help', label: 'Help and feedback', go: 'help', kw: 'faq report' }), row({ ico: 'info', label: 'About', sub: `Version ${APP_VERSION}`, go: 'about', kw: 'update terms' })];
    const quick = [row({ label: 'AI', sub: agentOn() ? 'Page agent and “Ask AI”' : 'Turn on “Open pages with the agent” in Search first', sw: { store: 'g', key: 'ai', on: ai, disabled: !agentOn() } }),
      row({ label: 'VPN', sub: 'Not available: needs a VPN service', disabled: true }), row({ label: 'Data saver', sw: pw('dataSaver') }), row({ label: 'Ad blocker', sw: pw('adBlock'), kw: 'ads' }), row({ label: 'Tracker blocker', sw: pw('trackerBlock') }), row({ label: 'Night mode', sw: pw('nightMode'), kw: 'dark' })];
    void p;
    setBody.innerHTML = `<label class="setsearch">${ic('search')}<input id="setQ" type="search" placeholder="Search settings" aria-label="Search settings" value="${E(setFilter)}"></label>`
      + `<div class="setpromo" id="promo"><span class="tile" style="width:2.5rem;height:2.5rem;border-radius:.75rem;display:grid;place-items:center;background:var(--tile);color:var(--tile-ink)">${ic('home')}</span><div><b>Set as default browser</b><span class="s">Open links from other apps here</span></div><button class="btn" data-act="default">How</button></div>`
      + `<div id="setList">${grp('', quick)}${grp('', items)}</div><div class="empty" id="setNone" hidden><strong>No matching settings</strong>Try another word.</div>`;
    applySetFilter();
  } else setBody.innerHTML = PAGES[setPage][1]().join('');
}
function applySetFilter() {
  const q = setFilter.toLowerCase(); let any = false; $('promo').hidden = !!q;
  setBody.querySelectorAll('#setList .cardx').forEach((c) => { let ca = false; c.querySelectorAll('.srow').forEach((r) => { const hit = !q || r.dataset.words.includes(q); r.hidden = !hit; ca = ca || hit; }); c.hidden = !ca; any = any || ca; });
  $('setNone').hidden = any;
}
function openSettings(page) { setPage = page || null; setFilter = ''; renderSettings(); openSheet('b2set'); }
setSheet._back = () => { if (!setPage) return false; setPage = null; renderSettings(); return true; };
strip('dockSettings')?.addEventListener('click', () => openSettings());
(() => { const d = $('dockSettings'); if (d) d.addEventListener('click', () => openSettings()); })();
setBody.addEventListener('input', (e) => { if (e.target.id === 'setQ') { setFilter = e.target.value.trim(); applySetFilter(); } });
function setValue(store, key, val) {
  if (store === 'p') { writePref(key, val); if (['dataSaver', 'adBlock', 'trackerBlock', 'nightMode'].includes(key)) say('Applies to the next page you open'); if (key === 'perBookmarks') renderDial(); }
  else if (store === 's') { sset(key, key === 'dlConcurrent' ? +val : val); if (key === 'dlConcurrent') pump(); }
  else if (store === 'v') { ts.view = val; tsave(); renderTabs(); writePref('tabLayout', val); }
  else if (store === 'g') {
    if (key === 'sug') writeSuggestPref(val); else if (key === 'agent') { writeAgentPref(val); if (!val) writePref('aiEnabled', false); } else if (key === 'ai') writePref('aiEnabled', val);
  }
}
async function toggle(btn) {
  if (btn.disabled) return; const [store, key] = btn.dataset.sw.split(':'); const next = btn.getAttribute('aria-checked') !== 'true';
  if (store === 's' && key === 'notifySites' && next) {
    if (!('Notification' in window)) { say('Notifications aren\u2019t supported here', 'error'); return; }
    const r = await Notification.requestPermission(); if (r !== 'granted') { say('Permission was not granted', 'error'); return; }
  }
  setValue(store, key, next); renderSettings(); applyKeep();
}
let keepY = 0; const applyKeep = () => {};
setBody.addEventListener('click', async (e) => {
  const y = setBody.scrollTop;
  const chip = e.target.closest('[data-chip]');
  if (chip) { const [s, k, v] = chip.dataset.chip.split(':'); setValue(s, k, v); renderSettings(); setBody.scrollTop = y; return; }
  const swb = e.target.closest('[data-sw]'); const tg = e.target.closest('[data-tg]');
  if (swb || tg) { await toggle(swb || tg.querySelector('[data-sw]')); setBody.scrollTop = y; return; }
  const go = e.target.closest('[data-go]');
  if (go) { const g = go.dataset.go; if (g === 'bookmarks') openBookmarks(); else if (g === 'downloads') openDownloads(); else { setPage = g === 'downloads_s' ? 'downloads' : g; renderSettings(); setBody.scrollTop = 0; } return; }
  const a = e.target.closest('[data-act]')?.dataset.act; if (!a) return;
  if (a === 'engine') engineSheet();
  else if (a === 'privTab') { newTab(true); closeSheet('b2set'); openTabs(); }
  else if (a === 'tour') { closeAllSheets(); startTour(); }
  else if (a === 'default') void dialog({ title: 'Set as default browser', ok: 'Got it', cancel: 'Close', message: 'Only Android can change this. Open Android Settings \u203a Apps \u203a Default apps \u203a Browser app and choose this app. The app can\u2019t do it for you.' });
  else if (a === 'export') { const data = { exportedAt: new Date().toISOString(), app: APP_VERSION, bookmarks: bm, settings: sget(), searchEngine: readEngine().id }; void saveBlobEntry('browser-data.json', new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })); }
  else if (a === 'clearSearches') { if (await confirmDlg('Clear recent searches?', 'This can\u2019t be undone.', 'Clear')) { await clearHistoryReal(); if (typeof renderRecents === 'function') renderRecents(); say('History cleared'); } }
  else if (a === 'clearBrowsing') { if (await confirmDlg('Clear browsing data?', 'Deletes history, cookies, site data and cache. Bookmarks and downloads are kept.', 'Clear')) { const r = await clearBrowsingReal(); if (typeof renderRecents === 'function') renderRecents(); say(r); } }
  else if (a === 'clearBm') { if (await confirmDlg('Clear all bookmarks?', 'Bookmarks, folders and speed dials will be removed.', 'Clear')) { const old = bm; bm = { items: [], folders: [] }; bmSave(); renderSettings(); say('Bookmarks cleared', 'ok', { label: 'Undo', run: () => { bm = old; bmSave(); renderSettings(); } }); } }
  else if (a === 'clearDl') { if (await confirmDlg('Clear all downloads?', 'Saved files will be deleted.', 'Clear')) { const r = await deleteDownloadsReal(dls.slice()); renderSettings(); say(`${r.deleted} download(s) and ${r.filesRemoved ?? r.deleted} file(s) deleted`); } }
  else if (a === 'reset') { if (await confirmDlg('Reset all settings?', 'Bookmarks and downloads are kept.', 'Reset')) { B2S.removeItem(SK); B2S.removeItem(PREFS_KEY); applySettings(); applyPrefs(); renderSettings(); renderDial(); say('Settings reset'); } }
  else if (a === 'report') {
    const r = await dialog({ title: 'Report a problem', ok: 'Open GitHub issue', fields: [{ name: 'what', label: 'What went wrong?', type: 'textarea', placeholder: 'Describe the problem and what you expected', required: true }] });
    if (r) { const body = `${r.what}\n\n---\nVersion ${APP_VERSION}\nScreen ${innerWidth}x${innerHeight}\n${navigator.userAgent}`; window.open(`${REPO}/issues/new?title=${encodeURIComponent('Browser: ' + r.what.slice(0, 60))}&body=${encodeURIComponent(body)}`, '_blank', 'noopener'); }
  } else if (a === 'update') {
    say('Checking for updates\u2026');
    try { const res = await fetch('https://api.github.com/repos/AKIBUZZAMAN-AKIB/my-App2.0/releases/latest', { headers: { Accept: 'application/vnd.github+json' } });
      if (res.status === 404) { void dialog({ title: 'You\u2019re up to date', ok: 'OK', cancel: 'Close', message: `Version ${APP_VERSION}. No releases are published on GitHub yet.` }); return; }
      if (!res.ok) throw new Error(String(res.status)); const j = await res.json(); const v = String(j.tag_name || '').replace(/^v/, '');
      void dialog({ title: v && v !== APP_VERSION ? 'Update available' : 'You\u2019re up to date', ok: 'OK', cancel: 'Close', message: v && v !== APP_VERSION ? `Latest release: ${j.tag_name}. You have ${APP_VERSION}.` : `Version ${APP_VERSION} is the latest release.` });
    } catch { say('Couldn\u2019t check for updates. Check your connection.', 'error'); }
  } else if (a === 'terms') void dialog({ title: 'Terms and privacy', ok: 'OK', cancel: 'Close', message: 'This is an open-source app provided as is, without warranty. It has no accounts and no analytics. Bookmarks, settings and downloads stay on this device. Pages and search suggestions you open are loaded from the sites and search engines you choose, and they handle that data under their own policies.' });
});
setBody.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-go],[data-act]')) { e.preventDefault(); e.target.click(); } });

/* ---------------- results view: page menu, find, reader, share, save ---------------- */
const wvTop = document.querySelector('#wv .wv-top');
wvTop.insertAdjacentHTML('beforeend', `<button type="button" class="tbtn" id="wvMore" aria-label="Page menu" aria-haspopup="menu">${ic('more')}</button>`);
$('wv').querySelector('.wv-prog').insertAdjacentHTML('afterend', `<div class="findbar" id="findbar" role="search"><input id="findInput" type="search" placeholder="Find in page" aria-label="Find in page"><span class="fc" id="findCount" aria-live="polite"></span><button class="tbtn" id="findPrev" aria-label="Previous match">${ic('up')}</button><button class="tbtn" id="findNext" aria-label="Next match">${ic('down')}</button><button class="tbtn" id="findClose" aria-label="Close find">${ic('x')}</button></div>`);
const pageInfo = () => { const c = window.__b2wv?.cur(); if (!c) return null; return c.kind === 'search' ? { url: c.target, title: c.query, search: true } : { url: c.url, title: hostOf(c.url), search: false }; };
let hits = [], hi = -1;
function findClear() { const b = window.__b2wv.body(); b.querySelectorAll('mark.b2-hit').forEach((m) => { m.replaceWith(document.createTextNode(m.textContent)); }); b.normalize(); hits = []; hi = -1; $('findCount').textContent = ''; }
function findRun(q) {
  findClear(); if (!q) return; const b = window.__b2wv.body(); const low = q.toLowerCase();
  const walker = document.createTreeWalker(b, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.parentElement.closest('script,style,mark') || !n.nodeValue.trim() ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
  const nodes = []; while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const n of nodes) {
    const t = n.nodeValue, tl = t.toLowerCase(); let i = tl.indexOf(low); if (i < 0) continue;
    const frag = document.createDocumentFragment(); let last = 0;
    while (i >= 0) { frag.append(document.createTextNode(t.slice(last, i))); const m = document.createElement('mark'); m.className = 'b2-hit'; m.textContent = t.slice(i, i + q.length); frag.append(m); hits.push(m); last = i + q.length; i = tl.indexOf(low, last); }
    frag.append(document.createTextNode(t.slice(last))); n.replaceWith(frag);
  }
  if (hits.length) findStep(1, true); else $('findCount').textContent = 'No matches';
}
function findStep(d, first) {
  if (!hits.length) return; hits[hi]?.classList.remove('cur'); hi = first ? 0 : (hi + d + hits.length) % hits.length;
  hits[hi].classList.add('cur'); hits[hi].scrollIntoView({ block: 'center', behavior: 'smooth' }); $('findCount').textContent = `${hi + 1} of ${hits.length}`;
}
function openFind() {
  const hasFrame = !!window.__b2wv.body().querySelector('iframe');
  if (hasFrame) { say('Find isn\u2019t available inside embedded sites. It works on search results and in the native browser.', 'error'); return; }
  $('findbar').classList.add('on'); $('findInput').focus(); $('findInput').select();
}
function closeFind() { findClear(); $('findbar').classList.remove('on'); $('findInput').value = ''; }
let ft = 0; $('findInput').addEventListener('input', (e) => { clearTimeout(ft); ft = setTimeout(() => findRun(e.target.value.trim()), 120); });
$('findInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); findStep(e.shiftKey ? -1 : 1); } if (e.key === 'Escape') { e.stopPropagation(); closeFind(); } });
$('findNext').addEventListener('click', () => findStep(1)); $('findPrev').addEventListener('click', () => findStep(-1)); $('findClose').addEventListener('click', closeFind);
['wvReload', 'wvClose', 'wvBack', 'wvFwd'].forEach((id) => $(id).addEventListener('click', closeFind));

/* reader mode */
const readerSheet = makeSheet('readerSheet', 'Reader', '<div class="reader" id="readerBody"></div>', `<button class="hbtn" id="rSmall" aria-label="Smaller text">A\u2212</button><button class="hbtn" id="rBig" aria-label="Larger text">A+</button><button class="hbtn" id="rSerif" aria-pressed="false" aria-label="Serif font">Aa</button>`);
let rsize = 18;
const setR = () => { $('readerBody').style.setProperty('--rsize', `${rsize / 16}rem`); };
$('rSmall').onclick = () => { rsize = Math.max(14, rsize - 2); setR(); }; $('rBig').onclick = () => { rsize = Math.min(28, rsize + 2); setR(); };
$('rSerif').onclick = (e) => { const on = $('readerBody').classList.toggle('serif'); e.currentTarget.setAttribute('aria-pressed', String(on)); };
const KEEP = new Set(['H1', 'H2', 'H3', 'H4', 'P', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'CODE', 'EM', 'STRONG', 'B', 'I', 'A', 'BR']);
function cleanInto(src, dst, depth = 0) {
  for (const n of src.childNodes) {
    if (n.nodeType === 3) { dst.append(document.createTextNode(n.nodeValue)); continue; } if (n.nodeType !== 1) continue;
    const tag = n.tagName; if (/^(SCRIPT|STYLE|NAV|ASIDE|FOOTER|FORM|IFRAME|NOSCRIPT|SVG|TABLE|FIGURE|BUTTON|SUP|HEADER)$/.test(tag) || /(^|\s)(navbox|infobox|mw-editsection|reference|toc|hatnote|noprint)(\s|$)/.test(n.className || '')) continue;
    if (KEEP.has(tag) && depth < 40) { const el = document.createElement(tag === 'B' ? 'strong' : tag.toLowerCase()); if (tag === 'A') el.removeAttribute('href'); cleanInto(n, el, depth + 1); if (el.textContent.trim() || tag === 'BR') dst.append(el); }
    else cleanInto(n, dst, depth + 1);
  }
}
async function fetchArticle(url) {
  const u = new URL(url);
  if (/wikipedia\.org$/.test(u.hostname)) {
    const title = decodeURIComponent(u.pathname.replace(/^\/wiki\//, ''));
    const r = await fetch(`https://${u.hostname.replace(/^en\.m\./, 'en.')}/w/api.php?action=parse&prop=text|displaytitle&format=json&origin=*&redirects=1&page=${encodeURIComponent(title)}`);
    const j = await r.json(); if (!j.parse) throw new Error('nf');
    const doc = new DOMParser().parseFromString(j.parse.text['*'], 'text/html'); return { title: doc.createElement('div') && j.parse.displaytitle.replace(/<[^>]+>/g, ''), root: doc.body };
  }
  const r = await fetch(url, { credentials: 'omit' }); if (!r.ok) throw new Error('http');
  const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
  return { title: doc.title || hostOf(url), root: doc.querySelector('article') || doc.querySelector('main') || doc.body };
}
async function openReader() {
  const p = pageInfo(); if (!p || p.search) { say('Open a page first, then use Reader mode', 'error'); return; }
  const rb = $('readerBody'); rb.innerHTML = '<div class="sk" style="width:60%;height:2rem"></div><div class="sk" style="width:100%;height:1rem;margin-top:1rem"></div><div class="sk" style="width:92%;height:1rem;margin-top:.5rem"></div><div class="sk" style="width:80%;height:1rem;margin-top:.5rem"></div>'; setR(); openSheet('readerSheet');
  try {
    const a = await fetchArticle(p.url); const out = document.createElement('div'); cleanInto(a.root, out);
    if (out.textContent.trim().length < 200) throw new Error('short');
    rb.innerHTML = `<h1>${E(a.title)}</h1><div class="src">${E(hostOf(p.url))}</div>`; rb.append(out);
  } catch {
    rb.innerHTML = `<div class="empty"><div class="eic">${ic('reader')}</div><strong>Reader mode can\u2019t read this page here</strong>This site doesn\u2019t allow its text to be read from the preview, or it has no article content. Reader mode works for Wikipedia pages in the preview; the native Android browser has its own reader.</div>`;
  }
}
async function sharePage() {
  const p = pageInfo(); if (!p) return;
  try { if (B2S.native) { await B2S.plugin.share({ title: p.title, url: p.url }); return; } if (navigator.share) { await navigator.share({ title: p.title, url: p.url }); return; } } catch (e) { if (e.name === 'AbortError') return; }
  try { if (B2S.native) await B2S.plugin.clipboardWrite({ text: p.url, label: 'link' }); else await navigator.clipboard.writeText(p.url); say('Link copied'); } catch { void dialog({ title: 'Copy link', ok: 'Done', cancel: 'Close', fields: [{ name: 'u', label: 'Address', value: p.url }] }); }
}
async function savePage() {
  const p = pageInfo(); if (!p) return; const wb = window.__b2wv.body();
  if (p.search) { const t = wb.innerText.trim(); if (!t) { say('Nothing to save yet', 'error'); return; } void saveBlobEntry(`${safeName(p.title)}-results.txt`, new Blob([`${p.title}\n${p.url}\n\n${t}`], { type: 'text/plain' }), p.url); return; }
  void startDownload(p.url, `${safeName(hostOf(p.url))}.html`);
}
function pageMenu() {
  const p = pageInfo(); if (!p) return; const saved = findBm(p.url);
  actions(p.search ? `Search: ${p.title}` : p.title, [
    { label: saved ? 'Edit bookmark' : 'Add bookmark', icon: 'star', run: () => (saved ? bmForm(saved) : bmForm(null, { title: p.search ? p.title : hostOf(p.url), url: p.url })) },
    { label: 'Add to home', icon: 'home', run: () => { if (p.search) { say('Only pages can be added to home. Open a result first.', 'error'); return; } const b = findBm(p.url); if (b) { b.dial = true; bmSave(); say('Added to home'); } else { addBm({ title: hostOf(p.url), url: p.url, dial: true }); say('Added to home'); } } },
    { label: 'Find in page', icon: 'find', run: openFind }, { label: 'Reader mode', icon: 'reader', run: openReader }, { label: 'Share', icon: 'share', run: sharePage },
    { label: p.search ? 'Save results as file' : 'Save page', icon: 'dl', run: savePage },
    { label: 'Copy link', icon: 'link', run: async () => { try { if (B2S.native) await B2S.plugin.clipboardWrite({ text: p.url, label: 'link' }); else await navigator.clipboard.writeText(p.url); say('Link copied'); } catch { say('Couldn\u2019t copy', 'error'); } } },
    { label: 'Open in system browser', icon: 'ext', run: () => window.open(p.url, '_blank', 'noopener') }]);
}
$('wvMore').addEventListener('click', pageMenu);

/* ---------------- first-run tour ---------------- */
const TOUR = [['#omni', 'Search or type an address', 'Type a word to search, or a site name to open it. Add !g, !ddg or !bing to pick an engine for one search.'], ['#engineChip', 'Choose your engine', 'Eight engines are built in. Tap the chip to switch.'],
  ['#b2dial', 'Speed dial', 'Your favourite sites live here. Add them from Bookmarks.'], ['#dockTabs', 'Tabs', 'Switch, close or select tabs, and open a private tab.'], ['#dockMenu', 'Menu', 'Bookmarks, downloads, settings and this tour are all here.']];
const tour = document.createElement('div'); tour.className = 'tour'; tour.id = 'tour'; tour.setAttribute('role', 'dialog'); tour.setAttribute('aria-modal', 'true'); tour.setAttribute('aria-label', 'Tour');
tour.innerHTML = '<div class="ring" id="tRing"></div><div class="tcardx" id="tCard"><h2 id="tH"></h2><p id="tP"></p><div class="row"><div class="dots" id="tDots"></div><button class="skip" id="tSkip">Skip</button><button class="btn" id="tNext">Next</button></div></div>';
document.body.append(tour);
let ti = 0, tprev = null;
function tourShow() {
  const steps = TOUR.filter((s) => { const el = document.querySelector(s[0]); return el && !el.hidden && el.getClientRects().length; });
  const s = steps[ti]; if (!s) { tourEnd(); return; }
  const el = document.querySelector(s[0]); el.scrollIntoView({ block: 'nearest' });
  const r = el.getBoundingClientRect(), pad = 6, ring = $('tRing');
  Object.assign(ring.style, { left: `${r.left - pad}px`, top: `${r.top - pad}px`, width: `${r.width + pad * 2}px`, height: `${r.height + pad * 2}px` });
  $('tH').textContent = s[1]; $('tP').textContent = s[2]; $('tDots').innerHTML = steps.map((_, i) => `<i class="${i === ti ? 'on' : ''}"></i>`).join('');
  $('tNext').textContent = ti === steps.length - 1 ? 'Done' : 'Next';
  const card = $('tCard'); card.style.top = card.style.bottom = ''; if (r.top > innerHeight / 2) card.style.top = `${Math.max(12, r.top - card.offsetHeight - 24)}px`; else card.style.top = `${Math.min(innerHeight - card.offsetHeight - 12, r.bottom + 24)}px`;
  tour._n = steps.length;
}
function startTour() { ti = 0; tprev = document.activeElement; closeAllSheets(); window.__b2wv?.close(); $('url')?.blur(); tour.classList.add('on'); inertTargets().forEach((n) => n.setAttribute('inert', '')); setTimeout(() => { tourShow(); $('tNext').focus(); }, 60); }
function tourEnd() { tour.classList.remove('on'); sset('tourDone', true); if (!inertCount) inertTargets().forEach((n) => n.removeAttribute('inert')); try { tprev?.focus?.(); } catch { /* gone */ } }
$('tNext').addEventListener('click', () => { if (ti >= (tour._n || 1) - 1) tourEnd(); else { ti++; tourShow(); } });
$('tSkip').addEventListener('click', tourEnd);
document.addEventListener('keydown', (e) => { if (!tour.classList.contains('on')) return; if (e.key === 'Escape') { e.stopImmediatePropagation(); e.preventDefault(); tourEnd(); } }, true);
addEventListener('resize', () => { if (tour.classList.contains('on')) tourShow(); });

/* ---------------- init ---------------- */
if (sget().clearOnExit) { void clearBrowsingReal(); }
['engineName', 'engineGrid', 'engineMenu', 'enginePill', 'engineChip'].forEach((id) => { if (!$(id)) { const x = document.createElement('div'); x.id = id; x.hidden = true; document.body.append(x); } });
pump(); renderDial(); counts(); renderEngine();
addEventListener('online', () => { /* queued downloads resume only when started again */ });
if (!sget().tourDone) setTimeout(startTour, 700);
window.b2 = { openSettings, openBookmarks, openDownloads, openTabs, startTour, startDownload, bm: () => bm, dls: () => dls };
})();
