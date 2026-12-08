/**
 * Per-app structured data ("appData"): the host-owned, native-backed storage a mini app or a
 * built-in app keeps its records in. It replaces IndexedDB inside the app WebView so that:
 *
 *   - the data lives in native SQLite (Android / iOS, through the host SQLite plugin), not in a
 *     WebView profile that is wiped with the app process or the WebView cache;
 *   - the host can read and write it on the app's behalf (direct tools, see
 *     bridge/mini-app-tools.ts) without opening the app;
 *   - every app sees only its own namespace. The namespace is the app id, fixed by the host
 *     (the session's app or the built-in app's id), never supplied by the app.
 *
 * Model: namespace (app id) -> collection -> key -> JSON value. Collections mirror IndexedDB
 * object stores, so a page that used `db.transaction('data').objectStore('data').put(v, k)`
 * becomes `appData.put('data', k, v)`.
 *
 * Backends: SQLite (native builds), IndexedDB (web / dev builds, host origin only) and memory
 * (tests). All three are interchangeable behind AppDataBackend.
 */

export type AppDataRow = { key: string; value: unknown; updatedAt: number };
export type AppDataChange = {
  appId: string;
  collection: string;
  keys: string[];
  /** Who wrote: the app itself, the host on its behalf (a tool), or a clear. */
  source: 'app' | 'host';
  op: 'put' | 'delete' | 'clear';
  /** For host writes: who asked ("agent", or the calling app id). */
  caller?: string;
  tool?: string;
};

export type AppDataLimits = {
  /** Largest single value, as UTF-8 JSON. */
  maxValueBytes: number;
  /** Total stored bytes per app (keys + values). */
  maxBytesPerApp: number;
  /** Rows returned by one list / query call at most. */
  maxListRows: number;
};

export const DEFAULT_APP_DATA_LIMITS: AppDataLimits = Object.freeze({
  maxValueBytes: 16 * 1024 * 1024,
  maxBytesPerApp: 128 * 1024 * 1024,
  maxListRows: 1000,
});

export interface AppDataBackend {
  get(ns: string, collection: string, key: string): Promise<string | undefined>;
  put(ns: string, collection: string, key: string, json: string, updatedAt: number): Promise<void>;
  delete(ns: string, collection: string, key: string): Promise<boolean>;
  list(ns: string, collection: string, options: { prefix?: string; limit: number; offset: number }): Promise<Array<{ key: string; json: string; updatedAt: number }>>;
  count(ns: string, collection: string, prefix?: string): Promise<number>;
  clear(ns: string, collection?: string): Promise<number>;
  collections(ns: string): Promise<string[]>;
  bytes(ns: string): Promise<number>;
}

const encoder = new TextEncoder();
const COLLECTION_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const NS_RE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+$/;

export class AppDataError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.name = 'AppDataError'; this.code = code; }
}

export function checkCollection(value: unknown): string {
  const collection = String(value ?? '');
  if (!COLLECTION_RE.test(collection)) throw new AppDataError('INVALID_COLLECTION', 'Collection name must be 1-64 letters, numbers, dots, underscores or hyphens');
  return collection;
}

export function checkKey(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value);
  if (typeof value !== 'string' || value.length < 1 || value.length > 512 || /[\0]/.test(value)) throw new AppDataError('INVALID_KEY', 'Record key must be a string or number of 1-512 characters');
  return value;
}

function checkNamespace(value: unknown): string {
  const ns = String(value ?? '');
  if (!NS_RE.test(ns) || ns.length > 120) throw new AppDataError('INVALID_APP', 'Invalid app id for app data');
  return ns;
}

