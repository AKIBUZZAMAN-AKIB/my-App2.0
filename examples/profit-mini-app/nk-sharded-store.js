/*
 * NativeKit sharded JSON store (format "nativekit.sharded-json", v1).
 *
 * One plain-JS file, used in two places that must agree byte for byte:
 *   - bridge/nk-sharded-store.js            (host: agent storage tools, bundled into the bridge)
 *   - examples/<app>/nk-sharded-store.js    (inside a mini-app package, a classic <script>)
 * tests/mini-app-sharded-store.test.ts fails when the copies differ.
 *
 * Why: a brokered filesystem write is limited to 1,835,008 bytes, and a single JSON file that
 * grows (habit logs) eventually hits it. This store splits one JSON document into shards and
 * every shard into pieces small enough for one write, and commits them so that a crash or a
 * failed write at any point leaves the previous version readable.
 *
 * Layout under `dir`:
 *   meta-a.json, meta-b.json   two commit slots; the valid one with the higher seq wins
 *   p/<shard>.<hash>.json      content-addressed pieces (unchanged pieces are never rewritten)
 *
 * Commit order: write new pieces -> read each back and compare -> write the meta slot that is
 * NOT the current one -> read it back -> only then collect garbage. A piece is deleted only when
 * neither slot references it and it is older than gcGraceMs (a concurrent writer's fresh pieces
 * survive; without an mtime from the platform, the time this store first saw the piece unreferenced
 * counts). Loading verifies every piece hash and falls back to the other slot.
 *
 * Shards: top-level keys go to "core"; a key listed in shardBy with value "month" must hold a
 * plain object, whose entries are split by the YYYY-MM of a trailing YYYY-MM-DD in the entry key
 * ("h1_2026-12-01" -> "logs.2026-12"), anything else -> "logs.misc".
 *
 * Concurrency: commit() notices when another writer (the host's agent tool vs. the open app)
 * committed since this store's base and does a three-way merge (base, ours, theirs): per
 * top-level key, per entry of sharded maps, and per `id` for arrays of objects with string ids.
 * Where both sides changed the same thing, ours wins.
 */
