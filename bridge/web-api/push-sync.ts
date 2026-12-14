/**
 * Item 5: Push + Background Sync as NativeKit events (there is no service worker in a mini
 * app, so there is no PushManager / SyncManager on a ServiceWorkerRegistration).
 *
 * NativeKit.webPush: subscribe() registers the host with FCM (@capacitor/push-notifications)
 * and records the app as subscribed; its server sends FCM data messages with
 * data.nativeKitAppBrowserId = <app id>, delivered to onMessage(cb) while the app is open.
 * The subscription carries the device FCM token and the app id; there are no Web Push
 * (VAPID / aes128gcm) keys, so getKey() returns null.
 *
 * NativeKit.backgroundSync: register(tag) stores the tag (host preferences, per app). A tag
 * fires once, to the app's onSync(cb) listeners, as soon as the device is online and the
 * app is open: at once when online, else on the next offline -> online transition or on the
 * next launch (when the app subscribes again). It is removed after it fired.
 */
import { boundedText, requireSession, webApiError, type WebApiEmit, type WebApiFeature } from './types';

const PUSH_APPS_KEY = 'nativekit.webApi.push.apps';
const PUSH_TOKEN_KEY = 'nativekit.webApi.push.token';
const SYNC_KEY = (appId: string) => `nativekit.webApi.sync.${appId}`;
export const MAX_SYNC_TAGS = 32;

async function readJson<T>(nativeKit: any, key: string, fallback: T): Promise<T> {
  try {
    const raw = await nativeKit.preferences.get(key);
    if (raw == null) return fallback;
    const value = JSON.parse(String(raw));
    return value ?? fallback;
  } catch { return fallback; }
}
async function writeJson(nativeKit: any, key: string, value: unknown): Promise<void> {
  await nativeKit.preferences.set(key, JSON.stringify(value));
}

let storageChain: Promise<unknown> = Promise.resolve();
function serial<T>(action: () => Promise<T>): Promise<T> {
  const next = storageChain.then(action, action);
  storageChain = next.catch(() => undefined);
  return next;
}

function subscriptionFor(appId: string, token: string) {
  return { endpoint: `fcm:${token}`, token, appId, expirationTime: null, transport: 'fcm' };
}

/**
 * F10: the device push token lives in secure storage (KeyStore/Keychain),
 * not plaintext Preferences. Builds without secure storage (web/dev) keep
 * the old preferences slot; a legacy plaintext token is migrated on read
 * and the plaintext copy removed.
 */
async function storeToken(nativeKit: any, token: string): Promise<void> {
  if (typeof nativeKit.secureStorage?.set === 'function') {
    await nativeKit.secureStorage.set(PUSH_TOKEN_KEY, token);
    try { await nativeKit.preferences.remove(PUSH_TOKEN_KEY); } catch { /* legacy slot only */ }
    return;
  }
  await nativeKit.preferences.set(PUSH_TOKEN_KEY, token);
}

async function readToken(nativeKit: any): Promise<string | null> {
  if (typeof nativeKit.secureStorage?.get === 'function') {
    const secure = await nativeKit.secureStorage.get(PUSH_TOKEN_KEY).catch(() => null);
    if (secure) return String(secure);
    const legacy = await nativeKit.preferences.get(PUSH_TOKEN_KEY).catch(() => null);
    if (legacy) {
      // Best-effort migration: if the secure store throws (keystore locked /
      // invalidated), the legacy token is still the subscription — return it
      // and leave the plaintext copy in place for the next attempt instead
      // of failing getSubscription outright.
      try { await storeToken(nativeKit, String(legacy)); } catch { /* retry next read */ }
      return String(legacy);
    }
    return null;
  }
  const token = await nativeKit.preferences.get(PUSH_TOKEN_KEY);
  return token ? String(token) : null;
}

function mapPushError(error: any): Error {
  const message = String(error?.message ?? error ?? '');
  if (/feature|disabled|not implemented|unimplemented|not available/i.test(message)) return webApiError('NOT_SUPPORTED', 'Push messaging is not available in this build');
  if (/denied|permission/i.test(message)) return webApiError('NOT_ALLOWED', 'Notification permission was denied');
  return webApiError('OPERATION', message || 'Push registration failed');
}

