import { describe, expect, it } from 'vitest';
import {
  VOICE_PACK_CATALOG,
  packForLanguage,
  packTotalBytes,
  routeVoice,
  verifyPackFile,
} from '../bridge/voice-packs';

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
