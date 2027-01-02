import { describe, expect, it } from 'vitest';
import {
  VOICE_PACK_CATALOG,
  nextSelectedPackId,
  packById,
  packForLanguage,
  packPrimaryLanguage,
  packSheetOffer,
  packTotalBytes,
  routeVoice,
  verifyPackFile,
  voiceStatusModel,
} from '../bridge/voice-packs';
import { voiceSheetMatches, voiceSheetRows, voiceStatusLine } from '../bridge/voice-pack-sheet';

describe('voice pack catalog', () => {
  it('pins Bengali and English packs with sizes and checksums', () => {
    const bn = packForLanguage('bn-BD');
    expect(bn?.id).toBe('bn');
    expect(packTotalBytes(bn!)).toBe(35834382 + 1936861);
    for (const pack of VOICE_PACK_CATALOG) {
      for (const file of pack.files) {
        expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(file.sizeBytes).toBeGreaterThan(0);
        expect(file.url).toContain('huggingface.co/TelegramMessenger/TinyASR');
      }
    }
  });

  it('carries all 38 packs from the pinned TinyASR revision', () => {
    expect(VOICE_PACK_CATALOG).toHaveLength(38);
    expect(new Set(VOICE_PACK_CATALOG.map((p) => p.id)).size).toBe(38);
    for (const pack of VOICE_PACK_CATALOG) {
      expect(pack.files[0].name).toBe(`${pack.id}.tzf.gz`);
      expect(pack.files[0].url).toContain('/688bb321efd4609a4ff1378647faba0a6ce4e48e/models/');
      expect(pack.label.length).toBeGreaterThan(0);
      expect(pack.languages.length).toBeGreaterThan(0);
    }
  });

  it('matches by primary subtag and rejects unknown languages', () => {
    expect(packForLanguage('en-AU')?.id).toBe('en-es-it-pt');
    expect(packForLanguage('fr')?.id).toBe('fr-de');
    expect(packForLanguage('bn')?.id).toBe('bn');
    expect(packForLanguage('sw')).toBeNull();
    expect(packForLanguage('')).toBeNull();
    expect(packForLanguage(undefined)).toBeNull();
  });
});

describe('routeVoice', () => {
  const base = {
    language: 'bn-BD',
    installedPackIds: [] as string[],
    tinyAsrEngineAvailable: false,
    systemRecognizerAvailable: true,
    webSpeechAvailable: false,
  };

  it('offers the Bengali pack and falls back to system voice without it', () => {
    const route = routeVoice(base);
    expect(route.engine).toBe('system');
    expect(route.offline).toBe(false);
    expect(route.offerPack?.id).toBe('bn');
  });

  it('never claims offline from an installed pack alone', () => {
    const route = routeVoice({ ...base, installedPackIds: ['bn'] });
    expect(route.engine).toBe('system');
    expect(route.offline).toBe(false);
    expect(route.offerPack).toBeNull();
  });

  it('uses TinyASR offline only with pack and engine both present', () => {
    const route = routeVoice({ ...base, installedPackIds: ['bn'], tinyAsrEngineAvailable: true });
    expect(route.engine).toBe('tinyasr');
    expect(route.offline).toBe(true);
  });

  it('falls through web speech to none', () => {
    expect(routeVoice({ ...base, systemRecognizerAvailable: false, webSpeechAvailable: true }).engine).toBe('web');
    expect(routeVoice({ ...base, systemRecognizerAvailable: false }).engine).toBe('none');
  });
});

describe('verifyPackFile', () => {
  const file = VOICE_PACK_CATALOG[0].files[0];
  it('accepts exact size and checksum', () => {
    expect(verifyPackFile(file, { sizeBytes: file.sizeBytes, sha256: file.sha256 })).toEqual({ ok: true });
  });
  it('rejects truncated downloads and checksum mismatch', () => {
    expect(verifyPackFile(file, { sizeBytes: file.sizeBytes - 1, sha256: file.sha256 }).ok).toBe(false);
    expect(verifyPackFile(file, { sizeBytes: file.sizeBytes, sha256: '0'.repeat(64) }).ok).toBe(false);
  });
});