/** Registers with FCM and resolves the device token (cached for later getSubscription). */
async function registerToken(nativeKit: any): Promise<string> {
  let removeOk: any; let removeErr: any;
  try {
    const token = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Push registration timed out')), 30_000);
      Promise.all([
        nativeKit.push.onRegistration((value: any) => { clearTimeout(timer); resolve(String(value?.value ?? '')); }),
        nativeKit.push.onRegistrationError((value: any) => { clearTimeout(timer); reject(new Error(String(value?.error ?? 'Push registration failed'))); }),
      ]).then(([ok, err]) => { removeOk = ok; removeErr = err; return nativeKit.push.register(); }).catch((error: unknown) => { clearTimeout(timer); reject(error); });
    });
    if (!token) throw new Error('Push registration returned no token');
    await storeToken(nativeKit, token);
    return token;
  } catch (error) {
    throw mapPushError(error);
  } finally {
    try { await removeOk?.remove?.(); } catch { /* ignore */ }
    try { await removeErr?.remove?.(); } catch { /* ignore */ }
  }
}

export const webPushFeature: WebApiFeature = {
  id: 'webPush',
  shims: ['NativeKit.webPush'],
  longMethods: ['webPush.subscribe'],
  methods: (nativeKit) => ({
    'webPush.subscribe': {
      capability: 'webPush',
      run: async (context) => {
        const session = requireSession(context);
        const token = await registerToken(nativeKit);
        await serial(async () => {
          const apps = new Set(await readJson<string[]>(nativeKit, PUSH_APPS_KEY, []));
          apps.add(session.app.id);
          await writeJson(nativeKit, PUSH_APPS_KEY, Array.from(apps));
        });
        return subscriptionFor(session.app.id, token);
      },
    },
    'webPush.getSubscription': {
      capability: 'webPush',
      run: async (context) => {
        const session = requireSession(context);
        const apps = await readJson<string[]>(nativeKit, PUSH_APPS_KEY, []);
        if (!apps.includes(session.app.id)) return null;
        const token = await readToken(nativeKit);
        return token ? subscriptionFor(session.app.id, token) : null;
      },
    },
    'webPush.unsubscribe': {
      capability: 'webPush',
      // Other apps may still use the device token: only this app's subscription ends.
      run: async (context) => serial(async () => {
        const session = requireSession(context);
        const apps = await readJson<string[]>(nativeKit, PUSH_APPS_KEY, []);
        if (!apps.includes(session.app.id)) return false;
        await writeJson(nativeKit, PUSH_APPS_KEY, apps.filter((id) => id !== session.app.id));
        return true;
      }),
    },
  }),
  listeners: (nativeKit, session, emit) => ({
    'webPush.message': {
      capability: 'webPush',
      setup: async () => {
        requireSession({ app: session.app, session });
        return nativeKit.push.onReceived(async (payload: any) => {
          if (payload?.data?.nativeKitAppBrowserId !== session.app.id) return;
          const apps = await readJson<string[]>(nativeKit, PUSH_APPS_KEY, []);
          if (!apps.includes(session.app.id)) return;
          const { nativeKitAppBrowserId: _marker, ...data } = payload.data ?? {};
          emit({ id: String(payload?.id ?? ''), ...(payload?.title == null ? {} : { title: String(payload.title).slice(0, 500) }), ...(payload?.body == null ? {} : { body: String(payload.body).slice(0, 4_000) }), data });
        });
      },
    },
  }),
  shim: String.raw`
    {
      const push = kit().webPush || (kit().webPush = {});
      const raw = { subscribe: push.subscribe, getSubscription: push.getSubscription, unsubscribe: push.unsubscribe };
      const wrap = (value) => value ? Object.assign({}, value, {
        getKey: () => null,
        toJSON: () => ({ endpoint: value.endpoint, expirationTime: null, token: value.token, appId: value.appId }),
        unsubscribe: () => callDom('webPush.unsubscribe', [], 'InvalidStateError'),
      }) : null;
      push.subscribe = (options) => {
        try { requireActivation('webPush.subscribe'); } catch (error) { return Promise.reject(error); }
        return callDom('webPush.subscribe', [options || {}], 'NotAllowedError').then(wrap);
      };
      push.getSubscription = () => callDom('webPush.getSubscription', [], 'InvalidStateError').then(wrap);
      push.unsubscribe = () => callDom('webPush.unsubscribe', [], 'InvalidStateError');
      push.onMessage = (callback) => kit().subscribe('webPush.message', (message) => { try { callback(message); } catch (error) { setTimeout(() => { throw error; }); } });
      void raw;
      permission('push', 'webPush', 'webPush.subscribe');
    }`,
};

