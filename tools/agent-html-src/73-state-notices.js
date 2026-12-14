/* Engine state notices the user should actually see.
 *
 * When a saved state file is damaged, the engine sets it aside (quarantines
 * it) and starts that part fresh, then emits `state.corrupt_quarantined`
 * with a plain-English message (json_store.rs). Until now nothing in the UI
 * listened, so the user silently lost that state with no explanation. This
 * module toasts the engine's message once per distinct notice. */
const StateNotices = (() => {
  const seen = new Set();

  function onEvent(type, payload) {
    if (type !== 'state.corrupt_quarantined') return;
    const message = payload && typeof payload.message === 'string' && payload.message.trim()
      ? payload.message.trim()
      : 'A saved file was damaged and has been set aside so nothing was overwritten. The app started that part fresh.';
    if (seen.has(message)) return;
    seen.add(message);
    try { if (typeof toast === 'function') toast(message, { type: 'error' }); } catch (e) { console.warn('state notice', e); }
  }

  function install(app) {
    const runtime = app && app.chat;
    if (!runtime || typeof runtime._onEvent !== 'function' || runtime._stateNoticeWrapped) return;
    const base = runtime._onEvent.bind(runtime);
    runtime._stateNoticeWrapped = true;
    runtime._onEvent = (event) => {
      try {
        const type = (event && (event.eventType ?? event.type)) || '';
        if (type === 'state.corrupt_quarantined') {
          let payload = (event && (event.payloadJson ?? event.payload ?? event.data)) || {};
          if (typeof payload === 'string') { try { payload = JSON.parse(payload); } catch (e) { payload = {}; } }
          onEvent(type, payload);
        }
      } catch (e) { console.warn('state notice', e); }
      return base(event);
    };
  }

  const out = { install, onEvent };
  if (typeof window !== 'undefined') window.__stateNotices = out;
  return out;
})();
