/**
 * Item 3: StorageManager (navigator.storage.estimate / persist / persisted).
 *
 * WebView ships navigator.storage, but it reports the WebView's own origin storage, not the
 * brokered sandbox the app's NativeKit files live in, and persist() there always resolves
 * false in a WebView. The shim fills only the methods that are missing or that the WebView
 * cannot answer (per-method detection), and keeps the real ones otherwise.
 *
 * - estimate(): usage = the app's whole on-device footprint (bundle + Data + Cache, the same
 *   total its Storage page shows), quota = the
 *   64 MiB sandbox quota the filesystem broker enforces.
 * - persist(): the user's grant, stored per app in the host (NativeKitWebPlatform.storagePersist).
 *   Resolves false when refused (never rejects for a refusal, spec).
 * - persisted(): the stored flag (false when the host has no plugin).
 */
import { Capacitor } from '@capacitor/core';
import { NativeKitWebPlatform } from '@nativekit/isolated-browser';
import { requireSession, type WebApiFeature } from './types';

export const SANDBOX_QUOTA_BYTES = 64 * 1024 * 1024;

const memoryFlags = new Map<string, boolean>();

async function persistedFlag(appId: string, value?: boolean): Promise<boolean> {
  if (Capacitor.isPluginAvailable('NativeKitWebPlatform')) {
    const result = await NativeKitWebPlatform.storagePersist({ appId, ...(value === undefined ? {} : { persist: value }) });
    return result?.persisted === true;
  }
  // Web/dev build: no host store; the flag lasts for this host page only.
  if (value !== undefined) memoryFlags.set(appId, value);
  return memoryFlags.get(appId) === true;
}

/** The app's persist() flag, for the host's own Storage page (read only). */
export function readPersistedStorageFlag(appId: string): Promise<boolean> {
  return persistedFlag(appId);
}

export const storageManagerFeature: WebApiFeature = {
  id: 'storageManager',
  shims: ['navigator.storage.estimate', 'navigator.storage.persist', 'navigator.storage.persisted'],
  methods: (nativeKit) => ({
    'storageManager.estimate': {
      capability: 'storageManager',
      run: async (context) => {
        const session = requireSession(context);
        const { appStorageUsage } = await import('../app-browser');
        const usage = await appStorageUsage(nativeKit, session.app.id);
        // The same total the app's Storage page shows: bundle + data + cache.
        return { usage: usage.bundle + usage.data + usage.cache, quota: SANDBOX_QUOTA_BYTES };
      },
    },
    'storageManager.persist': {
      capability: 'storageManager',
      // Reached only after the trusted prompt was approved (or the policy allows it).
      run: async (context) => persistedFlag(requireSession(context).app.id, true),
    },
    'storageManager.persisted': {
      capability: 'storageManager',
      run: async (context) => persistedFlag(requireSession(context).app.id),
    },
  }),
  shim: String.raw`
    {
      let storage = navigator.storage;
      if (!storage) { storage = {}; getter(Navigator.prototype, 'storage', () => storage); }
      // WebView's own answers describe the WebView profile, not the NativeKit sandbox: the
      // brokered ones replace them (persist() is always false in a WebView anyway).
      define(storage, 'estimate', function estimate() {
        return callDom('storageManager.estimate', [], 'InvalidStateError').then((result) => ({ usage: Number(result && result.usage) || 0, quota: Number(result && result.quota) || 0 }));
      });
      define(storage, 'persisted', function persisted() {
        return call('storageManager.persisted').then((value) => value === true, () => false);
      });
      define(storage, 'persist', function persist() {
        // A refusal resolves false (spec); it never rejects for one.
        return call('storageManager.persist').then((value) => value === true, () => false);
      });
      permission('persistent-storage', 'storageManager', 'storageManager.persist');
    }`,
};
