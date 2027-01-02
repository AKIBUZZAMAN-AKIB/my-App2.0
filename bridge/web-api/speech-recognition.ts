/**
 * Item 6: SpeechRecognition / webkitSpeechRecognition.
 *
 * Android WebView exposes webkitSpeechRecognition, but it fails at once with `not-allowed`
 * (there is no recognizer behind it), so in Android WebView the shim replaces it; in any
 * other engine a real implementation wins. Host side: one `speechRecognition.session`
 * subscription per start() runs Android SpeechRecognizer in the host process (RECORD_AUDIO
 * is asked through MiniAppRuntimePermissionActivity after the trusted prompt). Native
 * Voice Service routing: mini-apps share the same downloadable TinyASR
 * language packs as the chat mic (bridge/voice-packs.ts). Until the
 * on-device engine library ships, recognition honestly falls back to the
 * system recognizer; the capability prompt below is unchanged either way.
 * Events carry the spec names (start, audiostart, soundstart, speechstart, result,
 * speechend, soundend, audioend, nomatch, error, end) and the spec error codes.
 */
import { boundedInt, boundedText, dropHandle, getHandle, putHandle, requireSession, webApiError, webPlatformPlugin, type WebApiFeature } from './types';
import { onPlatformEvent } from './platform-events';
import { chooseVoicePack, decideVoiceStart, getVoiceStatus } from '../voice-host';
import { NativeKitCustom } from '@nativekit/custom-native';

export const SPEECH_RECOGNITION_ERRORS = ['no-speech', 'aborted', 'audio-capture', 'network', 'not-allowed', 'service-not-allowed', 'language-not-supported'] as const;
export const SPEECH_RECOGNITION_EVENTS = ['start', 'audiostart', 'soundstart', 'speechstart', 'result', 'speechend', 'soundend', 'audioend', 'nomatch', 'error', 'end'] as const;

/** BCP 47-shaped language tag (or empty for the device default). */
export function speechLang(value: unknown): string {
  const text = boundedText(value ?? '', 35, 'lang');
  if (text && !/^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/.test(text)) throw webApiError('TYPE', 'lang is not a language tag');
  return text;
}

type SpeechHandle = { id: string; stopped?: boolean; offline?: boolean };

const op = (name: 'speechRecognitionStop' | 'speechRecognitionAbort') => async (context: any, [options]: any[]) => {
  const handle = getHandle<SpeechHandle>(requireSession(context), 'speech', options?.handle);
  if (handle.offline) {
    const method = name === 'speechRecognitionStop' ? 'voiceSessionStop' : 'voiceSessionAbort';
    await (NativeKitCustom as any)[method]({ id: handle.id }).catch(() => undefined);
  } else {
    await webPlatformPlugin()[name]({ id: handle.id }).catch(() => undefined);
  }
  return {};
};

