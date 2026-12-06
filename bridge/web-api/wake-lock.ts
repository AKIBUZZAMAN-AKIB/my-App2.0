/**
 * Item 8: Screen Wake Lock (navigator.wakeLock.request('screen'), WakeLockSentinel).
 *
 * Android WebView ships navigator.wakeLock but rejects every request (no permission
 * delegate), so the real one is tried first and the shim only answers when it fails. Host
 * side: the first sentinel of a session sets FLAG_KEEP_SCREEN_ON on the session's slot window
 * (slot control `wakeLock.set`), the last released one clears it. Sentinels are released when
 * the document becomes hidden (spec) and when the slot window leaves the screen.
 */
import { dropHandle, findHandles, getHandle, putHandle, requireSession, slotControl, onSlotEvent, webApiError, type WebApiFeature, type WebApiSession } from './types';

const SENTINEL = 'wakelock';
const sessionsById = new Map<string, WebApiSession>();

async function applyFlag(session: WebApiSession): Promise<void> {
  const on = findHandles(session, SENTINEL).length > 0;
  await slotControl(session, 'wakeLock.set', { on });
}

// The slot window left the screen: every sentinel of that session is released.
onSlotEvent('visibility.changed', (sessionId, data) => {
  const session = sessionsById.get(sessionId);
  if (!session || data?.visible !== false) return;
  for (const [id] of findHandles(session, SENTINEL)) dropHandle(session, id);
  void applyFlag(session).catch(() => undefined);
});

export const wakeLockFeature: WebApiFeature = {
  id: 'wakeLock',
  shims: ['navigator.wakeLock', 'WakeLock', 'WakeLockSentinel'],
  methods: () => ({
    'wakeLock.request': {
      capability: 'wakeLock',
      run: async (context, [options]) => {
        const session = requireSession(context);
        if ((options?.type ?? 'screen') !== 'screen') throw webApiError('TYPE', "The provided value is not a valid enum value of type WakeLockType");
        const handle = putHandle(session, SENTINEL, { createdAt: Date.now() });
        sessionsById.set(session.id, session);
        try { await applyFlag(session); }
        catch (error: any) { dropHandle(session, handle); throw webApiError(error?.code === 'NOT_SUPPORTED' ? 'NOT_SUPPORTED' : 'NOT_ALLOWED', 'The screen wake lock could not be acquired'); }
        return { handle, type: 'screen' };
      },
    },
    'wakeLock.release': {
      capability: 'wakeLock',
      run: async (context, [options]) => {
        const session = requireSession(context);
        getHandle(session, SENTINEL, options?.handle);
        dropHandle(session, options?.handle);
        await applyFlag(session).catch(() => undefined);
        return {};
      },
    },
  }),
  release: async (session) => {
    const held = findHandles(session, SENTINEL).length > 0;
    sessionsById.delete(session.id);
    if (held) await slotControl(session, 'wakeLock.set', { on: false }).catch(() => undefined);
  },
  shim: String.raw`
    {
      const realWakeLock = navigator.wakeLock && typeof navigator.wakeLock.request === 'function' ? navigator.wakeLock : null;
      const realRequest = realWakeLock ? realWakeLock.request.bind(realWakeLock) : null;
      permission('screen-wake-lock', 'wakeLock', 'wakeLock.request');
      const KEY = {};
      const states = new WeakMap();
      const active = new Set();
      class WakeLockSentinel extends EventTarget {
        constructor(key, handle) {
          super();
          if (key !== KEY) throw new TypeError('Illegal constructor');
          states.set(this, { released: false, handle });
          this.onrelease = null;
        }
        get released() { return states.get(this).released; }
        get type() { return 'screen'; }
        release() {
          const s = states.get(this);
          if (!s || s.released) return Promise.resolve();
          s.released = true;
          active.delete(this);
          const handle = s.handle;
          fire(this, 'release');
          return call('wakeLock.release', { handle }).then(() => undefined, () => undefined);
        }
      }
      class WakeLock {
        constructor(key) { if (key !== KEY) throw new TypeError('Illegal constructor'); }
        request(type) {
          return Promise.resolve().then(async () => {
            const kind = type === undefined ? 'screen' : String(type);
            if (kind !== 'screen') throw new TypeError("Failed to execute 'request' on 'WakeLock': The provided value '" + kind + "' is not a valid enum value of type WakeLockType.");
            if (!isTop()) throw dom('NotAllowedError', 'Wake locks are only available to the top-level document');
            if (hidden()) throw dom('NotAllowedError', 'The requesting page is not visible');
            if (realRequest) {
              try { return await realRequest(kind); } catch { /* WebView rejects: fall back to the host. */ }
            }
            const result = await callDom('wakeLock.request', [{ type: kind }], 'NotAllowedError');
            const sentinel = new WakeLockSentinel(KEY, result && result.handle);
            active.add(sentinel);
            if (hidden()) { sentinel.release(); throw dom('NotAllowedError', 'The requesting page is not visible'); }
            return sentinel;
          });
        }
      }
      const wakeLock = new WakeLock(KEY);
      if (typeof document !== 'undefined' && document.addEventListener) {
        document.addEventListener('visibilitychange', () => { if (hidden()) for (const sentinel of Array.from(active)) sentinel.release(); });
      }
      define(window, 'WakeLock', WakeLock);
      define(window, 'WakeLockSentinel', WakeLockSentinel);
      getter(Navigator.prototype, 'wakeLock', () => wakeLock);
      if (Object.prototype.hasOwnProperty.call(navigator, 'wakeLock')) getter(navigator, 'wakeLock', () => wakeLock);
    }`,
};
