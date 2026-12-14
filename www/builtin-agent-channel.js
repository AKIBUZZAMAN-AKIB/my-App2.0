/*
 * Page side of the built-in page agent tools (bridge/builtin-page-tools.ts).
 *
 * A main app page that offers agent tools loads this file and declares its app id:
 *
 *   <script src="builtin-agent-channel.js" data-app-id="com.akib.calendar"></script>
 *
 * 1. Live refresh. After the agent changes the page's data, the host posts a "notify" message
 *    on a BroadcastChannel and writes a stamp in localStorage. An open page calls the handler it
 *    registered with NKBuiltinAgent.onRefresh(fn); a page without one reloads (when it is
 *    hidden, it reloads the moment it is shown again), so it never keeps stale data in memory
 *    and overwrites the agent's change with its next save. A page that was not open at all
 *    reads the new data when it opens, as usual.
 * 2. Hidden tools. When the page is loaded with ?nkAgentHidden=1&nkAgentSession=..., it is a
 *    hidden copy that answers one request: the page calls NKBuiltinAgent.serve({ topic: fn })
 *    and must not touch storage (the host hands it the stored data in payload.data).
 *    NKBuiltinAgent.hidden tells the page it runs that way.
 */
(function () {
  'use strict';
  if (window.NKBuiltinAgent) return;
  var CHANNEL = 'nativekit.builtin-pages.v1';
  var STAMP_PREFIX = 'nativekit.builtinPages.changed.';
  var script = document.currentScript;
  var appId = (script && script.getAttribute('data-app-id')) || '';
  var params;
  try { params = new URLSearchParams(window.location.search); } catch (e) { params = { get: function () { return null; } }; }
  var hidden = params.get('nkAgentHidden') === '1';
  var session = params.get('nkAgentSession') || '';
  var refreshHandlers = [];
  var pendingRefresh = null;
  var lastStamp = 0;
  var channel = null;
  try { channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL) : null; } catch (e) { channel = null; }

  function post(message) {
    var data = Object.assign({ v: 1, nkBuiltin: true, appId: appId }, message);
    try { if (channel) channel.postMessage(data); } catch (e) { /* closed */ }
    try { if (window.parent && window.parent !== window) window.parent.postMessage(data, window.location.origin); } catch (e) { /* no parent */ }
  }

  function runRefresh(info) {
    if (!refreshHandlers.length) {
      if (document.visibilityState === 'hidden') { pendingRefresh = info; return; }
      window.location.reload();
      return;
    }
    refreshHandlers.forEach(function (fn) {
      try { Promise.resolve(fn(info)).catch(function (e) { console.error('refresh failed', e); }); }
      catch (e) { console.error('refresh failed', e); }
    });
  }

  function onNotify(topic, stamp, payload) {
    if (hidden) return;
    if (typeof stamp === 'number') {
      // A stamp from the far future would make every later real notify look
      // stale forever. Real stamps are Date.now() at send time.
      if (!isFinite(stamp) || stamp > Date.now() + 5 * 60 * 1000) return;
      if (stamp <= lastStamp) return;
      lastStamp = stamp;
    }
    runRefresh({ topic: topic, payload: payload });
  }

  var serveHandlers = null;
  var seenRequests = {};
  function onRequest(data) {
    if (!hidden || data.session !== session || !serveHandlers || seenRequests[data.id]) return;
    seenRequests[data.id] = true;
    var fn = serveHandlers[data.topic];
    if (typeof fn !== 'function') { post({ type: 'reply', session: session, id: data.id, ok: false, error: 'This page has no handler for ' + data.topic }); return; }
    Promise.resolve().then(function () { return fn(data.payload || {}); }).then(function (result) {
      post({ type: 'reply', session: session, id: data.id, ok: true, payload: result });
    }, function (error) {
      post({ type: 'reply', session: session, id: data.id, ok: false, error: String(error && error.message || error) });
    });
  }

  function receive(data) {
    if (!data || data.v !== 1 || data.nkBuiltin !== true || data.appId !== appId) return;
    if (data.type === 'notify') onNotify(data.topic, data.stamp, data.payload);
    else if (data.type === 'request') onRequest(data);
  }
  if (channel) channel.onmessage = function (event) { receive(event && event.data); };
  window.addEventListener('message', function (event) {
    // Only our own origin may notify/request. A sandboxed frame reports
    // origin 'null' and must not be able to force a reload (losing unsaved
    // form state) or poison the stamp. The hidden serve copy is same-origin.
    if (event.origin !== window.location.origin) return;
    receive(event.data);
  });

  if (!hidden) {
    // A WebView without BroadcastChannel (or a page in another tab) still learns of the change.
    window.addEventListener('storage', function (event) {
      if (!event || event.key !== STAMP_PREFIX + appId || !event.newValue) return;
      try { var info = JSON.parse(event.newValue); onNotify(info.topic, info.stamp, undefined); } catch (e) { /* ignore */ }
    });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && pendingRefresh) { var info = pendingRefresh; pendingRefresh = null; runRefresh(info); }
    });
    try {
      var stored = JSON.parse(window.localStorage.getItem(STAMP_PREFIX + appId) || 'null');
      if (stored && typeof stored.stamp === 'number' && isFinite(stored.stamp) && stored.stamp <= Date.now() + 5 * 60 * 1000) lastStamp = stored.stamp;
    } catch (e) { /* ignore */ }
  }

  window.NKBuiltinAgent = {
    appId: appId,
    hidden: hidden,
    /** fn({ topic, payload }) runs after the agent changed this page's data. */
    onRefresh: function (fn) { if (typeof fn === 'function') refreshHandlers.push(fn); },
    /** Hidden copy only: handlers by topic; each gets the payload (with .data) and returns the answer. */
    serve: function (handlers) {
      if (!hidden) return;
      serveHandlers = handlers || {};
      post({ type: 'ready', session: session });
    },
  };
})();
