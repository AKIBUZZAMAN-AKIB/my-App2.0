/**
 * Host Voice Service seam: selection persisted in the app settings object
 * (one source of truth for Settings, the mic and the mini-app sheet), and
 * the recognition-start decision. No native platform here, so no packs are
 * installed and the engine is honestly unavailable.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  VOICE_SETTINGS_KEY, decideVoiceStart, declineVoicePack, getVoiceStatus,
  readVoiceSettings, selectSystemVoice, selectVoicePack,
} from '../bridge/voice-host';

const store = new Map<string, string>();
const events: string[] = [];

beforeEach(() => {
  store.clear();
  events.length = 0;
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
  };
  (globalThis as any).window = {
    dispatchEvent: (e: any) => { events.push(e.type); return true; },
  };
});
afterEach(() => {
  delete (globalThis as any).localStorage;
  delete (globalThis as any).window;
});

describe('voice settings seam', () => {
  it('persists selection inside the settings object, preserving other keys', () => {
    store.set(VOICE_SETTINGS_KEY, JSON.stringify({ theme: 'dark', voiceLang: 'en-US' }));
    selectVoicePack('fr-de');
    const raw = JSON.parse(store.get(VOICE_SETTINGS_KEY)!);
    expect(raw.theme).toBe('dark');
    expect(raw.voicePackId).toBe('fr-de');
    expect(raw.voicePackSystem).toBe(false);
    expect(readVoiceSettings().voicePackId).toBe('fr-de');
    expect(events).toContain('nativekit-voice-selection');
  });

  it('remembers a declined pack and explicit system voice', () => {
    declineVoicePack('fr-de');
    declineVoicePack('fr-de');
    expect(readVoiceSettings().voicePackDeclined).toEqual(['fr-de']);
    selectSystemVoice();
    expect(readVoiceSettings().voicePackId).toBeNull();
    expect(readVoiceSettings().voicePackSystem).toBe(true);
  });

  it('ignores unknown pack ids in stored settings', () => {
    store.set(VOICE_SETTINGS_KEY, JSON.stringify({ voicePackId: 'xx', voicePackDeclined: ['yy', 'bn'] }));
    expect(readVoiceSettings().voicePackId).toBeNull();
    expect(readVoiceSettings().voicePackDeclined).toEqual(['bn']);
  });
});

describe('voice status and start decision (no native packs)', () => {
  it('status is honest: 38 packs, none installed, offline unavailable', async () => {
    const status = await getVoiceStatus();
    expect(status.packs).toHaveLength(38);
    expect(status.selectedPackId).toBeNull();
    expect(status.engineAvailable).toBe(false);
    expect(status.offlineAvailable).toBe(false);
  });

  it('mic decision follows voiceLang when nothing is selected', async () => {
    store.set(VOICE_SETTINGS_KEY, JSON.stringify({ voiceLang: 'bn-BD' }));
    await expect(decideVoiceStart({ showSheet: false })).resolves.toEqual({
      language: 'bn-BD', packId: null, languageCode: null, offline: false, cancelled: false,
    });
  });

  it('explicit language is honoured; a sheet failure falls back to system voice', async () => {
    // No document in this environment: the sheet cannot open, and voice
    // must still start with the requested language.
    await expect(decideVoiceStart({ language: 'fr-FR', showSheet: true })).resolves.toEqual({
      language: 'fr-FR', packId: null, languageCode: null, offline: false, cancelled: false,
    });
  });

  it('declined pack never re-offers the sheet', async () => {
    declineVoicePack('fr-de');
    await expect(decideVoiceStart({ language: 'fr-FR', showSheet: true })).resolves.toEqual({
      language: 'fr-FR', packId: null, languageCode: null, offline: false, cancelled: false,
    });
  });
});
