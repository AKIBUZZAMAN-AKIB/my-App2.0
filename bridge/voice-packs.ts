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

function pack(id: string, label: string, languages: string[], sizeBytes: number, sha256: string): VoicePack {
  return { id, label, languages, files: [{ name: `${id}.tzf.gz`, url: `${HF_BASE}/models/${id}.tzf.gz`, sizeBytes, sha256 }, VAD_FILE] };
}

/** All 38 packs in the pinned TinyASR revision, sizes + SHA-256 verified
 * against the official Hugging Face tree listing. Bengali and the
 * English pack come first so packForLanguage prefers them. */
export const VOICE_PACK_CATALOG: VoicePack[] = [
  pack('bn', 'বাংলা (Bengali)', ['bn', 'bn-BD', 'bn-IN'], 35834382, 'acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791'),
  pack('en-es-it-pt', 'English · Spanish · Italian · Portuguese', ['en', 'en-US', 'en-GB', 'es', 'it', 'pt'], 32201841, '7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20'),
  pack('am', 'Amharic', ['am'], 36730123, '51a75b6df8bdc1b1d220015c5a9849499dfe63b8e1c59b7e9d4fa5777f6bb827'),
  pack('ar', 'Arabic', ['ar'], 31288180, 'ab77dcb6a17fd2b4b0d0ecf1534f6b1147ab28dbabcd6e5a4c4340bdd5eeb4e3'),
  pack('be', 'Belarusian', ['be'], 36771925, '550c75a2e67f7d9a8f9a294a30d174ea3d4e6823035ce7905581f034c406f744'),
  pack('bg-sr-hr-bs-sl-mk', 'Bulgarian · Serbian · Croatian · Bosnian · Slovenian · Macedonian', ['bg', 'sr', 'hr', 'bs', 'sl', 'mk'], 36792910, '5a0818f88129b4ca15a6e5684901329a056661d9b8b8025d69ac8bb242d9d189'),
  pack('el', 'Greek', ['el'], 35845004, 'd3f8672c1908d2bcc34c92ee33b32ea89deea0c0e94559b923d5b4a7f3cc2361'),
  pack('en-fa', 'English · Persian', ['en', 'fa'], 30111631, '026ec5da9f9eede7619f2c18e1fe2766a389dd6368f998572d2edc7cb9e36411'),
  pack('en-km', 'English · Khmer', ['en', 'km'], 30127841, '3c967ecf85208ef859f8610084df306b844f01a82f072aeda1413f960774d590'),
  pack('en-ru-uk', 'English · Russian · Ukrainian', ['en', 'ru', 'uk'], 33400935, '5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53'),
  pack('fa', 'Persian', ['fa'], 35815690, '88dce8f9af55e337f325834222808017fe5764a35e5a8ac52375b4779808e71f'),
  pack('fr-de', 'French · German', ['fr', 'de'], 32274593, 'bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226'),
  pack('gu-bn-pa-si-or-as', 'Gujarati · Bengali · Punjabi · Sinhala · Odia · Assamese', ['gu', 'bn', 'pa', 'si', 'or', 'as'], 38290793, '5199fb8981ed019731d7baa1b078043607814b9c10ee76f0ef741a4583d9c83d'),
  pack('he', 'Hebrew', ['he'], 37799563, 'dcda824d137c690816796803af6dfccaab82beb3a1d9387e446803b12aa2d365'),
  pack('hi-mr-ur', 'Hindi · Marathi · Urdu', ['hi', 'mr', 'ur'], 31845582, 'e3e961db0dfb0fc7508b70015280a1e7aae97d5a458840ca08b7d475e59a94ed'),
  pack('hu-fi-et', 'Hungarian · Finnish · Estonian', ['hu', 'fi', 'et'], 37774766, '1a9748a89206e1dd0d34111d36e9c26e6ce81118da9258287601adcaaebca353'),
  pack('id-ms', 'Indonesian · Malay', ['id', 'ms'], 31307736, '5f4dc3a9a59b4ffbac3dfcef3cbd487c1859cb3967f38c1400e7a85230ae7eac'),
  pack('ja', 'Japanese', ['ja'], 38764152, 'a45ae9ceefd835f445129186d305162ee40a2c7603b2c8bd762e4a51cbb303d7'),
  pack('ka-hy', 'Georgian · Armenian', ['ka', 'hy'], 36813389, '28977ea8f4dae34968e1bc8f717dc8c34773fdbad97e5991c4fa369e22e5d73b'),
  pack('kk-ky', 'Kazakh · Kyrgyz', ['kk', 'ky'], 37766858, '9af0bc3bb49824d7c5e02a9f81118b19d5d8984af75479a8ab18e8e0ccc7bd12'),
  pack('ko', 'Korean', ['ko'], 37771646, '90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0'),
  pack('ku', 'Kurdish', ['ku'], 36787158, '142e1985f19571e75761fecd7d40d27d67f6c21090e4245cdebbb28205b08ae8'),
  pack('lt-lv', 'Lithuanian · Latvian', ['lt', 'lv'], 36807639, '908d833e27a77289c20ff114b9567e45836d33eb7b79af037df649906b7d6991'),
  pack('mn', 'Mongolian', ['mn'], 36715471, '4ad0c074a4996f2e7de27a96504b5967fb53dc218b1c701c7c7b34d87f50f295'),
  pack('my', 'Burmese', ['my'], 35838550, 'd0deec7b8c745e5f66424c3b98e745d300b0c5f881372a040216dfcbdffda7ce'),
  pack('nl-sv-no-da-is-af', 'Dutch · Swedish · Norwegian · Danish · Icelandic · Afrikaans', ['nl', 'sv', 'no', 'da', 'is', 'af'], 38278216, 'f3953e13b986071c11fc333ae6d9ca973fc0a67e9364fb5203e4ac7082e8d234'),
  pack('pl-cs-sk', 'Polish · Czech · Slovak', ['pl', 'cs', 'sk'], 31813763, '66ecf9a7b787e9dc77e8b1eb56357e38f309101ea8c531825b34961f8da891fd'),
  pack('ro-sq', 'Romanian · Albanian', ['ro', 'sq'], 36809390, '3ded1e7a2330cf38ebabbf1521d90f91ab6f3c32fbf01be009910fc190546d91'),
  pack('ta-te-kn-ml', 'Tamil · Telugu · Kannada · Malayalam', ['ta', 'te', 'kn', 'ml'], 38749394, '650a602c38c3472f0edc7aed79419fa059dc1b8887dc2e49e2333503add04853'),
  pack('tg', 'Tajik', ['tg'], 36742394, '362f72d70df36b7c7dfeb78b440165d2c3035468dcb39eed0997aa371ebe2f69'),
  pack('th-lo', 'Thai · Lao', ['th', 'lo'], 36804870, '0293cfe94a3a344c308365e348570427d6436f7bcc737da961d69eedc4c2b7d8'),
  pack('tk', 'Turkmen', ['tk'], 36778359, '17c8a03f92f6a80f3d20536fea81b685b8fe801f7b2226c767cf0f27fb27c967'),
  pack('tr-az', 'Turkish · Azerbaijani', ['tr', 'az'], 31313496, '8c24de3262e4615cb0734a32be7ebf9e48eaddf60d9a9bfd4f95d16bb0691a78'),
  pack('tt-ba', 'Tatar · Bashkir', ['tt', 'ba'], 37754681, '3417ec872ce7cd9fff0935534a01d788d05b66d5c3e1b6c84f2b46d020442052'),
  pack('uz', 'Uzbek', ['uz'], 34192838, '28593eb4d94907077162a508c3953913e25ee1ae7e1c49888812e86e4a955546'),
  pack('vi', 'Vietnamese', ['vi'], 36794068, '57435cb0ccc03aabd571b15fe550dcb5474f7abc75d4e7f541aaa7d5cf6d25fe'),
  pack('yue', 'Cantonese', ['yue'], 39728127, '8e7cce5aed5c546930259bb7f0eb5073b72194c2a403775b5b30e00c32fec29e'),
  pack('zh', 'Chinese', ['zh'], 37248428, '533cd1ccf30fc6f4e0308dfa81f80f0323bacc51a927c1850a24e7a8e176bb59'),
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

export function packById(id: string | undefined | null): VoicePack | null {
  if (!id) return null;
  return VOICE_PACK_CATALOG.find((p) => p.id === id) ?? null;
}

/** The language tag recognition should use for a pack (bn -> bn-BD, fr-de -> fr). */
export function packPrimaryLanguage(pack: VoicePack): string {
  return pack.languages.find((l) => l.includes('-')) ?? pack.languages[0];
}

/**
 * The one selected pack, resolved against what is actually installed.
 * The user's persisted selection wins while it is installed; otherwise the
 * first installed pack (catalog order) becomes the selection, so the first
 * downloaded pack is auto-selected and deleting the selected pack falls
 * back to another downloaded pack instead of leaving a stale selection.
 * Null only when nothing is installed (phone recognizer, no pack).
 */
export function nextSelectedPackId(
  selectedPackId: string | undefined | null,
  installedPackIds: string[],
): string | null {
  if (selectedPackId && packById(selectedPackId) && installedPackIds.includes(selectedPackId)) {
    return selectedPackId;
  }
  for (const pack of VOICE_PACK_CATALOG) {
    if (installedPackIds.includes(pack.id)) return pack.id;
  }
  return null;
}

export type VoiceEngine = 'tinyasr' | 'system' | 'web' | 'none';

export interface VoiceRouteInput {
  language?: string | null;
  /** Pack ids verified installed on this device. */
  installedPackIds: string[];
  /** The user's persisted selected pack (settings voicePackId), if any. */
  selectedPackId?: string | null;
  /** True only when the on-device TinyASR library is present and loadable. */
  tinyAsrEngineAvailable: boolean;
  systemRecognizerAvailable: boolean;
  webSpeechAvailable: boolean;
}

export interface VoiceRoute {
  engine: VoiceEngine;
  pack: VoicePack | null;
  /** Language tag recognition should actually run with. */
  language: string | null;
  /** True when the chosen engine transcribes on-device (no audio leaves). */
  offline: boolean;
  /** Pack that would enable offline recognition, when not yet installed. */
  offerPack: VoicePack | null;
}

/**
 * Decide which engine serves a recognition request. The selected installed
 * pack wins over a language-matched pack: the pack marked Selected in
 * Settings (or the mini-app sheet) is the voice the mic and mini-apps use,
 * and recognition language follows it. Callers that must honour an
 * explicitly requested language (a mini-app that set `lang`) pass no
 * selectedPackId. Offline TinyASR wins only when BOTH the pack is installed
 * AND the engine library is present; an installed pack alone must never be
 * reported as offline recognition.
 */
export function routeVoice(input: VoiceRouteInput): VoiceRoute {
  const selectedId = nextSelectedPackId(input.selectedPackId, input.installedPackIds);
  const selected = input.selectedPackId && selectedId === input.selectedPackId ? packById(selectedId) : null;
  const languagePack = packForLanguage(input.language);
  const pack = selected ?? languagePack;
  const packInstalled = !!pack && input.installedPackIds.includes(pack.id);
  const language = selected
    ? (input.language && selected.languages.some((l) => l.toLowerCase() === input.language!.trim().toLowerCase())
        ? input.language
        : packPrimaryLanguage(selected))
    : (input.language || (pack ? packPrimaryLanguage(pack) : null));
  if (pack && packInstalled && input.tinyAsrEngineAvailable) {
    return { engine: 'tinyasr', pack, language, offline: true, offerPack: null };
  }
  const offerPack = !selected && languagePack && !input.installedPackIds.includes(languagePack.id)
    ? languagePack
    : null;
  const installedPack = packInstalled ? pack : null;
  if (input.systemRecognizerAvailable) {
    return { engine: 'system', pack: installedPack, language, offline: false, offerPack };
  }
  if (input.webSpeechAvailable) {
    return { engine: 'web', pack: installedPack, language, offline: false, offerPack };
  }
  return { engine: 'none', pack: installedPack, language, offline: false, offerPack };
}

/**
 * Whether starting recognition in `language` should first show the host
 * pack sheet: only when a pack exists for the language, it is not
 * downloaded yet, and the user has not already chosen "Use system voice"
 * for that pack (that choice is remembered, never nagged again).
 */
export function packSheetOffer(input: {
  language?: string | null;
  installedPackIds: string[];
  declinedPackIds?: string[];
}): VoicePack | null {
  const pack = packForLanguage(input.language);
  if (!pack) return null;
  if (input.installedPackIds.includes(pack.id)) return null;
  if ((input.declinedPackIds ?? []).includes(pack.id)) return null;
  return pack;
}

export interface VoiceStatusPack {
  id: string;
  label: string;
  languages: string[];
  sizeBytes: number;
  installed: boolean;
  selected: boolean;
}

export interface VoiceStatus {
  /** Resolved selection (auto/fallback applied); null = phone recognizer only. */
  selectedPackId: string | null;
  selectedLanguage: string | null;
  /** True only when the on-device TinyASR library is present and loadable. */
  engineAvailable: boolean;
  /** True only when recognition can really run offline on this device. */
  offlineAvailable: boolean;
  packs: VoiceStatusPack[];
}

/** Read-only voice status for Settings and mini-apps (one source of truth). */
export function voiceStatusModel(input: {
  installedPackIds: string[];
  selectedPackId?: string | null;
  engineAvailable: boolean;
  /**
   * False when the user explicitly chose system voice: downloaded packs
   * stay unselected until the user picks one again.
   */
  autoSelect?: boolean;
}): VoiceStatus {
  const selectedPackId = input.autoSelect === false && !input.selectedPackId
    ? null
    : nextSelectedPackId(input.selectedPackId, input.installedPackIds);
  const selected = packById(selectedPackId);
  return {
    selectedPackId,
    selectedLanguage: selected ? packPrimaryLanguage(selected) : null,
    engineAvailable: input.engineAvailable,
    offlineAvailable: input.engineAvailable && !!selected,
    packs: VOICE_PACK_CATALOG.map((pack) => ({
      id: pack.id,
      label: pack.label,
      languages: pack.languages,
      sizeBytes: packTotalBytes(pack),
      installed: input.installedPackIds.includes(pack.id),
      selected: pack.id === selectedPackId,
    })),
  };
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
