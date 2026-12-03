/*
 * my-App2.0 native bridge access for the notebook.
 *
 * The notebook runs as a page inside the my-App2.0 shell. NativeKit (bridge/
 * nativekit.ts) is loaded into the page by the shell and talks to Capacitor
 * plugins: Preferences, SecureStorage, SQLite, Filesystem, Share, Browser and
 * NativeKitCustom alarms. Workers never see it, so every native call happens
 * on the main thread.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
export type NativeKit = any;

declare global {
  interface Window {
    NativeKit?: NativeKit;
    Capacitor?: any;
  }
}

let cached: NativeKit | null | undefined;
let waiting: Promise<NativeKit | null> | undefined;

function current(): NativeKit | null {
  const nk = globalThis.window?.NativeKit;
  return nk && typeof nk === "object" ? nk : null;
}

export function isNativeApp(): boolean {
  const cap = globalThis.window?.Capacitor;
  return !!(
    current() ||
    (cap && typeof cap.isNativePlatform === "function" && cap.isNativePlatform())
  );
}

/** NativeKit once it is ready, or null in a plain browser (dev). */
export function getNativeKit(): NativeKit | null {
  if (cached) return cached;
  const nk = current();
  if (nk) cached = nk;
  return nk;
}

/** Waits for the shell to load NativeKit (it is a deferred script). */
export function waitForNativeKit(timeoutMs = 4000): Promise<NativeKit | null> {
  const nk = getNativeKit();
  if (nk) return Promise.resolve(nk);
  if (!isNativeApp()) return Promise.resolve(null);
  if (waiting) return waiting;
  waiting = new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      const ready = getNativeKit();
      if (ready) return resolve(ready);
      if (Date.now() - started > timeoutMs) return resolve(null);
      setTimeout(tick, 25);
    };
    window.addEventListener("nativekit:ready", tick, { once: true });
    tick();
  });
  return waiting;
}

/** True when the NativeKit namespace and method exist on this build. */
export function hasNative(path: string): boolean {
  let node: any = getNativeKit();
  for (const part of path.split(".")) {
    if (!node) return false;
    node = node[part];
  }
  return typeof node === "function" || (!!node && typeof node === "object");
}
