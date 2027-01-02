import type { Plugin, PluginListenerHandle } from '@capacitor/core';

/**
 * What the device can actually do with alarms right now.
 * `exact` says whether a newly scheduled alarm will be armed exactly;
 * `exactPermissionGranted` is the Android "Alarms & reminders" grant on its
 * own (absent on iOS / older native builds). No arming mode is exempt from
 * that grant: `setAlarmClock` requires SCHEDULE_EXACT_ALARM too (it throws
 * SecurityException without it; Android 14+ denies it by default), so
 * `exact: false` on Android means the permission is missing whatever
 * `mode` says — and revoking it deletes exact alarms already armed.
 */
export interface AlarmCapabilities {
  platform?: string;
  exact: boolean;
  fullScreen: boolean;
  alarmKit: boolean;
  /** Android only: "Alarms & reminders" (SCHEDULE_EXACT_ALARM) granted. */
  exactPermissionGranted?: boolean;
  /** Android only: true while battery optimisation may stop the app. */
  batteryOptimized?: boolean;
  /** How alarms are armed, e.g. 'alarm-clock' | 'exact-and-allow-while-idle' | 'inexact-fallback'. */
  mode?: string;
  fallback?: string;
  manufacturer?: string;
  sdk?: number;
  notificationsEnabled?: boolean;
  [key: string]: unknown;
}

/**
 * One stored alarm as scheduleAlarm/listAlarms report it. `exact: false` (or
 * `platformMode: 'inexact-fallback'`) means the OS may deliver it late;
 * callers must not present such an alarm as set for the exact minute.
 */
