/*
 * Calendar storage + reminders, shared by the Calendar page and the host (agent tools).
 *
 * One plain-JS file used in two places that must agree:
 *   - apps/my-calendar (the Calendar page bundle imports it)
 *   - bridge/builtin-page-tools.ts (the agent's calendar.* tools: migration before a call,
 *     reminder/alarm reconcile after a change)
 *
 * Storage: NativeKit native filesystem (Data/calendar/store) through nk-sharded-store.js, the
 * same crash-safe sharded format ProFit uses. One document holds everything the page shows:
 *
 *   { version: 3,
 *     events:   [{ id: "evt-...", title, description, startDate, endDate (ISO UTC), color,
 *                  subjectId, subjectName?, reminder: "off"|"reminder"|"alarm", reminderSetAt?,
 *                  createdAt?, updatedAt?, sample? }],
 *     subjects: [{ id, name, custom? }],
 *     settings: { badgeVariant, view, use24HourFormat, startOfDayHour, agendaModeGroupBy } }
 *
 * Event and subject ids are strings, so the store's three-way merge works per event when the
 * page and an agent tool write at the same time.
 *
 * Older builds kept everything in localStorage (calendar-events, calendar-subjects,
 * calendar-topics, calendar-settings). The first load moves it into native storage, reads it
 * back to check it, and keeps the old keys untouched as a backup (marked as migrated).
 *
 * Reminders: an event's `reminder` is "off", "reminder" (a notification at the event's start:
 * on Android a native AlarmManager.setAlarmClock item that survives the app being closed, killed
 * or the phone rebooting; Capacitor local notifications only as a fallback) or "alarm" (a native alarm at the event's start, rings even in Doze). reconcile()
 * makes the device's scheduled items match the events: it is idempotent, so the page (after
 * each save and on open) and the host (after each agent change) can both run it.
 */
