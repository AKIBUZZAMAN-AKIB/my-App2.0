/*
 * Tiny IndexedDB helper shared by the Code Runner page code and its workers.
 *
 * One database, two stores:
 *   files  key = absolute path  value = { path, kind: 'file' | 'dir', data?: Uint8Array, mtime }
 *   cache  key = URL            value = { url, type, data: ArrayBuffer, at }
 *
 * `cache` keeps what the runtimes download (Pyodide core + wheels, esm.sh modules),
 * so a package installed once keeps working offline. Works in windows and workers.
 */
const DB_NAME = 'nk-code-runner';
const DB_VERSION = 1;
let dbPromise = null;

export function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('IndexedDB is not available')); return; }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'path' });
      if (!db.objectStoreNames.contains('cache')) db.createObjectStore('cache', { keyPath: 'url' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  dbPromise.catch(() => { dbPromise = null; });
  return dbPromise;
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export async function getAll(store) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(store, 'readonly').objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export async function get(store, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(store, 'readonly').objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Applies puts and deletes in one transaction. */
export async function batch(store, puts = [], deletes = []) {
  if (!puts.length && !deletes.length) return;
  const db = await openDb();
  const tx = db.transaction(store, 'readwrite');
  const os = tx.objectStore(store);
  for (const value of puts) os.put(value);
  for (const key of deletes) os.delete(key);
  await done(tx);
}

export async function clear(store) {
  const db = await openDb();
  const tx = db.transaction(store, 'readwrite');
  tx.objectStore(store).clear();
  await done(tx);
}

const CONTENT_TYPES = {
  wasm: 'application/wasm', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json',
  whl: 'application/zip', zip: 'application/zip', tar: 'application/x-tar', html: 'text/html',
};

function typeFor(url, fallback) {
  const ext = String(url).split('?')[0].split('.').pop().toLowerCase();
  return CONTENT_TYPES[ext] || fallback || 'application/octet-stream';
}

/**
 * fetch() through the offline cache: a hit is served from IndexedDB, a miss is
 * fetched and stored. Only GETs of immutable, versioned URLs should come here.
 */
export async function cachedFetch(url, { fetchImpl = fetch } = {}) {
  const key = String(url);
  try {
    const hit = await get('cache', key);
    if (hit && hit.data) {
      return new Response(hit.data, { status: 200, headers: { 'content-type': hit.type || typeFor(key) } });
    }
  } catch { /* no IDB: go to the network */ }
  const response = await fetchImpl(key);
  if (!response.ok) return response;
  const data = await response.arrayBuffer();
  const type = typeFor(key, response.headers.get('content-type'));
  try { await batch('cache', [{ url: key, type, data, at: Date.now() }]); } catch { /* quota: still answer */ }
  return new Response(data, { status: 200, headers: { 'content-type': type } });
}

export async function cacheStats() {
  const all = await getAll('cache').catch(() => []);
  let bytes = 0;
  for (const item of all) bytes += item.data ? item.data.byteLength : 0;
  return { entries: all.length, bytes };
}