export const speechRecognitionFeature: WebApiFeature = {
  id: 'speechRecognition',
  shims: ['SpeechRecognition', 'webkitSpeechRecognition', 'NativeKit.voice'],
  longMethods: ['voice.choosePack'],
  methods: () => ({
    'speechRecognition.stop': { capability: 'speechRecognition', run: op('speechRecognitionStop') },
    'speechRecognition.abort': { capability: 'speechRecognition', run: op('speechRecognitionAbort') },
    // Read-only: downloaded packs, the Selected pack/language, and whether
    // offline recognition is really available (false until the engine ships).
    'voice.status': {
      capability: 'speechRecognition',
      run: async (context) => { requireSession(context); return getVoiceStatus(); },
    },
    // Opens the host pack sheet; the user downloads/selects there, or not.
    'voice.choosePack': {
      capability: 'speechRecognition',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const language = speechLang(options?.language);
        return chooseVoicePack({ language: language || null, appName: session.app.manifest?.name });
      },
    },
  }),
  listeners: (_nativeKit, session, emit, options) => ({
    'speechRecognition.session': {
      capability: 'speechRecognition',
      setup: async () => {
        requireSession({ app: session.app, session });
        const plugin = webPlatformPlugin();
        const lang = speechLang(options?.lang);
        const id = crypto.randomUUID();
        const state: SpeechHandle = { id };
        const handle = putHandle(session, 'speech', state);
        const off = onPlatformEvent('speechRecognition', id, (event) => {
          if (!(SPEECH_RECOGNITION_EVENTS as readonly string[]).includes(event.type)) return;
          emit({ type: event.type, ...(event.data ?? {}) });
          if (event.type === 'end') { state.stopped = true; dropHandle(session, handle); off(); }
        });
        // The handle reaches the page first. Then, if the language's pack is
        // not downloaded, the host sheet asks the user (download / select /
        // system voice / cancel) before recognition starts. A downloaded
        // pack + the TinyASR engine runs offline; anything else, and any
        // engine failure before words, falls back to the system recognizer.
        let voiceHandle: { remove: () => Promise<void> } | null = null;
        const startSystem = (startLang: string) => {
          state.offline = false;
          Promise.resolve(plugin.speechRecognitionStart({
            id, sessionId: session.id, lang: startLang,
            continuous: options?.continuous === true,
            interimResults: options?.interimResults === true,
            maxAlternatives: boundedInt(options?.maxAlternatives, 1, 10, 1),
          })).catch((error: any) => {
            if (state.stopped) return;
            state.stopped = true; off(); dropHandle(session, handle);
            const code = error?.code === 'NOT_ALLOWED' ? 'not-allowed' : error?.code === 'NOT_SUPPORTED' ? 'service-not-allowed' : 'aborted';
            emit({ type: 'error', error: code, message: String(error?.message ?? '') });
            emit({ type: 'end' });
          });
        };
        const startOffline = async (packId: string, languageCode: string, startLang: string) => {
          state.offline = true;
          let committed = '';
          let heard = false;
          voiceHandle = await (NativeKitCustom as any).addListener('voiceSession', (event: any) => {
            if (event?.id !== id || state.stopped) return;
            if (event.type === 'start') {
              emit({ type: 'start' }); emit({ type: 'audiostart' }); emit({ type: 'speechstart' });
            } else if (event.type === 'partial' && event.text) {
              heard = true;
              // Native partial is the current utterance only. Strip a
              // committed prefix defensively for older native builds.
              const interim = committed && event.text.startsWith(committed)
                ? event.text.slice(committed.length).trim() : event.text;
              if (interim) emit({ type: 'result', final: false, alternatives: [{ transcript: interim, confidence: 0 }] });
            } else if (event.type === 'replace' && event.text) {
              heard = true;
              const delta = committed && event.text.startsWith(committed)
                ? event.text.slice(committed.length).trim() : '';
              committed = event.text;
              if (delta) emit({ type: 'result', final: true, alternatives: [{ transcript: delta, confidence: 1 }] });
            } else if (event.type === 'final' && event.text) {
              heard = true;
              committed = committed ? `${committed} ${event.text}` : event.text;
              emit({ type: 'result', final: true, alternatives: [{ transcript: event.text, confidence: 1 }] });
              if (options?.continuous !== true) {
                void (NativeKitCustom as any).voiceSessionStop({ id }).catch(() => undefined);
              }
            } else if (event.type === 'error') {
              if (!heard) { startSystem(startLang); return; }
              state.stopped = true;
              emit({ type: 'error', error: 'aborted', message: String(event.error || 'Offline voice failed') });
              emit({ type: 'end' });
              dropHandle(session, handle);
            } else if (event.type === 'end') {
              if (!state.offline) return; // fell back to the system recognizer
              state.stopped = true;
              emit({ type: 'speechend' }); emit({ type: 'audioend' }); emit({ type: 'end' });
              dropHandle(session, handle);
            }
          });
          try {
            await (NativeKitCustom as any).voiceSessionStart({ id, packId, language: languageCode });
          } catch {
            startSystem(startLang);
          }
        };
        setTimeout(async () => {
          emit({ type: 'handle', handle });
          let startLang = lang;
          try {
            const decision = await decideVoiceStart({
              language: lang || null,
              appName: session.app.manifest?.name,
              showSheet: true,
            });
            if (state.stopped) return;
            if (decision.cancelled) {
              state.stopped = true; off(); dropHandle(session, handle);
              emit({ type: 'error', error: 'aborted', message: 'Voice language choice was cancelled' });
              emit({ type: 'end' });
              return;
            }
            startLang = decision.language;
            if (decision.offline && decision.packId && decision.languageCode) {
              await startOffline(decision.packId, decision.languageCode, startLang);
              return;
            }
          } catch { /* a sheet failure must never block voice: system recognizer */ }
          if (state.stopped) return;
          startSystem(startLang);
        }, 0);
        return { remove: async () => {
          off(); dropHandle(session, handle);
          try { await voiceHandle?.remove(); } catch { /* gone */ }
          if (!state.stopped) {
            if (state.offline) await (NativeKitCustom as any).voiceSessionAbort({ id }).catch(() => undefined);
            else await plugin.speechRecognitionAbort({ id }).catch(() => undefined);
          }
        } };
      },
    },
  }),
  shim: String.raw`
    {
      // Easy voice packs for mini-apps: read status, or ask the user to
      // choose/download a pack in the host sheet. Selection is shared with
      // Settings > Voice and the chat mic.
      const voice = kit().voice || (kit().voice = {});
      voice.status = () => callDom('voice.status', [], 'NotAllowedError');
      voice.choosePack = (options) => {
        try { requireActivation('voice.choosePack'); } catch (error) { return Promise.reject(error); }
        return callDom('voice.choosePack', [{ language: String((options && options.language) || '') }], 'NotAllowedError');
      };
      const androidWebView = /Android/.test(navigator.userAgent) && (/; wv\)/.test(navigator.userAgent) || /\bVersion\/[\d.]+ Chrome\//.test(navigator.userAgent));
      const realRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!realRecognition || androidWebView) {
        const ResultList = (results) => { const list = results.slice(); list.item = (i) => list[i] || null; return list; };
        class SpeechRecognitionAlternative { constructor(transcript, confidence) { this.transcript = transcript; this.confidence = confidence; } }
        const makeResult = (alternatives, isFinal) => { const result = alternatives.map((a) => new SpeechRecognitionAlternative(String(a.transcript || ''), Number(a.confidence) || 0)); result.isFinal = isFinal; result.item = (i) => result[i] || null; return result; };
        class SpeechRecognitionEvent extends Event {
          constructor(type, init) { super(type, init); this.resultIndex = (init && init.resultIndex) || 0; this.results = (init && init.results) || ResultList([]); }
        }
        class SpeechRecognitionErrorEvent extends Event {
          constructor(type, init) { super(type, init); this.error = (init && init.error) || ''; this.message = (init && init.message) || ''; }
        }
        class SpeechGrammarList { constructor() { this.length = 0; } item() { return null; } addFromURI() {} addFromString() {} }
        const EVENTS = ['start', 'audiostart', 'soundstart', 'speechstart', 'result', 'speechend', 'soundend', 'audioend', 'nomatch', 'error', 'end'];
        const states = new WeakMap();
        class SpeechRecognition extends EventTarget {
          constructor() {
            super();
            this.lang = (document.documentElement && document.documentElement.lang) || '';
            this.continuous = false; this.interimResults = false; this.maxAlternatives = 1; this.grammars = new SpeechGrammarList();
            for (const type of EVENTS) this['on' + type] = null;
            states.set(this, { running: false, subscription: null, handle: null, finals: [], pendingOp: null });
          }
          start() {
            const s = states.get(this);
            if (s.running) throw dom('InvalidStateError', 'recognition has already started');
            s.running = true; s.finals = []; s.handle = null; s.pendingOp = null;
            const options = { lang: String(this.lang || ''), continuous: !!this.continuous, interimResults: !!this.interimResults, maxAlternatives: Math.max(1, Math.min(10, Number(this.maxAlternatives) | 0 || 1)) };
            const finish = () => { if (!s.running) return; s.running = false; const sub = s.subscription; s.subscription = null; s.handle = null; if (sub) Promise.resolve().then(() => sub.remove()).catch(() => {}); fire(this, 'end'); };
            const onEvent = (event) => {
              if (!s.running || !event) return;
              if (event.type === 'handle') { s.handle = event.handle; if (s.pendingOp) { const op = s.pendingOp; s.pendingOp = null; call('speechRecognition.' + op, { handle: s.handle }).catch(() => {}); } return; }
              if (event.type === 'result') {
                const current = makeResult(Array.isArray(event.alternatives) ? event.alternatives.slice(0, options.maxAlternatives) : [], event.final === true);
                const resultIndex = s.finals.length;
                if (current.isFinal) s.finals.push(current);
                else if (!options.interimResults) return;
                fire(this, 'result', { resultIndex, results: ResultList(current.isFinal ? s.finals : s.finals.concat([current])) }, SpeechRecognitionEvent);
                return;
              }
              if (event.type === 'nomatch') { fire(this, 'nomatch', { resultIndex: s.finals.length, results: ResultList(s.finals) }, SpeechRecognitionEvent); return; }
              if (event.type === 'error') { fire(this, 'error', { error: String(event.error || 'aborted'), message: String(event.message || '') }, SpeechRecognitionErrorEvent); return; }
              if (event.type === 'end') { finish(); return; }
              if (EVENTS.indexOf(event.type) >= 0) fire(this, event.type);
            };
            kit().subscribe('speechRecognition.session', onEvent, options).then((subscription) => {
              if (!s.running) { Promise.resolve().then(() => subscription.remove()).catch(() => {}); return; }
              s.subscription = subscription;
            }, (error) => {
              if (!s.running) return;
              const code = error && error.code;
              fire(this, 'error', { error: code === 'NOT_SUPPORTED' ? 'service-not-allowed' : code === 'TYPE' ? 'language-not-supported' : 'not-allowed', message: (error && error.message) || '' }, SpeechRecognitionErrorEvent);
              finish();
            });
          }
          stop() { this.__op('stop'); }
          abort() { this.__op('abort'); }
          __op(op) {
            const s = states.get(this);
            if (!s || !s.running) return;
            if (s.handle) call('speechRecognition.' + op, { handle: s.handle }).catch(() => {});
            else s.pendingOp = op;
          }
        }
        define(window, 'SpeechRecognition', SpeechRecognition);
        define(window, 'webkitSpeechRecognition', SpeechRecognition);
        define(window, 'SpeechRecognitionEvent', SpeechRecognitionEvent);
        define(window, 'webkitSpeechRecognitionEvent', SpeechRecognitionEvent);
        define(window, 'SpeechRecognitionErrorEvent', SpeechRecognitionErrorEvent);
        define(window, 'webkitSpeechRecognitionError', SpeechRecognitionErrorEvent);
        define(window, 'SpeechRecognitionAlternative', SpeechRecognitionAlternative);
        define(window, 'SpeechGrammarList', SpeechGrammarList);
        define(window, 'webkitSpeechGrammarList', SpeechGrammarList);
      }
    }`,
};
