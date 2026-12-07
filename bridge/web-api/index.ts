/**
 * Registry of the mini-app web-platform API features (WEB_API_TODO.md). app-browser.ts merges
 * their broker methods, `@subscribe` listeners, page shims and release hooks; the policy data
 * lives in ./policy.ts.
 */
import { Capacitor } from '@capacitor/core';
import { NativeKitWebPlatform } from '@nativekit/isolated-browser';
import { WEB_API_PRELUDE } from './prelude';
import { fileSystemAccessFeature } from './file-system-access';
import { networkInformationFeature } from './network-information';
import { backgroundSyncFeature, webPushFeature } from './push-sync';
import { shareFilesFeature } from './share-files';
import { speechRecognitionFeature } from './speech-recognition';
import { speechSynthesisFeature } from './speech-synthesis';
import { storageManagerFeature } from './storage-manager';
import { wakeLockFeature } from './wake-lock';
import { mediaSessionFeature } from './media-session';
import { dropSessionHandles, type WebApiEmit, type WebApiFeature, type WebApiListener, type WebApiMethod, type WebApiSession } from './types';
import { screenOrientationFeature } from './screen-orientation';
import { pictureInPictureFeature } from './picture-in-picture';
import { webNfcFeature } from './web-nfc';
import { clipboardReadFeature } from './clipboard-read';
import { contactPickerFeature } from './contact-picker';
import { badgingFeature } from './badging';
import { barcodeDetectorFeature } from './barcode-detector';
import { shareTargetFeature } from './share-target';
import { bluetoothFeature } from './bluetooth';
import { serialFeature } from './serial';
import { webRuntimeFeature } from './web-runtime';

export const WEB_API_FEATURES: readonly WebApiFeature[] = Object.freeze([
  shareFilesFeature,
  networkInformationFeature,
  storageManagerFeature,
  fileSystemAccessFeature,
  webPushFeature,
  backgroundSyncFeature,
  speechRecognitionFeature,
  speechSynthesisFeature,
  wakeLockFeature,
  mediaSessionFeature,
  screenOrientationFeature,
  pictureInPictureFeature,
  webNfcFeature,
  clipboardReadFeature,
  contactPickerFeature,
  badgingFeature,
  barcodeDetectorFeature,
  shareTargetFeature,
  bluetoothFeature,
  serialFeature,
  webRuntimeFeature,
]);

/** Every broker method of the web-platform features (also offered on window.NativeKit). */
export function webApiMethods(nativeKit: any): Record<string, WebApiMethod> {
  return Object.assign({}, ...WEB_API_FEATURES.map((feature) => feature.methods?.(nativeKit) ?? {}));
}

export function webApiListeners(nativeKit: any, session: WebApiSession, emit: WebApiEmit, options: any): Record<string, WebApiListener> {
  return Object.assign({}, ...WEB_API_FEATURES.map((feature) => feature.listeners?.(nativeKit, session, emit, options) ?? {}));
}

export const WEB_API_LONG_METHODS: readonly string[] = Object.freeze(WEB_API_FEATURES.flatMap((feature) => feature.longMethods ?? []));

/** The standard API names the feature shims provide. */
export const WEB_API_FEATURE_SHIMS: readonly string[] = Object.freeze(WEB_API_FEATURES.flatMap((feature) => feature.shims));

/** Page source: the prelude plus every feature shim, each in its own try block. */
export function webApiFeatureShimSource(): string {
  const blocks = WEB_API_FEATURES.map((feature) => `    // ${feature.id}\n    try {\n${feature.shim}\n    } catch (error) { try { console.warn('NativeKit web API shim failed: ${feature.id}', error); } catch {} }`);
  return `${WEB_API_PRELUDE}\n${blocks.join('\n')}`;
}

/** Frees everything a closed session still holds. Never throws. */
export async function releaseWebApiSession(session: WebApiSession): Promise<void> {
  await Promise.all(WEB_API_FEATURES.map(async (feature) => { try { await feature.release?.(session); } catch { /* best effort */ } }));
  // Native resources the session still runs (a speech recognizer, open writers).
  if (Capacitor.isPluginAvailable('NativeKitWebPlatform')) {
    try { await NativeKitWebPlatform.releaseSession({ sessionId: session.id }); } catch { /* best effort */ }
  }
  dropSessionHandles(session.id);
}
