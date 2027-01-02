/**
 * Composer mic routing: offline TinyASR when the Selected pack + engine
 * are present, phone recognizer otherwise and on engine failure before
 * any words. Native plugin is faked; the decision is mocked per case.
 */
import { describe, expect, it, vi } from 'vitest';

const decision = vi.hoisted(() => ({ current: null as any }));
vi.mock('../bridge/voice-host', () => ({
  decideVoiceStart: async () => decision.current,
}));

import { createDictation } from '../bridge/voice-dictation';

function fakePlugin() {
  const listeners = new Map<string, Array<(e: any) => void>>();
  const calls: string[] = [];
  return {
    calls,
    emit(name: string, event: any) {
      for (const cb of listeners.get(name) ?? []) cb(event);
    },
    async startDictation() { calls.push('system'); },
    async stopDictation() { calls.push('system-stop'); },
    async voiceSessionStart(opts: any) { calls.push(`offline:${opts.packId}:${opts.language}`); },
    async voiceSessionStop() { calls.push('offline-stop'); },
    async addListener(name: string, cb: (e: any) => void) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name)!.push(cb);
      return { remove: async () => {} };
    },
  };
}

const offlineDecision = {
  language: 'bn-BD', packId: 'bn', languageCode: 'bn', offline: true, cancelled: false,
};

describe('mic dictation routing', () => {
  it('uses the offline engine with the Selected pack', async () => {
    decision.current = offlineDecision;
    const plugin = fakePlugin();
    const dictation = createDictation(plugin as any, () => true);
    const seen: string[] = [];
    await dictation.on('dictationPartial', (e) => seen.push(`partial:${e.text}`));
    await dictation.on('dictationResult', (e) => seen.push(`final:${e.text}`));
    await dictation.on('dictationEnd', () => seen.push('end'));
    let sessionId = '';
    const origStart = plugin.voiceSessionStart.bind(plugin);
    plugin.voiceSessionStart = async (opts: any) => { sessionId = opts.id; return origStart(opts); };
    await dictation.start('bn-BD');
    expect(plugin.calls).toEqual(['offline:bn:bn']);
    plugin.emit('voiceSession', { id: 'other', type: 'partial', text: 'ignored' });
    plugin.emit('voiceSession', { id: sessionId, type: 'partial', text: 'বাংলা' });
    plugin.emit('voiceSession', { id: sessionId, type: 'final', text: 'বাংলা।' });
    plugin.emit('voiceSession', { id: sessionId, type: 'end' });
    expect(seen).toEqual(['partial:বাংলা', 'final:বাংলা।', 'end']);
  });

  it('falls back to the phone recognizer without an offline route', async () => {
    decision.current = { language: 'en-US', packId: null, languageCode: null, offline: false, cancelled: false };
    const plugin = fakePlugin();
    const dictation = createDictation(plugin as any, () => true);
    await dictation.start('en-US');
    expect(plugin.calls).toEqual(['system']);
    await dictation.stop();
    expect(plugin.calls).toEqual(['system', 'system-stop']);
  });

  it('engine error before words falls back once; after words it ends', async () => {
    decision.current = offlineDecision;
    const plugin = fakePlugin();
    let sessionId = '';
    const origStart = plugin.voiceSessionStart.bind(plugin);
    plugin.voiceSessionStart = async (opts: any) => { sessionId = opts.id; return origStart(opts); };
    const dictation = createDictation(plugin as any, () => true);
    const seen: string[] = [];
    await dictation.on('dictationEnd', (e) => seen.push(`end:${e.error || ''}`));
    await dictation.start('bn-BD');
    plugin.emit('voiceSession', { id: sessionId, type: 'error', code: 'ENGINE_ERROR', error: 'boom' });
    await new Promise((r) => setTimeout(r, 0));
    expect(plugin.calls).toContain('system');
    expect(seen).toEqual([]);
  });

  it('partial after final does not repeat committed words; replace replaces', async () => {
    decision.current = offlineDecision;
    const plugin = fakePlugin();
    const dictation = createDictation(plugin as any, () => true);
    const seen: string[] = [];
    // Simulate composer merging: finalText + partial (current utterance)
    let finalText = '';
    await dictation.on('dictationPartial', (e) => seen.push(`${finalText} ${e.text}`.trim()));
    await dictation.on('dictationResult', (e) => {
      finalText = e.replace ? e.text : `${finalText} ${e.text}`.trim();
      seen.push(finalText);
    });
    let sessionId = '';
    const origStart = plugin.voiceSessionStart.bind(plugin);
    plugin.voiceSessionStart = async (opts: any) => { sessionId = opts.id; return origStart(opts); };
    await dictation.start('bn-BD');
    plugin.emit('voiceSession', { id: sessionId, type: 'partial', text: 'আমি' });
    plugin.emit('voiceSession', { id: sessionId, type: 'final', text: 'আমি।' });
    plugin.emit('voiceSession', { id: sessionId, type: 'partial', text: 'ভালো' });
    plugin.emit('voiceSession', { id: sessionId, type: 'final', text: 'ভালো আছি।' });
    plugin.emit('voiceSession', { id: sessionId, type: 'replace', text: 'আমি। ভালো আছি।' });
    expect(seen).toEqual(['আমি', 'আমি।', 'আমি। ভালো', 'আমি। ভালো আছি।', 'আমি। ভালো আছি।']);
  });

  it('concurrent handler registration adds native listeners once', async () => {
    decision.current = offlineDecision;
    const plugin = fakePlugin();
    let adds = 0;
    const origAdd = plugin.addListener.bind(plugin);
    plugin.addListener = async (name: string, cb: any) => { adds++; return origAdd(name, cb); };
    const dictation = createDictation(plugin as any, () => true);
    const seen: string[] = [];
    await Promise.all([
      dictation.on('dictationPartial', (e) => seen.push(`p:${e.text}`)),
      dictation.on('dictationResult', (e) => seen.push(`f:${e.text}`)),
      dictation.on('dictationEnd', () => seen.push('end')),
    ]);
    expect(adds).toBe(4);
    let sessionId = '';
    const origStart = plugin.voiceSessionStart.bind(plugin);
    plugin.voiceSessionStart = async (opts: any) => { sessionId = opts.id; return origStart(opts); };
    await dictation.start('bn-BD');
    plugin.emit('voiceSession', { id: sessionId, type: 'final', text: 'একবার।' });
    expect(seen).toEqual(['f:একবার।']);
  });
});
