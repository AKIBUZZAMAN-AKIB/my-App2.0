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
 * Exposed as window.ProFitStorage.create(options); tests load it the same way.
 */
(function (root) {
  'use strict';

  var STORE_DIR = 'profit/store';
  var V1_PATH = 'profit/main.json';
  var MIGRATION_MARKER = STORE_DIR + '/migration.json';
  var LEGACY_DB = { name: 'ProFitDB', store: 'data', key: 'main', marker: 'migratedToNative' };

  function isPlainObject(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }

  /** Accepts a document only if it looks like ProFit data. */
  function validDocument(value) {
    return isPlainObject(value) && Array.isArray(value.groups) && Array.isArray(value.habits) && isPlainObject(value.logs);
  }

  function errorText(error) { return error && error.message ? error.message : String(error); }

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
    var store = native ? lib.createStore({ fs: fs, dir: STORE_DIR, shardBy: { logs: 'month' }, now: now }) : null;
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

    /** Loads the document, or null when there is none (the app then starts from its defaults). */
    function load() {
      if (!native) {
        return Promise.resolve(idb.get()).then(function (value) { loaded = true; lastStatus = 'indexeddb'; return validDocument(value) ? value : null; }, function () { loaded = true; return null; });
      }
      return flush().then(function () { return store.load(); }).then(function (result) {
        loaded = true;
        lastStatus = result.status;
        if (result.status === 'ok' || result.status === 'recovered') {
          if (result.status === 'recovered') onNotice('The newest save was damaged; the previous one was restored.');
          if (validDocument(result.data)) return result.data;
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

  root.ProFitStorage = { create: create, validDocument: validDocument, nativeFs: nativeFs, browserIdb: browserIdb, STORE_DIR: STORE_DIR, V1_PATH: V1_PATH, LEGACY_DB: LEGACY_DB };
})(typeof globalThis !== 'undefined' ? globalThis : this);
