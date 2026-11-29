/* Browser storage layer.
   Inside the Android app everything is stored natively in SQLite (NativeKitBrowserData plugin):
   history/recent searches, bookmarks + folders, downloads, open tabs in real tables, settings in a key/value table.
   Only in a plain browser preview does it fall back to localStorage. Reads are synchronous from an in-memory copy that is
   hydrated before any page script runs; writes go to SQLite (debounced, flushed when the page hides).
   One-time migration: old localStorage data (and IndexedDB download files) is moved into native storage and then deleted. */
(() => {
'use strict';
const cap = window.Capacitor;
const plugin = (cap && cap.isNativePlatform && cap.isNativePlatform() && cap.Plugins && cap.Plugins.NativeKitBrowserData) || null;
const cache = new Map(); // key -> JSON string
const META = 'b2.tabs.v2.meta';
const MIGRATED = 'b2.migrated.v1';

/* keys that live in SQL tables: key -> { toRows, fromRows } (tables written as one unit per key) */
const MAPPED = {
  'myapp.browser.searches.v1': { tables: ['searches'],
    to: (v) => ({ searches: (Array.isArray(v) ? v : []).filter((q) => typeof q === 'string' && q).map((q) => ({ q, ts: Date.now() })) }),
    from: (t) => t.searches.map((r) => r.q) },
  'myapp.browser.recents.v1': { tables: ['recents'], to: (v) => ({ recents: Array.isArray(v) ? v : [] }), from: (t) => t.recents },
  'b2.bookmarks.v1': { tables: ['folders', 'bookmarks'], to: (v) => ({ folders: (v && v.folders) || [], bookmarks: (v && v.items) || [] }), from: (t) => ({ items: t.bookmarks, folders: t.folders }) },
  'b2.downloads.v1': { tables: ['downloads'], to: (v) => ({ downloads: Array.isArray(v) ? v : [] }), from: (t) => t.downloads },
  'b2.tabs.v2': { tables: ['tabs'], to: (v) => ({ tabs: ((v && v.tabs) || []).filter((t) => !t.priv) }), from: null }, // meta handled below
};
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };

let chain = Promise.resolve();
const dirty = new Set();
let timer = 0;
const enqueue = (fn) => { chain = chain.then(fn).catch((e) => { console.warn('[b2 store]', e && e.message ? e.message : e); }); return chain; };

function persistKey(key) {
  const val = cache.get(key);
  const m = MAPPED[key];
  if (m) {
    const obj = val === undefined ? null : parse(val);
    const rows = m.to(obj);
    const jobs = m.tables.map((t) => plugin.syncTable({ table: t, rows: rows[t] || [] }));
    if (key === 'b2.tabs.v2') {
      const meta = obj ? { activeId: obj.activeId, view: obj.view, priv: false } : null;
      jobs.push(meta ? plugin.kvSet({ key: META, value: JSON.stringify(meta) }) : plugin.kvRemove({ key: META }));
    }
    return Promise.all(jobs);
  }
  return val === undefined ? plugin.kvRemove({ key }) : plugin.kvSet({ key, value: val });
}

function schedule(key) {
  dirty.add(key);
  clearTimeout(timer);
  timer = setTimeout(flush, 120);
}

/** Resolves when every pending write is committed to SQLite. */
function flush() {
  clearTimeout(timer);
  const keys = [...dirty]; dirty.clear();
  keys.forEach((k) => enqueue(() => persistKey(k)));
  return chain;
}

const B2S = {
  native: !!plugin,
  plugin,
  getItem(key) {
    if (!plugin) { try { return localStorage.getItem(key); } catch { return null; } }
    return cache.has(key) ? cache.get(key) : null;
  },
  setItem(key, value) {
    if (!plugin) { try { localStorage.setItem(key, value); } catch { /* quota */ } return; }
    cache.set(key, String(value)); schedule(key);
  },
  removeItem(key) {
    if (!plugin) { try { localStorage.removeItem(key); } catch { /* none */ } return; }
    cache.delete(key); schedule(key);
  },
  flush: () => (plugin ? flush() : Promise.resolve()),
  /** Native haptic tick, honouring the Settings toggle. Silent in a plain browser. */
  haptic(kind) {
    if (!plugin) return;
    const s = parse(cache.get('b2.settings.v2') || 'null');
    if (s && s.haptics === false) return;
    plugin.haptic({ kind: kind || 'tick' }).catch(() => {});
  },
};

async function blobToBase64(blob) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });
}

