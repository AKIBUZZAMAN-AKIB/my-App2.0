/**
 * Host-side Voice Service wiring shared by the chat mic (nativekit.ts),
 * Settings > Voice (www/agent.html, through window.NativeKit.voice) and
 * mini-apps (bridge/web-api/speech-recognition.ts).
 *
 * One source of truth for the selection: `voicePackId` inside the app
 * settings object the host page persists (localStorage aichat.v1.settings).
 * The sheet and Settings both write it; agent.html adopts external changes
 * before it saves, so the two surfaces can never drift apart. A pack the
 * user declined ("Use system voice") is remembered in voicePackDeclined so
 * the sheet is never a nag.
 */
import { Capacitor } from '@capacitor/core';
import { NativeKitCustom } from '@nativekit/custom-native';
import {
  packById, packForLanguage, packPrimaryLanguage, packSheetOffer,
  voiceStatusModel, type VoiceStatus,
} from './voice-packs';
import { showVoicePackSheet, type VoiceSheetChoice } from './voice-pack-sheet';

export const VOICE_SETTINGS_KEY = 'aichat.v1.settings';
export const VOICE_SELECTION_EVENT = 'nativekit-voice-selection';

export interface VoiceSettings {
  voicePackId: string | null;
  voicePackDeclined: string[];
  /** True when the user explicitly chose system voice over downloaded packs. */
  voicePackSystem: boolean;
  voiceLang: string;
}

export function readVoiceSettings(): VoiceSettings {
  let raw: any = {};
  try { raw = JSON.parse(localStorage.getItem(VOICE_SETTINGS_KEY) || '{}') || {}; } catch { raw = {}; }
  return {
    voicePackId: typeof raw.voicePackId === 'string' && packById(raw.voicePackId) ? raw.voicePackId : null,
    voicePackDeclined: Array.isArray(raw.voicePackDeclined)
      ? raw.voicePackDeclined.filter((id: unknown) => typeof id === 'string' && packById(id))
      : [],
    voicePackSystem: raw.voicePackSystem === true,
    voiceLang: typeof raw.voiceLang === 'string' && raw.voiceLang ? raw.voiceLang : 'bn-BD',
  };
}

function writeVoiceSettings(patch: Record<string, unknown>): void {
  let raw: any = {};
  try { raw = JSON.parse(localStorage.getItem(VOICE_SETTINGS_KEY) || '{}') || {}; } catch { raw = {}; }
  try { localStorage.setItem(VOICE_SETTINGS_KEY, JSON.stringify({ ...raw, ...patch })); } catch { /* storage blocked */ }
  try { window.dispatchEvent(new CustomEvent(VOICE_SELECTION_EVENT, { detail: patch })); } catch { /* no window */ }
}

export function selectVoicePack(packId: string | null): void {
  writeVoiceSettings(packId ? { voicePackId: packId, voicePackSystem: false } : { voicePackId: null });
}

/** The user explicitly chose the phone recognizer over downloaded packs. */
export function selectSystemVoice(): void {
  writeVoiceSettings({ voicePackId: null, voicePackSystem: true });
}

export function declineVoicePack(packId: string): void {
  const { voicePackDeclined } = readVoiceSettings();
  if (!voicePackDeclined.includes(packId)) {
    writeVoiceSettings({ voicePackDeclined: [...voicePackDeclined, packId] });
  }
}

async function nativePackState(): Promise<{ installedPackIds: string[]; engineAvailable: boolean }> {
  if (!Capacitor.isNativePlatform()) return { installedPackIds: [], engineAvailable: false };
  try {
    const list: any = await (NativeKitCustom as any).voicePacksList();
    return {
      installedPackIds: (list?.packs ?? []).filter((p: any) => p.installed).map((p: any) => p.id),
      engineAvailable: !!list?.engineAvailable,
    };
  } catch {
    return { installedPackIds: [], engineAvailable: false };
  }
}

/**
 * Current voice status. Resolving the selection also persists it when it
 * changed (first downloaded pack auto-selected, deleted selection fallen
 * back), so Settings, the mic and mini-apps all read the same value.
 */
export async function getVoiceStatus(): Promise<VoiceStatus> {
  const settings = readVoiceSettings();
  const { installedPackIds, engineAvailable } = await nativePackState();
  const status = voiceStatusModel({ installedPackIds, selectedPackId: settings.voicePackId, engineAvailable, autoSelect: !settings.voicePackSystem });
  if (status.selectedPackId !== settings.voicePackId) selectVoicePack(status.selectedPackId);
  return status;
}

