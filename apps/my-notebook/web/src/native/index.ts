/*
 * my-App2.0 native layer for the notebook.
 *
 *   preferences.ts   settings      -> NativeKit.preferences
 *   kv-store.ts      app storage   -> NativeKit.sqlite (native SQLite)
 *   secure-store.ts  database key  -> NativeKit.secureStorage (Keystore)
 *   file-store.ts    attachments   -> NativeKit.filesystem (Data)
 *   files.ts         export/backup -> NativeKit.filesystem (Documents) + share
 *   reminders.ts     reminders     -> NativeKit.alarms (AlarmManager)
 *   links.ts         links         -> NativeKit.browser
 */
import { waitForNativeKit } from "./bridge";
import { hydratePreferences } from "./preferences";
import { installNativeLinks } from "./links";

let started: Promise<void> | undefined;

export function initNative(): Promise<void> {
  if (!started) {
    started = (async () => {
      const nk = await waitForNativeKit();
      if (!nk) return;
      await hydratePreferences();
      installNativeLinks();
    })().catch((error) => console.error("Native init failed", error));
  }
  return started;
}

export { isNativeApp, getNativeKit } from "./bridge";