function toJson(value: unknown, limits: AppDataLimits): string {
  if (value === undefined) throw new AppDataError('INVALID_VALUE', 'Value must not be undefined');
  let json: string;
  try { json = JSON.stringify(value); } catch { throw new AppDataError('INVALID_VALUE', 'Value must be JSON-serializable'); }
  if (json === undefined) throw new AppDataError('INVALID_VALUE', 'Value must be JSON-serializable');
  if (encoder.encode(json).length > limits.maxValueBytes) throw new AppDataError('VALUE_TOO_LARGE', `Value exceeds ${limits.maxValueBytes} bytes`);
  return json;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

/** Equality filter on top-level fields of object values; `$in` / `$gte` / `$lte` / `$prefix` for a few useful extras. */
export function matchesWhere(value: unknown, where: Record<string, unknown> | undefined): boolean {
  if (!where || typeof where !== 'object') return true;
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  for (const [field, condition] of Object.entries(where)) {
    const actual = record[field];
    if (condition && typeof condition === 'object' && !Array.isArray(condition)) {
      const ops = condition as Record<string, unknown>;
      if ('$in' in ops && !(Array.isArray(ops.$in) && ops.$in.some((item) => item === actual))) return false;
      if ('$ne' in ops && actual === ops.$ne) return false;
      if ('$gte' in ops && !((actual as any) >= (ops.$gte as any))) return false;
      if ('$lte' in ops && !((actual as any) <= (ops.$lte as any))) return false;
      if ('$prefix' in ops && !(typeof actual === 'string' && actual.startsWith(String(ops.$prefix)))) return false;
      if ('$exists' in ops && (actual !== undefined) !== !!ops.$exists) return false;
    } else if (actual !== condition) {
      return false;
    }
  }
  return true;
}

export type AppDataHandle = ReturnType<ReturnType<typeof createAppDataStore>['forApp']>;

export function createAppDataStore(options: {
  backend: AppDataBackend;
  limits?: Partial<AppDataLimits>;
  onChange?: (change: AppDataChange) => void;
  now?: () => number;
}) {
  const limits: AppDataLimits = { ...DEFAULT_APP_DATA_LIMITS, ...(options.limits ?? {}) };
  const backend = options.backend;
  const now = options.now ?? (() => Date.now());
  // One write queue per namespace: read-modify-write tools and the app never interleave.
  const queues = new Map<string, Promise<unknown>>();
  function serial<T>(ns: string, action: () => Promise<T>): Promise<T> {
    const previous = queues.get(ns) ?? Promise.resolve();
    const next = previous.then(action, action);
    queues.set(ns, next.then(() => undefined, () => undefined));
    return next;
  }
  function emit(change: AppDataChange): void {
    try { options.onChange?.(change); } catch { /* listeners never break a write */ }
  }

  function forApp(appId: string, writer: { source: 'app' | 'host'; caller?: string; tool?: string } = { source: 'app' }) {
    const ns = checkNamespace(appId);
    const changed = (collection: string, keys: string[], op: AppDataChange['op']) =>
      emit({ appId: ns, collection, keys, op, source: writer.source, ...(writer.caller ? { caller: writer.caller } : {}), ...(writer.tool ? { tool: writer.tool } : {}) });

    async function ensureQuota(extraBytes: number): Promise<void> {
      if (extraBytes <= 0) return;
      const used = await backend.bytes(ns);
      if (used + extraBytes > limits.maxBytesPerApp) throw new AppDataError('QUOTA_EXCEEDED', `App data is limited to ${limits.maxBytesPerApp} bytes per app`);
    }

    const handle = {
      appId: ns,
      async get(collection: unknown, key: unknown): Promise<unknown> {
        const json = await backend.get(ns, checkCollection(collection), checkKey(key));
        return json === undefined ? undefined : JSON.parse(json);
      },
      async getMany(collection: unknown, keys: unknown): Promise<Record<string, unknown>> {
        const coll = checkCollection(collection);
        if (!Array.isArray(keys) || keys.length > limits.maxListRows) throw new AppDataError('INVALID_KEY', `keys must be an array of at most ${limits.maxListRows} keys`);
        const out: Record<string, unknown> = {};
        for (const key of keys) {
          const checked = checkKey(key);
          const json = await backend.get(ns, coll, checked);
          if (json !== undefined) out[checked] = JSON.parse(json);
        }
        return out;
      },
      put(collection: unknown, key: unknown, value: unknown): Promise<{ key: string }> {
        const coll = checkCollection(collection); const checked = checkKey(key); const json = toJson(value, limits);
        return serial(ns, async () => {
          const previous = await backend.get(ns, coll, checked);
          await ensureQuota(encoder.encode(json).length - (previous === undefined ? -encoder.encode(checked).length : encoder.encode(previous).length));
          await backend.put(ns, coll, checked, json, now());
          changed(coll, [checked], 'put');
          return { key: checked };
        });
      },
      /** Shallow-merges an object into the stored object (creates it when missing). */
      patch(collection: unknown, key: unknown, partial: unknown): Promise<{ key: string; value: unknown }> {
        const coll = checkCollection(collection); const checked = checkKey(key);
        if (!partial || typeof partial !== 'object' || Array.isArray(partial)) throw new AppDataError('INVALID_VALUE', 'patch needs an object');
        return serial(ns, async () => {
          const previous = await backend.get(ns, coll, checked);
          const base = previous === undefined ? {} : JSON.parse(previous);
          if (!base || typeof base !== 'object' || Array.isArray(base)) throw new AppDataError('INVALID_VALUE', 'The stored value is not an object');
          const merged = { ...base, ...(partial as Record<string, unknown>) };
          const json = toJson(merged, limits);
          await ensureQuota(encoder.encode(json).length - (previous === undefined ? -encoder.encode(checked).length : encoder.encode(previous).length));
          await backend.put(ns, coll, checked, json, now());
          changed(coll, [checked], 'put');
          return { key: checked, value: merged };
        });
      },
      /** Atomic read-modify-write inside the namespace queue. `update` returns the new value, or undefined to delete. */
      update(collection: unknown, key: unknown, update: (current: unknown) => unknown | Promise<unknown>): Promise<unknown> {
        const coll = checkCollection(collection); const checked = checkKey(key);
        return serial(ns, async () => {
          const previous = await backend.get(ns, coll, checked);
          const next = await update(previous === undefined ? undefined : JSON.parse(previous));
          if (next === undefined) {
            if (previous !== undefined) { await backend.delete(ns, coll, checked); changed(coll, [checked], 'delete'); }
            return undefined;
          }
          const json = toJson(next, limits);
          await ensureQuota(encoder.encode(json).length - (previous === undefined ? -encoder.encode(checked).length : encoder.encode(previous).length));
          await backend.put(ns, coll, checked, json, now());
          changed(coll, [checked], 'put');
          return next;
        });
      },
      delete(collection: unknown, key: unknown): Promise<{ deleted: boolean }> {
        const coll = checkCollection(collection); const checked = checkKey(key);
        return serial(ns, async () => {
          const deleted = await backend.delete(ns, coll, checked);
          if (deleted) changed(coll, [checked], 'delete');
          return { deleted };
        });
      },
      /** Writes several records in one queued step: [{ op: 'put', key, value } | { op: 'delete', key }]. */
      bulk(collection: unknown, operations: unknown): Promise<{ put: number; deleted: number }> {
        const coll = checkCollection(collection);
        if (!Array.isArray(operations) || operations.length > limits.maxListRows) throw new AppDataError('INVALID_VALUE', `bulk takes at most ${limits.maxListRows} operations`);
        const checked = operations.map((operation: any) => {
          if (operation?.op === 'delete') return { op: 'delete' as const, key: checkKey(operation.key) };
          if (operation?.op === 'put') return { op: 'put' as const, key: checkKey(operation.key), json: toJson(operation.value, limits) };
          throw new AppDataError('INVALID_VALUE', 'bulk operations are { op: "put", key, value } or { op: "delete", key }');
        });
        return serial(ns, async () => {
          await ensureQuota(checked.reduce((sum, item) => sum + (item.op === 'put' ? encoder.encode(item.json).length + encoder.encode(item.key).length : 0), 0));
          let put = 0; let deleted = 0; const keys: string[] = [];
          for (const item of checked) {
            if (item.op === 'put') { await backend.put(ns, coll, item.key, item.json, now()); put += 1; keys.push(item.key); }
            else if (await backend.delete(ns, coll, item.key)) { deleted += 1; keys.push(item.key); }
          }
          if (keys.length) changed(coll, keys, put ? 'put' : 'delete');
          return { put, deleted };
        });
      },
      async list(collection: unknown, listOptions: { prefix?: unknown; limit?: unknown; offset?: unknown } = {}): Promise<AppDataRow[]> {
        const coll = checkCollection(collection);
        const prefix = listOptions?.prefix == null ? undefined : String(listOptions.prefix).slice(0, 512);
        const rows = await backend.list(ns, coll, { prefix, limit: clampInt(listOptions?.limit, 1, limits.maxListRows, limits.maxListRows), offset: clampInt(listOptions?.offset, 0, Number.MAX_SAFE_INTEGER, 0) });
        return rows.map((row) => ({ key: row.key, value: JSON.parse(row.json), updatedAt: row.updatedAt }));
      },
      async keys(collection: unknown, listOptions: { prefix?: unknown; limit?: unknown; offset?: unknown } = {}): Promise<string[]> {
        return (await handle.list(collection, listOptions)).map((row) => row.key);
      },
      /** Filters object values by top-level fields (see matchesWhere). Scans the collection. */
      async query(collection: unknown, queryOptions: { where?: Record<string, unknown>; prefix?: unknown; limit?: unknown; offset?: unknown } = {}): Promise<AppDataRow[]> {
        const coll = checkCollection(collection);
        const limit = clampInt(queryOptions?.limit, 1, limits.maxListRows, limits.maxListRows);
        let skip = clampInt(queryOptions?.offset, 0, Number.MAX_SAFE_INTEGER, 0);
        const prefix = queryOptions?.prefix == null ? undefined : String(queryOptions.prefix).slice(0, 512);
        const out: AppDataRow[] = [];
        for (let offset = 0; out.length < limit; offset += 500) {
          const page = await backend.list(ns, coll, { prefix, limit: 500, offset });
          for (const row of page) {
            const value = JSON.parse(row.json);
            if (!matchesWhere(value, queryOptions?.where)) continue;
            if (skip > 0) { skip -= 1; continue; }
            out.push({ key: row.key, value, updatedAt: row.updatedAt });
            if (out.length >= limit) break;
          }
          if (page.length < 500) break;
        }
        return out;
      },
      count(collection: unknown, countOptions: { prefix?: unknown } = {}): Promise<number> {
        return backend.count(ns, checkCollection(collection), countOptions?.prefix == null ? undefined : String(countOptions.prefix));
      },
      clear(collection?: unknown): Promise<{ deleted: number }> {
        const coll = collection == null ? undefined : checkCollection(collection);
        return serial(ns, async () => {
          const deleted = await backend.clear(ns, coll);
          if (deleted) changed(coll ?? '*', [], 'clear');
          return { deleted };
        });
      },
      collections(): Promise<string[]> { return backend.collections(ns); },
      async usage(): Promise<{ bytes: number; limit: number }> { return { bytes: await backend.bytes(ns), limit: limits.maxBytesPerApp }; },
    };
    return handle;
  }

  return {
    limits,
    forApp,
    /** Removes everything an app stored (uninstall). */
    removeApp: (appId: string) => serial(checkNamespace(appId), () => backend.clear(checkNamespace(appId))),
  };
}

// ---------------------------------------------------------------------------
// Backends
// ---------------------------------------------------------------------------

export function createMemoryAppDataBackend(): AppDataBackend {
  const rows = new Map<string, { ns: string; collection: string; key: string; json: string; updatedAt: number }>();
  const id = (ns: string, collection: string, key: string) => `${ns}\u0000${collection}\u0000${key}`;
  const sorted = (ns: string, collection: string, prefix?: string) => Array.from(rows.values())
    .filter((row) => row.ns === ns && row.collection === collection && (!prefix || row.key.startsWith(prefix)))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return {
    async get(ns, collection, key) { return rows.get(id(ns, collection, key))?.json; },
    async put(ns, collection, key, json, updatedAt) { rows.set(id(ns, collection, key), { ns, collection, key, json, updatedAt }); },
    async delete(ns, collection, key) { return rows.delete(id(ns, collection, key)); },
    async list(ns, collection, options) { return sorted(ns, collection, options.prefix).slice(options.offset, options.offset + options.limit).map(({ key, json, updatedAt }) => ({ key, json, updatedAt })); },
    async count(ns, collection, prefix) { return sorted(ns, collection, prefix).length; },
    async clear(ns, collection) {
      let deleted = 0;
      for (const [key, row] of Array.from(rows.entries())) if (row.ns === ns && (collection === undefined || row.collection === collection)) { rows.delete(key); deleted += 1; }
      return deleted;
    },
    async collections(ns) { return Array.from(new Set(Array.from(rows.values()).filter((row) => row.ns === ns).map((row) => row.collection))).sort(); },
    async bytes(ns) { let total = 0; for (const row of rows.values()) if (row.ns === ns) total += encoder.encode(row.json).length + encoder.encode(row.key).length; return total; },
  };
}

type SqliteLike = {
  execute(name: string, statements: string, transaction?: boolean): Promise<unknown>;
  run(name: string, statement: string, values?: unknown[], transaction?: boolean): Promise<any>;
  query(name: string, statement: string, values?: unknown[]): Promise<any>;
};

/** Host-only database. Mini-app SQLite names are always `nk_<b64>_<b64>`, so no app can open it. */
export const APP_DATA_SQLITE_DATABASE = 'nkappdata';

export function createSqliteAppDataBackend(sqlite: SqliteLike, database = APP_DATA_SQLITE_DATABASE): AppDataBackend {
  let ready: Promise<unknown> | undefined;
  const init = () => (ready ??= sqlite.execute(database, [
    'CREATE TABLE IF NOT EXISTS app_data (ns TEXT NOT NULL, coll TEXT NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (ns, coll, k));',
  ].join('\n'), true).catch((error) => { ready = undefined; throw error; }));
  const values = (result: any): any[] => Array.isArray(result?.values) ? result.values : [];
  const prefixClause = (prefix?: string) => prefix ? ' AND substr(k, 1, ?) = ?' : '';
  const prefixArgs = (prefix?: string) => prefix ? [prefix.length, prefix] : [];
  return {
    async get(ns, collection, key) {
      await init();
      const row = values(await sqlite.query(database, 'SELECT v FROM app_data WHERE ns = ? AND coll = ? AND k = ?', [ns, collection, key]))[0];
      return row ? String(row.v) : undefined;
    },
    async put(ns, collection, key, json, updatedAt) {
      await init();
      await sqlite.run(database, 'INSERT INTO app_data (ns, coll, k, v, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(ns, coll, k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at', [ns, collection, key, json, updatedAt], true);
    },
    async delete(ns, collection, key) {
      await init();
      const result = await sqlite.run(database, 'DELETE FROM app_data WHERE ns = ? AND coll = ? AND k = ?', [ns, collection, key], true);
      return Number(result?.changes?.changes ?? result?.changes ?? 0) > 0;
    },
    async list(ns, collection, options) {
      await init();
      return values(await sqlite.query(database, `SELECT k, v, updated_at FROM app_data WHERE ns = ? AND coll = ?${prefixClause(options.prefix)} ORDER BY k LIMIT ? OFFSET ?`, [ns, collection, ...prefixArgs(options.prefix), options.limit, options.offset]))
        .map((row) => ({ key: String(row.k), json: String(row.v), updatedAt: Number(row.updated_at) || 0 }));
    },
    async count(ns, collection, prefix) {
      await init();
      return Number(values(await sqlite.query(database, `SELECT COUNT(*) AS n FROM app_data WHERE ns = ? AND coll = ?${prefixClause(prefix)}`, [ns, collection, ...prefixArgs(prefix)]))[0]?.n ?? 0);
    },
    async clear(ns, collection) {
      await init();
      const where = collection === undefined ? 'ns = ?' : 'ns = ? AND coll = ?';
      const args = collection === undefined ? [ns] : [ns, collection];
      const count = Number(values(await sqlite.query(database, `SELECT COUNT(*) AS n FROM app_data WHERE ${where}`, args))[0]?.n ?? 0);
      await sqlite.run(database, `DELETE FROM app_data WHERE ${where}`, args, true);
      return count;
    },
    async collections(ns) {
      await init();
      return values(await sqlite.query(database, 'SELECT DISTINCT coll FROM app_data WHERE ns = ? ORDER BY coll', [ns])).map((row) => String(row.coll));
    },
    async bytes(ns) {
      await init();
      return Number(values(await sqlite.query(database, 'SELECT COALESCE(SUM(length(CAST(v AS BLOB)) + length(CAST(k AS BLOB))), 0) AS n FROM app_data WHERE ns = ?', [ns]))[0]?.n ?? 0);
    },
  };
}

/** Web / dev builds (no native SQLite): one host-origin IndexedDB database. */
export function createIndexedDbAppDataBackend(factory: IDBFactory = globalThis.indexedDB, name = 'nativekit-app-data'): AppDataBackend {
  let opened: Promise<IDBDatabase> | undefined;
  const open = () => (opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(name, 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore('records', { keyPath: ['ns', 'coll', 'k'] });
      store.createIndex('ns', 'ns');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { opened = undefined; reject(request.error); };
  }));
  const tx = async <T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T> | void, collect?: (store: IDBObjectStore, done: (value: T) => void) => void): Promise<T> => {
    const db = await open();
    return new Promise<T>((resolve, reject) => {
      const transaction = db.transaction('records', mode);
      const store = transaction.objectStore('records');
      let result: T;
      if (collect) collect(store, (value) => { result = value; });
      else { const request = run(store); if (request) request.onsuccess = () => { result = request.result; }; }
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  };
  const rowsFor = (ns: string) => tx<any[]>('readonly', (store) => store.index('ns').getAll(IDBKeyRange.only(ns)) as IDBRequest<any[]>);
  const sortedRows = async (ns: string, collection: string, prefix?: string) => (await rowsFor(ns))
    .filter((row) => row.coll === collection && (!prefix || String(row.k).startsWith(prefix)))
    .sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
  return {
    async get(ns, collection, key) { const row = await tx<any>('readonly', (store) => store.get([ns, collection, key])); return row ? String(row.v) : undefined; },
    async put(ns, collection, key, json, updatedAt) { await tx('readwrite', (store) => store.put({ ns, coll: collection, k: key, v: json, updatedAt })); },
    async delete(ns, collection, key) {
      const existing = await tx<any>('readonly', (store) => store.get([ns, collection, key]));
      if (!existing) return false;
      await tx('readwrite', (store) => store.delete([ns, collection, key]));
      return true;
    },
    async list(ns, collection, options) { return (await sortedRows(ns, collection, options.prefix)).slice(options.offset, options.offset + options.limit).map((row) => ({ key: String(row.k), json: String(row.v), updatedAt: Number(row.updatedAt) || 0 })); },
    async count(ns, collection, prefix) { return (await sortedRows(ns, collection, prefix)).length; },
    async clear(ns, collection) {
      const rows = (await rowsFor(ns)).filter((row) => collection === undefined || row.coll === collection);
      if (rows.length) await tx('readwrite', (store) => { for (const row of rows) store.delete([row.ns, row.coll, row.k]); });
      return rows.length;
    },
    async collections(ns) { return Array.from(new Set((await rowsFor(ns)).map((row) => String(row.coll)))).sort(); },
    async bytes(ns) { return (await rowsFor(ns)).reduce((sum, row) => sum + encoder.encode(String(row.v)).length + encoder.encode(String(row.k)).length, 0); },
  };
}
