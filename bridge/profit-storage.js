/*
 * ProFit storage: NativeKit native filesystem first, legacy IndexedDB only as a fallback.
 *
 * Native layout (per-app sandbox, see nk-sharded-store.js):
 *   profit/store/meta-a.json | meta-b.json | p/*.json   the data, logs sharded by month
 *   profit/store/migration.json                         where the data came from, once
 * Older layouts read once and migrated:
 *   profit/main.json          v1 single file written by the first native build
 *   IndexedDB ProFitDB/data/main  the original web build
 *
 * Migration is idempotent: it runs only while the native store is empty, writes through the
 * verified commit, reads the result back and compares it, and only then marks the old copy
 * (IndexedDB gets a `migratedToNative` record and keeps its data; the v1 file is deleted).
 * A failure at any step leaves the old copy untouched, so the next launch tries again.
 *
 * Built-in page only (create({ importMiniApp: true })): between 083a495 and the built-in
 * provider, ProFit also ran as an App Browser mini app whose sandbox is
 *   nativekit-app-browser/com.akib.profit/profit/store
 * That copy is merged into profit/store whenever it changed since the last import (union by id
 * for groups and habits, by key for logs, the newer `ts` wins), so no data stays split. The
 * mini-app copy itself is never modified; profit/store/miniapp-import.json records what was taken.
 *
 * Exposed as window.ProFitStorage.create(options); tests load it the same way.
 */