(function (root) {
  'use strict';

  var APP_ID = 'com.akib.calendar';
  var APP_NAME = 'Calendar';
  var STORE_DIR = 'calendar/store';
  var MIGRATION_MARKER = 'calendar/migrated.json';
  var VERSION = 3;
  var LS_KEYS = {
    events: 'calendar-events',
    subjects: 'calendar-subjects',
    legacySubjects: 'calendar-topics',
    settings: 'calendar-settings',
    migrated: 'calendar-native-migrated',
  };
  var COLORS = ['blue', 'green', 'red', 'yellow', 'purple', 'orange'];
  var REMINDERS = ['off', 'reminder', 'alarm'];
  var VIEWS = ['day', 'week', 'month', 'year', 'agenda'];
  var NO_SUBJECT = { id: 'subject-none', name: 'No subject' };
  var DEFAULT_SUBJECTS = [
    { id: 'subject-study', name: 'Study' },
    { id: 'subject-work', name: 'Work' },
    { id: 'subject-personal', name: 'Personal' },
    { id: 'subject-health', name: 'Health' },
  ];
  var ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
  /** Calendar notification ids live here: below the App Browser range (1.5e9-2e9) and the
   *  Reminders page's epoch-second ids (~1.8e9). */
  var NOTIF_BASE = 1100000000;
  var NOTIF_SPAN = 300000000;
  var ALARM_PREFIX = 'calendar-evt:';
  /** Native (AlarmManager) calendar reminders: same store as alarms, kind "reminder", their own id prefix. */
  var REMINDER_PREFIX = 'calendar-rem:';

  function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
  function toIso(value) {
    if (typeof value !== 'string' && typeof value !== 'number' && !(value instanceof Date)) return null;
    var d = new Date(value);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  function str(v, max) { return typeof v === 'string' ? (max ? v.slice(0, max) : v) : ''; }

  function cleanId(raw) {
    if (typeof raw === 'number' && isFinite(raw)) return 'evt-' + Math.trunc(raw);
    if (typeof raw === 'string') {
      var t = raw.trim();
      if (/^\d+$/.test(t)) return 'evt-' + t;
      if (ID_RE.test(t)) return t;
    }
    return null;
  }

  function newEventId(now) {
    var t = (now || Date.now()).toString(36);
    var r = Math.random().toString(36).slice(2, 8);
    return 'evt-' + t + '-' + r;
  }

  /** One stored event, validated, with safe defaults. null when it cannot be read at all. */
  function normalizeEvent(raw) {
    if (!isObj(raw)) return null;
    var id = cleanId(raw.id);
    var startDate = toIso(raw.startDate);
    var endDate = toIso(raw.endDate);
    if (!id || !startDate || typeof raw.title !== 'string') return null;
    if (!endDate || new Date(endDate).getTime() < new Date(startDate).getTime()) endDate = startDate;
    var subj = isObj(raw.subject) ? raw.subject : isObj(raw.topic) ? raw.topic : null;
    var subjectId = typeof raw.subjectId === 'string' && raw.subjectId ? raw.subjectId : subj && typeof subj.id === 'string' && subj.id ? subj.id : NO_SUBJECT.id;
    var subjectName = typeof raw.subjectName === 'string' ? raw.subjectName : subj && typeof subj.name === 'string' ? subj.name : '';
    var out = {
      id: id,
      title: raw.title.slice(0, 300),
      description: str(raw.description, 5000),
      startDate: startDate,
      endDate: endDate,
      color: COLORS.indexOf(raw.color) >= 0 ? raw.color : 'blue',
      subjectId: subjectId.slice(0, 80),
      reminder: REMINDERS.indexOf(raw.reminder) >= 0 ? raw.reminder : 'off',
    };
    if (subjectName && subjectId !== NO_SUBJECT.id) out.subjectName = subjectName.slice(0, 100);
    var setAt = toIso(raw.reminderSetAt);
    if (setAt && out.reminder !== 'off') out.reminderSetAt = setAt;
    var createdAt = toIso(raw.createdAt);
    if (createdAt) out.createdAt = createdAt;
    var updatedAt = toIso(raw.updatedAt);
    if (updatedAt) out.updatedAt = updatedAt;
    if (raw.sample) out.sample = true;
    return out;
  }

  function normalizeSubjects(list) {
    if (!Array.isArray(list)) return null;
    var seen = {};
    var out = [];
    list.forEach(function (t) {
      if (!isObj(t) || typeof t.id !== 'string' || !t.id || typeof t.name !== 'string' || !t.name.trim()) return;
      if (t.id === NO_SUBJECT.id || seen[t.id]) return;
      seen[t.id] = true;
      var s = { id: t.id.slice(0, 80), name: t.name.replace(/\s+/g, ' ').trim().slice(0, 100) };
      if (t.custom) s.custom = true;
      out.push(s);
    });
    return out;
  }

  function normalizeSettings(raw) {
    var s = isObj(raw) ? raw : {};
    var out = {};
    if (s.badgeVariant === 'dot' || s.badgeVariant === 'colored') out.badgeVariant = s.badgeVariant;
    if (VIEWS.indexOf(s.view) >= 0) out.view = s.view;
    if (typeof s.use24HourFormat === 'boolean') out.use24HourFormat = s.use24HourFormat;
    if (typeof s.startOfDayHour === 'number' && s.startOfDayHour >= 0 && s.startOfDayHour <= 16) out.startOfDayHour = Math.round(s.startOfDayHour);
    if (s.agendaModeGroupBy === 'date' || s.agendaModeGroupBy === 'color') out.agendaModeGroupBy = s.agendaModeGroupBy;
    return out;
  }

  /** Any stored shape (v1 array, v2 object, v3) -> a clean v3 document. Ids stay unique. */
  function normalizeDoc(raw) {
    var src = Array.isArray(raw) ? { events: raw } : isObj(raw) ? raw : {};
    var seen = {};
    var events = [];
    (Array.isArray(src.events) ? src.events : []).forEach(function (item) {
      var e = normalizeEvent(item);
      if (!e) return;
      while (seen[e.id]) e.id = e.id + '-' + Math.random().toString(36).slice(2, 5);
      seen[e.id] = true;
      events.push(e);
    });
    var subjects = normalizeSubjects(src.subjects);
    var doc = {
      version: VERSION,
      events: events,
      subjects: subjects || DEFAULT_SUBJECTS.map(function (s) { return { id: s.id, name: s.name }; }),
      settings: normalizeSettings(src.settings),
    };
    return doc;
  }

  function sameJson(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

  /** The calendar data an older build left in localStorage, as a v3 document; null when none. */
  function readLocalStorage(ls) {
    if (!ls) return null;
    function get(key) { try { return ls.getItem(key); } catch (e) { return null; } }
    function parse(text) { try { return JSON.parse(text); } catch (e) { return undefined; } }
    var rawEvents = get(LS_KEYS.events);
    var rawSubjects = get(LS_KEYS.subjects);
    var fromLegacy = false;
    if (rawSubjects === null) { rawSubjects = get(LS_KEYS.legacySubjects); fromLegacy = rawSubjects !== null; }
    var rawSettings = get(LS_KEYS.settings);
    if (rawEvents === null && rawSubjects === null && rawSettings === null) return null;
    var events = [];
    var unreadable = false;
    if (rawEvents !== null) {
      var parsed = parse(rawEvents);
      var list = Array.isArray(parsed) ? parsed : isObj(parsed) ? parsed.events : undefined;
      if (Array.isArray(list)) events = list; else unreadable = true;
    }
    var subjects = null;
    if (rawSubjects !== null) {
      var ps = parse(rawSubjects);
      if (isObj(ps) && Array.isArray(ps.subjects)) subjects = ps.subjects;
      else if (Array.isArray(ps)) {
        // v1 / topics: only the created subjects were saved; built-ins came from code
        subjects = DEFAULT_SUBJECTS.concat(ps.map(function (t) { return isObj(t) ? { id: t.id, name: t.name, custom: true } : null; }).filter(Boolean));
      }
    }
    var settings = rawSettings !== null ? parse(rawSettings) : undefined;
    var doc = normalizeDoc({ events: events, subjects: subjects, settings: settings });
    return { doc: doc, unreadable: unreadable, fromLegacySubjects: fromLegacy };
  }

  /** Deleted subjects stay on their events by name: re-add nothing, but keep subjectName. */
  function eventsForSeed(seedEvents) {
    return (seedEvents || []).map(function (e) { var n = normalizeEvent(e); if (n) n.sample = true; return n; }).filter(Boolean);
  }

  // -------------------------------------------------------------------------------------------
  // File systems (the nk-sharded-store fs adapter shape: read/write/remove/list)

  /** NativeKit filesystem, directory Data (the app's own sandbox). */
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

  /** Plain browser (no NativeKit, e.g. development): the same store format over localStorage. */
  function browserFs(ls) {
    var PREFIX = 'nkfs:';
    return {
      read: function (path) { return Promise.resolve(ls.getItem(PREFIX + path)); },
      write: function (path, text) { ls.setItem(PREFIX + path, text); return Promise.resolve(); },
      remove: function (path) { ls.removeItem(PREFIX + path); return Promise.resolve(); },
      list: function (path) {
        var out = [];
        var dir = PREFIX + path.replace(/\/+$/, '') + '/';
        for (var i = 0; i < ls.length; i += 1) {
          var key = ls.key(i);
          if (key && key.indexOf(dir) === 0 && key.slice(dir.length).indexOf('/') < 0) out.push({ name: key.slice(dir.length), type: 'file' });
        }
        return Promise.resolve(out);
      },
    };
  }

  function errorText(error) { return String((error && error.message) || error || 'unknown error'); }

  /**
   * Moves localStorage data into an empty native store (host and page). Returns
   * { status: 'present' | 'migrated' | 'created' | 'corrupt', data }.
   *   seed: events for a first start with nothing anywhere (the page's samples; the host passes none)
   */
  function ensureStore(options) {
    var lib = options.lib;
    var fs = options.fs;
    var now = options.now || function () { return Date.now(); };
    var store = options.store || lib.createStore({ fs: fs, dir: STORE_DIR, shardBy: {}, now: now });
    return store.load().then(function (loaded) {
      if (loaded.status === 'ok' || loaded.status === 'recovered') return { status: 'present', data: loaded.data, store: store, recovered: loaded.status === 'recovered' };
      if (loaded.status !== 'empty') return { status: 'corrupt', data: null, store: store };
      var legacy = readLocalStorage(options.localStorage);
      var doc = legacy ? legacy.doc : normalizeDoc({ events: eventsForSeed(options.seed), subjects: null });
      return store.commit(doc, { replace: true }).then(function () { return store.load(); }).then(function (check) {
        if ((check.status !== 'ok' && check.status !== 'recovered') || !sameJson(check.data, doc)) throw new Error('Calendar data did not read back identically');
        if (!legacy) return { status: 'created', data: check.data, store: store };
        var at = new Date(now()).toISOString();
        try { options.localStorage.setItem(LS_KEYS.migrated, JSON.stringify({ to: 'native:' + STORE_DIR, at: at })); } catch (e) { /* only a marker */ }
        return Promise.resolve(fs.write(MIGRATION_MARKER, JSON.stringify({ from: 'localStorage', at: at, events: doc.events.length, unreadableEvents: legacy.unreadable }))).catch(function () {}).then(function () {
          return { status: 'migrated', data: check.data, store: store, unreadable: legacy.unreadable };
        });
      });
    });
  }

  /**
   * The page's store.
   *   nk            NativeKit (null in a plain browser)
   *   lib           NKShardedStore
   *   localStorage  window.localStorage (migration source; the browser fallback store)
   *   seed          sample events for the very first start
   * load() -> { status, data, native }   save(doc) -> Promise<{ data, merged }>
   */
  function create(options) {
    var lib = options.lib || root.NKShardedStore;
    if (!lib) throw new Error('nk-sharded-store.js is not loaded');
    var now = options.now || function () { return Date.now(); };
    var nk = options.nk || null;
    var native = !!(nk && nk.filesystem);
    var fs = native ? nativeFs(nk) : browserFs(options.localStorage);
    var store = lib.createStore({ fs: fs, dir: STORE_DIR, shardBy: {}, now: now });
    var chain = Promise.resolve();
    var readOnly = false;

    function load() {
      return ensureStore({ lib: lib, fs: fs, now: now, store: store, localStorage: options.localStorage, seed: options.seed }).then(function (result) {
        if (result.status === 'corrupt') { readOnly = true; return { status: 'corrupt', data: normalizeDoc({}), native: native }; }
        readOnly = false;
        var doc = normalizeDoc(result.data);
        // Older shapes (numeric ids, nested subject) are upgraded in place, once.
        var upgrade = sameJson(doc, result.data) ? Promise.resolve() : store.commit(doc).then(function (r) { doc = normalizeDoc(r.data); });
        return upgrade.then(function () { return { status: result.status, data: doc, native: native, unreadable: !!result.unreadable }; });
      });
    }

    /** Serialised saves; when an agent tool wrote meanwhile, the result is the merged document. */
    function save(doc) {
      if (readOnly) return Promise.reject(new Error('The saved calendar could not be read, so nothing is overwritten'));
      var next = chain.then(function () {
        return store.commit(normalizeDoc(doc)).then(function (r) { return { data: normalizeDoc(r.data), merged: !!r.merged }; });
      });
      chain = next.catch(function () {});
      return next;
    }

    return { load: load, save: save, native: native, get readOnly() { return readOnly; } };
  }

  // -------------------------------------------------------------------------------------------
  // Reminders and alarms

  function hashText(text) {
    var h = 2166136261;
    for (var i = 0; i < text.length; i += 1) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }

  /** What the device should hold: one item per future event whose reminder is on. */
  function plan(doc, nowMs) {
    var subjects = {};
    (doc && doc.subjects || []).forEach(function (s) { subjects[s.id] = s.name; });
    var out = [];
    (doc && doc.events || []).forEach(function (e) {
      if (!e || (e.reminder !== 'reminder' && e.reminder !== 'alarm') || e.sample) return;
      var at = new Date(e.startDate).getTime();
      if (!isFinite(at) || at <= nowMs + 1000) return;
      var subject = subjects[e.subjectId] || e.subjectName || '';
      var body = (subject ? subject + ' · ' : '') + (e.description ? e.description.replace(/\s+/g, ' ').slice(0, 160) : 'Starts now');
      out.push({ eventId: e.id, kind: e.reminder, at: at, title: e.title || '(no title)', body: body, setAt: e.reminderSetAt || null });
    });
    return out;
  }

  /**
   * Android notification channel for calendar reminders: high importance (heads-up banner,
   * sound, vibration, shown on the lock screen). Without it reminders went to Capacitor's
   * "default" channel (normal importance: no banner, easy to miss).
   */
  var REMINDER_CHANNEL = 'calendar_reminders';
  var REMINDER_CHANNEL_SPEC = {
    id: REMINDER_CHANNEL,
    name: 'Calendar reminders',
    description: 'Reminders for your calendar events',
    importance: 4,
    visibility: 1,
    vibration: true,
    lights: true,
  };

  function sigOf(item) { return String(hashText(item.kind + '|' + item.at + '|' + item.title + '|' + item.body)); }
  function ownExtra(x) { var e = x && x.extra; return isObj(e) && e.calendarEventId && e.nkSourceApp === APP_ID ? e : null; }

  /**
   * Makes the device's scheduled reminders/alarms match the events. Idempotent.
   *   nk           NativeKit
   *   doc          the calendar document
   *   interactive  true on the page: may ask for notification / exact-alarm permission
   * -> { scheduled, cancelled, kept, permission, exact, batteryOptimized, alarmMode, errors }
   */
  function reconcile(options) {
    var nk = options.nk;
    var nowMs = (options.now || Date.now)();
    var report = { scheduled: 0, cancelled: 0, kept: 0, permission: 'unknown', exact: null, batteryOptimized: null, alarmMode: null, platform: null, nativeReminders: false, alarmsSoon: [], errors: [] };
    if (!nk || !nk.notifications || !nk.alarms) { report.errors.push('native reminders are not available here'); return Promise.resolve(report); }
    var want = plan(options.doc, nowMs);
    var wantNotif = want.filter(function (w) { return w.kind === 'reminder'; });
    var wantAlarm = want.filter(function (w) { return w.kind === 'alarm'; });
    function attempt(label, fn) {
      return Promise.resolve().then(fn).catch(function (error) { report.errors.push(label + ': ' + errorText(error)); return null; });
    }

    var permission = attempt('permission', function () {
      if (!want.length) return null;
      return Promise.resolve(nk.notifications.check()).then(function (p) {
        var state = p && p.display;
        if (state !== 'granted' && options.interactive && state !== 'denied') {
          return Promise.resolve(nk.notifications.request()).then(function (q) { return q && q.display; });
        }
        return state;
      }).then(function (state) {
        report.permission = state || 'unknown';
        // The native reminder path posts the notification itself (not Capacitor), so it needs the
        // Android 13+ POST_NOTIFICATIONS permission on its own: ask for it here (at app start and
        // when an event is saved), and report a denial instead of failing silently later.
        if (!nk.alarms || typeof nk.alarms.reminderStatus !== 'function') return null;
        return Promise.resolve(nk.alarms.reminderStatus()).then(function (st) {
          if (!st) return null;
          if (st.notificationsEnabled === false && (options.interactive || options.askNotifications) && typeof nk.alarms.requestNotificationAccess === 'function') {
            return Promise.resolve(nk.alarms.requestNotificationAccess({ settingsFallback: !!options.interactive })).then(function () { return nk.alarms.reminderStatus(); });
          }
          return st;
        }).then(function (st) {
          if (st && st.notificationsEnabled === false) report.permission = 'denied';
          else if (st && st.notificationsEnabled === true && report.permission !== 'granted') report.permission = 'granted';
        });
      });
    });

    // Exact-alarm access matters for BOTH kinds: reminders (Capacitor local notifications) and
    // alarms (NativeKit AlarmManager) are each scheduled exactly only while it is granted, and
    // otherwise fall back to an inexact alarm that Doze can delay for a long time.
    var exactAccess = attempt('alarm access', function () {
      // Also read when nothing is wanted: native reminders left on the device must still be cancelled.
      return Promise.resolve(nk.alarms.capabilities()).then(function (c) {
        report.exact = want.length ? !!(c && c.exact) : null;
        report.platform = (c && c.platform) || null;
        report.alarmMode = (c && c.mode) || null;
        report.nativeReminders = !!(c && c.platform === 'android' && c.nativeReminders === true);
        if (c && typeof c.batteryOptimized === 'boolean') report.batteryOptimized = c.batteryOptimized;
        if (want.length && !report.exact && options.interactive && typeof nk.alarms.requestExactAccess === 'function') {
          return Promise.resolve(nk.alarms.requestExactAccess()).then(function (c2) { report.exact = !!(c2 && c2.exact); });
        }
        return null;
      });
    });

    var channel = attempt('reminder channel', function () {
      if (!wantNotif.length || typeof nk.notifications.createChannel !== 'function') return null;
      // Android only (createChannel is not implemented on iOS / web: that rejection is ignored).
      return Promise.resolve(nk.notifications.createChannel(REMINDER_CHANNEL_SPEC)).then(function () { report.channel = REMINDER_CHANNEL; }, function () { return null; });
    });

    return Promise.all([permission, exactAccess, channel]).then(function () {
      // Ask the notification plugin for an exact alarm only when one can be set. When access
      // is missing, Capacitor's schedule() opens the "Alarms & reminders" settings screen by
      // itself, which must not happen on a plain page load (and the interactive path already
      // opened it above). Items scheduled inexactly are re-armed exactly by a later reconcile
      // once access is granted (calendarExact false below).
      var exactNotif = report.exact === true || (report.exact == null && !!options.interactive);
      var reminderChannel = report.channel || null;
      var alarmStep = nativeStep('alarms', 'alarm', ALARM_PREFIX, wantAlarm);
      // Android: reminders use the same AlarmManager infrastructure as alarms. When the native
      // list/schedule is not usable, nativeStep reports every event as failed so the Capacitor
      // path below still schedules them (never both: Capacitor first cancels what native holds).
      var nativeRemStep = report.nativeReminders
        ? alarmStep.then(function () { return nativeStep('native reminders', 'reminder', REMINDER_PREFIX, wantNotif); })
        : Promise.resolve(null);

      var notifStep = nativeRemStep.then(function (nativeFailed) {
      // Native reminders took every event they could; Capacitor only gets the rest (or all of them off Android).
      var capWant = nativeFailed === null ? wantNotif : wantNotif.filter(function (w) { return nativeFailed.indexOf(w.eventId) >= 0; });
      return attempt('reminders', function () {
        return Promise.resolve(nk.notifications.pending()).then(function (res) {
          var pending = res && Array.isArray(res.notifications) ? res.notifications : [];
          var mine = {};
          var usedIds = {};
          pending.forEach(function (p) { usedIds[p.id] = ownExtra(p) ? ownExtra(p).calendarEventId : '#other'; var ex = ownExtra(p); if (ex) mine[ex.calendarEventId] = p; });
          var toCancel = [];
          var toSchedule = [];
          Object.keys(mine).forEach(function (eventId) {
            var keep = capWant.filter(function (w) { return w.eventId === eventId; })[0];
            if (!keep || ownExtra(mine[eventId]).calendarSig !== sigOf(keep)) toCancel.push(mine[eventId].id);
          });
          capWant.forEach(function (w) {
            var have = mine[w.eventId];
            var haveExtra = have ? ownExtra(have) : null;
            var upToDate = haveExtra && haveExtra.calendarSig === sigOf(w)
              && !(haveExtra.calendarExact === false && exactNotif)
              && (!reminderChannel || haveExtra.calendarChannel === reminderChannel);
            if (upToDate) { report.kept += 1; return; }
            var id = have ? have.id : null;
            if (id == null) {
              var candidate = NOTIF_BASE + (hashText(w.eventId) % NOTIF_SPAN);
              var guard = 0;
              while (usedIds[candidate] && usedIds[candidate] !== w.eventId && guard < 1000) { candidate = NOTIF_BASE + ((candidate - NOTIF_BASE + 7919) % NOTIF_SPAN); guard += 1; }
              id = candidate;
              usedIds[id] = w.eventId;
            }
            var setAt = have && typeof ownExtra(have).nkSetAt === 'number' ? ownExtra(have).nkSetAt : (w.setAt ? new Date(w.setAt).getTime() : nowMs);
            var item = {
              id: id,
              title: w.title,
              body: w.body,
              // allowWhileIdle + exact -> AlarmManager.setExactAndAllowWhileIdle (fires in Doze)
              schedule: { at: new Date(w.at), allowWhileIdle: true },
              isExactNotification: exactNotif,
              extra: { nkSourceApp: APP_ID, nkSourceName: APP_NAME, nkSetAt: setAt, calendarEventId: w.eventId, calendarAt: w.at, calendarSig: sigOf(w), calendarExact: exactNotif, calendarChannel: reminderChannel, route: 'calendar.html' },
            };
            if (reminderChannel) item.channelId = reminderChannel;
            toSchedule.push(item);
          });
          var cancelIds = toCancel.filter(function (id) { return !toSchedule.some(function (s) { return s.id === id; }); });
          var steps = Promise.resolve();
          if (cancelIds.length) steps = steps.then(function () { return nk.notifications.cancel(cancelIds); }).then(function () { report.cancelled += cancelIds.length; });
          if (toSchedule.length) steps = steps.then(function () { return nk.notifications.schedule(toSchedule); }).then(function () { report.scheduled += toSchedule.length; });
          return steps;
        });
      });
      });

      // Alarms and (on Android) reminders both live in NativeKit's AlarmManager store; `kind`
      // tells them apart. Resolves with the event ids that could not be scheduled natively.
      function nativeStep(label, kind, prefix, wanted) {
        var failed = [];
        var ok = false;
        var done = attempt(label, function () {
          return Promise.resolve(nk.alarms.list()).then(function (res) {
            var alarms = res && Array.isArray(res.alarms) ? res.alarms : [];
            var mine = {};
            alarms.forEach(function (a) { var ex = ownExtra(a); if (ex && (a.kind || 'alarm') === kind) mine[ex.calendarEventId] = a; });
            var steps = Promise.resolve();
            var events = {};
            (options.doc && options.doc.events || []).forEach(function (e) { events[e.id] = e; });
            Object.keys(mine).forEach(function (eventId) {
              var keep = wanted.filter(function (w) { return w.eventId === eventId; })[0];
              if (keep) return;
              // An item whose time has come may be ringing / just shown: leave it while its event still wants it.
              var ex = ownExtra(mine[eventId]);
              var ev = events[eventId];
              if (ex.calendarAt <= nowMs && ev && ev.reminder === kind && new Date(ev.startDate).getTime() === ex.calendarAt) return;
              steps = steps.then(function () { return nk.alarms.cancel(mine[eventId].id); }).then(function () { report.cancelled += 1; });
            });
            wanted.forEach(function (w) {
              var have = mine[w.eventId];
              // Re-arm an item that was set while exact access was missing (inexact fallback), or
              // one set before the switch to AlarmManager.setAlarmClock(), once it can be exact.
              // Also re-arm when the native side reports the alarm is gone from AlarmManager
              // (force stop / OEM cleaner wipes alarms but keeps the store).
              var stale = have && (have.armed === false || (report.exact === true && (have.exact === false
                || (report.platform === 'android' && have.platformMode && have.platformMode !== 'alarm-clock'))));
              if (have && ownExtra(have).calendarSig === sigOf(w) && !stale) { report.kept += 1; return; }
              var setAt = have && typeof ownExtra(have).nkSetAt === 'number' ? ownExtra(have).nkSetAt : (w.setAt ? new Date(w.setAt).getTime() : nowMs);
              steps = steps.then(function () {
                var item = {
                  id: prefix + w.eventId,
                  title: w.title,
                  body: w.body,
                  at: w.at,
                  repeatIntervalMinutes: 0,
                  fullScreen: kind === 'alarm',
                  sound: 'default',
                  extra: { nkSourceApp: APP_ID, nkSourceName: APP_NAME, nkSetAt: setAt, calendarEventId: w.eventId, calendarAt: w.at, calendarSig: sigOf(w), route: 'calendar.html' },
                };
                if (kind === 'reminder') item.kind = 'reminder';
                return nk.alarms.schedule(item);
              }).then(function () {
                report.scheduled += 1;
                // The phone's Clock app only takes an hour and minute, so it is offered for alarms in the next 24 hours.
                if (kind === 'alarm' && w.at - nowMs < 24 * 60 * 60 * 1000 && !have) report.alarmsSoon.push({ eventId: w.eventId, title: w.title, at: w.at });
              }, function (error) {
                // Keep going with the other events; a reminder that failed falls back to Capacitor.
                failed.push(w.eventId);
                report.errors.push(label + ': ' + errorText(error));
              });
            });
            return steps.then(function () { ok = true; });
          });
        });
        return done.then(function () { return ok ? failed : wanted.map(function (w) { return w.eventId; }); });
      }

      return Promise.all([notifStep, alarmStep]).then(function () { return report; });
    });
  }

  root.CalendarStore = {
    APP_ID: APP_ID,
    APP_NAME: APP_NAME,
    STORE_DIR: STORE_DIR,
    MIGRATION_MARKER: MIGRATION_MARKER,
    VERSION: VERSION,
    LS_KEYS: LS_KEYS,
    COLORS: COLORS,
    REMINDERS: REMINDERS,
    NO_SUBJECT: NO_SUBJECT,
    DEFAULT_SUBJECTS: DEFAULT_SUBJECTS,
    ALARM_PREFIX: ALARM_PREFIX,
    REMINDER_PREFIX: REMINDER_PREFIX,
    newEventId: newEventId,
    normalizeEvent: normalizeEvent,
    normalizeDoc: normalizeDoc,
    readLocalStorage: readLocalStorage,
    nativeFs: nativeFs,
    browserFs: browserFs,
    ensureStore: ensureStore,
    create: create,
    plan: plan,
    reconcile: reconcile,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
