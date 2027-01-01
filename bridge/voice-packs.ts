/**
 * Modular voice language packs (TinyASR, Apache-2.0).
 *
 * One Voice Service serves the agent chat mic and mini-apps. A language pack
 * is downloaded on demand (never bundled in the APK), verified against a
 * pinned SHA-256 + exact size, and only then marked installed. Without a
 * pack — or without the on-device engine library — recognition falls back
 * to the phone's system recognizer; that fallback is reported honestly,
 * never dressed up as offline transcription.
 *
 * Pack files: TelegramMessenger/TinyASR on Hugging Face, pinned to commit
 * 688bb321efd4609a4ff1378647faba0a6ce4e48e. Sizes and SHA-256 (LFS etags)
 * were read from the official repository on 2027-01-02.
 */

export const VOICE_PACKS_REVISION = '688bb321efd4609a4ff1378647faba0a6ce4e48e';
const HF_BASE = `https://huggingface.co/TelegramMessenger/TinyASR/resolve/${VOICE_PACKS_REVISION}`;

export interface VoicePackFile {
  /** File name inside the pack directory, e.g. "bn.tzf.gz". */
  name: string;
  url: string;
  sizeBytes: number;
  sha256: string;
}

export interface VoicePack {
  /** Pack id, also the directory name under voice-packs/. */
  id: string;
  /** BCP-47 language tags this pack can transcribe. */
  languages: string[];
  label: string;
  files: VoicePackFile[];
}

const VAD_FILE: VoicePackFile = {
  name: 'silero_vad.onnx.gz',
  url: `${HF_BASE}/models/silero_vad.onnx.gz`,
  sizeBytes: 1936861,
  sha256: '4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13',
};

export const VOICE_PACK_CATALOG: VoicePack[] = [
  {
    id: 'bn',
    languages: ['bn', 'bn-BD', 'bn-IN'],
    label: 'বাংলা (Bengali)',
    files: [
      {
        name: 'bn.tzf.gz',
        url: `${HF_BASE}/models/bn.tzf.gz`,
        sizeBytes: 35834382,
        sha256: 'acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791',
      },
      VAD_FILE,
    ],
  },
  {
    id: 'en-es-it-pt',
    languages: ['en', 'en-US', 'en-GB', 'es', 'it', 'pt'],
    label: 'English (plus Spanish, Italian, Portuguese)',
    files: [
      {
        name: 'en-es-it-pt.tzf.gz',
        url: `${HF_BASE}/models/en-es-it-pt.tzf.gz`,
        sizeBytes: 32201841,
        sha256: '7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20',
      },
      VAD_FILE,
    ],
  },
];

export function packTotalBytes(pack: VoicePack): number {
  return pack.files.reduce((sum, f) => sum + f.sizeBytes, 0);
}

export function packForLanguage(language: string | undefined | null): VoicePack | null {
  if (!language) return null;
  const wanted = language.trim().toLowerCase();
  if (!wanted) return null;
  for (const pack of VOICE_PACK_CATALOG) {
    if (pack.languages.some((l) => l.toLowerCase() === wanted)) return pack;
  }
  const primary = wanted.split('-')[0];
  for (const pack of VOICE_PACK_CATALOG) {
    if (pack.languages.some((l) => l.toLowerCase().split('-')[0] === primary)) return pack;
  }
  return null;
}

export type VoiceEngine = 'tinyasr' | 'system' | 'web' | 'none';

export interface VoiceRouteInput {
  language?: string | null;
  /** Pack ids verified installed on this device. */
  installedPackIds: string[];
  /** True only when the on-device TinyASR library is present and loadable. */
  tinyAsrEngineAvailable: boolean;
  systemRecognizerAvailable: boolean;
  webSpeechAvailable: boolean;
}

export interface VoiceRoute {
  engine: VoiceEngine;
  pack: VoicePack | null;
  /** True when the chosen engine transcribes on-device (no audio leaves). */
  offline: boolean;
  /** Pack that would enable offline recognition, when not yet installed. */
  offerPack: VoicePack | null;
}

/**
 * Decide which engine serves a recognition request. Offline TinyASR wins
 * only when BOTH the pack is installed AND the engine library is present;
 * an installed pack alone must never be reported as offline recognition.
 */
export function routeVoice(input: VoiceRouteInput): VoiceRoute {
  const pack = packForLanguage(input.language);
  const packInstalled = !!pack && input.installedPackIds.includes(pack.id);
  if (pack && packInstalled && input.tinyAsrEngineAvailable) {
    return { engine: 'tinyasr', pack, offline: true, offerPack: null };
  }
  const offerPack = pack && !packInstalled ? pack : null;
  if (input.systemRecognizerAvailable) {
    return { engine: 'system', pack: packInstalled ? pack : null, offline: false, offerPack };
  }
  if (input.webSpeechAvailable) {
    return { engine: 'web', pack: packInstalled ? pack : null, offline: false, offerPack };
  }
  return { engine: 'none', pack: packInstalled ? pack : null, offline: false, offerPack };
}

export type PackState = 'not-installed' | 'downloading' | 'verifying' | 'installed' | 'error';

export interface PackStatus {
  packId: string;
  state: PackState;
  /** 0..1 while downloading. */
  progress?: number;
  error?: string;
}

/** Verify a downloaded file against its pinned size and SHA-256. */
export function verifyPackFile(
  file: VoicePackFile,
  actual: { sizeBytes: number; sha256: string },
): { ok: true } | { ok: false; reason: string } {
  if (actual.sizeBytes !== file.sizeBytes) {
    return { ok: false, reason: `size mismatch for ${file.name}: got ${actual.sizeBytes}, expected ${file.sizeBytes}` };
  }
  if (actual.sha256.toLowerCase() !== file.sha256.toLowerCase()) {
    return { ok: false, reason: `checksum mismatch for ${file.name}` };
  }
  return { ok: true };
}

export const VOICE_ATTRIBUTION =
  'Offline voice recognition uses TinyASR by Telegram Messenger (Apache License 2.0) ' +
  'with Silero VAD (MIT). Language packs are downloaded from the official TinyASR repository.';