export interface ScheduledAlarmRecord {
  id: string;
  title?: string;
  body?: string;
  /** First occurrence; stays in the past for a recurring alarm. Prefer `nextAt`. */
  scheduledAt?: number;
  /** Next occurrence, when the native layer reports it (iOS). */
  nextAt?: number;
  repeatIntervalMinutes?: number;
  /** iOS: 'none' | 'daily' | 'weekly' (true recurrence) | 'series' (bounded run). */
  repeatMode?: string;
  /** iOS 'series' only: total occurrences armed, first included (16 max). */
  repeatScheduledCount?: number;
  /** iOS 'series' only: epoch ms of the last armed occurrence; the repeat stops after it. */
  repeatUntil?: number;
  fullScreen?: boolean;
  kind?: string;
  exact?: boolean;
  platformMode?: string;
  /** Android only, when the native layer reports it. */
  exactPermissionGranted?: boolean;
  armed?: boolean;
  extra?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface NativeKitCustomPlugin extends Plugin {
  checkAlarmCapabilities(): Promise<AlarmCapabilities>;
  /** Android resolves void (opens Settings); iOS resolves the capabilities after its prompt. */
  requestExactAlarmAccess(): Promise<AlarmCapabilities | void>;
  requestFullScreenIntentAccess(): Promise<void>;
  scheduleAlarm(options: Record<string, any>): Promise<ScheduledAlarmRecord>;
  cancelAlarm(options: { id: string }): Promise<void>;
  getReminderStatus(): Promise<Record<string, any>>;
  requestNotificationAccess(options?: { settingsFallback?: boolean }): Promise<void>;
  openNotificationSettings(options?: { channel?: boolean }): Promise<void>;
  listAlarms(): Promise<{ alarms: ScheduledAlarmRecord[] }>;
  /** Android: is the app subject to battery optimisation (Doze / OEM sleep)? */
  checkBatteryOptimization(): Promise<{ optimized: boolean; manufacturer?: string }>;
  /** Android: asks to exempt the app from battery optimisation (system dialog or settings list). */
  requestIgnoreBatteryOptimizations(): Promise<void>;
  /** Android: sets an alarm in the phone's own Clock app (AlarmClock.ACTION_SET_ALARM). */
  setSystemAlarm(options: { hour: number; minute: number; message?: string; days?: number[]; skipUi?: boolean; vibrate?: boolean }): Promise<{ opened: boolean }>;
  stopRinging(options: { id?: string }): Promise<void>;
  startSSE(options: Record<string, any> & { streamId: string; url: string }): Promise<void>;
  stopSSE(options: { streamId: string }): Promise<void>;
  secureSet(options: { key: string; value: string }): Promise<void>;
  secureGet(options: { key: string }): Promise<{ value: string | null }>;
  secureRemove(options: { key: string }): Promise<void>;
  secureClear(): Promise<void>;
  /** Internal, capped, redacted crash log (nk_crash.log) for user-initiated export. Local only. */
  getCrashLog(): Promise<{ exists: boolean; text: string; bytes: number }>;
  clearCrashLog(): Promise<void>;
  startBackgroundLocation(options: Record<string, any>): Promise<Record<string, any>>;
  stopBackgroundLocation(): Promise<void>;
  getBackgroundLocationStatus(): Promise<Record<string, any>>;
  getBufferedLocations(): Promise<Record<string, any>>;
  clearBufferedLocations(): Promise<void>;
  openAppSettings(): Promise<void>;
  /** Opens a validated https: URL with the system browser/app; rejects when nothing can open it. */
  openUrl(options: { url: string }): Promise<void>;
  ttsSpeak(options: { text: string; language?: string; pitch?: number; rate?: number }): Promise<{ queued?: boolean; languageSupported?: boolean }>;
  /** Verifies the device owner with fingerprint/face; rejects (fails closed) when unavailable. */
  verifyBiometric(options?: { reason?: string }): Promise<{ verified: boolean }>;
  ttsStop(): Promise<void>;
  listenSpeech(options: { language?: string; timeoutMs?: number }): Promise<{ text: string; confidence?: number }>;
  /** Continuous composer dictation on the platform recogniser (Android). Asks for RECORD_AUDIO first. */
  startDictation(options?: { language?: string }): Promise<void>;
  stopDictation(): Promise<void>;
  /** TinyASR language packs: list with installed state + engine availability. */
  voicePacksList(): Promise<{ packs: Array<{ id: string; label: string; languages: string[]; sizeBytes: number; installed: boolean }>; engineAvailable: boolean; revision: string }>;
  /** Resumable, checksum-verified pack download; progress via voicePackProgress events. */
  voicePackDownload(options: { packId: string }): Promise<{ packId: string; installed: boolean }>;
  voicePackRemove(options: { packId: string }): Promise<{ packId: string; removed: boolean }>;
  /** Offline TinyASR session (downloaded pack + engine in the APK). Events via voiceSession. Rejects BUSY when another session runs. */
  voiceSessionStart(options: { id: string; packId: string; language: string }): Promise<void>;
  voiceSessionStop(options?: { id?: string }): Promise<void>;
  voiceSessionAbort(options?: { id?: string }): Promise<void>;
  addListener(eventName: 'voiceSession', listenerFunc: (event: { id: string; type: 'start' | 'partial' | 'final' | 'error' | 'end'; text?: string; code?: string; error?: string }) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'voicePackProgress', listenerFunc: (event: { packId: string; doneBytes: number; totalBytes: number; progress: number }) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'dictationPartial' | 'dictationResult', listenerFunc: (event: { text: string }) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'dictationEnd', listenerFunc: (event: { reason?: string; error?: string; code?: number }) => void): Promise<PluginListenerHandle>;
  scanQrCode(): Promise<{ text: string; format?: string }>;
  dialPhone(options: { number: string }): Promise<void>;
  composeSms(options: { number: string; body?: string }): Promise<void>;
  setTorch(options: { on: boolean }): Promise<void>;
  batteryStatus(): Promise<{ percent?: number; charging?: boolean; plugged?: boolean }>;
  pickDocument(): Promise<{ path: string; bytes?: number }>;
  /**
   * Shared folders (Android: Storage Access Framework tree grants; iOS: folder
   * bookmarks). Paths are relative to the granted folder; errors reject with a
   * code (REVOKED, READ_ONLY, NOT_FOUND, EXISTS, BAD_PATH, TOO_LARGE, ...).
   */
  folderAdd(options?: { mode?: 'read' | 'readwrite' }): Promise<{ folder: SharedFolder }>;
  folderList(): Promise<{ folders: SharedFolder[] }>;
  folderSetMode(options: { id: string; mode: 'read' | 'readwrite' }): Promise<{ mode: 'read' | 'readwrite' }>;
  folderRemove(options: { id: string }): Promise<{ removed: boolean }>;
  folderListDir(options: { id: string; path: string; limit?: number }): Promise<{ entries: SharedFolderEntry[]; truncated?: boolean }>;
  folderStat(options: { id: string; path: string }): Promise<SharedFolderEntry & { exists: boolean }>;
  folderRead(options: { id: string; path: string; offset: number; length: number }): Promise<{ data: string; size: number; bytesRead: number; eof: boolean }>;
  folderWrite(options: { id: string; path: string; data: string; overwrite: boolean }): Promise<{ size: number; created: boolean }>;
  folderMkdir(options: { id: string; path: string }): Promise<{ created: boolean }>;
  folderDelete(options: { id: string; path: string; recursive: boolean }): Promise<{ deleted: boolean }>;
  folderMove(options: { id: string; path: string; to: string; overwrite: boolean }): Promise<{ path: string }>;
  /** With copyId the copy can be stopped (folderCancelCopy) and reports folderCopyProgress events. */
  folderCopyToWorkspace(options: { id: string; path: string; dest: string; overwrite: boolean; maxBytes: number; copyId?: string }): Promise<{ bytes: number }>;
  folderCopyFromWorkspace(options: { id: string; src: string; path: string; overwrite: boolean; maxBytes: number; copyId?: string }): Promise<{ bytes: number }>;
  /** Stops a running copy at its next chunk; it rejects with CANCELLED and deletes its partial file. */
  folderCancelCopy(options: { copyId: string }): Promise<{ cancelled: boolean }>;
  folderFind(options: { id: string; path: string; query: string; limit: number; maxDepth: number }): Promise<{ matches: SharedFolderEntry[]; scanned: number; truncated: boolean }>;
  /** Android: saves base64 bytes into Downloads/<subfolder>/<name> via MediaStore (no permission on Android 10+). */
  saveToDownloads(options: { name: string; data: string; mimeType?: string; subfolder?: string }): Promise<{ uri: string; path: string; name: string }>;
  clipboardSetText(options: { text: string }): Promise<void>;
  clipboardGetText(): Promise<{ text: string }>;
  addListener(eventName: 'nativeSSEData' | 'nativeSSEEnd' | 'nativeSSEError' | 'nativeLocation' | 'nativeAlarmFired', listenerFunc: (event: any) => void): Promise<PluginListenerHandle>;
  /** A running folder copy's progress, at most about four times a second. */
  addListener(eventName: 'folderCopyProgress', listenerFunc: (event: { copyId: string; bytes: number; total: number }) => void): Promise<PluginListenerHandle>;
}

export interface SharedFolder { id: string; name: string; mode: 'read' | 'readwrite'; canWrite?: boolean; available?: boolean; reason?: string; location?: string; addedAt?: number }
export interface SharedFolderEntry { name: string; path?: string; type: 'file' | 'directory'; size?: number; modified?: number; mime?: string }

export declare const NativeKitCustom: NativeKitCustomPlugin;