export async function downloadVoicePack(
  packId: string,
  onProgress?: (fraction: number) => void,
): Promise<void> {
  if (!packById(packId)) throw new Error(`Unknown voice pack: ${packId}`);
  let handle: any = null;
  try {
    handle = await (NativeKitCustom as any).addListener('voicePackProgress', (event: any) => {
      if (event?.packId === packId && onProgress) onProgress(Number(event.progress) || 0);
    });
  } catch { /* progress is best-effort */ }
  try {
    await (NativeKitCustom as any).voicePackDownload({ packId });
  } finally {
    try { await handle?.remove?.(); } catch { /* gone */ }
  }
}

export async function removeVoicePack(packId: string): Promise<{ removed: boolean; status: VoiceStatus }> {
  const result: any = await (NativeKitCustom as any).voicePackRemove({ packId });
  // getVoiceStatus persists the fallback selection (another downloaded
  // pack, or none) when the deleted pack was the selected one.
  const status = await getVoiceStatus();
  return { removed: !!result?.removed, status };
}

export interface VoiceStartDecision {
  /** Language tag recognition should run with. */
  language: string;
  /** Pack the user chose in the sheet, when they chose one. */
  packId: string | null;
  /** True when the user cancelled the sheet: do not start recognition. */
  cancelled: boolean;
}

/**
 * Decide the language for one recognition start (mini-app or mic).
 * - No language requested: the selected pack's language, else the user's
 *   voice typing language.
 * - A pack exists for the language but is not downloaded (and not
 *   declined before): the host sheet lets the user download it, pick
 *   another downloaded pack, use system voice, or cancel. Nothing is
 *   downloaded without that tap.
 */
export async function decideVoiceStart(input: {
  language?: string | null;
  appName?: string;
  /** Mic path: the sheet is a mini-app surface; the mic only follows the selection. */
  showSheet: boolean;
}): Promise<VoiceStartDecision> {
  const settings = readVoiceSettings();
  const status = await getVoiceStatus();
  const selected = packById(status.selectedPackId);
  const requested = (input.language || '').trim();
  const language = requested || (selected ? packPrimaryLanguage(selected) : settings.voiceLang);
  if (!input.showSheet) return { language, packId: status.selectedPackId, cancelled: false };
  const offer = packSheetOffer({
    language,
    installedPackIds: status.packs.filter((p) => p.installed).map((p) => p.id),
    declinedPackIds: settings.voicePackDeclined,
  });
  if (!offer) return { language, packId: status.selectedPackId, cancelled: false };
  let choice: VoiceSheetChoice;
  try {
    choice = await showVoicePackSheet({
      status,
      requestedPackId: offer.id,
      appName: input.appName,
      downloadPack: downloadVoicePack,
      selectPack: selectVoicePack,
    });
  } catch {
    // A sheet failure must never block voice: fall back to system voice.
    return { language, packId: null, cancelled: false };
  }
  return sheetDecision(choice, language, offer.id);
}

function sheetDecision(choice: VoiceSheetChoice, language: string, offeredPackId: string): VoiceStartDecision {
  if (choice.action === 'cancelled') return { language, packId: null, cancelled: true };
  if (choice.action === 'system') {
    declineVoicePack(offeredPackId);
    return { language, packId: null, cancelled: false };
  }
  const pack = packById(choice.packId);
  // Keeping the requested tag when it belongs to the chosen pack
  // (fr-FR with the French · German pack); otherwise the pack's language.
  const keep = pack && pack.languages.some((l) => l.toLowerCase() === language.toLowerCase());
  return {
    language: pack ? (keep ? language : packPrimaryLanguage(pack)) : language,
    packId: choice.packId,
    cancelled: false,
  };
}

/**
 * Explicit "choose a voice" flow for mini-apps (NativeKit.voice.choosePack):
 * the host sheet always opens so the user can see downloaded packs, select
 * one, download another, or switch back to system voice (which clears the
 * selection). Returns the resulting status; cancelled leaves it unchanged.
 */
export async function chooseVoicePack(input: {
  language?: string | null;
  appName?: string;
}): Promise<VoiceStatus & { cancelled: boolean }> {
  const status = await getVoiceStatus();
  const requested = input.language ? packForLanguage(input.language) : null;
  const choice = await showVoicePackSheet({
    status,
    requestedPackId: requested?.id ?? status.selectedPackId,
    appName: input.appName,
    downloadPack: downloadVoicePack,
    selectPack: selectVoicePack,
  });
  if (choice.action === 'system') selectSystemVoice();
  const next = await getVoiceStatus();
  return { ...next, cancelled: choice.action === 'cancelled' };
}