describe('selected pack', () => {
  it('auto-selects the first downloaded pack and falls back after delete', () => {
    expect(nextSelectedPackId(null, [])).toBeNull();
    expect(nextSelectedPackId(null, ['fr-de'])).toBe('fr-de');
    expect(nextSelectedPackId('fr-de', ['bn', 'fr-de'])).toBe('fr-de');
    // Selected pack deleted: another downloaded pack takes over.
    expect(nextSelectedPackId('fr-de', ['bn'])).toBe('bn');
    expect(nextSelectedPackId('fr-de', [])).toBeNull();
    expect(nextSelectedPackId('nope', ['bn'])).toBe('bn');
  });

  it('primary language follows the pack', () => {
    expect(packPrimaryLanguage(packById('bn')!)).toBe('bn-BD');
    expect(packPrimaryLanguage(packById('en-es-it-pt')!)).toBe('en-US');
    expect(packPrimaryLanguage(packById('fr-de')!)).toBe('fr');
  });

  it('selected installed pack wins over the language-matched pack', () => {
    const route = routeVoice({
      language: 'en-US', installedPackIds: ['bn', 'en-es-it-pt'], selectedPackId: 'bn',
      tinyAsrEngineAvailable: false, systemRecognizerAvailable: true, webSpeechAvailable: false,
    });
    expect(route.pack?.id).toBe('bn');
    expect(route.language).toBe('bn-BD');
    expect(route.offline).toBe(false);
    expect(route.offerPack).toBeNull();
  });

  it('keeps a specific tag inside the selected pack', () => {
    const route = routeVoice({
      language: 'bn-IN', installedPackIds: ['bn'], selectedPackId: 'bn',
      tinyAsrEngineAvailable: true, systemRecognizerAvailable: true, webSpeechAvailable: false,
    });
    expect(route.language).toBe('bn-IN');
    expect(route.engine).toBe('tinyasr');
    expect(route.offline).toBe(true);
  });

  it('without a selection the language pack is offered when missing', () => {
    const route = routeVoice({
      language: 'fr-FR', installedPackIds: [], selectedPackId: null,
      tinyAsrEngineAvailable: false, systemRecognizerAvailable: true, webSpeechAvailable: false,
    });
    expect(route.offerPack?.id).toBe('fr-de');
    expect(route.language).toBe('fr-FR');
  });
});

describe('pack sheet offer', () => {
  it('offers only a missing, not-declined pack', () => {
    expect(packSheetOffer({ language: 'fr-FR', installedPackIds: [] })?.id).toBe('fr-de');
    expect(packSheetOffer({ language: 'fr-FR', installedPackIds: ['fr-de'] })).toBeNull();
    expect(packSheetOffer({ language: 'fr-FR', installedPackIds: [], declinedPackIds: ['fr-de'] })).toBeNull();
    expect(packSheetOffer({ language: 'sw-KE', installedPackIds: [] })).toBeNull();
    expect(packSheetOffer({ language: null, installedPackIds: [] })).toBeNull();
  });
});

describe('voice status model', () => {
  it('reports selection, honest offline and every pack', () => {
    const status = voiceStatusModel({ installedPackIds: ['bn', 'fr-de'], selectedPackId: 'fr-de', engineAvailable: false });
    expect(status.selectedPackId).toBe('fr-de');
    expect(status.selectedLanguage).toBe('fr');
    expect(status.engineAvailable).toBe(false);
    expect(status.offlineAvailable).toBe(false);
    expect(status.packs).toHaveLength(38);
    expect(status.packs.filter((p) => p.installed).map((p) => p.id)).toEqual(['bn', 'fr-de']);
    expect(status.packs.find((p) => p.selected)?.id).toBe('fr-de');
  });

  it('explicit system voice keeps downloaded packs unselected', () => {
    const status = voiceStatusModel({ installedPackIds: ['bn'], selectedPackId: null, engineAvailable: false, autoSelect: false });
    expect(status.selectedPackId).toBeNull();
    expect(status.selectedLanguage).toBeNull();
    expect(voiceStatusLine(status)).toBe('Using: phone recognizer');
  });

  it('status line names the selected pack and the real engine', () => {
    const status = voiceStatusModel({ installedPackIds: ['bn'], selectedPackId: 'bn', engineAvailable: false });
    expect(voiceStatusLine(status)).toBe('Using: বাংলা (Bengali) · phone recognizer');
    const offline = voiceStatusModel({ installedPackIds: ['bn'], selectedPackId: 'bn', engineAvailable: true });
    expect(voiceStatusLine(offline)).toContain('offline');
  });

  it('sheet rows pin requested, selected and downloaded first; search filters', () => {
    const status = voiceStatusModel({ installedPackIds: ['bn', 'ja'], selectedPackId: 'ja', engineAvailable: false });
    const rows = voiceSheetRows(status, 'fr-de');
    expect(rows.slice(0, 3).map((p) => p.id)).toEqual(['fr-de', 'ja', 'bn']);
    expect(voiceSheetMatches(packById('fr-de') as any, 'french')).toBe(true);
    expect(voiceSheetMatches(status.packs.find((p) => p.id === 'fr-de')!, 'de')).toBe(true);
    expect(voiceSheetMatches(status.packs.find((p) => p.id === 'fr-de')!, 'bangla')).toBe(false);
  });
});