async function migrate() {
  const found = [];
  try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && (k.startsWith('myapp.browser.') || k.startsWith('b2.'))) found.push(k); } } catch { /* no localStorage */ }
  for (const k of found) { const v = localStorage.getItem(k); if (v !== null && !cache.has(k)) { cache.set(k, v); dirty.add(k); } }
  /* download files that only exist in IndexedDB become real files */
  const dl = parse(cache.get('b2.downloads.v1') || 'null');
  if (Array.isArray(dl) && window.indexedDB) {
    for (const d of dl) {
      if (d.status !== 'done' || d.path) continue;
      try {
        const blob = await new Promise((res, rej) => { const o = indexedDB.open('b2files', 1); o.onupgradeneeded = () => o.result.createObjectStore('f'); o.onerror = () => rej(o.error);
          o.onsuccess = () => { const q = o.result.transaction('f').objectStore('f').get(d.id); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }; });
        if (blob) { const r = await plugin.saveFile({ name: d.name, base64: await blobToBase64(blob), mime: d.mime || blob.type, location: 'app' }); d.path = r.path; }
        else { d.status = 'error'; d.err = 'The saved file is no longer available'; }
      } catch { d.status = 'error'; d.err = 'The saved file could not be moved'; }
    }
    cache.set('b2.downloads.v1', JSON.stringify(dl)); dirty.add('b2.downloads.v1');
  }
  cache.set(MIGRATED, '1'); dirty.add(MIGRATED);
  await flush();
  /* only after native commit succeeded: delete the old copies */
  for (const k of found) { try { localStorage.removeItem(k); } catch { /* ignore */ } }
  try { if (window.indexedDB) indexedDB.deleteDatabase('b2files'); } catch { /* ignore */ }
}

async function hydrate() {
  const data = await plugin.hydrate();
  for (const [k, v] of Object.entries(data.kv || {})) cache.set(k, v);
  const t = data.tables || {};
  for (const [key, m] of Object.entries(MAPPED)) {
    if (key === 'b2.tabs.v2') {
      const meta = parse(cache.get(META) || 'null');
      if (meta && (t.tabs || []).length) cache.set(key, JSON.stringify({ tabs: t.tabs, activeId: meta.activeId, view: meta.view, priv: false }));
      continue;
    }
    const any = m.tables.some((n) => (t[n] || []).length);
    if (any) cache.set(key, JSON.stringify(m.from(t)));
    else cache.delete(key);
  }
  if (!cache.has(MIGRATED)) await migrate();
  window.addEventListener('pagehide', () => { void flush(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') void flush(); });
}

B2S.ready = (plugin ? hydrate() : Promise.resolve()).catch((e) => { console.warn('[b2 store] hydrate failed, using in-memory only', e); });
window.B2S = B2S;

/* Run the page scripts only after storage is hydrated (they read storage synchronously while starting). */
async function boot() {
  await B2S.ready;
  for (const old of document.querySelectorAll('script[type="text/b2-deferred"]')) {
    await new Promise((res) => {
      const s = document.createElement('script');
      if (old.src) { s.src = old.getAttribute('src'); s.onload = res; s.onerror = res; }
      else s.textContent = old.textContent;
      old.replaceWith(s);
      if (!old.src) res();
    });
  }
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