(function (root) {
  'use strict';

  var FORMAT = 'nativekit.sharded-json';
  var VERSION = 1;
  var MAX_PIECE_BYTES = 1600000;
  var DEFAULT_GC_GRACE_MS = 60 * 1000;
  var SHARD_NAME_RE = /^[A-Za-z0-9_-]{1,64}(?:\.[A-Za-z0-9_-]{1,64})?$/;
  var MONTH_RE = /(\d{4}-\d{2})-\d{2}$/;

  function storeError(code, message, cause) {
    var error = new Error(message);
    error.name = 'NKShardedStoreError';
    error.code = code;
    if (cause !== undefined) error.cause = cause;
    return error;
  }

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  /** cyrb53: fast 53-bit string hash, as 14 hex chars. Not cryptographic; it detects torn or mixed-up pieces. */
  function hash(text) {
    var h1 = 0xdeadbeef ^ text.length, h2 = 0x41c6ce57 ^ text.length;
    for (var i = 0; i < text.length; i++) {
      var ch = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    var n = 4294967296 * (2097151 & h2) + (h1 >>> 0);
    var hex = n.toString(16);
    while (hex.length < 14) hex = '0' + hex;
    return hex;
  }

  function utf8Length(text) {
    var bytes = 0;
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      if (c < 0x80) bytes += 1;
      else if (c < 0x800) bytes += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) { bytes += 4; i++; }
      else bytes += 3;
    }
    return bytes;
  }

  /** Splits text into pieces of at most maxBytes UTF-8 bytes, never inside a surrogate pair. */
  function splitText(text, maxBytes) {
    var pieces = [];
    var start = 0, bytes = 0;
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      var size = 1, width = 1;
      if (c >= 0x80 && c < 0x800) size = 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) { size = 4; width = 2; }
      else if (c >= 0x800) size = 3;
      if (bytes + size > maxBytes && i > start) { pieces.push(text.slice(start, i)); start = i; bytes = 0; }
      bytes += size;
      i += width - 1;
    }
    pieces.push(text.slice(start));
    return pieces;
  }

  function stableEqual(a, b) {
    if (a === b) return true;
    return JSON.stringify(a) === JSON.stringify(b);
  }

  function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  }

  /** Splits a document into named shards: { name: value }. */
  function splitDocument(data, shardBy) {
    if (!isPlainObject(data)) throw storeError('STORE_INVALID', 'The stored document must be a JSON object');
    var core = {}, shards = {}, fields = [];
    Object.keys(data).forEach(function (key) {
      var value = data[key];
      if (value === undefined) return;
      if (shardBy && shardBy[key] === 'month' && isPlainObject(value)) {
        fields.push(key);
        Object.keys(value).forEach(function (entryKey) {
          var match = MONTH_RE.exec(entryKey);
          var name = key + '.' + (match ? match[1] : 'misc');
          (shards[name] = shards[name] || {})[entryKey] = value[entryKey];
        });
      } else {
        core[key] = value;
      }
    });
    shards.core = core;
    return { shards: shards, fields: fields.sort() };
  }

  function joinDocument(shards, fields) {
    var data = {};
    var core = shards.core;
    if (!isPlainObject(core)) throw storeError('STORE_CORRUPT', 'The core shard is missing');
    Object.keys(core).forEach(function (key) { data[key] = core[key]; });
    (fields || []).forEach(function (field) { data[field] = {}; });
    Object.keys(shards).sort().forEach(function (name) {
      if (name === 'core') return;
      var field = name.slice(0, name.indexOf('.'));
      if (!isPlainObject(data[field])) data[field] = {};
      var part = shards[name];
      if (!isPlainObject(part)) throw storeError('STORE_CORRUPT', 'Shard ' + name + ' is not an object');
      Object.keys(part).forEach(function (entryKey) { data[field][entryKey] = part[entryKey]; });
    });
    return data;
  }

  function isIdArray(value) {
    return Array.isArray(value) && value.every(function (item) { return isPlainObject(item) && typeof item.id === 'string'; });
  }

  function pick(base, ours, theirs) {
    return stableEqual(ours, base) ? theirs : ours;
  }

  function mergeMap(base, ours, theirs) {
    var out = {};
    var keys = {};
    [base, ours, theirs].forEach(function (map) { Object.keys(map).forEach(function (key) { keys[key] = true; }); });
    Object.keys(keys).forEach(function (key) {
      var value = pick(base[key], ours[key], theirs[key]);
      if (value !== undefined) out[key] = value;
    });
    return out;
  }

  function mergeIdArray(base, ours, theirs) {
    function index(list) { var map = {}; list.forEach(function (item) { map[item.id] = item; }); return map; }
    var b = index(base), o = index(ours), t = index(theirs);
    var out = [], seen = {};
    function take(id) {
      if (seen[id]) return;
      seen[id] = true;
      var value = pick(b[id], o[id], t[id]);
      if (value !== undefined) out.push(value);
    }
    ours.forEach(function (item) { take(item.id); });
    theirs.forEach(function (item) { take(item.id); });
    base.forEach(function (item) { take(item.id); });
    return out;
  }

  /** Three-way merge of two documents that both started from base. Ours wins a true conflict. */
  function merge3(base, ours, theirs, shardBy) {
    base = isPlainObject(base) ? base : {};
    ours = isPlainObject(ours) ? ours : {};
    theirs = isPlainObject(theirs) ? theirs : {};
    var out = {};
    var keys = {};
    [ours, theirs, base].forEach(function (doc) { Object.keys(doc).forEach(function (key) { keys[key] = true; }); });
    Object.keys(keys).forEach(function (key) {
      var b = base[key], o = ours[key], t = theirs[key];
      var value;
      if (shardBy && shardBy[key] === 'month' && (o === undefined || isPlainObject(o)) && (t === undefined || isPlainObject(t)) && (b === undefined || isPlainObject(b))) {
        if (o === undefined && t === undefined) value = undefined;
        else value = mergeMap(b || {}, o || {}, t || {});
      } else if (isIdArray(o) && isIdArray(t) && (b === undefined || isIdArray(b))) {
        value = mergeIdArray(b || [], o, t);
      } else {
        value = pick(b, o, t);
      }
      if (value !== undefined) out[key] = value;
    });
    return out;
  }

  function metaSum(meta) {
    return hash(JSON.stringify([meta.format, meta.v, meta.seq, meta.at, meta.fields, meta.shards]));
  }

  function parseMeta(text) {
    var meta;
    try { meta = JSON.parse(text); } catch (error) { return null; }
    if (!isPlainObject(meta) || meta.format !== FORMAT || meta.v !== VERSION) return null;
    if (typeof meta.seq !== 'number' || !(meta.seq >= 1) || Math.floor(meta.seq) !== meta.seq) return null;
    if (!isPlainObject(meta.shards) || !Array.isArray(meta.fields) || meta.sum !== metaSum(meta)) return null;
    var ok = Object.keys(meta.shards).every(function (name) {
      var list = meta.shards[name];
      return SHARD_NAME_RE.test(name) && Array.isArray(list) && list.length > 0 && list.every(function (file) {
        return typeof file === 'string' && file.indexOf(name + '.') === 0 && /^[A-Za-z0-9_.-]+\.[0-9a-f]{14}\.json$/.test(file);
      });
    });
    return ok && meta.shards.core ? meta : null;
  }

  function pieceHash(file) {
    var match = /\.([0-9a-f]{14})\.json$/.exec(file);
    return match ? match[1] : '';
  }

  /**
   * fs adapter (paths are relative to the app's own sandbox):
   *   read(path)   -> string, or null when the file does not exist (throw on other errors)
   *   write(path, text)
   *   remove(path)
   *   list(dir)    -> [{ name, mtime? }] ([] when the directory does not exist)
   */
  function createStore(options) {
    if (!options || !options.fs || typeof options.dir !== 'string' || !options.dir) throw storeError('STORE_INVALID', 'createStore needs fs and dir');
    var fs = options.fs;
    var dir = options.dir.replace(/\/+$/, '');
    var shardBy = options.shardBy || {};
    var maxPieceBytes = Math.max(1024, Math.min(options.maxPieceBytes || MAX_PIECE_BYTES, MAX_PIECE_BYTES));
    var gcGraceMs = options.gcGraceMs == null ? DEFAULT_GC_GRACE_MS : options.gcGraceMs;
    var now = options.now || function () { return Date.now(); };
    var pieceDir = dir + '/p';
    var slots = ['meta-a.json', 'meta-b.json'];

    var state = {
      baseSeq: undefined,   // seq of the version this store last loaded or wrote; undefined = never loaded
      base: undefined,      // that version's document
      verified: {},         // piece files whose content was verified (safe to reuse without rewriting)
      quarantine: false,    // a load found unreadable data: keep every file, never collect garbage
      firstSeen: {},        // piece -> when this store first saw it unreferenced (no mtime from the platform)
    };

    function readMetas() {
      return Promise.all(slots.map(function (slot) {
        return Promise.resolve(fs.read(dir + '/' + slot)).then(function (text) {
          if (text == null) return { slot: slot, missing: true };
          var meta = parseMeta(String(text));
          return meta ? { slot: slot, meta: meta } : { slot: slot, invalid: true };
        }, function (error) { return { slot: slot, invalid: true, error: error }; });
      }));
    }

    function readVersion(meta) {
      var names = Object.keys(meta.shards);
      var shards = {};
      var files = [];
      return names.reduce(function (chain, name) {
        return chain.then(function () {
          var texts = [];
          return meta.shards[name].reduce(function (inner, file) {
            return inner.then(function () {
              return Promise.resolve(fs.read(pieceDir + '/' + file)).then(function (text) {
                if (text == null) throw storeError('STORE_CORRUPT', 'Missing piece ' + file);
                text = String(text);
                if (hash(text) !== pieceHash(file)) throw storeError('STORE_CORRUPT', 'Piece ' + file + ' does not match its hash');
                texts.push(text);
                files.push(file);
              });
            });
          }, Promise.resolve()).then(function () {
            try { shards[name] = JSON.parse(texts.join('')); }
            catch (error) { throw storeError('STORE_CORRUPT', 'Shard ' + name + ' is not valid JSON', error); }
          });
        });
      }, Promise.resolve()).then(function () {
        return { data: joinDocument(shards, meta.fields), files: files };
      });
    }

    /**
     * Loads the newest readable version.
     * status: 'ok' | 'empty' (nothing stored) | 'recovered' (newest version unreadable, older one used)
     *       | 'corrupt' (something is stored but nothing is readable; data is null, files are kept).
     */
    function load() {
      return readMetas().then(function (entries) {
        var candidates = entries.filter(function (entry) { return entry.meta; }).sort(function (a, b) { return b.meta.seq - a.meta.seq; });
        var anyStored = entries.some(function (entry) { return !entry.missing; });
        var problems = entries.filter(function (entry) { return entry.invalid; }).map(function (entry) { return entry.slot + ' is unreadable'; });
        var index = 0;
        function next() {
          if (index >= candidates.length) {
            var maxSeq = candidates.reduce(function (max, entry) { return Math.max(max, entry.meta.seq); }, 0);
            state.baseSeq = maxSeq;
            state.base = {};
            state.quarantine = anyStored;
            return { status: anyStored ? 'corrupt' : 'empty', data: null, seq: maxSeq, problems: problems };
          }
          var entry = candidates[index++];
          return readVersion(entry.meta).then(function (version) {
            state.baseSeq = entry.meta.seq;
            state.base = clone(version.data);
            state.verified = {};
            version.files.forEach(function (file) { state.verified[file] = true; });
            var recovered = index > 1 || problems.length > 0;
            if (recovered) state.quarantine = true;
            return { status: recovered ? 'recovered' : 'ok', data: version.data, seq: entry.meta.seq, problems: problems };
          }, function (error) {
            problems.push(entry.slot + ': ' + (error && error.message ? error.message : String(error)));
            return next();
          });
        }
        return next();
      });
    }

    function writeVerified(path, text) {
      return Promise.resolve(fs.write(path, text)).then(function () {
        return fs.read(path);
      }).then(function (back) {
        if (back == null || String(back) !== text) throw storeError('STORE_WRITE_FAILED', 'Write of ' + path + ' could not be verified');
      }, function (error) {
        if (error && error.code === 'STORE_WRITE_FAILED') throw error;
        throw storeError('STORE_WRITE_FAILED', 'Could not write ' + path + ': ' + (error && error.message ? error.message : String(error)), error);
      });
    }

    function collectGarbage() {
      if (state.quarantine) return Promise.resolve(0);
      return readMetas().then(function (entries) {
        var keep = {};
        var valid = entries.filter(function (entry) { return entry.meta; });
        if (valid.length !== entries.filter(function (entry) { return !entry.missing; }).length) return 0;
        valid.forEach(function (entry) {
          Object.keys(entry.meta.shards).forEach(function (name) { entry.meta.shards[name].forEach(function (file) { keep[file] = true; }); });
        });
        return Promise.resolve(fs.list(pieceDir)).then(function (items) {
          var cutoff = now() - gcGraceMs;
          var doomed = (items || []).filter(function (item) {
            if (!item || typeof item.name !== 'string' || keep[item.name] || !/\.json$/.test(item.name)) return false;
            var mtime = typeof item.mtime === 'number' && isFinite(item.mtime) ? item.mtime : NaN;
            if (mtime > 0 && mtime < 1e11) mtime *= 1000; // a platform that reports seconds
            if (!(mtime > 0)) {
              if (state.firstSeen[item.name] === undefined) state.firstSeen[item.name] = now();
              mtime = state.firstSeen[item.name];
            }
            return mtime <= cutoff;
          });
          return doomed.reduce(function (chain, item) {
            return chain.then(function () { return Promise.resolve(fs.remove(pieceDir + '/' + item.name)).then(function () { delete state.verified[item.name]; delete state.firstSeen[item.name]; }, function () { /* best effort */ }); });
          }, Promise.resolve()).then(function () { return doomed.length; });
        });
      }).catch(function () { return 0; });
    }

    /**
     * Writes `data` as the next version. Options:
     *   replace: true   overwrite whatever another writer committed (import / restore)
     * Resolves { seq, data, merged, written } where data is what was stored (merged when another
     * writer committed since this store's base). Rejects with code STORE_WRITE_FAILED and leaves
     * the previous version intact when any write fails; STORE_NOT_LOADED when commit() runs before
     * load() while data exists.
     */
    function commit(data, commitOptions) {
      var replace = !!(commitOptions && commitOptions.replace);
      var doc;
      try { doc = clone(data); } catch (error) { return Promise.reject(storeError('STORE_INVALID', 'The document is not plain JSON', error)); }
      return readMetas().then(function (entries) {
        var valid = entries.filter(function (entry) { return entry.meta; });
        var latestSeq = valid.reduce(function (max, entry) { return Math.max(max, entry.meta.seq); }, 0);
        var latestSlot = valid.filter(function (entry) { return entry.meta.seq === latestSeq; })[0];
        var merged = false;
        var step = Promise.resolve();
        if (!replace && latestSeq > 0 && state.baseSeq !== latestSeq) {
          if (state.baseSeq === undefined) return Promise.reject(storeError('STORE_NOT_LOADED', 'load() must run before commit() when data exists'));
          step = readVersion(latestSlot.meta).then(function (theirs) {
            doc = merge3(state.base, doc, theirs.data, shardBy);
            merged = true;
            theirs.files.forEach(function (file) { state.verified[file] = true; });
          }, function () {
            // The other writer's version is unreadable: ours is the only good copy left.
          });
        }
        return step.then(function () {
          var split = splitDocument(doc, shardBy);
          var metaShards = {};
          var toWrite = [];
          Object.keys(split.shards).sort().forEach(function (name) {
            if (!SHARD_NAME_RE.test(name)) throw storeError('STORE_INVALID', 'Invalid shard name ' + name);
            var pieces = splitText(JSON.stringify(split.shards[name]), maxPieceBytes);
            metaShards[name] = pieces.map(function (text) {
              var file = name + '.' + hash(text) + '.json';
              if (!state.verified[file] && !toWrite.some(function (item) { return item.file === file; })) toWrite.push({ file: file, text: text });
              return file;
            });
          });
          return toWrite.reduce(function (chain, item) {
            return chain.then(function () {
              return writeVerified(pieceDir + '/' + item.file, item.text).then(function () { state.verified[item.file] = true; });
            });
          }, Promise.resolve()).then(function () {
            var seq = latestSeq + 1;
            var meta = { format: FORMAT, v: VERSION, seq: seq, at: new Date(now()).toISOString(), fields: split.fields, shards: metaShards };
            meta.sum = metaSum(meta);
            var slot = latestSlot && latestSlot.slot === slots[0] ? slots[1] : slots[0];
            return writeVerified(dir + '/' + slot, JSON.stringify(meta)).then(function () {
              state.baseSeq = seq;
              state.base = clone(doc);
              return collectGarbage().then(function () {
                return { seq: seq, data: clone(doc), merged: merged, written: toWrite.length };
              });
            });
          });
        });
      });
    }

    return {
      load: load,
      commit: commit,
      collectGarbage: collectGarbage,
      get baseSeq() { return state.baseSeq; },
      get quarantined() { return state.quarantine; },
    };
  }

  var api = {
    FORMAT: FORMAT,
    VERSION: VERSION,
    MAX_PIECE_BYTES: MAX_PIECE_BYTES,
    createStore: createStore,
    merge3: merge3,
    splitDocument: splitDocument,
    joinDocument: joinDocument,
    splitText: splitText,
    utf8Length: utf8Length,
    hash: hash,
  };
  root.NKShardedStore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
