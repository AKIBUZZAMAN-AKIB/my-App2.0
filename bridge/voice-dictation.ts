/**
 * Composer mic routing: the Selected downloaded pack + TinyASR engine runs
 * offline; anything else (no pack, no engine slice, engine busy/error
 * before any words) falls back to the phone recognizer. Events keep the
 * dictationPartial / dictationResult / dictationEnd shape the composer
 * already consumes, whichever engine serves them.
 */
import { decideVoiceStart } from './voice-host';

export interface DictationPlugin {
  startDictation(options: { language: string }): Promise<void>;
  stopDictation(): Promise<void>;
  voiceSessionStart(options: { id: string; packId: string; language: string }): Promise<void>;
  voiceSessionStop(options?: { id?: string }): Promise<void>;
  addListener(eventName: string, callback: (event: any) => void): Promise<{ remove: () => Promise<void> }>;
}

export type DictationEventName = 'dictationPartial' | 'dictationResult' | 'dictationEnd';

export function createDictation(plugin: DictationPlugin, supported: () => boolean) {
  const listeners = new Map<DictationEventName, Set<(event: any) => void>>();
  let nativeHandles: Array<{ remove: () => Promise<void> }> = [];
  let nativeListenersPromise: Promise<void> | null = null;
  let offlineId: string | null = null;
  let heardWords = false;
  let fellBack = false;

  const emit = (name: DictationEventName, event: any) => {
    for (const cb of listeners.get(name) ?? []) {
      try { cb(event); } catch { /* one listener never breaks dictation */ }
    }
  };

  async function ensureNativeListeners(): Promise<void> {
    // Single-flight: composer registers 3 handlers concurrently; without
    // storing the promise each call added its own native listeners and
    // every final was appended 3x — the repeated-words bug.
    if (nativeListenersPromise) return nativeListenersPromise;
    nativeListenersPromise = (async () => {
    nativeHandles = await Promise.all([
      plugin.addListener('dictationPartial', (e) => emit('dictationPartial', e)),
      plugin.addListener('dictationResult', (e) => emit('dictationResult', e)),
      plugin.addListener('dictationEnd', (e) => emit('dictationEnd', e)),
      plugin.addListener('voiceSession', (e) => { void onVoiceSession(e); }),
    ]);
    })();
    return nativeListenersPromise;
  }

  async function onVoiceSession(event: any): Promise<void> {
    if (!offlineId || event?.id !== offlineId) return;
    if (event.type === 'partial' && event.text) {
      heardWords = true;
      emit('dictationPartial', { text: event.text });
    } else if (event.type === 'final' && event.text) {
      heardWords = true;
      emit('dictationResult', { text: event.text });
    } else if (event.type === 'replace' && event.text) {
      // Whole-session replacement (paragraph pass): replaces finals so
      // far, appending it would repeat the whole transcript.
      heardWords = true;
      emit('dictationResult', { text: event.text, replace: true });
    } else if (event.type === 'error') {
      const id = offlineId;
      offlineId = null;
      if (!heardWords && !fellBack) {
        // Engine failed before any words: honest fallback, same tap.
        fellBack = true;
        try {
          await plugin.startDictation({ language: lastLanguage });
          return;
        } catch { /* fall through to the error below */ }
      }
      void id;
      emit('dictationEnd', { error: event.error || 'Offline voice failed', code: event.code });
    } else if (event.type === 'end') {
      if (offlineId) {
        offlineId = null;
        emit('dictationEnd', { reason: 'stopped' });
      }
    }
  }

  let lastLanguage = 'bn-BD';

  return {
    supported,
    async start(language?: string): Promise<void> {
      lastLanguage = language || 'bn-BD';
      heardWords = false;
      fellBack = false;
      await ensureNativeListeners();
      const decision = await decideVoiceStart({ showSheet: false }).catch(() => null);
      if (decision?.offline && decision.packId && decision.languageCode) {
        offlineId = `mic-${Math.random().toString(36).slice(2, 10)}`;
        lastLanguage = decision.language;
        try {
          await plugin.voiceSessionStart({
            id: offlineId, packId: decision.packId, language: decision.languageCode,
          });
          return;
        } catch {
          offlineId = null;
          // Busy or engine missing: phone recognizer serves this tap.
        }
      }
      await plugin.startDictation({ language: decision?.language || lastLanguage });
    },
    async stop(): Promise<void> {
      if (offlineId) {
        const id = offlineId;
        await plugin.voiceSessionStop({ id }).catch(() => undefined);
        return;
      }
      await plugin.stopDictation();
    },
    async on(eventName: DictationEventName, callback: (event: any) => void): Promise<{ remove: () => Promise<void> }> {
      if (!listeners.has(eventName)) listeners.set(eventName, new Set());
      listeners.get(eventName)!.add(callback);
      await ensureNativeListeners().catch(() => undefined);
      return { remove: async () => { listeners.get(eventName)?.delete(callback); } };
    },
  };
}
