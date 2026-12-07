/**
 * Item 7: speechSynthesis / SpeechSynthesisUtterance / SpeechSynthesisVoice.
 *
 * Native backing: Android TextToSpeech in the host process. The queue is kept in the page
 * (one utterance at a time, each one a `speechSynthesis.utterance` subscription); word
 * boundaries come from UtteranceProgressListener.onRangeStart (API 26+). Android TTS cannot
 * pause: pause() stops it and resume() speaks the rest from the last word boundary.
 * A real speechSynthesis wins when it reports voices.
 */
import { boundedText, dropHandle, getHandle, putHandle, requireSession, webPlatformPlugin, type WebApiFeature } from './types';
import { onPlatformEvent } from './platform-events';
import { speechLang } from './speech-recognition';

export const SPEECH_SYNTHESIS_EVENTS = ['start', 'end', 'error', 'boundary', 'pause', 'resume'] as const;
/** The spec's limit for SpeechSynthesisUtterance.text. */
export const MAX_UTTERANCE_CHARS = 32_767;

export function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

type TtsHandle = { id: string; ended?: boolean };

const op = (name: 'ttsStop' | 'ttsPause' | 'ttsResume') => async (context: any, [options]: any[]) => {
  const handle = getHandle<TtsHandle>(requireSession(context), 'tts', options?.handle);
  await webPlatformPlugin()[name]({ id: handle.id });
  return {};
};

