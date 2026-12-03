/*
 * App settings in NativeKit.preferences (Capacitor Preferences).
 *
 * Settings are read synchronously all over the UI, so they are kept in memory
 * and mirrored in a namespaced localStorage cache for the very first paint.
 * Native preferences are the source of truth: they are loaded before the app
 * starts and every write goes to them.
 *
 * Everything is namespaced: the notebook shares its origin with the rest of
 * my-App2.0, so it must never clear or overwrite another page's keys.
 */
import { getNativeKit, waitForNativeKit } from "./bridge";

const NATIVE_PREFIX = "my-notebook.config.";
const CACHE_PREFIX = "nb:";
const memory = new Map<string, string>();
let hydrated = false;

function cache(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function loadCache() {
  const store = cache();
  if (!store) return;
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (!key || !key.startsWith(CACHE_PREFIX)) continue;
    const value = store.getItem(key);
    if (value !== null) memory.set(key.slice(CACHE_PREFIX.length), value);
  }
}
loadCache();

export async function hydratePreferences() {
  if (hydrated) return;
  hydrated = true;
  const nk = await waitForNativeKit();
  if (!nk?.preferences) return;
  try {
    const { keys } = (await nk.preferences.keys()) as { keys: string[] };
    const mine = keys.filter((key) => key.startsWith(NATIVE_PREFIX));
    if (!mine.length) {
      // First run with native storage: move the cached values over.
      await Promise.all(
        [...memory].map(([key, value]) =>
          nk.preferences.set(NATIVE_PREFIX + key, value)
        )
      );
      return;
    }
    const values = await Promise.all(
      mine.map(async (key) => [key, await nk.preferences.get(key)] as const)
    );
    memory.clear();
    const store = cache();
    if (store) {
      for (let i = store.length - 1; i >= 0; i--) {
        const key = store.key(i);
        if (key?.startsWith(CACHE_PREFIX)) store.removeItem(key);
      }
    }
    for (const [key, value] of values) {
      if (typeof value !== "string") continue;
      const name = key.slice(NATIVE_PREFIX.length);
      memory.set(name, value);
      store?.setItem(CACHE_PREFIX + name, value);
    }
  } catch (error) {
    console.error("Could not load native preferences", error);
  }
}

function persist(task: (nk: ReturnType<typeof getNativeKit>) => Promise<unknown>) {
  const nk = getNativeKit();
  if (!nk?.preferences) return;
  task(nk).catch((error) => console.error("Native preferences", error));
}

export const preferences = {
  getItem(key: string): string | null {
    return memory.has(key) ? (memory.get(key) as string) : null;
  },
  setItem(key: string, value: string) {
    memory.set(key, value);
    try {
      cache()?.setItem(CACHE_PREFIX + key, value);
    } catch {
      // cache is optional
    }
    persist((nk) => nk.preferences.set(NATIVE_PREFIX + key, value));
  },
  removeItem(key: string) {
    memory.delete(key);
    cache()?.removeItem(CACHE_PREFIX + key);
    persist((nk) => nk.preferences.remove(NATIVE_PREFIX + key));
  },
  keys(): string[] {
    return [...memory.keys()];
  },
  clear() {
    for (const key of [...memory.keys()]) this.removeItem(key);
  }
};