// ---- Background Sync -------------------------------------------------------------------

const syncListeners = new Map<string, Set<WebApiEmit>>();
let networkWatch: Promise<any> | undefined;
let syncing = new Set<string>();

export function validSyncTag(tag: unknown): string {
  const text = boundedText(tag, 256, 'Sync tag');
  if (!text) throw webApiError('TYPE', 'Sync tag must not be empty');
  return text;
}

async function trySync(nativeKit: any, appId: string): Promise<void> {
  const listeners = syncListeners.get(appId);
  if (!listeners?.size || syncing.has(appId)) return;
  syncing.add(appId);
  try {
    let online = false;
    try { online = (await nativeKit.network.status())?.connected === true; } catch { online = false; }
    if (!online) return;
    const fired = await serial(async () => {
      const tags = await readJson<string[]>(nativeKit, SYNC_KEY(appId), []);
      if (!tags.length) return [];
      await writeJson(nativeKit, SYNC_KEY(appId), []);
      return tags;
    });
    for (const tag of fired) for (const emit of syncListeners.get(appId) ?? []) emit({ tag, lastChance: true });
  } finally { syncing.delete(appId); }
}

function watchNetwork(nativeKit: any): void {
  if (networkWatch) return;
  networkWatch = Promise.resolve().then(() => nativeKit.network.onChange((status: any) => {
    if (status?.connected !== true) return;
    for (const appId of syncListeners.keys()) void trySync(nativeKit, appId);
  })).catch(() => { networkWatch = undefined; });
}

export const backgroundSyncFeature: WebApiFeature = {
  id: 'backgroundSync',
  shims: ['NativeKit.backgroundSync'],
  methods: (nativeKit) => ({
    'backgroundSync.register': {
      capability: 'backgroundSync',
      run: async (context, [tag]) => {
        const session = requireSession(context);
        const value = validSyncTag(tag);
        await serial(async () => {
          const tags = await readJson<string[]>(nativeKit, SYNC_KEY(session.app.id), []);
          if (tags.includes(value)) return;
          if (tags.length >= MAX_SYNC_TAGS) throw webApiError('QUOTA', `At most ${MAX_SYNC_TAGS} sync tags`);
          await writeJson(nativeKit, SYNC_KEY(session.app.id), [...tags, value]);
        });
        setTimeout(() => { void trySync(nativeKit, session.app.id); }, 0);
        return {};
      },
    },
    'backgroundSync.getTags': {
      capability: 'backgroundSync',
      run: async (context) => readJson<string[]>(nativeKit, SYNC_KEY(requireSession(context).app.id), []),
    },
    'backgroundSync.unregister': {
      capability: 'backgroundSync',
      run: async (context, [tag]) => serial(async () => {
        const session = requireSession(context);
        const value = validSyncTag(tag);
        const tags = await readJson<string[]>(nativeKit, SYNC_KEY(session.app.id), []);
        await writeJson(nativeKit, SYNC_KEY(session.app.id), tags.filter((item) => item !== value));
        return tags.includes(value);
      }),
    },
  }),
  listeners: (nativeKit, session, emit) => ({
    'backgroundSync.sync': {
      capability: 'backgroundSync',
      setup: async () => {
        requireSession({ app: session.app, session });
        let listeners = syncListeners.get(session.app.id);
        if (!listeners) { listeners = new Set(); syncListeners.set(session.app.id, listeners); }
        listeners.add(emit);
        watchNetwork(nativeKit);
        setTimeout(() => { void trySync(nativeKit, session.app.id); }, 0);
        return { remove: () => { listeners!.delete(emit); if (!listeners!.size) syncListeners.delete(session.app.id); } };
      },
    },
  }),
  shim: String.raw`
    {
      const sync = kit().backgroundSync || (kit().backgroundSync = {});
      sync.register = (tag) => callDom('backgroundSync.register', [String(tag)], 'NotAllowedError').then(() => undefined);
      sync.getTags = () => callDom('backgroundSync.getTags', [], 'InvalidStateError');
      sync.unregister = (tag) => callDom('backgroundSync.unregister', [String(tag)], 'InvalidStateError');
      sync.onSync = (callback) => kit().subscribe('backgroundSync.sync', (event) => { try { callback(event); } catch (error) { setTimeout(() => { throw error; }); } });
      permission('background-sync', 'backgroundSync', 'backgroundSync.register');
    }`,
};
