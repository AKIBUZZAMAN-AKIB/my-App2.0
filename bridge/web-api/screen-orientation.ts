/**
 * Item 10: Screen Orientation lock (screen.orientation.lock(type) / unlock()).
 *
 * WebView's own lock() rejects with NotSupportedError outside fullscreen, so the real one is
 * tried first and only that error falls back to the host: setRequestedOrientation on the
 * session's slot activity (slot control `orientation.lock` / `orientation.unlock`).
 */
import { requireSession, slotControl, webApiError, type WebApiFeature, type WebApiSession } from './types';

export const ORIENTATION_LOCK_TYPES = ['any', 'natural', 'landscape', 'portrait', 'portrait-primary', 'portrait-secondary', 'landscape-primary', 'landscape-secondary'] as const;
const lockedSessions = new Set<string>();

export const screenOrientationFeature: WebApiFeature = {
  id: 'screenOrientation',
  shims: ['screen.orientation.lock', 'screen.orientation.unlock'],
  methods: () => ({
    'screenOrientation.lock': {
      capability: 'screenOrientation',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const type = String(options?.type ?? '');
        if (!(ORIENTATION_LOCK_TYPES as readonly string[]).includes(type)) throw webApiError('TYPE', `The provided value '${type}' is not a valid enum value of type OrientationLockType.`);
        await slotControl(session, 'orientation.lock', { type });
        lockedSessions.add(session.id);
        return { type };
      },
    },
    'screenOrientation.unlock': {
      capability: 'screenOrientation',
      run: async (context) => {
        const session = requireSession(context);
        if (!lockedSessions.has(session.id)) return {};
        lockedSessions.delete(session.id);
        await slotControl(session, 'orientation.unlock').catch(() => undefined);
        return {};
      },
    },
  }),
  release: (session: WebApiSession) => { lockedSessions.delete(session.id); },
  shim: String.raw`
    if (typeof screen !== 'undefined' && screen.orientation) {
      const orientation = screen.orientation;
      const proto = Object.getPrototypeOf(orientation) || orientation;
      const realLock = typeof proto.lock === 'function' ? proto.lock : null;
      const realUnlock = typeof proto.unlock === 'function' ? proto.unlock : null;
      const TYPES = ['any', 'natural', 'landscape', 'portrait', 'portrait-primary', 'portrait-secondary', 'landscape-primary', 'landscape-secondary'];
      let pending = null;
      let hostLocked = false;
      const lock = function lock(type) {
        const self = this;
        return new Promise((resolve, reject) => {
          if (arguments.length < 1) { reject(new TypeError("Failed to execute 'lock' on 'ScreenOrientation': 1 argument required, but only 0 present.")); return; }
          const kind = String(type);
          if (!TYPES.includes(kind)) { reject(new TypeError("Failed to execute 'lock' on 'ScreenOrientation': The provided value '" + kind + "' is not a valid enum value of type OrientationLockType.")); return; }
          if (hidden()) { reject(dom('SecurityError', 'The document is not visible')); return; }
          if (pending) pending.reject(dom('AbortError', 'A call to screen.orientation.lock() or screen.orientation.unlock() canceled this call.'));
          const mine = { reject };
          pending = mine;
          const settle = (fn, value) => { if (pending !== mine) return; pending = null; fn(value); };
          const viaHost = () => callDom('screenOrientation.lock', [{ type: kind }], 'NotSupportedError').then(() => { hostLocked = true; settle(resolve); }, (error) => settle(reject, error));
          if (!realLock) { viaHost(); return; }
          Promise.resolve().then(() => realLock.call(self, kind)).then(() => settle(resolve), (error) => {
            if (error && error.name === 'NotSupportedError') viaHost();
            else settle(reject, error);
          });
        });
      };
      const unlock = function unlock() {
        if (pending) { const old = pending; pending = null; old.reject(dom('AbortError', 'A call to screen.orientation.lock() or screen.orientation.unlock() canceled this call.')); }
        if (realUnlock) { try { realUnlock.call(this); } catch {} }
        if (hostLocked) { hostLocked = false; call('screenOrientation.unlock').catch(() => {}); }
      };
      define(proto, 'lock', lock);
      define(proto, 'unlock', unlock);
    }`,
};
