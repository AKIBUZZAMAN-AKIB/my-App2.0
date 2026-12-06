import { registerPlugin } from '@capacitor/core';

export const NativeKitIsolatedBrowser = registerPlugin('NativeKitIsolatedBrowser');

/** Host-process web-platform backing for mini apps (SAF, speech, contacts, BLE, NFC, USB serial, ...). Android only. */
export const NativeKitWebPlatform = registerPlugin('NativeKitWebPlatform');