export const speechSynthesisFeature: WebApiFeature = {
  id: 'speechSynthesis',
  shims: ['speechSynthesis', 'SpeechSynthesisUtterance', 'SpeechSynthesisVoice', 'SpeechSynthesisEvent', 'SpeechSynthesisErrorEvent'],
  methods: () => ({
    'speechSynthesis.getVoices': {
      capability: 'speechSynthesis',
      run: async (context) => {
        requireSession(context);
        const result = await webPlatformPlugin().ttsVoices();
        return (Array.isArray(result?.voices) ? result.voices : []).slice(0, 500).map((voice: any) => ({
          voiceURI: String(voice.voiceURI ?? voice.name ?? ''), name: String(voice.name ?? ''), lang: String(voice.lang ?? ''),
          localService: voice.localService !== false, default: voice.default === true,
        }));
      },
    },
    'speechSynthesis.cancel': { capability: 'speechSynthesis', run: op('ttsStop') },
    'speechSynthesis.pause': { capability: 'speechSynthesis', run: op('ttsPause') },
    'speechSynthesis.resume': { capability: 'speechSynthesis', run: op('ttsResume') },
  }),
  listeners: (_nativeKit, session, emit, options) => ({
    'speechSynthesis.utterance': {
      capability: 'speechSynthesis',
      setup: async () => {
        requireSession({ app: session.app, session });
        const plugin = webPlatformPlugin();
        const text = boundedText(options?.text, MAX_UTTERANCE_CHARS, 'text');
        const lang = speechLang(options?.lang);
        const voiceURI = boundedText(options?.voiceURI ?? '', 512, 'voiceURI');
        const id = crypto.randomUUID();
        const state: TtsHandle = { id };
        const handle = putHandle(session, 'tts', state);
        const off = onPlatformEvent('speechSynthesis', id, (event) => {
          if (!(SPEECH_SYNTHESIS_EVENTS as readonly string[]).includes(event.type)) return;
          emit({ type: event.type, ...(event.data ?? {}) });
          if (event.type === 'end' || event.type === 'error') { state.ended = true; dropHandle(session, handle); off(); }
        });
        // The handle reaches the page before the first native event.
        setTimeout(() => {
          emit({ type: 'handle', handle });
          Promise.resolve(plugin.ttsSpeak({
            id, sessionId: session.id, text, lang, voiceURI,
            rate: clampNumber(options?.rate, 0.1, 10, 1), pitch: clampNumber(options?.pitch, 0, 2, 1), volume: clampNumber(options?.volume, 0, 1, 1),
          })).catch((error: any) => {
            if (state.ended) return;
            state.ended = true; off(); dropHandle(session, handle);
            const code = error?.code === 'LANGUAGE' ? 'language-unavailable' : error?.code === 'VOICE' ? 'voice-unavailable' : error?.code === 'NOT_SUPPORTED' ? 'synthesis-unavailable' : 'synthesis-failed';
            emit({ type: 'error', error: code, charIndex: 0 });
          });
        }, 0);
        return { remove: async () => { off(); dropHandle(session, handle); if (!state.ended) await plugin.ttsStop({ id }).catch(() => undefined); } };
      },
    },
  }),
  shim: String.raw`
    {
      const real = window.speechSynthesis;
      let realHasVoices = false;
      try { realHasVoices = !!real && typeof real.getVoices === 'function' && real.getVoices().length > 0; } catch {}
      if (!realHasVoices) {
        class SpeechSynthesisVoice { constructor() { throw new TypeError('Illegal constructor'); } }
        const makeVoice = (v) => { const voice = Object.create(SpeechSynthesisVoice.prototype); for (const key of ['voiceURI', 'name', 'lang', 'localService', 'default']) Object.defineProperty(voice, key, { value: v[key], enumerable: true }); return voice; };
        class SpeechSynthesisEvent extends Event {
          constructor(type, init) { if (!init || !init.utterance) throw new TypeError('utterance is required'); super(type, init); this.utterance = init.utterance; this.charIndex = init.charIndex || 0; this.charLength = init.charLength || 0; this.elapsedTime = init.elapsedTime || 0; this.name = init.name || ''; }
        }
        class SpeechSynthesisErrorEvent extends SpeechSynthesisEvent {
          constructor(type, init) { super(type, init); this.error = init.error; }
        }
        class SpeechSynthesisUtterance extends EventTarget {
          constructor(text) {
            super();
            this.text = text === undefined ? '' : String(text); this.lang = ''; this.voice = null; this.volume = 1; this.rate = 1; this.pitch = 1;
            for (const type of ['start', 'end', 'error', 'boundary', 'pause', 'resume', 'mark']) this['on' + type] = null;
          }
        }
        let voices = [];
        let voicesLoading = null;
        const queue = [];
        let current = null;
        let paused = false;
        const synthesis = new EventTarget();
        const loadVoices = () => {
          if (voicesLoading) return voicesLoading;
          voicesLoading = call('speechSynthesis.getVoices').then((list) => {
            voices = (list || []).map(makeVoice);
            if (voices.length) fire(synthesis, 'voiceschanged');
          }, () => { voicesLoading = null; });
          return voicesLoading;
        };
        const utteranceEvent = (utterance, type, data) => {
          const init = { utterance, charIndex: Number(data && data.charIndex) || 0, charLength: Number(data && data.charLength) || 0, elapsedTime: Number(data && data.elapsedTime) || 0, name: (data && data.name) || '' };
          if (type === 'error') init.error = (data && data.error) || 'synthesis-failed';
          try { fire(utterance, type, init, type === 'error' ? SpeechSynthesisErrorEvent : SpeechSynthesisEvent); } catch {}
        };
        const next = () => {
          if (current || paused || !queue.length) return;
          const utterance = queue.shift();
          const entry = { utterance, handle: null, subscription: null, done: false, pendingOp: null };
          current = entry;
          const settle = () => { if (entry.done) return; entry.done = true; if (entry.subscription) Promise.resolve().then(() => entry.subscription.remove()).catch(() => {}); if (current === entry) current = null; setTimeout(next, 0); };
          const voiceURI = utterance.voice && utterance.voice.voiceURI ? String(utterance.voice.voiceURI) : '';
          const lang = String(utterance.lang || (utterance.voice && utterance.voice.lang) || (document.documentElement && document.documentElement.lang) || '');
          kit().subscribe('speechSynthesis.utterance', (event) => {
            if (entry.done || !event) return;
            if (event.type === 'handle') { entry.handle = event.handle; if (entry.pendingOp) { const op = entry.pendingOp; entry.pendingOp = null; call('speechSynthesis.' + op, { handle: entry.handle }).catch(() => {}); } return; }
            utteranceEvent(utterance, event.type, event);
            if (event.type === 'end' || event.type === 'error') settle();
          }, { text: String(utterance.text).slice(0, ${MAX_UTTERANCE_CHARS}), lang, voiceURI, rate: Number(utterance.rate), pitch: Number(utterance.pitch), volume: Number(utterance.volume) }).then((subscription) => {
            if (entry.done) Promise.resolve().then(() => subscription.remove()).catch(() => {}); else entry.subscription = subscription;
          }, (error) => {
            const code = error && error.code;
            utteranceEvent(utterance, 'error', { error: code === 'NOT_SUPPORTED' ? 'synthesis-unavailable' : code === 'TYPE' ? 'text-too-long' : 'not-allowed' });
            settle();
          });
        };
        const opOnCurrent = (op) => { if (!current) return; if (current.handle) call('speechSynthesis.' + op, { handle: current.handle }).catch(() => {}); else current.pendingOp = op; };
        define(synthesis, 'speak', function speak(utterance) {
          if (!utterance || typeof utterance !== 'object' || !('text' in utterance)) throw new TypeError("Failed to execute 'speak' on 'SpeechSynthesis': parameter 1 is not of type 'SpeechSynthesisUtterance'.");
          queue.push(utterance);
          next();
        });
        define(synthesis, 'cancel', function cancel() {
          const dropped = queue.splice(0, queue.length);
          if (current) {
            const entry = current;
            opOnCurrent('cancel');
            entry.done = true; current = null;
            if (entry.subscription) Promise.resolve().then(() => entry.subscription.remove()).catch(() => {});
            utteranceEvent(entry.utterance, 'error', { error: 'interrupted' });
          }
          for (const utterance of dropped) utteranceEvent(utterance, 'error', { error: 'canceled' });
          paused = false;
        });
        define(synthesis, 'pause', function pause() { if (paused) return; paused = true; opOnCurrent('pause'); });
        define(synthesis, 'resume', function resume() { if (!paused) return; paused = false; if (current) opOnCurrent('resume'); else next(); });
        define(synthesis, 'getVoices', function getVoices() { loadVoices(); return voices.slice(); });
        getter(synthesis, 'speaking', () => !!current);
        getter(synthesis, 'pending', () => queue.length > 0);
        getter(synthesis, 'paused', () => paused);
        const originalAdd = EventTarget.prototype.addEventListener;
        define(synthesis, 'addEventListener', function addEventListener(type, listener, options) { if (type === 'voiceschanged') loadVoices(); return originalAdd.call(this, type, listener, options); });
        let onvoiceschanged = null;
        Object.defineProperty(synthesis, 'onvoiceschanged', { get: () => onvoiceschanged, set: (value) => { onvoiceschanged = typeof value === 'function' ? value : null; if (onvoiceschanged) loadVoices(); }, configurable: true });
        getter(window, 'speechSynthesis', () => synthesis);
        define(window, 'SpeechSynthesisUtterance', SpeechSynthesisUtterance);
        define(window, 'SpeechSynthesisVoice', SpeechSynthesisVoice);
        define(window, 'SpeechSynthesisEvent', SpeechSynthesisEvent);
        define(window, 'SpeechSynthesisErrorEvent', SpeechSynthesisErrorEvent);
      }
    }`,
};