(function (root) {
  'use strict';

  var STORE_DIR = 'profit/store';
  var V1_PATH = 'profit/main.json';
  var MIGRATION_MARKER = STORE_DIR + '/migration.json';
  var LEGACY_DB = { name: 'ProFitDB', store: 'data', key: 'main', marker: 'migratedToNative' };
  var MINI_APP_DIR = 'nativekit-app-browser/com.akib.profit/' + STORE_DIR;
  var IMPORT_MARKER = STORE_DIR + '/miniapp-import.json';
  var SHARD_BY = { logs: 'month' };

  function isPlainObject(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }

  /** Accepts a document only if it looks like ProFit data. */
  function validDocument(value) {
    return isPlainObject(value) && Array.isArray(value.groups) && Array.isArray(value.habits) && isPlainObject(value.logs);
  }

  var ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;
  var COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
  var CLOCK_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  var LOG_KEY_RE = /^[A-Za-z0-9_.-]+_\d{4}-\d{2}-\d{2}$/;
  var HABIT_TYPES = ['check', 'count', 'clock', 'duration'];

  function cleanText(value, max) {
    if (typeof value === 'string') return value.slice(0, max);
    if (typeof value === 'number' && isFinite(value)) return String(value).slice(0, max);
    return '';
  }
  function cleanNumber(value, fallback) {
    var n = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
    return isFinite(n) ? n : fallback;
  }
  function cleanTarget(value, type) {
    if (type === 'clock') return typeof value === 'string' && CLOCK_RE.test(value) ? value : '00:00';
    return cleanNumber(value, 0);
  }
  function cleanDays(value, min, max, fallback) {
    if (!Array.isArray(value)) return fallback.slice();
    var out = [];
    value.forEach(function (d) {
      if (Number.isInteger(d) && d >= min && d <= max && out.indexOf(d) === -1) out.push(d);
    });
    return out;
  }

  /**
   * Schema-sanitizes an untrusted ProFit document (a backup file someone else
   * made, agent-written data) into exactly the shape the page renders: known
   * fields only, strings capped, colors hex-only, types/targets/log values
   * coerced to their enums and numbers. Returns null when the input is not a
   * ProFit document at all. Names/notes stay plain text — the page escapes
   * them at render time; this stops type confusion and CSS/attribute
   * breakouts from ever being stored.
   */
  function sanitizeDocument(value) {
    if (!validDocument(value)) return null;
    var groups = [];
    value.groups.slice(0, 500).forEach(function (g) {
      if (!isPlainObject(g) || typeof g.id !== 'string' || !ID_RE.test(g.id)) return;
      groups.push({
        id: g.id,
        name: cleanText(g.name, 200),
        color: typeof g.color === 'string' && COLOR_RE.test(g.color) ? g.color : '#64748b',
      });
    });
    var habits = [];
    value.habits.slice(0, 2000).forEach(function (h) {
      if (!isPlainObject(h) || typeof h.id !== 'string' || !ID_RE.test(h.id)) return;
      var type = HABIT_TYPES.indexOf(h.type) !== -1 ? h.type : 'check';
      var freq = isPlainObject(h.freq) ? h.freq : {};
      var growth = isPlainObject(h.growth) ? h.growth : {};
      var step = cleanNumber(growth.step, 1);
      habits.push({
        id: h.id,
        groupId: typeof h.groupId === 'string' && ID_RE.test(h.groupId) ? h.groupId : '',
        name: cleanText(h.name, 200),
        type: type,
        minTarget: cleanTarget(h.minTarget, type),
        target: cleanTarget(h.target, type),
        freq: {
          weekDays: cleanDays(freq.weekDays, 0, 6, [0, 1, 2, 3, 4, 5, 6]),
          monthDays: cleanDays(freq.monthDays, 1, 31, []),
        },
        growth: {
          enabled: growth.enabled === true,
          freq: Math.min(365, Math.max(1, Math.round(cleanNumber(growth.freq, 7)))),
          step: step > 0 ? Math.min(step, 1000000) : 1,
          unit: growth.unit === 'perc' ? 'perc' : 'val',
        },
      });
    });
    var logs = {};
    Object.keys(value.logs).slice(0, 200000).forEach(function (key) {
      var log = value.logs[key];
      if (!LOG_KEY_RE.test(key) || !isPlainObject(log)) return;
      var val;
      if (log.val === 'skip') val = 'skip';
      else if (typeof log.val === 'string' && CLOCK_RE.test(log.val)) val = log.val;
      else val = cleanNumber(log.val, 0);
      var entry = { val: val };
      var note = cleanText(log.note, 2000);
      if (note) entry.note = note;
      if (typeof log.ts === 'number' && isFinite(log.ts)) entry.ts = log.ts;
      logs[key] = entry;
    });
    return { groups: groups, habits: habits, logs: logs };
  }

  function errorText(error) { return error && error.message ? error.message : String(error); }

  function clone(value) { return JSON.parse(JSON.stringify(value)); }

  function unionById(base, extra) {
    var out = [];
    var index = {};
    (base || []).forEach(function (item) {
      if (isPlainObject(item) && item.id != null) index[String(item.id)] = out.length;
      out.push(item);
    });
    (extra || []).forEach(function (item) {
      var key = isPlainObject(item) && item.id != null ? String(item.id) : null;
      if (key !== null && Object.prototype.hasOwnProperty.call(index, key)) out[index[key]] = item;
      else { if (key !== null) index[key] = out.length; out.push(item); }
    });
    return out;
  }

  /**
   * Merges two ProFit documents without losing anything: groups and habits by id (`extra` wins
   * when both have the same id), logs by key (the newer `ts` wins, `extra` on a tie), other
   * top-level fields from `base` unless only `extra` has them.
   */
  function mergeDocuments(base, extra) {
    var out = clone(base);
    Object.keys(extra).forEach(function (key) { if (!(key in out)) out[key] = clone(extra[key]); });
    out.groups = clone(unionById(base.groups, extra.groups));
    out.habits = clone(unionById(base.habits, extra.habits));
    var logs = clone(base.logs);
    Object.keys(extra.logs).forEach(function (key) {
      var mine = logs[key];
      var theirs = extra.logs[key];
      var mineTs = isPlainObject(mine) && typeof mine.ts === 'number' ? mine.ts : -Infinity;
      var theirTs = isPlainObject(theirs) && typeof theirs.ts === 'number' ? theirs.ts : -Infinity;
      if (!(key in logs) || theirTs >= mineTs) logs[key] = clone(theirs);
    });
    out.logs = logs;
    return out;
  }

  /**
   * Takes the ProFit mini app's copy (App Browser sandbox) into the built-in store when it
   * changed since the last import. Used by the built-in page on load and by the agent's
   * built-in tool provider before every ProFit tool call, so neither sees split data.
   *   options: { lib, fs (Data-relative), now, store?, base? (already loaded doc or null) }
   * Resolves { status: 'none' | 'same' | 'imported' | 'merged' | 'unchanged' | 'error', data?, error? }.
   * The mini-app copy is only read, never changed.
   */
  function importMiniAppCopy(options) {
    var lib = options.lib || root.NKShardedStore;
    var fs = options.fs;
    var now = options.now || function () { return Date.now(); };
    var store = options.store || lib.createStore({ fs: fs, dir: STORE_DIR, shardBy: SHARD_BY, now: now });
    var source = lib.createStore({ fs: fs, dir: options.fromDir || MINI_APP_DIR, shardBy: SHARD_BY, now: now });
    var sourceData = null;
    var sourceHash = '';
    return Promise.resolve().then(function () { return source.load(); }).then(function (loaded) {
      if (!loaded || (loaded.status !== 'ok' && loaded.status !== 'recovered') || !validDocument(loaded.data)) return { status: 'none' };
      sourceData = loaded.data;
      sourceHash = lib.hash(JSON.stringify(sourceData));
      return Promise.resolve(fs.read(IMPORT_MARKER)).then(function (text) {
        try { return text ? JSON.parse(text) : null; } catch (e) { return null; }
      }, function () { return null; }).then(function (marker) {
        if (marker && marker.sourceHash === sourceHash) return { status: 'same' };
        var base = options.base;
        var baseReady = base !== undefined ? Promise.resolve({ status: base ? 'ok' : 'empty', data: base }) : Promise.resolve(store.load());
        return baseReady.then(function (current) {
          if (current.status === 'corrupt') return { status: 'error', error: 'The built-in ProFit data cannot be read; nothing was imported' };
          var hasBase = (current.status === 'ok' || current.status === 'recovered') && validDocument(current.data);
          if (!hasBase && current.status !== 'empty') return { status: 'error', error: 'The built-in ProFit data has an unexpected shape; nothing was imported' };
          var next = hasBase ? mergeDocuments(current.data, sourceData) : clone(sourceData);
          var changed = !hasBase || JSON.stringify(next) !== JSON.stringify(current.data);
          var write = changed ? Promise.resolve(store.commit(next, { replace: !hasBase })).then(function (result) {
            return result && result.data !== undefined ? result.data : next;
          }) : Promise.resolve(current.data);
          return write.then(function (written) {
            var at = new Date(now()).toISOString();
            return Promise.resolve(fs.write(IMPORT_MARKER, JSON.stringify({ from: MINI_APP_DIR, sourceHash: sourceHash, at: at, mode: !hasBase ? 'copied' : changed ? 'merged' : 'unchanged' }))).catch(function () {}).then(function () {
              return { status: !hasBase ? 'imported' : changed ? 'merged' : 'unchanged', data: written };
            });
          });
        });
      });
    }).catch(function (error) { return { status: 'error', error: errorText(error) }; });
  }

  /** NativeKit filesystem -> nk-sharded-store fs adapter (directory Data, the app's own sandbox). */
  function nativeFs(nk) {
    var fsApi = nk.filesystem;
    function exists(path) {
      return Promise.resolve().then(function () { return fsApi.stat({ path: path, directory: 'Data' }); }).then(function () { return true; }, function () { return false; });
    }
    return {
      read: function (path) {
        return Promise.resolve().then(function () { return fsApi.readFile({ path: path, directory: 'Data', encoding: 'utf8' }); }).then(function (result) {
          return result && typeof result.data === 'string' ? result.data : '';
        }, function (error) {
          return exists(path).then(function (found) { if (found) throw error; return null; });
        });
      },
      write: function (path, text) { return fsApi.writeFile({ path: path, directory: 'Data', data: text, encoding: 'utf8', recursive: true }); },
      remove: function (path) { return fsApi.deleteFile({ path: path, directory: 'Data' }); },
      list: function (path) {
        return Promise.resolve().then(function () { return fsApi.readdir({ path: path, directory: 'Data' }); }).then(function (result) {
          return result && Array.isArray(result.files) ? result.files : [];
        }, function () { return []; });
      },
    };
  }

  /** Browser IndexedDB access for the legacy ProFitDB database. Every failure resolves to null. */
  function browserIdb(indexedDB) {
    function run(mode, action) {
      return new Promise(function (resolve) {
        if (!indexedDB) return resolve(null);
        var req;
        try { req = indexedDB.open(LEGACY_DB.name, 1); } catch (e) { return resolve(null); }
        req.onupgradeneeded = function (e) {
          var d = e.target.result;
          if (!d.objectStoreNames.contains(LEGACY_DB.store)) d.createObjectStore(LEGACY_DB.store);
        };
        req.onerror = function () { resolve(null); };
        req.onsuccess = function (e) {
          var d = e.target.result;
          try {
            var tx = d.transaction([LEGACY_DB.store], mode);
            var result = null;
            var request = action(tx.objectStore(LEGACY_DB.store));
            if (request) request.onsuccess = function () { result = request.result === undefined ? null : request.result; };
            tx.oncomplete = function () { d.close(); resolve(mode === 'readwrite' ? true : result); };
            tx.onerror = function () { d.close(); resolve(null); };
            tx.onabort = function () { d.close(); resolve(null); };
          } catch (err) { d.close(); resolve(null); }
        };
      });
    }
    return {
      get: function () { return run('readonly', function (st) { return st.get(LEGACY_DB.key); }); },
      put: function (value) { return run('readwrite', function (st) { st.put(value, LEGACY_DB.key); }); },
      getMarker: function () { return run('readonly', function (st) { return st.get(LEGACY_DB.marker); }); },
      mark: function (info) { return run('readwrite', function (st) { st.put(info, LEGACY_DB.marker); }); },
    };
  }

  /**
   * options:
   *   nk          NativeKit instance (or null in a plain browser)
   *   idb         legacy adapter { get, put, getMarker, mark } (default: browser IndexedDB)
   *   lib         NKShardedStore (default: global)
   *   getData()   current in-memory document
   *   setData(d)  replace the in-memory document (after a merge with another writer)
   *   onError(message, error), onNotice(message)
   *   now()
   */
  function create(options) {
    options = options || {};
    var lib = options.lib || root.NKShardedStore;
    var idb = options.idb || browserIdb(root.indexedDB);
    var now = options.now || function () { return Date.now(); };
    var onError = options.onError || function () {};
    var onNotice = options.onNotice || function () {};
    var nk = options.nk || null;
    var native = !!(nk && nk.filesystem && lib);
    var fs = native ? nativeFs(nk) : null;
    var store = native ? lib.createStore({ fs: fs, dir: STORE_DIR, shardBy: SHARD_BY, now: now }) : null;
    var loaded = false;
    var chain = Promise.resolve(true);
    var pending = null;
    var pendingReplace = false;
    var lastStatus = 'new';

    function readV1() {
      return fs.read(V1_PATH).then(function (text) {
        if (text == null) return null;
        try {
          var value = JSON.parse(text);
          if (validDocument(value)) return value;
        } catch (e) { /* fall through */ }
        onNotice('An older data file could not be read and was kept as it is.');
        return null;
      }, function () { return null; });
    }

    function migrate() {
      return readV1().then(function (v1) {
        if (v1) return { from: 'native-v1', data: v1 };
        return Promise.resolve(idb.get()).then(function (legacy) {
          return validDocument(legacy) ? { from: 'indexeddb', data: legacy } : null;
        }, function () { return null; });
      }).then(function (source) {
        if (!source) return null;
        return store.commit(source.data, { replace: true }).then(function () {
          return store.load();
        }).then(function (check) {
          if (check.status !== 'ok' || JSON.stringify(check.data) !== JSON.stringify(source.data)) {
            throw new Error('Migrated data did not read back identically');
          }
          var at = new Date(now()).toISOString();
          var marks = [Promise.resolve(fs.write(MIGRATION_MARKER, JSON.stringify({ from: source.from, at: at }))).catch(function () {})];
          if (source.from === 'indexeddb') marks.push(Promise.resolve(idb.mark({ migratedToNative: at })).catch(function () {}));
          if (source.from === 'native-v1') marks.push(Promise.resolve(fs.remove(V1_PATH)).catch(function () {}));
          return Promise.all(marks).then(function () { lastStatus = 'migrated'; return check.data; });
        }, function (error) {
          // The old copy is untouched; show it, and keep trying to write it with the next save.
          onError('Could not move your data to native storage yet: ' + errorText(error), error);
          lastStatus = 'migration-failed';
          return source.data;
        });
      });
    }

    /** Takes in the mini app's copy (built-in page only); see importMiniAppCopy. */
    function withMiniAppImport(data) {
      if (!native || !options.importMiniApp) return data;
      return importMiniAppCopy({ lib: lib, fs: fs, now: now, store: store, base: data === undefined ? null : data }).then(function (result) {
        if (result.status === 'imported') { onNotice('Your ProFit data from the mini app was moved here.'); return result.data; }
        if (result.status === 'merged') { onNotice('Changes from the ProFit mini app were merged into your data.'); return result.data; }
        if (result.status === 'error') onError('Could not take in the ProFit mini app data: ' + result.error, null);
        return data;
      });
    }

    /** Loads the document, or null when there is none (the app then starts from its defaults). */
    function load() {
      return loadOwn().then(function (data) {
        if (lastStatus === 'corrupt' || lastStatus === 'error' || lastStatus === 'invalid') return data;
        return withMiniAppImport(data);
      });
    }

    function loadOwn() {
      if (!native) {
        return Promise.resolve(idb.get()).then(function (value) { loaded = true; lastStatus = 'indexeddb'; return validDocument(value) ? value : null; }, function () { loaded = true; return null; });
      }
      return flush().then(function () { return store.load(); }).then(function (result) {
        loaded = true;
        lastStatus = result.status;
        if (result.status === 'ok' || result.status === 'recovered') {
          if (result.status === 'recovered') onNotice('The newest save was damaged; the previous one was restored.');
          if (validDocument(result.data)) return result.data;
          lastStatus = 'invalid';
          onError('Stored data has an unexpected shape; it was kept and not overwritten until you save.', null);
          return null;
        }
        if (result.status === 'corrupt') onError('Saved data could not be read. The damaged files are kept; new changes are saved separately.', null);
        return migrate();
      }, function (error) {
        loaded = true;
        lastStatus = 'error';
        onError('Could not read saved data: ' + errorText(error), error);
        return null;
      });
    }

    function writeNow(replace) {
      var snapshot = options.getData();
      var snapshotText = JSON.stringify(snapshot);
      if (!native) {
        return Promise.resolve(idb.put(JSON.parse(snapshotText))).then(function (ok) {
          if (!ok) { onError('Save failed (browser storage).', null); return false; }
          return true;
        });
      }
      return store.commit(JSON.parse(snapshotText), { replace: replace }).then(function (result) {
        if (result.merged) {
          // Someone else (the assistant) changed the data meanwhile. Apply their part to what
          // is on screen, keeping any edit made after this snapshot.
          var current = options.getData();
          var next = JSON.stringify(current) === snapshotText ? result.data : lib.merge3(JSON.parse(snapshotText), current, result.data, { logs: 'month' });
          if (options.setData) options.setData(next);
        }
        return true;
      }, function (error) {
        var full = /quota|limit|exceed|space/i.test(errorText(error));
        onError(full ? 'Storage is full: the change is kept on screen but not saved. Export your data and remove old entries.' : 'Save failed: ' + errorText(error), error);
        return false;
      });
    }

    /**
     * Saves the current document. Calls made while a write is waiting share that write
     * (the document is read when the write starts). Resolves true when it is stored.
     * replace: true overwrites changes from other writers (import).
     */
    function save(saveOptions) {
      if (saveOptions && saveOptions.replace) pendingReplace = true;
      if (!loaded) return Promise.resolve(false);
      if (pending) return pending;
      pending = chain.then(function () {
        pending = null;
        var replace = pendingReplace;
        pendingReplace = false;
        return writeNow(replace);
      }).catch(function (error) { onError('Save failed: ' + errorText(error), error); return false; });
      chain = pending;
      return pending;
    }

    /** Resolves once every save requested so far has finished. */
    function flush() { return (pending || chain).then(function () { return true; }, function () { return true; }); }

    return {
      native: native,
      load: load,
      save: save,
      flush: flush,
      get status() { return lastStatus; },
    };
  }

  root.ProFitStorage = { create: create, validDocument: validDocument, sanitizeDocument: sanitizeDocument, mergeDocuments: mergeDocuments, importMiniAppCopy: importMiniAppCopy, MINI_APP_DIR: MINI_APP_DIR, IMPORT_MARKER: IMPORT_MARKER, nativeFs: nativeFs, browserIdb: browserIdb, STORE_DIR: STORE_DIR, V1_PATH: V1_PATH, LEGACY_DB: LEGACY_DB };
})(typeof globalThis !== 'undefined' ? globalThis : this);
